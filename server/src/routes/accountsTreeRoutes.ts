import { getAuditTrail } from '../services/auditTrailService.js';
import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import {
  createAccount, deleteUnusedAccount, getAccountStatement, listAccountTree, listVoucherUsableAccounts, seedOperatingAccounts, setAccountActive, updateAccount,
} from '../services/glAccountManagementService.js';
import { ensureCompanyGlCoa } from '../services/glCoaService.js';

/**
 * إدارة شجرة الحسابات (/api/accounts-tree). الصلاحيات مركزية بالوحدات: finance.accounts (بنية الشجرة)،
 * finance.account_balances (الأرصدة وكشوف الحسابات والطباعة/التصدير)، finance.direct_accounts (الحسابات المباشرة بالسندات).
 * كل استعلام مقيَّد بشركة المستخدم (الفرع).
 */
const uuid = z.string().uuid();
const type = z.enum(['ASSET', 'LIABILITY', 'EQUITY', 'REVENUE', 'EXPENSE']);

export function handleFinanceError(reply: FastifyReply, e: unknown) {
  const x = e as { code?: string; message?: string; existingId?: string };
  if (x.code === 'VALIDATION' || x.code === 'GL_UNBALANCED') return sendError(reply, 400, x.message ?? 'بيانات غير صالحة', 'VALIDATION');
  if (x.code === 'NOT_FOUND') return sendError(reply, 404, x.message ?? 'غير موجود', 'NOT_FOUND');
  if (x.code === 'DUPLICATE') return sendError(reply, 409, x.message ?? 'مكرر', 'DUPLICATE');
  if (x.code === 'INVALID_STATE' || x.code === 'CONFLICT') return sendError(reply, 409, x.message ?? 'حالة غير صالحة', 'INVALID_STATE');
  if (x.code === '23514' || x.code === '23503') return sendError(reply, 400, x.message ?? 'مخالفة قاعدة محاسبية', 'VALIDATION');
  if (x.code === '22P02') return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
  throw e;
}

export async function financeTx<T>(fn: (c: import('pg').PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK');
    throw e;
  } finally {
    client.release();
  }
}

/** وضع الدور (غير المخصَّص): الأدوار المالية فقط. وضع «مخصّص» يُحكم مركزياً بالمصفوفة. */
export const financeRoleGuard = async (req: import('fastify').FastifyRequest, reply: FastifyReply) => {
  const u = req.user;
  if (!u) return sendError(reply, 401, 'غير مصرّح', 'UNAUTHORIZED');
  if (u.customPerms || u.role === 'admin' || u.role === 'accountant' || u.role === 'manager') return;
  return sendError(reply, 403, 'هذه الشاشة للإدارة المالية فقط', 'FORBIDDEN');
};

export const accountsTreeRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticateRequest);
  app.addHook('preHandler', financeRoleGuard);
  app.addHook('preHandler', async (req, reply) => {
    const p = req.params as { id?: string } | undefined;
    if (p?.id && !uuid.safeParse(p.id).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
  });

  // بنية الشجرة بلا أرصدة
  app.get('/structure', async (req, reply) => {
    const { companyId } = req.user!;
    await financeTx((c) => ensureCompanyGlCoa(c, companyId));
    const rows = await listAccountTree(getPool(), companyId);
    return reply.send({ ok: true, data: rows.map(({ byCurrency: _b, ...n }) => n) });
  });

  // الشجرة مع الأرصدة لكل عملة (المجموعات تجمع تابعيها بلا تكرار)
  app.get('/balances/tree', async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    await financeTx((c) => ensureCompanyGlCoa(c, companyId));
    reply.header('Cache-Control', 'no-store');
    return reply.send({ ok: true, data: await listAccountTree(getPool(), companyId, { asOf: q.asOf }) });
  });

  // تقرير مجموعة (مدينون آخرون / دائنون آخرون / أي مجموعة) بأرصدة تابعيها لكل عملة
  app.get('/balances/group/:id', async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const tree = await listAccountTree(getPool(), companyId);
    const root = tree.find((n) => n.id === id);
    if (!root) return sendError(reply, 404, 'الحساب غير موجود', 'NOT_FOUND');
    const out: typeof tree = []; const walk = (pid: string) => { for (const n of tree) if (n.parentId === pid) { out.push(n); walk(n.id); } };
    walk(id);
    return reply.send({ ok: true, data: { group: root, accounts: out.filter((n) => n.isPosting) } });
  });

  const stmt = async (req: import('fastify').FastifyRequest, reply: FastifyReply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const q = req.query as Record<string, string>;
    try {
      const data = await getAccountStatement(getPool(), companyId, id, { dateFrom: q.dateFrom, dateTo: q.dateTo, currency: q.currency, sourceType: q.sourceType, search: q.search });
      reply.header('Cache-Control', 'no-store');
      return reply.send({ ok: true, data });
    } catch (e) { return handleFinanceError(reply, e); }
  };
  app.get('/statement/:id', stmt);
  app.get('/statement/:id/print', stmt);
  app.get('/statement/:id/export', stmt);

  // حسابات مسموح التعامل معها مباشرة بالسندات
  app.get('/usable', async (req, reply) => {
    const { companyId } = req.user!;
    return reply.send({ ok: true, data: await listVoucherUsableAccounts(getPool(), companyId) });
  });

  const createBody = z.object({
    parentId: uuid.nullable().optional(), code: z.string().trim().max(30).optional().nullable(), name: z.string().trim().min(1).max(200), accountType: type.optional(),
    isPosting: z.boolean(), voucherUsable: z.boolean().optional(), description: z.string().max(500).optional().nullable(),
  });
  app.get('/:id/audit', async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    if (!uuid.safeParse(id).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    return reply.send({ ok: true, data: await getAuditTrail(getPool(), companyId, [{ type: 'gl_account', id }]) });
  });

  app.post('/', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const b = createBody.safeParse(req.body);
    if (!b.success) return sendError(reply, 400, 'بيانات الحساب غير صالحة', 'VALIDATION');
    try { return reply.status(201).send({ ok: true, data: { id: await financeTx((c) => createAccount(c, companyId, userId, b.data)) } }); }
    catch (e) { return handleFinanceError(reply, e); }
  });

  app.post('/seed-operating', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    try { return reply.send({ ok: true, data: await financeTx((c) => seedOperatingAccounts(c, companyId, userId)) }); }
    catch (e) { return handleFinanceError(reply, e); }
  });

  const patchBody = z.object({
    name: z.string().trim().min(1).max(200).optional(), code: z.string().trim().min(1).max(30).optional(), description: z.string().max(500).nullable().optional(),
    isPosting: z.boolean().optional(), voucherUsable: z.boolean().optional(), parentId: uuid.nullable().optional(), accountType: type.optional(), reason: z.string().trim().min(3).max(300),
  });
  app.patch('/:id', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const b = patchBody.safeParse(req.body);
    if (!b.success) return sendError(reply, 400, 'بيانات التعديل غير صالحة (سبب التعديل مطلوب)', 'VALIDATION');
    try { await financeTx((c) => updateAccount(c, companyId, userId, id, b.data)); return reply.send({ ok: true }); }
    catch (e) { return handleFinanceError(reply, e); }
  });

  app.patch('/:id/status', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const b = z.object({ active: z.boolean(), reason: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, 'بيانات غير صالحة (السبب مطلوب)', 'VALIDATION');
    try { await financeTx((c) => setAccountActive(c, companyId, userId, id, b.data.active, b.data.reason)); return reply.send({ ok: true }); }
    catch (e) { return handleFinanceError(reply, e); }
  });

  app.delete('/:id', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const b = z.object({ reason: z.string().trim().min(3).max(300) }).safeParse(req.body ?? {});
    if (!b.success) return sendError(reply, 400, 'سبب الحذف مطلوب', 'VALIDATION');
    try { await financeTx((c) => deleteUnusedAccount(c, companyId, userId, id, b.data.reason)); return reply.send({ ok: true }); }
    catch (e) { return handleFinanceError(reply, e); }
  });
};
