import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('tree delete: only unlinked nodes, snapshot + audit, restorable', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'cd_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const f of (await readdir(dir)).filter((x) => x.endsWith('.sql')).sort()) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const { deleteCategoryNode } = await import('./fabricCategoryDeleteService.js');
    const { restoreTaxonomyCleanup } = await import('./taxonomyCleanupService.js');
    const q = async (s: string, p: unknown[] = []) => (await db.query(s, p)).rows;
    const client = { query: (s: string, p?: unknown[]) => db.query(s, p) } as unknown as import('pg').PoolClient;
    const co = randomUUID(), user = randomUUID(), wh = randomUUID();
    await q("INSERT INTO companies(id,code,name) VALUES ($1,'CD','a')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash) VALUES ($1,$2,'u','x')", [user, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W','w')", [wh, co]);
    const cat = async (name: string, parent: string | null) => (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name) VALUES ($1,$2,$3,$3) RETURNING id', [co, parent, name]))[0].id as string;
    const mat = await cat('POPLIN', null), dsan = await cat('261112', mat), pink = await cat('بينك', dsan), rose = await cat('روز', dsan);
    const codeRose = await cat('V3', rose), codePink = await cat('V3', pink);
    // توب حقيقي على بينك/V3 (ارتباط)
    const item = (await q("INSERT INTO fabric_items(company_id,internal_code,name,supplier_code) VALUES ($1,'I1','POPLIN','261112') RETURNING id", [co]))[0].id;
    const color = (await q("INSERT INTO fabric_colors(company_id,name_ar,color_code) VALUES ($1,'بينك','V3') RETURNING id", [co]))[0].id;
    await q("INSERT INTO fabric_rolls(company_id,barcode,item_id,color_id,warehouse_id,length_m,entry_basis,status) VALUES ($1,'B1',$2,$3,$4,10,'LENGTH','AVAILABLE')", [co, item, color, wh]);

    // مرتبط: مرفوض بسبب واضح ولا يُحذف شيء
    await assert.rejects(deleteCategoryNode(client, { companyId: co, userId: user, id: codePink, reason: 'اختبار', confirmSubtree: false }), /1 توب/);
    await assert.rejects(deleteCategoryNode(client, { companyId: co, userId: user, id: pink, reason: 'اختبار', confirmSubtree: true }), /توب/);
    assert.equal((await q('SELECT count(*)::int n FROM fabric_categories WHERE company_id=$1', [co]))[0].n, 6);
    // لون له فرع: يتطلب تأكيداً صريحاً
    await assert.rejects(deleteCategoryNode(client, { companyId: co, userId: user, id: rose, reason: 'خطأ إدخال', confirmSubtree: false }), /فرع/);
    // السبب مطلوب
    await assert.rejects(deleteCategoryNode(client, { companyId: co, userId: user, id: rose, reason: '', confirmSubtree: true }), /سبب الحذف/);
    // بلا ارتباط + تأكيد: يُحذف مع فرعه
    const r = await deleteCategoryNode(client, { companyId: co, userId: user, id: rose, reason: 'خطأ إدخال', confirmSubtree: true });
    assert.equal(r.removed, 2);
    assert.equal((await q('SELECT count(*)::int n FROM fabric_categories WHERE id = ANY($1::uuid[])', [[rose, codeRose]]))[0].n, 0);
    assert.equal((await q('SELECT count(*)::int n FROM fabric_categories WHERE id=$1', [codePink]))[0].n, 1, 'المرتبط لم يُمس');
    assert.equal((await q("SELECT count(*)::int n FROM audit_logs WHERE company_id=$1 AND action='FABRIC_CATEGORY_DELETED'", [co]))[0].n, 1);
    assert.equal((await q('SELECT count(*)::int n FROM taxonomy_cleanup_archive WHERE operation_id=$1', [r.operationId]))[0].n, 2);
    assert.equal((await q('SELECT count(*)::int n FROM fabric_rolls WHERE company_id=$1', [co]))[0].n, 1, 'الأتواب لم تُمس');
    // استعادة من اللقطة
    const back = await restoreTaxonomyCleanup(client as never, co, r.operationId);
    assert.equal(back.category, 2);
    assert.equal((await q('SELECT count(*)::int n FROM fabric_categories WHERE id = ANY($1::uuid[])', [[rose, codeRose]]))[0].n, 2);
    // خامة مربوطة بعقدة: مرفوض
    await q('UPDATE fabric_items SET category_id=$2 WHERE id=$1', [item, dsan]);
    const lone = await cat('XX', dsan);
    assert.equal((await deleteCategoryNode(client, { companyId: co, userId: user, id: lone, reason: 'اختبار', confirmSubtree: false })).removed, 1);
    await assert.rejects(deleteCategoryNode(client, { companyId: co, userId: user, id: dsan, reason: 'اختبار', confirmSubtree: true }), /خامة مرتبطة|توب/);
    await db.query('ROLLBACK');
  } finally { await db.query('ROLLBACK').catch(() => undefined); await db.end(); }
});
