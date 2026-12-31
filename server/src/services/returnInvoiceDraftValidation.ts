import type { PoolClient } from 'pg';
import { effectiveConvertToUsd } from './nativeLedgerPolicy.js';
import { getExchangeRateToUsdTx } from './exchangeRateService.js';
import { resolveCompanyDefaultCurrency } from '../utils/defaultCurrency.js';
import { z } from 'zod';
import { getSourcePurchaseInvoiceForReturn, purchaseReturnBlock, getSourceSalesInvoiceForReturn } from './returnInvoiceEligibilityService.js';
import { assertQtyWithinAvailable, returnQtyToMeters } from './returnInvoiceQtyHelpers.js';
import type { ReturnLineStockInput } from './returnInvoiceStockService.js';
import { validateReturnStockLineCoverage } from './returnInvoiceStockService.js';
import { warehouseAllowed, type WarehouseScope } from './warehouseAccess.js';

const EPS = 1e-4;

/** Exported for tests — true when settlement forbids any roll-linked quantity. */
export function noFinancialEffectConflictsWithPhysicalLines(
  settlementType: string,
  lines: Array<{ fabricRollId: string | null; quantity: number }>,
): boolean {
  if (settlementType !== 'NO_FINANCIAL_EFFECT') return false;
  return lines.some((l) => l.fabricRollId != null && l.quantity > EPS);
}

export const settlementTypeSchema = z.enum(['CREDIT_BALANCE', 'CASH_REFUND', 'MIXED', 'NO_FINANCIAL_EFFECT']);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function resolveRollIdFromRef(
  client: PoolClient,
  companyId: string,
  ref: string | null | undefined,
): Promise<string | null> {
  const raw = ref?.trim();
  if (!raw) return null;
  if (UUID_RE.test(raw)) return raw;
  const r = await client.query<{ id: string }>(
    `SELECT id FROM fabric_rolls WHERE company_id=$1 AND LOWER(barcode)=LOWER($2) LIMIT 1`,
    [companyId, raw],
  );
  if (!r.rows.length) {
    throw Object.assign(new Error(`لم يتم العثور على توب بالباركود «${raw}»`), { code: 'VALIDATION' });
  }
  return r.rows[0].id;
}

export const draftLineSchema = z.object({
  description: z.string().min(1, 'وصف السطر مطلوب'),
  quantity: z.coerce.number().nonnegative(),
  unitPrice: z.coerce.number().nonnegative(),
  unit: z.enum(['meter', 'yard', 'kg']).optional().default('meter'),
  fabricRollId: z.string().trim().optional().nullable(),
  fabricRollBarcode: z.string().trim().optional().nullable(),
  fabricItemId: z.string().uuid().optional().nullable(),
  originalSalesInvoiceLineId: z.string().uuid().optional().nullable(),
  originalPurchaseInvoiceLineId: z.string().uuid().optional().nullable(),
  returnReason: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
});

export const createReturnBodySchema = z.object({
  returnType: z.enum(['SALES_RETURN', 'PURCHASE_RETURN']),
  customerId: z.string().uuid().optional().nullable(),
  supplierId: z.string().uuid().optional().nullable(),
  originalSalesInvoiceId: z.string().uuid().optional().nullable(),
  originalPurchaseInvoiceId: z.string().uuid().optional().nullable(),
  originalInvoiceNo: z.string().optional().nullable(),
  returnDate: z.string().optional(),
  currencyCode: z.string().min(1).optional(),
  exchangeRateToUsd: z.coerce.number().optional(),
  /** false (مع عملة غير الدولار، مرتجع بلا فاتورة أصلية) = بعملته فقط بلا معادل دولار. */
  convertToUsd: z.boolean().optional(),
  discountTotal: z.coerce.number().nonnegative().optional(),
  taxTotal: z.coerce.number().nonnegative().optional(),
  notes: z.string().optional().nullable(),
  reason: z.string().optional().nullable(),
  settlementType: settlementTypeSchema.optional().default('CREDIT_BALANCE'),
  lines: z.array(draftLineSchema).min(1, 'سطر واحد على الأقل'),
});

export type CreateReturnBody = z.infer<typeof createReturnBodySchema>;

export type NormalizedReturnLine = {
  description: string;
  quantity: number;
  unit: 'meter' | 'yard' | 'kg';
  unitPrice: number;
  lineTotal: number;
  fabricRollId: string | null;
  fabricItemId: string | null;
  originalSalesInvoiceLineId: string | null;
  originalPurchaseInvoiceLineId: string | null;
  returnedFromQuantity: number | null;
  returnReason: string | null;
  notes: string | null;
};

export type ValidatedReturnDraft = {
  linked: boolean;
  settlementType: string;
  reason: string | null;
  originalSalesInvoiceId: string | null;
  originalPurchaseInvoiceId: string | null;
  currencyCode: string;
  exchangeRateToUsd: number;
  /** false = المرتجع بعملته بلا معادل دولار. */
  usdConverted: boolean;
  subtotal: number;
  discountTotal: number;
  taxTotal: number;
  totalAmount: number;
  lines: NormalizedReturnLine[];
  stockInputs: ReturnLineStockInput[];
  /** أسطر مسودة قديمة أُعيد توجيه توبها من التوب الأصلي إلى القطعة المقصوصة عند التأكيد. */
  redirectedCutLines?: Array<{ originalSalesInvoiceLineId: string; fromRollId: string | null; toRollId: string }>;
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** مبالغ المسودة المحفوظة؛ تُمرَّر حين يعدّلها من لا يرى الأسعار، فلا تتغيّر مبالغ كتبها غيره. */
export type StoredReturnAmounts = { sourceId: string | null; subtotal: number; discountTotal: number; taxTotal: number };

export async function validateAndBuildReturnDraft(
  client: PoolClient,
  companyId: string,
  data: CreateReturnBody,
  opts: {
    excludeReturnId: string | null;
    stockAlreadyReceived?: boolean;
    previous?: StoredReturnAmounts;
    warehouseIds?: WarehouseScope | null;
    allowLegacyCutRollRedirect?: boolean;
  },
): Promise<ValidatedReturnDraft> {
  const st = data.settlementType ?? 'CREDIT_BALANCE';
  if (st === 'MIXED') {
    throw Object.assign(
      new Error('تسوية مختلطة غير مفعّلة بعد — استخدم تخفيض ذمة أو رد نقدي أو بدون أثر مالي'),
      { code: 'VALIDATION' },
    );
  }

  if (data.returnType === 'SALES_RETURN' && data.supplierId) {
    throw Object.assign(new Error('مرتجع المبيعات لا يقبل مورداً'), { code: 'VALIDATION' });
  }
  if (data.returnType === 'PURCHASE_RETURN' && data.customerId) {
    throw Object.assign(new Error('مرتجع المشتريات لا يقبل عميلاً'), { code: 'VALIDATION' });
  }

  const linkedSales = data.originalSalesInvoiceId != null;
  const linkedPurchase = data.originalPurchaseInvoiceId != null;
  if (linkedSales && linkedPurchase) {
    throw Object.assign(new Error('لا يمكن ربط مرتجع بفاتورة بيع وشراء معاً'), { code: 'VALIDATION' });
  }
  const linked = linkedSales || linkedPurchase;

  if (data.returnType === 'SALES_RETURN' && linked && !linkedSales) {
    throw Object.assign(new Error('مرتجع المبيعات المرتبط يتطلب فاتورة بيع أصلية'), { code: 'VALIDATION' });
  }
  if (data.returnType === 'PURCHASE_RETURN' && linked && !linkedPurchase) {
    throw Object.assign(new Error('مرتجع المشتريات المرتبط يتطلب فاتورة شراء أصلية'), { code: 'VALIDATION' });
  }

  let currencyCode = data.currencyCode?.trim()
    ? data.currencyCode.trim().toUpperCase()
    : await resolveCompanyDefaultCurrency(client, companyId);
  let exchangeRateToUsd = data.exchangeRateToUsd != null ? Number(data.exchangeRateToUsd) : NaN;
  // يرث المرتجع المرتبط قاعدة فاتورته الأصلية؛ غير المرتبط: حسب اختيار المستخدم.
  let usdConverted = !(currencyCode !== 'USD' && (await effectiveConvertToUsd(client, companyId, currencyCode, data.convertToUsd)) === false);

  const normalizedLines: NormalizedReturnLine[] = [];
  const redirectedCutLines: Array<{ originalSalesInvoiceLineId: string; fromRollId: string | null; toRollId: string }> = [];
  let subtotal = 0;
  let srcHeaderSubtotal = 0;
  let srcHeaderDiscount = 0;
  let srcHeaderTax = 0;

  if (linkedSales) {
    const src = await getSourceSalesInvoiceForReturn(client, companyId, data.originalSalesInvoiceId!, opts.excludeReturnId, opts.warehouseIds);
    if (!src) throw Object.assign(new Error('فاتورة البيع غير موجودة أو غير مؤكدة'), { code: 'NOT_FOUND' });
    const h = src.header as {
      customer_id: string; currency_code: string; exchange_rate_to_usd?: string | number; usd_converted?: boolean;
      subtotal?: string | number; discount_total?: string | number; tax_total?: string | number;
    };
    srcHeaderSubtotal = Number(h.subtotal ?? 0);
    srcHeaderDiscount = Number(h.discount_total ?? 0);
    srcHeaderTax = Number(h.tax_total ?? 0);
    if (String(h.customer_id) !== String(data.customerId)) {
      throw Object.assign(new Error('العميل لا يطابق فاتورة البيع الأصلية'), { code: 'VALIDATION' });
    }
    currencyCode = h.currency_code?.trim()
      ? String(h.currency_code).trim().toUpperCase()
      : await resolveCompanyDefaultCurrency(client, companyId);
    usdConverted =
      currencyCode === 'USD'
        ? true
        : h.usd_converted !== false && (await effectiveConvertToUsd(client, companyId, currencyCode, undefined)) !== false;
    if (currencyCode === 'USD' || !usdConverted) {
      exchangeRateToUsd = 1;
    } else {
      const srcRate = h.exchange_rate_to_usd != null && h.usd_converted !== false ? Number(h.exchange_rate_to_usd) : NaN;
      exchangeRateToUsd = Number.isFinite(srcRate) && srcRate > 0
        ? srcRate
        : ((await getExchangeRateToUsdTx(client, companyId, currencyCode)) ?? NaN);
      if (!Number.isFinite(exchangeRateToUsd) || exchangeRateToUsd <= 0) {
        throw Object.assign(new Error('لا يمكن تنفيذ العملية بدون سعر صرف'), { code: 'VALIDATION' });
      }
    }

    const lineMap = new Map(src.lines.map((l) => [l.id, l]));

    for (const ln of data.lines) {
      let up = ln.unitPrice;
      let desc = ln.description;
      let fr = await resolveRollIdFromRef(client, companyId, ln.fabricRollId ?? ln.fabricRollBarcode);
      let fi = ln.fabricItemId ?? null;
      let osId = ln.originalSalesInvoiceLineId ?? null;
      let unitOut: 'meter' | 'yard' | 'kg' = ln.unit ?? 'meter';

      if (ln.quantity > EPS) {
        if (!osId) {
          throw Object.assign(new Error('كل بنود الكمية يجب أن ترتبط بسطر فاتورة البيع الأصلية'), { code: 'VALIDATION' });
        }
        const srcLn = lineMap.get(osId);
        if (!srcLn) {
          throw Object.assign(new Error('سطر غير موجود في فاتورة البيع الأصلية'), { code: 'VALIDATION' });
        }
        if (!opts.stockAlreadyReceived) {
          if (srcLn.is_roll_cut && srcLn.fabric_roll_id) {
            if (fr && srcLn.original_roll_id && String(fr) === String(srcLn.original_roll_id)) {
              if (opts.allowLegacyCutRollRedirect) {
                redirectedCutLines.push({
                  originalSalesInvoiceLineId: osId,
                  fromRollId: String(fr),
                  toRollId: String(srcLn.fabric_roll_id),
                });
                fr = srcLn.fabric_roll_id;
              } else {
                throw Object.assign(
                  new Error(
                    `التوب ${srcLn.original_barcode ?? ''} هو التوب الأصلي — استخدم باركود القطعة المقصوصة (${srcLn.barcode ?? ''}) لإرجاعها`,
                  ),
                  { code: 'VALIDATION' },
                );
              }
            } else if (fr && String(fr) !== String(srcLn.fabric_roll_id)) {
              throw Object.assign(
                new Error(`التوب المختار لا يطابق القطعة المقصوصة في سطر الفاتورة (${srcLn.barcode ?? ''})`),
                { code: 'VALIDATION' },
              );
            } else if (!fr) {
              if (opts.allowLegacyCutRollRedirect && osId && srcLn.fabric_roll_id) {
                redirectedCutLines.push({
                  originalSalesInvoiceLineId: osId,
                  fromRollId: null,
                  toRollId: String(srcLn.fabric_roll_id),
                });
              }
              fr = srcLn.fabric_roll_id;
            }
          } else {
            if (srcLn.fabric_roll_id && fr && String(fr) !== String(srcLn.fabric_roll_id)) {
              throw Object.assign(new Error(`التوب المختار لا يطابق سطر الفاتورة (${srcLn.barcode ?? ''})`), { code: 'VALIDATION' });
            }
            if (!fr && srcLn.fabric_roll_id) {
              fr = srcLn.fabric_roll_id;
            }
          }
        }
        if (!fi && srcLn.fabric_item_id) {
          fi = srcLn.fabric_item_id;
        }
        if (up <= 0) {
          up = Number(srcLn.unit_price);
        }
        if (!desc?.trim()) desc = srcLn.description || 'بند مرتجع';
        // سطر بيع بالكيلو يُرجَع بالكيلو (وحدة المرتجع تتبع وحدة السطر الأصلي) كي لا يُحتسب أمتاراً في التقارير
        if (String(srcLn.unit) === 'kg') unitOut = 'kg';

        const reqM = returnQtyToMeters(ln.quantity, unitOut);
        assertQtyWithinAvailable(reqM, srcLn.available_meters, `سطر ${srcLn.line_no}`);
      }

      const lt = round2(ln.quantity * up);
      subtotal += lt;

      normalizedLines.push({
        description: desc.trim() || 'بند مرتجع',
        quantity: ln.quantity,
        unit: unitOut,
        unitPrice: up,
        lineTotal: lt,
        fabricRollId: fr,
        fabricItemId: fi,
        originalSalesInvoiceLineId: osId,
        originalPurchaseInvoiceLineId: null,
        returnedFromQuantity: osId && ln.quantity > EPS ? ln.quantity : null,
        returnReason: ln.returnReason ?? null,
        notes: ln.notes ?? null,
      });
    }
  } else if (linkedPurchase) {
    const src = await getSourcePurchaseInvoiceForReturn(client, companyId, data.originalPurchaseInvoiceId!, opts.excludeReturnId);
    if (!src) throw Object.assign(new Error('فاتورة الشراء غير موجودة أو غير مؤكدة'), { code: 'NOT_FOUND' });
    const h = src.header as {
      supplier_id: string; currency_code: string; exchange_rate_to_usd?: string | number; usd_converted?: boolean;
      subtotal?: string | number; discount_total?: string | number; tax_total?: string | number;
    };
    srcHeaderSubtotal = Number(h.subtotal ?? 0);
    srcHeaderDiscount = Number(h.discount_total ?? 0);
    srcHeaderTax = Number(h.tax_total ?? 0);
    if (String(h.supplier_id) !== String(data.supplierId)) {
      throw Object.assign(new Error('المورد لا يطابق فاتورة الشراء الأصلية'), { code: 'VALIDATION' });
    }
    currencyCode = h.currency_code?.trim()
      ? String(h.currency_code).trim().toUpperCase()
      : await resolveCompanyDefaultCurrency(client, companyId);
    usdConverted =
      currencyCode === 'USD'
        ? true
        : h.usd_converted !== false && (await effectiveConvertToUsd(client, companyId, currencyCode, undefined)) !== false;
    if (currencyCode === 'USD' || !usdConverted) {
      exchangeRateToUsd = 1;
    } else {
      const srcRate = h.exchange_rate_to_usd != null && h.usd_converted !== false ? Number(h.exchange_rate_to_usd) : NaN;
      exchangeRateToUsd = Number.isFinite(srcRate) && srcRate > 0
        ? srcRate
        : ((await getExchangeRateToUsdTx(client, companyId, currencyCode)) ?? NaN);
      if (!Number.isFinite(exchangeRateToUsd) || exchangeRateToUsd <= 0) {
        throw Object.assign(new Error('لا يمكن تنفيذ العملية بدون سعر صرف'), { code: 'VALIDATION' });
      }
    }

    const lineMap = new Map(src.lines.map((l) => [l.id, l]));

    for (const ln of data.lines) {
      let up = ln.unitPrice;
      let opId = ln.originalPurchaseInvoiceLineId ?? null;
      let unitOut: 'meter' | 'yard' | 'kg' = ln.unit ?? 'meter';
      let desc = ln.description;
      let fr = await resolveRollIdFromRef(client, companyId, ln.fabricRollId ?? ln.fabricRollBarcode);
      let fi = ln.fabricItemId ?? null;

      if (ln.quantity > EPS) {
        if (!opId) {
          throw Object.assign(new Error('كل بنود الكمية يجب أن ترتبط بسطر فاتورة الشراء الأصلية'), { code: 'VALIDATION' });
        }
        const srcLn = lineMap.get(opId);
        if (!srcLn) {
          throw Object.assign(new Error('سطر غير موجود في فاتورة الشراء الأصلية'), { code: 'NOT_FOUND' });
        }
        if (srcLn.fabric_roll_id && fr && String(fr) !== String(srcLn.fabric_roll_id)) {
          throw Object.assign(new Error(`التوب لا يطابق سطر فاتورة الشراء (${srcLn.barcode ?? ''})`), { code: 'VALIDATION' });
        }
        if (!fr && srcLn.fabric_roll_id) fr = srcLn.fabric_roll_id;
        if (!fi && srcLn.fabric_item_id) fi = srcLn.fabric_item_id;
        if (up <= 0) up = Number(srcLn.unit_price);
        if (!desc?.trim()) desc = srcLn.description || 'بند مرتجع';
        if (String(srcLn.unit) === 'kg') unitOut = 'kg';

        if (srcLn.blocked_status) throw purchaseReturnBlock(srcLn.barcode, srcLn.blocked_status);
        const reqM = returnQtyToMeters(ln.quantity, unitOut);
        assertQtyWithinAvailable(reqM, srcLn.available_meters, `سطر ${srcLn.line_no}`);
      }

      const lt = round2(ln.quantity * up);
      subtotal += lt;

      normalizedLines.push({
        description: desc.trim() || 'بند مرتجع',
        quantity: ln.quantity,
        unit: unitOut,
        unitPrice: up,
        lineTotal: lt,
        fabricRollId: fr,
        fabricItemId: fi,
        originalSalesInvoiceLineId: null,
        originalPurchaseInvoiceLineId: opId,
        returnedFromQuantity: opId && ln.quantity > EPS ? ln.quantity : null,
        returnReason: ln.returnReason ?? null,
        notes: ln.notes ?? null,
      });
    }
  } else {
    if (!Number.isFinite(exchangeRateToUsd) || exchangeRateToUsd <= 0) {
      exchangeRateToUsd = currencyCode === 'USD' ? 1 : NaN;
    }
    for (const ln of data.lines) {
      const up = ln.unitPrice;
      const lt = round2(ln.quantity * up);
      subtotal += lt;
      const resolvedRoll = await resolveRollIdFromRef(client, companyId, ln.fabricRollId ?? ln.fabricRollBarcode);
      normalizedLines.push({
        description: ln.description.trim(),
        quantity: ln.quantity,
        unit: ln.unit ?? 'meter',
        unitPrice: up,
        lineTotal: lt,
        fabricRollId: resolvedRoll,
        fabricItemId: ln.fabricItemId ?? null,
        originalSalesInvoiceLineId: null,
        originalPurchaseInvoiceLineId: null,
        returnedFromQuantity: null,
        returnReason: ln.returnReason ?? null,
        notes: ln.notes ?? null,
      });
    }
  }

  // QA11-04: عند عدم تمرير خصم/ضريبة صراحة لمرتجع مرتبط، تُحتسب الحصة التناسبية تلقائياً من الفاتورة الأصلية
  const ratio = linked && srcHeaderSubtotal > 0 ? Math.min(1, round2(subtotal) / srcHeaderSubtotal) : 0;
  const share = (sourceAmount: number, r: number) => (linked && sourceAmount > 0 ? round2(sourceAmount * r) : 0);
  const prev = opts.previous && opts.previous.sourceId === (data.originalSalesInvoiceId ?? data.originalPurchaseInvoiceId ?? null) ? opts.previous : null;
  const prevRatio = prev && linked && srcHeaderSubtotal > 0 ? Math.min(1, prev.subtotal / srcHeaderSubtotal) : 0;
  const resolveAmount = (sent: number | undefined, stored: number | undefined, sourceAmount: number) => {
    if (sent !== undefined) return round2(sent);
    // مبلغ محفوظ يخالف الحصة التلقائية = كتبه مستخدم بيده، فيبقى كما هو
    if (stored !== undefined && Math.abs(stored - share(sourceAmount, prevRatio)) > 0.005) return round2(stored);
    return share(sourceAmount, ratio);
  };
  const discountTotal = resolveAmount(data.discountTotal, prev?.discountTotal, srcHeaderDiscount);
  const taxTotal = resolveAmount(data.taxTotal, prev?.taxTotal, srcHeaderTax);

  const totalAmount = round2(subtotal - discountTotal + taxTotal);
  if (st === 'NO_FINANCIAL_EFFECT' && Math.abs(totalAmount) > EPS) {
    throw Object.assign(
      new Error('نوع «بدون أثر مالي» يتطلب أن يكون إجمالي المرتجع صفراً'),
      { code: 'VALIDATION' },
    );
  }

  if (noFinancialEffectConflictsWithPhysicalLines(st, normalizedLines)) {
    throw Object.assign(
      new Error('نوع «بدون أثر مالي» لا يسمح بربط توب أو حركة مخزون — أزل التوب أو اختر تخفيض ذمة'),
      { code: 'VALIDATION' },
    );
  }

  const stockInputs: ReturnLineStockInput[] = normalizedLines.map((l) => ({
    fabricRollId: l.fabricRollId,
    quantity: l.quantity,
    unit: l.unit,
    originalSalesInvoiceLineId: l.originalSalesInvoiceLineId ?? null,
  }));

  // تقييد المستودع محصور بقطع القص فقط؛ المرتجع العادي ومرتجع الشراء يبقيان كما في الأساس 46140d8f
  if (opts.warehouseIds && data.returnType === 'SALES_RETURN') {
    const rollIds = [...new Set(normalizedLines.map((l) => l.fabricRollId).filter((id): id is string => Boolean(id)))];
    if (rollIds.length > 0) {
      const cutRollsQ = await client.query<{ barcode: string; warehouse_id: string | null }>(
        `SELECT barcode, warehouse_id::text AS warehouse_id
           FROM fabric_rolls
          WHERE company_id = $1 AND id = ANY($2::uuid[]) AND cut_from_roll_id IS NOT NULL`,
        [companyId, rollIds],
      );
      for (const cr of cutRollsQ.rows) {
        if (cr.warehouse_id && !warehouseAllowed(opts.warehouseIds, cr.warehouse_id)) {
          throw Object.assign(
            new Error(`القطعة المقصوصة ${cr.barcode} خارج المستودعات المسموح لك بها`),
            { code: 'FORBIDDEN' },
          );
        }
      }
    }
  }

  if (!linked) {
    validateReturnStockLineCoverage(stockInputs);
  } else {
    const anyRoll = stockInputs.some((s) => s.fabricRollId && s.quantity > EPS);
    if (anyRoll) {
      validateReturnStockLineCoverage(stockInputs);
    }
  }

  return {
    linked,
    settlementType: st,
    reason: data.reason?.trim() || null,
    originalSalesInvoiceId: linkedSales ? data.originalSalesInvoiceId! : null,
    originalPurchaseInvoiceId: linkedPurchase ? data.originalPurchaseInvoiceId! : null,
    currencyCode,
    exchangeRateToUsd,
    usdConverted,
    subtotal: round2(subtotal),
    discountTotal,
    taxTotal,
    totalAmount,
    lines: normalizedLines,
    stockInputs,
    ...(redirectedCutLines.length ? { redirectedCutLines } : {}),
  };
}

/** Rebuild request body from persisted return (for confirm-time revalidation). */
export async function loadReturnInvoiceAsDraftBody(
  client: PoolClient,
  companyId: string,
  returnId: string,
): Promise<CreateReturnBody | null> {
  const head = await client.query(
    `SELECT return_type, customer_id, supplier_id, original_invoice_no, return_date, currency_code,
            exchange_rate_to_usd, usd_converted, subtotal, discount_total, tax_total, notes,
            reason, settlement_type,
            original_sales_invoice_id, original_purchase_invoice_id
     FROM return_invoices WHERE id = $1 AND company_id = $2`,
    [returnId, companyId],
  );
  if (!head.rows.length) return null;
  const r = head.rows[0] as Record<string, unknown>;
  const rd = r.return_date as Date | string;
  const returnDate =
    rd instanceof Date ? rd.toISOString().slice(0, 10) : String(rd).slice(0, 10);

  const lines = await client.query(
    `SELECT description, quantity, COALESCE(unit, 'meter') AS unit, unit_price,
            fabric_roll_id, fabric_item_id, notes,
            original_sales_invoice_line_id, original_purchase_invoice_line_id,
            returned_from_quantity, return_reason
     FROM return_invoice_lines
     WHERE return_invoice_id = $1 AND company_id = $2
     ORDER BY id ASC`,
    [returnId, companyId],
  );

  const ccy = typeof r.currency_code === 'string' && r.currency_code.trim()
    ? r.currency_code.trim().toUpperCase()
    : await resolveCompanyDefaultCurrency(client, companyId);
  const usdConverted = r.usd_converted !== false;
  const storedRate = r.exchange_rate_to_usd != null ? Number(r.exchange_rate_to_usd) : NaN;
  const unpricedLinked = Boolean(r.original_sales_invoice_id || r.original_purchase_invoice_id)
    && [r.subtotal, r.discount_total, r.tax_total].every((v) => Number(v ?? 0) === 0);

  return {
    returnType: r.return_type as 'SALES_RETURN' | 'PURCHASE_RETURN',
    customerId: (r.customer_id as string | null) ?? null,
    supplierId: (r.supplier_id as string | null) ?? null,
    originalSalesInvoiceId: (r.original_sales_invoice_id as string | null) ?? null,
    originalPurchaseInvoiceId: (r.original_purchase_invoice_id as string | null) ?? null,
    originalInvoiceNo: (r.original_invoice_no as string | null) ?? null,
    returnDate,
    currencyCode: ccy,
    convertToUsd: usdConverted,
    exchangeRateToUsd: usdConverted && Number.isFinite(storedRate) && storedRate > 0 ? storedRate : undefined,
    // المحفوظ هو ما رآه المستخدم، فيُرحَّل كما هو حتى لو صفراً؛ إلا مسودة لم تُسعَّر بعد فتُحسب حصتها عند التأكيد
    discountTotal: unpricedLinked ? undefined : Number(r.discount_total ?? 0),
    taxTotal: unpricedLinked ? undefined : Number(r.tax_total ?? 0),
    notes: (r.notes as string | null) ?? null,
    reason: (r.reason as string | null) ?? null,
    settlementType: (() => {
      const stParse = settlementTypeSchema.safeParse(r.settlement_type ?? 'CREDIT_BALANCE');
      return stParse.success ? stParse.data : 'CREDIT_BALANCE';
    })(),
    lines: lines.rows.map((ln) => ({
      description: String(ln.description),
      quantity: Number(ln.quantity),
      unitPrice: Number(ln.unit_price),
      unit: (ln.unit === 'yard' ? 'yard' : ln.unit === 'kg' ? 'kg' : 'meter') as 'meter' | 'yard' | 'kg',
      fabricRollId: (ln.fabric_roll_id as string | null) ?? null,
      fabricItemId: (ln.fabric_item_id as string | null) ?? null,
      originalSalesInvoiceLineId: (ln.original_sales_invoice_line_id as string | null) ?? null,
      originalPurchaseInvoiceLineId: (ln.original_purchase_invoice_line_id as string | null) ?? null,
      returnReason: (ln.return_reason as string | null) ?? null,
      notes: (ln.notes as string | null) ?? null,
    })),
  };
}

/**
 * يعيد إلى التعديل ما لا يراه مستخدم بلا صلاحية أسعار: أسعار البنود كما هي محفوظة، ومبالغ المستند
 * تُترك لـ validateAndBuildReturnDraft ليُبقي ما كُتب يدوياً ويعيد حساب التلقائي.
 */
export function keepStoredReturnPrices(sent: CreateReturnBody, stored: CreateReturnBody): CreateReturnBody {
  const refs = (l: CreateReturnBody['lines'][number]) =>
    [l.originalSalesInvoiceLineId, l.originalPurchaseInvoiceLineId, l.fabricRollId, l.fabricRollBarcode].filter(Boolean) as string[];
  const left = [...stored.lines];
  const linked = sent.originalSalesInvoiceId != null || sent.originalPurchaseInvoiceId != null;
  const lines = sent.lines.map((line) => {
    const mine = refs(line);
    const at = left.findIndex((l) => (mine.length ? refs(l).some((ref) => mine.includes(ref)) : !refs(l).length && l.description.trim() === line.description.trim()));
    // سطر مضاف إلى مرتجع مرتبط: السعر من سطر المصدر لا مما أُرسل
    if (at < 0) return linked ? { ...line, unitPrice: 0 } : line;
    return { ...line, unitPrice: left.splice(at, 1)[0].unitPrice };
  });
  return linked
    ? { ...sent, lines, discountTotal: undefined, taxTotal: undefined }
    : { ...sent, lines, discountTotal: stored.discountTotal, taxTotal: stored.taxTotal };
}
