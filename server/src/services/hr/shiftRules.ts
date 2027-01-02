import type { Pool, PoolClient } from 'pg';
import { loadEgyptSettings, loadMonthRules, monthEnd, monthStart, rulesFor } from './egyptRules.js';
import { isWeeklyRestDate, resolveRestDay, sqlIsWeeklyRest } from './weeklyRest.js';

/** C-099 وC-100: وردية اليوم، ودقائق التأخير منها. */
type Db = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export type ShiftTimes = { start: string; end: string };
export type ShiftContext = {
  shifts: Map<string, { base: ShiftTimes; schedules: Array<ShiftTimes & { from: string }> }>;
};

const toMin = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
/** الفرق بالدقائق من a إلى b على مدار الساعة، بين -720 و720: 23:30 إلى 00:05 = 35. */
export function clockDiff(a: string, b: string): number {
  return ((((toMin(b) - toMin(a) + 720) % 1440) + 1440) % 1440) - 720;
}

export async function loadShiftContext(db: Db, companyId: string): Promise<ShiftContext> {
  const shifts: ShiftContext['shifts'] = new Map();
  const t = await db.query(`SELECT id, start_time::text AS s, end_time::text AS e FROM attendance_shift_types WHERE company_id=$1`, [companyId]);
  for (const r of t.rows) shifts.set(r.id, { base: { start: r.s, end: r.e }, schedules: [] });
  const sch = await db.query(
    `SELECT shift_type_id, effective_from::text AS f, start_time::text AS s, end_time::text AS e FROM attendance_shift_schedules WHERE company_id=$1 ORDER BY effective_from`, [companyId]);
  for (const r of sch.rows) shifts.get(r.shift_type_id)?.schedules.push({ from: r.f, start: r.s, end: r.e });
  return { shifts };
}

/** مواعيد الوردية كما كانت في ذلك اليوم. */
export function shiftTimesOn(ctx: ShiftContext, shiftId: string, date: string): ShiftTimes | null {
  const s = ctx.shifts.get(shiftId);
  return s ? s.schedules.filter((x) => x.from <= date).at(-1) ?? s.base : null;
}

/** دخول ضمن ساعتين من بداية الوردية الأساسية يُحسب عليها. أبعد من ذلك: أقرب وردية اقتراح ينتظر قرار الموظف. */
export const BASE_SHIFT_WINDOW_MINUTES = 120;

export type DayShift = { shiftId: string | null; times: ShiftTimes | null; needsDecision: boolean; suggestedId: string | null };

export function resolveDayShift(
  ctx: ShiftContext, day: { date: string; checkIn: string | null; confirmedId: string | null; assignedId: string | null; baseId: string | null },
): DayShift {
  const fixed = [day.confirmedId, day.assignedId].find((id) => id && ctx.shifts.has(id)) ?? null;
  const settled = (id: string | null): DayShift => ({ shiftId: id, times: id ? shiftTimesOn(ctx, id, day.date) : null, needsDecision: false, suggestedId: null });
  if (fixed) return settled(fixed);
  const base = day.baseId && ctx.shifts.has(day.baseId) ? day.baseId : null;
  if (!day.checkIn) return settled(base);
  if (base && Math.abs(clockDiff(shiftTimesOn(ctx, base, day.date)!.start, day.checkIn)) <= BASE_SHIFT_WINDOW_MINUTES) return settled(base);
  let suggestedId: string | null = null, best = Infinity;
  for (const id of ctx.shifts.keys()) {
    const gap = Math.abs(clockDiff(shiftTimesOn(ctx, id, day.date)!.start, day.checkIn));
    if (gap < best || (gap === best && id === base)) { best = gap; suggestedId = id; }
  }
  if (suggestedId === base) return settled(base);
  return { shiftId: null, times: null, needsDecision: true, suggestedId };
}

/** أيام يُحسب فيها التأخير والإذن: يوم عمل بلا حالة (إجازة أو غياب أو راحة) وليس راحة أسبوعية. */
export const isLateDay = (d: { dayType: string; statusCode: string | null; date: string }, restDay: number | null) =>
  d.dayType === 'WORK' && !d.statusCode && !isWeeklyRestDate(d.date, restDay);

export function dailyLateMinutes(times: ShiftTimes | null, checkIn: string | null): number {
  return times && checkIn ? Math.max(0, clockDiff(times.start, checkIn)) : 0;
}

/**
 * التأخير المخصوم والإذن المخصوم ليوم واحد. الإذن يُخصم كله، ويغطي الانصراف المبكر أولاً، وما يزيد منه يغطي التأخير:
 * فلا تُخصم الدقيقة مرتين. التأخير حتى السماح بلا خصم، وما زاد عنه يُخصم كله.
 */
export function countedMinutes(d: { late: number; permission: number; earlyLeave: number }, grace: number): { late: number; permission: number } {
  const permission = Math.max(0, d.permission);
  const late = Math.max(0, d.late - Math.max(0, permission - Math.max(0, d.earlyLeave)));
  return { late: late > grace ? late : 0, permission };
}

/** تعيينات الوردية لفترة: آخر تعيين أُدخل هو الساري. */
export async function loadAssignments(db: Db, companyId: string, from: string, to: string, employeeIds?: string[]) {
  const r = await db.query(
    `SELECT employee_id, shift_type_id, date_from::text AS f, date_to::text AS t FROM attendance_shift_assignments
      WHERE company_id=$1 AND date_from <= $3::date AND date_to >= $2::date AND ($4::uuid[] IS NULL OR employee_id = ANY($4::uuid[])) ORDER BY seq`,
    [companyId, from, to, employeeIds ?? null]);
  return (employeeId: string, date: string): string | null =>
    r.rows.filter((x) => x.employee_id === employeeId && x.f <= date && x.t >= date).at(-1)?.shift_type_id ?? null;
}

/**
 * راتب الشهر خرج: مسير مؤكد أو مدفوع، أو دفع فردي بعد نهاية الشهر. دفعة على الحساب خلال الشهر لا تقفله،
 * لأن باقي أيامه لم تُحسب بعد. للأجر الشهري وحده: مسير أسبوع لا يقفل باقي الشهر. d = سجل الحضور (company_id وemployee_id وattendance_date).
 */
export const sqlSalaryPaid = (d = 'd') =>
  `EXISTS (SELECT 1 FROM payroll_run_lines pl JOIN payroll_runs pr ON pr.id=pl.payroll_run_id AND pr.company_id=pl.company_id
       JOIN payroll_employees pe ON pe.id=pl.employee_id AND pe.company_id=pl.company_id AND pe.salary_period='monthly'
     WHERE pl.company_id=${d}.company_id AND pl.employee_id=${d}.employee_id AND pr.status IN ('CONFIRMED','PAID')
       AND pr.period_year=EXTRACT(YEAR FROM ${d}.attendance_date) AND pr.period_month=EXTRACT(MONTH FROM ${d}.attendance_date)
       AND (pr.payroll_no NOT LIKE 'PR-EMP-%' OR pr.paid_at::date >= (date_trunc('month', ${d}.attendance_date) + interval '1 month')::date))`;

/** هل خرج راتب شهر هذا اليوم للموظف؟ خارج قواعد مصر: false دائماً، فلا يُمنع شيء كان مسموحاً. */
export async function isSalaryPaid(db: Db, companyId: string, employeeId: string, date: string): Promise<boolean> {
  if (!(await loadMonthRules(db, companyId, Number(date.slice(0, 4)), Number(date.slice(5, 7)))).server) return false;
  return (await db.query(`SELECT 1 FROM (SELECT $1::uuid AS company_id, $2::uuid AS employee_id, $3::date AS attendance_date) d WHERE ${sqlSalaryPaid()}`, [companyId, employeeId, date])).rows.length > 0;
}

/** بصمة واحدة غير مؤكدة في يوم عمل لموظف له بدل انتقال لليوم. d = سجل الحضور، e = الموظف. */
export const SQL_SINGLE_PUNCH = `(d.status_code IS NULL AND d.day_type <> 'REST' AND ${sqlIsWeeklyRest('d.attendance_date')} IS NOT TRUE AND NOT d.single_punch_confirmed AND (d.check_in_time IS NULL) <> (d.check_out_time IS NULL)
  AND COALESCE((SELECT a.amount FROM employee_dated_amounts a WHERE a.company_id=d.company_id AND a.employee_id=d.employee_id AND a.kind='DAILY_TRANSPORT'
                  AND a.effective_from <= d.attendance_date ORDER BY a.effective_from DESC, a.seq DESC LIMIT 1),0) > 0)`;

/** عدد أيام «بدها قرار» لموظفي شهر، ما عدا المعتمد: يُعرض قبل تأكيد المسير. */
export async function pendingDecisionDays(db: Db, companyId: string, year: number, month: number, employeeIds: string[]): Promise<number> {
  const r = await db.query(
    `SELECT count(*)::int AS n FROM attendance_daily_records d JOIN payroll_employees e ON e.id=d.employee_id AND e.company_id=d.company_id
      WHERE d.company_id=$1 AND d.employee_id = ANY($2::uuid[]) AND d.attendance_date BETWEEN $3::date AND $4::date
        AND (d.needs_shift_decision OR ${SQL_SINGLE_PUNCH})
        AND NOT EXISTS (SELECT 1 FROM monthly_attendance_reviews m WHERE m.company_id=d.company_id AND m.employee_id=d.employee_id AND m.status='APPROVED' AND m.period_year=$5 AND m.period_month=$6)`,
    [companyId, employeeIds, monthStart(year, month), monthEnd(year, month), year, month]);
  return Number(r.rows[0]?.n ?? 0);
}

/**
 * يعيد حساب التأخير المخزن وعلامة «بدها قرار» لأيام فترة. يتجاوز: الأشهر بلا قاعدة، والأشهر المعتمدة أو التي خرج راتبها،
 * والتأخير المكتوب يدوياً (ومنه ما كُتب قبل وجود القاعدة).
 */
export async function recomputeLate(db: Db, companyId: string, scope: { from: string; to: string; employeeIds?: string[] }): Promise<number> {
  const settings = await loadEgyptSettings(db, companyId);
  if (!settings?.versions.some((v) => v.lateEnabled)) return 0;
  const rows = (await db.query(
    `SELECT d.id, d.employee_id, d.attendance_date::text AS date, d.check_in_time::text AS check_in, d.late_minutes::text AS late, d.late_source,
            d.day_type, d.status_code, d.shift_type_id, d.suggested_shift_type_id, d.needs_shift_decision, e.shift_type_id AS base_id, e.weekly_rest_day,
            (SELECT hs.default_weekly_rest_day FROM hr_settings hs WHERE hs.company_id = d.company_id) AS branch_rest_day
       FROM attendance_daily_records d JOIN payroll_employees e ON e.id = d.employee_id AND e.company_id = d.company_id
      WHERE d.company_id=$1 AND d.attendance_date BETWEEN $2::date AND $3::date AND ($4::uuid[] IS NULL OR d.employee_id = ANY($4::uuid[]))
        AND NOT EXISTS (SELECT 1 FROM monthly_attendance_reviews m WHERE m.company_id=d.company_id AND m.employee_id=d.employee_id AND m.status='APPROVED'
              AND m.period_year=EXTRACT(YEAR FROM d.attendance_date) AND m.period_month=EXTRACT(MONTH FROM d.attendance_date))
        AND NOT ${sqlSalaryPaid()}`,
    [companyId, scope.from, scope.to, scope.employeeIds ?? null])).rows;
  if (!rows.length) return 0;
  const ctx = await loadShiftContext(db, companyId);
  const assigned = await loadAssignments(db, companyId, scope.from, scope.to, scope.employeeIds);
  const ids: string[] = [], lates: number[] = [], sources: Array<string | null> = [], needs: boolean[] = [], suggested: Array<string | null> = [];
  for (const r of rows) {
    if (!rulesFor(settings, Number(r.date.slice(0, 4)), Number(r.date.slice(5, 7))).late) continue;
    const counted = isLateDay({ dayType: r.day_type, statusCode: r.status_code, date: r.date }, resolveRestDay(r.weekly_rest_day, r.branch_rest_day));
    const shift = resolveDayShift(ctx, { date: r.date, checkIn: r.check_in, confirmedId: r.shift_type_id, assignedId: assigned(r.employee_id, r.date), baseId: r.base_id });
    const manual = r.late_source === 'MANUAL' || (r.late_source == null && Number(r.late) > 0);
    const late = manual ? Number(r.late) : counted ? dailyLateMinutes(shift.times, r.check_in) : 0;
    const source = manual ? 'MANUAL' : 'AUTO';
    const need = counted && !manual && shift.needsDecision;
    const suggestion = need ? shift.suggestedId : null;
    if (late === Number(r.late) && source === r.late_source && need === r.needs_shift_decision && suggestion === r.suggested_shift_type_id) continue;
    ids.push(r.id); lates.push(late); sources.push(source); needs.push(need); suggested.push(suggestion);
  }
  if (ids.length) {
    await db.query(
      `UPDATE attendance_daily_records d SET late_minutes=x.late, late_source=x.src, needs_shift_decision=x.need, suggested_shift_type_id=x.sug, updated_at=now()
         FROM unnest($2::uuid[], $3::numeric[], $4::text[], $5::boolean[], $6::uuid[]) AS x(id, late, src, need, sug)
        WHERE d.id=x.id AND d.company_id=$1`, [companyId, ids, lates, sources, needs, suggested]);
  }
  return ids.length;
}

// ───── إدارة الورديات ─────
/** ورديات مصر الأربع: تُضاف بزر من الشاشة، والموجود بكوده أو بمواعيده يُترك كما هو. */
export const EGYPT_SHIFTS = [
  { code: 'EG-1', name: 'الوردية الأولى', start: '07:30', end: '15:30', crosses: false },
  { code: 'EG-2', name: 'الوردية الثانية', start: '15:30', end: '23:30', crosses: false },
  { code: 'EG-3', name: 'وردية الليل', start: '23:30', end: '07:30', crosses: true },
  { code: 'EG-ADM', name: 'الإدارة', start: '08:00', end: '16:30', crosses: false },
] as const;

export async function addEgyptShifts(db: Db, companyId: string): Promise<{ added: string[]; skipped: string[] }> {
  const added: string[] = [], skipped: string[] = [];
  for (const s of EGYPT_SHIFTS) {
    const r = await db.query(
      `INSERT INTO attendance_shift_types (company_id, code, name, start_time, end_time, crosses_midnight)
       SELECT $1,$2,$3,$4::time,$5::time,$6
        WHERE NOT EXISTS (SELECT 1 FROM attendance_shift_types t WHERE t.company_id=$1 AND (t.code=$2 OR (t.start_time=$4::time AND t.end_time=$5::time)))
       RETURNING id`, [companyId, s.code, s.name, s.start, s.end, s.crosses]);
    (r.rows.length ? added : skipped).push(s.name);
  }
  return { added, skipped };
}
