import type { FastifyPluginAsync } from 'fastify';
import {allocateMixedCost} from '../services/mixedExternalCostService.js';
import { authenticateRequest, userCan } from '../middleware/auth.js';
import { sendError, sendKnownRefusal } from '../middleware/errorHandler.js';
import { getPool } from '../db/pool.js';
import { manufacturingOverview, receiveManufacturingBatch, settleManufacturingShortage,
  resolveManufacturingDefect, priceManufacturingServices, closeManufacturingJob,
  replaceManufacturingServices, completeManufacturingInventory, reopenManufacturingInventory } from '../services/externalManufacturingLifecycle.js';

export const externalManufacturingRoutes: FastifyPluginAsync = async app => {
  app.get('/:id/lifecycle', { preHandler: authenticateRequest }, async (req, reply) => {
    try {
      const data = await manufacturingOverview(getPool(), req.user!.companyId, (req.params as { id: string }).id);
      const canPrice = ['admin', 'accountant'].includes(req.user!.role);
      if (!canPrice) { for (const s of data.services) { delete s.unit_price; delete s.currency_code; delete s.approved_quantity; delete s.total_usd; } for(const share of data.costShares)delete share.allocated_usd;data.costAllocationTotalUsd=null; }
      // رقم فاتورة البيع وحالتها لمن يرى فواتير البيع فقط
      if (!userCan(req.user, 'sales.invoices', 'view')) for (const b of data.batches) for (const l of b.lines) { delete l.sale_id; delete l.sale_no; delete l.sale_status; }
      return reply.send({ ok: true, data, canPrice, canManage: canPrice, canReceive: req.user!.role === 'admin' || req.user!.permissions.includes('inventory.manage') });
    } catch (e) { return handle(e, reply, req); }
  });
  const actions = {
    returns: { privileged: false, run: (db, company, user, job, body, role) => receiveManufacturingBatch(db, company, user, job, body, { userRole: role }) },
    services: { privileged: false, run: async (db, company, _user, job, body) => replaceManufacturingServices(db, company, job, body) },
    settlements: { privileged: true, run: settleManufacturingShortage },
    'resolve-defect': { privileged: true, run: resolveManufacturingDefect },
    'service-pricing': { privileged: true, run: priceManufacturingServices },
    'cost-allocation':{privileged:true,run:allocateMixedCost},
    'inventory-complete': { privileged: false, run: async (db, company, user, job) => completeManufacturingInventory(db, company, user, job) },
    'inventory-reopen': { privileged: true, run: async (db, company, user, job) => reopenManufacturingInventory(db, company, user, job) },
    close: { privileged: true, run: async (db, company, _user, job) => closeManufacturingJob(db, company, job) },
  } satisfies Record<string, { privileged: boolean; run: (db: import('pg').PoolClient, company: string, user: string, job: string, body: unknown, role: string) => Promise<unknown> }>;
  for (const [action, spec] of Object.entries(actions)) {
    app.post(`/:id/lifecycle/${action}`, { preHandler: authenticateRequest }, async (req, reply) => {
      const user = req.user!;
      const privileged = ['admin', 'accountant'].includes(user.role);
      if (spec.privileged ? !privileged : user.role !== 'admin' && !user.permissions.includes('inventory.manage')) return sendError(reply, 403, 'ليست لديك صلاحية هذا الإجراء', 'FORBIDDEN');
      const db = await getPool().connect();
      try {
        await db.query('BEGIN');
        const data = await spec.run(db, user.companyId, user.sub, (req.params as { id: string }).id, req.body, user.role);
        await db.query('COMMIT'); return reply.send({ ok: true, data });
      } catch (e) { await db.query('ROLLBACK'); return handle(e, reply, req); }
      finally { db.release(); }
    });
  }
};

function handle(e: unknown, reply: import('fastify').FastifyReply, req: import('fastify').FastifyRequest) {
  const err = e as { code?: string; message?: string; issues?: unknown; overReceipt?: unknown; conflicts?: unknown };
  if (err.issues) return sendError(reply, 400, 'تحقق من الحقول المطلوبة والكميات ودقة الأرقام', 'VALIDATION');
  if (err.code === 'OVER_RECEIPT' || err.code === 'OVER_RECEIPT_MISMATCH') {
    return reply.status(409).send({ ok: false, code: err.code, message: err.message!, overReceipt: err.overReceipt });
  }
  if (err.code === 'FORBIDDEN') {
    return reply.status(403).send({ ok: false, code: 'FORBIDDEN', message: err.message!, ...(err.overReceipt ? { overReceipt: err.overReceipt } : {}) });
  }
  if (err.code === 'BARCODE_CONFLICT') {
    return reply.status(409).send({ ok: false, code: 'BARCODE_CONFLICT', message: err.message!, conflicts: err.conflicts });
  }
  if (['VALIDATION', 'INVALID_STATE', 'INVALID_STOCK', 'DUPLICATE', 'NOT_FOUND'].includes(err.code || '')) return sendError(reply, err.code === 'NOT_FOUND' ? 404 : err.code === 'DUPLICATE' ? 409 : 400, err.message!, err.code);
  if (sendKnownRefusal(e, reply)) return reply;
  if (['23505', '23514', '23503'].includes(err.code || '')) return sendError(reply, 409, 'تعارض في البيانات أو الحجز؛ حدّث المهمة وراجع الكميات قبل إعادة المحاولة', 'CONFLICT');
  req.log.error({ code: err.code || 'UNKNOWN', reason: err.message, requestId: req.id }, 'External manufacturing operation failed');
  return sendError(reply, 500, `تعذر حفظ عملية المصنعية ولم يُحفظ شيء. رقم المتابعة ${req.id}`, 'SERVER');
}
