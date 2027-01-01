import type { Pool, PoolClient } from 'pg';
import { pickEffectiveWage, type WageHistoryPoint } from './wageStructure.js';
import { todayYmd } from '../../utils/businessDate.js';

type Db = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

const todayIso = () => todayYmd();

/**
 * يطبّق على حقول الموظف الحالية آخر تغيير أجر حان سريانه (تغيير مؤرخ بتاريخ مستقبلي لا يمسّ الأجر الحالي قبل موعده).
 * لا يلمس أي مسير أو سجل تاريخي: المسيرات تحمل أرقامها وقت إنشائها.
 */
export async function applyDueWageChanges(db: Db, companyId: string, today: string = todayIso()): Promise<number> {
  const due = await db.query<{ id: string; employee_id: string; base_salary: string; components: Record<string, number> | null }>(
    `SELECT DISTINCT ON (h.employee_id) h.id, h.employee_id, h.base_salary::text AS base_salary, h.components
       FROM employee_wage_rule_history h
      WHERE h.company_id = $1 AND h.applied_at IS NULL AND h.change_type IN ('ANNUAL_INCREASE', 'ADJUSTMENT') AND h.effective_from <= $2::date
      ORDER BY h.employee_id, h.effective_from DESC, h.created_at DESC`,
    [companyId, today],
  );
  for (const r of due.rows) {
    const c = r.components;
    await db.query(
      `UPDATE payroll_employees SET base_salary = $3,
              basic_wage = COALESCE($4::numeric, basic_wage),
              transport_allowance = COALESCE($5::numeric, transport_allowance),
              other_allowances = COALESCE($6::numeric, other_allowances),
              regularity_incentive = COALESCE($7::numeric, regularity_incentive),
              quality_incentive = COALESCE($8::numeric, quality_incentive),
              updated_at = now()
        WHERE id = $1 AND company_id = $2`,
      [r.employee_id, companyId, r.base_salary, c?.basic ?? null, c?.transport ?? null, c?.other ?? null, c?.regularity ?? null, c?.quality ?? null],
    );
  }
  if (due.rows.length) {
    await db.query(
      `UPDATE employee_wage_rule_history SET applied_at = now()
        WHERE company_id = $1 AND applied_at IS NULL AND change_type IN ('ANNUAL_INCREASE', 'ADJUSTMENT') AND effective_from <= $2::date`,
      [companyId, today],
    );
  }
  return due.rows.length;
}

/** سجل الأجور لعدة موظفين (أو كلهم) مفهرساً بمعرّف الموظف. */
export async function loadWageHistories(db: Db, companyId: string, employeeIds?: string[]): Promise<Map<string, WageHistoryPoint[]>> {
  const rows = await db.query<{ employee_id: string; effective_from: string; base_salary: string; created_at: string; components: WageHistoryPoint['components'] }>(
    `SELECT employee_id, effective_from::text AS effective_from, base_salary::text AS base_salary, created_at::text AS created_at, components
       FROM employee_wage_rule_history
      WHERE company_id = $1 ${employeeIds ? 'AND employee_id = ANY($2::uuid[])' : ''}`,
    employeeIds ? [companyId, employeeIds] : [companyId],
  );
  const out = new Map<string, WageHistoryPoint[]>();
  for (const r of rows.rows) {
    const arr = out.get(r.employee_id) ?? [];
    arr.push({ effectiveFrom: r.effective_from, wage: Number(r.base_salary), createdAt: r.created_at, components: r.components });
    out.set(r.employee_id, arr);
  }
  return out;
}

/** الأجر الشامل الساري لموظف في تاريخ معيّن (سجل الأجور ثم الأجر الحالي كاحتياط). */
export function effectiveWageOn(histories: Map<string, WageHistoryPoint[]>, employeeId: string, currentWage: number, onDate: string): number {
  return pickEffectiveWage(histories.get(employeeId) ?? [], onDate, currentWage);
}

export type WageChangeInput = {
  employeeId: string;
  companyId: string;
  userId: string | null;
  changeType: 'ANNUAL_INCREASE' | 'ADJUSTMENT';
  effectiveFrom: string;
  newWage: number;
  previousWage: number;
  reason?: string | null;
  components?: Record<string, number> | null;
};

/** يسجّل تغيير أجر كسجل مستقل. الحالي يتغيّر فوراً فقط إن حان تاريخ السريان. */
export async function recordWageChange(db: Db, input: WageChangeInput, today: string = todayIso()): Promise<{ id: string; appliedNow: boolean }> {
  const appliedNow = input.effectiveFrom <= today;
  const ins = await db.query<{ id: string }>(
    `INSERT INTO employee_wage_rule_history
       (company_id, employee_id, effective_from, base_salary, previous_wage, change_type, notes, components, created_by_user_id, applied_at)
     VALUES ($1,$2,$3::date,$4,$5,$6,$7,$8::jsonb,$9,NULL)
     RETURNING id`,
    [input.companyId, input.employeeId, input.effectiveFrom, input.newWage, input.previousWage, input.changeType, input.reason?.trim() || null,
      input.components ? JSON.stringify(input.components) : null, input.userId],
  );
  if (appliedNow) await applyDueWageChanges(db, input.companyId, today);
  return { id: ins.rows[0].id, appliedNow };
}
