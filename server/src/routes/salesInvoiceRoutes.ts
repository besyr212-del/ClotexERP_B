import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { updateInvoiceLineNotes } from '../services/invoiceLineNotesService.js';
import { createDraftSalesInvoiceForRolls } from '../services/draftSaleFromRollsService.js';
import { getPool } from '../db/pool.js';
import { canPrice, canPriceCuts, canSeeInventoryCost, requireEditOrGrant } from '../middleware/auth.js';
import { keepHiddenLineMoney, listPricingQueueFor, maskMoneyRow, stripCostFields, unpricedInvoiceBody } from '../services/pricingQueueService.js';
import { authenticateRequest } from '../middleware/auth.js';
import { invoiceBodyScopeGuard, invoiceParamScopeGuard } from '../middleware/warehouseScopeGuard.js';
import { sendError } from '../middleware/errorHandler.js';
import { setDocumentDeliveryLocation } from '../services/documentDeliveryLocation.js';
import { applyInvoicePriceEdit, previewInvoicePriceEdit } from '../services/invoicePriceEditService.js';
import { findLastPrices } from '../services/salesLastPriceService.js';
import { applyDraftSalesPricing } from '../services/salesInvoiceDraftPricingService.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import {
  confirmSalesInvoice,
  createSalesInvoice,
  deleteSalesInvoiceDraft,
  getSalesInvoiceById,
  getSalesInvoiceEditEligibility,
  listSalesInvoices,
  cancelSalesInvoiceDraft,
  updateSalesInvoiceDraft,
  updateSalesInvoiceConfirmed,
  voidSalesInvoice,
} from '../services/salesInvoiceService.js';

/** PostgreSQL foreign_key_violation (23503) على yarn_lot_id/fabric_roll_id —
 * يحدث إن أرسلت الواجهة معرّفاً لا ينتمي فعلياً للجدول المتوقَّع (مثال واقعي:
 * مسح باركود توب على سطر "بيع بالوزن" كان يُرسِل معرّف التوب كـ yarnLotId).
 * يُترجَم لرسالة عربية واضحة 400 بدل تسريبه كخطأ خادم 500 خام. */
function foreignKeyViolationMessage(e: unknown): string | null {
  const err = e as { code?: string; constraint?: string };
  if (err?.code !== '23503') return null;
  if (err.constraint?.includes('yarn_lot_id')) {
    return 'دفعة الخيط المرتبطة بهذا السطر غير موجودة بالمخزون — أعد مسح/اختيار الدفعة.';
  }
  if (err.constraint?.includes('fabric_roll_id')) {
    return 'التوب المرتبط بهذا السطر غير موجود بالمخزون — أعد مسح/اختيار التوب.';
  }
  return 'أحد السطور مرتبط بعنصر مخزون غير موجود.';
}

const priceEditBody = z.object({
  lines: z.array(z.object({ lineId: z.string().uuid(), unitPrice: z.coerce.number().min(0) })).max(500),
  dryRun: z.boolean().optional(),
  note: z.string().max(300).optional(),
});
const priceEditError = (reply: any, e: unknown) => {
  const err = e as { code?: string; message?: string };
  if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
  if (err.code === 'INVALID_STATE') return sendError(reply, 400, err.message || '', 'INVALID_STATE');
  if (err.code === 'VALIDATION') return sendError(reply, 400, err.message || '', 'VALIDATION');
  throw e;
};

export const salesInvoiceRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const allowPrice = canPrice(req.user, 'sales.invoices');
    if (!allowPrice && q.workflowState === 'NEEDS_PRICING') {
      const page = q.page ? Math.max(1, parseInt(q.page, 10) || 1) : 1;
      const pageSize = q.pageSize ? Math.min(100, Math.max(1, parseInt(q.pageSize, 10) || 20)) : 20;
      return reply.send({ ok: true, rows: [], total: 0, page, pageSize });
    }
    const pool = getPool();
    const result = await listSalesInvoices(pool, companyId, {
      search: q.search,
      dateFrom: q.dateFrom,
      dateTo: q.dateTo,
      customerId: q.customerId,
      documentStatus: q.documentStatus,
      workflowState: q.workflowState,
      page: q.page ? parseInt(q.page, 10) : undefined,
      pageSize: q.pageSize ? parseInt(q.pageSize, 10) : undefined,
      warehouseScope: req.user!.warehouseIds,
      withPendingCuts: canPriceCuts(req.user),
    });
    const rows = allowPrice ? result.rows : (result.rows as Record<string, unknown>[]).map((r) => maskMoneyRow(r, 'header'));
    const counts = allowPrice ? result.counts : { ...result.counts, needsPricing: 0 };
    return reply.send({ ok: true, ...result, rows, counts });
  });

  // مسودات بحاجة إلى تسعير (لإشعارات المحاسب/المدير): من لا يملك التسعير يرى قائمة فارغة.
  app.get('/pricing-queue', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canPrice(req.user, 'sales.invoices')) return reply.send({ ok: true, data: { total: 0, items: [] } });
    return reply.send({ ok: true, data: await listPricingQueueFor(getPool(), req.user!) });
  });

  app.get('/:id', { preHandler: [authenticateRequest, invoiceParamScopeGuard('sales_invoices')] }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const data = await getSalesInvoiceById(pool, companyId, id);
    if (!data) return sendError(reply, 404, 'فاتورة المبيعات غير موجودة', 'NOT_FOUND');
    if (!canPrice(req.user, 'sales.invoices')) return reply.send({ ok: true, data: { header: maskMoneyRow(data.header, 'header'), lines: data.lines.map((l) => maskMoneyRow(l, 'line')) } });
    // تكلفة البضاعة بنفس قاعدة تكلفة الأتواب: «تسعير البيع» وحده لا يكشفها
    if (!canSeeInventoryCost(req.user)) return reply.send({ ok: true, data: { ...data, lines: data.lines.map(stripCostFields) } });
    return reply.send({ ok: true, data });
  });

  /** عرض التسعير: بنود الفاتورة مع سلسلة التصنيف (خامة ← دسان ← لون) وآخر سعر بيع لنفس العميل والخامة بنفس العملة. */
  app.get('/:id/pricing-view', { preHandler: [authenticateRequest, invoiceParamScopeGuard('sales_invoices')] }, async (req, reply) => {
    const { companyId } = req.user!;
    if (!canPrice(req.user, 'sales.invoices')) return sendError(reply, 403, 'التسعير يتطلب صلاحية التسعير', 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const pool = getPool();
    const h = await pool.query(
      `SELECT si.id, si.invoice_no, si.document_status, si.currency_code, si.customer_id, si.total_amount, si.subtotal, si.discount_total, si.tax_total, si.paid_amount, c.name AS customer_name
         FROM sales_invoices si JOIN customers c ON c.id = si.customer_id AND c.company_id = si.company_id
        WHERE si.id=$1 AND si.company_id=$2`, [id, companyId]);
    if (!h.rows.length) return sendError(reply, 404, 'فاتورة المبيعات غير موجودة', 'NOT_FOUND');
    const inv = h.rows[0];
    const lines = await pool.query(
      `SELECT sil.id, sil.line_no, sil.quantity, sil.unit, sil.unit_price, sil.line_total,
              COALESCE(sil.fabric_item_id, fr.item_id) AS item_id, fi.name AS item_name, fi.internal_code AS item_code, rfc.color_code AS color_code,
              rfc.name_ar AS color_name, fr.barcode, fr.color_id, COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg) AS weight_kg,
              (WITH RECURSIVE up AS (
                 SELECT fc.id, fc.parent_id, fc.name, 0 AS depth FROM fabric_categories fc WHERE fc.id = fi.category_id AND fc.company_id = sil.company_id
                 UNION ALL
                 SELECT p.id, p.parent_id, p.name, up.depth + 1 FROM fabric_categories p JOIN up ON p.id = up.parent_id WHERE up.depth < 6)
               SELECT COALESCE(json_agg(name ORDER BY depth DESC), '[]'::json) FROM up) AS chain,
              (WITH RECURSIVE up2 AS (
                 SELECT fc.id, fc.parent_id, fc.code, 0 AS depth FROM fabric_categories fc WHERE fc.id = fi.category_id AND fc.company_id = sil.company_id
                 UNION ALL
                 SELECT p.id, p.parent_id, p.code, up2.depth + 1 FROM fabric_categories p JOIN up2 ON p.id = up2.parent_id WHERE up2.depth < 6)
               SELECT COALESCE(json_agg(code ORDER BY depth DESC), '[]'::json) FROM up2) AS chain_codes
         FROM sales_invoice_lines sil
         LEFT JOIN fabric_rolls fr ON fr.id = sil.fabric_roll_id AND fr.company_id = sil.company_id
         LEFT JOIN fabric_items fi ON fi.id = COALESCE(sil.fabric_item_id, fr.item_id) AND fi.company_id = sil.company_id
         LEFT JOIN fabric_colors rfc ON rfc.id = fr.color_id
        WHERE sil.invoice_id=$1 AND sil.company_id=$2 ORDER BY sil.line_no`, [id, companyId]);
    const last = await findLastPrices(pool, companyId, inv.customer_id, id, inv.currency_code,
      lines.rows.map((l) => ({ lineId: l.id, itemId: l.item_id ?? null, itemName: l.item_name ?? null, colorId: l.color_id ?? null, unit: String(l.unit) })));
    return reply.send({ ok: true, data: {
      invoiceId: inv.id, invoiceNo: inv.invoice_no, status: inv.document_status, currency: inv.currency_code, customerName: inv.customer_name,
      totalAmount: Number(inv.total_amount), subtotal: Number(inv.subtotal), discountTotal: Number(inv.discount_total), taxTotal: Number(inv.tax_total), paidAmount: Number(inv.paid_amount),
      lines: lines.rows.map((l) => ({
        id: l.id, lineNo: l.line_no, itemId: l.item_id, itemName: l.item_name, chain: l.chain, chainCodes: l.chain_codes, itemCode: l.item_code, colorCode: l.color_code, colorName: l.color_name, barcode: l.barcode,
        quantity: Number(l.quantity), unit: l.unit, weightKg: l.weight_kg == null ? null : Number(l.weight_kg), unitPrice: Number(l.unit_price), lineTotal: Number(l.line_total),
      })),
      lastPriceByLine: last,
    } });
  });

  // بيع جماعي من شاشات الإدخال: مسودة بيع للعميل بالأتواب المحدَّدة، بانتظار التسعير والاعتماد (بلا قيد)
  app.post('/draft-from-rolls', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const b = z.object({
      customerId: z.string().uuid(), notes: z.string().trim().max(500).default('مسودة بيع جماعي من شاشة إدخال'),
      rolls: z.array(z.object({ rollId: z.string().uuid(), unitPrice: z.coerce.number().nonnegative().optional() })).min(1).max(500),
    }).parse(req.body);
    const priced = canPrice(req.user, 'sales.invoices');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const r = await createDraftSalesInvoiceForRolls(client, companyId, userId, { customerId: b.customerId, notes: b.notes, rolls: b.rolls.map((x) => ({ rollId: x.rollId, unitPrice: priced ? x.unitPrice : 0 })) });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: r });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err.code === 'INVALID_STATE') return sendError(reply, 409, err.message || 'حالة غير صالحة', 'INVALID_STATE');
      if (err.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      throw e;
    } finally {
      client.release();
    }
  });

  app.post('/', { preHandler: [authenticateRequest, invoiceBodyScopeGuard] }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    // موظف بلا صلاحية «اعتماد» لا يرحّل مباشرة، وبلا «تسعير» تُحفظ فاتورته مسودة بلا أسعار للمحاسب.
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await createSalesInvoice(client, companyId, userId, canPrice(req.user, 'sales.invoices') ? req.body : unpricedInvoiceBody({ ...(req.body as Record<string, unknown>), confirm: false }));
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: result });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err.code === 'DUPLICATE') return sendError(reply, 409, err.message || 'تعارض', 'DUPLICATE');
      if (err.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err.code === 'INVALID_STOCK') return sendError(reply, 400, err.message || 'مخزون', 'INVALID_STOCK');
      const fkMessage = foreignKeyViolationMessage(e);
      if (fkMessage) return sendError(reply, 400, fkMessage, 'INVALID_STOCK');
      throw e;
    } finally {
      client.release();
    }
  });

  // ملاحظة يدوية لكل سطر (مثل موديل القص): وصفية فقط، مسموحة بعد الاعتماد (عدا الملغاة)
  /** موقع التسليم على الفاتورة (مسودة أو معتمدة): بيانات غير مالية، تُغيَّر قبل التسليم، واللقطة تبقى تاريخية. */
  app.patch('/:id/delivery-location', { preHandler: [authenticateRequest, invoiceParamScopeGuard('sales_invoices')] }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const b = z.object({ locationId: z.string().uuid().nullable() }).safeParse(req.body);
    if (!b.success || !z.string().uuid().safeParse(id).success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const out = await setDocumentDeliveryLocation(client, companyId, 'invoice', id, b.data.locationId);
      await client.query('COMMIT');
      return reply.send({ ok: true, data: out });
    } catch (e: unknown) {
      await client.query('ROLLBACK').catch(() => {});
      const err = e as { code?: string; message?: string };
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err?.code === 'VALIDATION' || err?.code === 'INVALID_STATE') return sendError(reply, 400, err.message || ArabicErrors.validation, err.code);
      throw e;
    } finally { client.release(); }
  });

  app.patch('/:id/line-notes', { preHandler: [authenticateRequest, invoiceParamScopeGuard('sales_invoices')] }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    try {
      return reply.send({ ok: true, data: await updateInvoiceLineNotes(getPool(), companyId, 'sales', id, req.body) });
    } catch (e: unknown) {
      const err = e as { code?: string; message?: string; issues?: unknown };
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err.code === 'INVALID_STATE') return sendError(reply, 409, err.message || 'حالة غير صالحة', 'INVALID_STATE');
      if (err.issues) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
      throw e;
    }
  });

  app.get('/:id/edit-eligibility', { preHandler: [authenticateRequest, invoiceParamScopeGuard('sales_invoices')] }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      const data = await getSalesInvoiceEditEligibility(client, companyId, id);
      return reply.send({ ok: true, data });
    } catch (e: unknown) {
      const err = e as { code?: string; message?: string };
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      throw e;
    } finally {
      client.release();
    }
  });

  /**
   * تعديل أسعار بنود البيع (مؤكدة أو مسودة؛ المستورَدة من البرنامج القديم والحالية): السعر وما يترتب عليه حسابياً فقط —
   * الكمية وحركة المخزون لا تتغير. dryRun=true يعيد المعاينة (إجمالي جديد وفرق الرصيد) بلا أي كتابة. يتطلب صلاحية التسعير.
   */
  app.put('/:id/prices', { preHandler: [authenticateRequest, invoiceParamScopeGuard('sales_invoices')] }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    if (!canPrice(req.user, 'sales.invoices')) return sendError(reply, 403, 'تعديل الأسعار يتطلب صلاحية التسعير', 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const body = priceEditBody.safeParse(req.body);
    if (!body.success) return sendError(reply, 400, 'بيانات التعديل غير صالحة', 'VALIDATION');
    const pool = getPool();
    if (body.data.dryRun) {
      try {
        const { _raw, ...pv } = await previewInvoicePriceEdit(pool, companyId, 'SALES', id, body.data.lines);
        void _raw;
        return reply.send({ ok: true, data: pv });
      } catch (e) { return priceEditError(reply, e); }
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const data = await applyInvoicePriceEdit(client, companyId, userId, 'SALES', id, body.data.lines, body.data.note);
      await client.query('COMMIT');
      return reply.send({ ok: true, data });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      return priceEditError(reply, e);
    } finally {
      client.release();
    }
  });

  // تسعير مسودة بخطوة واحدة: أسعار + حسم + ضريبة + نوع البيع (بلا فتح شاشة التعديل)
  const draftPricingBody = z.object({
    lines: z.array(z.object({ lineId: z.string().uuid(), unitPrice: z.coerce.number().nonnegative() })).max(2000).default([]),
    discount: z.object({ mode: z.enum(['PERCENT', 'FIXED']), value: z.coerce.number().nonnegative() }).optional(),
    tax: z.object({ mode: z.enum(['PERCENT', 'FIXED']), value: z.coerce.number().nonnegative() }).optional(),
    saleType: z.enum(['credit', 'cash']).optional(),
    note: z.string().trim().max(300).optional(),
  });
  app.put('/:id/draft-pricing', { preHandler: [authenticateRequest, invoiceParamScopeGuard('sales_invoices')] }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    if (!canPrice(req.user, 'sales.invoices')) return sendError(reply, 403, 'التسعير يتطلب صلاحية التسعير', 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const body = draftPricingBody.safeParse(req.body);
    if (!body.success) return sendError(reply, 400, 'بيانات التسعير غير صالحة', 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const data = await applyDraftSalesPricing(client, companyId, userId, id, body.data);
      await client.query('COMMIT');
      return reply.send({ ok: true, data });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      return priceEditError(reply, e);
    } finally {
      client.release();
    }
  });

  app.put('/:id/confirmed', { preHandler: [authenticateRequest, invoiceParamScopeGuard('sales_invoices'), invoiceBodyScopeGuard] }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    if (!canPrice(req.user, 'sales.invoices')) return sendError(reply, 403, 'تعديل فاتورة مرحّلة يتطلب صلاحية التسعير', 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await updateSalesInvoiceConfirmed(client, companyId, userId, id, req.body);
      await client.query('COMMIT');
      return reply.send({ ok: true });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err.code === 'INVALID_STATE') return sendError(reply, 400, err.message || '', 'INVALID_STATE');
      if (err.code === 'VALIDATION') return sendError(reply, 400, err.message || '', 'VALIDATION');
      if (err.code === 'INVALID_STOCK') return sendError(reply, 400, err.message || '', 'INVALID_STOCK');
      const fkMessage = foreignKeyViolationMessage(e);
      if (fkMessage) return sendError(reply, 400, fkMessage, 'INVALID_STOCK');
      throw e;
    } finally {
      client.release();
    }
  });

  app.put('/:id', { preHandler: [authenticateRequest, invoiceParamScopeGuard('sales_invoices'), invoiceBodyScopeGuard] }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    if (!(await requireEditOrGrant(req, reply, 'sales.invoices', id))) return reply;
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let body = req.body;
      if (!canPrice(req.user, 'sales.invoices')) {
        // سُعّرت المسودة من المحاسب؟ لا يُسمح لموظف بلا تسعير بتعديلها فتُصفَّر أسعاره.
        const priced = await client.query(`SELECT 1 FROM sales_invoice_lines WHERE invoice_id=$1 AND company_id=$2 AND unit_price > 0 LIMIT 1`, [id, companyId]);
        if (priced.rows.length) {
          await client.query('ROLLBACK');
          return sendError(reply, 403, 'سعّر المحاسب هذه الفاتورة؛ تعديلها من صلاحية التسعير', 'FORBIDDEN');
        }
        const stored = await client.query(`SELECT fabric_roll_id, customer_order_line_id, metadata FROM sales_invoice_lines WHERE invoice_id=$1 AND company_id=$2`, [id, companyId]);
        body = keepHiddenLineMoney(unpricedInvoiceBody(body), stored.rows);
      }
      await updateSalesInvoiceDraft(client, companyId, userId, id, body);
      await client.query('COMMIT');
      return reply.send({ ok: true });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err.code === 'INVALID_STATE') return sendError(reply, 400, err.message || '', 'INVALID_STATE');
      if (err.code === 'DUPLICATE') return sendError(reply, 409, err.message || '', 'DUPLICATE');
      const fkMessage = foreignKeyViolationMessage(e);
      if (fkMessage) return sendError(reply, 400, fkMessage, 'INVALID_STOCK');
      throw e;
    } finally {
      client.release();
    }
  });

  app.delete('/:id', { preHandler: [authenticateRequest, invoiceParamScopeGuard('sales_invoices')] }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await cancelSalesInvoiceDraft(client, companyId, req.user!.sub, id, String((req.query as Record<string, string>).reason ?? ''));
      await client.query('COMMIT');
      return reply.send({ ok: true });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || '', 'NOT_FOUND');
      if (err.code === 'INVALID_STATE') return sendError(reply, 400, err.message || '', 'INVALID_STATE');
      throw e;
    } finally {
      client.release();
    }
  });

  app.post('/:id/confirm', { preHandler: [authenticateRequest, invoiceParamScopeGuard('sales_invoices')] }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const body = (req.body as Record<string, unknown>) || {};
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await confirmSalesInvoice(client, companyId, userId, id, {
        cashboxId: typeof body.cashboxId === 'string' ? body.cashboxId : null,
        partyNameForVoucher: typeof body.partyNameForVoucher === 'string' ? body.partyNameForVoucher : null,
      });
      await client.query('COMMIT');
      return reply.send({ ok: true });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || '', 'NOT_FOUND');
      if (err.code === 'INVALID_STATE') return sendError(reply, 400, err.message || '', 'INVALID_STATE');
      if (err.code === 'VALIDATION') return sendError(reply, 400, err.message || '', 'VALIDATION');
      if (err.code === 'INVALID_STOCK') return sendError(reply, 400, err.message || '', 'INVALID_STOCK');
      const fkMessage = foreignKeyViolationMessage(e);
      if (fkMessage) return sendError(reply, 400, fkMessage, 'INVALID_STOCK');
      throw e;
    } finally {
      client.release();
    }
  });

  app.post('/:id/void', { preHandler: [authenticateRequest, invoiceParamScopeGuard('sales_invoices')] }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await voidSalesInvoice(client, companyId, userId, id);
      await client.query('COMMIT');
      return reply.send({ ok: true });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || '', 'NOT_FOUND');
      if (err.code === 'INVALID_STATE') return sendError(reply, 400, err.message || '', 'INVALID_STATE');
      if (err.code === 'INVALID_STOCK') return sendError(reply, 400, err.message || '', 'INVALID_STOCK');
      throw e;
    } finally {
      client.release();
    }
  });
};
