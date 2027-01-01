import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import {
  approvePartnerTxn, cancelPartnerTxn, createPartnerAccount, createPartnerTxn, getPartnerAccount, getPartnerStatement, getPartnersSummary,
  listPartnerAccounts, listPartnerTxns, partnerCreateSchema, partnerTxnSchema, partnerUpdateSchema, updatePartnerAccount, updatePartnerTxn,
} from '../services/partnerAccountsService.js';

/**
 * الشركاء والتمويل (/api/partner-accounts). الصلاحيات مركزية بوحدة treasury.partners:
 * GET=عرض، POST=إضافة، PATCH=تعديل، /approve=اعتماد، /cancel=إلغاء، /print و/export=طباعة/تصدير.
 * كل استعلام مقيَّد بشركة المستخدم (الفرع) — لا تسرب بين الفروع.
 */
const uuid = z.string().uuid();

function handle(reply: FastifyReply, e: unknown) {
  const err = e as { code?: string; message?: string };
  if (err.code === 'VALIDATION' || err.code === 'GL_UNBALANCED') return sendError(reply, 400, err.message ?? 'بيانات غير صالحة', 'VALIDATION');
  if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message ?? 'غير موجود', 'NOT_FOUND');
  if (err.code === 'DUPLICATE') return sendError(reply, 409, err.message ?? 'مكرر', 'DUPLICATE');
  if (err.code === 'REQUEST_CONFLICT') return sendError(reply, 409, err.message ?? 'تعارض في معرّف الطلب', 'REQUEST_CONFLICT');
  if (err.code === 'INVALID_STATE') return sendError(reply, 409, err.message ?? 'حالة غير صالحة', 'INVALID_STATE');
  throw e;
}

async function tx<T>(fn: (c: import('pg').PoolClient) => Promise<T>): Promise<T> {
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

export const partnerAccountRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticateRequest);
  app.addHook('preHandler', async (req, reply) => {
    const id = (req.params as { id?: string } | undefined)?.id;
    if (id && !uuid.safeParse(id).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
  });

  app.get('/', async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    reply.header('Cache-Control', 'no-store');
    const active = q.active === 'false' || q.active === 'all' ? q.active : 'true';
    return { ok: true, data: await listPartnerAccounts(getPool(), companyId, { kind: q.kind, search: q.search, active }) };
  });

  app.get('/summary', async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    reply.header('Cache-Control', 'no-store');
    return { ok: true, data: await getPartnersSummary(getPool(), companyId, { kind: q.kind }) };
  });

  app.post('/', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const p = partnerCreateSchema.safeParse(req.body);
    if (!p.success) return sendError(reply, 400, p.error.issues[0]?.message ?? 'بيانات غير صالحة', 'VALIDATION');
    try { return reply.status(201).send({ ok: true, data: await tx((c) => createPartnerAccount(c, companyId, userId, p.data)) }); } catch (e) { return handle(reply, e); }
  });

  // ───── حركات بلا خزينة ─────
  app.get('/transactions', async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    reply.header('Cache-Control', 'no-store');
    return { ok: true, data: await listPartnerTxns(getPool(), companyId, { partnerId: q.partnerId, status: q.status, type: q.type, from: q.from, to: q.to }) };
  });

  app.post('/transactions', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const p = partnerTxnSchema.safeParse(req.body);
    if (!p.success) return sendError(reply, 400, p.error.issues[0]?.message ?? 'بيانات غير صالحة', 'VALIDATION');
    try { return reply.status(201).send({ ok: true, data: await tx((c) => createPartnerTxn(c, companyId, userId, p.data)) }); } catch (e) { return handle(reply, e); }
  });

  app.patch('/transactions/:id', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const p = partnerTxnSchema.safeParse(req.body);
    if (!p.success) return sendError(reply, 400, p.error.issues[0]?.message ?? 'بيانات غير صالحة', 'VALIDATION');
    try { return { ok: true, data: await tx((c) => updatePartnerTxn(c, companyId, userId, id, p.data)) }; } catch (e) { return handle(reply, e); }
  });

  app.post('/transactions/:id/approve', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    try { return { ok: true, data: await tx((c) => approvePartnerTxn(c, companyId, userId, id)) }; } catch (e) { return handle(reply, e); }
  });

  app.post('/transactions/:id/cancel', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const b = z.object({ reason: z.string().trim().min(2, 'سبب الإلغاء مطلوب').max(300) }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, b.error.issues[0]?.message ?? 'سبب الإلغاء مطلوب', 'VALIDATION');
    try { return { ok: true, data: await tx((c) => cancelPartnerTxn(c, companyId, userId, id, b.data.reason)) }; } catch (e) { return handle(reply, e); }
  });

  // ───── حساب واحد ─────
  app.get('/:id', async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    reply.header('Cache-Control', 'no-store');
    const row = await getPartnerAccount(getPool(), companyId, id);
    if (!row) return sendError(reply, 404, 'الحساب غير موجود', 'NOT_FOUND');
    return { ok: true, data: row };
  });

  app.patch('/:id', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const p = partnerUpdateSchema.safeParse(req.body);
    if (!p.success) return sendError(reply, 400, p.error.issues[0]?.message ?? 'بيانات غير صالحة', 'VALIDATION');
    try { return { ok: true, data: await tx((c) => updatePartnerAccount(c, companyId, userId, id, p.data)) }; } catch (e) { return handle(reply, e); }
  });

  // كشف الحساب: عرض /statement، وطباعة /statement/print، وتصدير PDF /statement/export — نفس البيانات بصلاحيات مختلفة
  const statement = async (req: import('fastify').FastifyRequest, reply: FastifyReply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const q = req.query as Record<string, string>;
    reply.header('Cache-Control', 'no-store');
    try { return { ok: true, data: await getPartnerStatement(getPool(), companyId, id, { from: q.from, to: q.to, currency: q.currency }) }; } catch (e) { return handle(reply, e); }
  };
  app.get('/:id/statement', statement);
  app.get('/:id/statement/print', statement);
  app.get('/:id/statement/export', statement);
};
