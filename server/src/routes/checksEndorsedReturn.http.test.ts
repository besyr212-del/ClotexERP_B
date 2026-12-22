import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

test('endorsed cheque returned: customer and supplier dues restored once, 1104 net zero, both statements show it', {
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
    const glNet = async (key: string, party: string) => Number((await q(`SELECT COALESCE(SUM(jl.debit-jl.credit),0) AS n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key = ANY(string_to_array($2, ',')) AND jl.party_id=$3`, [co, key, party]))[0].n);
    const sysNet = async (key: string) => Number((await q(`SELECT COALESCE(SUM(jl.debit-jl.credit),0) AS n FROM journal_lines jl JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.system_key=$2`, [co, key]))[0].n);
    const stClose = async (url: string) => { const r = (await call('GET', url)).json().data.rows as Array<Record<string, any>>; return r.length ? Number(r[r.length - 1].balance) : 0; };
    // سند قبض بشيك 1000 من العميل
    const v = await call('POST', '/api/vouchers', { voucherType: 'RECEIPT', partyType: 'CUSTOMER', partyId: cust, partyName: 'عميل الشيكات', amount: 1000, currencyCode: 'USD', paymentMethod: 'OTHER',
      lines: [{ paymentMethod: 'CHECK', amount: 1000, checkDetails: { checkNo: 'E1', bankName: 'بنك س', dueDate: '2027-01-15' } }] });
    assert.equal(v.statusCode, 201, v.body);
    assert.equal((await call('PATCH', `/api/vouchers/${v.json().data.id}/confirm`, {})).statusCode, 200);
    const chk = (await q('SELECT id FROM checks WHERE company_id=$1 AND check_no=$2', [co, 'E1']))[0].id as string;
    assert.equal(await glNet('GL_AR,GL_CUSTOMER_ADVANCES', cust), -1000, 'العميل خُصم فوراً');
    // تظهير الشيك لمورد بسند دفع
    const checksBox = (await q("SELECT id FROM cashboxes WHERE company_id=$1 AND account_kind='CHECKS'", [co]))[0].id as string;
    const pv = await call('POST', '/api/vouchers', { voucherType: 'PAYMENT', partyType: 'SUPPLIER', partyId: sup, partyName: 'مورد الأقمشة', amount: 1000, currencyCode: 'USD', paymentMethod: 'OTHER',
      lines: [{ cashboxId: checksBox, paymentMethod: 'CHECK', amount: 1000, checkId: chk }] });
    assert.equal(pv.statusCode, 201, pv.body);
    const pc = await call('PATCH', `/api/vouchers/${pv.json().data.id}/confirm`, {}); assert.equal(pc.statusCode, 200, pc.body);
    assert.equal((await q('SELECT status FROM checks WHERE id=$1', [chk]))[0].status, 'PAID_OUT');
    assert.equal(await sysNet('GL_CHECKS_ENDORSED'), -1000, 'شيكات مظهّرة: دائن 1000 (مقابل 1104 المدين)');
    assert.equal(await sysNet('GL_CHECKS_RECEIVABLE'), 1000, '1104 ما زال يحمل الشيك حتى تحصيله لدى المورد');
    const apAfterEndorse = await glNet('GL_AP', sup);
    assert.equal(apAfterEndorse, 1000, 'ذمة المورد انخفضت بالتظهير (مدين 1000 على AP)');
    const supBefore = await stClose(`/api/suppliers/${sup}/statement`);
    // ارتجاع الشيك المظهّر
    const r = await call('POST', `/api/checks/${chk}/return`, { note: 'ارتد بعد التظهير' }); assert.equal(r.statusCode, 200, r.body);
    assert.equal((await q('SELECT status, needs_review FROM checks WHERE id=$1', [chk]))[0].needs_review, false);
    assert.equal(await glNet('GL_AR,GL_CUSTOMER_ADVANCES', cust), 0, 'عادت ذمة العميل');
    assert.equal(await glNet('GL_AP', sup), 0, 'عادت ذمة المورد');
    assert.equal(await sysNet('GL_CHECKS_RECEIVABLE'), 0, '1104 صفر بلا ازدواج');
    assert.equal(await sysNet('GL_CHECKS_ENDORSED'), 0, 'شيكات مظهّرة صفر بعد الارتجاع');
    const tb = (await q('SELECT COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) c FROM journal_lines WHERE company_id=$1', [co]))[0];
    assert.equal(Number(tb.d), Number(tb.c), 'ميزان متوازن');
    const r2 = await call('POST', `/api/checks/${chk}/return`, {}); assert.notEqual(r2.statusCode, 200, 'لا ارتجاع ثانٍ');
    assert.equal((await q("SELECT count(*)::int n FROM journal_entries WHERE company_id=$1 AND source_type='CHECK_RETURN' AND source_id=$2", [co, chk]))[0].n, 1);
    const custRows = (await call('GET', `/api/customers/${cust}/statement`)).json().data.rows as Array<Record<string, any>>;
    assert.ok(custRows.some((x) => x.type === 'CHECK_RETURN'), 'صف شيك مرتجع بكشف العميل');
    const supRows = (await call('GET', `/api/suppliers/${sup}/statement`)).json().data.rows as Array<Record<string, any>>;
    assert.ok(supRows.some((x) => x.type === 'SUPPLIER_JOURNAL' && x.source_type !== 'VOUCHER' || String(x.typeLabel ?? x.type_label).includes('مرتجع')), 'صف إعادة الذمة بكشف المورد');
    const pvRow = supRows.find((x) => x.type === 'PAYMENT_VOUCHER');
    assert.ok(pvRow?.cheques?.length === 1 && pvRow.cheques[0].checkNo === 'E1' && pvRow.cheques[0].customerName !== undefined, 'تفاصيل الشيك بصف سند الدفع للمورد');
    assert.notEqual(supBefore, await stClose(`/api/suppliers/${sup}/statement`), 'كشف المورد تغيّر');
    const tl = (await call('GET', `/api/checks/${chk}/timeline`)).json().data;
    const kinds = tl.events.map((e: any) => e.kind);
    for (const k of ['RECEIPT', 'ENDORSE', 'STATUS', 'GL']) assert.ok(kinds.includes(k), 'الخط الزمني يحوي ' + k);
    const sm = (await call('GET', '/api/checks/summary')).json().data;
    assert.deepEqual(sm.byStatus.map((x: any) => [x.status, x.count, x.total]), [['RETURNED', 1, 1000]]);
    assert.deepEqual(sm.uncollected, []);
    const listed = (await call('GET', '/api/checks')).json().rows[0];
    assert.equal(listed.endorsed_to_name, 'مورد الأقمشة');
    await app.close(); setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK');
  } finally { await db.end(); }
});
