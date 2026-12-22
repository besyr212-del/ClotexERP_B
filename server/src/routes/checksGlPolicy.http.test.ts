import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('normal cheque lifecycle: customer balance moves only at actual collection; returns by state', {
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
    const cust = randomUUID(), bank = randomUUID(), cash = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل الشيكات')", [cust, co]);
    await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code,current_balance,account_kind) VALUES ($1,$3,'B1','بنك','USD',0,'BANK'),($2,$3,'C1','صندوق','USD',0,'CASH')", [bank, cash, co]);
    const journal = async () => (await q(`SELECT je.id, je.entry_no, je.source_type, je.description, string_agg(CASE WHEN jl.debit>0 THEN 'مدين ' ELSE 'دائن ' END || ga.code || ' ' || ga.name || ' ' || (jl.debit+jl.credit)::text || CASE WHEN jl.party_type IS NOT NULL THEN ' ['||jl.party_type||']' ELSE '' END, ' | ' ORDER BY jl.line_no) AS lines
       FROM journal_entries je JOIN journal_lines jl ON jl.entry_id=je.id JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE je.company_id=$1 GROUP BY je.id, je.entry_no, je.source_type, je.description ORDER BY je.entry_no`, [co])) as Array<{ id: string; entry_no: string; source_type: string; description: string; lines: string }>;
    const arNet = async () => Number((await q(`SELECT COALESCE(SUM(jl.debit-jl.credit),0) AS n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key IN ('GL_AR','GL_CUSTOMER_ADVANCES') AND jl.party_id=$2`, [co, cust]))[0].n);
    const checksNet = async () => Number((await q(`SELECT COALESCE(SUM(jl.debit-jl.credit),0) AS n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key='GL_CHECKS_RECEIVABLE'`, [co]))[0].n);
    const bankBal = async () => Number((await q('SELECT current_balance FROM cashboxes WHERE id=$1', [bank]))[0].current_balance);
    const trace: string[] = [];
    const seen = new Set<string>();
    const snap = async (label: string) => {
      const j = await journal();
      const fresh = j.filter((e) => !seen.has(e.id)); fresh.forEach((e) => seen.add(e.id));
      trace.push(`## ${label}`);
      for (const e of fresh) trace.push(`  قيد ${e.source_type}: ${e.lines}`);
      if (!fresh.length) trace.push('  (لا قيد جديد)');
      const st = await call('GET', `/api/customers/${cust}/statement`);
      const rowsSt = (st.json().data?.rows ?? []) as Array<{ balance?: number }>;
      const closing = rowsSt.length ? String(rowsSt[rowsSt.length - 1].balance) : '0';
      trace.push(`  => رصيد كشف العميل: ${closing} | ذمة العميل (مدين+/دائن-): ${await arNet()} | أوراق قبض 1104: ${await checksNet()} | رصيد البنك: ${await bankBal()}`);
    };
    const voucherCheque = async (no: string) => {
      const v = await call('POST', '/api/vouchers', { voucherType: 'RECEIPT', partyType: 'CUSTOMER', partyId: cust, partyName: 'عميل الشيكات', amount: 1000, currencyCode: 'USD', paymentMethod: 'OTHER',
        lines: [{ paymentMethod: 'CHECK', amount: 1000, checkDetails: { checkNo: no, bankName: 'بنك س', dueDate: '2027-01-15' } }] });
      assert.equal(v.statusCode, 201, v.body);
      const id = v.json().data.id as string;
      const c = await call('PATCH', `/api/vouchers/${id}/confirm`, {});
      assert.equal(c.statusCode, 200, c.body);
      return (await q('SELECT id FROM checks WHERE company_id=$1 AND check_no=$2', [co, no]))[0].id as string;
    };
    // S1: سند قبض بشيك ثم إيداع ثم تحصيل
    const c1 = await voucherCheque('S1'); await snap('S1-أ استلام الشيك عبر سند قبض (مؤكد)');
    let r = await call('POST', `/api/checks/${c1}/deposit`, { bankCashboxId: bank }); assert.equal(r.statusCode, 200, r.body); await snap('S1-ب إيداع الشيك بالبنك للتحصيل');
    r = await call('POST', `/api/checks/${c1}/clear`, {}); assert.equal(r.statusCode, 200, r.body); await snap('S1-ج تأكيد التحصيل الفعلي');
    // S2: سند قبض بشيك ثم ارتجاع قبل الإيداع
    const c2 = await voucherCheque('S2'); await snap('S2-أ استلام شيك آخر');
    r = await call('POST', `/api/checks/${c2}/return`, { note: 'ارتد' }); assert.equal(r.statusCode, 200, r.body); await snap('S2-ب ارتجاع قبل الإيداع');
    // S3: إيداع ثم ارتجاع قبل التحصيل
    const c3 = await voucherCheque('S3'); await snap('S3-أ استلام شيك ثالث');
    r = await call('POST', `/api/checks/${c3}/deposit`, { bankCashboxId: bank }); assert.equal(r.statusCode, 200, r.body); await snap('S3-ب إيداع');
    r = await call('POST', `/api/checks/${c3}/return`, { note: 'ارتد بعد الإيداع' }); assert.equal(r.statusCode, 200, r.body); await snap('S3-ج ارتجاع بعد الإيداع وقبل التحصيل');
    // S4: شيك مسجَّل مباشرة (بلا سند)
    const d = await call('POST', '/api/checks', { checkNo: 'S4', bankName: 'بنك ص', partyType: 'CUSTOMER', partyId: cust, partyName: 'عميل الشيكات', amount: 400, currencyCode: 'USD', dueDate: '2027-02-01' });
    assert.equal(d.statusCode, 201, d.body); const c4 = d.json().data.id as string; await snap('S4-أ تسجيل شيك مباشر (بلا سند)');
    r = await call('POST', `/api/checks/${c4}/deposit`, { bankCashboxId: bank }); assert.equal(r.statusCode, 200, r.body); await snap('S4-ب إيداع');
    r = await call('POST', `/api/checks/${c4}/clear`, {}); assert.equal(r.statusCode, 200, r.body); await snap('S4-ج تحصيل');
    const d5 = await call('POST', '/api/checks', { checkNo: 'S5', bankName: 'بنك ص', partyType: 'CUSTOMER', partyId: cust, partyName: 'عميل الشيكات', amount: 250, currencyCode: 'USD', dueDate: '2027-02-01' });
    const c5 = d5.json().data.id as string;
    r = await call('POST', `/api/checks/${c5}/return`, { note: 'ارتد قبل الإيداع' }); assert.equal(r.statusCode, 200, r.body); await snap('S5 شيك مباشر ارتد قبل الإيداع');
    // ── سياسة الشيكات المعتمدة: لا أثر على ذمة العميل بالقبض/الإيداع/الارتجاع قبل التحصيل؛ الأثر عند التحصيل الفعلي فقط ──
    const pendingNet = Number((await q(`SELECT COALESCE(SUM(jl.credit-jl.debit),0) AS n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key='GL_CHECKS_PENDING_CUSTOMER'`, [co]))[0].n);
    assert.equal(pendingNet, 0, 'الحساب الوسيط يُصفَّر بعد التحصيل/الارتجاع (لا شيك معلّق متبقٍ)');
    assert.equal(await checksNet(), 0, 'لا شيك باقٍ تحت التحصيل');
    assert.equal(await arNet(), -1400, 'ذمة العميل انخفضت فقط بالشيكين المحصَّلين (1000 + 400)');
    const j = await journal();
    assert.equal(j.filter((e) => e.source_type === 'CHECK_DEPOSIT').length, 2, 'قيد تحصيل لكل شيك محصَّل فقط');
    assert.equal(j.filter((e) => e.source_type === 'CHECK_RETURN').length, 2, 'قيد ارتجاع للشيكين المسترجعَين بسند');
    console.log('TRACE_BEGIN\n' + trace.join('\n') + '\nTRACE_END');
    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
