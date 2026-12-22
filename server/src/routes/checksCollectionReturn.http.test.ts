import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('cheque collection in statement, bounce after clearing, GL/statement/bank agreement, multi-currency, no duplicate entries', {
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
    const cust = randomUUID(), bank = randomUUID(), bankE = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل الشيكات')", [cust, co]);
    await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind) VALUES ($1,$3,'B1','بنك دولار','USD',0,'BANK'),($2,$3,'B2','بنك جنيه','EGP',0,'BANK')", [bank, bankE, co]);
    const stRows = async () => (await call('GET', `/api/customers/${cust}/statement`)).json().data.rows as Array<Record<string, any>>;
    const stNet = async (ccy: string) => { // رصيد الكشف بعملة الصف الأصلية (مدين − دائن)
      const rows = (await stRows()).filter((r) => String(r.currency ?? r.currencyCode ?? '').toUpperCase() === ccy);
      return Math.round(rows.reduce((s, r) => s + Number(r.debitOriginal ?? r.debit ?? 0) - Number(r.creditOriginal ?? r.credit ?? 0), 0) * 100) / 100;
    };
    const glAr = async (ccy: string) => Number((await q(`SELECT COALESCE(SUM(jl.debit-jl.credit),0) AS n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key IN ('GL_AR','GL_CUSTOMER_ADVANCES') AND jl.party_id=$2 AND jl.currency_code=$3`, [co, cust, ccy]))[0].n);
    const glBank = async (box: string) => Number((await q(`SELECT COALESCE(SUM(jl.debit-jl.credit),0) AS n FROM journal_lines jl WHERE jl.company_id=$1 AND jl.cashbox_id=$2`, [co, box]))[0].n);
    const boxBal = async (box: string) => Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [box]))[0].current_balance);
    const sys = async (key: string) => Number((await q(`SELECT COALESCE(SUM(jl.debit-jl.credit),0) AS n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key=$2`, [co, key]))[0].n);
    const direct = async (no: string, amount: number, ccy: string) => {
      const d = await call('POST', '/api/checks', { checkNo: no, bankName: 'بنك ص', partyType: 'CUSTOMER', partyId: cust, partyName: 'عميل الشيكات', amount, currencyCode: ccy, dueDate: '2027-02-01' });
      assert.equal(d.statusCode, 201, d.body); return d.json().data.id as string;
    };
    const voucherCheque = async (no: string) => {
      const v = await call('POST', '/api/vouchers', { voucherType: 'RECEIPT', partyType: 'CUSTOMER', partyId: cust, partyName: 'عميل الشيكات', amount: 1000, currencyCode: 'USD', paymentMethod: 'OTHER',
        lines: [{ paymentMethod: 'CHECK', amount: 1000, checkDetails: { checkNo: no, bankName: 'بنك س', dueDate: '2027-01-15' } }] });
      assert.equal(v.statusCode, 201, v.body);
      assert.equal((await call('PATCH', `/api/vouchers/${v.json().data.id}/confirm`, {})).statusCode, 200);
      return (await q('SELECT id FROM checks WHERE company_id=$1 AND check_no=$2', [co, no]))[0].id as string;
    };
    const clear = async (id: string, box: string) => {
      assert.equal((await call('POST', `/api/checks/${id}/deposit`, { bankCashboxId: box })).statusCode, 200);
      const r = await call('POST', `/api/checks/${id}/clear`, {}); assert.equal(r.statusCode, 200, r.body);
    };
    const agree = async (label: string, pending = 0) => {
      for (const ccy of ['USD', 'EGP']) assert.equal(await stNet(ccy), await glAr(ccy), `${label}: كشف العميل = ذمة الدفتر (${ccy})`);
      assert.equal(await boxBal(bank), await glBank(bank), `${label}: رصيد البنك USD = حساب البنك بالدفتر`);
      assert.equal(await boxBal(bankE), await glBank(bankE), `${label}: رصيد البنك EGP = حساب البنك بالدفتر`);
      const tb = (await q('SELECT COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) c FROM journal_lines WHERE company_id=$1', [co]))[0];
      assert.equal(Number(tb.d), Number(tb.c), `${label}: ميزان المراجعة متوازن`);
      assert.equal(await sys('GL_CHECKS_PENDING_CUSTOMER'), pending, `${label}: الوسيط 2195`);
    };

    // A: شيك بسند 1000 USD — تحصيل ثم ارتداد
    const a = await voucherCheque('A1'); assert.equal(await glAr('USD'), -1000, 'CHEQUE_POLICY_V2: الذمة تنخفض فور السند'); await agree('A استلام', 0);
    await clear(a, bank); await agree('A تحصيل');
    let rows = await stRows();
    assert.ok(!rows.some((r) => r.type === 'CHECK_COLLECTION' && String(r.documentNo ?? r.document_no) === 'A1'), 'لا صف تحصيل لشيك السند: الخصم عند السند');
    assert.equal(await glAr('USD'), -1000);
    let r = await call('POST', `/api/checks/${a}/return`, { note: 'ارتد بعد التحصيل' }); assert.equal(r.statusCode, 200, r.body);
    await agree('A ارتداد بعد التحصيل');
    assert.equal(await glAr('USD'), 0, 'عادت المديونية بعد الارتداد'); assert.equal(await boxBal(bank), 0, 'خرج المبلغ من البنك');
    rows = await stRows();
    assert.ok(rows.some((x) => x.type === 'CHECK_RETURN' && Number(x.debitOriginal ?? x.debit) === 1000), 'صف ارتداد مدين بالكشف');
    r = await call('POST', `/api/checks/${a}/return`, {}); assert.notEqual(r.statusCode, 200, 'لا ارتداد ثانٍ');
    assert.equal((await q("SELECT count(*)::int n FROM journal_entries WHERE company_id=$1 AND source_type='CHECK_RETURN' AND source_id=$2", [co, a]))[0].n, 1, 'لا تكرار قيد الارتداد');

    // B: شيك مباشر 400 USD محصَّل (يظهر بالكشف دون تكرار القيد)
    const b = await direct('B1', 400, 'USD'); await clear(b, bank); await agree('B تحصيل شيك مباشر');
    rows = await stRows();
    assert.equal(rows.filter((x) => x.type === 'CHECK_COLLECTION' && String(x.documentNo ?? x.document_no) === 'B1').length, 1, 'صف تحصيل واحد للشيك المباشر');
    assert.equal(await glAr('USD'), -400);
    assert.equal((await q("SELECT count(*)::int n FROM journal_entries WHERE company_id=$1 AND source_type='CHECK_DEPOSIT' AND source_id=$2", [co, b]))[0].n, 1, 'قيد تحصيل واحد');
    // C: شيك مباشر بعملة أخرى EGP 5000 — تحصيل ثم ارتداد
    const c = await direct('C1', 5000, 'EGP'); await clear(c, bankE); await agree('C تحصيل EGP');
    assert.equal(await glAr('EGP'), -5000, 'القيد بعملة الشيك الأصلية لا كدولار'); assert.equal(await glAr('USD'), -400, 'لا أثر على دولار');
    r = await call('POST', `/api/checks/${c}/return`, {}); assert.equal(r.statusCode, 200, r.body); await agree('C ارتداد EGP');
    assert.equal(await glAr('EGP'), 0); assert.equal(await boxBal(bankE), 0);
    // D: ارتداد شيك لم يُحصَّل بعد ما زال كما كان (لا أثر على الذمة)
    const dd = await direct('D1', 100, 'USD'); r = await call('POST', `/api/checks/${dd}/return`, {}); assert.equal(r.statusCode, 200, r.body); await agree('D ارتجاع قبل التحصيل');
    assert.equal(await glAr('USD'), -400);
    // E: غير المحاسب لا يرتد بعد التحصيل
    const e = await direct('E1', 70, 'USD'); await clear(e, bank);
    r = await as('wk')('POST', `/api/checks/${e}/return`, {}); assert.ok([401, 403].includes(r.statusCode), 'ارتداد بعد التحصيل للمحاسب/المدير فقط: ' + r.statusCode);
    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
