import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
const __testDir = dirname(fileURLToPath(import.meta.url));
import pg from 'pg';
import { buildApp } from '../app.js';
import { setPoolOverrideForTests } from '../db/pool.js';
import { signAuthToken } from '../middleware/auth.js';
import { syncCategoryUpdateToMasterData } from '../services/syncCategoryToMasterData.js';
import { ensureVariant } from '../services/fabricTaxonomyService.js';

const testDbUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || 'postgresql://postgres@127.0.0.1:55483/clotex_ui_demo';

test('N-0229 full taxonomy safety: P0 G-01..G-04, isolation, barcode policy, P1 swap/adopt-cartela/manual-edit/selective-targets/stale-preview, G-05 uniqueness, historical reprint, rollback, concurrency', {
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
      if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp_n229_${++sp}`);
      if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp_n229_${sp--}`);
      if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp_n229_${sp--}`);
      return db.query(sql, params);
    },
    release: () => undefined, on: () => undefined,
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

    const co = randomUUID(), co2 = randomUUID();
    const admId = randomUUID(), viewerId = randomUUID(), editorOnlyId = randomUUID();
    const wh = randomUUID();
    await q("INSERT INTO companies(id,name,code,is_active,default_currency_code) VALUES ($1,'EG-N0229',$3,true,'EGP'),($2,'SY-N0229',$4,true,'SYP')", [co, co2, `EG${co.slice(0, 6)}`, `SY${co2.slice(0, 6)}`]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    await setCompanyActivationStatus(fakeClient as never, co2, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$4,'adm229','x','admin',true,'مدير'),($2,$4,'vw229','x','viewer',true,'مشاهد'),($3,$4,'ed229','x','accountant',true,'محرر بلا اعتماد')", [admId, viewerId, editorOnlyId, co]);
    await q("INSERT INTO warehouses(id,company_id,name,code) VALUES ($1,$2,'مخزن جاهز','W229')", [wh, co]);

    const tAdm = signAuthToken({ sub: admId, companyId: co, username: 'adm229', role: 'admin', permissions: [], isPlatformAdmin: false });
    const tVw = signAuthToken({ sub: viewerId, companyId: co, username: 'vw229', role: 'viewer', permissions: [], isPlatformAdmin: false });
    const tEd = signAuthToken({ sub: editorOnlyId, companyId: co, username: 'ed229', role: 'accountant', permissions: ['taxonomy.edit', 'taxonomy.move', 'taxonomy.audit'], isPlatformAdmin: false });

    const call = (tok: string) => async (method: string, path: string, payload?: unknown) =>
      app.inject({ method: method as any, url: path, headers: { authorization: `Bearer ${tok}` }, payload: payload as any });
    const adm = call(tAdm), vw = call(tVw), ed = call(tEd);

    const cat = async (p: string | null, code: string, name: string, stage: string | null = 'FINISHED', cid = co) =>
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage,is_active) VALUES ($1,$2,$3,$4,$5,true) RETURNING id', [cid, p, code, name, stage]))[0].id as string;
    const fc = async (n: string, c: string, cid = co, active = true) =>
      (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,$2,'',$3,$4) RETURNING id", [cid, n, c, active]))[0].id as string;
    let bcSeq = 1;
    const addRoll = async (itemId: string, colorId: string, qty: number, status = 'AVAILABLE', basis = 'LENGTH', cid = co) => {
      const bc = `N229-${String(bcSeq++).padStart(5, '0')}`;
      return (await q(
        "INSERT INTO fabric_rolls(company_id,warehouse_id,item_id,color_id,roll_no,barcode,length_m,status,entry_basis) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id, barcode",
        [cid, wh, itemId, colorId, String(bcSeq), bc, qty, status, basis],
      ))[0] as { id: string; barcode: string };
    };

    const movBefore = (await q('SELECT count(*)::int n FROM inventory_movements WHERE company_id=$1', [co]))[0].n;
    const glBefore = (await q('SELECT count(*)::int n FROM journal_entries WHERE company_id=$1', [co]))[0].n;

    // ── 1) S1 / S10: SHORT / 1101 atomic swap (rolls + tree + selected cartela, barcode preserved, full undo, selective cartela exclusion!) ──
    const sItem = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'1101','1101','SHORT','FINISHED') RETURNING id", [co]))[0].id as string;
    const sm = await cat(null, '', 'SHORT'), sd = await cat(sm, '1101', '');
    const sr3 = await cat(sd, '', 'روز'), sr4 = await cat(sr3, 'V2', '');
    const sb3 = await cat(sd, '', 'لبني'), sb4 = await cat(sb3, 'V3', '');
    const cRoseV2 = await fc('روز', 'V2'), cBlueV3 = await fc('لبني', 'V3');
    const rRose = await addRoll(sItem, cRoseV2, 100);
    const rBlue = await addRoll(sItem, cBlueV3, 120, 'RESERVED');
    const gS1 = await adm('POST', '/api/cartela/generate', { title: 'SHORT', artCode: 'SHORT', designNo: '1101', fabricItemId: sItem, colour: 'x', serialNo: '1101' });
    assert.equal(gS1.statusCode, 201, gS1.body);
    const sCid1 = gS1.json().data.id as string;
    await adm('POST', `/api/cartela/${sCid1}/color-suggestions`, { categoryIds: [sr4, sb4] });
    // Second linked cartela (will be intentionally excluded during swap -> must turn NEW_DIFFERENCES!)
    const vLeg = (await q("INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code,is_active) VALUES ($1,$2,$3,'LEG-1102',true) RETURNING id", [co, sItem, cRoseV2]))[0].id as string;
    const sCid2 = (await q("INSERT INTO cartela_labels(company_id,title,art_code,design_no,fabric_item_id,fabric_variant_id,colour,serial_no) VALUES ($1,'SHORT B','SHORT','1101',$2,$3,'x','1102') RETURNING id", [co, sItem, vLeg]))[0].id as string;
    await q("INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,sort_order,fabric_color_id) VALUES ($1,$2,1,'V2','1102-V2','روز',1,$3),($1,$2,2,'V3','1102-V3','لبني',2,$4)", [co, sCid2, cRoseV2, cBlueV3]);
    assert.equal((await adm('POST', `/api/cartela/${sCid2}/stock-reconcile/approve`, {})).statusCode, 200);

    // Direct single edit blocked (409)
    assert.equal((await adm('POST', '/api/inventory/taxonomy/edit', { entity: 'color', id: cRoseV2, patch: { color_code: 'V3' }, reason: 'swap single', requestKey: 'n229-s1-single' })).statusCode, 409);

    const recS1 = (await adm('GET', `/api/cartela/${sCid1}/stock-reconcile`)).json().data;
    const roseRow = recS1.rows.find((r: any) => r.colorName === 'روز');
    const blueRow = recS1.rows.find((r: any) => r.colorName === 'لبني');
    const swapPv = await adm('POST', `/api/cartela/${sCid1}/stock-reconcile/resolve`, {
      action: 'SWAP_CODES', rowKey: roseRow.key, swapWithRowKey: blueRow.key,
      updateTree: true, updateStock: true, selectedCartelaIds: [sCid1],
      reason: 'تبديل روز ولبني', requestKey: 'n229-s1-swap-1', preview: true,
    });
    assert.equal(swapPv.statusCode, 200, swapPv.body);
    const up = swapPv.json().data.unifiedPreview;
    assert.equal(up.rolls.totalBarcodes, 2);
    assert.equal(up.totals.meters, 220);
    assert.equal(up.breakdown.available, 1);
    assert.equal(up.breakdown.reserved, 1);
    assert.ok(up.previewToken);

    // Apply with selectedCartelaIds = [sCid1] (excludes sCid2!)
    const swapAp = await adm('POST', `/api/cartela/${sCid1}/stock-reconcile/resolve`, {
      action: 'SWAP_CODES', rowKey: roseRow.key, swapWithRowKey: blueRow.key,
      updateTree: true, updateStock: true, selectedCartelaIds: [sCid1],
      previewToken: up.previewToken,
      reason: 'تبديل روز ولبني', requestKey: 'n229-s1-swap-1', preview: false,
    });
    assert.equal(swapAp.statusCode, 201, swapAp.body);
    const swapActionId = swapAp.json().data.actionId as string;

    // Verify rolls, tree, and sCid1 ALL swapped atomically, zero temp codes, printed barcodes preserved!
    assert.equal((await q('SELECT count(*)::int n FROM fabric_categories WHERE company_id=$1 AND code LIKE $2', [co, '__SW_%']))[0].n, 0);
    assert.equal((await q('SELECT count(*)::int n FROM cartela_label_colors WHERE company_id=$1 AND (color_code LIKE $2 OR barcode_code LIKE $3)', [co, '__SW_%', '__UBC_%']))[0].n, 0);
    const treeSwap = await q('SELECT c3.name, c4.code FROM fabric_categories c3 JOIN fabric_categories c4 ON c4.parent_id=c3.id WHERE c3.parent_id=$1 ORDER BY c3.name', [sd]);
    assert.deepEqual(treeSwap, [{ name: 'روز', code: 'V3' }, { name: 'لبني', code: 'V2' }]);
    const cart1Swap = await q('SELECT name_ar, color_code, barcode_code FROM cartela_label_colors WHERE cartela_label_id=$1 ORDER BY name_ar', [sCid1]);
    assert.deepEqual(cart1Swap, [
      { name_ar: 'روز', color_code: 'V3', barcode_code: '1101-V2' },
      { name_ar: 'لبني', color_code: 'V2', barcode_code: '1101-V3' },
    ], 'printed barcode_code MUST stay unchanged!');
    const recS1After = (await adm('GET', `/api/cartela/${sCid1}/stock-reconcile`)).json().data;
    assert.equal(recS1After.remaining, 0, '0 reconcile conflicts after atomic swap!');
    // Excluded approved cartela #2 MUST turn NEW_DIFFERENCES!
    const recS2After = (await adm('GET', `/api/cartela/${sCid2}/stock-reconcile`)).json().data;
    assert.equal(recS2After.review.state, 'NEW_DIFFERENCES', 'excluded approved cartela MUST flag NEW_DIFFERENCES');
    // Roll reservation & barcode intact
    const rollAfter = (await q('SELECT barcode, status, length_m::float qty FROM fabric_rolls WHERE id=$1', [rBlue.id]))[0];
    assert.deepEqual(rollAfter, { barcode: rBlue.barcode, status: 'RESERVED', qty: 120 });

    // Single atomic undo reverts rolls + tree + cartela!
    const swapUndo = await adm('POST', `/api/cartela/${sCid1}/stock-reconcile/undo`, { actionId: swapActionId });
    assert.equal(swapUndo.statusCode, 200, swapUndo.body);
    const treeBack = await q('SELECT c3.name, c4.code FROM fabric_categories c3 JOIN fabric_categories c4 ON c4.parent_id=c3.id WHERE c3.parent_id=$1 ORDER BY c3.name', [sd]);
    assert.deepEqual(treeBack, [{ name: 'روز', code: 'V2' }, { name: 'لبني', code: 'V3' }]);
    const cart1Back = await q('SELECT name_ar, color_code, barcode_code FROM cartela_label_colors WHERE cartela_label_id=$1 ORDER BY name_ar', [sCid1]);
    assert.deepEqual(cart1Back, [
      { name_ar: 'روز', color_code: 'V2', barcode_code: '1101-V2' },
      { name_ar: 'لبني', color_code: 'V3', barcode_code: '1101-V3' },
    ]);

    // ── 2) S2: G-04 name_ar filter on depth-3 sync + barcode preservation ──
    const lA3 = await cat(sd, '', 'لون تجريبي أ'), lA4 = await cat(lA3, 'V99', '');
    await cat(await cat(sd, '', 'لون تجريبي ب'), 'V99', '');
    await q("INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,sort_order) VALUES ($1,$2,8,'V99','1101-V99A','لون تجريبي أ',8)", [co, sCid1]);
    await q("INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,sort_order) VALUES ($1,$2,9,'V99','1102-V99B','لون تجريبي ب',9)", [co, sCid2]);
    await q("UPDATE fabric_categories SET code='V98' WHERE id=$1", [lA4]);
    await syncCategoryUpdateToMasterData(db as any, co, { id: lA4, parent_id: lA3, code: 'V99', name: '' }, { id: lA4, parent_id: lA3, code: 'V98', name: '' }, { preserveBarcodes: true });
    const checkA = (await q("SELECT name_ar, color_code, barcode_code FROM cartela_label_colors WHERE cartela_label_id=$1 AND name_ar='لون تجريبي أ'", [sCid1]))[0];
    const checkB = (await q("SELECT name_ar, color_code, barcode_code FROM cartela_label_colors WHERE cartela_label_id=$1 AND name_ar='لون تجريبي ب'", [sCid2]))[0];
    assert.deepEqual(checkA, { name_ar: 'لون تجريبي أ', color_code: 'V98', barcode_code: '1101-V99A' }, 'depth-3 sync MUST update target color AND preserve barcode_code!');
    assert.deepEqual(checkB, { name_ar: 'لون تجريبي ب', color_code: 'V99', barcode_code: '1102-V99B' }, 'depth-3 sync MUST NOT overwrite unrelated color sharing V99!');

    // ── 3) S3: MOSOLIN LINEN / 2601 — shared color blocked on ALL paths without withinItemId, safe fork WITH withinItemId ──
    const m1 = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'2601','2601','MOSOLIN LINEN','FINISHED') RETURNING id", [co]))[0].id as string;
    const m2 = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'9900','9900','OTHER LINEN','FINISHED') RETURNING id", [co]))[0].id as string;
    const cShared = await fc('أخضر مشترك', 'V1');
    const rm1 = await addRoll(m1, cShared, 50);
    const rm2 = await addRoll(m2, cShared, 60);
    const cNoCodeShared = await fc('رمادي بلا كود', '');
    await addRoll(m1, cNoCodeShared, 25);
    await addRoll(m2, cNoCodeShared, 35);

    // Path B: /taxonomy/edit without withinItemId -> 409 SHARED_COLOR
    const rEditBlock = await adm('POST', '/api/inventory/taxonomy/edit', { entity: 'color', id: cShared, patch: { color_code: 'V6' }, reason: 'test shared', requestKey: 'n229-s3-block1' });
    assert.equal(rEditBlock.statusCode, 409);
    assert.equal(rEditBlock.json().code, 'SHARED_COLOR');
    // Path C: PUT /api/fabric/colors/:id without withinItemId -> 409 SHARED_COLOR
    assert.equal((await adm('PUT', `/api/fabric/colors/${cShared}`, { name_ar: 'أخضر مشترك', color_code: 'V8' })).statusCode, 409);
    // Path D: assign-code without withinItemId -> 409
    assert.equal((await adm('POST', `/api/fabric/colors/${cNoCodeShared}/assign-code`, { code: 'V15' })).statusCode, 409);
    // Safe WITH withinItemId: forks ONLY m1, leaves m2 at V1!
    const rEditFork = await adm('POST', '/api/inventory/taxonomy/edit', { entity: 'color', id: cShared, withinItemId: m1, patch: { color_code: 'V6' }, reason: 'isolate m1', requestKey: 'n229-s3-fork1' });
    assert.equal(rEditFork.statusCode, 200, rEditFork.body);
    assert.equal((await q('SELECT fc.color_code FROM fabric_rolls r JOIN fabric_colors fc ON fc.id=r.color_id WHERE r.id=$1', [rm1.id]))[0].color_code, 'V6');
    assert.equal((await q('SELECT fc.color_code FROM fabric_rolls r JOIN fabric_colors fc ON fc.id=r.color_id WHERE r.id=$1', [rm2.id]))[0].color_code, 'V1');

    // ── 4) S5: Strict item_id isolation for two items sharing EXACT name & dsan + ambiguousItems picker! ──
    const d1 = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'IMP-7700-A','7700','SHARED FAB','FINISHED') RETURNING id", [co]))[0].id as string;
    const d2 = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'IMP-7700-B','7700','SHARED FAB','FINISHED') RETURNING id", [co]))[0].id as string;
    const cD = await fc('أبيض', 'V1');
    await addRoll(d1, cD, 40); await addRoll(d1, cD, 45);
    await addRoll(d2, cD, 90); await addRoll(d2, cD, 95); await addRoll(d2, cD, 99);
    const gD1 = await adm('POST', '/api/cartela/generate', { title: 'SHARED1', artCode: 'SHARED FAB', designNo: '7700', fabricItemId: d1, colour: 'x', serialNo: '7701' });
    const recD1 = (await adm('GET', `/api/cartela/${gD1.json().data.id}/stock-reconcile`)).json().data;
    assert.equal(recD1.totals.rolls, 2, 'MUST isolate strictly to d1 (2 rolls, NOT 5!)');
    // Unlinked cartela must report ambiguousItems (2 items) and return 0 pooled rolls!
    const a1 = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'IMP-7710-A','7710','AMB FAB','FINISHED') RETURNING id", [co]))[0].id as string;
    const a2 = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'IMP-7710-B','7710','AMB FAB','FINISHED') RETURNING id", [co]))[0].id as string;
    await addRoll(a1, cD, 10); await addRoll(a2, cD, 20);
    const gUnl = (await q("INSERT INTO cartela_labels(company_id,title,art_code,design_no,fabric_item_id,colour,serial_no) VALUES ($1,'UNL','AMB FAB','7710',NULL,'x','7702') RETURNING id", [co]))[0].id as string;
    const recUnl = (await adm('GET', `/api/cartela/${gUnl}/stock-reconcile`)).json().data;
    assert.equal(recUnl.ambiguousItems.length, 2);
    assert.equal(recUnl.totals.rolls, 0, 'MUST NOT silently pool ambiguous items!');

    // ── 5) S8: ADOPT_CARTELA (creates tree node without fake stock + full undo!) ──
    await q("INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,sort_order) VALUES ($1,$2,12,'V12','1101-V12','تركواز خاص',12)", [co, sCid1]);
    const recS8 = (await adm('GET', `/api/cartela/${sCid1}/stock-reconcile`)).json().data;
    const turqRow = recS8.rows.find((r: any) => r.colorName === 'تركواز خاص');
    assert.equal(turqRow.status, 'CARTELA_NOT_IN_TREE');
    assert.ok(turqRow.allowedActions.includes('ADOPT_CARTELA'));
    const rollsBeforeAdopt = (await q('SELECT count(*)::int n FROM fabric_rolls WHERE company_id=$1 AND item_id=$2', [co, sItem]))[0].n;
    const acAp = await adm('POST', `/api/cartela/${sCid1}/stock-reconcile/resolve`, {
      action: 'ADOPT_CARTELA', rowKey: turqRow.key, updateTree: true, updateStock: false,
      reason: 'اعتماد لون الكارتيلة بالشجرة', requestKey: 'n229-adopt-cartela-1', preview: false,
    });
    assert.equal(acAp.statusCode, 201, acAp.body);
    assert.equal((await q('SELECT count(*)::int n FROM fabric_rolls WHERE company_id=$1 AND item_id=$2', [co, sItem]))[0].n, rollsBeforeAdopt, 'NO fake stock!');
    assert.equal((await q("SELECT count(*)::int n FROM fabric_categories WHERE company_id=$1 AND parent_id=$2 AND name='تركواز خاص'", [co, sd]))[0].n, 1);
    assert.equal((await adm('POST', `/api/cartela/${sCid1}/stock-reconcile/undo`, { actionId: acAp.json().data.actionId })).statusCode, 200);
    assert.equal((await q("SELECT count(*)::int n FROM fabric_categories WHERE company_id=$1 AND parent_id=$2 AND name='تركواز خاص'", [co, sd]))[0].n, 0);

    // ── 6) Barcode permanence on PUT /api/cartela/color-swatches/:id + strict permission guards ──
    const swId = (await q("SELECT id FROM cartela_label_colors WHERE cartela_label_id=$1 AND name_ar='تركواز خاص'", [sCid1]))[0].id as string;
    const swEd = await ed('PUT', `/api/cartela/color-swatches/${swId}`, { colorCode: 'V19', nameAr: 'تركواز خاص', nameTr: '' });
    assert.equal(swEd.statusCode, 200, swEd.body);
    assert.equal(swEd.json().data.barcode_code, '1101-V12', 'printed barcode preserved!');
    const swRegenDeniedEd = await ed('PUT', `/api/cartela/color-swatches/${swId}`, { colorCode: 'V19', nameAr: 'تركواز خاص', nameTr: '', regenerateBarcode: true });
    assert.equal(swRegenDeniedEd.statusCode, 409, 'regenerateBarcode is permanently blocked!');
    assert.equal(swRegenDeniedEd.json().code, 'CARTELA_IMMUTABLE');
    const swRegenDeniedAdm = await adm('PUT', `/api/cartela/color-swatches/${swId}`, { colorCode: 'V19', nameAr: 'تركواز خاص', nameTr: '', regenerateBarcode: true });
    assert.equal(swRegenDeniedAdm.statusCode, 409, 'regenerateBarcode is permanently blocked even for admin!');
    assert.equal(swRegenDeniedAdm.json().code, 'CARTELA_IMMUTABLE');
    // Strict 403 permission checks remain enforced for unauthorized editor!
    const swRelinkDeniedEd = await ed('PUT', `/api/cartela/color-swatches/${swId}`, { colorCode: 'V19', nameAr: 'تركواز خاص', nameTr: '', fabricColorId: cRoseV2 });
    assert.equal(swRelinkDeniedEd.statusCode, 403, 'changing fabricColorId requires cartela.correct permission!');
    const bulkRegenDeniedEd = await ed('POST', `/api/cartela/${sCid1}/stock-reconcile/bulk-preview`, {
      rows: [{ rowKey: `c:${cRoseV2}`, targetName: 'تركواز خاص', targetCode: 'V19' }],
      targets: { regenerateBarcodes: true },
    });
    assert.equal(bulkRegenDeniedEd.statusCode, 403, 'bulk regenerateBarcodes still requires approve_bulk!');

    // ── 7) RBAC viewer = 403 on ALL mutating endpoints + G-03 DELETE used nodes = 409 + toggle active = 409 ──
    assert.equal((await vw('PUT', `/api/fabric/categories/${sr4}`, { parent_id: sr3, code: 'V9', name: '' })).statusCode, 403);
    assert.equal((await vw('PATCH', `/api/fabric/categories/${sr4}/toggle-status`, {})).statusCode, 403);
    assert.equal((await vw('PATCH', `/api/fabric/colors/${cRoseV2}/toggle-status`, {})).statusCode, 403);
    assert.equal((await vw('PATCH', `/api/fabric/items/${sItem}/toggle-status`, {})).statusCode, 403);
    assert.equal((await vw('POST', '/api/fabric/categories/sync-from-materials', {})).statusCode, 403);
    assert.equal((await vw('PATCH', '/api/fabric/items/classify', { ids: [sItem], season: 'SUMMER' })).statusCode, 403);
    assert.equal((await vw('PATCH', '/api/fabric/items/season', { ids: [sItem], season: 'SUMMER' })).statusCode, 403);
    assert.equal((await vw('POST', `/api/cartela/${sCid1}/stock-reconcile/resolve`, { action: 'DEFER', rowKey: roseRow.key, reason: 'block viewer', requestKey: 'n229-vw-defer', preview: false })).statusCode, 403);
    assert.equal((await vw('POST', `/api/cartela/${sCid1}/stock-reconcile/resolve`, { action: 'CARTELA_ONLY', rowKey: roseRow.key, reason: 'block viewer', requestKey: 'n229-vw-co', preview: false })).statusCode, 403);
    assert.equal((await adm('DELETE', `/api/fabric/categories/${sr4}?reason=must+fail`)).statusCode, 409, 'G-03: used level-4 node MUST NOT be deleted!');
    assert.equal((await adm('DELETE', `/api/fabric/categories/${sd}?reason=must+fail&confirmSubtree=1`)).statusCode, 409, 'G-03: used level-2 node MUST NOT be deleted!');
    assert.equal((await adm('PATCH', `/api/fabric/colors/${cRoseV2}/toggle-status`, {})).statusCode, 409, 'used color MUST NOT be deactivated!');
    assert.equal((await adm('PATCH', `/api/fabric/items/${sItem}/toggle-status`, {})).statusCode, 409, 'used item MUST NOT be deactivated!');

    // ── 8) STALE_PREVIEW guard ──
    const staleRes = await adm('POST', `/api/cartela/${sCid1}/stock-reconcile/resolve`, {
      action: 'DEFER', rowKey: turqRow.key, previewToken: '000000000000000000000000',
      reason: 'stale test', requestKey: 'n229-stale-1', preview: false,
    });
    assert.equal(staleRes.statusCode, 409);
    assert.equal(staleRes.json().code, 'STALE_PREVIEW');

    // ── 9) Inactive variant NOT silently reused! ──
    const cInact = await fc('لون معطّل', 'V55', co, true);
    await q("INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code,is_active) VALUES ($1,$2,$3,'VAR-INACT-229',false)", [co, sItem, cInact]);
    await assert.rejects(() => ensureVariant(db as any, co, sItem, cInact), /معطّل/);

    // ── 10) Historical invoice reprint snapshot preserved across relink! ──
    const cust = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C229','زبون إعادة طباعة')", [cust, co]);
    const invId = randomUUID();
    const invNo = `SI-229-${co.slice(0, 4)}`;
    await q("INSERT INTO sales_invoices(id,company_id,customer_id,invoice_no,invoice_date,subtotal,total_amount,currency_code) VALUES ($1,$2,$3,$4,current_date,100,100,'USD')", [invId, co, cust, invNo]);
    const cOrig = await fc('ذهبي تاريخي', 'V70');
    const cNext = await fc('ذهبي محدّث', 'V71');
    const rHist = await addRoll(m1, cOrig, 80, 'SOLD');
    await q("INSERT INTO sales_invoice_lines(company_id,invoice_id,line_no,fabric_roll_id,fabric_item_id,description,quantity,unit,unit_price,line_total,metadata) VALUES ($1,$2,1,$3,$4,'فاتورة أصلية',80,'meter',10,800,'{}'::jsonb)", [co, invId, rHist.id, m1]);
    await adm('POST', '/api/inventory/taxonomy/relink', { rollIds: [rHist.id], targetItemId: m1, targetColorId: cNext, reason: 'تصحيح بعد البيع', requestKey: 'n229-hist-relink' });
    const metaAfter = (await q('SELECT metadata FROM sales_invoice_lines WHERE invoice_id=$1', [invId]))[0].metadata;
    assert.equal(metaAfter.colorName, 'ذهبي تاريخي');
    assert.equal(metaAfter.colorCode, 'V70');

    // ── 11) Zero inventory movements & zero GL entries created! ──
    assert.equal((await q('SELECT count(*)::int n FROM inventory_movements WHERE company_id=$1', [co]))[0].n, movBefore);
    assert.equal((await q('SELECT count(*)::int n FROM journal_entries WHERE company_id=$1', [co]))[0].n, glBefore);

    // ── 11b) Cross-connection advisory lock & idempotent ensureVariant test (two independent PG clients!) ──
    const cRace = await fc('تزامن لون', 'V87');
    const v1 = await ensureVariant(db as any, co, sItem, cRace, { widthCm: 160, gsm: 180 });
    const v2 = await ensureVariant(db as any, co, sItem, cRace, { widthCm: 160, gsm: 180 });
    assert.equal(v1, v2);
    assert.equal((await q('SELECT count(*)::int n FROM fabric_item_variants WHERE company_id=$1 AND item_id=$2 AND color_id=$3', [co, sItem, cRace]))[0].n, 1);
    const db2 = new pg.Client({ connectionString: url.href });
    await db2.connect();
    try {
      await db2.query('BEGIN');
      const lockKey = `taxonomy|variant|${co}|${sItem}|${cRace}|160|180`;
      const gotLock = (await db2.query('SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS ok', [lockKey])).rows[0].ok;
      assert.equal(gotLock, false, 'second independent PG connection MUST block on advisory lock while first tx holds it!');
      await db2.query('ROLLBACK');
    } finally {
      await db2.end();
    }

    // ── 11c) Mid-transaction rollback safety on SWAP_CODES conflict ──
    const dupCodeCheckBefore = await q('SELECT c3.name, c4.code FROM fabric_categories c3 JOIN fabric_categories c4 ON c4.parent_id=c3.id WHERE c3.parent_id=$1 ORDER BY c3.name', [sd]);
    const badSwap = await adm('POST', `/api/cartela/${sCid1}/stock-reconcile/resolve`, {
      action: 'SWAP_CODES', rowKey: roseRow.key, swapWithRowKey: roseRow.key,
      reason: 'must fail atomically', requestKey: 'n229-bad-swap', preview: false,
    });
    assert.equal(badSwap.statusCode, 400);
    assert.deepEqual(await q('SELECT c3.name, c4.code FROM fabric_categories c3 JOIN fabric_categories c4 ON c4.parent_id=c3.id WHERE c3.parent_id=$1 ORDER BY c3.name', [sd]), dupCodeCheckBefore);

    // ── 12) Migration 306 G-05 width_cm/gsm-aware UNIQUE indexes test (rolled back!) ──
    await db.query('SAVEPOINT sp_mig306');
    const mig306 = readFileSync(resolve(__testDir, '../../scripts/draft_migrations/306_taxonomy_uniqueness_constraints.sql'), 'utf8');
    await db.query(mig306);
    const vTestColor = await fc('عرض مزدوج', 'V88');
    await q("INSERT INTO fabric_item_variants(company_id,item_id,color_id,width_cm,gsm,variant_code,is_active) VALUES ($1,$2,$3,150,200,'VW-150',true)", [co, sItem, vTestColor]);
    // Different width_cm ALLOWED!
    await q("INSERT INTO fabric_item_variants(company_id,item_id,color_id,width_cm,gsm,variant_code,is_active) VALUES ($1,$2,$3,180,200,'VW-180',true)", [co, sItem, vTestColor]);
    // Same (item, color, width_cm, gsm) BLOCKED (23505)!
    let dupVarBlocked = false;
    try {
      await db.query('SAVEPOINT sp_dv');
      await q("INSERT INTO fabric_item_variants(company_id,item_id,color_id,width_cm,gsm,variant_code,is_active) VALUES ($1,$2,$3,150,200,'VW-150-DUP',true)", [co, sItem, vTestColor]);
      await db.query('RELEASE SAVEPOINT sp_dv');
    } catch (e: any) {
      await db.query('ROLLBACK TO SAVEPOINT sp_dv');
      dupVarBlocked = e.code === '23505';
    }
    assert.equal(dupVarBlocked, true, '306 MUST block duplicate active variant with identical width_cm/gsm');
    await db.query('ROLLBACK TO SAVEPOINT sp_mig306');

    // ── 13) Exact photo-1 regression: shared color auto-isolation WITH withinItemId, name_tr/barcode preservation, variant deactivation, full atomic undo, intra-item conflict, global/unlinked/0-roll/single-item ──
    const svItem = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'266005','266005','SUMMER VELOURA','FINISHED') RETURNING id", [co]))[0].id as string;
    const ssItem = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'261902','261902','SIMLI SANEL','FINISHED') RETURNING id", [co]))[0].id as string;
    const rtItem = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'IMP-AUTO-RT','مقلم','RUTINA','FINISHED') RETURNING id", [co]))[0].id as string;
    const cWhiteV6 = (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,'ابيض','BEYAZ','V6',true) RETURNING id", [co]))[0].id as string;
    const vSvOld = (await q("INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code,is_active) VALUES ($1,$2,$3,'SV-V6',true) RETURNING id", [co, svItem, cWhiteV6]))[0].id as string;
    const rSv1 = (await q("INSERT INTO fabric_rolls(company_id,warehouse_id,item_id,color_id,variant_id,roll_no,barcode,length_m,status,entry_basis) VALUES ($1,$2,$3,$4,$5,'1','SV-R001',116.75,'AVAILABLE','LENGTH') RETURNING id, barcode", [co, wh, svItem, cWhiteV6, vSvOld]))[0];
    const rSv2 = (await q("INSERT INTO fabric_rolls(company_id,warehouse_id,item_id,color_id,variant_id,roll_no,barcode,length_m,status,entry_basis) VALUES ($1,$2,$3,$4,$5,'2','SV-R002',116.75,'AVAILABLE','LENGTH') RETURNING id, barcode", [co, wh, svItem, cWhiteV6, vSvOld]))[0];
    const rSsIds: string[] = [];
    for (let i = 0; i < 11; i++) rSsIds.push((await addRoll(ssItem, cWhiteV6, 50)).id);
    const rRt = await addRoll(rtItem, cWhiteV6, 80);
    const svCartId = (await q("INSERT INTO cartela_labels(company_id,title,art_code,design_no,fabric_item_id,colour,serial_no) VALUES ($1,'SUMMER VELOURA','SUMMER VELOURA','266005',$2,'x','266005') RETURNING id", [co, svItem]))[0].id as string;
    const svCcId = (await q("INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,sort_order,fabric_color_id) VALUES ($1,$2,1,'V6','266005-V6','ابيض',1,$3) RETURNING id", [co, svCartId, cWhiteV6]))[0].id as string;

    // Without withinItemId -> MUST still reject 409 SHARED_COLOR
    const svNoScope = await adm('POST', '/api/inventory/taxonomy/edit', { entity: 'color', id: cWhiteV6, patch: { name_ar: 'ابيض', color_code: 'V1' }, reason: 'must block', requestKey: 'n229-s13-noscope' });
    assert.equal(svNoScope.statusCode, 409);
    assert.equal(svNoScope.json().code, 'SHARED_COLOR');

    // WITH withinItemId -> auto-isolates ONLY SUMMER VELOURA, preserves SIMLI SANEL (11), RUTINA (1), name_tr 'BEYAZ', printed barcodes!
    const svIso = await adm('POST', '/api/inventory/taxonomy/edit', { entity: 'color', id: cWhiteV6, withinItemId: svItem, patch: { name_ar: 'ابيض', color_code: 'V1' }, reason: 'تصحيح كود ابيض لخامة SUMMER VELOURA فقط', requestKey: 'n229-s13-iso1' });
    assert.equal(svIso.statusCode, 200, svIso.body);
    const svSum = svIso.json().data.summary;
    assert.equal(svSum.isolatedItemId, svItem);
    assert.equal(svSum.detachedRolls, 2);
    assert.equal(svSum.cartelaColorsUpdated, 1);
    assert.equal(svSum.deactivatedVariants, 1);
    const svOpId = svIso.json().data.operationId as string;
    assert.ok(svOpId);

    const svAfter = await q('SELECT r.id, r.barcode, r.length_m::float, fc.id AS cid, fc.name_ar, fc.name_tr, fc.color_code FROM fabric_rolls r JOIN fabric_colors fc ON fc.id=r.color_id WHERE r.item_id=$1 ORDER BY r.barcode', [svItem]);
    assert.equal(svAfter.length, 2);
    assert.equal(svAfter[0].barcode, rSv1.barcode);
    assert.equal(svAfter[1].barcode, rSv2.barcode);
    assert.equal(svAfter[0].color_code, 'V1');
    assert.equal(svAfter[1].color_code, 'V1');
    assert.equal(svAfter[0].name_tr, 'BEYAZ', 'unchanged Arabic name MUST preserve Turkish name_tr on fork!');
    assert.notEqual(svAfter[0].cid, cWhiteV6);
    assert.equal(svAfter[0].length_m + svAfter[1].length_m, 233.5);
    assert.equal((await q('SELECT color_code FROM fabric_colors WHERE id=$1', [cWhiteV6]))[0].color_code, 'V6', 'shared master record MUST remain untouched!');
    assert.equal((await q('SELECT count(*)::int n FROM fabric_rolls WHERE id = ANY($1::uuid[]) AND color_id=$2', [rSsIds, cWhiteV6]))[0].n, 11, 'SIMLI SANEL 11 rolls MUST remain on V6!');
    assert.equal((await q('SELECT color_id FROM fabric_rolls WHERE id=$1', [rRt.id]))[0].color_id, cWhiteV6, 'RUTINA 1 roll MUST remain on V6!');
    const svCcAfter = (await q('SELECT fabric_color_id, color_code, name_ar, barcode_code FROM cartela_label_colors WHERE id=$1', [svCcId]))[0];
    assert.equal(svCcAfter.fabric_color_id, svAfter[0].cid);
    assert.equal(svCcAfter.color_code, 'V1');
    assert.equal(svCcAfter.barcode_code, '266005-V6', 'printed cartela barcode MUST be preserved!');
    assert.equal((await q('SELECT is_active FROM fabric_item_variants WHERE id=$1', [vSvOld]))[0].is_active, false, 'empty old source variant MUST be deactivated!');

    // Atomic undo restores rolls + original variant_id + variant is_active + cartela link/code/barcode!
    const svUndo = await adm('POST', `/api/inventory/taxonomy/operations/${svOpId}/undo`, {});
    assert.equal(svUndo.statusCode, 200, svUndo.body);
    const svRestored = await q('SELECT id, color_id, variant_id FROM fabric_rolls WHERE item_id=$1 ORDER BY barcode', [svItem]);
    assert.equal(svRestored[0].color_id, cWhiteV6);
    assert.equal(svRestored[0].variant_id, vSvOld);
    assert.equal((await q('SELECT is_active FROM fabric_item_variants WHERE id=$1', [vSvOld]))[0].is_active, true);
    const svCcUndone = (await q('SELECT fabric_color_id, color_code, barcode_code FROM cartela_label_colors WHERE id=$1', [svCcId]))[0];
    assert.equal(svCcUndone.fabric_color_id, cWhiteV6);
    assert.equal(svCcUndone.color_code, 'V6');
    assert.equal(svCcUndone.barcode_code, '266005-V6');

    // Intra-item conflict guard WITH withinItemId -> 409 CONFLICT, nothing mutated!
    const cCreamV1 = await fc('كريمي', 'V1');
    await addRoll(svItem, cCreamV1, 20);
    const svClash = await adm('POST', '/api/inventory/taxonomy/edit', { entity: 'color', id: cWhiteV6, withinItemId: svItem, patch: { name_ar: 'ابيض', color_code: 'V1' }, reason: 'clash test', requestKey: 'n229-s13-clash' });
    assert.equal(svClash.statusCode, 409);
    assert.equal((await q('SELECT color_id FROM fabric_rolls WHERE id=$1', [rSv1.id]))[0].color_id, cWhiteV6);
    // PUT /api/fabric/colors/:id parity: intra-item conflict also returns 409
    assert.equal((await adm('PUT', `/api/fabric/colors/${cWhiteV6}`, { name_ar: 'ابيض', color_code: 'V1', withinItemId: svItem, reason: 'clash put' })).statusCode, 409);

    // Unlinked cartela (fabric_item_id IS NULL) sharing a color -> MUST be treated as shared and NOT mutated!
    const ulItem = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'266099','266099','SINGLE ITEM','FINISHED') RETURNING id", [co]))[0].id as string;
    const cUl = await fc('بنفسجي', 'V5');
    const rUl = await addRoll(ulItem, cUl, 30);
    const ulCart = (await q("INSERT INTO cartela_labels(company_id,title,art_code,design_no,fabric_item_id,colour,serial_no) VALUES ($1,'EXT','EXT','9999',NULL,'x','9999') RETURNING id", [co]))[0].id as string;
    const ulCc = (await q("INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,sort_order,fabric_color_id) VALUES ($1,$2,1,'V5','9999-V5','بنفسجي',1,$3) RETURNING id", [co, ulCart, cUl]))[0].id as string;
    assert.equal((await adm('POST', '/api/inventory/taxonomy/edit', { entity: 'color', id: cUl, patch: { name_ar: 'بنفسجي', color_code: 'V7' }, reason: 'must block ul', requestKey: 'n229-s13-ul1' })).statusCode, 409);
    const ulIso = await adm('POST', '/api/inventory/taxonomy/edit', { entity: 'color', id: cUl, withinItemId: ulItem, patch: { name_ar: 'بنفسجي', color_code: 'V7' }, reason: 'fork ul', requestKey: 'n229-s13-ul2' });
    assert.equal(ulIso.statusCode, 200, ulIso.body);
    assert.equal((await q('SELECT color_code FROM fabric_colors WHERE id=$1', [cUl]))[0].color_code, 'V5');
    assert.equal((await q('SELECT color_code FROM cartela_label_colors WHERE id=$1', [ulCc]))[0].color_code, 'V5', 'unlinked cartela MUST NOT be mutated!');
    assert.equal((await q('SELECT fc.color_code FROM fabric_rolls r JOIN fabric_colors fc ON fc.id=r.color_id WHERE r.id=$1', [rUl.id]))[0].color_code, 'V7');

    // Global color (company_id IS NULL) used by 1 item -> still treated as shared (never mutate NULL-company master row!)
    const cGlobal = (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES (NULL,'عالمي','','V10',true) RETURNING id"))[0].id as string;
    const rGlob = await addRoll(ulItem, cGlobal, 15);
    assert.equal((await adm('POST', '/api/inventory/taxonomy/edit', { entity: 'color', id: cGlobal, patch: { name_ar: 'عالمي', color_code: 'V11' }, reason: 'block global', requestKey: 'n229-s13-g1' })).statusCode, 409);
    const gIso = await adm('POST', '/api/inventory/taxonomy/edit', { entity: 'color', id: cGlobal, withinItemId: ulItem, patch: { name_ar: 'عالمي', color_code: 'V11' }, reason: 'fork global', requestKey: 'n229-s13-g2' });
    assert.equal(gIso.statusCode, 200, gIso.body);
    assert.equal((await q('SELECT color_code FROM fabric_colors WHERE id=$1', [cGlobal]))[0].color_code, 'V10', 'global color row MUST stay unchanged!');
    assert.equal((await q('SELECT fc.color_code FROM fabric_rolls r JOIN fabric_colors fc ON fc.id=r.color_id WHERE r.id=$1', [rGlob.id]))[0].color_code, 'V11');

    // 0-roll cartela/variant-only shared color isolation -> creates undoable op and preserves barcode!
    const zItem = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'266088','266088','ZERO ROLL','FINISHED') RETURNING id", [co]))[0].id as string;
    const zVar = (await q("INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code,is_active) VALUES ($1,$2,$3,'ZR-V6',true) RETURNING id", [co, zItem, cWhiteV6]))[0].id as string;
    const zCart = (await q("INSERT INTO cartela_labels(company_id,title,art_code,design_no,fabric_item_id,colour,serial_no) VALUES ($1,'ZERO','ZERO','266088',$2,'x','266088') RETURNING id", [co, zItem]))[0].id as string;
    const zCc = (await q("INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,sort_order,fabric_color_id) VALUES ($1,$2,1,'V6','266088-V6','ابيض',1,$3) RETURNING id", [co, zCart, cWhiteV6]))[0].id as string;
    const zIso = await adm('POST', '/api/inventory/taxonomy/edit', { entity: 'color', id: cWhiteV6, withinItemId: zItem, patch: { name_ar: 'ابيض', color_code: 'V9' }, reason: 'zero roll isolate', requestKey: 'n229-s13-z1' });
    assert.equal(zIso.statusCode, 200, zIso.body);
    const zOpId = zIso.json().data.operationId as string;
    assert.ok(zOpId, '0-roll isolation MUST log an undoable operation!');
    assert.equal((await q('SELECT is_active FROM fabric_item_variants WHERE id=$1', [zVar]))[0].is_active, false);
    assert.equal((await q('SELECT color_code FROM cartela_label_colors WHERE id=$1', [zCc]))[0].color_code, 'V9');
    assert.equal((await q('SELECT barcode_code FROM cartela_label_colors WHERE id=$1', [zCc]))[0].barcode_code, '266088-V6');
    assert.equal((await adm('POST', `/api/inventory/taxonomy/operations/${zOpId}/undo`, {})).statusCode, 200);
    assert.equal((await q('SELECT is_active FROM fabric_item_variants WHERE id=$1', [zVar]))[0].is_active, true);
    assert.equal((await q('SELECT color_code FROM cartela_label_colors WHERE id=$1', [zCc]))[0].color_code, 'V6');

    // Non-shared single-item color WITH withinItemId -> uses standard EDIT_COLOR path (not detach)!
    const cSolo = await fc('زيتوني فريد', 'V40');
    await addRoll(zItem, cSolo, 12);
    const soloRes = await adm('POST', '/api/inventory/taxonomy/edit', { entity: 'color', id: cSolo, withinItemId: zItem, patch: { name_ar: 'زيتوني فريد', color_code: 'V41' }, reason: 'solo edit', requestKey: 'n229-s13-solo1' });
    assert.equal(soloRes.statusCode, 200, soloRes.body);
    assert.equal(soloRes.json().data.summary.isolatedItemId, undefined, 'non-shared color MUST use standard EDIT_COLOR path!');
    assert.equal((await q('SELECT op_type FROM taxonomy_operations WHERE id=$1', [soloRes.json().data.operationId]))[0].op_type, 'EDIT_COLOR');

    await app.close();
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    setPoolOverrideForTests(null);
    await db.end();
  }
});
