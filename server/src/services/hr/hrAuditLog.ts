import type { Pool } from 'pg';

/**
 * C-071: سجل تدقيق الرواتب والحضور بلغة مفهومة. الأصل يبقى كاملاً في audit_logs؛ هنا تُستخرج حقائق معروفة فقط
 * (موظف، مستند، مبلغ قبل/بعد، سبب…) فلا يخرج معرّف ولا اسم حقل. الأسماء والأرقام بقراءة إضافية واحدة للصفحة كلها.
 */
const ENTITY_TYPES = ['payroll_run', 'payroll_employee', 'payroll_employee_advance', 'advance_installment', 'attendance_daily_record', 'monthly_attendance_review', 'payroll_trial_closure'];

/** العمليات التي لها جملة مترجمة في الواجهة؛ غيرها يصل باسم OTHER («عملية أخرى»). */
export const HR_AUDIT_ACTIONS = [
  'PAYROLL_EMPLOYEE_WAGE_CHANGED', 'PAYROLL_EMPLOYEE_WAGE_CHANGE_RECORDED', 'PAYROLL_EMPLOYEE_PAID',
  'PAYROLL_RUN_CONFIRMED', 'PAYROLL_RUN_PAID', 'PAYROLL_RUN_REVERSED', 'PAYROLL_RUN_REVIEWED', 'PAYROLL_RUN_CANCELLED',
  'PAYROLL_ADVANCE_CREATED', 'PAYROLL_ADVANCES_IMPORTED', 'PAYROLL_INSTALLMENT_MARKED_PAID',
  'ADVANCE_REQUESTED', 'ADVANCE_REQUEST_EDITED', 'ADVANCE_REVIEWED', 'ADVANCE_APPROVED', 'ADVANCE_DISBURSEMENT_REVERSED', 'ADVANCE_CANCELLED', 'ADVANCE_SCHEDULE_CHANGED',
  'ATTENDANCE_STATUS_SET', 'ATTENDANCE_STATUS_RANGE_SET', 'ATTENDANCE_RECORD_MANUALLY_EDITED',
  'ATTENDANCE_MONTHLY_REVIEW_REVIEWED', 'ATTENDANCE_MONTHLY_REVIEW_APPROVED', 'ATTENDANCE_MONTHLY_REVIEW_REOPENED',
  'EMPLOYEES_CREATED_FROM_FINGERPRINT_IMPORT',
  'LEAVE_REQUEST_CREATED', 'LEAVE_REQUEST_APPROVED', 'LEAVE_REQUEST_REJECTED', 'LEAVE_REQUEST_CANCELLED',
  'LEAVE_BALANCE_ADJUSTED', 'LEAVE_BALANCE_MANUAL_ADDED', 'LEAVE_BALANCE_EDITED', 'WEEKLY_REST_EMPLOYEE_CHANGED',
  'HR_EGYPT_RULES_SAVED', 'HR_PAYDAY_SAVED', 'HR_TRIAL_PERIOD_SAVED', 'EMPLOYEE_DATED_AMOUNT_SET', 'PAYROLL_RUN_RECALCULATED', 'PAYROLL_TRIAL_MONTH_CLOSED',
  'ATTENDANCE_EGYPT_SHIFTS_ADDED', 'ATTENDANCE_SHIFT_SCHEDULE_CHANGED', 'ATTENDANCE_SHIFT_ASSIGNED', 'ATTENDANCE_DAY_SHIFT_SET', 'ATTENDANCE_SINGLE_PUNCH_CONFIRMED',
] as const;

export interface HrAuditEntry {
  id: string;
  action: string;
  createdAt: string;
  userName: string | null;
  employeeName: string | null;
  employeeCode: string | null;
  documentNo: string | null;
  currency: string | null;
  before: number | null;
  after: number | null;
  amount: number | null;
  /** أيام رصيد الإجازة (ليست مالاً). */
  days: number | null;
  daysBefore: number | null;
  daysAfter: number | null;
  period: string | null;
  date: string | null;
  from: string | null;
  to: string | null;
  effectiveFrom: string | null;
  statusCode: string | null;
  count: number | null;
  missingDays: number | null;
  reason: string | null;
  exceptionReason: string | null;
}

type Details = Record<string, unknown>;
interface Ref { kind: string; id: string; name: string | null; code: string | null; doc: string | null; currency: string | null; period: string | null; date: string | null }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const num = (v: unknown) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const str = (v: unknown) => (typeof v === 'string' && v.trim() && !UUID.test(v.trim()) ? v.trim() : null);
const day = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : null);
const obj = (v: unknown): Details => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Details) : {});

/** قراءة واحدة تجيب أسماء الموظفين وأرقام المستندات لكل أسطر الصفحة، ضمن الشركة. */
async function loadRefs(pool: Pool, companyId: string, ids: string[]): Promise<Map<string, Ref>> {
  if (!ids.length) return new Map();
  const r = await pool.query<Ref>(
    `SELECT 'payroll_employee' AS kind, e.id::text AS id, e.full_name AS name, e.employee_code AS code, NULL::text AS doc, e.currency_code::text AS currency, NULL::text AS period, NULL::text AS date
       FROM payroll_employees e WHERE e.company_id=$1 AND e.id=ANY($2::uuid[])
     UNION ALL
     SELECT 'payroll_run', r.id::text, CASE WHEN l.n=1 THEN l.name END, CASE WHEN l.n=1 THEN l.code END, r.payroll_no, r.currency_code::text, r.period_month || '/' || r.period_year, NULL
       FROM payroll_runs r
       LEFT JOIN LATERAL (SELECT COUNT(*) AS n, MIN(e.full_name) AS name, MIN(e.employee_code) AS code FROM payroll_run_lines x JOIN payroll_employees e ON e.id=x.employee_id AND e.company_id=x.company_id WHERE x.payroll_run_id=r.id AND x.company_id=r.company_id) l ON true
      WHERE r.company_id=$1 AND r.id=ANY($2::uuid[])
     UNION ALL
     SELECT 'payroll_employee_advance', a.id::text, e.full_name, e.employee_code, a.advance_no, a.currency_code::text, NULL, NULL
       FROM payroll_employee_advances a JOIN payroll_employees e ON e.id=a.employee_id AND e.company_id=a.company_id WHERE a.company_id=$1 AND a.id=ANY($2::uuid[])
     UNION ALL
     SELECT 'advance_installment', i.id::text, e.full_name, e.employee_code, a.advance_no, a.currency_code::text, i.due_month || '/' || i.due_year, NULL
       FROM advance_installments i JOIN payroll_employee_advances a ON a.id=i.advance_id AND a.company_id=i.company_id JOIN payroll_employees e ON e.id=i.employee_id AND e.company_id=i.company_id WHERE i.company_id=$1 AND i.id=ANY($2::uuid[])
     UNION ALL
     SELECT 'attendance_daily_record', d.id::text, e.full_name, e.employee_code, NULL, NULL, NULL, to_char(d.attendance_date,'YYYY-MM-DD')
       FROM attendance_daily_records d JOIN payroll_employees e ON e.id=d.employee_id AND e.company_id=d.company_id WHERE d.company_id=$1 AND d.id=ANY($2::uuid[])
     UNION ALL
     SELECT 'monthly_attendance_review', m.id::text, e.full_name, e.employee_code, NULL, NULL, m.period_month || '/' || m.period_year, NULL
       FROM monthly_attendance_reviews m JOIN payroll_employees e ON e.id=m.employee_id AND e.company_id=m.company_id WHERE m.company_id=$1 AND m.id=ANY($2::uuid[])`,
    [companyId, ids],
  );
  return new Map(r.rows.map((x) => [`${x.kind}:${x.id}`, x]));
}

export async function listHrAudit(pool: Pool, companyId: string, limit: number): Promise<HrAuditEntry[]> {
  const rows = (await pool.query<{ id: string; action: string; entity_type: string; entity_id: string | null; details: unknown; created_at: string; user_name: string | null }>(
    `SELECT al.id, al.action, al.entity_type, al.entity_id::text AS entity_id, al.details, al.created_at, COALESCE(NULLIF(u.full_name, ''), u.username) AS user_name
       FROM audit_logs al LEFT JOIN users u ON u.id = al.user_id
      WHERE al.company_id=$1 AND (al.entity_type = ANY($2::text[]) OR (al.entity_type='hr_settings' AND al.action = ANY($4::text[])))
      ORDER BY al.created_at DESC LIMIT $3`,
    [companyId, ENTITY_TYPES, limit, [...HR_AUDIT_ACTIONS]],
  )).rows;
  const employeeOf = (d: Details) => (typeof d.employeeId === 'string' && UUID.test(d.employeeId) ? d.employeeId : null);
  const ids = new Set<string>();
  for (const r of rows) for (const id of [r.entity_id, employeeOf(obj(r.details))]) if (id) ids.add(id);
  const refs = await loadRefs(pool, companyId, [...ids]);

  return rows.map((r) => {
    const d = obj(r.details), before = obj(d.before), after = obj(d.after);
    const ref = r.entity_id ? refs.get(`${r.entity_type}:${r.entity_id}`) : undefined;
    const employee = refs.get(`payroll_employee:${employeeOf(d)}`) ?? ref;
    const leave = r.action.startsWith('LEAVE_BALANCE_');
    const paid = num(d.paidCash) != null || num(d.paidBank) != null ? (num(d.paidCash) ?? 0) + (num(d.paidBank) ?? 0) : null;
    const refunded = num(d.cashRefund) != null || num(d.bankRefund) != null ? (num(d.cashRefund) ?? 0) + (num(d.bankRefund) ?? 0) : null;
    return {
      id: r.id,
      action: (HR_AUDIT_ACTIONS as readonly string[]).includes(r.action) ? r.action : 'OTHER',
      createdAt: r.created_at,
      userName: r.user_name,
      employeeName: employee?.name ?? null,
      employeeCode: employee?.code ?? str(d.employeeCode),
      documentNo: ref?.doc ?? str(d.payrollNo),
      currency: str(d.currencyCode) ?? ref?.currency ?? employee?.currency ?? null,
      before: num(d.previousWage) ?? num(d.previousBaseSalary) ?? num(before.amount),
      after: num(d.newWage) ?? num(d.newBaseSalary) ?? num(after.amount),
      amount: num(d.amount) ?? num(d.totalNet) ?? paid ?? refunded ?? (r.action === 'PAYROLL_TRIAL_MONTH_CLOSED' ? num(d.total) : null) ?? num(d.remaining && r.action === 'ADVANCE_SCHEDULE_CHANGED' ? d.remaining : null),
      days: leave ? num(d.days) ?? num(d.remaining) : null,
      daysBefore: leave ? num(d.before) : null,
      daysAfter: leave ? num(d.after) : null,
      period: num(d.periodMonth) && num(d.periodYear) ? `${num(d.periodMonth)}/${num(d.periodYear)}` : ref?.period ?? (r.action === 'PAYROLL_TRIAL_MONTH_CLOSED' && num(d.year) ? `${num(d.month)}/${num(d.year)}` : null) ?? (leave && num(d.year) ? String(num(d.year)) : null),
      date: day(d.date) ?? ref?.date ?? null,
      from: day(d.from),
      to: day(d.to),
      effectiveFrom: day(d.effectiveFrom),
      statusCode: str(d.statusCode),
      count: num(d.count) ?? num(d.advances) ?? num(d.applied),
      missingDays: num(d.missingDays),
      reason: str(d.reason) ?? str(d.missingReason) ?? str(d.notes),
      exceptionReason: str(obj(d.earlyLeave).reason),
    };
  });
}
