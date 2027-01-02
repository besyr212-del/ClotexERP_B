import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';
import { todayYmd } from '../utils/businessDate.js';

const HOME = '/api/dashboard-layout/hr';
const add = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

test('C-109: لوحة الموارد: الحضور مجموعه كامل، وكل قسم لصاحبه، وبلا مبالغ رواتب', { skip: LOCAL_TESTS_OFF }, async () => {
  const hr = await openHrBranches();
  try {
    const { q } = hr;
    const today = todayYmd(), lastDay = add(`${today.slice(0, 7)}-01`, -1), first = `${lastDay.slice(0, 7)}-01`;
    const year = Number(lastDay.slice(0, 4)), month = Number(lastDay.slice(5, 7)), period = lastDay.slice(0, 7);
    const eg = await hr.branch('EG', 'مصر', 'EGP');
    const weekday = new Date(today).getUTCDay();
    await q('INSERT INTO hr_settings(company_id,default_weekly_rest_day) VALUES ($1,$2) ON CONFLICT (company_id) DO UPDATE SET default_weekly_rest_day=$2', [eg.co, (weekday + 3) % 7]);

    // حضور اليوم: كل حالة بموظف
    const people: Record<string, string> = {};
    const day = async (name: string, cols: Record<string, unknown> | null, department = 'قص', restDay?: number) => {
      const e = await eg.employee({ fullName: name, hireDate: today, baseSalary: 54321 });
      people[name] = e.id;
      await q('UPDATE payroll_employees SET department=$2, weekly_rest_day=$3 WHERE id=$1', [e.id, department, restDay ?? null]);
      if (cols) {
        const k = Object.keys(cols);
        await q(`INSERT INTO attendance_daily_records(company_id,employee_id,attendance_date${k.map((x) => `,${x}`).join('')}) VALUES ($1,$2,$3${k.map((_, i) => `,$${i + 4}`).join('')})`, [eg.co, e.id, today, ...Object.values(cols)]);
      }
    };
    await day('بصمة', { check_in_time: '09:00', check_out_time: '17:00' });
    await day('بصمة يوم عطلة', { check_in_time: '09:00', check_out_time: '17:00', status_code: 'OFFICIAL_HOLIDAY' });
    await day('مأمورية', { status_code: 'MISSION' });
    await day('حظر', { status_code: 'BAN' });
    await day('راحة بلا سجل', null, 'قص', weekday);
    await day('عطلة', { status_code: 'OFFICIAL_HOLIDAY' });
    await day('غايب', { status_code: 'UNAUTH_ABSENCE' }, 'تغليف');
    await day('مجاز', { status_code: 'SICK' }, 'تغليف');
    await day('بلا سجل', null, '');

    const h = await eg.admin.call('GET', HOME);
    const { present, absent, onLeave, rest, notRecorded, activeEmployees } = h.attendance;
    assert.deepEqual({ present, absent, onLeave, rest, notRecorded, activeEmployees }, { present: 3, absent: 1, onLeave: 1, rest: 3, notRecorded: 1, activeEmployees: 9 });
    assert.deepEqual(h.attendance.absentEmployees.map((x: any) => x.fullName), ['غايب']);
    assert.deepEqual(h.attendance.notRecordedEmployees.map((x: any) => x.fullName), ['بلا سجل']);
    assert.deepEqual(h.attendance.departments.find((d: any) => d.name === 'تغليف'), { name: 'تغليف', present: 0, absent: 1, onLeave: 1, rest: 0, notRecorded: 0 });
    assert.equal(h.attendance.departments.reduce((n: number, d: any) => n + d.present + d.absent + d.onLeave + d.rest + d.notRecorded, 0), 9);
    // الحقول القديمة كما كانت
    const old = await eg.admin.call('GET', `/api/attendance/alerts?date=${today}`);
    assert.equal(old.notRecorded.length, 1);
    assert.equal(h.pending.total, 0);
    assert.equal(h.payrollMonth.state, 'NOT_STARTED');
    assert.equal(h.payday, null, 'لم يُضبط يوم القبض');

    // موظف قديم اكتمل شهره الماضي، وآخر ينقصه يوم
    const full = await eg.employee({ fullName: 'كامل', hireDate: '2020-01-01', baseSalary: 54321 });
    const gap = await eg.employee({ fullName: 'ناقص', hireDate: '2020-01-01', baseSalary: 54321 });
    await q(`INSERT INTO attendance_daily_records(company_id,employee_id,attendance_date,check_in_time,check_out_time)
             SELECT $1, e, d::date, '09:00', '17:00' FROM unnest($2::uuid[]) e, generate_series($3::date,$4::date,'1 day') d WHERE extract(dow FROM d) <> $5`, [eg.co, [full.id, gap.id], first, lastDay, (weekday + 3) % 7]);
    await q("DELETE FROM attendance_daily_records WHERE employee_id=$1 AND attendance_date = (SELECT min(attendance_date) FROM attendance_daily_records WHERE employee_id=$1)", [gap.id]);
    await q("INSERT INTO payroll_employee_advances(company_id,employee_id,advance_no,advance_date,amount,currency_code,status,created_at) VALUES ($1,$2,'A1',$3,777,'EGP','REQUESTED',now()-interval '90 days')", [eg.co, full.id, today]);
    await q("INSERT INTO hr_leave_requests(company_id,employee_id,leave_type,date_from,date_to) VALUES ($1,$2,'SICK',$3,$3)", [eg.co, full.id, add(today, 9)]);
    await q("INSERT INTO hr_leave_requests(company_id,employee_id,leave_type,date_from,date_to,status) VALUES ($1,$2,'ANNUAL',$3,$4,'APPROVED'),($1,$2,'ANNUAL',$5,$5,'APPROVED')", [eg.co, full.id, add(today, 2), add(today, 3), add(today, 20)]);
    const run = await eg.admin.call('POST', '/api/payroll/runs', { periodMonth: month, periodYear: year, lines: [{ employeeId: full.id, baseSalary: 54321, allowances: 0, deductions: 0 }] });
    const w = await eg.admin.call('GET', HOME);
    assert.deepEqual(w.pending.byKind, { LEAVE_REQUEST: 1, ADVANCE: 1, TIMESHEETS: 1, PAYROLL_RUN: 1 });
    assert.equal(w.pending.total, 4);
    assert.equal(w.pending.items[0].kind, 'ADVANCE', 'الأقدم أولاً');
    assert.deepEqual(w.leavesThisWeek.map((l: any) => [l.from, l.to]), [[add(today, 2), add(today, 3)]]);
    assert.deepEqual(w.payrollMonth, { period, state: 'AWAITING_REVIEW', paidEmployees: 0, employees: 2 });
    assert.ok(!JSON.stringify(w).includes('54321'), 'لا مبلغ راتب في الرد');

    await eg.admin.call('POST', `/api/payroll/runs/${run.id}/review`, {});
    assert.equal((await eg.admin.call('GET', HOME)).payrollMonth.state, 'AWAITING_APPROVAL');
    assert.ok(!(await eg.admin.call('GET', HOME)).pending.byKind.PAYROLL_RUN);
    await q("UPDATE payroll_runs SET status='CONFIRMED' WHERE id=$1", [run.id]);
    assert.equal((await eg.admin.call('GET', HOME)).payrollMonth.state, 'AWAITING_PAYMENT');
    await q("UPDATE payroll_runs SET status='PAID' WHERE id=$1", [run.id]);
    assert.deepEqual((await eg.admin.call('GET', HOME)).payrollMonth, { period, state: 'PARTIALLY_PAID', paidEmployees: 1, employees: 2 });

    // يوم القبض ضمن الأسبوع
    let pay = add(today, 1);
    while (Number(pay.slice(8)) > 28) pay = add(pay, 1);
    await q('UPDATE hr_settings SET payday_day=$2 WHERE company_id=$1', [eg.co, Number(pay.slice(8))]);
    const payday = (await eg.admin.call('GET', HOME)).payday;
    assert.equal(payday.dueDate, pay);
    assert.equal(payday.period, add(`${pay.slice(0, 7)}-01`, -1).slice(0, 7));

    // الصلاحيات: كل قسم غائب عمّن لا يملكه
    const clerk = await (await eg.as('clerk', 'custom', ['attendance.manage'])).call('GET', HOME);
    assert.ok(clerk.attendance && !('payrollMonth' in clerk) && !('payday' in clerk));
    assert.equal(clerk.pending.total, 0);
    assert.ok(!JSON.stringify(clerk).includes('777'));
    const pays = await (await eg.as('pays', 'custom', ['payroll.view'])).call('GET', HOME);
    assert.ok(pays.payrollMonth && !('attendance' in pays) && !('leavesThisWeek' in pays));
    await (await eg.as('none', 'custom', ['sales.view'])).refused('GET', HOME, undefined, 403);

    // شهر تجريبي: بلا مراجعة مسير ولا موعد قبض
    await q("UPDATE payroll_runs SET status='DRAFT', reviewed_at=NULL WHERE id=$1", [run.id]);
    await q('UPDATE hr_settings SET trial_from=$2::date, trial_to=$3::date WHERE company_id=$1', [eg.co, first, add(first, 62)]);
    const t = await eg.admin.call('GET', HOME);
    assert.deepEqual(t.payrollMonth, { period, state: 'TRIAL' });
    assert.equal(t.payday.trial, true);
    assert.ok(!('dueDate' in t.payday));
    assert.ok(!t.pending.byKind.PAYROLL_RUN);
    assert.equal(t.pending.trialMonth, true);

    // فرع آخر وفرع غير مصري
    const other = await (await hr.branch('EG2', 'مصر ٢', 'EGP')).admin.call('GET', HOME);
    assert.equal(other.attendance.activeEmployees, 0);
    assert.equal(other.pending.total, 0);
    assert.deepEqual(await (await hr.branch('TR', 'تركيا', 'TRY')).admin.call('GET', HOME), { enabled: false });
  } finally {
    await hr.close();
  }
});
