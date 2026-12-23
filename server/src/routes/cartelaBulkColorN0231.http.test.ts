import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../app.js';
import { setPoolOverrideForTests } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { ensureVariant } from '../services/fabricTaxonomyService.js';
import { findOrCreateColor } from '../services/purchaseInvoiceService.js';
import { resolveFabricColorForImport } from '../utils/importColorResolver.js';
import { resolveFabricClassificationWithClient } from '../services/fabricClassificationService.js';
import { syncCategoriesFromMaterials } from '../services/fabricCategorySyncService.js';

const testDbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgresql://postgres@127.0.0.1:55483/clotex_manufacturing_test';

test('N-0231 bulk color correction: SUMMER VELOURA 266005 cartela 0188 — originals, empty defs, cyclic swaps, shared isolation, cartela add, stale preview, undo/reapply, future receiving/import/sync independence', {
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
      if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp_n231_${++sp}`);
      if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp_n231_${sp--}`);
      if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp_n231_${sp--}`);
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

    const co = randomUUID();
    const coOther = randomUUID();
    const admId = randomUUID();
    const viewerId = randomUUID();
    const editorId = randomUUID();
    const wh = randomUUID();
    const custId = randomUUID();

    await q(
      "INSERT INTO companies(id,name,code,is_active,default_currency_code) VALUES ($1,'فرع مصر (اختبار N-0231)',$3,true,'EGP'),($2,'فرع آخر (اختبار)',$4,true,'SYP')",
      [co, coOther, `EG${co.slice(0, 6)}`, `SY${coOther.slice(0, 6)}`],
    );
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    await setCompanyActivationStatus(fakeClient as never, coOther, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    await q(
      "INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$4,'adm231','x','admin',true,'مدير'),($2,$4,'vw231','x','viewer',true,'مشاهد'),($3,$4,'ed231','x','accountant',true,'محرر بلا اعتماد')",
      [admId, viewerId, editorId, co],
    );
    await q("INSERT INTO warehouses(id,company_id,name,code) VALUES ($1,$2,'مخزن جاهز مصر','W231')", [wh, co]);
    await q("INSERT INTO customers(id,company_id,name,code) VALUES ($1,$2,'عميل اختباري','CUST231')", [custId, co]);

    const tAdm = signAuthToken({ sub: admId, companyId: co, username: 'adm231', role: 'admin', permissions: [], isPlatformAdmin: false });
    const tVw = signAuthToken({ sub: viewerId, companyId: co, username: 'vw231', role: 'viewer', permissions: [], isPlatformAdmin: false });
    const tEd = signAuthToken({ sub: editorId, companyId: co, username: 'ed231', role: 'accountant', permissions: ['taxonomy.edit', 'taxonomy.move', 'taxonomy.audit'], isPlatformAdmin: false });

    const call = (tok: string) => async (method: string, path: string, payload?: unknown) =>
      app.inject({ method: method as any, url: path, headers: { authorization: `Bearer ${tok}` }, payload: payload as any });
    const adm = call(tAdm);
    const vw = call(tVw);
    const ed = call(tEd);

    const cat = async (p: string | null, code: string, name: string, stage: string | null = 'FINISHED', cid = co) =>
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,$2,$3,$4,$5,true) RETURNING id', [cid, p, code, name, stage]))[0].id as string;
    const fc = async (n: string, c: string, cid: string | null = co, active = true) =>
      (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,$2,'',$3,$4) RETURNING id", [cid, n, c, active]))[0].id as string;

    // ── Synthetic fixture: SUMMER VELOURA – 266005 – كارتيلة 0188 – فرع مصر ──
    const svL1 = await cat(null, 'SUMMER VELOURA', 'SUMMER VELOURA');
    const svL2 = await cat(svL1, '266005', '266005');
    const l3White = await cat(svL2, 'ابيض', 'ابيض');
    const l4WhiteV6 = await cat(l3White, 'V6', 'V6');
    const l3Cashmere = await cat(svL2, 'كشمير', 'كشمير');
    const l4CashmereV1 = await cat(l3Cashmere, 'V1', 'V1');
    const l3Black = await cat(svL2, 'اسود', 'اسود');
    const l4BlackV2 = await cat(l3Black, 'V2', 'V2');
    // Empty tree definition (0 rolls)
    const l3Olive = await cat(svL2, 'زيتي', 'زيتي');
    const l4OliveV10 = await cat(l3Olive, 'V10', 'V10');

    const itemSV = (await q(
      "INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,'SV-266005','266005','SUMMER VELOURA','FINISHED',true) RETURNING id",
      [co],
    ))[0].id as string;
    const itemSimli = (await q(
      "INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,'SS-261902','261902','SIMLI SANEL','FINISHED',true) RETURNING id",
      [co],
    ))[0].id as string;
    const itemRutina = (await q(
      "INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,'RT-MQ','مقلم','RUTINA','FINISHED',true) RETURNING id",
      [co],
    ))[0].id as string;

    // Shared color: ابيض V6 shared across SUMMER VELOURA, SIMLI SANEL, RUTINA, and unlinked cartela
    const cWhiteV6Shared = await fc('ابيض', 'V6', co);
    const cCashmereV1 = await fc('كشمير', 'V1', co);
    const cBlackV2 = await fc('اسود', 'V2', co);
    const cBeigeV4 = await fc('بيج', 'V4', co); // missing in tree & cartela
    const cEmptyVarV9 = await fc('لبني', 'V9', co); // empty variant (0 rolls)
    const cGlobalV7 = await fc('رمادي', 'V7', null); // global color (company_id IS NULL)

    // Ensure variants
    const vSVWhiteV6 = await ensureVariant(fakeClient as never, co, itemSV, cWhiteV6Shared);
    const vSVEmptyV9 = await ensureVariant(fakeClient as never, co, itemSV, cEmptyVarV9);
    await ensureVariant(fakeClient as never, co, itemSimli, cWhiteV6Shared);
    await ensureVariant(fakeClient as never, co, itemRutina, cWhiteV6Shared);

    // Import batch & rows (strictly created_roll_id linked!)
    const batchId = (await q(
      "INSERT INTO purchase_import_batches(company_id,file_name,status) VALUES ($1,'old_erp_sv.xlsx','CONFIRMED') RETURNING id",
      [co],
    ))[0].id as string;

    const mkRoll = async (bc: string, it: string, cl: string, len: number, opts: { status?: string; basis?: string; cost?: number; rollNo?: string } = {}) =>
      (await q(
        `INSERT INTO fabric_rolls(company_id,barcode,roll_no,item_id,color_id,warehouse_id,length_m,entry_basis,status,unit_cost,currency_code)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'EGP') RETURNING id`,
        [co, bc, opts.rollNo ?? bc, it, cl, wh, len, opts.basis ?? 'LENGTH', opts.status ?? 'AVAILABLE', opts.cost ?? 125.5],
      ))[0].id as string;

    const rSvWhite1 = await mkRoll('SV-R1', itemSV, cWhiteV6Shared, 50.0, { rollNo: 'R01' });
    const rSvWhite2 = await mkRoll('SV-R2', itemSV, cWhiteV6Shared, 45.0, { status: 'RESERVED', rollNo: 'R02' });
    const rSvCash1 = await mkRoll('SV-R3', itemSV, cCashmereV1, 60.0, { rollNo: 'R03' });
    const rSvBlack1 = await mkRoll('SV-R4', itemSV, cBlackV2, 42.5, { rollNo: 'R04' }); // NO import row linked!
    const rSvBeige1 = await mkRoll('SV-R5', itemSV, cBeigeV4, 28.0, { basis: 'WEIGHT', rollNo: 'R05' });
    const rSvGlobal1 = await mkRoll('SV-R6', itemSV, cGlobalV7, 30.0, { rollNo: 'R06' });
    // Rolls belonging to OTHER items sharing cWhiteV6Shared (MUST NEVER BE AFFECTED!)
    const rSimli1 = await mkRoll('SS-R1', itemSimli, cWhiteV6Shared, 100.0);
    const rRutina1 = await mkRoll('RT-R1', itemRutina, cWhiteV6Shared, 80.0);

    // Import rows: link rSvWhite1 & rSvCash1; insert an UNLINKED row with length=42.5 (same as rSvBlack1!) to prove NO meter-based guessing!
    await q(
      `INSERT INTO purchase_import_rows(company_id,batch_id,row_no,raw_data,normalized_data,created_roll_id,status)
       VALUES
         ($1,$2,1,'{"colorName":"ابيض","colorCode":"V1"}'::jsonb,'{}'::jsonb,$3,'IMPORTED'),
         ($1,$2,2,'{"colorName":"كشمير","colorCode":"V2"}'::jsonb,'{}'::jsonb,$4,'IMPORTED'),
         ($1,$2,3,'{"colorName":"لون-وهمي-بالمتر","colorCode":"V99","lengthM":42.5}'::jsonb,'{"lengthM":42.5}'::jsonb,NULL,'IMPORTED')`,
      [co, batchId, rSvWhite1, rSvCash1],
    );

    // Historical sales invoice line referencing rSvWhite1
    const invId = (await q(
      "INSERT INTO sales_invoices(company_id,invoice_no,customer_id,currency_code,subtotal,total_amount,invoice_date) VALUES ($1,'SI-231',$2,'EGP',1000,1000,CURRENT_DATE) RETURNING id",
      [co, custId],
    ))[0].id as string;
    const invLineId = (await q(
      "INSERT INTO sales_invoice_lines(company_id,invoice_id,line_no,fabric_roll_id,fabric_item_id,description,quantity,unit,unit_price,line_total,metadata) VALUES ($1,$2,1,$3,$4,'فاتورة أصلية',10,'meter',100,1000,'{}'::jsonb) RETURNING id",
      [co, invId, rSvWhite1, itemSV],
    ))[0].id as string;

    // Primary cartela 0188 + secondary linked cartela 0189 (excluded) + unlinked external cartela
    const cartela0188 = (await q(
      "INSERT INTO cartela_labels(company_id,serial_no,title,art_code,design_no,fabric_item_id,external_kind,colour) VALUES ($1,'0188','SUMMER VELOURA 0188','SUMMER VELOURA','266005',$2,'TREE','x') RETURNING id",
      [co, itemSV],
    ))[0].id as string;
    const cartela0189 = (await q(
      "INSERT INTO cartela_labels(company_id,serial_no,title,art_code,design_no,fabric_item_id,fabric_variant_id,external_kind,colour) VALUES ($1,'0189','SUMMER VELOURA نسخة','SUMMER VELOURA','266005',$2,$3,'TREE','x') RETURNING id",
      [co, itemSV, vSVWhiteV6],
    ))[0].id as string;
    const unlinkedCartela = (await q(
      "INSERT INTO cartela_labels(company_id,serial_no,title,art_code,design_no,fabric_item_id,external_kind,colour) VALUES ($1,'EXT-99','كارتيلة خارجية','EXT','9999',NULL,'STANDALONE','x') RETURNING id",
      [co],
    ))[0].id as string;
    await q(
      `INSERT INTO cartela_stock_reviews(cartela_id,company_id,approved,approved_keys) VALUES ($1,$2,true,'[]'::jsonb)`,
      [cartela0189, co],
    );

    const ccW6 = (await q(
      "INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,name_tr,fabric_color_id,sort_order) VALUES ($1,$2,1,'V6','0188-V6','ابيض','',$3,1) RETURNING id",
      [co, cartela0188, cWhiteV6Shared],
    ))[0].id as string;
    const ccC1 = (await q(
      "INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,name_tr,fabric_color_id,sort_order) VALUES ($1,$2,2,'V1','0188-V1','كشمير','',$3,2) RETURNING id",
      [co, cartela0188, cCashmereV1],
    ))[0].id as string;
    const ccB2 = (await q(
      "INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,name_tr,fabric_color_id,sort_order) VALUES ($1,$2,3,'V2','0188-V2','اسود','',$3,3) RETURNING id",
      [co, cartela0188, cBlackV2],
    ))[0].id as string;
    const cc0189W6 = (await q(
      "INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,name_tr,fabric_color_id,sort_order) VALUES ($1,$2,1,'V6','0189-V6','ابيض','',$3,1) RETURNING id",
      [co, cartela0189, cWhiteV6Shared],
    ))[0].id as string;
    const ccExtW6 = (await q(
      "INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,name_tr,fabric_color_id,sort_order) VALUES ($1,$2,1,'V6','EXT-99-V6','ابيض','',$3,1) RETURNING id",
      [co, unlinkedCartela, cWhiteV6Shared],
    ))[0].id as string;

    // 1) Load bulk table & verify originals (NO meter guessing!), empty defs, and shared badges
    const tRes = await adm('GET', `/api/cartela/${cartela0188}/stock-reconcile/bulk-table`);
    assert.equal(tRes.statusCode, 200, tRes.body);
    const table = tRes.json().data;
    assert.equal(table.item.id, itemSV);
    assert.equal(table.cartela.serialNo, '0188');

    const byColor = (cid: string) => table.rows.find((r: any) => r.colorId === cid);
    const rowW6 = byColor(cWhiteV6Shared);
    const rowC1 = byColor(cCashmereV1);
    const rowB2 = byColor(cBlackV2);
    const rowBeige = byColor(cBeigeV4);
    const rowGlob = byColor(cGlobalV7);
    const rowEmptyVar = byColor(cEmptyVarV9);
    const rowEmptyTree = table.rows.find((r: any) => r.tree?.l4Id === l4OliveV10);

    assert.equal(rowW6.originalImport.hasSource, true);
    assert.match(rowW6.originalImport.label, /ابيض V1/);
    assert.equal(rowW6.isShared, true);
    assert.ok(rowW6.sharing.otherItems.some((o: any) => o.itemId === itemSimli));
    assert.ok(rowW6.sharing.otherItems.some((o: any) => o.itemId === itemRutina));
    assert.equal(rowW6.sharing.unlinkedCartelas, 1);

    assert.equal(rowC1.originalImport.label, 'كشمير V2');
    // Crucial: rSvBlack1 (42.5m) has NO created_roll_id link — MUST say «غير متوفر» even though unlinked import row has 42.5m!
    assert.equal(rowB2.originalImport.hasSource, false);
    assert.equal(rowB2.originalImport.label, 'غير متوفر');
    assert.equal(rowBeige.stock.kg, 28);
    assert.equal(rowBeige.stock.meters, 0);
    assert.equal(rowBeige.canAddToCartela, true);
    assert.equal(rowGlob.isShared, true);
    assert.equal(rowGlob.sharing.isGlobal, true);
    assert.ok(rowEmptyVar && rowEmptyVar.isEmpty && rowEmptyVar.canDeactivateEmpty);
    assert.ok(rowEmptyTree && rowEmptyTree.isEmpty && rowEmptyTree.canDeactivateEmpty);

    // Roll details panel
    const rollsRes = await adm('GET', `/api/cartela/${cartela0188}/stock-reconcile/bulk-rolls?rowKey=${encodeURIComponent(rowW6.rowKey)}`);
    assert.equal(rollsRes.statusCode, 200);
    assert.equal(rollsRes.json().data.rolls.length, 2);
    assert.equal(rollsRes.json().data.rolls.find((r: any) => r.barcode === 'SV-R1').origCode, 'V1');
    assert.equal(rollsRes.json().data.rolls.find((r: any) => r.barcode === 'SV-R2').origCode, null);

    // 2) RBAC checks
    const sampleRows = [{ rowKey: rowW6.rowKey, targetName: 'ابيض', targetCode: 'V1' }];
    assert.equal((await vw('POST', `/api/cartela/${cartela0188}/stock-reconcile/bulk-preview`, { rows: sampleRows })).statusCode, 403);
    assert.equal((await vw('POST', `/api/cartela/${cartela0188}/stock-reconcile/bulk-apply`, { rows: sampleRows, reason: 'اختبار', requestKey: `vw-${randomUUID()}` })).statusCode, 403);
    assert.equal((await ed('POST', `/api/cartela/${cartela0188}/stock-reconcile/bulk-apply`, { rows: sampleRows, reason: 'اختبار', requestKey: `ed-${randomUUID()}` })).statusCode, 403);

    // 3) Accidental duplicate conflict in final state MUST be blocked
    const dupPreview = await adm('POST', `/api/cartela/${cartela0188}/stock-reconcile/bulk-preview`, {
      rows: [{ rowKey: rowW6.rowKey, targetName: 'ابيض', targetCode: 'V1' }], // clashes with كشمير V1!
      targets: { stock: true, tree: true, cartelaIds: [cartela0188] },
    });
    assert.equal(dupPreview.statusCode, 200);
    assert.equal(dupPreview.json().data.ok, false);
    assert.ok(dupPreview.json().data.conflicts.length > 0);
    const dupApply = await adm('POST', `/api/cartela/${cartela0188}/stock-reconcile/bulk-apply`, {
      rows: [{ rowKey: rowW6.rowKey, targetName: 'ابيض', targetCode: 'V1' }],
      targets: { stock: true, tree: true, cartelaIds: [cartela0188] },
      reason: 'محاولة تعارض مرفوضة',
      requestKey: `dup-${randomUUID()}`,
    });
    assert.equal(dupApply.statusCode, 409);

    // 4) Complex 3-way cyclic swap (V6→V1, V1→V2, V2→V6) + add missing بيج V4 to cartela 0188 + isolate global رمادي V7 + deactivate empty لبني V9 & زيتي V10
    const bulkRows = [
      { rowKey: rowW6.rowKey, targetName: 'ابيض', targetCode: 'V1' },
      { rowKey: rowC1.rowKey, targetName: 'كشمير', targetCode: 'V2' },
      { rowKey: rowB2.rowKey, targetName: 'اسود', targetCode: 'V6' },
      { rowKey: rowBeige.rowKey, targetName: 'بيج', targetCode: 'V4', addToCartela: true },
      { rowKey: rowGlob.rowKey, targetName: 'رمادي', targetCode: 'V7', isolateShared: true },
      { rowKey: rowEmptyVar.rowKey, targetName: 'لبني', targetCode: 'V9', deactivateEmpty: true },
      { rowKey: rowEmptyTree.rowKey, targetName: 'زيتي', targetCode: 'V10', deactivateEmpty: true },
    ];
    const pvRes = await adm('POST', `/api/cartela/${cartela0188}/stock-reconcile/bulk-preview`, {
      rows: bulkRows,
      targets: { stock: true, tree: true, cartelaIds: [cartela0188], preserveBarcodes: true },
    });
    assert.equal(pvRes.statusCode, 200, pvRes.body);
    const pv = pvRes.json().data;
    assert.equal(pv.ok, true, JSON.stringify({ conflicts: pv.conflicts, blockers: pv.blockers }));
    assert.equal(pv.conflicts.length, 0);
    assert.equal(pv.totals.changedRolls, 5); // 2 white + 1 cashmere + 1 black + 1 global gray
    assert.equal(pv.breakdown.reserved, 1);
    assert.equal(pv.cartelaUpdates.length, 3);
    assert.equal(pv.cartelaAdditions.length, 1);
    assert.equal(pv.cartelaAdditions[0].previewBarcode, '0188-V4');
    assert.equal(pv.sharedIsolations.length, 2); // cWhiteV6Shared + cGlobalV7
    assert.equal(pv.excludedCartelas.length, 1);
    assert.equal(pv.excludedCartelas[0].serialNo, '0189');

    // 5) Stale preview guard (409 STALE_PREVIEW)
    const staleApply = await adm('POST', `/api/cartela/${cartela0188}/stock-reconcile/bulk-apply`, {
      rows: bulkRows,
      targets: { stock: true, tree: true, cartelaIds: [cartela0188], preserveBarcodes: true },
      previewToken: 'stale-token-000',
      reason: 'اختبار معاينة قديمة',
      requestKey: `stale-${randomUUID()}`,
    });
    assert.equal(staleApply.statusCode, 409);
    const staleBody = staleApply.json();
    assert.equal(staleBody.code ?? staleBody.error?.code, 'STALE_PREVIEW');

    // 6) Apply atomically + idempotent retry
    const reqKey = `bulk-${randomUUID()}`;
    const applyRes = await adm('POST', `/api/cartela/${cartela0188}/stock-reconcile/bulk-apply`, {
      rows: bulkRows,
      targets: { stock: true, tree: true, cartelaIds: [cartela0188], preserveBarcodes: true },
      previewToken: pv.previewToken,
      reason: 'تصحيح جماعي وتبديل دائري لعينة 0188',
      requestKey: reqKey,
    });
    assert.equal(applyRes.statusCode, 201, applyRes.body);
    const opId = applyRes.json().data.operationId as string;

    const retryRes = await adm('POST', `/api/cartela/${cartela0188}/stock-reconcile/bulk-apply`, {
      rows: bulkRows,
      targets: { stock: true, tree: true, cartelaIds: [cartela0188], preserveBarcodes: true },
      previewToken: pv.previewToken,
      reason: 'إعادة إرسال مكررة',
      requestKey: reqKey,
    });
    assert.equal(retryRes.statusCode, 201);
    assert.equal(retryRes.json().data.duplicate, true);
    assert.equal(retryRes.json().data.operationId, opId);

    // 7) Verify DB state: cyclic swap, isolation, printed barcodes, GL/costs, historical snapshot, other items untouched!
    const svRolls = await q(
      `SELECT r.barcode, r.roll_no, r.length_m::float, r.entry_basis, r.status, r.unit_cost::float, r.color_id, fc.name_ar, fc.color_code, fc.company_id
         FROM fabric_rolls r JOIN fabric_colors fc ON fc.id=r.color_id
        WHERE r.item_id=$1 ORDER BY r.barcode`,
      [itemSV],
    );
    const rollByBc = (bc: string) => svRolls.find((r) => r.barcode === bc);
    assert.equal(rollByBc('SV-R1').color_code, 'V1');
    assert.equal(rollByBc('SV-R1').name_ar, 'ابيض');
    assert.equal(rollByBc('SV-R2').status, 'RESERVED');
    assert.equal(rollByBc('SV-R2').length_m, 45);
    assert.equal(rollByBc('SV-R1').unit_cost, 125.5);
    assert.equal(rollByBc('SV-R1').roll_no, 'R01');
    assert.notEqual(rollByBc('SV-R1').color_id, cWhiteV6Shared); // detached!
    assert.equal(rollByBc('SV-R3').color_code, 'V2');
    assert.equal(rollByBc('SV-R4').color_code, 'V6');
    assert.equal(rollByBc('SV-R6').company_id, co); // isolated from global null color!
    assert.notEqual(rollByBc('SV-R6').color_id, cGlobalV7);

    // Other items & unlinked cartela & excluded cartela 0189 untouched!
    const otherCheck = await q(
      `SELECT r.barcode, r.color_id, fc.name_ar, fc.color_code FROM fabric_rolls r JOIN fabric_colors fc ON fc.id=r.color_id WHERE r.id IN ($1,$2) ORDER BY r.barcode`,
      [rSimli1, rRutina1],
    );
    assert.equal(otherCheck[0].color_id, cWhiteV6Shared);
    assert.equal(otherCheck[0].color_code, 'V6');
    assert.equal(otherCheck[1].color_id, cWhiteV6Shared);
    assert.equal(otherCheck[1].color_code, 'V6');
    assert.equal((await q('SELECT color_code FROM fabric_colors WHERE id=$1', [cWhiteV6Shared]))[0].color_code, 'V6');
    assert.equal((await q('SELECT color_code, fabric_color_id FROM cartela_label_colors WHERE id=$1', [ccExtW6]))[0].fabric_color_id, cWhiteV6Shared);
    assert.equal((await q('SELECT color_code FROM cartela_label_colors WHERE id=$1', [cc0189W6]))[0].color_code, 'V6');
    assert.equal((await q('SELECT approved FROM cartela_stock_reviews WHERE cartela_id=$1', [cartela0189]))[0].approved, false);

    // Printed barcodes on 0188 preserved unchanged! New بيج V4 added with 0188-V4!
    const ccAfter = await q(
      'SELECT id, name_ar, color_code, barcode_code FROM cartela_label_colors WHERE cartela_label_id=$1 ORDER BY color_no',
      [cartela0188],
    );
    assert.equal(ccAfter.length, 4);
    assert.deepEqual(ccAfter.find((c) => c.id === ccW6), { id: ccW6, name_ar: 'ابيض', color_code: 'V1', barcode_code: '0188-V6' });
    assert.deepEqual(ccAfter.find((c) => c.id === ccC1), { id: ccC1, name_ar: 'كشمير', color_code: 'V2', barcode_code: '0188-V1' });
    assert.deepEqual(ccAfter.find((c) => c.id === ccB2), { id: ccB2, name_ar: 'اسود', color_code: 'V6', barcode_code: '0188-V2' });
    const ccNew = ccAfter.find((c) => c.color_code === 'V4');
    assert.equal(ccNew.name_ar, 'بيج');
    assert.equal(ccNew.barcode_code, '0188-V4');

    // Empty definitions deactivated safely
    assert.equal((await q('SELECT is_active FROM fabric_item_variants WHERE id=$1', [vSVEmptyV9]))[0].is_active, false);
    // Excluded cartela 0189 still references cWhiteV6Shared, so vSVWhiteV6 stays active until 0189 is updated
    assert.equal((await q('SELECT is_active FROM fabric_item_variants WHERE id=$1', [vSVWhiteV6]))[0].is_active, true);
    assert.equal((await q('SELECT is_active FROM fabric_categories WHERE id=$1', [l4OliveV10]))[0].is_active, false);
    // Zero leftover temp codes
    assert.equal((await q("SELECT count(*)::int n FROM fabric_categories WHERE company_id=$1 AND (code LIKE '__SW_%' OR name LIKE '__SN_%')", [co]))[0].n, 0);
    assert.equal((await q("SELECT count(*)::int n FROM cartela_label_colors WHERE company_id=$1 AND (color_code LIKE '__SW_%' OR barcode_code LIKE '__UBC_%')", [co]))[0].n, 0);

    // Historical sales invoice line snapshot froze original «ابيض / V6»!
    const snap = (await q('SELECT metadata FROM sales_invoice_lines WHERE id=$1', [invLineId]))[0].metadata;
    assert.equal(snap.colorName, 'ابيض');
    assert.equal(snap.colorCode, 'V6');

    // Original import rows untouched
    assert.equal((await q("SELECT raw_data->>'colorCode' AS c FROM purchase_import_rows WHERE created_roll_id=$1", [rSvWhite1]))[0].c, 'V1');

    // 8) Undo completely from reconcile actions log & verify full restore!
    const actionsRes = await adm('GET', `/api/cartela/${cartela0188}/stock-reconcile/actions`);
    const bulkAct = actionsRes.json().data.find((a: any) => a.action === 'BULK_COLOR_CORRECTION');
    assert.ok(bulkAct);
    const undoRes = await adm('POST', `/api/cartela/${cartela0188}/stock-reconcile/undo`, { actionId: bulkAct.id });
    assert.equal(undoRes.statusCode, 200, undoRes.body);

    assert.equal((await q('SELECT color_id FROM fabric_rolls WHERE id=$1', [rSvWhite1]))[0].color_id, cWhiteV6Shared);
    assert.equal((await q('SELECT color_id FROM fabric_rolls WHERE id=$1', [rSvCash1]))[0].color_id, cCashmereV1);
    assert.equal((await q('SELECT color_id FROM fabric_rolls WHERE id=$1', [rSvBlack1]))[0].color_id, cBlackV2);
    assert.equal((await q('SELECT color_id FROM fabric_rolls WHERE id=$1', [rSvGlobal1]))[0].color_id, cGlobalV7);
    assert.equal((await q('SELECT is_active FROM fabric_item_variants WHERE id=$1', [vSVEmptyV9]))[0].is_active, true);
    assert.equal((await q('SELECT is_active FROM fabric_categories WHERE id=$1', [l4OliveV10]))[0].is_active, true);
    assert.equal((await q('SELECT count(*)::int n FROM cartela_label_colors WHERE cartela_label_id=$1', [cartela0188]))[0].n, 3);
    assert.equal((await q('SELECT color_code FROM cartela_label_colors WHERE id=$1', [ccW6]))[0].color_code, 'V6');
    assert.equal((await q('SELECT approved FROM cartela_stock_reviews WHERE cartela_id=$1', [cartela0189]))[0].approved, true);

    // 9) Re-apply again (prove repeated correction works cleanly!)
    const reApply = await adm('POST', `/api/cartela/${cartela0188}/stock-reconcile/bulk-apply`, {
      rows: bulkRows,
      targets: { stock: true, tree: true, cartelaIds: [cartela0188], preserveBarcodes: true },
      reason: 'إعادة تطبيق التصحيح الجماعي بعد التراجع',
      requestKey: `bulk2-${randomUUID()}`,
    });
    assert.equal(reApply.statusCode, 201, reApply.body);

    const svWhiteV1Id = (await q('SELECT color_id FROM fabric_rolls WHERE id=$1', [rSvWhite1]))[0].color_id as string;

    // 10) Future receiving, import, classification & sync MUST stay 100% isolated even with identical (name, code)!
    // 10a) findOrCreateColor with itemId
    const recvSV = await findOrCreateColor(fakeClient as never, co, 'ابيض', 'V1', itemSV);
    assert.equal(recvSV, svWhiteV1Id, 'reuses SUMMER VELOURA own isolated color');
    // SIMLI SANEL still owns ابيض V6 (proving zero bleed from SUMMER VELOURA!), so V1 on SIMLI SANEL conflicts
    await assert.rejects(
      () => findOrCreateColor(fakeClient as never, co, 'ابيض', 'V1', itemSimli),
      /لكل لون كود واحد/,
    );
    // A brand-new item receiving identical «ابيض V1» gets its OWN independent fabric_colors row
    const itemNewRecv = (await q(
      "INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,'NR-300','300','NEW RECV FAB','FINISHED',true) RETURNING id",
      [co],
    ))[0].id as string;
    const recvNew = await findOrCreateColor(fakeClient as never, co, 'ابيض', 'V1', itemNewRecv);
    assert.notEqual(recvNew, svWhiteV1Id, 'new item gets its own independent ابيض V1 row on receiving');

    // 10b) resolveFabricColorForImport with itemId
    const impSV = await resolveFabricColorForImport(fakeClient as never, co, { colorName: 'ابيض', colorCode: 'V1' }, { createIfMissing: true, itemId: itemSV });
    assert.equal(impSV.id, svWhiteV1Id);
    const itemNewImp = (await q(
      "INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,'NI-400','400','NEW IMP FAB','FINISHED',true) RETURNING id",
      [co],
    ))[0].id as string;
    const impNew = await resolveFabricColorForImport(fakeClient as never, co, { colorName: 'ابيض', colorCode: 'V1' }, { createIfMissing: true, itemId: itemNewImp });
    assert.notEqual(impNew.id, svWhiteV1Id);
    assert.notEqual(impNew.id, recvNew);
    assert.equal(new Set([svWhiteV1Id, recvNew, impNew.id]).size, 3);

    // 10c) resolveFabricClassificationWithClient stays isolated across items
    const clsNewL1 = await cat(null, 'NEW RECV FAB', 'NEW RECV FAB');
    const clsNewL2 = await cat(clsNewL1, '300', '300');
    const clsNewL3 = await cat(clsNewL2, 'ابيض', 'ابيض');
    const clsNewL4 = await cat(clsNewL3, 'V1', 'V1');
    await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,status) VALUES ($1,'NR-R1',$2,$3,$4,15,'AVAILABLE')", [co, itemNewRecv, recvNew, wh]);
    const resolvedNew = await resolveFabricClassificationWithClient(fakeClient as never, {
      companyId: co, level1CategoryId: clsNewL1, level2CategoryId: clsNewL2, level3CategoryId: clsNewL3, level4CategoryId: clsNewL4,
      widthCm: null, gsm: null, stage: 'FINISHED',
    });
    assert.equal(resolvedNew.colorId, recvNew);
    assert.notEqual(resolvedNew.colorId, svWhiteV1Id);

    // 10d) syncCategoriesFromMaterials runs cleanly without coupling colors
    await syncCategoriesFromMaterials(fakeClient as never, co);
    assert.equal((await q('SELECT color_id FROM fabric_rolls WHERE id=$1', [rSvWhite1]))[0].color_id, svWhiteV1Id);
    assert.equal((await q('SELECT color_code FROM fabric_colors WHERE id=$1', [cWhiteV6Shared]))[0].color_code, 'V6');

    // Keep unused check variables meaningful
    assert.ok(vSVWhiteV6);
    assert.ok(l4WhiteV6 && l4CashmereV1 && l4BlackV2);
    assert.ok(invId);
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
