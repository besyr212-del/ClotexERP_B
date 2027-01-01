import type { FastifyPluginAsync } from 'fastify';
import { assertFreshVersion } from '../services/realtimeSync.js';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { assertPeriodOpen } from '../services/accountingPeriodLockService.js';
import { authenticateRequest, canPrice, canSeeInventoryCost } from '../middleware/auth.js';
import { maskMoneyRow } from '../services/pricingQueueService.js';
import { sendError } from '../middleware/errorHandler.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { generateDocumentNo } from '../utils/documentNumbers.js';
import { insertPartyActivityLog } from '../services/partyActivityLogService.js';
import { recordPartyAuditEvent } from '../services/partyAuditLogService.js';
import { postReturnInvoiceToGl, reverseReturnInvoiceGl } from '../services/glPostingService.js';
import {
  applyReturnInvoiceInventory,
  reverseReturnInvoiceInventory,
} from '../services/returnInvoiceStockService.js';
import { getExchangeRateToUsdTx } from '../services/exchangeRateService.js';
import { effectiveConvertToUsd } from '../services/nativeLedgerPolicy.js';
import { resolveCompanyDefaultCurrency } from '../utils/defaultCurrency.js';
import {
  createReturnBodySchema,
  keepStoredReturnPrices,
  loadReturnInvoiceAsDraftBody,
  validateAndBuildReturnDraft,
  type ValidatedReturnDraft,
} from '../services/returnInvoiceDraftValidation.js';
import { snapshotReturnSalesRep } from '../services/salesRepService.js';
import {
  getSourcePurchaseInvoiceForReturn,
  getSourceSalesInvoiceForReturn,
  listEligiblePurchaseInvoices,
  listEligibleSalesInvoices,
} from '../services/returnInvoiceEligibilityService.js';
import {
  refreshPurchaseInvoiceReturnFulfillment,
  refreshSalesInvoiceReturnFulfillment,
} from '../services/returnInvoiceLifecycleService.js';
import {
  applyReturnCashRefundCashbox,
  reverseReturnCashRefundCashbox,
} from '../services/returnInvoiceCashboxService.js';
import { todayYmd } from '../utils/businessDate.js';

function round2(n: number) {
  return Math.round(n * 100) / 100;
}

function computeUsd(amountOriginal: number, exchangeRateToUsd: number): number {
  if (!Number.isFinite(amountOriginal) || !Number.isFinite(exchangeRateToUsd) || exchangeRateToUsd <= 0) return 0;
  return round2(amountOriginal / exchangeRateToUsd);
}

async function resolveHeaderOriginalInvoiceNo(
  client: import('pg').PoolClient,
  companyId: string,
  v: ValidatedReturnDraft,
  fallbackText: string | null,
): Promise<string | null> {
  if (v.originalSalesInvoiceId) {
    const q = await client.query<{ invoice_no: string }>(
      `SELECT invoice_no FROM sales_invoices WHERE id=$1 AND company_id=$2`,
      [v.originalSalesInvoiceId, companyId],
    );
    return q.rows[0]?.invoice_no ?? fallbackText;
  }
  if (v.originalPurchaseInvoiceId) {
    const q = await client.query<{ invoice_no: string }>(
      `SELECT invoice_no FROM purchase_invoices WHERE id=$1 AND company_id=$2`,
      [v.originalPurchaseInvoiceId, companyId],
    );
    return q.rows[0]?.invoice_no ?? fallbackText;
  }
  return fallbackText;
}

/** مبالغ المرتجع لمن يسعّر المرتجعات؛ وسعر مرتجع الشراء هو تكلفة الشراء، فيلزمه حق رؤية التكلفة أيضا. */
const seesReturnMoney = (user: Parameters<typeof canPrice>[0], returnType: unknown): boolean =>
  canPrice(user, 'sales.returns') && (returnType !== 'PURCHASE_RETURN' || canSeeInventoryCost(user));

/** فاتورة المصدر لمن لا يسعّر: بلا مبالغ، ويبقى سعر الصرف لأن المرتجع يُحفظ به. */
const hideSourceMoney = <T extends object>(row: T): T => {
  const masked = maskMoneyRow(row as Record<string, unknown>, 'header');
  return ('exchange_rate_to_usd' in row ? { ...masked, exchange_rate_to_usd: row.exchange_rate_to_usd } : masked) as T;
};

const cancelBodySchema = z
  .object({
    cancellationReason: z.string().max(4000).optional().nullable(),
    cancellation_reason: z.string().max(4000).optional().nullable(),
  })
  .transform((o) => (o.cancellationReason ?? o.cancellation_reason)?.trim() || null);

const confirmReturnBodySchema = z.object({
  cashboxId: z.string().uuid().optional().nullable(),
});

export const returnInvoiceRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const search = q.search?.trim() || '';
    const returnType = q.type as string | undefined;
    const status = q.status as string | undefined;
    const dateFrom = q.dateFrom?.trim();
    const dateTo = q.dateTo?.trim();
    const page = Math.max(1, parseInt(q.page) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(q.pageSize) || 20));
    const offset = (page - 1) * pageSize;

    const conditions: string[] = ['r.company_id = $1'];
    const params: unknown[] = [companyId];
    let p = 2;

    if (search) {
      conditions.push(
        `(r.return_no ILIKE $${p} OR r.original_invoice_no ILIKE $${p} OR r.notes ILIKE $${p} OR osi.invoice_no ILIKE $${p} OR opi.invoice_no ILIKE $${p})`,
      );
      params.push(`%${search}%`);
      p++;
    }
    if (returnType && ['SALES_RETURN', 'PURCHASE_RETURN'].includes(returnType)) {
      conditions.push(`r.return_type = $${p}`);
      params.push(returnType);
      p++;
    }
    if (dateFrom) {
      conditions.push(`r.return_date >= $${p}::date`);
      params.push(dateFrom);
      p++;
    }
    if (dateTo) {
      conditions.push(`r.return_date <= $${p}::date`);
      params.push(dateTo);
      p++;
    }
    // أعداد التبويبات تتجاهل فلتر الحالة وحده، فيبقى عدد كل تبويب ثابتاً عند التنقل بينها
    const countsWhere = conditions.join(' AND ');
    const countsParams = [...params];
    if (status && ['DRAFT', 'CONFIRMED', 'CANCELLED'].includes(status)) {
      conditions.push(`r.status = $${p}`);
      params.push(status);
      p++;
    }

    const where = conditions.join(' AND ');
    const pool = getPool();

    const [rows, countRow] = await Promise.all([
      pool.query(
        `SELECT r.id, r.return_no, r.return_type, r.customer_id, r.supplier_id, r.original_invoice_no,
                r.original_sales_invoice_id, r.original_purchase_invoice_id,
                r.settlement_type, r.reason, r.posted_at, r.cancelled_at, r.cancellation_reason,
                r.return_date, r.currency_code, r.subtotal, r.discount_total, r.tax_total, r.total_amount,
                r.status, r.notes, r.created_at, r.updated_at,
                c.name AS customer_name, s.name AS supplier_name,
                osi.invoice_no AS original_sales_invoice_no,
                opi.invoice_no AS original_purchase_invoice_no
         FROM return_invoices r
         LEFT JOIN customers c ON c.id = r.customer_id AND c.company_id = r.company_id
         LEFT JOIN suppliers s ON s.id = r.supplier_id AND s.company_id = r.company_id
         LEFT JOIN sales_invoices osi ON osi.id = r.original_sales_invoice_id AND osi.company_id = r.company_id
         LEFT JOIN purchase_invoices opi ON opi.id = r.original_purchase_invoice_id AND opi.company_id = r.company_id
         WHERE ${where}
         ORDER BY r.return_date DESC, r.created_at DESC
         LIMIT $${p} OFFSET $${p + 1}`,
        [...params, pageSize, offset],
      ),
      pool.query(`SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE r.status = 'DRAFT')::int AS drafts,
                COUNT(*) FILTER (WHERE r.status = 'CONFIRMED')::int AS confirmed,
                COUNT(*) FILTER (WHERE r.status = 'CANCELLED')::int AS cancelled
         FROM return_invoices r
         LEFT JOIN sales_invoices osi ON osi.id = r.original_sales_invoice_id AND osi.company_id = r.company_id
         LEFT JOIN purchase_invoices opi ON opi.id = r.original_purchase_invoice_id AND opi.company_id = r.company_id
         WHERE ${countsWhere}`, countsParams),
    ]);

    const listRows = rows.rows.map((r: Record<string, unknown>) => (seesReturnMoney(req.user, r.return_type) ? r : maskMoneyRow(r, 'header')));
    const { total: all, drafts, confirmed, cancelled } = countRow.rows[0] as { total: number; drafts: number; confirmed: number; cancelled: number };
    const counts = { all, drafts, confirmed, cancelled };
    const total = status === 'DRAFT' ? drafts : status === 'CONFIRMED' ? confirmed : status === 'CANCELLED' ? cancelled : all;
    return reply.send({ ok: true, data: listRows, total, page, pageSize, counts });
  });

  app.get('/eligible-sales-invoices', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, warehouseIds } = req.user!;
    const q = req.query as Record<string, string>;
    const search = q.search?.trim();
    const customerId = q.customerId?.trim() || undefined;
    const dateFrom = q.dateFrom?.trim() || undefined;
    const dateTo = q.dateTo?.trim() || undefined;
    const page = Math.max(1, parseInt(q.page) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(q.pageSize) || 20));
    const pool = getPool();
    const { rows, total, cutPieceHint } = await listEligibleSalesInvoices(pool, {
      companyId,
      search,
      customerId: customerId || null,
      dateFrom: dateFrom || null,
      dateTo: dateTo || null,
      warehouseIds: warehouseIds ?? null,
      page,
      pageSize,
    });
    return reply.send({
      ok: true,
      data: canPrice(req.user, 'sales.returns') ? rows : rows.map(hideSourceMoney),
      total,
      page,
      pageSize,
      ...(cutPieceHint ? { cut_piece_hint: cutPieceHint } : {}),
    });
  });

  app.get('/eligible-purchase-invoices', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const search = q.search?.trim();
    const supplierId = q.supplierId?.trim() || undefined;
    const dateFrom = q.dateFrom?.trim() || undefined;
    const dateTo = q.dateTo?.trim() || undefined;
    const page = Math.max(1, parseInt(q.page) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(q.pageSize) || 20));
    const pool = getPool();
    const { rows, total } = await listEligiblePurchaseInvoices(pool, {
      companyId,
      search,
      supplierId: supplierId || null,
      dateFrom: dateFrom || null,
      dateTo: dateTo || null,
      page,
      pageSize,
    });
    return reply.send({ ok: true, data: seesReturnMoney(req.user, 'PURCHASE_RETURN') ? rows : rows.map(hideSourceMoney), total, page, pageSize });
  });

  app.get('/source-invoice/:invType/:invId', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, warehouseIds } = req.user!;
    const { invType, invId } = req.params as { invType: string; invId: string };
    const q = req.query as { excludeReturnId?: string };
    const excludeReturnId = q.excludeReturnId?.match(/^[0-9a-f-]{36}$/i) ? q.excludeReturnId : null;
    const moneyOk = seesReturnMoney(req.user, invType === 'purchase' ? 'PURCHASE_RETURN' : 'SALES_RETURN');
    const visible = <T extends { header: Record<string, unknown>; lines: object[] }>(data: T) => (moneyOk ? data
      : { header: hideSourceMoney(data.header), lines: data.lines.map((l) => maskMoneyRow(l as Record<string, unknown>, 'line')) });
    const pool = getPool();
    const client = await pool.connect();
    try {
      if (invType === 'sales') {
        const data = await getSourceSalesInvoiceForReturn(client, companyId, invId, excludeReturnId, warehouseIds ?? null);
        if (!data) return sendError(reply, 404, 'فاتورة البيع غير موجودة أو غير مؤكدة', 'NOT_FOUND');
        return reply.send({ ok: true, data: visible(data) });
      }
      if (invType === 'purchase') {
        const data = await getSourcePurchaseInvoiceForReturn(client, companyId, invId, excludeReturnId);
        if (!data) return sendError(reply, 404, 'فاتورة الشراء غير موجودة أو غير مؤكدة', 'NOT_FOUND');
        return reply.send({ ok: true, data: visible(data) });
      }
      return sendError(reply, 400, 'نوع الفاتورة يجب أن يكون sales أو purchase', 'VALIDATION');
    } catch (e) {
      if (typeof e === 'object' && e !== null && 'code' in e && (e as { code: string }).code === 'FORBIDDEN') {
        return sendError(reply, 403, e instanceof Error ? e.message : String(e), 'FORBIDDEN');
      }
      throw e;
    } finally {
      client.release();
    }
  });

  app.get('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const head = await pool.query(
      `SELECT r.*, c.name AS customer_name, s.name AS supplier_name,
              osi.invoice_no AS original_sales_invoice_no,
              opi.invoice_no AS original_purchase_invoice_no
       FROM return_invoices r
       LEFT JOIN customers c ON c.id = r.customer_id AND c.company_id = r.company_id
       LEFT JOIN suppliers s ON s.id = r.supplier_id AND s.company_id = r.company_id
       LEFT JOIN sales_invoices osi ON osi.id = r.original_sales_invoice_id AND osi.company_id = r.company_id
       LEFT JOIN purchase_invoices opi ON opi.id = r.original_purchase_invoice_id AND opi.company_id = r.company_id
       WHERE r.id = $1 AND r.company_id = $2`,
      [id, companyId],
    );
    if (!head.rows.length) return sendError(reply, 404, 'فاتورة المرتجع غير موجودة', 'NOT_FOUND');

    const lines = await pool.query(
      `SELECT l.id, l.fabric_roll_id, l.fabric_item_id, l.description, l.quantity, l.unit, l.unit_price, l.line_total, l.notes,
              l.original_sales_invoice_line_id, l.original_purchase_invoice_line_id,
              l.returned_from_quantity, l.return_reason,
              -- بيانات التوب/الخامة كاملة (كما بفاتورة البيع/الشراء) لا الوصف فقط
              fr.barcode AS roll_barcode,
              NULLIF(COALESCE(fr.lot_no, fr.batch_no), '') AS roll_lot_no,
              fr.width_cm AS roll_width_cm, fr.gsm AS roll_gsm,
              CASE
                WHEN $3::text = 'DRAFT' THEN COALESCE(NULLIF(fr.actual_weight_kg, 0), NULLIF(fr.calculated_weight_kg, 0))
                ELSE (
                  SELECT ABS(im.weight_delta_kg)
                  FROM inventory_movements im
                  WHERE im.company_id = l.company_id
                    AND im.reference_type = 'RETURN_INVOICE'
                    AND im.reference_id = l.return_invoice_id
                    AND im.roll_id = l.fabric_roll_id
                    AND im.weight_delta_kg IS NOT NULL
                    AND ABS(im.weight_delta_kg) > 0
                  ORDER BY im.created_at DESC, im.id DESC
                  LIMIT 1
                )
              END AS roll_weight_kg,
              fi.name AS item_name, fi.internal_code AS item_internal_code, fi.supplier_code AS item_supplier_code,
              fc.name_ar AS color_name, fc.color_code AS color_code
       FROM return_invoice_lines l
       LEFT JOIN fabric_rolls  fr ON fr.id = l.fabric_roll_id AND fr.company_id = l.company_id
       LEFT JOIN fabric_items  fi ON fi.id = COALESCE(fr.item_id, l.fabric_item_id) AND fi.company_id = l.company_id
       LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
       WHERE l.return_invoice_id = $1 AND l.company_id = $2 ORDER BY l.id ASC`,
      [id, companyId, String(head.rows[0].status ?? '')],
    );

    const je = await pool.query(
      `SELECT id, entry_no, entry_date, description, source_type
       FROM journal_entries
       WHERE company_id = $1 AND source_type = 'RETURN_INVOICE' AND source_id = $2
       LIMIT 1`,
      [companyId, id],
    );

    const moneyOk = seesReturnMoney(req.user, head.rows[0].return_type);
    return reply.send({
      ok: true,
      data: {
        ...(moneyOk ? head.rows[0] : maskMoneyRow(head.rows[0], 'header')),
        lines: moneyOk ? lines.rows : lines.rows.map((l: Record<string, unknown>) => maskMoneyRow(l, 'line')),
        gl_journal: je.rows[0] ?? null,
      },
    });
  });

  app.post('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId, warehouseIds } = req.user!;
    const parsed = createReturnBodySchema.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;

    if (d.returnType === 'SALES_RETURN' && !d.customerId) {
      return sendError(reply, 400, 'مرتجع مبيعات يتطلب عميلاً', 'VALIDATION');
    }
    if (d.returnType === 'PURCHASE_RETURN' && !d.supplierId) {
      return sendError(reply, 400, 'مرتجع مشتريات يتطلب مورداً', 'VALIDATION');
    }
    if (d.returnType === 'SALES_RETURN' && d.supplierId) {
      return sendError(reply, 400, 'مرتجع المبيعات لا يقبل مورداً', 'VALIDATION');
    }
    if (d.returnType === 'PURCHASE_RETURN' && d.customerId) {
      return sendError(reply, 400, 'مرتجع المشتريات لا يقبل عميلاً', 'VALIDATION');
    }

    const returnNo = generateDocumentNo('RTN');
    if (d.returnDate && d.returnDate.slice(0, 10) > todayYmd()) return sendError(reply, 400, 'تاريخ الحركة لا يكون في المستقبل', 'VALIDATION');
    const returnDate = d.returnDate ? new Date(d.returnDate) : new Date();
    const dateStr = returnDate.toISOString().slice(0, 10);
    try { await assertPeriodOpen(getPool(), req.user!.companyId, dateStr); } catch (e) { return sendError(reply, 400, (e as Error).message, 'VALIDATION'); }

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let validated;
      try {
        // من لا يرى الأسعار لا يحدّدها: مرتجعه المرتبط يأخذ سعر سطر المصدر وحصته من خصمه وضريبته
        const linked = Boolean(d.originalSalesInvoiceId || d.originalPurchaseInvoiceId);
        const body = !linked || seesReturnMoney(req.user, d.returnType) ? d
          : { ...d, discountTotal: undefined, taxTotal: undefined, lines: d.lines.map((l) => ({ ...l, unitPrice: 0 })) };
        validated = await validateAndBuildReturnDraft(client, companyId, body, {
          excludeReturnId: null,
          warehouseIds: warehouseIds ?? null,
        });
      } catch (e) {
        await client.query('ROLLBACK');
        if (typeof e === 'object' && e !== null && 'code' in e) {
          const code = (e as { code: string }).code;
          if (code === 'VALIDATION') {
            return sendError(reply, 400, e instanceof Error ? e.message : String(e), 'VALIDATION');
          }
          if (code === 'FORBIDDEN') {
            return sendError(reply, 403, e instanceof Error ? e.message : String(e), 'FORBIDDEN');
          }
          if (code === 'NOT_FOUND') {
            return sendError(reply, 404, e instanceof Error ? e.message : String(e), 'NOT_FOUND');
          }
        }
        throw e;
      }

      let exchangeRateToUsd = validated.exchangeRateToUsd;
      const usdConverted = validated.usdConverted;
      if (!usdConverted) {
        exchangeRateToUsd = 1;
      } else {
        if (!Number.isFinite(exchangeRateToUsd) || exchangeRateToUsd <= 0) {
          if (validated.currencyCode === 'USD') {
            exchangeRateToUsd = 1;
          } else {
            const fromDb = await getExchangeRateToUsdTx(client, companyId, validated.currencyCode);
            exchangeRateToUsd = fromDb ?? NaN;
          }
        }
        if (!Number.isFinite(exchangeRateToUsd) || exchangeRateToUsd <= 0) {
          throw Object.assign(new Error('لا يمكن تنفيذ العملية بدون سعر صرف'), { code: 'VALIDATION' });
        }
        if (validated.currencyCode === 'USD') exchangeRateToUsd = 1;
      }
      /** معدّل الحساب بالدولار: 0 = بلا معادل. */
      const usdRate = usdConverted ? exchangeRateToUsd : 0;

      const subtotalUsd = computeUsd(validated.subtotal, usdRate);
      const discountUsd = computeUsd(validated.discountTotal, usdRate);
      const taxUsd = computeUsd(validated.taxTotal, usdRate);
      const totalUsd = computeUsd(validated.totalAmount, usdRate);

      const originalInvoiceNo = await resolveHeaderOriginalInvoiceNo(client, companyId, validated, d.originalInvoiceNo ?? null);

      const ins = await client.query(
        `INSERT INTO return_invoices (
           company_id, return_no, return_type, customer_id, supplier_id, original_invoice_no,
           original_sales_invoice_id, original_purchase_invoice_id, settlement_type, reason,
           return_date, currency_code, exchange_rate_to_usd,
           subtotal, discount_total, tax_total, total_amount,
           subtotal_usd, discount_total_usd, tax_total_usd, total_amount_usd,
           status, notes, created_by_user_id, usd_converted
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::date,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,'DRAFT',$22,$23,$24)
         RETURNING id, return_no, status, created_at`,
        [
          companyId,
          returnNo,
          d.returnType,
          d.customerId ?? null,
          d.supplierId ?? null,
          originalInvoiceNo,
          validated.originalSalesInvoiceId,
          validated.originalPurchaseInvoiceId,
          validated.settlementType,
          validated.reason,
          dateStr,
          validated.currencyCode,
          exchangeRateToUsd,
          validated.subtotal,
          validated.discountTotal,
          validated.taxTotal,
          validated.totalAmount,
          subtotalUsd,
          discountUsd,
          taxUsd,
          totalUsd,
          d.notes ?? null,
          userId,
          usdConverted,
        ],
      );
      const rid = ins.rows[0].id as string;
      await snapshotReturnSalesRep(client, companyId, rid);

      for (const ln of validated.lines) {
        await client.query(
          `INSERT INTO return_invoice_lines (
             company_id, return_invoice_id, fabric_roll_id, fabric_item_id,
             description, quantity, unit, unit_price, line_total, unit_price_usd, line_total_usd, notes,
             original_sales_invoice_line_id, original_purchase_invoice_line_id, returned_from_quantity, return_reason
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
          [
            companyId,
            rid,
            ln.fabricRollId,
            ln.fabricItemId,
            ln.description,
            ln.quantity,
            ln.unit,
            ln.unitPrice,
            ln.lineTotal,
            computeUsd(ln.unitPrice, usdRate),
            computeUsd(ln.lineTotal, usdRate),
            ln.notes,
            ln.originalSalesInvoiceLineId,
            ln.originalPurchaseInvoiceLineId,
            ln.returnedFromQuantity,
            ln.returnReason,
          ],
        );
      }

      const rPartyType = d.returnType === 'SALES_RETURN' ? 'CUSTOMER' : 'SUPPLIER';
      const rPartyId = (rPartyType === 'CUSTOMER' ? d.customerId : d.supplierId) ?? null;
      const isNoFinCreate = validated.settlementType === 'NO_FINANCIAL_EFFECT';
      const isPendingCreate =
        !isNoFinCreate &&
        validated.totalAmount === 0 &&
        validated.subtotal === 0 &&
        validated.discountTotal === 0 &&
        validated.taxTotal === 0 &&
        validated.lines.every((l) => Number(l.unitPrice || 0) === 0);
      await recordPartyAuditEvent(client, {
        companyId, userId, partyType: rPartyType, partyId: rPartyId,
        action: 'RETURN_CREATED', categoryGroup: 'FINANCIAL', entityType: 'return_invoice', entityId: ins.rows[0].id,
        referenceType: 'RETURN_INVOICE', referenceId: ins.rows[0].id, referenceNo: returnNo,
        status: 'DRAFT',
        amount: (isNoFinCreate || isPendingCreate) ? null : validated.totalAmount,
        currencyCode: validated.currencyCode,
        reason: d.reason ?? null,
        description: `إنشاء مسودة مرتجع رقم ${returnNo}${originalInvoiceNo ? ` (فاتورة ${originalInvoiceNo})` : ''}${isNoFinCreate ? ' (بدون أثر مالي)' : isPendingCreate ? ' — بانتظار التسعير' : ''}`,
        after: {
          returnNo,
          returnType: d.returnType,
          settlementType: validated.settlementType,
          totalAmount: (isNoFinCreate || isPendingCreate) ? null : validated.totalAmount,
          ...(isPendingCreate ? { pricingStatus: 'PENDING_PRICING' } : {}),
          currencyCode: validated.currencyCode,
        },
        extra: { amountKind: isNoFinCreate ? 'NON_FINANCIAL' : isPendingCreate ? 'PENDING_PRICING' : 'PRICED' },
        eventKey: `RT_CR:${ins.rows[0].id}`,
      });

      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: ins.rows[0] });
    } catch (e) {
      await client.query('ROLLBACK');
      if (typeof e === 'object' && e !== null && 'code' in e && (e as { code: string }).code === 'VALIDATION') {
        return sendError(reply, 400, e instanceof Error ? e.message : String(e), 'VALIDATION');
      }
      throw e;
    } finally {
      client.release();
    }
  });

  app.put('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId, warehouseIds } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = createReturnBodySchema.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;

    if (d.returnType === 'SALES_RETURN' && !d.customerId) {
      return sendError(reply, 400, 'مرتجع مبيعات يتطلب عميلاً', 'VALIDATION');
    }
    if (d.returnType === 'PURCHASE_RETURN' && !d.supplierId) {
      return sendError(reply, 400, 'مرتجع مشتريات يتطلب مورداً', 'VALIDATION');
    }
    if (d.returnType === 'SALES_RETURN' && d.supplierId) {
      return sendError(reply, 400, 'مرتجع المبيعات لا يقبل مورداً', 'VALIDATION');
    }
    if (d.returnType === 'PURCHASE_RETURN' && d.customerId) {
      return sendError(reply, 400, 'مرتجع المشتريات لا يقبل عميلاً', 'VALIDATION');
    }

    const pool = getPool();
    const cur = await pool.query(
      `SELECT status FROM return_invoices WHERE id=$1 AND company_id=$2`,
      [id, companyId],
    );
    if (!cur.rows.length) return sendError(reply, 404, 'فاتورة المرتجع غير موجودة', 'NOT_FOUND');
    if (cur.rows[0].status !== 'DRAFT') {
      return sendError(reply, 400, 'لا يمكن التعديل إلا في حالة مسودة', 'INVALID_STATE');
    }

    if (d.returnDate && d.returnDate.slice(0, 10) > todayYmd()) return sendError(reply, 400, 'تاريخ الحركة لا يكون في المستقبل', 'VALIDATION');
    const returnDate = d.returnDate ? new Date(d.returnDate) : new Date();
    const dateStr = returnDate.toISOString().slice(0, 10);
    try { await assertPeriodOpen(getPool(), req.user!.companyId, dateStr); } catch (e) { return sendError(reply, 400, (e as Error).message, 'VALIDATION'); }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      try { await assertFreshVersion(client, 'return_invoices', companyId, id, null, true); } catch (e) { await client.query('ROLLBACK'); throw e; }
      const beforeReturn = (await client.query<{
        return_no: string;
        return_type: string;
        customer_id: string | null;
        supplier_id: string | null;
        settlement_type: string;
        total_amount: string;
        currency_code: string;
        reason: string | null;
        subtotal: string;
        discount_total: string;
        tax_total: string;
      }>(
        `SELECT return_no, return_type, customer_id, supplier_id, settlement_type, total_amount, currency_code, reason,
                subtotal, discount_total, tax_total
         FROM return_invoices WHERE id=$1 AND company_id=$2`,
        [id, companyId],
      )).rows[0];
      let validated;
      try {
        const stored = seesReturnMoney(req.user, d.returnType) ? null : await loadReturnInvoiceAsDraftBody(client, companyId, id);
        validated = await validateAndBuildReturnDraft(client, companyId, stored ? keepStoredReturnPrices(d, stored) : d, {
          excludeReturnId: id,
          warehouseIds: warehouseIds ?? null,
          previous: stored
            ? {
                sourceId: stored.originalSalesInvoiceId ?? stored.originalPurchaseInvoiceId ?? null,
                subtotal: Number(beforeReturn?.subtotal ?? 0),
                discountTotal: Number(beforeReturn?.discount_total ?? 0),
                taxTotal: Number(beforeReturn?.tax_total ?? 0),
              }
            : undefined,
        });
      } catch (e) {
        await client.query('ROLLBACK');
        if (typeof e === 'object' && e !== null && 'code' in e) {
          const code = (e as { code: string }).code;
          if (code === 'VALIDATION') {
            return sendError(reply, 400, e instanceof Error ? e.message : String(e), 'VALIDATION');
          }
          if (code === 'FORBIDDEN') {
            return sendError(reply, 403, e instanceof Error ? e.message : String(e), 'FORBIDDEN');
          }
          if (code === 'NOT_FOUND') {
            return sendError(reply, 404, e instanceof Error ? e.message : String(e), 'NOT_FOUND');
          }
        }
        throw e;
      }

      let exchangeRateToUsd = validated.exchangeRateToUsd;
      const usdConverted = validated.usdConverted;
      if (!usdConverted) {
        exchangeRateToUsd = 1;
      } else {
        if (!Number.isFinite(exchangeRateToUsd) || exchangeRateToUsd <= 0) {
          if (validated.currencyCode === 'USD') {
            exchangeRateToUsd = 1;
          } else {
            const fromDb = await getExchangeRateToUsdTx(client, companyId, validated.currencyCode);
            exchangeRateToUsd = fromDb ?? NaN;
          }
        }
        if (!Number.isFinite(exchangeRateToUsd) || exchangeRateToUsd <= 0) {
          throw Object.assign(new Error('لا يمكن تنفيذ العملية بدون سعر صرف'), { code: 'VALIDATION' });
        }
        if (validated.currencyCode === 'USD') exchangeRateToUsd = 1;
      }
      /** معدّل الحساب بالدولار: 0 = بلا معادل. */
      const usdRate = usdConverted ? exchangeRateToUsd : 0;

      const subtotalUsd = computeUsd(validated.subtotal, usdRate);
      const discountUsd = computeUsd(validated.discountTotal, usdRate);
      const taxUsd = computeUsd(validated.taxTotal, usdRate);
      const totalUsd = computeUsd(validated.totalAmount, usdRate);

      const originalInvoiceNo = await resolveHeaderOriginalInvoiceNo(client, companyId, validated, d.originalInvoiceNo ?? null);

      await client.query(
        `UPDATE return_invoices SET
           return_type=$3, customer_id=$4, supplier_id=$5, original_invoice_no=$6,
           original_sales_invoice_id=$7, original_purchase_invoice_id=$8,
           settlement_type=$9, reason=$10,
           return_date=$11::date, currency_code=$12, exchange_rate_to_usd=$13,
           subtotal=$14, discount_total=$15, tax_total=$16,
           total_amount=$17,
           subtotal_usd=$18, discount_total_usd=$19, tax_total_usd=$20, total_amount_usd=$21,
           notes=$22, updated_at=now(), created_by_user_id=$23, usd_converted=$24
         WHERE id=$1 AND company_id=$2`,
        [
          id,
          companyId,
          d.returnType,
          d.customerId ?? null,
          d.supplierId ?? null,
          originalInvoiceNo,
          validated.originalSalesInvoiceId,
          validated.originalPurchaseInvoiceId,
          validated.settlementType,
          validated.reason,
          dateStr,
          validated.currencyCode,
          exchangeRateToUsd,
          validated.subtotal,
          validated.discountTotal,
          validated.taxTotal,
          validated.totalAmount,
          subtotalUsd,
          discountUsd,
          taxUsd,
          totalUsd,
          d.notes ?? null,
          userId,
          usdConverted,
        ],
      );
      await snapshotReturnSalesRep(client, companyId, id);
      await client.query(`DELETE FROM return_invoice_lines WHERE return_invoice_id=$1 AND company_id=$2`, [id, companyId]);
      for (const ln of validated.lines) {
        await client.query(
          `INSERT INTO return_invoice_lines (
             company_id, return_invoice_id, fabric_roll_id, fabric_item_id,
             description, quantity, unit, unit_price, line_total, unit_price_usd, line_total_usd, notes,
             original_sales_invoice_line_id, original_purchase_invoice_line_id, returned_from_quantity, return_reason
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
          [
            companyId,
            id,
            ln.fabricRollId,
            ln.fabricItemId,
            ln.description,
            ln.quantity,
            ln.unit,
            ln.unitPrice,
            ln.lineTotal,
            computeUsd(ln.unitPrice, usdRate),
            computeUsd(ln.lineTotal, usdRate),
            ln.notes,
            ln.originalSalesInvoiceLineId,
            ln.originalPurchaseInvoiceLineId,
            ln.returnedFromQuantity,
            ln.returnReason,
          ],
        );
      }
      const rPartyType = d.returnType === 'SALES_RETURN' ? 'CUSTOMER' : 'SUPPLIER';
      const rPartyId = (rPartyType === 'CUSTOMER' ? d.customerId : d.supplierId) ?? null;
      const isNoFinUpdate = validated.settlementType === 'NO_FINANCIAL_EFFECT';
      const isPendingUpdate =
        !isNoFinUpdate &&
        validated.totalAmount === 0 &&
        validated.subtotal === 0 &&
        validated.discountTotal === 0 &&
        validated.taxTotal === 0 &&
        validated.lines.every((l) => Number(l.unitPrice || 0) === 0);
      await recordPartyAuditEvent(client, {
        companyId,
        userId,
        partyType: rPartyType,
        partyId: rPartyId,
        action: 'RETURN_UPDATED',
        categoryGroup: 'FINANCIAL',
        entityType: 'return_invoice',
        entityId: id,
        referenceType: 'RETURN_INVOICE',
        referenceId: id,
        referenceNo: beforeReturn?.return_no ?? null,
        status: 'DRAFT',
        amount: (isNoFinUpdate || isPendingUpdate) ? null : validated.totalAmount,
        currencyCode: validated.currencyCode,
        reason: validated.reason ?? null,
        description: `تعديل مسودة مرتجع رقم ${beforeReturn?.return_no ?? ''} ${isNoFinUpdate ? '(بدون أثر مالي)' : isPendingUpdate ? `— بانتظار التسعير (${validated.currencyCode})` : `(${validated.totalAmount} ${validated.currencyCode})`}`,
        before: beforeReturn
          ? {
              settlementType: beforeReturn.settlement_type,
              totalAmount: Number(beforeReturn.total_amount),
              currencyCode: beforeReturn.currency_code,
              reason: beforeReturn.reason,
            }
          : null,
        after: {
          settlementType: validated.settlementType,
          totalAmount: (isNoFinUpdate || isPendingUpdate) ? null : validated.totalAmount,
          ...(isPendingUpdate ? { pricingStatus: 'PENDING_PRICING' } : {}),
          currencyCode: validated.currencyCode,
          reason: validated.reason,
        },
        extra: { amountKind: isNoFinUpdate ? 'NON_FINANCIAL' : isPendingUpdate ? 'PENDING_PRICING' : 'PRICED' },
      });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { id, updated: true } });
    } catch (e) {
      await client.query('ROLLBACK');
      if (typeof e === 'object' && e !== null && 'code' in e && (e as { code: string }).code === 'VALIDATION') {
        return sendError(reply, 400, e instanceof Error ? e.message : String(e), 'VALIDATION');
      }
      throw e;
    } finally {
      client.release();
    }
  });

  // Financial confirm: single transaction — lock return (DRAFT), post inventory + GL + cashbox atomically.
  app.patch('/:id/confirm', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId, warehouseIds } = req.user!;
    const { id } = req.params as { id: string };
    const confirmBody = confirmReturnBodySchema.safeParse((req.body as object | undefined) ?? {});
    const cashboxId = confirmBody.success ? confirmBody.data.cashboxId ?? null : null;
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = await client.query(
        `SELECT r.*, c.name AS cname, s.name AS sname
         FROM return_invoices r
         LEFT JOIN customers c ON c.id = r.customer_id AND c.company_id = r.company_id
         LEFT JOIN suppliers s ON s.id = r.supplier_id AND s.company_id = r.company_id
         WHERE r.id=$1 AND r.company_id=$2
         FOR UPDATE OF r`,
        [id, companyId],
      );
      if (!row.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'فاتورة المرتجع غير موجودة', 'NOT_FOUND');
      }
      const r = row.rows[0] as Record<string, unknown>;
      try { await assertFreshVersion(client, 'return_invoices', companyId, id, r.row_version as number); } catch (e) { await client.query('ROLLBACK'); throw e; }
      if (r.status !== 'DRAFT') {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'لا يمكن التأكيد في هذه الحالة', 'INVALID_STATE');
      }

      // قفل فاتورة البيع الأصلية (FOR UPDATE) قبل التحقق يمنع السباق بين الإلغاء وتأكيد المرتجع خصوصاً لفواتير القص المعلّقة/الإرساليات
      if (r.original_sales_invoice_id) {
        const parentLock = await client.query<{ document_status: string }>(
          `SELECT document_status FROM sales_invoices WHERE id=$1 AND company_id=$2 FOR UPDATE`,
          [r.original_sales_invoice_id, companyId],
        );
        if (!parentLock.rows.length || parentLock.rows[0].document_status !== 'CONFIRMED') {
          await client.query('ROLLBACK');
          return sendError(reply, 400, 'فاتورة البيع الأصلية ملغاة أو غير مؤكدة ولا يمكن تأكيد مرتجع عليها', 'INVALID_STATE');
        }
      }

      const draftBody = await loadReturnInvoiceAsDraftBody(client, companyId, id);
      if (!draftBody) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'فاتورة المرتجع غير موجودة', 'NOT_FOUND');
      }

      let validated;
      try {
        validated = await validateAndBuildReturnDraft(client, companyId, draftBody, {
          excludeReturnId: id,
          warehouseIds: warehouseIds ?? null,
          allowLegacyCutRollRedirect: true,
        });
      } catch (e) {
        await client.query('ROLLBACK');
        if (typeof e === 'object' && e !== null && 'code' in e) {
          const code = (e as { code: string }).code;
          if (code === 'VALIDATION') {
            return sendError(reply, 400, e instanceof Error ? e.message : String(e), 'VALIDATION');
          }
          if (code === 'FORBIDDEN') {
            return sendError(reply, 403, e instanceof Error ? e.message : String(e), 'FORBIDDEN');
          }
          if (code === 'NOT_FOUND') {
            return sendError(reply, 404, e instanceof Error ? e.message : String(e), 'NOT_FOUND');
          }
        }
        throw e;
      }

      // مسودة قديمة محفوظة بـ original_roll_id أو NULL لسطر قص: نصحّح ربط السطر للقطعة المقصوصة قبل استعادة المخزون
      if (validated.redirectedCutLines?.length) {
        for (const redir of validated.redirectedCutLines) {
          await client.query(
            `UPDATE return_invoice_lines
                SET fabric_roll_id=$3
              WHERE company_id=$1 AND return_invoice_id=$2
                AND original_sales_invoice_line_id=$4
                AND (($5::uuid IS NULL AND fabric_roll_id IS NULL) OR fabric_roll_id=$5::uuid)`,
            [companyId, id, redir.toRollId, redir.originalSalesInvoiceLineId, redir.fromRollId],
          );
        }
      }

      const { linesForCogs } = await applyReturnInvoiceInventory(client, {
        companyId,
        userId,
        returnInvoiceId: id,
        returnNo: r.return_no as string,
        returnType: r.return_type as 'SALES_RETURN' | 'PURCHASE_RETURN',
        lines: validated.stockInputs,
      });

      const returnDateStr =
        r.return_date instanceof Date
          ? (r.return_date as Date).toISOString().slice(0, 10)
          : String(r.return_date).slice(0, 10);

      const settlementType = validated.settlementType ?? 'CREDIT_BALANCE';
      if (settlementType === 'CASH_REFUND' && !cashboxId) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'تسوية الرد النقدي تتطلب اختيار صندوق', 'VALIDATION');
      }

      const ccy = String(r.currency_code || (await resolveCompanyDefaultCurrency(client, companyId))).trim().toUpperCase();
      const usdConverted =
        ccy === 'USD'
          ? true
          : r.usd_converted !== false && (await effectiveConvertToUsd(client, companyId, ccy, undefined)) !== false;
      const rawRate = Number(r.exchange_rate_to_usd);
      const exchangeRateToUsd = !usdConverted
        ? 1
        : ccy === 'USD'
          ? 1
          : Number.isFinite(rawRate) && rawRate > 0
            ? rawRate
            : ((await getExchangeRateToUsdTx(client, companyId, ccy)) ?? NaN);
      if (usdConverted && (!Number.isFinite(exchangeRateToUsd) || exchangeRateToUsd <= 0)) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'لا يمكن تأكيد المرتجع بدون سعر صرف', 'VALIDATION');
      }
      const totalAmt = validated.totalAmount;
      const totalUsd = !usdConverted ? 0 : computeUsd(totalAmt, exchangeRateToUsd);
      if (
        Math.abs(Number(r.discount_total ?? 0) - validated.discountTotal) > 1e-4 ||
        Math.abs(Number(r.tax_total ?? 0) - validated.taxTotal) > 1e-4 ||
        Math.abs(Number(r.total_amount ?? 0) - totalAmt) > 1e-4
      ) {
        const discUsd = !usdConverted ? 0 : computeUsd(validated.discountTotal, exchangeRateToUsd);
        const taxUsd = !usdConverted ? 0 : computeUsd(validated.taxTotal, exchangeRateToUsd);
        await client.query(
          `UPDATE return_invoices
              SET discount_total=$3, tax_total=$4, total_amount=$5,
                  discount_total_usd=$6, tax_total_usd=$7, total_amount_usd=$8, updated_at=now()
            WHERE id=$1 AND company_id=$2`,
          [id, companyId, validated.discountTotal, validated.taxTotal, totalAmt, discUsd, taxUsd, totalUsd],
        );
      }

      await postReturnInvoiceToGl(client, {
        companyId,
        returnInvoiceId: id,
        returnNo: r.return_no as string,
        returnDate: returnDateStr,
        returnType: r.return_type as 'SALES_RETURN' | 'PURCHASE_RETURN',
        totalAmountUsd: usdConverted ? totalUsd : totalAmt,
        currencyCode: ccy,
        ledgerCurrency: usdConverted ? undefined : ccy,
        customerId: (r.customer_id as string | null) ?? null,
        supplierId: (r.supplier_id as string | null) ?? null,
        userId,
        settlementType,
        cashboxId,
        linesForCogs: r.return_type === 'SALES_RETURN' ? linesForCogs : undefined,
      });

      if (settlementType === 'CASH_REFUND' && cashboxId && totalAmt > 0) {
        const partyType = r.return_type === 'SALES_RETURN' ? 'CUSTOMER' : 'SUPPLIER';
        const partyId = (partyType === 'CUSTOMER' ? r.customer_id : r.supplier_id) as string | null;
        const partyName = String((partyType === 'CUSTOMER' ? r.cname : r.sname) ?? 'جهة');
        if (!partyId) {
          await client.query('ROLLBACK');
          return sendError(reply, 400, 'المرتجع يتطلب طرفاً محدداً للرد النقدي', 'VALIDATION');
        }
        await applyReturnCashRefundCashbox(client, {
          companyId,
          returnInvoiceId: id,
          returnNo: r.return_no as string,
          returnType: r.return_type as 'SALES_RETURN' | 'PURCHASE_RETURN',
          amount: totalAmt,
          currencyCode: ccy,
          exchangeRateToUsd,
          amountUsd: totalUsd,
          cashboxId,
          partyType,
          partyId,
          partyName,
          userId,
        });
      }

      await client.query(
        `UPDATE return_invoices SET status='CONFIRMED', posted_at=now(), updated_at=now() WHERE id=$1 AND company_id=$2`,
        [id, companyId],
      );

      // Must run AFTER the status flip above: refresh*ReturnFulfillment sums
      // CONFIRMED return_invoice_lines for the original invoice/lines, and
      // this very return row has to already read back as CONFIRMED within
      // this same transaction or it gets excluded from its own sum —
      // leaving the original invoice stuck at NOT_RETURNED despite a
      // just-confirmed return (observed in production for FB0000014 / RTN-MUZGVHJ6-428983).
      const osId = r.original_sales_invoice_id as string | null;
      const opId = r.original_purchase_invoice_id as string | null;
      if (osId) await refreshSalesInvoiceReturnFulfillment(client, companyId, osId);
      if (opId) await refreshPurchaseInvoiceReturnFulfillment(client, companyId, opId);

      const isCashRefund = settlementType === 'CASH_REFUND' && Boolean(cashboxId) && totalAmt > 0;
      const confirmPartyType: 'CUSTOMER' | 'SUPPLIER' | null =
        r.customer_id ? 'CUSTOMER' : r.supplier_id ? 'SUPPLIER' : null;
      const confirmPartyId = (confirmPartyType === 'CUSTOMER' ? r.customer_id : r.supplier_id) as string | null;
      const confirmPartyName = String((confirmPartyType === 'CUSTOMER' ? r.cname : r.sname) ?? '');
      if (confirmPartyType && confirmPartyId && confirmPartyName) {
        let partyLogId: string | null = null;
        if (!isCashRefund) {
          partyLogId = await insertPartyActivityLog(client, {
            companyId,
            partyType: confirmPartyType,
            partyId: confirmPartyId,
            partyName: confirmPartyName,
            activityType: 'RETURN',
            description: `تأكيد مرتجع ${r.return_no}`,
            userId,
            referenceType: 'RETURN_INVOICE',
            referenceId: id,
            referenceNo: r.return_no as string,
            amount: r.total_amount != null ? Number(r.total_amount) : null,
            currencyCode: r.currency_code as string,
          });
        }
        await recordPartyAuditEvent(client, {
          companyId,
          userId,
          approvedByUserId: userId,
          partyType: confirmPartyType,
          partyId: confirmPartyId,
          partyName: confirmPartyName,
          action: 'RETURN_CONFIRMED',
          categoryGroup: 'FINANCIAL',
          entityType: 'return_invoice',
          entityId: id,
          referenceType: 'RETURN_INVOICE',
          referenceId: id,
          referenceNo: r.return_no as string,
          status: 'CONFIRMED',
          amount: settlementType === 'NO_FINANCIAL_EFFECT' ? null : totalAmt,
          currencyCode: String(r.currency_code || 'USD'),
          financialDelta: settlementType === 'CREDIT_BALANCE' ? (confirmPartyType === 'CUSTOMER' ? -totalAmt : totalAmt) : 0,
          reason: (r.reason as string | null) ?? null,
          description: `اعتماد مرتجع رقم ${r.return_no} ${settlementType === 'NO_FINANCIAL_EFFECT' ? '(بدون أثر مالي)' : `(${totalAmt} ${r.currency_code})`}`,
          before: { status: 'DRAFT' },
          after: { status: 'CONFIRMED', settlementType, totalAmount: settlementType === 'NO_FINANCIAL_EFFECT' ? null : totalAmt, currencyCode: r.currency_code },
          extra: { amountKind: settlementType === 'NO_FINANCIAL_EFFECT' ? 'NON_FINANCIAL' : 'PRICED' },
          eventKey: `RT_CF:${id}`,
          partyLogId,
        });
      }

      await client.query('COMMIT');
      return reply.send({
        ok: true,
        data: { id, status: 'CONFIRMED' },
      });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });

  // Financial cancel: single transaction — lock return row, reverse inventory + GL + cashbox (CASH_REFUND).
  app.patch('/:id/cancel', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = cancelBodySchema.safeParse((req.body as object | undefined) ?? {});
    const cancellationReason = parsed.success ? parsed.data : null;

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const cur = await client.query(
        `SELECT ri.id, ri.status, ri.return_no, ri.return_type, ri.settlement_type,
                ri.total_amount, ri.currency_code,
                ri.original_sales_invoice_id, ri.original_purchase_invoice_id,
                ri.customer_id, ri.supplier_id,
                c.name AS cname, s.name AS sname
         FROM return_invoices ri
         LEFT JOIN customers c ON c.id = ri.customer_id AND c.company_id = ri.company_id
         LEFT JOIN suppliers s ON s.id = ri.supplier_id AND s.company_id = ri.company_id
         WHERE ri.id=$1 AND ri.company_id=$2
         FOR UPDATE OF ri`,
        [id, companyId],
      );
      if (!cur.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'فاتورة المرتجع غير موجودة', 'NOT_FOUND');
      }
      try { await assertFreshVersion(client, 'return_invoices', companyId, id); } catch (e) { await client.query('ROLLBACK'); throw e; }
      const inv = cur.rows[0] as {
        status: string;
        return_no: string;
        return_type: string;
        settlement_type: string | null;
        total_amount: string | null;
        currency_code: string | null;
        original_sales_invoice_id: string | null;
        original_purchase_invoice_id: string | null;
        customer_id: string | null;
        supplier_id: string | null;
        cname: string | null;
        sname: string | null;
      };
      if (inv.status === 'CANCELLED') {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'المرتجع ملغى مسبقاً', 'INVALID_STATE');
      }
      if (inv.status !== 'CONFIRMED') {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'الإلغاء المحاسبي متاح للمرتجعات المؤكدة فقط', 'INVALID_STATE');
      }

      await reverseReturnInvoiceInventory(client, {
        companyId,
        returnInvoiceId: id,
        returnNo: inv.return_no,
        userId,
      });
      await reverseReturnInvoiceGl(client, {
        companyId,
        returnInvoiceId: id,
        returnNo: inv.return_no,
        userId,
      });

      if (String(inv.settlement_type ?? '') === 'CASH_REFUND') {
        const partyType = inv.return_type === 'SALES_RETURN' ? 'CUSTOMER' : 'SUPPLIER';
        const partyId = (partyType === 'CUSTOMER' ? inv.customer_id : inv.supplier_id) as string | null;
        const partyName = String((partyType === 'CUSTOMER' ? inv.cname : inv.sname) ?? 'جهة');
        await reverseReturnCashRefundCashbox(client, {
          companyId,
          returnInvoiceId: id,
          returnNo: inv.return_no,
          returnType: inv.return_type as 'SALES_RETURN' | 'PURCHASE_RETURN',
          partyType,
          partyId,
          partyName,
          userId,
        });
      }

      await client.query(
        `UPDATE return_invoices SET
           status='CANCELLED',
           cancelled_at=now(),
           cancellation_reason=$3,
           updated_at=now()
         WHERE id=$1 AND company_id=$2`,
        [id, companyId, cancellationReason],
      );

      if (inv.original_sales_invoice_id) {
        await refreshSalesInvoiceReturnFulfillment(client, companyId, inv.original_sales_invoice_id);
      }
      if (inv.original_purchase_invoice_id) {
        await refreshPurchaseInvoiceReturnFulfillment(client, companyId, inv.original_purchase_invoice_id);
      }

      const isNoFinCancel = String(inv.settlement_type ?? '') === 'NO_FINANCIAL_EFFECT';
      const cancelPartyType: 'CUSTOMER' | 'SUPPLIER' = inv.return_type === 'SALES_RETURN' ? 'CUSTOMER' : 'SUPPLIER';
      const cancelPartyId = (cancelPartyType === 'CUSTOMER' ? inv.customer_id : inv.supplier_id) as string | null;
      const cancelPartyName = (cancelPartyType === 'CUSTOMER' ? inv.cname : inv.sname) ?? null;
      const cancelAmt = isNoFinCancel ? null : (inv.total_amount != null ? Number(inv.total_amount) : null);
      const cancelCur = inv.currency_code?.trim()
        ? String(inv.currency_code).trim().toUpperCase()
        : await resolveCompanyDefaultCurrency(client, companyId);
      if (cancelPartyId) {
        await recordPartyAuditEvent(client, {
          companyId,
          userId,
          partyType: cancelPartyType,
          partyId: cancelPartyId,
          partyName: cancelPartyName,
          action: 'RETURN_CANCELLED',
          categoryGroup: 'FINANCIAL',
          entityType: 'return_invoice',
          entityId: id,
          referenceType: 'RETURN_INVOICE',
          referenceId: id,
          referenceNo: inv.return_no,
          status: 'CANCELLED',
          amount: cancelAmt,
          currencyCode: cancelCur,
          financialDelta: cancelAmt !== null && String(inv.settlement_type ?? '') === 'CREDIT_BALANCE'
            ? (cancelPartyType === 'CUSTOMER' ? cancelAmt : -cancelAmt)
            : 0,
          reason: typeof cancellationReason === 'string' ? cancellationReason : cancellationReason ? String((cancellationReason as { reason?: string }).reason ?? '') || null : null,
          description: `إلغاء مرتجع رقم ${inv.return_no}${isNoFinCancel ? ' (بدون أثر مالي)' : ''}`,
          before: { status: 'CONFIRMED', totalAmount: cancelAmt, currencyCode: cancelCur },
          after: { status: 'CANCELLED' },
          extra: { amountKind: isNoFinCancel ? 'NON_FINANCIAL' : 'PRICED' },
          eventKey: `RT_CA:${id}`,
        });
      }

      await client.query('COMMIT');
      return reply.send({ ok: true, data: { id, status: 'CANCELLED' } });
    } catch (e) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err.code === 'INVALID_STOCK') return sendError(reply, 400, err.message || '', 'INVALID_STOCK');
      throw e;
    } finally {
      client.release();
    }
  });

  /** QA07-07: حذف مسودة مرتجع فقط (المرتجعات المؤكدة تُلغى محاسبياً عبر PATCH /:id/cancel). */
  app.delete('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const r = await client.query<{ id: string; status: string }>(
        `SELECT id, status FROM return_invoices WHERE id=$1 AND company_id=$2 FOR UPDATE`,
        [id, companyId],
      );
      if (!r.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'المرتجع غير موجود', 'NOT_FOUND');
      }
      if (r.rows[0].status !== 'DRAFT') {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'لا يمكن حذف إلا مسودة المرتجع — المرتجع المؤكد يُلغى محاسبياً', 'INVALID_STATE');
      }
      await client.query(`DELETE FROM return_invoice_lines WHERE return_invoice_id=$1 AND company_id=$2`, [id, companyId]);
      await client.query(`DELETE FROM return_invoices WHERE id=$1 AND company_id=$2`, [id, companyId]);
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { id, deleted: true } });
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally {
      client.release();
    }
  });
};
