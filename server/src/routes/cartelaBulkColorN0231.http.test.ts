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

// Helper shared by expanded N-0231 tests: isolated transaction + savepoint adapter on local PG 55483
async function withIsolatedN0231Db(fn: (ctx: {
  db: pg.Client;
  q: (sql: string, p?: unknown[]) => Promise<any[]>;
  fakeClient: any;
  app: any;
}) => Promise<void>) {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL || testDbUrl);
  assert.equal(url.port, '55483', 'isolated local test PostgreSQL only');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const q = async (sql: string, p?: unknown[]) => (await db.query(sql, p)).rows as any[];
  let sp = 0;
  const fakeClient = {
    query: (sql: string, params?: unknown[]) => {
      const t = String(sql).trim().toUpperCase();
      if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp_n231x_${++sp}`);
      if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp_n231x_${sp--}`);
      if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp_n231x_${sp--}`);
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
    await fn({ db, q, fakeClient, app });
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
}

test('N-0231 exact fixture (SUMMER VELOURA 266005 / 0188: 7 colors, 16 rolls, 1,468m) + 3-branch isolation (EG/TR/SY) + RAW stage isolation + preview zero-mutation + GL/external job preservation + audit trail', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  await withIsolatedN0231Db(async ({ q, fakeClient, app }) => {
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    const mkBranch = async (label: string, currency: 'EGP' | 'TRY' | 'SYP', prefix: string) => {
      const co = randomUUID();
      const admId = randomUUID();
      const wh = randomUUID();
      await q('INSERT INTO companies(id,name,code,is_active,default_currency_code) VALUES ($1,$2,$3,true,$4)', [co, label, `${prefix}${co.slice(0, 6)}`, currency]);
      await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
      await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$2,$3,'x','admin',true,$4)", [admId, co, `adm_${prefix}`, `مدير ${label}`]);
      await q("INSERT INTO warehouses(id,company_id,name,code) VALUES ($1,$2,$3,$4)", [wh, co, `مخزن ${label}`, `W_${prefix}`]);
      const tok = signAuthToken({ sub: admId, companyId: co, username: `adm_${prefix}`, role: 'admin', permissions: [], isPlatformAdmin: false });
      const call = async (method: string, path: string, payload?: unknown) =>
        app.inject({ method: method as any, url: path, headers: { authorization: `Bearer ${tok}` }, payload: payload as any });
      const cat = async (p: string | null, code: string, name: string, stage: string | null = 'FINISHED') =>
        (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,$2,$3,$4,$5,true) RETURNING id', [co, p, code, name, stage]))[0].id as string;
      const fc = async (n: string, c: string, cid: string | null = co) =>
        (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,$2,'',$3,true) RETURNING id", [cid, n, c]))[0].id as string;

      // Exact 7 colors, 16 rolls, 1,468 meters: V1(280) + V2(200) + V3(160) + V4(180) + V5(140) + V6(300) + V7(208) = 1468
      const l1 = await cat(null, 'SUMMER VELOURA', 'SUMMER VELOURA');
      const l2 = await cat(l1, '266005', '266005');
      const l3Map: Record<string, string> = {};
      for (const [nm, cd] of [['كشمير', 'V1'], ['اسود', 'V2'], ['كحلي', 'V3'], ['زيتي', 'V5'], ['ابيض', 'V6'], ['رمادي', 'V7'], ['اخضر', 'V10']]) {
        const l3 = await cat(l2, nm, nm);
        await cat(l3, cd, cd);
        l3Map[cd] = l3;
      }

      const itemSV = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,'SV-266005','266005','SUMMER VELOURA','FINISHED',true) RETURNING id", [co]))[0].id as string;
      const itemSVRaw = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,'SV-266005-RAW','266005','SUMMER VELOURA','RAW',true) RETURNING id", [co]))[0].id as string;
      const itemSimli = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,'SS-261902','261902','SIMLI SANEL','FINISHED',true) RETURNING id", [co]))[0].id as string;

      const cV1 = await fc('كشمير', 'V1');
      const cV2 = await fc('اسود', 'V2');
      const cV3 = await fc('كحلي', 'V3');
      const cV4 = await fc('بيج', 'V4'); // missing from tree & cartela initially
      const cV5 = await fc('زيتي', 'V5');
      const cV6 = await fc('ابيض', 'V6'); // shared with SIMLI SANEL & RAW item
      const cV7 = await fc('رمادي', 'V7');
      const cEmptyV9 = await fc('لبني', 'V9');
      await ensureVariant(fakeClient as never, co, itemSV, cV6);
      await ensureVariant(fakeClient as never, co, itemSimli, cV6);
      const vEmpty = await ensureVariant(fakeClient as never, co, itemSV, cEmptyV9);

      const mkRoll = async (bc: string, it: string, cl: string, len: number, status = 'AVAILABLE') =>
        (await q(
          `INSERT INTO fabric_rolls(company_id,barcode,roll_no,item_id,color_id,warehouse_id,length_m,entry_basis,status,unit_cost,currency_code)
           VALUES ($1,$2,$2,$3,$4,$5,$6,'LENGTH',$7,150,$8) RETURNING id`,
          [co, bc, it, cl, wh, len, status, currency],
        ))[0].id as string;

      // 16 rolls totaling exactly 1,468m (using identical barcodes across EG/TR/SY to prove tenant isolation!)
      await mkRoll('SV0188-01', itemSV, cV1, 100);
      await mkRoll('SV0188-02', itemSV, cV1, 95, 'RESERVED');
      await mkRoll('SV0188-03', itemSV, cV1, 85);
      await mkRoll('SV0188-04', itemSV, cV2, 90);
      await mkRoll('SV0188-05', itemSV, cV2, 110);
      const rExtJob = await mkRoll('SV0188-06', itemSV, cV3, 84, 'AT_EXTERNAL_JOB');
      await mkRoll('SV0188-07', itemSV, cV3, 76);
      await mkRoll('SV0188-08', itemSV, cV4, 92);
      await mkRoll('SV0188-09', itemSV, cV4, 88);
      await mkRoll('SV0188-10', itemSV, cV5, 74);
      await mkRoll('SV0188-11', itemSV, cV5, 66);
      const rSold = await mkRoll('SV0188-12', itemSV, cV6, 105, 'SOLD');
      await mkRoll('SV0188-13', itemSV, cV6, 98);
      await mkRoll('SV0188-14', itemSV, cV6, 97);
      await mkRoll('SV0188-15', itemSV, cV7, 108);
      await mkRoll('SV0188-16', itemSV, cV7, 100);

      // RAW item with identical name/dsan/color + SIMLI SANEL sharing cV6
      const rRaw = await mkRoll('RAW0188-01', itemSVRaw, cV6, 120);
      const rSimli = await mkRoll('SS-261902-01', itemSimli, cV6, 200);

      const cartela0188 = (await q(
        "INSERT INTO cartela_labels(company_id,serial_no,title,art_code,design_no,fabric_item_id,external_kind,colour) VALUES ($1,'0188','SUMMER VELOURA 0188','SUMMER VELOURA','266005',$2,'TREE','x') RETURNING id",
        [co, itemSV],
      ))[0].id as string;
      const ccDefs: Array<[number, string, string, string]> = [
        [1, 'V1', 'كشمير', cV1],
        [2, 'V2', 'اسود', cV2],
        [3, 'V3', 'كحلي', cV3],
        [4, 'V5', 'زيتي', cV5],
        [5, 'V6', 'ابيض', cV6],
        [6, 'V7', 'رمادي', cV7],
      ];
      for (const [no, cd, nm, cid] of ccDefs) {
        await q("INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,name_tr,fabric_color_id,sort_order) VALUES ($1,$2,$3,$4,$5,$6,'',$7,$3)", [co, cartela0188, no, cd, `0188-${cd}`, nm, cid]);
      }
      return { co, admId, wh, itemSV, itemSVRaw, itemSimli, cartela0188, cV1, cV2, cV3, cV4, cV5, cV6, cV7, cEmptyV9, vEmpty, rExtJob, rSold, rRaw, rSimli, call };
    };

    const eg = await mkBranch('مصر', 'EGP', 'eg');
    const tr = await mkBranch('تركيا', 'TRY', 'tr');
    const sy = await mkBranch('سوريا', 'SYP', 'sy');

    // External manufacturing dispatch + balanced GL entry on Egypt
    const supId = (await q("INSERT INTO suppliers(company_id,code,name,is_processing_party) VALUES ($1,'SUP-231','مصبغة اختبار',true) RETURNING id", [eg.co]))[0].id as string;
    const jobId = (await q("INSERT INTO external_jobs(company_id,job_no,supplier_id,document_status,job_kind) VALUES ($1,'EJ-231',$2,'CONFIRMED','GENERAL') RETURNING id", [eg.co, supId]))[0].id as string;
    const ejLineId = (await q("INSERT INTO external_job_lines(job_id,company_id,roll_id,sent_color_id,sent_length_m,sent_barcode) VALUES ($1,$2,$3,$4,84,'SV0188-06') RETURNING id", [jobId, eg.co, eg.rExtJob, eg.cV3]))[0].id as string;
    const glAcc1 = (await q("INSERT INTO gl_accounts(company_id,code,name,account_type,is_posting) VALUES ($1,'1101','مخزون قماش','ASSET',true) RETURNING id", [eg.co]))[0].id as string;
    const glAcc2 = (await q("INSERT INTO gl_accounts(company_id,code,name,account_type,is_posting) VALUES ($1,'2101','موردون','LIABILITY',true) RETURNING id", [eg.co]))[0].id as string;
    const jeId = (await q("INSERT INTO journal_entries(company_id,entry_no,source_type,status) VALUES ($1,'JE-231','MANUAL','POSTED') RETURNING id", [eg.co]))[0].id as string;
    await q("INSERT INTO journal_lines(company_id,entry_id,line_no,gl_account_id,debit,credit,currency_code) VALUES ($1,$2,1,$3,5000,0,'EGP'),($1,$2,2,$4,0,5000,'EGP')", [eg.co, jeId, glAcc1, glAcc2]);

    // Snapshot Turkey & Syria BEFORE Egypt edits
    const branchSnap = async (co: string) => ({
      rolls: await q('SELECT id,barcode,color_id,length_m::text,status FROM fabric_rolls WHERE company_id=$1 ORDER BY barcode', [co]),
      colors: await q('SELECT id,name_ar,color_code,is_active FROM fabric_colors WHERE company_id=$1 ORDER BY id', [co]),
      cats: await q('SELECT id,parent_id,code,name,is_active FROM fabric_categories WHERE company_id=$1 ORDER BY id', [co]),
      cartela: await q('SELECT id,color_code,name_ar,barcode_code,fabric_color_id FROM cartela_label_colors WHERE company_id=$1 ORDER BY id', [co]),
    });
    const trBefore = await branchSnap(tr.co);
    const syBefore = await branchSnap(sy.co);

    // Cross-company access must return 404
    assert.equal((await eg.call('GET', `/api/cartela/${tr.cartela0188}/stock-reconcile/bulk-table`)).statusCode, 404);
    assert.equal((await sy.call('GET', `/api/cartela/${eg.cartela0188}/stock-reconcile/bulk-table`)).statusCode, 404);

    // Verify exact 7 colors, 16 rolls, 1,468m in ALL 3 branches
    const egTableRes = await eg.call('GET', `/api/cartela/${eg.cartela0188}/stock-reconcile/bulk-table`);
    assert.equal(egTableRes.statusCode, 200, egTableRes.body);
    const egTable = egTableRes.json().data;
    assert.equal(egTable.rows.filter((r: any) => (r.stock?.rolls ?? 0) > 0).length, 7);
    assert.equal(egTable.totals.rolls, 16);
    assert.equal(egTable.totals.meters, 1468);
    assert.equal(egTable.totals.reserved, 1);

    // Build 3-way cyclic swap (V1→V2, V2→V6, V6→V1) + add بيج V4 to cartela 0188 + deactivate empty V9/V10
    const rowByColor = (cid: string) => egTable.rows.find((r: any) => r.colorId === cid);
    const rowV10 = egTable.rows.find((r: any) => r.tree?.code === 'V10');
    const editRows = [
      { rowKey: rowByColor(eg.cV1).rowKey, targetName: 'كشمير', targetCode: 'V2' },
      { rowKey: rowByColor(eg.cV2).rowKey, targetName: 'اسود', targetCode: 'V6' },
      { rowKey: rowByColor(eg.cV6).rowKey, targetName: 'ابيض', targetCode: 'V1' },
      { rowKey: rowByColor(eg.cV4).rowKey, targetName: 'بيج', targetCode: 'V4', addToCartela: true },
      { rowKey: rowByColor(eg.cEmptyV9).rowKey, targetName: 'لبني', targetCode: 'V9', deactivateEmpty: true },
      { rowKey: rowV10.rowKey, targetName: 'اخضر', targetCode: 'V10', deactivateEmpty: true },
    ];

    // PREVIEW ZERO-MUTATION CHECK
    const countState = async () => q(`
      SELECT
        (SELECT count(*)::int FROM fabric_colors WHERE company_id=$1) AS colors,
        (SELECT count(*)::int FROM fabric_item_variants WHERE company_id=$1) AS variants,
        (SELECT count(*)::int FROM fabric_categories WHERE company_id=$1) AS cats,
        (SELECT count(*)::int FROM fabric_rolls WHERE company_id=$1) AS rolls,
        (SELECT count(*)::int FROM cartela_label_colors WHERE company_id=$1) AS cc,
        (SELECT count(*)::int FROM taxonomy_operations WHERE company_id=$1) AS ops,
        (SELECT count(*)::int FROM cartela_reconcile_actions WHERE company_id=$1) AS acts,
        (SELECT count(*)::int FROM audit_logs WHERE company_id=$1) AS audits`, [eg.co]);
    const countsBeforePreview = (await countState())[0];
    const pvRes = await eg.call('POST', `/api/cartela/${eg.cartela0188}/stock-reconcile/bulk-preview`, {
      rows: editRows,
      targets: { stock: true, tree: true, cartelaIds: [eg.cartela0188], preserveBarcodes: true },
    });
    assert.equal(pvRes.statusCode, 200, pvRes.body);
    assert.equal(pvRes.json().data.ok, true);
    assert.deepEqual((await countState())[0], countsBeforePreview, 'preview must mutate zero records');

    // Real DB mutation invalidates previewToken -> 409 STALE_PREVIEW
    await q("UPDATE fabric_rolls SET length_m=100.001 WHERE company_id=$1 AND barcode='SV0188-01'", [eg.co]);
    const staleRes = await eg.call('POST', `/api/cartela/${eg.cartela0188}/stock-reconcile/bulk-apply`, {
      rows: editRows,
      targets: { stock: true, tree: true, cartelaIds: [eg.cartela0188], preserveBarcodes: true },
      previewToken: pvRes.json().data.previewToken,
      reason: 'محاولة بعد تعديل البيانات',
      requestKey: `stale-real-${randomUUID()}`,
    });
    assert.equal(staleRes.statusCode, 409);
    assert.equal(staleRes.json().code ?? staleRes.json().error?.code, 'STALE_PREVIEW');
    await q("UPDATE fabric_rolls SET length_m=100 WHERE company_id=$1 AND barcode='SV0188-01'", [eg.co]);

    // Apply in Egypt
    const applyRes = await eg.call('POST', `/api/cartela/${eg.cartela0188}/stock-reconcile/bulk-apply`, {
      rows: editRows,
      targets: { stock: true, tree: true, cartelaIds: [eg.cartela0188], preserveBarcodes: true },
      previewToken: pvRes.json().data.previewToken,
      reason: 'اختبار كامل 1468 متر وعزل الفروع الثلاثة',
      requestKey: `eg-1468-${randomUUID()}`,
    });
    assert.equal(applyRes.statusCode, 201, applyRes.body);
    const opId = applyRes.json().data.operationId as string;

    // Verify exact total meters still 1,468m & 16 rolls, printed barcodes preserved
    const egTotalsAfter = (await q('SELECT count(*)::int AS rolls, sum(length_m)::float AS meters FROM fabric_rolls WHERE company_id=$1 AND item_id=$2', [eg.co, eg.itemSV]))[0];
    assert.equal(egTotalsAfter.rolls, 16);
    assert.equal(egTotalsAfter.meters, 1468);
    // RAW stage item & SIMLI SANEL untouched
    assert.equal((await q('SELECT color_id FROM fabric_rolls WHERE id=$1', [eg.rRaw]))[0].color_id, eg.cV6);
    assert.equal((await q('SELECT color_id FROM fabric_rolls WHERE id=$1', [eg.rSimli]))[0].color_id, eg.cV6);
    // External job dispatch line & balanced GL entry untouched
    assert.equal((await q('SELECT sent_color_id, sent_length_m::float, sent_barcode FROM external_job_lines WHERE id=$1', [ejLineId]))[0].sent_color_id, eg.cV3);
    const glBal = (await q('SELECT (sum(debit)-sum(credit))::float AS diff FROM journal_lines WHERE entry_id=$1', [jeId]))[0].diff;
    assert.equal(glBal, 0);

    // Turkey & Syria MUST be byte-for-byte unchanged!
    assert.deepEqual(await branchSnap(tr.co), trBefore, 'Turkey branch must remain untouched');
    assert.deepEqual(await branchSnap(sy.co), syBefore, 'Syria branch must remain untouched');

    // Full audit trail check across all 5 tables
    const opRow = (await q('SELECT op_type, user_id, reason, created_at FROM taxonomy_operations WHERE id=$1', [opId]))[0];
    assert.equal(opRow.op_type, 'BULK_COLOR_CORRECTION');
    assert.equal(opRow.user_id, eg.admId);
    assert.ok(opRow.created_at);
    assert.equal((await q('SELECT count(*)::int n FROM taxonomy_operation_rolls WHERE operation_id=$1', [opId]))[0].n, 8); // 3+2+3 rolls moved
    assert.ok((await q('SELECT count(*)::int n FROM taxonomy_operation_changes WHERE operation_id=$1', [opId]))[0].n >= 1);
    const actRow = (await q('SELECT user_id, reason, before_state, after_state FROM cartela_reconcile_actions WHERE taxonomy_operation_id=$1', [opId]))[0];
    assert.equal(actRow.user_id, eg.admId);
    assert.ok(actRow.before_state && actRow.after_state);
    assert.ok((await q("SELECT count(*)::int n FROM audit_logs WHERE company_id=$1 AND action='CARTELA_BULK_COLOR_CORRECTION' AND user_id=$2", [eg.co, eg.admId]))[0].n >= 1);
  });
});

test('N-0231 all trusted legacy import sources (raw_data, colorNameTr, normalized_data, barcode fallback, created_roll_id precedence, initial purchase_invoice_lines.metadata, no meter guessing, read-only originals)', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  await withIsolatedN0231Db(async ({ q, fakeClient, app }) => {
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    const co = randomUUID();
    const admId = randomUUID();
    const wh = randomUUID();
    const supId = randomUUID();
    await q("INSERT INTO companies(id,name,code,is_active,default_currency_code) VALUES ($1,'شركة اختبار المصادر',$2,true,'EGP')", [co, `LG${co.slice(0, 6)}`]);
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$2,'adm_lg','x','admin',true,'مدير')", [admId, co]);
    await q("INSERT INTO warehouses(id,company_id,name,code) VALUES ($1,$2,'مخزن','WLG')", [wh, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'SUP-LG','مورد')", [supId, co]);
    const tok = signAuthToken({ sub: admId, companyId: co, username: 'adm_lg', role: 'admin', permissions: [], isPlatformAdmin: false });
    const adm = (method: string, path: string, payload?: unknown) =>
      app.inject({ method: method as any, url: path, headers: { authorization: `Bearer ${tok}` }, payload: payload as any });

    const item = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,'LG-1','101','LEGACY FAB','FINISHED',true) RETURNING id", [co]))[0].id as string;
    const fc = async (n: string, c: string) =>
      (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,$2,'',$3,true) RETURNING id", [co, n, c]))[0].id as string;

    const cRaw = await fc('احمر', 'V1');
    const cNorm = await fc('ازرق', 'V2');
    const cBc = await fc('اخضر', 'V3');
    const cPrec = await fc('اصفر', 'V4');
    const cPil = await fc('بنفسجي', 'V5');
    const cPilSnap = await fc('وردي', 'V6');
    const cNoRef = await fc('رمادي', 'V7');

    const batchId = (await q("INSERT INTO purchase_import_batches(company_id,file_name,status) VALUES ($1,'legacy_multi.xlsx','CONFIRMED') RETURNING id", [co]))[0].id as string;
    const mkRoll = async (bc: string, cl: string, len: number, useBatch = false) =>
      (await q(
        `INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,entry_basis,status,import_batch_id)
         VALUES ($1,$2,$3,$4,$5,$6,'LENGTH','AVAILABLE',$7) RETURNING id`,
        [co, bc, item, cl, wh, len, useBatch ? batchId : null],
      ))[0].id as string;

    const rRaw = await mkRoll('LG-R1', cRaw, 50);
    const rNorm = await mkRoll('LG-R2', cNorm, 55);
    const rBc = await mkRoll('LG-R3', cBc, 60, true);
    const rPrec = await mkRoll('LG-R4', cPrec, 65, true);
    const rPil = await mkRoll('LG-R5', cPil, 70);
    const rPilSnap = await mkRoll('LG-R6', cPilSnap, 75);
    await mkRoll('LG-R7', cNoRef, 88.5); // matches unlinked trap row length!

    await q(
      `INSERT INTO purchase_import_rows(company_id,batch_id,row_no,raw_data,normalized_data,created_roll_id,status) VALUES
        ($1,$2,1,'{"colorNameTr":"KIRMIZI","colorCode":"RAW-1"}'::jsonb,'{}'::jsonb,$3,'IMPORTED'),
        ($1,$2,2,'{}'::jsonb,'{"colorName":"ازرق-اصلي","supplierColorCode":"SUP-N2"}'::jsonb,$4,'IMPORTED'),
        ($1,$2,3,'{"barcode":"lg-r3","colorName":"اخضر-باركود","colorCode":"BC-3"}'::jsonb,'{}'::jsonb,NULL,'IMPORTED'),
        ($1,$2,4,'{"barcode":"LG-R4","colorName":"خطأ-باركود","colorCode":"BAD-0"}'::jsonb,'{}'::jsonb,NULL,'IMPORTED'),
        ($1,$2,5,'{"colorName":"اصفر-صريح","colorCode":"EX-4"}'::jsonb,'{}'::jsonb,$5,'IMPORTED'),
        ($1,$2,6,'{"colorName":"وهمي-متر","colorCode":"TRAP","lengthM":88.5}'::jsonb,'{}'::jsonb,NULL,'IMPORTED')`,
      [co, batchId, rRaw, rNorm, rPrec],
    );

    const piId = (await q("INSERT INTO purchase_invoices(company_id,invoice_no,supplier_id,currency_code,invoice_date) VALUES ($1,'PI-LG',$2,'EGP',CURRENT_DATE) RETURNING id", [co, supId]))[0].id as string;
    await q(
      `INSERT INTO purchase_invoice_lines(company_id,invoice_id,line_no,fabric_roll_id,fabric_item_id,description,quantity,unit,unit_cost,line_total,metadata) VALUES
        ($1,$2,1,$3,$4,'اصلي',70,'meter',10,700,'{"colorName":"بنفسجي-فاتورة","supplierColorCode":"PI-5"}'::jsonb),
        ($1,$2,2,$5,$4,'بعد لقطة',75,'meter',10,750,'{"colorName":"وردي-لقطة","colorCode":"SNAP-6","taxonomySnapshotAt":"2026-01-01T00:00:00Z"}'::jsonb)`,
      [co, piId, rPil, item, rPilSnap],
    );

    const cartela = (await q("INSERT INTO cartela_labels(company_id,serial_no,title,art_code,design_no,fabric_item_id,external_kind,colour) VALUES ($1,'LG01','LEGACY','LEGACY FAB','101',$2,'TREE','x') RETURNING id", [co, item]))[0].id as string;
    const res = await adm('GET', `/api/cartela/${cartela}/stock-reconcile/bulk-table`);
    assert.equal(res.statusCode, 200, res.body);
    const byColor = (cid: string) => res.json().data.rows.find((r: any) => r.colorId === cid);

    assert.equal(byColor(cRaw).originalImport.label, 'KIRMIZI RAW-1');
    assert.equal(byColor(cNorm).originalImport.label, 'ازرق-اصلي SUP-N2');
    assert.equal(byColor(cBc).originalImport.label, 'اخضر-باركود BC-3');
    // Crucial regression: explicit created_roll_id (row 5) MUST beat NULL-created_roll_id barcode row (row 4) despite PG NULLS FIRST!
    assert.equal(byColor(cPrec).originalImport.label, 'اصفر-صريح EX-4');
    assert.equal(byColor(cPil).originalImport.label, 'بنفسجي-فاتورة PI-5');
    // Snapshot row written after taxonomy edit MUST NOT masquerade as original import
    assert.equal(byColor(cPilSnap).originalImport.hasSource, false);
    assert.equal(byColor(cPilSnap).originalImport.label, 'غير متوفر');
    // Unlinked roll with matching 88.5m length MUST say «غير متوفر»
    assert.equal(byColor(cNoRef).originalImport.hasSource, false);
    assert.equal(byColor(cNoRef).originalImport.label, 'غير متوفر');

    // Original rows remain read-only after bulk correction
    const rawBefore = await q('SELECT row_no, raw_data, normalized_data FROM purchase_import_rows WHERE company_id=$1 ORDER BY row_no', [co]);
    const pv = await adm('POST', `/api/cartela/${cartela}/stock-reconcile/bulk-preview`, {
      rows: [{ rowKey: byColor(cRaw).rowKey, targetName: 'احمر معدّل', targetCode: 'V1' }],
      targets: { stock: true, tree: false, cartelaIds: [] },
    });
    const ap = await adm('POST', `/api/cartela/${cartela}/stock-reconcile/bulk-apply`, {
      rows: [{ rowKey: byColor(cRaw).rowKey, targetName: 'احمر معدّل', targetCode: 'V1' }],
      targets: { stock: true, tree: false, cartelaIds: [] },
      previewToken: pv.json().data.previewToken,
      reason: 'تعديل مع ثبات المصدر الأصلي',
      requestKey: `lg-ro-${randomUUID()}`,
    });
    assert.equal(ap.statusCode, 201, ap.body);
    assert.deepEqual(await q('SELECT row_no, raw_data, normalized_data FROM purchase_import_rows WHERE company_id=$1 ORDER BY row_no', [co]), rawBefore);
  });
});

test('N-0231 non-coded color isolation (findOrCreateColor w/ global null leak) & fabricTaxonomyCorrectionService.applyCorrection isolation', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  await withIsolatedN0231Db(async ({ q, fakeClient }) => {
    const { applyCorrection } = await import('../services/fabricTaxonomyCorrectionService.js');
    const co = randomUUID();
    const wh = randomUUID();
    const admId = randomUUID();
    await q("INSERT INTO companies(id,name,code,is_active,default_currency_code) VALUES ($1,'شركة عزل غير المكود',$2,true,'TRY')", [co, `NC${co.slice(0, 6)}`]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$2,'adm_nc','x','admin',true,'مدير')", [admId, co]);
    await q("INSERT INTO warehouses(id,company_id,name,code) VALUES ($1,$2,'مخزن','WNC')", [wh, co]);

    const itemA = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,'NC-A','A1','FAB A','FINISHED',true) RETURNING id", [co]))[0].id as string;
    const itemB = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,'NC-B','B1','FAB B','FINISHED',true) RETURNING id", [co]))[0].id as string;

    // 1) Global company_id IS NULL non-coded color MUST NEVER be handed to itemA or itemB!
    const globalNoCode = (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES (NULL,'كريمي','',NULL,true) RETURNING id"))[0].id as string;
    const cA = await findOrCreateColor(fakeClient as never, co, 'كريمي', '', itemA);
    assert.notEqual(cA, globalNoCode, 'must not leak global company_id IS NULL non-coded color');
    assert.equal((await q('SELECT company_id FROM fabric_colors WHERE id=$1', [cA]))[0].company_id, co);
    await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,status) VALUES ($1,'NC-RA',$2,$3,$4,10,'AVAILABLE')", [co, itemA, cA, wh]);
    const cB = await findOrCreateColor(fakeClient as never, co, 'كريمي', '', itemB);
    assert.notEqual(cB, cA, 'itemB must receive an isolated non-coded fabric_colors row after itemA owns cA');
    assert.notEqual(cB, globalNoCode);

    // 2) fabricTaxonomyCorrectionService.applyCorrection keeps two items isolated when correcting identical (colorName, colorCode)
    const wrongC = (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,'خطأ','' ,'X9',true) RETURNING id", [co]))[0].id as string;
    const rCorrA = (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,status) VALUES ($1,'CR-A',$2,$3,$4,20,'AVAILABLE') RETURNING id", [co, itemA, wrongC, wh]))[0].id as string;
    const rCorrB = (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,status) VALUES ($1,'CR-B',$2,$3,$4,25,'AVAILABLE') RETURNING id", [co, itemB, wrongC, wh]))[0].id as string;
    const batchId = (await q("INSERT INTO purchase_import_batches(company_id,file_name,status) VALUES ($1,'corr_iso.xlsx','CONFIRMED') RETURNING id", [co]))[0].id as string;
    await q(
      `INSERT INTO purchase_import_rows(company_id,batch_id,row_no,raw_data,normalized_data,created_roll_id,status) VALUES
        ($1,$2,1,'{"itemName":"FAB A","itemCode":"A1","colorName":"سماوي","colorCode":"V8"}'::jsonb,'{}'::jsonb,$3,'IMPORTED'),
        ($1,$2,2,'{"itemName":"FAB B","itemCode":"B1","colorName":"سماوي","colorCode":"V8"}'::jsonb,'{}'::jsonb,$4,'IMPORTED')`,
      [co, batchId, rCorrA, rCorrB],
    );
    await applyCorrection(fakeClient as never, {
      companyId: co, userId: admId, reason: 'اختبار عزل التصحيح من تدقيق الاستيراد', requestKey: `corr-iso-${randomUUID()}`, batchIds: [batchId],
    });
    const newCA = (await q('SELECT color_id FROM fabric_rolls WHERE id=$1', [rCorrA]))[0].color_id as string;
    const newCB = (await q('SELECT color_id FROM fabric_rolls WHERE id=$1', [rCorrB]))[0].color_id as string;
    assert.notEqual(newCA, wrongC);
    assert.notEqual(newCB, wrongC);
    assert.notEqual(newCA, newCB, 'applyCorrection must never share one fabric_colors row across FAB A and FAB B');
  });
});

test('N-0231 all 5 undo-refusal safety guards return 409 CONFLICT with zero partial revert', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  await withIsolatedN0231Db(async ({ q, fakeClient, app }) => {
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    const co = randomUUID();
    const admId = randomUUID();
    const wh = randomUUID();
    await q("INSERT INTO companies(id,name,code,is_active,default_currency_code) VALUES ($1,'شركة حواجز التراجع',$2,true,'EGP')", [co, `UG${co.slice(0, 6)}`]);
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$2,'adm_ug','x','admin',true,'مدير')", [admId, co]);
    await q("INSERT INTO warehouses(id,company_id,name,code) VALUES ($1,$2,'مخزن','WUG')", [wh, co]);
    const tok = signAuthToken({ sub: admId, companyId: co, username: 'adm_ug', role: 'admin', permissions: [], isPlatformAdmin: false });
    const adm = (method: string, path: string, payload?: unknown) =>
      app.inject({ method: method as any, url: path, headers: { authorization: `Bearer ${tok}` }, payload: payload as any });

    const cat = async (p: string | null, code: string, name: string) =>
      (await q("INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,$2,$3,$4,'FINISHED',true) RETURNING id", [co, p, code, name]))[0].id as string;
    const fc = async (n: string, c: string) =>
      (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,$2,'',$3,true) RETURNING id", [co, n, c]))[0].id as string;

    const l1 = await cat(null, 'UG FAB', 'UG FAB');
    const l2 = await cat(l1, '777', '777');
    const l3A = await cat(l2, 'احمر', 'احمر');
    const l4A = await cat(l3A, 'V1', 'V1');
    const item = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage,is_active) VALUES ($1,'UG-777','777','UG FAB','FINISHED',true) RETURNING id", [co]))[0].id as string;
    const cRed = await fc('احمر', 'V1');
    const cNew = await fc('بيج', 'V4');
    const cOther = await fc('اسود', 'V9');
    const cEmpty = await fc('فارغ', 'V8');
    const vEmpty = await ensureVariant(fakeClient as never, co, item, cEmpty);
    const r1 = (await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,status) VALUES ($1,'UG-R1',$2,$3,$4,40,'AVAILABLE') RETURNING id", [co, item, cRed, wh]))[0].id as string;
    await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,status) VALUES ($1,'UG-R2',$2,$3,$4,30,'AVAILABLE')", [co, item, cNew, wh]);
    const cartela = (await q("INSERT INTO cartela_labels(company_id,serial_no,title,art_code,design_no,fabric_item_id,external_kind,colour) VALUES ($1,'UG01','UG','UG FAB','777',$2,'TREE','x') RETURNING id", [co, item]))[0].id as string;
    const ccRed = (await q("INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,name_tr,fabric_color_id,sort_order) VALUES ($1,$2,1,'V1','UG01-V1','احمر','',$3,1) RETURNING id", [co, cartela, cRed]))[0].id as string;

    const tbl = (await adm('GET', `/api/cartela/${cartela}/stock-reconcile/bulk-table`)).json().data;
    const rk = (cid: string) => tbl.rows.find((r: any) => r.colorId === cid).rowKey;
    const editRows = [
      { rowKey: rk(cRed), targetName: 'احمر', targetCode: 'V2' },
      { rowKey: rk(cNew), targetName: 'بيج', targetCode: 'V4', addToCartela: true },
      { rowKey: rk(cEmpty), targetName: 'فارغ', targetCode: 'V8', deactivateEmpty: true },
    ];
    const applyRes = await adm('POST', `/api/cartela/${cartela}/stock-reconcile/bulk-apply`, {
      rows: editRows,
      targets: { stock: true, tree: true, cartelaIds: [cartela], preserveBarcodes: true },
      reason: 'تجهيز اختبارات منع التراجع',
      requestKey: `ug-${randomUUID()}`,
    });
    assert.equal(applyRes.statusCode, 201, applyRes.body);
    const bulkAct = (await adm('GET', `/api/cartela/${cartela}/stock-reconcile/actions`)).json().data.find((a: any) => a.action === 'BULK_COLOR_CORRECTION');
    const addedCcId = (await q("SELECT id FROM cartela_label_colors WHERE cartela_label_id=$1 AND color_code='V4'", [cartela]))[0].id as string;

    const assertUndoBlocked = async (label: string, mutate: () => Promise<void>) => {
      await q('SAVEPOINT ug_case');
      await mutate();
      const ur = await adm('POST', `/api/cartela/${cartela}/stock-reconcile/undo`, { actionId: bulkAct.id });
      assert.equal(ur.statusCode, 409, `${label}: expected 409, got ${ur.statusCode} ${ur.body}`);
      // Must NOT partially revert action status
      assert.equal((await q('SELECT status FROM cartela_reconcile_actions WHERE id=$1', [bulkAct.id]))[0].status, 'APPLIED', `${label}: status must stay APPLIED`);
      await q('ROLLBACK TO SAVEPOINT ug_case');
      await q('RELEASE SAVEPOINT ug_case');
    };

    // 1) Roll reassigned after bulk apply
    await assertUndoBlocked('roll-reassigned', async () => {
      await q('UPDATE fabric_rolls SET color_id=$2 WHERE id=$1', [r1, cOther]);
    });
    // 2) Existing cartela color edited after bulk apply
    await assertUndoBlocked('cartela-color-edited', async () => {
      await q("UPDATE cartela_label_colors SET name_ar='تعديل لاحق' WHERE id=$1", [ccRed]);
    });
    // 3) Newly added cartela color used in cartela_copies / cartela_stock_levels
    await assertUndoBlocked('added-color-used-in-copies', async () => {
      await q("INSERT INTO cartela_copies(company_id,cartela_label_id,color_id,barcode) VALUES ($1,$2,$3,'COPY-UG-1')", [co, cartela, addedCcId]);
    });
    await assertUndoBlocked('added-color-used-in-stock-levels', async () => {
      await q('INSERT INTO cartela_stock_levels(company_id,cartela_label_id,color_id,quantity) VALUES ($1,$2,$3,5)', [co, cartela, addedCcId]);
    });
    // 4) Tree node modified after bulk apply
    await assertUndoBlocked('tree-node-modified', async () => {
      await q("UPDATE fabric_categories SET code='V99' WHERE id=$1", [l4A]);
    });
    // 5) Deactivated empty variant reactivated after bulk apply
    await assertUndoBlocked('variant-reactivated', async () => {
      await q('UPDATE fabric_item_variants SET is_active=true WHERE id=$1', [vEmpty]);
    });
  });
});

