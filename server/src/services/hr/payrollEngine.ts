import type { Pool, PoolClient } from 'pg';
import { computeMonthDetail, type MonthDetail } from './hrReportService.js';
import { fail, hasDailyTransport, loadEgyptSettings, monthStart, rulesFor, type EgyptSettings, type MonthRules } from './egyptRules.js';
import { SERVER_ITEM_KINDS, sumPayrollItems, type PayrollItemKind } from './payrollLineItems.js';

/**
 * حساب راتب الشهر في مكان واحد (C-099 إلى C-106): الدفع الفردي والمسير الجماعي والكشف ومقارنة الإكسل تقرأ كلها من هنا.
 * المسير الجماعي يبني بنوده هنا فقط حين تكون للشهر قاعدة سارية في فرع مصر؛ وإلا يبقى كما كان.
 */
type Db = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;
const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

export type AutoItem = { kind: PayrollItemKind; amount: number; note: string | null; installmentId?: string | null };

/** الشهر المعتمد يُقرأ من لقطته المجمدة حين يكون الحساب على الخادم، فلا يغيّره تعديل لاحق. */
export async function loadPayrollDetail(db: Db, companyId: string, employeeId: string, year: number, month: number, rules: MonthRules): Promise<MonthDetail | null> {
  if (rules.server) {
    const frozen = await db.query(
      `SELECT snapshot FROM monthly_attendance_reviews WHERE company_id=$1 AND employee_id=$2 AND period_year=$3 AND period_month=$4 AND status='APPROVED' AND snapshot IS NOT NULL`,
      [companyId, employeeId, year, month]);
    if (frozen.rows[0]) return frozen.rows[0].snapshot as MonthDetail;
  }
  return computeMonthDetail(db, companyId, employeeId, year, month);
}

export type DueAdvance = {
  installmentId: string; advanceId: string | null; isInstant: boolean; advanceNo: string; installmentNo: number; dueMonth: number; dueYear: number;
  amount: number; currencyCode: string; isTrial: boolean;
};

/** كل ما يُخصم من سلف الموظف في شهر: الأقساط المستحقة حتى الشهر، والسلف الفورية بلا أقساط. */
export async function loadDueAdvances(db: Db, companyId: string, employeeId: string, year: number, month: number, currencyCode: string): Promise<DueAdvance[]> {
  // الشهر التجريبي المقفل: أقساطه صارت مسددة «من الإكسل» عند القفل، وتبقى ظاهرة في حساب ذلك الشهر نفسه حتى لا يتغير صافيه.
  const closure = (await db.query(`SELECT id FROM payroll_trial_closures WHERE company_id=$1 AND period_year=$2 AND period_month=$3`, [companyId, year, month])).rows[0]?.id ?? null;
  const inst = await db.query(
    `SELECT ai.id, ai.installment_no, ai.due_month, ai.due_year, ai.amount::text AS amount, a.advance_no, a.currency_code, a.is_trial
       FROM advance_installments ai
       JOIN payroll_employee_advances a ON a.id = ai.advance_id AND a.company_id = ai.company_id
      WHERE ai.company_id=$1 AND ai.employee_id=$2 AND a.status='DISBURSED'
        AND ((ai.status='PENDING' AND (ai.due_year * 100 + ai.due_month) <= ($3 * 100 + $4)) OR ai.trial_closure_id = $5)
      ORDER BY ai.due_year, ai.due_month, ai.installment_no`,
    [companyId, employeeId, year, month, closure]);
  const instant = await db.query(
    `SELECT a.id, a.advance_no, a.amount::text AS amount, a.currency_code, a.is_trial
       FROM payroll_employee_advances a
      WHERE a.company_id=$1 AND a.employee_id=$2 AND a.status='DISBURSED' AND (a.settled_at IS NULL OR a.trial_closure_id = $5)
        AND NOT EXISTS (SELECT 1 FROM advance_installments ai WHERE ai.advance_id = a.id AND ai.company_id = a.company_id)
        AND (EXTRACT(YEAR FROM a.advance_date)::int * 100 + EXTRACT(MONTH FROM a.advance_date)::int) <= ($3 * 100 + $4)
      ORDER BY a.advance_date, a.created_at`,
    [companyId, employeeId, year, month, closure]);
  return [
    ...inst.rows.map((r) => ({
      installmentId: String(r.id), advanceId: null, isInstant: false, advanceNo: String(r.advance_no), installmentNo: Number(r.installment_no),
      dueMonth: Number(r.due_month), dueYear: Number(r.due_year), amount: r2(Number(r.amount)), currencyCode: String(r.currency_code || currencyCode), isTrial: r.is_trial === true,
    })),
    ...instant.rows.map((r) => ({
      installmentId: `INSTANT:${r.id}`, advanceId: String(r.id), isInstant: true, advanceNo: String(r.advance_no), installmentNo: 1,
      dueMonth: month, dueYear: year, amount: r2(Number(r.amount)), currencyCode: String(r.currency_code || currencyCode), isTrial: r.is_trial === true,
    })),
  ];
}

/** ما يتسع له الصافي من السلف بترتيبها. ما لا يتسع له يبقى مستحقاً كاملاً. قاعدة واحدة للدفع الفردي والمسير. */
export function fitAdvances(due: DueAdvance[], net: number): { taken: DueAdvance[]; skipped: DueAdvance[]; left: number } {
  const taken: DueAdvance[] = [], skipped: DueAdvance[] = [];
  let left = net;
  for (const a of due) {
    if (a.amount > left + 0.005) { skipped.push(a); continue; }
    taken.push(a);
    left = r2(left - a.amount);
  }
  return { taken, skipped, left };
}

/** C-105: الصافي النهائي لتحت لأقرب خطوة (5 جنيه). للراتب بالجنيه فقط. */
export function roundDown(net: number, step: number | null, currencyCode: string): number {
  if (!step || currencyCode.trim().toUpperCase() !== 'EGP' || !(net > 0)) return r2(net);
  return r2(Math.floor((net + 0.000001) / step) * step);
}

/** بنود الحضور والأجر من تفصيل الشهر. مجموعها مع الأجر الشامل = netEntitlement نفسه، ولا يصير الراتب سالباً. */
export function itemsFromDetail(detail: MonthDetail): AutoItem[] {
  const items: AutoItem[] = [];
  let left = detail.wage.effectiveComprehensive;
  const deduct = (kind: PayrollItemKind, amount: number, note: string) => {
    const a = r2(Math.min(amount, Math.max(0, left)));
    if (a > 0) { items.push({ kind, amount: a, note }); left = r2(left - a); }
  };
  const e = detail.egypt;
  deduct('SERVICE_PRORATION_DEDUCTION', r2(detail.wage.effectiveComprehensive - detail.wage.proratedComprehensive), `مدة الخدمة ${detail.service.serviceDays} يوم من ${detail.service.daysInMonth}`);
  deduct('ATTENDANCE_ABSENCE_DEDUCTION', detail.absence.totalDeduction, `غياب بدون إذن: ${detail.absence.unauthorizedDays} يوم`);
  deduct('ATTENDANCE_HALF_PAY_DEDUCTION', detail.halfPay.deduction, `نصف أجر: ${detail.halfPay.days} يوم`);
  if (e) {
    deduct('ATTENDANCE_LATE_DEDUCTION', e.late.deduction, `تأخير ${e.late.countedMinutes} دقيقة`);
    deduct('ATTENDANCE_PERMISSION_DEDUCTION', e.permission.deduction, `إذن ${e.permission.countedMinutes} دقيقة${e.permission.freeMinutes > 0 ? ` بعد ${e.permission.freeMinutes} بلا خصم` : ''}`);
  }
  if (detail.overtime.totalAmount > 0) { items.push({ kind: 'ATTENDANCE_OVERTIME', amount: r2(detail.overtime.totalAmount), note: 'إضافي الشهر من سجل الحضور' }); left = r2(left + detail.overtime.totalAmount); }
  if (e) {
    if (e.transport.amount > 0) { items.push({ kind: 'TRANSPORT', amount: e.transport.amount, note: `بدل انتقال ${e.transport.days} يوم حضور` }); left = r2(left + e.transport.amount); }
    deduct('SOCIAL_INSURANCE', e.socialInsurance, 'حصة الموظف في التأمينات');
    deduct('INCOME_TAX', e.incomeTax, 'ضريبة الدخل');
  }
  return items;
}

export type ManualItem = { kind: PayrollItemKind; amount: number; note: string | null };
export type ServerLine = {
  base: number; auto: AutoItem[]; allowances: number; deductions: number; net: number; rounding: number;
  /** أقساط لم يتسع لها صافي الشهر: تبقى مستحقة ولا تُخصم. */
  skippedAdvances: DueAdvance[];
  detail: MonthDetail;
};

/** سطر راتب موظف كما يحسبه الخادم. null لموظف لا يُحسب راتبه شهرياً. lineId: سطر المسير نفسه حتى لا تُعد أقساطه محجوزة. */
export async function computeServerLine(
  db: Db, companyId: string, employeeId: string, year: number, month: number, rules: MonthRules, manual: ManualItem[] = [], lineId: string | null = null,
): Promise<ServerLine | null> {
  const detail = await loadPayrollDetail(db, companyId, employeeId, year, month, rules);
  if (!detail?.moneyComputed) return null;
  const auto = itemsFromDetail(detail);
  const base = detail.wage.effectiveComprehensive;
  const sumAll = () => { const s = sumPayrollItems([...auto, ...manual]); return { ...s, net: r2(base + s.additions - s.deductions) }; };
  const reserved = new Set((await db.query(
    `SELECT i.installment_id FROM payroll_run_line_items i JOIN payroll_run_lines l ON l.id = i.payroll_run_line_id
      WHERE i.company_id=$1 AND l.employee_id=$2 AND i.installment_id IS NOT NULL AND ($3::uuid IS NULL OR l.id <> $3)`, [companyId, employeeId, lineId])).rows.map((r) => String(r.installment_id)));
  const due = (await loadDueAdvances(db, companyId, employeeId, year, month, detail.currency)).filter((a) => !reserved.has(a.installmentId));
  const { taken, skipped: skippedAdvances, left: net } = fitAdvances(due, sumAll().net);
  for (const a of taken) {
    auto.push({ kind: 'ADVANCE_INSTALLMENT', amount: a.amount, note: `قسط ${a.installmentNo} من سلفة ${a.advanceNo}`, installmentId: a.installmentId });
  }
  const rounded = roundDown(net, rules.roundingStep, detail.currency);
  const rounding = r2(net - rounded);
  if (rounding > 0) auto.push({ kind: 'ROUNDING_DIFF', amount: rounding, note: `تقريب لتحت لأقرب ${rules.roundingStep}` });
  const t = sumAll();
  return { base, auto, allowances: t.additions, deductions: t.deductions, net: t.net, rounding, skippedAdvances, detail };
}

type RunLine = { id: string; employee_id: string; full_name: string };
async function loadRun(db: Db, companyId: string, runId: string) {
  const run = (await db.query(`SELECT period_year, period_month FROM payroll_runs WHERE id=$1 AND company_id=$2`, [runId, companyId])).rows[0];
  if (!run) fail('مسير الرواتب غير موجود', 'NOT_FOUND');
  const lines = await db.query(
    `SELECT l.id, l.employee_id, e.full_name FROM payroll_run_lines l JOIN payroll_employees e ON e.id = l.employee_id AND e.company_id = l.company_id
      WHERE l.payroll_run_id=$1 AND l.company_id=$2 ORDER BY l.id FOR UPDATE OF l`, [runId, companyId]);
  return { year: Number(run.period_year), month: Number(run.period_month), lines: lines.rows as RunLine[] };
}
const manualItems = async (db: Db, companyId: string, lineId: string): Promise<ManualItem[]> =>
  (await db.query(`SELECT kind, amount::text AS amount, note FROM payroll_run_line_items WHERE payroll_run_line_id=$1 AND company_id=$2 AND NOT is_auto ORDER BY created_at, id`, [lineId, companyId]))
    .rows.filter((r) => !SERVER_ITEM_KINDS.has(r.kind)).map((r) => ({ kind: r.kind, amount: Number(r.amount), note: r.note }));

/** الأجر الشهري وحده يُحسب على الخادم. الأسبوعي وغيره: سطره ببنوده كما كان قبل القاعدة. */
export async function isServerPaid(db: Db, companyId: string, employeeId: string): Promise<boolean> {
  return (await db.query(`SELECT 1 FROM payroll_employees WHERE id=$1 AND company_id=$2 AND salary_period='monthly'`, [employeeId, companyId])).rows.length > 0;
}

/** راتب الشهر نفسه لا يُدفع مرتين: مرة فردياً ومرة في مسير. الأجر الأسبوعي له أكثر من مسير في الشهر. */
async function assertNotPaidElsewhere(db: Db, companyId: string, runId: string, year: number, month: number, lines: RunLine[]) {
  const r = await db.query(
    `SELECT DISTINCT e.full_name FROM payroll_run_lines l JOIN payroll_runs r ON r.id = l.payroll_run_id AND r.company_id = l.company_id
       JOIN payroll_employees e ON e.id = l.employee_id AND e.company_id = l.company_id
      WHERE l.company_id=$1 AND e.salary_period='monthly' AND r.id <> $2 AND r.period_year=$3 AND r.period_month=$4 AND r.status IN ('CONFIRMED','PAID') AND l.employee_id = ANY($5::uuid[]) ORDER BY 1`,
    [companyId, runId, year, month, lines.map((l) => l.employee_id)]);
  if (r.rows.length) fail(`لهؤلاء راتب مؤكد أو مدفوع عن الشهر نفسه: ${r.rows.map((x) => x.full_name).join('، ')}. احذفهم من هذا المسير`);
}

/** سلفة فورية بلا جدول أقساط تدخل المسير كقسط واحد بقيمتها كاملة، حتى يُربط الخصم بها ولا يتكرر. */
async function installmentForInstant(db: Db, companyId: string, advanceId: string): Promise<string> {
  const r = await db.query(
    `INSERT INTO advance_installments (company_id, advance_id, employee_id, installment_no, due_month, due_year, amount)
     SELECT company_id, id, employee_id, 1, EXTRACT(MONTH FROM advance_date)::int, EXTRACT(YEAR FROM advance_date)::int, amount
       FROM payroll_employee_advances WHERE id=$1 AND company_id=$2 RETURNING id`, [advanceId, companyId]);
  return String(r.rows[0].id);
}

/** يعيد بناء مسير مسودة بحساب الخادم. false حين لا قاعدة للشهر، فيبقى المسير كما أُدخل. */
export async function rebuildServerRun(db: Db, companyId: string, userId: string | null, runId: string, onlyLineId?: string): Promise<boolean> {
  const settings = await loadEgyptSettings(db, companyId);
  const run = settings ? await loadRun(db, companyId, runId) : null;
  const rules = run ? rulesFor(settings, run.year, run.month) : null;
  if (!run || !rules?.server) return false;
  await assertNotPaidElsewhere(db, companyId, runId, run.year, run.month, run.lines);
  for (const line of run.lines.filter((l) => !onlyLineId || l.id === onlyLineId)) {
    const manual = await manualItems(db, companyId, line.id);
    if (manual.some((i) => i.kind === 'TRANSPORT') && (await hasDailyTransport(db, companyId, line.employee_id, monthStart(run.year, run.month)))) {
      fail(`لـ${line.full_name} بدل انتقال لليوم، فلا يُضاف له بند «بدل مواصلات» يدوي`);
    }
    const c = await computeServerLine(db, companyId, line.employee_id, run.year, run.month, rules, manual, line.id);
    if (!c) continue;
    if (c.net < 0) fail(`الخصومات اليدوية لـ${line.full_name} أكبر من راتبه`);
    await db.query(`DELETE FROM payroll_run_line_items WHERE payroll_run_line_id=$1 AND company_id=$2 AND (is_auto OR kind = ANY($3::text[]))`, [line.id, companyId, [...SERVER_ITEM_KINDS]]);
    for (const it of c.auto) {
      const installmentId = it.installmentId?.startsWith('INSTANT:') ? await installmentForInstant(db, companyId, it.installmentId.slice(8)) : it.installmentId ?? null;
      await db.query(
        `INSERT INTO payroll_run_line_items (company_id, payroll_run_line_id, kind, amount, note, created_by_user_id, installment_id, is_auto) VALUES ($1,$2,$3,$4,$5,$6,$7,true)`,
        [companyId, line.id, it.kind, it.amount, it.note, userId, installmentId]);
    }
    await db.query(
      `UPDATE payroll_run_lines SET base_salary=$3, allowances=$4, deductions=$5, net_salary=$6, rounding_adjustment=$7 WHERE id=$1 AND company_id=$2`,
      [line.id, companyId, c.base, c.allowances, c.deductions, c.net, c.rounding]);
  }
  await db.query(
    `UPDATE payroll_runs r SET total_base=s.tb, total_allowances=s.ta, total_deductions=s.td, total_net=s.tn, updated_at=now()
       FROM (SELECT COALESCE(SUM(base_salary),0) tb, COALESCE(SUM(allowances),0) ta, COALESCE(SUM(deductions),0) td, COALESCE(SUM(net_salary),0) tn
               FROM payroll_run_lines WHERE payroll_run_id=$1 AND company_id=$2) s WHERE r.id=$1 AND r.company_id=$2`, [runId, companyId]);
  return true;
}

/** شروط فرع مصر قبل تأكيد راتب أو دفعه في أي من المسارين. */
export async function assertPeriodPayable(db: Db, companyId: string, settings: EgyptSettings | null, year: number, month: number): Promise<void> {
  if (!settings) return;
  if (rulesFor(settings, year, month).trial) fail('هذا الشهر ضمن الفترة التجريبية: الراتب الفعلي يُدفع من الإكسل ويُسجَّل من شاشة المصروفات', 'TRIAL_PERIOD');
  const first = monthStart(year, month);
  if (settings.trialFrom && settings.trialTo && first > settings.trialTo) {
    const closed = new Set((await db.query(`SELECT period_year, period_month FROM payroll_trial_closures WHERE company_id=$1`, [companyId])).rows.map((r) => monthStart(Number(r.period_year), Number(r.period_month))));
    for (let d = settings.trialFrom; d <= settings.trialTo; d = new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)), 1)).toISOString().slice(0, 10)) {
      if (!closed.has(d)) fail(`اقفل الشهر التجريبي ${d.slice(0, 7)} أولاً بزر «الشهر دُفع من الإكسل»، وإلا خُصمت أقساطه مرة ثانية`, 'TRIAL_NOT_CLOSED');
    }
  }
}
/** C-104 بند 3: القيد الحالي يرحّل الصافي وحده ولا يسجل المستحق للتأمينات والضرائب. */
export function assertNoStatutory(amount: number): void {
  if (amount > 0) fail('قيد التأمينات والضريبة غير مضبوط بعد', 'STATUTORY_GL_PENDING');
}

/** قبل تأكيد المسير: الشروط أعلاه، ومطابقة البنود المحفوظة لحساب الخادم الآن. */
export async function assertServerRunConfirmable(db: Db, companyId: string, runId: string): Promise<void> {
  const settings = await loadEgyptSettings(db, companyId);
  if (!settings) return;
  const run = await loadRun(db, companyId, runId);
  await assertPeriodPayable(db, companyId, settings, run.year, run.month);
  const rules = rulesFor(settings, run.year, run.month);
  if (!rules.server) return;
  await assertNotPaidElsewhere(db, companyId, runId, run.year, run.month, run.lines);
  const changed: string[] = [];
  const signature = (items: Array<{ kind: string; amount: number; installmentId?: string | null }>) => items.map((i) => `${i.kind}:${Number(i.amount).toFixed(2)}:${i.installmentId ?? ''}`).sort().join('|');
  for (const line of run.lines) {
    const c = await computeServerLine(db, companyId, line.employee_id, run.year, run.month, rules, await manualItems(db, companyId, line.id), line.id);
    if (!c) continue;
    assertNoStatutory(c.auto.filter((i) => i.kind === 'SOCIAL_INSURANCE' || i.kind === 'INCOME_TAX').reduce((n, i) => n + i.amount, 0));
    const saved = await db.query(`SELECT kind, amount::text AS amount, installment_id AS "installmentId" FROM payroll_run_line_items WHERE payroll_run_line_id=$1 AND company_id=$2 AND is_auto`, [line.id, companyId]);
    const net = Number((await db.query(`SELECT net_salary FROM payroll_run_lines WHERE id=$1 AND company_id=$2`, [line.id, companyId])).rows[0].net_salary);
    if (Math.abs(net - c.net) > 0.005 || signature(saved.rows as never) !== signature(c.auto)) changed.push(line.full_name);
  }
  if (changed.length) fail(`تغيّر الحضور أو السلف بعد إعداد المسير: ${changed.join('، ')}. اضغط «إعادة الحساب» ثم أكّد`, 'RUN_OUTDATED');
}
