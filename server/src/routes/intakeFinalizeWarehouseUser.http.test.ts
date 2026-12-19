import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** قرار المالك 2026-12-19: مستخدم المخزن (إضافة أتواب بلا «اعتماد») ينهي عملية الإدخال فتُحفظ كمسودة للمحاسب؛ من لا يملك «إضافة» يُرفض. */
test('intake finalize needs only rolls.create (draft for accountant), GET exposes rolls_count', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'if_' + randomUUID().replaceAll('-', '');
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

    const co = randomUUID(), adm = randomUUID(), wh = randomUUID(), it = randomUUID(), cu = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','فرع',true)", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO warehouses(id,company_id,code,name) VALUES ($1,$2,'W1','الرئيسي')", [wh, co]);
    await q("INSERT INTO fabric_items(id,company_id,name,internal_code,is_active) VALUES ($1,$2,'خامة أ','A1',true)", [it, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cu, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const mk = async (key: string, perms: string[]) => {
      const id = randomUUID();
      await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$2,$3,'x','accountant',true,'CUSTOM')", [id, co, key]);
      for (const c of perms) await q('INSERT INTO user_permission_grants(user_id, company_id, permission_code, granted_by) VALUES ($1,$2,$3,$4)', [id, co, c, adm]);
      return signAuthToken({ sub: id, companyId: co, username: key, role: 'accountant', permissions: [], isPlatformAdmin: false });
    };
    const store = await mk('storekeeper', ['p:inventory.rolls.view', 'p:inventory.rolls.create']);
    const viewer = await mk('viewer', ['p:inventory.rolls.view']);
    const call = (method: 'GET' | 'POST', path: string, token: string, payload?: unknown) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });

    const op = await call('POST', '/api/intake-operations', store, { warehouseId: wh, actionType: 'RETURN', customerId: cu, externalInvoiceNo: 'EXT-1' });
    assert.equal(op.statusCode, 201, op.body);
    const opId = op.json().data.id as string;
    await q(`INSERT INTO fabric_rolls(company_id,item_id,warehouse_id,barcode,length_m,width_cm,gsm,status,intake_operation_id) VALUES ($1,$2,$3,'0009901',40,150,200,'AVAILABLE',$4)`, [co, it, wh, opId]);

    const got = await call('GET', `/api/intake-operations/${opId}`, store);
    assert.equal(got.statusCode, 200, got.body);
    assert.equal(got.json().data.rolls_count, 1);
    assert.equal(got.json().data.status, 'DRAFT');

    const denied = await call('POST', `/api/intake-operations/${opId}/finalize`, viewer, {});
    assert.equal(denied.statusCode, 403, 'بلا صلاحية إضافة الأتواب لا يُنهي');

    const fin = await call('POST', `/api/intake-operations/${opId}/finalize`, store, {});
    assert.equal(fin.statusCode, 200, fin.body);
    const ret = (await q('SELECT status FROM return_invoices WHERE id=$1', [fin.json().data.returnInvoice.id]))[0];
    assert.equal(ret.status, 'DRAFT', 'مسودة غير مرحّلة للمحاسب');
    const again = await call('POST', `/api/intake-operations/${opId}/finalize`, store, {});
    assert.notEqual(again.statusCode, 200, 'لا إنهاء مرتين');
    setPoolOverrideForTests(null);
  } finally {
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
