import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';

test('C-068: أيام غير مسجلة تمنع الاعتماد بلا تأكيد وسبب، والتعديل يمسح المراجعة، وإعادة الفتح بسبب ومنع للمدفوع', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  try {
    const { q } = hr;
    const eg = await hr.branch('EG', 'مصر', 'EGP');
    const { admin } = eg;
    const e = await eg.employee({ hireDate: '2026-11-25' });
    await q('UPDATE payroll_employees SET weekly_rest_day=5 WHERE id=$1', [e.id]);
    const body = { employeeId: e.id, periodMonth: 11, periodYear: 2026 };
    const row = async () => (await admin.call('GET', '/api/attendance/monthly-review?periodMonth=11&periodYear=2026'))[0];
    const approve = (extra = {}) => admin.raw('POST', '/api/attendance/monthly-review/approve', { ...body, ...extra });
    // 25 إلى 30 بلا الجمعة 27
    assert.deepEqual((await row()).missingDates, ['2026-11-25', '2026-11-26', '2026-11-28', '2026-11-29', '2026-11-30']);

    const blocked = await approve();
    assert.equal(blocked.statusCode, 409); assert.equal(blocked.json().code, 'MISSING_DAYS'); assert.match(blocked.json().message, /عددها 5/);
    assert.equal((await approve({ confirmMissing: true })).statusCode, 409, 'تأكيد بلا سبب');
    assert.equal((await approve({ missingReason: 'سبب بلا تأكيد' })).statusCode, 409);
    assert.equal((await q('SELECT count(*)::int n FROM monthly_attendance_reviews'))[0].n, 0);

    // المراجعة تظهر باسم المراجع، وأي تعديل حضور يمسحها: حالة، أو سجل يدوي، أو استيراد بصمة
    await q("UPDATE payroll_employees SET fingerprint_code='9' WHERE id=$1", [e.id]);
    const review = async () => { await admin.call('POST', '/api/attendance/monthly-review/review', body); const r = await row(); assert.equal(r.status, 'DRAFT'); assert.equal(r.reviewedBy, 'adm_EG'); };
    const set = (date: string, statusCode: string) => admin.call('PUT', '/api/attendance/status', { employeeId: e.id, date, statusCode });
    await review(); await set('2026-11-25', 'SICK'); assert.equal((await row()).reviewedAt, null);
    await review(); await admin.call('POST', '/api/attendance/import', { fileName: 'f', rows: [{ fingerprintCode: '9', attendanceDate: '2026-11-26', checkInTime: '08:00', checkOutTime: '17:00', totalHours: 9 }] }); assert.equal((await row()).reviewedAt, null);
    const rec = (await q("SELECT id FROM attendance_daily_records WHERE attendance_date='2026-11-26'"))[0].id;
    await review(); await admin.call('PUT', `/api/attendance/${rec}`, { checkInTime: '08:30' }); assert.equal((await row()).reviewedAt, null);
    await review(); await admin.call('PUT', '/api/attendance/status', { employeeId: e.id, date: '2026-12-01', statusCode: 'SICK' }); assert.ok((await row()).reviewedAt, 'شهر آخر لا يمسحها');

    assert.equal((await approve({ confirmMissing: true, missingReason: 'عطل جهاز البصمة' })).statusCode, 201);
    const d = (await q("SELECT details d FROM audit_logs WHERE action='ATTENDANCE_MONTHLY_REVIEW_APPROVED'"))[0].d;
    assert.deepEqual([d.missingDays, d.missingDates, d.missingReason], [3, ['2026-11-28', '2026-11-29', '2026-11-30'], 'عطل جهاز البصمة']);

    // إعادة الفتح
    const clerk = await eg.as('clerk', 'custom', ['attendance.manage', 'attendance.review']);
    await clerk.refused('POST', '/api/attendance/monthly-review/reopen', { ...body, reason: 'تصحيح' }, 403);
    await admin.refused('POST', '/api/attendance/monthly-review/reopen', body);
    await admin.refused('PUT', '/api/attendance/status', { employeeId: e.id, date: '2026-11-28', statusCode: 'SICK' });
    await admin.call('POST', '/api/attendance/monthly-review/reopen', { ...body, reason: 'تصحيح' });
    const o = (await q("SELECT details d FROM audit_logs WHERE action='ATTENDANCE_MONTHLY_REVIEW_REOPENED'"))[0].d;
    assert.equal(o.reason, 'تصحيح'); assert.equal(o.previous.snapshot.employeeId, e.id); assert.ok(o.previous.approved_at);
    assert.deepEqual(await q('SELECT status s, snapshot n, reviewed_at r FROM monthly_attendance_reviews'), [{ s: 'DRAFT', n: null, r: null }]);
    for (const day of ['28', '29', '30']) await set(`2026-11-${day}`, 'SICK');
    assert.equal((await approve()).statusCode, 201, 'لا أيام ناقصة: بلا تأكيد');

    // دخل الشهر في مسير مؤكد أو مدفوع
    const run = await admin.call('POST', '/api/payroll/runs', { periodMonth: 11, periodYear: 2026, lines: [{ employeeId: e.id, baseSalary: 100 }] });
    await admin.call('PATCH', `/api/payroll/runs/${run.id}/confirm`, {});
    assert.match(await admin.refused('POST', '/api/attendance/monthly-review/reopen', { ...body, reason: 'تصحيح' }, 409), new RegExp(run.payroll_no));
    await admin.call('PATCH', `/api/payroll/runs/${run.id}/mark-paid`, { cashboxId: await eg.box('C', 'CASH') });
    await admin.refused('POST', '/api/attendance/monthly-review/reopen', { ...body, reason: 'تصحيح' }, 409);
    assert.ok((await row()).approvedAt);
  } finally {
    await hr.close();
  }
});

test('C-068: شهر لم ينتهِ يُعرض كذلك، واسم المراجع يظهر في المسيرات', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  try {
    const eg = await hr.branch('EG', 'مصر', 'EGP');
    const e = await eg.employee({ hireDate: '2026-01-01' });
    const now = new Date(), next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 15));
    const r = (await eg.admin.call('GET', `/api/attendance/monthly-review?periodMonth=${next.getUTCMonth() + 1}&periodYear=${next.getUTCFullYear()}`))[0];
    assert.equal(r.monthEnded, false);
    assert.equal((await eg.admin.call('GET', '/api/attendance/monthly-review?periodMonth=11&periodYear=2026'))[0].monthEnded, true);
    const run = await eg.admin.call('POST', '/api/payroll/runs', { periodMonth: 11, periodYear: 2026, lines: [{ employeeId: e.id, baseSalary: 100 }] });
    await eg.admin.call('POST', `/api/payroll/runs/${run.id}/review`, {});
    assert.equal((await eg.admin.call('GET', '/api/payroll/runs'))[0].reviewed_by, 'adm_EG');
  } finally {
    await hr.close();
  }
});
