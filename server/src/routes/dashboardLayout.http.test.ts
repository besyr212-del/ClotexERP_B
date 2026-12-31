import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

/** تخطيط لوحة التحكم الشخصي (ترتيب/إخفاء) وحجب بيانات المؤشرات عن غير المخوّل من الخادم. */
test('dashboard layout + summary masking', { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' }, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'qa_' + randomUUID().replaceAll('-', '');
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
    const co = randomUUID(), adm = randomUUID(), lim = randomUUID(), fin = randomUUID(), u2 = randomUUID(), hrAtt = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active) VALUES ($1,'A','فرع',true)", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,perm_mode) VALUES ($1,$5,'adm','x','admin',true,'ROLE'),($2,$5,'lim','x','viewer',true,'CUSTOM'),($3,$5,'fin','x','viewer',true,'CUSTOM'),($4,$5,'u2','x','accountant',true,'ROLE'),($6,$5,'hratt','x','viewer',true,'CUSTOM')", [adm, lim, fin, u2, co, hrAtt]);
    for (const [u, codes] of [[lim, ['p:customers.view']], [fin, ['p:customers.view', 'p:treasury.vouchers.view', 'p:dashboard.cash_totals.view', 'p:inventory.reservations.view']], [hrAtt, ['p:hr.attendance.view']]] as Array<[string, string[]]>)
      for (const c of codes) await q('INSERT INTO user_permission_grants(user_id,company_id,permission_code) VALUES ($1,$2,$3)', [u, co, c]);
    const cust = randomUUID();
    await q("INSERT INTO customers(id,company_id,code,name) VALUES ($1,$2,'C1','عميل')", [cust, co]);
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const { buildApp } = await import('../app.js');
    const app = await buildApp();
    const tok = (sub: string, role: string) => signAuthToken({ sub, companyId: co, username: 'u', role, permissions: [], isPlatformAdmin: false } as never);
    const call = (t: string, method: 'GET' | 'PUT' | 'POST', path: string, payload?: unknown) => app.inject({ method, url: path, headers: { authorization: `Bearer ${t}` }, payload: payload as never });
    const A = tok(adm, 'admin'), L = tok(lim, 'viewer'), F = tok(fin, 'viewer'), B = tok(u2, 'accountant'), H = tok(hrAtt, 'viewer');

    // تخطيط: غير مخصّص ← حفظ ← ترتيب محفوظ ← عزل ← رفض معرّف مجهول/مكرر ← استعادة
    assert.deepEqual((await call(A, 'GET', '/api/dashboard-layout')).json().data.widgets, []);
    assert.equal((await call(A, 'GET', '/api/dashboard-layout')).json().data.customized, false);
    const w = [{ id: 'panel.cashboxes', visible: true }, { id: 'card.customers', visible: false }, { id: 'op.transfers', visible: true }];
    assert.equal((await call(A, 'PUT', '/api/dashboard-layout', { widgets: w })).statusCode, 200);
    const got = (await call(A, 'GET', '/api/dashboard-layout')).json().data;
    assert.deepEqual(got.widgets, w); assert.equal(got.customized, true);
    assert.equal((await call(B, 'GET', '/api/dashboard-layout')).json().data.customized, false, 'عزل المستخدمين');
    assert.equal((await call(A, 'PUT', '/api/dashboard-layout', { widgets: [{ id: 'card.nope', visible: true }] })).statusCode, 400);
    assert.equal((await call(A, 'PUT', '/api/dashboard-layout', { widgets: [{ id: 'card.customers', visible: true }, { id: 'card.customers', visible: false }] })).statusCode, 400, 'مكرر');
    assert.equal((await call(L, 'PUT', '/api/dashboard-layout', { widgets: [{ id: 'card.customers', visible: true }] })).statusCode, 200, 'المقيَّد يدير تخطيطه');
    assert.deepEqual((await call(A, 'GET', '/api/dashboard-layout')).json().data.widgets, w, 'الفشل/الغير لا يمس المحفوظ');
    assert.equal((await call(A, 'POST', '/api/dashboard-layout/reset', {})).statusCode, 200);
    assert.equal((await call(A, 'GET', '/api/dashboard-layout')).json().data.customized, false);

    // ملخص اللوحة: الحقول تُحجب من الخادم عمّن لا يملك وحدتها، مهما كان التخطيط
    const sum = async (t: string) => (await call(t, 'GET', '/api/reports/dashboard-summary')).json().data as Record<string, unknown>;
    const sa = await sum(A), sl = await sum(L), sf = await sum(F);
    for (const k of ['customers_count', 'receipt_by_currency', 'total_cash_by_currency', 'reservations_active_count', 'reservations_overdue_count', 'draft_sales_count', 'fabric_rolls_count']) assert.ok(k in sa, 'المدير يرى ' + k);
    assert.ok('customers_count' in sl, 'المقيَّد يرى ما مُنح');
    for (const k of ['receipt_by_currency', 'payment_by_currency', 'total_cash_by_currency', 'vouchers_count', 'reservations_active_count', 'reservations_overdue_count', 'draft_sales_count', 'fabric_rolls_count', 'suppliers_count']) assert.ok(!(k in sl), 'محجوب عن المقيَّد: ' + k);
    assert.ok('receipt_by_currency' in sf && 'reservations_active_count' in sf, 'يرى ما مُنح من مالية وحجوزات');
    // C-032: المجاميع الثلاثة بصلاحية واحدة مستقلة عن وحدة الصناديق
    assert.ok('total_cash_by_currency' in sf && !('cashboxes_count' in sf) && !('draft_sales_count' in sf), 'ولا يرى ما لم يُمنح');
    // الموارد البشرية: تُحجب عن غير المخوَّل، ويرى حساب الحضور حقول الحضور والموظفين فقط (لا الرواتب)
    const sh = await sum(H);
    for (const k of ['hr_active_employees_count', 'hr_present_today_count', 'hr_late_today_count', 'payroll_employees_count']) assert.ok(k in sa, 'المدير يرى ' + k);
    for (const k of ['hr_active_employees_count', 'hr_present_today_count', 'hr_late_today_count', 'payroll_employees_count', 'payroll_runs_count']) { assert.ok(!(k in sl), 'محجوب عن المقيَّد: ' + k); assert.ok(!(k in sf), 'محجوب عن المالية: ' + k); }
    for (const k of ['hr_active_employees_count', 'hr_present_today_count', 'hr_late_today_count']) assert.ok(k in sh, 'حساب الحضور يرى ' + k);
    assert.ok(!('payroll_runs_count' in sh) && !('payroll_employees_count' in sh) && !('customers_count' in sh) && !('total_cash_by_currency' in sh), 'ولا يرى الرواتب ولا غير الحضور');
    // الحضور: «غير مستورد» (null) ≠ «صفر حاضر»؛ التاريخ بمنطقة الفرع؛ سجل واحد لكل موظف/يوم من أي مصدر؛ الموظف غير النشط لا يُحتسب
    assert.equal(sh.hr_present_today_count, null, 'لا سجلات اليوم ← غير مستورد لا صفر');
    assert.equal(sh.hr_attendance_recorded_today, 0);
    const { todayYmdInZone } = await import('../utils/businessDate.js');
    await q("UPDATE companies SET timezone='Pacific/Kiritimati' WHERE id=$1", [co]);
    const localDay = todayYmdInZone('Pacific/Kiritimati'), otherDay = todayYmdInZone('Pacific/Pago_Pago');
    assert.notEqual(localDay, otherDay);
    const e1 = randomUUID(), e2 = randomUUID(), e3 = randomUUID();
    await q("INSERT INTO payroll_employees(id,company_id,employee_code,full_name,is_active,status) VALUES ($1,$4,'E1','موظف1',true,'ACTIVE'),($2,$4,'E2','موظف2',true,'ACTIVE'),($3,$4,'E3','موظف3',true,'TERMINATED')", [e1, e2, e3, co]);
    await q("INSERT INTO attendance_daily_records(company_id,employee_id,attendance_date,check_in_time,late_minutes,source) VALUES ($1,$2,$5,'08:00',15,'IMPORTED'),($1,$3,$5,'08:00',0,'MANUAL'),($1,$4,$5,'08:00',30,'IMPORTED'),($1,$2,$6,'08:00',0,'IMPORTED')", [co, e1, e2, e3, localDay, otherDay]);
    const sh2 = await sum(H);
    assert.equal(sh2.hr_attendance_date, localDay);
    assert.equal(sh2.hr_present_today_count, 2, 'بصمة + يدوي، دون الموظف غير النشط ودون يوم منطقة أخرى');
    assert.equal(sh2.hr_late_today_count, 1);
    assert.equal(sh2.hr_active_employees_count, 2);
    assert.ok(!('hr_present_today_count' in await sum(F)) && !('hr_attendance_date' in await sum(L)), 'لا تصل لغير المخوَّل');
    const raw = JSON.stringify(await sum(H)); assert.ok(!/payroll|salary|base_salary/.test(raw), 'لا بيانات رواتب لحساب الحضور');
    assert.equal((await app.inject({ method: 'GET', url: '/api/dashboard-layout' })).statusCode, 401);
  } finally {
    setPoolOverrideForTests(null as never);
    await db.query('ROLLBACK').catch(() => undefined);
    await db.end();
  }
});
