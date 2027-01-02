import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest, canPrice, userCan } from '../middleware/auth.js';
import { resolveReservationRequest } from '../services/orderReservationRequestService.js';
import { getAvailability } from '../services/inventoryAvailabilityService.js';
import { sendError } from '../middleware/errorHandler.js';
import { withoutMoneyKeys } from '../services/pricingQueueService.js';
import {
  addNote, addRolls, adoptDraftSale, recallToReservation, adoptOrderHolds, getLegacyDetail, assignRollToOrderLine, cancelReservation, requestCancellation, getInvoiceFinance, listNotifications, markNotificationRead, sendBackToWarehouse, sendToAccounting, startProcessing,
  createReservation, extendReservation, getOrderReservationSummary, getReservationDetail, getRollReservationInfo,
  linkOrder, listReservations, removeRolls, reservationCreateSchema, reservationUpdateSchema, RESERVATION_STATUSES, updateReservation,
} from '../services/stockReservationService.js';

/**
 * إدارة حجوزات البضاعة (/api/stock-reservations). الصلاحيات مركزية بوحدة inventory.reservations:
 * GET=عرض، POST=إضافة، PATCH=تعديل (أتواب/أوردر/تمديد/بيانات)، /cancel=حذف/إلغاء. لا أسعار في هذه الاستجابات.
 * كل استعلام مقيَّد بشركة المستخدم (الفرع). تجاوز كمية الأوردر يحتاج صلاحية اعتماد محاسبية أو مدير.
 */
const uuid = z.string().uuid();

function handle(reply: FastifyReply, e: unknown) {
  const err = e as { code?: string; message?: string };
  if (err.code === 'VALIDATION') return sendError(reply, 400, err.message ?? 'بيانات غير صالحة', 'VALIDATION');
  if (err.code === 'OVER_ORDER') return sendError(reply, 409, err.message ?? 'تجاوز كمية الأوردر', 'OVER_ORDER');
  if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message ?? 'غير موجود', 'NOT_FOUND');
  if (err.code === 'INVALID_STATE' || err.code === 'INVALID_STOCK') return sendError(reply, 409, err.message ?? 'حالة غير صالحة', 'INVALID_STATE');
  if (err.code === 'DRAFT_INVOICE_LINKED' || err.code === 'INVOICE_CONFIRMED') return sendError(reply, 409, err.message ?? 'مرتبط بفاتورة', err.code);
  if (err.code === 'CONFLICT') return sendError(reply, 409, err.message ?? 'تعارض', 'CONFLICT');
  if (err.code === 'ACCOUNTING_APPROVAL') return sendError(reply, 403, err.message ?? 'يلزم موافقة المحاسبة', err.code);
  if ((e as { code?: string }).code === '23505') return sendError(reply, 409, 'التوب محجوز لمرجع آخر الآن', 'INVALID_STATE');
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

const csv = (v?: string) => (v ? v.split(',').map((s) => s.trim()).filter(Boolean) : undefined);
const bool = (v?: string) => (v === 'true' ? true : v === 'false' ? false : undefined);

/** سجل الحجز يحفظ إجمالي المسودة والأسعار المقترحة: لا تخرج إلا لمن يسعّر. */
type EventRow = { details?: unknown };
function withoutEventMoney<T extends { events?: EventRow[] }>(detail: T, user: Parameters<typeof canPrice>[0]): T {
  if (!detail.events || canPrice(user, 'inventory.reservations_accounting')) return detail;
  return { ...detail, events: detail.events.map((e) => ({ ...e, details: withoutMoneyKeys(e.details) })) };
}

export const stockReservationRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticateRequest);
  app.addHook('preHandler', async (req, reply) => {
    const p = req.params as { id?: string; orderId?: string } | undefined;
    for (const v of [p?.id, p?.orderId]) if (v && !uuid.safeParse(v).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
  });
  // وضع الدور (غير المخصّص): الحارس المركزي لا يعمل، فنفرض هنا الفصل بين المخزن والمحاسبة.
  // المخصّص: يتولاه الحارس المركزي بوحدتي inventory.reservations / inventory.reservations_accounting.
  app.addHook('preHandler', async (req, reply) => {
    const u = req.user!;
    if (u.customPerms || u.role === 'admin') return;
    const url = req.url.split('?')[0];
    if (url.includes('/accounting/')) {
      if (!['accountant', 'manager'].includes(u.role)) return sendError(reply, 403, 'هذا الإجراء للمحاسبة فقط', 'FORBIDDEN');
      return;
    }
    const write = req.method !== 'GET';
    if (!u.permissions.includes(write ? 'inventory.manage' : 'inventory.view') && !['accountant', 'manager'].includes(u.role)) {
      return sendError(reply, 403, 'ليست لديك صلاحية إدارة الحجوزات', 'FORBIDDEN');
    }
    // المحاسب/المدير في وضع الدور يقرؤون الحجوزات لكن لا يعدّلونها من جانب المخزن إلا بصلاحية المخزون
    if (write && !u.permissions.includes('inventory.manage') && !url.includes('/notifications')) {
      return sendError(reply, 403, 'تعديل الحجوزات لموظفي المخزن', 'FORBIDDEN');
    }
  });
  const canOverride = (req: { user?: Parameters<typeof canPrice>[0] }) => canPrice(req.user, 'inventory.reservations_accounting');

  app.get('/', async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    reply.header('Cache-Control', 'no-store');
    const statuses = csv(q.status)?.filter((s) => (RESERVATION_STATUSES as readonly string[]).includes(s));
    const db = await getPool().connect();
    try {
      return {
        ok: true,
        data: await listReservations(db, companyId, {
          search: q.search, customerId: q.customerId, warehouseId: q.warehouseId, userId: q.userId, statuses, dateFrom: q.dateFrom, dateTo: q.dateTo,
          minAgeDays: q.minAgeDays ? Number(q.minAgeDays) : undefined, overdue: bool(q.overdue) || undefined, orderLinked: bool(q.orderLinked),
          pendingAccounting: bool(q.pendingAccounting) || undefined, materialId: q.materialId, colorId: q.colorId, sort: q.sort === 'asc' ? 'asc' : 'desc',
          ids: csv(q.ids)?.filter((s) => uuid.safeParse(s).success), kind: q.kind,
        }),
      };
    } finally { db.release(); }
  });

  // C-112: المخزن يغلق طلب الحجز بصلاحية الحجوزات نفسها، بلا حاجة لصلاحية الأوردرات. القواعد في الخدمة المشتركة.
  app.post('/order-requests/:id/close', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const b = z.object({ action: z.enum(['REJECT', 'DONE']), reason: z.string().max(500).optional() }).safeParse(req.body ?? {});
    if (!b.success || !uuid.safeParse(id).success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    const db = await getPool().connect();
    try {
      await db.query('BEGIN');
      await resolveReservationRequest(db, req.user!, id, b.data.action, b.data.reason);
      await db.query('COMMIT');
      return { ok: true };
    } catch (e) { await db.query('ROLLBACK'); return handle(reply, e); } finally { db.release(); }
  });

  // أوردرات العميل المفتوحة (بحث برقم الأوردر أو اسم العميل) لربط الحجز
  app.get('/order-search', async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    reply.header('Cache-Control', 'no-store');
    const like = `%${(q.q ?? '').trim().replace(/[%_\\]/g, (m) => '\\' + m)}%`;
    const rows = (await getPool().query(
      `SELECT o.id,o.order_no,o.status,o.order_date,c.id AS customer_id,c.name AS customer_name
         FROM customer_orders o JOIN customers c ON c.id=o.customer_id
        WHERE o.company_id=$1 AND o.status NOT IN ('cancelled','completed','draft') AND ($2::uuid IS NULL OR o.customer_id=$2)
          AND ($3='%%' OR o.order_no ILIKE $3 OR c.name ILIKE $3)
        ORDER BY o.created_at DESC LIMIT 30`, [companyId, q.customerId && uuid.safeParse(q.customerId).success ? q.customerId : null, like])).rows;
    return { ok: true, data: rows.map((r) => ({ id: r.id, orderNo: r.order_no, status: r.status, orderDate: r.order_date, customerId: r.customer_id, customerName: r.customer_name })) };
  });

  app.get('/orders/:orderId/summary', async (req, reply) => {
    const { companyId } = req.user!;
    reply.header('Cache-Control', 'no-store');
    const db = await getPool().connect();
    try { return { ok: true, data: await getOrderReservationSummary(db, companyId, (req.params as { orderId: string }).orderId) }; }
    catch (e) { return handle(reply, e); } finally { db.release(); }
  });

  // من يحجز هذا التوب؟ (للبحث بالباركود/سجل الأتواب)
  app.get('/by-roll/:rollId', async (req, reply) => {
    const { companyId } = req.user!;
    const rollId = (req.params as { rollId: string }).rollId;
    if (!uuid.safeParse(rollId).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    const db = await getPool().connect();
    try { return { ok: true, data: await getRollReservationInfo(db, companyId, rollId) }; } finally { db.release(); }
  });

  // ───────── الإشعارات الداخلية (مخزن ↔ محاسبة) ─────────
  app.get('/notifications', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const db = await getPool().connect();
    try { return { ok: true, data: await listNotifications(db, req.user!.companyId, req.user!.sub, canPrice(req.user, 'inventory.reservations_accounting')) }; } finally { db.release(); }
  });
  app.post('/notifications/:id/resolve', async (req, reply) => {
    const id = (req.params as { id: string }).id;
    const db = await getPool().connect();
    try { await markNotificationRead(db, req.user!.companyId, req.user!.sub, id); return { ok: true }; } finally { db.release(); }
  });

  // ───────── جانب المحاسبة (وحدة inventory.reservations_accounting) ─────────
  app.get('/accounting/queue', async (req, reply) => {
    const { companyId } = req.user!;
    reply.header('Cache-Control', 'no-store');
    const db = await getPool().connect();
    try { return { ok: true, data: await listReservations(db, companyId, { kind: 'RESERVATION', statuses: ['PENDING_PRICING', 'IN_PROCESS'], sort: 'asc' }) }; } finally { db.release(); }
  });
  app.get('/accounting/:id', async (req, reply) => {
    const { companyId } = req.user!;
    reply.header('Cache-Control', 'no-store');
    const db = await getPool().connect();
    try {
      const d = await getReservationDetail(db, companyId, (req.params as { id: string }).id, { events: true });
      return { ok: true, data: { ...withoutEventMoney(d, req.user), finance: canPrice(req.user, 'inventory.reservations_accounting') ? await getInvoiceFinance(db, companyId, d.header.invoiceId) : null } };
    } catch (e) { return handle(reply, e); } finally { db.release(); }
  });
  app.post('/accounting/:id/start', async (req, reply) => {
    const { companyId, sub } = req.user!;
    try { await tx((c) => startProcessing(c, companyId, sub, (req.params as { id: string }).id)); return { ok: true }; } catch (e) { return handle(reply, e); }
  });
  app.post('/accounting/:id/send-back', async (req, reply) => {
    const { companyId, sub } = req.user!;
    const body = z.object({ reason: z.string().trim().min(1).max(500) }).strict().safeParse(req.body);
    if (!body.success) return sendError(reply, 400, 'سبب الإعادة مطلوب', 'VALIDATION');
    try { await tx((c) => sendBackToWarehouse(c, companyId, sub, (req.params as { id: string }).id, body.data.reason)); return { ok: true }; } catch (e) { return handle(reply, e); }
  });
  app.post('/accounting/:id/notes', async (req, reply) => {
    const { companyId, sub } = req.user!;
    const body = z.object({ body: z.string().trim().min(1).max(1000) }).strict().safeParse(req.body);
    if (!body.success) return sendError(reply, 400, 'نص الملاحظة مطلوب', 'VALIDATION');
    try { return { ok: true, data: await tx((c) => addNote(c, companyId, sub, (req.params as { id: string }).id, body.data.body)) }; } catch (e) { return handle(reply, e); }
  });

  // ───────── جانب المخزن ─────────
  app.post('/send/:id', async (req, reply) => {
    const { companyId, sub } = req.user!;
    try { return { ok: true, data: await tx((c) => sendToAccounting(c, companyId, sub, (req.params as { id: string }).id)) }; } catch (e) { return handle(reply, e); }
  });
  // استرجاع للحجز: مباشر قبل بدء المعالجة، وإلا طلب موافقة للمحاسب
  app.post('/:id/recall', async (req, reply) => {
    const { companyId, sub } = req.user!;
    const body = z.object({ reason: z.string().trim().max(500).optional() }).strict().safeParse(req.body ?? {});
    if (!body.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    try { return { ok: true, data: await tx((c) => recallToReservation(c, companyId, sub, (req.params as { id: string }).id, body.data.reason)) }; } catch (e) { return handle(reply, e); }
  });
  app.post('/:id/notes', async (req, reply) => {
    const { companyId, sub } = req.user!;
    const body = z.object({ body: z.string().trim().min(1).max(1000) }).strict().safeParse(req.body);
    if (!body.success) return sendError(reply, 400, 'نص الملاحظة مطلوب', 'VALIDATION');
    try { return { ok: true, data: await tx((c) => addNote(c, companyId, sub, (req.params as { id: string }).id, body.data.body)) }; } catch (e) { return handle(reply, e); }
  });

  app.get('/:id', async (req, reply) => {
    const { companyId } = req.user!;
    reply.header('Cache-Control', 'no-store');
    const db = await getPool().connect();
    try { return { ok: true, data: withoutEventMoney(await getReservationDetail(db, companyId, (req.params as { id: string }).id, { events: userCan(req.user, 'inventory.reservations', 'review') }), req.user) }; }
    catch (e) { return handle(reply, e); } finally { db.release(); }
  });

  app.post('/', async (req, reply) => {
    const { companyId, sub } = req.user!;
    const body = reservationCreateSchema.safeParse(req.body);
    if (!body.success) return sendError(reply, 400, 'بيانات الحجز غير صالحة', 'VALIDATION');
    try {
      const out = await tx((c) => createReservation(c, companyId, sub, { ...body.data, allowOverOrder: body.data.allowOverOrder && canOverride(req) }));
      return reply.code(201).send({ ok: true, data: out });
    } catch (e) { return handle(reply, e); }
  });

  app.patch('/:id', async (req, reply) => {
    const { companyId, sub } = req.user!;
    const body = reservationUpdateSchema.safeParse(req.body);
    if (!body.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    try { await tx((c) => updateReservation(c, companyId, sub, (req.params as { id: string }).id, body.data)); return { ok: true }; }
    catch (e) { return handle(reply, e); }
  });

  // إضافة/إزالة أتواب (صلاحية «تعديل»): الإضافة تحجز فوراً، والإزالة تحرّر المحدد فقط
  app.patch('/rolls/:id', async (req, reply) => {
    const { companyId, sub } = req.user!;
    const body = z.object({ add: z.array(uuid).max(500).default([]), remove: z.array(uuid).max(500).default([]), orderLineId: uuid.nullish(), allowOverOrder: z.boolean().default(false) }).strict().safeParse(req.body);
    if (!body.success || (!body.data.add.length && !body.data.remove.length)) return sendError(reply, 400, 'حدد أتواباً للإضافة أو الإزالة', 'VALIDATION');
    const id = (req.params as { id: string }).id;
    try {
      const out = await tx(async (c) => {
        if (body.data.remove.length) await removeRolls(c, companyId, sub, id, body.data.remove);
        return body.data.add.length ? addRolls(c, companyId, sub, id, body.data.add, { orderLineId: body.data.orderLineId, allowOverOrder: body.data.allowOverOrder && canOverride(req) }) : { overOrder: false };
      });
      return { ok: true, data: out };
    } catch (e) { return handle(reply, e); }
  });

  // ربط/تغيير/فك ارتباط الأوردر (orderId=null يفك)
  app.patch('/order-link/:id', async (req, reply) => {
    const { companyId, sub } = req.user!;
    const body = z.object({ orderId: uuid.nullable(), allowOverOrder: z.boolean().default(false) }).strict().safeParse(req.body);
    if (!body.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    try { return { ok: true, data: await tx((c) => linkOrder(c, companyId, sub, (req.params as { id: string }).id, body.data.orderId, body.data.allowOverOrder && canOverride(req))) }; }
    catch (e) { return handle(reply, e); }
  });

  app.patch('/order-link/:id/roll', async (req, reply) => {
    const { companyId, sub } = req.user!;
    const body = z.object({ rollId: uuid, orderLineId: uuid.nullable() }).strict().safeParse(req.body);
    if (!body.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    try { return { ok: true, data: await tx((c) => assignRollToOrderLine(c, companyId, sub, (req.params as { id: string }).id, body.data.rollId, body.data.orderLineId)) }; }
    catch (e) { return handle(reply, e); }
  });

  // التوفر الموحّد (فعلي/محجوز/متاح) بلا أسعار — مصدر واحد لكل الشاشات
  app.get('/availability', async (req, reply) => {
    const q = req.query as Record<string, string | undefined>;
    for (const k of ['itemId', 'colorId', 'warehouseId'] as const) if (q[k] && !uuid.safeParse(q[k]).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    const groupBy = (['none', 'item', 'item_color', 'item_color_lot'] as const).find((x) => x === q.groupBy) ?? 'none';
    const db = await getPool().connect();
    try {
      reply.header('Cache-Control', 'no-store');
      return { ok: true, data: await getAvailability(db, req.user!.companyId, { itemId: q.itemId, colorId: q.colorId, warehouseId: q.warehouseId, barcode: q.barcode?.trim() || undefined, lot: q.lot?.trim() || undefined, warehouseIds: req.user!.warehouseIds ?? null, groupBy }) };
    } finally { db.release(); }
  });

  app.get('/legacy/:kind/:id', async (req, reply) => {
    const { kind, id } = req.params as { kind: string; id: string };
    if ((kind !== 'DRAFT_SALE' && kind !== 'ORDER') || !uuid.safeParse(id).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    const db = await getPool().connect();
    try { return { ok: true, data: await getLegacyDetail(db, req.user!.companyId, kind, id) }; } catch (e) { return handle(reply, e); } finally { db.release(); }
  });

  // تحويل مسودة بيع حاجزة قديمة إلى حجز مُدار (بلا تغيير رقم الفاتورة ولا نسخها)
  app.post('/adopt/:invoiceId', async (req, reply) => {
    const { companyId, sub } = req.user!;
    const invoiceId = (req.params as { invoiceId: string }).invoiceId;
    if (!uuid.safeParse(invoiceId).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    const body = z.object({ send: z.boolean().optional() }).strict().safeParse(req.body ?? {});
    if (!body.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    try {
      // «حجز وإرسال للمحاسبة»: التحويل والإرسال بعملية واحدة (نفس الحجز ونفس الفاتورة، بلا خطوة ثانية)
      return { ok: true, data: await tx(async (c) => {
        const a = await adoptDraftSale(c, companyId, sub, invoiceId);
        const sentRes = body.data.send ? await sendToAccounting(c, companyId, sub, a.id) : null;
        return { ...a, sent: !!body.data.send, ...(sentRes ? { unlinkedRollBarcodes: sentRes.unlinkedRollBarcodes, warning: sentRes.warning } : {}) };
      }) };
    }
    catch (e) { return handle(reply, e); }
  });

  // تحويل حجوزات سطور أوردر قديمة إلى حجز مُدار (نفس الأتواب والأقفال)
  app.post('/adopt-order/:orderId', async (req, reply) => {
    const { companyId, sub } = req.user!;
    const orderId = (req.params as { orderId: string }).orderId;
    if (!uuid.safeParse(orderId).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    try { return { ok: true, data: await tx((c) => adoptOrderHolds(c, companyId, sub, orderId)) }; }
    catch (e) { return handle(reply, e); }
  });

  app.patch('/extend/:id', async (req, reply) => {
    const { companyId, sub } = req.user!;
    const body = z.object({ expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), reason: z.string().trim().max(300).optional() }).strict().safeParse(req.body);
    if (!body.success) return sendError(reply, 400, 'تاريخ غير صالح', 'VALIDATION');
    try { await tx((c) => extendReservation(c, companyId, sub, (req.params as { id: string }).id, body.data.expiresOn, body.data.reason)); return { ok: true }; }
    catch (e) { return handle(reply, e); }
  });

  // إلغاء الحجز أو حذف المسودة (لا حذف فعلي: يُحفظ السجل) — صلاحية «حذف/إلغاء»
  app.post('/:id/cancel', async (req, reply) => {
    const { companyId, sub } = req.user!;
    const body = z.object({ reason: z.string().trim().min(1).max(300), cancelDraftInvoice: z.boolean().optional() }).strict().safeParse(req.body);
    if (!body.success) return sendError(reply, 400, 'سبب الإلغاء مطلوب', 'VALIDATION');
    try { return { ok: true, data: await tx((c) => cancelReservation(c, companyId, sub, (req.params as { id: string }).id, body.data.reason, { cancelDraftInvoice: body.data.cancelDraftInvoice, canAccount: canOverride(req) })) }; }
    catch (e) { return handle(reply, e); }
  });

  app.post('/:id/cancel-request', async (req, reply) => {
    const { companyId, sub } = req.user!;
    const body = z.object({ reason: z.string().trim().min(1).max(300) }).strict().safeParse(req.body);
    if (!body.success) return sendError(reply, 400, 'سبب الطلب مطلوب', 'VALIDATION');
    try { await tx((c) => requestCancellation(c, companyId, sub, (req.params as { id: string }).id, body.data.reason)); return { ok: true }; }
    catch (e) { return handle(reply, e); }
  });
};
