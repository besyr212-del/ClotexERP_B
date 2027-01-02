import type { Pool, PoolClient } from 'pg';
import type { JwtPayload } from '../../middleware/auth.js';
import { todayYmd } from '../../utils/businessDate.js';
import { missingAttendanceDates } from '../attendanceService.js';
import { canApproveLeaves, canReadAttendance, oldestFirst, pendingAdvancesFor, pendingLeavesFor, type ManagerDecision } from '../managerHomeService.js';
import { loadEgyptSettings, rulesFor, type EgyptSettings } from './egyptRules.js';
import { computeDailyAlerts, type DailyAlerts } from './hrInsights.js';
import { isReviewRequired } from './hrSettings.js';
import { leaveRequestsEnabled, listLeaveRequests } from './leaveRequestService.js';
import { pendingDecisionDays } from './shiftRules.js';

/** C-109: لوحة الموارد البشرية لفرع مصر. كل قسم لمن يملك صلاحيته، ورواتب الشهر حالة بلا أي مبلغ. */
type Db = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;
const has = (u: JwtPayload, code: string) => u.role === 'admin' || u.permissions.includes(code);
export const canSeeHrHome = (u: JwtPayload) => canReadAttendance(u) || ['payroll.view', 'advances.view', 'advances.review', 'advances.approve'].some((c) => has(u, c));

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
/** الراتب المقبوض هذا الشهر هو راتب الشهر السابق (كما في paydayReminder). */
const monthBefore = (d: string) => { const p = addDays(`${d.slice(0, 7)}-01`, -1); return { year: Number(p.slice(0, 4)), month: Number(p.slice(5, 7)), period: p.slice(0, 7), lastDay: p }; };

export type HrPending = Omit<ManagerDecision, 'kind'> & {
  kind: 'LEAVE_REQUEST' | 'ADVANCE' | 'TIMESHEETS' | 'PAYROLL_RUN'; step?: 'REVIEW' | 'APPROVE';
  /** TIMESHEETS: سطر واحد لكل الموظفين الجاهزين، وPAYROLL_RUN: عدد موظفي المسير. */
  count?: number; period?: string;
};

/** موظفون انتهى شهرهم بلا يوم ناقص ولا يوم «بدها قرار» ولم يُعتمد كشفهم، ورُوجع إن كانت المراجعة شرطاً. */
async function readyTimesheets(db: Db, companyId: string, year: number, month: number, lastDay: string): Promise<number> {
  const first = `${lastDay.slice(0, 7)}-01`;
  const required = await isReviewRequired(db as never, companyId);
  const emps = (await db.query<{ id: string }>(
    `SELECT e.id FROM payroll_employees e LEFT JOIN monthly_attendance_reviews m ON m.company_id=e.company_id AND m.employee_id=e.id AND m.period_year=$2 AND m.period_month=$3
      WHERE e.company_id=$1 AND e.status='ACTIVE' AND (e.hire_date IS NULL OR e.hire_date <= $4::date) AND (e.termination_date IS NULL OR e.termination_date >= $5::date)
        AND COALESCE(m.status,'DRAFT')<>'APPROVED' AND (NOT $6::boolean OR m.reviewed_at IS NOT NULL)`, [companyId, year, month, lastDay, first, required])).rows.map((r) => r.id);
  if (!emps.length) return 0;
  const missing = await missingAttendanceDates(db as never, companyId, year, month);
  const full = emps.filter((id) => !missing.get(id)?.length);
  if (!full.length || (await pendingDecisionDays(db, companyId, year, month, full)) === 0) return full.length;
  let n = 0;
  for (const id of full) if ((await pendingDecisionDays(db, companyId, year, month, [id])) === 0) n++;
  return n;
}

export type PayrollMonthState = 'TRIAL' | 'TRIAL_CLOSED' | 'NOT_STARTED' | 'AWAITING_REVIEW' | 'AWAITING_APPROVAL' | 'AWAITING_PAYMENT' | 'PARTIALLY_PAID' | 'PAID';
/** الحالة والعدد فقط. */
async function payrollMonth(db: Db, companyId: string, settings: EgyptSettings | null, m: ReturnType<typeof monthBefore>) {
  const args = [companyId, m.year, m.month];
  if (rulesFor(settings, m.year, m.month).trial) {
    const closed = (await db.query(`SELECT 1 FROM payroll_trial_closures WHERE company_id=$1 AND period_year=$2 AND period_month=$3`, args)).rows.length > 0;
    return { period: m.period, state: (closed ? 'TRIAL_CLOSED' : 'TRIAL') as PayrollMonthState };
  }
  const r = (await db.query<{ unreviewed: number; reviewed: number; confirmed: number; paid: number; employees: number }>(
    `SELECT count(*) FILTER (WHERE status='DRAFT' AND reviewed_at IS NULL)::int AS unreviewed, count(*) FILTER (WHERE status='DRAFT' AND reviewed_at IS NOT NULL)::int AS reviewed,
            count(*) FILTER (WHERE status='CONFIRMED')::int AS confirmed,
            (SELECT count(DISTINCT l.employee_id)::int FROM payroll_run_lines l JOIN payroll_runs p ON p.id=l.payroll_run_id AND p.company_id=l.company_id JOIN payroll_employees e ON e.id=l.employee_id AND e.company_id=l.company_id AND e.is_active
              WHERE p.company_id=$1 AND p.period_year=$2 AND p.period_month=$3 AND p.status='PAID') AS paid,
            (SELECT count(*)::int FROM payroll_employees e WHERE e.company_id=$1 AND e.is_active AND (e.hire_date IS NULL OR e.hire_date <= $4::date)) AS employees
       FROM payroll_runs WHERE company_id=$1 AND period_year=$2 AND period_month=$3`, [...args, m.lastDay])).rows[0]!;
  const state: PayrollMonthState = r.unreviewed ? 'AWAITING_REVIEW' : r.reviewed ? 'AWAITING_APPROVAL' : r.confirmed ? 'AWAITING_PAYMENT'
    : !r.paid ? 'NOT_STARTED' : r.paid < r.employees ? 'PARTIALLY_PAID' : 'PAID';
  return { period: m.period, state, paidEmployees: r.paid, employees: r.employees };
}

/** موعد القبض ضمن الأيام السبعة القادمة. شهر تجريبي: بلا موعد، فالصرف من الإكسل. */
function paydayWithin(settings: EgyptSettings | null, today: string, last: string) {
  if (!settings?.paydayDay) return null;
  for (let d = today; d <= last; d = addDays(d, 1)) {
    if (Number(d.slice(8)) !== settings.paydayDay) continue;
    const m = monthBefore(d);
    return rulesFor(settings, m.year, m.month).trial ? { trial: true as const, period: m.period } : { trial: false as const, period: m.period, dueDate: d, daysLeft: Math.round((Date.parse(d) - Date.parse(today)) / 86400000) };
  }
  return null;
}

const COUNTED = ['present', 'absent', 'onLeave', 'rest', 'notRecorded'] as const;

export async function getHrHome(db: Db, u: JwtPayload) {
  if (!(await leaveRequestsEnabled(db, u.companyId))) return { enabled: false as const };
  const today = todayYmd(), weekEnd = addDays(today, 6), last = monthBefore(today), co = u.companyId;
  const settings = await loadEgyptSettings(db, co);
  const trial = rulesFor(settings, last.year, last.month).trial;

  const pending: HrPending[] = [...(await pendingLeavesFor(db, u)), ...(await pendingAdvancesFor(db, u, true))] as HrPending[];
  const plain = { party: null, detail: null, by: null, quickApprove: false };
  if (canApproveLeaves(u)) { // اعتماد الكشف بالصلاحية نفسها: attendance.approve
    const n = await readyTimesheets(db, co, last.year, last.month, last.lastDay);
    if (n) pending.push({ ...plain, kind: 'TIMESHEETS', id: last.period, no: last.period, at: addDays(last.lastDay, 1), href: '/hr/monthly-review', count: n, period: last.period });
  }
  if (has(u, 'payroll.review')) {
    const runs = (await db.query(
      `SELECT r.id, r.payroll_no, r.period_year AS y, r.period_month AS m, r.created_at::text AS at, COALESCE(us.full_name, us.username) AS by, (SELECT count(*)::int FROM payroll_run_lines l WHERE l.payroll_run_id=r.id AND l.company_id=r.company_id) AS n
         FROM payroll_runs r LEFT JOIN users us ON us.id=r.created_by_user_id WHERE r.company_id=$1 AND r.status='DRAFT' AND r.reviewed_at IS NULL`, [co])).rows;
    // مسير شهر تجريبي لا يُؤكَّد ولا يُصرف، فلا ينتظر أحداً.
    for (const r of runs) if (!rulesFor(settings, r.y, r.m).trial) pending.push({ ...plain, kind: 'PAYROLL_RUN', id: r.id, no: r.payroll_no, by: r.by, at: r.at, href: '/salaries', count: r.n, period: `${r.y}-${String(r.m).padStart(2, '0')}` });
  }
  const byKind: Partial<Record<HrPending['kind'], number>> = {};
  for (const p of pending) byKind[p.kind] = (byKind[p.kind] ?? 0) + (p.kind === 'TIMESHEETS' ? p.count! : 1);

  let attendance: Record<string, unknown> | undefined, leavesThisWeek: unknown;
  if (canReadAttendance(u)) {
    const a: DailyAlerts = await computeDailyAlerts(co, today, db as never);
    const departments = new Map<string, Record<(typeof COUNTED)[number], number>>();
    for (const k of COUNTED) for (const e of a[k]) {
      const name = e.department?.trim() || '';
      const row = departments.get(name) ?? { present: 0, absent: 0, onLeave: 0, rest: 0, notRecorded: 0 };
      row[k]++;
      departments.set(name, row);
    }
    attendance = {
      activeEmployees: a.activeEmployees, ...Object.fromEntries(COUNTED.map((k) => [k, a[k].length])), late: a.late.length,
      absentEmployees: a.absent, leaveEmployees: a.onLeave, notRecordedEmployees: a.notRecorded,
      // '' = بلا قسم
      departments: [...departments].map(([name, c]) => ({ name, ...c })).sort((x, y) => x.name.localeCompare(y.name, 'ar')),
    };
    const l = await listLeaveRequests(db, co, { status: 'APPROVED', from: today, to: weekEnd, limit: null });
    leavesThisWeek = l.rows.map((r) => ({ id: r.id, employeeId: r.employeeId, employeeName: r.employeeName, leaveType: r.leaveType, from: r.from, to: r.to })).sort((x, y) => x.from.localeCompare(y.from));
  }
  const payroll = has(u, 'payroll.view');
  return {
    enabled: true as const, date: today, weekEnd,
    pending: { total: Object.values(byKind).reduce((n, x) => n + x, 0), byKind, items: oldestFirst(pending).slice(0, 20), trialMonth: trial },
    attendance, leavesThisWeek,
    payrollMonth: payroll ? await payrollMonth(db, co, settings, last) : undefined,
    payday: payroll ? paydayWithin(settings, today, weekEnd) : undefined,
  };
}
