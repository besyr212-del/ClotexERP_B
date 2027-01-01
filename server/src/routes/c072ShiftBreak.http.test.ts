import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';

test('C-072: استراحة الوردية بين 0 و480، تظهر في القائمة، ولا تغيّر الساعات والإضافي', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  try {
    const eg = await hr.branch('EG', 'مصر', 'EGP'), sy = await hr.branch('SY', 'سوريا', 'USD');
    const { admin } = eg;
    const shift = { code: 'D', name: 'صباحية', startTime: '08:00', endTime: '17:00' };
    for (const breakMinutes of [-1, 481, 1.5]) assert.match(await admin.refused('POST', '/api/attendance/shift-types', { ...shift, breakMinutes }), /الاستراحة/);
    const s = await admin.call('POST', '/api/attendance/shift-types', { ...shift, breakMinutes: 60 });
    assert.equal(s.break_minutes, 60);
    assert.equal((await admin.call('POST', '/api/attendance/shift-types', { ...shift, code: 'N' })).break_minutes, 0, 'بلا استراحة كما كان');
    await admin.call('POST', '/api/attendance/shift-types', { ...shift, code: 'M', breakMinutes: 480 });
    assert.deepEqual((await admin.call('GET', '/api/attendance/shift-types')).map((x: { break_minutes: number }) => x.break_minutes).sort((a: number, b: number) => a - b), [0, 60, 480]);
    assert.deepEqual(await sy.admin.call('GET', '/api/attendance/shift-types'), []);

    // نفس اليوم ونفس البصمة: الملخص واحد مهما كانت الاستراحة
    const e = await eg.employee({ hireDate: '2026-01-01', shiftTypeId: s.id });
    await hr.q("UPDATE payroll_employees SET fingerprint_code='9' WHERE id=$1", [e.id]);
    await admin.call('POST', '/api/attendance/import', { fileName: 'f', rows: [{ fingerprintCode: '9', attendanceDate: '2026-11-26', checkInTime: '08:20', checkOutTime: '19:00', totalHours: 10.67 }] });
    const both = async () => [
      await admin.call('GET', '/api/attendance/monthly-review?periodMonth=11&periodYear=2026'),
      await hr.q('SELECT total_hours, late_minutes, ot_day_hours, ot_night_hours FROM attendance_daily_records WHERE employee_id=$1', [e.id]),
    ];
    const withBreak = await both();
    await hr.q('UPDATE attendance_shift_types SET break_minutes=0 WHERE id=$1', [s.id]);
    assert.deepEqual(await both(), withBreak);
    // آخر خطوة: الخطأ يُفسد معاملة الاختبار
    await assert.rejects(hr.q('UPDATE attendance_shift_types SET break_minutes=481 WHERE id=$1', [s.id]), /break_minutes/);
  } finally {
    await hr.close();
  }
});
