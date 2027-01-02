import type { Pool, PoolClient } from 'pg';
import { todayYmd } from '../../utils/businessDate.js';
import { clearAttendanceReview, setAttendanceStatus } from '../attendanceService.js';
import { insertAuditLog } from '../auditLogService.js';
import { nativeLedgerCurrency } from '../nativeLedgerPolicy.js';
import { computeAnnualLeaveBalance } from './leaveBalance.js';
import { computeEmployeeLeaveSummary } from './leaveBalanceImport.js';
import { LEAVE_REQUIRING_APPROVAL, leaveNeedsApproval, validateLeaveApproval } from './leaveApproval.js';
import { isWithinService } from './servicePeriod.js';
import { isSalaryPaid, recomputeLate } from './shiftRules.js';
import { sqlIsWeeklyRest } from './weeklyRest.js';

/** C-108: طلب الإجازة وموافقة المدير من حسابه. فرع مصر فقط. */
type Db = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export const LEAVE_REQUEST_TYPES = ['ANNUAL', 'CASUAL', 'SICK', 'MARRIAGE', 'PERMITTED_ABSENCE', 'COMP_LEAVE', 'MISSION_LEAVE'] as const;
export type LeaveRequestType = (typeof LEAVE_REQUEST_TYPES)[number];
/** الأنواع التي تُخصم من الرصيد، كما يعدّها computeEmployeeLeaveSummary. */
const BALANCE_TYPES = ['ANNUAL', 'CASUAL', 'PERMITTED_ABSENCE'];
const MAX_DAYS = 62;

const fail = (message: string, code = 'VALIDATION', data?: unknown): never => {
  throw Object.assign(new Error(message), { code, data });
};
const dmy = (d: string) => d.split('-').reverse().join('/');

export type LeaveInput = { employeeId: string; leaveType: LeaveRequestType; from: string; to: string };
/** يوم في الفترة له بصمة أو حالة: لا تُكتب الإجازة فوقه إلا بتأكيد. */
export type RecordedDay = { date: string; checkIn: string | null; checkOut: string | null; statusCode: string | null };
export type LeaveImpact = {
  /** أيام العمل التي تُكتب إجازة. الراحة والعطلة الرسمية خارجها. */
  days: string[];
  restDays: string[];
  recordedDays: RecordedDay[];
  /** لكل سنة في الفترة، للأنواع التي تُخصم من الرصيد فقط. */
  balances: Array<{ year: number; before: number; taken: number; after: number }>;
  shortage: boolean;
  /** تاريخ إتاحة السنوية إذا كان في الفترة يوم قبله. */
  annualUsableFrom: string | null;
  /** آخر يوم تصح فيه الموافقة، أو null للأنواع بلا شرط. */
  approveBy: string | null;
  approvalMissed: boolean;
};

async function assertEgypt(db: Db, companyId: string) {
  if (!(await nativeLedgerCurrency(db as never, companyId))) fail('طلبات الإجازة لفرع مصر فقط');
}

async function loadEmployee(db: Db, companyId: string, employeeId: string, lock: boolean) {
  const r = await db.query(
    `SELECT id, hire_date::text AS hire, termination_date::text AS term FROM payroll_employees WHERE id=$1 AND company_id=$2${lock ? ' FOR UPDATE' : ''}`, [employeeId, companyId]);
  return (r.rows[0] as { id: string; hire: string | null; term: string | null } | undefined) ?? fail('الموظف غير موجود', 'NOT_FOUND');
}

/** أثر الفترة على الدوام والرصيد كما هو الآن. قراءة فقط. */
export async function leaveImpact(db: Db, companyId: string, input: LeaveInput): Promise<LeaveImpact> {
  if (input.to < input.from) fail('تاريخ النهاية قبل البداية');
  if ((Date.parse(input.to) - Date.parse(input.from)) / 86400000 >= MAX_DAYS) fail(`الفترة أطول من ${MAX_DAYS} يوماً`);
  const emp = await loadEmployee(db, companyId, input.employeeId, false);
  const rows = (await db.query(
    `SELECT x.d::date::text AS date, ${sqlIsWeeklyRest('x.d')} AS rest, r.check_in_time::text AS check_in, r.check_out_time::text AS check_out, r.status_code, r.day_type
       FROM generate_series($3::date, $4::date, interval '1 day') AS x(d)
       JOIN payroll_employees e ON e.id=$2 AND e.company_id=$1
       LEFT JOIN attendance_daily_records r ON r.company_id=$1 AND r.employee_id=$2 AND r.attendance_date=x.d::date
      ORDER BY x.d`, [companyId, input.employeeId, input.from, input.to])).rows as Array<{
        date: string; rest: boolean | null; check_in: string | null; check_out: string | null; status_code: string | null; day_type: string | null }>;
  const off = (r: (typeof rows)[number]) => r.rest === true || ['REST', 'OFFICIAL_HOLIDAY'].includes(r.status_code ?? '') || ['REST', 'HOLIDAY'].includes(r.day_type ?? '');
  const work = rows.filter((r) => !off(r));
  if (!work.length) fail('كل أيام الفترة راحة أو عطلة، فلا حاجة لإجازة');
  const outside = work.find((r) => !isWithinService(r.date, emp.hire, emp.term));
  if (outside) fail(`يوم ${dmy(outside.date)}: خارج مدة خدمة الموظف`);

  const balances: LeaveImpact['balances'] = [];
  if (BALANCE_TYPES.includes(input.leaveType)) {
    for (const year of [...new Set(work.map((r) => Number(r.date.slice(0, 4))))]) {
      const s = await computeEmployeeLeaveSummary(db as never, companyId, input.employeeId, year);
      // يوم مسجل إجازة من الرصيد أصلاً لا يُخصم مرة ثانية.
      const taken = work.filter((r) => r.date.startsWith(`${year}-`) && !BALANCE_TYPES.includes(r.status_code ?? '')).length;
      balances.push({ year, before: s.remaining, taken, after: s.remaining - taken });
    }
  }
  const hire = emp.hire?.slice(0, 10);
  const usable = input.leaveType === 'ANNUAL' && hire && hire >= '1990-01-01'
    ? computeAnnualLeaveBalance({ hireDate: hire, year: Number(input.from.slice(0, 4)) }).usableFrom : null;
  const first = work[0]!.date;
  const approveBy = leaveNeedsApproval(input.leaveType) ? new Date(Date.parse(`${first}T00:00:00Z`) - 86400000).toISOString().slice(0, 10) : null;
  return {
    days: work.map((r) => r.date), restDays: rows.filter(off).map((r) => r.date),
    recordedDays: work.filter((r) => r.check_in || r.check_out || r.status_code).map((r) => ({ date: r.date, checkIn: r.check_in, checkOut: r.check_out, statusCode: r.status_code })),
    balances, shortage: balances.some((b) => b.taken > 0 && b.after < 0),
    annualUsableFrom: usable && first < usable ? usable : null,
    approveBy, approvalMissed: approveBy != null && todayYmd() > approveBy,
  };
}

/** أيام لا تقبل أي تغيير: شهر معتمد، أو راتبه خرج. */
async function assertMonthsOpen(db: Db, companyId: string, employeeId: string, days: string[]) {
  const first = new Map(days.map((d) => [d.slice(0, 7), d] as const).reverse());
  for (const [month, day] of first) {
    const approved = await db.query(
      `SELECT 1 FROM monthly_attendance_reviews WHERE company_id=$1 AND employee_id=$2 AND period_year=$3 AND period_month=$4 AND status='APPROVED'`,
      [companyId, employeeId, Number(month.slice(0, 4)), Number(month.slice(5))]);
    if (approved.rows.length) fail(`يوم ${dmy(day)}: شهره معتمد. أعد فتح الشهر أولاً`);
    if (await isSalaryPaid(db, companyId, employeeId, day)) fail(`يوم ${dmy(day)}: راتب شهره مؤكد أو مدفوع. اعكس المسير أولاً`);
  }
}

async function assertNoOverlap(db: Db, companyId: string, i: LeaveInput, exceptId: string | null) {
  const r = (await db.query(
    `SELECT status, date_from::text AS f, date_to::text AS t FROM hr_leave_requests
      WHERE company_id=$1 AND employee_id=$2 AND status IN ('PENDING','APPROVED') AND date_from <= $4::date AND date_to >= $3::date AND ($5::uuid IS NULL OR id <> $5) LIMIT 1`,
    [companyId, i.employeeId, i.from, i.to, exceptId])).rows[0];
  if (r) fail(`للموظف طلب إجازة ${r.status === 'PENDING' ? 'ينتظر الموافقة' : 'موافق عليه'} من ${dmy(r.f)} إلى ${dmy(r.t)}، والفترتان متداخلتان`, 'CONFLICT');
}

export async function previewLeaveRequest(db: Db, companyId: string, input: LeaveInput): Promise<LeaveImpact> {
  await assertEgypt(db, companyId);
  return leaveImpact(db, companyId, input);
}

export async function createLeaveRequest(db: PoolClient, companyId: string, userId: string, input: LeaveInput & { reason?: string | null }): Promise<{ id: string; impact: LeaveImpact }> {
  await assertEgypt(db, companyId);
  await loadEmployee(db, companyId, input.employeeId, true); // القفل يمنع طلبين متداخلين معاً
  const impact = await leaveImpact(db, companyId, input);
  // السبب يظهر وقت الطلب: هذا الطلب لا يمكن أن يُوافق عليه أبداً.
  const late = validateLeaveApproval({ statusCode: input.leaveType, date: impact.days[0]!, approvedBy: '-', approvedOn: todayYmd() });
  if (late) fail(`يوم ${dmy(impact.days[0]!)}: ${late}`);
  await assertMonthsOpen(db, companyId, input.employeeId, impact.days);
  await assertNoOverlap(db, companyId, input, null);
  const id = (await db.query(
    `INSERT INTO hr_leave_requests (company_id, employee_id, leave_type, date_from, date_to, reason, requested_by_user_id) VALUES ($1,$2,$3,$4::date,$5::date,$6,$7) RETURNING id`,
    [companyId, input.employeeId, input.leaveType, input.from, input.to, input.reason?.trim() || null, userId])).rows[0].id as string;
  await insertAuditLog(db, { companyId, userId, action: 'LEAVE_REQUEST_CREATED', entityType: 'payroll_employee', entityId: input.employeeId,
    details: { requestId: id, leaveType: input.leaveType, from: input.from, to: input.to, days: impact.days.length, balances: impact.balances, reason: input.reason ?? null } });
  return { id, impact };
}

type RequestRow = { id: string; employee_id: string; leave_type: LeaveRequestType; f: string; t: string; reason: string | null; status: string; requested_by_user_id: string | null };
/** الترتيب نفسه دائماً: الطلب ثم الموظف. */
async function lockRequest(db: PoolClient, companyId: string, id: string): Promise<RequestRow> {
  const r = (await db.query(
    `SELECT id, employee_id, leave_type, date_from::text AS f, date_to::text AS t, reason, status, requested_by_user_id FROM hr_leave_requests WHERE id=$1 AND company_id=$2 FOR UPDATE`, [id, companyId])).rows[0];
  if (!r) fail('الطلب غير موجود', 'NOT_FOUND');
  await loadEmployee(db, companyId, r.employee_id, true);
  return r;
}
const STATUS_TEXT: Record<string, string> = { APPROVED: 'موافق عليه', REJECTED: 'مرفوض', CANCELLED: 'ملغى' };
const assertPending = (r: RequestRow) => { if (r.status !== 'PENDING') fail(`هذا الطلب ${STATUS_TEXT[r.status]} من قبل`, 'CONFLICT'); };
const assertNotOwn = (r: RequestRow, userId: string) => { if (r.requested_by_user_id === userId) fail('صاحب الطلب لا يقرر في طلبه. يوافق أو يرفض مدير آخر', 'FORBIDDEN'); };

/** اسم الموافق وتاريخ الموافقة من الحساب نفسه. كل الأيام أو لا شيء: المعاملة عند المستدعي. */
export async function approveLeaveRequest(
  db: PoolClient, companyId: string, userId: string, id: string, opts: { confirmedDates?: string[]; overrideReason?: string | null },
): Promise<{ id: string; days: number }> {
  await assertEgypt(db, companyId);
  const r = await lockRequest(db, companyId, id);
  assertPending(r);
  assertNotOwn(r, userId);
  const input: LeaveInput = { employeeId: r.employee_id, leaveType: r.leave_type, from: r.f, to: r.t };
  const impact = await leaveImpact(db, companyId, input);
  const approvedBy = (await db.query(`SELECT COALESCE(NULLIF(TRIM(full_name), ''), username) AS n FROM users WHERE id=$1`, [userId])).rows[0]?.n as string;
  const approvedOn = todayYmd();
  const late = validateLeaveApproval({ statusCode: r.leave_type, date: impact.days[0]!, approvedBy, approvedOn });
  if (late) fail(`فات موعد الموافقة. يوم ${dmy(impact.days[0]!)}: ${late}`);
  await assertMonthsOpen(db, companyId, r.employee_id, impact.days);
  await assertNoOverlap(db, companyId, input, id);
  const unconfirmed = impact.recordedDays.filter((d) => !(opts.confirmedDates ?? []).includes(d.date));
  if (unconfirmed.length) {
    fail(`في الفترة أيام مسجلة: ${unconfirmed.map((d) => dmy(d.date)).join('، ')}. أكّد كتابة الإجازة فوقها`, 'DAYS_RECORDED', { recordedDays: impact.recordedDays });
  }
  const why = opts.overrideReason?.trim() ?? '';
  const exceptions = [
    impact.shortage ? `الرصيد لا يكفي: ${impact.balances.filter((b) => b.after < 0).map((b) => `سنة ${b.year} الباقي ${b.before} والمطلوب ${b.taken}`).join('، ')}` : null,
    impact.annualUsableFrom ? `الإجازة السنوية لهذا الموظف متاحة من ${dmy(impact.annualUsableFrom)}` : null,
  ].filter(Boolean);
  if (exceptions.length && why.length < 3) fail(`${exceptions.join('. ')}. للموافقة رغم ذلك اكتب السبب (3 أحرف على الأقل)`, 'OVERRIDE_REASON_REQUIRED', { balances: impact.balances, annualUsableFrom: impact.annualUsableFrom });

  const snapshot = async (date: string) => (await db.query(
    `SELECT to_jsonb(d) AS j FROM attendance_daily_records d WHERE company_id=$1 AND employee_id=$2 AND attendance_date=$3::date`, [companyId, r.employee_id, date])).rows[0]?.j ?? null;
  for (const date of impact.days) {
    const before = await snapshot(date);
    try {
      await setAttendanceStatus(db, { companyId, userId, employeeId: r.employee_id, date, statusCode: r.leave_type, reason: r.reason, approvedBy, approvedOn,
        earlyLeave: { reason: why || null }, leaveRequestId: id });
    } catch (e) {
      const err = e as { code?: string; message: string };
      if (err.code && /^[A-Z_]+$/.test(err.code)) fail(`يوم ${dmy(date)}: ${err.message}`, err.code === 'NOT_FOUND' ? 'NOT_FOUND' : 'VALIDATION');
      throw e;
    }
    await db.query(`INSERT INTO hr_leave_request_days (request_id, company_id, attendance_date, before_record, after_record) VALUES ($1,$2,$3::date,$4::jsonb,$5::jsonb)`,
      [id, companyId, date, before ? JSON.stringify(before) : null, JSON.stringify(await snapshot(date))]);
  }
  await db.query(`UPDATE hr_leave_requests SET status='APPROVED', decided_by_user_id=$3, decided_at=now(), override_reason=$4 WHERE id=$1 AND company_id=$2`, [id, companyId, userId, exceptions.length ? why : null]);
  await insertAuditLog(db, { companyId, userId, action: 'LEAVE_REQUEST_APPROVED', entityType: 'payroll_employee', entityId: r.employee_id,
    details: { requestId: id, leaveType: r.leave_type, from: r.f, to: r.t, days: impact.days.length, balances: impact.balances, overwritten: impact.recordedDays, ...(exceptions.length ? { exceptions, overrideReason: why } : {}) } });
  return { id, days: impact.days.length };
}

export async function rejectLeaveRequest(db: PoolClient, companyId: string, userId: string, id: string, reason: string): Promise<{ id: string }> {
  await assertEgypt(db, companyId);
  const r = await lockRequest(db, companyId, id);
  assertPending(r);
  assertNotOwn(r, userId);
  await db.query(`UPDATE hr_leave_requests SET status='REJECTED', decided_by_user_id=$3, decided_at=now(), reject_reason=$4 WHERE id=$1 AND company_id=$2`, [id, companyId, userId, reason.trim()]);
  await insertAuditLog(db, { companyId, userId, action: 'LEAVE_REQUEST_REJECTED', entityType: 'payroll_employee', entityId: r.employee_id, details: { requestId: id, leaveType: r.leave_type, from: r.f, to: r.t, reason: reason.trim() } });
  return { id };
}

/** بيانات الدوام الفعلية: تغيّر واحد منها بعد الموافقة يعني أن اليوم أُضيف له شيء. الحفظ بلا تغيير (edited_at وsource) والمحسوب آلياً لا يُعدّان. */
const REAL = ['check_in_time', 'check_out_time', 'permission_minutes', 'total_hours', 'day_type', 'ot_day_hours', 'ot_night_hours', 'ot_holiday1_hours', 'ot_holiday2_hours', 'shift_type_id', 'single_punch_confirmed'];
/** التأخير يُقارن إذا كتبه شخص فقط. */
const realSql = (rec: string) => `(SELECT jsonb_object_agg(k, ${rec}->k) FROM unnest($3::text[]) k), CASE WHEN ${rec}->>'late_source'='MANUAL' THEN COALESCE((${rec}->>'late_minutes')::numeric,0) ELSE 0 END`;

/**
 * طلب ينتظر: يلغيه صاحبه أو من يوافق. إجازة موافق عليها: من يوافق فقط، وبسبب، وكل يوم يعود كما كان قبلها.
 * يوم غيّر حالته طريق آخر بعد الموافقة لا يُمس. ويوم أُضيفت له بيانات غير الحالة تُرفع عنه الإجازة وتبقى بياناته.
 */
export async function cancelLeaveRequest(
  db: PoolClient, companyId: string, userId: string, canApprove: boolean, id: string, reason: string | null,
): Promise<{ id: string; restored: string[]; kept: string[] }> {
  await assertEgypt(db, companyId);
  const r = await lockRequest(db, companyId, id);
  if (!['PENDING', 'APPROVED'].includes(r.status)) fail(`هذا الطلب ${STATUS_TEXT[r.status]} من قبل`, 'CONFLICT');
  const restored: string[] = [], kept: string[] = [];
  if (r.status === 'PENDING') {
    if (!canApprove && r.requested_by_user_id !== userId) fail('الإلغاء لصاحب الطلب أو لمن يوافق على الإجازات', 'FORBIDDEN');
  } else {
    if (!canApprove) fail('إلغاء إجازة موافق عليها لمن يوافق على الإجازات', 'FORBIDDEN');
    if ((reason?.trim().length ?? 0) < 3) fail('اكتب سبب إلغاء الإجازة (3 أحرف على الأقل)');
    const days = (await db.query(
      `SELECT x.attendance_date::text AS date, x.before_record IS NULL AS was_empty, d.id AS record_id,
              ROW(${realSql('to_jsonb(d)')}) IS NOT DISTINCT FROM ROW(${realSql('x.after_record')}) AS untouched
         FROM hr_leave_request_days x
         LEFT JOIN attendance_daily_records d ON d.company_id=x.company_id AND d.employee_id=$4 AND d.attendance_date=x.attendance_date AND d.leave_request_id=x.request_id
        WHERE x.request_id=$1 AND x.company_id=$2 ORDER BY x.attendance_date`, [id, companyId, REAL, r.employee_id])).rows as Array<{ date: string; was_empty: boolean; record_id: string | null; untouched: boolean | null }>;
    await assertMonthsOpen(db, companyId, r.employee_id, days.map((d) => d.date));
    for (const d of days) {
      if (!d.record_id) { kept.push(d.date); continue; }
      if (d.was_empty && d.untouched) {
        await db.query(`DELETE FROM attendance_daily_records WHERE id=$1 AND company_id=$2`, [d.record_id, companyId]);
      } else {
        await db.query(
          `UPDATE attendance_daily_records d SET status_code=b.status_code, leave_approved_by=b.leave_approved_by, leave_approved_on=b.leave_approved_on, leave_reason=b.leave_reason,
                  leave_request_id=NULL, updated_at=now(),
                  source=CASE WHEN $4 THEN b.source ELSE d.source END, edited_by_user_id=CASE WHEN $4 THEN b.edited_by_user_id ELSE d.edited_by_user_id END,
                  edited_at=CASE WHEN $4 THEN b.edited_at ELSE d.edited_at END, edit_reason=CASE WHEN $4 THEN b.edit_reason ELSE d.edit_reason END,
                  late_minutes=CASE WHEN $4 THEN b.late_minutes ELSE d.late_minutes END, late_source=CASE WHEN $4 THEN b.late_source ELSE d.late_source END
             FROM hr_leave_request_days x, jsonb_populate_record(NULL::attendance_daily_records, COALESCE(x.before_record, '{}'::jsonb)) b
            WHERE x.request_id=$1 AND x.company_id=$2 AND x.attendance_date=d.attendance_date AND d.id=$3 AND d.company_id=$2`, [id, companyId, d.record_id, d.untouched === true]);
      }
      restored.push(d.date);
      await clearAttendanceReview(db, companyId, r.employee_id, d.date);
    }
    if (restored.length) await recomputeLate(db, companyId, { from: restored[0]!, to: restored.at(-1)!, employeeIds: [r.employee_id] });
  }
  await db.query(`UPDATE hr_leave_requests SET status='CANCELLED', cancelled_by_user_id=$3, cancelled_at=now(), cancel_reason=$4 WHERE id=$1 AND company_id=$2`, [id, companyId, userId, reason?.trim() || null]);
  await insertAuditLog(db, { companyId, userId, action: 'LEAVE_REQUEST_CANCELLED', entityType: 'payroll_employee', entityId: r.employee_id,
    details: { requestId: id, previousStatus: r.status, leaveType: r.leave_type, from: r.f, to: r.t, restored, kept, reason: reason?.trim() || null } });
  return { id, restored, kept };
}

export type LeaveRequestListRow = {
  id: string; employeeId: string; employeeCode: string; employeeName: string; department: string | null; leaveType: LeaveRequestType; from: string; to: string; reason: string | null; status: string;
  requestedById: string | null; requestedBy: string | null; requestedAt: string; decidedBy: string | null; decidedAt: string | null; rejectReason: string | null; overrideReason: string | null;
  cancelledBy: string | null; cancelledAt: string | null; cancelReason: string | null;
  /** ينتظر، وفات موعد الموافقة عليه: لا يبقى إلا الرفض أو الإلغاء. */
  approvalMissed: boolean;
};
export const leaveRequestsEnabled = async (db: Db, companyId: string) => (await nativeLedgerCurrency(db as never, companyId)) != null;

/** المنتظرة: الأقدم أولاً. غيرها: الأحدث أولاً. total بلا حد. */
export async function listLeaveRequests(
  db: Db, companyId: string, f: { status?: string | null; employeeId?: string | null; from?: string | null; to?: string | null; limit?: number | null } = {},
): Promise<{ total: number; rows: LeaveRequestListRow[] }> {
  if (!(await leaveRequestsEnabled(db, companyId))) return { total: 0, rows: [] };
  const r = await db.query(
    `SELECT q.*, e.employee_code, e.full_name, e.department, q.date_from::text AS f, q.date_to::text AS t, q.requested_at::text AS req_at, q.decided_at::text AS dec_at, q.cancelled_at::text AS can_at,
            COALESCE(ur.full_name, ur.username) AS req_by, COALESCE(ud.full_name, ud.username) AS dec_by, COALESCE(uc.full_name, uc.username) AS can_by, count(*) OVER ()::int AS total,
            (q.status='PENDING' AND q.leave_type = ANY($7::text[]) AND (SELECT min(x.d)::date FROM generate_series(q.date_from, q.date_to, interval '1 day') AS x(d) WHERE NOT COALESCE(${sqlIsWeeklyRest('x.d')}, false)) <= $8::date) AS missed
       FROM hr_leave_requests q JOIN payroll_employees e ON e.id=q.employee_id AND e.company_id=q.company_id
       LEFT JOIN users ur ON ur.id=q.requested_by_user_id LEFT JOIN users ud ON ud.id=q.decided_by_user_id LEFT JOIN users uc ON uc.id=q.cancelled_by_user_id
      WHERE q.company_id=$1 AND ($2::text IS NULL OR q.status=$2) AND ($3::uuid IS NULL OR q.employee_id=$3)
        AND ($4::date IS NULL OR q.date_to >= $4::date) AND ($5::date IS NULL OR q.date_from <= $5::date)
      ORDER BY CASE WHEN q.status='PENDING' THEN 0 ELSE 1 END, CASE WHEN q.status='PENDING' THEN q.requested_at END ASC, q.requested_at DESC, q.id LIMIT $6::int`,
    [companyId, f.status ?? null, f.employeeId ?? null, f.from ?? null, f.to ?? null, f.limit === undefined ? 300 : f.limit, [...LEAVE_REQUIRING_APPROVAL], todayYmd()]);
  return {
    total: r.rows[0]?.total ?? 0,
    rows: r.rows.map((x) => ({
      id: x.id, employeeId: x.employee_id, employeeCode: x.employee_code, employeeName: x.full_name, department: x.department, leaveType: x.leave_type, from: x.f, to: x.t, reason: x.reason, status: x.status,
      requestedById: x.requested_by_user_id, requestedBy: x.req_by, requestedAt: x.req_at, decidedBy: x.dec_by, decidedAt: x.dec_at, rejectReason: x.reject_reason, overrideReason: x.override_reason,
      cancelledBy: x.can_by, cancelledAt: x.can_at, cancelReason: x.cancel_reason, approvalMissed: x.missed === true,
    })),
  };
}
