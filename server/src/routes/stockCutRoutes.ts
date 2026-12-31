import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { getPool } from '../db/pool.js';
import { authenticateRequest, canApprove } from '../middleware/auth.js';
import { sendError, sendKnownRefusal } from '../middleware/errorHandler.js';
import { createStockCut, editStockCut, getStockCut, listStockCuts, voidStockCut } from '../services/stockCutService.js';
import { getAuditTrail } from '../services/auditTrailService.js';
import { recordStickerPrint } from '../services/inspectionService.js';

export function handleStockError(reply: FastifyReply, e: unknown) {
  const err = e as { code?: string; message?: string; issues?: unknown };
  if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
  if (err.code === 'INVALID_STATE' || err.code === 'INVALID_STOCK') return sendError(reply, 409, err.message || 'حالة غير صالحة', err.code);
  if (err.code === 'FORBIDDEN') return sendError(reply, 403, err.message || 'غير مسموح', 'FORBIDDEN');
  if (err.code === 'VALIDATION' || err.issues) return sendError(reply, 400, err.message || 'بيانات غير صالحة', 'VALIDATION');
  if (err.code === '23505') return sendError(reply, 409, 'تعارض مؤقت (باركود/تكرار) — أعد المحاولة', 'DUPLICATE');
  if (sendKnownRefusal(e, reply)) return reply;
  if (err.code === '23514') return sendError(reply, 409, 'العملية مرفوضة بقاعدة المخزون', 'INVALID_STOCK');
  throw e;
}

/** يشغّل عملية ضمن معاملة واحدة ذرّية: أي خطأ = تراجع كامل. */
export async function inTx<T>(fn: (c: import('pg').PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  } finally {
    client.release();
  }
}

export const stockCutRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    return reply.send({ ok: true, data: await listStockCuts(getPool(), companyId, { search: q.search, limit: q.limit ? parseInt(q.limit, 10) : undefined }) });
  });

  app.post('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub } = req.user!;
    try {
      const data = await inTx((c) => createStockCut(c, companyId, sub, req.body, { warehouseScope: req.user!.warehouseIds }));
      return reply.status(data.duplicate ? 200 : 201).send({ ok: true, data });
    } catch (e) { return handleStockError(reply, e); }
  });

  app.get('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    try { return reply.send({ ok: true, data: await getStockCut(getPool(), companyId, (req.params as { id: string }).id) }); } catch (e) { return handleStockError(reply, e); }
  });

  app.patch('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub } = req.user!;
    try {
      return reply.send({ ok: true, data: await inTx((c) => editStockCut(c, companyId, sub, (req.params as { id: string }).id, req.body, { canChangeDate: canApprove(req.user, 'inventory.stock_cut') })) });
    } catch (e) { return handleStockError(reply, e); }
  });

  app.post('/:id/void', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub } = req.user!;
    try {
      await inTx((c) => voidStockCut(c, companyId, sub, (req.params as { id: string }).id, String((req.body as { reason?: string } | null)?.reason ?? '')));
      return reply.send({ ok: true });
    } catch (e) { return handleStockError(reply, e); }
  });

  app.get('/:id/history', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const id = (req.params as { id: string }).id;
    try {
      const doc = await getStockCut(getPool(), companyId, id);
      const trail = await getAuditTrail(getPool(), companyId, [{ type: 'stock_cut', id }]);
      return reply.send({ ok: true, data: [
        { id: 'created', at: new Date(doc.created_at).toISOString(), label: 'إنشاء إرسالية القص المخزني', userName: doc.created_by_name ?? null, reason: doc.reason ?? null, summary: `تاريخ الحركة: ${doc.movement_date}`, changes: [] },
        ...trail.filter((t) => t.action !== 'STOCK_CUT_CREATED').map((t) => ({ id: t.id, at: t.at, label: t.label, userName: t.userName, reason: t.reason, summary: t.summary, changes: t.changes.map((c) => ({ label: c.label, before: c.before, after: c.after })) })),
      ] });
    } catch (e) { return handleStockError(reply, e); }
  });

  // تسجيل طباعة/إعادة طباعة ستيكرات (بالباركودات نفسها دون توليد جديد) لتنبيه «أعد الطباعة» عند تغيّر الطول/الوزن
  app.post('/:id/print', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub } = req.user!;
    const id = (req.params as { id: string }).id;
    try {
      const doc = await getStockCut(getPool(), companyId, id);
      await inTx((c) => recordStickerPrint(c, companyId, sub, doc.lines.map((l: { pieceRollId: string }) => l.pieceRollId), { contextType: 'stock_cut', contextId: id, auditEntityType: 'stock_cut', auditEntityId: id }));
      return reply.send({ ok: true });
    } catch (e) { return handleStockError(reply, e); }
  });
};
