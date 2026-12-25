import type { Pool, PoolClient } from 'pg';
import { normalizeArabicName } from './employeeNameMatch.js';

type Db = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

/**
 * أرصدة الإجازات المستوردة (أساس افتتاحي) فوق نظام الإجازات الحالي:
 * - الحركات المستوردة شهرية فقط (شهر + سنة) ولا تُخترع لها تواريخ أيام.
 * - تُحتسب إجازات الحضور (attendance_daily_records) بعد history_through فقط؛ ما قبله تغطّيه الحركات المستوردة (منعاً للخصم المزدوج).
 * - لا أثر على الرواتب/الصناديق/القيود/الحضور التاريخي.
 */

export interface ParsedLeaveRow {
  rowNo: number;
  code: number | null;
  department: string;
  name: string;
  carried: number;
  carriedTotal: number;
  entAnnual: number;
  entCasual: number;
  totalAnnual: number;
  totalCasual: number;
  total: number;
  monthly: Array<{ a: number; c: number }>;
  finalAnnual: number | null;
  finalCasual: number | null;
  final: number | null;
}

const num = (v: unknown): number => {
  if (v === '' || v == null) return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const numOrNull = (v: unknown): number | null => (v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v));

/** تحليل ورقة «رصيد الاجازات» كما هي (صفّان للعناوين ثم الموظفون؛ الأعمدة ثابتة). */
export function parseLeaveSheet(aoa: unknown[][]): ParsedLeaveRow[] {
  const out: ParsedLeaveRow[] = [];
  for (let i = 2; i < aoa.length; i++) {
    const r = aoa[i] ?? [];
    const codeRaw = r[0];
    if ((codeRaw === '' || codeRaw == null) && String(r[2] ?? '').trim() === '') continue; // صف إجماليات/فارغ
    const monthly: Array<{ a: number; c: number }> = [];
    for (let m = 0; m < 12; m++) monthly.push({ a: num(r[11 + 2 * m]), c: num(r[12 + 2 * m]) });
    out.push({
      rowNo: i + 1,
      code: codeRaw === '' || codeRaw == null || !Number.isFinite(Number(codeRaw)) ? null : Number(codeRaw),
      department: String(r[1] ?? '').trim(),
      name: String(r[2] ?? '').replace(/\s+/g, ' ').trim(),
      carried: num(r[3]), carriedTotal: num(r[4]),
      entAnnual: num(r[5]), entCasual: num(r[6]),
      totalAnnual: num(r[8]), totalCasual: num(r[9]), total: num(r[10]),
      monthly,
      finalAnnual: numOrNull(r[35]), finalCasual: numOrNull(r[36]), final: numOrNull(r[37]),
    });
  }
  return out;
}

/** مراجعة حسابية للصف — تُبلِّغ عن الفروقات فقط ولا تصحّح شيئاً. */
export function arithmeticIssues(r: ParsedLeaveRow): string[] {
  const iss: string[] = [];
  const ua = r.monthly.reduce((n, m) => n + m.a, 0);
  const uc = r.monthly.reduce((n, m) => n + m.c, 0);
  if (r.code == null) iss.push('الكود غير صالح');
  if (r.carried + r.entAnnual !== r.totalAnnual) iss.push(`السنوية: مرحّل ${r.carried} + استحقاق ${r.entAnnual} ≠ إجمالي ${r.totalAnnual}`);
  if (r.entCasual !== r.totalCasual) iss.push(`العارضة: استحقاق ${r.entCasual} ≠ إجمالي ${r.totalCasual}`);
  if (r.totalAnnual + r.totalCasual !== r.total) iss.push(`الإجمالي ${r.totalAnnual}+${r.totalCasual} ≠ ${r.total}`);
  if (r.final == null) iss.push('الرصيد النهائي فارغ');
  if (r.finalAnnual != null && r.totalAnnual - ua !== r.finalAnnual) iss.push(`السنوية المتبقية محسوبة ${r.totalAnnual - ua} ≠ مكتوبة ${r.finalAnnual}`);
  if (r.finalCasual == null || r.totalCasual - uc !== r.finalCasual) iss.push(`العارضة المتبقية محسوبة ${r.totalCasual - uc} ≠ مكتوبة ${r.finalCasual ?? 'فارغ'}`);
  if (r.final != null && r.total - ua - uc !== r.final) iss.push(`النهائي محسوب ${r.total - ua - uc} ≠ مكتوب ${r.final}`);
  if ((r.final != null && r.final < 0) || (r.finalAnnual != null && r.finalAnnual < 0) || (r.finalCasual != null && r.finalCasual < 0)) iss.push('رصيد سالب');
  if (uc > r.totalCasual) iss.push(`عارضة مستخدمة ${uc} أكبر من الاستحقاق ${r.totalCasual}`);
  return iss;
}

export type PreviewStatus = 'VALID' | 'DISCREPANCY' | 'CONFLICT' | 'UNMATCHED';
export interface PreviewRow {
  row: ParsedLeaveRow;
  status: PreviewStatus;
  employeeId: string | null;
  employeeName: string | null;
  employeeDepartment: string | null;
  issues: string[];       // فروقات حسابية
  warnings: string[];     // تحذيرات مطابقة (اسم/قسم/تداخل حضور)
  existingBatch?: string | null;
}

export async function previewLeaveImport(db: Db, companyId: string, year: number, rows: ParsedLeaveRow[], historyThrough: string): Promise<PreviewRow[]> {
  const emps = await db.query<{ id: string; employee_code: string; full_name: string; department: string | null }>(
    `SELECT id, employee_code, full_name, department FROM payroll_employees WHERE company_id=$1`, [companyId]);
  const byCode = new Map<string, (typeof emps.rows)[number]>();
  for (const e of emps.rows) {
    byCode.set(e.employee_code.trim().toUpperCase(), e);
    const m = /^EMP-(\d+)$/i.exec(e.employee_code.trim());
    if (m) byCode.set(String(Number(m[1])), e);
  }
  const existing = await db.query<{ employee_id: string; batch_id: string | null }>(
    `SELECT employee_id, batch_id FROM employee_leave_balances WHERE company_id=$1 AND year=$2 AND status<>'ROLLED_BACK'`, [companyId, year]);
  const existMap = new Map(existing.rows.map((x) => [x.employee_id, x.batch_id]));
  const overlap = await db.query<{ employee_id: string; n: string }>(
    `SELECT employee_id, COUNT(*)::text AS n FROM attendance_daily_records
      WHERE company_id=$1 AND status_code IN ('ANNUAL','CASUAL','PERMITTED_ABSENCE') AND attendance_date >= make_date($2,1,1) AND attendance_date <= $3::date GROUP BY 1`,
    [companyId, year, historyThrough]);
  const overlapMap = new Map(overlap.rows.map((x) => [x.employee_id, Number(x.n)]));
  const seen = new Set<number>();
  return rows.map((row) => {
    const issues = arithmeticIssues(row);
    const warnings: string[] = [];
    const e = row.code == null ? undefined : byCode.get(String(row.code));
    if (row.code != null) { if (seen.has(row.code)) issues.push('كود مكرر داخل الملف'); seen.add(row.code); }
    if (!e) return { row, status: 'UNMATCHED' as const, employeeId: null, employeeName: null, employeeDepartment: null, issues, warnings };
    const n1 = normalizeArabicName(row.name), n2 = normalizeArabicName(e.full_name);
    if (n1 !== n2 && !n1.startsWith(n2) && !n2.startsWith(n1)) warnings.push(`اختلاف الاسم: الملف «${row.name}» ↔ النظام «${e.full_name}»`);
    const d1 = row.department.replace(/\s+/g, ''), d2 = (e.department ?? '').replace(/\s+/g, '');
    if (d1 && d2 && d1 !== d2) warnings.push(`اختلاف القسم: الملف «${row.department}» ↔ النظام «${e.department}»`);
    const ov = overlapMap.get(e.id) ?? 0;
    if (ov > 0) warnings.push(`يوجد ${ov} يوم إجازة مسجّل بالحضور حتى ${historyThrough} (لن يُحتسب مرتين؛ المستورد هو المرجع)`);
    if (existMap.has(e.id)) return { row, status: 'CONFLICT' as const, employeeId: e.id, employeeName: e.full_name, employeeDepartment: e.department, issues, warnings, existingBatch: existMap.get(e.id) ?? null };
    return { row, status: issues.length ? ('DISCREPANCY' as const) : ('VALID' as const), employeeId: e.id, employeeName: e.full_name, employeeDepartment: e.department, issues, warnings };
  });
}

export interface EmployeeLeaveSummary {
  year: number;
  imported: boolean;
  status: string | null;
  batchId: string | null;
  approvalDate: string | null;
  historyThrough: string | null;
  carriedAnnual: number;
  entitlementAnnual: number;
  entitlementCasual: number;
  adjustments: number;
  totalEntitlement: number;
  importedUsedAnnual: number;
  importedUsedCasual: number;
  systemUsedAnnual: number;
  systemUsedCasual: number;
  usedAnnual: number;
  usedCasual: number;
  remaining: number;
  declaredRemaining: number | null;
  monthlyUsed: Record<string, { a: number; c: number }>;
}

/** رصيد موظف لسنة: المعتمد المستورد + تسويات + حضور بعد تاريخ التغطية. يُرجِع imported=false إن لا رصيد معتمد. */
export async function computeEmployeeLeaveSummary(db: Db, companyId: string, employeeId: string, year: number): Promise<EmployeeLeaveSummary> {
  const b = await db.query<{ id: string; batch_id: string | null; status: string; carried_annual: string; entitlement_annual: string; entitlement_casual: string; monthly_used: Record<string, { a?: number; c?: number }>;
    declared_remaining: string | null; history_through: string; approval_date: string | null }>(
    `SELECT id, batch_id, status, carried_annual::text, entitlement_annual::text, entitlement_casual::text, monthly_used, declared_remaining::text, history_through::text, approval_date::text
       FROM employee_leave_balances WHERE company_id=$1 AND employee_id=$2 AND year=$3 AND status<>'ROLLED_BACK'`, [companyId, employeeId, year]);
  const row = b.rows[0];
  const adj = await db.query<{ d: string }>(`SELECT COALESCE(SUM(days),0)::text AS d FROM leave_balance_adjustments WHERE company_id=$1 AND employee_id=$2 AND year=$3`, [companyId, employeeId, year]);
  const adjustments = Number(adj.rows[0]?.d ?? 0);
  const monthlyUsed: Record<string, { a: number; c: number }> = {};
  let impA = 0, impC = 0;
  if (row) for (let m = 1; m <= 12; m++) {
    const x = row.monthly_used?.[String(m)];
    const a = Number(x?.a ?? 0), c = Number(x?.c ?? 0);
    monthlyUsed[String(m)] = { a, c }; impA += a; impC += c;
  }
  const after = row ? row.history_through : `${year - 1}-12-31`;
  const sys = await db.query<{ a: string; c: string }>(
    `SELECT COUNT(*) FILTER (WHERE status_code IN ('ANNUAL','PERMITTED_ABSENCE'))::text AS a, COUNT(*) FILTER (WHERE status_code='CASUAL')::text AS c
       FROM attendance_daily_records WHERE company_id=$1 AND employee_id=$2 AND attendance_date > $3::date AND attendance_date >= make_date($4,1,1) AND attendance_date <= make_date($4,12,31)`,
    [companyId, employeeId, after, year]);
  const sa = Number(sys.rows[0]?.a ?? 0), sc = Number(sys.rows[0]?.c ?? 0);
  const imported = !!row && row.status === 'APPROVED';
  let carried = row ? Number(row.carried_annual) : 0;
  let ea = row ? Number(row.entitlement_annual) : 0;
  const ec = row ? Number(row.entitlement_casual) : 0;
  if (!imported && !row) {
    const emp = await db.query<{ hire_date: string | null; birth_date: string | null; insurance_start_date: string | null }>(
      `SELECT hire_date::text AS hire_date, birth_date::text AS birth_date, insurance_start_date::text AS insurance_start_date
         FROM payroll_employees WHERE id=$1 AND company_id=$2`,
      [employeeId, companyId],
    );
    const hire = emp.rows[0]?.hire_date?.slice(0, 10) ?? null;
    if (hire && hire >= '1990-01-01') {
      const { computeAnnualLeaveBalance, tenYearsInsuranceDateFrom } = await import('./leaveBalance.js');
      const bal = computeAnnualLeaveBalance({
        hireDate: hire,
        year,
        birthDate: emp.rows[0]?.birth_date?.slice(0, 10) ?? null,
        tenYearsInsuranceDate: tenYearsInsuranceDateFrom(emp.rows[0]?.insurance_start_date?.slice(0, 10) ?? null),
      });
      carried = 0;
      ea = bal.days;
    }
  }
  const total = carried + ea + ec + adjustments;
  const usedA = impA + sa, usedC = impC + sc;
  return {
    year, imported, status: row?.status ?? null, batchId: row?.batch_id ?? null, approvalDate: row?.approval_date ?? null, historyThrough: row?.history_through ?? null,
    carriedAnnual: carried, entitlementAnnual: ea, entitlementCasual: ec, adjustments, totalEntitlement: total,
    importedUsedAnnual: impA, importedUsedCasual: impC, systemUsedAnnual: sa, systemUsedCasual: sc, usedAnnual: usedA, usedCasual: usedC,
    remaining: total - usedA - usedC, declaredRemaining: row?.declared_remaining != null ? Number(row.declared_remaining) : null, monthlyUsed,
  };
}
