import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** إصلاح أمني عاجل: إدارة المستخدمين والصلاحيات للمالك أو المفوَّض صراحةً فقط، ومحمية بالخادم. */
test('users/permissions management is owner-or-explicit only, delegation is bounded, all changes audited', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'sp_' + randomUUID().replaceAll('-', '');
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


    const mk = async (key: string, role: string, perms: string[], mode: 'CUSTOM' | 'ROLE' = 'CUSTOM') => {
      const id = randomUUID();
      await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$2,$3,'x',$4,true,$5)", [id, co, key, role, mode]);
      for (const c of perms) await q('INSERT INTO user_permission_grants(user_id, company_id, permission_code, granted_by) VALUES ($1,$2,$3,$4)', [id, co, c, adm]);
      return { id, token: signAuthToken({ sub: id, companyId: co, username: key, role, permissions: [], isPlatformAdmin: false }) };
    };
    const call2 = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, token: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${token}` }, payload: payload as never });
    // حساب الموارد البشرية: دور مدير عمليات (manager) بصلاحيات HR فقط — كما في البلاغ
    const hr = await mk('hr1', 'manager', ['p:hr.attendance.view', 'p:hr.payroll.view']);
    const victim = await mk('victim', 'viewer', ['p:customers.view']);
    const delegate = await mk('delegate', 'viewer', ['p:system.users.edit', 'p:customers.view', 'p:customers.edit']);
    const roleMgr = await mk('rolemgr', 'manager', [], 'ROLE');
    const grantBody = { mode: 'CUSTOM', codes: ['p:customers.view', 'p:hr.payroll.view'] };

    // 1) حساب HR (مدير عمليات مخصّص): لا يرى قائمة المستخدمين ولا الكتالوج ولا يعدّل صلاحيات أحد ولا نفسه
    for (const [m, p, b] of [['GET', '/api/system/users'], ['GET', '/api/system/permission-catalog'], ['GET', `/api/system/users/${victim.id}/permissions`], ['PUT', `/api/system/users/${victim.id}/permissions`, grantBody], ['PUT', `/api/system/users/${hr.id}/permissions`, { mode: 'CUSTOM', codes: ['p:system.users.edit'] }], ['GET', '/api/system/permission-templates'], ['PUT', `/api/system/users/${victim.id}/warehouses`, { warehouseIds: [] }], ['POST', '/api/system/users', { username: 'x1', password: 'abcdef1', role: 'viewer' }], ['PUT', `/api/system/users/${victim.id}`, { username: 'victim', role: 'admin', isActive: true }]] as Array<[ 'GET' | 'PUT' | 'POST', string, unknown? ]>) {
      const r = await call2(m, p, hr.token, b);
      assert.equal(r.statusCode, 403, m + ' ' + p + ' ← ' + r.statusCode + ' ' + r.body.slice(0, 120));
    }
    // دور مدير/محاسب بوضع الدور (بلا تفويض) كذلك ممنوع
    assert.equal((await call2('GET', '/api/system/users', roleMgr.token)).statusCode, 403);
    assert.equal((await call2('PUT', `/api/system/users/${victim.id}/permissions`, roleMgr.token, grantBody)).statusCode, 403);
    // لم يتغير شيء
    assert.deepEqual((await q('SELECT permission_code FROM user_permission_grants WHERE user_id=$1 ORDER BY 1', [victim.id])).map((r) => r.permission_code), ['p:customers.view']);

    // 2) المفوَّض صراحةً: يمنح ضمن ما يملكه فقط
    const ok = await call2('PUT', `/api/system/users/${victim.id}/permissions`, delegate.token, { mode: 'CUSTOM', codes: ['p:customers.view', 'p:customers.edit'] });
    assert.equal(ok.statusCode, 200, ok.body);
    const over = await call2('PUT', `/api/system/users/${victim.id}/permissions`, delegate.token, { mode: 'CUSTOM', codes: ['p:customers.view', 'p:hr.payroll.view'] });
    assert.equal(over.statusCode, 403, 'لا يمنح صلاحية لا يملكها');
    assert.equal((await call2('PUT', `/api/system/users/${victim.id}/permissions`, delegate.token, { mode: 'CUSTOM', codes: ['p:system.users.edit'] })).statusCode, 403, 'لا يفوّض غيره بإدارة المستخدمين');
    assert.equal((await call2('PUT', `/api/system/users/${delegate.id}/permissions`, delegate.token, { mode: 'CUSTOM', codes: ['p:customers.view'] })).statusCode, 400, 'لا يعدّل نفسه');
    assert.equal((await call2('PUT', `/api/system/users/${victim.id}/permissions`, delegate.token, { mode: 'ROLE', codes: [] })).statusCode, 403, 'لا يمنح وضع الدور');
    assert.equal((await call2('PUT', `/api/system/users/${adm}/permissions`, delegate.token, { mode: 'CUSTOM', codes: [] })).statusCode, 403, 'لا يمسّ المدير');
    assert.equal((await call2('PUT', `/api/system/users/${hr.id}/permissions`, delegate.token, { mode: 'CUSTOM', codes: [] })).statusCode, 403, 'لا يعدّل صلاحيات دور واسع');
    assert.equal((await call2('PUT', `/api/system/users/${victim.id}`, delegate.token, { username: 'victim', role: 'admin', isActive: true })).statusCode, 403, 'لا يرقّي أحداً لمدير');
    assert.equal((await call2('POST', '/api/system/users', delegate.token, { username: 'mgr2', password: 'abcdef1', role: 'manager' })).statusCode, 403, 'لا ينشئ دوراً واسعاً');
    const created = await call2('POST', '/api/system/users', delegate.token, { username: 'newbie', password: 'abcdef1', role: 'viewer' });
    assert.equal(created.statusCode, 201, created.body);
    assert.equal((await q("SELECT perm_mode FROM users WHERE username='newbie'"))[0].perm_mode, 'CUSTOM', 'حساب المفوَّض يبدأ مخصّصاً بلا صلاحيات');

    // 3) المالك: كل شيء مسموح
    assert.equal((await call2('PUT', `/api/system/users/${victim.id}/permissions`, adminToken, { mode: 'CUSTOM', codes: ['p:customers.view', 'p:hr.payroll.view'] })).statusCode, 200);

    // 4) سجل التدقيق: المنفّذ والصلاحيات السابقة والجديدة + محاولات الرفض
    const audit = await q("SELECT details FROM audit_logs WHERE action='USER_PERMISSIONS_CHANGED' AND entity_id=$1 ORDER BY created_at", [victim.id]);
    assert.ok(audit.length >= 2, 'تغييرات الصلاحيات مسجّلة');
    const last = typeof audit[audit.length - 1].details === 'string' ? JSON.parse(audit[audit.length - 1].details) : audit[audit.length - 1].details;
    assert.deepEqual(last.before, ['p:customers.edit', 'p:customers.view']);
    assert.deepEqual(last.after, ['p:customers.view', 'p:hr.payroll.view']);
    assert.ok((await q("SELECT count(*)::int AS n FROM audit_logs WHERE action='USER_PERMISSIONS_DENIED'"))[0].n >= 1, 'محاولات الرفض مسجّلة');

    // 5) حساب HR ما زال يصل لموارده البشرية فقط
    assert.equal((await call2('GET', '/api/payroll/employees', hr.token)).statusCode, 200);
    for (const p of ['/api/returns', '/api/vouchers', '/api/system/users']) assert.equal((await call2('GET', p, hr.token)).statusCode, 403, p);
    await app.close();
  } finally { setPoolOverrideForTests(null as never); await db.query('ROLLBACK').catch(() => undefined); await db.end(); }
});
