import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('C-039: رسم ارتجاع الشيك يدخل رصيد من يتحمّله وكشفه مرة واحدة، كالأستاذ', {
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
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'EG','مصر تجريبي',true,'EGP')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active) VALUES ($1,$2,'adm','x','admin',true)", [user, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const token = signAuthToken({ sub: user, companyId: co, username: 'adm', role: 'admin', permissions: [], isPlatformAdmin: false });
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const call = (method: 'GET' | 'POST' | 'PATCH', url: string, payload?: unknown) => app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload: payload as never });
    const cust = randomUUID(), sup = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل الشيكات')", [cust, co]);
    await q("INSERT INTO suppliers(id,company_id,code,name) VALUES ($1,$2,'S1','مورد الأقمشة')", [sup, co]);
    const glNet = async (key: string, party: string) => Number((await q(`SELECT COALESCE(SUM(jl.debit-jl.credit),0) AS n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key = ANY(string_to_array($2, ',')) AND jl.party_id=$3`, [co, key, party]))[0].n);
    const bank = randomUUID();
    await q("INSERT INTO cashboxes(id,company_id,code,name,currency_code,account_kind,opening_balance,current_balance) VALUES ($1,$2,'CASH1','الصندوق','EGP','CASH',5000,5000),($3,$2,'BANK1','البنك','EGP','BANK',5000,5000)", [box, co, bank]);
    const { getPartyBalances } = await import('../services/partyBalancesService.js');
    /** الرصيد في الجداول = آخر الكشف = الكشف حسب العملة = الأستاذ. */
    const agree = async (kind: 'CUSTOMER' | 'SUPPLIER', id: string, expected: number, note: string) => {
      const base = kind === 'CUSTOMER' ? 'customers' : 'suppliers';
      const table = (await getPartyBalances(fakeClient as never, co, kind)).rows.find((x: any) => x.id === id)?.currencies.find((x: any) => x.currency === 'EGP')?.balance ?? 0;
      const ccy = (await call('GET', `/api/${base}/${id}/statement-by-currency`)).json().data.byCurrency.find((x: any) => x.currency === 'EGP');
      const rows = (ccy?.rows ?? []) as Array<Record<string, any>>;
      const byCcy = ccy?.totals?.closingBalance ?? 0;
      const gl = (kind === 'CUSTOMER' ? 1 : -1) * await glNet(kind === 'CUSTOMER' ? 'GL_AR,GL_CUSTOMER_ADVANCES' : 'GL_AP', id);
      assert.deepEqual({ table: table + 0, last: Number(rows.at(-1)?.balance ?? 0) + 0, byCcy: Number(byCcy) + 0, gl: gl + 0 }, { table: expected, last: expected, byCcy: expected, gl: expected }, note);
      return rows;
    };
    const receive = async (no: string, amount: number) => {
      const v = await call('POST', '/api/vouchers', { voucherType: 'RECEIPT', partyType: 'CUSTOMER', partyId: cust, partyName: 'عميل الشيكات', amount, currencyCode: 'EGP', paymentMethod: 'OTHER',
        lines: [{ paymentMethod: 'CHECK', amount, checkDetails: { checkNo: no, bankName: 'بنك س', dueDate: '2027-01-15' } }] });
      assert.equal(v.statusCode, 201, v.body);
      assert.equal((await call('PATCH', `/api/vouchers/${v.json().data.id}/confirm`, {})).statusCode, 200);
      return (await q('SELECT id FROM checks WHERE company_id=$1 AND check_no=$2', [co, no]))[0].id as string;
    };
    const endorse = async (id: string) => { const r = await call('POST', '/api/vouchers/endorse-check', { checkId: id, partyType: 'SUPPLIER', partyId: sup, partyName: 'مورد الأقمشة' }); assert.ok(r.statusCode < 300, r.body); };
    const giveBack = async (id: string, amount = 0, bearer = 'NONE') => { const r = await call('POST', `/api/checks/${id}/return`, { note: 'ارتد', fee: amount ? { amount, bearer, reason: 'رسم البنك', cashboxId: box } : null }); assert.equal(r.statusCode, 200, r.body); };

    // أرقام تجربة سارة: الشيكان والتظهير يخفضان الرصيدين، ثم الارتجاع برسم 20 على العميل.
    const a = await receive('A1', 700), b = await receive('B1', 800);
    await endorse(b);
    await agree('CUSTOMER', cust, -1500, 'بعد القبض');
    await agree('SUPPLIER', sup, -800, 'بعد التظهير');
    const listed = (await call('GET', '/api/checks')).json().rows.find((x: any) => x.id === b);
    assert.deepEqual([listed.customer_id, listed.endorsed_to_type, listed.endorsed_to_id], [cust, 'SUPPLIER', sup], 'طرفا الشيك لنافذة الارتجاع');
    await giveBack(a, 20, 'CUSTOMER');
    let rows = await agree('CUSTOMER', cust, -780, 'ارتجاع 700 ورسم 20 على العميل');
    let fees = rows.filter((x) => x.source_type === 'CHECK_FEE' || (x.typeLabel ?? x.type_label) === 'رسم ارتجاع شيك');
    assert.equal(fees.length, 1, 'الرسم سطر واحد');
    assert.equal(fees[0].typeLabel ?? fees[0].type_label, 'رسم ارتجاع شيك');
    assert.equal(Number(fees[0].debit), 20);
    await giveBack(b);
    await agree('CUSTOMER', cust, 20, 'رجوع المظهّر بلا رسم');
    await agree('SUPPLIER', sup, 0, 'رجع للمورد ما خُصم منه');
    // الرسم على المورد يخصم مما له، ولا يمس العميل.
    const c = await receive('C1', 300); await endorse(c); await giveBack(c, 15, 'SUPPLIER');
    await agree('CUSTOMER', cust, 20, 'رسم المورد لا يمس العميل');
    rows = await agree('SUPPLIER', sup, -15, 'رسم 15 على المورد');
    fees = rows.filter((x) => (x.typeLabel ?? x.type_label) === 'رسم ارتجاع شيك');
    assert.equal(fees.length, 1); assert.equal(Number(fees[0].debit), 15);
    // رسم الشركة وعمولة التحصيل لا يمسّان أي طرف.
    const d = await receive('D1', 100); await endorse(d); await giveBack(d, 9, 'COMPANY');
    const e = await receive('E1', 200);
    assert.equal((await call('POST', `/api/checks/${e}/deposit`, { bankCashboxId: bank })).statusCode, 200);
    const cl = await call('POST', `/api/checks/${e}/clear`, { collectionFee: { amount: 7, reason: 'عمولة' } }); assert.equal(cl.statusCode, 200, cl.body);
    await agree('CUSTOMER', cust, -180, 'رسم الشركة والعمولة لا يمسّان العميل');
    await agree('SUPPLIER', sup, -15, 'رسم الشركة لا يمسّ المورد');
    // سجل الأطراف: الإيداع والارتجاع حركتان وقعتا فعلاً، والفلتر يطابق الشارة.
    for (const [side, party] of [['customers', cust], ['suppliers', sup]]) {
      const log = async (extra = '') => (await call('GET', `/api/party-logs/${side}?partyId=${party}&pageSize=100${extra}`)).json().rows as Array<{ activityType: string; status: string }>;
      const cheques = (await log()).filter((x) => ['CHECK_DEPOSITED', 'CHECK_RETURNED', 'CHECK_ENDORSED'].includes(x.activityType));
      assert.ok(cheques.some((x) => x.activityType === 'CHECK_RETURNED'), side);
      assert.deepEqual([...new Set(cheques.map((x) => x.status))], ['CONFIRMED'], side);
      assert.equal((await log('&status=CONFIRMED')).filter((x) => ['CHECK_DEPOSITED', 'CHECK_RETURNED', 'CHECK_ENDORSED'].includes(x.activityType)).length, cheques.length);
      assert.equal((await log('&status=CANCELLED')).length + (await log('&status=PENDING')).length, 0);
    }
    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
