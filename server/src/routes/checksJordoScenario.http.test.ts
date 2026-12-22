import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('Jordo scenario: 5.5M advance, invoices 2M then 4M, cheque returns before/partial/full consumption', {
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
    const { insertBalancedJournal } = await import('../services/glPostingService.js');
    const { getGlAccountIdByKey } = await import('../services/glCoaService.js');
    const mkCust = async (code: string) => { const id = randomUUID(); await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,$3,$3)", [id, co, code]); return id; };
    const net = async (cu: string) => (Number((await q("SELECT COALESCE(SUM(jl.debit-jl.credit),0) AS n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key IN ('GL_AR','GL_CUSTOMER_ADVANCES') AND jl.party_id=$2", [co, cu]))[0].n)) || 0;
    const bal = async (cu: string, key: string) => (Number((await q("SELECT COALESCE(SUM(jl.debit-jl.credit),0) AS n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key=$3 AND jl.party_id=$2", [co, cu, key]))[0].n)) || 0;
    const recv = async (cu: string, no: string, amt: number) => {
      const v = await call('POST', '/api/vouchers', { voucherType: 'RECEIPT', partyType: 'CUSTOMER', partyId: cu, partyName: 'جوردو', amount: amt, currencyCode: 'USD', paymentMethod: 'OTHER',
        lines: [{ paymentMethod: 'CHECK', amount: amt, checkDetails: { checkNo: no, bankName: 'بنك', dueDate: '2027-02-01' } }] });
      assert.equal(v.statusCode, 201, v.body);
      assert.equal((await call('PATCH', `/api/vouchers/${v.json().data.id}/confirm`, {})).statusCode, 200);
      return (await q('SELECT id FROM checks WHERE company_id=$1 AND check_no=$2', [co, no]))[0].id as string;
    };
    const invoice = async (cu: string, amt: number) => { const arId = await getGlAccountIdByKey(fakeClient as never, co, 'GL_AR'); const revId = (await q("SELECT id FROM gl_accounts WHERE company_id=$1 AND account_type='REVENUE' AND is_posting=true LIMIT 1", [co]))[0].id as string; return insertBalancedJournal(fakeClient as never, { companyId: co, entryDate: '2026-12-22', description: 'فاتورة', sourceType: 'SALES_INVOICE', sourceId: randomUUID(), userId: user,
      lines: [{ glAccountId: arId, partyType: 'CUSTOMER', partyId: cu, debit: amt, credit: 0, currencyCode: 'USD' }, { glAccountId: revId, debit: 0, credit: amt, currencyCode: 'USD' }] } as never); };
    const ret = async (id: string) => assert.equal((await call('POST', `/api/checks/${id}/return`, {})).statusCode, 200);
    // السيناريو الأساسي: 5.5M ← فاتورة 2M ← دفعات 3.5M ← فاتورة 4M ← مدين 500k
    const J = await mkCust('J');
    const j1 = await recv(J, 'J1', 1500000), j2 = await recv(J, 'J2', 2000000), j3 = await recv(J, 'J3', 2000000);
    assert.equal(await bal(J, 'GL_CUSTOMER_ADVANCES'), -5500000); assert.equal(await bal(J, 'GL_AR'), 0);
    await invoice(J, 2000000);
    assert.equal(await bal(J, 'GL_CUSTOMER_ADVANCES'), -3500000, 'بقي 3.5M دفعات'); assert.equal(await bal(J, 'GL_AR'), 0);
    await invoice(J, 4000000);
    assert.equal(await bal(J, 'GL_CUSTOMER_ADVANCES'), 0); assert.equal(await bal(J, 'GL_AR'), 500000, 'مدين 500k');
    // أ) ارتجاع قبل استخدام الدفعة (عميل منفصل) + مطابقة الكشف مع GL
    const A = await mkCust('A'); const a1 = await recv(A, 'A1', 1500000); await recv(A, 'A2', 4000000);
    await ret(a1);
    assert.equal(await bal(A, 'GL_CUSTOMER_ADVANCES'), -4000000); assert.equal(await bal(A, 'GL_AR'), 0);
    const stA = (await call('GET', `/api/customers/${A}/statement`)).json().data.rows as Array<Record<string, any>>;
    assert.equal(Number(stA[stA.length - 1].balance), await net(A), 'كشف العميل = الأستاذ العام');
    // ب) ارتجاع بعد استهلاك جزئي: 5.5M ← فاتورة 2M ← ارتجاع 1.5M ⇒ دفعات 2M
    const B = await mkCust('B'); const b1 = await recv(B, 'B1', 1500000); await recv(B, 'B2', 4000000);
    await invoice(B, 2000000); await ret(b1);
    assert.equal(await bal(B, 'GL_CUSTOMER_ADVANCES'), -2000000); assert.equal(await bal(B, 'GL_AR'), 0);
    // ج) ارتجاع بعد الاستهلاك الكامل: فاتورة 2M+4M ثم ارتجاع 2M ⇒ مدين 2.5M
    await ret(j2);
    assert.equal(await bal(J, 'GL_CUSTOMER_ADVANCES'), 0); assert.equal(await bal(J, 'GL_AR'), 2500000, 'الدفعة المرتجعة بعد الاستهلاك صارت ذمة');
    assert.equal(await net(J), 2500000);
    // عميل لديه رصيد دائن قديم 100k (محجوز) ثم شيك جديد 50k ثم فاتورة 30k ثم ارتجاع الشيك
    const L = await mkCust('L');
    const arL = await getGlAccountIdByKey(fakeClient as never, co, 'GL_AR');
    const revL = (await q("SELECT id FROM gl_accounts WHERE company_id=$1 AND account_type='REVENUE' AND is_posting=true LIMIT 1", [co]))[0].id as string;
    await insertBalancedJournal(fakeClient as never, { companyId: co, entryDate: '2026-01-01', description: 'رصيد افتتاحي دائن قديم', sourceType: 'OPENING', sourceId: randomUUID(), userId: user, skipAdvanceSync: true,
      lines: [{ glAccountId: revL, debit: 100000, credit: 0, currencyCode: 'USD' }, { glAccountId: arL, partyType: 'CUSTOMER', partyId: L, debit: 0, credit: 100000, currencyCode: 'USD' }] } as never);
    await db.query(await readFile(new URL('../db/migrations/303_hold_existing_customer_credits.sql', import.meta.url), 'utf8'));
    assert.equal(await bal(L, 'GL_AR'), -100000);
    const l1 = await recv(L, 'L1', 50000);
    assert.equal(await bal(L, 'GL_CUSTOMER_ADVANCES'), -50000, 'الجديد فقط يُفصل'); assert.equal(await bal(L, 'GL_AR'), -100000, 'القديم يبقى كما هو على 1120');
    await invoice(L, 30000);
    assert.equal(await bal(L, 'GL_CUSTOMER_ADVANCES'), -20000, 'الفاتورة تستهلك من الجديد أولاً'); assert.equal(await bal(L, 'GL_AR'), -100000);
    assert.equal(await net(L), -120000, 'لا ازدواج ولا إهمال: 100k + 50k − 30k');
    await ret(l1);
    assert.equal(await net(L), -70000); assert.equal(await bal(L, 'GL_AR'), -70000, 'بعد الارتجاع يبقى الرصيد القديم المتبقي فقط'); assert.equal(await bal(L, 'GL_CUSTOMER_ADVANCES'), 0);
    // استلام جديد بعد تقلّص الحجز يُفصل كاملاً
    await recv(L, 'L2', 10000);
    assert.equal(await bal(L, 'GL_CUSTOMER_ADVANCES'), -10000); assert.equal(await bal(L, 'GL_AR'), -70000);
    // الرصيد القديم لم يُنقل تلقائياً أبداً
    assert.equal(Number((await q('SELECT amount FROM customer_credit_holds WHERE customer_id=$1', [L]))[0].amount), 70000);
    // لا أثر مزدوج: 1104 = الشيكات القائمة فقط (J1 + J3 + A2 + B2)
    assert.equal(Number((await q("SELECT COALESCE(SUM(jl.debit-jl.credit),0) n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key='GL_CHECKS_RECEIVABLE'", [co]))[0].n), 1500000 + 2000000 + 4000000 + 4000000 + 10000 + 0);
    void j1; void j3;
    const tb = (await q('SELECT COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) c FROM journal_lines WHERE company_id=$1', [co]))[0];
    assert.equal(Number(tb.d), Number(tb.c));
    // N-0225: تقرير الذمم يطابق الأستاذ العام ولا يضاعف الشيكات، والبطاقات تتبع الفلاتر
    // مثال جوردو: 5.5M شيكات فقط ⇒ رصيد 5.5M دائن، غير محصّل 5.5M، المحتمل 0، تعرض 0
    const K = await mkCust('K'); await recv(K, 'K1', 3000000); await recv(K, 'K2', 2500000);
    const pb = async (qs = '') => (await call('GET', `/api/party-balances/customers?onlyWithBalance=false${qs}`)).json().data as { rows: Array<{ id: string; currencies: Array<Record<string, number | string>> }>; summary: Array<Record<string, number | string>> };
    const all = await pb();
    for (const id of [J, A, B, L]) {
      const c = all.rows.find((r) => r.id === id)!.currencies[0];
      assert.equal(Number(c.exposure), Math.max(0, Number(c.balance) + Number(c.pendingCheques)), 'التعرض لا يكون سالباً ولا يضاعف الدائن');
      assert.equal(Math.round((Number(c.inHandCheques) + Number(c.depositedCheques) + Number(c.endorsedCheques)) * 100), Math.round(Number(c.pendingCheques) * 100), 'التفصيل بلا تداخل');
    }
    const kc = all.rows.find((r) => r.id === K)!.currencies[0];
    assert.equal(Number(kc.balance), -5500000); assert.equal(Number(kc.pendingCheques), 5500000); assert.equal(Number(kc.expectedBalance), 0); assert.equal(Number(kc.exposure), 0); assert.equal(Number(kc.inHandCheques), 5500000);
    const sm = all.summary.find((x) => x.currency === 'USD')!;
    const rowsUsd = all.rows.flatMap((r) => r.currencies.filter((c) => c.currency === 'USD'));
    assert.equal(Math.round(Number(sm.net) * 100), Math.round(rowsUsd.reduce((t, c) => t + Number(c.balance), 0) * 100));
    assert.equal(Math.round(Number(sm.pendingCheques) * 100), Math.round(rowsUsd.reduce((t, c) => t + Number(c.pendingCheques), 0) * 100));
    assert.equal(Math.round(Number(sm.potentialNet) * 100), Math.round((Number(sm.net) + Number(sm.pendingCheques)) * 100));
    assert.equal(Math.round((Number(sm.debtors) - Number(sm.creditors)) * 100), Math.round(Number(sm.net) * 100));
    const cred = await pb('&side=creditors'); assert.ok(cred.rows.length > 0);
    for (const r of cred.rows) for (const c of r.currencies) assert.ok(Number(c.balance) < 0, 'فلتر الدائنين');
    const deb = await pb('&side=debtors'); for (const r of deb.rows) for (const c of r.currencies) assert.ok(Number(c.balance) > 0, 'فلتر المدينين');
    const withChq = await pb('&cheque=any'); for (const r of withChq.rows) assert.ok(r.currencies.every((c) => Number(c.pendingCheques) > 0));
    assert.equal(Number(withChq.summary.find((x) => x.currency === 'USD')!.pendingCheques), Number(sm.pendingCheques), 'فلتر الشيكات لا يغيّر إجمالي غير المحصّل');
    const cl = (await call('GET', `/api/party-balances/customers/${J}/cheques`)).json().data as Array<{ checkId: string; bucket: string; receiptVoucherId: string | null }>;
    assert.equal(new Set(cl.map((x) => x.checkId)).size, cl.length, 'كل شيك مرة واحدة');
    assert.ok(cl.every((x) => x.receiptVoucherId), 'سند القبض مرتبط');
    const jc = all.rows.find((r) => r.id === J)!.currencies[0];
    assert.equal(Math.round(cl.filter((x) => x.bucket !== 'RETURNED').reduce((t, x) => t + (x as unknown as { amount: number }).amount, 0) * 100), Math.round(Number(jc.pendingCheques) * 100));

    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
