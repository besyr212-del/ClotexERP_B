import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('advance consumed by invoice then cheque returns, fees by bearer, collection commission', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'rr_' + randomUUID().replaceAll('-', '');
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
    const co = randomUUID(), user = randomUUID(), box = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'TR','تركيا تجريبي',true,'TRY')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [user, co]);
    const wk = randomUUID(), ac = randomUUID(), nobody = randomUUID();
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$4,'wk','x','warehouse',true,'موظف مخزن'),($2,$4,'ac','x','accountant',true,'محاسب'),($3,$4,'nb','x','viewer',true,'بلا صلاحيات')", [wk, ac, nobody, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const token = signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = (id: string, role: string, permissions: string[]) => signAuthToken({ sub: id, companyId: co, username: role, role, permissions, isPlatformAdmin: false });
    const T = { admin: token, wk: tok(wk, 'warehouse', ['inventory.view', 'inventory.manage']), ac: tok(ac, 'accountant', ['sales.view']), nb: tok(nobody, 'viewer', []) };
    const as = (who: keyof typeof T) => (method: 'GET' | 'PUT' | 'POST' | 'PATCH', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${T[who]}` }, payload: payload as never });

    const call = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload: payload as never });
    const cust = randomUUID(), sup = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل الشيكات')", [cust, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد الأقمشة')", [sup, co]);
    const glNet = async (key: string, party: string) => Number((await q(`SELECT COALESCE(SUM(jl.debit-jl.credit),0) AS n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key = ANY(string_to_array($2, ',')) AND jl.party_id=$3`, [co, key, party]))[0].n) || 0;
    const sysNet = async (key: string) => Number((await q(`SELECT COALESCE(SUM(jl.debit-jl.credit),0) AS n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key=$2`, [co, key]))[0].n) || 0;
    const stClose = async (url: string) => { const r = (await call('GET', url)).json().data.rows as Array<Record<string, any>>; return r.length ? Number(r[r.length - 1].balance) : 0; };
    const bank = randomUUID(), cash = randomUUID();
    await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind) VALUES ($1,$3,'B1','بنك','USD',0,'BANK'),($2,$3,'C1','نقدية','USD',1000,'CASH')", [bank, cash, co]);
    const recv = async (no: string, amt: number) => {
      const v = await call('POST', '/api/vouchers', { voucherType: 'RECEIPT', partyType: 'CUSTOMER', partyId: cust, partyName: 'عميل الشيكات', amount: amt, currencyCode: 'USD', paymentMethod: 'OTHER',
        lines: [{ paymentMethod: 'CHECK', amount: amt, checkDetails: { checkNo: no, bankName: 'بنك س', dueDate: '2027-01-15' } }] });
      assert.equal(v.statusCode, 201, v.body);
      assert.equal((await call('PATCH', `/api/vouchers/${v.json().data.id}/confirm`, {})).statusCode, 200);
      return (await q('SELECT id FROM checks WHERE company_id=$1 AND check_no=$2', [co, no]))[0].id as string;
    };
    const A = await recv('A', 1000), B = await recv('B', 500), C = await recv('C', 500);
    const net = async () => (await glNet('GL_AR,GL_CUSTOMER_ADVANCES', cust)) + 0;
    const adv = async () => (-(await glNet('GL_CUSTOMER_ADVANCES', cust))) || 0;
    const ar = async () => (await glNet('GL_AR', cust)) + 0;
    assert.equal(await net(), -2000);
    assert.equal(await adv(), 2000, 'كامل المبلغ دفعات مقدّمة');
    assert.equal(Math.abs(await ar()), 0);
    // فاتورة بيع 600 تستهلك من الدفعات المقدّمة
    const { insertBalancedJournal } = await import('../services/glPostingService.js');
    const { getGlAccountIdByKey } = await import('../services/glCoaService.js');
    const arId = await getGlAccountIdByKey(fakeClient as never, co, 'GL_AR');
    const revId = (await q("SELECT id FROM gl_accounts WHERE company_id=$1 AND account_type='REVENUE' AND is_posting=true LIMIT 1", [co]))[0].id as string;
    await insertBalancedJournal(fakeClient as never, { companyId: co, entryDate: '2026-12-22', description: 'فاتورة', sourceType: 'SALES_INVOICE', sourceId: randomUUID(), userId: user,
      lines: [{ glAccountId: arId, partyType: 'CUSTOMER', partyId: cust, debit: 600, credit: 0, currencyCode: 'USD' }, { glAccountId: revId, debit: 0, credit: 600, currencyCode: 'USD' }] } as never);
    assert.equal(await net(), -1400);
    assert.equal(await adv(), 1400, 'الفاتورة استهلكت 600 من الدفعات');
    assert.equal(Math.abs(await ar()), 0, 'لا ذمة مدينة طالما الدفعات تغطي');
    // ارتجاع A (1000) مع رسم 50 على العميل مدفوع من النقدية
    const r1 = await call('POST', `/api/checks/${A}/return`, { note: 'ارتد', fee: { amount: 50, bearer: 'CUSTOMER', reason: 'رسم بنك المسحوب عليه', cashboxId: cash } });
    assert.equal(r1.statusCode, 200, r1.body);
    assert.equal(await net(), -1400 + 1000 + 50, 'صافي العميل بعد الارتجاع والرسم');
    assert.equal(await adv(), 350); assert.equal(Math.abs(await ar()), 0);
    assert.equal((await q('SELECT bearer, amount FROM check_return_fees WHERE check_id=$1', [A]))[0].bearer, 'CUSTOMER');
    assert.equal(Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [cash]))[0].current_balance), 950);
    // ارتجاع B (500) بلا رسوم → يصبح العميل مديناً 150 والدفعات صفر
    const r2 = await call('POST', `/api/checks/${B}/return`, { fee: { amount: 0, bearer: 'NONE', reason: 'بلا رسوم' } });
    assert.equal(r2.statusCode, 200, r2.body);
    assert.equal(await net(), 150); assert.equal(await adv(), 0, 'الدفعات استُهلكت بالكامل'); assert.equal(await ar(), 150, 'الزيادة صارت ذمة مدينة');
    // رسم بجهة مجهولة يُرفض
    const r3 = await call('POST', `/api/checks/${C}/return`, { fee: { amount: 10, bearer: 'NONE', reason: 'x' } });
    assert.equal(r3.statusCode, 400, 'رسم بلا جهة متحمّلة مرفوض');
    // C: إيداع وتحصيل بعمولة 10 — لا أثر على العميل
    assert.equal((await call('POST', `/api/checks/${C}/deposit`, { bankCashboxId: bank })).statusCode, 200);
    const c1 = await call('POST', `/api/checks/${C}/clear`, { collectionFee: { amount: 10, reason: 'عمولة تحصيل' } });
    assert.equal(c1.statusCode, 200, c1.body);
    assert.equal(await net(), 150, 'عمولة التحصيل لا تمس العميل');
    assert.equal(Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [bank]))[0].current_balance), 490);
    assert.equal(await sysNet('GL_CHECKS_RECEIVABLE'), 0);
    const fee = Number((await q("SELECT COALESCE(SUM(jl.debit-jl.credit),0) n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key='GL_CHECK_COLLECTION_FEES'", [co]))[0].n);
    assert.equal(fee, 10, 'عمولة التحصيل بحسابها المستقل');
    const tb = (await q('SELECT COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) c FROM journal_lines WHERE company_id=$1', [co]))[0];
    assert.equal(Number(tb.d), Number(tb.c));
    const rp = await call('POST', `/api/checks/${A}/replace`, { kind: 'LEFT_ON_CUSTOMER', note: 'يبقى على الذمة' }); assert.equal(rp.statusCode, 200, rp.body);
    assert.equal((await call('POST', `/api/checks/${A}/replace`, { kind: 'CASH', note: 'x' })).statusCode, 400, 'لا معالجة ثانية');
    assert.equal((await call('POST', `/api/checks/${C}/replace`, { kind: 'CASH', note: 'x' })).statusCode, 400, 'الاستبدال لشيك مرتجع فقط');
    const tl = (await call('GET', `/api/checks/${A}/timeline`)).json().data.events.map((e: any) => e.kind);
    assert.ok(tl.includes('FEE') && tl.includes('REPLACEMENT'), 'الخط الزمني يحوي الرسم والمعالجة');
    const st = await call('GET' as never, '/api/checks/accounting-settings'); assert.equal(st.statusCode, 200, st.body);
    const sd = st.json().data; assert.ok(sd.collectionFeeAccountId && sd.expenseAccounts.length > 0);
    const put = await app.inject({ method: 'PUT', url: '/api/checks/accounting-settings', headers: { authorization: `Bearer ${token}` }, payload: { collectionFeeAccountId: sd.expenseAccounts[0].id, returnFeeAccountId: null } });
    assert.equal(put.statusCode, 200, put.body);
    const bad = await app.inject({ method: 'PUT', url: '/api/checks/accounting-settings', headers: { authorization: `Bearer ${token}` }, payload: { collectionFeeAccountId: arId, returnFeeAccountId: null } });
    assert.equal(bad.statusCode, 400, 'حساب غير مصروف مرفوض');
    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
