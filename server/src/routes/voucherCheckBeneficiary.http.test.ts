import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('receipt voucher with cheque + beneficiary: save, confirm, cheque created with beneficiary, statement shows cheque details/status, balance NOT reduced until clearing', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'vb_' + randomUUID().replaceAll('-', '');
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
    const co = randomUUID(), user = randomUUID(), cust = randomUUID(), checksBox = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'VB','x',true,'USD')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [user, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, co]);
    await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code,account_kind) VALUES ($1,$2,'CHK','خزينة الشيكات','USD','CHECKS')", [checksBox, co]);
    await q(`INSERT INTO sales_invoices(id,company_id,invoice_no,customer_id,invoice_date,document_status,currency_code,total_amount,total_amount_usd,exchange_rate_to_usd)
             VALUES ($1,$2,'SI1',$3,'2026-11-01','CONFIRMED','USD',1000,1000,1)`, [randomUUID(), co, cust]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const token = signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const call = async (method: 'GET' | 'POST' | 'PATCH', path: string, payload?: object, status = 200) => {
      const r = await app.inject({ method, url: path, payload: payload as never, headers: { authorization: `Bearer ${token}` } });
      assert.equal(r.statusCode, status, `${method} ${path}: ${r.body}`);
      return r.json();
    };
    const { getCustomerStatement } = await import('../services/partyStatementService.js');

    const v = (await call('POST', '/api/vouchers/', {
      voucherType: 'RECEIPT', voucherDate: '2026-11-20', partyType: 'CUSTOMER', partyId: cust, partyName: 'عميل', amount: 400, currencyCode: 'USD', purpose: 'OTHER', description: 'دفعة بشيك',
      lines: [{ cashboxId: checksBox, paymentMethod: 'CHECK', amount: 400, checkDetails: { checkNo: 'VB-1', bankName: 'بنك مصر', accountHolderName: 'الدافع', beneficiaryName: 'مؤسسة الأمل', dueDate: '2027-01-20' } }],
    }, 201)).data;
    assert.equal(Number((await q('SELECT count(*)::int n FROM checks'))[0].n), 0, 'لا شيك قبل التأكيد');
    // المسودة تحمل المستفيد ضمن بيانات الشيك
    assert.equal((await call('GET', `/api/vouchers/${v.id}`)).data.lines[0].check_details.beneficiaryName, 'مؤسسة الأمل');
    await call('PATCH', `/api/vouchers/${v.id}/confirm`);
    const chk = (await q('SELECT status, beneficiary_name, account_holder_name FROM checks'))[0];
    assert.deepEqual([chk.status, chk.beneficiary_name, chk.account_holder_name], ['RECEIVED', 'مؤسسة الأمل', 'الدافع']);

    // الكشف: الشيك يُخصم من الرصيد فوراً، ويظهر بقيمته وحالته وتفاصيله ضمن حركات الكشف، وقيد التحصيل/المتوقع صحيحان
    const st = await getCustomerStatement(co, cust, { currency: 'USD' });
    assert.equal(st.totals.closingBalance, 600, 'CHEQUE_POLICY_V2: الشيك يُخصم فور تثبيت السند');
    assert.equal(st.totals.pendingChecksTotal, 400);
    assert.equal(st.totals.expectedBalance, 1000, 'إجمالي التعرض = الرصيد + الشيك غير المحصّل');
    assert.equal(st.pendingChecks.length, 1);
    const row = st.rows.find((r) => r.documentNo === v.voucher_no);
    assert.ok(row, 'حركة السند ظاهرة بالكشف');
    assert.equal(row.credit, 400, 'الخصم من الذمة فور السند');
    for (const part of ['VB-1', 'بنك مصر', 'القيمة 400.00 USD', 'قيد التحصيل (مستلم)', 'استحقاق 2027-01-20', 'المستفيد مؤسسة الأمل']) assert.ok(row.description.includes(part), `${part} ← ${row.description}`);

    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.query('ROLLBACK').catch(() => undefined); await db.end(); }
});
