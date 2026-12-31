import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest, canApprove, canPrice } from '../middleware/auth.js';
import { insertAuditLog } from '../services/auditLogService.js';
import { findApprovedGrant } from '../services/editRequestService.js';
import { sendError } from '../middleware/errorHandler.js';
import {
  createItemCreationSlip,
  createPurchaseInvoiceFromDispatchSlip,
  getDispatchSlipWithLines,
  getReturnSlipWithLines,
  listDispatchSlips,
  listReturnSlips,
  updateDispatchSlipLinePrices,
  voidIntakeDispatchSlip,
  editIntakeDispatchSlip,
  getSlipHistory,
} from '../services/intakeDispatchSlipService.js';

function handleServiceError(reply: FastifyReply, e: unknown) {
  const err = e as { code?: string; message?: string; issues?: unknown; overReceipt?: unknown };
  if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
  if (err.code === 'INVALID_STATE') return sendError(reply, 400, err.message || 'حالة غير صالحة', 'INVALID_STATE');
  if (err.code === 'VALIDATION') return sendError(reply, 400, err.message || 'بيانات غير صالحة', 'VALIDATION');
  if (err.code === 'OVER_RECEIPT' || err.code === 'OVER_RECEIPT_MISMATCH') {
    return reply.status(409).send({ ok: false, error: err.message || 'تجاوز الكمية المتبقية', code: err.code, ...(err.overReceipt ? { overReceipt: err.overReceipt } : {}) });
  }
  if (err.code === 'FORBIDDEN') {
    return reply.status(403).send({ ok: false, error: err.message || 'غير مصرح', code: 'FORBIDDEN', ...(err.overReceipt ? { overReceipt: err.overReceipt } : {}) });
  }
  if (err.issues) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
  throw e;
}

export const intakeDispatchSlipRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const [rows, returns] = await Promise.all([listDispatchSlips(getPool(), companyId), listReturnSlips(getPool(), companyId)]);
    const all = [...rows, ...returns].sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
    return reply.send({ ok: true, data: all });
  });

  // إنشاء مادة جديدة: بعد إضافة الأتواب تُنشأ إرسالية قابلة للطباعة بها.
  app.post('/item-creation', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const parsed = z.object({ rollIds: z.array(z.string().uuid()).min(1).max(1000), movementDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable() }).safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, 'أتواب غير صالحة', 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const data = await createItemCreationSlip(client, { companyId, userId, rollIds: parsed.data.rollIds, movementDate: parsed.data.movementDate ?? null });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data });
    } catch (e) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err.code === 'VALIDATION') return sendError(reply, 400, err.message || 'غير صالح', 'VALIDATION');
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      throw e;
    } finally {
      client.release();
    }
  });

  app.get('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const result = (await getDispatchSlipWithLines(getPool(), companyId, id))
      ?? (await getReturnSlipWithLines(getPool(), companyId, id, { showPrices: canPrice(req.user, 'sales.returns') }));
    if (!result) return sendError(reply, 404, 'الإرسالية غير موجودة', 'NOT_FOUND');
    // الأسعار والمبالغ لا تُرسَل لمستخدم بلا صلاحية مالية (الواجهة والمعاينة والطباعة وPDF وExcel كلها تقرأ من هذه الاستجابة)
    const mayPrice = canPrice(req.user, 'purchases.invoices') || canPrice(req.user, 'external.prices') || canPrice(req.user, 'sales.returns');
    if (!mayPrice) {
      const data = result as unknown as { lines?: Array<Record<string, unknown>>; suggestedPrices?: unknown; lastPrices?: unknown };
      if (Array.isArray(data.lines)) data.lines = data.lines.map((l) => ({ ...l, unit_price: null, line_total: null, billable_qty: null, price_basis: undefined }));
      delete data.suggestedPrices;
      delete data.lastPrices;
    }
    return reply.send({ ok: true, data: result });
  });

  app.patch('/:id/lines', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    try {
      await updateDispatchSlipLinePrices(getPool(), companyId, id, req.body);
      return reply.send({ ok: true });
    } catch (e: unknown) {
      return handleServiceError(reply, e);
    }
  });

  app.patch('/:id/edit', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub } = req.user!;
    const { id } = req.params as { id: string };
    try {
      // بعد الترحيل/الاعتماد: لمن يملك صلاحية الاعتماد، أو بإذن تعديل معتمد من المسؤول لهذه الإرسالية (يُستهلك بعد نجاح الحفظ)
      const grant = String(req.headers['x-edit-request'] ?? '').trim();
      const hasGrant = grant !== '' && await findApprovedGrant(getPool(), companyId, sub, grant, id);
      const allowPosted = canApprove(req.user, 'inventory.rolls') || hasGrant;
      if (hasGrant) req.editGrantId = grant;
      return reply.send({ ok: true, data: await editIntakeDispatchSlip(getPool(), companyId, sub, id, req.body, { canChangeDate: canApprove(req.user, 'inventory.rolls') || hasGrant, allowPosted, userRole: req.user!.role }) });
    } catch (e: unknown) {
      return handleServiceError(reply, e);
    }
  });

  app.get('/:id/history', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    try {
      const showPrices = canPrice(req.user, 'purchases.invoices') || canPrice(req.user, 'external.prices');
      return reply.send({ ok: true, data: await getSlipHistory(getPool(), companyId, id, { showPrices }) });
    } catch (e: unknown) {
      return handleServiceError(reply, e);
    }
  });

  app.post('/:id/void', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const data = await voidIntakeDispatchSlip(client, companyId, id, {
        userId: req.user!.sub, reason: (req.body as { reason?: unknown } | null)?.reason, warehouseScope: req.user!.warehouseIds,
      });
      await insertAuditLog(client, { companyId, userId: req.user!.sub, action: 'INTAKE_SLIP_VOIDED', entityType: 'intake_slip', entityId: id, details: { ...data } });
      await client.query('COMMIT');
      return reply.send({ ok: true, data });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });

  app.post('/:id/create-purchase-invoice', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const invoice = await createPurchaseInvoiceFromDispatchSlip(client, companyId, userId, id);
      await insertAuditLog(client, { companyId, userId, action: 'INTAKE_SLIP_POSTED_TO_INVOICE', entityType: 'intake_slip', entityId: id, details: { purchaseInvoiceNo: (invoice as { invoiceNo?: string; invoice_no?: string } | null)?.invoiceNo ?? (invoice as { invoice_no?: string } | null)?.invoice_no ?? null } });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: invoice });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });
};
