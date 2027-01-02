import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { todayYmd } from '../utils/businessDate.js';
import { insertAuditLog } from '../services/auditLogService.js';
import { loadEgyptSettings, paydayReminder, savePayday, saveRuleVersion, saveTrialPeriod, setDatedAmount } from '../services/hr/egyptRules.js';
import { recomputeLate } from '../services/hr/shiftRules.js';
import { cancelTrialAdvance, closeTrialMonth, compareTrialMonth, saveTrialNote, trialMonthStatus } from '../services/hr/payrollTrial.js';
import { inTransaction } from './egyptAttendanceRoutes.js';

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const period = { year: z.coerce.number().int().min(2000).max(2100), month: z.coerce.number().int().min(1).max(12) };
type User = { role: string; permissions: string[]; companyId: string };
const can = (u: User | undefined, code: string) => Boolean(u && (u.role === 'admin' || u.permissions.includes(code)));

/** C-101 وC-104 إلى C-106: قواعد رواتب مصر والمبالغ المؤرخة والفترة التجريبية. تُسجَّل داخل /api/payroll. */
export function registerEgyptPayrollRoutes(app: FastifyInstance) {
  const auth = { preHandler: authenticateRequest };

  app.get('/egypt/rules', auth, async (req, reply) => {
    const u = req.user as User;
    if (!can(u, 'payroll.view')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const s = await loadEgyptSettings(getPool(), u.companyId);
    return reply.send({ ok: true, data: { egypt: s != null, versions: s?.versions ?? [], paydayDay: s?.paydayDay ?? null, trialFrom: s?.trialFrom ?? null, trialTo: s?.trialTo ?? null, reminder: paydayReminder(s, todayYmd()) } });
  });

  app.put('/egypt/rules', auth, inTransaction('payroll.approve', z.object({
    effectiveFrom: ymd, lateEnabled: z.boolean(), lateGraceMinutes: z.number().int().min(0).max(120), roundingStep: z.number().positive().max(1000).nullable(),
    advanceCapPercent: z.number().positive().max(100).nullable().optional(), minWageAmount: z.number().positive().nullable().optional(),
    freePermissionMinutes: z.number().int().min(0).max(6000).nullable().optional(),
  }), async (c, d) => {
    // حد السلف والحد الأدنى والإذن المجاني لا تُمسح حين لا يُرسَلان: يبقى الساري قبلهما.
    const prior = (await loadEgyptSettings(c.client, c.companyId))?.versions.filter((v) => v.effectiveFrom <= d.effectiveFrom).at(-1);
    await saveRuleVersion(c.client, c.companyId, c.userId, {
      ...d, advanceCapPercent: d.advanceCapPercent !== undefined ? d.advanceCapPercent : prior?.advanceCapPercent ?? null,
      minWageAmount: d.minWageAmount !== undefined ? d.minWageAmount : prior?.minWageAmount ?? null,
      freePermissionMinutes: d.freePermissionMinutes !== undefined ? d.freePermissionMinutes : prior?.freePermissionMinutes ?? null,
    });
    await insertAuditLog(c.client, { companyId: c.companyId, userId: c.userId, action: 'HR_EGYPT_RULES_SAVED', entityType: 'hr_settings', entityId: null, details: { ...d } });
    return { recomputed: await recomputeLate(c.client, c.companyId, { from: d.effectiveFrom, to: '2100-12-31' }) };
  }));

  app.put('/egypt/payday', auth, inTransaction('payroll.approve', z.object({ day: z.number().int().min(1).max(28).nullable() }), async (c, d) => {
    await savePayday(c.client, c.companyId, c.userId, d.day);
    await insertAuditLog(c.client, { companyId: c.companyId, userId: c.userId, action: 'HR_PAYDAY_SAVED', entityType: 'hr_settings', entityId: null, details: { ...d } });
    return d;
  }));

  app.put('/egypt/trial', auth, inTransaction('payroll.approve', z.object({ from: ymd.nullable(), to: ymd.nullable() }), async (c, d) => {
    await saveTrialPeriod(c.client, c.companyId, c.userId, d.from, d.to);
    await insertAuditLog(c.client, { companyId: c.companyId, userId: c.userId, action: 'HR_TRIAL_PERIOD_SAVED', entityType: 'hr_settings', entityId: null, details: { ...d } });
    return d;
  }));

  app.get('/employees/:id/dated-amounts', auth, async (req, reply) => {
    const u = req.user as User;
    if (!can(u, 'payroll.view')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const r = await getPool().query(
      `SELECT a.kind, a.effective_from::text AS effective_from, a.amount::float8 AS amount, a.notes, a.created_at, us.username AS created_by
         FROM employee_dated_amounts a LEFT JOIN users us ON us.id = a.created_by_user_id
        WHERE a.company_id=$1 AND a.employee_id::text=$2 ORDER BY a.effective_from DESC, a.seq DESC`, [u.companyId, (req.params as { id: string }).id]);
    return reply.send({ ok: true, data: r.rows });
  });

  app.post('/employees/:id/dated-amounts', auth, inTransaction('payroll.manage', z.object({
    kind: z.enum(['DAILY_TRANSPORT', 'SOCIAL_INSURANCE', 'INCOME_TAX']), effectiveFrom: ymd, amount: z.number().min(0).max(9999999), notes: z.string().trim().max(500).nullable().optional(),
  }), async (c, d, req) => {
    const employeeId = z.string().uuid().parse((req.params as { id: string }).id);
    await setDatedAmount(c.client, { ...d, companyId: c.companyId, userId: c.userId, employeeId });
    await insertAuditLog(c.client, { companyId: c.companyId, userId: c.userId, action: 'EMPLOYEE_DATED_AMOUNT_SET', entityType: 'payroll_employee', entityId: employeeId, details: { ...d } });
    return d;
  }));

  app.get('/trial/month', auth, async (req, reply) => {
    const u = req.user as User;
    if (!can(u, 'payroll.view')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const q = z.object(period).safeParse(req.query);
    if (!q.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      return reply.send({ ok: true, data: await trialMonthStatus(getPool(), u.companyId, q.data.year, q.data.month) });
    } catch (e) {
      if ((e as { code?: string }).code === 'VALIDATION') return sendError(reply, 400, (e as Error).message, 'VALIDATION');
      throw e;
    }
  });

  app.post('/trial/close', auth, inTransaction('payroll.approve', z.object({
    ...period, overdueInstallmentIds: z.array(z.string().uuid()).max(2000).default([]), instantAdvanceIds: z.array(z.string().uuid()).max(2000).default([]),
  }), async (c, d) => {
    const r = await closeTrialMonth(c.client, { ...d, companyId: c.companyId, userId: c.userId });
    await insertAuditLog(c.client, { companyId: c.companyId, userId: c.userId, action: 'PAYROLL_TRIAL_MONTH_CLOSED', entityType: 'payroll_trial_closure', entityId: r.id, details: { ...d, ...r } });
    return r;
  }));

  app.post('/trial/compare', auth, inTransaction('payroll.manage', z.object({
    ...period, rows: z.array(z.object({
      employeeCode: z.string().min(1), fullName: z.string(), paymentMethod: z.string().nullable().optional(), finalNet: z.number(),
      comprehensiveWage: z.number().nullable().optional(), rawDetail: z.unknown().optional(),
    })).min(1).max(2000),
  }), (c, d) => compareTrialMonth(c.client, c.companyId, d.year, d.month, d.rows)));

  app.put('/trial/notes', auth, inTransaction('payroll.manage', z.object({
    ...period, employeeId: z.string().uuid(), difference: z.number(), reason: z.string().trim().max(500).nullable(), understood: z.boolean(),
  }), async (c, d) => {
    await saveTrialNote(c.client, { ...d, companyId: c.companyId, userId: c.userId });
    return { saved: true };
  }));

  app.post('/advances/:id/cancel-trial', auth, inTransaction('advances.edit', z.object({}), async (c, _d, req) => {
    const id = z.string().uuid().parse((req.params as { id: string }).id);
    await cancelTrialAdvance(c.client, c.companyId, c.userId, id);
    await insertAuditLog(c.client, { companyId: c.companyId, userId: c.userId, action: 'ADVANCE_CANCELLED', entityType: 'payroll_employee_advance', entityId: id, details: { trial: true } });
    return { id };
  }));
}
