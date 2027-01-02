import type { Pool, PoolClient } from 'pg';
import { fail, loadEgyptSettings, monthStart, rulesFor } from './egyptRules.js';
import { computeServerLine, type ManualItem, type ServerLine } from './payrollEngine.js';
import { SERVER_ITEM_KINDS, isAdditionKind } from './payrollLineItems.js';

/** C-106: شهران تجريبيان، الإكسل مقابل كلوتكس. */
type Db = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;
const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

async function assertTrialMonth(db: Db, companyId: string, year: number, month: number) {
  const settings = await loadEgyptSettings(db, companyId);
  const rules = rulesFor(settings, year, month);
  if (!rules.trial) fail('هذا الشهر خارج الفترة التجريبية');
  return { settings: settings!, rules };
}

const ADVANCE_COLS = `a.id AS advance_id, a.advance_no, a.advance_date::text AS advance_date, e.employee_code, e.full_name`;

/** ما يفعله زر «الشهر دُفع من الإكسل» قبل الضغط عليه. */
export async function trialMonthStatus(db: Db, companyId: string, year: number, month: number) {
  const { settings } = await assertTrialMonth(db, companyId, year, month);
  const closed = (await db.query(
    `SELECT c.closed_at, u.username AS closed_by FROM payroll_trial_closures c LEFT JOIN users u ON u.id = c.closed_by_user_id WHERE c.company_id=$1 AND c.period_year=$2 AND c.period_month=$3`,
    [companyId, year, month])).rows[0] ?? null;
  const ym = year * 100 + month;
  const inst = (await db.query(
    `SELECT i.id, i.installment_no, i.due_year*100+i.due_month AS due, i.amount::float8 AS amount, a.voucher_id, a.is_trial, ${ADVANCE_COLS}
       FROM advance_installments i JOIN payroll_employee_advances a ON a.id=i.advance_id AND a.company_id=i.company_id JOIN payroll_employees e ON e.id=i.employee_id AND e.company_id=i.company_id
      WHERE i.company_id=$1 AND i.status='PENDING' AND a.status='DISBURSED' AND i.due_year*100+i.due_month <= $2 ORDER BY e.full_name, i.due_year, i.due_month`, [companyId, ym])).rows;
  const instant = (await db.query(
    `SELECT a.amount::float8 AS amount, a.voucher_id, ${ADVANCE_COLS}
       FROM payroll_employee_advances a JOIN payroll_employees e ON e.id=a.employee_id AND e.company_id=a.company_id
      WHERE a.company_id=$1 AND a.status='DISBURSED' AND a.settled_at IS NULL AND NOT EXISTS (SELECT 1 FROM advance_installments i WHERE i.advance_id=a.id AND i.company_id=a.company_id)
        AND EXTRACT(YEAR FROM a.advance_date)*100+EXTRACT(MONTH FROM a.advance_date) <= $2 ORDER BY e.full_name`, [companyId, ym])).rows;
  const fromClotex = (r: { voucher_id: string | null }) => r.voucher_id != null;
  return {
    closed,
    trialFrom: settings.trialFrom, trialTo: settings.trialTo,
    /** أقساط هذا الشهر: تُسدد كلها عند القفل. */
    installments: inst.filter((r) => !fromClotex(r) && Number(r.due) === ym),
    /** أقساط أقدم وسلف قديمة بلا أقساط: يختار الموظف ما خصمه الإكسل منها هذا الشهر. */
    overdue: inst.filter((r) => !fromClotex(r) && Number(r.due) < ym),
    instant: instant.filter((r) => !fromClotex(r)),
    /** صُرفت فعلاً من كلوتكس بسند: لا يمسها القفل، ويقرر فيها المحاسب. */
    disbursedFromClotex: [...inst, ...instant].filter(fromClotex),
  };
}

/** «الشهر دُفع من الإكسل»: أقساط الشهر تصير مسددة بلا قيد ولا حركة صندوق. مرة واحدة للشهر، وبالترتيب. */
export async function closeTrialMonth(
  db: Db, input: { companyId: string; userId: string; year: number; month: number; overdueInstallmentIds: string[]; instantAdvanceIds: string[] },
) {
  const { companyId, userId, year, month } = input;
  const { settings } = await assertTrialMonth(db, companyId, year, month);
  await db.query(`SELECT pg_advisory_xact_lock(hashtextextended($1,0))`, [`trial-close:${companyId}`]);
  const first = monthStart(year, month);
  const closures = new Set((await db.query(`SELECT period_year, period_month FROM payroll_trial_closures WHERE company_id=$1`, [companyId])).rows.map((r) => monthStart(r.period_year, r.period_month)));
  if (closures.has(first)) fail('هذا الشهر مقفل مسبقاً: «الشهر دُفع من الإكسل» يعمل مرة واحدة');
  for (let d = settings.trialFrom!; d < first; d = new Date(Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)), 1)).toISOString().slice(0, 10)) {
    if (!closures.has(d)) fail(`اقفل شهر ${d.slice(0, 7)} أولاً`);
  }
  const s = await trialMonthStatus(db, companyId, year, month);
  const overdue = new Set(s.overdue.map((r) => r.id)), instant = new Set(s.instant.map((r) => r.advance_id));
  if (input.overdueInstallmentIds.some((id) => !overdue.has(id)) || input.instantAdvanceIds.some((id) => !instant.has(id))) fail('القائمة تغيّرت. حدّث الصفحة وأعد الاختيار');
  const id = (await db.query(`INSERT INTO payroll_trial_closures (company_id, period_year, period_month, closed_by_user_id) VALUES ($1,$2,$3,$4) RETURNING id`, [companyId, year, month, userId])).rows[0].id as string;
  const installmentIds = [...s.installments.map((r) => r.id as string), ...input.overdueInstallmentIds];
  await db.query(
    `UPDATE advance_installments SET status='PAID', paid_amount=amount, paid_at=now(), paid_by_user_id=$3, trial_closure_id=$4 WHERE company_id=$1 AND id = ANY($2::uuid[]) AND status='PENDING'`,
    [companyId, installmentIds, userId, id]);
  await db.query(
    `UPDATE payroll_employee_advances SET settled_at=now(), trial_closure_id=$3 WHERE company_id=$1 AND id = ANY($2::uuid[]) AND settled_at IS NULL`, [companyId, input.instantAdvanceIds, id]);
  return {
    id, installments: installmentIds.length, instantAdvances: input.instantAdvanceIds.length,
    total: r2([...s.installments, ...s.overdue.filter((r) => input.overdueInstallmentIds.includes(r.id)), ...s.instant.filter((r) => input.instantAdvanceIds.includes(r.advance_id))].reduce((n, r) => n + Number(r.amount), 0)),
    untouchedFromClotex: s.disbursedFromClotex.length,
  };
}

// ───── المقارنة ─────
export const COMPARE_PARTS = ['absence', 'late', 'overtime', 'transport', 'advances', 'insurance', 'tax', 'rounding', 'other'] as const;
export type ComparePart = (typeof COMPARE_PARTS)[number];
const KIND_PART: Record<string, ComparePart> = {
  ATTENDANCE_ABSENCE_DEDUCTION: 'absence', ATTENDANCE_HALF_PAY_DEDUCTION: 'absence', ATTENDANCE_LATE_DEDUCTION: 'late', ATTENDANCE_PERMISSION_DEDUCTION: 'late',
  ATTENDANCE_OVERTIME: 'overtime', OVERTIME: 'overtime', TRANSPORT: 'transport', ADVANCE_INSTALLMENT: 'advances', SOCIAL_INSURANCE: 'insurance', INCOME_TAX: 'tax', ROUNDING_DIFF: 'rounding',
};
const HEADER_PART: Array<[ComparePart, RegExp]> = [
  // «غياب بدون اذن» غياب لا إذن.
  ['late', /تاخير|^(?!.*غياب).*اذن/], ['absence', /غياب|جزاء|مرضي|زواج|بدون راتب/], ['overtime', /اضافي|سهر/], ['transport', /انتقال|مواصلات/],
  ['advances', /سلف|قسط|اقساط/], ['insurance', /تامين/], ['tax', /ضريب/], ['rounding', /فرق.*تقريب|تقريب.*فرق/],
];
const norm = (s: string) => s.replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/\s+/g, ' ').trim();
/** أعمدة العدد (أيام، ساعات، دقائق) ليست مبالغ، إلا إذا كتب العنوان أنها قيمة. */
const isCount = (h: string) => /عدد|ايام|يوم|ساع|دقيق|دقائق|رصيد|تاريخ|نسبة|متبقي|اجمالي/.test(h) && !/قيمة|مبلغ/.test(h);

/** الملف فيه عمود عدد وعمود قيمة للبند نفسه («غياب بدون اذن» ثم «قيمة الغياب…»): حين توجد القيمة لا يُجمع العدد معها. */
const isValue = (h: string) => /قيمة|قيمه|مبلغ|خصم|مستحق/.test(h);

export function excelParts(raw: unknown): { parts: Partial<Record<ComparePart, number>>; columns: Partial<Record<ComparePart, string[]>> } {
  const parts: Partial<Record<ComparePart, number>> = {}, columns: Partial<Record<ComparePart, string[]>> = {};
  const found = Object.entries((raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>).flatMap(([label, value]) => {
    const h = norm(label), amount = Number(value);
    const part = Number.isFinite(amount) && !isCount(h) ? HEADER_PART.find(([, re]) => re.test(h))?.[0] : undefined;
    return part ? [{ label, h, amount, part }] : [];
  });
  const valued = new Set(found.filter((x) => x.part !== 'advances' && isValue(x.h)).map((x) => x.part));
  for (const { label, h, amount, part } of found) {
    if (valued.has(part) && !isValue(h)) continue;
    parts[part] = r2((parts[part] ?? 0) + Math.abs(amount));
    (columns[part] ??= []).push(label);
  }
  return { parts, columns };
}
export const isBankPay = (method: string | null | undefined) => /بنك|تحويل|فيزا|بطاق|حساب|محفظ/.test(norm(method ?? ''));

/** موجب = يزيد راتب الموظف، سالب = ينقصه. */
function clotexParts(line: ServerLine, manual: ManualItem[]): Record<ComparePart, number> {
  const out = Object.fromEntries(COMPARE_PARTS.map((p) => [p, 0])) as Record<ComparePart, number>;
  for (const i of [...line.auto, ...manual]) { const p = KIND_PART[i.kind] ?? 'other'; out[p] = r2(out[p] + (isAdditionKind(i.kind) ? i.amount : -i.amount)); }
  return out;
}

export type CompareRow = { employeeCode: string; fullName: string; paymentMethod?: string | null; finalNet: number; comprehensiveWage?: number | null; rawDetail?: unknown };

/** مقارنة ملف المرتبات بحساب كلوتكس. لا يُحفظ شيء من الملف. */
export async function compareTrialMonth(db: Db, companyId: string, year: number, month: number, rows: CompareRow[]) {
  const { rules } = await assertTrialMonth(db, companyId, year, month);
  const emps = (await db.query(`SELECT id, employee_code, fingerprint_code, full_name FROM payroll_employees WHERE company_id=$1`, [companyId])).rows;
  const byCode = new Map<string, (typeof emps)[number]>();
  for (const e of emps) for (const c of [e.fingerprint_code, String(e.employee_code).replace(/^EMP-/, ''), e.employee_code]) if (c && !byCode.has(String(c))) byCode.set(String(c), e);
  const notes = new Map((await db.query(`SELECT employee_id, difference::float8 AS difference, reason, understood FROM payroll_trial_notes WHERE company_id=$1 AND period_year=$2 AND period_month=$3`, [companyId, year, month])).rows.map((r) => [r.employee_id, r]));
  const manualRows = (await db.query(
    `SELECT l.employee_id, l.id AS line_id, i.kind, i.amount::float8 AS amount, i.note FROM payroll_runs r JOIN payroll_run_lines l ON l.payroll_run_id=r.id AND l.company_id=r.company_id
       LEFT JOIN payroll_run_line_items i ON i.payroll_run_line_id=l.id AND NOT i.is_auto
      WHERE r.company_id=$1 AND r.period_year=$2 AND r.period_month=$3 AND r.status='DRAFT'`, [companyId, year, month])).rows;
  const out = [], unmatched: Array<{ employeeCode: string; fullName: string; excelNet: number }> = [];
  const totals = { bank: 0, cash: 0, excelNet: 0, clotexNet: 0 };
  const counters = { matching: 0, understood: 0, unexplained: 0 };
  const seen = new Set<string>();
  for (const row of rows) {
    const excelNet = r2(row.finalNet);
    totals[isBankPay(row.paymentMethod) ? 'bank' : 'cash'] += excelNet;
    totals.excelNet += excelNet;
    const e = byCode.get(row.employeeCode.trim());
    if (!e || seen.has(e.id)) { unmatched.push({ employeeCode: row.employeeCode, fullName: row.fullName, excelNet }); continue; }
    seen.add(e.id);
    const mine = manualRows.filter((m) => m.employee_id === e.id);
    const manual = mine.filter((m) => m.kind && !SERVER_ITEM_KINDS.has(m.kind)).map((m) => ({ kind: m.kind, amount: m.amount, note: m.note }));
    const line = await computeServerLine(db, companyId, e.id, year, month, rules, manual, mine[0]?.line_id ?? null);
    const clotexNet = r2(line?.net ?? 0);
    totals.clotexNet += clotexNet;
    const difference = r2(clotexNet - excelNet);
    const ex = excelParts(row.rawDetail);
    const cl = line ? clotexParts(line, manual) : null;
    const sign = (p: ComparePart) => (p === 'overtime' || p === 'transport' ? 1 : -1);
    const breakdown = COMPARE_PARTS.map((p) => {
      const clotex = cl?.[p] ?? 0, excel = ex.parts[p] == null ? null : r2(ex.parts[p]! * sign(p));
      return { part: p, clotex, excel, difference: excel == null ? null : r2(clotex - excel), columns: ex.columns[p] ?? [] };
    }).filter((b) => b.clotex !== 0 || b.excel);
    const wageDifference = row.comprehensiveWage ? r2((line?.base ?? 0) - row.comprehensiveWage) : 0;
    // ما لم يفسره البند ولا الأجر يظهر كبند مستقل، فلا يضيع فرق بلا صاحب.
    const unexplained = r2(difference - wageDifference - breakdown.reduce((n, b) => n + (b.difference ?? b.clotex), 0));
    const saved = notes.get(e.id);
    // الملاحظة على فرق قديم لا تُحسب لفرق تغيّر بعدها.
    const note = saved ? { reason: saved.reason, understood: saved.understood === true && Math.abs(saved.difference - difference) < 0.005, stale: Math.abs(saved.difference - difference) >= 0.005 } : null;
    counters[Math.abs(difference) < 0.005 ? 'matching' : note?.understood && note.reason ? 'understood' : 'unexplained']++;
    out.push({ employeeId: e.id, employeeCode: e.employee_code, fullName: e.full_name, excelNet, clotexNet, difference, wageDifference, breakdown, unexplained, note, pendingDecisions: line?.detail.egypt?.shiftDecisions.length ?? 0 });
  }
  return { rows: out, unmatched, counters, totals: { bank: r2(totals.bank), cash: r2(totals.cash), excelNet: r2(totals.excelNet), clotexNet: r2(totals.clotexNet) } };
}

export async function saveTrialNote(db: Db, i: { companyId: string; userId: string; employeeId: string; year: number; month: number; difference: number; reason: string | null; understood: boolean }) {
  await assertTrialMonth(db, i.companyId, i.year, i.month);
  if (i.understood && !i.reason?.trim()) fail('اكتب السبب قبل تعليم الفرق «مفهوم»');
  const r = await db.query(
    `INSERT INTO payroll_trial_notes (company_id, employee_id, period_year, period_month, difference, reason, understood, updated_by_user_id)
     SELECT company_id, id, $3, $4, $5, $6, $7, $8 FROM payroll_employees WHERE id=$2 AND company_id=$1
     ON CONFLICT (company_id, employee_id, period_year, period_month) DO UPDATE SET difference=EXCLUDED.difference, reason=EXCLUDED.reason, understood=EXCLUDED.understood, updated_by_user_id=EXCLUDED.updated_by_user_id, updated_at=now()
     RETURNING id`, [i.companyId, i.employeeId, i.year, i.month, i.difference, i.reason?.trim() || null, i.understood, i.userId]);
  if (!r.rows.length) fail('الموظف غير موجود', 'NOT_FOUND');
}

/** سلفة تجربة أُدخلت بالخطأ: تُلغى ما دام لم يُسدد منها قسط. ليس لها سند ولا قيد. */
export async function cancelTrialAdvance(db: Db, companyId: string, userId: string, advanceId: string) {
  const a = (await db.query(`SELECT id, is_trial, status, settled_at FROM payroll_employee_advances WHERE id=$1 AND company_id=$2 FOR UPDATE`, [advanceId, companyId])).rows[0];
  if (!a) fail('السلفة غير موجودة', 'NOT_FOUND');
  if (!a.is_trial || a.status !== 'DISBURSED') fail('تُلغى هنا سلفة الفترة التجريبية فقط');
  const paid = await db.query(`SELECT 1 FROM advance_installments WHERE advance_id=$1 AND company_id=$2 AND status='PAID' LIMIT 1`, [advanceId, companyId]);
  if (paid.rows.length || a.settled_at) fail('سُدد قسط من هذه السلفة، فلا تُلغى');
  await db.query(`UPDATE payroll_employee_advances SET status='CANCELLED', cancelled_by_user_id=$3, cancelled_at=now() WHERE id=$1 AND company_id=$2`, [advanceId, companyId, userId]);
}
