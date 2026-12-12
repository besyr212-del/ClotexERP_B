import type { FastifyPluginAsync } from 'fastify';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { getEntrySource, getGeneralLedger, getIncomeStatement, getTrialBalanceReport } from '../services/accountingReportsService.js';
import { ensureCompanyGlCoa } from '../services/glCoaService.js';
import { financeRoleGuard, financeTx, handleFinanceError } from './accountsTreeRoutes.js';

/**
 * التقارير المحاسبية (/api/accounting-reports): ميزان المراجعة، قائمة الأرباح والخسائر، دفتر الأستاذ العام.
 * تقرأ دفتر الأستاذ نفسه فقط وبنطاق شركة المستخدم (الفرع)، ولا تجمع العملات.
 */
export const accountingReportsRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticateRequest);
  app.addHook('preHandler', financeRoleGuard);
  const qs = (req: { query: unknown }) => req.query as Record<string, string>;

  app.get('/trial-balance', async (req, reply) => {
    const { companyId } = req.user!; const q = qs(req);
    await financeTx((c) => ensureCompanyGlCoa(c, companyId));
    reply.header('Cache-Control', 'no-store');
    return reply.send({ ok: true, data: await getTrialBalanceReport(companyId, { fromDate: q.fromDate, toDate: q.toDate, currency: q.currency, mode: q.mode === 'tree' ? 'tree' : 'detail' }) });
  });

  app.get('/income-statement', async (req, reply) => {
    const { companyId } = req.user!; const q = qs(req);
    reply.header('Cache-Control', 'no-store');
    return reply.send({ ok: true, data: await getIncomeStatement(companyId, { fromDate: q.fromDate, toDate: q.toDate, currency: q.currency }) });
  });

  app.get('/general-ledger', async (req, reply) => {
    const { companyId } = req.user!; const q = qs(req);
    try {
      reply.header('Cache-Control', 'no-store');
      return reply.send({ ok: true, data: await getGeneralLedger(getPool(), companyId, { fromDate: q.fromDate, toDate: q.toDate, currency: q.currency, search: q.search, accountId: q.accountId || undefined }) });
    } catch (e) { return handleFinanceError(reply, e); }
  });

  app.get('/entry/:entryId', async (req, reply) => {
    const { companyId } = req.user!; const { entryId } = req.params as { entryId: string };
    try {
      const data = await getEntrySource(getPool(), companyId, entryId);
      if (!data) return reply.code(404).send({ ok: false, error: 'القيد غير موجود' });
      reply.header('Cache-Control', 'no-store');
      return reply.send({ ok: true, data });
    } catch (e) { return handleFinanceError(reply, e); }
  });
};
