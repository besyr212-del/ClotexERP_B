import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches, type HrBranch } from '../scripts/testkit/hrBranch.js';
import { clockDiff, countedMinutes } from '../services/hr/shiftRules.js';
import { roundDown } from '../services/hr/payrollEngine.js';
import { excelParts, isBankPay } from '../services/hr/payrollTrial.js';

/** C-099 وC-100 وC-101 وC-105 وC-106: قواعد رواتب فرع مصر. بيانات وهمية. */
test('الحساب الصرف: عبور منتصف الليل، السماح، الإذن، التقريب، بنود الإكسل', () => {
  assert.equal(clockDiff('23:30', '23:34'), 4);
  assert.equal(clockDiff('23:30', '00:05'), 35);
  assert.equal(clockDiff('08:00', '07:50'), -10);
  const at = (late: number, permission = 0, earlyLeave = 0) => countedMinutes({ late, permission, earlyLeave }, 15);
  assert.deepEqual(at(15), { late: 0, permission: 0 });
  assert.deepEqual(at(16), { late: 16, permission: 0 }, 'ما زاد عن السماح يُخصم كله');
  assert.deepEqual(at(30, 30), { late: 0, permission: 30 }, 'الإذن غطى التأخير: دقيقة واحدة لا تُخصم مرتين');
  assert.deepEqual(at(30, 30, 30), { late: 30, permission: 30 }, 'الإذن للانصراف المبكر، والتأخير غيره');
  assert.equal(roundDown(7569.5, 5, 'EGP'), 7565);
  assert.equal(roundDown(7565, 5, 'EGP'), 7565);
  assert.equal(roundDown(7569.5, 5, 'USD'), 7569.5);
  assert.equal(roundDown(7569.5, null, 'EGP'), 7569.5);
  const x = excelParts({ 'عدد ساعات التأخير': 3, 'خصم التأخير': 40, 'قيمة الاضافى المستحق': 90, 'سلف': 100, 'قسط سلفة': 50, 'التأمينات': 20, 'عدد ايام الغياب': 1 });
  assert.deepEqual(x.parts, { late: 40, overtime: 90, advances: 150, insurance: 20 });
  // عناوين ملف المرتبات الحقيقي: عمود عدد وعمود قيمة، و«بدون اذن» غياب لا إذن
  const real = excelParts({ 'غياب بدون اذن': 2, 'قيمة الغياب بدون  باذن': 250, 'أجازة مرضية -زواج - حظر': 3, 'قيمة الاجازة المرضية': 90, 'أجازة بدون راتب': 1, 'قيمة الاجازة بدون راتب': 100, 'قيمة ساعات الاذن': 30, 'قيمة ساعات التاخير': 12 });
  assert.deepEqual(real.parts, { absence: 440, late: 42 });
  assert.ok(isBankPay('فيزا') && isBankPay('تحويل بنكى') && !isBankPay('نقدى'));
});

describe('قواعد رواتب مصر على الخادم', { skip: LOCAL_TESTS_OFF }, () => {
  let hr: HrBranch;
  before(async () => { hr = await openHrBranches(); });
  after(async () => { await hr?.close(); });

  type Branch = Awaited<ReturnType<HrBranch['branch']>>;
  const P = '/api/payroll', A = '/api/attendance';
  const rules = (br: Branch, over: Record<string, unknown> = {}) =>
    br.admin.call('PUT', `${P}/egypt/rules`, { effectiveFrom: '2026-11-01', lateEnabled: true, lateGraceMinutes: 15, roundingStep: 5, ...over });
  const shifts = async (br: Branch) => {
    await br.admin.call('POST', `${A}/shift-types/egypt-defaults`, {});
    return Object.fromEntries((await br.admin.call('GET', `${A}/shift-types`)).map((s: { code: string; id: string }) => [s.code, s.id])) as Record<string, string>;
  };
  const day = (fp: string, date: string, i: string | null, o: string | null) => ({ fingerprintCode: fp, nameInFile: 'وهمي', attendanceDate: date, checkInTime: i, checkOutTime: o, totalHours: i && o ? 8 : 0 });
  const importDays = (br: Branch, rows: unknown[]) => br.admin.call('POST', `${A}/import`, { fileName: 'x.xlsx', rows });
  const rec = async (emp: string, date: string) => (await hr.q('SELECT *, late_minutes::float8 AS late FROM attendance_daily_records WHERE employee_id=$1 AND attendance_date=$2', [emp, date]))[0];
  const detail = async (br: Branch, emp: string, year: number, month: number) => (await br.admin.call('GET', `${A}/monthly-detail?employeeId=${emp}&year=${year}&month=${month}`)).detail;
  const summary = (br: Branch, emp: string, year: number, month: number) => br.admin.call('GET', `${P}/employees/${emp}/payroll-summary?year=${year}&month=${month}`);
  const gl = async (co: string, code: string) => Math.round(Number((await hr.q(
    `SELECT COALESCE(SUM(jl.debit-jl.credit),0)::float8 AS n FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id AND je.status='POSTED' JOIN gl_accounts ga ON ga.id=jl.gl_account_id WHERE jl.company_id=$1 AND ga.code=$2`, [co, code]))[0].n) * 100) / 100;

  /** شهر كامل فيه كل البنود، بحساب يدوي: 8100 على 9 ساعات، أجر الساعة 30 واليوم 270. */
  const fullMonth = async (code: string, currency = 'EGP') => {
    const br = await hr.branch(code, `فرع ${code}`, currency);
    const egypt = currency === 'EGP';
    const ids = egypt ? await shifts(br) : {};
    const box = await br.box(`${code}-BOX`, 'CASH', currency);
    const emp = await br.employee({ hireDate: '2025-01-01', baseSalary: 8100, workdayHours: 9, fingerprintCode: 'F1', currencyCode: currency, shiftTypeId: ids['EG-ADM'] ?? null });
    if (egypt) {
      await rules(br);
      await br.admin.call('POST', `${P}/employees/${emp.id}/dated-amounts`, { kind: 'DAILY_TRANSPORT', effectiveFrom: '2026-11-01', amount: 20 });
    }
    await br.admin.call('POST', `${P}/employees/${emp.id}/advance`, { cashboxId: box, amount: 300, advanceDate: '2026-11-02', installmentCount: 3, installmentStartMonth: 11, installmentStartYear: 2026 });
    await br.admin.call('POST', `${P}/employees/${emp.id}/advance`, { cashboxId: box, amount: 50, advanceDate: '2026-11-03' });
    await importDays(br, [
      day('F1', '2026-11-01', '08:15', '16:30'), // 15 دقيقة: لا خصم
      day('F1', '2026-11-02', '08:16', '16:30'), // 16 دقيقة: 8
      day('F1', '2026-11-03', '07:35', '16:30'), // أبكر من دوامه: وردية الإدارة، بلا قرار
      day('F1', '2026-11-04', '15:40', '23:30'), // الوردية الثانية: بدها قرار
      day('F1', '2026-11-05', '08:00', '15:30'), // انصراف مبكر: لا يُخصم
      day('F1', '2026-11-06', '08:30', '16:30'), // تأخير 30 بإذن 30: 15
      day('F1', '2026-11-08', '08:00', '18:30'), // إضافي ساعتان: 90
      day('F1', '2026-11-09', '08:00', null), // بصمة واحدة
    ]);
    if (egypt) await br.admin.call('PUT', `${A}/${(await rec(emp.id, '2026-11-06')).id}`, { permissionMinutes: 30 });
    await br.admin.call('PUT', `${A}/${(await rec(emp.id, '2026-11-08')).id}`, { otDayHours: 2 });
    await br.admin.call('PUT', `${A}/status`, { employeeId: emp.id, date: '2026-11-07', statusCode: 'UNAUTH_ABSENCE' });
    return { br, emp, box, ids };
  };
  const decide = async (x: Awaited<ReturnType<typeof fullMonth>>) => {
    const d = await x.br.admin.call('GET', `${A}/decisions?year=2026&month=11`);
    assert.deepEqual(d.shifts.map((r: { date: string; suggested_shift: string }) => [r.date, r.suggested_shift]), [['2026-11-04', 'الوردية الثانية']]);
    assert.deepEqual(d.singlePunches.map((r: { date: string }) => r.date), ['2026-11-09']);
    await x.br.admin.call('PUT', `${A}/day-shift`, { recordIds: [d.shifts[0].id], shiftTypeId: d.shifts[0].suggested_shift_type_id });
    await x.br.admin.call('PUT', `${A}/single-punch`, { recordIds: [d.singlePunches[0].id], confirmed: true });
  };

  test('شهر كامل فيه كل البنود: الدفع الفردي والمسير الجماعي بالصافي نفسه والقيد نفسه', async () => {
    const one = await fullMonth('EG1');
    assert.equal((await rec(one.emp.id, '2026-11-04')).late, 0, 'لا تأخير قبل تأكيد الوردية');
    assert.equal((await detail(one.br, one.emp.id, 2026, 11)).egypt.transport.amount, 140, 'البصمة الواحدة لا تُحسب قبل تأكيدها');
    await decide(one);
    const d = await detail(one.br, one.emp.id, 2026, 11);
    assert.equal(d.overtime.hourlyRate, 30);
    // 8100 - غياب اليوم الأول 1.25 يوم (337.5) - تأخير 16 دقيقة (8) - إذن 30 دقيقة (15) + إضافي 90 + بدل 8 أيام × 20
    assert.deepEqual(
      { absence: d.absence.totalDeduction, late: d.egypt.late.deduction, permission: d.egypt.permission.deduction, overtime: d.overtime.totalAmount, transport: d.egypt.transport.amount, net: d.totals.netEntitlement },
      { absence: 337.5, late: 8, permission: 15, overtime: 90, transport: 160, net: 7989.5 });
    const daySum = (await hr.q(`SELECT SUM(late_minutes)::float8 AS l, SUM(permission_minutes)::float8 AS p FROM attendance_daily_records WHERE employee_id=$1`, [one.emp.id]))[0];
    const review = (await one.br.admin.call('GET', `${A}/monthly-review?periodMonth=11&periodYear=2026&employeeId=${one.emp.id}`))[0];
    assert.deepEqual([review.totalLateMinutes, review.totalPermissionMinutes], [daySum.l, daySum.p], 'المراجعة الشهرية = مجموع الأيام');
    assert.deepEqual([daySum.l, daySum.p], [71, 30], '15 + 16 + 10 + 30');
    assert.deepEqual([d.attendance.lateMinutes, d.attendance.permissionMinutes], [71, 30]);

    // فردي: 7989.5 - 150 سلف = 7839.5، يُدفع 7835
    const before = await summary(one.br, one.emp.id, 2026, 11);
    assert.deepEqual([before.remainingPayable, before.roundingDiff, before.dueAdvancesTotal], [7835, 4.5, 150]);
    await one.br.admin.call('POST', `${P}/employees/${one.emp.id}/pay-salary`, { cashboxId: one.box, period: '2026-11', amount: 1000, settleAdvances: false });
    assert.equal((await hr.q(`SELECT l.rounding_adjustment::float8 AS r FROM payroll_run_lines l WHERE l.employee_id=$1`, [one.emp.id]))[0].r, 0, 'الدفعة الجزئية لا تُقرَّب');
    await one.br.admin.call('POST', `${P}/employees/${one.emp.id}/pay-salary`, { cashboxId: one.box, period: '2026-11' });
    const paid = await summary(one.br, one.emp.id, 2026, 11);
    assert.deepEqual([paid.alreadyPaid, paid.remainingPayable, paid.alreadySettledAdvances], [7835, 0, 150]);
    assert.equal((await hr.q(`SELECT SUM(l.rounding_adjustment)::float8 AS r FROM payroll_run_lines l WHERE l.employee_id=$1`, [one.emp.id]))[0].r, 4.5);

    // جماعي بالبيانات نفسها في فرع آخر، وأرقام الشاشة خاطئة عمداً
    const all = await fullMonth('EG2');
    await decide(all);
    const run = await all.br.admin.call('POST', `${P}/runs`, { periodMonth: 11, periodYear: 2026, lines: [{ employeeId: all.emp.id, baseSalary: 1, allowances: 999, deductions: 0 }] });
    assert.equal(run.serverComputed, true);
    const line = (await all.br.admin.call('GET', `${P}/runs/${run.id}`)).lines[0];
    assert.deepEqual([Number(line.base_salary), Number(line.net_salary), Number(line.rounding_adjustment)], [8100, 7835, 4.5]);
    const kinds = Object.fromEntries(line.items.map((i: { kind: string; amount: string }) => [i.kind, 0]));
    for (const i of line.items) kinds[i.kind] += Number(i.amount);
    assert.deepEqual(kinds, { ATTENDANCE_ABSENCE_DEDUCTION: 337.5, ATTENDANCE_LATE_DEDUCTION: 8, ATTENDANCE_PERMISSION_DEDUCTION: 15, ATTENDANCE_OVERTIME: 90, TRANSPORT: 160, ADVANCE_INSTALLMENT: 150, ROUNDING_DIFF: 4.5 });
    // تغيّر الحضور بعد إعداد المسير: لا يُؤكَّد قبل إعادة الحساب
    const nov2 = await rec(all.emp.id, '2026-11-02');
    await all.br.admin.call('PUT', `${A}/${nov2.id}`, { checkInTime: '08:00' });
    assert.match(await all.br.admin.refused('PATCH', `${P}/runs/${run.id}/confirm`, {}, 409), /إعادة الحساب/);
    await all.br.admin.call('PUT', `${A}/${nov2.id}`, { checkInTime: '08:16' });
    await all.br.admin.call('POST', `${P}/runs/${run.id}/recalculate`, {});
    await all.br.admin.call('PATCH', `${P}/runs/${run.id}/confirm`, {});
    await all.br.admin.refused('POST', `${P}/employees/${all.emp.id}/pay-salary`, { cashboxId: all.box, period: '2026-11' });
    await all.br.admin.call('PATCH', `${P}/runs/${run.id}/mark-paid`, { cashboxId: all.box, paymentDate: '2026-12-05' });
    const after = await summary(all.br, all.emp.id, 2026, 11);
    assert.deepEqual([after.alreadyPaid, after.remainingPayable, after.alreadySettledAdvances], [7835, 0, 150]);

    for (const x of [one, all]) {
      assert.deepEqual([await gl(x.br.co, '6101'), await gl(x.br.co, '2210'), await gl(x.br.co, '2990')], [7985, 0, 200], 'المصروف = الصافي المقرَّب + السلف، و2210 صفر');
      assert.equal(await x.br.balance(x.box), 100000 - 350 - 7835);
      await hr.assertBalanced(x.br.co);
    }
    // مسير ثانٍ للشهر نفسه مرفوض، والعكس يعيد كل شيء
    assert.match(await all.br.admin.refused('POST', `${P}/runs`, { periodMonth: 11, periodYear: 2026, lines: [{ employeeId: all.emp.id, baseSalary: 1 }] }), /مؤكد أو مدفوع/);
    await all.br.admin.call('POST', `${P}/runs/${run.id}/reverse`, { reason: 'اختبار العكس' });
    assert.deepEqual([await gl(all.br.co, '6101'), await gl(all.br.co, '2210'), await gl(all.br.co, '2990')], [0, 0, 350]);
    assert.equal((await summary(all.br, all.emp.id, 2026, 11)).remainingPayable, 7835);
  });

  test('تركيا وسوريا: البيانات نفسها بلا أي قاعدة، والإعدادات مرفوضة', async () => {
    for (const code of ['TR', 'SY']) {
      const x = await fullMonth(code, 'USD');
      const d = await detail(x.br, x.emp.id, 2026, 11);
      assert.equal(d.egypt, undefined);
      assert.equal(d.totals.netEntitlement, 7852.5, '8100 - 337.5 + 90');
      assert.equal((await rec(x.emp.id, '2026-11-02')).late, 0);
      assert.equal((await rec(x.emp.id, '2026-11-02')).late_source, null);
      const run = await x.br.admin.call('POST', `${P}/runs`, { periodMonth: 11, periodYear: 2026, lines: [{ employeeId: x.emp.id, baseSalary: 8100, allowances: 7, deductions: 3 }] });
      assert.equal(run.serverComputed, false);
      const line = (await hr.q('SELECT net_salary::float8 AS n FROM payroll_run_lines WHERE payroll_run_id=$1', [run.id]))[0];
      assert.equal(line.n, 8104, 'أرقام الشاشة كما كانت');
      assert.equal((await summary(x.br, x.emp.id, 2026, 11)).remainingPayable, 7702.5, 'بلا تقريب');
      await x.br.admin.refused('PUT', `${P}/egypt/rules`, { effectiveFrom: '2026-11-01', lateEnabled: true, lateGraceMinutes: 15, roundingStep: 5 });
      await x.br.admin.refused('PUT', `${P}/egypt/trial`, { from: '2026-11-01', to: '2026-12-01' });
      await x.br.admin.refused('POST', `${A}/shift-types/egypt-defaults`, {});
      await x.br.admin.refused('POST', `${P}/employees/${x.emp.id}/dated-amounts`, { kind: 'DAILY_TRANSPORT', effectiveFrom: '2026-11-01', amount: 20 });
    }
  });

  test('الورديات: وردية الليل، تغيير الدوام بتاريخ، التعيين الجماعي، التأخير اليدوي، المسح بسبب', async () => {
    const br = await hr.branch('EG3', 'فرع 3', 'EGP');
    const ids = await shifts(br);
    assert.deepEqual((await br.admin.call('POST', `${A}/shift-types/egypt-defaults`, {})).added, [], 'الزر لا يكرر الموجود');
    const adm = await br.employee({ hireDate: '2025-01-01', baseSalary: 8100, workdayHours: 9, fingerprintCode: 'A', shiftTypeId: ids['EG-ADM'] });
    const hall = await br.employee({ hireDate: '2025-01-01', baseSalary: 7200, workdayHours: 8, fingerprintCode: 'H', shiftTypeId: ids['EG-1'] });
    // ملف مستورد قبل تفعيل القاعدة، ثم تُفعَّل: يُحسب تأخيره
    await importDays(br, [day('H', '2027-03-01', '23:34', '07:30'), day('H', '2027-03-02', '00:05', '07:30'), day('A', '2027-03-31', '08:20', '16:30'), day('A', '2027-04-01', '09:20', '17:30')]);
    await rules(br, { effectiveFrom: '2027-03-01' });
    assert.equal((await rec(hall.id, '2027-03-01')).needs_shift_decision, true);
    await br.admin.call('POST', `${A}/shift-assignments`, { employeeIds: [hall.id], shiftTypeId: ids['EG-3'], from: '2027-03-01', to: '2027-03-15' });
    assert.deepEqual([(await rec(hall.id, '2027-03-01')).late, (await rec(hall.id, '2027-03-02')).late, (await rec(hall.id, '2027-03-02')).needs_shift_decision], [4, 35, false]);
    assert.equal(Number((await rec(hall.id, '2027-03-01')).total_hours), 8);
    // 35 دقيقة × (7200/30/8 = 30)
    assert.deepEqual((await detail(br, hall.id, 2027, 3)).egypt.late, { graceMinutes: 15, countedMinutes: 35, deduction: 17.5 });
    // الدوام الصيفي من 1/4 لا يغيّر 31/3
    assert.deepEqual([(await rec(adm.id, '2027-03-31')).late, (await rec(adm.id, '2027-04-01')).late], [20, 80]);
    await br.admin.call('POST', `${A}/shift-types/${ids['EG-ADM']}/schedule`, { effectiveFrom: '2027-04-01', startTime: '09:00', endTime: '17:30' });
    assert.deepEqual([(await rec(adm.id, '2027-03-31')).late, (await rec(adm.id, '2027-04-01')).late], [20, 20]);
    // اليدوي بسبب، ولا يدوسه الحساب
    const r = await rec(adm.id, '2027-04-01');
    await br.admin.refused('PUT', `${A}/${r.id}`, { lateMinutes: 5 });
    await br.admin.call('PUT', `${A}/${r.id}`, { lateMinutes: 5, reason: 'تأخر باص الشركة' });
    await br.admin.call('POST', `${A}/shift-types/${ids['EG-ADM']}/schedule`, { effectiveFrom: '2027-04-01', startTime: '08:30', endTime: '17:00' });
    assert.deepEqual([(await rec(adm.id, '2027-04-01')).late, (await rec(adm.id, '2027-04-01')).late_source], [5, 'MANUAL']);
    await br.admin.call('PUT', `${A}/${r.id}`, { lateMinutes: null });
    assert.deepEqual([(await rec(adm.id, '2027-04-01')).late, (await rec(adm.id, '2027-04-01')).late_source], [50, 'AUTO']);
    await br.admin.refused('PUT', `${A}/${r.id}`, { clearCheckIn: true });
    await br.admin.call('PUT', `${A}/${r.id}`, { clearCheckIn: true, reason: 'بصمة خاطئة' });
    const cleared = await rec(adm.id, '2027-04-01');
    assert.deepEqual([cleared.check_in_time, cleared.late, Number(cleared.total_hours)], [null, 0, 0]);
    // إجازة في يوم فيه تأخير: لا خصم
    await br.admin.call('PUT', `${A}/status`, { employeeId: adm.id, date: '2027-03-31', statusCode: 'MISSION' });
    assert.equal((await rec(adm.id, '2027-03-31')).late, 0);
    // شهر معتمد: لا يتغير بتعديل لاحق ولا بقاعدة جديدة
    await br.admin.call('POST', `${A}/monthly-review/approve`, { employeeId: hall.id, periodMonth: 3, periodYear: 2027, confirmMissing: true, missingReason: 'اختبار' });
    await br.admin.refused('PUT', `${A}/${(await rec(hall.id, '2027-03-02')).id}`, { checkInTime: '23:30' });
    await br.admin.refused('PUT', `${P}/egypt/rules`, { effectiveFrom: '2027-03-01', lateEnabled: false, lateGraceMinutes: 15, roundingStep: null });
    await rules(br, { effectiveFrom: '2027-05-01', lateGraceMinutes: 60 });
    assert.equal((await summary(br, hall.id, 2027, 3)).netEntitlement, 7182.5);
  });

  test('C-124: 4 ساعات إذن في الشهر بلا خصم، والزيادة وحدها تُخصم', async () => {
    const br = await hr.branch('EG9', 'فرع 9', 'EGP');
    const ids = await shifts(br);
    const box = await br.box('EG9-BOX', 'CASH', 'EGP');
    const people: Record<string, string> = {};
    for (const fp of ['ONCE', 'SPLIT', 'OVER', 'MIXED', 'NONE', 'OVER2'])
      people[fp] = (await br.employee({ hireDate: '2025-01-01', baseSalary: 8100, workdayHours: 9, fingerprintCode: fp, shiftTypeId: ids['EG-ADM'] })).id;
    await rules(br, { freePermissionMinutes: 240, roundingStep: null });
    await rules(br, { roundingStep: null }); // حفظ بلا الحقل لا يمسحه
    const days = (fp: string, list: Array<[string, string, string, number]>) => ({ fp, list });
    const plan = [
      days('ONCE', [['2026-11-02', '08:00', '12:30', 240]]),
      days('SPLIT', [['2026-11-02', '08:00', '15:30', 60], ['2026-11-03', '09:00', '16:30', 60], ['2026-11-04', '08:00', '15:30', 60], ['2026-11-05', '09:00', '16:30', 60]]),
      days('OVER', [['2026-11-02', '08:00', '14:00', 150], ['2026-11-03', '08:00', '14:00', 150]]),
      days('MIXED', [['2026-11-02', '10:00', '16:30', 120], ['2026-11-03', '08:00', '14:00', 150]]),
      days('NONE', [['2026-11-02', '08:40', '16:30', 0]]),
      days('OVER2', [['2026-11-02', '08:00', '14:00', 150], ['2026-11-03', '08:00', '14:00', 150]]),
    ];
    await importDays(br, plan.flatMap((p) => p.list.map(([d, i, o]) => day(p.fp, d, i, o))));
    for (const p of plan) for (const [d, , , minutes] of p.list) if (minutes) await br.admin.call('PUT', `${A}/${(await rec(people[p.fp], d)).id}`, { permissionMinutes: minutes });
    const got: Record<string, unknown> = {};
    for (const fp of Object.keys(people)) {
      const { egypt } = await detail(br, people[fp], 2026, 11);
      got[fp] = [egypt.permission.usedMinutes, egypt.permission.countedMinutes, egypt.permission.deduction, egypt.late.deduction];
    }
    assert.deepEqual(got, { ONCE: [240, 0, 0, 0], SPLIT: [240, 0, 0, 0], OVER: [300, 60, 30, 0], MIXED: [270, 30, 15, 0], NONE: [0, 0, 0, 20], OVER2: [300, 60, 30, 0] });
    // الفردي والجماعي والكشف: الرقم نفسه
    assert.equal((await summary(br, people.OVER, 2026, 11)).remainingPayable, 8070);
    await br.admin.call('POST', `${P}/employees/${people.OVER}/pay-salary`, { cashboxId: box, period: '2026-11' });
    const run = await br.admin.call('POST', `${P}/runs`, { periodMonth: 11, periodYear: 2026, lines: [{ employeeId: people.OVER2, baseSalary: 1 }] });
    assert.equal((await hr.q('SELECT net_salary::float8 AS n FROM payroll_run_lines WHERE payroll_run_id=$1', [run.id]))[0].n, 8070);
    await hr.assertBalanced(br.co);
  });

  test('بدل الانتقال لليوم: 20 × 24 يوم = 480 فوق الأجر، ولا يجتمع مع الثابت ولا مع بند يدوي', async () => {
    const br = await hr.branch('EG4', 'فرع 4', 'EGP');
    const e = await br.employee({ hireDate: '2025-01-01', baseSalary: 9000, fingerprintCode: 'T' });
    const fixed = await br.employee({ hireDate: '2025-01-01', baseSalary: 9000, transportAllowance: 300 });
    const dated = (id: string, body: Record<string, unknown>) => [`${P}/employees/${id}/dated-amounts`, { kind: 'DAILY_TRANSPORT', effectiveFrom: '2027-01-01', amount: 20, ...body }] as const;
    assert.match(await br.admin.refused('POST', ...dated(fixed.id, {})), /بدل انتقال ثابت/);
    await br.admin.call('POST', ...dated(e.id, {}));
    await importDays(br, Array.from({ length: 24 }, (_, i) => day('T', `2027-01-${String(i + 1).padStart(2, '0')}`, '08:00', '16:00')));
    const d = await detail(br, e.id, 2027, 1);
    assert.deepEqual([d.egypt.transport.days, d.egypt.transport.amount, d.totals.netEntitlement, d.overtime.hourlyRate], [24, 480, 9480, 37.5]);
    assert.match(await br.admin.refused('PUT', `${P}/employees/${e.id}`, { employeeCode: e.employee_code, fullName: e.full_name, baseSalary: 9000, transportAllowance: 100 }), /بدل انتقال لليوم/);
    const run = await br.admin.call('POST', `${P}/runs`, { periodMonth: 1, periodYear: 2027, lines: [{ employeeId: e.id, baseSalary: 9000 }] });
    const line = (await br.admin.call('GET', `${P}/runs/${run.id}`)).lines[0];
    assert.equal(Number(line.net_salary), 9480);
    const items = `${P}/runs/${run.id}/lines/${line.id}/items`;
    assert.match(await br.admin.refused('PUT', items, { items: [{ kind: 'TRANSPORT', amount: 50 }] }), /بدل انتقال لليوم/);
    assert.equal((await br.admin.call('PUT', items, { items: [{ kind: 'BONUS', amount: 100 }] })).net, 9580);
    // حفظ المسير من جديد لا يضيع المكافأة
    await br.admin.call('PUT', `${P}/runs/${run.id}`, { periodMonth: 1, periodYear: 2027, lines: [{ employeeId: e.id, baseSalary: 5 }] });
    assert.equal(Number((await br.admin.call('GET', `${P}/runs/${run.id}`)).lines[0].net_salary), 9580);
  });

  test('ملاحظات التدقيق: الوردية والراحة تعيدان حساب التأخير، والمدفوع لا يتغير، والسلف الأكبر من الصافي، والأجر الأسبوعي', async () => {
    const br = await hr.branch('EG7', 'فرع 7', 'EGP');
    const ids = await shifts(br);
    const box = await br.box('EG7-BOX', 'CASH', 'EGP');
    await rules(br, { effectiveFrom: '2026-11-01' });
    const mk = (fp: string, over: Record<string, unknown> = {}) => br.employee({ hireDate: '2025-01-01', baseSalary: 4000, fingerprintCode: fp, shiftTypeId: ids['EG-ADM'], ...over });
    const [a, b, w] = [await mk('S1'), await mk('S2'), await mk('S3', { salaryPeriod: 'weekly' })];
    const put = (e: { id: string; employee_code: string; full_name: string }, shift: string) =>
      br.admin.call('PUT', `${P}/employees/${e.id}`, { employeeCode: e.employee_code, fullName: e.full_name, baseSalary: 4000, fingerprintCode: 'S1', shiftTypeId: ids[shift] });
    const late = async (d: string) => (await rec(a.id, d)).late;

    // ١) تغيير الوردية الأساسية ثم يوم الراحة (2026-11-06 جمعة)
    await importDays(br, [day('S1', '2026-11-02', '08:20', '16:30'), day('S1', '2026-11-06', '08:20', '16:30'), day('S1', '2026-12-02', '08:20', '16:30')]);
    assert.deepEqual([await late('2026-11-02'), await late('2026-11-06')], [20, 20]);
    await put(a, 'EG-1');
    assert.deepEqual([await late('2026-11-02'), await late('2026-11-06')], [50, 50]);
    await put(a, 'EG-ADM');
    await br.admin.call('PUT', '/api/payroll/leave-ledger/weekly-rest', { defaultDay: 5 });
    assert.deepEqual([await late('2026-11-02'), await late('2026-11-06')], [20, 0]);

    // يوم راحة حضره: بلا بدل، وبدل اليوم من أول الشهر فقط
    const dated = (effectiveFrom: string) => [`${P}/employees/${a.id}/dated-amounts`, { kind: 'DAILY_TRANSPORT', effectiveFrom, amount: 20 }] as const;
    assert.match(await br.admin.refused('POST', ...dated('2026-11-15')), /أول يوم في الشهر/);
    await br.admin.call('POST', ...dated('2026-11-01'));
    assert.deepEqual((await detail(br, a.id, 2026, 11)).egypt.transport, { days: 1, amount: 20, unconfirmedSinglePunch: [] });
    await br.admin.call('POST', ...dated('2026-11-01').map((x, i) => (i ? { ...(x as object), amount: 0 } : x)) as [string, object]);

    // ٣) صافي 4000 وقسطان 300 و5000: الفردي والجماعي 3700
    for (const e of [a, b]) for (const amount of [300, 5000]) await br.admin.call('POST', `${P}/employees/${e.id}/advance`, { cashboxId: box, amount, advanceDate: '2026-11-03' });
    await br.admin.call('PUT', `${A}/${(await rec(a.id, '2026-11-02')).id}`, { checkInTime: '08:00' });
    const s = await summary(br, a.id, 2026, 11);
    assert.deepEqual([s.remainingPayable, s.dueAdvancesTotal, s.skippedAdvancesTotal], [3700, 300, 5000]);
    const newRun = (lines: unknown[]) => br.admin.call('POST', `${P}/runs`, { periodMonth: 11, periodYear: 2026, lines });
    const netOf = async (run: string, e: string) => (await hr.q('SELECT net_salary::float8 AS n FROM payroll_run_lines WHERE payroll_run_id=$1 AND employee_id=$2', [run, e]))[0].n;

    // ٢) الأسبوعي: أرقام الشاشة، ومكافأته وقسطه يدخلان في صافيه، وله مسير ثانٍ في الشهر
    await br.admin.call('POST', `${P}/employees/${w.id}/advance`, { cashboxId: box, amount: 100, advanceDate: '2026-11-03', installmentCount: 2 });
    const week1 = await newRun([{ employeeId: b.id, baseSalary: 1 }, { employeeId: w.id, baseSalary: 1000 }]);
    assert.deepEqual([await netOf(week1.id, b.id), await netOf(week1.id, w.id)], [3700, 1000]);
    const wLine = (await hr.q('SELECT id FROM payroll_run_lines WHERE payroll_run_id=$1 AND employee_id=$2', [week1.id, w.id]))[0].id;
    assert.equal((await br.admin.call('PUT', `${P}/runs/${week1.id}/lines/${wLine}/items`, { items: [{ kind: 'BONUS', amount: 200 }] })).net, 1200);
    assert.equal((await br.admin.call('POST', `${P}/runs/${week1.id}/apply-due-installments`, {})).linesTouched, 2);
    assert.deepEqual([await netOf(week1.id, b.id), await netOf(week1.id, w.id)], [3700, 1150]);
    assert.equal((await hr.q('SELECT total_net::float8 AS n FROM payroll_runs WHERE id=$1', [week1.id]))[0].n, 4850);
    await br.admin.call('PATCH', `${P}/runs/${week1.id}/confirm`, {});
    await br.admin.call('PATCH', `${P}/runs/${week1.id}/mark-paid`, { cashboxId: box, paymentDate: '2026-12-01' });
    assert.equal(await netOf((await newRun([{ employeeId: w.id, baseSalary: 1000 }])).id, w.id), 1000);
    assert.match(await br.admin.refused('POST', `${P}/runs`, { periodMonth: 11, periodYear: 2026, lines: [{ employeeId: b.id, baseSalary: 1 }] }), /مؤكد أو مدفوع/);

    // ٤) دفعة خلال الشهر لا تقفله، وبعد خروج الراتب لا يتغير تأخيره، والشهر المفتوح يتغير
    await br.admin.call('POST', `${P}/employees/${a.id}/pay-salary`, { cashboxId: box, period: '2026-11', amount: 500, settleAdvances: false, paymentDate: '2026-11-20' });
    await put(a, 'EG-1');
    assert.equal(await late('2026-11-02'), 30);
    await put(a, 'EG-ADM');
    await br.admin.call('POST', `${P}/employees/${a.id}/pay-salary`, { cashboxId: box, period: '2026-11', paymentDate: '2026-12-03' });
    assert.deepEqual([(await summary(br, a.id, 2026, 11)).alreadyPaid, await gl(br.co, '2210')], [3700, 0]);
    await put(a, 'EG-1');
    assert.deepEqual([await late('2026-11-02'), await late('2026-12-02')], [0, 50]);
    assert.match(await br.admin.refused('PUT', `${A}/day-shift`, { recordIds: [(await rec(a.id, '2026-11-02')).id], shiftTypeId: ids['EG-1'] }), /مدفوع/);
    assert.match(await br.admin.refused('PUT', `${A}/${(await rec(a.id, '2026-11-02')).id}`, { checkInTime: '09:00' }), /مدفوع/);

    assert.match(await br.admin.refused('PUT', `${A}/status`, { employeeId: a.id, date: '2026-11-05', statusCode: 'UNAUTH_ABSENCE' }), /مدفوع/);
    const again = await importDays(br, [day('S1', '2026-11-04', '08:00', '16:30'), day('S1', '2026-12-04', '08:00', '16:30')]);
    assert.deepEqual([again.paidSkipped, again.imported], [1, 1]);
    // تغيير راحة الفرع بعد مسير مدفوع لا يفتح دفعة فردية فوقه
    await br.admin.call('PUT', '/api/payroll/leave-ledger/weekly-rest', { defaultDay: 0 });
    assert.match(await br.admin.refused('POST', `${P}/employees/${b.id}/pay-salary`, { cashboxId: box, period: '2026-11', amount: 10 }), /المدفوع/);
    await br.admin.call('PUT', '/api/payroll/leave-ledger/weekly-rest', { defaultDay: 5 });
    // الأسبوعي: مسير أسبوعه الأول لا يقفل باقي شهره
    assert.equal((await importDays(br, [day('S3', '2026-11-25', '08:20', '16:30')])).imported, 1);
    await br.admin.call('PUT', `${A}/${(await rec(w.id, '2026-11-25')).id}`, { checkInTime: '08:30' });
    assert.equal((await rec(w.id, '2026-11-25')).late, 30);

    // ٨) أيام بدها قرار تظهر قبل التأكيد وقبل الاعتماد
    await importDays(br, [day('S2', '2026-12-03', '15:40', '23:30')]);
    const dec = await br.admin.call('POST', `${P}/runs`, { periodMonth: 12, periodYear: 2026, lines: [{ employeeId: b.id, baseSalary: 1 }] });
    assert.equal((await br.admin.call('GET', `${P}/runs/${dec.id}`)).pending_decisions, 1);
    assert.equal((await br.admin.call('GET', `${A}/monthly-review?periodMonth=12&periodYear=2026&employeeId=${b.id}`))[0].pendingDecisions, 1);
    await hr.assertBalanced(br.co);
  });

  test('التأمينات والضريبة: تُحسب وتمنع التأكيد والدفع في المسارين', async () => {
    const br = await hr.branch('EG5', 'فرع 5', 'EGP');
    const box = await br.box('B5', 'CASH');
    const e = await br.employee({ hireDate: '2025-01-01', baseSalary: 9000 });
    for (const [kind, amount] of [['SOCIAL_INSURANCE', 500], ['INCOME_TAX', 120]] as const) await br.admin.call('POST', `${P}/employees/${e.id}/dated-amounts`, { kind, effectiveFrom: '2027-01-01', amount });
    await br.admin.refused('POST', `${P}/employees/${e.id}/dated-amounts`, { kind: 'INCOME_TAX', effectiveFrom: '2027-01-10', amount: 1 });
    assert.equal((await summary(br, e.id, 2027, 1)).netEntitlement, 8380);
    assert.match(await br.admin.refused('POST', `${P}/employees/${e.id}/pay-salary`, { cashboxId: box, period: '2027-01' }, 409), /قيد التأمينات والضريبة/);
    const run = await br.admin.call('POST', `${P}/runs`, { periodMonth: 1, periodYear: 2027, lines: [{ employeeId: e.id, baseSalary: 9000 }] });
    assert.match(await br.admin.refused('PATCH', `${P}/runs/${run.id}/confirm`, {}, 409), /قيد التأمينات والضريبة/);
    assert.equal(await gl(br.co, '6101'), 0);
  });

  test('الفترة التجريبية: لا تأكيد ولا دفع ولا صرف، والقفل مرة واحدة، ثم شهر فعلي', async () => {
    const br = await hr.branch('EG6', 'فرع 6', 'EGP');
    const box = await br.box('B6', 'CASH');
    const e = await br.employee({ hireDate: '2025-01-01', baseSalary: 1000, fingerprintCode: '601' });
    const once = await br.employee({ hireDate: '2025-01-01', baseSalary: 1000, fingerprintCode: '602' });
    const normal = await br.employee({ hireDate: '2025-01-01', baseSalary: 1000, fingerprintCode: '603' });
    await br.admin.call('POST', `${P}/employees/${normal.id}/advance`, { cashboxId: box, amount: 200, advanceDate: '2027-01-15', installmentCount: 2, installmentStartMonth: 4, installmentStartYear: 2027 });
    const old = await br.admin.call('POST', `${P}/advances/import`, { fileName: 'old.xlsx', kind: 'OCT', rows: [{ rowKey: '1', code: '603', name: 'قديمة', amount: 60, advanceDate: '2026-10-10' }] });
    assert.equal(old.advancesCreated, 1);
    await br.admin.call('PUT', `${P}/egypt/trial`, { from: '2027-02-01', to: '2027-03-01' });
    const boxBefore = await br.balance(box), entries = async () => Number((await hr.q('SELECT count(*)::int AS n FROM journal_entries WHERE company_id=$1', [br.co]))[0].n);
    const entriesBefore = await entries();

    // سلف التجربة: بلا صندوق ولا قيد، وبقسط واحد على الأقل
    const a = await br.admin.call('POST', `${P}/employees/${e.id}/advance`, { amount: 300, advanceDate: '2027-02-05', installmentCount: 3 });
    assert.deepEqual([a.status, a.is_trial], ['DISBURSED', true]);
    await br.admin.call('POST', `${P}/employees/${once.id}/advance`, { amount: 300, advanceDate: '2027-02-06' });
    const wrong = await br.admin.call('POST', `${P}/employees/${once.id}/advance`, { amount: 77, advanceDate: '2027-02-07' });
    await br.admin.call('POST', `${P}/advances/${wrong.id}/cancel-trial`, {});
    await br.admin.refused('POST', `${P}/employees/${e.id}/advance`, { cashboxId: box, amount: 10, advanceDate: '2027-02-08' });
    const pay = (id: string, period: string) => [`${P}/employees/${id}/pay-salary`, { cashboxId: box, period }] as const;
    assert.match(await br.admin.refused('POST', ...pay(e.id, '2027-02'), 409), /التجريبية/);
    const run = await br.admin.call('POST', `${P}/runs`, { periodMonth: 2, periodYear: 2027, lines: [e, once, normal].map((x) => ({ employeeId: x.id, baseSalary: 1000 })) });
    const nets = async (id: string) => (await hr.q('SELECT net_salary::float8 AS n FROM payroll_run_lines l JOIN payroll_employees p ON p.id=l.employee_id WHERE l.payroll_run_id=$1 ORDER BY p.fingerprint_code', [id])).map((r) => r.n);
    assert.deepEqual(await nets(run.id), [900, 700, 940]);
    assert.match(await br.admin.refused('PATCH', `${P}/runs/${run.id}/confirm`, {}, 409), /التجريبية/);
    await br.admin.refused('POST', `${P}/runs/import-excel`, { departmentLabel: 'x', periodMonth: 2, periodYear: 2027, currencyCode: 'EGP', fileName: 'x', rows: [{ employeeCode: '601', fullName: 'x', baseSalary: 1, totalEntitlements: 1, totalDeductions: 0, finalNet: 1 }] });

    // المقارنة: متطابق، ومفهوم، وبلا سبب، ومجموع البنك والنقدي
    const file = [
      { employeeCode: '601', fullName: 'أ', paymentMethod: 'تحويل بنكى', finalNet: 900, comprehensiveWage: 1000, rawDetail: { 'سلف': 100 } },
      { employeeCode: '602', fullName: 'ب', paymentMethod: 'نقدى', finalNet: 750, comprehensiveWage: 1000, rawDetail: { 'سلف': 250 } },
      { employeeCode: '603', fullName: 'ج', paymentMethod: 'نقدى', finalNet: 1000, comprehensiveWage: 1000, rawDetail: {} },
      { employeeCode: '999', fullName: 'غير موجود', paymentMethod: null, finalNet: 5 },
    ];
    const compare = () => br.admin.call('POST', `${P}/trial/compare`, { year: 2027, month: 2, rows: file });
    let c = await compare();
    assert.deepEqual(c.counters, { matching: 1, understood: 0, unexplained: 2 });
    assert.deepEqual(c.totals, { bank: 900, cash: 1755, excelNet: 2655, clotexNet: 2540 });
    assert.deepEqual(c.unmatched.map((u: { employeeCode: string }) => u.employeeCode), ['999']);
    const row = c.rows[1];
    assert.deepEqual([row.difference, row.unexplained, row.breakdown.find((b: { part: string }) => b.part === 'advances').difference], [-50, 0, -50]);
    await br.admin.refused('PUT', `${P}/trial/notes`, { year: 2027, month: 2, employeeId: once.id, difference: -50, reason: null, understood: true });
    await br.admin.call('PUT', `${P}/trial/notes`, { year: 2027, month: 2, employeeId: once.id, difference: -50, reason: 'الإكسل خصم 250', understood: true });
    assert.deepEqual((await compare()).counters, { matching: 1, understood: 1, unexplained: 1 });
    file[1]!.finalNet = 760;
    c = await compare();
    assert.deepEqual([c.counters.understood, c.rows[1].note.stale], [0, true], 'الفرق تغيّر فالسبب القديم لا يكفي');
    assert.equal((await hr.q('SELECT base_salary::float8 AS b FROM payroll_employees WHERE id=$1', [e.id]))[0].b, 1000);

    // القفل بالترتيب ومرة واحدة، والسلفة القديمة بلا أقساط بتأكيد الموظف فقط
    await br.admin.refused('POST', `${P}/trial/close`, { year: 2027, month: 3 });
    const st = await br.admin.call('GET', `${P}/trial/month?year=2027&month=2`);
    assert.deepEqual([st.installments.length, st.overdue.length, st.instant.length, st.disbursedFromClotex.length], [2, 1, 0, 0]);
    const closed = await br.admin.call('POST', `${P}/trial/close`, { year: 2027, month: 2, overdueInstallmentIds: [st.overdue[0].id] });
    assert.equal(closed.total, 460, '100 + 300 + 60');
    assert.match(await br.admin.refused('POST', `${P}/trial/close`, { year: 2027, month: 2 }), /مرة واحدة/);
    assert.equal((await compare()).rows[0].clotexNet, 900, 'صافي الشهر المقفل لا يتغير بعد قفله');
    assert.match(await br.admin.refused('POST', ...pay(e.id, '2027-04'), 409), /2027-03/);
    const open = await br.admin.call('POST', `${P}/employees/${e.id}/advance`, { amount: 10, advanceDate: '2027-03-20' });
    assert.match(await br.admin.refused('PUT', `${P}/advances/${open.id}/installments`, { installments: [{ month: 2, year: 2027, amount: 10 }] }), /مقفل/);
    await br.admin.call('POST', `${P}/advances/${open.id}/cancel-trial`, {});
    // سلفة بتاريخ الشهر المقفل، أو أول قسط فيه: مرفوضة
    assert.match(await br.admin.refused('POST', `${P}/employees/${e.id}/advance`, { amount: 10, advanceDate: '2027-02-20' }), /مقفل/);
    assert.match(await br.admin.refused('POST', `${P}/employees/${e.id}/advance`, { amount: 10, advanceDate: '2027-03-20', installmentStartMonth: 2, installmentStartYear: 2027 }), /مقفل/);
    await br.admin.call('POST', `${P}/trial/close`, { year: 2027, month: 3 });
    await br.admin.refused('PUT', `${P}/egypt/trial`, { from: null, to: null });
    assert.equal(await br.balance(box), boxBefore);
    assert.equal(await entries(), entriesBefore, 'لا قيد من التجربة');

    // أول شهر فعلي (4): يُخصم 100 فقط من سلفة التجربة، ولا شيء ممن خُصمت سلفته مرة واحدة
    const g0 = [await gl(br.co, '6101'), await gl(br.co, '2990')] as const;
    await br.admin.call('POST', ...pay(e.id, '2027-04'));
    assert.deepEqual([await gl(br.co, '6101') - g0[0], await gl(br.co, '2210'), await gl(br.co, '2990') - g0[1], boxBefore - await br.balance(box)], [900, 0, 0, 900]);
    const single = (await hr.q(`SELECT r.id FROM payroll_runs r JOIN payroll_run_lines l ON l.payroll_run_id=r.id WHERE l.employee_id=$1 AND r.status='PAID'`, [e.id]))[0].id;
    await br.admin.call('POST', `${P}/runs/${single}/reverse`, { reason: 'اختبار' });
    assert.deepEqual([await gl(br.co, '6101') - g0[0], await gl(br.co, '2210'), await gl(br.co, '2990') - g0[1], await br.balance(box)], [0, 0, 0, boxBefore]);

    // الجماعي: سلفة التجربة خارج الاستحقاق، والعادية (100) كالمعتاد
    const april = await br.admin.call('POST', `${P}/runs`, { periodMonth: 4, periodYear: 2027, lines: [e, once, normal].map((x) => ({ employeeId: x.id, baseSalary: 1000 })) });
    const netRows = (await hr.q('SELECT employee_id, net_salary::float8 AS n FROM payroll_run_lines WHERE payroll_run_id=$1', [april.id]));
    const netOf = (id: string) => netRows.find((r) => r.employee_id === id).n;
    assert.equal(netOf(once.id), 1000);
    if (!april.serverComputed) await br.admin.call('POST', `${P}/runs/${april.id}/apply-due-installments`, {});
    await br.admin.call('PATCH', `${P}/runs/${april.id}/confirm`, {});
    await br.admin.call('PATCH', `${P}/runs/${april.id}/mark-paid`, { cashboxId: box, paymentDate: '2027-05-05' });
    // صافي 900 + 1000 + 900، والمصروف يزيد بقسط السلفة العادية وحده
    assert.deepEqual([boxBefore - await br.balance(box), await gl(br.co, '6101') - g0[0], await gl(br.co, '2210'), await gl(br.co, '2990') - g0[1]], [2800, 2900, 0, -100]);
    await br.admin.call('POST', `${P}/runs/${april.id}/reverse`, { reason: 'اختبار' });
    assert.deepEqual([await br.balance(box), await gl(br.co, '6101') - g0[0], await gl(br.co, '2210'), await gl(br.co, '2990') - g0[1]], [boxBefore, 0, 0, 0]);
    assert.equal((await hr.q(`SELECT count(*)::int AS n FROM advance_installments i JOIN payroll_employee_advances a ON a.id=i.advance_id AND a.status='DISBURSED' WHERE i.company_id=$1 AND i.status='PENDING'`, [br.co]))[0].n, 3, 'قسط التجربة الثالث وقسطا السلفة العادية');
    await hr.assertBalanced(br.co);
  });
});
