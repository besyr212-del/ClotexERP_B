import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** الترحيل 260 لا يتجاوز قيد منع تكرار المهام بصمت: يفشل كاملاً ويسرد التعارض، وبعد المعالجة ينجح ويُتحقق من وجود القيد. */
test('migration 260: fails loudly on duplicate open sample tasks, and creates + verifies the unique index when clean', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  try {
    await db.query('BEGIN');
    const schema = 'mg_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('./migrations/', import.meta.url);
    const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
    const idx = files.findIndex((f) => f.startsWith('260_'));
    assert.ok(idx > 0);
    for (const f of files.slice(0, idx)) await db.query(await readFile(new URL(f, dir), 'utf8'));
    const co = randomUUID(), us = randomUUID();
    await db.query("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'T','ت',true,'TRY')", [co]);
    await db.query("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'u','x','admin',true)", [us, co]);
    const s = (await db.query(`INSERT INTO sample_requests(company_id,seq,sample_no,barcode,source_kind,prospect_name,created_by_user_id,updated_by_user_id,status,purposes,material_name)
      VALUES ($1,1,'SMP-1','B1','VERBAL','p',$2,$2,'REGISTERED','{TECH_ANALYSIS}','x') RETURNING id`, [co, us])).rows[0].id;
    for (let i = 0; i < 2; i++) await db.query(`INSERT INTO sample_tasks(company_id,sample_id,stage,title,state,created_by_user_id) VALUES ($1,$2,'COSTING','t','PENDING_RECEIPT',$3)`, [co, s, us]);
    const sql = await readFile(new URL(files[idx], dir), 'utf8');
    await db.query('SAVEPOINT m');
    await assert.rejects(db.query(sql), (e: Error) => /الترحيل 260 متوقف/.test(e.message) && e.message.includes(s));
    await db.query('ROLLBACK TO SAVEPOINT m');
    // لم يتغير شيء: المهمتان ما زالتا مفتوحتين وسجل الحالة سليم
    assert.equal(Number((await db.query(`SELECT count(*) n FROM sample_tasks WHERE sample_id=$1 AND state='PENDING_RECEIPT'`, [s])).rows[0].n), 2);
    assert.equal((await db.query(`SELECT 1 FROM information_schema.tables WHERE table_schema=$1 AND table_name='sample_pricing_studies'`, [schema])).rows.length, 0, 'لا جداول جزئية بعد الفشل');
    // معالجة آمنة (كما تفعل الأداة): تبقى الأقدم، المكررة غير مطلوبة بسجل
    const ids = (await db.query(`SELECT id FROM sample_tasks WHERE sample_id=$1 ORDER BY created_at, id`, [s])).rows.map((r) => r.id);
    await db.query(`UPDATE sample_tasks SET state='NOT_REQUIRED' WHERE id=$1`, [ids[1]]);
    await db.query(sql);
    assert.equal((await db.query(`SELECT 1 FROM pg_indexes WHERE schemaname=$1 AND indexname='sample_tasks_open_uq'`, [schema])).rows.length, 1, 'القيد موجود فعلياً');
    await assert.rejects(db.query(`INSERT INTO sample_tasks(company_id,sample_id,stage,title,state,created_by_user_id) VALUES ($1,$2,'COSTING','t','IN_PROGRESS',$3)`, [co, s, us]), /sample_tasks_open_uq|duplicate key/);
  } finally { await db.query('ROLLBACK').catch(() => undefined); await db.end(); }
});
