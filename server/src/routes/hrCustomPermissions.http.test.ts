import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** N-0036/N-0054: حساب بصلاحيات «مخصّصة» يرى بيانات الموارد البشرية الفعلية (لا أصفار/403)، ومن لا يملكها لا يراها. */
test('HR custom-permission accounts see real HR data (N-0036) and accounts without HR perms see none (N-0054)', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'hc_' + randomUUID().replaceAll('-', '');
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

    const co = randomUUID(), adm = randomUUID(), cashbox = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','فرع',true)", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [adm, co]);
    await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind) VALUES ($1,$2,'C1','الصندوق','USD',50000,'CASH')", [cashbox, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const adminToken = signAuthToken({ sub: adm, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const call = (method: 'GET' | 'POST', path: string, token: string, payload?: unknown) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });

    const emp = (await call('POST', '/api/payroll/employees', adminToken, { employeeCode: 'E1', fullName: 'موظف أول', baseSalary: 9000, currencyCode: 'USD', salaryPeriod: 'monthly', hireDate: '2020-01-01' })).json().data;
    assert.ok(emp?.id, 'موظف للاختبار');
    assert.equal((await call('POST', '/api/payroll/advances', adminToken, { employeeId: emp.id, amount: 600, installmentCount: 3, advanceDate: '2026-11-01', installmentStartMonth: 11, installmentStartYear: 2026 })).statusCode, 201);

    const mk = async (key: string, perms: string[]) => {
      const id = randomUUID();
      await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$2,$3,'x','accountant',true,'CUSTOM')", [id, co, key]);
      for (const c of perms) await q('INSERT INTO user_permission_grants(user_id, company_id, permission_code, granted_by) VALUES ($1,$2,$3,$4)', [id, co, c, adm]);
      return signAuthToken({ sub: id, companyId: co, username: key, role: 'accountant', permissions: [], isPlatformAdmin: false });
    };
    const hr = await mk('hrview', ['p:hr.attendance.view', 'p:hr.payroll.view', 'p:hr.advances.view']);
    const other = await mk('salesonly', ['p:customers.view']);
    // الموارد البشرية بصلاحيات مخصّصة: 200 وبيانات حقيقية
    const emps = await call('GET', '/api/payroll/employees', hr);
    assert.equal(emps.statusCode, 200, emps.body);
    assert.equal(emps.json().data.length, 1, 'الموظف يظهر (ليس صفراً)');
    for (const path of ['/api/payroll/runs', '/api/payroll/leave-balances', '/api/payroll/advances', '/api/payroll/advance-installments', '/api/attendance/shift-types', '/api/attendance/alerts', '/api/payroll/salary-log']) {
      const r = await call('GET', path, hr);
      assert.equal(r.statusCode, 200, `${path} ← ${r.statusCode} ${r.body.slice(0, 120)}`);
    }
    const adv = await call('GET', '/api/payroll/advances', hr);
    assert.equal(adv.json().data.length, 1, 'السلفة تظهر لمن يملك عرض السلف');
    const inst = await call('GET', '/api/payroll/advance-installments', hr);
    assert.equal(inst.json().data.length, 3, 'الأقساط الثلاثة تظهر');

    // حساب بلا أي صلاحية موارد بشرية: ممنوع (N-0054)
    for (const path of ['/api/payroll/employees', '/api/payroll/runs', '/api/payroll/advances', '/api/payroll/advance-installments', '/api/attendance/alerts', '/api/payroll/salary-log']) {
      const r = await call('GET', path, other);
      assert.equal(r.statusCode, 403, `${path} يجب أن يُمنع (${r.statusCode})`);
    }
    // صلاحية السلف وحدها لا تفتح الرواتب
    const advOnly = await mk('advonly', ['p:hr.advances.view']);
    assert.equal((await call('GET', '/api/payroll/advances', advOnly)).statusCode, 200);
    assert.equal((await call('GET', '/api/payroll/runs', advOnly)).statusCode, 403, 'السلف لا تمنح الرواتب');

    await app.close();
  } finally { setPoolOverrideForTests(null as never); await db.query('ROLLBACK').catch(() => undefined); await db.end(); }
});
