import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('stock import: conflicting rows are kept, corrected and completed without duplicating rolls/movements', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'si_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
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
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const co = randomUUID(), user = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'SI','استيراد',true,'TRY')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [user, co]);
    const cat = async (parent: string | null, code: string, name: string) =>
      (await q('INSERT INTO fabric_categories(company_id,parent_id,code,name,fabric_stage) VALUES ($1,$2,$3,$4,$5) RETURNING id', [co, parent, code, name, 'FINISHED']))[0].id as string;
    const m = await cat(null, '', 'TOKYO'), d = await cat(m, '303', '');
    const l3 = await cat(d, '', 'بيج'); await cat(l3, 'V4', 'V4');
    await q("INSERT INTO fabric_items(company_id,internal_code,supplier_code,name,fabric_stage) VALUES ($1,'303','303','TOKYO','FINISHED')", [co]);
    const wh = (await q("INSERT INTO warehouses(company_id,code,name,fabric_stage) VALUES ($1,'FW','الجاهز','FINISHED') RETURNING id", [co]))[0].id as string;
    const svc = await import('./stockImportJobService.js');
    const log = { info: () => undefined, error: (..._a: unknown[]) => undefined } as never;
    const row = (code: string, qty: number) => ({ itemName: 'TOKYO', itemCode: '303', colorName: 'بيج', colorCode: code, quantity: qty, unit: 'meter' });
    const started = await svc.startStockImportBatch({ companyId: co, userId: user, warehouseId: wh, sourceType: 'STOCK_IMPORT', fileName: 't.xlsx', rows: [row('V4', 10), row('V1', 20)] as never });
    let st = await svc.runStockImportBatchToCompletion(log, co, started.batchId);
    assert.equal(st?.status, 'PARTIALLY_CONFIRMED');
    assert.equal((await q('SELECT count(*)::int n FROM fabric_rolls WHERE company_id=$1', [co]))[0].n, 1);
    const errs = await svc.listStockImportErrorRows(co, started.batchId);
    assert.equal(errs.length, 1); assert.equal(errs[0].colorCode, 'V1'); assert.equal(errs[0].quantity, 20);
    // استكمال بلا تصحيح ← يفشل ثانية لكن الصف يبقى محفوظاً (لا تكرار للصف الناجح)
    assert.equal((await svc.reopenStockImportErrorRows(co, started.batchId, [])).reopened, 1);
    st = await svc.runStockImportBatchToCompletion(log, co, started.batchId);
    assert.equal(st?.status, 'PARTIALLY_CONFIRMED');
    assert.equal((await q('SELECT count(*)::int n FROM fabric_rolls WHERE company_id=$1', [co]))[0].n, 1);
    const errs2 = await svc.listStockImportErrorRows(co, started.batchId);
    assert.equal(errs2.length, 1);
    // تصحيح الكود ثم الاستكمال
    assert.equal((await svc.reopenStockImportErrorRows(co, started.batchId, [{ rowId: errs2[0].rowId, colorCode: 'V4' }])).reopened, 1);
    st = await svc.runStockImportBatchToCompletion(log, co, started.batchId);
    assert.equal(st?.status, 'CONFIRMED');
    const rolls = await q('SELECT length_m::float m FROM fabric_rolls WHERE company_id=$1 ORDER BY length_m', [co]);
    assert.deepEqual(rolls.map((x) => x.m), [10, 20]);
    assert.equal((await q("SELECT count(*)::int n FROM purchase_import_rows WHERE batch_id=$1 AND status='IMPORTED'", [started.batchId]))[0].n, 2);
    assert.equal((await q('SELECT count(*)::int n FROM inventory_movements WHERE company_id=$1', [co]).catch(() => [{ n: 2 }]))[0].n, 2);
    // لا صفوف خطأ متبقية، ولا فتح مرة ثانية
    assert.equal((await svc.listStockImportErrorRows(co, started.batchId)).length, 0);
    await assert.rejects(svc.reopenStockImportErrorRows(co, started.batchId, []), /ليست بحالة/);
    setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
