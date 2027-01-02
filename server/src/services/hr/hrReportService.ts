import { todayYmd } from '../../utils/businessDate.js';
import type { Pool, PoolClient } from 'pg';
import { computeMonthlyOvertime, hourlyRateFromComprehensive } from './overtime.js';
import { summarizeMonthlyStatuses, usesGraduatedAbsenceRule } from './attendanceStatus.js';
import { absencePenaltyFactor, dayWageFromComprehensive } from './absencePenalty.js';
import { computeAnnualLeaveBalance, tenYearsInsuranceDateFrom } from './leaveBalance.js';
import { computeWageStructure, pickEffectiveRecord, ageOn, type WageHistoryPoint, type WageStructure } from './wageStructure.js';
import { isWithinService, proratedComprehensive, serviceInMonth } from './servicePeriod.js';
import { loadWageHistories } from './employeeWageService.js';
import { computeEmployeeLeaveSummary } from './leaveBalanceImport.js';
import { isWeeklyRestDate, resolveRestDay } from './weeklyRest.js';
import { amountOn, loadDatedAmounts, loadMonthRules } from './egyptRules.js';
import { clockDiff, countedMinutes, isLateDay, loadAssignments, loadShiftContext, resolveDayShift } from './shiftRules.js';

type Db = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const pad = (n: number) => String(n).padStart(2, '0');
const LEAVE_BALANCE_CODES = ['ANNUAL', 'CASUAL', 'PERMITTED_ABSENCE'];

type EmpRow = {
  id: string; employee_code: string; full_name: string; department: string | null; salary_period: string; currency_code: string;
  base_salary: string; hire_date: string | null; termination_date: string | null; birth_date: string | null; insurance_start_date: string | null;
  base_share_percent: string | null; workday_hours: string | null; wage_mode: string; transport_allowance: string; other_allowances: string;
  basic_wage: string | null; regularity_incentive: string | null; quality_incentive: string | null; national_id: string | null;
  weekly_rest_day: number | null; branch_rest_day: number | null; shift_type_id: string | null;
};

type DayRow = {
  id: string; attendance_date: string; check_in_time: string | null; check_out_time: string | null; total_hours: string;
  late_minutes: string; permission_minutes: string; day_type: string; status_code: string | null;
  ot_day_hours: string; ot_night_hours: string; ot_holiday1_hours: string; ot_holiday2_hours: string;
  edit_reason: string | null; leave_approved_by: string | null; leave_approved_on: string | null; leave_reason: string | null; source: string;
  shift_type_id: string | null; needs_shift_decision: boolean; single_punch_confirmed: boolean;
};

async function loadEmployee(db: Db, companyId: string, employeeId: string): Promise<EmpRow | null> {
  const r = await db.query<EmpRow>(
    `SELECT id, employee_code, full_name, department, salary_period, currency_code, base_salary::text AS base_salary,
            hire_date::text AS hire_date, termination_date::text AS termination_date, birth_date::text AS birth_date,
            insurance_start_date::text AS insurance_start_date, base_share_percent::text AS base_share_percent,
            workday_hours::text AS workday_hours, wage_mode, transport_allowance::text AS transport_allowance,
            other_allowances::text AS other_allowances, basic_wage::text AS basic_wage,
            regularity_incentive::text AS regularity_incentive, quality_incentive::text AS quality_incentive, national_id,
            weekly_rest_day, shift_type_id, (SELECT hs.default_weekly_rest_day FROM hr_settings hs WHERE hs.company_id = $2) AS branch_rest_day
       FROM payroll_employees WHERE id=$1 AND company_id=$2`,
    [employeeId, companyId],
  );
  return r.rows[0] ?? null;
}

async function loadDays(db: Db, companyId: string, employeeId: string, from: string, to: string): Promise<DayRow[]> {
  const r = await db.query<DayRow>(
    `SELECT id, attendance_date::text AS attendance_date, check_in_time::text AS check_in_time, check_out_time::text AS check_out_time,
            total_hours::text AS total_hours, late_minutes::text AS late_minutes, permission_minutes::text AS permission_minutes, day_type, status_code,
            ot_day_hours::text AS ot_day_hours, ot_night_hours::text AS ot_night_hours, ot_holiday1_hours::text AS ot_holiday1_hours,
            ot_holiday2_hours::text AS ot_holiday2_hours, edit_reason, leave_approved_by, leave_approved_on::text AS leave_approved_on, leave_reason, source,
            shift_type_id, needs_shift_decision, single_punch_confirmed
       FROM attendance_daily_records
      WHERE company_id=$1 AND employee_id=$2 AND attendance_date BETWEEN $3::date AND $4::date
      ORDER BY attendance_date`,
    [companyId, employeeId, from, to],
  );
  return r.rows;
}

/**
 * مصدر البدلات في كشف الشهر (C-066): RECORD سجل الأجر أو ملف الموظف والأجر لم يتغير، CURRENT_FILE مقدّرة من الملف الحالي،
 * UNKNOWN غير معروفة لأن بدلات الملف الحالي أكبر من أجر ذلك الشهر.
 */
export type AllowancesSource = 'RECORD' | 'CURRENT_FILE' | 'UNKNOWN';

/**
 * هيكل الأجر الساري لشهر. الشامل وبدلاته من سجل الأجر نفسه؛ والأساسي والحوافز يُشتقان بنسبة الموظف كما في ملفه
 * (أو من السجل مباشرة لمن أجره مُدخَل بالمكوّنات). إن كان السجل هو الساري اليوم والأجر لم يتغير فالملف هو الأحدث:
 * تعديل البدلات وحدها لم يكن يكتب سجلاً قبل C-066. السجلات القديمة بلا مكوّنات تأخذ بدلات الملف الحالي مع علامة، ولا تُصفَّر بصمت.
 */
function structureFor(e: EmpRow, wage: number, rec: WageHistoryPoint | null, isCurrentRecord: boolean): { structure: WageStructure; allowancesSource: AllowancesSource } {
  const unchanged = Math.abs(wage - Number(e.base_salary)) < 0.005;
  const c = isCurrentRecord && unchanged ? null : rec?.components ?? null;
  if (e.wage_mode === 'COMPONENTS' && (c?.basic != null || unchanged)) {
    return {
      structure: computeWageStructure(c?.basic != null
        ? { mode: 'COMPONENTS', ...c }
        : {
            mode: 'COMPONENTS', basic: Number(e.basic_wage ?? 0), transport: Number(e.transport_allowance), other: Number(e.other_allowances),
            regularity: Number(e.regularity_incentive ?? 0), quality: Number(e.quality_incentive ?? 0),
          }),
      allowancesSource: 'RECORD',
    };
  }
  const recorded = c != null && (c.transport != null || c.other != null);
  let transport = Number((recorded ? c.transport : e.transport_allowance) ?? 0);
  let other = Number((recorded ? c.other : e.other_allowances) ?? 0);
  let allowancesSource: AllowancesSource = recorded || unchanged || transport + other === 0 ? 'RECORD' : 'CURRENT_FILE';
  if (transport + other > wage + 0.005) {
    transport = 0;
    other = 0;
    allowancesSource = 'UNKNOWN';
  }
  const pct = e.base_share_percent == null ? null : Number(e.base_share_percent);
  return { structure: computeWageStructure({ mode: 'COMPREHENSIVE', comprehensive: wage, transport, other, baseSharePercent: pct }), allowancesSource };
}

export type MonthDetail = {
  employeeId: string; employeeCode: string; fullName: string; year: number; month: number;
  currency: string; salaryPeriod: string; moneyComputed: boolean;
  service: { from: string; to: string; serviceDays: number; daysInMonth: number; fullMonth: boolean; hireDate: string | null; terminationDate: string | null };
  wage: { effectiveComprehensive: number; proratedComprehensive: number; basic: number; transport: number; other: number; regularity: number; quality: number; incentives: number; allowancesSource: AllowancesSource };
  attendance: { daysPresent: number; totalHours: number; lateMinutes: number; permissionMinutes: number; outsideServiceRecords: number };
  overtime: { hours: { day: number; night: number; holiday1: number; holiday2: number }; hourlyRate: number; workdayHours: number; amountByCategory: Record<string, number>; totalAmount: number };
  leaves: Array<{ date: string; code: string; reason: string | null; approvedBy: string | null; approvedOn: string | null }>;
  absence: { unauthorizedDays: number; dates: string[]; rule: string; wageDeduction: number; penaltyDeduction: number; totalDeduction: number };
  halfPay: { days: number; deduction: number };
  leaveBalance: { annualEntitlement: number | null; usedBefore: number; usedThisMonth: number; remainingBefore: number | null; remainingAfter: number | null; importedBalance?: boolean };
  totals: { totalDeductions: number; additions: number; remainingComprehensive: number; netEntitlement: number };
  /** قواعد فرع مصر لهذا الشهر. غير موجود حين لا قاعدة سارية، فيبقى الحساب واللقطة كما كانا. */
  egypt?: EgyptMonthDetail;
};

export type EgyptMonthDetail = {
  trial: boolean;
  late: { graceMinutes: number; countedMinutes: number; deduction: number };
  /** countedMinutes = المخصوم: المستخدم في الشهر ناقص المجاني. */
  permission: { usedMinutes: number; freeMinutes: number; countedMinutes: number; deduction: number };
  /** أيام لم تُحدد ورديتها بعد: تأخيرها لا يُخصم حتى يؤكدها الموظف. */
  shiftDecisions: string[];
  transport: { days: number; amount: number; unconfirmedSinglePunch: string[] };
  socialInsurance: number;
  incomeTax: number;
};

export async function computeMonthDetail(db: Db, companyId: string, employeeId: string, year: number, month: number, clip?: { from: string; to: string }): Promise<MonthDetail | null> {
  const e = await loadEmployee(db, companyId, employeeId);
  if (!e) return null;
  const from = `${year}-${pad(month)}-01`;
  const to = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  const histories = await loadWageHistories(db, companyId, [employeeId]);
  const history = histories.get(employeeId) ?? [];
  const wageRecord = pickEffectiveRecord(history, from);
  const effective = wageRecord?.wage ?? Number(e.base_salary);
  const svc = serviceInMonth(year, month, e.hire_date, e.termination_date);
  const prorated = proratedComprehensive(effective, svc);
  const { structure, allowancesSource } = structureFor(e, effective, wageRecord, wageRecord === pickEffectiveRecord(history, todayYmd()));
  const monthly = e.salary_period === 'monthly';

  const allDays = await loadDays(db, companyId, employeeId, from, to);
  const days = allDays.filter((d) => isWithinService(d.attendance_date, e.hire_date, e.termination_date));
  const outside = allDays.length - days.length;
  // الفترة المطلوبة داخل الشهر (إن وُجدت): الأرقام للأيام داخلها، أما ترتيب الغياب المتدرّج فيبقى بترتيب الشهر كاملاً.
  const inClip = (d: DayRow) => !clip || (d.attendance_date.slice(0, 10) >= clip.from && d.attendance_date.slice(0, 10) <= clip.to);
  const scoped = days.filter(inClip);

  const present = scoped.filter((d) => d.check_in_time || d.check_out_time);
  const hours = {
    day: scoped.reduce((n, d) => n + Number(d.ot_day_hours), 0), night: scoped.reduce((n, d) => n + Number(d.ot_night_hours), 0),
    holiday1: scoped.reduce((n, d) => n + Number(d.ot_holiday1_hours), 0), holiday2: scoped.reduce((n, d) => n + Number(d.ot_holiday2_hours), 0),
  };
  const workday = e.workday_hours != null ? Number(e.workday_hours) : 8;
  const ot = computeMonthlyOvertime({ DAY: hours.day, NIGHT: hours.night, HOLIDAY_X1: hours.holiday1, HOLIDAY_X2: hours.holiday2 }, monthly ? effective : 0, workday);

  const dayWage = monthly ? dayWageFromComprehensive(effective) : 0;
  const graduated = usesGraduatedAbsenceRule(year, month);
  const absentAll = days.filter((d) => d.status_code === 'UNAUTH_ABSENCE');
  const absentRows = absentAll.map((d, i) => ({ date: d.attendance_date.slice(0, 10), wage: dayWage, penalty: r2(dayWage * (graduated ? absencePenaltyFactor(i + 1) : 1)) })).filter((x) => inClip({ attendance_date: x.date } as DayRow));
  const absWage = r2(absentRows.reduce((n, x) => n + x.wage, 0));
  const absPenalty = r2(absentRows.reduce((n, x) => n + x.penalty, 0));
  const halfDays = scoped.filter((d) => d.status_code === 'SICK' || d.status_code === 'MARRIAGE').length;
  const halfDeduction = r2(halfDays * dayWage * 0.5);
  const leaveRows = scoped.filter((d) => d.status_code && ['ANNUAL', 'CASUAL', 'SICK', 'MARRIAGE', 'PERMITTED_ABSENCE', 'COMP_LEAVE', 'MISSION_LEAVE'].includes(d.status_code));

  // رصيد الإجازات: المستخدم قبل الشهر وفيه (س + ع + ج). الغياب «غ» لا يُخصم من الرصيد.
  const yearStart = `${year}-01-01`;
  const usedBeforeRes = await db.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM attendance_daily_records WHERE company_id=$1 AND employee_id=$2
        AND status_code = ANY($3::text[]) AND attendance_date >= $4::date AND attendance_date < $5::date`,
    [companyId, employeeId, LEAVE_BALANCE_CODES, yearStart, from],
  );
  const usedBefore = Number(usedBeforeRes.rows[0]?.n ?? 0);
  const usedThisMonth = scoped.filter((d) => d.status_code && LEAVE_BALANCE_CODES.includes(d.status_code)).length;
  const hire = e.hire_date && e.hire_date >= '1990-01-01' ? e.hire_date.slice(0, 10) : null;
  const adjRes = await db.query<{ d: string }>(`SELECT COALESCE(SUM(days),0)::text AS d FROM leave_balance_adjustments WHERE company_id=$1 AND employee_id=$2 AND year=$3`, [companyId, employeeId, year]);
  const adjustment = Number(adjRes.rows[0]?.d ?? 0);
  const baseEntitlement = hire
    ? computeAnnualLeaveBalance({ hireDate: hire, year, birthDate: e.birth_date?.slice(0, 10) ?? null, tenYearsInsuranceDate: tenYearsInsuranceDateFrom(e.insurance_start_date?.slice(0, 10) ?? null) }).days
    : null;
  let entitlement = baseEntitlement == null ? null : baseEntitlement + adjustment;
  let usedBeforeFinal = usedBefore;
  let usedThisMonthFinal = usedThisMonth;
  // رصيد مستورد معتمد لهذه السنة: يحلّ محلّ حسبة الاستحقاق؛ الحركات المستوردة حتى history_through والحضور بعده فقط (بلا خصم مزدوج).
  const imp = await computeEmployeeLeaveSummary(db, companyId, employeeId, year);
  if (imp.imported) {
    const histThrough = imp.historyThrough ?? `${year - 1}-12-31`;
    let impBefore = 0, impThis = 0;
    for (let m = 1; m <= 12; m++) { const x = imp.monthlyUsed[String(m)]; const v = (x?.a ?? 0) + (x?.c ?? 0); if (m < month) impBefore += v; else if (m === month) impThis = v; }
    const sysCount = async (fromD: string, toD: string) => Number((await db.query<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM attendance_daily_records WHERE company_id=$1 AND employee_id=$2 AND status_code = ANY($3::text[]) AND attendance_date > $4::date AND attendance_date >= $5::date AND attendance_date < $6::date`,
      [companyId, employeeId, LEAVE_BALANCE_CODES, histThrough, fromD, toD])).rows[0]?.n ?? 0);
    const nextMonthStart = month === 12 ? `${year + 1}-01-01` : `${year}-${pad(month + 1)}-01`;
    usedBeforeFinal = impBefore + (await sysCount(yearStart, from));
    usedThisMonthFinal = impThis + (await sysCount(from, nextMonthStart));
    entitlement = imp.totalEntitlement;
  }

  const prorationLoss = clip ? 0 : r2(effective - prorated);
  const rules = await loadMonthRules(db, companyId, year, month);
  const egypt = rules.server
    ? await computeEgyptMonth(db, companyId, e, { from, to, days: scoped, rules, monthly, wholeMonth: !clip, hourlyRate: monthly ? hourlyRateFromComprehensive(effective, workday) : 0 })
    : null;
  const attendanceDeductions = r2(absWage + absPenalty + halfDeduction + (egypt ? egypt.late.deduction + egypt.permission.deduction : 0));
  // مع قاعدة التأخير: مجموع الكشف من الأيام التي يُحسب فيها التأخير فقط، كما في المراجعة الشهرية.
  const lateDays = rules.late
    ? scoped.filter((d) => isLateDay({ dayType: d.day_type, statusCode: d.status_code, date: d.attendance_date }, resolveRestDay(e.weekly_rest_day, e.branch_rest_day)))
    : scoped;
  const statutory = egypt ? r2(egypt.socialInsurance + egypt.incomeTax) : 0;
  const additions = r2(ot.totalAmount + (egypt?.transport.amount ?? 0));
  const totalDeductions = r2(attendanceDeductions + (monthly ? prorationLoss : 0) + statutory);
  const remaining = r2(Math.max(0, (monthly ? prorated : 0) - attendanceDeductions));
  return {
    employeeId, employeeCode: e.employee_code, fullName: e.full_name, year, month, currency: e.currency_code, salaryPeriod: e.salary_period, moneyComputed: monthly,
    service: { from: svc.from, to: svc.to, serviceDays: svc.serviceDays, daysInMonth: svc.daysInMonth, fullMonth: svc.fullMonth, hireDate: e.hire_date?.slice(0, 10) ?? null, terminationDate: e.termination_date?.slice(0, 10) ?? null },
    wage: { effectiveComprehensive: r2(effective), proratedComprehensive: r2(prorated), basic: structure.basic, transport: structure.transport, other: structure.other, regularity: structure.regularity, quality: structure.quality, incentives: structure.incentives, allowancesSource },
    attendance: {
      daysPresent: present.length, totalHours: r2(scoped.reduce((n, d) => n + Number(d.total_hours), 0)),
      lateMinutes: r2(lateDays.reduce((n, d) => n + Number(d.late_minutes), 0)), permissionMinutes: r2(lateDays.reduce((n, d) => n + Number(d.permission_minutes), 0)),
      outsideServiceRecords: outside,
    },
    overtime: { hours, hourlyRate: ot.hourlyRate, workdayHours: workday, amountByCategory: ot.amountByCategory, totalAmount: ot.totalAmount },
    leaves: leaveRows.map((d) => ({ date: d.attendance_date.slice(0, 10), code: d.status_code!, reason: d.leave_reason ?? d.edit_reason, approvedBy: d.leave_approved_by, approvedOn: d.leave_approved_on?.slice(0, 10) ?? null })),
    absence: {
      unauthorizedDays: absentRows.length, dates: absentRows.map((x) => x.date),
      rule: graduated ? 'GRADUATED' : 'LEGACY_FLAT_2', wageDeduction: absWage, penaltyDeduction: absPenalty, totalDeduction: r2(absWage + absPenalty),
    },
    halfPay: { days: halfDays, deduction: halfDeduction },
    leaveBalance: {
      annualEntitlement: entitlement, usedBefore: usedBeforeFinal, usedThisMonth: usedThisMonthFinal, importedBalance: imp.imported,
      remainingBefore: entitlement == null ? null : entitlement - usedBeforeFinal, remainingAfter: entitlement == null ? null : entitlement - usedBeforeFinal - usedThisMonthFinal,
    },
    totals: { totalDeductions, additions, remainingComprehensive: remaining, netEntitlement: egypt ? Math.max(0, r2(remaining + additions - statutory)) : r2(remaining + ot.totalAmount) },
    ...(egypt ? { egypt } : {}),
  };
}

/** C-100 وC-101 وC-104: تأخير وإذن وبدل انتقال يومي وتأمين وضريبة لشهر في فرع مصر. */
async function computeEgyptMonth(
  db: Db, companyId: string, e: EmpRow,
  m: { from: string; to: string; days: DayRow[]; rules: { late: boolean; graceMinutes: number; freePermissionMinutes: number; trial: boolean }; monthly: boolean; wholeMonth: boolean; hourlyRate: number },
): Promise<EgyptMonthDetail> {
  const restDay = resolveRestDay(e.weekly_rest_day, e.branch_rest_day);
  const amounts = await loadDatedAmounts(db, companyId, e.id);
  let late = 0, permission = 0;
  const shiftDecisions: string[] = [];
  if (m.rules.late) {
    const ctx = await loadShiftContext(db, companyId);
    const assigned = await loadAssignments(db, companyId, m.from, m.to, [e.id]);
    for (const d of m.days) {
      const date = d.attendance_date.slice(0, 10);
      if (!isLateDay({ dayType: d.day_type, statusCode: d.status_code, date }, restDay)) continue;
      if (d.needs_shift_decision) shiftDecisions.push(date);
      const { times } = resolveDayShift(ctx, { date, checkIn: d.check_in_time, confirmedId: d.shift_type_id, assignedId: assigned(e.id, date), baseId: e.shift_type_id });
      const counted = countedMinutes({
        late: Number(d.late_minutes), permission: Number(d.permission_minutes),
        earlyLeave: times && d.check_out_time ? Math.max(0, clockDiff(d.check_out_time, times.end)) : 0,
      }, m.rules.graceMinutes);
      late += counted.late;
      permission += counted.permission;
    }
  }
  // المجاني على مجموع الشهر لا على اليوم، فترتيب الأيام لا يغيّر النتيجة.
  const chargedPermission = Math.max(0, permission - m.rules.freePermissionMinutes);
  let transportDays = 0, transportAmount = 0;
  const unconfirmedSinglePunch: string[] = [];
  for (const d of m.days) {
    const date = d.attendance_date.slice(0, 10);
    const rate = amountOn(amounts, 'DAILY_TRANSPORT', date);
    // «الغياب والإجازة والراحة بلا بدل»، ولو حضر يوم راحته.
    if (!(rate > 0) || d.status_code || d.day_type === 'REST' || isWeeklyRestDate(date, restDay) || !(d.check_in_time || d.check_out_time)) continue;
    if (!(d.check_in_time && d.check_out_time) && !d.single_punch_confirmed) { unconfirmedSinglePunch.push(date); continue; }
    transportDays++;
    transportAmount += rate;
  }
  const monthlyAmount = (kind: 'SOCIAL_INSURANCE' | 'INCOME_TAX') => (m.wholeMonth && m.monthly ? r2(amountOn(amounts, kind, m.from)) : 0);
  return {
    trial: m.rules.trial,
    late: { graceMinutes: m.rules.graceMinutes, countedMinutes: r2(late), deduction: r2((late / 60) * m.hourlyRate) },
    permission: { usedMinutes: r2(permission), freeMinutes: m.rules.freePermissionMinutes, countedMinutes: r2(chargedPermission), deduction: r2((chargedPermission / 60) * m.hourlyRate) },
    shiftDecisions,
    transport: { days: transportDays, amount: r2(transportAmount), unconfirmedSinglePunch },
    socialInsurance: monthlyAmount('SOCIAL_INSURANCE'), incomeTax: monthlyAmount('INCOME_TAX'),
  };
}

export type PeriodSummary = {
  employee: { id: string; code: string; name: string; department: string | null; age: number | null; nationalId: string | null; hireDate: string | null; terminationDate: string | null };
  currency: string;
  from: string; to: string;
  cards: {
    daysPresent: number; totalHours: number; overtimeHours: number; overtimeAmount: number; lateMinutes: number; permissionMinutes: number;
    leaveUsed: number; leaveRemaining: number | null; unauthorizedAbsenceDays: number; absenceWageDeduction: number; penaltyDeduction: number; halfPayDeduction: number;
  };
  months: Array<{ year: number; month: number; daysPresent: number; unauthorizedDays: number; absenceWage: number; penalty: number; overtimeAmount: number }>;
  daily: Array<{ date: string; checkIn: string | null; checkOut: string | null; hours: number; late: number; permission: number; dayType: string; status: string | null; weeklyRest: boolean; overtimeHours: number; note: string | null }>;
};

/** ملخص موظف لفترة: بطاقات + تفصيل شهري + السجل اليومي (يُجمَّع شهراً بشهر لأن الجزاء المتدرّج يبدأ من جديد كل شهر). */
export async function computeEmployeePeriodSummary(db: Db, companyId: string, employeeId: string, from: string, to: string): Promise<PeriodSummary | null> {
  const e = await loadEmployee(db, companyId, employeeId);
  if (!e) return null;
  const months: PeriodSummary['months'] = [];
  const cards = { daysPresent: 0, totalHours: 0, overtimeHours: 0, overtimeAmount: 0, lateMinutes: 0, permissionMinutes: 0, leaveUsed: 0, leaveRemaining: null as number | null, unauthorizedAbsenceDays: 0, absenceWageDeduction: 0, penaltyDeduction: 0, halfPayDeduction: 0 };
  const [fy, fm] = from.split('-').map(Number);
  const [ty, tm] = to.split('-').map(Number);
  let lastDetail: MonthDetail | null = null;
  for (let y = fy, m = fm; y < ty || (y === ty && m <= tm); m === 12 ? (y++, (m = 1)) : m++) {
    const mFrom = `${y}-${pad(m)}-01`;
    const mTo = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
    const d = await computeMonthDetail(db, companyId, employeeId, y, m, { from: from > mFrom ? from : mFrom, to: to < mTo ? to : mTo });
    if (!d) continue;
    lastDetail = d;
    months.push({ year: y, month: m, daysPresent: d.attendance.daysPresent, unauthorizedDays: d.absence.unauthorizedDays, absenceWage: d.absence.wageDeduction, penalty: d.absence.penaltyDeduction, overtimeAmount: d.overtime.totalAmount });
    cards.daysPresent += d.attendance.daysPresent; cards.totalHours += d.attendance.totalHours;
    cards.overtimeHours += d.overtime.hours.day + d.overtime.hours.night + d.overtime.hours.holiday1 + d.overtime.hours.holiday2; cards.overtimeAmount += d.overtime.totalAmount;
    cards.lateMinutes += d.attendance.lateMinutes; cards.permissionMinutes += d.attendance.permissionMinutes;
    cards.leaveUsed += d.leaveBalance.usedThisMonth; cards.unauthorizedAbsenceDays += d.absence.unauthorizedDays;
    cards.absenceWageDeduction += d.absence.wageDeduction; cards.penaltyDeduction += d.absence.penaltyDeduction; cards.halfPayDeduction += d.halfPay.deduction;
  }
  cards.leaveRemaining = lastDetail?.leaveBalance.remainingAfter ?? null;
  const rows = (await loadDays(db, companyId, employeeId, from, to)).filter((d) => isWithinService(d.attendance_date, e.hire_date, e.termination_date));
  return {
    employee: { id: e.id, code: e.employee_code, name: e.full_name, department: e.department, age: ageOn(e.birth_date, to), nationalId: e.national_id, hireDate: e.hire_date?.slice(0, 10) ?? null, terminationDate: e.termination_date?.slice(0, 10) ?? null },
    currency: (e.currency_code || lastDetail?.currency || 'USD').toUpperCase(),
    from, to,
    cards: {
      ...cards, totalHours: r2(cards.totalHours), overtimeHours: r2(cards.overtimeHours), overtimeAmount: r2(cards.overtimeAmount), lateMinutes: r2(cards.lateMinutes), permissionMinutes: r2(cards.permissionMinutes),
      absenceWageDeduction: r2(cards.absenceWageDeduction), penaltyDeduction: r2(cards.penaltyDeduction), halfPayDeduction: r2(cards.halfPayDeduction),
    },
    months,
    daily: rows.map((d) => ({
      date: d.attendance_date.slice(0, 10), checkIn: d.check_in_time?.slice(0, 5) ?? null, checkOut: d.check_out_time?.slice(0, 5) ?? null, hours: Number(d.total_hours),
      late: Number(d.late_minutes), permission: Number(d.permission_minutes), dayType: d.day_type, status: d.status_code,
      weeklyRest: isWeeklyRestDate(d.attendance_date, resolveRestDay(e.weekly_rest_day, e.branch_rest_day)),
      overtimeHours: r2(Number(d.ot_day_hours) + Number(d.ot_night_hours) + Number(d.ot_holiday1_hours) + Number(d.ot_holiday2_hours)), note: d.leave_reason ?? d.edit_reason,
    })),
  };
}
