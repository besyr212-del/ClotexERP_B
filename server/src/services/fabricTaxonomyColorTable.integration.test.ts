import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('color table: swap codes in one op, split by rolls, suggestions not applied, undo, filters, info, resolved log', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'ct_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const T = await import('./fabricTaxonomyColorTableService.js');
    const { undoOperation, listOperations } = await import('./fabricTaxonomyService.js');
    const { listConflictGroups } = await import('./fabricTaxonomyDecisionService.js');
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const co = randomUUID();
    await q("INSERT INTO companies(id,code,name) VALUES ($1,'C1','a')", [co]);
    const wh = (await q("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W','w') RETURNING id", [co]))[0].id;
    const item = (await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name) VALUES ($1,'262950','262950','MASSIMO NEW') RETURNING id", [co]))[0].id;
    const col = async (n: string, c: string) => (await q("INSERT INTO fabric_colors(company_id,name_ar,color_code) VALUES ($1,$2,$3) RETURNING id", [co, n, c]))[0].id;
    const black = await col('اسود', 'V2'), white = await col('ابيض', 'V6'), yellow = await col('اصفر', 'V2x');
    await db.query("SELECT set_config('app.taxonomy_bulk','on',true)");
    const mk = async (bc: string, c: string, st = 'AVAILABLE') => (await q(
      `INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,unit_cost,currency_code,status) VALUES ($1,$2,$3,$4,$5,10,2,'USD',$6) RETURNING id`, [co, bc, item, c, wh, st]))[0].id;
    const b1 = await mk('B1', black), b2 = await mk('B2', black), w1 = await mk('W1', white, 'RESERVED'), y1 = await mk('Y1', yellow);
    const snap = async () => q('SELECT barcode,length_m,unit_cost,status,warehouse_id FROM fabric_rolls ORDER BY barcode');
    const before = await snap();

    // الجدول
    const tbl = await T.loadColorTable(db, co, item);
    assert.equal(tbl.rows.length, 3); assert.equal(tbl.totalRolls, 4);
    assert.equal(tbl.rows.find((r) => r.name === 'ابيض')!.reserved, 1);

    // تبديل: أسود V2→V6، أبيض V6→V1، أصفر → V2 (كلها معاً)
    const rows = [
      { colorId: black, name: 'اسود', code: 'V6' },
      { colorId: white, name: 'ابيض', code: 'V1' },
      { colorId: yellow, name: 'اصفر', code: 'V2' },
    ];
    // تبديل أسود مع أصفر على كود واحد (اسم مختلف نفس الكود) يجب أن يُرفض
    const bad = await T.previewColorTable(db, { companyId: co, itemId: item, rows: [{ colorId: black, name: 'اسود', code: 'V2x' }] });
    assert.equal(bad.ok, false); assert.ok(bad.conflicts.length >= 1);
    const pv = await T.previewColorTable(db, { companyId: co, itemId: item, rows });
    assert.equal(pv.ok, true); assert.equal(pv.changedRolls, 4);
    assert.equal(pv.conflicts.length, 0);
    assert.deepEqual(await snap(), before, 'preview changes nothing');

    const res = await T.applyColorTable(db, { companyId: co, userId: null, itemId: item, rows, reason: 'تبديل أكواد', requestKey: 'ct-0001' });
    assert.equal(res.summary.rolls, 4);
    const codeOf = async (bc: string) => (await q('SELECT c.color_code FROM fabric_rolls r JOIN fabric_colors c ON c.id=r.color_id WHERE r.barcode=$1', [bc]))[0].color_code;
    assert.equal(await codeOf('B1'), 'V6'); assert.equal(await codeOf('W1'), 'V1'); assert.equal(await codeOf('Y1'), 'V2');
    assert.deepEqual(await snap(), before, 'barcodes/qty/cost/status/reservation unchanged');
    assert.equal((await T.applyColorTable(db, { companyId: co, userId: null, itemId: item, rows, reason: 'تبديل أكواد', requestKey: 'ct-0001' })).duplicate, true);
    assert.equal((await T.resolvedLog(db, co)).length, 1);

    // تراجع
    await undoOperation(db as never, co, res.operationId, null);
    assert.equal(await codeOf('B1'), 'V2'); assert.equal(await codeOf('W1'), 'V6'); assert.deepEqual(await snap(), before);

    // تقسيم أتواب لون واحد على كودين
    const r2 = await T.applyColorTable(db, { companyId: co, userId: null, itemId: item, reason: 'تقسيم', requestKey: 'ct-0002',
      rows: [{ rollIds: [b1], name: 'اسود', code: 'V2' }, { rollIds: [b2], name: 'اسود', code: 'V7' }] }).catch((e) => e);
    assert.ok(r2 instanceof Error, 'same name two codes within item still blocked');

    // تقسيم بأسماء مختلفة مقبول
    const r3 = await T.applyColorTable(db, { companyId: co, userId: null, itemId: item, reason: 'تقسيم', requestKey: 'ct-0003',
      rows: [{ rollIds: [b2], name: 'كحلي', code: 'V7' }] });
    assert.equal(r3.summary.rolls, 1); assert.equal(await codeOf('B2'), 'V7');
    await undoOperation(db as never, co, r3.operationId, null);

    // صف أتواب محددة + صف اللون الكامل يأخذ المتبقي فقط
    const r4 = await T.applyColorTable(db, { companyId: co, userId: null, itemId: item, reason: 'مختلط', requestKey: 'ct-0004',
      rows: [{ rollIds: [b1], name: 'اسود', code: 'V9' }, { colorId: black, name: 'اسود', code: 'V9' }] });
    assert.equal(r4.summary.rolls, 2); assert.equal(await codeOf('B2'), 'V9');
    await undoOperation(db as never, co, r4.operationId, null);
    assert.deepEqual(await snap(), before);

    // مصدر الاستيراد: اقتراح دون تطبيق
    const batch = (await q(`INSERT INTO purchase_import_batches(company_id,file_name) VALUES ($1,'f.xlsx') RETURNING id`, [co]).catch(() => null));
    if (batch) {
      await q(`INSERT INTO purchase_import_rows(company_id,batch_id,row_no,raw_data,created_roll_id) VALUES ($1,$2,1,$3::jsonb,$4)`, [co, batch[0].id, JSON.stringify({ colorName: 'اسود', colorCode: 'V6' }), b1]);
      const sg = await T.suggestOriginals(db, co, item);
      assert.equal(sg.rows.length, 1); assert.equal(sg.rows[0].code, 'V6'); assert.equal(sg.rows[0].changed, true);
      assert.equal(await codeOf('B1'), 'V2', 'suggestion not applied');
    }

    // فلاتر التعارض (بوجود تعارض فعلي: لون «اسود» بكود V3 لتوب جديد)
    await q("SELECT set_config('app.taxonomy_bulk','on',true)");
    const dupC = await col('اسود', 'V3'); await mk('Z9', dupC);
    await q("SELECT set_config('app.taxonomy_bulk','off',true)");
    assert.equal((await listConflictGroups(co, db)).length, 1);
    assert.equal((await listConflictGroups(co, db, null, { q: 'MASSIMO' })).length, 1);
    assert.equal((await listConflictGroups(co, db, null, { q: 'Z9' })).length, 1, 'barcode search');
    assert.equal((await listConflictGroups(co, db, null, { q: 'zzzz-none' })).length, 0);
    assert.equal((await listConflictGroups(co, db, null, { kind: 'CODE_MULTI_COLORS' })).length, 0);
    assert.equal((await listConflictGroups(co, db, null, { warehouseId: randomUUID() })).length, 0);
    await q('DELETE FROM fabric_rolls WHERE barcode=$1', ['Z9']);
    const ii = await T.itemInfo(db, co, item);
    assert.equal(ii.rolls, 4); assert.equal(ii.reservedRolls, 1); assert.equal(ii.state, 'ACTIVE');
    const ci = await T.colorInfo(db, co, item, white);
    assert.equal(ci.rolls, 1); assert.equal(ci.colorCode, 'V6');
    assert.equal((await T.infoRolls(db, co, item, black)).length, 2);
    assert.ok((await listOperations(db, co)).length >= 2);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
