import type { Pool, PoolClient } from 'pg';
import { nativeLedgerCurrency } from '../nativeLedgerPolicy.js';
import { pickEffectiveRecord } from './wageStructure.js';
import { loadWageHistories } from './employeeWageService.js';

/**
 * C-099 إلى C-106: قواعد رواتب فرع مصر. فرع غير مصر، أو شهر بلا قاعدة سارية: كل شيء مطفأ والحساب كما كان.
 */
type Db = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export const fail = (message: string, code = 'VALIDATION'): never => {
  throw Object.assign(new Error(message), { code });
};
const pad = (n: number) => String(n).padStart(2, '0');
export const monthStart = (year: number, month: number) => `${year}-${pad(month)}-01`;
export const monthEnd = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);

export type RuleVersion = {
  effectiveFrom: string; lateEnabled: boolean; lateGraceMinutes: number; roundingStep: number | null;
  advanceCapPercent: number | null; minWageAmount: number | null;
  /** C-124: دقائق إذن بلا خصم في الشهر. فارغ = لا شيء مجاني. */
  freePermissionMinutes: number | null;
};
export type EgyptSettings = {
  versions: RuleVersion[];
  paydayDay: number | null;
  trialFrom: string | null;
  trialTo: string | null;
  /** أول تاريخ لمبلغ مؤرخ (بدل يومي أو تأمين أو ضريبة) في الفرع: وجوده وحده يلزم له حساب الخادم. */
  firstDatedAmount: string | null;
};
export type MonthRules = {
  late: boolean; graceMinutes: number; freePermissionMinutes: number; roundingStep: number | null; trial: boolean;
  advanceCapPercent: number | null; minWageAmount: number | null;
  /** الخادم يبني كل بنود المسير الآلية، ولا يأخذ أرقام الشاشة. */
  server: boolean;
};

/** null لفرع غير مصر. */
export async function loadEgyptSettings(db: Db, companyId: string): Promise<EgyptSettings | null> {
  if (!(await nativeLedgerCurrency(db as never, companyId))) return null;
  const versions = await db.query(
    `SELECT effective_from::text AS f, late_enabled, late_grace_minutes, rounding_step::text AS step, advance_cap_percent::text AS cap, min_wage_amount::text AS minw, free_permission_minutes AS free_perm
       FROM hr_payroll_rules WHERE company_id=$1 ORDER BY effective_from`, [companyId]);
  const s = (await db.query(
    `SELECT h.payday_day, h.trial_from::text AS trial_from, h.trial_to::text AS trial_to,
            (SELECT min(a.effective_from)::text FROM employee_dated_amounts a WHERE a.company_id = c.id AND a.amount > 0) AS first_amount
       FROM companies c LEFT JOIN hr_settings h ON h.company_id = c.id WHERE c.id=$1`, [companyId])).rows[0];
  const num = (v: unknown) => (v == null ? null : Number(v));
  return {
    versions: versions.rows.map((r) => ({
      effectiveFrom: r.f, lateEnabled: r.late_enabled, lateGraceMinutes: Number(r.late_grace_minutes), roundingStep: num(r.step),
      advanceCapPercent: num(r.cap), minWageAmount: num(r.minw), freePermissionMinutes: num(r.free_perm),
    })),
    paydayDay: num(s?.payday_day), trialFrom: s?.trial_from ?? null, trialTo: s?.trial_to ?? null, firstDatedAmount: s?.first_amount ?? null,
  };
}

const OFF: MonthRules = { late: false, graceMinutes: 0, freePermissionMinutes: 0, roundingStep: null, trial: false, advanceCapPercent: null, minWageAmount: null, server: false };

export function rulesFor(s: EgyptSettings | null, year: number, month: number): MonthRules {
  if (!s) return OFF;
  const first = monthStart(year, month);
  const v = s.versions.filter((x) => x.effectiveFrom <= first).at(-1);
  const trial = s.trialFrom != null && s.trialTo != null && first >= s.trialFrom && first <= s.trialTo;
  const late = v?.lateEnabled ?? false;
  const roundingStep = v?.roundingStep ?? null;
  return {
    late, graceMinutes: v?.lateGraceMinutes ?? 0, freePermissionMinutes: v?.freePermissionMinutes ?? 0, roundingStep, trial,
    advanceCapPercent: v?.advanceCapPercent ?? null, minWageAmount: v?.minWageAmount ?? null,
    server: late || roundingStep != null || trial || (s.firstDatedAmount != null && s.firstDatedAmount <= monthEnd(year, month)),
  };
}

export const loadMonthRules = async (db: Db, companyId: string, year: number, month: number) => rulesFor(await loadEgyptSettings(db, companyId), year, month);

/** آخر شهر فيه كشف معتمد أو مسير مؤكد/مدفوع، من شهر معيّن فصاعداً. لا يُغيَّر ما يسري على شهر مقفل. */
async function lockedMonthFrom(db: Db, companyId: string, from: string, employeeId?: string): Promise<string | null> {
  const r = await db.query(
    `SELECT max(ym) AS ym FROM (
       SELECT period_year*100+period_month AS ym FROM monthly_attendance_reviews
        WHERE company_id=$1 AND status='APPROVED' AND ($3::uuid IS NULL OR employee_id=$3)
       UNION ALL
       SELECT r.period_year*100+r.period_month FROM payroll_runs r
        WHERE r.company_id=$1 AND r.status IN ('CONFIRMED','PAID')
          AND ($3::uuid IS NULL OR EXISTS (SELECT 1 FROM payroll_run_lines l WHERE l.payroll_run_id=r.id AND l.company_id=r.company_id AND l.employee_id=$3))
     ) x WHERE ym >= $2::int`,
    [companyId, Number(from.slice(0, 7).replace('-', '')), employeeId ?? null]);
  const ym = r.rows[0]?.ym;
  return ym == null ? null : `${String(ym).slice(0, 4)}-${String(ym).slice(4)}`;
}

export async function assertMonthsOpen(db: Db, companyId: string, from: string, employeeId?: string) {
  const locked = await lockedMonthFrom(db, companyId, from, employeeId);
  if (locked) fail(`لا يسري التغيير من ${from.slice(0, 7)}: شهر ${locked} معتمد أو راتبه مؤكد أو مدفوع${employeeId ? ' لهذا الموظف' : ''}. اختر شهراً بعده`);
}

export const isMonthStart = (d: string) => /^\d{4}-(0[1-9]|1[0-2])-01$/.test(d);

/** قاعدة جديدة من شهر، أو تعديل قاعدة الشهر نفسه ما دام غير مقفل. */
export async function saveRuleVersion(db: Db, companyId: string, userId: string | null, v: RuleVersion): Promise<void> {
  if (!(await nativeLedgerCurrency(db as never, companyId))) fail('هذه القواعد لفرع مصر فقط');
  if (!isMonthStart(v.effectiveFrom)) fail('القاعدة تسري من أول يوم في الشهر');
  await assertMonthsOpen(db, companyId, v.effectiveFrom);
  await db.query(
    `INSERT INTO hr_payroll_rules (company_id, effective_from, late_enabled, late_grace_minutes, rounding_step, advance_cap_percent, min_wage_amount, created_by_user_id, free_permission_minutes)
     VALUES ($1,$2::date,$3,$4,$5,$6,$7,$8,$9)
     ON CONFLICT (company_id, effective_from) DO UPDATE SET late_enabled=$3, late_grace_minutes=$4, rounding_step=$5, advance_cap_percent=$6, min_wage_amount=$7, created_by_user_id=$8, free_permission_minutes=$9, created_at=now()`,
    [companyId, v.effectiveFrom, v.lateEnabled, v.lateGraceMinutes, v.roundingStep, v.advanceCapPercent, v.minWageAmount, userId, v.freePermissionMinutes]);
}

export async function savePayday(db: Db, companyId: string, userId: string | null, day: number | null): Promise<void> {
  if (!(await nativeLedgerCurrency(db as never, companyId))) fail('هذا الإعداد لفرع مصر فقط');
  await db.query(
    `INSERT INTO hr_settings (company_id, payday_day, updated_by_user_id, updated_at) VALUES ($1,$2,$3,now())
     ON CONFLICT (company_id) DO UPDATE SET payday_day=$2, updated_by_user_id=$3, updated_at=now()`, [companyId, day, userId]);
}

export async function saveTrialPeriod(db: Db, companyId: string, userId: string | null, from: string | null, to: string | null): Promise<void> {
  if (!(await nativeLedgerCurrency(db as never, companyId))) fail('الفترة التجريبية لفرع مصر فقط');
  if ((from == null) !== (to == null)) fail('حدد بداية الفترة التجريبية ونهايتها');
  if (from && to && (!isMonthStart(from) || !isMonthStart(to) || from > to)) fail('الفترة التجريبية من شهر إلى شهر، والبداية قبل النهاية');
  const inRange = (ym: number) => from != null && to != null && ym >= Number(from.slice(0, 7).replace('-', '')) && ym <= Number(to.slice(0, 7).replace('-', ''));
  const closed = await db.query(`SELECT period_year*100+period_month AS ym FROM payroll_trial_closures WHERE company_id=$1`, [companyId]);
  if (closed.rows.some((r) => !inRange(Number(r.ym)))) fail('شهر تجريبي مقفل لا يخرج من الفترة التجريبية');
  const paid = await db.query(`SELECT period_year*100+period_month AS ym FROM payroll_runs WHERE company_id=$1 AND status IN ('CONFIRMED','PAID')`, [companyId]);
  if (paid.rows.some((r) => inRange(Number(r.ym)))) fail('في هذه الفترة راتب مؤكد أو مدفوع من كلوتكس، فلا تكون تجريبية');
  await db.query(
    `INSERT INTO hr_settings (company_id, trial_from, trial_to, updated_by_user_id, updated_at) VALUES ($1,$2::date,$3::date,$4,now())
     ON CONFLICT (company_id) DO UPDATE SET trial_from=$2::date, trial_to=$3::date, updated_by_user_id=$4, updated_at=now()`, [companyId, from, to, userId]);
}

/** سلفة تجربة تدخل شهراً أُقفل «من الإكسل» يبقى قسطها مستحقاً ويُخصم من أول راتب فعلي. */
export async function trialMonthClosed(db: Db, companyId: string, year: number, month: number): Promise<boolean> {
  return (await db.query(`SELECT 1 FROM payroll_trial_closures WHERE company_id=$1 AND period_year=$2 AND period_month=$3`, [companyId, year, month])).rows.length > 0;
}

// ───── المبالغ المؤرخة للموظف ─────
export type DatedAmountKind = 'DAILY_TRANSPORT' | 'SOCIAL_INSURANCE' | 'INCOME_TAX';
export type DatedAmount = { kind: DatedAmountKind; effectiveFrom: string; amount: number };

/** مرتبة من الأقدم إلى الأحدث؛ وآخر ما أُدخل للتاريخ نفسه هو الساري. */
export async function loadDatedAmounts(db: Db, companyId: string, employeeId: string): Promise<DatedAmount[]> {
  const r = await db.query(
    `SELECT kind, effective_from::text AS f, amount::text AS amount FROM employee_dated_amounts WHERE company_id=$1 AND employee_id=$2 ORDER BY effective_from, seq`,
    [companyId, employeeId]);
  return r.rows.map((x) => ({ kind: x.kind, effectiveFrom: x.f, amount: Number(x.amount) }));
}
export const amountOn = (rows: DatedAmount[], kind: DatedAmountKind, date: string) =>
  rows.filter((x) => x.kind === kind && x.effectiveFrom <= date).at(-1)?.amount ?? 0;

/** هل للموظف بدل انتقال لليوم في هذا التاريخ أو بعده؟ */
export async function hasDailyTransport(db: Db, companyId: string, employeeId: string, from: string): Promise<boolean> {
  const rows = await loadDatedAmounts(db, companyId, employeeId);
  return amountOn(rows, 'DAILY_TRANSPORT', from) > 0 || rows.some((x) => x.kind === 'DAILY_TRANSPORT' && x.effectiveFrom > from && x.amount > 0);
}
/** لا يجتمع بدل الانتقال الثابت مع بدل اليوم. */
export async function assertFixedTransportAllowed(db: Db, companyId: string, employeeId: string, fixedTransport: number, from: string): Promise<void> {
  if (fixedTransport > 0 && (await hasDailyTransport(db, companyId, employeeId, from))) fail('لهذا الموظف بدل انتقال لليوم، فلا يُضاف له بدل انتقال ثابت');
}

export async function setDatedAmount(
  db: Db, input: { companyId: string; userId: string | null; employeeId: string; kind: DatedAmountKind; effectiveFrom: string; amount: number; notes?: string | null },
): Promise<void> {
  const { companyId, employeeId, kind, effectiveFrom, amount } = input;
  if (!(await nativeLedgerCurrency(db as never, companyId))) fail('هذا الحقل لفرع مصر فقط');
  const e = (await db.query(`SELECT transport_allowance FROM payroll_employees WHERE id=$1 AND company_id=$2 FOR UPDATE`, [employeeId, companyId])).rows[0];
  if (!e) fail('الموظف غير موجود', 'NOT_FOUND');
  // الأجر يُقرأ من أول الشهر: بدل يبدأ من نصفه يجتمع مع الثابت في الشهر نفسه.
  if (!isMonthStart(effectiveFrom)) fail('المبلغ يسري من أول يوم في الشهر');
  await assertMonthsOpen(db, companyId, effectiveFrom, employeeId);
  if (kind === 'DAILY_TRANSPORT' && amount > 0) {
    const history = (await loadWageHistories(db as never, companyId, [employeeId])).get(employeeId) ?? [];
    const fixed = Number(pickEffectiveRecord(history, effectiveFrom)?.components?.transport ?? e.transport_allowance ?? 0);
    if (fixed > 0 || history.some((h) => h.effectiveFrom > effectiveFrom && Number(h.components?.transport ?? 0) > 0)) {
      fail('لهذا الموظف بدل انتقال ثابت ضمن أجره. اجعله صفراً بتعديل أجر من التاريخ نفسه، ثم أدخل بدل اليوم');
    }
  }
  await db.query(
    `INSERT INTO employee_dated_amounts (company_id, employee_id, kind, effective_from, amount, notes, created_by_user_id) VALUES ($1,$2,$3,$4::date,$5,$6,$7)`,
    [companyId, employeeId, kind, effectiveFrom, amount, input.notes?.trim() || null, input.userId]);
}

// ───── موعد القبض ─────
/** راتب الشهر السابق يُقبض يوم X من هذا الشهر. */
export function paydayReminder(s: EgyptSettings | null, today: string): { period: string; dueDate: string; daysLeft: number } | null {
  if (!s?.paydayDay) return null;
  const [y, m] = today.split('-').map(Number);
  const dueDate = `${today.slice(0, 8)}${pad(s.paydayDay)}`;
  const prev = m === 1 ? `${y - 1}-12` : `${y}-${pad(m - 1)}`;
  return { period: prev, dueDate, daysLeft: Math.round((Date.parse(dueDate) - Date.parse(today)) / 86400000) };
}
