import type { Pool, PoolClient } from 'pg';
import { todayYmd } from '../../utils/businessDate.js';

type Db = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;
type Period = { year: number; month: number };

/** الشهر الحالي إن لم يُرسل، كما في ملخص الموظف الواحد. null = غير صالح. */
export function payrollHomePeriod(q: { year?: string; month?: string }): Period | null {
  const today = todayYmd();
  const year = Number.parseInt(q.year ?? '', 10) || Number(today.slice(0, 4)), month = Number.parseInt(q.month ?? '', 10) || Number(today.slice(5, 7));
  return year >= 2000 && year <= 2100 && month >= 1 && month <= 12 ? { year, month } : null;
}

type Summary = {
  employee: { id: string; employee_code: string; full_name: string }; currencyCode: string;
  baseOrComprehensive: number; netEntitlement: number; dueAdvancesTotal: number; alreadySettledAdvances: number; alreadyPaid: number; remainingPayable: number;
} | null;
export type PayrollHomeRow = {
  employeeId: string; employeeCode: string; fullName: string; currency: string;
  salary: number; netEntitlement: number;
  /** سلف هذا الشهر: المستحق خصمه الآن، وما خُصم بدفعة سابقة. */
  advancesDue: number; advancesSettled: number;
  paid: number; remaining: number;
};

const PARALLEL = 4;
const r2 = (n: number) => Math.round(n * 100) / 100;

/** C-110: صف لكل موظف فعّال. لا معادلة هنا: كل الأرقام من ملخص الراتب نفسه. */
export async function payrollHomeTable(
  db: Db, companyId: string, period: Period, summarize: (db: never, companyId: string, employeeId: string, year: number, month: number) => Promise<Summary>,
): Promise<{ year: number; month: number; rows: PayrollHomeRow[]; totals: Array<{ currency: string; salary: number; paid: number; remaining: number }> }> {
  const ids = (await db.query<{ id: string }>(`SELECT id FROM payroll_employees WHERE company_id=$1 AND is_active=true ORDER BY full_name, employee_code`, [companyId])).rows.map((r) => r.id);
  const rows: PayrollHomeRow[] = [];
  for (let i = 0; i < ids.length; i += PARALLEL) {
    for (const s of await Promise.all(ids.slice(i, i + PARALLEL).map((id) => summarize(db as never, companyId, id, period.year, period.month)))) {
      if (!s) continue;
      rows.push({
        employeeId: s.employee.id, employeeCode: s.employee.employee_code, fullName: s.employee.full_name, currency: s.currencyCode,
        salary: s.baseOrComprehensive, netEntitlement: s.netEntitlement, advancesDue: s.dueAdvancesTotal, advancesSettled: s.alreadySettledAdvances, paid: s.alreadyPaid, remaining: s.remainingPayable,
      });
    }
  }
  const totals = [...new Set(rows.map((r) => r.currency))].sort().map((currency) => {
    const mine = rows.filter((r) => r.currency === currency), sum = (k: 'salary' | 'paid' | 'remaining') => r2(mine.reduce((n, r) => n + r[k], 0));
    return { currency, salary: sum('salary'), paid: sum('paid'), remaining: sum('remaining') };
  });
  return { ...period, rows, totals };
}
