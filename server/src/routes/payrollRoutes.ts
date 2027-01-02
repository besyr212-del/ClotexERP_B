import type { FastifyPluginAsync } from 'fastify';
import { listHrAudit } from '../services/hr/hrAuditLog.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { generateDocumentNo } from '../utils/documentNumbers.js';
import { postPayrollAccrualToGl, postPayrollPaymentToGl, reversePayrollAccrualGl, reversePayrollPaymentGl } from '../services/glPostingService.js';
import { applyPayrollCashOut, assertPayrollCashbox, reversePayrollCashOut } from '../services/payrollCashboxService.js';
import { resolveCashboxOutAmount, resolvePaymentRateToUsd } from '../services/cashboxCrossCurrencyService.js';
import { effectiveConvertToUsd, nativeLedgerCurrency } from '../services/nativeLedgerPolicy.js';
import { importDepartmentPayrollExcel } from '../services/hrPayrollImportService.js';
import { importAdvancesFromExcel } from '../services/hr/advanceImportService.js';
import { applyVoucherConfirmation, cancelConfirmedVoucher, insertDraftVoucher } from '../services/voucherCashboxService.js';
import { insertAuditLog } from '../services/auditLogService.js';
import {
  applyItemsChange,
  payrollItemSchema,
  validatePayrollItems,
} from '../services/hr/payrollLineItems.js';
import { computeAnnualLeaveBalance, tenYearsInsuranceDateFrom } from '../services/hr/leaveBalance.js';
import { computeEmployeeLeaveSummary } from '../services/hr/leaveBalanceImport.js';
import { todayYmd } from '../utils/businessDate.js';
import { resolveCompanyDefaultCurrency } from '../utils/defaultCurrency.js';
import { computeWageStructure, wageComponents, ageOn, pickEffectiveWage } from '../services/hr/wageStructure.js';
import { applyDueWageChanges, recordWageChange } from '../services/hr/employeeWageService.js';
import { splitPayment, type PayMode } from '../services/hr/paymentSplit.js';
import { payrollHomePeriod, payrollHomeTable } from '../services/hr/payrollHomeTable.js';
import { isReviewRequired, setReviewRequired } from '../services/hr/hrSettings.js';
import { assertFixedTransportAllowed, hasDailyTransport, loadEgyptSettings, loadMonthRules, monthStart, rulesFor, trialMonthClosed } from '../services/hr/egyptRules.js';
import { pendingDecisionDays, recomputeLate } from '../services/hr/shiftRules.js';
import { assertNoStatutory, assertPeriodPayable, assertServerRunConfirmable, fitAdvances, isServerPaid, loadDueAdvances, loadPayrollDetail, rebuildServerRun, roundDown } from '../services/hr/payrollEngine.js';
import { SERVER_ITEM_KINDS, SERVER_ONLY_KINDS } from '../services/hr/payrollLineItems.js';
import { registerEgyptPayrollRoutes } from './egyptPayrollRoutes.js';

/** رفض بقاعدة عمل: رسالته للمستخدم كما هي. */
const RULE_CODES = new Set(['VALIDATION', 'TRIAL_PERIOD', 'TRIAL_NOT_CLOSED', 'STATUTORY_GL_PENDING', 'RUN_OUTDATED']);
const ruleError = (reply: import('fastify').FastifyReply, e: unknown) => {
  const err = e as { code?: string; message?: string };
  return err?.code && RULE_CODES.has(err.code) ? sendError(reply, err.code === 'VALIDATION' ? 400 : 409, err.message || ArabicErrors.validation, err.code) : null;
};

const employeeBody = z.object({
  employeeCode: z.string().min(1),
  fullName: z.string().min(1),
  address: z.string().optional().nullable(),
  jobTitle: z.string().optional().nullable(),
  department: z.string().optional().nullable(),
  phone: z.string().optional().nullable(),
  baseSalary: z.coerce.number().nonnegative(),
  // C-065: بلا عملة = عملة الفرع للموظف الجديد، والعملة المحفوظة عند التعديل.
  currencyCode: z.string().min(1).optional(),
  salaryPeriod: z.enum(['weekly', 'monthly']).optional().default('monthly'),
  hireDate: z.string().optional().nullable(),
  // TASK 015: تُحفظ فقط إن أُرسلت (undefined = لا تغيير عند التحديث).
  birthDate: z.string().optional().nullable(),
  insuranceStartDate: z.string().optional().nullable(),
  gender: z.enum(['MALE', 'FEMALE']).optional().nullable(),
  // TASK 016: بنية الأجر من ملفات المرتبات (صالة 75/8، إدارة 80/9). تُحفظ فقط إن أُرسلت.
  baseSharePercent: z.coerce.number().gt(0).max(100).optional().nullable(),
  workdayHours: z.coerce.number().min(1).max(24).optional().nullable(),
  notes: z.string().optional().nullable(),
  fingerprintCode: z.string().optional().nullable(),
  factory: z.string().optional().nullable(),
  category: z.string().optional().nullable(),
  paymentMethod: z.string().optional().nullable(),
  terminationDate: z.string().optional().nullable(),
  status: z.enum(['ACTIVE', 'TERMINATED', 'SUSPENDED']).optional().default('ACTIVE'),
  wageChangeNotes: z.string().optional().nullable(),
  shiftTypeId: z.string().uuid().optional().nullable(),
  // الهوية والتأمين والجنسية (تُحفظ فقط إن أُرسلت)
  nationalId: z.string().trim().max(40).optional().nullable(),
  insuranceNo: z.string().trim().max(40).optional().nullable(),
  nationality: z.string().trim().max(60).optional().nullable(),
  // طريقة القبض: نقداً / تحويل بنكي / تقسيم؛ والبنك من الحسابات البنكية المعرّفة بالخزينة
  payMode: z.enum(['CASH', 'BANK', 'SPLIT']).optional(),
  bankCashboxId: z.string().uuid().optional().nullable(),
  bankAccountNo: z.string().trim().max(60).optional().nullable(),
  splitBankAmount: z.coerce.number().nonnegative().optional().nullable(),
  // بنية الأجر: baseSalary = الشامل (COMPREHENSIVE) أو تُحسب من المكوّنات (COMPONENTS)
  wageMode: z.enum(['COMPREHENSIVE', 'COMPONENTS']).optional(),
  basicWage: z.coerce.number().nonnegative().optional().nullable(),
  transportAllowance: z.coerce.number().nonnegative().optional().nullable(),
  otherAllowances: z.coerce.number().nonnegative().optional().nullable(),
  regularityIncentive: z.coerce.number().nonnegative().optional().nullable(),
  qualityIncentive: z.coerce.number().nonnegative().optional().nullable(),
});

const wageChangeBody = z.object({
  changeType: z.enum(['ANNUAL_INCREASE', 'ADJUSTMENT']),
  effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  newWage: z.coerce.number().positive().optional(),
  basicWage: z.coerce.number().nonnegative().optional(),
  transportAllowance: z.coerce.number().nonnegative().optional(),
  otherAllowances: z.coerce.number().nonnegative().optional(),
  regularityIncentive: z.coerce.number().nonnegative().optional(),
  qualityIncentive: z.coerce.number().nonnegative().optional(),
  reason: z.string().trim().max(500).optional().nullable(),
});

const lineInput = z.object({
  employeeId: z.string().uuid(),
  baseSalary: z.coerce.number().nonnegative(),
  allowances: z.coerce.number().nonnegative().default(0),
  deductions: z.coerce.number().nonnegative().default(0),
  notes: z.string().optional().nullable(),
});

const runCreateBody = z.object({
  periodMonth: z.coerce.number().int().min(1).max(12),
  periodYear: z.coerce.number().int().min(2000).max(2100),
  notes: z.string().optional().nullable(),
  lines: z.array(lineInput).min(1),
});

const markPaidBody = z.object({
  cashboxId: z.string().uuid().optional().nullable(),
  // صندوق/حساب بنكي معرَّف بالخزينة لجزء التحويلات (مطلوب إن وُجد تحويل بنكي بالمسير)
  bankCashboxId: z.string().uuid().optional().nullable(),
  paymentDate: z.string().optional().nullable(),
  exchangeRateToUsd: z.coerce.number().positive().optional(),
});

const employeeSalaryPaymentBody = z.object({
  cashboxId: z.string().uuid(),
  paymentDate: z.string().optional().nullable(),
  periodYear: z.coerce.number().int().min(2000).max(2100).optional(),
  periodMonth: z.coerce.number().int().min(1).max(12).optional(),
  period: z.string().regex(/^\d{4}-\d{2}$/).optional(),
  amount: z.coerce.number().nonnegative().optional(),
  bankCashboxId: z.string().uuid().optional().nullable(),
  bankAmount: z.coerce.number().nonnegative().optional(),
  settleAdvances: z.boolean().optional(),
  notes: z.string().optional().nullable(),
  exchangeRateToUsd: z.coerce.number().positive().optional(),
});

const employeeAdvanceBody = z.object({
  employeeId: z.string().uuid().optional(),
  // يُرسَل فقط ممن يملك صلاحية صرف السلف (صرف فوري)؛ وإلا يُنشأ طلب بلا حركة صندوق.
  cashboxId: z.string().uuid().optional().nullable(),
  advanceDate: z.string().optional().nullable(),
  amount: z.coerce.number().positive(),
  notes: z.string().optional().nullable(),
  exchangeRateToUsd: z.coerce.number().positive().optional(),
  installmentCount: z.coerce.number().int().min(1).max(60).optional(),
  installmentStartMonth: z.coerce.number().int().min(1).max(12).optional(),
  installmentStartYear: z.coerce.number().int().min(2000).max(2100).optional(),
});

const runUpdateBody = runCreateBody;

const payrollExcelRowSchema = z.object({
  employeeCode: z.string().min(1),
  fullName: z.string().min(1),
  factory: z.string().optional().nullable(),
  department: z.string().optional().nullable(),
  jobTitle: z.string().optional().nullable(),
  category: z.string().optional().nullable(),
  paymentMethod: z.string().optional().nullable(),
  hireDate: z.string().optional().nullable(),
  gender: z.enum(['MALE', 'FEMALE']).optional().nullable(),
  baseSalary: z.coerce.number(),
  comprehensiveWage: z.coerce.number().optional().nullable(),
  totalEntitlements: z.coerce.number(),
  totalDeductions: z.coerce.number(),
  finalNet: z.coerce.number(),
  rawDetail: z.unknown().optional(),
});

const importExcelBody = z.object({
  departmentLabel: z.string().min(1),
  periodMonth: z.coerce.number().int().min(1).max(12),
  periodYear: z.coerce.number().int().min(2000).max(2100),
  currencyCode: z.string().min(1),
  exchangeRateToUsd: z.coerce.number().positive().optional(),
  fileName: z.string().min(1),
  workdayHours: z.coerce.number().min(1).max(24).optional().nullable(),
  employeesOnly: z.boolean().optional().default(false),
  rows: z.array(payrollExcelRowSchema).min(1),
});

const importAdvancesBody = z.object({
  fileName: z.string().min(1),
  kind: z.enum(['OCT', 'SCHED']),
  currencyCode: z.string().min(1).default('EGP'),
  paidThrough: z.object({ month: z.coerce.number().int().min(1).max(12), year: z.coerce.number().int().min(2000).max(2100) }).nullable().optional(),
  dryRun: z.boolean().default(false),
  rows: z
    .array(
      z.object({
        rowKey: z.string().min(1),
        code: z.string().nullable().optional(),
        name: z.string().min(1),
        amount: z.coerce.number().positive(),
        advanceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        dateIsEstimated: z.boolean().optional(),
        notes: z.string().nullable().optional(),
        comprehensiveWage: z.coerce.number().nonnegative().nullable().optional(),
        createIfMissing: z.boolean().optional(),
        installments: z
          .array(z.object({ month: z.coerce.number().int().min(1).max(12), year: z.coerce.number().int().min(2000).max(2100), amount: z.coerce.number().positive() }))
          .optional(),
      }),
    )
    .min(1)
    .max(2000),
});

function sumRun(lines: { baseSalary: number; allowances: number; deductions: number; net: number }[]) {
  return {
    totalBase: lines.reduce((a, l) => a + l.baseSalary, 0),
    totalAllowances: lines.reduce((a, l) => a + l.allowances, 0),
    totalDeductions: lines.reduce((a, l) => a + l.deductions, 0),
    totalNet: lines.reduce((a, l) => a + l.net, 0),
  };
}

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function requirePermission(user: { role: string; permissions: string[] } | undefined, code: string): boolean {
  if (!user) return false;
  return user.role === 'admin' || user.permissions.includes(code);
}

type AdvanceAction = 'view' | 'create' | 'edit' | 'review' | 'approve' | 'disburse';
/**
 * صلاحيات السلف مستقلة عن الرواتب. مستخدم الوضع «مخصّص» لا يحصل عليها إلا من وحدة «السلف والأقساط» في المصفوفة.
 * أدوار الوضع الافتراضي القديمة التي تحمل «إدارة السلف» تحتفظ بسلوكها السابق (كل شيء عدا الاعتماد الذي له رمزه الخاص).
 */
function hasAdvancePermission(user: { role: string; permissions: string[]; customPerms?: boolean } | undefined, action: AdvanceAction): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.permissions.includes(`advances.${action}`)) return true;
  if (!user.customPerms && action !== 'approve' && user.permissions.includes('advances.manage')) return true;
  return false;
}

/**
 * C-065: عملة المسير من عملة موظفيه، وسعره من أسعار الفرع (القيد بالدولار).
 * عملات مختلفة في مسير واحد تُرفض: المجموع يصير بلا معنى.
 */
async function resolvePayrollRateIfNeeded(
  client: Pick<PoolClient, 'query'>,
  companyId: string,
  currencyCode: string,
  override?: number,
): Promise<number> {
  const code = String(currencyCode || 'USD').trim().toUpperCase();
  if (code !== 'USD' && (await effectiveConvertToUsd(client, companyId, code, undefined)) === false) {
    return 1;
  }
  return resolvePaymentRateToUsd(client, companyId, code, override);
}

async function assertEgyptPayrollCashboxCurrenciesMatch(
  client: Pick<PoolClient, 'query'>,
  companyId: string,
  salaryCurrency: string,
  cashboxIds: Array<string | null | undefined>,
): Promise<void> {
  if (!(await nativeLedgerCurrency(client, companyId))) return;
  const salCcy = String(salaryCurrency || 'USD').trim().toUpperCase();
  const ids = Array.from(new Set(cashboxIds.filter((x): x is string => Boolean(x))));
  if (!ids.length) return;
  const boxes = await client.query<{ id: string; currency_code: string; is_active: boolean; account_kind: string }>(
    `SELECT id, currency_code, is_active, account_kind FROM cashboxes WHERE company_id=$1 AND id = ANY($2::uuid[])`,
    [companyId, ids],
  );
  for (const bid of ids) {
    const b = boxes.rows.find((r) => r.id === bid);
    if (!b || !b.is_active) throw Object.assign(new Error('الصندوق غير موجود أو غير نشط'), { code: 'NOT_FOUND' });
    assertPayrollCashbox(b.account_kind);
    const boxCcy = String(b.currency_code || 'USD').trim().toUpperCase();
    if (boxCcy !== salCcy) {
      throw Object.assign(
        new Error(`لا يمكن صرف راتب بعملة ${salCcy} من صندوق بعملة ${boxCcy} في هذا الفرع؛ يجب تطابق العملتين`),
        { code: 'VALIDATION' },
      );
    }
  }
}

async function resolveRunCurrency(client: PoolClient, companyId: string, employeeIds: string[]): Promise<{ currency: string; rate: number }> {
  const res = await client.query<{ currency_code: string }>(
    `SELECT DISTINCT upper(trim(currency_code)) AS currency_code FROM payroll_employees WHERE company_id=$1 AND id = ANY($2::uuid[]) ORDER BY 1`,
    [companyId, employeeIds],
  );
  const codes = res.rows.map((x) => x.currency_code);
  if (!codes.length) throw Object.assign(new Error('موظف غير موجود أو لا يتبع الشركة'), { code: 'VALIDATION' });
  if (codes.length > 1) {
    throw Object.assign(new Error(`عملات الموظفين مختلفة في المسير نفسه: ${codes.join('، ')}. أنشئ مسيراً لكل عملة.`), { code: 'VALIDATION' });
  }
  return { currency: codes[0], rate: await resolvePayrollRateIfNeeded(client, companyId, codes[0]) };
}

type EmployeeBody = z.infer<typeof employeeBody>;

/** يتحقق من إعداد القبض: التحويل/التقسيم يتطلبان حساباً بنكياً معرَّفاً بالخزينة ورقم حساب، والتقسيم مبلغ تحويل صالح. */
async function validatePayConfig(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> },
  companyId: string,
  payMode: 'CASH' | 'BANK' | 'SPLIT',
  bankCashboxId: string | null,
  bankAccountNo: string | null,
  splitBankAmount: number | null,
  comprehensive: number,
): Promise<void> {
  if (payMode === 'CASH') return;
  if (!bankCashboxId) throw Object.assign(new Error('اختر البنك من الحسابات البنكية المعرّفة'), { code: 'VALIDATION' });
  if (!bankAccountNo?.trim()) throw Object.assign(new Error('رقم الحساب البنكي مطلوب'), { code: 'VALIDATION' });
  const box = await client.query(`SELECT account_kind FROM cashboxes WHERE id=$1 AND company_id=$2`, [bankCashboxId, companyId]);
  if (!box.rows.length || box.rows[0].account_kind !== 'BANK') {
    throw Object.assign(new Error('الحساب المختار ليس حساباً بنكياً معرّفاً بالنظام'), { code: 'VALIDATION' });
  }
  if (payMode === 'SPLIT') {
    const amt = Number(splitBankAmount);
    if (!(amt > 0)) throw Object.assign(new Error('مبلغ التحويل البنكي مطلوب عند التقسيم'), { code: 'VALIDATION' });
    if (comprehensive > 0 && amt > comprehensive) throw Object.assign(new Error('مبلغ التحويل أكبر من الأجر الشامل'), { code: 'VALIDATION' });
  }
}

const withAge = <T extends { birth_date?: string | null }>(r: T) => ({ ...r, age: ageOn(r.birth_date ?? null, todayYmd()) });

export const payrollRoutes: FastifyPluginAsync = async (app) => {
  // TASK 011: رصيد الإجازات السنوي المحسوب لكل موظف نشط — قراءة فقط، لا يغيّر أي بيانات.
  // العمر وسنوات التأمينات غير مخزّنة بعد، فيُعلَّم من لا يمكن التحقق من شريحة الـ30 يوماً.
  app.get('/leave-balances', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.view')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const year = Number.parseInt(q.year ?? '', 10) || new Date().getFullYear();
    if (year < 2000 || year > 2100) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');

    const rows = await getPool().query<{ id: string; employee_code: string; full_name: string; department: string | null; hire_date: string | null; birth_date: string | null; insurance_start_date: string | null }>(
      `SELECT id, employee_code, full_name, department, hire_date::text AS hire_date,
            birth_date::text AS birth_date, insurance_start_date::text AS insurance_start_date
         FROM payroll_employees WHERE company_id=$1 AND is_active = true
        ORDER BY employee_code`,
      [companyId],
    );
    // TASK 014: الأيام المستخدمة فعلاً من الرصيد في السنة = (س + ع + ج) من حالات الحضور المسجّلة.
    const used = await getPool().query<{ employee_id: string; used: string }>(
      `SELECT employee_id, COUNT(*)::text AS used
         FROM attendance_daily_records
        WHERE company_id=$1 AND status_code IN ('ANNUAL','CASUAL','PERMITTED_ABSENCE')
          AND attendance_date >= make_date($2,1,1) AND attendance_date <= make_date($2,12,31)
        GROUP BY employee_id`,
      [companyId, year],
    );
    const usedByEmp = new Map(used.rows.map((r) => [r.employee_id, Number(r.used)]));
    const adjRes = await getPool().query<{ employee_id: string; d: string }>(
      `SELECT employee_id, SUM(days)::text AS d FROM leave_balance_adjustments WHERE company_id=$1 AND year=$2 GROUP BY employee_id`,
      [companyId, year],
    );
    const adjByEmp = new Map(adjRes.rows.map((r) => [r.employee_id, Number(r.d)]));
    // رصيد مستورد معتمد لهذه السنة (أساس افتتاحي) يحلّ محلّ الحسبة النظامية للموظف؛ الباقون كما كانوا.
    const impIds = await getPool().query<{ employee_id: string }>(`SELECT employee_id FROM employee_leave_balances WHERE company_id=$1 AND year=$2 AND status='APPROVED'`, [companyId, year]);

    const pendIds = await getPool().query<{ employee_id: string }>(`SELECT employee_id FROM employee_leave_balances WHERE company_id=$1 AND year=$2 AND status='PENDING'`, [companyId, year]);
    const pendSet = new Set(pendIds.rows.map((r) => r.employee_id));
    const impMap = new Map<string, Awaited<ReturnType<typeof computeEmployeeLeaveSummary>>>();
    for (const r of impIds.rows) impMap.set(r.employee_id, await computeEmployeeLeaveSummary(getPool(), companyId, r.employee_id, year));
    const data = rows.rows.map((e) => {
      const hire = e.hire_date?.slice(0, 10) ?? null;
      const validHire = hire && hire >= '1990-01-01' ? hire : null;
      const birth = e.birth_date?.slice(0, 10) ?? null;
      const insStart = e.insurance_start_date?.slice(0, 10) ?? null;
      // 10 سنوات تأمينات تتحقق بعد عشر سنوات كاملة من بداية التأمين.
      const tenYears = tenYearsInsuranceDateFrom(insStart);
      const bal = validHire
        ? computeAnnualLeaveBalance({ hireDate: validHire, year, birthDate: birth, tenYearsInsuranceDate: tenYears })
        : null;
      const base = {
        employeeId: e.id,
        employeeCode: e.employee_code,
        fullName: e.full_name,
        department: e.department,
        hireDate: validHire,
        days: bal ? bal.days + (adjByEmp.get(e.id) ?? 0) : null,
        adjustmentDays: adjByEmp.get(e.id) ?? 0,
        usedDays: usedByEmp.get(e.id) ?? 0,
        remainingDays: bal ? bal.days + (adjByEmp.get(e.id) ?? 0) - (usedByEmp.get(e.id) ?? 0) : null,
        rawDays: bal?.rawDays ?? null,
        usableFrom: bal?.usableFrom ?? null,
        missingHireDate: !validHire,
        // لا يمكن تقييم شريحة الـ30 يوماً (عمر>50 أو 10 سنوات تأمين) دون تاريخ الميلاد/بداية التأمين.
        seniorTierUnverified: !birth && !insStart,
      };
      return { ...base, balanceStatus: impMap.has(e.id) ? 'APPROVED' : pendSet.has(e.id) ? 'PENDING' : null, ...(impMap.has(e.id) ? (() => { const s = impMap.get(e.id)!; return { importedBalance: true, days: s.totalEntitlement, usedDays: s.usedAnnual + s.usedCasual, remainingDays: s.remaining, carriedAnnual: s.carriedAnnual, entitlementAnnual: s.entitlementAnnual, entitlementCasual: s.entitlementCasual, usedAnnual: s.usedAnnual, usedCasual: s.usedCasual, approvalDate: s.approvalDate }; })() : { importedBalance: false }) };
    });
    return reply.send({ ok: true, data: { year, rows: data } });
  });

  app.get('/employees', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.view')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const search = q.search?.trim() || '';
    const active = q.active;

    const conditions: string[] = ['pe.company_id = $1'];
    const params: unknown[] = [companyId];
    let p = 2;

    if (search) {
      conditions.push(`(pe.full_name ILIKE $${p} OR pe.employee_code ILIKE $${p} OR COALESCE(pe.fingerprint_code, '') ILIKE $${p})`);
      params.push(`%${search}%`);
      p++;
    }
    if (active === 'true') conditions.push('pe.is_active = true');
    else if (active === 'false') conditions.push('pe.is_active = false');

    const where = conditions.join(' AND ');
    const pool = getPool();
    await applyDueWageChanges(pool, companyId);
    const rows = await pool.query(
      `SELECT pe.id, pe.employee_code, pe.full_name, pe.address, pe.job_title, pe.department, pe.phone,
              pe.base_salary, pe.currency_code, pe.salary_period, pe.hire_date, pe.is_active, pe.notes,
              pe.gender, pe.birth_date, pe.insurance_start_date, pe.base_share_percent, pe.workday_hours,
              pe.fingerprint_code, pe.factory, pe.category, pe.payment_method, pe.termination_date, pe.status, pe.shift_type_id,
              pe.created_at, pe.updated_at,
              pe.national_id, pe.insurance_no, pe.nationality, pe.pay_mode, pe.bank_cashbox_id, pe.bank_account_no, pe.split_bank_amount,
              pe.wage_mode, pe.basic_wage, pe.transport_allowance, pe.other_allowances, pe.regularity_incentive, pe.quality_incentive,
              bk.name AS bank_name,
              COALESCE(sal.total_paid, 0)::text AS total_salary_paid,
              COALESCE(adv.total_advances, 0)::text AS total_advances,
              COALESCE(sal.payment_count, 0)::int + COALESCE(adv.advance_count, 0)::int AS payment_count
       FROM payroll_employees pe
       LEFT JOIN cashboxes bk ON bk.id = pe.bank_cashbox_id AND bk.company_id = pe.company_id
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(l.net_salary), 0) AS total_paid, COUNT(*)::int AS payment_count
         FROM payroll_run_lines l
         JOIN payroll_runs pr ON pr.id = l.payroll_run_id AND pr.company_id = l.company_id
         WHERE l.employee_id = pe.id AND l.company_id = pe.company_id AND pr.status = 'PAID'
       ) sal ON true
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(a.amount), 0) AS total_advances, COUNT(*)::int AS advance_count
         FROM payroll_employee_advances a
         WHERE a.employee_id = pe.id AND a.company_id = pe.company_id
       ) adv ON true
       WHERE ${where} ORDER BY pe.employee_code ASC`,
      params,
    );
    return reply.send({ ok: true, data: rows.rows.map(withAge) });
  });

  app.post('/employees', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const parsed = employeeBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const structure = computeWageStructure({
        mode: d.wageMode ?? 'COMPREHENSIVE', comprehensive: d.baseSalary, basic: d.basicWage, transport: d.transportAllowance,
        other: d.otherAllowances, regularity: d.regularityIncentive, quality: d.qualityIncentive, baseSharePercent: d.baseSharePercent,
      });
      const payMode = d.payMode ?? 'CASH';
      await validatePayConfig(client, companyId, payMode, d.bankCashboxId ?? null, d.bankAccountNo ?? null, d.splitBankAmount ?? null, structure.comprehensive);
      const row = await client.query(
        `INSERT INTO payroll_employees (
           company_id, employee_code, full_name, address, job_title, department, phone,
           base_salary, currency_code, salary_period, hire_date, notes,
           fingerprint_code, factory, category, payment_method, termination_date, status, shift_type_id,
           birth_date, insurance_start_date, base_share_percent, workday_hours, gender,
           national_id, insurance_no, nationality, pay_mode, bank_cashbox_id, bank_account_no, split_bank_amount,
           wage_mode, basic_wage, transport_allowance, other_allowances, regularity_incentive, quality_incentive
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::date,$12,$13,$14,$15,$16,$17::date,$18,$19,$20::date,$21::date,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33,$34,$35,$36,$37)
         RETURNING *`,
        [
          companyId,
          d.employeeCode.trim(),
          d.fullName.trim(),
          d.address ?? null,
          d.jobTitle ?? null,
          d.department ?? null,
          d.phone ?? null,
          structure.comprehensive,
          d.currencyCode ?? (await resolveCompanyDefaultCurrency(client, companyId)),
          d.salaryPeriod,
          d.hireDate ?? null,
          d.notes ?? null,
          d.fingerprintCode?.trim() || null,
          d.factory ?? null,
          d.category ?? null,
          d.paymentMethod ?? null,
          d.terminationDate ?? null,
          d.status,
          d.shiftTypeId ?? null,
          d.birthDate || null,
          d.insuranceStartDate || null,
          d.baseSharePercent ?? null,
          d.workdayHours ?? null,
          d.gender ?? null,
          d.nationalId || null, d.insuranceNo || null, d.nationality || null, payMode,
          payMode === 'CASH' ? null : d.bankCashboxId ?? null, payMode === 'CASH' ? null : d.bankAccountNo || null,
          payMode === 'SPLIT' ? d.splitBankAmount ?? null : null,
          structure.mode, structure.basic, structure.transport, structure.other, structure.regularity, structure.quality,
        ],
      );
      await client.query(
        `INSERT INTO employee_wage_rule_history (company_id, employee_id, effective_from, base_salary, notes, created_by_user_id, change_type, applied_at, components)
         VALUES ($1,$2,COALESCE($3::date, current_date),$4,$5,$6,'INITIAL',now(),$7::jsonb)`,
        [companyId, row.rows[0].id, d.hireDate ?? null, structure.comprehensive, d.wageChangeNotes ?? null, userId, JSON.stringify(wageComponents(structure))],
      );
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: withAge(row.rows[0]) });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      if ((e as { code?: string }).code === 'VALIDATION') return sendError(reply, 400, (e as Error).message, 'VALIDATION');
      if ((e as { code?: string }).code === '23505')
        return sendError(reply, 409, 'رمز الموظف أو رقم البصمة مستخدم مسبقاً', 'DUPLICATE');
      throw e;
    } finally {
      client.release();
    }
  });

  app.put('/employees/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = employeeBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const prior = await client.query<Record<string, string | null>>(
        `SELECT base_salary, currency_code, base_share_percent, wage_mode, basic_wage, transport_allowance, other_allowances,
                regularity_incentive, quality_incentive, national_id, insurance_no, nationality, pay_mode,
                bank_cashbox_id, bank_account_no, split_bank_amount, shift_type_id
           FROM payroll_employees WHERE id=$1 AND company_id=$2 FOR UPDATE`,
        [id, companyId],
      );
      if (!prior.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'الموظف غير موجود', 'NOT_FOUND');
      }
      const pr = prior.rows[0];
      const num = (v: string | null | undefined) => (v == null ? null : Number(v));
      const pick = <T,>(incoming: T | undefined, current: T): T => (incoming !== undefined ? incoming : current);
      const structure = computeWageStructure({
        mode: (d.wageMode ?? pr.wage_mode ?? 'COMPREHENSIVE') as 'COMPREHENSIVE' | 'COMPONENTS',
        comprehensive: d.baseSalary,
        basic: pick(d.basicWage, num(pr.basic_wage)),
        transport: pick(d.transportAllowance, num(pr.transport_allowance)),
        other: pick(d.otherAllowances, num(pr.other_allowances)),
        regularity: pick(d.regularityIncentive, num(pr.regularity_incentive)),
        quality: pick(d.qualityIncentive, num(pr.quality_incentive)),
        baseSharePercent: pick(d.baseSharePercent, num(pr.base_share_percent)),
      });
      const payMode = (d.payMode ?? pr.pay_mode ?? 'CASH') as 'CASH' | 'BANK' | 'SPLIT';
      const bankCashboxId = payMode === 'CASH' ? null : pick(d.bankCashboxId, pr.bank_cashbox_id) ?? null;
      const bankAccountNo = payMode === 'CASH' ? null : (pick(d.bankAccountNo, pr.bank_account_no) || null);
      const splitBankAmount = payMode === 'SPLIT' ? (pick(d.splitBankAmount, num(pr.split_bank_amount)) ?? null) : null;
      await validatePayConfig(client, companyId, payMode, bankCashboxId, bankAccountNo, splitBankAmount, structure.comprehensive);
      await assertFixedTransportAllowed(client, companyId, id, structure.transport, todayYmd());
      const baseSalaryChanged = Number(pr.base_salary) !== structure.comprehensive;
      // C-066: تغيير البدلات وحدها (بلا تغيير الشامل) سجل أجر أيضاً، وإلا بقيت الأشهر التالية على البدلات القديمة.
      const allowancesChanged = Number(pr.transport_allowance ?? 0) !== structure.transport || Number(pr.other_allowances ?? 0) !== structure.other
        || (structure.mode === 'COMPONENTS' && (Number(pr.basic_wage ?? 0) !== structure.basic || Number(pr.regularity_incentive ?? 0) !== structure.regularity || Number(pr.quality_incentive ?? 0) !== structure.quality));

      const row = await client.query(
        `UPDATE payroll_employees SET
           employee_code=$3, full_name=$4, address=$5, job_title=$6, department=$7, phone=$8,
           base_salary=$9, currency_code=$10, salary_period=$11, hire_date=$12::date, notes=$13,
           fingerprint_code=$14, factory=$15, category=$16, payment_method=$17, termination_date=$18::date,
           status=$19, shift_type_id=$20,
           birth_date = CASE WHEN $22 THEN $21::date ELSE birth_date END,
           insurance_start_date = CASE WHEN $24 THEN $23::date ELSE insurance_start_date END,
           base_share_percent = CASE WHEN $26 THEN $25::numeric ELSE base_share_percent END,
           workday_hours = CASE WHEN $28 THEN $27::numeric ELSE workday_hours END,
           gender = CASE WHEN $30 THEN $29 ELSE gender END,
           national_id=$31, insurance_no=$32, nationality=$33, pay_mode=$34, bank_cashbox_id=$35, bank_account_no=$36,
           split_bank_amount=$37, wage_mode=$38, basic_wage=$39, transport_allowance=$40, other_allowances=$41,
           regularity_incentive=$42, quality_incentive=$43,
           updated_at=now()
         WHERE id=$1 AND company_id=$2
         RETURNING *`,
        [
          id,
          companyId,
          d.employeeCode.trim(),
          d.fullName.trim(),
          d.address ?? null,
          d.jobTitle ?? null,
          d.department ?? null,
          d.phone ?? null,
          structure.comprehensive,
          d.currencyCode ?? pr.currency_code,
          d.salaryPeriod,
          d.hireDate ?? null,
          d.notes ?? null,
          d.fingerprintCode?.trim() || null,
          d.factory ?? null,
          d.category ?? null,
          d.paymentMethod ?? null,
          d.terminationDate ?? null,
          d.status,
          d.shiftTypeId ?? null,
          d.birthDate || null,
          d.birthDate !== undefined,
          d.insuranceStartDate || null,
          d.insuranceStartDate !== undefined,
          d.baseSharePercent ?? null,
          d.baseSharePercent !== undefined,
          d.workdayHours ?? null,
          d.workdayHours !== undefined,
          d.gender ?? null,
          d.gender !== undefined,
          pick(d.nationalId, pr.national_id) || null,
          pick(d.insuranceNo, pr.insurance_no) || null,
          pick(d.nationality, pr.nationality) || null,
          payMode, bankCashboxId, bankAccountNo, splitBankAmount,
          structure.mode, structure.basic, structure.transport, structure.other, structure.regularity, structure.quality,
        ],
      );
      if (baseSalaryChanged || allowancesChanged) {
        await client.query(
          `INSERT INTO employee_wage_rule_history (company_id, employee_id, effective_from, base_salary, previous_wage, change_type, notes, created_by_user_id, applied_at, components)
           VALUES ($1,$2,current_date,$3,$4,'OTHER',$5,$6,now(),$7::jsonb)`,
          [companyId, id, structure.comprehensive, pr.base_salary, d.wageChangeNotes ?? null, userId, JSON.stringify(wageComponents(structure))],
        );
        await insertAuditLog(client, {
          companyId,
          userId,
          action: 'PAYROLL_EMPLOYEE_WAGE_CHANGED',
          entityType: 'payroll_employee',
          entityId: id,
          details: { previousBaseSalary: pr.base_salary, newBaseSalary: structure.comprehensive, currencyCode: pr.currency_code, notes: d.wageChangeNotes ?? null },
        });
      }
      // الوردية الأساسية تغيّرت: التأخير المخزن للأيام المفتوحة يُعاد حسابه عليها (فرع مصر وحده).
      if ((row.rows[0].shift_type_id ?? null) !== (pr.shift_type_id ?? null)) await recomputeLate(client, companyId, { from: '2000-01-01', to: '2100-12-31', employeeIds: [id] });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: withAge(row.rows[0]) });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      if ((e as { code?: string }).code === 'VALIDATION') return sendError(reply, 400, (e as Error).message, 'VALIDATION');
      if ((e as { code?: string }).code === '23505')
        return sendError(reply, 409, 'رمز الموظف أو رقم البصمة مستخدم مسبقاً', 'DUPLICATE');
      throw e;
    } finally {
      client.release();
    }
  });

  app.patch('/employees/:id/toggle-status', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const row = await pool.query(
      `UPDATE payroll_employees SET is_active = NOT is_active, updated_at=now()
       WHERE id=$1 AND company_id=$2 RETURNING id, is_active`,
      [id, companyId],
    );
    if (!row.rows.length) return sendError(reply, 404, 'الموظف غير موجود', 'NOT_FOUND');
    return reply.send({ ok: true, data: row.rows[0] });
  });

  app.get('/employees/:id/wage-history', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.view')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const rows = await pool.query(
      `SELECT h.id, h.effective_from, h.base_salary, h.allowances, h.notes, h.created_at, u.username AS created_by,
              h.change_type, h.previous_wage, h.components, h.applied_at
       FROM employee_wage_rule_history h
       LEFT JOIN users u ON u.id = h.created_by_user_id
       WHERE h.company_id=$1 AND h.employee_id=$2
       ORDER BY h.effective_from DESC, h.created_at DESC`,
      [companyId, id],
    );
    return reply.send({ ok: true, data: rows.rows });
  });

  // تغيير أجر مؤرخ (زيادة سنوية أو تعديل راتب): سجل مستقل يسري من تاريخه فقط ولا يمسّ المسيرات السابقة.
  app.post('/employees/:id/wage-changes', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = wageChangeBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const emp = await client.query<Record<string, string | null>>(
        `SELECT base_salary, wage_mode, base_share_percent, basic_wage, transport_allowance, other_allowances, regularity_incentive, quality_incentive
           FROM payroll_employees WHERE id=$1 AND company_id=$2 FOR UPDATE`,
        [id, companyId],
      );
      if (!emp.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'الموظف غير موجود', 'NOT_FOUND');
      }
      const e0 = emp.rows[0];
      const num = (v: string | null | undefined) => (v == null ? null : Number(v));
      const mode = (e0.wage_mode ?? 'COMPREHENSIVE') as 'COMPREHENSIVE' | 'COMPONENTS';
      if (mode === 'COMPREHENSIVE' && !d.newWage) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'أدخل الأجر الشامل الجديد', 'VALIDATION');
      }
      const structure = computeWageStructure({
        mode,
        comprehensive: d.newWage ?? 0,
        basic: d.basicWage ?? num(e0.basic_wage),
        transport: d.transportAllowance ?? num(e0.transport_allowance),
        other: d.otherAllowances ?? num(e0.other_allowances),
        regularity: d.regularityIncentive ?? num(e0.regularity_incentive),
        quality: d.qualityIncentive ?? num(e0.quality_incentive),
        baseSharePercent: num(e0.base_share_percent),
      });
      if (!(structure.comprehensive > 0)) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'الأجر الجديد يجب أن يكون أكبر من صفر', 'VALIDATION');
      }
      await assertFixedTransportAllowed(client, companyId, id, structure.transport, d.effectiveFrom);
      const dayBefore = new Date(Date.parse(`${d.effectiveFrom}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
      const hist = await client.query<{ effective_from: string; base_salary: string; created_at: string }>(
        `SELECT effective_from::text AS effective_from, base_salary::text AS base_salary, created_at::text AS created_at
           FROM employee_wage_rule_history WHERE company_id=$1 AND employee_id=$2`,
        [companyId, id],
      );
      const previousWage = pickEffectiveWage(
        hist.rows.map((h) => ({ effectiveFrom: h.effective_from, wage: Number(h.base_salary), createdAt: h.created_at })),
        dayBefore,
        Number(e0.base_salary),
      );
      const rec = await recordWageChange(client, {
        employeeId: id, companyId, userId, changeType: d.changeType, effectiveFrom: d.effectiveFrom,
        newWage: structure.comprehensive, previousWage, reason: d.reason ?? null,
        components: wageComponents(structure),
      });
      await insertAuditLog(client, {
        companyId, userId, action: 'PAYROLL_EMPLOYEE_WAGE_CHANGE_RECORDED', entityType: 'payroll_employee', entityId: id,
        details: { changeType: d.changeType, effectiveFrom: d.effectiveFrom, previousWage, newWage: structure.comprehensive, reason: d.reason ?? null, appliedNow: rec.appliedNow },
      });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: { id: rec.id, previousWage, newWage: structure.comprehensive, effectiveFrom: d.effectiveFrom, appliedNow: rec.appliedNow } });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      if ((e as { code?: string }).code === 'VALIDATION') return sendError(reply, 400, (e as Error).message, 'VALIDATION');
      throw e;
    } finally {
      client.release();
    }
  });

  async function computeEmployeeMonthPayrollSummary(
    db: { query: (sql: string, values?: unknown[]) => Promise<{ rows: any[] }> },
    companyId: string,
    employeeId: string,
    periodYear: number,
    periodMonth: number,
    forUpdate = false,
  ) {
    const empRes = await db.query(
      `SELECT id, employee_code, full_name, base_salary, currency_code
         FROM payroll_employees
        WHERE id=$1 AND company_id=$2 AND is_active=true${forUpdate ? " FOR UPDATE" : ""}`,
      [employeeId, companyId],
    );
    if (!empRes.rows.length) return null;
    const employee = empRes.rows[0] as {
      id: string; employee_code: string; full_name: string; base_salary: string; currency_code: string;
    };

    const settings = await loadEgyptSettings(db as any, companyId);
    const rules = rulesFor(settings, periodYear, periodMonth);
    const detail = await loadPayrollDetail(db as any, companyId, employeeId, periodYear, periodMonth, rules);
    const approvedReview = await db.query(
      `SELECT status FROM monthly_attendance_reviews
        WHERE company_id=$1 AND employee_id=$2 AND period_year=$3 AND period_month=$4 AND status='APPROVED'`,
      [companyId, employeeId, periodYear, periodMonth],
    );
    const baseOrComprehensive = round2(detail?.wage.effectiveComprehensive ?? Number(employee.base_salary));
    const totalDeductions = round2(detail?.totals.totalDeductions ?? 0);
    const overtimeAmount = round2(detail?.overtime.totalAmount ?? 0);
    const transportAmount = round2(detail?.egypt?.transport.amount ?? 0);
    const netEntitlement = round2(detail?.totals.netEntitlement ?? Math.max(0, baseOrComprehensive - totalDeductions + overtimeAmount));

    const paidRes = await db.query(
      `SELECT COALESCE(SUM(l.net_salary), 0)::text AS paid_net,
              -- الدفع الفردي يسجّل السلف المسدَّدة على السطر، والمسير الجماعي يسجّلها بنودَ أقساط (C-119): وإلا ظهر القسط «باقياً للصرف» بعد خصمه
              COALESCE(SUM(l.settled_advance_amount + COALESCE((SELECT SUM(i.amount) FROM payroll_run_line_items i
                WHERE i.payroll_run_line_id = l.id AND i.company_id = l.company_id AND i.kind = 'ADVANCE_INSTALLMENT'), 0)), 0)::text AS settled_adv
         FROM payroll_run_lines l
         JOIN payroll_runs r ON r.id = l.payroll_run_id AND r.company_id = l.company_id
        WHERE l.company_id=$1 AND l.employee_id=$2
          AND r.period_year=$3 AND r.period_month=$4
          AND r.status='PAID'`,
      [companyId, employeeId, periodYear, periodMonth],
    );
    const alreadyPaid = round2(Number(paidRes.rows[0]?.paid_net ?? 0));
    const alreadySettledAdvances = round2(Number(paidRes.rows[0]?.settled_adv ?? 0));
    const allDue = await loadDueAdvances(db as any, companyId, employeeId, periodYear, periodMonth, employee.currency_code);
    // شهر يحسبه الخادم: يُخصم من السلف ما يتسع له الصافي الباقي كما في المسير الجماعي، والباقي يبقى مستحقاً.
    const fit = rules.server && detail?.moneyComputed
      ? fitAdvances(allDue, Math.max(0, round2(netEntitlement - alreadySettledAdvances - alreadyPaid)))
      : { taken: allDue, skipped: [] };
    const dueAdvances = fit.taken;
    const dueAdvancesTotal = round2(dueAdvances.reduce((sum: number, x: any) => sum + x.amount, 0));
    const skippedAdvancesTotal = round2(fit.skipped.reduce((sum, x) => sum + x.amount, 0));
    // C-105: التقريب على صافي الشهر كله بعد السلف، لا على الدفعة: بعد دفع الصافي المقرَّب لا يبقى شيء على الموظف ولا له.
    const payableTarget = (settledNow: number) => {
      const exact = round2(netEntitlement - alreadySettledAdvances - settledNow);
      const rounded = roundDown(exact, rules.roundingStep, employee.currency_code);
      return { payable: Math.max(0, round2(rounded - alreadyPaid)), rounding: round2(Math.max(0, exact - rounded)) };
    };
    const target = payableTarget(dueAdvancesTotal);
    const remainingPayable = target.payable;

    return {
      employee,
      periodYear,
      periodMonth,
      period: `${periodYear}-${String(periodMonth).padStart(2, "0")}`,
      currencyCode: employee.currency_code || "USD",
      reviewStatus: approvedReview.rows[0]?.status ?? "DRAFT",
      baseOrComprehensive,
      totalDeductions,
      overtimeAmount,
      transportAmount,
      egypt: detail?.egypt ?? null,
      roundingDiff: target.rounding,
      payableTarget,
      settings,
      netEntitlement,
      dueAdvances,
      dueAdvancesTotal,
      skippedAdvancesTotal,
      alreadyPaid,
      alreadySettledAdvances,
      remainingPayable,
    };
  }

  app.get('/employees/:id/payroll-summary', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.view')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const q = req.query as Record<string, string | undefined>;
    const today = todayYmd();
    const periodYear = Number.parseInt(q.year ?? "", 10) || Number(today.slice(0, 4));
    const periodMonth = Number.parseInt(q.month ?? "", 10) || Number(today.slice(5, 7));
    if (periodYear < 2000 || periodYear > 2100 || periodMonth < 1 || periodMonth > 12) {
      return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    }
    const summary = await computeEmployeeMonthPayrollSummary(getPool(), companyId, id, periodYear, periodMonth, false);
    if (!summary) return sendError(reply, 404, 'الموظف غير موجود أو موقوف', 'NOT_FOUND');
    const { payableTarget: _target, settings: _settings, ...data } = summary;
    return reply.send({ ok: true, data });
  });

  // C-110: جدول تركيا وسوريا. الحساب من الدالة نفسها لكل موظف، بطلب واحد من الواجهة.
  app.get('/home-table', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.view')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const period = payrollHomePeriod(req.query as Record<string, string | undefined>);
    if (!period) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    await applyDueWageChanges(getPool(), req.user!.companyId);
    return reply.send({ ok: true, data: await payrollHomeTable(getPool(), req.user!.companyId, period, computeEmployeeMonthPayrollSummary) });
  });

  app.post('/employees/:id/pay-salary', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.disburse')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = employeeSalaryPaymentBody.safeParse(req.body ?? {});
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    const paymentDate = (d.paymentDate?.trim() || todayYmd()).slice(0, 10);
    const payment = new Date(`${paymentDate}T00:00:00`);
    const periodParts = d.period ? d.period.split("-").map(Number) : null;
    const periodYear = d.periodYear ?? periodParts?.[0] ?? payment.getFullYear();
    const periodMonth = d.periodMonth ?? periodParts?.[1] ?? (payment.getMonth() + 1);

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const summary = await computeEmployeeMonthPayrollSummary(client, companyId, id, periodYear, periodMonth, true);
      if (!summary) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'الموظف غير موجود أو موقوف', 'NOT_FOUND');
      }
      const employee = summary.employee;
      await assertPeriodPayable(client, companyId, summary.settings, periodYear, periodMonth);
      assertNoStatutory((summary.egypt?.socialInsurance ?? 0) + (summary.egypt?.incomeTax ?? 0));
      if (rulesFor(summary.settings, periodYear, periodMonth).server && (await isServerPaid(client, companyId, id))) {
        const inRun = await client.query<{ payroll_no: string }>(
          `SELECT r.payroll_no FROM payroll_runs r JOIN payroll_run_lines l ON l.payroll_run_id = r.id AND l.company_id = r.company_id
            WHERE r.company_id=$1 AND l.employee_id=$2 AND r.period_year=$3 AND r.period_month=$4 AND (r.status='CONFIRMED' OR (r.status='PAID' AND r.payroll_no NOT LIKE 'PR-EMP-%')) LIMIT 1`, [companyId, id, periodYear, periodMonth]);
        if (inRun.rows.length) throw Object.assign(new Error(`راتب هذا الشهر في المسير ${inRun.rows[0].payroll_no} المؤكد أو المدفوع، فلا يُدفع من هنا`), { code: 'VALIDATION' });
      }
      const shouldSettleAdvances = d.settleAdvances !== false;
      const settledAdvances = shouldSettleAdvances ? summary.dueAdvances : [];
      const settledAdvanceTotal = round2(settledAdvances.reduce((sum: number, x: any) => sum + x.amount, 0));
      const trialSettledTotal = round2(settledAdvances.filter((x) => x.isTrial).reduce((sum, x) => sum + x.amount, 0));
      const { payable: maxCashPayable, rounding } = summary.payableTarget(settledAdvanceTotal);

      const bankAmount = round2(d.bankAmount ?? 0);
      if (bankAmount > 0 && !d.bankCashboxId) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'اختر الحساب البنكي لمبلغ التحويل', 'VALIDATION');
      }
      const totalRequested = d.amount != null
        ? round2(d.amount)
        : (bankAmount > 0 ? bankAmount : maxCashPayable);

      if (totalRequested <= 0) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'قيمة التسليم يجب أن تكون أكبر من صفر (أو تم سداد كامل مستحق الشهر)', 'VALIDATION');
      }
      if (bankAmount > totalRequested + 0.005) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'مبلغ التحويل البنكي أكبر من إجمالي الدفعة', 'VALIDATION');
      }
      if (totalRequested > maxCashPayable + 0.01) {
        await client.query('ROLLBACK');
        return sendError(
          reply,
          409,
          `قيمة التسليم (${totalRequested.toFixed(2)}) تتجاوز المتبقي القابل للصرف للشهر ${summary.period} (${maxCashPayable.toFixed(2)} ${employee.currency_code})`,
          'OVERPAY',
        );
      }

      const cashOnlyAmount = round2(totalRequested - bankAmount);
      // C-106: قسط سلفة التجربة يُخصم ولا يُستحق: سُجلت السلفة مصروفاً يوم دفعها. السطر يعرض الأجر قبل خصمه.
      const grossTotal = round2(totalRequested + settledAdvanceTotal);
      const accrualTotal = round2(grossTotal - trialSettledTotal);
      // فرق التقريب يُحفظ على الدفعة التي تُكمل صافي الشهر فقط؛ الدفعة الجزئية لا تُقرَّب.
      const roundingAdjustment = totalRequested >= maxCashPayable - 0.005 ? rounding : 0;
      await assertEgyptPayrollCashboxCurrenciesMatch(client, companyId, employee.currency_code, [
        cashOnlyAmount > 0 ? d.cashboxId : null,
        bankAmount > 0 ? d.bankCashboxId : null,
        cashOnlyAmount <= 0 && bankAmount <= 0 ? d.cashboxId : null,
      ]);
      // C-065 / C-094: في مصر لعملة الفرع الأصلية لا يلزم سعر تحويل للدولار؛ وإلا المُرسَل أو سعر الفرع.
      const employeeRate = await resolvePayrollRateIfNeeded(client, companyId, employee.currency_code, d.exchangeRateToUsd);

      const payrollNo = generateDocumentNo(`PR-EMP-${periodYear}-${periodMonth}`);
      const ins = await client.query<{ id: string; payroll_no: string }>(
        `INSERT INTO payroll_runs (
           company_id, payroll_no, period_month, period_year, status,
           total_base, total_allowances, total_deductions, total_net,
           currency_code, exchange_rate_to_usd, notes, created_by_user_id
         ) VALUES ($1,$2,$3,$4,'CONFIRMED',$5,0,$6,$7,$8,$9,$10,$11)
         RETURNING id, payroll_no`,
        [
          companyId,
          payrollNo,
          periodMonth,
          periodYear,
          grossTotal,
          settledAdvanceTotal,
          totalRequested,
          employee.currency_code,
          employeeRate,
          d.notes || `تسليم راتب الموظف ${employee.full_name} عن فترة ${summary.period}`,
          userId,
        ],
      );
      const runId = ins.rows[0].id;
      const settledIds = settledAdvances.map((x: any) => x.installmentId);
      await client.query(
        `INSERT INTO payroll_run_lines (
           company_id, payroll_run_id, employee_id, base_salary, allowances, deductions, net_salary,
           cash_amount, bank_amount, settled_advance_amount, settled_installment_ids, notes, rounding_adjustment
         ) VALUES ($1,$2,$3,$4,0,$5,$6,$7,$8,$5,$9::jsonb,$10,$11)`,
        [companyId, runId, employee.id, grossTotal, settledAdvanceTotal, totalRequested, cashOnlyAmount, bankAmount, JSON.stringify(settledIds), d.notes ?? null, roundingAdjustment],
      );

      // إثبات كامل الاستحقاق على حساب مصروف الرواتب 6101 مقابل 2210 (دون ازدواج عند الدفعات الجزئية)
      await postPayrollAccrualToGl(client, {
        companyId,
        payrollRunId: runId,
        payrollNo: ins.rows[0].payroll_no,
        periodDate: `${periodYear}-${String(periodMonth).padStart(2, '0')}-01`,
        totalNet: accrualTotal,
        currencyCode: employee.currency_code,
        exchangeRateToUsd: employeeRate,
        userId,
      });

      if (cashOnlyAmount > 0) {
        await applyPayrollCashOut(client, {
          companyId,
          payrollRunId: runId,
          payrollNo: ins.rows[0].payroll_no,
          amount: cashOnlyAmount,
          currencyCode: employee.currency_code,
          cashboxId: d.cashboxId,
          userId,
          exchangeRateToUsd: employeeRate,
        });
      }
      if (bankAmount > 0 && d.bankCashboxId) {
        await applyPayrollCashOut(client, {
          companyId,
          payrollRunId: runId,
          payrollNo: ins.rows[0].payroll_no,
          amount: bankAmount,
          currencyCode: employee.currency_code,
          cashboxId: d.bankCashboxId,
          userId,
          exchangeRateToUsd: employeeRate,
        });
      }

      const settledInstIds = settledIds.filter((x: string) => !x.startsWith('INSTANT:'));
      const settledInstantAdvIds = settledIds
        .filter((x: string) => x.startsWith('INSTANT:'))
        .map((x: string) => x.slice('INSTANT:'.length));
      if (settledInstIds.length > 0) {
        await client.query(
          `UPDATE advance_installments
              SET status='PAID', paid_amount=amount, paid_at=now(), paid_by_user_id=$3
            WHERE company_id=$1 AND id = ANY($2::uuid[]) AND status='PENDING'`,
          [companyId, settledInstIds, userId],
        );
      }
      if (settledInstantAdvIds.length > 0) {
        await client.query(
          `UPDATE payroll_employee_advances
              SET settled_at=now(), settled_payroll_run_id=$3
            WHERE company_id=$1 AND id = ANY($2::uuid[]) AND status='DISBURSED' AND settled_at IS NULL`,
          [companyId, settledInstantAdvIds, runId],
        );
      }

      const primaryCashboxId = cashOnlyAmount > 0 ? d.cashboxId : (d.bankCashboxId || d.cashboxId);
      await client.query(
        `UPDATE payroll_runs
            SET status='PAID', paid_cashbox_id=$3, paid_bank_cashbox_id=$4,
                paid_cash_amount=$5, paid_bank_amount=$6, paid_at=$7::date, updated_at=now()
          WHERE id=$1 AND company_id=$2`,
        [runId, companyId, cashOnlyAmount > 0 ? d.cashboxId : null, bankAmount > 0 ? d.bankCashboxId : null, cashOnlyAmount, bankAmount, paymentDate],
      );

      await postPayrollPaymentToGl(client, {
        companyId,
        payrollRunId: runId,
        payrollNo: ins.rows[0].payroll_no,
        paymentDate,
        totalNet: totalRequested,
        currencyCode: employee.currency_code,
        cashboxId: primaryCashboxId,
        userId,
        exchangeRateToUsd: employeeRate,
        bank: bankAmount > 0 && d.bankCashboxId ? { amount: bankAmount, cashboxId: d.bankCashboxId } : null,
        advanceSettlementAmount: round2(settledAdvanceTotal - trialSettledTotal),
        advanceSettlementNote: settledAdvanceTotal - trialSettledTotal > 0 ? `تسوية سلف وأقساط للموظف ${employee.full_name} عن فترة ${summary.period}` : undefined,
      });

      await insertAuditLog(client, {
        companyId,
        userId,
        action: 'PAYROLL_EMPLOYEE_PAID',
        entityType: 'payroll_run',
        entityId: runId,
        details: {
          employeeId: employee.id,
          period: summary.period,
          accrualTotal,
          paidCash: cashOnlyAmount,
          paidBank: bankAmount,
          settledAdvanceTotal,
          ...(trialSettledTotal > 0 ? { trialSettledTotal } : {}),
          ...(roundingAdjustment > 0 ? { roundingAdjustment } : {}),
          settledInstallmentIds: settledIds,
        },
      });

      await client.query('COMMIT');
      return reply.status(201).send({
        ok: true,
        data: {
          id: runId,
          payroll_no: ins.rows[0].payroll_no,
          employee_id: employee.id,
          period: summary.period,
          amount: totalRequested,
          cash_amount: cashOnlyAmount,
          bank_amount: bankAmount,
          settled_advance_amount: settledAdvanceTotal,
          accrual_total: accrualTotal,
          currency_code: employee.currency_code,
          paid_at: paymentDate,
        },
      });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      const ruled = ruleError(reply, e);
      if (ruled) return ruled;
      const code = (e as { code?: string }).code;
      if (code === 'NOT_FOUND') {
        return sendError(reply, 400, e instanceof Error ? e.message : ArabicErrors.validation, code);
      }
      throw e;
    } finally {
      client.release();
    }
  });

  // ───── السلف: طلب ← مراجعة ← اعتماد ← صرف ─────
  type AdvanceRow = { id: string; employee_id: string; advance_no: string; advance_date: string; amount: string; currency_code: string; notes: string | null; status: string; installment_count: number | null; reviewed_at: string | null };

  /** ينشئ طلب سلفة وجدول أقساطها (بلا أي حركة صندوق). */
  async function createAdvanceRequest(
    client: import('pg').PoolClient,
    companyId: string,
    userId: string,
    employeeId: string,
    d: z.infer<typeof employeeAdvanceBody>,
  ): Promise<{ id: string; advance_no: string; employee: { full_name: string; employee_code: string; currency_code: string }; trial: boolean }> {
    const emp = await client.query<{ id: string; employee_code: string; full_name: string; currency_code: string }>(
      `SELECT id, employee_code, full_name, currency_code FROM payroll_employees WHERE id=$1 AND company_id=$2 AND is_active=true FOR UPDATE`,
      [employeeId, companyId],
    );
    if (!emp.rows.length) throw Object.assign(new Error('الموظف غير موجود أو موقوف'), { code: 'NOT_FOUND' });
    const employee = emp.rows[0];
    const amount = round2(d.amount);
    const advanceDate = (d.advanceDate?.trim() || todayYmd()).slice(0, 10);
    const advanceNo = generateDocumentNo('ADV');
    // C-106: سلفة بتاريخ داخل الفترة التجريبية تُدخل للحساب فقط: بلا صندوق ولا قيد، وبقسط واحد على الأقل حتى يُقفل مع شهره.
    const trial = (await loadMonthRules(client, companyId, Number(advanceDate.slice(0, 4)), Number(advanceDate.slice(5, 7)))).trial;
    if (trial && d.cashboxId) throw Object.assign(new Error('الفترة التجريبية: السلفة هنا للحساب فقط بلا صندوق. سجّلها مصروفاً من شاشة المصروفات يوم دفعها'), { code: 'VALIDATION' });
    if (trial) {
      const dueYear = d.installmentStartYear ?? Number(advanceDate.slice(0, 4)), dueMonth = d.installmentStartMonth ?? Number(advanceDate.slice(5, 7));
      if ((await trialMonthClosed(client, companyId, Number(advanceDate.slice(0, 4)), Number(advanceDate.slice(5, 7)))) || (await trialMonthClosed(client, companyId, dueYear, dueMonth))) {
        throw Object.assign(new Error('هذا الشهر التجريبي مقفل: «الشهر دُفع من الإكسل». اختر شهراً بعده للسلفة وأول قسط'), { code: 'VALIDATION' });
      }
    }
    const installmentCount = d.installmentCount && d.installmentCount > 1 ? d.installmentCount : trial ? 1 : null;
    const ins = await client.query<{ id: string }>(
      `INSERT INTO payroll_employee_advances (company_id, employee_id, advance_no, advance_date, amount, currency_code, notes, created_by_user_id, installment_count, status, source, is_trial)
       VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,$9,CASE WHEN $10 THEN 'DISBURSED' ELSE 'REQUESTED' END,CASE WHEN $10 THEN 'EXCEL_IMPORT' ELSE 'MANUAL' END,$10) RETURNING id`,
      [companyId, employee.id, advanceNo, advanceDate, amount, employee.currency_code, d.notes ?? null, userId, installmentCount, trial],
    );
    await generateInstallments(client, companyId, ins.rows[0].id, employee.id, amount, installmentCount, advanceDate, d.installmentStartMonth, d.installmentStartYear);
    await insertAuditLog(client, {
      companyId, userId, action: 'ADVANCE_REQUESTED', entityType: 'payroll_employee_advance', entityId: ins.rows[0].id,
      details: { employeeId: employee.id, employeeCode: employee.employee_code, amount, currencyCode: employee.currency_code, installmentCount, ...(trial ? { trial: true } : {}) },
    });
    return { id: ins.rows[0].id, advance_no: advanceNo, employee, trial };
  }

  async function generateInstallments(
    client: import('pg').PoolClient, companyId: string, advanceId: string, employeeId: string, amount: number,
    installmentCount: number | null, advanceDate: string, startMonthIn?: number, startYearIn?: number,
  ) {
    if (!installmentCount) return;
    const advanceStart = new Date(`${advanceDate}T00:00:00`);
    let startMonth = startMonthIn ?? advanceStart.getMonth() + 1;
    let startYear = startYearIn ?? advanceStart.getFullYear();
    const baseInstallment = Math.floor((amount / installmentCount) * 100) / 100;
    let allocated = 0;
    for (let n = 1; n <= installmentCount; n++) {
      const installmentAmount = n === installmentCount ? round2(amount - allocated) : baseInstallment;
      allocated = round2(allocated + installmentAmount);
      await client.query(
        `INSERT INTO advance_installments (company_id, advance_id, employee_id, installment_no, due_month, due_year, amount)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [companyId, advanceId, employeeId, n, startMonth, startYear, installmentAmount],
      );
      startMonth++;
      if (startMonth > 12) { startMonth = 1; startYear++; }
    }
  }

  /** الصرف الفعلي: سند صرف مؤكد وحركة صندوق. لا يُستدعى إلا بصلاحية «صرف السلف». */
  async function disburseAdvanceTx(
    client: import('pg').PoolClient,
    companyId: string,
    userId: string,
    advanceId: string,
    opts: { cashboxId: string; paymentDate?: string | null; exchangeRateToUsd?: number },
  ) {
    const adv = await client.query<AdvanceRow & { employee_code: string; full_name: string }>(
      `SELECT a.id, a.employee_id, a.advance_no, a.advance_date::text AS advance_date, a.amount::text AS amount, a.currency_code, a.notes, a.status,
              a.installment_count, a.reviewed_at, e.employee_code, e.full_name
         FROM payroll_employee_advances a JOIN payroll_employees e ON e.id = a.employee_id
        WHERE a.id=$1 AND a.company_id=$2 FOR UPDATE OF a`,
      [advanceId, companyId],
    );
    if (!adv.rows.length) throw Object.assign(new Error('السلفة غير موجودة'), { code: 'NOT_FOUND' });
    const a = adv.rows[0];
    if (a.status !== 'APPROVED') throw Object.assign(new Error('تُصرف السلفة المعتمدة فقط'), { code: 'VALIDATION' });
    const amount = Number(a.amount);
    const payDate = (opts.paymentDate?.trim() || todayYmd()).slice(0, 10);
    // تاريخ السند وتاريخ اليوم: كتابة تاريخ خارج التجربة لا تفتح الصندوق أثناءها.
    const egypt = await loadEgyptSettings(client, companyId);
    if ([payDate, todayYmd()].some((x) => rulesFor(egypt, Number(x.slice(0, 4)), Number(x.slice(5, 7))).trial)) {
      throw Object.assign(new Error('الفترة التجريبية: السلفة تُدفع من الإكسل وتُسجَّل مصروفاً يوم دفعها، ولا تُصرف من هنا'), { code: 'VALIDATION' });
    }
    const box = await client.query<{ currency_code: string; account_kind: string }>(`SELECT currency_code, account_kind FROM cashboxes WHERE id=$1 AND company_id=$2 AND is_active=true`, [opts.cashboxId, companyId]);
    if (!box.rows.length) throw Object.assign(new Error('الصندوق غير موجود أو غير نشط'), { code: 'NOT_FOUND' });
    assertPayrollCashbox(box.rows[0].account_kind);
    const advCcy = String(a.currency_code || 'USD').trim().toUpperCase();
    const boxCcy = String(box.rows[0].currency_code || 'USD').trim().toUpperCase();
    if ((await nativeLedgerCurrency(client, companyId)) && advCcy !== boxCcy) {
      throw Object.assign(
        new Error(`لا يمكن صرف سلفة بعملة ${advCcy} من صندوق بعملة ${boxCcy} في هذا الفرع؛ يجب تطابق العملتين`),
        { code: 'VALIDATION' },
      );
    }
    const advNativeUnconverted =
      advCcy === boxCcy &&
      advCcy !== 'USD' &&
      (await effectiveConvertToUsd(client, companyId, advCcy, undefined)) === false;
    const resolved = advNativeUnconverted
      ? {
          cashboxAmount: round2(amount),
          cashboxCurrency: boxCcy,
          cashboxExchangeRateToUsd: 1,
          amountUsd: 0,
          paymentExchangeRateToUsd: 1,
        }
      : await resolveCashboxOutAmount(client, companyId, {
          paymentAmount: amount, paymentCurrency: a.currency_code, cashboxCurrency: box.rows[0].currency_code, paymentExchangeRateToUsd: opts.exchangeRateToUsd,
        });
    const crossNote = resolved.cashboxCurrency !== advCcy ? ` — مكافئ ${amount} ${a.currency_code}` : '';
    const description = `سلفة موظف ${a.full_name} - ${a.advance_no}${crossNote}`;
    const voucher = await insertDraftVoucher(client, {
      companyId, userId, voucherType: 'PAYMENT', voucherDate: payDate, cashboxId: opts.cashboxId, partyType: 'EMPLOYEE', partyId: a.employee_id,
      partyName: a.full_name, amount: resolved.cashboxAmount, currencyCode: resolved.cashboxCurrency, exchangeRateToUsd: resolved.cashboxExchangeRateToUsd,
      amountUsd: resolved.amountUsd, usdConverted: !advNativeUnconverted, description, notes: a.notes ?? null, referenceDocumentType: 'EMPLOYEE_ADVANCE', referenceDocumentNo: a.advance_no,
    });
    await applyVoucherConfirmation(client, {
      companyId, voucherId: voucher.id, voucherNo: voucher.voucherNo, voucherDate: payDate, voucherType: 'PAYMENT', amount: resolved.cashboxAmount,
      currencyCode: resolved.cashboxCurrency, exchangeRateToUsd: resolved.cashboxExchangeRateToUsd, amountUsd: resolved.amountUsd, usdConverted: !advNativeUnconverted, cashboxId: opts.cashboxId,
      partyType: 'EMPLOYEE', partyId: a.employee_id, partyName: a.full_name, description, userId,
    });
    await client.query(`UPDATE vouchers SET status='CONFIRMED', confirmed_at=now(), updated_at=now() WHERE id=$1`, [voucher.id]);
    await client.query(
      `UPDATE payroll_employee_advances SET status='DISBURSED', voucher_id=$3, cashbox_id=$4, disbursed_by_user_id=$5, disbursed_at=now()
        WHERE id=$1 AND company_id=$2`,
      [advanceId, companyId, voucher.id, opts.cashboxId, userId],
    );
    await insertAuditLog(client, {
      companyId, userId, action: 'PAYROLL_ADVANCE_CREATED', entityType: 'payroll_employee_advance', entityId: advanceId,
      details: { employeeId: a.employee_id, employeeCode: a.employee_code, amount, currencyCode: a.currency_code, installmentCount: a.installment_count, cashboxId: opts.cashboxId, voucherNo: voucher.voucherNo, disbursed: true },
    });
    return { voucherId: voucher.id, voucherNo: voucher.voucherNo, advanceNo: a.advance_no };
  }

  const advErr = (reply: import('fastify').FastifyReply, e: unknown) => {
    const err = e as { code?: string; statusCode?: number; message?: string };
    if (err.code === 'VALIDATION' || err.code === 'NOT_FOUND') return sendError(reply, err.code === 'NOT_FOUND' ? 404 : 400, err.message ?? ArabicErrors.validation, err.code);
    if (err.code === 'INVALID_STATE' || err.code === 'CONFLICT') return sendError(reply, err.statusCode ?? 409, err.message ?? ArabicErrors.validation, err.code);
    throw e;
  };

  /** إنشاء طلب سلفة (الموارد البشرية). الصرف الفوري بصندوق يتطلب صلاحية «صرف السلف». */
  const createAdvanceHandler = async (req: import('fastify').FastifyRequest, reply: import('fastify').FastifyReply, employeeIdFromPath: string | null) => {
    if (!hasAdvancePermission(req.user, 'create')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const parsed = employeeAdvanceBody.safeParse(req.body ?? {});
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    const employeeId = employeeIdFromPath ?? d.employeeId;
    if (!employeeId) return sendError(reply, 400, 'اختر الموظف', 'VALIDATION');
    if (d.cashboxId && !hasAdvancePermission(req.user, 'disburse')) {
      return sendError(reply, 403, 'ليست لديك صلاحية صرف السلف أو تنفيذ حركة صندوق؛ سجّل طلب السلفة وسيعتمدها المالك ويصرفها', 'FORBIDDEN');
    }
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const created = await createAdvanceRequest(client, companyId, userId, employeeId, d);
      let voucher: { voucherId: string; voucherNo: string } | null = null;
      if (d.cashboxId) {
        // صرف فوري لمن يملك الاعتماد والصرف معاً: يُعتمد ثم يُصرف في المعاملة نفسها.
        if (!hasAdvancePermission(req.user, 'approve')) {
          await client.query('ROLLBACK');
          return sendError(reply, 403, 'الصرف الفوري يتطلب صلاحيتي الاعتماد والصرف', 'FORBIDDEN');
        }
        await client.query(`UPDATE payroll_employee_advances SET status='APPROVED', approved_by_user_id=$3, approved_at=now() WHERE id=$1 AND company_id=$2`, [created.id, companyId, userId]);
        voucher = await disburseAdvanceTx(client, companyId, userId, created.id, { cashboxId: d.cashboxId, paymentDate: d.advanceDate, exchangeRateToUsd: d.exchangeRateToUsd });
      }
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: { id: created.id, advance_no: created.advance_no, employee_id: employeeId, status: voucher || created.trial ? 'DISBURSED' : 'REQUESTED', is_trial: created.trial, voucher_id: voucher?.voucherId ?? null, voucher_no: voucher?.voucherNo ?? null } });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return advErr(reply, e);
    } finally {
      client.release();
    }
  };

  app.post('/employees/:id/advance', { preHandler: authenticateRequest }, async (req, reply) => createAdvanceHandler(req, reply, (req.params as { id: string }).id));
  app.post('/advances', { preHandler: authenticateRequest }, async (req, reply) => createAdvanceHandler(req, reply, null));

  app.get('/advances', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!hasAdvancePermission(req.user, 'view')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const q = req.query as Record<string, string>;
    const rows = await getPool().query(
      `SELECT a.id, a.advance_no, a.advance_date::text AS advance_date, a.amount::text AS amount, a.currency_code, a.status, a.notes, a.installment_count, a.is_trial,
              a.created_at, a.reviewed_at, a.approved_at, a.disbursed_at, e.id AS employee_id, e.employee_code, e.full_name,
              uc.username AS requested_by, ur.username AS reviewed_by, ua.username AS approved_by, ud.username AS disbursed_by,
              (SELECT count(*)::int FROM advance_installments i WHERE i.advance_id=a.id AND i.status='PENDING') AS pending_installments
         FROM payroll_employee_advances a
         JOIN payroll_employees e ON e.id = a.employee_id
         LEFT JOIN users uc ON uc.id = a.created_by_user_id LEFT JOIN users ur ON ur.id = a.reviewed_by_user_id
         LEFT JOIN users ua ON ua.id = a.approved_by_user_id LEFT JOIN users ud ON ud.id = a.disbursed_by_user_id
        WHERE a.company_id=$1 AND ($2::text IS NULL OR a.status=$2) AND ($3::uuid IS NULL OR a.employee_id=$3)
        ORDER BY a.created_at DESC LIMIT 300`,
      [req.user!.companyId, q.status || null, z.string().uuid().safeParse(q.employeeId).success ? q.employeeId : null],
    );
    return reply.send({ ok: true, data: rows.rows });
  });

  /** تعديل بيانات طلب السلفة (قبل الاعتماد فقط): المبلغ والتاريخ والملاحظات وعدد الأقساط؛ يُعاد توليد الأقساط. */
  app.put('/advances/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!hasAdvancePermission(req.user, 'edit')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = z.object({
      amount: z.coerce.number().positive().optional(), advanceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), notes: z.string().max(500).optional().nullable(),
      installmentCount: z.coerce.number().int().min(1).max(60).optional(), installmentStartMonth: z.coerce.number().int().min(1).max(12).optional(),
      installmentStartYear: z.coerce.number().int().min(2000).max(2100).optional(),
    }).safeParse(req.body ?? {});
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const cur = await client.query<AdvanceRow>(
        `SELECT id, employee_id, advance_no, advance_date::text AS advance_date, amount::text AS amount, currency_code, notes, status, installment_count, reviewed_at
           FROM payroll_employee_advances WHERE id=$1 AND company_id=$2 FOR UPDATE`, [id, companyId]);
      if (!cur.rows.length) { await client.query('ROLLBACK'); return sendError(reply, 404, 'السلفة غير موجودة', 'NOT_FOUND'); }
      const a = cur.rows[0];
      if (!['REQUESTED', 'REVIEWED'].includes(a.status)) { await client.query('ROLLBACK'); return sendError(reply, 400, 'لا يُعدَّل إلا طلب لم يُعتمد بعد', 'INVALID_STATE'); }
      const linked = await client.query(`SELECT 1 FROM advance_installments i JOIN payroll_run_line_items it ON it.installment_id = i.id WHERE i.advance_id=$1 LIMIT 1`, [id]);
      if (linked.rows.length) { await client.query('ROLLBACK'); return sendError(reply, 409, 'أقساط هذه السلفة مُدرَجة في مسير', 'INVALID_STATE'); }
      const amount = d.amount != null ? round2(d.amount) : Number(a.amount);
      const date = d.advanceDate ?? a.advance_date.slice(0, 10);
      const count = d.installmentCount != null ? (d.installmentCount > 1 ? d.installmentCount : null) : a.installment_count;
      // أي تعديل بعد المراجعة يُلغيها فتُراجَع من جديد.
      await client.query(
        `UPDATE payroll_employee_advances SET amount=$3, advance_date=$4::date, notes=$5, installment_count=$6, status='REQUESTED', reviewed_by_user_id=NULL, reviewed_at=NULL
          WHERE id=$1 AND company_id=$2`,
        [id, companyId, amount, date, d.notes !== undefined ? d.notes : a.notes, count],
      );
      await client.query(`DELETE FROM advance_installments WHERE advance_id=$1 AND company_id=$2 AND status='PENDING'`, [id, companyId]);
      await generateInstallments(client, companyId, id, a.employee_id, amount, count, date, d.installmentStartMonth, d.installmentStartYear);
      await insertAuditLog(client, { companyId, userId, action: 'ADVANCE_REQUEST_EDITED', entityType: 'payroll_employee_advance', entityId: id, details: { before: { amount: a.amount, date: a.advance_date, installmentCount: a.installment_count }, after: { amount, date, installmentCount: count } } });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { id } });
    } catch (e) {
      await client.query('ROLLBACK');
      return advErr(reply, e);
    } finally {
      client.release();
    }
  });

  const advanceStep = (path: string, perm: AdvanceAction, from: string[], to: string, setCols: string, audit: string) => {
    app.post(`/advances/:id/${path}`, { preHandler: authenticateRequest }, async (req, reply) => {
      if (!hasAdvancePermission(req.user, perm)) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
      const { companyId, sub: userId } = req.user!;
      const { id } = req.params as { id: string };
      if (path === 'approve' && (await isReviewRequired(getPool(), companyId))) {
        const r = await getPool().query(`SELECT reviewed_at FROM payroll_employee_advances WHERE id=$1 AND company_id=$2`, [id, companyId]);
        if (r.rows.length && !r.rows[0].reviewed_at) return sendError(reply, 400, 'يجب مراجعة طلب السلفة قبل اعتماده', 'INVALID_STATE');
      }
      const upd = await getPool().query(
        `UPDATE payroll_employee_advances SET status=$3, ${setCols} WHERE id=$1 AND company_id=$2 AND status = ANY($4::text[]) RETURNING id, status`,
        [id, companyId, to, from, userId],
      );
      if (!upd.rows.length) return sendError(reply, 400, 'لا يمكن تنفيذ هذا الإجراء على حالة السلفة الحالية', 'INVALID_STATE');
      await insertAuditLog(getPool(), { companyId, userId, action: audit, entityType: 'payroll_employee_advance', entityId: id, details: {} });
      return reply.send({ ok: true, data: upd.rows[0] });
    });
  };
  advanceStep('review', 'review', ['REQUESTED'], 'REVIEWED', 'reviewed_by_user_id=$5, reviewed_at=now()', 'ADVANCE_REVIEWED');
  advanceStep('approve', 'approve', ['REQUESTED', 'REVIEWED'], 'APPROVED', 'approved_by_user_id=$5, approved_at=now()', 'ADVANCE_APPROVED');
  advanceStep('cancel', 'edit', ['REQUESTED', 'REVIEWED'], 'CANCELLED', 'cancelled_by_user_id=$5, cancelled_at=now()', 'ADVANCE_CANCELLED');

  /** صرف السلفة المعتمدة من صندوق: المالك فقط (صلاحية «صرف السلف»). */
  app.post('/advances/:id/disburse', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!hasAdvancePermission(req.user, 'disburse')) return sendError(reply, 403, 'ليست لديك صلاحية صرف السلف أو تنفيذ حركة صندوق', 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = z.object({ cashboxId: z.string().uuid(), paymentDate: z.string().optional().nullable(), exchangeRateToUsd: z.coerce.number().positive().optional() }).safeParse(req.body ?? {});
    if (!parsed.success) return sendError(reply, 400, 'اختر الصندوق', 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const res = await disburseAdvanceTx(client, companyId, userId, id, parsed.data);
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { id, status: 'DISBURSED', voucher_id: res.voucherId, voucher_no: res.voucherNo } });
    } catch (e) {
      await client.query('ROLLBACK');
      return advErr(reply, e);
    } finally {
      client.release();
    }
  });

  /** C-082: إلغاء صرف السلفة في معاملة واحدة وتحت القفل؛ يعكس السند ويعيد السلفة إلى APPROVED مع الإبقاء على الأقساط. */
  app.post('/advances/:id/reverse-disbursement', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!hasAdvancePermission(req.user, 'disburse')) return sendError(reply, 403, 'ليست لديك صلاحية صرف السلف أو تنفيذ حركة صندوق', 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    if (!z.string().uuid().safeParse(id).success) return sendError(reply, 400, 'معرّف السلفة غير صالح', 'VALIDATION');
    const reason = String((req.body as { reason?: unknown } | null)?.reason ?? '').trim().slice(0, 500);
    if (reason.length < 3) return sendError(reply, 400, 'سبب إلغاء صرف السلفة إلزامي (3 أحرف على الأقل)', 'VALIDATION');

    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const cur = await client.query<{
        id: string;
        employee_id: string;
        employee_code: string;
        full_name: string;
        advance_no: string;
        amount: string;
        currency_code: string;
        status: string;
        voucher_id: string | null;
        settled_at: string | null;
        settled_payroll_run_id: string | null;
      }>(
        `SELECT a.id, a.employee_id, e.employee_code, e.full_name, a.advance_no, a.amount::text AS amount,
                a.currency_code, a.status, a.voucher_id, a.settled_at::text AS settled_at, a.settled_payroll_run_id
           FROM payroll_employee_advances a
           JOIN payroll_employees e ON e.id = a.employee_id AND e.company_id = a.company_id
          WHERE a.id=$1 AND a.company_id=$2
          FOR UPDATE OF a`,
        [id, companyId],
      );
      if (!cur.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'السلفة غير موجودة', 'NOT_FOUND');
      }
      const a = cur.rows[0];
      if (a.status !== 'DISBURSED') {
        await client.query('ROLLBACK');
        return sendError(reply, 409, 'لا يمكن إلغاء الصرف إلا لسلفة مصروفة', 'INVALID_STATE');
      }

      const instRes = await client.query<{ id: string; status: string; paid_amount: string }>(
        `SELECT id, status, paid_amount::text AS paid_amount
           FROM advance_installments
          WHERE advance_id=$1 AND company_id=$2
          ORDER BY installment_no
          FOR UPDATE`,
        [id, companyId],
      );

      const activeRun = await client.query<{ payroll_no: string; status: string }>(
        `SELECT r.payroll_no, r.status
           FROM payroll_runs r
           JOIN payroll_run_lines l ON l.payroll_run_id = r.id AND l.company_id = r.company_id
          WHERE r.company_id = $1
            AND r.status <> 'CANCELLED'
            AND (
              ($3::uuid IS NOT NULL AND r.id = $3::uuid)
              OR EXISTS (
                SELECT 1
                  FROM payroll_run_line_items it
                  JOIN advance_installments ai ON ai.id = it.installment_id AND ai.company_id = it.company_id
                 WHERE it.payroll_run_line_id = l.id
                   AND it.company_id = $1
                   AND ai.advance_id = $2
              )
              OR (
                jsonb_typeof(l.settled_installment_ids) = 'array'
                AND EXISTS (
                  SELECT 1
                    FROM jsonb_array_elements_text(l.settled_installment_ids) AS elem
                   WHERE elem = ('INSTANT:' || $2::text)
                      OR elem IN (
                        SELECT ai2.id::text FROM advance_installments ai2 WHERE ai2.advance_id = $2 AND ai2.company_id = $1
                      )
                )
              )
            )
          ORDER BY r.created_at DESC
          LIMIT 1`,
        [companyId, id, a.settled_payroll_run_id],
      );
      if (activeRun.rows.length) {
        await client.query('ROLLBACK');
        return sendError(
          reply,
          409,
          `لا يمكن إلغاء صرف السلفة: مدرجة في المسير ${activeRun.rows[0].payroll_no}`,
          'INVALID_STATE',
        );
      }

      if (a.settled_at) {
        let settledRunNo: string | null = null;
        if (a.settled_payroll_run_id) {
          const sr = await client.query<{ payroll_no: string }>(
            `SELECT payroll_no FROM payroll_runs WHERE id=$1 AND company_id=$2`,
            [a.settled_payroll_run_id, companyId],
          );
          settledRunNo = sr.rows[0]?.payroll_no ?? null;
        }
        await client.query('ROLLBACK');
        return sendError(
          reply,
          409,
          settledRunNo
            ? `لا يمكن إلغاء صرف السلفة: سُوِّيت في المسير ${settledRunNo}`
            : 'لا يمكن إلغاء صرف السلفة بعد تسويتها',
          'INVALID_STATE',
        );
      }

      if (instRes.rows.some((i) => i.status !== 'PENDING' || Number(i.paid_amount) > 0)) {
        await client.query('ROLLBACK');
        return sendError(reply, 409, 'لا يمكن إلغاء صرف السلفة بعد دفع قسط منها', 'INVALID_STATE');
      }

      if (!a.voucher_id) {
        await client.query('ROLLBACK');
        return sendError(reply, 409, 'لا يوجد سند صرف مرتبط بهذه السلفة لإلغائه', 'INVALID_STATE');
      }

      const vCheck = await client.query<{ voucher_no: string; status: string }>(
        `SELECT voucher_no, status FROM vouchers WHERE id=$1 AND company_id=$2 FOR UPDATE`,
        [a.voucher_id, companyId],
      );
      if (!vCheck.rows.length || vCheck.rows[0].status !== 'CONFIRMED') {
        await client.query('ROLLBACK');
        return sendError(reply, 409, 'سند صرف السلفة غير مؤكد أو ملغى مسبقاً', 'INVALID_STATE');
      }

      await cancelConfirmedVoucher(client, {
        companyId,
        voucherId: a.voucher_id,
        userId,
        reason: 'إلغاء صرف سلفة الموظف',
        allowEmployeeAdvance: true,
      });

      await client.query(
        `UPDATE payroll_employee_advances
            SET status='APPROVED',
                voucher_id=NULL,
                cashbox_id=NULL,
                disbursed_by_user_id=NULL,
                disbursed_at=NULL
          WHERE id=$1 AND company_id=$2`,
        [id, companyId],
      );

      await insertAuditLog(client, {
        companyId,
        userId,
        action: 'ADVANCE_DISBURSEMENT_REVERSED',
        entityType: 'payroll_employee_advance',
        entityId: id,
        details: {
          employeeId: a.employee_id,
          employeeCode: a.employee_code,
          amount: Number(a.amount),
          currencyCode: a.currency_code,
          voucherNo: vCheck.rows[0].voucher_no,
          reason,
        },
      });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { id, status: 'APPROVED', reversedVoucherId: a.voucher_id } });
    } catch (e) {
      await client.query('ROLLBACK');
      return advErr(reply, e);
    } finally {
      client.release();
    }
  });

  app.get('/advance-installments', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!hasAdvancePermission(req.user, 'view')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const conditions = ['ai.company_id = $1'];
    const params: unknown[] = [companyId];
    if (q.employeeId) {
      params.push(q.employeeId);
      conditions.push(`ai.employee_id = $${params.length}`);
    }
    if (q.periodMonth) {
      params.push(Number(q.periodMonth));
      conditions.push(`ai.due_month = $${params.length}`);
    }
    if (q.periodYear) {
      params.push(Number(q.periodYear));
      conditions.push(`ai.due_year = $${params.length}`);
    }
    const pool = getPool();
    const rows = await pool.query(
      `SELECT ai.id, ai.advance_id, ai.employee_id, e.employee_code, e.full_name, ai.installment_no,
              ai.due_month, ai.due_year, ai.amount, ai.paid_amount, ai.status, ai.paid_at,
              a.advance_no, a.currency_code, a.installment_count
       FROM advance_installments ai
       JOIN payroll_employees e ON e.id = ai.employee_id
       JOIN payroll_employee_advances a ON a.id = ai.advance_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY ai.due_year, ai.due_month, e.full_name`,
      params,
    );
    return reply.send({ ok: true, data: rows.rows });
  });

  app.patch('/advance-installments/:id/mark-paid', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!hasAdvancePermission(req.user, 'approve')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const row = await pool.query(
      `UPDATE advance_installments SET status='PAID', paid_amount=amount, paid_at=now(), paid_by_user_id=$3
       WHERE id=$1 AND company_id=$2 AND status='PENDING'
         AND NOT EXISTS (SELECT 1 FROM payroll_run_line_items i WHERE i.installment_id = advance_installments.id)
       RETURNING *`,
      [id, companyId, userId],
    );
    if (!row.rows.length) return sendError(reply, 400, 'لا يمكن تحديث هذا القسط (مدفوع أو مُدرَج في سطر مسير؛ يُعلَّم مدفوعاً تلقائياً عند صرف المسير)', 'INVALID_STATE');
    await insertAuditLog(pool, {
      companyId,
      userId,
      action: 'PAYROLL_INSTALLMENT_MARKED_PAID',
      entityType: 'advance_installment',
      entityId: id,
      details: { amount: row.rows[0].amount, employeeId: row.rows[0].employee_id },
    });
    return reply.send({ ok: true, data: row.rows[0] });
  });

  app.get('/salary-log', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.view')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const search = q.search?.trim() || '';
    const dateFrom = q.dateFrom?.trim()?.slice(0, 10) || '';
    const dateTo = q.dateTo?.trim()?.slice(0, 10) || '';
    const paymentType = q.paymentType?.trim().toUpperCase();
    const sortBy = q.sortBy?.trim() === 'name' ? 'name' : 'date';
    const page = Math.max(1, parseInt(q.page || '1', 10) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(q.pageSize || '50', 10) || 50));
    const offset = (page - 1) * pageSize;

    const salaryConds = ['l.company_id = $1', "(pr.status = 'PAID' OR (pr.status = 'CANCELLED' AND pr.reversed_at IS NOT NULL))"];
    const advanceConds = ['a.company_id = $1'];
    const params: unknown[] = [companyId];
    let p = 2;

    if (search) {
      salaryConds.push(`(
        e.full_name ILIKE $${p}
        OR e.employee_code ILIKE $${p}
        OR pr.payroll_no ILIKE $${p}
      )`);
      advanceConds.push(`(
        e.full_name ILIKE $${p}
        OR e.employee_code ILIKE $${p}
        OR a.advance_no ILIKE $${p}
      )`);
      params.push(`%${search}%`);
      p++;
    }
    if (dateFrom) {
      salaryConds.push(`COALESCE(pr.paid_at, pr.created_at::date) >= $${p}::date`);
      advanceConds.push(`a.advance_date >= $${p}::date`);
      params.push(dateFrom);
      p++;
    }
    if (dateTo) {
      salaryConds.push(`COALESCE(pr.paid_at, pr.created_at::date) <= $${p}::date`);
      advanceConds.push(`a.advance_date <= $${p}::date`);
      params.push(dateTo);
      p++;
    }

    const includeSalary = !paymentType || paymentType === 'SALARY' || paymentType === 'ALL';
    const includeAdvance = !paymentType || paymentType === 'ADVANCE' || paymentType === 'ALL';

    const unionParts: string[] = [];
    if (includeSalary) {
      unionParts.push(`
        SELECT l.id,
               'SALARY'::text AS payment_type,
               l.payroll_run_id,
               pr.payroll_no AS document_no,
               COALESCE(pr.paid_at, pr.created_at::date) AS payment_date,
               pr.period_month,
               pr.period_year,
               e.id AS employee_id,
               e.employee_code,
               e.full_name,
               l.base_salary,
               l.allowances,
               l.deductions,
               l.net_salary,
               l.notes AS line_notes,
               pr.currency_code,
               CASE WHEN bb.id IS NOT NULL THEN concat_ws(' + ', cb.name, bb.name) ELSE cb.name END AS cashbox_name,
               pr.notes AS run_notes,
               pr.reversed_at,
               pr.reversal_reason,
               COALESCE(NULLIF(ru.full_name, ''), ru.username) AS reversed_by,
               pr.total_net AS run_total,
               (SELECT COUNT(*)::int FROM payroll_run_lines x WHERE x.payroll_run_id = pr.id AND x.company_id = pr.company_id) AS run_employees
        FROM payroll_run_lines l
        JOIN payroll_runs pr ON pr.id = l.payroll_run_id AND pr.company_id = l.company_id
        JOIN payroll_employees e ON e.id = l.employee_id AND e.company_id = l.company_id
        LEFT JOIN cashboxes cb ON cb.id = pr.paid_cashbox_id AND cb.company_id = l.company_id
        LEFT JOIN cashboxes bb ON bb.id = pr.paid_bank_cashbox_id AND bb.company_id = l.company_id AND bb.id IS DISTINCT FROM pr.paid_cashbox_id
        LEFT JOIN users ru ON ru.id = pr.reversed_by_user_id
        WHERE ${salaryConds.join(' AND ')}
      `);
    }
    if (includeAdvance) {
      unionParts.push(`
        SELECT a.id,
               'ADVANCE'::text AS payment_type,
               NULL::uuid AS payroll_run_id,
               a.advance_no AS document_no,
               a.advance_date AS payment_date,
               EXTRACT(MONTH FROM a.advance_date)::int AS period_month,
               EXTRACT(YEAR FROM a.advance_date)::int AS period_year,
               e.id AS employee_id,
               e.employee_code,
               e.full_name,
               a.amount AS base_salary,
               0::numeric AS allowances,
               0::numeric AS deductions,
               a.amount AS net_salary,
               a.notes AS line_notes,
               a.currency_code,
               cb.name AS cashbox_name,
               v.description AS run_notes,
               NULL::timestamptz AS reversed_at,
               NULL::text AS reversal_reason,
               NULL::text AS reversed_by,
               NULL::numeric AS run_total,
               NULL::int AS run_employees
        FROM payroll_employee_advances a
        JOIN payroll_employees e ON e.id = a.employee_id AND e.company_id = a.company_id
        LEFT JOIN cashboxes cb ON cb.id = a.cashbox_id AND cb.company_id = a.company_id
        LEFT JOIN vouchers v ON v.id = a.voucher_id AND v.company_id = a.company_id
        WHERE ${advanceConds.join(' AND ')}
      `);
    }

    if (!unionParts.length) {
      return reply.send({
        ok: true,
        data: [],
        total: 0,
        activeTotal: 0,
        page,
        pageSize,
        totalsByCurrency: {},
      });
    }

    const unionSql = unionParts.join(' UNION ALL ');
    const orderSql =
      sortBy === 'name'
        ? 'full_name ASC, payment_date DESC, document_no DESC'
        : 'payment_date DESC, full_name ASC, document_no DESC';

    const pool = getPool();
    const [rows, countRow, totalsRows] = await Promise.all([
      pool.query(
        `SELECT * FROM (${unionSql}) payments
         ORDER BY ${orderSql}
         LIMIT $${p} OFFSET $${p + 1}`,
        [...params, pageSize, offset],
      ),
      pool.query<{ total: string }>(
        `SELECT COUNT(*)::text AS total FROM (${unionSql}) payments`,
        params,
      ),
      // C-069: الدفعة الملغاة تظهر في السجل ولا تدخل في أي مجموع.
      pool.query<{ currency_code: string; total: string; n: number }>(
        `SELECT currency_code, COALESCE(SUM(net_salary), 0)::text AS total, COUNT(*)::int AS n
         FROM (${unionSql}) payments
         WHERE reversed_at IS NULL
         GROUP BY currency_code
         ORDER BY currency_code`,
        params,
      ),
    ]);

    const totalsByCurrency: Record<string, number> = {};
    for (const row of totalsRows.rows) {
      totalsByCurrency[row.currency_code] = Number(row.total);
    }

    return reply.send({
      ok: true,
      data: rows.rows,
      total: Number(countRow.rows[0]?.total ?? 0),
      activeTotal: totalsRows.rows.reduce((sum, row) => sum + row.n, 0),
      page,
      pageSize,
      totalsByCurrency,
    });
  });

  app.get('/audit-log', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.view')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const limit = Math.min(200, Math.max(1, parseInt(q.limit || '100', 10) || 100));
    return reply.send({ ok: true, data: await listHrAudit(getPool(), companyId, limit) });
  });

  app.get('/runs', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.view')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId } = req.user!;
    const pool = getPool();
    const rows = await pool.query(
      `SELECT id, payroll_no, period_month, period_year, status, total_base, total_allowances, total_deductions,
              total_net, currency_code, exchange_rate_to_usd, department, notes, paid_cashbox_id, paid_at, reviewed_at,
              paid_cash_amount, paid_bank_amount, created_at, updated_at,
              (SELECT COALESCE(NULLIF(u.full_name, ''), u.username) FROM users u WHERE u.id = payroll_runs.reviewed_by_user_id) AS reviewed_by
       FROM payroll_runs WHERE company_id=$1 ORDER BY period_year DESC, period_month DESC, created_at DESC`,
      [companyId],
    );
    return reply.send({ ok: true, data: rows.rows });
  });

  app.get('/runs/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.view')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const run = await pool.query(
      `SELECT * FROM payroll_runs WHERE id=$1 AND company_id=$2`,
      [id, companyId],
    );
    if (!run.rows.length) return sendError(reply, 404, 'مسير الرواتب غير موجود', 'NOT_FOUND');

    const lines = await pool.query(
      `SELECT l.*, e.full_name AS employee_name, e.employee_code, e.job_title, e.department, e.factory, e.category,
              e.national_id, e.pay_mode, e.bank_account_no, e.split_bank_amount, bk.name AS bank_name,
              e.base_salary AS employee_comprehensive, e.basic_wage, e.transport_allowance, e.other_allowances,
              e.regularity_incentive, e.quality_incentive
       FROM payroll_run_lines l
       JOIN payroll_employees e ON e.id = l.employee_id AND e.company_id = l.company_id
       LEFT JOIN cashboxes bk ON bk.id = e.bank_cashbox_id AND bk.company_id = e.company_id
       WHERE l.payroll_run_id=$1 AND l.company_id=$2
       ORDER BY e.employee_code`,
      [id, companyId],
    );

    const runYear = Number(run.rows[0].period_year), runMonth = Number(run.rows[0].period_month);
    const monthRules = await loadMonthRules(pool, companyId, runYear, runMonth);
    const pendingDecisions = monthRules.server && run.rows[0].status === 'DRAFT'
      ? await pendingDecisionDays(pool, companyId, runYear, runMonth, lines.rows.map((l: { employee_id: string }) => l.employee_id)) : 0;

    // TASK 011: بنود تفصيل كل سطر (مكافأة، مشتريات، تسويات…) — تُرفَق بكل سطر.
    const lineIds = lines.rows.map((l: { id: string }) => l.id);
    const itemsByLine = new Map<string, unknown[]>();
    if (lineIds.length) {
      const items = await pool.query(
        `SELECT id, payroll_run_line_id, kind, amount, note, created_at, is_auto
           FROM payroll_run_line_items
          WHERE company_id=$1 AND payroll_run_line_id = ANY($2::uuid[])
          ORDER BY created_at, id`,
        [companyId, lineIds],
      );
      for (const it of items.rows as Array<{ payroll_run_line_id: string }>) {
        const arr = itemsByLine.get(it.payroll_run_line_id) ?? [];
        arr.push(it);
        itemsByLine.set(it.payroll_run_line_id, arr);
      }
    }
    const linesWithItems = lines.rows.map((l: Record<string, unknown> & { id: string }) => {
      const sp = splitPayment(
        Number(l.net_salary),
        { cash: l.cash_amount == null ? null : Number(l.cash_amount), bank: l.bank_amount == null ? null : Number(l.bank_amount) },
        ((l.pay_mode as string) || 'CASH') as PayMode,
        l.split_bank_amount == null ? null : Number(l.split_bank_amount),
      );
      return { ...l, cash_amount_effective: sp.cash, bank_amount_effective: sp.bank, items: itemsByLine.get(l.id) ?? [] };
    });

    return reply.send({ ok: true, data: { ...run.rows[0], server_computed: monthRules.server, is_trial: monthRules.trial, pending_decisions: pendingDecisions, lines: linesWithItems } });
  });

  /**
   * استبدال بنود سطر راتب في مسير مسودة وإعادة حساب السطر والمسير (مصدر واحد للمسار اليدوي والجماعي):
   * يطرح أثر البنود القديمة ويضيف الجديدة، ويربط كل قسط سلفة ببند واحد فلا يُخصم مرتين. لا يلمس القيود.
   */
  async function replaceLineItems(
    client: import('pg').PoolClient, companyId: string, userId: string, id: string, lineId: string,
    line: { rows: Array<{ base_salary: string; allowances: string; deductions: string }> },
    items: Array<z.infer<typeof payrollItemSchema>>,
  ) {
    const prevItems = await client.query<{ kind: string; amount: string }>(
        `SELECT kind, amount FROM payroll_run_line_items WHERE payroll_run_line_id=$1 AND company_id=$2`,
        [lineId, companyId],
      );
      const updated = applyItemsChange(
        {
          baseSalary: Number(line.rows[0].base_salary),
          allowances: Number(line.rows[0].allowances),
          deductions: Number(line.rows[0].deductions),
        },
        prevItems.rows.map((r) => ({ kind: r.kind as never, amount: Number(r.amount) })),
        items,
      );

      await client.query(`DELETE FROM payroll_run_line_items WHERE payroll_run_line_id=$1 AND company_id=$2`, [
        lineId,
        companyId,
      ]);
      const lineEmp = await client.query<{ employee_id: string }>(`SELECT employee_id FROM payroll_run_lines WHERE id=$1 AND company_id=$2`, [lineId, companyId]);
      for (const it of items) {
        if (it.kind === 'ADVANCE_INSTALLMENT') {
          if (!it.installmentId) throw Object.assign(new Error('بند القسط يتطلب اختيار قسط محدد'), { code: 'VALIDATION' });
          const inst = await client.query<{ employee_id: string; status: string; amount: string; advance_status: string }>(
            `SELECT ai.employee_id, ai.status, ai.amount::text AS amount, a.status AS advance_status
               FROM advance_installments ai
               JOIN payroll_employee_advances a ON a.id = ai.advance_id AND a.company_id = ai.company_id
              WHERE ai.id=$1 AND ai.company_id=$2 FOR UPDATE OF ai`,
            [it.installmentId, companyId],
          );
          if (!inst.rows.length || inst.rows[0].employee_id !== lineEmp.rows[0]?.employee_id) {
            throw Object.assign(new Error('القسط غير موجود أو لا يتبع هذا الموظف'), { code: 'VALIDATION' });
          }
          if (inst.rows[0].advance_status !== 'DISBURSED') throw Object.assign(new Error('لا يُخصم قسط سلفة غير مصروفة'), { code: 'VALIDATION' });
          if (inst.rows[0].status !== 'PENDING') throw Object.assign(new Error('هذا القسط مدفوع/مخصوم مسبقاً'), { code: 'VALIDATION' });
        }
        await client.query(
          `INSERT INTO payroll_run_line_items (company_id, payroll_run_line_id, kind, amount, note, created_by_user_id, installment_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [companyId, lineId, it.kind, it.amount, it.note?.trim() || null, userId, it.kind === 'ADVANCE_INSTALLMENT' ? it.installmentId : null],
        );
      }
      await client.query(
        `UPDATE payroll_run_lines SET allowances=$4, deductions=$5, net_salary=$6
          WHERE id=$1 AND payroll_run_id=$2 AND company_id=$3`,
        [lineId, id, companyId, updated.allowances, updated.deductions, updated.net],
      );
      // إجماليات المسير تُعاد من مجموع السطور فعلياً (مصدر واحد، لا فروق تراكمية).
      await client.query(
        `UPDATE payroll_runs r SET
           total_base = s.tb, total_allowances = s.ta, total_deductions = s.td, total_net = s.tn,
           updated_at = now()
         FROM (
           SELECT COALESCE(SUM(base_salary),0) AS tb, COALESCE(SUM(allowances),0) AS ta,
                  COALESCE(SUM(deductions),0) AS td, COALESCE(SUM(net_salary),0) AS tn
             FROM payroll_run_lines WHERE payroll_run_id=$1 AND company_id=$2
         ) s
         WHERE r.id=$1 AND r.company_id=$2`,
        [id, companyId],
      );
    return updated;
  }

  // TASK 011 (بشير): استبدال بنود تفصيل سطر راتب في مسير مسودة، وإعادة حساب السطر
  // والمسير من القيم الحالية بطرح أثر البنود القديمة وإضافة الجديدة (لا تكرار احتساب).
  // لا يلمس القيود: الترحيل يقرأ allowances/deductions كما هما.
  app.put('/runs/:id/lines/:lineId/items', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id, lineId } = req.params as { id: string; lineId: string };
    const parsed = z.object({ items: z.array(payrollItemSchema).max(50) }).safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, parsed.error.issues[0]?.message || ArabicErrors.validation, 'VALIDATION');
    }
    const items = parsed.data.items;
    const noteError = validatePayrollItems(items);
    if (noteError) return sendError(reply, 400, noteError, 'VALIDATION');

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const run = await client.query<{ status: string; period_year: number; period_month: number }>(
        `SELECT status, period_year, period_month FROM payroll_runs WHERE id=$1 AND company_id=$2 FOR UPDATE`,
        [id, companyId],
      );
      if (!run.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'مسير الرواتب غير موجود', 'NOT_FOUND');
      }
      if (run.rows[0].status !== 'DRAFT') {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'لا يمكن تعديل بنود الراتب إلا في مسير مسودة', 'INVALID_STATE');
      }
      const line = await client.query<{ base_salary: string; allowances: string; deductions: string }>(
        `SELECT base_salary, allowances, deductions FROM payroll_run_lines
          WHERE id=$1 AND payroll_run_id=$2 AND company_id=$3 FOR UPDATE`,
        [lineId, id, companyId],
      );
      if (!line.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'سطر الراتب غير موجود', 'NOT_FOUND');
      }

      const { period_year: runYear, period_month: runMonth } = run.rows[0];
      const employeeId = (await client.query<{ employee_id: string }>(`SELECT employee_id FROM payroll_run_lines WHERE id=$1 AND company_id=$2`, [lineId, companyId])).rows[0].employee_id;
      if ((await loadMonthRules(client, companyId, runYear, runMonth)).server && (await isServerPaid(client, companyId, employeeId))) {
        // حساب الخادم: يُحفظ ما يضيفه المحاسب فقط، والبنود الآلية يعاد بناؤها.
        const manual = items.filter((it) => !SERVER_ITEM_KINDS.has(it.kind));
        if (manual.some((it) => it.kind === 'TRANSPORT') && (await hasDailyTransport(client, companyId, employeeId, monthStart(runYear, runMonth)))) {
          throw Object.assign(new Error('لهذا الموظف بدل انتقال لليوم، فلا يُضاف له بند «بدل مواصلات» يدوي'), { code: 'VALIDATION' });
        }
        await client.query(`DELETE FROM payroll_run_line_items WHERE payroll_run_line_id=$1 AND company_id=$2 AND NOT is_auto`, [lineId, companyId]);
        for (const it of manual) {
          await client.query(`INSERT INTO payroll_run_line_items (company_id, payroll_run_line_id, kind, amount, note, created_by_user_id) VALUES ($1,$2,$3,$4,$5,$6)`, [companyId, lineId, it.kind, it.amount, it.note?.trim() || null, userId]);
        }
        await rebuildServerRun(client, companyId, userId, id, lineId);
        const saved = (await client.query(`SELECT allowances, deductions, net_salary FROM payroll_run_lines WHERE id=$1 AND company_id=$2`, [lineId, companyId])).rows[0];
        const savedItems = (await client.query(`SELECT kind, amount::float8 AS amount, note, installment_id AS "installmentId", is_auto AS "isAuto" FROM payroll_run_line_items WHERE payroll_run_line_id=$1 AND company_id=$2 ORDER BY created_at, id`, [lineId, companyId])).rows;
        await client.query('COMMIT');
        return reply.send({ ok: true, data: { lineId, allowances: Number(saved.allowances), deductions: Number(saved.deductions), net: Number(saved.net_salary), items: savedItems } });
      }
      if (items.some((it) => SERVER_ONLY_KINDS.has(it.kind))) throw Object.assign(new Error('هذا البند يحسبه البرنامج ولا يُضاف يدوياً'), { code: 'VALIDATION' });
      const updated = await replaceLineItems(client, companyId, userId, id, lineId, line, items);
      await client.query('COMMIT');
      return reply.send({
        ok: true,
        data: { lineId, allowances: updated.allowances, deductions: updated.deductions, net: updated.net, items },
      });
    } catch (e) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err.code === '23505') return sendError(reply, 409, 'هذا القسط مُدرَج في سطر راتب آخر؛ لا يُخصم مرتين', 'DUPLICATE');
      throw e;
    } finally {
      client.release();
    }
  });

  app.post('/runs/import-excel', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const parsed = importExcelBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (!d.employeesOnly && (await loadMonthRules(client, companyId, d.periodYear, d.periodMonth)).trial) {
        throw Object.assign(new Error('هذا الشهر ضمن الفترة التجريبية: ارفع الملف من صفحة المقارنة، ولا يُنشأ منه مسير'), { code: 'VALIDATION' });
      }
      const result = await importDepartmentPayrollExcel(client, {
        companyId,
        userId,
        departmentLabel: d.departmentLabel,
        periodMonth: d.periodMonth,
        periodYear: d.periodYear,
        currencyCode: d.currencyCode,
        // C-065: موظفون فقط = بلا قيد فلا يلزم سعر؛ وإلا المُرسَل أو سعر الفرع أو رفض.
        exchangeRateToUsd: d.employeesOnly ? d.exchangeRateToUsd ?? 1 : await resolvePayrollRateIfNeeded(client, companyId, d.currencyCode, d.exchangeRateToUsd),
        fileName: d.fileName,
        rows: d.rows,
        workdayHours: d.workdayHours ?? null,
        employeesOnly: d.employeesOnly,
      });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: result });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'DUPLICATE') return sendError(reply, 409, err.message || 'مكرر', 'DUPLICATE');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });

  app.post('/advances/import', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!hasAdvancePermission(req.user, 'create')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const parsed = importAdvancesBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await importAdvancesFromExcel(client, {
        companyId,
        userId,
        fileName: d.fileName,
        kind: d.kind,
        currencyCode: d.currencyCode,
        paidThrough: d.paidThrough ?? null,
        dryRun: d.dryRun,
        rows: d.rows,
        trial: await (async () => {
          const s = await loadEgyptSettings(client, companyId);
          return s?.trialFrom && s.trialTo ? { from: s.trialFrom, to: s.trialTo } : null;
        })(),
      });
      if (d.dryRun) {
        await client.query('ROLLBACK');
      } else {
        await insertAuditLog(client, {
          companyId,
          userId,
          action: 'PAYROLL_ADVANCES_IMPORTED',
          entityType: 'payroll_employee_advance',
          entityId: null,
          details: {
            fileName: d.fileName,
            advances: result.advancesCreated,
            employeesCreated: result.employeesCreated,
            installments: result.installmentsCreated,
            totalAmount: result.totalAmount,
          },
        });
        await client.query('COMMIT');
      }
      return reply.status(d.dryRun ? 200 : 201).send({ ok: true, data: result });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      throw error;
    } finally {
      client.release();
    }
  });

  app.post('/runs', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const parsed = runCreateBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;

    const payrollNo = generateDocumentNo(`PR-${d.periodYear}-${d.periodMonth}`);

    const computedLines = d.lines.map((ln) => {
      const net = Math.round((ln.baseSalary + ln.allowances - ln.deductions) * 100) / 100;
      return { ...ln, net };
    });
    const totals = sumRun(
      computedLines.map((l) => ({
        baseSalary: l.baseSalary,
        allowances: l.allowances,
        deductions: l.deductions,
        net: l.net,
      })),
    );

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const runCurrency = await resolveRunCurrency(client, companyId, computedLines.map((l) => l.employeeId));

      const ins = await client.query(
        `INSERT INTO payroll_runs (
           company_id, payroll_no, period_month, period_year, status,
           total_base, total_allowances, total_deductions, total_net,
           currency_code, notes, created_by_user_id, exchange_rate_to_usd
         ) VALUES ($1,$2,$3,$4,'DRAFT',$5,$6,$7,$8,$11,$9,$10,$12)
         RETURNING id, payroll_no, status, created_at`,
        [
          companyId,
          payrollNo,
          d.periodMonth,
          d.periodYear,
          totals.totalBase,
          totals.totalAllowances,
          totals.totalDeductions,
          totals.totalNet,
          d.notes ?? null,
          userId,
          runCurrency.currency,
          runCurrency.rate,
        ],
      );

      const runId = ins.rows[0].id as string;

      for (const ln of computedLines) {
        const ex = await client.query(`SELECT 1 FROM payroll_employees WHERE id=$1 AND company_id=$2`, [
          ln.employeeId,
          companyId,
        ]);
        if (!ex.rows.length) {
          throw Object.assign(new Error('موظف غير موجود أو لا يتبع الشركة'), { code: 'VALIDATION' });
        }
      }

      for (const ln of computedLines) {
        await client.query(
          `INSERT INTO payroll_run_lines (
             company_id, payroll_run_id, employee_id, base_salary, allowances, deductions, net_salary, notes
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [companyId, runId, ln.employeeId, ln.baseSalary, ln.allowances, ln.deductions, ln.net, ln.notes ?? null],
        );
      }
      // فرع مصر في شهر له قاعدة: الخادم يحسب السطور ولا يأخذ أرقام الشاشة.
      const serverComputed = await rebuildServerRun(client, companyId, userId, runId);

      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: { ...ins.rows[0], serverComputed } });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      if ((e as { code?: string }).code === 'VALIDATION') {
        return sendError(reply, 400, e instanceof Error ? e.message : ArabicErrors.validation, 'VALIDATION');
      }
      throw e;
    } finally {
      client.release();
    }
  });

  app.put('/runs/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = runUpdateBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;

    const pool = getPool();
    const cur = await pool.query<{ status: string }>(
      `SELECT status FROM payroll_runs WHERE id=$1 AND company_id=$2`,
      [id, companyId],
    );
    if (!cur.rows.length) return sendError(reply, 404, 'مسير الرواتب غير موجود', 'NOT_FOUND');
    if (cur.rows[0].status !== 'DRAFT') {
      return sendError(reply, 400, 'لا يمكن التعديل إلا في حالة مسودة', 'INVALID_STATE');
    }

    const computedLines = d.lines.map((ln) => {
      const net = Math.round((ln.baseSalary + ln.allowances - ln.deductions) * 100) / 100;
      return { ...ln, net };
    });
    const totals = sumRun(
      computedLines.map((l) => ({
        baseSalary: l.baseSalary,
        allowances: l.allowances,
        deductions: l.deductions,
        net: l.net,
      })),
    );

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const runCurrency = await resolveRunCurrency(client, companyId, computedLines.map((l) => l.employeeId));

      for (const ln of computedLines) {
        const ex = await client.query(`SELECT 1 FROM payroll_employees WHERE id=$1 AND company_id=$2`, [
          ln.employeeId,
          companyId,
        ]);
        if (!ex.rows.length) {
          throw Object.assign(new Error('موظف غير موجود أو لا يتبع الشركة'), { code: 'VALIDATION' });
        }
      }

      await client.query(
        `UPDATE payroll_runs SET
           period_month=$3, period_year=$4,
           total_base=$5, total_allowances=$6, total_deductions=$7, total_net=$8,
           notes=$9, updated_at=now(), created_by_user_id=$10,
           currency_code=$11, exchange_rate_to_usd=$12
         WHERE id=$1 AND company_id=$2`,
        [
          id,
          companyId,
          d.periodMonth,
          d.periodYear,
          totals.totalBase,
          totals.totalAllowances,
          totals.totalDeductions,
          totals.totalNet,
          d.notes ?? null,
          userId,
          runCurrency.currency,
          runCurrency.rate,
        ],
      );
      const serverMonth = (await loadMonthRules(client, companyId, d.periodYear, d.periodMonth)).server;
      // حفظ المسير يعيد إنشاء سطوره: ما أضافه المحاسب من بنود يبقى لموظفه.
      const keptItems = serverMonth
        ? (await client.query<{ employee_id: string; kind: string; amount: string; note: string | null; created_by_user_id: string | null }>(
            `SELECT l.employee_id, i.kind, i.amount::text AS amount, i.note, i.created_by_user_id FROM payroll_run_line_items i JOIN payroll_run_lines l ON l.id = i.payroll_run_line_id
                JOIN payroll_employees e ON e.id = l.employee_id AND e.company_id = l.company_id AND e.salary_period = 'monthly'
              WHERE l.payroll_run_id=$1 AND l.company_id=$2 AND NOT i.is_auto ORDER BY i.created_at, i.id`, [id, companyId])).rows.filter((i) => !SERVER_ITEM_KINDS.has(i.kind))
        : [];
      await client.query(`DELETE FROM payroll_run_lines WHERE payroll_run_id=$1 AND company_id=$2`, [id, companyId]);
      for (const ln of computedLines) {
        await client.query(
          `INSERT INTO payroll_run_lines (
             company_id, payroll_run_id, employee_id, base_salary, allowances, deductions, net_salary, notes
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
          [companyId, id, ln.employeeId, ln.baseSalary, ln.allowances, ln.deductions, ln.net, ln.notes ?? null],
        );
      }
      for (const it of keptItems) {
        await client.query(
          `INSERT INTO payroll_run_line_items (company_id, payroll_run_line_id, kind, amount, note, created_by_user_id)
           SELECT company_id, id, $3, $4, $5, $6 FROM payroll_run_lines WHERE payroll_run_id=$1 AND company_id=$2 AND employee_id=$7`,
          [id, companyId, it.kind, it.amount, it.note, it.created_by_user_id, it.employee_id]);
      }
      const serverComputed = await rebuildServerRun(client, companyId, userId, id);
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { id, updated: true, serverComputed } });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      if ((e as { code?: string }).code === 'VALIDATION') {
        return sendError(reply, 400, e instanceof Error ? e.message : ArabicErrors.validation, 'VALIDATION');
      }
      throw e;
    } finally {
      client.release();
    }
  });

  /** يعيد بناء مسير المسودة من الحضور والسلف الآن (فرع مصر، شهر له قاعدة). */
  app.post('/runs/:id/recalculate', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const run = await client.query<{ status: string }>(`SELECT status FROM payroll_runs WHERE id=$1 AND company_id=$2 FOR UPDATE`, [id, companyId]);
      if (run.rows[0]?.status !== 'DRAFT') { await client.query('ROLLBACK'); return sendError(reply, 400, 'يُعاد حساب المسير المسودة فقط', 'INVALID_STATE'); }
      if (!(await rebuildServerRun(client, companyId, userId, id))) throw Object.assign(new Error('لا قاعدة حساب آلي سارية لهذا الشهر'), { code: 'VALIDATION' });
      await client.query(`UPDATE payroll_runs SET reviewed_at=NULL, reviewed_by_user_id=NULL WHERE id=$1 AND company_id=$2`, [id, companyId]);
      await insertAuditLog(client, { companyId, userId, action: 'PAYROLL_RUN_RECALCULATED', entityType: 'payroll_run', entityId: id, details: {} });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { id } });
    } catch (e) {
      await client.query('ROLLBACK');
      const ruled = ruleError(reply, e);
      if (ruled) return ruled;
      throw e;
    } finally { client.release(); }
  });

  app.patch('/runs/:id/confirm', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.approve')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (await isReviewRequired(client, companyId)) {
        const rv = await client.query(`SELECT reviewed_at FROM payroll_runs WHERE id=$1 AND company_id=$2`, [id, companyId]);
        if (rv.rows.length && !rv.rows[0].reviewed_at) {
          await client.query('ROLLBACK');
          return sendError(reply, 400, 'يجب مراجعة المسير قبل اعتماده', 'INVALID_STATE');
        }
      }
      const row = await client.query<{
        id: string;
        status: string;
        payroll_no: string;
        period_year: number;
        period_month: number;
        total_net: string;
        currency_code: string;
        exchange_rate_to_usd: string;
      }>(
        `UPDATE payroll_runs SET status='CONFIRMED', updated_at=now()
         WHERE id=$1 AND company_id=$2 AND status='DRAFT'
         RETURNING id, status, payroll_no, period_year, period_month, total_net, currency_code, exchange_rate_to_usd`,
        [id, companyId],
      );
      if (!row.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'لا يمكن التأكيد', 'INVALID_STATE');
      }
      const r = row.rows[0];
      await assertServerRunConfirmable(client, companyId, id);
      const instAdvRes = await client.query<{ s: string }>(
        // C-106: قسط سلفة التجربة يُخصم من الموظف ولا يدخل في الاستحقاق ولا في تسوية 2990، لأن السلفة سُجلت مصروفاً يوم دفعها.
        `SELECT COALESCE(SUM(ai.amount), 0)::text AS s
           FROM advance_installments ai
           JOIN payroll_employee_advances a ON a.id = ai.advance_id AND a.company_id = ai.company_id AND NOT a.is_trial
          WHERE ai.company_id=$2 AND ai.status='PENDING' AND ai.id IN (
            SELECT i.installment_id FROM payroll_run_line_items i JOIN payroll_run_lines l ON l.id = i.payroll_run_line_id
             WHERE l.payroll_run_id=$1 AND i.installment_id IS NOT NULL)`,
        [id, companyId],
      );
      const runAdvAmt = round2(Number(instAdvRes.rows[0]?.s ?? 0));
      const periodDate = `${r.period_year}-${String(r.period_month).padStart(2, '0')}-01`;
      await postPayrollAccrualToGl(client, {
        companyId,
        payrollRunId: id,
        payrollNo: r.payroll_no,
        exchangeRateToUsd: Number(r.exchange_rate_to_usd) || 1,
        periodDate,
        totalNet: round2(Number(r.total_net) + runAdvAmt),
        currencyCode: r.currency_code,
        userId,
      });
      await insertAuditLog(client, {
        companyId,
        userId,
        action: 'PAYROLL_RUN_CONFIRMED',
        entityType: 'payroll_run',
        entityId: id,
        details: { payrollNo: r.payroll_no, periodMonth: r.period_month, periodYear: r.period_year, totalNet: r.total_net, currencyCode: r.currency_code },
      });
      await client.query('COMMIT');
      return reply.send({
        ok: true,
        data: { id: r.id, status: r.status },
        note: 'تم تأكيد المسير وترحيل قيد الاستحقاق: مصروف رواتب مقابل رواتب مستحقة.',
      });
    } catch (e) {
      await client.query('ROLLBACK');
      const ruled = ruleError(reply, e);
      if (ruled) return ruled;
      throw e;
    } finally {
      client.release();
    }
  });

  app.patch('/runs/:id/mark-paid', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.disburse')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = markPaidBody.safeParse(req.body ?? {});
    if (!parsed.success) {
      return sendError(
        reply,
        400,
        'يجب تحديد صندوق الخزينة (cashboxId) لصرف صافي الرواتب وتسجيل الحركة والقيد.',
        'VALIDATION',
      );
    }

    const paymentDate = (parsed.data.paymentDate?.trim() || todayYmd()).slice(0, 10);
    const cashboxId = parsed.data.cashboxId ?? null;
    const bankCashboxId = parsed.data.bankCashboxId ?? null;

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const head = await client.query<{
        id: string;
        payroll_no: string;
        total_net: string;
        currency_code: string;
        exchange_rate_to_usd: string | null;
        period_year: number;
        period_month: number;
      }>(
        `SELECT id, payroll_no, total_net, currency_code, exchange_rate_to_usd::text, period_year, period_month FROM payroll_runs
         WHERE id=$1 AND company_id=$2 AND status='CONFIRMED' FOR UPDATE`,
        [id, companyId],
      );
      if (!head.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'يجب تأكيد المسير قبل التسجيل كمدفوع', 'INVALID_STATE');
      }
      const r = head.rows[0];
      await assertPeriodPayable(client, companyId, await loadEgyptSettings(client, companyId), r.period_year, r.period_month);
      const statutory = await client.query<{ s: string }>(
        `SELECT COALESCE(SUM(i.amount),0)::text AS s FROM payroll_run_line_items i JOIN payroll_run_lines l ON l.id = i.payroll_run_line_id
          WHERE l.payroll_run_id=$1 AND l.company_id=$2 AND i.kind IN ('SOCIAL_INSURANCE','INCOME_TAX')`, [id, companyId]);
      assertNoStatutory(Number(statutory.rows[0].s));
      const totalNet = Number(r.total_net);
      const isEgyptNativeBranch = Boolean(await nativeLedgerCurrency(client, companyId));
      let legacyAccrualIsUsd = false;
      let payRate: number;
      if (!isEgyptNativeBranch) {
        // C-065: سعر واحد لحركة الصندوق والقيد: المُرسَل، وإلا سعر الفرع.
        payRate = await resolvePaymentRateToUsd(client, companyId, r.currency_code, parsed.data.exchangeRateToUsd);
      } else {
        const accCurRes = await client.query<{ currency_code: string }>(
          `SELECT COALESCE(NULLIF(trim(jl.currency_code), ''), 'USD') AS currency_code
             FROM journal_entries je
             JOIN journal_lines jl ON jl.entry_id = je.id AND jl.company_id = je.company_id
            WHERE je.company_id=$1 AND je.source_type='PAYROLL_ACCRUAL' AND je.source_id=$2
            ORDER BY jl.line_no ASC LIMIT 1`,
          [companyId, id],
        );
        const runCcy = String(r.currency_code || 'USD').trim().toUpperCase();
        legacyAccrualIsUsd = runCcy !== 'USD' && (accCurRes.rows[0]?.currency_code || '').toUpperCase() === 'USD';
        const savedRunRate = Number(r.exchange_rate_to_usd ?? 0);
        payRate = legacyAccrualIsUsd
          ? (parsed.data.exchangeRateToUsd ?? (savedRunRate > 0 && savedRunRate !== 1 ? savedRunRate : await resolvePaymentRateToUsd(client, companyId, r.currency_code)))
          : await resolvePayrollRateIfNeeded(client, companyId, r.currency_code, parsed.data.exchangeRateToUsd);
      }

      // تقسيم الصرف بين النقد والتحويل البنكي من إعداد كل موظف (أو من مبالغ السطر الصريحة).
      const lineRows = await client.query<{ id: string; net_salary: string; cash_amount: string | null; bank_amount: string | null; pay_mode: string | null; split_bank_amount: string | null }>(
        `SELECT l.id, l.net_salary::text AS net_salary, l.cash_amount::text AS cash_amount, l.bank_amount::text AS bank_amount,
                e.pay_mode, e.split_bank_amount::text AS split_bank_amount
           FROM payroll_run_lines l JOIN payroll_employees e ON e.id = l.employee_id AND e.company_id = l.company_id
          WHERE l.payroll_run_id=$1 AND l.company_id=$2`,
        [id, companyId],
      );
      let cashTotal = 0;
      let bankTotal = 0;
      for (const ln of lineRows.rows) {
        const sp = splitPayment(Number(ln.net_salary), { cash: ln.cash_amount == null ? null : Number(ln.cash_amount), bank: ln.bank_amount == null ? null : Number(ln.bank_amount) },
          ((ln.pay_mode as string) || 'CASH') as PayMode, ln.split_bank_amount == null ? null : Number(ln.split_bank_amount));
        cashTotal = round2(cashTotal + sp.cash);
        bankTotal = round2(bankTotal + sp.bank);
        await client.query(`UPDATE payroll_run_lines SET cash_amount=$2, bank_amount=$3 WHERE id=$1`, [ln.id, sp.cash, sp.bank]);
      }
      // فروق التقريب بين مجموع الأسطر وإجمالي المسير تُلحق بالنقد.
      cashTotal = round2(totalNet - bankTotal);
      if (cashTotal > 0 && !cashboxId) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'اختر صندوق الصرف النقدي', 'VALIDATION');
      }
      if (bankTotal > 0) {
        if (!bankCashboxId) {
          await client.query('ROLLBACK');
          return sendError(reply, 400, 'اختر الحساب البنكي لصرف التحويلات', 'VALIDATION');
        }
        const bk = await client.query(`SELECT 1 FROM cashboxes WHERE id=$1 AND company_id=$2 AND account_kind='BANK' AND is_active=true`, [bankCashboxId, companyId]);
        if (!bk.rows.length) {
          await client.query('ROLLBACK');
          return sendError(reply, 400, 'الحساب المختار ليس حساباً بنكياً نشطاً', 'VALIDATION');
        }
      }

      await assertEgyptPayrollCashboxCurrenciesMatch(client, companyId, r.currency_code, [
        cashTotal > 0 ? cashboxId : null,
        bankTotal > 0 ? bankCashboxId : null,
      ]);

      if (cashTotal > 0) {
        await applyPayrollCashOut(client, {
          companyId, payrollRunId: id, payrollNo: r.payroll_no, amount: cashTotal, currencyCode: r.currency_code,
          cashboxId: cashboxId!, userId, exchangeRateToUsd: payRate, forceUsdConversion: legacyAccrualIsUsd,
        });
      }
      if (bankTotal > 0) {
        await applyPayrollCashOut(client, {
          companyId, payrollRunId: id, payrollNo: r.payroll_no, amount: bankTotal, currencyCode: r.currency_code,
          cashboxId: bankCashboxId!, userId, exchangeRateToUsd: payRate, forceUsdConversion: legacyAccrualIsUsd,
        });
      }

      const upd = await client.query(
        `UPDATE payroll_runs SET status='PAID', paid_cashbox_id=$3, paid_at=$4::date, updated_at=now(),
                paid_bank_cashbox_id=$5, paid_cash_amount=$6, paid_bank_amount=$7
         WHERE id=$1 AND company_id=$2 AND status='CONFIRMED'
         RETURNING id, status, payroll_no, total_net, currency_code`,
        [id, companyId, cashboxId, paymentDate, bankTotal > 0 ? bankCashboxId : null, cashTotal, bankTotal],
      );
      if (!upd.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'تعذر تحديث حالة المسير', 'INVALID_STATE');
      }

      const instAdvRes = await client.query<{ s: string }>(
        // C-106: قسط سلفة التجربة يُخصم من الموظف ولا يدخل في الاستحقاق ولا في تسوية 2990، لأن السلفة سُجلت مصروفاً يوم دفعها.
        `SELECT COALESCE(SUM(ai.amount), 0)::text AS s
           FROM advance_installments ai
           JOIN payroll_employee_advances a ON a.id = ai.advance_id AND a.company_id = ai.company_id AND NOT a.is_trial
          WHERE ai.company_id=$2 AND ai.status='PENDING' AND ai.id IN (
            SELECT i.installment_id FROM payroll_run_line_items i JOIN payroll_run_lines l ON l.id = i.payroll_run_line_id
             WHERE l.payroll_run_id=$1 AND i.installment_id IS NOT NULL)`,
        [id, companyId],
      );
      const runAdvAmt = round2(Number(instAdvRes.rows[0]?.s ?? 0));
      await postPayrollPaymentToGl(client, {
        companyId,
        payrollRunId: id,
        payrollNo: r.payroll_no,
        paymentDate,
        totalNet,
        currencyCode: r.currency_code,
        cashboxId: (cashboxId ?? bankCashboxId)!,
        userId,
        exchangeRateToUsd: payRate,
        bank: bankTotal > 0 ? { amount: bankTotal, cashboxId: bankCashboxId! } : null,
        advanceSettlementAmount: runAdvAmt,
      });
      // الأقساط المخصومة بهذا المسير تُعلَّم مدفوعة (ربط واحد لكل قسط فلا يتكرر الخصم).
      await client.query(
        `UPDATE advance_installments SET status='PAID', paid_amount=amount, paid_at=now(), paid_by_user_id=$3
          WHERE company_id=$2 AND status='PENDING' AND id IN (
            SELECT i.installment_id FROM payroll_run_line_items i JOIN payroll_run_lines l ON l.id = i.payroll_run_line_id
             WHERE l.payroll_run_id=$1 AND i.installment_id IS NOT NULL)`,
        [id, companyId, userId],
      );
      await insertAuditLog(client, {
        companyId,
        userId,
        action: 'PAYROLL_RUN_PAID',
        entityType: 'payroll_run',
        entityId: id,
        details: { payrollNo: r.payroll_no, totalNet, currencyCode: r.currency_code, cashboxId, bankCashboxId, cashTotal, bankTotal, paymentDate },
      });
      await client.query('COMMIT');
      return reply.send({
        ok: true,
        data: { id: upd.rows[0].id, status: upd.rows[0].status, paid_cashbox_id: cashboxId, paid_at: paymentDate },
        note:
          'تم خصم الصندوق وترحيل القيد: شطب رواتب مستحقة مقابل نقدية بالصندوق المحدد (مدقق لمحاسب).',
      });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      const ruled = ruleError(reply, e);
      if (ruled) return ruled;
      if ((e as { code?: string }).code === 'NOT_FOUND') {
        return sendError(reply, 400, e instanceof Error ? e.message : ArabicErrors.validation, 'NOT_FOUND');
      }
      throw e;
    } finally {
      client.release();
    }
  });

  app.patch('/runs/:id/cancel', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.approve')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const cur = await client.query<{ status: string; payroll_no: string }>(
        `SELECT status, payroll_no FROM payroll_runs WHERE id=$1 AND company_id=$2 FOR UPDATE`,
        [id, companyId],
      );
      if (!cur.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'مسير غير موجود', 'NOT_FOUND');
      }
      const st = cur.rows[0].status;
      if (st === 'CANCELLED') {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'المسير ملغى مسبقاً', 'INVALID_STATE');
      }
      if (st === 'PAID') {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'لا يمكن إلغاء مسير مُسجَّل كمدفوع', 'INVALID_STATE');
      }
      if (st === 'CONFIRMED') {
        await reversePayrollAccrualGl(client, {
          companyId,
          payrollRunId: id,
          payrollNo: cur.rows[0].payroll_no,
          userId,
        });
      }
      const upd = await client.query(
        `UPDATE payroll_runs SET status='CANCELLED', updated_at=now()
         WHERE id=$1 AND company_id=$2 AND status IN ('DRAFT','CONFIRMED')
         RETURNING id, status`,
        [id, companyId],
      );
      if (!upd.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'لا يمكن الإلغاء', 'INVALID_STATE');
      }
      await client.query(
        `UPDATE payroll_run_line_items
            SET installment_id = NULL
          WHERE company_id=$2
            AND installment_id IS NOT NULL
            AND payroll_run_line_id IN (
              SELECT id FROM payroll_run_lines WHERE payroll_run_id=$1 AND company_id=$2
            )`,
        [id, companyId],
      );
      const reason = String((req.body as { reason?: unknown } | null)?.reason ?? '').trim().slice(0, 500);
      await insertAuditLog(client, { companyId, userId, action: 'PAYROLL_RUN_CANCELLED', entityType: 'payroll_run', entityId: id, details: { payrollNo: cur.rows[0].payroll_no, previousStatus: st, reason: reason || null } });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: upd.rows[0] });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });

  async function handleReversePaidRun(req: any, reply: any) {
    if (!requirePermission(req.user, 'payroll.approve') && !requirePermission(req.user, 'payroll.disburse')) {
      return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    }
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    // C-069: العكس يعيد المال ويلغي المسير، فلا يمر بلا سبب يكتبه من نفّذه.
    const reason = String((req.body as { reason?: unknown } | null)?.reason ?? '').trim().slice(0, 500);
    if (reason.length < 3) return sendError(reply, 400, 'سبب عكس دفعة الراتب إلزامي (3 أحرف على الأقل)', 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const cur = await client.query<{
        id: string; status: string; payroll_no: string; currency_code: string;
        exchange_rate_to_usd: string | null; paid_cashbox_id: string | null;
        paid_bank_cashbox_id: string | null; paid_cash_amount: string | null;
        paid_bank_amount: string | null; total_net: string;
      }>(
        `SELECT id, status, payroll_no, currency_code, exchange_rate_to_usd::text,
                paid_cashbox_id, paid_bank_cashbox_id,
                paid_cash_amount::text, paid_bank_amount::text, total_net::text
           FROM payroll_runs WHERE id=$1 AND company_id=$2 FOR UPDATE`,
        [id, companyId],
      );
      if (!cur.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'مسير غير موجود', 'NOT_FOUND');
      }
      const r = cur.rows[0];
      if (r.status !== 'PAID') {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'يمكن عكس المسيرات المدفوعة فقط', 'INVALID_STATE');
      }
      const rate = r.exchange_rate_to_usd ? Number(r.exchange_rate_to_usd) : undefined;
      const cashAmt = r.paid_cash_amount != null ? Number(r.paid_cash_amount) : Number(r.total_net);
      const bankAmt = r.paid_bank_amount != null ? Number(r.paid_bank_amount) : 0;

      if (r.paid_cashbox_id && cashAmt > 0) {
        await reversePayrollCashOut(client, {
          companyId, payrollRunId: id, payrollNo: r.payroll_no,
          cashboxId: r.paid_cashbox_id, amount: cashAmt, currencyCode: r.currency_code,
          userId, exchangeRateToUsd: rate, reason,
        });
      }
      if (r.paid_bank_cashbox_id && bankAmt > 0) {
        await reversePayrollCashOut(client, {
          companyId, payrollRunId: id, payrollNo: r.payroll_no,
          cashboxId: r.paid_bank_cashbox_id, amount: bankAmt, currencyCode: r.currency_code,
          userId, exchangeRateToUsd: rate, reason,
        });
      }

      await reversePayrollPaymentGl(client, { companyId, payrollRunId: id, payrollNo: r.payroll_no, userId });
      await reversePayrollAccrualGl(client, { companyId, payrollRunId: id, payrollNo: r.payroll_no, userId });

      // استعادة أي أقساط سلف أو سلف فورية مرتبطة بهذا المسير/الدفعة
      await client.query(
        `UPDATE advance_installments SET status='PENDING', paid_amount=0, paid_at=NULL, paid_by_user_id=NULL
          WHERE company_id=$2 AND status='PAID' AND (
            id IN (SELECT i.installment_id FROM payroll_run_line_items i JOIN payroll_run_lines l ON l.id = i.payroll_run_line_id WHERE l.payroll_run_id=$1 AND i.installment_id IS NOT NULL)
            OR id IN (
              SELECT elem::uuid
                FROM payroll_run_lines l, jsonb_array_elements_text(l.settled_installment_ids) AS elem
               WHERE l.payroll_run_id=$1 AND l.company_id=$2
                 AND jsonb_typeof(l.settled_installment_ids)='array'
                 AND elem NOT LIKE 'INSTANT:%'
            )
          )`,
        [id, companyId],
      );
      await client.query(
        `UPDATE payroll_run_line_items
            SET installment_id = NULL
          WHERE company_id=$2
            AND installment_id IS NOT NULL
            AND payroll_run_line_id IN (
              SELECT id FROM payroll_run_lines WHERE payroll_run_id=$1 AND company_id=$2
            )`,
        [id, companyId],
      );
      await client.query(
        `UPDATE payroll_employee_advances SET settled_at=NULL, settled_payroll_run_id=NULL
          WHERE company_id=$2 AND settled_payroll_run_id=$1`,
        [id, companyId],
      );

      await client.query(
        `UPDATE payroll_runs SET status='CANCELLED', reversed_at=now(), reversed_by_user_id=$3, reversal_reason=$4, updated_at=now()
          WHERE id=$1 AND company_id=$2`,
        [id, companyId, userId, reason],
      );
      await insertAuditLog(client, {
        companyId, userId, action: 'PAYROLL_RUN_REVERSED', entityType: 'payroll_run', entityId: id,
        details: { payrollNo: r.payroll_no, cashRefund: cashAmt, bankRefund: bankAmt, reason },
      });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { id, status: 'CANCELLED', reversed: true } });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  }
  app.post('/runs/:id/reverse', { preHandler: authenticateRequest }, handleReversePaidRun);
  app.patch('/runs/:id/reverse', { preHandler: authenticateRequest }, handleReversePaidRun);

  registerEgyptPayrollRoutes(app);

  // ───── المراجعة والإعدادات ─────
  app.post('/runs/:id/review', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.review')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const upd = await getPool().query(
      `UPDATE payroll_runs SET reviewed_by_user_id=$3, reviewed_at=now(), updated_at=now()
        WHERE id=$1 AND company_id=$2 AND status='DRAFT' RETURNING id, reviewed_at`,
      [id, companyId, userId],
    );
    if (!upd.rows.length) return sendError(reply, 400, 'تُراجَع المسيرات المسودة فقط', 'INVALID_STATE');
    await insertAuditLog(getPool(), { companyId, userId, action: 'PAYROLL_RUN_REVIEWED', entityType: 'payroll_run', entityId: id, details: {} });
    return reply.send({ ok: true, data: upd.rows[0] });
  });

  app.get('/hr-settings', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.view')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    return reply.send({ ok: true, data: { requireReview: await isReviewRequired(getPool(), req.user!.companyId) } });
  });

  app.put('/hr-settings', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.approve')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const parsed = z.object({ requireReview: z.boolean() }).safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const { companyId, sub: userId } = req.user!;
    await setReviewRequired(getPool(), companyId, userId, parsed.data.requireReview);
    await insertAuditLog(getPool(), { companyId, userId, action: 'HR_SETTINGS_REVIEW_REQUIRED_CHANGED', entityType: 'hr_settings', entityId: null, details: { requireReview: parsed.data.requireReview } });
    return reply.send({ ok: true, data: { requireReview: parsed.data.requireReview } });
  });

  // ───── كشف الصرف النهائي: النقد والتحويلات بحسب كل موظف وكل بنك ─────
  app.get('/runs/:id/disbursement', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.view')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const run = await getPool().query(`SELECT id, payroll_no, period_month, period_year, status, currency_code, department, total_net, paid_cashbox_id, paid_bank_cashbox_id, paid_cash_amount::text AS paid_cash_amount, paid_bank_amount::text AS paid_bank_amount FROM payroll_runs WHERE id=$1 AND company_id=$2`, [id, companyId]);
    if (!run.rows.length) return sendError(reply, 404, 'مسير الرواتب غير موجود', 'NOT_FOUND');
    const rows = await getPool().query(
      `SELECT l.net_salary::text AS net_salary, l.cash_amount::text AS cash_amount, l.bank_amount::text AS bank_amount,
              e.employee_code, e.full_name, e.national_id, e.pay_mode, e.bank_account_no, e.split_bank_amount::text AS split_bank_amount,
              bk.id AS bank_id, bk.name AS bank_name
         FROM payroll_run_lines l
         JOIN payroll_employees e ON e.id = l.employee_id AND e.company_id = l.company_id
         LEFT JOIN cashboxes bk ON bk.id = e.bank_cashbox_id AND bk.company_id = e.company_id
        WHERE l.payroll_run_id=$1 AND l.company_id=$2 ORDER BY e.employee_code`,
      [id, companyId],
    );
    const runRow = run.rows[0] as any;
    const isPaidCashOnly = runRow.status === 'PAID' && Number(runRow.paid_bank_amount ?? 0) === 0 && !runRow.paid_bank_cashbox_id;
    const isPaidBankOnly = runRow.status === 'PAID' && Number(runRow.paid_cash_amount ?? 0) === 0 && Number(runRow.paid_bank_amount ?? 0) > 0;
    const lines = rows.rows.map((r) => {
      const sp = isPaidCashOnly
        ? { cash: round2(Number(r.net_salary)), bank: 0 }
        : isPaidBankOnly
          ? { cash: 0, bank: round2(Number(r.net_salary)) }
          : splitPayment(Number(r.net_salary), { cash: r.cash_amount == null ? null : Number(r.cash_amount), bank: r.bank_amount == null ? null : Number(r.bank_amount) },
              ((r.pay_mode as string) || 'CASH') as PayMode, r.split_bank_amount == null ? null : Number(r.split_bank_amount));
      return {
        employeeCode: r.employee_code as string, fullName: r.full_name as string, nationalId: (r.national_id as string | null) ?? null,
        net: Number(r.net_salary), cash: sp.cash, bank: sp.bank, bankId: (r.bank_id as string | null) ?? null,
        bankName: (r.bank_name as string | null) ?? null, bankAccountNo: (r.bank_account_no as string | null) ?? null,
        missingBankInfo: sp.bank > 0 && (!r.bank_id || !r.bank_account_no),
      };
    });
    const byBank = new Map<string, { bankName: string; total: number; count: number }>();
    for (const l of lines) {
      if (l.bank <= 0) continue;
      const k = l.bankId ?? 'none';
      const cur = byBank.get(k) ?? { bankName: l.bankName ?? 'بدون بنك محدد', total: 0, count: 0 };
      cur.total = round2(cur.total + l.bank);
      cur.count++;
      byBank.set(k, cur);
    }
    return reply.send({
      ok: true,
      data: {
        run: run.rows[0], lines,
        totals: { net: round2(lines.reduce((n, l) => n + l.net, 0)), cash: round2(lines.reduce((n, l) => n + l.cash, 0)), bank: round2(lines.reduce((n, l) => n + l.bank, 0)) },
        byBank: [...byBank.entries()].map(([bankId, v]) => ({ bankId, ...v })),
        warnings: lines.filter((l) => l.missingBankInfo).map((l) => `${l.fullName}: بيانات البنك/الحساب ناقصة`),
      },
    });
  });

  // أقساط السلف المستحقة لموظف سطر الراتب (حتى شهر المسير) وغير المخصومة في مسير آخر.
  app.get('/runs/:id/lines/:lineId/due-installments', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId } = req.user!;
    const { id, lineId } = req.params as { id: string; lineId: string };
    const rows = await getPool().query(
      `SELECT ai.id, ai.installment_no, ai.due_month, ai.due_year, ai.amount::text AS amount, a.advance_no, a.installment_count
         FROM payroll_run_lines l
         JOIN payroll_runs r ON r.id = l.payroll_run_id AND r.company_id = l.company_id
         JOIN advance_installments ai ON ai.employee_id = l.employee_id AND ai.company_id = l.company_id
         JOIN payroll_employee_advances a ON a.id = ai.advance_id
        WHERE l.id=$1 AND l.payroll_run_id=$2 AND l.company_id=$3 AND ai.status='PENDING' AND a.status='DISBURSED'
          AND (ai.due_year * 100 + ai.due_month) <= (r.period_year * 100 + r.period_month)
          AND NOT EXISTS (SELECT 1 FROM payroll_run_line_items i WHERE i.installment_id = ai.id AND i.payroll_run_line_id <> $1)
        ORDER BY ai.due_year, ai.due_month, ai.installment_no`,
      [lineId, id, companyId],
    );
    return reply.send({ ok: true, data: rows.rows });
  });

  // خصم كل الأقساط المستحقة حتى شهر المسير لكل موظفي المسير دفعة واحدة (مسير مسودة فقط). كل قسط يُربط ببند واحد
  // فلا يتكرر خصمه، ومن عُدّلت بنوده يدوياً تُحفظ بنوده وتُضاف إليها الأقساط الناقصة فقط.
  app.post('/runs/:id/apply-due-installments', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const run = await client.query<{ status: string }>(`SELECT status FROM payroll_runs WHERE id=$1 AND company_id=$2 FOR UPDATE`, [id, companyId]);
      if (!run.rows.length) { await client.query('ROLLBACK'); return sendError(reply, 404, 'مسير الرواتب غير موجود', 'NOT_FOUND'); }
      if (run.rows[0].status !== 'DRAFT') { await client.query('ROLLBACK'); return sendError(reply, 400, 'لا يمكن تعديل بنود الراتب إلا في مسير مسودة', 'INVALID_STATE'); }
      // شهر يحسبه الخادم: الشهري يُعاد بناؤه، وغير الشهري تُضاف أقساطه كما كان.
      const server = await rebuildServerRun(client, companyId, userId, id);
      const lines = await client.query<{ id: string }>(
        `SELECT l.id FROM payroll_run_lines l JOIN payroll_employees e ON e.id = l.employee_id AND e.company_id = l.company_id
          WHERE l.payroll_run_id=$1 AND l.company_id=$2 AND (NOT $3 OR e.salary_period <> 'monthly') ORDER BY l.id`, [id, companyId, server]);
      let linesTouched = 0, installments = 0, total = 0;
      if (server) {
        const s = (await client.query(
          `SELECT count(DISTINCT i.payroll_run_line_id)::int AS lines, count(*)::int AS n, COALESCE(SUM(i.amount),0)::float8 AS total
             FROM payroll_run_line_items i JOIN payroll_run_lines l ON l.id = i.payroll_run_line_id WHERE l.payroll_run_id=$1 AND l.company_id=$2 AND i.kind='ADVANCE_INSTALLMENT' AND i.is_auto`, [id, companyId])).rows[0];
        linesTouched = s.lines; installments = s.n; total = s.total;
      }
      for (const l of lines.rows) {
        const due = await client.query<{ id: string; installment_no: number; amount: string; advance_no: string; installment_count: number }>(
          `SELECT ai.id, ai.installment_no, ai.amount::text AS amount, a.advance_no, a.installment_count
             FROM payroll_run_lines pl
             JOIN payroll_runs r ON r.id = pl.payroll_run_id AND r.company_id = pl.company_id
             JOIN advance_installments ai ON ai.employee_id = pl.employee_id AND ai.company_id = pl.company_id
             JOIN payroll_employee_advances a ON a.id = ai.advance_id
            WHERE pl.id=$1 AND pl.payroll_run_id=$2 AND pl.company_id=$3 AND ai.status='PENDING' AND a.status='DISBURSED'
              AND (ai.due_year * 100 + ai.due_month) <= (r.period_year * 100 + r.period_month)
              AND NOT EXISTS (SELECT 1 FROM payroll_run_line_items i WHERE i.installment_id = ai.id)
            ORDER BY ai.due_year, ai.due_month, ai.installment_no`, [l.id, id, companyId]);
        if (!due.rows.length) continue;
        const existing = await client.query<{ kind: string; amount: string; note: string | null; installment_id: string | null }>(
          `SELECT kind, amount::text AS amount, note, installment_id::text AS installment_id FROM payroll_run_line_items WHERE payroll_run_line_id=$1 AND company_id=$2 ORDER BY created_at`, [l.id, companyId]);
        const items = [
          ...existing.rows.map((r) => ({ kind: r.kind, amount: Number(r.amount), note: r.note ?? undefined, installmentId: r.installment_id ?? undefined })),
          ...due.rows.map((d) => ({ kind: 'ADVANCE_INSTALLMENT', amount: Number(d.amount), note: `قسط ${d.installment_no}/${d.installment_count} — سلفة ${d.advance_no}`, installmentId: d.id })),
        ];
        const lineRow = await client.query<{ base_salary: string; allowances: string; deductions: string }>(`SELECT base_salary, allowances, deductions FROM payroll_run_lines WHERE id=$1 AND payroll_run_id=$2 AND company_id=$3 FOR UPDATE`, [l.id, id, companyId]);
        await replaceLineItems(client, companyId, userId, id, l.id, lineRow, items as never);
        linesTouched += 1; installments += due.rows.length; total += due.rows.reduce((a, d) => a + Number(d.amount), 0);
      }
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { linesTouched, installments, totalAmount: Math.round(total * 100) / 100 } });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      const err = e as { code?: string; message?: string };
      if (err.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      throw e;
    } finally { client.release(); }
  });

  // ───── تسوية أرصدة الإجازات ─────
  app.get('/leave-adjustments', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.view')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const q = req.query as Record<string, string>;
    const rows = await getPool().query(
      `SELECT a.id, a.employee_id, e.employee_code, e.full_name, a.year, a.days::text AS days, a.reason, a.created_at, u.username AS created_by
         FROM leave_balance_adjustments a JOIN payroll_employees e ON e.id = a.employee_id LEFT JOIN users u ON u.id = a.created_by_user_id
        WHERE a.company_id=$1 AND ($2::uuid IS NULL OR a.employee_id=$2) AND ($3::int IS NULL OR a.year=$3) ORDER BY a.created_at DESC LIMIT 300`,
      [req.user!.companyId, z.string().uuid().safeParse(q.employeeId).success ? q.employeeId : null, Number.parseInt(q.year ?? '', 10) || null],
    );
    return reply.send({ ok: true, data: rows.rows });
  });

  app.post('/leave-adjustments', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const parsed = z.object({ employeeId: z.string().uuid(), year: z.coerce.number().int().min(2000).max(2100), days: z.coerce.number().refine((n) => n !== 0, 'عدد الأيام لا يكون صفراً'), reason: z.string().trim().max(500).optional().nullable() }).safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    const { companyId, sub: userId } = req.user!;
    const emp = await getPool().query(`SELECT 1 FROM payroll_employees WHERE id=$1 AND company_id=$2`, [d.employeeId, companyId]);
    if (!emp.rows.length) return sendError(reply, 404, 'الموظف غير موجود', 'NOT_FOUND');
    const ins = await getPool().query(
      `INSERT INTO leave_balance_adjustments (company_id, employee_id, year, days, reason, created_by_user_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [companyId, d.employeeId, d.year, d.days, d.reason || null, userId],
    );
    await insertAuditLog(getPool(), { companyId, userId, action: 'LEAVE_BALANCE_ADJUSTED', entityType: 'payroll_employee', entityId: d.employeeId, details: { year: d.year, days: d.days, reason: d.reason ?? null } });
    return reply.status(201).send({ ok: true, data: ins.rows[0] });
  });

  // ───── تعديل جدول أقساط سلفة: يعيد توزيع الأقساط غير المدفوعة وغير المخصومة بمسير فقط ─────
  app.put('/advances/:id/installments', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!hasAdvancePermission(req.user, 'edit')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id: advanceId } = req.params as { id: string };
    const parsed = z.object({
      installments: z.array(z.object({ month: z.coerce.number().int().min(1).max(12), year: z.coerce.number().int().min(2000).max(2100), amount: z.coerce.number().positive() })).min(1).max(60),
      reason: z.string().trim().max(500).optional().nullable(),
    }).safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || ArabicErrors.validation, 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const adv = await client.query<{ employee_id: string; is_trial: boolean }>(`SELECT employee_id, is_trial FROM payroll_employee_advances WHERE id=$1 AND company_id=$2 FOR UPDATE`, [advanceId, companyId]);
      if (!adv.rows.length) { await client.query('ROLLBACK'); return sendError(reply, 404, 'السلفة غير موجودة', 'NOT_FOUND'); }
      if (adv.rows[0].is_trial) {
        for (const x of parsed.data.installments) {
          if (await trialMonthClosed(client, companyId, x.year, x.month)) { await client.query('ROLLBACK'); return sendError(reply, 400, `الشهر التجريبي ${x.year}-${String(x.month).padStart(2, '0')} مقفل. اختر شهراً بعده`, 'VALIDATION'); }
        }
      }
      const open = await client.query<{ id: string; amount: string; locked: boolean }>(
        `SELECT ai.id, ai.amount::text AS amount,
                EXISTS (SELECT 1 FROM payroll_run_line_items i WHERE i.installment_id = ai.id) AS locked
           FROM advance_installments ai WHERE ai.advance_id=$1 AND ai.company_id=$2 AND ai.status='PENDING' FOR UPDATE`,
        [advanceId, companyId],
      );
      if (open.rows.some((x) => x.locked)) { await client.query('ROLLBACK'); return sendError(reply, 409, 'بعض الأقساط مُدرَجة في مسير؛ أخرجها من المسير أولاً', 'INVALID_STATE'); }
      const remaining = round2(open.rows.reduce((n, x) => n + Number(x.amount), 0));
      const sum = round2(parsed.data.installments.reduce((n, x) => n + x.amount, 0));
      if (Math.abs(remaining - sum) > 0.01) { await client.query('ROLLBACK'); return sendError(reply, 400, `مجموع الأقساط الجديدة (${sum}) يجب أن يساوي المتبقي (${remaining})`, 'VALIDATION'); }
      const maxNo = await client.query<{ n: number }>(`SELECT COALESCE(MAX(installment_no),0)::int AS n FROM advance_installments WHERE advance_id=$1 AND company_id=$2 AND status<>'PENDING'`, [advanceId, companyId]);
      await client.query(`DELETE FROM advance_installments WHERE advance_id=$1 AND company_id=$2 AND status='PENDING'`, [advanceId, companyId]);
      let no = maxNo.rows[0].n;
      for (const x of parsed.data.installments) {
        no++;
        await client.query(`INSERT INTO advance_installments (company_id, advance_id, employee_id, installment_no, due_month, due_year, amount) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [companyId, advanceId, adv.rows[0].employee_id, no, x.month, x.year, x.amount]);
      }
      await insertAuditLog(client, { companyId, userId, action: 'ADVANCE_SCHEDULE_CHANGED', entityType: 'payroll_employee_advance', entityId: advanceId, details: { remaining, installments: parsed.data.installments, reason: parsed.data.reason ?? null } });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { remaining, count: parsed.data.installments.length } });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });
};
