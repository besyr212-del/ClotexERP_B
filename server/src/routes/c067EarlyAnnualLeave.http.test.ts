import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';

test('C-067: السنوية قبل تاريخ إتاحتها مرفوضة، إلا لمن يملك الاعتماد وبسبب مسجَّل', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  try {
    const { q } = hr;
    const eg = await hr.branch('EG', 'مصر', 'EGP');
    const e = await eg.employee({ hireDate: '2026-12-01' });
    const clerk = await eg.as('clerk', 'custom', ['attendance.manage']);
    const boss = await eg.as('boss', 'custom', ['attendance.manage', 'attendance.approve']);
    const day = { employeeId: e.id, date: '2027-01-03', statusCode: 'ANNUAL', approvedBy: 'المدير', approvedOn: '2026-12-20' };
    const range = { ...day, date: undefined, from: '2027-02-27', to: '2027-03-02' };
    const count = async () => (await q('SELECT count(*)::int n FROM attendance_daily_records WHERE employee_id=$1', [e.id]))[0].n;

    assert.match(await clerk.refused('PUT', '/api/attendance/status', day), /متاحة من 2027-03-01/);
    await clerk.refused('PUT', '/api/attendance/status', { ...day, earlyLeaveReason: 'سبب بلا صلاحية' });
    await clerk.refused('PUT', '/api/attendance/status-range', range);
    const noReason = await boss.raw('PUT', '/api/attendance/status', day);
    assert.equal(noReason.statusCode, 400);
    assert.equal(noReason.json().code, 'EARLY_LEAVE_REASON_REQUIRED');
    await boss.refused('PUT', '/api/attendance/status', { ...day, reason: 'سفر', earlyLeaveReason: ' ' });
    await boss.refused('PUT', '/api/attendance/status-range', range);
    assert.equal(await count(), 0, 'الرفض بلا أي أثر، والفترة كلها أو لا شيء');

    await boss.call('PUT', '/api/attendance/status', { ...day, earlyLeaveReason: 'ظرف عائلي' });
    await boss.call('PUT', '/api/attendance/status-range', { ...range, earlyLeaveReason: 'ظرف ثان' });
    const log = await q("SELECT a.action, a.details->'earlyLeave' e, u.username u FROM audit_logs a JOIN users u ON u.id=a.user_id WHERE a.company_id=$1 AND a.action LIKE 'ATTENDANCE_STATUS%' ORDER BY a.action", [eg.co]);
    assert.deepEqual(log, [
      { action: 'ATTENDANCE_STATUS_RANGE_SET', e: { usableFrom: '2027-03-01', reason: 'ظرف ثان', allowedBy: 'boss' }, u: 'boss' },
      { action: 'ATTENDANCE_STATUS_SET', e: { usableFrom: '2027-03-01', reason: 'ظرف عائلي', allowedBy: 'boss' }, u: 'boss' },
    ]);
    // من تاريخ الإتاحة: بلا سبب. والعارضة والمرضية كما كانتا.
    await clerk.call('PUT', '/api/attendance/status', { ...day, date: '2027-03-03' });
    await clerk.call('PUT', '/api/attendance/status', { employeeId: e.id, date: '2027-01-04', statusCode: 'CASUAL' });
    await clerk.call('PUT', '/api/attendance/status', { employeeId: e.id, date: '2027-01-05', statusCode: 'SICK' });
  } finally {
    await hr.close();
  }
});
