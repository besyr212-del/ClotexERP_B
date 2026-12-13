import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { sendError } from '../middleware/errorHandler.js';
import { createReservationRequest, listReservationRequests, resolveReservationRequest } from '../services/orderReservationRequestService.js';
import { commitOrderImport, previewOrderImport } from '../services/orderImportService.js';
import { linkRaw, rawCandidates, unlinkRaw } from '../services/orderRawLinkService.js';
import { murashAction, murashOrders } from '../services/orderMurashService.js';
import { orderReportSummary } from '../services/orderReportService.js';
import { createShareLink, listShareLinks, revokeShareLink } from '../services/orderShareLinkService.js';
import { orderArrivals } from '../services/orderArrivalService.js';
import { createLineRequest, listLineRequests, setRequestState, REQUEST_KINDS } from '../services/orderRequestService.js';
import { getLineFinishing, getSourcingPlan, setSourcingPlan, SOURCE_METHODS } from '../services/orderSourcingPlanService.js';
import { confirmLineDelivery, voidLineDelivery, lineDeliveries, lineExternalJobs, adjustLineCancelledQty, setCustomerTolerance, closeLineRemainder, listOrderLineTracking, orderLineTrackingLog, updateOrderLineTracking, STAGES, PRIORITIES } from '../services/customerOrderTrackingService.js';

const bool = z.preprocess((v) => v === 'true' || v === '1' || v === true, z.boolean());
const querySchema = z.object({
  q: z.string().max(100).optional(), customerId: z.string().uuid().optional(), stage: z.enum(STAGES).optional(),
  priority: z.enum(PRIORITIES).optional(), followUpUserId: z.string().uuid().optional(),
  overdue: bool.optional(), needsManufacture: bool.optional(), awaitingReservation: bool.optional(), partlyReady: bool.optional(),
  includeClosed: bool.optional(), dueFrom: z.string().date().optional(), dueTo: z.string().date().optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(), offset: z.coerce.number().int().min(0).optional(),
});
const date = z.string().date().nullable();
const updateSchema = z.object({
  stockQty: z.number().nonnegative().optional(), manufactureQty: z.number().nonnegative().optional(),
  stage: z.enum(STAGES).optional(), priority: z.enum(PRIORITIES).optional(),
  agreedDeliveryDate: date.optional(), expectedReadyDate: date.optional(),
  followUpUserId: z.string().uuid().nullable().optional(), note: z.string().max(1000).nullable().optional(),
  reason: z.string().max(500).optional(), tolerancePct: z.number().min(0).max(50).nullable().optional(),
}).strict();

// الصلاحية العامة (customers.view للقراءة / customers.manage للتعديل) تُفرض من خطاف customerOrderRoutes الأب.
export const customerOrderTrackingRoutes: FastifyPluginAsync = async (app) => {
  app.get('/tracking', async (req, reply) => {
    const q = querySchema.safeParse(req.query);
    if (!q.success) return sendError(reply, 400, 'مرشحات غير صالحة', 'VALIDATION');
    const db = await getPool().connect();
    try { return { ok: true, data: await listOrderLineTracking(db, req.user!, q.data) }; } finally { db.release(); }
  });
  // بضاعة متاحة مطابقة لبنود مفتوحة بحاجة لتأمين، مع توزيع مقترح (لا حجز تلقائي)
  app.get('/arrivals', async (req, reply) => {
    const q = z.object({ sinceDays: z.coerce.number().int().min(1).max(90).optional() }).safeParse(req.query);
    if (!q.success) return sendError(reply, 400, 'مرشحات غير صالحة', 'VALIDATION');
    const db = await getPool().connect();
    try { return { ok: true, data: await orderArrivals(db, req.user!.companyId, q.data.sinceDays ?? 7) }; } finally { db.release(); }
  });
  app.get('/tracking/lines/:lineId/log', async (req, reply) => {
    const { lineId } = req.params as { lineId: string };
    if (!z.string().uuid().safeParse(lineId).success) return sendError(reply, 400, 'معرف غير صالح', 'VALIDATION');
    const db = await getPool().connect();
    try { return { ok: true, data: await orderLineTrackingLog(db, req.user!.companyId, lineId) }; } finally { db.release(); }
  });
  app.put('/tracking/lines/:lineId', async (req, reply) => {
    const { lineId } = req.params as { lineId: string };
    if (!z.string().uuid().safeParse(lineId).success) return sendError(reply, 400, 'معرف غير صالح', 'VALIDATION');
    const body = updateSchema.safeParse(req.body ?? {});
    if (!body.success) return sendError(reply, 400, 'بيانات المتابعة غير صالحة', 'VALIDATION');
    const db = await getPool().connect();
    try {
      await db.query('BEGIN');
      const data = await updateOrderLineTracking(db, req.user!, lineId, body.data);
      await db.query('COMMIT');
      return { ok: true, data };
    } catch (e) {
      await db.query('ROLLBACK');
      const err = e as { code?: string; message: string };
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message, 'NOT_FOUND');
      if (err.code === 'CONFLICT') return sendError(reply, 409, err.message, 'CONFLICT');
      if (err.code === 'VALIDATION') return sendError(reply, 400, err.message, 'VALIDATION');
      throw e;
    } finally { db.release(); }
  });
  // خطة تأمين البند (جاهز / خام / تصنيع / شراء خارجي): خطة مستهدفة بلا حجز ولا حركة مخزنية
  app.get('/tracking/lines/:lineId/sourcing', async (req, reply) => {
    const { lineId } = req.params as { lineId: string };
    if (!z.string().uuid().safeParse(lineId).success) return sendError(reply, 400, 'معرف غير صالح', 'VALIDATION');
    const db = await getPool().connect();
    try { return { ok: true, data: await getSourcingPlan(db, req.user!.companyId, lineId) }; }
    catch (e) { const err = e as { code?: string; message: string }; if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message, 'NOT_FOUND'); throw e; }
    finally { db.release(); }
  });
  app.get('/tracking/lines/:lineId/finishing', async (req, reply) => {
    const { lineId } = req.params as { lineId: string };
    if (!z.string().uuid().safeParse(lineId).success) return sendError(reply, 400, 'معرف غير صالح', 'VALIDATION');
    const db = await getPool().connect();
    try { return { ok: true, data: await getLineFinishing(db, req.user!, lineId) }; }
    catch (e) { const err = e as { code?: string; message: string }; if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message, 'NOT_FOUND'); throw e; }
    finally { db.release(); }
  });
  app.put('/tracking/lines/:lineId/sourcing', async (req, reply) => {
    const { lineId } = req.params as { lineId: string };
    const body = z.object({
      items: z.array(z.object({ method: z.enum(SOURCE_METHODS), qty: z.number().positive(), expectedDate: z.string().date().nullable().optional(), supplierId: z.string().uuid().nullable().optional(), arrivalForm: z.enum(['RAW', 'READY']).nullable().optional(), note: z.string().max(500).nullable().optional() }).strict()).max(4),
      reason: z.string().max(500).optional(),
    }).strict().safeParse(req.body ?? {});
    if (!z.string().uuid().safeParse(lineId).success || !body.success) return sendError(reply, 400, 'بيانات خطة التأمين غير صالحة', 'VALIDATION');
    const db = await getPool().connect();
    try {
      await db.query('BEGIN');
      const data = await setSourcingPlan(db, req.user!, lineId, body.data.items, body.data.reason);
      await db.query('COMMIT');
      return { ok: true, data };
    } catch (e) {
      await db.query('ROLLBACK');
      const err = e as { code?: string; message: string };
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message, 'NOT_FOUND');
      if (err.code === 'CONFLICT') return sendError(reply, 409, err.message, 'CONFLICT');
      if (err.code === 'VALIDATION') return sendError(reply, 400, err.message, 'VALIDATION');
      throw e;
    } finally { db.release(); }
  });
  // طلبات التصنيع/التجهيز من البند إلى المكتب الفني (بلا اشتراط بطاقة مواصفات)
  const uuidP = z.string().uuid();
  const reqErr = (reply: Parameters<typeof sendError>[0], e: unknown) => {
    const err = e as { code?: string; message: string };
    const m: Record<string, number> = { NOT_FOUND: 404, CONFLICT: 409, VALIDATION: 400 };
    if (err.code && m[err.code]) return sendError(reply, m[err.code], err.message, err.code);
    throw e;
  };
  app.get('/tracking/lines/:lineId/requests', async (req, reply) => {
    const { lineId } = req.params as { lineId: string };
    if (!uuidP.safeParse(lineId).success) return sendError(reply, 400, 'معرف غير صالح', 'VALIDATION');
    const db = await getPool().connect();
    try { return { ok: true, data: await listLineRequests(db, req.user!.companyId, lineId) }; } finally { db.release(); }
  });
  app.post('/tracking/lines/:lineId/requests', async (req, reply) => {
    const { lineId } = req.params as { lineId: string };
    const b = z.object({ kind: z.enum(REQUEST_KINDS), qtyM: z.number().positive(), note: z.string().max(1000).nullable().optional(), finishingServices: z.array(z.object({ service: z.string().max(120), notes: z.string().max(300).optional() })).max(20).optional() }).strict().safeParse(req.body ?? {});
    if (!uuidP.safeParse(lineId).success || !b.success) return sendError(reply, 400, 'بيانات الطلب غير صالحة', 'VALIDATION');
    const db = await getPool().connect();
    try { await db.query('BEGIN'); const data = await createLineRequest(db, req.user!, lineId, b.data); await db.query('COMMIT'); return { ok: true, data }; }
    catch (e) { await db.query('ROLLBACK'); return reqErr(reply, e); } finally { db.release(); }
  });
  app.post('/tracking/requests/:id/state', async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = z.object({ state: z.enum(['IN_PROGRESS', 'DONE', 'CANCELLED']), reason: z.string().max(500).nullable().optional() }).strict().safeParse(req.body ?? {});
    if (!uuidP.safeParse(id).success || !b.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    const db = await getPool().connect();
    try { await db.query('BEGIN'); const data = await setRequestState(db, req.user!, id, b.data.state, b.data.reason); await db.query('COMMIT'); return { ok: true, data }; }
    catch (e) { await db.query('ROLLBACK'); return reqErr(reply, e); } finally { db.release(); }
  });
  app.post('/tracking/lines/:lineId/close-remainder', async (req, reply) => {
    const { lineId } = req.params as { lineId: string };
    const body = z.object({ reason: z.string().trim().min(3).max(500) }).safeParse(req.body ?? {});
    if (!z.string().uuid().safeParse(lineId).success || !body.success) return sendError(reply, 400, 'السبب إلزامي', 'VALIDATION');
    const db = await getPool().connect();
    try {
      await db.query('BEGIN');
      const data = await closeLineRemainder(db, req.user!, lineId, body.data.reason);
      await db.query('COMMIT');
      return { ok: true, data };
    } catch (e) {
      await db.query('ROLLBACK');
      const err = e as { code?: string; message: string };
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message, 'NOT_FOUND');
      if (err.code === 'CONFLICT') return sendError(reply, 409, err.message, 'CONFLICT');
      if (err.code === 'VALIDATION') return sendError(reply, 400, err.message, 'VALIDATION');
      throw e;
    } finally { db.release(); }
  });
  const guarded = async (reply: import('fastify').FastifyReply, fn: (db: import('pg').PoolClient) => Promise<unknown>, write: boolean) => {
    const db = await getPool().connect();
    try {
      if (write) await db.query('BEGIN');
      const data = await fn(db);
      if (write) await db.query('COMMIT');
      return { ok: true, data };
    } catch (e) {
      if (write) await db.query('ROLLBACK');
      const err = e as { code?: string; message: string };
      const map: Record<string, number> = { NOT_FOUND: 404, CONFLICT: 409, VALIDATION: 400, FORBIDDEN: 403 };
      if (err.code && map[err.code]) return sendError(reply, map[err.code], err.message, err.code);
      throw e;
    } finally { db.release(); }
  };
  // طلبات الحجز: المرش ينشئ، المخزن يرى ويرفض بسبب أو يغلق بعد الحجز الفعلي
  app.get('/reservation-requests', async (req, reply) => {
    const q = z.object({ status: z.enum(['PENDING', 'ALL']).optional() }).safeParse(req.query);
    if (!q.success) return sendError(reply, 400, 'مرشحات غير صالحة', 'VALIDATION');
    return guarded(reply, (db) => listReservationRequests(db, req.user!, q.data.status ?? 'PENDING'), false);
  });
  app.post('/reservation-requests', async (req, reply) => {
    const b = z.object({ lineId: z.string().uuid(), qty: z.number().positive(), note: z.string().max(500).optional() }).safeParse(req.body ?? {});
    if (!b.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    return guarded(reply, (db) => createReservationRequest(db, req.user!, b.data), true);
  });
  app.post('/reservation-requests/:id/close', async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = z.object({ action: z.enum(['REJECT', 'CANCEL', 'DONE']), reason: z.string().max(500).optional() }).safeParse(req.body ?? {});
    if (!b.success || !z.string().uuid().safeParse(id).success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    return guarded(reply, (db) => resolveReservationRequest(db, req.user!, id, b.data.action, b.data.reason), true);
  });
  app.get('/reports/summary', async (req, reply) => guarded(reply, (db) => orderReportSummary(db, req.user!), false));
  app.get('/murash-orders', async (req, reply) => {
    const q = z.object({ state: z.enum(['AWAITING_REVIEW', 'IN_FOLLOWUP', 'ON_HOLD', 'CLOSED_AGREED']).optional() }).safeParse(req.query);
    if (!q.success) return sendError(reply, 400, 'مرشحات غير صالحة', 'VALIDATION');
    return guarded(reply, (db) => murashOrders(db, req.user!, q.data.state), false);
  });
  app.post('/:id/murash', async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = z.object({ action: z.enum(['accept', 'hold', 'resume', 'close_agreed', 'meta']), reason: z.string().max(500).optional(),
      deliveryMode: z.enum(['PARTIAL_OK', 'FULL_ONLY']).optional(), priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']).optional(), tolerancePct: z.number().min(0).max(50).nullable().optional() }).safeParse(req.body ?? {});
    if (!b.success || !z.string().uuid().safeParse(id).success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    return guarded(reply, (db) => murashAction(db, req.user!, id, b.data), true);
  });
  app.get('/tracking/lines/:lineId/raw-candidates', async (req, reply) => {
    const { lineId } = req.params as { lineId: string };
    if (!z.string().uuid().safeParse(lineId).success) return sendError(reply, 400, 'معرف غير صالح', 'VALIDATION');
    return guarded(reply, (db) => rawCandidates(db, req.user!, lineId), false);
  });
  app.post('/tracking/lines/:lineId/raw-links', async (req, reply) => {
    const { lineId } = req.params as { lineId: string };
    const b = z.object({ rollIds: z.array(z.string().uuid()).min(1).max(200), note: z.string().max(300).optional() }).safeParse(req.body ?? {});
    if (!b.success || !z.string().uuid().safeParse(lineId).success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    return guarded(reply, (db) => linkRaw(db, req.user!, lineId, b.data.rollIds, b.data.note), true);
  });
  app.post('/tracking/lines/:lineId/raw-links/remove', async (req, reply) => {
    const { lineId } = req.params as { lineId: string };
    const b = z.object({ rollId: z.string().uuid() }).safeParse(req.body ?? {});
    if (!b.success || !z.string().uuid().safeParse(lineId).success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    return guarded(reply, (db) => unlinkRaw(db, req.user!, lineId, b.data.rollId), true);
  });
  app.post('/tracking/lines/:lineId/cancel-qty', async (req, reply) => {
    const { lineId } = req.params as { lineId: string };
    const b = z.object({ qty: z.number().positive(), reason: z.string().trim().min(3).max(500), restore: z.boolean().optional() }).safeParse(req.body ?? {});
    if (!b.success || !z.string().uuid().safeParse(lineId).success) return sendError(reply, 400, 'الكمية والسبب إلزاميان', 'VALIDATION');
    return guarded(reply, (db) => adjustLineCancelledQty(db, req.user!, lineId, b.data), true);
  });
  app.get('/tracking/lines/:lineId/external-jobs', async (req, reply) => {
    const { lineId } = req.params as { lineId: string };
    if (!z.string().uuid().safeParse(lineId).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    return guarded(reply, (db) => lineExternalJobs(db, req.user!, lineId), false);
  });
  app.get('/tracking/lines/:lineId/deliveries', async (req, reply) => {
    const { lineId } = req.params as { lineId: string };
    if (!z.string().uuid().safeParse(lineId).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    return guarded(reply, (db) => lineDeliveries(db, req.user!, lineId), false);
  });
  app.post('/tracking/lines/:lineId/deliveries', async (req, reply) => {
    const { lineId } = req.params as { lineId: string };
    const b = z.object({ qty: z.number().positive(), date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(), note: z.string().max(500).optional() }).safeParse(req.body ?? {});
    if (!b.success || !z.string().uuid().safeParse(lineId).success) return sendError(reply, 400, 'الكمية إلزامية', 'VALIDATION');
    return guarded(reply, (db) => confirmLineDelivery(db, req.user!, lineId, b.data), true);
  });
  app.post('/tracking/deliveries/:id/void', async (req, reply) => {
    const { id } = req.params as { id: string };
    const b = z.object({ reason: z.string().trim().min(3).max(500) }).safeParse(req.body ?? {});
    if (!b.success || !z.string().uuid().safeParse(id).success) return sendError(reply, 400, 'السبب إلزامي', 'VALIDATION');
    return guarded(reply, (db) => voidLineDelivery(db, req.user!, id, b.data.reason), true);
  });
  app.get('/tracking/orders/:orderId/share-links', async (req, reply) => {
    const { orderId } = req.params as { orderId: string };
    if (!z.string().uuid().safeParse(orderId).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    return guarded(reply, (db) => listShareLinks(db, req.user!, orderId), false);
  });
  app.post('/tracking/orders/:orderId/share-links', async (req, reply) => {
    const { orderId } = req.params as { orderId: string };
    const b = z.object({ days: z.number().int().min(1).max(30).optional(), fields: z.object({ customerName: z.boolean(), orderNo: z.boolean(), items: z.boolean(), quantities: z.boolean(), status: z.boolean(), expectedDate: z.boolean(), prices: z.boolean() }).partial().strict().optional() }).safeParse(req.body ?? {});
    if (!b.success || !z.string().uuid().safeParse(orderId).success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    return guarded(reply, (db) => createShareLink(db, req.user!, orderId, b.data.days ?? 14, b.data.fields), true);
  });
  app.post('/tracking/share-links/:id/revoke', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!z.string().uuid().safeParse(id).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    return guarded(reply, (db) => revokeShareLink(db, req.user!, id), true);
  });
  app.get('/customer-tolerance/:customerId', async (req, reply) => {
    const { customerId } = req.params as { customerId: string };
    if (!z.string().uuid().safeParse(customerId).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    return guarded(reply, async (db) => {
      const r = await db.query('SELECT order_tolerance_pct FROM customers WHERE company_id=$1 AND id=$2', [req.user!.companyId, customerId]);
      return { pct: r.rows[0]?.order_tolerance_pct == null ? null : Number(r.rows[0].order_tolerance_pct) };
    }, false);
  });
  app.post('/customer-tolerance/:customerId', async (req, reply) => {
    const { customerId } = req.params as { customerId: string };
    const b = z.object({ pct: z.number().min(0).max(50).nullable() }).safeParse(req.body ?? {});
    if (!b.success || !z.string().uuid().safeParse(customerId).success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    return guarded(reply, (db) => setCustomerTolerance(db, req.user!, customerId, b.data.pct), true);
  });
  const importRow = z.object({
    externalNo: z.string().max(60).optional(), customer: z.string().max(200), date: z.string().max(10).optional(), material: z.string().max(200).default(''), design: z.string().max(60).optional(),
    colorName: z.string().max(100).optional(), colorCode: z.string().max(40).optional(), qty: z.number(), stage: z.string().max(60).optional(), deliveryDate: z.string().max(10).optional(),
    readyDate: z.string().max(10).optional(), followUp: z.string().max(100).optional(), note: z.string().max(1000).optional(), cartela: z.string().max(60).optional(),
  });
  const importBody = z.object({ rows: z.array(importRow).min(1).max(2000) });
  app.post('/import/preview', async (req, reply) => {
    const b = importBody.safeParse(req.body ?? {});
    if (!b.success) return sendError(reply, 400, 'بيانات الاستيراد غير صالحة', 'VALIDATION');
    return guarded(reply, (db) => previewOrderImport(db, req.user!.companyId, b.data.rows), false);
  });
  app.post('/import/commit', async (req, reply) => {
    const b = importBody.safeParse(req.body ?? {});
    if (!b.success) return sendError(reply, 400, 'بيانات الاستيراد غير صالحة', 'VALIDATION');
    return guarded(reply, (db) => commitOrderImport(db, req.user!, b.data.rows), true);
  });
};
