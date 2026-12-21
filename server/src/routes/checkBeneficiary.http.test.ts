import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('checks: optional beneficiary name — create (normal/opening), search, edit by accountant only, audit, no accounting effect, old rows stay null', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'cb_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
    for (const file of files) {
      // نشغّل الترحيلات حتى ما قبل 297 ونُنشئ شيكاً «قديماً» قبل تطبيق ترحيل المستفيد، لإثبات بقاء القديم NULL
      if (file.startsWith('297_')) continue;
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
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const co = randomUUID(), adm = randomUUID(), ac = randomUUID(), wk = randomUUID(), cust = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'CB','x',true,'USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$4,'adm','x','admin',true),($2,$4,'ac','x','accountant',true),($3,$4,'wk','x','warehouse',true)", [adm, ac, wk, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, co]);
    // شيك قديم قبل الترحيل
    const oldId = (await q("INSERT INTO checks(company_id,check_no,bank_name,account_holder_name,amount,due_date) VALUES ($1,'OLD1','بنك',NULL,100,current_date) RETURNING id", [co]))[0].id as string;
    await db.query(await readFile(new URL(files.find((f) => f.startsWith('297_'))!, dir), 'utf8'));
    assert.equal((await q('SELECT beneficiary_name FROM checks WHERE id=$1', [oldId]))[0].beneficiary_name, null, 'الشيك القديم يبقى بلا مستفيد');

    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const tok = (id: string, role: string) => signAuthToken({ sub: id, companyId: co, username: role, role, permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const as = (id: string, role: string) => (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: unknown) =>
      app.inject({ method, url: path, headers: { authorization: `Bearer ${tok(id, role)}` }, payload: payload as never });
    const A = as(adm, 'admin'), AC = as(ac, 'accountant'), W = as(wk, 'warehouse');

    const gl0 = Number((await q('SELECT count(*)::int n FROM journal_entries'))[0].n);
    // عادي مع مستفيد، وبدونه
    const c1 = await A('POST', '/api/checks', { checkNo: 'N1', bankName: 'بنك مصر', accountHolderName: 'الدافع', beneficiaryName: '  مؤسسة الأمل  ', amount: 500, dueDate: '2027-01-10' });
    assert.equal(c1.statusCode, 201, c1.body);
    assert.equal(c1.json().data.beneficiary_name, 'مؤسسة الأمل');
    const c2 = await A('POST', '/api/checks', { checkNo: 'N2', bankName: 'بنك مصر', amount: 200, dueDate: '2027-01-11' });
    assert.equal(c2.statusCode, 201, c2.body);
    assert.equal(c2.json().data.beneficiary_name, null);
    // افتتاحي
    const c3 = await A('POST', '/api/checks', { checkNo: 'O1', bankName: 'بنك', beneficiaryName: 'مستفيد افتتاحي', amount: 300, dueDate: '2027-02-01', checkKind: 'OPENING', openingPreDeducted: true, partyType: 'CUSTOMER', partyId: cust, partyName: 'عميل' });
    assert.equal(c3.statusCode, 201, c3.body);
    assert.equal(c3.json().data.beneficiary_name, 'مستفيد افتتاحي');
    // القائمة والبحث
    const all = await A('GET', '/api/checks?pageSize=50');
    const byNo = Object.fromEntries(all.json().rows.map((r: { check_no: string; beneficiary_name: string | null }) => [r.check_no, r.beneficiary_name]));
    assert.deepEqual([byNo.OLD1, byNo.N1, byNo.N2, byNo.O1], [null, 'مؤسسة الأمل', null, 'مستفيد افتتاحي']);
    const s = await A('GET', '/api/checks?search=' + encodeURIComponent('الأمل'));
    assert.deepEqual(s.json().rows.map((r: { check_no: string }) => r.check_no), ['N1']);
    // التعديل: المحاسب فقط، ويُدقَّق
    const denied = await W('PATCH', `/api/checks/${oldId}/beneficiary`, { beneficiaryName: 'ممنوع' });
    assert.equal(denied.statusCode, 403);
    assert.equal((await q('SELECT beneficiary_name FROM checks WHERE id=$1', [oldId]))[0].beneficiary_name, null);
    const ok = await AC('PATCH', `/api/checks/${oldId}/beneficiary`, { beneficiaryName: 'مستفيد جديد' });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal((await q('SELECT beneficiary_name FROM checks WHERE id=$1', [oldId]))[0].beneficiary_name, 'مستفيد جديد');
    assert.equal(Number((await q("SELECT count(*)::int n FROM audit_logs WHERE entity_id=$1 AND action='CHECK_BENEFICIARY_EDITED'", [oldId]))[0].n), 1);
    const clr = await AC('PATCH', `/api/checks/${oldId}/beneficiary`, { beneficiaryName: '' });
    assert.equal(clr.statusCode, 200);
    assert.equal((await q('SELECT beneficiary_name FROM checks WHERE id=$1', [oldId]))[0].beneficiary_name, null);
    assert.equal((await AC('PATCH', `/api/checks/${randomUUID()}/beneficiary`, { beneficiaryName: 'x' })).statusCode, 404);
    // لا أثر محاسبي ولا على الحالة/المبلغ
    assert.equal(Number((await q('SELECT count(*)::int n FROM journal_entries'))[0].n), gl0);
    const st = (await q('SELECT status, amount::float a FROM checks WHERE id=$1', [oldId]))[0];
    assert.deepEqual([st.status, st.a], ['RECEIVED', 100]);

    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.query('ROLLBACK').catch(() => undefined); await db.end(); }
});
