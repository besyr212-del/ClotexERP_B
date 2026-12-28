import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('cartela relink: fixes only the link and the tree label, blocks unclear colours, can be undone', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 3000 });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'cl_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const { planCartelaRelink, applyCartelaRelink } = await import('./relinkCartelaColors.js');
    const { undoOperation } = await import('../services/fabricTaxonomyService.js');
    // معاملة الأداة تصبح نقطة حفظ داخل معاملة الاختبار
    const client = { query: (sql: string, p?: unknown[]) => db.query(
      sql.startsWith('BEGIN') ? 'SAVEPOINT fx' : sql === 'COMMIT' ? 'RELEASE SAVEPOINT fx' : sql === 'ROLLBACK' ? 'ROLLBACK TO SAVEPOINT fx' : sql, p) } as unknown as pg.PoolClient;
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const id = async (s: string, p: unknown[]) => (await q(s + ' RETURNING id', p))[0].id as string;
    const co = randomUUID();
    await q("INSERT INTO companies(id,code,name) VALUES ($1,'E','مصر')", [co]);
    const wh = await id("INSERT INTO warehouses(company_id,code,name) VALUES ($1,'W','W')", [co]);
    const item = (name: string, code: string) => id("INSERT INTO fabric_items(company_id,name,internal_code,supplier_code,fabric_stage) VALUES ($1,$2,$3,$3,'FINISHED')", [co, name, code]);
    const color = (name: string, code: string) => id('INSERT INTO fabric_colors(company_id,name_ar,color_code) VALUES ($1,$2,$3)', [co, name, code]);
    let n = 0;
    const roll = (itemId: string, colorId: string) => id('INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m) VALUES ($1,$2,$3,$4,$5,10)', [co, `R${++n}`, itemId, colorId, wh]);
    const node = (parent: string | null, name: string, code = name) => id('INSERT INTO fabric_categories(company_id,parent_id,code,name) VALUES ($1,$2,$3,$4)', [co, parent, code, name]);

    const a = await item('MAGMA', '261003'), other = await item('OTHER', '1');
    const codeNode = await node(await node(null, 'MAGMA'), '261003');
    for (const [name, code, label] of [['بيج', 'V1', 'V1'], ['زيتي', 'V4', 'V4'], ['لبني', 'V2', 'V2'], ['ابيض', 'V8', ''], ['كحلي', 'V9', 'V5'], ['موف', 'V12', 'V12']] as const) await node(await node(codeNode, name), label, code);
    const blankNode = (await q("SELECT id FROM fabric_categories WHERE code='V8'"))[0].id as string;
    await node(codeNode, 'اسود');

    const sharedBeige = await color('بيج', 'V1'), stockBeige = await color('بيج', 'V1');
    const sharedOlive = await color('زيتي', 'V10'), green = await color('اخضر', 'V2'), white = await color('ابيض', 'V8'), navy = await color('كحلي', 'V9'), mauve = await color('موف', 'V13');
    await roll(a, stockBeige); await roll(a, stockBeige); await roll(other, sharedBeige); await roll(other, sharedOlive);
    await roll(a, green); await roll(a, white); await roll(a, navy);

    const label = await id("INSERT INTO cartela_labels(company_id,title,fabric_item_id,serial_no) VALUES ($1,'MAGMA',$2,'0201')", [co, a]);
    const card = (no: number, name: string, code: string, colorId: string | null) =>
      id('INSERT INTO cartela_label_colors(company_id,cartela_label_id,color_no,color_code,barcode_code,name_ar,fabric_color_id) VALUES ($1,$2,$3,$4,$5,$6,$7)', [co, label, no, code, `0201-${code}`, name, colorId]);
    await q("SET LOCAL app.taxonomy_bulk = 'on'");
    const cBeige = await card(1, 'بيج', 'V1', sharedBeige);
    const cOlive = await card(2, 'زيتي', 'V4', sharedOlive);
    const cBlue = await card(3, 'لبني', 'V2', green);
    await card(4, 'ابيض', 'V8', white);
    await card(5, 'كحلي', 'V9', navy);
    const cBlack = await card(6, 'اسود', 'V7', null);
    const cMauve = await card(7, 'موف', 'V13', mauve);
    const cClash = await card(8, 'احمر', 'V11', null);
    await node(await node(codeNode, 'وردي'), 'V11');
    const untouched = await card(9, 'بني', 'V20', sharedBeige);
    await q("SET LOCAL app.taxonomy_bulk = 'off'");
    const all = ['V1', 'V4', 'V2', 'V8', 'V9', 'V7', 'V13', 'V11'].map((v) => `0201-${v}`);

    const plan = await planCartelaRelink(db, co, all);
    const of = (code: string) => { const c = plan.colors.find((x) => x.code === code)!; return [c.link.action, c.tree.action]; };
    assert.deepEqual(of('V1'), ['USE_STOCK_COLOR', 'KEEP']);
    assert.deepEqual(of('V4'), ['USE_ITEM_COLOR', 'KEEP']);
    assert.deepEqual(of('V2'), ['BLOCKED', 'KEEP'], 'أتواب على لون مختلف تحتاج قراراً');
    assert.deepEqual(of('V8'), ['KEEP', 'SET_NAME']);
    assert.deepEqual(of('V9'), ['KEEP', 'SET_NAME']);
    assert.deepEqual(of('V7'), ['USE_ITEM_COLOR', 'ADD']);
    assert.deepEqual(of('V13'), ['KEEP', 'BLOCKED'], 'كود آخر في الشجرة لا يُستبدل');
    assert.deepEqual(of('V11'), ['USE_ITEM_COLOR', 'BLOCKED'], 'كود مستعمل للون آخر');
    await assert.rejects(planCartelaRelink(db, co, ['9999-V1']), /9999-V1/);

    const input = { companyId: co, barcodes: all, approval: 'موافق على التصحيح', fingerprint: plan.fingerprint, userId: null };
    await assert.rejects(applyCartelaRelink(client, { ...input, approval: '' }), /موافقة/);
    await assert.rejects(applyCartelaRelink(client, { ...input, fingerprint: 'x' }), /البصمة/);
    const rolls = JSON.stringify(await q('SELECT * FROM fabric_rolls ORDER BY id'));
    const r = await applyCartelaRelink(client, input);
    assert.deepEqual([r.relinked, r.createdColors, r.renamedNodes, r.addedNodes], [4, 3, 2, 1]);
    assert.equal(JSON.stringify(await q('SELECT * FROM fabric_rolls ORDER BY id')), rolls);

    const link = async (cid: string) => (await q('SELECT fabric_color_id FROM cartela_label_colors WHERE id=$1', [cid]))[0].fabric_color_id as string;
    assert.equal(await link(cBeige), stockBeige);
    assert.ok(![sharedOlive, null].includes(await link(cOlive)));
    assert.equal(await link(cBlue), green); assert.equal(await link(cMauve), mauve); assert.equal(await link(untouched), sharedBeige);
    assert.ok(await link(cBlack)); assert.ok(await link(cClash));
    const label8 = async () => (await q('SELECT name FROM fabric_categories WHERE id=$1', [blankNode]))[0].name;
    assert.equal(await label8(), 'V8');

    for (const op of r.operations) await undoOperation(client as never, co, op, null);
    assert.equal(await link(cBeige), sharedBeige); assert.equal(await link(cOlive), sharedOlive); assert.equal(await link(cBlack), null);
    assert.equal(await label8(), '');
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
