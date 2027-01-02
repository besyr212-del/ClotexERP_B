import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { purchasedWeightSql } from '../services/rollReceivedQuantity.js';
import { updateInvoiceLineNotes } from '../services/invoiceLineNotesService.js';
import { getPool } from '../db/pool.js';
import { authenticateRequest, canPrice, requireEditOrGrant } from '../middleware/auth.js';
import { invoiceBodyScopeGuard, invoiceParamScopeGuard } from '../middleware/warehouseScopeGuard.js';
import { keepHiddenLineMoney, listPricingQueueFor, maskMoneyRow, unpricedInvoiceBody } from '../services/pricingQueueService.js';
import { sendError } from '../middleware/errorHandler.js';
import { applyInvoicePriceEdit, previewInvoicePriceEdit } from '../services/invoicePriceEditService.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import {
  confirmPurchaseInvoice,
  createPurchaseInvoice,
  cancelPurchaseInvoiceDraft,
  purgeVoidedPurchaseInvoice,
  getPurchaseInvoiceById,
  listPurchaseInvoices,
  updatePurchaseInvoiceDraft,
  updatePurchaseInvoiceConfirmed,
  getPurchaseInvoiceEditEligibility,
  voidPurchaseInvoice,
  repairStalePurchaseInvoiceRolls,
} from '../services/purchaseInvoiceService.js';
import { applyDraftPurchasePricing } from '../services/purchaseInvoiceDraftPricingService.js';
import { findLastPrices } from '../services/salesLastPriceService.js';
import { createCatalogItem, listCatalog, updateCatalogItem } from '../services/purchaseCatalogService.js';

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

export const purchaseInvoiceRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const allowPrice = canPrice(req.user, 'purchases.invoices');
    if (!allowPrice && q.pricingState === 'NEEDS_PRICING') {
      const page = q.page ? Math.max(1, parseInt(q.page, 10) || 1) : 1;
      const pageSize = q.pageSize ? Math.min(100, Math.max(1, parseInt(q.pageSize, 10) || 20)) : 20;
      return reply.send({ ok: true, rows: [], total: 0, page, pageSize, counts: { needsPricing: 0 } });
    }
    const pool = getPool();
    const result = await listPurchaseInvoices(pool, companyId, {
      search: q.search,
      dateFrom: q.dateFrom,
      dateTo: q.dateTo,
      supplierId: q.supplierId,
      documentStatus: q.documentStatus,
      pricingState: q.pricingState,
      warehouseScope: req.user!.warehouseIds,
      page: q.page ? parseInt(q.page, 10) : undefined,
      pageSize: q.pageSize ? parseInt(q.pageSize, 10) : undefined,
    });
    const rows = allowPrice ? result.rows : (result.rows as Record<string, unknown>[]).map((r) => maskMoneyRow(r, 'header'));
    const counts = allowPrice ? result.counts : { needsPricing: 0 };
    return reply.send({ ok: true, ...result, rows, counts });
  });

  // القائمة المرجعية لبنود المشتريات (بلا أي بيانات مالية)
  const catalogErr = (reply: Parameters<typeof sendError>[0], e: unknown) => {
    const err = e as { code?: string; message?: string };
    if (err.code === 'DUPLICATE') return sendError(reply, 409, err.message || 'مكرر', 'DUPLICATE');
    if (err.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
    if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
    throw e;
  };
  app.get('/catalog', { preHandler: authenticateRequest }, async (req) => {
    const q = req.query as Record<string, string>;
    return { ok: true, data: await listCatalog(getPool(), req.user!.companyId, { kind: ['FABRIC', 'YARN', 'OTHER'].includes(q.kind) ? q.kind : undefined, search: q.search, includeInactive: q.all === '1' }) };
  });
  app.post('/catalog', { preHandler: authenticateRequest }, async (req, reply) => {
    try { return reply.status(201).send({ ok: true, data: await createCatalogItem(getPool(), req.user!.companyId, req.user!.sub, req.body) }); } catch (e) { return catalogErr(reply, e); }
  });
  app.patch('/catalog/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    try { return { ok: true, data: await updateCatalogItem(getPool(), req.user!.companyId, (req.params as { id: string }).id, req.body) }; } catch (e) { return catalogErr(reply, e); }
  });

  // مسودات شراء بحاجة إلى تسعير (إشعارات المحاسب/المدير).
  app.get('/pricing-queue', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canPrice(req.user, 'purchases.invoices')) return reply.send({ ok: true, data: { total: 0, items: [] } });
    return reply.send({ ok: true, data: await listPricingQueueFor(getPool(), req.user!) });
  });

  app.post('/repair-stale-rolls', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const body = (req.body as Record<string, unknown>) || {};
    const invoiceNos = Array.isArray(body.invoiceNos)
      ? body.invoiceNos.filter((v): v is string => typeof v === 'string')
      : undefined;
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await repairStalePurchaseInvoiceRolls(client, companyId, userId, { invoiceNos });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: result });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });

  app.get('/:id', { preHandler: [authenticateRequest, invoiceParamScopeGuard('purchase_invoices')] }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const data = await getPurchaseInvoiceById(pool, companyId, id);
    if (!data) return sendError(reply, 404, 'فاتورة الشراء غير موجودة', 'NOT_FOUND');
    if (!canPrice(req.user, 'purchases.invoices')) return reply.send({ ok: true, data: { header: maskMoneyRow(data.header, 'header'), lines: data.lines.map((l) => maskMoneyRow(l, 'line')) } });
    return reply.send({ ok: true, data });
  });

  app.post('/', { preHandler: [authenticateRequest, invoiceBodyScopeGuard] }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // موظف بلا صلاحية تسعير: تُحفظ مسودة بلا أسعار يسعّرها المحاسب/المدير لاحقاً.
      const body = canPrice(req.user, 'purchases.invoices') ? req.body : unpricedInvoiceBody({ ...(req.body as Record<string, unknown>), confirm: false });
      const result = await createPurchaseInvoice(client, companyId, userId, body);
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: result });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err.code === 'DUPLICATE') return sendError(reply, 409, err.message || 'تعارض', 'DUPLICATE');
      if (err.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err.code === 'INVALID_STOCK') return sendError(reply, 400, err.message || 'مخزون', 'INVALID_STOCK');
      throw e;
    } finally {
      client.release();
    }
  });

  // ملاحظة يدوية لكل سطر (مثل موديل القص): وصفية فقط، مسموحة بعد الاعتماد (عدا الملغاة)
  app.patch('/:id/line-notes', { preHandler: [authenticateRequest, invoiceParamScopeGuard('purchase_invoices')] }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    try {
      return reply.send({ ok: true, data: await updateInvoiceLineNotes(getPool(), companyId, 'purchase', id, req.body) });
    } catch (e: unknown) {
      const err = e as { code?: string; message?: string; issues?: unknown };
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err.code === 'INVALID_STATE') return sendError(reply, 409, err.message || 'حالة غير صالحة', 'INVALID_STATE');
      if (err.issues) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
      throw e;
    }
  });

  app.get('/:id/edit-eligibility', { preHandler: [authenticateRequest, invoiceParamScopeGuard('purchase_invoices')] }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      const data = await getPurchaseInvoiceEditEligibility(client, companyId, id);
      return reply.send({ ok: true, data });
    } finally {
      client.release();
    }
  });

  /**
   * تعديل أسعار بنود الشراء (مؤكدة أو مسودة؛ المستورَدة من البرنامج القديم والحالية): السعر وما يترتب عليه حسابياً فقط —
   * الكمية وحركة المخزون لا تتغير. dryRun=true يعيد المعاينة (إجمالي جديد وفرق الرصيد) بلا أي كتابة. يتطلب صلاحية التسعير.
   */
  // التسعير السريع لمسودة الشراء (نفس تجربة المبيعات): تجميع حسب الخامة/الدسان/اللون + آخر سعر شراء لنفس المورد
  app.get('/:id/pricing-view', { preHandler: [authenticateRequest, invoiceParamScopeGuard('purchase_invoices')] }, async (req, reply) => {
    const { companyId } = req.user!;
    if (!canPrice(req.user, 'purchases.invoices')) return sendError(reply, 403, 'التسعير يتطلب صلاحية التسعير', 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const pool = getPool();
    const h = await pool.query(
      `SELECT pi.id, pi.invoice_no, pi.document_status, pi.currency_code, pi.supplier_id, pi.total_amount, pi.subtotal, pi.discount_total, pi.tax_total, pi.paid_amount, s.name AS supplier_name
         FROM purchase_invoices pi JOIN suppliers s ON s.id = pi.supplier_id AND s.company_id = pi.company_id
        WHERE pi.id=$1 AND pi.company_id=$2`, [id, companyId]);
    if (!h.rows.length) return sendError(reply, 404, 'فاتورة الشراء غير موجودة', 'NOT_FOUND');
    const inv = h.rows[0];
    const lines = await pool.query(
      `SELECT pil.id, pil.line_no, pil.quantity, pil.unit, pil.unit_cost, pil.line_total, pil.description,
              COALESCE(pil.fabric_item_id, fr.item_id) AS item_id, fi.name AS item_name, fi.internal_code AS item_code, rfc.color_code AS color_code,
              rfc.name_ar AS color_name, fr.barcode, fr.color_id, ${purchasedWeightSql('fr')} AS weight_kg,
              (WITH RECURSIVE up AS (
                 SELECT fc.id, fc.parent_id, fc.name, 0 AS depth FROM fabric_categories fc WHERE fc.id = fi.category_id AND fc.company_id = pil.company_id
                 UNION ALL
                 SELECT p.id, p.parent_id, p.name, up.depth + 1 FROM fabric_categories p JOIN up ON p.id = up.parent_id WHERE up.depth < 6)
               SELECT COALESCE(json_agg(name ORDER BY depth DESC), '[]'::json) FROM up) AS chain,
              (WITH RECURSIVE up2 AS (
                 SELECT fc.id, fc.parent_id, fc.code, 0 AS depth FROM fabric_categories fc WHERE fc.id = fi.category_id AND fc.company_id = pil.company_id
                 UNION ALL
                 SELECT p.id, p.parent_id, p.code, up2.depth + 1 FROM fabric_categories p JOIN up2 ON p.id = up2.parent_id WHERE up2.depth < 6)
               SELECT COALESCE(json_agg(code ORDER BY depth DESC), '[]'::json) FROM up2) AS chain_codes
         FROM purchase_invoice_lines pil
         LEFT JOIN fabric_rolls fr ON fr.id = pil.fabric_roll_id AND fr.company_id = pil.company_id
         LEFT JOIN fabric_items fi ON fi.id = COALESCE(pil.fabric_item_id, fr.item_id) AND fi.company_id = pil.company_id
         LEFT JOIN fabric_colors rfc ON rfc.id = fr.color_id
        WHERE pil.invoice_id=$1 AND pil.company_id=$2 ORDER BY pil.line_no`, [id, companyId]);
    const last = await findLastPrices(pool, companyId, inv.supplier_id, id, inv.currency_code,
      lines.rows.map((l) => ({ lineId: l.id, itemId: l.item_id ?? null, itemName: l.item_name ?? l.description ?? null, colorId: l.color_id ?? null, unit: String(l.unit) })), 'purchase');
    return reply.send({ ok: true, data: {
      invoiceId: inv.id, invoiceNo: inv.invoice_no, status: inv.document_status, currency: inv.currency_code, customerName: inv.supplier_name,
      totalAmount: Number(inv.total_amount), subtotal: Number(inv.subtotal), discountTotal: Number(inv.discount_total), taxTotal: Number(inv.tax_total), paidAmount: Number(inv.paid_amount),
      lines: lines.rows.map((l) => ({
        id: l.id, lineNo: l.line_no, itemId: l.item_id, itemName: l.item_name ?? l.description ?? null, chain: l.chain, chainCodes: l.chain_codes, itemCode: l.item_code, colorCode: l.color_code, colorName: l.color_name, barcode: l.barcode,
        quantity: Number(l.quantity), unit: l.unit, weightKg: l.weight_kg == null ? null : Number(l.weight_kg), unitPrice: Number(l.unit_cost), lineTotal: Number(l.line_total),
      })),
      lastPriceByLine: last,
    } });
  });

  const draftPricingBody = z.object({
    lines: z.array(z.object({ lineId: z.string().uuid(), unitPrice: z.coerce.number().nonnegative() })).max(2000).default([]),
    discount: z.object({ mode: z.enum(['PERCENT', 'FIXED']), value: z.coerce.number().nonnegative() }).optional(),
    tax: z.object({ mode: z.enum(['PERCENT', 'FIXED']), value: z.coerce.number().nonnegative() }).optional(),
    note: z.string().trim().max(300).optional(),
  });
  app.put('/:id/draft-pricing', { preHandler: [authenticateRequest, invoiceParamScopeGuard('purchase_invoices')] }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    if (!canPrice(req.user, 'purchases.invoices')) return sendError(reply, 403, 'التسعير يتطلب صلاحية التسعير', 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const body = draftPricingBody.safeParse(req.body);
    if (!body.success) return sendError(reply, 400, 'بيانات التسعير غير صالحة', 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const data = await applyDraftPurchasePricing(client, companyId, userId, id, body.data);
      await client.query('COMMIT');
      return reply.send({ ok: true, data });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      return priceEditError(reply, e);
    } finally {
      client.release();
    }
  });

  app.put('/:id/prices', { preHandler: [authenticateRequest, invoiceParamScopeGuard('purchase_invoices')] }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    if (!canPrice(req.user, 'purchases.invoices')) return sendError(reply, 403, 'تعديل الأسعار يتطلب صلاحية التسعير', 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const body = priceEditBody.safeParse(req.body);
    if (!body.success) return sendError(reply, 400, 'بيانات التعديل غير صالحة', 'VALIDATION');
    const pool = getPool();
    if (body.data.dryRun) {
      try {
        const { _raw, ...pv } = await previewInvoicePriceEdit(pool, companyId, 'PURCHASE', id, body.data.lines);
        void _raw;
        return reply.send({ ok: true, data: pv });
      } catch (e) { return priceEditError(reply, e); }
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const data = await applyInvoicePriceEdit(client, companyId, userId, 'PURCHASE', id, body.data.lines, body.data.note);
      await client.query('COMMIT');
      return reply.send({ ok: true, data });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      return priceEditError(reply, e);
    } finally {
      client.release();
    }
  });

  app.put('/:id/confirmed', { preHandler: [authenticateRequest, invoiceParamScopeGuard('purchase_invoices'), invoiceBodyScopeGuard] }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    if (!canPrice(req.user, 'purchases.invoices')) return sendError(reply, 403, 'تعديل فاتورة مرحّلة يتطلب صلاحية التسعير', 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await updatePurchaseInvoiceConfirmed(client, companyId, userId, id, req.body);
      await client.query('COMMIT');
      return reply.send({ ok: true });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err.code === 'INVALID_STATE') return sendError(reply, 400, err.message || '', 'INVALID_STATE');
      if (err.code === 'VALIDATION') return sendError(reply, 400, err.message || '', 'VALIDATION');
      if (err.code === 'INVALID_STOCK') return sendError(reply, 400, err.message || '', 'INVALID_STOCK');
      throw e;
    } finally {
      client.release();
    }
  });

  app.put('/:id', { preHandler: [authenticateRequest, invoiceParamScopeGuard('purchase_invoices'), invoiceBodyScopeGuard] }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    if (!(await requireEditOrGrant(req, reply, 'purchases.invoices', id))) return reply;
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let body = req.body;
      if (!canPrice(req.user, 'purchases.invoices')) {
        const priced = await client.query(`SELECT 1 FROM purchase_invoice_lines WHERE invoice_id=$1 AND company_id=$2 AND unit_cost > 0 LIMIT 1`, [id, companyId]);
        if (priced.rows.length) {
          await client.query('ROLLBACK');
          return sendError(reply, 403, 'سعّر المحاسب هذه الفاتورة؛ تعديلها من صلاحية التسعير', 'FORBIDDEN');
        }
        const stored = await client.query(`SELECT fabric_roll_id, metadata FROM purchase_invoice_lines WHERE invoice_id=$1 AND company_id=$2`, [id, companyId]);
        body = keepHiddenLineMoney(unpricedInvoiceBody(body), stored.rows);
      }
      await updatePurchaseInvoiceDraft(client, companyId, userId, id, body);
      await client.query('COMMIT');
      return reply.send({ ok: true });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err.code === 'INVALID_STATE') return sendError(reply, 400, err.message || '', 'INVALID_STATE');
      if (err.code === 'DUPLICATE') return sendError(reply, 409, err.message || '', 'DUPLICATE');
      throw e;
    } finally {
      client.release();
    }
  });

  app.delete('/:id/purge', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await purgeVoidedPurchaseInvoice(client, companyId, userId, id);
      await client.query('COMMIT');
      return reply.send({ ok: true, data: result });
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

  app.delete('/:id', { preHandler: [authenticateRequest, invoiceParamScopeGuard('purchase_invoices')] }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await cancelPurchaseInvoiceDraft(client, companyId, req.user!.sub, id, String((req.query as Record<string, string>).reason ?? ''));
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

  app.post('/:id/confirm', { preHandler: [authenticateRequest, invoiceParamScopeGuard('purchase_invoices')] }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    if (!canPrice(req.user, 'purchases.invoices')) return sendError(reply, 403, 'ترحيل فاتورة الشراء من صلاحية المحاسب أو المدير', 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const body = (req.body as Record<string, unknown>) || {};
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await confirmPurchaseInvoice(client, companyId, userId, id, {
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
      throw e;
    } finally {
      client.release();
    }
  });

  app.post('/:id/void', { preHandler: [authenticateRequest, invoiceParamScopeGuard('purchase_invoices')] }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await voidPurchaseInvoice(client, companyId, userId, id);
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
