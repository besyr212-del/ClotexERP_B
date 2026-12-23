import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('N-0228: scoped taxonomy audit (conflicts + 0-roll defs + same-dsan isolation + merge/undo + perms) & natural color sorting incl. RUTINA 0021', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'n228_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) {
      await db.query(await readFile(new URL(file, dir), 'utf8'));
    }
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => {
        const t = String(sql).trim().toUpperCase();
        if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT sp${++sp}`);
        if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT sp${sp--}`);
        if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT sp${sp--}`);
        return db.query(sql, params);
      },
      release: () => undefined, on: () => undefined,
    };
    setPoolOverrideForTests({
      connect: async () => fakeClient,
      query: (sql: string, params?: unknown[]) => db.query(sql, params),
      on: () => undefined,
    });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const co = randomUUID(), admId = randomUUID(), restrictedId = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'EG','مصر تجريبي',true,'EGP')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$3,'adm','x','admin',true,'مدير'),($2,$3,'lim','x','warehouse',true,'مستخدم محدود')", [admId, restrictedId, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const admTok = signAuthToken({ sub: admId, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const limTok = signAuthToken({ sub: restrictedId, companyId: co, username: 'lim', role: 'warehouse', permissions: ['inventory.view'], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const call = (tok: string) => (method: 'GET' | 'POST', path: string, payload?: unknown) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${tok}` }, payload: payload as never });
    const adm = call(admTok);
    const lim = call(limTok);

    const wh = (await q("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'FW','مستودع جاهز','FINISHED') RETURNING id", [co]))[0].id as string;
    const cat = async (parent: string | null, code: string, name: string) =>
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES ($1,$2,$3,$4,$5) RETURNING id', [co, parent, code, name, 'FINISHED']))[0].id as string;
    const fc = async (n: string, c: string) =>
      (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,$2,'',$3,true) RETURNING id", [co, n, c]))[0].id as string;
    let bc = 90000;
    const addRoll = async (itemId: string, colorId: string, qty: number) => {
      await db.query("SET LOCAL app.taxonomy_bulk = 'on'");
      try {
        return (await q(
          "INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,$3,$4,$5,$6,$7,'AVAILABLE','LENGTH') RETURNING id",
          [randomUUID(), co, String(++bc).padStart(7, '0'), itemId, colorId, wh, qty],
        ))[0].id as string;
      } finally {
        await db.query("SET LOCAL app.taxonomy_bulk = 'off'");
      }
    };

    // 1) Item A: MOSOLIN / 2601 — code conflict (لبني V3 with rolls vs لبني V2 empty variant + بيج V10 category-only) + name conflict (أزرق V3)
    const itemA = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'2601','2601','MOSOLIN','FINISHED') RETURNING id", [co]))[0].id as string;
    const mA = await cat(null, '', 'MOSOLIN'), dA = await cat(mA, '2601', '');
    const l3Blue = await cat(dA, '', 'لبني'), l4BlueV2 = await cat(l3Blue, 'V2', '');
    const l3Beige = await cat(dA, '', 'بيج'), l4BeigeV10 = await cat(l3Beige, 'V10', '');
    const l3Green = await cat(dA, '', 'أخضر'); await cat(l3Green, 'V1', '');
    const l3CatOnly = await cat(dA, '', 'موف'); await cat(l3CatOnly, 'V9', ''); // category-only (no fabric_colors, no variant, 0 rolls)

    const cBlueV2Empty = await fc('لبني', 'V2'); // 0 rolls, in fabric_item_variants
    await q("INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code,is_active) VALUES ($1,$2,$3,'2601-V2',true)", [co, itemA, cBlueV2Empty]);
    const cBlueV3 = await fc('لبني', 'V3');
    const cSkyV3 = await fc('أزرق', 'V3'); // same code V3, different name (name conflict!)
    const cBeigeV10 = await fc('بيج', 'V10');
    const cGreenV1 = await fc('أخضر', 'V1');
    await addRoll(itemA, cBlueV3, 100);
    await addRoll(itemA, cBlueV3, 50);
    await addRoll(itemA, cSkyV3, 70);
    await addRoll(itemA, cBeigeV10, 80);
    await addRoll(itemA, cGreenV1, 60);

    // 2) Item B: SILK / 2601 — SHARES DESIGN CODE 2601 WITH ITEM A (MUST NEVER MIX!)
    const itemB = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'2601-B','2601','SILK','FINISHED') RETURNING id", [co]))[0].id as string;
    const cSilkRedV3 = await fc('أحمر حرير', 'V3');
    await addRoll(itemB, cSilkRedV3, 999);

    // Cartela for Item A
    const gA = await adm('POST', '/api/cartela/generate', { title: 'MOSOLIN', artCode: 'MOSOLIN', designNo: '2601', fabricItemId: itemA, colour: 'x', serialNo: '0042' });
    assert.equal(gA.statusCode, 201, gA.body);
    const cidA = gA.json().data.id as string;
    await adm('POST', `/api/cartela/${cidA}/color-suggestions`, { categoryIds: [l4BlueV2, l4BeigeV10] });

    // Reconcile metadata & natural sorting & perms
    const recAdmRes = await adm('GET', `/api/cartela/${cidA}/stock-reconcile`);
    assert.equal(recAdmRes.statusCode, 200);
    const recAdm = recAdmRes.json();
    assert.equal(recAdm.permissions.audit, true);
    assert.equal(recAdm.data.branchName, 'مصر تجريبي');
    assert.equal(recAdm.data.fabricItemId, itemA);
    assert.deepEqual(recAdm.data.matchedItemIds, [itemA]);
    assert.equal(recAdm.data.stage, 'FINISHED');
    // Check natural order of codes in reconcile rows: V1, V2, V3 (both V3 rows), V9, V10
    const recCodes = recAdm.data.rows.map((r: any) => r.treeCode ?? r.stockCode ?? r.cartelaCode);
    assert.deepEqual(recCodes, ['V1', 'V2', 'V3', 'V3', 'V9', 'V10'], `expected natural order, got ${JSON.stringify(recCodes)}`);

    // Restricted user check
    const recLim = (await lim('GET', `/api/cartela/${cidA}/stock-reconcile`)).json();
    assert.equal(recLim.permissions.audit, false);
    assert.equal((await lim('GET', `/api/inventory/taxonomy/tree?itemId=${itemA}&includeEmpty=1`)).statusCode, 403);
    assert.equal((await lim('POST', '/api/inventory/taxonomy/merge', { entity: 'color', sourceId: cBlueV3, targetId: cBlueV2Empty, withinItemId: itemA, reason: 'deny', requestKey: 'deny-key-1234' })).statusCode, 403);

    // Scoped taxonomy tree: shows BOTH لبني V2 (0 rolls, VARIANT) AND لبني V3 (2 rolls, ROLL) AND أزرق V3 (1 roll, name conflict) AND موف V9 (CATEGORY-only, 0 rolls)
    // AND EXCLUDES Item B (SILK / أحمر حرير) despite shared design code 2601!
    const treeRes = await adm('GET', `/api/inventory/taxonomy/tree?itemId=${itemA}&includeEmpty=1`);
    assert.equal(treeRes.statusCode, 200, treeRes.body);
    const treeRows = treeRes.json().data as any[];
    assert.ok(treeRows.every((r) => r.item_id === itemA), 'must NEVER include another item sharing the same design code');
    assert.ok(!treeRows.some((r) => r.name_ar === 'أحمر حرير'), 'Item B color leaked into Item A!');
    const v2Row = treeRows.find((r) => r.name_ar === 'لبني' && r.color_code === 'V2');
    const v3Row = treeRows.find((r) => r.name_ar === 'لبني' && r.color_code === 'V3');
    const skyV3Row = treeRows.find((r) => r.name_ar === 'أزرق' && r.color_code === 'V3');
    const catOnlyV9 = treeRows.find((r) => r.name_ar === 'موف' && r.color_code === 'V9');
    assert.ok(v2Row && v2Row.rolls === 0 && v2Row.source === 'VARIANT', '0-roll variant لبني V2 must appear');
    assert.ok(v3Row && v3Row.rolls === 2 && v3Row.source === 'ROLL', 'لبني V3 with 2 rolls must appear');
    assert.ok(skyV3Row && skyV3Row.rolls === 1 && skyV3Row.source === 'ROLL', 'أزرق V3 name conflict must appear');
    assert.ok(catOnlyV9 && catOnlyV9.rolls === 0 && catOnlyV9.source === 'CATEGORY' && catOnlyV9.color_id === null, '0-roll category-only موف V9 must appear');
    // Check treeRows sorted naturally by code: V1, V2, V3, V3, V9, V10
    assert.deepEqual(treeRows.map((r) => r.color_code), ['V1', 'V2', 'V3', 'V3', 'V9', 'V10']);

    // Merge لبني V3 (2 rolls, 150 m) INTO empty definition لبني V2 (0 rolls), then check reconcile updated, then UNDO and verify restored!
    const snapBefore = await q("SELECT barcode, length_m::float qty FROM fabric_rolls WHERE company_id=$1 AND item_id=$2 ORDER BY barcode", [co, itemA]);
    const mergeRes = await adm('POST', '/api/inventory/taxonomy/merge', {
      entity: 'color', sourceId: cBlueV3, targetId: cBlueV2Empty, withinItemId: itemA, reason: 'اختبار دمج في تعريف فارغ', requestKey: 'n228-merge-0001',
    });
    assert.equal(mergeRes.statusCode, 200, mergeRes.body);
    const opId = mergeRes.json().data.operationId as string;
    const afterMergeRec = (await adm('GET', `/api/cartela/${cidA}/stock-reconcile`)).json().data;
    const mergedV2 = afterMergeRec.rows.find((r: any) => r.colorName === 'لبني' && r.treeCode === 'V2');
    assert.equal(mergedV2.qty.rolls, 2, 'merged rolls moved to لبني V2');
    assert.equal(mergedV2.qty.meters, 150);
    assert.equal(afterMergeRec.rows.some((r: any) => r.colorName === 'لبني' && r.stockCode === 'V3'), false, 'لبني V3 stock row gone after merge');
    // Item B completely untouched!
    assert.equal((await q("SELECT count(*)::int n FROM fabric_rolls WHERE item_id=$1", [itemB]))[0].n, 1);
    assert.deepEqual(await q("SELECT barcode, length_m::float qty FROM fabric_rolls WHERE company_id=$1 AND item_id=$2 ORDER BY barcode", [co, itemA]), snapBefore);

    // Undo the merge & verify لبني V3 is restored cleanly
    const undoRes = await adm('POST', `/api/inventory/taxonomy/operations/${opId}/undo`, {});
    assert.equal(undoRes.statusCode, 200, undoRes.body);
    const afterUndoRec = (await adm('GET', `/api/cartela/${cidA}/stock-reconcile`)).json().data;
    const restoredV3 = afterUndoRec.rows.find((r: any) => r.colorName === 'لبني' && r.stockCode === 'V3');
    assert.equal(restoredV3.qty.rolls, 2, 'undo restored 2 rolls back to لبني V3');

    // 3) Conflicts & color-table endpoints return natural code order
    const confRes = await adm('GET', '/api/inventory/taxonomy/conflicts?stage=FINISHED');
    assert.equal(confRes.statusCode, 200, confRes.body);
    const confA = (confRes.json().data as any[]).filter((g) => g.itemId === itemA);
    assert.ok(confA.length > 0, 'conflicts exist for itemA');
    const ctRes = await adm('GET', `/api/inventory/taxonomy/color-table?itemId=${itemA}`);
    assert.equal(ctRes.statusCode, 200, ctRes.body);
    assert.deepEqual(ctRes.json().data.rows.map((r: any) => r.code), ['V1', 'V3', 'V3', 'V10']);

    // 4) RUTINA 0021 exact sequence in cartela colors API & colors-index (inserted scrambled, NO V5 / V11 created!)
    const gR = await adm('POST', '/api/cartela/generate', { title: 'RUTINA', artCode: 'RUTINA', designNo: '0021', colour: 'BASE', serialNo: '0021' });
    assert.equal(gR.statusCode, 201, gR.body);
    const cidR = gR.json().data.id as string;
    const scrambled = ['V10', 'V1', 'V51', 'V12', 'V2', 'V16', 'V3', 'V9', 'V13', 'V4', 'V15', 'V6', 'V14', 'V7', 'V8'];
    for (const code of scrambled) {
      const add = await adm('POST', `/api/cartela/${cidR}/colors`, { colorCode: code, nameAr: `لون ${code}` });
      assert.equal(add.statusCode, 201, add.body);
    }
    const expectedRutina = ['V1', 'V2', 'V3', 'V4', 'V6', 'V7', 'V8', 'V9', 'V10', 'V12', 'V13', 'V14', 'V15', 'V16', 'V51'];
    const rutinaColors = (await adm('GET', `/api/cartela/${cidR}/colors`)).json().data as any[];
    assert.deepEqual(rutinaColors.map((c) => c.color_code), expectedRutina);
    assert.equal(rutinaColors.some((c) => c.color_code === 'V5' || c.color_code === 'V11'), false);

    const idxColors = ((await adm('GET', '/api/cartela/colors-index?search=RUTINA')).json().data as any[]).filter((c) => c.cartela_label_id === cidR);
    assert.deepEqual(idxColors.map((c) => c.color_code), expectedRutina);

    // 5) Approval succeeds once remaining === 0 (create a clean matched cartela)
    const itemC = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'5500','5500','CLEAN','FINISHED') RETURNING id", [co]))[0].id as string;
    const mC = await cat(null, '', 'CLEAN'), dC = await cat(mC, '5500', ''), l3C = await cat(dC, '', 'أسود'), l4C = await cat(l3C, 'V1', '');
    const cBlack = await fc('أسود', 'V1');
    await addRoll(itemC, cBlack, 50);
    const gC = await adm('POST', '/api/cartela/generate', { title: 'CLEAN', artCode: 'CLEAN', designNo: '5500', fabricItemId: itemC, colour: 'x', serialNo: '0099' });
    const cidC = gC.json().data.id as string;
    await adm('POST', `/api/cartela/${cidC}/color-suggestions`, { categoryIds: [l4C] });
    const appRes = await adm('POST', `/api/cartela/${cidC}/stock-reconcile/approve`, {});
    assert.equal(appRes.statusCode, 200, appRes.body);
    assert.equal(appRes.json().data.review.state, 'APPROVED');

    // 6) Display-only invariance: sorting in all 3 modes never mutates DB color identity, barcodes, roll links, or reconcile decisions
    const { sortColorEntries } = await import('../utils/colorCodeSort.js');
    const fcSnapBefore = await q("SELECT id, name_ar, name_tr, color_code, supplier_color_code, is_active FROM fabric_colors WHERE company_id=$1 ORDER BY id", [co]);
    const ccSnapBefore = await q("SELECT id, cartela_label_id, color_no, color_code, barcode_code, name_ar, sort_order FROM cartela_label_colors WHERE company_id=$1 ORDER BY id", [co]);
    const rollSnapBefore = await q("SELECT id, barcode, item_id, color_id, variant_id, length_m::float AS qty, status FROM fabric_rolls WHERE company_id=$1 ORDER BY id", [co]);
    const recSnapBefore = (await adm('GET', `/api/cartela/${cidA}/stock-reconcile`)).json().data;
    const rutinaRawCopy = structuredClone(rutinaColors);
    for (const mode of ['CODE_ASC', 'CODE_DESC', 'NAME_ASC'] as const) {
      const s = sortColorEntries(rutinaColors, (x: any) => x.color_code, (x: any) => x.name_ar, mode, (x: any) => x.id);
      assert.equal(s.length, rutinaRawCopy.length);
      for (const orig of rutinaRawCopy) {
        const after = s.find((x: any) => x.id === orig.id);
        assert.ok(after, 'no color lost during sort');
        assert.equal(after.color_code, orig.color_code);
        assert.equal(after.barcode_code, orig.barcode_code);
        assert.equal(after.color_no, orig.color_no);
        assert.equal(after.sort_order, orig.sort_order);
      }
      const sr = sortColorEntries(recSnapBefore.rows, (x: any) => x.treeCode ?? x.stockCode ?? x.cartelaCode, (x: any) => x.colorName, mode, (x: any) => x.key);
      assert.equal(sr.length, recSnapBefore.rows.length);
      for (const origR of recSnapBefore.rows) {
        const foundR = sr.find((x: any) => x.key === origR.key);
        assert.equal(foundR.status, origR.status);
        assert.deepEqual(foundR.qty, origR.qty);
        assert.deepEqual(foundR.stockColorIds, origR.stockColorIds);
      }
    }
    assert.deepEqual(rutinaColors, rutinaRawCopy, 'sortColorEntries must not mutate input array');
    assert.deepEqual(await q("SELECT id, name_ar, name_tr, color_code, supplier_color_code, is_active FROM fabric_colors WHERE company_id=$1 ORDER BY id", [co]), fcSnapBefore);
    assert.deepEqual(await q("SELECT id, cartela_label_id, color_no, color_code, barcode_code, name_ar, sort_order FROM cartela_label_colors WHERE company_id=$1 ORDER BY id", [co]), ccSnapBefore);
    assert.deepEqual(await q("SELECT id, barcode, item_id, color_id, variant_id, length_m::float AS qty, status FROM fabric_rolls WHERE company_id=$1 ORDER BY id", [co]), rollSnapBefore);
    const recSnapAfter = (await adm('GET', `/api/cartela/${cidA}/stock-reconcile`)).json().data;
    assert.deepEqual(recSnapAfter.counts, recSnapBefore.counts);
    assert.equal(recSnapAfter.remaining, recSnapBefore.remaining);
    assert.deepEqual(recSnapAfter.totals, recSnapBefore.totals);

    // 7) Two items with IDENTICAL name AND design code (different item_id) + branch/company isolation
    const same1 = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'7700-A','7700','SHARED FABRIC','FINISHED') RETURNING id", [co]))[0].id as string;
    const same2 = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'7700-B','7700','SHARED FABRIC','FINISHED') RETURNING id", [co]))[0].id as string;
    const cSameV2Empty = await fc('لبني', 'V2');
    await q("INSERT INTO fabric_item_variants(company_id,item_id,color_id,variant_code,is_active) VALUES ($1,$2,$3,'7700A-V2',true)", [co, same1, cSameV2Empty]);
    const cSameV3 = await fc('لبني', 'V3');
    const cSameWhiteV4 = await fc('أبيض خاص', 'V4');
    await addRoll(same1, cSameV3, 55);
    await addRoll(same1, cSameV3, 56); // 2 rolls, 111m
    await addRoll(same2, cSameV3, 70);
    await addRoll(same2, cSameV3, 72);
    await addRoll(same2, cSameV3, 80); // 3 rolls, 222m
    await addRoll(same2, cSameWhiteV4, 40); // 1 roll, 40m

    // Branch 2 (company2) with identical name & design code
    const co2 = randomUUID(), adm2Id = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'SY','سوريا تجريبي',true,'SYP')", [co2]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$2,'adm2','x','admin',true,'مدير سوريا')", [adm2Id, co2]);
    await setCompanyActivationStatus(fakeClient as never, co2, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const adm2Tok = signAuthToken({ sub: adm2Id, companyId: co2, username: 'adm2', role: 'admin', permissions: [], isPlatformAdmin: false });
    const adm2 = call(adm2Tok);
    const wh2 = (await q("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'FW2','جاهز سوريا','FINISHED') RETURNING id", [co2]))[0].id as string;
    const itemCo2 = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'7700-SY','7700','SHARED FABRIC','FINISHED') RETURNING id", [co2]))[0].id as string;
    const cCo2V3 = (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,'لبني','','V3',true) RETURNING id", [co2]))[0].id as string;
    const cCo2V8 = (await q("INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,is_active) VALUES ($1,'ذهبي سوريا','','V8',true) RETURNING id", [co2]))[0].id as string;
    await db.query("SET LOCAL app.taxonomy_bulk = 'on'");
    try {
      for (const len of [100, 100, 100, 100]) {
        await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,$3,$4,$5,$6,$7,'AVAILABLE','LENGTH')", [randomUUID(), co2, String(++bc).padStart(7, '0'), itemCo2, cCo2V3, wh2, len]);
      }
      await q("INSERT INTO fabric_rolls(id,company_id,barcode,item_id,color_id,warehouse_id,length_m,status,entry_basis) VALUES ($1,$2,$3,$4,$5,$6,80,'AVAILABLE','LENGTH')", [randomUUID(), co2, String(++bc).padStart(7, '0'), itemCo2, cCo2V8, wh2]);
    } finally {
      await db.query("SET LOCAL app.taxonomy_bulk = 'off'");
    }

    // Verify scoped tree strictly isolates same1, same2, and co2
    const tSame1 = (await adm('GET', `/api/inventory/taxonomy/tree?itemId=${same1}&includeEmpty=1`)).json().data as any[];
    assert.ok(tSame1.every((r) => r.item_id === same1));
    assert.equal(tSame1.find((r) => r.color_code === 'V3').rolls, 2);
    assert.equal(tSame1.find((r) => r.color_code === 'V3').meters, 111);
    assert.ok(tSame1.some((r) => r.color_code === 'V2' && r.rolls === 0 && r.source === 'VARIANT'));
    assert.equal(tSame1.some((r) => r.name_ar === 'أبيض خاص' || r.name_ar === 'ذهبي سوريا'), false);

    const tSame2 = (await adm('GET', `/api/inventory/taxonomy/tree?itemId=${same2}&includeEmpty=1`)).json().data as any[];
    assert.ok(tSame2.every((r) => r.item_id === same2));
    assert.equal(tSame2.find((r) => r.color_code === 'V3').rolls, 3);
    assert.equal(tSame2.find((r) => r.color_code === 'V3').meters, 222);
    assert.ok(tSame2.some((r) => r.name_ar === 'أبيض خاص' && r.rolls === 1));
    assert.equal(tSame2.some((r) => r.color_code === 'V2' || r.name_ar === 'ذهبي سوريا'), false);

    // Branch isolation checks
    const crossRead = (await adm2('GET', `/api/inventory/taxonomy/tree?itemId=${same1}&includeEmpty=1`)).json().data as any[];
    assert.equal(crossRead.length, 0, 'company2 must NOT read company1 item');
    const ownCo2 = (await adm2('GET', `/api/inventory/taxonomy/tree?itemId=${itemCo2}&includeEmpty=1`)).json().data as any[];
    assert.equal(ownCo2.find((r) => r.color_code === 'V3').rolls, 4);
    assert.ok(ownCo2.some((r) => r.name_ar === 'ذهبي سوريا' && r.rolls === 1));
    assert.equal((await adm2('GET', `/api/cartela/${cidA}/stock-reconcile`)).statusCode, 404, 'company2 must NOT read company1 cartela reconcile');

    // Merge inside same1 ONLY -> same2 and co2 must remain 100% untouched!
    const crossMerge = await adm2('POST', '/api/inventory/taxonomy/merge', {
      entity: 'color', sourceId: cSameV3, targetId: cSameV2Empty, withinItemId: same1, reason: 'cross branch attempt', requestKey: 'n228-cross-branch-1',
    });
    assert.equal(crossMerge.json()?.data?.summary?.movedRolls ?? 0, 0, 'company2 merge must move 0 rolls in company1');
    const mergeSame1 = await adm('POST', '/api/inventory/taxonomy/merge', {
      entity: 'color', sourceId: cSameV3, targetId: cSameV2Empty, withinItemId: same1, reason: 'دمج داخل same1 فقط', requestKey: 'n228-same1-merge-1',
    });
    assert.equal(mergeSame1.statusCode, 200, mergeSame1.body);
    assert.equal(mergeSame1.json().data.summary.movedRolls, 2, 'only same1 2 rolls must move');
    assert.equal((await q("SELECT count(*)::int n FROM fabric_rolls WHERE item_id=$1 AND color_id=$2", [same1, cSameV2Empty]))[0].n, 2);
    assert.equal((await q("SELECT count(*)::int n FROM fabric_rolls WHERE item_id=$1 AND color_id=$2", [same2, cSameV3]))[0].n, 3, 'same2 rolls MUST stay untouched');
    assert.equal((await q("SELECT count(*)::int n FROM fabric_rolls WHERE item_id=$1 AND color_id=$2", [itemCo2, cCo2V3]))[0].n, 4, 'company2 rolls MUST stay untouched');

    // Undo same1 merge cleanly and verify existing reconcile matching behavior note
    const opSame1 = mergeSame1.json().data.operationId as string;
    const undoSame1 = await adm('POST', `/api/inventory/taxonomy/operations/${opSame1}/undo`, {});
    assert.equal(undoSame1.statusCode, 200, undoSame1.body);
    assert.equal((await q("SELECT count(*)::int n FROM fabric_rolls WHERE item_id=$1 AND color_id=$2", [same1, cSameV3]))[0].n, 2);

    // Document existing reconcile matching behavior when two items share exact (name, dsan) in same branch:
    // Reconcile loadStock matches by (name, commercial_code), while Audit modal scopes strictly by fabricItemId.
    const gSame1 = await adm('POST', '/api/cartela/generate', { title: 'SHARED', artCode: 'SHARED FABRIC', designNo: '7700', fabricItemId: same1, colour: 'x', serialNo: '0077' });
    assert.equal(gSame1.statusCode, 201, gSame1.body);
    const recSame1 = (await adm('GET', `/api/cartela/${gSame1.json().data.id}/stock-reconcile`)).json().data;
    assert.equal(recSame1.fabricItemId, same1, 'fabricItemId stays strictly same1 for TaxonomyAuditModal');
    assert.equal(recSame1.totals.rolls, 2, 'N-0229 enforces strict fabric_item_id isolation: same1 has 2 rolls (NOT 6 pooled across same2)');

    await app.close();
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    setPoolOverrideForTests(null);
    await db.end();
  }
});
