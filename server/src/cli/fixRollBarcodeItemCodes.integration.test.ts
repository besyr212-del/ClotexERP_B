import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('roll barcode saved as item code: fixes only the code and its tree node, leaves rolls and unclear items alone', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 3000 });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'fx_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const { planRollBarcodeItemCodes, applyRollBarcodeItemCodes } = await import('./fixRollBarcodeItemCodes.js');
    // معاملة الأداة تصبح نقطة حفظ داخل معاملة الاختبار
    const client = { query: (sql: string, p?: unknown[]) => db.query(
      sql.startsWith('BEGIN') ? 'SAVEPOINT fx' : sql === 'COMMIT' ? 'RELEASE SAVEPOINT fx' : sql === 'ROLLBACK' ? 'ROLLBACK TO SAVEPOINT fx' : sql, p) } as unknown as pg.PoolClient;
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const co = randomUUID(), other = randomUUID();
    await q("INSERT INTO companies(id,code,name) VALUES ($1,'E','مصر'),($2,'S','سوريا')", [co, other]);
    const add = async (company: string, name: string, internal: string, sup: string, barcode: string) => {
      const wh = (await q('INSERT INTO warehouses(company_id,code,name) VALUES ($1,$2,$2) RETURNING id', [company, 'W' + barcode]))[0].id;
      const id = (await q('INSERT INTO fabric_items(company_id,name,internal_code,supplier_code) VALUES ($1,$2,$3,$4) RETURNING id', [company, name, internal, sup]))[0].id as string;
      await q('INSERT INTO fabric_rolls(company_id,barcode,item_id,warehouse_id,length_m) VALUES ($1,$2,$3,$4,10)', [company, barcode, id, wh]);
      return id;
    };
    const node = async (parent: string | null, name: string) => (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name) VALUES ($1,$2,$3,$3) RETURNING id', [co, parent, name]))[0].id as string;
    const bad = await add(co, 'EFFECT', '26EL101_RAW', '0014054', '0014054');
    const unclear = await add(co, 'AUTO ITEM', 'IMP-AUTO-ITEM', '0014060', '0014060');
    const good = await add(co, 'TOKYO', '349', '349', '0014070');
    const foreign = await add(other, 'EFFECT', '26EL101_RAW', '0014054', '0014054');
    // كود حقيقي يطابق صدفةً باركود توب من خامة أخرى
    await add(co, 'OTHER', '500', '500', '9200001');
    const genuine = await add(co, 'GENUINE', '9200001', '9200001', '0014080');
    const root3 = await node(null, 'GENUINE'), genuineNode = await node(root3, '9200001');
    // عقدة باركود مربوطة بها خامة
    const linkedItem = await add(co, 'LINKED', '777_RAW', '777_RAW', '0014090');
    const root4 = await node(null, 'LINKED'), linkedNode = await node(root4, '0014090');
    await q('UPDATE fabric_items SET category_id=$2 WHERE id=$1', [linkedItem, linkedNode]);
    const root = await node(null, 'EFFECT'), right = await node(root, '26EL101_RAW'), wrong = await node(root, '0014054');
    await node(wrong, 'خام');
    const root2 = await node(null, 'AUTO ITEM'), wrong2 = await node(root2, '0014060');

    const plan = await planRollBarcodeItemCodes(db, co);
    assert.deepEqual(plan.items.map((i) => [i.id, i.correctCode, i.correctNodeInTree, Boolean(i.blocked)]).sort(),
      [[bad, '26EL101_RAW', true, false], [unclear, '', false, true], [genuine, '9200001', true, true]].sort());
    assert.deepEqual(plan.nodes.map((n) => [n.id, n.childNodes, Boolean(n.blocked)]).sort(), [[wrong, 1, false], [wrong2, 0, true], [genuineNode, 0, true], [linkedNode, 0, true]].sort());

    await assert.rejects(applyRollBarcodeItemCodes(client, { companyId: co, approval: '', fingerprint: plan.fingerprint, userId: null }), /موافقة/);
    await assert.rejects(applyRollBarcodeItemCodes(client, { companyId: co, approval: 'موافق على التصحيح', fingerprint: 'x', userId: null }), /البصمة/);
    const r = await applyRollBarcodeItemCodes(client, { companyId: co, approval: 'موافق على التصحيح', fingerprint: plan.fingerprint, userId: null });
    assert.equal(r.fixedItems, 1); assert.equal(r.removedNodes, 2);

    // مستند قديم يحمل الباركود ككود يُقرأ بالكود الصحيح، والكود الحقيقي المطابق صدفةً يبقى
    const { resolveMaterialCode } = await import('../utils/rollBarcodeAsCode.js');
    assert.equal(await resolveMaterialCode(db, co, 'effect', '0014054'), '26EL101_RAW');
    assert.equal(await resolveMaterialCode(db, co, 'GENUINE', '9200001'), '9200001');
    const { syncCategoriesFromMaterials } = await import('../services/fabricCategorySyncService.js');
    await syncCategoriesFromMaterials(client, co);
    const names = (await q('SELECT name FROM fabric_categories WHERE company_id=$1', [co])).map((x) => x.name);
    assert.ok(!names.includes('0014054') && names.includes('9200001'));

    const code = async (id: string) => (await q('SELECT supplier_code FROM fabric_items WHERE id=$1', [id]))[0].supplier_code;
    assert.equal(await code(bad), '26EL101_RAW');
    assert.equal(await code(unclear), '0014060'); assert.equal(await code(good), '349'); assert.equal(await code(genuine), '9200001');
    assert.equal(await code(foreign), '0014054', 'فرع آخر لا يُمس');
    const left = (await q('SELECT id FROM fabric_categories WHERE company_id=$1', [co])).map((x) => x.id);
    assert.ok(left.includes(right) && left.includes(wrong2) && !left.includes(wrong));
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
