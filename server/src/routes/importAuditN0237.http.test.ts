import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { buildApp } from '../app.js';
import { setPoolOverrideForTests } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { ensureVariant } from '../services/fabricTaxonomyService.js';

const testDbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgresql://postgres@127.0.0.1:55483/clotex_manufacturing_test';

test('N-0237 import audit follow-ups: missing color data filter, partial batch skipping missing/untrusted without aborting valid, no fake codes, mandatory sync + cartela header sync & undo, isolation across EG/TR/SY & barcode preservation', {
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
      if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp_n237_${++sp}`);
      if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp_n237_${sp--}`);
      if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp_n237_${sp--}`);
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
    const whEG = randomUUID();
    const whTR = randomUUID();
    const whSY = randomUUID();

    await q(
      `INSERT INTO companies(id,name,code,is_active,default_currency_code) VALUES
        ($1,'فرع مصر (N-0237)',$4,true,'EGP'),
        ($2,'فرع تركيا (N-0237)',$5,true,'TRY'),
        ($3,'فرع سوريا (N-0237)',$6,true,'SYP')`,
      [coEG, coTR, coSY, `E7${coEG.slice(0, 4)}`, `T7${coTR.slice(0, 4)}`, `S7${coSY.slice(0, 4)}`],
    );
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    for (const c of [coEG, coTR, coSY]) {
      await setCompanyActivationStatus(fakeClient as never, c, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    }

    await q(
      `INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES
        ($1,$4,'adm237eg','x','admin',true,'مدير مصر'),
        ($2,$5,'adm237tr','x','admin',true,'مدير تركيا'),
        ($3,$6,'adm237sy','x','admin',true,'مدير سوريا')`,
      [admEG, admTR, admSY, coEG, coTR, coSY],
    );
    await q(
      "INSERT INTO warehouses(id,company_id,name,code) VALUES ($1,$4,'مستودع مصر','WE7'),($2,$5,'مستودع تركيا','WT7'),($3,$6,'مستودع سوريا','WS7')",
      [whEG, whTR, whSY, coEG, coTR, coSY],
    );

    const tEG = signAuthToken({ sub: admEG, companyId: coEG, username: 'adm237eg', role: 'admin', permissions: [], isPlatformAdmin: false });
    const tTR = signAuthToken({ sub: admTR, companyId: coTR, username: 'adm237tr', role: 'admin', permissions: [], isPlatformAdmin: false });
    const tSY = signAuthToken({ sub: admSY, companyId: coSY, username: 'adm237sy', role: 'admin', permissions: [], isPlatformAdmin: false });

    const call = (tok: string) => async (method: string, path: string, payload?: unknown) =>
      app.inject({ method: method as any, url: path, headers: { authorization: `Bearer ${tok}` }, payload: payload as any });
    const eg = call(tEG);
    const tr = call(tTR);
    const sy = call(tSY);

    const mkItem = async (name: string, internalCode: string, supplierCode: string, designNo: string | null, stage: 'RAW' | 'FINISHED' | null, cid = coEG) =>
      (await q(
        'INSERT INTO fabric_items(company_id,internal_code,supplier_code,design_no,name,fabric_stage,is_active) VALUES ($1,$2,$3,$4,$5,$6,true) RETURNING id',
        [cid, internalCode, supplierCode, designNo, name, stage],
      ))[0].id as string;
    const fc = async (n: string, c: string, cid = coEG) =>
      (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,$2,'',$3,true) RETURNING id", [cid, n, c]))[0].id as string;
    const mkRoll = async (bc: string, it: string, cl: string | null, len: number, cid = coEG, wh = whEG, batchId: string | null = null) =>
      (await q(
        `INSERT INTO fabric_rolls(company_id,barcode,roll_no,lot_no,item_id,color_id,warehouse_id,length_m,entry_basis,status,unit_cost,currency_code,import_batch_id)
         VALUES ($1,$2,$2,'L1',$3,$4,$5,$6,'LENGTH','AVAILABLE',10,'EGP',$7) RETURNING id`,
        [cid, bc, it, cl, wh, len, batchId],
      ))[0].id as string;
    const cat = async (p: string | null, code: string, name: string, stage = 'FINISHED', cid = coEG) =>
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,$2,$3,$4,$5,true) RETURNING id', [cid, p, code, name, stage]))[0].id as string;
    const mkBatch = async (cid = coEG, fn = 'orig.xls') =>
      (await q("INSERT INTO purchase_import_batches(company_id,file_name,status) VALUES ($1,$2,'CONFIRMED') RETURNING id", [cid, fn]))[0].id as string;
    const mkImportRow = async (batchId: string, rollId: string | null, raw: Record<string, unknown>, rowNo = 1, cid = coEG) =>
      q(
        `INSERT INTO purchase_import_rows(company_id,batch_id,row_no,raw_data,normalized_data,status,created_roll_id)
         VALUES ($1,$2,$3,$4::jsonb,$4::jsonb,'IMPORTED',$5)`,
        [cid, batchId, rowNo, JSON.stringify(raw), rollId],
      );
    const mkCartela = async (serialNo: string, title: string, artCode: string, designNo: string, itemId: string, barcodeCode: string, cid = coEG, variantId: string | null = null) =>
      (await q(
        `INSERT INTO cartela_labels(company_id,serial_no,title,art_code,design_no,fabric_item_id,fabric_variant_id,barcode_code)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [cid, serialNo, title, artCode, designNo, itemId, variantId, barcodeCode],
      ))[0].id as string;

    const batchEG = await mkBatch(coEG, 'eg_import.xls');
    const batchTR = await mkBatch(coTR, 'tr_import.xls');
    const batchSY = await mkBatch(coSY, 'sy_import.xls');

    // 1) Valid item with shared color + trusted single import source (must succeed in batch & auto-isolate!)
    const itemValid = await mkItem('VALID FABRIC', 'VF-1', '1001', '1001', 'FINISHED');
    const itemOther = await mkItem('OTHER UNTOUCHED', 'OU-1', '2002', '2002', 'FINISHED');
    const sharedColor = await fc('ازرق بحري', 'V2');
    const rValid = await mkRoll('BC-237-V1', itemValid, sharedColor, 50, coEG, whEG, batchEG);
    const rOther = await mkRoll('BC-237-O1', itemOther, sharedColor, 80, coEG, whEG, batchEG);
    await ensureVariant(fakeClient as never, coEG, itemValid, sharedColor);
    await ensureVariant(fakeClient as never, coEG, itemOther, sharedColor);
    await mkImportRow(batchEG, rValid, { itemName: 'VALID FABRIC', itemCode: '1001', colorName: 'كحلي اصلي', colorCode: 'V2' }, 1);
    const l1V = await cat(null, 'VALID FABRIC', 'VALID FABRIC');
    const l2V = await cat(l1V, '1001', '1001');
    const l3V = await cat(l2V, 'ازرق بحري', 'ازرق بحري');
    await cat(l3V, 'V2', 'V2');

    // 2) Item with BLANK commercial color code (like TR PIERE DENIM TOP BOYA / SY ASYA!)
    const itemBlankCode = await mkItem('ASYA TEST', 'AS-1', '5126', '5126', 'FINISHED');
    const blankCodeColor = await fc('BEJ', '');
    const rBlankCode = await mkRoll('BC-237-BC1', itemBlankCode, blankCodeColor, 30, coEG, whEG, batchEG);
    await ensureVariant(fakeClient as never, coEG, itemBlankCode, blankCodeColor);
    await mkImportRow(batchEG, rBlankCode, { itemName: 'ASYA TEST', itemCode: '5126', colorName: 'BEJ', colorCode: '' }, 2);

    // 3) Item with BLANK color name
    const itemBlankName = await mkItem('BLANK NAME', 'BN-1', '5127', '5127', 'FINISHED');
    const blankNameColor = await fc('', 'V9');
    await mkRoll('BC-237-BN1', itemBlankName, blankNameColor, 20, coEG, whEG, batchEG);
    await ensureVariant(fakeClient as never, coEG, itemBlankName, blankNameColor);

    // 4) Item with NO import source (even though it shares color!) — must be blocked from auto batch correction!
    const itemNoSource = await mkItem('NO SOURCE', 'NS-1', '5128', '5128', 'FINISHED');
    await mkRoll('BC-237-NS1', itemNoSource, sharedColor, 25);
    await ensureVariant(fakeClient as never, coEG, itemNoSource, sharedColor);

    // 5) Item with uncolored roll (color_id IS NULL)
    const itemUncolored = await mkItem('UNCOLORED ROLLS', 'UC-1', '5129', '5129', 'FINISHED');
    await mkRoll('BC-237-UC1', itemUncolored, null, 15);

    // 6) Item with 2 linked cartelas for mandatory sync + header sync + undo verification
    const itemHdr = await mkItem('OLD HEADER NAME', 'OH-1', '3300', 'D-3300', 'FINISHED');
    const cHdr = await fc('أبيض', 'V1');
    const cHdr2 = await fc('أسود', 'V2');
    const rHdr = await mkRoll('BC-237-H1', itemHdr, cHdr, 40, coEG, whEG, batchEG);
    const vHdr1 = await ensureVariant(fakeClient as never, coEG, itemHdr, cHdr);
    const vHdr2 = await ensureVariant(fakeClient as never, coEG, itemHdr, cHdr2);
    await mkImportRow(batchEG, rHdr, { itemName: 'NEW HEADER NAME', itemCode: '3301', colorName: 'أبيض', colorCode: 'V1' }, 3);
    const l1H = await cat(null, 'OLD HEADER NAME', 'OLD HEADER NAME');
    const l2H = await cat(l1H, '3300', '3300');
    const l3H = await cat(l2H, 'أبيض', 'أبيض');
    await cat(l3H, 'V1', 'V1');
    const cartA = await mkCartela('0301', 'OLD HEADER NAME', 'OLD HEADER NAME', 'D-3300', itemHdr, 'CB-0301', coEG, vHdr1);
    const cartB = await mkCartela('0302', 'OLD HEADER NAME', '3300', 'D-3300', itemHdr, 'CB-0302', coEG, vHdr2);
    const ccA = (await q(
      `INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,fabric_color_id)
       VALUES ($1,$2,1,'V1','CBC-0301-V1','أبيض',$3) RETURNING id`,
      [coEG, cartA, cHdr],
    ))[0].id as string;
    const ccB = (await q(
      `INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,fabric_color_id)
       VALUES ($1,$2,1,'V1','CBC-0302-V1','أبيض',$3) RETURNING id`,
      [coEG, cartB, cHdr],
    ))[0].id as string;

    // 7) Branch isolation fixtures (TR & SY) — also include a missing-code item in TR & SY
    const trItem = await mkItem('TR ITEM', 'TR-1', '7001', '7001', null, coTR);
    const trColor = await fc('BORDO', '', coTR);
    const rTR = await mkRoll('BC-TR-237', trItem, trColor, 10, coTR, whTR, batchTR);
    await mkImportRow(batchTR, rTR, { itemName: 'TR ITEM', itemCode: '7001', colorName: 'BORDO', colorCode: '' }, 1, coTR);

    const syItem = await mkItem('SY ITEM', 'SY-1', '8001', '8001', null, coSY);
    const syColor = await fc('BEJ', '', coSY);
    const rSY = await mkRoll('BC-SY-237', syItem, syColor, 12, coSY, whSY, batchSY);
    await mkImportRow(batchSY, rSY, { itemName: 'SY ITEM', itemCode: '8001', colorName: 'BEJ', colorCode: '' }, 1, coSY);

    // ═══ A) Scan + «بيانات ناقصة» filter + untrusted source blocking ═══
    const scanAll = (await eg('GET', '/api/inventory/taxonomy/import-audit/items')).json().data;
    const byId = (id: string) => scanAll.items.find((x: any) => x.itemId === id);

    assert.equal(byId(itemValid).canBatchCorrect, true, 'valid item with trusted single source should be batch-eligible');
    assert.equal(byId(itemBlankCode).hasMissingColorData, true, 'blank color code must flag missing data');
    assert.equal(byId(itemBlankCode).canBatchCorrect, false, 'blank color code must NOT be batch-eligible');
    assert.equal(byId(itemBlankName).hasMissingColorData, true, 'blank color name must flag missing data');
    assert.equal(byId(itemBlankName).canBatchCorrect, false, 'blank color name must NOT be batch-eligible');
    assert.equal(byId(itemUncolored).hasMissingColorData, true, 'uncolored roll must flag missing data');
    assert.equal(byId(itemUncolored).canBatchCorrect, false, 'uncolored roll must NOT be batch-eligible');
    assert.equal(byId(itemNoSource).hasImportSource, false, 'no-source item must have hasImportSource=false');
    assert.equal(byId(itemNoSource).canBatchCorrect, false, 'no-source item must NOT be batch-eligible');
    assert.ok(byId(itemNoSource).batchExcludeReason?.includes('مصدر استيراد موثوق'));

    const missingFiltered = (await eg('GET', '/api/inventory/taxonomy/import-audit/items?status=MISSING_DATA')).json().data;
    const missingIds = new Set(missingFiltered.items.map((x: any) => x.itemId));
    assert.ok(missingIds.has(itemBlankCode));
    assert.ok(missingIds.has(itemBlankName));
    assert.ok(missingIds.has(itemUncolored));
    assert.ok(!missingIds.has(itemValid));
    assert.equal(scanAll.totals.missingData, missingFiltered.items.length);

    // Branch isolation: TR sees TR only, SY sees SY only
    const scanTR = (await tr('GET', '/api/inventory/taxonomy/import-audit/items')).json().data;
    const scanSY = (await sy('GET', '/api/inventory/taxonomy/import-audit/items')).json().data;
    assert.equal(scanTR.items.length, 1);
    assert.equal(scanTR.items[0].itemId, trItem);
    assert.equal(scanTR.items[0].hasMissingColorData, true);
    assert.equal(scanTR.items[0].canBatchCorrect, false);
    assert.equal(scanSY.items.length, 1);
    assert.equal(scanSY.items[0].itemId, syItem);
    assert.equal(scanSY.items[0].hasMissingColorData, true);
    assert.equal(scanSY.items[0].canBatchCorrect, false);

    // ═══ B) Batch preview excludes missing-data & untrusted-source WITHOUT crashing ═══
    const bpRes = await eg('POST', '/api/inventory/taxonomy/import-audit/batch-preview', {
      itemIds: [itemValid, itemBlankCode, itemBlankName, itemNoSource, itemUncolored],
    });
    assert.equal(bpRes.statusCode, 200, bpRes.body);
    const bp = bpRes.json().data;
    assert.equal(bp.ok, true, 'partial valid batch preview must return ok=true');
    assert.equal(bp.eligibleCount, 1);
    assert.equal(bp.excludedCount, 4);
    assert.ok(bp.missingDataCount >= 2);
    const bpBy = (id: string) => bp.items.find((x: any) => x.itemId === id);
    assert.equal(bpBy(itemValid).eligible, true);
    assert.equal(bpBy(itemBlankCode).eligible, false);
    assert.equal(bpBy(itemBlankCode).skipKind, 'MISSING_DATA');
    assert.equal(bpBy(itemNoSource).eligible, false);
    assert.equal(bpBy(itemNoSource).skipKind, 'UNTRUSTED_SOURCE');

    // Batch apply with mixed list skips missing/untrusted safely and applies valid item with auto-isolation!
    const otherSnapBefore = await q(
      'SELECT fr.id, fr.color_id, fc.name_ar, fc.color_code FROM fabric_rolls fr JOIN fabric_colors fc ON fc.id = fr.color_id WHERE fr.id = $1',
      [rOther],
    );
    const baRes = await eg('POST', '/api/inventory/taxonomy/import-audit/batch-apply', {
      items: [
        { itemId: itemValid, previewToken: bpBy(itemValid).previewToken },
        { itemId: itemBlankCode, previewToken: null },
        { itemId: itemNoSource, previewToken: null },
      ],
      reason: 'تصحيح جماعي مع استبعاد الناقص وغير الموثوق',
      requestKey: randomUUID(),
    });
    assert.equal(baRes.statusCode, 200, baRes.body);
    const ba = baRes.json().data;
    assert.equal(ba.totalItems, 1);
    assert.equal(ba.skippedCount, 2);
    // Valid item updated AND isolated from other item!
    const validAfter = (await q('SELECT fr.color_id, fc.name_ar, fc.color_code FROM fabric_rolls fr JOIN fabric_colors fc ON fc.id = fr.color_id WHERE fr.id = $1', [rValid]))[0];
    assert.equal(validAfter.name_ar, 'كحلي اصلي');
    assert.equal(validAfter.color_code, 'V2');
    assert.notEqual(validAfter.color_id, sharedColor, 'shared color must be auto-isolated');
    // Non-target item 100% unchanged!
    assert.deepEqual(
      await q('SELECT fr.id, fr.color_id, fc.name_ar, fc.color_code FROM fabric_rolls fr JOIN fabric_colors fc ON fc.id = fr.color_id WHERE fr.id = $1', [rOther]),
      otherSnapBefore,
    );
    // Blank-code item remains untouched (no fake code invented!)
    const blankAfter = (await q('SELECT fc.name_ar, fc.color_code FROM fabric_rolls fr JOIN fabric_colors fc ON fc.id = fr.color_id WHERE fr.id = $1', [rBlankCode]))[0];
    assert.deepEqual(blankAfter, { name_ar: 'BEJ', color_code: '' });

    // Re-scan: valid item should now be APPROVED_RESOLVED (does NOT reappear as OPEN!)
    const rescan = (await eg('GET', '/api/inventory/taxonomy/import-audit/items')).json().data;
    assert.equal(rescan.items.find((x: any) => x.itemId === itemValid).auditStatus, 'APPROVED_RESOLVED');

    // ═══ C) Mandatory sync + cartela header sync (title/art_code/design_no) + barcode preservation + safe undo ═══
    // Intentionally send stock:false, tree:false, cartelaIds:[cartA] only — server MUST override & sync ALL!
    const pvHdrRes = await eg('POST', `/api/inventory/taxonomy/import-audit/items/${itemHdr}/bulk-preview`, {
      rows: [],
      itemPatch: { name: 'NEW HEADER NAME', code: '3301', designNo: 'D-3301' },
      targets: { stock: false, tree: false, cartelaIds: [cartA], preserveBarcodes: true },
    });
    assert.equal(pvHdrRes.statusCode, 200, pvHdrRes.body);
    const pvHdr = pvHdrRes.json().data;
    assert.equal(pvHdr.ok, true);
    assert.equal(pvHdr.cartelaHeaderUpdates.length, 2, 'ALL linked cartela headers must be included even if client passed only one');

    const apHdrRes = await eg('POST', `/api/inventory/taxonomy/import-audit/items/${itemHdr}/bulk-apply`, {
      rows: [],
      itemPatch: { name: 'NEW HEADER NAME', code: '3301', designNo: 'D-3301' },
      targets: { stock: false, tree: false, cartelaIds: [cartA], preserveBarcodes: true },
      previewToken: pvHdr.previewToken,
      reason: 'توحيد اسم الخامة وكودها والدسان مع ترويسة الكارتيلتين',
      requestKey: randomUUID(),
    });
    assert.equal(apHdrRes.statusCode, 200, apHdrRes.body);
    const opHdrId = apHdrRes.json().data.operationId;

    // Verify item, tree, BOTH cartela headers updated & ALL barcodes preserved!
    assert.deepEqual(
      (await q('SELECT name, supplier_code, design_no FROM fabric_items WHERE id = $1', [itemHdr]))[0],
      { name: 'NEW HEADER NAME', supplier_code: '3301', design_no: 'D-3301' },
    );
    assert.deepEqual(
      await q('SELECT serial_no, title, art_code, design_no, barcode_code FROM cartela_labels WHERE id = ANY($1::uuid[]) ORDER BY serial_no', [[cartA, cartB]]),
      [
        { serial_no: '0301', title: 'NEW HEADER NAME', art_code: 'NEW HEADER NAME', design_no: 'D-3301', barcode_code: 'CB-0301' },
        { serial_no: '0302', title: 'NEW HEADER NAME', art_code: '3301', design_no: 'D-3301', barcode_code: 'CB-0302' },
      ],
    );
    assert.deepEqual(
      (await q('SELECT barcode_code FROM cartela_label_colors WHERE id = ANY($1::uuid[]) ORDER BY barcode_code', [[ccA, ccB]])).map((x) => x.barcode_code),
      ['CBC-0301-V1', 'CBC-0302-V1'],
    );
    assert.equal((await q('SELECT barcode FROM fabric_rolls WHERE id = $1', [rHdr]))[0].barcode, 'BC-237-H1');
    assert.equal((await q('SELECT name FROM fabric_categories WHERE id = $1', [l1H]))[0].name, 'NEW HEADER NAME');
    assert.equal((await q('SELECT code FROM fabric_categories WHERE id = $1', [l2H]))[0].code, '3301');

    // Undo MUST reject with 409 if a cartela header was edited afterward!
    await q("UPDATE cartela_labels SET title = 'MANUAL EDIT' WHERE id = $1", [cartB]);
    const undoBlocked = await eg('POST', `/api/inventory/taxonomy/operations/${opHdrId}/undo`, {});
    assert.equal(undoBlocked.statusCode, 409, 'undo must reject when cartela header changed later');
    // Restore manual edit so clean undo succeeds!
    await q("UPDATE cartela_labels SET title = 'NEW HEADER NAME' WHERE id = $1", [cartB]);
    const undoOk = await eg('POST', `/api/inventory/taxonomy/operations/${opHdrId}/undo`, {});
    assert.equal(undoOk.statusCode, 200, undoOk.body);

    // Confirm item, tree, and BOTH cartela headers restored identically!
    assert.deepEqual(
      (await q('SELECT name, supplier_code, design_no FROM fabric_items WHERE id = $1', [itemHdr]))[0],
      { name: 'OLD HEADER NAME', supplier_code: '3300', design_no: 'D-3300' },
    );
    assert.deepEqual(
      await q('SELECT serial_no, title, art_code, design_no, barcode_code FROM cartela_labels WHERE id = ANY($1::uuid[]) ORDER BY serial_no', [[cartA, cartB]]),
      [
        { serial_no: '0301', title: 'OLD HEADER NAME', art_code: 'OLD HEADER NAME', design_no: 'D-3300', barcode_code: 'CB-0301' },
        { serial_no: '0302', title: 'OLD HEADER NAME', art_code: '3300', design_no: 'D-3300', barcode_code: 'CB-0302' },
      ],
    );
    assert.equal((await q('SELECT name FROM fabric_categories WHERE id = $1', [l1H]))[0].name, 'OLD HEADER NAME');
    assert.equal((await q('SELECT code FROM fabric_categories WHERE id = $1', [l2H]))[0].code, '3300');

    // ═══ D) Shared eligibility parity (canBatchCorrect === previewBatch eligible) across all failure modes ═══
    // D1) Final-state duplicate code conflict caused by import originals (like LA PERLA: V1->V3 & V2->V3)
    const itemFinalDup = await mkItem('FINAL DUP ITEM', 'IC-FD1', '4101', '', 'FINISHED', coEG);
    const colFD1 = await fc('زيتي', 'V1', coEG);
    const colFD2 = await fc('منت', 'V2', coEG);
    await ensureVariant(fakeClient as never, coEG, itemFinalDup, colFD1);
    await ensureVariant(fakeClient as never, coEG, itemFinalDup, colFD2);
    const rFD1 = await mkRoll('BC-FD1', itemFinalDup, colFD1, 20, coEG, whEG, batchEG);
    const rFD2 = await mkRoll('BC-FD2', itemFinalDup, colFD2, 20, coEG, whEG, batchEG);
    await mkImportRow(batchEG, rFD1, { itemName: 'FINAL DUP ITEM', itemCode: '4101', colorName: 'زيتي', colorCode: 'V3' }, 41, coEG);
    await mkImportRow(batchEG, rFD2, { itemName: 'FINAL DUP ITEM', itemCode: '4101', colorName: 'منت', colorCode: 'V3' }, 42, coEG);

    // D2) Cartela duplicate code collision caused by import originals (like MASSIMO PLUS)
    const itemCartDup = await mkItem('CARTELA DUP ITEM', 'IC-CD1', '4102', '', 'FINISHED', coEG);
    const colCD1 = await fc('اوف وايت', 'V1', coEG);
    const vCD1 = await ensureVariant(fakeClient as never, coEG, itemCartDup, colCD1);
    const rCD1 = await mkRoll('BC-CD1', itemCartDup, colCD1, 15, coEG, whEG, batchEG);
    await mkImportRow(batchEG, rCD1, { itemName: 'CARTELA DUP ITEM', itemCode: '4102', colorName: 'اوف وايت', colorCode: 'V2' }, 43, coEG);
    const cartDup = await mkCartela('0402', 'CARTELA DUP ITEM', '4102', '', itemCartDup, 'CB-0402', coEG, vCD1);
    await q(
      "INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,name_ar,color_code,barcode_code,sort_order) VALUES ($1,$2,1,'2 اوف وايت','V2','CBC-0402-V2',1),($1,$2,2,'اوف وايت','V1','CBC-0402-V1',2)",
      [coEG, cartDup],
    );

    // D3) Incomplete import source color code while inventory color has a code (like SY moscow cizgili)
    const itemSrcMiss = await mkItem('SRC MISSING CODE', 'IC-SM1', '4103', '', 'FINISHED', coSY);
    const colSM1 = await fc('خاكي', 'K1', coSY);
    await ensureVariant(fakeClient as never, coSY, itemSrcMiss, colSM1);
    const rSM1 = await mkRoll('BC-SM1', itemSrcMiss, colSM1, 30, coSY, whSY, batchSY);
    await mkImportRow(batchSY, rSM1, { itemName: 'SRC MISSING CODE', itemCode: '4103', colorName: 'خاكي', colorCode: '' }, 44, coSY);

    // D4) Inactive unshared color matching target (throwOnInactive blocker)
    const itemInact = await mkItem('INACT TARGET', 'IC-IN1', '4104', '', 'FINISHED', coTR);
    const colINAct = await fc('كحلي قديم', 'V1', coTR);
    const colINDis = (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,'كحلي','','V2',false) RETURNING id", [coTR]))[0].id as string;
    await ensureVariant(fakeClient as never, coTR, itemInact, colINAct);
    await ensureVariant(fakeClient as never, coTR, itemInact, colINDis);
    const rIN1 = await mkRoll('BC-IN1', itemInact, colINAct, 25, coTR, whTR, batchTR);
    await mkImportRow(batchTR, rIN1, { itemName: 'INACT TARGET', itemCode: '4104', colorName: 'كحلي', colorCode: 'V3' }, 45, coTR);
    await q("UPDATE purchase_import_rows SET raw_data = jsonb_set(raw_data, '{colorCode}', '\"V2\"'), normalized_data = jsonb_set(normalized_data, '{colorCode}', '\"V2\"') WHERE created_roll_id = $1", [rIN1]);

    // Check EG D1 & D2
    const scanEgD = (await eg('GET', '/api/inventory/taxonomy/import-audit/items')).json().data.items;
    const rowD1 = scanEgD.find((x: any) => x.itemId === itemFinalDup);
    const rowD2 = scanEgD.find((x: any) => x.itemId === itemCartDup);
    assert.equal(rowD1.canBatchCorrect, false, 'final-state duplicate code must be excluded in table');
    assert.equal(rowD1.batchExcludeKind, 'CONFLICT');
    assert.match(rowD1.batchExcludeReason, /V3/);
    assert.equal(rowD2.canBatchCorrect, false, 'cartela duplicate code collision must be excluded in table');
    assert.equal(rowD2.batchExcludeKind, 'CONFLICT');
    assert.match(rowD2.batchExcludeReason, /V2/);
    const pvD = (await eg('POST', '/api/inventory/taxonomy/import-audit/batch-preview', { itemIds: [itemFinalDup, itemCartDup] })).json().data;
    assert.equal(pvD.eligibleCount, 0);
    assert.equal(pvD.items.find((x: any) => x.itemId === itemFinalDup).skipKind, 'CONFLICT');
    assert.equal(pvD.items.find((x: any) => x.itemId === itemCartDup).skipKind, 'CONFLICT');

    // Check SY D3
    const scanSyD = (await sy('GET', '/api/inventory/taxonomy/import-audit/items')).json().data.items;
    const rowD3 = scanSyD.find((x: any) => x.itemId === itemSrcMiss);
    assert.equal(rowD3.hasMissingColorData, true, 'incomplete import source must set hasMissingColorData');
    assert.equal(rowD3.canBatchCorrect, false, 'incomplete import source must NOT be eligible in table');
    assert.equal(rowD3.batchExcludeKind, 'MISSING_DATA');
    const pvSyD = (await sy('POST', '/api/inventory/taxonomy/import-audit/batch-preview', { itemIds: [itemSrcMiss] })).json().data;
    assert.equal(pvSyD.eligibleCount, 0);
    assert.equal(pvSyD.items[0].skipKind, 'MISSING_DATA');

    // Check TR D4
    const scanTrD = (await tr('GET', '/api/inventory/taxonomy/import-audit/items')).json().data.items;
    const rowD4 = scanTrD.find((x: any) => x.itemId === itemInact);
    assert.equal(rowD4.canBatchCorrect, false, 'inactive unshared color collision must be excluded in table');
    assert.equal(rowD4.batchExcludeKind, 'CONFLICT');
    assert.match(rowD4.batchExcludeReason, /معطّل/);
    const pvTrD = (await tr('POST', '/api/inventory/taxonomy/import-audit/batch-preview', { itemIds: [itemInact] })).json().data;
    assert.equal(pvTrD.eligibleCount, 0);
    assert.equal(pvTrD.items[0].skipKind, 'CONFLICT');

    console.log('[N-0237 test] ALL SCENARIOS PASSED ✅');
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    setPoolOverrideForTests(null);
    await db.end();
  }
});
