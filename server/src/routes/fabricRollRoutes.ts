import { rollParamScopeGuard, bodyWarehouseGuard } from '../middleware/warehouseScopeGuard.js';
import { resolveEntryStage } from '../utils/fabricStageResolve.js';
import { canTaxonomy } from './fabricTaxonomyRoutes.js';
import { requireInventoryTransferAccess } from '../services/inventoryTransferAccess.js';
import { consumedLengthSql, receivedLengthWithoutSplitsSql, unitChangedAfterConsumptionSql } from '../services/rollReceivedQuantity.js';
import { transferTransaction, validateTransferWarehouses, lockTransferRolls, TransferError } from '../services/inventoryTransferService.js';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest, canSeeInventoryCost } from '../middleware/auth.js';

function redactRollCost<T extends Record<string, unknown>>(user: FastifyRequest['user'], row: T): T {
  if (canSeeInventoryCost(user)) return row;
  return { ...row, unit_cost: null, cost_price: null, total_cost: null };
}
import { sendError, sendKnownRefusal } from '../middleware/errorHandler.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { postOpeningRollToGl } from '../services/glPostingService.js';
import { confirmPurchaseInvoice, createPurchaseInvoice } from '../services/purchaseInvoiceService.js';
import { repairRollStuckAfterVoidedSale } from '../services/salesInvoiceService.js';
import { generalFabricCostHistory, listGeneralFabricCosts, releaseGeneralCost, setGeneralFabricCost } from '../services/generalFabricCostService.js';
import { cutAndSellBatch, cutAndSellRoll, getCutDispatch, listCutDispatches, listRollCuts, priceCutDispatch, cancelRollCut, priceRollCut } from '../services/rollCutService.js';
import type { FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { rolePermissionCodes } from '../services/userPermissionService.js';
import { warehouseAllowed, WAREHOUSE_FORBIDDEN_MSG, rollsOutsideScope } from '../services/warehouseAccess.js';
import { setDocumentDeliveryLocation } from '../services/documentDeliveryLocation.js';
import { searchRollsTaxonomyStatus } from '../services/rollSearchTaxonomyStatusService.js';
import {
  applyBulkRollStatusChange,
  BulkRollStatusError,
  listBulkRollStatusAudit,
  previewBulkRollStatusChange,
} from '../services/rollBulkStatusService.js';

function canPriceInvoices(req: FastifyRequest): boolean {
  return req.user?.role === 'admin' || !!req.user?.permissions?.includes('invoices.price');
}
import { postPurchaseInvoiceToGl, reversePurchaseInvoiceGl } from '../services/glPostingService.js';
import {
  VALID_STATUSES,
  calcWeight,
  generateBarcode,
  reserveNextBarcode,
  claimBarcodeIfFree,
  barcodeSaveBlocker,
  validateStatusTransition,
  type RollStatus,
} from '../utils/rollHelpers.js';
import { DRAFT_SALE_LATERAL_JOIN, DRAFT_SALE_LATERAL_JOIN_FAST, DRAFT_SALE_LINES_CTE } from '../utils/salesDraftRollLinkSql.js';
import { QUALITY_HOLD_SQL } from '../services/externalJobQualityHold.js';
import { sanitizeRollDtoRow, sanitizeRollDtoRows } from '../utils/inventoryDisplayValues.js';
import { todayYmd } from '../utils/businessDate.js';

// ─── Zod schemas ────────────────────────────────────────────────────────────

const createRollSchema = z.object({
  /** WEIGHT: أُدخل التوب بالوزن (الطول مشتق وليس فعلياً). */
  entryBasis: z.enum(['LENGTH', 'WEIGHT']).optional(),
  barcode: z.string().optional(),
  rollNo: z.string().optional(),
  itemId: z.string().uuid('معرّف الخامة غير صالح'),
  colorId: z.string().uuid().nullable().optional(),
  variantId: z.string().uuid().nullable().optional(),
  supplierId: z.string().uuid().nullable().optional(),
  warehouseId: z.string().uuid('معرّف المستودع غير صالح'),
  locationId: z.string().uuid().nullable().optional(),
  lengthM: z.number().min(0, 'الطول يجب أن يكون رقماً موجباً أو صفراً'),
  widthCm: z.number().positive('عرض التوب يجب أن يكون أكبر من صفر').nullable().optional(),
  gsm: z.number().positive('GSM يجب أن يكون أكبر من صفر').nullable().optional(),
  actualWeightKg: z.number().min(0).nullable().optional(),
  unitCost: z.number().min(0).nullable().optional(),
  currencyCode: z.string().nullable().optional(),
  batchNo: z.string().nullable().optional(),
  lotNo: z.string().trim().max(120).nullable().optional(),
  containerNo: z.string().nullable().optional(),
  purchaseInvoiceNo: z.string().nullable().optional(),
  supplierRollRef: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  intakeOperationId: z.string().uuid().nullable().optional(),
  confirmStageMismatch: z.boolean().optional(),
});

const updateRollSchema = z.object({
  lotNo: z.string().trim().max(120).nullable().optional(),
  itemId: z.string().uuid().optional(),
  colorId: z.string().uuid().nullable().optional(),
  variantId: z.string().uuid().nullable().optional(),
  rollNo: z.string().nullable().optional(),
  supplierId: z.string().uuid().nullable().optional(),
  locationId: z.string().uuid().nullable().optional(),
  lengthM: z.number().min(0).optional(),
  widthCm: z.number().positive().nullable().optional(),
  gsm: z.number().positive().nullable().optional(),
  actualWeightKg: z.number().min(0).nullable().optional(),
  unitCost: z.number().min(0).nullable().optional(),
  currencyCode: z.string().nullable().optional(),
  batchNo: z.string().nullable().optional(),
  containerNo: z.string().nullable().optional(),
  purchaseInvoiceNo: z.string().nullable().optional(),
  supplierRollRef: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
});

const statusSchema = z.object({
  status: z.enum(['AVAILABLE', 'RESERVED', 'SOLD', 'DAMAGED', 'TRANSFERRED', 'INACTIVE']),
  notes: z.string().nullable().optional(),
});

const moveSchema = z.object({
  toWarehouseId: z.string().uuid('معرّف المستودع الهدف غير صالح'),
  toLocationId: z.string().uuid().nullable().optional(),
  notes: z.string().nullable().optional(),
});

const bulkPricingSchema = z.object({
  itemId: z.string().uuid(),
  unitCost: z.number().min(0).optional(),
  sellingPrice: z.number().min(0).optional(),
  sellingCurrencyCode: z.string().trim().min(1).max(8).optional(),
  onlyAvailable: z.boolean().optional().default(false),
  batchTag: z.string().trim().max(120).optional(),
  supplierId: z.string().uuid().optional(),
  warehouseId: z.string().uuid().optional(),
  purchaseInvoiceId: z.string().uuid().optional(),
  /**
   * When true: cascade unit_cost changes to linked purchase invoices and vouchers.
   * - DRAFT invoices: lines + header totals updated; linked DRAFT vouchers updated.
   * - CONFIRMED invoices: lines + header totals updated, then GL journal entry is
   *   reversed and re-posted with the new total so the ledger stays balanced.
   *   CONFIRMED vouchers (real payments) are NOT touched; only the invoice's
   *   remaining_amount and payment_status are recomputed against the new total.
   */
  cascadeToInvoices: z.boolean().optional().default(true),
}).refine((d) => d.unitCost != null || d.sellingPrice != null, {
  message: 'حدّد سعر التكلفة أو سعر البيع على الأقل',
});

const finalizeBulkPurchaseSchema = z.object({
  batchTag: z.string().trim().min(1).max(120),
  supplierId: z.string().uuid(),
  warehouseId: z.string().uuid().optional(),
  currencyCode: z.string().trim().min(1).max(8).optional().default('USD'),
});

/** Fill only missing / zero physical fields from invoice (no inventory movements, no financial fields). */
const missingRollFieldsSchema = z
  .object({
    lengthMeters: z.number().positive('قيمة الطول غير صالحة').optional(),
    weightKg: z.number().positive('قيمة الوزن غير صالحة').optional(),
  })
  .refine((d) => d.lengthMeters != null || d.weightKg != null, {
    message: 'أرسل طولاً أو وزناً صالحاً',
  });

const ROLL_LEN_EPS = 1e-6;

function normalizeSevenDigitBarcode(value: string | undefined): string | undefined {
  const digits = String(value ?? '').replace(/\D/g, '').slice(0, 7);
  return digits || undefined;
}

function rollLengthIsFillableDb(lengthM: string | null | undefined): boolean {
  if (lengthM == null || String(lengthM).trim() === '') return true;
  const n = Number(lengthM);
  return !Number.isFinite(n) || n <= ROLL_LEN_EPS;
}

function rollActualWeightIsFillableDb(actual: string | null | undefined): boolean {
  if (actual == null || String(actual).trim() === '') return true;
  const n = Number(actual);
  return !Number.isFinite(n) || n <= ROLL_LEN_EPS;
}

// ─── Shared JOIN query fragment ──────────────────────────────────────────────

const ROLL_COLUMNS = `
  fr.id, fr.company_id, fr.roll_no, fr.barcode, fr.item_id, fr.color_id,
  fr.variant_id, fr.supplier_id, fr.warehouse_id, fr.location_id,
  fr.length_m, fr.width_cm, fr.gsm,
  fr.calculated_weight_kg, fr.actual_weight_kg, fr.entry_basis, fr.original_weight_kg,
  fr.unit_cost, fr.currency_code,
  fr.batch_no,
  -- اللوط: المستورد من Excel بعمود lot_no؛ والأتواب اليدوية كانت تحفظ اللوط في batch_no (ما لم يكن وسم استيراد).
  NULLIF(COALESCE(fr.lot_no, CASE WHEN fr.import_batch_id IS NULL THEN fr.batch_no END), '') AS lot_no,
  fr.container_no, fr.purchase_invoice_no, fr.supplier_roll_ref,
  fr.status, fr.notes,
  fr.created_at, fr.updated_at,
  COALESCE(pl.label_print_count, 0)::int AS label_print_count,
  pl.last_label_printed_at,
  fi.name          AS item_name,
  fi.internal_code AS internal_code,
  fi.supplier_code AS supplier_code_item,
  fi.fabric_stage AS item_fabric_stage,
  fi.unit          AS item_unit,
  fc.name_ar       AS color_name_ar,
  fc.name_tr       AS color_name_tr,
  fc.color_code    AS color_code,
  fc.hex_color     AS hex_color,
  fiv.variant_code AS variant_code,
  s.name           AS supplier_name,
  w.name           AS warehouse_name,
  wl.name          AS location_name,
  draft_sale.draft_sales_invoice_id,
  draft_sale.draft_sales_invoice_no,
  stock_res.reservation_id AS reservation_id,
  stock_res.reservation_no AS reservation_no,
  stock_res.reservation_customer_name AS reservation_customer_name,
  stock_res.reservation_order_no AS reservation_order_no,
  fr.inspection_hold_ref,
  ${QUALITY_HOLD_SQL} AS quality_hold,
  EXISTS (
    SELECT 1 FROM inventory_roll_reservations irr_any
     WHERE irr_any.company_id = fr.company_id
       AND irr_any.roll_id = fr.id
       AND irr_any.released_at IS NULL
  ) AS has_active_reservation,
  -- الكمية المحجوزة فعلياً (كشف الجرد): التوب المحجوز بالكامل = كامل كميته؛ وإن كان بند المسودة بجزء منه فالجزء فقط.
  -- كمية توب الوزن بالكيلو (length_m)، وغيره بالمتر؛ بند اليارد يُحوَّل للمتر. غير المحجوز = 0.
  CASE WHEN fr.status = 'RESERVED' THEN
    LEAST(fr.length_m, COALESCE(NULLIF(
      CASE WHEN fr.entry_basis = 'WEIGHT'
             THEN CASE WHEN draft_sale.draft_line_unit = 'kg' THEN draft_sale.draft_line_qty END
           ELSE CASE draft_sale.draft_line_unit WHEN 'meter' THEN draft_sale.draft_line_qty WHEN 'yard' THEN draft_sale.draft_line_qty * 0.9144 END
      END, 0), fr.length_m))
  ELSE 0 END AS reserved_qty
`;

/** الربطات اللازمة للفلترة/الترتيب فقط (fi, fc, pl) — تُستخدم في العدّ وفي الاستعلام الداخلي للصفحة. */
const ROLL_FILTER_JOINS = `
  FROM fabric_rolls fr
  LEFT JOIN fabric_items         fi  ON fi.id  = fr.item_id
  LEFT JOIN fabric_colors        fc  ON fc.id  = fr.color_id
  LEFT JOIN LATERAL (
    SELECT SUM(print_count)::int AS label_print_count, MAX(last_printed_at) AS last_label_printed_at
    FROM printed_labels printed
    WHERE printed.company_id = fr.company_id AND printed.roll_id = fr.id
  ) pl ON true
`;

/** ربطات العرض لصفوف الصفحة المختارة فقط (fr هنا = نتيجة الاستعلام الداخلي). */
const ROLL_DISPLAY_JOINS = `
  LEFT JOIN fabric_items         fi  ON fi.id  = fr.item_id
  LEFT JOIN fabric_colors        fc  ON fc.id  = fr.color_id
  LEFT JOIN fabric_item_variants fiv ON fiv.id = fr.variant_id
  LEFT JOIN suppliers            s   ON s.id   = fr.supplier_id
  LEFT JOIN warehouses           w   ON w.id   = fr.warehouse_id
  LEFT JOIN warehouse_locations  wl  ON wl.id  = fr.location_id
  LEFT JOIN LATERAL (
    SELECT SUM(print_count)::int AS label_print_count, MAX(last_printed_at) AS last_label_printed_at
    FROM printed_labels printed
    WHERE printed.company_id = fr.company_id AND printed.roll_id = fr.id
  ) pl ON true
  ${DRAFT_SALE_LATERAL_JOIN_FAST}
  LEFT JOIN LATERAL (
    SELECT sr.id AS reservation_id, sr.reservation_no, rc.name AS reservation_customer_name, ro.order_no AS reservation_order_no
      FROM inventory_roll_reservations irr
      JOIN stock_reservations sr ON sr.id = irr.reference_id AND sr.company_id = irr.company_id
      JOIN customers rc ON rc.id = sr.customer_id
      LEFT JOIN customer_orders ro ON ro.id = sr.customer_order_id
     WHERE irr.company_id = fr.company_id AND irr.roll_id = fr.id AND irr.released_at IS NULL AND irr.reference_type = 'STOCK_RESERVATION'
     LIMIT 1
  ) stock_res ON true
`;

const ROLL_JOINS = `
  FROM fabric_rolls fr
  LEFT JOIN fabric_items         fi  ON fi.id  = fr.item_id
  LEFT JOIN fabric_colors        fc  ON fc.id  = fr.color_id
  LEFT JOIN fabric_item_variants fiv ON fiv.id = fr.variant_id
  LEFT JOIN suppliers            s   ON s.id   = fr.supplier_id
  LEFT JOIN warehouses           w   ON w.id   = fr.warehouse_id
  LEFT JOIN warehouse_locations  wl  ON wl.id  = fr.location_id
  LEFT JOIN LATERAL (
    SELECT SUM(print_count)::int AS label_print_count, MAX(last_printed_at) AS last_label_printed_at
    FROM printed_labels printed
    WHERE printed.company_id = fr.company_id AND printed.roll_id = fr.id
  ) pl ON true
  ${DRAFT_SALE_LATERAL_JOIN}
  LEFT JOIN LATERAL (
    SELECT sr.id AS reservation_id, sr.reservation_no, rc.name AS reservation_customer_name, ro.order_no AS reservation_order_no
      FROM inventory_roll_reservations irr
      JOIN stock_reservations sr ON sr.id = irr.reference_id AND sr.company_id = irr.company_id
      JOIN customers rc ON rc.id = sr.customer_id
      LEFT JOIN customer_orders ro ON ro.id = sr.customer_order_id
     WHERE irr.company_id = fr.company_id AND irr.roll_id = fr.id AND irr.released_at IS NULL AND irr.reference_type = 'STOCK_RESERVATION'
     LIMIT 1
  ) stock_res ON true
`;

// ─── Route plugin ────────────────────────────────────────────────────────────

/** مراجع التوب المُدخل (الموقع واللون والمتغير والمورد) يجب أن تتبع شركته ومستودعه وخامته — للإدخال المفرد والدفعة معاً. */
async function rollEntryReferenceError(
  db: { query: Pool['query'] },
  companyId: string,
  d: { itemId: string; warehouseId: string; locationId?: string | null; colorId?: string | null; variantId?: string | null; supplierId?: string | null },
): Promise<{ status: number; message: string; code: string } | null> {
  const missing = async (sql: string, params: unknown[]) => !(await db.query(sql, params)).rows.length;
  if (d.locationId && await missing('SELECT 1 FROM warehouse_locations WHERE id=$1 AND warehouse_id=$2 AND company_id=$3', [d.locationId, d.warehouseId, companyId])) {
    return { status: 400, message: 'الموقع المحدد لا يتبع هذا المستودع', code: 'VALIDATION' };
  }
  if (d.colorId && await missing('SELECT 1 FROM fabric_colors WHERE id=$1 AND (company_id=$2 OR company_id IS NULL)', [d.colorId, companyId])) {
    return { status: 404, message: 'اللون غير موجود', code: 'NOT_FOUND' };
  }
  if (d.variantId && await missing('SELECT 1 FROM fabric_item_variants WHERE id=$1 AND item_id=$2 AND company_id=$3', [d.variantId, d.itemId, companyId])) {
    return { status: 404, message: 'المتغير لا ينتمي لهذه الخامة', code: 'NOT_FOUND' };
  }
  if (d.supplierId && await missing('SELECT 1 FROM suppliers WHERE id=$1 AND company_id=$2', [d.supplierId, companyId])) {
    return { status: 404, message: 'المورد غير موجود', code: 'NOT_FOUND' };
  }
  return null;
}

/** «إلغاء القص»: بوضع الدور تُقرأ صلاحيات الدور من القاعدة لا من الرمز، فتسري على من هو داخل البرنامج أصلاً. */
async function canCancelCut(req: FastifyRequest): Promise<boolean> {
  const u = req.user!;
  if (u.role === 'admin') return true;
  if (u.customPerms) return (u.matrix ?? []).includes('p:inventory.cut_cancel.cancel');
  return (await rolePermissionCodes(getPool(), u.role)).includes('inventory.cut_cancel');
}
/** تعديل السعر العام للخامة (C-046): صلاحية مستقلة عن رؤية التكلفة. بوضع الدور تُقرأ من القاعدة فتسري على الجلسة المفتوحة. */
async function canEditGeneralCost(u: NonNullable<FastifyRequest['user']>): Promise<boolean> {
  if (u.role === 'admin') return true;
  if (u.customPerms) return (u.matrix ?? []).includes('p:inventory.general_cost.edit');
  return (await rolePermissionCodes(getPool(), u.role)).includes('inventory.general_cost');
}
const GENERAL_COST_DENIED = 'لا تملك صلاحية «تعديل السعر العام للخامة»';

export const fabricRollRoutes: FastifyPluginAsync = async (app) => {
  // ── TASK 009 (بشير): قص التوب والبيع المباشر ──
  // يعيد استخدام محرك البيع الجزئي الحالي داخل معاملة واحدة ذرّية؛ لا محرك جديد.
  app.post('/cut', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const result = await cutAndSellRoll(client, companyId, userId, req.body, { canPrice: canPriceInvoices(req), warehouseScope: req.user!.warehouseIds });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: result });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string; constraint?: string };
      if (String(err?.constraint ?? '').startsWith('uq_roll_cut_per_invoice')) {
        return sendError(reply, 409, 'عملية القص مسجّلة مسبقاً لهذه الفاتورة', 'DUPLICATE');
      }
      // 23505 = تصادم باركود القطعة المقصوصة (سباق نادر بين قصّين متزامنين) — المعاملة تراجعت كاملة.
      if (err?.code === '23505') return sendError(reply, 409, 'تعارض مؤقت في توليد الباركود — أعد محاولة القص', 'DUPLICATE');
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err?.code === 'INVALID_STOCK') return sendError(reply, 409, err.message || 'المخزون غير كافٍ', 'INVALID_STOCK');
      throw e;
    } finally {
      client.release();
    }
  });

  // قص عدة خامات لنفس الزبون في معاملة واحدة (يعيد استخدام محرك القص نفسه لكل قصة).
  app.post('/cut-batch', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const result = await cutAndSellBatch(client, companyId, userId, req.body, { canPrice: canPriceInvoices(req), warehouseScope: req.user!.warehouseIds });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: result });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string; constraint?: string };
      if (String(err?.constraint ?? '').startsWith('uq_roll_cut_per_invoice')) return sendError(reply, 409, 'عملية القص مسجّلة مسبقاً لهذه الفاتورة', 'DUPLICATE');
      if (err?.code === '23505') return sendError(reply, 409, 'تعارض مؤقت في توليد الباركود — أعد محاولة القص', 'DUPLICATE');
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err?.code === 'INVALID_STOCK') return sendError(reply, 409, err.message || 'المخزون غير كافٍ', 'INVALID_STOCK');
      throw e;
    } finally {
      client.release();
    }
  });

  app.get('/cut-dispatches', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const client = await getPool().connect();
    try {
      return reply.send({ ok: true, data: await listCutDispatches(client, companyId, { search: q.search, limit: q.limit ? parseInt(q.limit, 10) : undefined, sort: q.sort }) });
    } finally { client.release(); }
  });

  app.get('/cut-dispatches/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    if (!z.string().uuid().safeParse(id).success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const client = await getPool().connect();
    try {
      const data = await getCutDispatch(client, companyId, id);
      const outside = await rollsOutsideScope(client, companyId, req.user!.warehouseIds, data.lines.map((l) => l.cutPieceRollId));
      return reply.send({ ok: true, data: { ...data, lines: data.lines.map((l) => ({ ...l, otherWarehouse: outside.has(l.cutPieceRollId) })) } });
    } catch (e: unknown) {
      const err = e as { code?: string; message?: string };
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      throw e;
    } finally { client.release(); }
  });

  // موقع تسليم الإرسالية (اختياري، يُغيَّر قبل التسليم؛ لا بيانات مالية).
  app.patch('/cut-dispatches/:id/delivery-location', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const b = z.object({ locationId: z.string().uuid().nullable() }).safeParse(req.body);
    if (!b.success || !z.string().uuid().safeParse(id).success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const out = await setDocumentDeliveryLocation(client, companyId, 'cutDispatch', id, b.data.locationId);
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

  // تسعير الإرسالية (فاتورة بيع واحدة) — صلاحية invoices.price فقط (المحاسب).
  app.post('/cut-dispatches/:id/price', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canPriceInvoices(req)) return sendError(reply, 403, 'ليس لديك صلاحية التسعير', 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const result = await priceCutDispatch(client, companyId, userId, { ...(req.body as object), dispatchId: id });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: result });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err?.code === 'INVALID_STOCK') return sendError(reply, 409, err.message || 'المخزون غير كافٍ', 'INVALID_STOCK');
      throw e;
    } finally { client.release(); }
  });

  // تسعير قص معلّق — صلاحية invoices.price فقط (المحاسب).
  app.post('/cut/:id/price', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canPriceInvoices(req)) return sendError(reply, 403, 'ليس لديك صلاحية التسعير', 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const result = await priceRollCut(client, companyId, userId, { ...(req.body as object), cutId: id });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: result });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      throw e;
    } finally {
      client.release();
    }
  });

  // إلغاء قص قبل تسعيره: للمدير وموظف المستودع (صلاحية «إلغاء القص» المستقلة) ضمن مستودعاته، وبسبب مكتوب.
  app.post('/cut/:id/cancel', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!(await canCancelCut(req))) return sendError(reply, 403, 'ليس لديك صلاحية إلغاء القص', 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const result = await cancelRollCut(client, companyId, userId, { ...(req.body as object), cutId: id }, { warehouseScope: req.user!.warehouseIds });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: result });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'FORBIDDEN') return sendError(reply, 403, err.message || WAREHOUSE_FORBIDDEN_MSG, 'FORBIDDEN');
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      throw e;
    } finally {
      client.release();
    }
  });

  app.get('/cut-log', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const client = await getPool().connect();
    try {
      const rows = await listRollCuts(client, companyId, {
        pendingOnly: q.pending === '1',
        search: q.search,
        limit: q.limit ? parseInt(q.limit, 10) : undefined,
      });
      const outside = await rollsOutsideScope(client, companyId, req.user!.warehouseIds, rows.map((r) => r.cut_piece_roll_id));
      return reply.send({ ok: true, data: rows.map((r) => ({ ...r, other_warehouse: outside.has(r.cut_piece_roll_id) })) });
    } finally {
      client.release();
    }
  });

  // ── A. List rolls ────────────────────────────────────────────────────────
  /** قائمة اللوطات المتاحة لخامة/بحث/مستودع (لفلتر اللوط): لوط + عدد الأتواب. */
  app.get('/lots', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const conds: string[] = ['fr.company_id = $1', `COALESCE(fr.lot_no, CASE WHEN fr.import_batch_id IS NULL THEN fr.batch_no END) IS NOT NULL`, `btrim(COALESCE(fr.lot_no, CASE WHEN fr.import_batch_id IS NULL THEN fr.batch_no END)) <> ''`];
    const params: unknown[] = [companyId];
    let p = 2;
    if (req.user!.warehouseIds) { conds.push(`fr.warehouse_id = ANY($${p}::uuid[])`); params.push(req.user!.warehouseIds); p++; }
    if (q.itemId?.trim()) { conds.push(`fr.item_id = $${p}`); params.push(q.itemId.trim()); p++; }
    if (q.warehouseId?.trim()) { conds.push(`fr.warehouse_id = $${p}`); params.push(q.warehouseId.trim()); p++; }
    if (q.status?.trim()) { conds.push(`fr.status = $${p}`); params.push(q.status.trim()); p++; }
    const search = q.search?.trim();
    if (search) {
      conds.push(`(fi.name ILIKE $${p} OR fi.internal_code ILIKE $${p} OR fi.supplier_code ILIKE $${p} OR fr.barcode ILIKE $${p})`);
      params.push(`%${search}%`); p++;
    }
    const r = await getPool().query(
      `SELECT btrim(COALESCE(fr.lot_no, CASE WHEN fr.import_batch_id IS NULL THEN fr.batch_no END)) AS lot, count(*)::int AS rolls
         FROM fabric_rolls fr LEFT JOIN fabric_items fi ON fi.id = fr.item_id
        WHERE ${conds.join(' AND ')}
        GROUP BY 1 ORDER BY 1 LIMIT 300`, params);
    return reply.send({ ok: true, data: r.rows });
  });

  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;

    const search = q.search?.trim() || '';
    const barcode = q.barcode?.trim() || '';
    const status = q.status?.trim() || '';
    const onlyAvailable = (q.onlyAvailable || '').toLowerCase() === 'true';
    // المخزون الفعلي لكشف الجرد: كل ما هو موجود في المستودع بكمية (متاح، محجوز، تحت الفحص، تالف)
    const inStock = !onlyAvailable && (q.inStock || '').toLowerCase() === 'true';
    const warehouseId = q.warehouseId?.trim() || '';
    const locationId = q.locationId?.trim() || '';
    const itemId = q.itemId?.trim() || '';
    const season = ['SUMMER', 'WINTER', 'UNCLASSIFIED'].includes(q.season ?? '') ? q.season : '';
    const patternId = q.patternId === 'none' || /^[0-9a-f-]{36}$/i.test(q.patternId ?? '') ? q.patternId : '';
    const colorId = q.colorId?.trim() || '';
    const variantId = q.variantId?.trim() || '';
    const supplierId = q.supplierId?.trim() || '';
    const batchNo = q.batchNo?.trim() || '';
    const lotNo = q.lotNo?.trim() || '';
    const containerNo = q.containerNo?.trim() || '';
    const labelPrinted = q.labelPrinted?.trim() || '';
    const purchaseScope = q.purchaseScope?.trim() || '';
    const missingCost = (q.missingCost || '').toLowerCase() === 'true';
    if (missingCost && !canSeeInventoryCost(req.user)) {
      return sendError(reply, 403, 'ليس لديك صلاحية الاطلاع على تكاليف الأتواب أو فلترتها', 'FORBIDDEN');
    }
    const recentDays = Math.min(365, Math.max(1, parseInt(q.recentDays) || 30));
    const sortBy = q.sortBy?.trim() || '';
    const sortDir = (q.sortDir?.trim() || '').toLowerCase();
    const page = Math.max(1, parseInt(q.page) || 1);
    const requestedPageSize = Math.max(1, parseInt(q.pageSize) || 30);
    /** قوائم «المتوفّر فقط» (مثل لصاقات الأتواب) تحتاج كل الأتواب دون تقطيع عند 200. */
    const maxPageSize = onlyAvailable || inStock ? 50000 : 200;
    const pageSize = Math.min(maxPageSize, requestedPageSize);
    const offset = (page - 1) * pageSize;

    const conds: string[] = ['fr.company_id = $1'];
    const params: unknown[] = [companyId];
    let p = 2;
    // N-0034: مستخدم مقيَّد بمستودعات لا يرى أتواب غيرها.
    if (req.user!.warehouseIds) { conds.push(`fr.warehouse_id = ANY($${p}::uuid[])`); params.push(req.user!.warehouseIds); p++; }

    if (search) {
      conds.push(
        `(fr.barcode ILIKE $${p} OR fr.roll_no ILIKE $${p}
          OR fi.name ILIKE $${p} OR fi.internal_code ILIKE $${p}
          OR fi.supplier_code ILIKE $${p}
          OR fc.name_ar ILIKE $${p} OR fc.color_code ILIKE $${p}
          OR fr.supplier_roll_ref ILIKE $${p}
          OR fr.batch_no ILIKE $${p} OR fr.lot_no ILIKE $${p} OR fr.container_no ILIKE $${p})`,
      );
      params.push(`%${search}%`); p++;
    }
    if (barcode)     { conds.push(`fr.barcode ILIKE $${p}`);      params.push(`%${barcode}%`);    p++; }
    if (onlyAvailable) {
      conds.push(`fr.status NOT IN ('SOLD', 'INACTIVE')`);
      conds.push(`fr.status IN ('AVAILABLE', 'RESERVED')`);
      conds.push(`fr.inspection_hold_ref IS NULL`);
      conds.push(`COALESCE(fr.inspection_disposition, '') NOT IN ('SCRAP_PENDING', 'SCRAPPED', 'DEFECTIVE', 'REWORK', 'PENDING_DECISION')`);
      conds.push(`NOT EXISTS (SELECT 1 FROM external_job_return_lines q WHERE q.result_roll_id=fr.id AND q.company_id=fr.company_id AND q.defective AND q.resolution IS NULL)`);
      // Barcode identity scan (sales invoice): include AVAILABLE rolls missing length_m
      // so the cashier can complete length from the invoice line.
      if (!barcode) {
        conds.push(`fr.length_m > 0`);
      }
    } else if (inStock) {
      conds.push("fr.status IN ('AVAILABLE', 'RESERVED', 'DAMAGED')");
      conds.push('fr.length_m > 0');
    } else if (status) {
      conds.push(`fr.status = $${p}`);
      params.push(status);
      p++;
    }
    if (warehouseId) { conds.push(`fr.warehouse_id = $${p}`);      params.push(warehouseId);       p++; }
    if (locationId)  { conds.push(`fr.location_id = $${p}`);       params.push(locationId);        p++; }
    if (itemId)      { conds.push(`fr.item_id = $${p}`);           params.push(itemId);            p++; }
    if (q.stage === 'RAW' || q.stage === 'FINISHED') { conds.push(`fi.fabric_stage = $${p}`); params.push(q.stage); p++; }
    if (season)      { conds.push(`fi.season = $${p}`);            params.push(season);            p++; }
    if (patternId === 'none') conds.push('fi.pattern_id IS NULL');
    else if (patternId) { conds.push(`fi.pattern_id = $${p}::uuid`); params.push(patternId); p++; }
    if (colorId) {
      if (colorId.includes(',')) {
        const ids = colorId.split(',').map((s) => s.trim()).filter(Boolean);
        conds.push(`fr.color_id = ANY($${p}::uuid[])`);
        params.push(ids);
        p++;
      } else {
        conds.push(`fr.color_id = $${p}`);
        params.push(colorId);
        p++;
      }
    }
    if (variantId)   { conds.push(`fr.variant_id = $${p}`);        params.push(variantId);         p++; }
    if (supplierId)  { conds.push(`fr.supplier_id = $${p}`);       params.push(supplierId);        p++; }
    if (batchNo)     { conds.push(`fr.batch_no ILIKE $${p}`);      params.push(`%${batchNo}%`);    p++; }
    // فلتر اللوط: اللوط الفعلي = lot_no (المستورد) أو batch_no للأتواب اليدوية
    if (lotNo)       { conds.push(`COALESCE(fr.lot_no, CASE WHEN fr.import_batch_id IS NULL THEN fr.batch_no END) ILIKE $${p}`); params.push(`%${lotNo}%`); p++; }
    if (containerNo) { conds.push(`fr.container_no ILIKE $${p}`);  params.push(`%${containerNo}%`); p++; }
    if (labelPrinted === 'true') conds.push('COALESCE(pl.label_print_count, 0) > 0');
    if (labelPrinted === 'false') conds.push('COALESCE(pl.label_print_count, 0) = 0');
    if (purchaseScope === 'purchased') {
      conds.push(`(fr.purchase_invoice_no IS NOT NULL OR fr.supplier_id IS NOT NULL OR fr.unit_cost IS NOT NULL OR fr.batch_no IS NOT NULL)`);
    }
    if (purchaseScope === 'recent') {
      conds.push(`(fr.purchase_invoice_no IS NOT NULL OR fr.supplier_id IS NOT NULL OR fr.unit_cost IS NOT NULL OR fr.batch_no IS NOT NULL)`);
      conds.push(`fr.created_at >= now() - ($${p}::int * interval '1 day')`);
      params.push(recentDays);
      p++;
    }
    const baseWhere = conds.join(' AND ');
    const canSeeCost = canSeeInventoryCost(req.user);
    if (missingCost && canSeeCost) {
      // نفس تعريف التكلفة المفقودة المستخدم في reportServiceMore (دون تغيير منطق الحساب)
      conds.push(`(fr.unit_cost IS NULL OR fr.unit_cost <= 0)`);
    }

    const where = conds.join(' AND ');
    const pool = getPool();

    const identityForRepair = (barcode || search).trim();
    if (identityForRepair && identityForRepair.length <= 64) {
      const repairClient = await pool.connect();
      try {
        await repairRollStuckAfterVoidedSale(repairClient, companyId, req.user?.sub ?? null, identityForRepair);
      } catch {
        /* non-blocking repair */
      } finally {
        repairClient.release();
      }
    }

    const dirSql = sortDir === 'asc' ? 'ASC' : 'DESC';
    const orderExpr =
      sortBy === 'item_name'
        ? `fi.name ${dirSql} NULLS LAST, fr.created_at DESC`
        : sortBy === 'internal_code'
          ? `fi.internal_code ${dirSql} NULLS LAST, fr.created_at DESC`
          : sortBy === 'barcode'
            ? `fr.barcode ${dirSql} NULLS LAST, fr.created_at DESC`
            : sortBy === 'created_at'
              ? `fr.created_at ${dirSql}`
              : `fr.created_at DESC`;

    // أداء: الفلترة والترتيب والترقيم تتمّ أولاً على fabric_rolls + (fi, fc, pl) فقط؛ الربطات الجانبية الثقيلة
    // (مسودة البيع، الحجز…) تُنفَّذ فقط على صفوف الصفحة المختارة، وعدّ الإجمالي لا يمسّها (لا تؤثر في الفلترة).
    const [rows, countRow, missingCountRow] = await Promise.all([
      pool.query(
        `${DRAFT_SALE_LINES_CTE}
         SELECT ${ROLL_COLUMNS}
         FROM (
           SELECT fr.*
           ${ROLL_FILTER_JOINS}
           WHERE ${where}
           ORDER BY ${orderExpr}, fr.id ASC LIMIT $${p} OFFSET $${p + 1}
         ) fr
         ${ROLL_DISPLAY_JOINS}
         ORDER BY ${orderExpr}, fr.id ASC`,
        [...params, pageSize, offset],
      ),
      pool.query(
        `SELECT COUNT(*)::int AS total ${ROLL_FILTER_JOINS} WHERE ${where}`,
        params,
      ),
      canSeeCost
        ? pool.query(
            `SELECT COUNT(*)::int AS missing_cost_count ${ROLL_FILTER_JOINS} WHERE ${baseWhere} AND (fr.unit_cost IS NULL OR fr.unit_cost <= 0)`,
            params,
          )
        : Promise.resolve(null),
    ]);

    return reply.send({
      ok: true,
      data: sanitizeRollDtoRows(rows.rows).map((r) => redactRollCost(req.user, r)),
      total: countRow.rows[0].total,
      page,
      pageSize,
      ...(canSeeCost && missingCountRow ? { missingCostCount: missingCountRow.rows[0].missing_cost_count } : {}),
    });
  });

  /**
   * بحث جماعي بالباركود (إدخال الباركودات بالجملة في فاتورة البيع والمصنعية الخارجية): طلب واحد لكل الدفعة
   * بدل طلب لكل باركود. يعيد نفس بنية صفوف GET / (ROLL_COLUMNS) لكل توب مطابق **تماماً** لعمود barcode
   * (نص كامل: الأصفار البادئة محفوظة)، بنفس نطاق مستودعات المستخدم. الحكم على الصلاحية للبيع/الإرسال يتم
   * بالواجهة بنفس دوال الإدخال الفردي، ويُعاد فحصه بالخادم عند الحفظ/التأكيد كالمعتاد (لا يغيّر المخزون هنا).
   */
  app.post('/bulk-lookup', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const parsed = z.object({ barcodes: z.array(z.string().max(80)).min(1).max(2000) }).safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, 'قائمة الباركودات غير صالحة (1–2000 باركود)', 'VALIDATION');
    const list = [...new Set(parsed.data.barcodes.map((b) => b.trim()).filter(Boolean))];
    if (!list.length) return sendError(reply, 400, 'لا باركودات للبحث', 'VALIDATION');
    const params: unknown[] = [companyId, list];
    let scope = '';
    if (req.user!.warehouseIds) { scope = ' AND fr.warehouse_id = ANY($3::uuid[])'; params.push(req.user!.warehouseIds); }
    const rows = await getPool().query(
      `SELECT ${ROLL_COLUMNS} ${ROLL_JOINS} WHERE fr.company_id = $1 AND fr.barcode = ANY($2::text[])${scope}`,
      params,
    );
    const foundSet = new Set(rows.rows.map((r: { barcode?: string }) => String(r.barcode ?? '').trim().toUpperCase()));
    const missing = list.filter((b) => !foundSet.has(b.toUpperCase()));
    let cartelaBarcodes: string[] = [];
    if (missing.length > 0) {
      const upperMissing = missing.map((b) => b.toUpperCase());
      const cRes = await getPool().query<{ barcode: string }>(
        `SELECT DISTINCT barcode FROM (
           SELECT barcode FROM cartela_labels WHERE company_id=$1 AND UPPER(barcode)=ANY($2::text[])
           UNION
           SELECT color_barcode AS barcode FROM cartela_label_colors WHERE company_id=$1 AND UPPER(color_barcode)=ANY($2::text[])
           UNION
           SELECT copy_barcode AS barcode FROM cartela_copies WHERE company_id=$1 AND UPPER(copy_barcode)=ANY($2::text[])
         ) t`,
        [companyId, upperMissing],
      ).catch(() => ({ rows: [] as Array<{ barcode: string }> }));
      cartelaBarcodes = cRes.rows.map((r) => r.barcode);
      for (const b of missing) {
        if (!cartelaBarcodes.some((cb) => cb.toUpperCase() === b.toUpperCase())
          && (/^(?:CT|KC|CRT)/i.test(b) || /^CLX-/i.test(b) || /^\d{4}-[A-Z0-9]+(?:-[A-Z0-9]+)+$/i.test(b))) {
          cartelaBarcodes.push(b);
        }
      }
    }
    return reply.send({
      ok: true,
      data: sanitizeRollDtoRows(rows.rows),
      ...(cartelaBarcodes.length > 0 ? {
        cartelaBarcodes,
        cartelaMessage: 'هذا باركود كارتيلة للاستعلام والعهد فقط — يرجى مسح باركود التوب للبيع',
      } : {}),
    });
  });

  /** بنود خامات مباعة بالفعل: فواتير بيع مؤكدة فقط، دون المسودات أو الفواتير الملغاة. */
  app.get('/sold-material-report', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const search = q.search?.trim() || '';
    const page = Math.max(1, parseInt(q.page) || 1);
    const pageSize = Math.min(50000, Math.max(1, parseInt(q.pageSize) || 500));
    const offset = (page - 1) * pageSize;
    const params: unknown[] = [companyId];
    const conditions = [
      'sil.company_id = $1',
      'si.company_id = $1',
      "si.document_status = 'CONFIRMED'",
      'si.voided_at IS NULL',
      '(sil.fabric_item_id IS NOT NULL OR sil.fabric_roll_id IS NOT NULL)',
    ];
    if (search) {
      params.push(`%${search}%`);
      conditions.push(`(
        fi.name ILIKE $2 OR fi.internal_code ILIKE $2 OR fi.supplier_code ILIKE $2
        OR sil.metadata->>'materialName' ILIKE $2 OR sil.metadata->>'fabricName' ILIKE $2
        OR sil.metadata->>'designCode' ILIKE $2 OR c.name ILIKE $2
        OR si.invoice_no ILIKE $2 OR sil.description ILIKE $2
      )`);
    }
    const where = conditions.join(' AND ');
    const limitParam = params.length + 1;
    const offsetParam = params.length + 2;
    const pool = getPool();
    const [rows, count] = await Promise.all([
      pool.query(
        `SELECT
           sil.id,
           COALESCE(NULLIF(fi.name, ''), NULLIF(sil.metadata->>'materialName', ''), NULLIF(sil.metadata->>'fabricName', ''), NULLIF(sil.description, ''), '—') AS material_name,
           COALESCE(NULLIF(fi.internal_code, ''), NULLIF(fi.supplier_code, ''), NULLIF(sil.metadata->>'designCode', '')) AS material_code,
           COALESCE(c.name, '—') AS customer_name,
           sil.quantity,
           sil.unit,
           CASE WHEN sil.unit = 'kg' THEN 0 WHEN sil.unit = 'yard' THEN sil.quantity * 0.9144 ELSE sil.quantity END AS meters,
           CASE WHEN sil.unit = 'kg' THEN sil.quantity ELSE 0 END AS kg,
           sil.unit_price,
           sil.line_total,
           si.currency_code,
           si.invoice_no,
           si.invoice_date
         FROM sales_invoice_lines sil
         INNER JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
         LEFT JOIN fabric_rolls fr ON fr.id = sil.fabric_roll_id AND fr.company_id = sil.company_id
         LEFT JOIN fabric_items fi ON fi.id = COALESCE(sil.fabric_item_id, fr.item_id) AND fi.company_id = sil.company_id
         LEFT JOIN customers c ON c.id = si.customer_id AND c.company_id = si.company_id
         WHERE ${where}
         ORDER BY material_name ASC, si.invoice_date DESC, si.created_at DESC, sil.line_no ASC
         LIMIT $${limitParam} OFFSET $${offsetParam}`,
        [...params, pageSize, offset],
      ),
      pool.query(
        `SELECT COUNT(*)::int AS total
         FROM sales_invoice_lines sil
         INNER JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
         LEFT JOIN fabric_rolls fr ON fr.id = sil.fabric_roll_id AND fr.company_id = sil.company_id
         LEFT JOIN fabric_items fi ON fi.id = COALESCE(sil.fabric_item_id, fr.item_id) AND fi.company_id = sil.company_id
         LEFT JOIN customers c ON c.id = si.customer_id AND c.company_id = si.company_id
         WHERE ${where}`,
        params,
      ),
    ]);
    return reply.send({ ok: true, data: rows.rows, total: count.rows[0]?.total ?? 0, page, pageSize });
  });

  // ── Recent purchase invoices (used by the bulk-pricing filter) ────────────
  app.get(
    '/bulk-pricing/recent-purchase-invoices',
    { preHandler: authenticateRequest },
    async (req, reply) => {
      const { companyId } = req.user!;
      const q = req.query as Record<string, string>;
      const limit = Math.min(200, Math.max(1, parseInt(q.limit) || 50));
      const pool = getPool();
      const rows = await pool.query(
        `SELECT pi.id,
                pi.invoice_no,
                pi.supplier_invoice_no,
                pi.invoice_date,
                pi.supplier_id,
                pi.warehouse_id,
                pi.currency_code,
                pi.total_amount,
                pi.document_status,
                s.name AS supplier_name,
                w.name AS warehouse_name,
                (
                  SELECT COUNT(*)::int FROM fabric_rolls fr
                  WHERE fr.company_id = pi.company_id AND fr.purchase_invoice_id = pi.id
                ) AS roll_count
         FROM purchase_invoices pi
         LEFT JOIN suppliers s  ON s.id  = pi.supplier_id
         LEFT JOIN warehouses w ON w.id  = pi.warehouse_id
         WHERE pi.company_id = $1
         ORDER BY pi.invoice_date DESC, pi.created_at DESC
         LIMIT $2`,
        [companyId, limit],
      );
      return reply.send({ ok: true, data: rows.rows });
    },
  );

  // معاينة الباركود التالي قبل الحفظ الفعلي — نفس دالة التوليد التسلسلي
  // الحقيقية المستخدَمة عند إنشاء التوب فعلاً (POST /)، بلا أي حجز/كتابة.
  app.get('/next-barcode', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const dq = (req.query as { draftId?: string }).draftId;
    const barcode = await reserveNextBarcode(getPool(), companyId, req.user!.sub, dq && /^[0-9a-f-]{36}$/i.test(dq) ? dq : null);
    return reply.send({ ok: true, data: { barcode } });
  });

  app.get('/bulk-pricing/groups', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const search = q.search?.trim() || '';
    const batchTag = q.batchTag?.trim() || '';
    const supplierId = q.supplierId?.trim() || '';
    const warehouseId = q.warehouseId?.trim() || '';
    const purchaseInvoiceIdRaw = q.purchaseInvoiceId?.trim() || '';
    const useLastInvoice = (q.lastInvoice?.trim() || '').toLowerCase() === 'true';
    const conds = ['fr.company_id = $1'];
    const params: unknown[] = [companyId];
    let p = 2;
    if (search) {
      conds.push(`(fi.name ILIKE $${p} OR fi.internal_code ILIKE $${p})`);
      params.push(`%${search}%`);
      p++;
    }
    if (batchTag) {
      conds.push(`fr.batch_no = $${p}`);
      params.push(batchTag);
      p++;
    }
    if (supplierId) {
      conds.push(`fr.supplier_id = $${p}`);
      params.push(supplierId);
      p++;
    }
    if (warehouseId) {
      conds.push(`fr.warehouse_id = $${p}`);
      params.push(warehouseId);
      p++;
    }

    const pool = getPool();

    // Resolve "آخر فاتورة شراء" lazily so the screen can default to that filter.
    let resolvedInvoiceId: string | null = null;
    if (purchaseInvoiceIdRaw) {
      if (!z.string().uuid().safeParse(purchaseInvoiceIdRaw).success) {
        return sendError(reply, 400, 'معرّف فاتورة الشراء غير صالح', 'VALIDATION');
      }
      resolvedInvoiceId = purchaseInvoiceIdRaw;
    } else if (useLastInvoice) {
      const last = await pool.query<{ id: string }>(
        `SELECT pi.id FROM purchase_invoices pi
         WHERE pi.company_id = $1
           AND EXISTS (
             SELECT 1 FROM fabric_rolls fr
             WHERE fr.company_id = pi.company_id AND fr.purchase_invoice_id = pi.id
           )
         ORDER BY pi.invoice_date DESC, pi.created_at DESC
         LIMIT 1`,
        [companyId],
      );
      resolvedInvoiceId = last.rows[0]?.id ?? null;
    }

    if (resolvedInvoiceId) {
      conds.push(`fr.purchase_invoice_id = $${p}`);
      params.push(resolvedInvoiceId);
      p++;
    }

    const rows = await pool.query(
      `SELECT
         fi.id AS item_id,
         fi.name AS item_name,
         fi.internal_code,
         fi.default_selling_price,
         fi.default_selling_currency_code,
         COUNT(fr.id)::int AS roll_count,
         COUNT(DISTINCT fr.color_id)::int AS color_count,
         COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN 0 ELSE fr.length_m END), 0)::numeric AS total_meters,
         COALESCE(SUM(COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg, 0)), 0)::numeric AS total_kg,
         COUNT(fr.id) FILTER (WHERE fr.entry_basis='WEIGHT')::int AS weight_roll_count,
         COALESCE(SUM(fr.actual_weight_kg) FILTER (WHERE fr.entry_basis='WEIGHT'), 0)::numeric AS weight_kg,
         COALESCE(AVG(fr.unit_cost) FILTER (WHERE fr.unit_cost IS NOT NULL), 0)::numeric AS avg_unit_cost,
         COALESCE(MIN(fr.unit_cost) FILTER (WHERE fr.unit_cost IS NOT NULL), 0)::numeric AS min_unit_cost,
         COALESCE(MAX(fr.unit_cost) FILTER (WHERE fr.unit_cost IS NOT NULL), 0)::numeric AS max_unit_cost,
         COUNT(fr.id) FILTER (WHERE fr.status = 'AVAILABLE')::int AS available_roll_count,
         (
           SELECT pi2.id FROM fabric_rolls fr2
           INNER JOIN purchase_invoices pi2 ON pi2.id = fr2.purchase_invoice_id
           WHERE fr2.company_id = fi.company_id AND fr2.item_id = fi.id
             AND fr2.purchase_invoice_id IS NOT NULL
           ORDER BY pi2.invoice_date DESC, pi2.created_at DESC
           LIMIT 1
         ) AS last_purchase_invoice_id,
         (
           SELECT pi2.invoice_no FROM fabric_rolls fr2
           INNER JOIN purchase_invoices pi2 ON pi2.id = fr2.purchase_invoice_id
           WHERE fr2.company_id = fi.company_id AND fr2.item_id = fi.id
             AND fr2.purchase_invoice_id IS NOT NULL
           ORDER BY pi2.invoice_date DESC, pi2.created_at DESC
           LIMIT 1
         ) AS last_purchase_invoice_no,
         (
           SELECT pi2.invoice_date FROM fabric_rolls fr2
           INNER JOIN purchase_invoices pi2 ON pi2.id = fr2.purchase_invoice_id
           WHERE fr2.company_id = fi.company_id AND fr2.item_id = fi.id
             AND fr2.purchase_invoice_id IS NOT NULL
           ORDER BY pi2.invoice_date DESC, pi2.created_at DESC
           LIMIT 1
         ) AS last_purchase_invoice_date
       FROM fabric_rolls fr
       INNER JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
       WHERE ${conds.join(' AND ')}
       GROUP BY fi.id, fi.name, fi.internal_code, fi.default_selling_price, fi.default_selling_currency_code
       ORDER BY fi.name ASC
       LIMIT 500`,
      params,
    );
    return reply.send({
      ok: true,
      data: rows.rows,
      resolvedPurchaseInvoiceId: resolvedInvoiceId,
    });
  });

  // C-046: السعر العام للخامة، لمن يرى التكاليف فقط
  app.get('/general-costs', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canSeeInventoryCost(req.user) && !(await canEditGeneralCost(req.user!))) return sendError(reply, 403, 'لا تملك صلاحية عرض التكاليف', 'FORBIDDEN');
    const q = z.object({ search: z.string().max(120).optional().default(''), missing: z.enum(['0', '1']).optional() }).safeParse(req.query);
    if (!q.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    return reply.send({ ok: true, data: { ...(await listGeneralFabricCosts(getPool(), req.user!.companyId, q.data.search, q.data.missing === '1')), canEdit: await canEditGeneralCost(req.user!) } });
  });
  app.get('/general-costs/:itemId/history', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canSeeInventoryCost(req.user) && !(await canEditGeneralCost(req.user!))) return sendError(reply, 403, 'لا تملك صلاحية عرض التكاليف', 'FORBIDDEN');
    const p = z.object({ itemId: z.string().uuid() }).safeParse(req.params);
    if (!p.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    return reply.send({ ok: true, data: await generalFabricCostHistory(getPool(), req.user!.companyId, p.data.itemId) });
  });
  app.post('/general-costs/set', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!(await canEditGeneralCost(req.user!))) return sendError(reply, 403, GENERAL_COST_DENIED, 'FORBIDDEN');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const data = await setGeneralFabricCost(client, req.user!.companyId, req.user!.sub, req.body);
      await client.query('COMMIT');
      return reply.send({ ok: true, data });
    } catch (e) {
      await client.query('ROLLBACK');
      if (e instanceof z.ZodError) return sendError(reply, 400, e.errors[0]?.message || ArabicErrors.validation, 'VALIDATION');
      const code = (e as { code?: string }).code;
      if (code === 'NOT_FOUND') return sendError(reply, 404, (e as Error).message, code);
      if (code === 'VALIDATION') return sendError(reply, 400, (e as Error).message, code);
      throw e;
    } finally {
      client.release();
    }
  });

  app.patch('/bulk-pricing', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const parsed = bulkPricingSchema.safeParse(req.body);
    if (!parsed.success) {
      const first = parsed.error.errors[0]?.message;
      return sendError(reply, 400, first || ArabicErrors.validation, 'VALIDATION');
    }
    const {
      itemId,
      unitCost,
      sellingPrice,
      sellingCurrencyCode,
      onlyAvailable,
      batchTag,
      supplierId,
      warehouseId,
      purchaseInvoiceId,
      cascadeToInvoices,
    } = parsed.data;

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      let updatedRollCount = 0;
      const updatedDraftInvoiceIds = new Set<string>();
      const affectedConfirmedInvoiceIds = new Set<string>();
      let updatedDraftInvoices = 0;
      let updatedDraftVouchers = 0;
      let updatedConfirmedInvoices = 0;
      let repostedGlEntries = 0;

      // ── 1) Update unit_cost on rolls (when provided) ───────────────────────
      if (unitCost != null) {
        // Build the filter clause without unitCost so we can safely reuse it
        // in queries that don't bind unit_cost (SELECT). Always prefix columns
        // with `fr.` so the same WHERE is JOIN-safe (purchase_invoices also
        // has company_id).
        const filterConds = ['fr.company_id = $1', 'fr.item_id = $2'];
        const filterParams: unknown[] = [companyId, itemId];
        let p = 3;
        if (onlyAvailable) filterConds.push("fr.status = 'AVAILABLE'");
        if (batchTag) { filterConds.push(`fr.batch_no = $${p}`); filterParams.push(batchTag); p++; }
        if (supplierId) { filterConds.push(`fr.supplier_id = $${p}`); filterParams.push(supplierId); p++; }
        if (warehouseId) { filterConds.push(`fr.warehouse_id = $${p}`); filterParams.push(warehouseId); p++; }
        if (purchaseInvoiceId) { filterConds.push(`fr.purchase_invoice_id = $${p}`); filterParams.push(purchaseInvoiceId); p++; }
        const filterWhere = filterConds.join(' AND ');

        // Collect DRAFT invoices that will be impacted before we mutate rolls.
        if (cascadeToInvoices) {
          const linked = await client.query<{ purchase_invoice_id: string; document_status: string }>(
            `SELECT DISTINCT fr.purchase_invoice_id, pi.document_status
             FROM fabric_rolls fr
             INNER JOIN purchase_invoices pi ON pi.id = fr.purchase_invoice_id
             WHERE ${filterWhere} AND fr.purchase_invoice_id IS NOT NULL`,
            filterParams,
          );
          for (const row of linked.rows) {
            if (row.document_status === 'DRAFT') {
              updatedDraftInvoiceIds.add(row.purchase_invoice_id);
            } else if (row.document_status === 'CONFIRMED') {
              affectedConfirmedInvoiceIds.add(row.purchase_invoice_id);
            }
          }
        }

        // توب يحمل السعر العام: السعر المُدخل هنا يصير سعره الخاص، والفرق يصل إلى ما بيع منه
        if (unitCost > 0) {
          const general = (await client.query<{ id: string }>(`SELECT fr.id FROM fabric_rolls fr WHERE ${filterWhere} AND fr.general_cost_item_id IS NOT NULL`, filterParams)).rows;
          if (general.length && !(await canEditGeneralCost(req.user!))) { await client.query('ROLLBACK'); return sendError(reply, 403, GENERAL_COST_DENIED, 'FORBIDDEN'); }
          await releaseGeneralCost(client, companyId, userId, general.map((r) => ({ rollId: r.id, newUnit: unitCost, currency: null })));
        } else filterConds.push('fr.general_cost_item_id IS NULL');

        // Append unitCost as the last placeholder for the UPDATE.
        const updateParams = [...filterParams, unitCost];
        const unitCostPlaceholder = `$${p}::numeric`;

        const rollResult = await client.query(
          `UPDATE fabric_rolls fr
           SET unit_cost = ${unitCostPlaceholder}, updated_at = now()
           WHERE ${filterConds.join(' AND ')}
           RETURNING fr.id`,
          updateParams,
        );
        updatedRollCount = rollResult.rowCount ?? 0;

        // ── 2) Cascade unit_cost into purchase_invoice_lines (DRAFT only) ───
        if (cascadeToInvoices && updatedDraftInvoiceIds.size > 0) {
          const draftIds = Array.from(updatedDraftInvoiceIds);

          // Update line unit_cost and recompute line_total = quantity * unit_cost.
          await client.query(
            `UPDATE purchase_invoice_lines pil
             SET unit_cost = $3::numeric,
                 line_total = ROUND(pil.quantity * $3::numeric, 2)
             FROM fabric_rolls fr, purchase_invoices pi
             WHERE pil.company_id = $1
               AND pil.fabric_item_id = $2
               AND pil.invoice_id = ANY($4::uuid[])
               AND pi.id = pil.invoice_id
               AND pi.document_status = 'DRAFT'
               AND fr.id = pil.fabric_roll_id
               AND fr.company_id = pil.company_id`,
            [companyId, itemId, unitCost, draftIds],
          );

          // Recompute invoice totals (subtotal/total) from the lines for each impacted DRAFT invoice.
          const recompute = await client.query<{ id: string }>(
            `WITH new_totals AS (
               SELECT pil.invoice_id, COALESCE(SUM(pil.line_total), 0)::numeric AS new_total
               FROM purchase_invoice_lines pil
               WHERE pil.company_id = $1 AND pil.invoice_id = ANY($2::uuid[])
               GROUP BY pil.invoice_id
             )
             UPDATE purchase_invoices pi
             SET subtotal = nt.new_total,
                 total_amount = (nt.new_total - pi.discount_total + pi.tax_total),
                 remaining_amount = GREATEST(0, (nt.new_total - pi.discount_total + pi.tax_total) - pi.paid_amount),
                 payment_status = CASE
                   WHEN (nt.new_total - pi.discount_total + pi.tax_total) <= 0 THEN 'paid'
                   WHEN pi.paid_amount >= (nt.new_total - pi.discount_total + pi.tax_total) THEN 'paid'
                   WHEN pi.paid_amount > 0 THEN 'partial'
                   ELSE 'unpaid'
                 END,
                 subtotal_usd = ROUND(nt.new_total / NULLIF(pi.exchange_rate_to_usd, 0), 2),
                 total_amount_usd = ROUND((nt.new_total - pi.discount_total + pi.tax_total) / NULLIF(pi.exchange_rate_to_usd, 0), 2),
                 remaining_amount_usd = ROUND(GREATEST(0, (nt.new_total - pi.discount_total + pi.tax_total) - pi.paid_amount) / NULLIF(pi.exchange_rate_to_usd, 0), 2),
                 updated_at = now()
             FROM new_totals nt
             WHERE pi.id = nt.invoice_id
               AND pi.company_id = $1
               AND pi.document_status = 'DRAFT'
             RETURNING pi.id`,
            [companyId, draftIds],
          );
          updatedDraftInvoices = recompute.rowCount ?? 0;

          // ── 3) Cascade into DRAFT vouchers linked to those invoices ───────
          // We only adjust DRAFT vouchers; confirmed vouchers have GL postings.
          const voucherResult = await client.query(
            `UPDATE vouchers v
             SET amount = pi.total_amount,
                 updated_at = now()
             FROM purchase_invoices pi
             WHERE pi.id = ANY($2::uuid[])
               AND pi.company_id = $1
               AND v.id = pi.payment_voucher_id
               AND v.company_id = $1
               AND v.status = 'DRAFT'`,
            [companyId, draftIds],
          );
          updatedDraftVouchers = voucherResult.rowCount ?? 0;
        }

        // ── 4) Cascade into CONFIRMED invoices (auto repost GL) ─────────────
        // For each impacted CONFIRMED invoice we:
        //   a) Update its lines (unit_cost + line_total)
        //   b) Recompute header totals (and remaining/payment_status against
        //      the existing paid_amount — confirmed vouchers are NOT modified)
        //   c) Reverse the existing GL journal entry, delete the pair
        //      (original + reversal) so postPurchaseInvoiceToGl can re-post
        //      with the new total, keeping the ledger balanced.
        if (cascadeToInvoices && affectedConfirmedInvoiceIds.size > 0) {
          const confirmedIds = Array.from(affectedConfirmedInvoiceIds);

          // a) Update lines on CONFIRMED invoices
          await client.query(
            `UPDATE purchase_invoice_lines pil
             SET unit_cost = $3::numeric,
                 line_total = ROUND(pil.quantity * $3::numeric, 2)
             FROM fabric_rolls fr, purchase_invoices pi
             WHERE pil.company_id = $1
               AND pil.fabric_item_id = $2
               AND pil.invoice_id = ANY($4::uuid[])
               AND pi.id = pil.invoice_id
               AND pi.document_status = 'CONFIRMED'
               AND fr.id = pil.fabric_roll_id
               AND fr.company_id = pil.company_id`,
            [companyId, itemId, unitCost, confirmedIds],
          );

          // b) Recompute header totals on CONFIRMED invoices and return the
          //    fields we need to re-post the GL entry.
          const recomputeConfirmed = await client.query<{
            id: string;
            invoice_no: string;
            invoice_date: string | Date;
            supplier_id: string;
            currency_code: string;
            total_amount_usd: string | number | null;
          }>(
            `WITH new_totals AS (
               SELECT pil.invoice_id, COALESCE(SUM(pil.line_total), 0)::numeric AS new_total
               FROM purchase_invoice_lines pil
               WHERE pil.company_id = $1 AND pil.invoice_id = ANY($2::uuid[])
               GROUP BY pil.invoice_id
             )
             UPDATE purchase_invoices pi
             SET subtotal = nt.new_total,
                 total_amount = (nt.new_total - pi.discount_total + pi.tax_total),
                 remaining_amount = GREATEST(0, (nt.new_total - pi.discount_total + pi.tax_total) - pi.paid_amount),
                 payment_status = CASE
                   WHEN (nt.new_total - pi.discount_total + pi.tax_total) <= 0 THEN 'paid'
                   WHEN pi.paid_amount >= (nt.new_total - pi.discount_total + pi.tax_total) THEN 'paid'
                   WHEN pi.paid_amount > 0 THEN 'partial'
                   ELSE 'unpaid'
                 END,
                 subtotal_usd = ROUND(nt.new_total / NULLIF(pi.exchange_rate_to_usd, 0), 2),
                 total_amount_usd = ROUND((nt.new_total - pi.discount_total + pi.tax_total) / NULLIF(pi.exchange_rate_to_usd, 0), 2),
                 remaining_amount_usd = ROUND(GREATEST(0, (nt.new_total - pi.discount_total + pi.tax_total) - pi.paid_amount) / NULLIF(pi.exchange_rate_to_usd, 0), 2),
                 updated_at = now()
             FROM new_totals nt
             WHERE pi.id = nt.invoice_id
               AND pi.company_id = $1
               AND pi.document_status = 'CONFIRMED'
             RETURNING pi.id, pi.invoice_no, pi.invoice_date, pi.supplier_id,
                       pi.currency_code, pi.total_amount_usd`,
            [companyId, confirmedIds],
          );
          updatedConfirmedInvoices = recomputeConfirmed.rowCount ?? 0;

          // c) Reverse + delete pair + re-post for each affected CONFIRMED invoice.
          for (const inv of recomputeConfirmed.rows) {
            const invId = inv.id;
            const invNo = String(inv.invoice_no);

            // c.1) Reverse existing GL (no-op if no original entry exists,
            //      e.g. invoice was originally confirmed with total=0).
            await reversePurchaseInvoiceGl(client, {
              companyId,
              purchaseInvoiceId: invId,
              invoiceNo: invNo,
              userId,
            });

            // c.2) Delete the reversal first (FK reversed_entry_id references
            //      the original), then the original entry. journal_lines are
            //      removed by ON DELETE CASCADE.
            await client.query(
              `DELETE FROM journal_entries
               WHERE company_id = $1
                 AND source_id = $2
                 AND source_type = 'PURCHASE_INVOICE_REVERSAL'`,
              [companyId, invId],
            );
            await client.query(
              `DELETE FROM journal_entries
               WHERE company_id = $1
                 AND source_id = $2
                 AND source_type = 'PURCHASE_INVOICE'`,
              [companyId, invId],
            );

            // c.3) Re-post with the new total (only if > 0).
            const newTotalUsd = Number(inv.total_amount_usd ?? 0);
            if (newTotalUsd > 0) {
              const entryDate =
                inv.invoice_date instanceof Date
                  ? inv.invoice_date.toISOString().slice(0, 10)
                  : String(inv.invoice_date).slice(0, 10);
              await postPurchaseInvoiceToGl(client, {
                companyId,
                purchaseInvoiceId: invId,
                invoiceNo: invNo,
                invoiceDate: entryDate,
                supplierId: String(inv.supplier_id),
                totalAmountUsd: newTotalUsd,
                currencyCode: String(inv.currency_code),
                userId,
              });
              repostedGlEntries++;
            }
          }
        }
      }

      // ── 4) Update default_selling_price on the fabric_item (when provided) ─
      let updatedSellingPriceOnItem = false;
      if (sellingPrice != null) {
        const sellRes = await client.query(
          `UPDATE fabric_items
           SET default_selling_price = $3,
               default_selling_currency_code = COALESCE($4, default_selling_currency_code),
               updated_at = now()
           WHERE company_id = $1 AND id = $2
           RETURNING id`,
          [companyId, itemId, sellingPrice, sellingCurrencyCode?.toUpperCase() ?? null],
        );
        updatedSellingPriceOnItem = (sellRes.rowCount ?? 0) > 0;
      }

      await client.query('COMMIT');
      return reply.send({
        ok: true,
        data: {
          updatedCount: updatedRollCount,
          updatedSellingPriceOnItem,
          updatedDraftInvoices,
          updatedDraftVouchers,
          updatedConfirmedInvoices,
          repostedGlEntries,
          // Back-compat: keep the field but always 0 now that confirmed
          // invoices are auto-updated. UI can stop showing the "skipped" hint.
          skippedConfirmedInvoices: 0,
        },
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => { /* ignore */ });
      if (sendKnownRefusal(err, reply)) return reply;
      const msg = err instanceof Error ? err.message : String(err);
      return sendError(reply, 500, `فشل حفظ التسعير الجماعي: ${msg}`, 'INTERNAL');
    } finally {
      client.release();
    }
  });

  // ── B. Get single roll with recent movements ──────────────────────────────
  app.post('/bulk-pricing/finalize-purchase', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const parsed = finalizeBulkPurchaseSchema.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const { batchTag, supplierId, warehouseId, currencyCode } = parsed.data;
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const supplier = await client.query<{ id: string; name: string }>(
        `SELECT id, name FROM suppliers WHERE id = $1 AND company_id = $2 AND is_active = true`,
        [supplierId, companyId],
      );
      if (!supplier.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'المورد غير موجود أو غير فعال', 'NOT_FOUND');
      }

      const params: unknown[] = [companyId, supplierId, batchTag];
      let warehouseClause = '';
      if (warehouseId) {
        params.push(warehouseId);
        warehouseClause = `AND fr.warehouse_id = $${params.length}`;
      }

      const rollRows = await client.query<{
        id: string;
        item_id: string;
        warehouse_id: string;
        warehouse_name: string | null;
        item_name: string;
        entry_basis: string;
        barcode: string;
        mixed_units: boolean;
        length_m: string;
        unit_cost: string | null;
      }>(
        `SELECT fr.id, fr.item_id, fr.warehouse_id, w.name AS warehouse_name, fr.entry_basis, fr.barcode, ${unitChangedAfterConsumptionSql('fr')} AS mixed_units,
                -- المستلَم لا الباقي (C-118)؛ قطع القص المخزني والفحص تحمل رقم الدفعة نفسه فلها أسطرها
                fi.name AS item_name, ${receivedLengthWithoutSplitsSql('fr')} AS length_m,
                -- السعر العام للخامة ليس سعر المورد: لا تُنشأ منه فاتورة شراء
                CASE WHEN fr.general_cost_item_id IS NULL THEN fr.unit_cost END AS unit_cost
         FROM fabric_rolls fr
         INNER JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
         LEFT JOIN warehouses w ON w.id = fr.warehouse_id
         WHERE fr.company_id = $1
           AND fr.supplier_id = $2
           AND fr.batch_no = $3
           AND fr.purchase_invoice_no IS NULL
           ${warehouseClause}
         ORDER BY fi.name, fr.created_at`,
        params,
      );

      const mixed = rollRows.rows.find((r) => r.mixed_units);
      if (mixed) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, `التوب ${mixed.barcode} غُيّرت وحدته بعد أن قُصّ أو بيع منه، فلا تُعرف كميته المستلَمة. تراجع عن تغيير الوحدة أولاً`, 'INVALID_STATE');
      }

      const lines = rollRows.rows
        .map((r) => {
          const quantity = Number(r.length_m) || 0;
          const unitPrice = Number(r.unit_cost) || 0;
          const lineTotal = Math.round(quantity * unitPrice * 100) / 100;
          return {
            fabricRollId: r.id,
            fabricItemId: r.item_id,
            warehouseId: r.warehouse_id,
            description: r.item_name,
            quantity,
            ...(r.entry_basis === 'WEIGHT' ? { unit: 'kg' as const, commodityType: 'FABRIC' as const, materialKind: 'FABRIC' as const } : { unit: 'meter' as const }),
            unitPrice,
            lineDiscount: 0,
            lineTax: 0,
            lineTotal,
            metadata: { source: 'STOCK_IMPORT_BULK_PRICING', batchTag },
          };
        })
        .filter((line) => line.quantity > 0 && line.unitPrice > 0 && line.lineTotal > 0);

      const totalAmount = Math.round(lines.reduce((sum, line) => sum + line.lineTotal, 0) * 100) / 100;
      if (lines.length === 0 || totalAmount <= 0) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'لا توجد أثواب مسعرة قابلة لإنشاء فاتورة شراء لهذه الدفعة', 'VALIDATION');
      }

      const firstWarehouseId = warehouseId || rollRows.rows[0]?.warehouse_id || null;
      const firstWarehouseName = rollRows.rows.find((row) => row.warehouse_id === firstWarehouseId)?.warehouse_name
        || rollRows.rows[0]?.warehouse_name
        || null;

      const invoice = await createPurchaseInvoice(client, companyId, userId, {
        invoiceNo: 'AUTO',
        invoiceDate: todayYmd(),
        supplierId,
        warehouseId: firstWarehouseId,
        warehouseLabel: firstWarehouseName,
        currencyCode: currencyCode || 'USD',
        exchangeRateToUsd: (currencyCode || 'USD').toUpperCase() === 'USD' ? 1 : undefined,
        notes: `فاتورة شراء مولدة من تسعير دفعة استيراد مخزون: ${batchTag}`,
        subtotal: totalAmount,
        discountTotal: 0,
        taxTotal: 0,
        totalAmount,
        paidAmount: 0,
        remainingAmount: totalAmount,
        paymentStatus: 'unpaid',
        lines,
        confirm: false,
      });

      await confirmPurchaseInvoice(client, companyId, userId, invoice.id, { skipStockMovement: true });
      await client.query('COMMIT');
      return reply.send({
        ok: true,
        data: {
          invoiceId: invoice.id,
          invoiceNo: invoice.invoiceNo,
          supplierId,
          supplierName: supplier.rows[0].name,
          batchTag,
          rollCount: lines.length,
          totalAmount,
        },
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => { /* ignore */ });
      if (sendKnownRefusal(err, reply)) return reply;
      const msg = err instanceof Error ? err.message : String(err);
      return sendError(reply, 500, `فشل إنشاء فاتورة الشراء بعد التسعير: ${msg}`, 'INTERNAL');
    } finally {
      client.release();
    }
  });

  /** N-0232: بحث موحّد لحالة الخامات في المخزون وشجرة التصنيفات وسجل الحركات (قراءة فقط). */
  app.get('/taxonomy-search-status', { preHandler: authenticateRequest }, async (req, reply) => {
    const parsed = z.object({
      search: z.string().max(160).optional().default(''),
      warehouseId: z.string().uuid().optional().or(z.literal('')),
      stage: z.enum(['RAW', 'FINISHED']).optional().or(z.literal('')),
      scope: z.enum(['available', 'sold', 'inactive', 'all']).optional(),
      colorId: z.string().max(400).optional(),
      lotNo: z.string().max(120).optional(),
      season: z.string().max(40).optional(),
      patternId: z.string().max(80).optional(),
      limit: z.coerce.number().int().min(1).max(100).optional(),
    }).safeParse(req.query);
    if (!parsed.success) {
      return sendError(reply, 400, 'معايير البحث غير صالحة', 'VALIDATION');
    }
    const q = parsed.data;
    const data = await searchRollsTaxonomyStatus(getPool(), req.user!.companyId, {
      search: q.search,
      warehouseId: q.warehouseId || null,
      stage: q.stage || null,
      scope: q.scope ?? 'available',
      colorId: q.colorId?.trim() || null,
      lotNo: q.lotNo?.trim() || null,
      season: q.season?.trim() || null,
      patternId: q.patternId?.trim() || null,
      authorizedWarehouseIds: req.user!.warehouseIds ?? null,
      limit: q.limit,
    });
    return reply.send({ ok: true, data });
  });

  /** N-0234: معاينة وتنفيذ التعطيل الجماعي أو إعادة التفعيل للأتواب (ذري بالكامل + سبب إلزامي + سجل تدقيق). */
  const bulkStatusPreviewSchema = z.object({
    rollIds: z.array(z.string().uuid('معرّف التوب غير صالح')).min(1, 'يجب تحديد توب واحد على الأقل').max(500),
    action: z.enum(['DEACTIVATE', 'REACTIVATE']),
  });
  const bulkStatusApplySchema = bulkStatusPreviewSchema.extend({
    reason: z.string().trim().min(3, 'سبب العملية إلزامي (3 أحرف على الأقل)').max(500, 'السبب طويل جداً'),
  });

  app.post('/bulk-status/preview', { preHandler: authenticateRequest }, async (req, reply) => {
    const parsed = bulkStatusPreviewSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, parsed.error.issues[0]?.message ?? 'بيانات غير صالحة', 'VALIDATION');
    }
    try {
      const data = await previewBulkRollStatusChange(getPool(), req.user!.companyId, {
        rollIds: parsed.data.rollIds,
        action: parsed.data.action,
        authorizedWarehouseIds: req.user!.warehouseIds ?? null,
      });
      return reply.send({ ok: true, data });
    } catch (err) {
      if (err instanceof BulkRollStatusError) {
        return reply.status(err.statusCode).send({ ok: false, error: { code: err.code, message: err.message }, preview: err.preview });
      }
      throw err;
    }
  });

  app.post('/bulk-status', { preHandler: authenticateRequest }, async (req, reply) => {
    const parsed = bulkStatusApplySchema.safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, parsed.error.issues[0]?.message ?? 'بيانات غير صالحة', 'VALIDATION');
    }
    try {
      const data = await applyBulkRollStatusChange(
        getPool(),
        req.user!.companyId,
        { userId: req.user!.sub, username: req.user!.username },
        {
          rollIds: parsed.data.rollIds,
          action: parsed.data.action,
          reason: parsed.data.reason,
          authorizedWarehouseIds: req.user!.warehouseIds ?? null,
        },
      );
      return reply.send({ ok: true, data });
    } catch (err) {
      if (err instanceof BulkRollStatusError) {
        return reply.status(err.statusCode).send({ ok: false, error: { code: err.code, message: err.message }, preview: err.preview });
      }
      throw err;
    }
  });

  app.get('/bulk-status/audit', { preHandler: authenticateRequest }, async (req, reply) => {
    const q = req.query as { limit?: string };
    const limit = q.limit ? Number(q.limit) : 50;
    const data = await listBulkRollStatusAudit(getPool(), req.user!.companyId, req.user!.warehouseIds ?? null, limit);
    return reply.send({ ok: true, data });
  });

  app.get('/:id', { preHandler: [authenticateRequest, rollParamScopeGuard] }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();

    const rollRow = await pool.query(
      `SELECT ${ROLL_COLUMNS} ${ROLL_JOINS}
       WHERE fr.id = $1 AND fr.company_id = $2`,
      [id, companyId],
    );
    if (!rollRow.rows.length) return sendError(reply, 404, 'الثوب غير موجود', 'NOT_FOUND');

    const movRows = await pool.query(
      `SELECT im.*,
              fw.name AS from_warehouse_name, tw.name AS to_warehouse_name,
              fl.name AS from_location_name,  tl.name AS to_location_name,
              u.full_name AS created_by_name
       FROM inventory_movements im
       LEFT JOIN warehouses w  ON false
       LEFT JOIN warehouses fw ON fw.id = im.from_warehouse_id
       LEFT JOIN warehouses tw ON tw.id = im.to_warehouse_id
       LEFT JOIN warehouse_locations fl ON fl.id = im.from_location_id
       LEFT JOIN warehouse_locations tl ON tl.id = im.to_location_id
       LEFT JOIN users u ON u.id = im.created_by_user_id
       WHERE im.roll_id = $1
       ORDER BY im.created_at DESC LIMIT 50`,
      [id],
    );

    return reply.send({
      ok: true,
      data: redactRollCost(req.user, sanitizeRollDtoRow({ ...rollRow.rows[0], movements: movRows.rows })),
    });
  });

  // ── B2. Patch missing physical fields (invoice-safe completion) ───────────
  app.patch('/:id/missing-fields', { preHandler: [authenticateRequest, rollParamScopeGuard] }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    if (!z.string().uuid().safeParse(id).success) {
      return sendError(reply, 400, 'معرّف الرول غير صالح', 'VALIDATION');
    }
    const parsed = missingRollFieldsSchema.safeParse(req.body);
    if (!parsed.success) {
      const flat = parsed.error.flatten();
      const fieldErr =
        flat.fieldErrors.lengthMeters?.[0] ||
        flat.fieldErrors.weightKg?.[0] ||
        flat.formErrors[0] ||
        ArabicErrors.validation;
      return sendError(reply, 400, fieldErr, 'VALIDATION');
    }
    const { lengthMeters, weightKg } = parsed.data;
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const lock = await client.query<{
        length_m: string;
        status: string;
        width_cm: string | null;
        gsm: string | null;
        calculated_weight_kg: string | null;
        actual_weight_kg: string | null;
      }>(
        `SELECT length_m, status, width_cm, gsm, calculated_weight_kg, actual_weight_kg
         FROM fabric_rolls WHERE id=$1 AND company_id=$2 FOR UPDATE`,
        [id, companyId],
      );
      if (!lock.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'الرول غير موجود أو لا يتبع هذه الشركة', 'NOT_FOUND');
      }
      const row = lock.rows[0];

      let newLength: number | null = null;
      let newCalcWt: number | null = null;
      let newActualWt: number | null = null;

      if (lengthMeters != null) {
        if (row.status === 'SOLD' || row.status === 'INACTIVE') {
          await client.query('ROLLBACK');
          return sendError(reply, 400, 'لا يمكن تعبئة طول رول مباع أو غير نشط من الفاتورة', 'FIELD_EXISTS');
        }
        if (!rollLengthIsFillableDb(row.length_m)) {
          await client.query('ROLLBACK');
          return sendError(reply, 400, 'لا يمكن تعديل طول الرول من الفاتورة لأنه موجود مسبقاً في المخزون', 'FIELD_EXISTS');
        }
        newLength = lengthMeters;
        const w = row.width_cm != null ? Number(row.width_cm) : null;
        const g = row.gsm != null ? Number(row.gsm) : null;
        newCalcWt = calcWeight(newLength, w, g);
      }

      if (weightKg != null) {
        if (row.status === 'SOLD' || row.status === 'INACTIVE') {
          await client.query('ROLLBACK');
          return sendError(reply, 400, 'لا يمكن إدخال وزن لتوب مباع أو غير نشط', 'FIELD_EXISTS');
        }
        if (!rollActualWeightIsFillableDb(row.actual_weight_kg)) {
          await client.query('ROLLBACK');
          return sendError(reply, 400, 'لا يمكن تعديل وزن الرول من الفاتورة لأنه موجود مسبقاً في المخزون', 'FIELD_EXISTS');
        }
        newActualWt = weightKg;
      }

      const sets: string[] = ['updated_at = now()'];
      const params: unknown[] = [id, companyId];
      let p = 3;
      if (newLength != null) {
        sets.push(`length_m = $${p++}`);
        params.push(newLength);
        sets.push(`calculated_weight_kg = $${p++}`);
        params.push(newCalcWt);
      }
      if (newActualWt != null) {
        sets.push(`actual_weight_kg = $${p++}`);
        params.push(newActualWt);
      }

      await client.query(
        `UPDATE fabric_rolls SET ${sets.join(', ')} WHERE id=$1 AND company_id=$2`,
        params,
      );
      if (newActualWt != null || newLength != null) {
        await client.query(
          `INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details)
           VALUES($1,$2,'ROLL_MISSING_FIELD_FILLED','fabric_roll',$3,$4::jsonb)`,
          [companyId, req.user!.sub, id, JSON.stringify({ lengthM: newLength, actualWeightKg: newActualWt })],
        );
      }
      await client.query('COMMIT');

      const fullRow = await pool.query(
        `SELECT ${ROLL_COLUMNS} ${ROLL_JOINS} WHERE fr.id=$1 AND fr.company_id=$2`,
        [id, companyId],
      );
      return reply.send({
        ok: true,
        applied: true,
        message: 'تم تحديث بيانات الرول في المخزون',
        data: sanitizeRollDtoRow(fullRow.rows[0]),
      });
    } catch (e) {
      try {
        await client.query('ROLLBACK');
      } catch {
        /* ignore */
      }
      throw e;
    } finally {
      client.release();
    }
  });

  // ── C. Create roll ───────────────────────────────────────────────────────
  app.post('/', { preHandler: [authenticateRequest, bodyWarehouseGuard('warehouseId')] }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const parsed = createRollSchema.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    // توب مُدخل بالوزن: كميته الكيلوغرامات نفسها (عمود length_m يحمل الكمية بوحدة التوب = كغ)، والعرض/gsm معلومات فقط لا معادلة
    if (d.entryBasis === 'WEIGHT') {
      if (!(Number(d.actualWeightKg) > 0)) return sendError(reply, 400, 'الوزن مطلوب للتوب المُدخل بالوزن', 'VALIDATION');
      d.lengthM = Number(d.actualWeightKg);
    } else if (!(Number(d.lengthM) > 0)) {
      return sendError(reply, 400, 'طول التوب يجب أن يكون أكبر من صفر', 'VALIDATION');
    }

    const pool = getPool();

    // Validate item belongs to company
    const itemCheck = await pool.query(
      'SELECT id, fabric_stage FROM fabric_items WHERE id=$1 AND company_id=$2',
      [d.itemId, companyId],
    );
    if (!itemCheck.rows.length) return sendError(reply, 404, 'الخامة غير موجودة', 'NOT_FOUND');
    // نوع الخامة (خام/جاهز) يجب أن يوافق نوع المستودع، وإلا يلزم تأكيد صريح بصلاحية
    const resolvedStage = await resolveEntryStage(pool, companyId, {
      warehouseId: d.warehouseId,
      requested: itemCheck.rows[0].fabric_stage,
      confirmMismatch: d.confirmStageMismatch === true && canTaxonomy(req.user, 'edit'),
    });
    const effectiveStage = resolvedStage.stage ?? resolvedStage.warehouseStage;
    if (effectiveStage && !itemCheck.rows[0].fabric_stage) {
      await pool.query(
        'UPDATE fabric_items SET fabric_stage=$3, updated_at=now() WHERE id=$1 AND company_id=$2 AND fabric_stage IS NULL',
        [d.itemId, companyId, effectiveStage],
      );
    }

    // Validate warehouse
    const whCheck = await pool.query(
      'SELECT id FROM warehouses WHERE id=$1 AND company_id=$2',
      [d.warehouseId, companyId],
    );
    if (!whCheck.rows.length) return sendError(reply, 404, 'المستودع غير موجود', 'NOT_FOUND');

    const badRef = await rollEntryReferenceError(pool, companyId, d);
    if (badRef) return sendError(reply, badRef.status, badRef.message, badRef.code);

    // Validate intake operation (must belong to company and still be open)
    let intakeOrderNo: string | null = null;
    if (d.intakeOperationId) {
      const opCheck = await pool.query(
        'SELECT id, status, order_no, warehouse_id FROM intake_operations WHERE id=$1 AND company_id=$2',
        [d.intakeOperationId, companyId],
      );
      if (!opCheck.rows.length) return sendError(reply, 404, 'عملية الإدخال غير موجودة', 'NOT_FOUND');
      if (opCheck.rows[0].status !== 'DRAFT') {
        return sendError(reply, 400, 'عملية الإدخال هذه مُنهاة مسبقاً', 'VALIDATION');
      }
      if (opCheck.rows[0].warehouse_id && opCheck.rows[0].warehouse_id !== d.warehouseId) {
        return sendError(
          reply,
          409,
          'مستودع التوب لا يطابق مستودع عملية الإدخال المحددة',
          'WAREHOUSE_MISMATCH',
        );
      }
      intakeOrderNo = String(opCheck.rows[0].order_no);
    }

    // Validate currency
    if (d.currencyCode) {
      const curCheck = await pool.query('SELECT code FROM currencies WHERE code=$1', [d.currencyCode]);
      if (!curCheck.rows.length) return sendError(reply, 404, 'العملة غير موجودة', 'NOT_FOUND');
    }

    // Resolve barcode
    let barcode: string | null | undefined = normalizeSevenDigitBarcode(d.barcode);
    const needGenerate = !barcode;

    // Calculate weight
    const calcWt = d.entryBasis === 'WEIGHT' ? null : calcWeight(d.lengthM, d.widthCm ?? null, d.gsm ?? null);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      // الباركود يُولَّد/يُفحص داخل معاملة الحفظ نفسها: قفل الباركود يبقى حتى COMMIT فلا يأخذ طلبان متزامنان الرقم نفسه
      if (needGenerate) {
        barcode = await generateBarcode(client, companyId);
      } else {
        const blocked = await barcodeSaveBlocker(client, companyId, barcode!, req.user!.sub);
        if (blocked) {
          await client.query('ROLLBACK');
          if (blocked.reason === 'RESERVED') return sendError(reply, 409, `الباركود ${barcode} محجوز لمستخدم آخر (شاشة مفتوحة عنده)؛ استعمل رقماً آخر أو اترك الخانة ليُولَّد تلقائياً`, 'BARCODE_RESERVED');
          if (blocked.reason === 'EXISTS') return sendError(reply, 409, `الباركود ${barcode} مستعمل فعلاً لتوب موجود${blocked.itemName ? ` (${blocked.itemName})` : ''} بطول ${blocked.lengthM} وحالته ${blocked.status}`, 'DUPLICATE');
          return sendError(reply, 409, `الباركود ${barcode} قيد الحفظ من عملية أخرى الآن؛ أعد المحاولة`, 'BARCODE_BUSY');
        }
      }

      const rollRow = await client.query(
        `INSERT INTO fabric_rolls
           (company_id, roll_no, barcode, item_id, color_id, variant_id, supplier_id,
            warehouse_id, location_id, length_m, width_cm, gsm,
            calculated_weight_kg, actual_weight_kg, unit_cost, currency_code,
            batch_no, lot_no, container_no, purchase_invoice_no, supplier_roll_ref,
            notes, created_by_user_id, intake_operation_id, entry_basis)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)
         RETURNING *`,
        [
          companyId, d.rollNo ?? null, barcode, d.itemId,
          d.colorId ?? null, d.variantId ?? null, d.supplierId ?? null,
          d.warehouseId, d.locationId ?? null,
          d.lengthM, d.widthCm ?? null, d.gsm ?? null,
          calcWt, d.actualWeightKg ?? null, d.unitCost ?? null, d.currencyCode ?? null,
          d.batchNo?.trim() || null, d.lotNo?.trim() || null, d.containerNo ?? null,
          d.purchaseInvoiceNo ?? null, d.supplierRollRef ?? null,
          d.notes ?? null, userId, d.intakeOperationId ?? null, d.entryBasis === 'WEIGHT' && d.actualWeightKg ? 'WEIGHT' : 'LENGTH',
        ],
      );

      const roll = rollRow.rows[0];

      // reference_type/reference_id يُربطان هذه الحركة بعملية الإدخال عند
      // وجودها — بدونهما كانت هذه الحركة الوحيدة بلا أي أثر يربطها بمستندها
      // الأصلي ضمن جدول الحركات نفسه (الرابط الوحيد كان fabric_rolls.intake_operation_id).
      await client.query(
        `INSERT INTO inventory_movements
           (company_id, roll_id, movement_type, to_warehouse_id, to_location_id,
            new_status, notes, created_by_user_id, reference_type, reference_id, reference_no)
         VALUES ($1,$2,'MANUAL_CREATE',$3,$4,'AVAILABLE',$5,$6,$7,$8,$9)`,
        [
          companyId, roll.id, d.warehouseId, d.locationId ?? null, d.notes ?? null, userId,
          d.intakeOperationId ? 'INTAKE_OPERATION' : null,
          d.intakeOperationId ?? null,
          intakeOrderNo,
        ],
      );

      if (!d.purchaseInvoiceNo && Number(d.unitCost) > 0) {
        const qty = d.entryBasis === 'WEIGHT' ? Number(d.actualWeightKg) : Number(d.lengthM);
        const amount = qty * Number(d.unitCost);
        if (amount > 0) {
          const compCcyRow = await client.query<{ c: string | null }>('SELECT COALESCE(default_currency_code, base_currency_code) AS c FROM companies WHERE id=$1', [companyId]);
          const ccy = (d.currencyCode || compCcyRow.rows[0]?.c || 'USD').toUpperCase();
          await postOpeningRollToGl(client, {
            companyId,
            rollId: roll.id,
            barcode: String(roll.barcode),
            entryDate: todayYmd(),
            amount,
            currencyCode: ccy,
            userId,
          });
        }
      }

      await client.query('COMMIT');

      return reply.status(201).send({ ok: true, data: roll, calculatedWeightKg: calcWt });
    } catch (e) {
      await client.query('ROLLBACK');
      if ((e as { code?: string }).code === '23505')
        return sendError(reply, 409, 'باركود الثوب موجود مسبقاً', 'DUPLICATE');
      throw e;
    } finally {
      client.release();
    }
  });

  // ── C2. Atomic batch create rolls (N-0250: P0-01 / QA01-01/02/03) ─────────
  app.post('/batch', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const batchSchema = z.object({ rolls: z.array(createRollSchema).min(1).max(200) });
    const parsed = batchSchema.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const items = parsed.data.rolls;
    if (items.some((d) => !warehouseAllowed(req.user!.warehouseIds, d.warehouseId))) return sendError(reply, 403, WAREHOUSE_FORBIDDEN_MSG, 'FORBIDDEN');

    // 1) Pre-check positive length/weight & intra-batch duplicate barcodes
    const seenBarcodes = new Map<string, number>();
    for (let i = 0; i < items.length; i += 1) {
      const d = items[i];
      if (d.entryBasis === 'WEIGHT') {
        if (!(Number(d.actualWeightKg) > 0)) return sendError(reply, 400, `السطر ${i + 1}: الوزن مطلوب ويجب أن يكون أكبر من صفر`, 'VALIDATION');
        d.lengthM = Number(d.actualWeightKg);
      } else if (!(Number(d.lengthM) > 0)) {
        return sendError(reply, 400, `السطر ${i + 1}: طول التوب يجب أن يكون أكبر من صفر`, 'VALIDATION');
      }
      const raw = d.barcode?.trim() || '';
      if (raw) {
        const key = raw.toUpperCase();
        if (seenBarcodes.has(key)) {
          return sendError(reply, 409, `الباركود ${raw} مكرر داخل نفس الدفعة (السطر ${seenBarcodes.get(key)! + 1} و${i + 1})`, 'DUPLICATE_IN_BATCH');
        }
        seenBarcodes.set(key, i);
      }
    }

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const created: Array<Record<string, unknown>> = [];
      for (let i = 0; i < items.length; i += 1) {
        const d = items[i];
        const itemCheck = await client.query<{ id: string; fabric_stage: string | null }>(
          'SELECT id, fabric_stage FROM fabric_items WHERE id=$1 AND company_id=$2',
          [d.itemId, companyId],
        );
        if (!itemCheck.rows.length) {
          await client.query('ROLLBACK');
          return sendError(reply, 404, `السطر ${i + 1}: الخامة غير موجودة`, 'NOT_FOUND');
        }
        const resolvedStage = await resolveEntryStage(client, companyId, {
          warehouseId: d.warehouseId,
          requested: itemCheck.rows[0].fabric_stage,
          confirmMismatch: d.confirmStageMismatch === true && canTaxonomy(req.user, 'edit'),
        });
        const effectiveStage = resolvedStage.stage ?? resolvedStage.warehouseStage;
        if (effectiveStage && !itemCheck.rows[0].fabric_stage) {
          await client.query(
            'UPDATE fabric_items SET fabric_stage=$3, updated_at=now() WHERE id=$1 AND company_id=$2 AND fabric_stage IS NULL',
            [d.itemId, companyId, effectiveStage],
          );
        }

        const whCheck = await client.query('SELECT id FROM warehouses WHERE id=$1 AND company_id=$2', [d.warehouseId, companyId]);
        if (!whCheck.rows.length) {
          await client.query('ROLLBACK');
          return sendError(reply, 404, `السطر ${i + 1}: المستودع غير موجود`, 'NOT_FOUND');
        }
        const badRef = await rollEntryReferenceError(client, companyId, d);
        if (badRef) {
          await client.query('ROLLBACK');
          return sendError(reply, badRef.status, `السطر ${i + 1}: ${badRef.message}`, badRef.code);
        }
        if (d.intakeOperationId) {
          const opCheck = await client.query<{ status: string; warehouse_id: string | null }>(
            'SELECT status, warehouse_id FROM intake_operations WHERE id=$1 AND company_id=$2',
            [d.intakeOperationId, companyId],
          );
          if (!opCheck.rows.length) {
            await client.query('ROLLBACK');
            return sendError(reply, 404, `السطر ${i + 1}: عملية الإدخال غير موجودة`, 'NOT_FOUND');
          }
          if (opCheck.rows[0].status !== 'DRAFT') {
            await client.query('ROLLBACK');
            return sendError(reply, 400, `السطر ${i + 1}: عملية الإدخال هذه مُنهاة مسبقاً`, 'VALIDATION');
          }
          if (opCheck.rows[0].warehouse_id && opCheck.rows[0].warehouse_id !== d.warehouseId) {
            await client.query('ROLLBACK');
            return sendError(reply, 409, `السطر ${i + 1}: مستودع التوب لا يطابق مستودع عملية الإدخال المحددة`, 'WAREHOUSE_MISMATCH');
          }
        }

        let barcode = d.barcode?.trim() || null;
        if (!barcode) {
          barcode = await generateBarcode(client, companyId);
        } else {
          const blocked = await barcodeSaveBlocker(client, companyId, barcode, userId);
          if (blocked) {
            await client.query('ROLLBACK');
            if (blocked.reason === 'RESERVED') return sendError(reply, 409, `الباركود ${barcode} محجوز لمستخدم آخر`, 'BARCODE_RESERVED');
            if (blocked.reason === 'EXISTS') return sendError(reply, 409, `الباركود ${barcode} مستعمل فعلاً لتوب موجود`, 'DUPLICATE');
            return sendError(reply, 409, `الباركود ${barcode} قيد الحفظ من عملية أخرى الآن`, 'BARCODE_BUSY');
          }
        }

        const calcWt = d.entryBasis === 'WEIGHT' ? Number(d.actualWeightKg) : calcWeight(d.lengthM, d.widthCm ?? null, d.gsm ?? null);
        const rollRow = await client.query(
          `INSERT INTO fabric_rolls
             (company_id, roll_no, barcode, item_id, color_id, variant_id, supplier_id,
              warehouse_id, location_id, length_m, width_cm, gsm,
              calculated_weight_kg, actual_weight_kg, unit_cost, currency_code,
              batch_no, lot_no, container_no, purchase_invoice_no, supplier_roll_ref,
              notes, created_by_user_id, intake_operation_id, entry_basis)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25)
           RETURNING *`,
          [
            companyId, d.rollNo ?? null, barcode, d.itemId,
            d.colorId ?? null, d.variantId ?? null, d.supplierId ?? null,
            d.warehouseId, d.locationId ?? null,
            d.lengthM, d.widthCm ?? null, d.gsm ?? null,
            calcWt, d.actualWeightKg ?? null, d.unitCost ?? null, d.currencyCode ?? null,
            d.batchNo?.trim() || null, d.lotNo?.trim() || null, d.containerNo ?? null,
            d.purchaseInvoiceNo ?? null, d.supplierRollRef ?? null,
            d.notes ?? null, userId, d.intakeOperationId ?? null, d.entryBasis === 'WEIGHT' && d.actualWeightKg ? 'WEIGHT' : 'LENGTH',
          ],
        );
        const roll = rollRow.rows[0];
        await client.query(
          `INSERT INTO inventory_movements
             (company_id, roll_id, movement_type, to_warehouse_id, to_location_id,
              new_status, notes, created_by_user_id, reference_type, reference_id)
           VALUES ($1,$2,'MANUAL_CREATE',$3,$4,'AVAILABLE',$5,$6,$7,$8)`,
          [companyId, roll.id, d.warehouseId, d.locationId ?? null, d.notes ?? null, userId, d.intakeOperationId ? 'INTAKE_OPERATION' : null, d.intakeOperationId ?? null],
        );
        if (!d.purchaseInvoiceNo && Number(d.unitCost) > 0) {
          const qty = d.entryBasis === 'WEIGHT' ? Number(d.actualWeightKg) : Number(d.lengthM);
          const amount = qty * Number(d.unitCost);
          if (amount > 0) {
            const compCcyRow = await client.query<{ c: string | null }>('SELECT COALESCE(default_currency_code, base_currency_code) AS c FROM companies WHERE id=$1', [companyId]);
            const ccy = (d.currencyCode || compCcyRow.rows[0]?.c || 'USD').toUpperCase();
            await postOpeningRollToGl(client, {
              companyId,
              rollId: roll.id,
              barcode: String(roll.barcode),
              entryDate: todayYmd(),
              amount,
              currencyCode: ccy,
              userId,
            });
          }
        }
        created.push(roll);
      }
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: created, count: created.length });
    } catch (e) {
      await client.query('ROLLBACK');
      if ((e as { code?: string }).code === '23505') return sendError(reply, 409, 'باركود الثوب موجود مسبقاً', 'DUPLICATE');
      throw e;
    } finally {
      client.release();
    }
  });

  // ── D. Update roll metadata ───────────────────────────────────────────────
  app.put('/:id', { preHandler: [authenticateRequest, rollParamScopeGuard] }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = updateRollSchema.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    const pool = getPool();

    const existing = await pool.query<{
      item_id: string;
      warehouse_id: string;
      length_m: string;
      width_cm: string | null;
      gsm: string | null;
      status: string;
    }>(
      'SELECT item_id, warehouse_id, length_m, width_cm, gsm, status FROM fabric_rolls WHERE id=$1 AND company_id=$2',
      [id, companyId],
    );
    if (!existing.rows.length) return sendError(reply, 404, 'الثوب غير موجود', 'NOT_FOUND');

    const cur = existing.rows[0];

    if (d.itemId) {
      const itemCheck = await pool.query(
        'SELECT id FROM fabric_items WHERE id=$1 AND company_id=$2',
        [d.itemId, companyId],
      );
      if (!itemCheck.rows.length) return sendError(reply, 404, 'الخامة غير موجودة', 'NOT_FOUND');
    }

    if (d.colorId) {
      const colorCheck = await pool.query(
        'SELECT id FROM fabric_colors WHERE id=$1 AND (company_id=$2 OR company_id IS NULL)',
        [d.colorId, companyId],
      );
      if (!colorCheck.rows.length) return sendError(reply, 404, 'اللون غير موجود', 'NOT_FOUND');
    }

    const targetItemId = d.itemId ?? cur.item_id;
    if (d.variantId) {
      const varCheck = await pool.query(
        'SELECT id FROM fabric_item_variants WHERE id=$1 AND item_id=$2 AND company_id=$3',
        [d.variantId, targetItemId, companyId],
      );
      if (!varCheck.rows.length) return sendError(reply, 404, 'المتغير لا ينتمي لهذه الخامة', 'NOT_FOUND');
    }

    if (d.locationId) {
      const locCheck = await pool.query(
        'SELECT id FROM warehouse_locations WHERE id=$1 AND warehouse_id=$2 AND company_id=$3',
        [d.locationId, cur.warehouse_id, companyId],
      );
      if (!locCheck.rows.length)
        return sendError(reply, 400, 'الموقع المحدد لا يتبع هذا المستودع', 'VALIDATION');
    }

    if (d.supplierId) {
      const supCheck = await pool.query(
        'SELECT id FROM suppliers WHERE id=$1 AND company_id=$2',
        [d.supplierId, companyId],
      );
      if (!supCheck.rows.length) return sendError(reply, 404, 'المورد غير موجود', 'NOT_FOUND');
    }

    // Determine new calculated weight
    const newLengthM = d.lengthM ?? parseFloat(cur.length_m);
    const newWidthCm = d.widthCm !== undefined ? d.widthCm : (cur.width_cm == null ? null : parseFloat(cur.width_cm));
    const newGsm = d.gsm !== undefined ? d.gsm : (cur.gsm == null ? null : parseFloat(cur.gsm));
    const calcWt = calcWeight(
      newLengthM,
      newWidthCm,
      newGsm,
    );

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // C-117: توب خرج منه شيء وإرسالية شرائه لم تُرحَّل بعد: تعديل طوله أو وزنه هنا يغيّر ما يُحاسب عليه المورد
      if (d.lengthM !== undefined || d.actualWeightKg !== undefined) {
        const pend = (await client.query<{ barcode: string; slip_no: string; len: number; kg: number | null }>(
          `SELECT fr.barcode, s.slip_no, fr.length_m::float AS len, fr.actual_weight_kg::float AS kg
             FROM fabric_rolls fr JOIN intake_dispatch_slip_lines l ON l.fabric_roll_id=fr.id JOIN intake_dispatch_slips s ON s.id=l.slip_id AND s.company_id=fr.company_id
            WHERE fr.id=$1 AND fr.company_id=$2 AND s.slip_type='PURCHASE' AND s.purchase_invoice_id IS NULL AND ${consumedLengthSql('fr')} >= 0.0005
            LIMIT 1 FOR UPDATE OF fr`, [id, companyId])).rows[0];
        const changed = pend && ((d.lengthM !== undefined && Math.abs(d.lengthM - pend.len) >= 0.0005)
          || (d.actualWeightKg != null && Math.abs(d.actualWeightKg - (pend.kg ?? 0)) >= 0.0005));
        if (changed) {
          await client.query('ROLLBACK');
          return sendError(reply, 400, `التوب ${pend.barcode} قُصّ أو بيع منه وإرسالية شرائه ${pend.slip_no} لم تُرحَّل لفاتورة: رحّلها أولاً ثم عدّل كميته`, 'INVALID_STATE');
        }
      }

      // تكلفة كُتبت يدوياً على توب يحمل السعر العام: تصير تكلفته الخاصة. النموذج يعيد الرقم نفسه أحياناً، فلا يُعدّ ذلك تسعيراً.
      if (d.unitCost != null) {
        const g = (await client.query<{ unit: number | null }>('SELECT unit_cost::float AS unit FROM fabric_rolls WHERE id=$1 AND company_id=$2 AND general_cost_item_id IS NOT NULL FOR UPDATE', [id, companyId])).rows[0];
        if (g && Math.abs((g.unit ?? 0) - d.unitCost) <= 0.00005) { d.currencyCode = undefined; d.unitCost = undefined; }
        else if (g && d.unitCost > 0 && !(await canEditGeneralCost(req.user!))) { await client.query('ROLLBACK'); return sendError(reply, 403, GENERAL_COST_DENIED, 'FORBIDDEN'); }
        else if (g && d.unitCost > 0) await releaseGeneralCost(client, companyId, userId, [{ rollId: id, newUnit: d.unitCost, currency: d.currencyCode ?? null }]);
        else if (g) d.unitCost = undefined;
      }

      const rollRow = await client.query(
        `UPDATE fabric_rolls SET
           item_id             = COALESCE($3,  item_id),
           color_id            = CASE WHEN $4::boolean THEN $5::uuid ELSE color_id END,
           variant_id          = CASE WHEN $6::boolean THEN $7::uuid ELSE variant_id END,
           roll_no             = COALESCE($8,  roll_no),
           supplier_id         = CASE WHEN $9::uuid IS NOT NULL THEN $9 ELSE supplier_id END,
           location_id         = CASE WHEN $10::uuid IS NOT NULL THEN $10 ELSE location_id END,
           length_m            = COALESCE($11, length_m),
           width_cm            = COALESCE($12, width_cm),
           gsm                 = COALESCE($13, gsm),
           calculated_weight_kg= COALESCE($14, calculated_weight_kg),
           actual_weight_kg    = COALESCE($15, actual_weight_kg),
           unit_cost           = COALESCE($16, unit_cost),
           currency_code       = COALESCE($17, currency_code),
           batch_no            = COALESCE($18, batch_no),
           container_no        = COALESCE($19, container_no),
           purchase_invoice_no = COALESCE($20, purchase_invoice_no),
           supplier_roll_ref   = COALESCE($21, supplier_roll_ref),
           notes               = COALESCE($22, notes),
           lot_no              = COALESCE($23, lot_no),
           updated_at          = now()
         WHERE id=$1 AND company_id=$2
         RETURNING *`,
        [
          id, companyId,
          d.itemId ?? null,
          Object.prototype.hasOwnProperty.call(d, 'colorId'),
          d.colorId ?? null,
          Object.prototype.hasOwnProperty.call(d, 'variantId'),
          d.variantId ?? null,
          d.rollNo ?? null,
          d.supplierId ?? null,
          d.locationId ?? null,
          d.lengthM ?? null,
          d.widthCm ?? null,
          d.gsm ?? null,
          calcWt,
          d.actualWeightKg ?? null,
          d.unitCost ?? null,
          d.currencyCode ?? null,
          d.batchNo ?? null,
          d.containerNo ?? null,
          d.purchaseInvoiceNo ?? null,
          d.supplierRollRef ?? null,
          d.notes ?? null,
          // An explicitly cleared lot suppresses the legacy batch-number fallback.
          d.lotNo === undefined ? null : (d.lotNo ?? ''),
        ],
      );

      if (d.lengthM !== undefined && d.lengthM !== parseFloat(cur.length_m)) {
        const delta = d.lengthM - parseFloat(cur.length_m);
        await client.query(
          `INSERT INTO inventory_movements
             (company_id, roll_id, movement_type, length_delta_m, notes, created_by_user_id)
           VALUES ($1,$2,'ADJUSTMENT',$3,'تعديل طول الثوب',$4)`,
          [companyId, id, delta, userId],
        );
      }

      await client.query('COMMIT');
      return reply.send({ ok: true, data: rollRow.rows[0] });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });

  // ── E. Update status ─────────────────────────────────────────────────────
  app.patch('/:id/status', { preHandler: [authenticateRequest, rollParamScopeGuard] }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = statusSchema.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const { status, notes } = parsed.data;
    const pool = getPool();

    const existing = await pool.query<{ status: RollStatus }>(
      'SELECT status FROM fabric_rolls WHERE id=$1 AND company_id=$2',
      [id, companyId],
    );
    if (!existing.rows.length) return sendError(reply, 404, 'الثوب غير موجود', 'NOT_FOUND');
    const oldStatus = existing.rows[0].status;

    const transitionErr = validateStatusTransition(oldStatus, status as RollStatus);
    if (transitionErr) return sendError(reply, 400, transitionErr, 'INVALID_TRANSITION');

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = await client.query(
        `UPDATE fabric_rolls SET status=$3, updated_at=now()
         WHERE id=$1 AND company_id=$2 RETURNING *`,
        [id, companyId, status],
      );
      await client.query(
        `INSERT INTO inventory_movements
           (company_id, roll_id, movement_type, old_status, new_status, notes, created_by_user_id)
         VALUES ($1,$2,'STATUS_CHANGE',$3,$4,$5,$6)`,
        [companyId, id, oldStatus, status, notes ?? null, userId],
      );
      await client.query('COMMIT');
      return reply.send({ ok: true, data: row.rows[0] });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });

  // ── F. Move roll ─────────────────────────────────────────────────────────
  app.post('/:id/move', { preHandler: [authenticateRequest, rollParamScopeGuard, bodyWarehouseGuard('toWarehouseId'), requireInventoryTransferAccess] }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = moveSchema.safeParse(req.body);
    if (!z.string().uuid().safeParse(id).success || !parsed.success) return sendError(reply, 400, 'بيانات نقل الرولة غير صالحة', 'VALIDATION');
    try {
      const row = await transferTransaction(getPool(), async (client) => {
        // Read source to establish a consistent warehouse-before-roll lock order.
        // It is checked again by lockTransferRolls after acquiring the row lock.
        const source = await client.query('SELECT warehouse_id FROM fabric_rolls WHERE id=$1 AND company_id=$2', [id, companyId]);
        if (!source.rows.length) throw new TransferError('الرولة غير موجودة', 'NOT_FOUND', 404);
        const d = { fromWarehouseId: source.rows[0].warehouse_id as string, toWarehouseId: parsed.data.toWarehouseId.toLowerCase(),
          toLocationId: parsed.data.toLocationId, lines: [{ fabricRollId: id, quantity: 1 }] };
        await validateTransferWarehouses(client, companyId, d, true);
        const [roll] = await lockTransferRolls(client, companyId, d);
        if (roll.warehouse_id === d.toWarehouseId && roll.location_id === (d.toLocationId ?? null)) {
          const current = await client.query('SELECT * FROM fabric_rolls WHERE id=$1 AND company_id=$2', [id, companyId]);
          return current.rows[0];
        }
        const updated = await client.query('UPDATE fabric_rolls SET warehouse_id=$3,location_id=$4,updated_at=now() WHERE id=$1 AND company_id=$2 RETURNING *', [id, companyId, d.toWarehouseId, d.toLocationId ?? null]);
        await client.query(
          `INSERT INTO inventory_movements (company_id,roll_id,movement_type,from_warehouse_id,to_warehouse_id,
           from_location_id,to_location_id,old_status,new_status,notes,created_by_user_id)
           SELECT $1,$2,m,$3,$4,$5,$6,'AVAILABLE','AVAILABLE',$7,$8
           FROM unnest($9::text[]) AS movement(m)`,
          [companyId, id, roll.warehouse_id, d.toWarehouseId, roll.location_id, d.toLocationId ?? null,
            parsed.data.notes ?? null, userId, roll.warehouse_id === d.toWarehouseId ? ['TRANSFER_IN'] : ['TRANSFER_OUT', 'TRANSFER_IN']],
        );
        return updated.rows[0];
      });
      return reply.send({ ok: true, data: row });
    } catch (error) {
      if (error instanceof TransferError) return sendError(reply, error.statusCode, error.message, error.code);
      const code = (error as { code?: string }).code;
      req.log.error({ requestId: req.id, action: 'move-roll', code: code ?? 'UNKNOWN' }, 'roll move failed');
      if (code === '40P01' || code === '40001') return sendError(reply, 409, 'تغيّر المخزون أثناء النقل؛ حدّث الرولة وأعد المحاولة', 'STOCK_CHANGED');
      if (sendKnownRefusal(error, reply)) return reply;
      return sendError(reply, 500, `تعذر نقل الرولة. رقم المتابعة ${req.id}`, 'TRANSFER_FAILED');
    }
  });
  // ── G. Get movement history ────────────────────────────────────────────────
  app.get('/:id/movements', { preHandler: [authenticateRequest, rollParamScopeGuard] }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();

    const rollCheck = await pool.query(
      'SELECT id FROM fabric_rolls WHERE id=$1 AND company_id=$2',
      [id, companyId],
    );
    if (!rollCheck.rows.length) return sendError(reply, 404, 'الثوب غير موجود', 'NOT_FOUND');

    const rows = await pool.query(
      `SELECT im.*,
              fw.name AS from_warehouse_name, tw.name AS to_warehouse_name,
              fl.name AS from_location_name,  tl.name AS to_location_name,
              u.full_name AS created_by_name
       FROM inventory_movements im
       LEFT JOIN warehouses fw ON fw.id = im.from_warehouse_id
       LEFT JOIN warehouses tw ON tw.id = im.to_warehouse_id
       LEFT JOIN warehouse_locations fl ON fl.id = im.from_location_id
       LEFT JOIN warehouse_locations tl ON tl.id = im.to_location_id
       LEFT JOIN users u ON u.id = im.created_by_user_id
       WHERE im.roll_id = $1
       ORDER BY im.created_at DESC`,
      [id],
    );
    return reply.send({ ok: true, data: rows.rows });
  });
};
