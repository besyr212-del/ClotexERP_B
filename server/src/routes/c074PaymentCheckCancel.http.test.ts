import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/**
 * C-042: شيك بغير الدولار في فرع أستاذه بالدولار: يخرج من الحسابات بما دخل به (المبلغ والعملة المقيَّدان)، سواء ارتدّ أو تحصّل،
 * ويبقى كشف العميل والمورد كما كان. وفرع مصر لا يتغير.
 */
test('C-074: سند دفع تغيّرت حالة شيكه لا يُلغى، ولا يتغيّر رصيد', {
  skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1',
}, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'c42_' + randomUUID().replaceAll('-', '');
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
    const { signAuthToken } = await import('../middleware/auth.js');
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    const { getPartyBalances } = await import('../services/partyBalancesService.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();

    const co = randomUUID(), user = randomUUID(), cu = randomUUID(), su = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'EG','مصر',true,'EGP')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [user, co]);
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cu, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد')", [su, co]);
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const token = signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const raw = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload: payload as never });
    const call = async (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => { const r = await raw(method, url, payload); assert.ok(r.statusCode < 300, `${url}: ${r.body}`); return r.json().data; };
    const receive = async (nos: string[]) => {
      const v = await call('POST', '/api/vouchers', { voucherType: 'RECEIPT', partyType: 'CUSTOMER', partyId: cu, partyName: 'عميل', amount: 300 * nos.length, currencyCode: 'EGP', paymentMethod: 'OTHER',
        lines: nos.map((checkNo) => ({ paymentMethod: 'CHECK', amount: 300, checkDetails: { checkNo, bankName: 'بنك', dueDate: '2027-02-15' } })) });
      await call('PATCH', `/api/vouchers/${v.id}/confirm`, {});
      return Promise.all(nos.map(async (no) => (await q('SELECT id FROM checks WHERE company_id=$1 AND check_no=$2', [co, no]))[0].id as string));
    };
    const pay = async (checks: string[]) => {
      const v = await call('POST', '/api/vouchers', { voucherType: 'PAYMENT', partyType: 'SUPPLIER', partyId: su, partyName: 'مورد', amount: 300 * checks.length, currencyCode: 'EGP', paymentMethod: 'OTHER',
        lines: checks.map((checkId) => ({ paymentMethod: 'CHECK', amount: 300, checkId })) });
      await call('PATCH', `/api/vouchers/${v.id}/confirm`, {});
      return v.id as string;
    };
    /** كل ما لا يجوز أن يتغير عند الرفض. */
    const state = async (voucher: string, checks: string[]) => JSON.stringify([
      await q('SELECT status FROM vouchers WHERE id=$1', [voucher]),
      await q('SELECT status, used_in_voucher_line_id FROM checks WHERE id = ANY($1::uuid[]) ORDER BY id', [checks]),
      await q("SELECT current_balance FROM cashboxes WHERE company_id=$1 ORDER BY id", [co]),
      await q("SELECT ga.code, SUM(jl.debit-jl.credit) v FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 GROUP BY 1 ORDER BY 1", [co]),
      await q('SELECT count(*) FROM check_status_history'), await q('SELECT count(*) FROM journal_entries'),
    ]);
    const refused = async (voucher: string, checks: string[], message: string) => {
      const before = await state(voucher, checks);
      const r = await raw('PATCH', `/api/vouchers/${voucher}/cancel`, { reason: 'سبب الإلغاء' });
      assert.equal(r.statusCode, 400, r.body);
      assert.equal(r.json().message, message);
      assert.equal(await state(voucher, checks), before, 'الرفض بلا أي أثر');
      // المسار الثاني (يصله سند عميل عند حذف العميل) يرفض كذلك
      const { cancelConfirmedVoucher } = await import('../services/voucherCashboxService.js');
      await assert.rejects(cancelConfirmedVoucher(fakeClient as never, { companyId: co, voucherId: voucher, userId: user, reason: 'سبب الإلغاء' }), { message });
      assert.equal(await state(voucher, checks), before);
    };

    const [returned] = await receive(['R1']); const vr = await pay([returned]);
    await call('POST', `/api/checks/${returned}/return`, {});
    await refused(vr, [returned], 'لا يمكن إلغاء السند: الشيك R1 حالته مرتجع. عالجه من خزينة الشيكات');

    const [cleared] = await receive(['K1']); const vk = await pay([cleared]);
    await call('POST', `/api/checks/${cleared}/clear`, {});
    await refused(vk, [cleared], 'لا يمكن إلغاء السند: الشيك K1 حالته محصّل. عالجه من خزينة الشيكات');

    const two = await receive(['T1', 'T2']); const vt = await pay(two);
    await call('POST', `/api/checks/${two[1]}/clear`, {});
    await refused(vt, two, 'لا يمكن إلغاء السند: الشيك T2 حالته محصّل. عالجه من خزينة الشيكات');

    // ما زال مسلّماً: الإلغاء ينجح كما كان، والأرصدة تعود
    const [out] = await receive(['O1']);
    const money = async () => JSON.stringify([(await q("SELECT current_balance b FROM cashboxes WHERE company_id=$1 AND account_kind='CHECKS'", [co]))[0].b, await q("SELECT ga.code, SUM(jl.debit-jl.credit) v FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 GROUP BY 1 HAVING SUM(jl.debit-jl.credit)<>0 ORDER BY 1", [co])]);
    const before = await money();
    const vo = await pay([out]);
    assert.notEqual(await money(), before);
    await call('PATCH', `/api/vouchers/${vo}/cancel`, { reason: 'سبب الإلغاء' });
    assert.deepEqual(await q('SELECT status, used_in_voucher_line_id u FROM checks WHERE id=$1', [out]), [{ status: 'RECEIVED', u: null }]);
    assert.equal(await money(), before);
    // ويُدفع به من جديد، فلا يُلغى السند القديم مرتين
    await pay([out]);
    assert.equal((await raw('PATCH', `/api/vouchers/${vo}/cancel`, { reason: 'سبب الإلغاء' })).statusCode, 400);
    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
