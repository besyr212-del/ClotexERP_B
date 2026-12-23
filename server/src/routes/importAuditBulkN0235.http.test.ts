import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../app.js';
import { setPoolOverrideForTests } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { ensureVariant } from '../services/fabricTaxonomyService.js';
import { planCorrection } from '../services/fabricTaxonomyCorrectionService.js';
import { repairImportRollColors } from '../services/repairImportRollColorsService.js';
import { repairStockImportItems } from '../services/repairStockImportItemsService.js';
import { repairImportMaterialCodes } from '../services/repairImportMaterialCodesService.js';
import { ensureItem } from '../services/stockImportJobService.js';
import { resolveFabricItemInternalCode } from '../utils/fabricItemIdentity.js';

const testDbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgresql://postgres@127.0.0.1:55483/clotex_manufacturing_test';

test('N-0235 import audit bulk correction: auto-scan, shared isolation across 25+ items, 0/1/N cartelas, OOS, RAW/FINISHED, cyclic swap, conflicting sources, batch apply, anti-resurrection guards, undo/re-approve, 3-branch isolation, integrity & RBAC', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL || testDbUrl);
  assert.equal(url.port, '55483', 'isolated local test PostgreSQL only');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();

  const q = async (sql: string, p?: unknown[]) => (await db.query(sql, p)).rows as any[];
  let sp = 0;
  const fakeClient = {
    query: (sql: string, params?: unknown[]) => {
      const t = String(sql).trim().toUpperCase();
      if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp_n235_${++sp}`);
      if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp_n235_${sp--}`);
      if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp_n235_${sp--}`);
      return db.query(sql, params);
    },
    release: () => undefined,
    on: () => undefined,
  };
  const poolAdapter = {
    query: (sql: string, p?: unknown[]) => db.query(sql, p),
    connect: async () => fakeClient,
    on: () => undefined,
  };

  try {
    await db.query('BEGIN');
    setPoolOverrideForTests(poolAdapter as any);
    const app = await buildApp();

    const coEG = randomUUID();
    const coTR = randomUUID();
    const coSY = randomUUID();
    const admEG = randomUUID();
    const admTR = randomUUID();
    const admSY = randomUUID();
    const viewerEG = randomUUID();
    const auditOnlyEG = randomUUID();
    const whEG = randomUUID();
    const whTR = randomUUID();
    const whSY = randomUUID();
    const custEG = randomUUID();

    await q(
      `INSERT INTO companies(id,name,code,is_active,default_currency_code) VALUES
        ($1,'فرع مصر (N-0235)',$4,true,'EGP'),
        ($2,'فرع تركيا (N-0235)',$5,true,'TRY'),
        ($3,'فرع سوريا (N-0235)',$6,true,'SYP')`,
      [coEG, coTR, coSY, `EG${coEG.slice(0, 5)}`, `TR${coTR.slice(0, 5)}`, `SY${coSY.slice(0, 5)}`],
    );
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    for (const c of [coEG, coTR, coSY]) {
      await setCompanyActivationStatus(fakeClient as never, c, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    }

    await q(
      `INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES
        ($1,$6,'adm235eg','x','admin',true,'مدير مصر'),
        ($2,$7,'adm235tr','x','admin',true,'مدير تركيا'),
        ($3,$8,'adm235sy','x','admin',true,'مدير سوريا'),
        ($4,$6,'vw235eg','x','viewer',true,'مشاهد'),
        ($5,$6,'au235eg','x','accountant',true,'مدقق بلا اعتماد')`,
      [admEG, admTR, admSY, viewerEG, auditOnlyEG, coEG, coTR, coSY],
    );
    await q(
      "INSERT INTO warehouses(id,company_id,name,code) VALUES ($1,$4,'مستودع مصر','WEG'),($2,$5,'مستودع تركيا','WTR'),($3,$6,'مستودع سوريا','WSY')",
      [whEG, whTR, whSY, coEG, coTR, coSY],
    );
    await q("INSERT INTO customers(id,company_id,name,code) VALUES ($1,$2,'عميل اختباري','C235')", [custEG, coEG]);

    const tAdmEG = signAuthToken({ sub: admEG, companyId: coEG, username: 'adm235eg', role: 'admin', permissions: [], isPlatformAdmin: false });
    const tAdmTR = signAuthToken({ sub: admTR, companyId: coTR, username: 'adm235tr', role: 'admin', permissions: [], isPlatformAdmin: false });
    const tAdmSY = signAuthToken({ sub: admSY, companyId: coSY, username: 'adm235sy', role: 'admin', permissions: [], isPlatformAdmin: false });
    const tVwEG = signAuthToken({ sub: viewerEG, companyId: coEG, username: 'vw235eg', role: 'viewer', permissions: [], isPlatformAdmin: false });
    const tAuEG = signAuthToken({ sub: auditOnlyEG, companyId: coEG, username: 'au235eg', role: 'accountant', permissions: ['taxonomy.audit_imports'], isPlatformAdmin: false });

    const call = (tok: string) => async (method: string, path: string, payload?: unknown) =>
      app.inject({ method: method as any, url: path, headers: { authorization: `Bearer ${tok}` }, payload: payload as any });
    const eg = call(tAdmEG);
    const tr = call(tAdmTR);
    const sy = call(tAdmSY);
    const vw = call(tVwEG);
    const au = call(tAuEG);

    const cat = async (p: string | null, code: string, name: string, stage: string | null = 'FINISHED', cid = coEG) =>
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,$2,$3,$4,$5,true) RETURNING id', [cid, p, code, name, stage]))[0].id as string;
    const fc = async (n: string, c: string, cid: string | null = coEG, active = true) =>
      (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,$2,'',$3,$4) RETURNING id", [cid, n, c, active]))[0].id as string;
    const mkItem = async (name: string, internalCode: string, supplierCode: string, stage: 'RAW' | 'FINISHED' | null = 'FINISHED', cid = coEG) =>
      (await q(
        'INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,$2,$3,$4,$5,true) RETURNING id',
        [cid, internalCode, supplierCode, name, stage],
      ))[0].id as string;
    const mkRoll = async (
      bc: string, it: string, cl: string | null, len: number,
      opts: { cid?: string; wh?: string; status?: string; basis?: string; cost?: number; rollNo?: string; lotNo?: string } = {},
    ) => (await q(
      `INSERT INTO fabric_rolls(company_id,barcode,roll_no,lot_no,item_id,color_id,warehouse_id,length_m,actual_weight_kg,entry_basis,status,unit_cost,currency_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'EGP') RETURNING id`,
      [
        opts.cid ?? coEG, bc, opts.rollNo ?? bc, opts.lotNo ?? 'LOT-1', it, cl, opts.wh ?? whEG,
        opts.basis === 'WEIGHT' ? 0 : len, opts.basis === 'WEIGHT' ? len : null,
        opts.basis ?? 'LENGTH', opts.status ?? 'AVAILABLE', opts.cost ?? 95.25,
      ],
    ))[0].id as string;

    // Import batches (EG)
    const batch1 = (await q(
      "INSERT INTO purchase_import_batches(company_id,file_name,status) VALUES ($1,'legacy_n235_a.xlsx','CONFIRMED') RETURNING id",
      [coEG],
    ))[0].id as string;
    const batch2 = (await q(
      "INSERT INTO purchase_import_batches(company_id,file_name,status) VALUES ($1,'legacy_n235_b.xlsx','CONFIRMED') RETURNING id",
      [coEG],
    ))[0].id as string;

    // ── 1) Item with 1 cartela + mismatch vs import original (approve intentionally different from original!) ──
    const item1C = await mkItem('ONE CARTELA FABRIC', 'OC-101', '101');
    const c1CW = await fc('ابيض', 'V6');
    const r1C = await mkRoll('OC-R1', item1C, c1CW, 55.5, { status: 'RESERVED', cost: 111.5 });
    const l1OC = await cat(null, 'ONE CARTELA FABRIC', 'ONE CARTELA FABRIC');
    const l2OC = await cat(l1OC, '101', '101');
    const l3OC = await cat(l2OC, 'ابيض', 'ابيض');
    await cat(l3OC, 'V6', 'V6');
    const cart1C = (await q(
      "INSERT INTO cartela_labels(company_id,serial_no,title,art_code,design_no,fabric_item_id,external_kind,colour) VALUES ($1,'C-101','كارتيلة 101','ONE CARTELA FABRIC','101',$2,'TREE','x') RETURNING id",
      [coEG, item1C],
    ))[0].id as string;
    const cc1C = (await q(
      "INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,name_tr,fabric_color_id,sort_order) VALUES ($1,$2,1,'V6','C101-V6','ابيض','',$3,1) RETURNING id",
      [coEG, cart1C, c1CW],
    ))[0].id as string;
    await q(
      `INSERT INTO purchase_import_rows(company_id,batch_id,row_no,raw_data,normalized_data,created_roll_id,status)
       VALUES ($1,$2,1,'{"itemName":"ONE CARTELA FABRIC","itemCode":"101","colorName":"ابيض ثلجي","colorCode":"V1"}'::jsonb,'{"itemName":"ONE CARTELA FABRIC","itemCode":"101","colorName":"ابيض ثلجي","colorCode":"V1"}'::jsonb,$3,'IMPORTED')`,
      [coEG, batch1, r1C],
    );

    // Historical invoice & GL entry (MUST never change!)
    const invId = (await q(
      "INSERT INTO sales_invoices(company_id,invoice_no,customer_id,currency_code,subtotal,total_amount,invoice_date) VALUES ($1,'SI-235',$2,'EGP',500,500,CURRENT_DATE) RETURNING id",
      [coEG, custEG],
    ))[0].id as string;
    await q(
      "INSERT INTO sales_invoice_lines(company_id,invoice_id,line_no,fabric_roll_id,fabric_item_id,description,quantity,unit,unit_price,line_total,metadata) VALUES ($1,$2,1,$3,$4,'بيع تاريخي',5,'meter',100,500,'{\"origColor\":\"V6\"}'::jsonb)",
      [coEG, invId, r1C, item1C],
    );

    // ── 2) Item with 2 linked cartelas ──
    const item2C = await mkItem('TWO CARTELA FABRIC', 'TC-202', '202');
    const c2C = await fc('بني', 'V2');
    const r2C = await mkRoll('TC-R1', item2C, c2C, 40.0);
    const l1TC = await cat(null, 'TWO CARTELA FABRIC', 'TWO CARTELA FABRIC');
    const l2TC = await cat(l1TC, '202', '202');
    const l3TC = await cat(l2TC, 'بني', 'بني');
    await cat(l3TC, 'V2', 'V2');
    const cart2A = (await q(
      "INSERT INTO cartela_labels(company_id,serial_no,title,art_code,design_no,fabric_item_id,external_kind,colour) VALUES ($1,'C-202A','كارتيلة 202 أ','TWO CARTELA FABRIC','202',$2,'TREE','x') RETURNING id",
      [coEG, item2C],
    ))[0].id as string;
    const v2C = await ensureVariant(fakeClient as never, coEG, item2C, c2C);
    const cart2B = (await q(
      "INSERT INTO cartela_labels(company_id,serial_no,title,art_code,design_no,fabric_item_id,fabric_variant_id,external_kind,colour) VALUES ($1,'C-202B','كارتيلة 202 ب','TWO CARTELA FABRIC','202',$2,$3,'TREE','b') RETURNING id",
      [coEG, item2C, v2C],
    ))[0].id as string;
    const cc2A = (await q(
      "INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,name_tr,fabric_color_id,sort_order) VALUES ($1,$2,1,'V2','C202A-V2','بني','',$3,1) RETURNING id",
      [coEG, cart2A, c2C],
    ))[0].id as string;
    const cc2B = (await q(
      "INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,name_tr,fabric_color_id,sort_order) VALUES ($1,$2,1,'V2','C202B-V2','بني','',$3,1) RETURNING id",
      [coEG, cart2B, c2C],
    ))[0].id as string;
    await q(
      `INSERT INTO purchase_import_rows(company_id,batch_id,row_no,raw_data,normalized_data,created_roll_id,status)
       VALUES ($1,$2,2,'{"itemName":"TWO CARTELA FABRIC","itemCode":"202","colorName":"بني غامق","colorCode":"V8"}'::jsonb,'{"itemName":"TWO CARTELA FABRIC","itemCode":"202","colorName":"بني غامق","colorCode":"V8"}'::jsonb,$3,'IMPORTED')`,
      [coEG, batch1, r2C],
    );

    // ── 3) Item with 0 cartelas + missing in tree ──
    const item0C = await mkItem('ZERO CARTELA FABRIC', 'ZC-303', '303');
    const c0C = await fc('ازرق', 'V3');
    const r0C = await mkRoll('ZC-R1', item0C, c0C, 30.0, { basis: 'WEIGHT' });
    await q(
      `INSERT INTO purchase_import_rows(company_id,batch_id,row_no,raw_data,normalized_data,created_roll_id,status)
       VALUES ($1,$2,3,'{"itemName":"ZERO CARTELA FABRIC","itemCode":"303","colorName":"ازرق سماوي","colorCode":"V4"}'::jsonb,'{"itemName":"ZERO CARTELA FABRIC","itemCode":"303","colorName":"ازرق سماوي","colorCode":"V4"}'::jsonb,$3,'IMPORTED')`,
      [coEG, batch1, r0C],
    );

    // ── 4) Out-of-stock item (0 rolls, has empty variant + tree def) ──
    const itemOOS = await mkItem('OUT OF STOCK FABRIC', 'OOS-404', '404');
    const cOOSEmpty = await fc('زيتي', 'V9');
    await ensureVariant(fakeClient as never, coEG, itemOOS, cOOSEmpty);
    const l1OOS = await cat(null, 'OUT OF STOCK FABRIC', 'OUT OF STOCK FABRIC');
    const l2OOS = await cat(l1OOS, '404', '404');
    const l3OOS = await cat(l2OOS, 'زيتي', 'زيتي');
    await cat(l3OOS, 'V9', 'V9');

    // ── 5) Same name & design code, RAW vs FINISHED stage isolation ──
    const itemRaw = await mkItem('DUAL STAGE TEXTILE', 'DS-505-R', '505', 'RAW');
    const itemFin = await mkItem('DUAL STAGE TEXTILE', 'DS-505-F', '505', 'FINISHED');
    const cRaw = await fc('خام طبيعي', 'R1');
    const cFin = await fc('اخضر', 'F1');
    await mkRoll('DS-R1', itemRaw, cRaw, 70.0);
    await mkRoll('DS-F1', itemFin, cFin, 65.0);
    const l1Raw = await cat(null, 'DUAL STAGE TEXTILE', 'DUAL STAGE TEXTILE', 'RAW');
    const l2Raw = await cat(l1Raw, '505', '505', 'RAW');
    const l3Raw = await cat(l2Raw, 'خام طبيعي', 'خام طبيعي', 'RAW');
    await cat(l3Raw, 'R1', 'R1', 'RAW');
    const l1Fin = await cat(null, 'DUAL STAGE TEXTILE', 'DUAL STAGE TEXTILE', 'FINISHED');
    const l2Fin = await cat(l1Fin, '505', '505', 'FINISHED');
    const l3Fin = await cat(l2Fin, 'اخضر', 'اخضر', 'FINISHED');
    await cat(l3Fin, 'F1', 'F1', 'FINISHED');

    // ── 6) Mass shared color across 25 other items + unlinked external cartela ──
    const cMassShared = await fc('كريمي مشترك', 'M1');
    const itemMass = await mkItem('MASS TARGET FABRIC', 'MT-606', '606');
    const rMassTarget = await mkRoll('MT-R1', itemMass, cMassShared, 80.0);
    await ensureVariant(fakeClient as never, coEG, itemMass, cMassShared);
    const l1MT = await cat(null, 'MASS TARGET FABRIC', 'MASS TARGET FABRIC');
    const l2MT = await cat(l1MT, '606', '606');
    const l3MT = await cat(l2MT, 'كريمي مشترك', 'كريمي مشترك');
    await cat(l3MT, 'M1', 'M1');
    const otherMassItemIds: string[] = [];
    for (let i = 1; i <= 25; i++) {
      const oi = await mkItem(`OTHER FABRIC ${i}`, `OT-${i}`, `OT${i}`);
      otherMassItemIds.push(oi);
      await ensureVariant(fakeClient as never, coEG, oi, cMassShared);
      await mkRoll(`OT-R-${i}`, oi, cMassShared, 10 + i);
    }
    const extCartela = (await q(
      "INSERT INTO cartela_labels(company_id,serial_no,title,art_code,design_no,fabric_item_id,external_kind,colour) VALUES ($1,'EXT-235','كارتيلة خارجية','EXT','999',NULL,'STANDALONE','x') RETURNING id",
      [coEG],
    ))[0].id as string;
    await q(
      "INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,name_tr,fabric_color_id,sort_order) VALUES ($1,$2,1,'M1','EXT-235-M1','كريمي مشترك','',$3,1)",
      [coEG, extCartela, cMassShared],
    );

    // ── 7) Conflicting import sources (2 distinct rows linked via created_roll_id + matching-meter unlinked row) ──
    const itemConflictSrc = await mkItem('CONFLICT SRC FABRIC', 'CS-707', '707');
    const cCS = await fc('رمادي', 'V5');
    const rCS = await mkRoll('CS-R1', itemConflictSrc, cCS, 42.5);
    await q(
      `INSERT INTO purchase_import_rows(company_id,batch_id,row_no,raw_data,normalized_data,created_roll_id,status)
       VALUES
         ($1,$2,1,'{"itemName":"CONFLICT SRC FABRIC","itemCode":"707","colorName":"رمادي فاتح","colorCode":"V1"}'::jsonb,'{"colorName":"رمادي فاتح","colorCode":"V1"}'::jsonb,$4,'IMPORTED'),
         ($1,$3,1,'{"itemName":"CONFLICT SRC FABRIC","itemCode":"707","colorName":"رمادي غامق","colorCode":"V9"}'::jsonb,'{"colorName":"رمادي غامق","colorCode":"V9"}'::jsonb,$4,'IMPORTED'),
         ($1,$2,2,'{"itemName":"FAKE","itemCode":"999","colorName":"وهمي","colorCode":"Z9","lengthM":42.5}'::jsonb,'{"lengthM":42.5}'::jsonb,NULL,'IMPORTED')`,
      [coEG, batch1, batch2, rCS],
    );

    // ── 8) 3-way cyclic code swap (A->B, B->C, C->A) ──
    const itemSwap = await mkItem('SWAP CYCLE FABRIC', 'SW-808', '808');
    const cSwA = await fc('احمر', 'V1');
    const cSwB = await fc('اصفر', 'V2');
    const cSwC = await fc('وردي', 'V3');
    const rSwA = await mkRoll('SW-A', itemSwap, cSwA, 20);
    const rSwB = await mkRoll('SW-B', itemSwap, cSwB, 25);
    const rSwC = await mkRoll('SW-C', itemSwap, cSwC, 30);
    const l1SW = await cat(null, 'SWAP CYCLE FABRIC', 'SWAP CYCLE FABRIC');
    const l2SW = await cat(l1SW, '808', '808');
    await cat(await cat(l2SW, 'احمر', 'احمر'), 'V1', 'V1');
    await cat(await cat(l2SW, 'اصفر', 'اصفر'), 'V2', 'V2');
    await cat(await cat(l2SW, 'وردي', 'وردي'), 'V3', 'V3');
    const cartSW = (await q(
      "INSERT INTO cartela_labels(company_id,serial_no,title,art_code,design_no,fabric_item_id,external_kind,colour) VALUES ($1,'C-808','كارتيلة 808','SWAP CYCLE FABRIC','808',$2,'TREE','x') RETURNING id",
      [coEG, itemSwap],
    ))[0].id as string;
    await q(
      `INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,name_tr,fabric_color_id,sort_order) VALUES
        ($1,$2,1,'V1','C808-V1','احمر','',$3,1),
        ($1,$2,2,'V2','C808-V2','اصفر','',$4,2),
        ($1,$2,3,'V3','C808-V3','وردي','',$5,3)`,
      [coEG, cartSW, cSwA, cSwB, cSwC],
    );

    // ── 9) Item identity mismatch (item name/code vs import original) + batch items ──
    const itemIdentity = await mkItem('WRONG ITEM NAME', 'WI-909', '909X');
    const cIdCol = await fc('اسود', 'K1');
    const rId = await mkRoll('WI-R1', itemIdentity, cIdCol, 50);
    await q(
      `INSERT INTO purchase_import_rows(company_id,batch_id,row_no,raw_data,normalized_data,created_roll_id,status)
       VALUES ($1,$2,10,'{"itemName":"ORIGINAL ITEM NAME","itemCode":"909","colorName":"اسود","colorCode":"K1"}'::jsonb,'{"itemName":"ORIGINAL ITEM NAME","itemCode":"909","colorName":"اسود","colorCode":"K1"}'::jsonb,$3,'IMPORTED')`,
      [coEG, batch1, rId],
    );

    const itemBatchA = await mkItem('BATCH FABRIC A', 'BA-11', 'BA11');
    const cBA = await fc('نحاسي', 'V1');
    const rBA = await mkRoll('BA-R1', itemBatchA, cBA, 33);
    await q(
      `INSERT INTO purchase_import_rows(company_id,batch_id,row_no,raw_data,normalized_data,created_roll_id,status)
       VALUES ($1,$2,11,'{"itemName":"BATCH FABRIC A","itemCode":"BA11","colorName":"نحاسي لامع","colorCode":"V7"}'::jsonb,'{"itemName":"BATCH FABRIC A","itemCode":"BA11","colorName":"نحاسي لامع","colorCode":"V7"}'::jsonb,$3,'IMPORTED')`,
      [coEG, batch1, rBA],
    );

    const itemBatchB = await mkItem('BATCH FABRIC B', 'BB-22', 'BB22');
    const cBB = await fc('فيروزي', 'V2');
    const rBB = await mkRoll('BB-R1', itemBatchB, cBB, 44);
    await q(
      `INSERT INTO purchase_import_rows(company_id,batch_id,row_no,raw_data,normalized_data,created_roll_id,status)
       VALUES ($1,$2,12,'{"itemName":"BATCH FABRIC B","itemCode":"BB22","colorName":"فيروزي غامق","colorCode":"V5"}'::jsonb,'{"itemName":"BATCH FABRIC B","itemCode":"BB22","colorName":"فيروزي غامق","colorCode":"V5"}'::jsonb,$3,'IMPORTED')`,
      [coEG, batch1, rBB],
    );

    // ── 10) Clean item ──
    const itemClean = await mkItem('CLEAN FABRIC', 'CL-00', 'CL00');
    const cCl = await fc('فضي', 'S1');
    const rCl = await mkRoll('CL-R1', itemClean, cCl, 20);
    const l1Cl = await cat(null, 'CLEAN FABRIC', 'CLEAN FABRIC');
    const l2Cl = await cat(l1Cl, 'CL00', 'CL00');
    await cat(await cat(l2Cl, 'فضي', 'فضي'), 'S1', 'S1');
    await q(
      `INSERT INTO purchase_import_rows(company_id,batch_id,row_no,raw_data,normalized_data,created_roll_id,status)
       VALUES ($1,$2,13,'{"itemName":"CLEAN FABRIC","itemCode":"CL00","colorName":"فضي","colorCode":"S1"}'::jsonb,'{"itemName":"CLEAN FABRIC","itemCode":"CL00","colorName":"فضي","colorCode":"S1"}'::jsonb,$3,'IMPORTED')`,
      [coEG, batch1, rCl],
    );

    // ── 11) TR & SY branch isolation with IDENTICAL names/codes ──
    const itemTR = await mkItem('ONE CARTELA FABRIC', 'OC-101', '101', 'FINISHED', coTR);
    const cTR = await fc('ابيض', 'V6', coTR);
    const rTR = await mkRoll('TR-OC-R1', itemTR, cTR, 55.5, { cid: coTR, wh: whTR });
    const itemSY = await mkItem('ONE CARTELA FABRIC', 'OC-101', '101', 'FINISHED', coSY);
    const cSY = await fc('ابيض', 'V6', coSY);
    const rSY = await mkRoll('SY-OC-R1', itemSY, cSY, 55.5, { cid: coSY, wh: whSY });

    // Snapshot immutable non-target state before operations
    const snapOtherMass = await q(
      `SELECT fr.id, fr.barcode, fr.color_id, fc.name_ar, fc.color_code, fr.length_m::text, fr.unit_cost::text
       FROM fabric_rolls fr JOIN fabric_colors fc ON fc.id = fr.color_id
       WHERE fr.item_id = ANY($1::uuid[]) ORDER BY fr.id`,
      [otherMassItemIds],
    );
    const snapExtCartela = await q('SELECT id, name_ar, color_code, barcode_code, fabric_color_id FROM cartela_label_colors WHERE cartela_label_id = $1', [extCartela]);
    const snapTR = await q('SELECT fr.id, fr.color_id, fc.name_ar, fc.color_code FROM fabric_rolls fr JOIN fabric_colors fc ON fc.id = fr.color_id WHERE fr.company_id = $1', [coTR]);
    const snapSY = await q('SELECT fr.id, fr.color_id, fc.name_ar, fc.color_code FROM fabric_rolls fr JOIN fabric_colors fc ON fc.id = fr.color_id WHERE fr.company_id = $1', [coSY]);
    const snapImportRows = await q('SELECT id, raw_data::text, normalized_data::text, created_roll_id FROM purchase_import_rows WHERE company_id = $1 ORDER BY id', [coEG]);
    const snapInvoiceLine = await q('SELECT id, quantity::text, unit_price::text, metadata::text FROM sales_invoice_lines WHERE invoice_id = $1', [invId]);

    // ═══ TEST 1: Auto-scan & conflict detection + latency ═══
    const t0 = Date.now();
    const scanRes = await eg('GET', '/api/inventory/taxonomy/import-audit/items');
    const scanMs = Date.now() - t0;
    assert.equal(scanRes.statusCode, 200, scanRes.body);
    const scan = scanRes.json().data;
    console.log(`[N-0235 test] scan latency = ${scanMs}ms for ${scan.totals.totalScanned} items`);
    assert.ok(scan.totals.totalScanned >= 12);

    const byId = (id: string) => scan.items.find((x: any) => x.itemId === id);
    assert.ok(byId(item1C).conflictTypes.includes('COLOR_NAME_OR_CODE_MISMATCH'));
    assert.ok(byId(item2C).linkedCartelas.length === 2);
    assert.ok(byId(item0C).conflictTypes.includes('MISSING_IN_TREE_OR_CARTELA'));
    assert.ok(byId(itemOOS), 'out-of-stock 0-roll item MUST appear in scan');
    assert.equal(byId(itemOOS).rollCount, 0);
    assert.ok(byId(itemOOS).conflictTypes.includes('EMPTY_DEF'));
    assert.equal(byId(itemRaw).stage, 'RAW');
    assert.equal(byId(itemFin).stage, 'FINISHED');
    assert.ok(byId(itemMass).sharedColorCount === 1);
    assert.ok(byId(itemMass).conflictTypes.includes('SHARED_OR_DUPLICATE_COLOR'));
    assert.equal(byId(itemConflictSrc).auditStatus, 'MANUAL_REVIEW');
    assert.equal(byId(itemConflictSrc).canBatchCorrect, false);
    assert.ok(byId(itemConflictSrc).conflictTypes.includes('CONFLICTING_IMPORT_SOURCES'));
    assert.ok(byId(itemIdentity).conflictTypes.includes('ITEM_IDENTITY_MISMATCH'));
    assert.equal(byId(itemClean).auditStatus, 'CLEAN');

    // Stage & status filters
    const rawOnly = (await eg('GET', '/api/inventory/taxonomy/import-audit/items?stage=RAW')).json().data.items;
    assert.ok(rawOnly.every((x: any) => x.stage === 'RAW'));
    assert.ok(rawOnly.some((x: any) => x.itemId === itemRaw));
    assert.ok(!rawOnly.some((x: any) => x.itemId === itemFin));

    // Cross-branch isolation on bulk-table (EG token cannot inspect TR item)
    const crossRes = await eg('GET', `/api/inventory/taxonomy/import-audit/items/${itemTR}/bulk-table`);
    assert.equal(crossRes.statusCode, 404);
    assert.equal((await tr('GET', `/api/inventory/taxonomy/import-audit/items/${itemTR}/bulk-table`)).statusCode, 200);
    assert.equal((await sy('GET', `/api/inventory/taxonomy/import-audit/items/${itemSY}/bulk-table`)).statusCode, 200);

    // ═══ TEST 2: RBAC checks ═══
    assert.equal((await vw('GET', '/api/inventory/taxonomy/import-audit/items')).statusCode, 403);
    assert.equal((await vw('POST', `/api/inventory/taxonomy/import-audit/items/${item1C}/bulk-apply`, { rows: [], reason: 'no perm', requestKey: randomUUID() })).statusCode, 403);
    assert.equal((await au('GET', '/api/inventory/taxonomy/import-audit/items')).statusCode, 200);
    assert.equal((await au('POST', `/api/inventory/taxonomy/import-audit/items/${item1C}/bulk-apply`, { rows: [], reason: 'no perm', requestKey: randomUUID() })).statusCode, 403);
    assert.equal((await au('POST', '/api/inventory/taxonomy/import-audit/batch-apply', { items: [{ itemId: itemBatchA }], reason: 'no perm', requestKey: randomUUID() })).statusCode, 403);

    // ═══ TEST 3: Mass shared color auto-isolation (25 other items + external cartela UNTOUCHED!) ═══
    const massTbl = (await eg('GET', `/api/inventory/taxonomy/import-audit/items/${itemMass}/bulk-table`)).json().data;
    const massRow = massTbl.rows.find((r: any) => r.colorId === cMassShared);
    assert.equal(massRow.isShared, true);
    assert.equal(massRow.sharing.otherItems.length, 25);
    assert.equal(massRow.sharing.unlinkedCartelas, 1);

    // Notice: we DO NOT pass isolateShared: true — auto-isolation MUST happen automatically!
    const massPvRes = await eg('POST', `/api/inventory/taxonomy/import-audit/items/${itemMass}/bulk-preview`, {
      rows: [{ rowKey: massRow.rowKey, targetName: 'كريمي معزول', targetCode: 'M9' }],
      targets: { stock: true, tree: true, preserveBarcodes: true },
    });
    assert.equal(massPvRes.statusCode, 200, massPvRes.body);
    const massPv = massPvRes.json().data;
    assert.equal(massPv.ok, true);
    assert.equal(massPv.sharedIsolations.length, 1);

    // STALE_PREVIEW check: mutate roll length temporarily inside savepoint
    await db.query('SAVEPOINT sp_stale');
    await q("UPDATE fabric_rolls SET length_m = 81 WHERE id = $1", [rMassTarget]);
    const staleRes = await eg('POST', `/api/inventory/taxonomy/import-audit/items/${itemMass}/bulk-apply`, {
      rows: [{ rowKey: massRow.rowKey, targetName: 'كريمي معزول', targetCode: 'M9' }],
      targets: { stock: true, tree: true, preserveBarcodes: true },
      previewToken: massPv.previewToken,
      reason: 'اختبار المعاينة القديمة',
      requestKey: randomUUID(),
    });
    assert.equal(staleRes.statusCode, 409);
    await db.query('ROLLBACK TO SAVEPOINT sp_stale');

    const massReqKey = randomUUID();
    const massApplyRes = await eg('POST', `/api/inventory/taxonomy/import-audit/items/${itemMass}/bulk-apply`, {
      rows: [{ rowKey: massRow.rowKey, targetName: 'كريمي معزول', targetCode: 'M9' }],
      targets: { stock: true, tree: true, preserveBarcodes: true },
      previewToken: massPv.previewToken,
      reason: 'عزل تلقائي للون المشترك مع 25 خامة',
      requestKey: massReqKey,
    });
    assert.equal(massApplyRes.statusCode, 200, massApplyRes.body);
    assert.equal(massApplyRes.json().data.duplicate, false);

    // Idempotent duplicate requestKey
    const massDupRes = await eg('POST', `/api/inventory/taxonomy/import-audit/items/${itemMass}/bulk-apply`, {
      rows: [{ rowKey: massRow.rowKey, targetName: 'كريمي معزول', targetCode: 'M9' }],
      targets: { stock: true, tree: true, preserveBarcodes: true },
      previewToken: massPv.previewToken,
      reason: 'عزل تلقائي للون المشترك مع 25 خامة',
      requestKey: massReqKey,
    });
    assert.equal(massDupRes.statusCode, 200);
    assert.equal(massDupRes.json().data.duplicate, true);

    // Verify target roll got a BRAND NEW isolated color_id while shared color & all 25 other items are 100% untouched!
    const massRollAfter = (await q('SELECT color_id, barcode, length_m::text FROM fabric_rolls WHERE id = $1', [rMassTarget]))[0];
    assert.notEqual(massRollAfter.color_id, cMassShared);
    assert.equal(massRollAfter.barcode, 'MT-R1');
    const sharedOrigAfter = (await q('SELECT name_ar, color_code FROM fabric_colors WHERE id = $1', [cMassShared]))[0];
    assert.equal(sharedOrigAfter.name_ar, 'كريمي مشترك');
    assert.equal(sharedOrigAfter.color_code, 'M1');
    const afterOtherMass = await q(
      `SELECT fr.id, fr.barcode, fr.color_id, fc.name_ar, fc.color_code, fr.length_m::text, fr.unit_cost::text
       FROM fabric_rolls fr JOIN fabric_colors fc ON fc.id = fr.color_id
       WHERE fr.item_id = ANY($1::uuid[]) ORDER BY fr.id`,
      [otherMassItemIds],
    );
    assert.deepEqual(afterOtherMass, snapOtherMass);
    assert.deepEqual(await q('SELECT id, name_ar, color_code, barcode_code, fabric_color_id FROM cartela_label_colors WHERE cartela_label_id = $1', [extCartela]), snapExtCartela);

    // ═══ TEST 4: 2-cartela atomic sync + barcode preservation ═══
    const t2C = (await eg('GET', `/api/inventory/taxonomy/import-audit/items/${item2C}/bulk-table`)).json().data;
    const r2Row = t2C.rows.find((r: any) => r.colorId === c2C);
    const pv2C = (await eg('POST', `/api/inventory/taxonomy/import-audit/items/${item2C}/bulk-preview`, {
      rows: [{ rowKey: r2Row.rowKey, targetName: 'بني غامق', targetCode: 'V8' }],
      targets: { stock: true, tree: true, cartelaIds: [cart2A, cart2B], preserveBarcodes: true },
    })).json().data;
    assert.equal(pv2C.ok, true);
    assert.equal(pv2C.cartelaUpdates.length, 2);
    const ap2C = await eg('POST', `/api/inventory/taxonomy/import-audit/items/${item2C}/bulk-apply`, {
      rows: [{ rowKey: r2Row.rowKey, targetName: 'بني غامق', targetCode: 'V8' }],
      targets: { stock: true, tree: true, cartelaIds: [cart2A, cart2B], preserveBarcodes: true },
      previewToken: pv2C.previewToken,
      reason: 'تحديث كارتيلتين معاً',
      requestKey: randomUUID(),
    });
    assert.equal(ap2C.statusCode, 200, ap2C.body);
    const c2AAfter = (await q('SELECT name_ar, color_code, barcode_code FROM cartela_label_colors WHERE id = $1', [cc2A]))[0];
    const c2BAfter = (await q('SELECT name_ar, color_code, barcode_code FROM cartela_label_colors WHERE id = $1', [cc2B]))[0];
    assert.deepEqual(c2AAfter, { name_ar: 'بني غامق', color_code: 'V8', barcode_code: 'C202A-V2' });
    assert.deepEqual(c2BAfter, { name_ar: 'بني غامق', color_code: 'V8', barcode_code: 'C202B-V2' });

    // ═══ TEST 5: 3-way cyclic swap (V1->V2, V2->V3, V3->V1) ═══
    const tSw = (await eg('GET', `/api/inventory/taxonomy/import-audit/items/${itemSwap}/bulk-table`)).json().data;
    const swRowA = tSw.rows.find((r: any) => r.colorId === cSwA);
    const swRowB = tSw.rows.find((r: any) => r.colorId === cSwB);
    const swRowC = tSw.rows.find((r: any) => r.colorId === cSwC);
    const swRowsPayload = [
      { rowKey: swRowA.rowKey, targetName: 'احمر', targetCode: 'V2' },
      { rowKey: swRowB.rowKey, targetName: 'اصفر', targetCode: 'V3' },
      { rowKey: swRowC.rowKey, targetName: 'وردي', targetCode: 'V1' },
    ];
    const pvSw = (await eg('POST', `/api/inventory/taxonomy/import-audit/items/${itemSwap}/bulk-preview`, {
      rows: swRowsPayload,
      targets: { stock: true, tree: true, cartelaIds: [cartSW], preserveBarcodes: true },
    })).json().data;
    assert.equal(pvSw.ok, true, JSON.stringify(pvSw));
    const apSw = await eg('POST', `/api/inventory/taxonomy/import-audit/items/${itemSwap}/bulk-apply`, {
      rows: swRowsPayload,
      targets: { stock: true, tree: true, cartelaIds: [cartSW], preserveBarcodes: true },
      previewToken: pvSw.previewToken,
      reason: 'تبديل دائري ثلاثي للأكواد',
      requestKey: randomUUID(),
    });
    assert.equal(apSw.statusCode, 200, apSw.body);
    const swAfter = await q(
      'SELECT fr.barcode, fc.name_ar, fc.color_code FROM fabric_rolls fr JOIN fabric_colors fc ON fc.id = fr.color_id WHERE fr.id = ANY($1::uuid[]) ORDER BY fr.barcode',
      [[rSwA, rSwB, rSwC]],
    );
    assert.deepEqual(swAfter.map((x) => `${x.barcode}:${x.name_ar}:${x.color_code}`), [
      'SW-A:احمر:V2', 'SW-B:اصفر:V3', 'SW-C:وردي:V1',
    ]);

    // ═══ TEST 6: 1-cartela decision differing from import original + anti-resurrection + undo + re-approve + reopen ═══
    const t1C = (await eg('GET', `/api/inventory/taxonomy/import-audit/items/${item1C}/bulk-table`)).json().data;
    const r1CRow = t1C.rows.find((r: any) => r.colorId === c1CW);
    // Original was «ابيض ثلجي V1», user approves «ابيض معتمد V7»!
    const pv1C = (await eg('POST', `/api/inventory/taxonomy/import-audit/items/${item1C}/bulk-preview`, {
      rows: [{ rowKey: r1CRow.rowKey, targetName: 'ابيض معتمد', targetCode: 'V7' }],
      targets: { stock: true, tree: true, cartelaIds: [cart1C], preserveBarcodes: true },
    })).json().data;
    assert.equal(pv1C.ok, true);
    const ap1C = await eg('POST', `/api/inventory/taxonomy/import-audit/items/${item1C}/bulk-apply`, {
      rows: [{ rowKey: r1CRow.rowKey, targetName: 'ابيض معتمد', targetCode: 'V7' }],
      targets: { stock: true, tree: true, cartelaIds: [cart1C], preserveBarcodes: true },
      previewToken: pv1C.previewToken,
      reason: 'قرار المستخدم المعتمد وفق الكارتيلة الفعلية',
      requestKey: randomUUID(),
    });
    assert.equal(ap1C.statusCode, 200, ap1C.body);
    const opId1C = ap1C.json().data.operationId as string;

    // Re-scan: item1C MUST now be APPROVED_RESOLVED (hidden from OPEN, shown under APPROVED_RESOLVED)!
    const openAfter1C = (await eg('GET', '/api/inventory/taxonomy/import-audit/items?status=OPEN')).json().data.items;
    assert.ok(!openAfter1C.some((x: any) => x.itemId === item1C), 'approved item must NOT remain in OPEN');
    const resolvedList = (await eg('GET', '/api/inventory/taxonomy/import-audit/items?status=APPROVED_RESOLVED')).json().data.items;
    assert.ok(resolvedList.some((x: any) => x.itemId === item1C), 'approved item MUST appear in APPROVED_RESOLVED');

    // Verify all 4 repair/sync services SKIP approved roll r1C!
    const corrPlan = await planCorrection(coEG, { batchIds: [batch1], onlyRollIds: [r1C] }, fakeClient as never);
    assert.equal(corrPlan.eligibleRolls, 0, 'planCorrection must skip approved roll');

    const rollRepair = await repairImportRollColors(fakeClient as never, { companyId: coEG, batchId: batch1, barcodes: ['OC-R1'], dryRun: false });
    assert.equal(rollRepair.updated, 0, 'repairImportRollColors must NOT revert approved roll');

    const stockRepair = await repairStockImportItems(poolAdapter as never, { companyId: coEG, batchId: batch1, dryRun: false });
    assert.ok(!stockRepair.rows.some((x: any) => x.barcode === 'OC-R1' && x.action === 'RELOCATED'), 'repairStockImportItems must NOT revert approved roll');

    // Seed two genuine color-mistake dual-stage items sharing the same name (internal_code '8' RAW & '9' FINISHED)
    const brokenRaw = await mkItem('BROKEN DUAL', '8', '505', 'RAW');
    const brokenFin = await mkItem('BROKEN DUAL', '9', '505', 'FINISHED');
    const cBrk = await fc('رملي', 'B1');
    const rBrkRaw = await mkRoll('BRK-R1', brokenRaw, cBrk, 15);
    const rBrkFin = await mkRoll('BRK-F1', brokenFin, cBrk, 20);

    // Run repairImportMaterialCodes across the ENTIRE company (NO materialNameContains narrowing!)
    const codeRepair = await repairImportMaterialCodes(poolAdapter as never, { companyId: coEG, batchId: batch1, dryRun: false });
    assert.ok(!codeRepair.rows.some((x: any) => x.barcode === 'OC-R1' && x.action === 'FIXED'), 'repairImportMaterialCodes must NOT revert approved roll');

    // Valid existing dual-stage items MUST keep their exact internal_code and commercial supplier_code='505'
    const dsAfter = await q('SELECT id, internal_code, supplier_code, fabric_stage FROM fabric_items WHERE id = ANY($1::uuid[]) ORDER BY fabric_stage', [[itemRaw, itemFin]]);
    assert.deepEqual(dsAfter.map((x) => [x.fabric_stage, x.internal_code, x.supplier_code]), [
      ['FINISHED', 'DS-505-F', '505'],
      ['RAW', 'DS-505-R', '505'],
    ]);

    // Genuine color-mistake dual-stage items MUST both get repaired with DISTINCT unique internal_codes and NEVER merge
    const brkAfter = await q('SELECT id, internal_code, supplier_code, fabric_stage FROM fabric_items WHERE id = ANY($1::uuid[]) ORDER BY fabric_stage', [[brokenRaw, brokenFin]]);
    assert.equal(brkAfter.length, 2);
    assert.notEqual(brkAfter[0].internal_code, brkAfter[1].internal_code, 'dual-stage repaired items must have unique internal codes');
    assert.match(brkAfter[0].internal_code, /^IMP-AUTO-BROKEN-DUAL/);
    assert.match(brkAfter[1].internal_code, /^IMP-AUTO-BROKEN-DUAL/);
    assert.equal(brkAfter[0].supplier_code, '505', 'commercial supplier_code must be preserved');
    assert.equal(brkAfter[1].supplier_code, '505', 'commercial supplier_code must be preserved');
    const brkRolls = await q('SELECT barcode, item_id FROM fabric_rolls WHERE id = ANY($1::uuid[]) ORDER BY barcode', [[rBrkRaw, rBrkFin]]);
    assert.deepEqual(brkRolls.map((x) => [x.barcode, x.item_id]), [['BRK-F1', brokenFin], ['BRK-R1', brokenRaw]]);

    // Dual-stage import & re-import across all 3 branches (EG, TR, SY) with identical name + commercial/design code
    for (const [label, cid] of [['EG', coEG], ['TR', coTR], ['SY', coSY]] as const) {
      const mkPrep = (stage: 'RAW' | 'FINISHED') => ({
        materialName: 'DUAL IMPORT TEST',
        materialCode: '505',
        matchByCode: '505',
        resolvedInternalCode: '505',
        fabricStage: stage,
        unit: 'meter',
      });
      const r1 = await ensureItem(fakeClient as never, cid, null, mkPrep('RAW') as never, 1);
      const f1 = await ensureItem(fakeClient as never, cid, null, mkPrep('FINISHED') as never, 2);
      assert.equal(r1.created, true, `${label} RAW created`);
      assert.equal(f1.created, true, `${label} FINISHED created`);
      assert.notEqual(r1.id, f1.id, `${label} RAW and FINISHED must never merge`);
      const rowsStage = await q('SELECT id, internal_code, supplier_code, fabric_stage FROM fabric_items WHERE id = ANY($1::uuid[]) ORDER BY fabric_stage', [[r1.id, f1.id]]);
      assert.notEqual(rowsStage[0].internal_code, rowsStage[1].internal_code, `${label} internal codes must be unique`);
      assert.equal(rowsStage[0].supplier_code, '505', `${label} FINISHED keeps commercial code 505`);
      assert.equal(rowsStage[1].supplier_code, '505', `${label} RAW keeps commercial code 505`);
      // Re-importing each stage hits its OWN item (zero merge, zero collision)
      const r2 = await ensureItem(fakeClient as never, cid, null, mkPrep('RAW') as never, 3);
      const f2 = await ensureItem(fakeClient as never, cid, null, mkPrep('FINISHED') as never, 4);
      assert.equal(r2.id, r1.id, `${label} re-import RAW hits RAW`);
      assert.equal(f2.id, f1.id, `${label} re-import FINISHED hits FINISHED`);
      // Direct resolver check for a third stage-aware candidate
      const nextCode = await resolveFabricItemInternalCode(fakeClient as never, cid, 'DUAL IMPORT TEST', '505', 'RAW');
      assert.ok(nextCode && nextCode !== rowsStage[0].internal_code && nextCode !== rowsStage[1].internal_code, `${label} resolveFabricItemInternalCode must stay collision-free`);
    }

    // Verify roll r1C stayed «ابيض معتمد V7» with status RESERVED, barcode OC-R1, cost 111.50
    const r1Check = (await q(
      'SELECT fr.barcode, fr.status, fr.unit_cost::text, fr.length_m::text, fc.name_ar, fc.color_code FROM fabric_rolls fr JOIN fabric_colors fc ON fc.id = fr.color_id WHERE fr.id = $1',
      [r1C],
    ))[0];
    assert.equal(r1Check.barcode, 'OC-R1');
    assert.equal(r1Check.status, 'RESERVED');
    assert.equal(Number(r1Check.unit_cost), 111.5);
    assert.equal(Number(r1Check.length_m), 55.5);
    assert.equal(r1Check.name_ar, 'ابيض معتمد');
    assert.equal(r1Check.color_code, 'V7');
    assert.equal((await q('SELECT barcode_code FROM cartela_label_colors WHERE id = $1', [cc1C]))[0].barcode_code, 'C101-V6');

    // Undo operation -> restores state & re-opens conflict!
    const undoRes = await eg('POST', `/api/inventory/taxonomy/operations/${opId1C}/undo`, {});
    assert.equal(undoRes.statusCode, 200, undoRes.body);
    const r1AfterUndo = (await q('SELECT fc.name_ar, fc.color_code FROM fabric_rolls fr JOIN fabric_colors fc ON fc.id = fr.color_id WHERE fr.id = $1', [r1C]))[0];
    assert.deepEqual(r1AfterUndo, { name_ar: 'ابيض', color_code: 'V6' });
    const scanAfterUndo = (await eg('GET', '/api/inventory/taxonomy/import-audit/items?status=OPEN')).json().data.items;
    assert.ok(scanAfterUndo.some((x: any) => x.itemId === item1C), 'undone item must reopen in OPEN');

    // Re-approve again!
    const t1CAgain = (await eg('GET', `/api/inventory/taxonomy/import-audit/items/${item1C}/bulk-table`)).json().data;
    const r1CAgain = t1CAgain.rows.find((r: any) => r.colorId === c1CW);
    const pv1CAgain = (await eg('POST', `/api/inventory/taxonomy/import-audit/items/${item1C}/bulk-preview`, {
      rows: [{ rowKey: r1CAgain.rowKey, targetName: 'ابيض معتمد', targetCode: 'V7' }],
      targets: { stock: true, tree: true, cartelaIds: [cart1C], preserveBarcodes: true },
    })).json().data;
    const ap1CAgain = await eg('POST', `/api/inventory/taxonomy/import-audit/items/${item1C}/bulk-apply`, {
      rows: [{ rowKey: r1CAgain.rowKey, targetName: 'ابيض معتمد', targetCode: 'V7' }],
      targets: { stock: true, tree: true, cartelaIds: [cart1C], preserveBarcodes: true },
      previewToken: pv1CAgain.previewToken,
      reason: 'إعادة اعتماد بعد التراجع',
      requestKey: randomUUID(),
    });
    assert.equal(ap1CAgain.statusCode, 200);

    // Introduce actual NEW divergence -> MUST transition to REOPENED!
    await db.query('SAVEPOINT sp_reopen');
    const cNewDiv = await fc('رمادي جديد', 'Z9');
    await mkRoll('OC-R-NEW', item1C, cNewDiv, 12.0);
    const reopenedItems = (await eg('GET', '/api/inventory/taxonomy/import-audit/items?status=REOPENED')).json().data.items;
    assert.ok(reopenedItems.some((x: any) => x.itemId === item1C), 'new divergence after approval MUST reopen item as REOPENED');
    await db.query('ROLLBACK TO SAVEPOINT sp_reopen');

    // ═══ TEST 7: Item identity edit (0-cartela itemIdentity) + tree chain auto-create + undo ═══
    const tId = (await eg('GET', `/api/inventory/taxonomy/import-audit/items/${itemIdentity}/bulk-table`)).json().data;
    const pvId = (await eg('POST', `/api/inventory/taxonomy/import-audit/items/${itemIdentity}/bulk-preview`, {
      rows: [],
      itemPatch: { name: 'ORIGINAL ITEM NAME', code: '909' },
      targets: { stock: true, tree: true, preserveBarcodes: true },
    })).json().data;
    assert.equal(pvId.ok, true);
    assert.equal(pvId.itemPatch.oldName, 'WRONG ITEM NAME');
    assert.equal(pvId.itemPatch.newName, 'ORIGINAL ITEM NAME');
    assert.equal(pvId.needsTreeChainCreate, true);
    const apId = await eg('POST', `/api/inventory/taxonomy/import-audit/items/${itemIdentity}/bulk-apply`, {
      rows: [],
      itemPatch: { name: 'ORIGINAL ITEM NAME', code: '909' },
      targets: { stock: true, tree: true, preserveBarcodes: true },
      previewToken: pvId.previewToken,
      reason: 'تصحيح اسم وكود الخامة وإنشاء عقد الشجرة',
      requestKey: randomUUID(),
    });
    assert.equal(apId.statusCode, 200, apId.body);
    const idAfter = (await q('SELECT name, supplier_code FROM fabric_items WHERE id = $1', [itemIdentity]))[0];
    assert.deepEqual(idAfter, { name: 'ORIGINAL ITEM NAME', supplier_code: '909' });
    // Undo item identity edit
    assert.equal((await eg('POST', `/api/inventory/taxonomy/operations/${apId.json().data.operationId}/undo`, {})).statusCode, 200);
    const idUndone = (await q('SELECT name, supplier_code FROM fabric_items WHERE id = $1', [itemIdentity]))[0];
    assert.deepEqual(idUndone, { name: 'WRONG ITEM NAME', supplier_code: '909X' });

    // ═══ TEST 8: Multi-item batch correction (excludes conflicting-source item cleanly!) ═══
    const batchPvRes = await eg('POST', '/api/inventory/taxonomy/import-audit/batch-preview', {
      itemIds: [itemBatchA, itemBatchB, itemConflictSrc],
    });
    assert.equal(batchPvRes.statusCode, 200, batchPvRes.body);
    const batchPv = batchPvRes.json().data;
    assert.equal(batchPv.eligibleCount, 2);
    assert.equal(batchPv.excludedCount, 1);
    const eligBatch = batchPv.items.filter((x: any) => x.eligible);
    const batchApRes = await eg('POST', '/api/inventory/taxonomy/import-audit/batch-apply', {
      items: eligBatch.map((x: any) => ({ itemId: x.itemId, previewToken: x.previewToken })),
      reason: 'تصحيح جماعي للخامات المؤكدة فقط',
      requestKey: randomUUID(),
    });
    assert.equal(batchApRes.statusCode, 200, batchApRes.body);
    assert.equal(batchApRes.json().data.totalItems, 2);
    const baCol = (await q('SELECT fc.name_ar, fc.color_code FROM fabric_rolls fr JOIN fabric_colors fc ON fc.id = fr.color_id WHERE fr.id = $1', [rBA]))[0];
    const bbCol = (await q('SELECT fc.name_ar, fc.color_code FROM fabric_rolls fr JOIN fabric_colors fc ON fc.id = fr.color_id WHERE fr.id = $1', [rBB]))[0];
    assert.deepEqual(baCol, { name_ar: 'نحاسي لامع', color_code: 'V7' });
    assert.deepEqual(bbCol, { name_ar: 'فيروزي غامق', color_code: 'V5' });

    // ═══ TEST 9: Final global data integrity & cross-branch untouched checks ═══
    assert.deepEqual(await q('SELECT fr.id, fr.color_id, fc.name_ar, fc.color_code FROM fabric_rolls fr JOIN fabric_colors fc ON fc.id = fr.color_id WHERE fr.company_id = $1', [coTR]), snapTR);
    assert.deepEqual(await q('SELECT fr.id, fr.color_id, fc.name_ar, fc.color_code FROM fabric_rolls fr JOIN fabric_colors fc ON fc.id = fr.color_id WHERE fr.company_id = $1', [coSY]), snapSY);
    assert.deepEqual(await q('SELECT id, raw_data::text, normalized_data::text, created_roll_id FROM purchase_import_rows WHERE company_id = $1 ORDER BY id', [coEG]), snapImportRows);
    const invAfter = await q('SELECT id, quantity::text, unit_price::text, metadata FROM sales_invoice_lines WHERE invoice_id = $1', [invId]);
    assert.equal(invAfter.length, 1);
    assert.equal(invAfter[0].id, snapInvoiceLine[0].id);
    assert.equal(invAfter[0].quantity, '5.000');
    assert.equal(invAfter[0].unit_price, '100.0000');
    assert.equal(invAfter[0].metadata.origColor, 'V6');
    assert.equal(invAfter[0].metadata.colorCode, 'V6');
    assert.equal(invAfter[0].metadata.colorName, 'ابيض');
    assert.ok(invAfter[0].metadata.taxonomySnapshotAt, 'historical snapshot must be preserved before taxonomy change');
    assert.equal((await q('SELECT length_m::text, actual_weight_kg::text FROM fabric_rolls WHERE id = $1', [r0C]))[0].actual_weight_kg, '30.000');

    console.log('[N-0235 test] ALL SCENARIOS PASSED ✅');
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    setPoolOverrideForTests(null);
    await db.end();
  }
});
