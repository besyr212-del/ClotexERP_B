import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';

function sheetRow(code: number, dept: string, name: string, o: { carried?: number; entA?: number; entC?: number; monthly?: Record<number, [number, number]>; finA?: number | ''; finC?: number | ''; fin?: number | '' }): unknown[] {
  const carried = o.carried ?? 0, entA = o.entA ?? 0, entC = o.entC ?? 0;
  const r: unknown[] = [code, dept, name, carried, carried, entA, entC, entA + entC, carried + entA, entC, carried + entA + entC];
  let ua = 0, uc = 0;
  for (let m = 1; m <= 12; m++) { const [a, c] = o.monthly?.[m] ?? [0, 0]; r.push(a || '', c || ''); ua += a; uc += c; }
  r.push(o.finA ?? carried + entA - ua, o.finC ?? entC - uc, o.fin ?? carried + entA + entC - ua - uc);
  return r;
}

test('leave balances: preview/import/approve/no double count/weekly rest/rollback/permissions', { skip: process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS !== '1' }, async () => {
  const url = new URL(process.env.CLOTEX_MANUFACTURING_TEST_DATABASE_URL ?? '');
  assert.equal(url.port, '55483');
  const db = new pg.Client({ connectionString: url.href });
  await db.connect();
  const { setPoolOverrideForTests } = await import('../db/pool.js');
  try {
    await db.query('BEGIN');
    const schema = 'sp_' + randomUUID().replaceAll('-', '');
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET LOCAL search_path TO ${schema},public`);
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const file of (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort()) await db.query(await readFile(new URL(file, dir), 'utf8'));
    let sp = 0;
    const fakeClient = {
      query: (sql: string, params?: unknown[]) => { const t = String(sql).trim().toUpperCase(); if (t === 'BEGIN' || t.startsWith('BEGIN ')) return db.query(`SAVEPOINT s${++sp}`); if (t === 'COMMIT') return db.query(`RELEASE SAVEPOINT s${sp--}`); if (t === 'ROLLBACK') return db.query(`ROLLBACK TO SAVEPOINT s${sp}`).then(() => db.query(`RELEASE SAVEPOINT s${sp--}`)); return db.query(sql, params); },
      release: () => undefined, on: () => undefined,
    };
    setPoolOverrideForTests({ connect: async () => fakeClient, query: (sql: string, params?: unknown[]) => db.query(sql, params), on: () => undefined });
    const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
    const co = randomUUID(), u1 = randomUUID(), u2 = randomUUID();
    await q("INSERT INTO companies(id,code,name,is_active,default_currency_code) VALUES ($1,'A','فرع مصر',true,'EGP')", [co]);
    await q("INSERT INTO users(id,company_id,username,password_hash,role,is_active,full_name) VALUES ($1,$3,'a','x','admin',true,'مدير'),($2,$3,'b','x','user',true,'محدود')", [u1, u2, co]);
    const emp = async (code: string, name: string, dept: string) => (await q("INSERT INTO payroll_employees(company_id,employee_code,full_name,department,base_salary,currency_code,hire_date) VALUES ($1,$2,$3,$4,3000,'EGP','2020-01-01') RETURNING id", [co, code, name, dept]))[0].id as string;
    const A = await emp('EMP-128', 'محمد اسماعيل', 'الإنتاج'), B = await emp('EMP-129', 'علي حسن', 'الإنتاج');
    const { setCompanyActivationStatus } = await import('../services/activationService.js');
    await setCompanyActivationStatus(fakeClient as never, co, { planCode: 'T', activatedAt: new Date().toISOString(), keySuffix: 'T' } as never);
    const { signAuthToken } = await import('../middleware/auth.js');
    const t1 = signAuthToken({ sub: u1, companyId: co, username: 'a', role: 'admin', permissions: [], isPlatformAdmin: false });
    const t2 = signAuthToken({ sub: u2, companyId: co, username: 'b', role: 'user', permissions: ['payroll.view'], customPerms: true, matrix: ['p:hr.payroll.view'], isPlatformAdmin: false } as never);
    const { buildApp } = await import('../app.js'); const app = await buildApp();
    const call = async (method: 'GET' | 'POST' | 'PUT', u: string, body?: unknown, tok = t1) => { const r = await app.inject({ method, url: u, headers: { authorization: `Bearer ${tok}` }, payload: body as never }); return { status: r.statusCode, json: r.json() as any }; };
    const P = '/api/payroll/leave-ledger';

    // الراحة الأسبوعية: الجمعة لفرع مصر
    assert.equal((await call('PUT', `${P}/weekly-rest`, { defaultDay: 5 })).status, 200);

    const head = [['g'], ['h']];
    const aoa = [...head,
      sheetRow(128, 'الإنتاج', 'محمد اسماعيل', { carried: 10, entA: 21, monthly: { 1: [12, 0] } }),   // 31 - 12 = 19
      sheetRow(129, 'الإنتاج', 'علي حسن', { carried: 5, entA: 21, fin: 99 }),                          // فرق حسابي
      sheetRow(999, 'الإنتاج', 'غير موجود', { carried: 1, entA: 1 }),
    ];
    const pv = await call('POST', `${P}/preview`, { year: 2026, historyThrough: '2026-01-31', aoa });
    assert.equal(pv.status, 200, JSON.stringify(pv.json));
    assert.deepEqual(pv.json.data.summary, { total: 3, valid: 1, discrepancy: 1, conflict: 0, unmatched: 1 });
    assert.equal((await q('SELECT count(*)::int n FROM employee_leave_balances'))[0].n, 0, 'المعاينة لا تكتب');

    // تداخل: سجل إجازة قديم ≤ تاريخ التغطية لا يُحتسب مرتين
    await q("INSERT INTO attendance_daily_records(company_id,employee_id,attendance_date,status_code,day_type,source) VALUES ($1,$2,'2026-01-15','ANNUAL','WORK','MANUAL')", [co, A]);
    const pv2 = await call('POST', `${P}/preview`, { year: 2026, historyThrough: '2026-01-31', aoa });
    assert.ok(pv2.json.data.rows[0].warnings.some((w: string) => w.includes('إجازة مسجّل')), 'تحذير تداخل');

    const imp = await call('POST', `${P}/import`, { year: 2026, historyThrough: '2026-01-31', aoa, fileName: 't.xlsx' });
    assert.equal(imp.status, 201, JSON.stringify(imp.json));
    assert.equal(imp.json.data.imported, 1, 'صف الفرق الحسابي لا يُستورد دون قبول صريح');
    const again = await call('POST', `${P}/import`, { year: 2026, historyThrough: '2026-01-31', aoa });
    assert.equal(again.json.data.imported, 0, 'منع إعادة الاستيراد لنفس الموظف والسنة');

    // قبل الاعتماد: لا أثر على الحسبة
    let e = await call('GET', `${P}/employee/${A}?year=2026`);
    assert.equal(e.json.data.summary.imported, false);
    const batchId = imp.json.data.batchId;
    assert.equal((await call('POST', `${P}/batches/${batchId}/approve`, { approvalDate: '2026-12-18' }, t2)).status, 403);
    assert.equal((await call('POST', `${P}/batches/${batchId}/approve`, { approvalDate: '2026-12-18' })).status, 200);
    e = await call('GET', `${P}/employee/${A}?year=2026`);
    assert.equal(e.json.data.summary.totalEntitlement, 31);
    assert.equal(e.json.data.summary.usedAnnual, 12, 'سجل 15/1 القديم لا يُخصم ثانيةً');
    assert.equal(e.json.data.summary.remaining, 19);

    // إجازة جديدة يومان بعد تاريخ التغطية → 17 (عبر مسار الحضور الحقيقي)
    for (const d of ['2026-03-10', '2026-03-11']) {
      const r = await call('PUT', '/api/attendance/status', { employeeId: A, date: d, statusCode: 'ANNUAL', reason: 'اختبار', approvedBy: 'المدير', approvedOn: '2026-03-09' });
      assert.equal(r.status, 200, JSON.stringify(r.json));
    }
    // الجمعة 2026-03-13 راحة أسبوعية: لا تُحتسب إجازة
    const fri = await call('PUT', '/api/attendance/status', { employeeId: A, date: '2026-03-13', statusCode: 'ANNUAL', reason: 'اختبار', approvedBy: 'المدير', approvedOn: '2026-03-09' });
    assert.equal(fri.status, 400, 'الجمعة لا تُحتسب إجازة');
    e = await call('GET', `${P}/employee/${A}?year=2026`);
    assert.equal(e.json.data.summary.remaining, 17);
    assert.equal(e.json.data.newLeaves.length, 2);

    const { computeMonthDetail } = await import('../services/hr/hrReportService.js');
    const md = await computeMonthDetail(fakeClient as never, co, A, 2026, 3);
    assert.equal(md!.leaveBalance.remainingAfter, 17);
    assert.equal(md!.leaveBalance.usedBefore, 12);
    assert.equal(md!.leaveBalance.usedThisMonth, 2);

    // الجمعة بلا حضور ليست غياباً (تنبيهات اليوم)
    const { computeDailyAlerts } = await import('../services/hr/hrInsights.js');
    await q("INSERT INTO attendance_daily_records(company_id,employee_id,attendance_date,day_type,source) VALUES ($1,$2,'2026-03-13','WORK','IMPORTED')", [co, B]);
    const al = await computeDailyAlerts(co, '2026-03-13', fakeClient as never);
    assert.equal(al.absent.length, 0, 'الجمعة ليست غياباً');
    assert.equal(al.notRecorded.length, 0);
    await q("INSERT INTO attendance_daily_records(company_id,employee_id,attendance_date,day_type,source) VALUES ($1,$2,'2026-03-12','WORK','IMPORTED')", [co, B]);
    assert.equal((await computeDailyAlerts(co, '2026-03-12', fakeClient as never)).absent.length, 1, 'الخميس بلا حضور = غياب');
    // استثناء موظف: الجمعة عمل عادي له
    await call('PUT', `${P}/weekly-rest`, { employeeId: B, employeeDay: -1 });
    assert.equal((await computeDailyAlerts(co, '2026-03-13', fakeClient as never)).absent.length, 1);

    // الشاشة العامة + تعديل + سجل
    const list = await call('GET', '/api/payroll/leave-balances?year=2026');
    const lr = list.json.data.rows.find((r: { employeeId: string }) => r.employeeId === A);
    assert.equal(lr.importedBalance, true);
    assert.equal(lr.remainingDays, 17);
    assert.equal((await call('PUT', `${P}/employee/${A}/2026`, { carriedAnnual: 10, entitlementAnnual: 22, entitlementCasual: 0, reason: 'تصحيح' }, t2)).status, 403);
    const ed = await call('PUT', `${P}/employee/${A}/2026`, { carriedAnnual: 10, entitlementAnnual: 22, entitlementCasual: 0, reason: 'تصحيح' });
    assert.equal(ed.json.data.remaining, 18);
    const au = (await call('GET', `${P}/employee/${A}?year=2026`)).json.data.audit.map((x: any) => x.action);
    assert.ok(['IMPORT', 'APPROVE', 'EDIT'].every((a) => au.includes(a)));

    // التراجع عن الدفعة ثم إمكان إعادة الاستيراد
    assert.equal((await call('POST', `${P}/batches/${batchId}/rollback`, { reason: 'اختبار' }, t2)).status, 403);
    assert.equal((await call('POST', `${P}/batches/${batchId}/rollback`, { reason: 'اختبار' })).status, 200);
    assert.equal((await call('GET', `${P}/employee/${A}?year=2026`)).json.data.summary.imported, false);
    assert.equal((await q('SELECT count(*)::int n FROM attendance_daily_records WHERE employee_id=$1', [A]))[0].n, 3, 'التراجع لا يمسّ الحضور');
    assert.equal((await call('POST', `${P}/import`, { year: 2026, historyThrough: '2026-01-31', aoa })).json.data.imported, 1);
    // إجازة ممتدة: الجمعة تُستبعد تلقائياً دون رفض الطلب
    const rng = await call('PUT', '/api/attendance/status-range', { employeeId: A, from: '2026-04-06', to: '2026-04-12', statusCode: 'ANNUAL', reason: 'ممتدة', approvedBy: 'المدير', approvedOn: '2026-04-01' });
    assert.equal(rng.status, 200, JSON.stringify(rng.json));
    assert.equal(rng.json.data.applied, 6); assert.deepEqual(rng.json.data.skippedRest, ['2026-04-10']);
    // إضافة رصيد يدوي مع استخدام شهري
    const man = await call('POST', `${P}/employee/${B}/2026`, { carriedAnnual: 3, entitlementAnnual: 21, entitlementCasual: 0, monthlyUsed: { 1: { a: 2 }, 2: { a: 1 } }, historyThrough: '2026-02-28', reason: 'إدخال يدوي' });
    assert.equal(man.status, 201, JSON.stringify(man.json)); assert.equal(man.json.data.remaining, 21);
    assert.equal((await call('POST', `${P}/employee/${B}/2026`, { historyThrough: '2026-02-28', reason: 'تكرار' })).status, 409);
    assert.equal((await call('POST', `${P}/employee/${B}/2027`, { historyThrough: '2026-12-31', reason: 'x' }, t2)).status, 403);
    const lst = (await call('GET', '/api/payroll/leave-balances?year=2026')).json.data.rows;
    assert.equal(lst.find((r: { employeeId: string }) => r.employeeId === B).balanceStatus, 'APPROVED');
    assert.equal(lst.find((r: { employeeId: string }) => r.employeeId === A).balanceStatus, 'PENDING');
    // ترحيل للسنة الجديدة: معاينة ثم تعديل ثم دفعة معلّقة
    const cp = await call('POST', `${P}/carry-forward`, { fromYear: 2026, preview: true });
    assert.equal(cp.json.data.rows.length, 1); assert.equal(cp.json.data.rows[0].carriedAnnual, 21);
    assert.equal((await q('SELECT count(*)::int n FROM employee_leave_balances WHERE year=2027'))[0].n, 0, 'المعاينة لا تكتب');
    const cc = await call('POST', `${P}/carry-forward`, { fromYear: 2026, overrides: { [B]: { carriedAnnual: 5 } } });
    assert.equal(cc.status, 201); assert.equal(cc.json.data.rows, 1);
    const r27 = (await q("SELECT carried_annual::float c, status FROM employee_leave_balances WHERE year=2027"))[0];
    assert.deepEqual(r27, { c: 5, status: 'PENDING' });
    assert.equal((await call('POST', `${P}/batches/${cc.json.data.batchId}/approve`, { approvalDate: '2027-01-02' })).status, 200);
    // لا أثر على الرواتب
    assert.equal((await q('SELECT count(*)::int n FROM payroll_employees WHERE company_id=$1', [co]))[0].n, 2);
    await app.close(); setPoolOverrideForTests(null as never);
  } finally { await db.query('ROLLBACK').catch(() => undefined); await db.end(); }
});
