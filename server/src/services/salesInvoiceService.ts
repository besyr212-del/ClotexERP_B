import { normalizeItemUnit, lineSaleUnit, draftRollSale } from '../utils/saleUnit.js';
import { SALES_AWAITING_APPROVAL_SQL, SALES_NEEDS_PRICING_SQL, SALES_PRICING_STATE_SQL, SALES_WORKFLOW_STATE_SQL } from './pricingQueueService.js';
import { assertFreshVersion } from './realtimeSync.js';
import { fullWeight, soldWeightKg } from './returnInvoiceEligibilityService.js';
import { listPendingCutPricing, type PendingCutPricing } from './cutPricingQueueService.js';
import { lockInvoiceReservation, onSalesInvoiceConfirmedForReservation, onSalesInvoiceDraftDeletedForReservation, onSalesInvoiceVoidedForReservation } from './stockReservationInvoiceHooks.js';
import {reserveRoll,releaseRollReservation,getRollReservation,assertReservationForInvoice,consumeRollReservation} from './rollReservationService.js';
import { rollRestoreBlock } from './rollRestoreGuard.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { assertNoQualityHold } from './externalJobQualityHold.js';

/** Pool or client — list/detail helpers only need `.query`. */
type DbQuery = Pick<PoolClient, 'query'>;
import { postSalesInvoiceToGl, reverseSalesInvoiceGl } from './glPostingService.js';
import { isProductionCostPending } from './uncostedProductionService.js';
import { confirmedReturnsOf } from './voucherInvoiceLink.js';
import { applyVoucherConfirmation, cancelConfirmedVoucher, insertDraftVoucher } from './voucherCashboxService.js';
import { lockInvoicePayment, lockVoucherForParentCancel, saveVoucherBalanceSnapshot } from './voucherBalanceSnapshot.js';
import { getExchangeRateToUsdTx } from './exchangeRateService.js';
import { snapshotAdminCostForInvoice } from './adminCostService.js';
import { generateSequentialDocumentNo } from '../utils/documentNumbers.js';
import {
  assertSalesInvoiceCustomerMatchesOrder,
  assertInvoiceOrderRemaining,
  syncCustomerOrderFulfillmentForInvoice,
} from './customerOrderFulfillmentService.js';
import {
  allocateHeaderDiscountToLines,
  convertAmountToInvoiceCurrency,
  INVOICE_AMOUNT_EPS,
  validateInvoiceLineAmounts,
} from './invoiceAmountHelpers.js';
import { isStatementImportLineMetadata } from './statementImportSaleLines.js';
import { effectiveConvertToUsd } from './nativeLedgerPolicy.js';
import { resolveCompanyDefaultCurrency } from '../utils/defaultCurrency.js';
import { recordPartyAuditEvent } from './partyAuditLogService.js';
import {
  checkCutPieceSafeToRestoreOnVoid,
  loadSalesInvoiceCutsMap,
  type LockedCutPieceRow,
  type SalesLineCutLink, saleLineSourceRollSql } from './rollCutLinkHelper.js';

const EPS = INVOICE_AMOUNT_EPS;

export const invoiceLineSchema = z.object({
  fabricRollId: z.string().uuid().optional().nullable(),
  yarnLotId: z.string().uuid().optional().nullable(),
  /** يميّز سطر "قماش بالكيلو" (fabricRollId) عن "خيط بالكيلو" (yarnLotId) عند unit==='kg' —
   * افتراضي 'YARN' للتوافق التام مع كل الفواتير والواجهات القديمة التي لا ترسله. */
  commodityType: z.enum(['FABRIC', 'YARN']).default('YARN'),
  fabricItemId: z.string().uuid().optional().nullable(),
  variantId: z.string().uuid().optional().nullable(),
  warehouseId: z.string().uuid().optional().nullable(),
  description: z.string().optional().default(''),
  quantity: z.coerce.number().nonnegative(),
  unit: z.enum(['meter', 'yard', 'kg']).default('meter'),
  unitPrice: z.coerce.number().nonnegative(),
  lineDiscount: z.coerce.number().nonnegative().default(0),
  lineTax: z.coerce.number().nonnegative().default(0),
  lineTotal: z.coerce.number().nonnegative(),
  unitPriceUsd: z.coerce.number().nonnegative().optional(),
  lineDiscountUsd: z.coerce.number().nonnegative().optional(),
  lineTaxUsd: z.coerce.number().nonnegative().optional(),
  lineTotalUsd: z.coerce.number().nonnegative().optional(),
  metadata: z.record(z.unknown()).optional().nullable(),
  customerOrderLineId: z.string().uuid().optional().nullable(),
});

export const salesInvoiceCreateBaseSchema = z.object({
  invoiceNo: z.string().min(1),
  invoiceDate: z.string().min(1),
  customerId: z.string().uuid(),
  warehouseId: z.string().uuid().optional().nullable(),
  warehouseLabel: z.string().optional().nullable(),
  currencyCode: z.string().min(1).optional(),
  exchangeRateToUsd: z.coerce.number().optional(),
  /** false (مع عملة غير الدولار) = الفاتورة بعملتها فقط بلا معادل دولار، وتُرحَّل بعملتها. */
  convertToUsd: z.boolean().optional(),
  notes: z.string().optional().nullable(),
  subtotal: z.coerce.number().nonnegative(),
  discountTotal: z.coerce.number().nonnegative().default(0),
  taxTotal: z.coerce.number().nonnegative().default(0),
  discountMode: z.enum(['FIXED', 'PERCENT']).optional(),
  taxMode: z.enum(['FIXED', 'PERCENT']).optional(),
  totalAmount: z.coerce.number().nonnegative(),
  paidAmount: z.coerce.number().nonnegative().default(0),
  remainingAmount: z.coerce.number().nonnegative(),
  subtotalUsd: z.coerce.number().nonnegative().optional(),
  discountTotalUsd: z.coerce.number().nonnegative().optional(),
  taxTotalUsd: z.coerce.number().nonnegative().optional(),
  totalAmountUsd: z.coerce.number().nonnegative().optional(),
  paidAmountUsd: z.coerce.number().nonnegative().optional(),
  remainingAmountUsd: z.coerce.number().nonnegative().optional(),
  paymentStatus: z.enum(['unpaid', 'partial', 'paid']).default('unpaid'),
  lines: z.array(invoiceLineSchema).min(1),
  confirm: z.boolean().optional().default(false),
  customerOrderId: z.string().uuid().optional().nullable(),
  cashboxId: z.string().uuid().optional().nullable(),
  partyNameForVoucher: z.string().optional().nullable(),
});

const salesLinesRequirePositiveUnitPrice = (
  lines: z.infer<typeof invoiceLineSchema>[] | undefined,
): boolean => {
  if (!lines?.length) return true;
  return lines.every((ln) => ln.quantity <= EPS || ln.unitPrice > 0);
};

const SALES_METER_PRICE_REQUIRED_MSG =
  'لا يمكن حفظ فاتورة البيع: أدخل سعر الوحدة (متر/ياردة/كج، أكبر من صفر) لكل سطر';

/** الكمية القابلة للمقارنة بصفر لأي وحدة — كج لا تحتاج أي تحويل (لا علاقة له بالطول). */
function lineQuantityForPriceCheck(quantity: number, unit: 'meter' | 'yard' | 'kg'): number {
  return unit === 'kg' ? quantity : quantityToMeters(quantity, unit);
}

function assertSalesInvoiceLinesHaveMeterPrice(
  lines: Array<{ quantity: unknown; unit?: unknown; unit_price?: unknown; unitPrice?: unknown }>,
): void {
  for (const ln of lines) {
    const unit = ((ln.unit as string) || 'meter') as 'meter' | 'yard' | 'kg';
    const qty = lineQuantityForPriceCheck(Number(ln.quantity), unit);
    const unitPrice = Number(ln.unitPrice ?? ln.unit_price ?? 0);
    if (qty > EPS && (!Number.isFinite(unitPrice) || unitPrice <= 0)) {
      throw Object.assign(new Error(SALES_METER_PRICE_REQUIRED_MSG), { code: 'VALIDATION' });
    }
  }
}

export const salesInvoiceCreateSchema = salesInvoiceCreateBaseSchema
  .refine(
    (d) => Math.abs(d.subtotal - d.discountTotal + d.taxTotal - d.totalAmount) <= EPS,
    { message: 'إجمالي الفاتورة لا يطابق (المجموع − الخصم + الضريبة)', path: ['totalAmount'] },
  )
  .refine((d) => !d.confirm || salesLinesRequirePositiveUnitPrice(d.lines), {
    message: SALES_METER_PRICE_REQUIRED_MSG,
    path: ['lines'],
  });

export const salesInvoiceUpdateDraftSchema = salesInvoiceCreateBaseSchema
  .omit({ confirm: true })
  .partial({ lines: true })
  .refine(
    (d) => {
      const subtotal = d.subtotal;
      const discount = d.discountTotal ?? 0;
      const tax = d.taxTotal ?? 0;
      const total = d.totalAmount;
      if (subtotal == null || total == null) return true;
      return Math.abs(subtotal - discount + tax - total) <= EPS;
    },
    { message: 'إجمالي الفاتورة لا يطابق (المجموع − الخصم + الضريبة)', path: ['totalAmount'] },
  );

export type SalesInvoiceCreateInput = z.infer<typeof salesInvoiceCreateSchema>;

function prepareSalesInvoiceLines(
  lines: z.infer<typeof invoiceLineSchema>[],
  discountTotal: number,
  subtotal: number,
  taxTotal: number,
  totalAmount: number,
): z.infer<typeof invoiceLineSchema>[] {
  const allocated = allocateHeaderDiscountToLines(lines, discountTotal);
  validateInvoiceLineAmounts(allocated, subtotal, discountTotal, taxTotal, totalAmount);
  return allocated as z.infer<typeof invoiceLineSchema>[];
}

export function quantityToMeters(quantity: number, unit: 'meter' | 'yard'): number {
  return unit === 'yard' ? Math.round(quantity * 0.9144 * 1000) / 1000 : quantity;
}

export function paymentStatuses(total: number, paid: number): { paymentStatus: 'unpaid' | 'partial' | 'paid'; remaining: number } {
  const remaining = Math.max(0, round2(total - paid));
  if (paid <= 0) return { paymentStatus: 'unpaid', remaining };
  if (remaining <= EPS) return { paymentStatus: 'paid', remaining: 0 };
  return { paymentStatus: 'partial', remaining };
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/** أوزان الخيط تُخزَّن بدقة 3 خانات عشرية (numeric(12,3)). */
function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/** سعر الصرف المستخدم + هل تُحوَّل المبالغ للدولار. بلا تحويل: سعر مخزَّن 1 ولا يُحسب أي معادل. */
export async function resolveInvoiceRate(
  client: PoolClient,
  companyId: string,
  currencyCode: string,
  explicitRate: number | undefined | null,
  convertToUsd: boolean | undefined,
): Promise<{ rate: number; usdConverted: boolean }> {
  // فرع الأستاذ الأصلي (مصر/EGP): بلا تحويل دائماً مهما كان السعر المُدخَل؛ الفروع الأخرى: السلوك السابق.
  convertToUsd = await effectiveConvertToUsd(client, companyId, currencyCode, convertToUsd);
  if (currencyCode !== 'USD' && convertToUsd === false) return { rate: 1, usdConverted: false };
  let rate = explicitRate != null ? Number(explicitRate) : NaN;
  if (!Number.isFinite(rate) || rate <= 0) {
    rate = currencyCode === 'USD' ? 1 : ((await getExchangeRateToUsdTx(client, companyId, currencyCode)) ?? NaN);
  }
  if (!Number.isFinite(rate) || rate <= 0) {
    throw Object.assign(new Error('لا يمكن تنفيذ العملية بدون سعر صرف'), { code: 'VALIDATION' });
  }
  return { rate: currencyCode === 'USD' ? 1 : rate, usdConverted: true };
}

function computeUsd(amountOriginal: number, exchangeRateToUsd: number): number {
  if (!Number.isFinite(amountOriginal) || !Number.isFinite(exchangeRateToUsd) || exchangeRateToUsd <= 0) return 0;
  return round2(amountOriginal / exchangeRateToUsd);
}

function computeUsd4(amountOriginal: number, exchangeRateToUsd: number): number {
  if (!Number.isFinite(amountOriginal) || !Number.isFinite(exchangeRateToUsd) || exchangeRateToUsd <= 0) return 0;
  return round4(amountOriginal / exchangeRateToUsd);
}

type SalesLineCostSnapshot = {
  costUnitPrice: number | null;
  costTotal: number | null;
  costCurrencyCode: string | null;
  costExchangeRateToUsd: number | null;
  costUnitPriceUsd: number | null;
  costTotalUsd: number | null;
  costSource: 'FABRIC_ROLL_AT_CONFIRMATION' | 'MISSING';
  costMissing: boolean;
};

export async function buildSalesLineCostSnapshot(
  client: PoolClient,
  companyId: string,
  quantityMeters: number,
  unitCost: number | null,
  rollCurrencyCode: string | null,
  invoiceCurrencyCode: string,
  invoiceExchangeRateToUsd: number,
): Promise<SalesLineCostSnapshot> {
  const currencyCode = String(rollCurrencyCode || invoiceCurrencyCode || 'USD').trim().toUpperCase();
  if (unitCost == null || !Number.isFinite(unitCost) || unitCost <= 0) {
    return {
      costUnitPrice: null,
      costTotal: null,
      costCurrencyCode: currencyCode || null,
      costExchangeRateToUsd: null,
      costUnitPriceUsd: null,
      costTotalUsd: null,
      costSource: 'MISSING',
      costMissing: true,
    };
  }

  let exchangeRateToUsd = currencyCode === 'USD' ? 1 : NaN;
  if (currencyCode !== 'USD') {
    const fromDb = await getExchangeRateToUsdTx(client, companyId, currencyCode);
    exchangeRateToUsd =
      fromDb ??
      (currencyCode === invoiceCurrencyCode.trim().toUpperCase() && Number.isFinite(invoiceExchangeRateToUsd)
        ? invoiceExchangeRateToUsd
        : NaN);
  }

  const costTotal = round2(quantityMeters * unitCost);
  const hasUsdRate = Number.isFinite(exchangeRateToUsd) && exchangeRateToUsd > 0;
  return {
    costUnitPrice: round4(unitCost),
    costTotal,
    costCurrencyCode: currencyCode,
    costExchangeRateToUsd: hasUsdRate ? exchangeRateToUsd : null,
    costUnitPriceUsd: hasUsdRate ? computeUsd4(unitCost, exchangeRateToUsd) : null,
    costTotalUsd: hasUsdRate ? computeUsd(costTotal, exchangeRateToUsd) : null,
    costSource: 'FABRIC_ROLL_AT_CONFIRMATION',
    costMissing: !hasUsdRate,
  };
}

async function assertCustomer(client: PoolClient, companyId: string, customerId: string): Promise<{ name: string }> {
  const r = await client.query<{ name: string }>(
    `SELECT name FROM customers WHERE id=$1 AND company_id=$2`,
    [customerId, companyId],
  );
  if (!r.rows.length) {
    throw Object.assign(new Error('العميل غير موجود'), { code: 'NOT_FOUND' });
  }
  return r.rows[0];
}

function parseSalesLineMetadata(ln: { metadata: unknown }): Record<string, unknown> {
  try {
    return typeof ln.metadata === 'string'
      ? JSON.parse(ln.metadata) as Record<string, unknown>
      : (ln.metadata as Record<string, unknown>) ?? {};
  } catch {
    return {};
  }
}

/** After voiding a sale, roll must be sellable again (not stuck RESERVED/SOLD from the old flow). */
function rollStatusAfterSalesVoid(prevStatus: string, restoredLengthM: number): string {
  const st = String(prevStatus || 'AVAILABLE').toUpperCase();
  if (restoredLengthM <= EPS) {
    if (st === 'DAMAGED' || st === 'INACTIVE') return st;
    return 'INACTIVE';
  }
  if (st === 'RESERVED' || st === 'SOLD') return 'AVAILABLE';
  if (st === 'DAMAGED' || st === 'INACTIVE' || st === 'TRANSFERRED') return st;
  return 'AVAILABLE';
}

function resolveVoidRollRestoreTarget(
  ln: { quantity: unknown; unit: unknown; fabric_roll_id: string | null; metadata: unknown },
  snap: {
    prev_length_m?: number;
    prev_status?: string;
    qty_sold_m?: number;
    fabric_roll_id?: string;
  } | undefined,
  currentLengthM: number,
  currentStatus: string,
): { rollId: string | null; lengthM: number; status: string } {
  const rollId = String(snap?.fabric_roll_id ?? ln.fabric_roll_id ?? '').trim() || null;
  if (!rollId) return { rollId: null, lengthM: currentLengthM, status: currentStatus };

  const qtyM = quantityToMeters(Number(ln.quantity), (ln.unit as 'meter' | 'yard') || 'meter');
  const snapPrevLen = snap?.prev_length_m;
  const hasSnapLen = snapPrevLen != null && Number.isFinite(Number(snapPrevLen));

  let lengthM: number;
  if (hasSnapLen) {
    lengthM = round2(Number(snapPrevLen));
  } else {
    const qtySold = Number(snap?.qty_sold_m ?? qtyM);
    lengthM = round2(currentLengthM + (Number.isFinite(qtySold) ? qtySold : 0));
  }

  const prevSt = hasSnapLen ? String(snap?.prev_status ?? 'AVAILABLE') : currentStatus;
  const status = rollStatusAfterSalesVoid(prevSt, lengthM);
  return { rollId, lengthM, status };
}

type SaleStockSnapshot = {
  fabric_roll_id?: string;
  prev_length_m?: number;
  prev_actual_weight_kg?: number | null;
  prev_calculated_weight_kg?: number | null;
  prev_status?: string;
  qty_sold_m?: number;
  final_length_m?: number;
  final_status?: string;
};
type RollStock = { length_m: string; status: string; entry_basis: string | null; actual_weight_kg: string | null; calculated_weight_kg: string | null };
const kg3 = (n: number) => Math.round(n * 1000) / 1000;

/** الوزن بعد إعادة `backM` متراً من بيع كان طول التوب قبله `prevLen` ووزنه `prev` (نفس نسبة الخصم عند البيع). */
function weightAfterRestore(current: string | null, prev: number | null | undefined, prevLen: number, backM: number): number | null {
  const cur = current == null ? null : Number(current);
  if (prev === undefined || cur == null) return cur; // فاتورة أقدم من خصم الوزن عند البيع، أو توب بلا وزن
  // بلا وزن قبل البيع، ووُزن عند البيع فقط: يعود بلا وزن، لا بصفر
  if (prev === null) return cur > EPS ? cur : null;
  return kg3(cur + (backM >= prevLen - EPS ? prev : prev * Math.min(1, backM / prevLen)));
}

/** يعيد إلى التوب ما باعه هذا السطر فقط، طولاً ووزناً، فوق رصيده الحالي، ويسجّل حركة واحدة. */
async function restoreSoldLineToRoll(
  client: PoolClient,
  input: {
    companyId: string; userId: string | null; rollId: string; invoiceId: string; referenceType: 'SALES_INVOICE_VOID' | 'SALES_INVOICE_EDIT';
    invoiceNo: string; notes: string; line: { quantity: unknown; unit: unknown }; snap: SaleStockSnapshot | undefined; roll: RollStock;
  },
): Promise<void> {
  const { companyId, rollId, invoiceId, snap, roll, line } = input;
  const curLen = Number(roll.length_m);
  let sold = Number(snap?.qty_sold_m);
  if (!(sold > 0)) {
    // فاتورة قديمة بلا لقطة: الكمية من حركة البيع نفسها
    const mv = await client.query<{ m: string | null }>(
      `SELECT ABS(SUM(length_delta_m))::text AS m FROM inventory_movements
        WHERE company_id=$1 AND roll_id=$2 AND movement_type='SALE' AND reference_type='SALES_INVOICE' AND reference_id=$3`,
      [companyId, rollId, invoiceId]);
    sold = Number(mv.rows[0]?.m) || quantityToMeters(Number(line.quantity), line.unit === 'yard' ? 'yard' : 'meter');
  }
  const prevLen = Number(snap?.prev_length_m ?? 0);
  // بلا حركة لاحقة يعود الرقم المحفوظ نفسه؛ وإلا تُضاف كمية هذا السطر إلى الرصيد الحالي
  const untouched = prevLen > 0 && snap?.final_length_m != null && Math.abs(curLen - Number(snap.final_length_m)) <= EPS;
  const length = untouched ? prevLen : kg3(curLen + sold);
  const actual = weightAfterRestore(roll.actual_weight_kg, snap?.prev_actual_weight_kg, prevLen, sold);
  const calc = weightAfterRestore(roll.calculated_weight_kg, snap?.prev_calculated_weight_kg, prevLen, sold);
  const weightDelta = roll.actual_weight_kg != null ? kg3((actual ?? 0) - Number(roll.actual_weight_kg))
    : roll.calculated_weight_kg != null ? kg3((calc ?? 0) - Number(roll.calculated_weight_kg)) : 0;
  const status = rollStatusAfterSalesVoid(roll.status, length);
  const restored = await client.query(
    `UPDATE fabric_rolls SET length_m=$3, status=$4, actual_weight_kg=$5, calculated_weight_kg=$6, updated_at=now() WHERE id=$1 AND company_id=$2`,
    [rollId, companyId, length, status, actual, calc]);
  if (restored.rowCount !== 1) {
    throw Object.assign(new Error(`الفاتورة ${input.invoiceNo}: فشل استرجاع أحد الأتواب`), { code: 'INVALID_STOCK' });
  }
  await client.query(
    `INSERT INTO inventory_movements (
       company_id, roll_id, movement_type, old_status, new_status,
       length_delta_m, weight_delta_kg, reference_type, reference_id, reference_no, notes, created_by_user_id
     ) VALUES ($1,$2,'RETURN',$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [companyId, rollId, roll.status, status, kg3(length - curLen), weightDelta > 0 ? weightDelta : null, input.referenceType, invoiceId, input.invoiceNo, input.notes, input.userId]);
}

const ROLL_STOCK_SQL = `SELECT barcode, length_m, status, entry_basis, actual_weight_kg, calculated_weight_kg FROM fabric_rolls WHERE id=$1 AND company_id=$2 FOR UPDATE`;

/**
 * إصلاح أتواب عالقة (SOLD/RESERVED) بعد إلغاء فاتورة بيع سابقة — يُستدعى عند البحث للبيع.
 */
export async function repairRollStuckAfterVoidedSale(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  identityToken: string,
): Promise<boolean> {
  const token = String(identityToken ?? '').trim();
  if (!token) return false;

  const stuck = await client.query<{
    roll_id: string;
    length_m: string;
    status: string;
    actual_weight_kg: string | null;
    calculated_weight_kg: string | null;
    metadata: unknown;
    quantity: string;
    unit: string;
    invoice_id: string;
    invoice_no: string;
  }>(
    `SELECT fr.id AS roll_id, fr.length_m, fr.status,
            fr.actual_weight_kg, fr.calculated_weight_kg, sil.metadata, sil.quantity, sil.unit,
            si.id AS invoice_id, si.invoice_no
       FROM fabric_rolls fr
       INNER JOIN sales_invoice_lines sil
         ON sil.fabric_roll_id = fr.id AND sil.company_id = fr.company_id
       INNER JOIN sales_invoices si
         ON si.id = sil.invoice_id AND si.company_id = sil.company_id
      WHERE fr.company_id = $1
        AND si.document_status = 'VOIDED'
        AND fr.status IN ('SOLD', 'RESERVED')
        AND (
          lower(trim(fr.barcode)) = lower($2::text)
          OR lower(trim(coalesce(fr.roll_no, ''))) = lower($2::text)
          OR lower(trim(coalesce(fr.supplier_roll_ref, ''))) = lower($2::text)
        )
        -- التوب المحجوز/المباع على فاتورة قائمة (مؤكّدة أو مسودة) ليس عالقاً:
        -- إلغاء فاتورة قديمة لا يمنحنا حق تحريره من الفاتورة التي تملكه الآن.
        AND NOT EXISTS (
          SELECT 1
            FROM sales_invoice_lines sil2
            INNER JOIN sales_invoices si2
              ON si2.id = sil2.invoice_id AND si2.company_id = sil2.company_id
           WHERE sil2.fabric_roll_id = fr.id
             AND sil2.company_id = fr.company_id
             AND si2.document_status <> 'VOIDED'
        )
        -- التوب الأصلي لفاتورة قص ملغاة لا يُعاد إلى طوله السابق: القطعة المقصوصة وحدها تعود للمخزون.
        AND NOT EXISTS (
          SELECT 1
            FROM fabric_roll_cuts frc
           WHERE frc.company_id = fr.company_id
             AND frc.sales_invoice_id = si.id
             AND frc.original_roll_id = fr.id
        )
        AND NOT (COALESCE(sil.metadata, '{}'::jsonb) ? 'rollCutPrededucted')
      ORDER BY si.voided_at DESC NULLS LAST, si.updated_at DESC
      LIMIT 1`,
    [companyId, token],
  );
  if (!stuck.rows.length) return false;

  const row = stuck.rows[0];
  const snap = parseSalesLineMetadata({ metadata: row.metadata }).inventory as SaleStockSnapshot | undefined;

  const target = resolveVoidRollRestoreTarget(
    {
      quantity: row.quantity,
      unit: row.unit,
      fabric_roll_id: row.roll_id,
      metadata: row.metadata,
    },
    snap,
    Number(row.length_m),
    row.status,
  );
  if (!target.rollId) return false;

  const qtySold = round2(target.lengthM - Number(row.length_m));
  // الوزن يعود بقدر الطول الذي يعود (توب عاد طوله سابقاً وبقيت حالته عالقة: لا يُضاف له وزن)
  const weights = [row.actual_weight_kg, row.calculated_weight_kg].map((w, i) => (qtySold > EPS
    ? weightAfterRestore(w ?? null, i ? snap?.prev_calculated_weight_kg : snap?.prev_actual_weight_kg, Number(snap?.prev_length_m ?? 0), qtySold)
    : w ?? null));
  await client.query(
    `UPDATE fabric_rolls SET length_m=$3, status=$4, actual_weight_kg=$5, calculated_weight_kg=$6, updated_at=now() WHERE id=$1 AND company_id=$2`,
    [target.rollId, companyId, target.lengthM, target.status, ...weights],
  );
  await client.query(
    `INSERT INTO inventory_movements (
       company_id, roll_id, movement_type, old_status, new_status,
       length_delta_m, reference_type, reference_id, reference_no, notes, created_by_user_id
     ) VALUES ($1,$2,'RETURN',$3,$4,$5,$6,$7,$8,$9,$10)`,
    [
      companyId,
      target.rollId,
      row.status,
      target.status,
      qtySold > EPS
        ? qtySold
        : snap?.qty_sold_m ?? quantityToMeters(Number(row.quantity), (row.unit as 'meter' | 'yard') || 'meter'),
      'SALES_INVOICE_VOID',
      row.invoice_id,
      row.invoice_no,
      `إصلاح تلقائي بعد إلغاء — ${row.invoice_no}`,
      userId,
    ],
  );
  return true;
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** يعيد fabric_roll_id من السطر أو يبحث بالباركود/رقم الثوب في metadata. */
export async function resolveSalesInvoiceLineRollId(
  client: PoolClient,
  companyId: string,
  ln: { fabric_roll_id: string | null; metadata: unknown },
  opts: { requireAvailable?: boolean } = {},
): Promise<string | null> {
  return resolveFabricRollIdForSalesLine(client, companyId, ln, opts);
}

async function resolveFabricRollIdForSalesLine(
  client: PoolClient,
  companyId: string,
  ln: { fabric_roll_id: string | null; metadata: unknown },
  opts: { requireAvailable?: boolean } = {},
): Promise<string | null> {
  const requireAvailable = opts.requireAvailable !== false;
  const linked = ln.fabric_roll_id as string | null;
  if (linked) return linked;

  const meta = parseSalesLineMetadata(ln);
  for (const key of ['internalRollId', 'fabricRollId']) {
    const id = String(meta[key] ?? '').trim();
    if (!UUID_RE.test(id)) continue;
    const r = await client.query<{ id: string }>(
      `SELECT id FROM fabric_rolls
       WHERE company_id = $1 AND id = $2::uuid
         ${requireAvailable ? "AND status = 'AVAILABLE' AND length_m > 0" : ''}
       LIMIT 1`,
      [companyId, id],
    );
    if (r.rows.length) return r.rows[0].id;
  }

  const tokens = [
    meta.barcode,
    meta.supplierBarcode,
    meta.printBarcode,
    meta.rollNo,
    meta.rollNumber,
  ]
    .map((v) => String(v ?? '').trim())
    .filter(Boolean);

  for (const token of tokens) {
    const r = await client.query<{ id: string }>(
      `SELECT id FROM fabric_rolls
       WHERE company_id = $1
         ${requireAvailable ? "AND status = 'AVAILABLE' AND length_m > 0" : ''}
         AND (
           lower(trim(barcode)) = lower($2::text)
           OR lower(trim(coalesce(roll_no, ''))) = lower($2::text)
           OR lower(trim(coalesce(supplier_roll_ref, ''))) = lower($2::text)
         )
       ORDER BY created_at ASC
       LIMIT 1`,
      [companyId, token],
    );
    if (r.rows.length) return r.rows[0].id;
  }
  return null;
}

/** يربط أسطر فاتورة المبيعات بأتواب المخزون عند غياب fabric_roll_id. */
export async function backfillSalesInvoiceLineRollLinks(
  client: PoolClient,
  companyId: string,
  invoiceId: string,
): Promise<number> {
  const lines = await client.query<{ id: string; fabric_roll_id: string | null; metadata: unknown }>(
    `SELECT id, fabric_roll_id, metadata FROM sales_invoice_lines WHERE invoice_id=$1 AND company_id=$2`,
    [invoiceId, companyId],
  );
  let updated = 0;
  for (const ln of lines.rows) {
    if (ln.fabric_roll_id) continue;
    const rollId = await resolveFabricRollIdForSalesLine(client, companyId, ln);
    if (!rollId) continue;
    await client.query(
      `UPDATE sales_invoice_lines SET fabric_roll_id=$3 WHERE id=$1 AND company_id=$2`,
      [ln.id, companyId, rollId],
    );
    updated += 1;
  }
  return updated;
}

const DRAFT_SALE_RESERVE_REF = 'SALES_INVOICE_DRAFT';

async function rollLinkedToOtherDraftSale(
  client: PoolClient,
  companyId: string,
  rollId: string,
  excludeInvoiceId: string,
): Promise<boolean> {
  const r = await client.query<{ id: string }>(
    `SELECT si.id
     FROM sales_invoice_lines sil
     INNER JOIN sales_invoices si
       ON si.id = sil.invoice_id AND si.company_id = sil.company_id
     WHERE sil.company_id = $1
       AND sil.fabric_roll_id = $2::uuid
       AND si.document_status = 'DRAFT'
       AND si.id <> $3::uuid
     LIMIT 1`,
    [companyId, rollId, excludeInvoiceId],
  );
  return r.rows.length > 0;
}

async function releaseDraftSalesRollReservation(
  client: PoolClient, companyId: string, userId: string | null,
  rollId: string, invoiceId: string, invoiceNo: string,
): Promise<void> {
  await releaseRollReservation(client,companyId,userId,rollId,{type:'DRAFT_SALE',id:invoiceId,number:invoiceNo});
}

async function reserveDraftSalesRoll(
  client: PoolClient, companyId: string, userId: string | null,
  rollId: string, invoiceId: string, invoiceNo: string,
): Promise<void> {
  await assertNoQualityHold(client,companyId,rollId);
  const line = (await client.query('SELECT customer_order_line_id FROM sales_invoice_lines WHERE company_id=$1 AND invoice_id=$2 AND fabric_roll_id=$3 LIMIT 1',[companyId,invoiceId,rollId])).rows[0];
  const current=await getRollReservation(client,companyId,rollId);
  if(current?.reference_type==='STOCK_RESERVATION'){
    await assertReservationForInvoice(client,companyId,rollId,invoiceId,null);
    return;
  }
  if(current?.reference_type==='CUSTOMER_ORDER_LINE'){
    await assertReservationForInvoice(client,companyId,rollId,invoiceId,line?.customer_order_line_id??null);
    if(await rollLinkedToOtherDraftSale(client,companyId,rollId,invoiceId)) throw Object.assign(new Error('Roll linked to another draft sale'),{code:'INVALID_STOCK'});
    return;
  }
  await reserveRoll(client,companyId,userId,rollId,{type:'DRAFT_SALE',id:invoiceId,number:invoiceNo});
}

/** يحجز أتواب أسطر المسودة ويحرّر الأتواب التي أُزيلت من الفاتورة. */
export async function syncDraftSalesInvoiceRollReservations(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  invoiceId: string,
  opts: { previousRollIds?: string[] } = {},
): Promise<void> {
  const inv = await client.query<{ invoice_no: string; document_status: string }>(
    `SELECT invoice_no, document_status FROM sales_invoices WHERE id=$1 AND company_id=$2`,
    [invoiceId, companyId],
  );
  if (!inv.rows.length || inv.rows[0].document_status !== 'DRAFT') return;
  const invoiceNo = String(inv.rows[0].invoice_no);

  const lineRows = await client.query<{ fabric_roll_id: string }>(
    `SELECT fabric_roll_id FROM sales_invoice_lines
     WHERE invoice_id=$1 AND company_id=$2 AND fabric_roll_id IS NOT NULL`,
    [invoiceId, companyId],
  );
  const nextRollIds = [...new Set(lineRows.rows.map((r) => r.fabric_roll_id))];
  const prevRollIds = opts.previousRollIds ?? [];
  const nextSet = new Set(nextRollIds);

  for (const rollId of prevRollIds) {
    if (!nextSet.has(rollId)) {
      await releaseDraftSalesRollReservation(client, companyId, userId, rollId, invoiceId, invoiceNo);
    }
  }
  for (const rollId of nextRollIds) {
    await reserveDraftSalesRoll(client, companyId, userId, rollId, invoiceId, invoiceNo);
  }
}

export async function releaseAllDraftSalesInvoiceRollReservations(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  invoiceId: string,
): Promise<void> {
  const inv = await client.query<{ invoice_no: string; document_status: string }>(
    `SELECT invoice_no, document_status FROM sales_invoices WHERE id=$1 AND company_id=$2`,
    [invoiceId, companyId],
  );
  if (!inv.rows.length || inv.rows[0].document_status !== 'DRAFT') return;
  const invoiceNo = String(inv.rows[0].invoice_no);

  const lineRows = await client.query<{ fabric_roll_id: string }>(
    `SELECT DISTINCT fabric_roll_id FROM sales_invoice_lines
     WHERE invoice_id=$1 AND company_id=$2 AND fabric_roll_id IS NOT NULL`,
    [invoiceId, companyId],
  );
  for (const row of lineRows.rows) {
    await releaseDraftSalesRollReservation(
      client,
      companyId,
      userId,
      row.fabric_roll_id,
      invoiceId,
      invoiceNo,
    );
  }
}

/**
 * وحدة بيع سطر قماش مرتبط بتوب = وحدة تعريف الخامة (meter/kg) ولا تُبدَّل تلقائياً: الفاتورة قد تجمع أسطراً بالمتر وأسطراً بالكيلو،
 * لكن كل سطر بوحدة خامته. وحدة غير معرّفة/بصيغة مجهولة لا تُمنع هنا (تنبيه الواجهة فقط) حفاظاً على الفواتير والبيانات التاريخية.
 */
export async function assertSaleUnitMatchesItem(
  client: Pick<PoolClient, 'query'>,
  companyId: string,
  rollId: string,
  lineUnit: string | null | undefined,
): Promise<void> {
  const r = await client.query<{ unit: string | null; item_name: string | null; entry_basis: string | null; length_m: string | null; actual_weight_kg: string | null }>(
    `SELECT fi.unit, fi.name AS item_name, fr.entry_basis, fr.length_m, fr.actual_weight_kg FROM fabric_rolls fr JOIN fabric_items fi ON fi.id = fr.item_id WHERE fr.id = $1 AND fr.company_id = $2`,
    [rollId, companyId],
  );
  const row = r.rows[0];
  const isWeightRoll = row?.entry_basis === 'WEIGHT'
    || (Number(row?.length_m ?? 0) <= 0 && Number(row?.actual_weight_kg ?? 0) > 0);
  const itemUnit = isWeightRoll ? 'kg' : normalizeItemUnit(row?.unit);
  if (!itemUnit) return;
  const sold = lineSaleUnit(lineUnit);
  if (sold !== itemUnit) {
    const name = row?.item_name ? ` «${row.item_name}»` : '';
    throw Object.assign(new Error(`وحدة بيع التوب/الخامة${name} هي ${itemUnit === 'kg' ? 'الكيلو' : 'المتر'} ولا يجوز بيعه ${sold === 'kg' ? 'بالكيلو' : 'بالمتر'}: صحّح بيانات التوب أو الوحدة`), { code: 'VALIDATION' });
  }
}

async function insertLines(
  client: PoolClient,
  companyId: string,
  invoiceId: string,
  exchangeRateToUsd: number,
  lines: z.infer<typeof invoiceLineSchema>[],
  startLineNo = 0,
): Promise<void> {
  let i = startLineNo;
  for (const ln of lines) {
    i++;
    const isYarnLine = ln.unit === 'kg' && ln.commodityType !== 'FABRIC';
    let fabricRollId = isYarnLine ? null : ln.fabricRollId ?? null;
    if (!isYarnLine && !fabricRollId) {
      fabricRollId = await resolveFabricRollIdForSalesLine(client, companyId, {
        fabric_roll_id: null,
        metadata: ln.metadata ?? {},
      });
    }
    if (!isYarnLine && fabricRollId) await assertSaleUnitMatchesItem(client, companyId, fabricRollId, ln.unit);
    const yarnLotId = isYarnLine ? ln.yarnLotId ?? null : null;
    const unitPriceUsd = (exchangeRateToUsd > 0 ? ln.unitPriceUsd : 0) ?? computeUsd4(ln.unitPrice, exchangeRateToUsd);
    const lineDiscountUsd = (exchangeRateToUsd > 0 ? ln.lineDiscountUsd : 0) ?? computeUsd(ln.lineDiscount, exchangeRateToUsd);
    const lineTaxUsd = (exchangeRateToUsd > 0 ? ln.lineTaxUsd : 0) ?? computeUsd(ln.lineTax, exchangeRateToUsd);
    const lineTotalUsd = (exchangeRateToUsd > 0 ? ln.lineTotalUsd : 0) ?? computeUsd(ln.lineTotal, exchangeRateToUsd);
    await client.query(
      `INSERT INTO sales_invoice_lines (
         company_id, invoice_id, line_no, fabric_roll_id, yarn_lot_id, fabric_item_id, variant_id, warehouse_id,
         description, quantity, unit, unit_price, line_discount, line_tax, line_total,
         unit_price_usd, line_discount_usd, line_tax_usd, line_total_usd, metadata, customer_order_line_id, commodity_type
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20::jsonb,$21,$22)`,
      [
        companyId,
        invoiceId,
        i,
        fabricRollId,
        yarnLotId,
        ln.fabricItemId ?? null,
        ln.variantId ?? null,
        ln.warehouseId ?? null,
        ln.description ?? '',
        ln.quantity,
        ln.unit,
        ln.unitPrice,
        ln.lineDiscount,
        ln.lineTax,
        ln.lineTotal,
        unitPriceUsd,
        lineDiscountUsd,
        lineTaxUsd,
        lineTotalUsd,
        JSON.stringify(ln.metadata ?? {}),
        ln.customerOrderLineId ??
          (typeof ln.metadata?.customerOrderLineId === 'string' ? ln.metadata.customerOrderLineId : null),
        ln.unit === 'kg' ? ln.commodityType : null,
      ],
    );
  }
}

/** أعداد تبويبات القائمة ضمن نفس البحث والتاريخ والمستودعات، مهما كان التبويب المفتوح. */
export interface SalesListCounts {
  all: number;
  needsPricing: number;
  awaitingApproval: number;
  delivered: number;
  drafts: number;
  confirmed: number;
  voided: number;
}

export async function listSalesInvoices(
  db: DbQuery,
  companyId: string,
  opts: {
    search?: string;
    dateFrom?: string;
    dateTo?: string;
    customerId?: string;
    documentStatus?: string;
    /** حالة سير الفاتورة: DRAFT/RESERVED/SENT/PROCESSING/PRICED/DELIVERED/APPROVED، أو مجموعة: NEEDS_PRICING وAWAITING_APPROVAL (مسعّرة أو مسلّمة ولم تُعتمد) */
    workflowState?: string;
    page?: number;
    pageSize?: number;
    /** N-0034: مستودعات المستخدم المسموحة (null/غير مُمرَّر = بلا تقييد). */
    warehouseScope?: string[] | null;
    /** القص المعلّق بلا سعر يُعدّ مع «مطلوب تسعيرها» ويُعاد معها (لمن يستطيع تسعيره فقط). */
    withPendingCuts?: boolean;
  },
): Promise<{
  rows: unknown[];
  total: number;
  page: number;
  pageSize: number;
  counts: SalesListCounts;
  pendingCuts?: PendingCutPricing[];
}> {
  const page = Math.max(1, opts.page ?? 1);
  const pageSize = Math.min(100, Math.max(1, opts.pageSize ?? 20));
  const offset = (page - 1) * pageSize;

  const baseConds: string[] = ['si.company_id = $1'];
  const baseParams: unknown[] = [companyId];
  let p = 2;
  if (opts.warehouseScope) {
    baseConds.push(`si.warehouse_id = ANY($${p}::uuid[])`);
    baseParams.push(opts.warehouseScope);
    p++;
  }

  if (opts.search?.trim()) {
    baseConds.push(`(si.invoice_no ILIKE $${p} OR c.name ILIKE $${p})`);
    baseParams.push(`%${opts.search.trim()}%`);
    p++;
  }
  if (opts.dateFrom) {
    baseConds.push(`si.invoice_date >= $${p}::date`);
    baseParams.push(opts.dateFrom);
    p++;
  }
  if (opts.dateTo) {
    baseConds.push(`si.invoice_date <= $${p}::date`);
    baseParams.push(opts.dateTo);
    p++;
  }
  if (opts.customerId) {
    baseConds.push(`si.customer_id = $${p}::uuid`);
    baseParams.push(opts.customerId);
    p++;
  }
  // الأعداد تتجاهل فلتر الحالة وحده، فيبقى عدد كل تبويب ثابتاً عند التنقل بينها
  const countsWhere = baseConds.join(' AND ');
  const countsParams = [...baseParams];
  if (opts.documentStatus && ['DRAFT', 'CONFIRMED', 'VOIDED'].includes(opts.documentStatus)) {
    baseConds.push(`si.document_status = $${p}`);
    baseParams.push(opts.documentStatus);
    p++;
  }

  const conds = [...baseConds];
  const params = [...baseParams];
  if (opts.workflowState && ['DRAFT', 'RESERVED', 'SENT', 'PROCESSING', 'PRICED', 'DELIVERED', 'APPROVED', 'NEEDS_PRICING', 'AWAITING_APPROVAL'].includes(opts.workflowState)) {
    if (opts.workflowState === 'NEEDS_PRICING') {
      conds.push(SALES_NEEDS_PRICING_SQL);
    } else if (opts.workflowState === 'AWAITING_APPROVAL') {
      conds.push(SALES_AWAITING_APPROVAL_SQL);
    } else {
      conds.push(`${SALES_WORKFLOW_STATE_SQL} = $${p}`);
      params.push(opts.workflowState);
      p++;
    }
  }

  const where = conds.join(' AND ');
  const priorityOrderSql = `CASE ${SALES_WORKFLOW_STATE_SQL}
    WHEN 'DELIVERED' THEN 0
    WHEN 'SENT' THEN 1
    WHEN 'PROCESSING' THEN 1
    WHEN 'PRICED' THEN 2
    ELSE 9
  END`;

  const [cuts, rows, countRow, wfCountsRow] = await Promise.all([
    opts.withPendingCuts ? listPendingCutPricing(db as Pick<PoolClient, 'query'>, companyId, opts) : null,
    db.query(
      `SELECT si.*,
              COALESCE(ret_hdr.returned_amount, 0)::numeric(14,2) AS returned_amount,
              GREATEST(0, si.total_amount - si.paid_amount - COALESCE(ret_hdr.returned_amount, 0))::numeric(14,2) AS remaining_amount,
              GREATEST(0, COALESCE(si.total_amount_usd, si.total_amount) - COALESCE(si.paid_amount_usd, si.paid_amount) - COALESCE(ret_hdr.returned_amount_usd, 0))::numeric(14,2) AS remaining_amount_usd,
              c.name AS customer_name, ${SALES_NEEDS_PRICING_SQL} AS needs_pricing, ${SALES_PRICING_STATE_SQL} AS pricing_state, ${SALES_WORKFLOW_STATE_SQL} AS workflow_state,
              rsv.id AS reservation_id, rsv.reservation_no, rsv.sent_to_accounting_at AS sent_at, rsv.sent_by_name
       FROM sales_invoices si
       LEFT JOIN LATERAL (
         SELECT COALESCE(SUM(ri.total_amount), 0) AS returned_amount,
                COALESCE(SUM(COALESCE(ri.total_amount_usd, ri.total_amount)), 0) AS returned_amount_usd
         FROM return_invoices ri
         WHERE ri.company_id = si.company_id AND ri.original_sales_invoice_id = si.id AND ri.status = 'CONFIRMED'
       ) ret_hdr ON true
       LEFT JOIN LATERAL (SELECT sr.id, sr.reservation_no, sr.sent_to_accounting_at, COALESCE(su.full_name, su.username) AS sent_by_name FROM stock_reservations sr
          LEFT JOIN users su ON su.id = sr.sent_to_accounting_by
          WHERE sr.company_id = si.company_id AND sr.sales_invoice_id = si.id AND sr.status <> 'CANCELLED' ORDER BY sr.created_at DESC LIMIT 1) rsv ON true
       INNER JOIN customers c ON c.id = si.customer_id AND c.company_id = si.company_id
       WHERE ${where}
       ORDER BY ${priorityOrderSql} ASC, si.invoice_date DESC, si.created_at DESC, si.id DESC
       LIMIT $${p} OFFSET $${p + 1}`,
      [...params, pageSize, offset],
    ),
    db.query(
      `SELECT COUNT(*)::int AS total
       FROM sales_invoices si
       INNER JOIN customers c ON c.id = si.customer_id AND c.company_id = si.company_id
       WHERE ${where}`,
      params,
    ),
    db.query(
      `SELECT
         COUNT(*)::int AS total_all,
         COUNT(*) FILTER (WHERE si.document_status = 'DRAFT')::int AS drafts,
         COUNT(*) FILTER (WHERE si.document_status = 'CONFIRMED')::int AS confirmed,
         COUNT(*) FILTER (WHERE si.document_status = 'VOIDED')::int AS voided,
         COUNT(*) FILTER (WHERE ${SALES_AWAITING_APPROVAL_SQL})::int AS awaiting_approval,
         COUNT(*) FILTER (WHERE ${SALES_NEEDS_PRICING_SQL})::int AS needs_pricing,
         COUNT(*) FILTER (WHERE ${SALES_WORKFLOW_STATE_SQL} = 'DELIVERED')::int AS delivered
       FROM sales_invoices si
       INNER JOIN customers c ON c.id = si.customer_id AND c.company_id = si.company_id
       WHERE ${countsWhere}`,
      countsParams,
    ),
  ]);

  const c = wfCountsRow.rows[0];
  const counts: SalesListCounts = {
    all: Number(c?.total_all ?? 0),
    needsPricing: Number(c?.needs_pricing ?? 0) + (cuts?.total ?? 0),
    awaitingApproval: Number(c?.awaiting_approval ?? 0),
    delivered: Number(c?.delivered ?? 0),
    drafts: Number(c?.drafts ?? 0),
    confirmed: Number(c?.confirmed ?? 0),
    voided: Number(c?.voided ?? 0),
  };

  return {
    rows: rows.rows, total: countRow.rows[0].total, page, pageSize, counts,
    ...(cuts && opts.workflowState === 'NEEDS_PRICING' ? { pendingCuts: cuts.items } : {}),
  };
}

export async function getSalesInvoiceById(
  db: DbQuery,
  companyId: string,
  id: string,
): Promise<{ header: Record<string, unknown>; lines: Record<string, unknown>[] } | null> {
  const h = await db.query(
    `SELECT si.*,
            COALESCE(ret_hdr.returned_amount, 0)::numeric(14,2) AS returned_amount,
            GREATEST(0, si.total_amount - si.paid_amount - COALESCE(ret_hdr.returned_amount, 0))::numeric(14,2) AS remaining_amount,
            GREATEST(0, COALESCE(si.total_amount_usd, si.total_amount) - COALESCE(si.paid_amount_usd, si.paid_amount) - COALESCE(ret_hdr.returned_amount_usd, 0))::numeric(14,2) AS remaining_amount_usd,
            c.name AS customer_name, c.phone AS customer_phone, c.address AS customer_address,
            (SELECT v.cashbox_id FROM vouchers v WHERE v.id = si.payment_voucher_id AND v.company_id = si.company_id) AS payment_cashbox_id
     FROM sales_invoices si
     LEFT JOIN LATERAL (
       SELECT COALESCE(SUM(ri.total_amount), 0) AS returned_amount,
              COALESCE(SUM(COALESCE(ri.total_amount_usd, ri.total_amount)), 0) AS returned_amount_usd
       FROM return_invoices ri
       WHERE ri.company_id = si.company_id AND ri.original_sales_invoice_id = si.id AND ri.status = 'CONFIRMED'
     ) ret_hdr ON true
     INNER JOIN customers c ON c.id = si.customer_id AND c.company_id = si.company_id
     WHERE si.id=$1 AND si.company_id=$2`,
    [id, companyId],
  );
  if (!h.rows.length) return null;
  const lines = await db.query(
    `SELECT sil.*,
            fi.internal_code AS item_internal_code,
            fi.supplier_code AS item_supplier_code,
            COALESCE(NULLIF(src.lot_no, ''), CASE WHEN src.import_batch_id IS NULL THEN NULLIF(src.batch_no, '') END) AS roll_lot_no,
            fr.barcode AS roll_barcode, fr.width_cm AS roll_width_cm, fr.gsm AS roll_gsm,
            COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg) AS roll_weight_kg,
            fi.name AS roll_item_name, rfc.name_ar AS roll_color_name, rfc.color_code AS roll_color_code,
            COALESCE(ret.returned_qty, 0) AS returned_quantity
     FROM sales_invoice_lines sil
     LEFT JOIN fabric_rolls fr ON fr.id = sil.fabric_roll_id AND fr.company_id = sil.company_id
     LEFT JOIN fabric_rolls src ON src.id = ${saleLineSourceRollSql('sil')} AND src.company_id = sil.company_id
     LEFT JOIN fabric_items fi ON fi.id = COALESCE(sil.fabric_item_id, fr.item_id) AND fi.company_id = sil.company_id
     LEFT JOIN fabric_colors rfc ON rfc.id = src.color_id
     LEFT JOIN (
       SELECT ril.original_sales_invoice_line_id AS line_id,
              SUM(CASE WHEN ril.unit = 'yard' THEN ril.quantity * 0.9144 ELSE ril.quantity END) AS returned_qty
       FROM return_invoice_lines ril
       INNER JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id
       WHERE ri.company_id = $2 AND ri.status = 'CONFIRMED'
       GROUP BY ril.original_sales_invoice_line_id
     ) ret ON ret.line_id = sil.id
     WHERE sil.invoice_id=$1 AND sil.company_id=$2
     ORDER BY sil.line_no`,
    [id, companyId],
  );
  // سطر القص: المباع هو القطعة لا التوب الأصلي. حقلان مستقلان، ويبقى roll_barcode للتوب المربوط بالسطر (نموذج التعديل يعتمد عليه)
  const cuts = await loadSalesInvoiceCutsMap(db as PoolClient, companyId, id, lines.rows as Array<{ id: string; fabric_roll_id: string | null; metadata: unknown }>);
  // وزن القطعة نفسها لا الباقي على الأصل؛ بنفس حساب المرتجع
  const pieces = new Map(cuts.size === 0 ? [] : (await db.query(
    'SELECT id, length_m, COALESCE(actual_weight_kg, calculated_weight_kg) AS weight_kg FROM fabric_rolls WHERE company_id=$1 AND id = ANY($2::uuid[])',
    [companyId, [...cuts.values()].map((c) => c.cutPieceRollId)],
  )).rows.map((r) => [String(r.id), r as { length_m: unknown; weight_kg: unknown }] as const));
  const cutWeight = (l: Record<string, unknown>, cut: SalesLineCutLink) => {
    if (l.unit === 'kg') return l.quantity;
    const piece = pieces.get(cut.cutPieceRollId);
    return soldWeightKg(l.metadata) ?? fullWeight(piece?.weight_kg, piece?.length_m, cut.cutLengthM);
  };
  return {
    header: h.rows[0] as Record<string, unknown>,
    lines: (lines.rows as Record<string, unknown>[]).map((l) => {
      const cut = cuts.get(String(l.id));
      return cut ? { ...l, cut_barcode: cut.cutBarcode, cut_original_barcode: cut.originalBarcode, cut_weight_kg: cutWeight(l, cut) } : l;
    }),
  };
}

export async function createSalesInvoice(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  raw: unknown,
  /** داخلي فقط (لا يأتي من الطلب): مسودة منشأة من حجز بضاعة تبقى أتوابها محجوزة له */
  opts: { stockReservationId?: string } = {},
): Promise<{ id: string; invoiceNo: string; documentStatus: string }> {
  const parsed = salesInvoiceCreateSchema.safeParse(raw);
  if (!parsed.success) {
    throw Object.assign(new Error('بيانات الفاتورة غير صالحة'), { code: 'VALIDATION', details: parsed.error.flatten() });
  }
  const d = parsed.data;
  // المسودة تُحفظ بلا سعر (الموظف يدخل العميل والبضاعة فقط)؛ التسعير مطلوب عند الترحيل/التأكيد.
  if (d.confirm) assertSalesInvoiceLinesHaveMeterPrice(d.lines);

  const currencyCode = d.currencyCode?.trim()
    ? d.currencyCode.trim().toUpperCase()
    : await resolveCompanyDefaultCurrency(client, companyId);
  const { rate: storedRate, usdConverted } = await resolveInvoiceRate(client, companyId, currencyCode, d.exchangeRateToUsd, d.convertToUsd);
  /** معدّل الحساب بالدولار: 0 = لا معادل (computeUsd يعيد 0). */
  const exchangeRateToUsd = usdConverted ? storedRate : 0;

  const subtotalUsd = computeUsd(d.subtotal, exchangeRateToUsd);
  const discountTotalUsd = computeUsd(d.discountTotal, exchangeRateToUsd);
  const taxTotalUsd = computeUsd(d.taxTotal, exchangeRateToUsd);
  const totalAmountUsd = computeUsd(d.totalAmount, exchangeRateToUsd);
  const paidAmountUsd = computeUsd(d.paidAmount, exchangeRateToUsd);

  const invoiceNo = await generateSequentialDocumentNo(client, companyId, 'SALES_INVOICE');
  const dup = await client.query(
    `SELECT id FROM sales_invoices WHERE company_id=$1 AND invoice_no=$2`,
    [companyId, invoiceNo],
  );
  if (dup.rows.length) {
    throw Object.assign(new Error('رقم فاتورة مبيعات مكرر'), { code: 'DUPLICATE' });
  }

  await assertCustomer(client, companyId, d.customerId);
  if (d.customerOrderId) {
    await assertSalesInvoiceCustomerMatchesOrder(client, companyId, d.customerOrderId, d.customerId);
  }

  const pay = paymentStatuses(d.totalAmount, d.paidAmount);
  const remainingUsd = computeUsd(pay.remaining, exchangeRateToUsd);

  const ins = await client.query<{ id: string }>(
    `INSERT INTO sales_invoices (
       company_id, invoice_no, invoice_date, customer_id, warehouse_id, warehouse_label,
       currency_code, notes, subtotal, discount_total, tax_total, total_amount,
       paid_amount, remaining_amount, payment_status, document_status,
       exchange_rate_to_usd, subtotal_usd, discount_total_usd, tax_total_usd, total_amount_usd,
       paid_amount_usd, remaining_amount_usd, customer_order_id,
       created_by_user_id, updated_by_user_id, usd_converted,
       discount_mode, tax_mode
     ) VALUES ($1,$2,$3::date,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'DRAFT',$16,$17,$18,$19,$20,$21,$22,$23,$24,$24,$25,$26,$27)
     RETURNING id`,
    [
      companyId,
      invoiceNo,
      d.invoiceDate.slice(0, 10),
      d.customerId,
      d.warehouseId ?? null,
      d.warehouseLabel?.trim() || null,
      currencyCode,
      d.notes?.trim() || null,
      d.subtotal,
      d.discountTotal,
      d.taxTotal,
      d.totalAmount,
      d.paidAmount,
      pay.remaining,
      pay.paymentStatus,
      storedRate,
      subtotalUsd,
      discountTotalUsd,
      taxTotalUsd,
      totalAmountUsd,
      paidAmountUsd,
      remainingUsd,
      d.customerOrderId ?? null,
      userId,
      usdConverted,
      d.discountMode ?? 'FIXED',
      d.taxMode ?? 'FIXED',
    ],
  );

  const invoiceId = ins.rows[0].id;
  if (opts.stockReservationId) {
    await client.query('UPDATE sales_invoices SET stock_reservation_id=$3 WHERE company_id=$1 AND id=$2', [companyId, invoiceId, opts.stockReservationId]);
  }
  // مندوب الزبون وقت إنشاء الفاتورة (يُحدَّث عند تعديل المسودة وعند التأكيد، ثم يثبت)
  await client.query(
    `UPDATE sales_invoices si SET sales_rep_id = (SELECT c.sales_rep_id FROM customers c WHERE c.id = si.customer_id AND c.company_id = si.company_id)
      WHERE si.id=$1 AND si.company_id=$2`,
    [invoiceId, companyId],
  );
  const linesToSave = prepareSalesInvoiceLines(d.lines, d.discountTotal, d.subtotal, d.taxTotal, d.totalAmount);
  await insertLines(client, companyId, invoiceId, exchangeRateToUsd, linesToSave);
  await backfillSalesInvoiceLineRollLinks(client, companyId, invoiceId);
  await syncDraftSalesInvoiceRollReservations(client, companyId, userId, invoiceId);

  if (d.confirm) {
    await confirmSalesInvoice(client, companyId, userId, invoiceId, {
      cashboxId: d.cashboxId ?? null,
      partyNameForVoucher: d.partyNameForVoucher?.trim() || null,
    });
  } else {
    const isPendingPricing =
      d.totalAmount === 0 &&
      d.subtotal === 0 &&
      d.discountTotal === 0 &&
      d.taxTotal === 0 &&
      d.lines.length > 0 &&
      d.lines.every((l) => Number(l.unitPrice || 0) === 0);
    await recordPartyAuditEvent(client, {
      companyId,
      userId,
      partyType: 'CUSTOMER',
      partyId: d.customerId,
      action: 'INVOICE_CREATED',
      categoryGroup: 'FINANCIAL',
      entityType: 'sales_invoice',
      entityId: invoiceId,
      referenceType: 'SALE_INVOICE',
      referenceId: invoiceId,
      referenceNo: invoiceNo,
      status: 'DRAFT',
      amount: isPendingPricing ? null : d.totalAmount,
      currencyCode,
      description: `إنشاء مسودة فاتورة بيع رقم ${invoiceNo}${isPendingPricing ? ' — بانتظار التسعير' : ''}`,
      after: {
        invoiceNo,
        subtotal: d.subtotal,
        discountTotal: d.discountTotal,
        taxTotal: d.taxTotal,
        totalAmount: isPendingPricing ? null : d.totalAmount,
        ...(isPendingPricing ? { pricingStatus: 'PENDING_PRICING' } : {}),
        currencyCode,
      },
      extra: { amountKind: isPendingPricing ? 'PENDING_PRICING' : 'PRICED' },
      eventKey: `SI_CR:${invoiceId}`,
    });
  }

  const st = await client.query<{ document_status: string }>(
    `SELECT document_status FROM sales_invoices WHERE id=$1`,
    [invoiceId],
  );
  return { id: invoiceId, invoiceNo, documentStatus: st.rows[0].document_status };
}

export type DraftReconcileResult = {
  removedLines: Array<{ rollId: string; barcode: string | null; lineTotal: number }>;
  addedLines: Array<{ rollId: string; barcode: string | null; suggestedUnitPrice: number | null }>;
  keptLines: number;
  totalBefore: number;
  totalAfter: number;
};

/**
 * مزامنة مسودة بيع مرتبطة بحجز مع أتواب الحجز الحالية **دون حذف المسودة**:
 * السطور غير المتغيّرة تحتفظ بسعرها وخصمها وملاحظاتها؛ سطور الأتواب المُزالة تُحذف ويُعاد احتساب الإجماليات؛
 * الأتواب الجديدة تُضاف بسعر 0 (بانتظار التسعير) مع «سعر مقترح» في metadata من سطر مماثل (نفس الصنف) دون اعتماده.
 */
export async function reconcileDraftInvoiceWithRolls(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  invoiceId: string,
  wantedRollIds: string[],
  orderLineByRoll: Map<string, string | null> = new Map(),
): Promise<DraftReconcileResult | null> {
  const inv = (await client.query(
    `SELECT document_status, exchange_rate_to_usd, usd_converted, subtotal, discount_total, tax_total, total_amount, paid_amount
       FROM sales_invoices WHERE id=$1 AND company_id=$2 FOR UPDATE`, [invoiceId, companyId])).rows[0];
  if (!inv) return null;
  if (inv.document_status !== 'DRAFT') return null;
  const rate = inv.usd_converted !== false ? Number(inv.exchange_rate_to_usd) || 0 : 0;
  const lines = (await client.query(
    `SELECT l.id, l.fabric_roll_id, l.quantity::float AS qty, l.unit_price::float AS price, l.line_discount::float AS ld,
            l.line_tax::float AS lt, l.line_total::float AS line_total, l.unit, fr.barcode, fr.item_id
       FROM sales_invoice_lines l LEFT JOIN fabric_rolls fr ON fr.id=l.fabric_roll_id
      WHERE l.invoice_id=$1 AND l.company_id=$2 ORDER BY l.line_no`, [invoiceId, companyId])).rows;
  const wanted = new Set(wantedRollIds);
  const previousRollIds = lines.map((l) => l.fabric_roll_id).filter(Boolean) as string[];
  const removed = lines.filter((l) => l.fabric_roll_id && !wanted.has(l.fabric_roll_id));
  const have = new Set(lines.map((l) => l.fabric_roll_id).filter(Boolean) as string[]);
  const toAdd = wantedRollIds.filter((r) => !have.has(r));
  const totalBefore = Number(inv.total_amount);

  let gross = 0, ld = 0, lt = 0;
  for (const l of removed) { gross += round2(l.qty * l.price); ld += l.ld; lt += l.lt; }
  if (removed.length) {
    await client.query(`DELETE FROM sales_invoice_lines WHERE company_id=$1 AND invoice_id=$2 AND id = ANY($3::uuid[])`, [companyId, invoiceId, removed.map((l) => l.id)]);
  }
  const added: DraftReconcileResult['addedLines'] = [];
  if (toAdd.length) {
    const rolls = (await client.query(
      `SELECT fr.id, fr.barcode, fr.item_id, fr.entry_basis, fr.length_m::float AS length_m, COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg)::float AS kg,
              (SELECT fi.unit FROM fabric_items fi WHERE fi.id = fr.item_id) AS item_unit
         FROM fabric_rolls fr WHERE fr.company_id=$1 AND fr.id = ANY($2::uuid[])`, [companyId, toAdd])).rows;
    const kept = lines.filter((l) => !removed.includes(l));
    const newLines = toAdd.map((rid) => {
      const r = rolls.find((x) => x.id === rid);
      if (!r) throw Object.assign(new Error('أحد الأتواب غير موجود'), { code: 'NOT_FOUND' });
      const sale = draftRollSale(r);
      const kg = sale.unit === 'kg';
      const unit = sale.unit;
      const sib = kept.find((l) => l.item_id && l.item_id === r.item_id && l.unit === unit && l.price > 0);
      const suggested = sib ? sib.price : null;
      added.push({ rollId: rid, barcode: r.barcode, suggestedUnitPrice: suggested });
      return {
        fabricRollId: rid, ...(orderLineByRoll.get(rid) ? { customerOrderLineId: orderLineByRoll.get(rid) as string } : {}),
        quantity: sale.quantity, unit, ...(kg ? { commodityType: 'FABRIC' as const } : {}),
        unitPrice: 0, lineDiscount: 0, lineTax: 0, lineTotal: 0,
        metadata: { addedByWarehouseReconcile: true, ...(suggested != null ? { suggestedUnitPrice: suggested } : {}) },
      };
    });
    await insertLines(client, companyId, invoiceId, rate, newLines as unknown as z.infer<typeof invoiceLineSchema>[], lines.length - removed.length);
  }
  const subtotal = round2(Number(inv.subtotal) - gross);
  const discount = round2(Math.max(0, Number(inv.discount_total) - ld));
  const tax = round2(Math.max(0, Number(inv.tax_total) - lt));
  const total = round2(subtotal - discount + tax);
  const pay = paymentStatuses(total, Number(inv.paid_amount));
  await client.query(
    `UPDATE sales_invoices SET subtotal=$3, discount_total=$4, tax_total=$5, total_amount=$6, remaining_amount=$7, payment_status=$8,
        subtotal_usd=$9, discount_total_usd=$10, tax_total_usd=$11, total_amount_usd=$12, remaining_amount_usd=$13,
        updated_by_user_id=$14, updated_at=now()
      WHERE id=$1 AND company_id=$2`,
    [invoiceId, companyId, subtotal, discount, tax, total, pay.remaining, pay.paymentStatus,
      computeUsd(subtotal, rate), computeUsd(discount, rate), computeUsd(tax, rate), computeUsd(total, rate), computeUsd(pay.remaining, rate), userId]);
  await syncDraftSalesInvoiceRollReservations(client, companyId, userId, invoiceId, { previousRollIds });
  return {
    removedLines: removed.map((l) => ({ rollId: l.fabric_roll_id, barcode: l.barcode, lineTotal: l.line_total })),
    addedLines: added, keptLines: lines.length - removed.length, totalBefore, totalAfter: total,
  };
}

export async function updateSalesInvoiceDraft(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  invoiceId: string,
  raw: unknown,
  opts: { skipAuditLog?: boolean; skipVersionCheck?: boolean } = {},
): Promise<void> {
  if (!opts.skipVersionCheck) {
    await assertFreshVersion(client, 'sales_invoices', companyId, invoiceId, null, true);
  }
  const parsed = salesInvoiceUpdateDraftSchema.safeParse(raw);
  if (!parsed.success) {
    throw Object.assign(new Error('بيانات الفاتورة غير صالحة'), { code: 'VALIDATION', details: parsed.error.flatten() });
  }

  const cur = await client.query<{
    document_status: string;
    invoice_no: string;
    customer_id: string;
    currency_code: string;
    exchange_rate_to_usd: string;
    usd_converted: boolean;
    subtotal: string;
    discount_total: string;
    tax_total: string;
    total_amount: string;
    paid_amount: string;
    remaining_amount: string;
  }>(
    `SELECT document_status, invoice_no, customer_id, currency_code, exchange_rate_to_usd, usd_converted, subtotal, discount_total, tax_total, total_amount, paid_amount, remaining_amount
     FROM sales_invoices
     WHERE id=$1 AND company_id=$2
     FOR UPDATE`,
    [invoiceId, companyId],
  );
  if (!cur.rows.length) throw Object.assign(new Error('الفاتورة غير موجودة'), { code: 'NOT_FOUND' });
  if (cur.rows[0].document_status !== 'DRAFT') {
    throw Object.assign(new Error('لا يمكن تعديل فاتورة مؤكدة أو ملغاة'), { code: 'INVALID_STATE' });
  }

  const d = parsed.data as Partial<SalesInvoiceCreateInput> & { lines?: z.infer<typeof invoiceLineSchema>[] };
  if (d.customerId) await assertCustomer(client, companyId, d.customerId);
  if (d.customerOrderId) {
    const customerId = d.customerId ?? (await client.query(`SELECT customer_id FROM sales_invoices WHERE id=$1`, [invoiceId])).rows[0]?.customer_id;
    if (customerId) {
      await assertSalesInvoiceCustomerMatchesOrder(client, companyId, d.customerOrderId, String(customerId));
    }
  }

  if (d.invoiceNo?.trim()) {
    const dup = await client.query(
      `SELECT id FROM sales_invoices WHERE company_id=$1 AND invoice_no=$2 AND id <> $3::uuid`,
      [companyId, d.invoiceNo.trim(), invoiceId],
    );
    if (dup.rows.length) throw Object.assign(new Error('رقم فاتورة مكرر'), { code: 'DUPLICATE' });
  }

  const current = cur.rows[0];
  const nextCurrency = String(d.currencyCode ?? current.currency_code ?? 'USD').trim().toUpperCase();
  const nextSubtotal = d.subtotal ?? Number(current.subtotal);
  const nextDiscount = d.discountTotal ?? Number(current.discount_total);
  const nextTax = d.taxTotal ?? Number(current.tax_total);
  const nextTotal = d.totalAmount ?? Number(current.total_amount);
  const nextPaid = d.paidAmount ?? Number(current.paid_amount);
  const pay = paymentStatuses(nextTotal, nextPaid);

  const wasConverted = current.usd_converted !== false;
  const nextConvertFlag = d.convertToUsd ?? wasConverted;
  const { rate: nextStoredRate, usdConverted: nextUsdConverted } = await resolveInvoiceRate(
    client, companyId, nextCurrency,
    d.exchangeRateToUsd ?? (wasConverted ? Number(current.exchange_rate_to_usd) : undefined),
    nextConvertFlag,
  );
  /** معدّل الحساب بالدولار: 0 = لا معادل. */
  const nextRate = nextUsdConverted ? nextStoredRate : 0;

  const subtotalUsd = computeUsd(nextSubtotal, nextRate);
  const discountUsd = computeUsd(nextDiscount, nextRate);
  const taxUsd = computeUsd(nextTax, nextRate);
  const totalUsd = computeUsd(nextTotal, nextRate);
  const paidUsd = computeUsd(nextPaid, nextRate);
  const remainingUsd = computeUsd(pay.remaining, nextRate);

  await client.query(
    `UPDATE sales_invoices SET
       sales_rep_id = (SELECT c.sales_rep_id FROM customers c WHERE c.id = COALESCE($6, sales_invoices.customer_id) AND c.company_id = sales_invoices.company_id),
       invoice_no = COALESCE($4, invoice_no),
       invoice_date = COALESCE($5::date, invoice_date),
       customer_id = COALESCE($6, customer_id),
       warehouse_id = COALESCE($7, warehouse_id),
       warehouse_label = COALESCE($8, warehouse_label),
       currency_code = $9,
       exchange_rate_to_usd = $10,
       notes = COALESCE($11, notes),
       subtotal = COALESCE($12, subtotal),
       discount_total = COALESCE($13, discount_total),
       tax_total = COALESCE($14, tax_total),
       total_amount = COALESCE($15, total_amount),
       paid_amount = COALESCE($16, paid_amount),
       remaining_amount = COALESCE($17, remaining_amount),
       payment_status = $18,
       subtotal_usd = $19,
       discount_total_usd = $20,
       tax_total_usd = $21,
       total_amount_usd = $22,
       paid_amount_usd = $23,
       remaining_amount_usd = $24,
       customer_order_id = COALESCE($25, customer_order_id),
       usd_converted = $26,
       discount_mode = COALESCE($27, discount_mode),
       tax_mode = COALESCE($28, tax_mode),
       updated_by_user_id = $3,
       updated_at = now()
     WHERE id=$1 AND company_id=$2`,
    [
      invoiceId,
      companyId,
      userId,
      d.invoiceNo?.trim() ?? null,
      d.invoiceDate?.slice(0, 10) ?? null,
      d.customerId ?? null,
      d.warehouseId ?? null,
      d.warehouseLabel?.trim() ?? null,
      nextCurrency,
      nextStoredRate,
      d.notes?.trim() ?? null,
      d.subtotal ?? null,
      d.discountTotal ?? null,
      d.taxTotal ?? null,
      d.totalAmount ?? null,
      d.paidAmount ?? null,
      pay.remaining,
      pay.paymentStatus,
      subtotalUsd,
      discountUsd,
      taxUsd,
      totalUsd,
      paidUsd,
      remainingUsd,
      d.customerOrderId ?? null,
      nextUsdConverted,
      d.discountMode ?? null,
      d.taxMode ?? null,
    ],
  );

  if (d.lines && d.lines.length > 0) {
    const oldRollRows = await client.query<{ fabric_roll_id: string }>(
      `SELECT DISTINCT fabric_roll_id FROM sales_invoice_lines
       WHERE invoice_id=$1 AND company_id=$2 AND fabric_roll_id IS NOT NULL`,
      [invoiceId, companyId],
    );
    const previousRollIds = oldRollRows.rows.map((r) => r.fabric_roll_id);

    const linesToSave = prepareSalesInvoiceLines(
      d.lines,
      nextDiscount,
      nextSubtotal,
      nextTax,
      nextTotal,
    );
    await client.query(`DELETE FROM sales_invoice_lines WHERE invoice_id=$1 AND company_id=$2`, [invoiceId, companyId]);
    await insertLines(client, companyId, invoiceId, nextRate, linesToSave);
    await backfillSalesInvoiceLineRollLinks(client, companyId, invoiceId);
    await syncDraftSalesInvoiceRollReservations(client, companyId, userId, invoiceId, { previousRollIds });
  }

  if (!opts.skipAuditLog) {
    const nextInvoiceNo = d.invoiceNo?.trim() || current.invoice_no;
    const nextCustomerId = d.customerId ?? current.customer_id;
    const allLinesZeroPrice =
      d.lines && d.lines.length > 0
        ? d.lines.every((l) => Number(l.unitPrice || 0) === 0)
        : Boolean(
            (
              await client.query<{ all_zero: boolean }>(
                `SELECT NOT EXISTS (SELECT 1 FROM sales_invoice_lines WHERE invoice_id=$1 AND company_id=$2 AND unit_price > 0) AS all_zero`,
                [invoiceId, companyId],
              )
            ).rows[0]?.all_zero,
          );
    const isPendingPricing =
      nextTotal === 0 && nextSubtotal === 0 && nextDiscount === 0 && nextTax === 0 && allLinesZeroPrice;
    await recordPartyAuditEvent(client, {
      companyId,
      userId,
      partyType: 'CUSTOMER',
      partyId: nextCustomerId,
      action: 'INVOICE_DRAFT_UPDATED',
      categoryGroup: 'FINANCIAL',
      entityType: 'sales_invoice',
      entityId: invoiceId,
      referenceType: 'SALE_INVOICE',
      referenceId: invoiceId,
      referenceNo: nextInvoiceNo,
      status: 'DRAFT',
      amount: isPendingPricing ? null : nextTotal,
      currencyCode: nextCurrency,
      financialDelta: Math.round((nextTotal - Number(current.total_amount)) * 100) / 100,
      description: `تعديل مسودة فاتورة بيع رقم ${nextInvoiceNo} ${isPendingPricing ? `— بانتظار التسعير (${nextCurrency})` : `(${nextTotal} ${nextCurrency})`}`,
      before: {
        invoiceNo: current.invoice_no,
        subtotal: Number(current.subtotal),
        discountTotal: Number(current.discount_total),
        taxTotal: Number(current.tax_total),
        totalAmount: Number(current.total_amount),
        currencyCode: current.currency_code,
      },
      after: {
        invoiceNo: nextInvoiceNo,
        subtotal: nextSubtotal,
        discountTotal: nextDiscount,
        taxTotal: nextTax,
        totalAmount: isPendingPricing ? null : nextTotal,
        ...(isPendingPricing ? { pricingStatus: 'PENDING_PRICING' } : {}),
        currencyCode: nextCurrency,
      },
      extra: { amountKind: isPendingPricing ? 'PENDING_PRICING' : 'PRICED' },
    });
  }
}

export type SalesInvoiceEditBlock = {
  rollId: string;
  barcode: string;
  reason: string;
};

type SalesInventorySnapshot = SaleStockSnapshot;

async function checkConfirmedSalesInvoiceEditable(
  client: PoolClient,
  companyId: string,
  invoiceId: string,
): Promise<{ ok: boolean; blocks: SalesInvoiceEditBlock[] }> {
  const blocks: SalesInvoiceEditBlock[] = [];
  const linkedReturn = await client.query(
    `SELECT id FROM return_invoices
     WHERE company_id=$1 AND original_sales_invoice_id=$2 AND status='CONFIRMED'
     LIMIT 1`,
    [companyId, invoiceId],
  );
  if (linkedReturn.rows.length) {
    blocks.push({ rollId: '', barcode: '', reason: 'توجد مرتجعات مبيعات مؤكدة مرتبطة بهذه الفاتورة' });
  }

  const rows = await client.query<{
    line_id: string;
    fabric_roll_id: string | null;
    metadata: unknown;
    barcode: string | null;
    length_m: string | null;
    status: string | null;
  }>(
    `SELECT sil.id AS line_id, sil.fabric_roll_id, sil.metadata,
            COALESCE(NULLIF(trim(fr.barcode), ''), NULLIF(trim(fr.roll_no), ''), fr.id::text) AS barcode,
            fr.length_m, fr.status
       FROM sales_invoice_lines sil
       LEFT JOIN fabric_rolls fr ON fr.id=sil.fabric_roll_id AND fr.company_id=sil.company_id
      WHERE sil.invoice_id=$1 AND sil.company_id=$2
      ORDER BY sil.line_no`,
    [invoiceId, companyId],
  );

  const cutsMap = await loadSalesInvoiceCutsMap(
    client,
    companyId,
    invoiceId,
    rows.rows.map((r) => ({ id: r.line_id, fabric_roll_id: r.fabric_roll_id, metadata: r.metadata })),
  );

  const seenRolls = new Set<string>();
  for (const row of rows.rows) {
    // سطر قص توب: تعديل الفاتورة المؤكدة يقتصر على السعر والملاحظات بلا لمس المخزون أو سجل القص
    if (cutsMap.has(row.line_id)) continue;
    if (!row.fabric_roll_id) continue;
    const barcode = row.barcode || row.fabric_roll_id;
    if (seenRolls.has(row.fabric_roll_id)) {
      blocks.push({
        rollId: row.fabric_roll_id,
        barcode,
        reason: 'الثوب مكرر في أسطر الفاتورة ولا يمكن تعديل الفاتورة المؤكدة بأمان',
      });
      continue;
    }
    seenRolls.add(row.fabric_roll_id);

    if (row.length_m == null || row.status == null) {
      blocks.push({ rollId: row.fabric_roll_id, barcode, reason: 'الثوب غير موجود في المخزون' });
      continue;
    }

    const snap = parseSalesLineMetadata({ metadata: row.metadata }).inventory as SalesInventorySnapshot | undefined;
    const expectedLength = Number(snap?.final_length_m);
    const expectedStatus = String(snap?.final_status ?? '').toUpperCase();
    if (!Number.isFinite(expectedLength) || !expectedStatus) {
      blocks.push({
        rollId: row.fabric_roll_id,
        barcode,
        reason: 'لا تتوفر بصمة مخزون آمنة لهذه الفاتورة القديمة',
      });
      continue;
    }

    const currentLength = Number(row.length_m);
    const currentStatus = String(row.status).toUpperCase();
    if (Math.abs(currentLength - expectedLength) > EPS || currentStatus !== expectedStatus) {
      blocks.push({
        rollId: row.fabric_roll_id,
        barcode,
        reason: 'حدثت حركة على الثوب بعد البيع',
      });
    }
  }

  return { ok: blocks.length === 0, blocks };
}

export async function getSalesInvoiceEditEligibility(
  client: PoolClient,
  companyId: string,
  invoiceId: string,
): Promise<{ editable: boolean; documentStatus: string; blocks: SalesInvoiceEditBlock[] }> {
  const cur = await client.query<{ document_status: string }>(
    `SELECT document_status FROM sales_invoices WHERE id=$1 AND company_id=$2`,
    [invoiceId, companyId],
  );
  if (!cur.rows.length) throw Object.assign(new Error('الفاتورة غير موجودة'), { code: 'NOT_FOUND' });
  const documentStatus = String(cur.rows[0].document_status);
  if (documentStatus !== 'CONFIRMED') {
    return {
      editable: false,
      documentStatus,
      blocks: [{ rollId: '', barcode: '', reason: 'التعديل من هذا المسار متاح للفواتير المؤكدة فقط' }],
    };
  }
  const stock = await checkConfirmedSalesInvoiceEditable(client, companyId, invoiceId);
  return { editable: stock.ok, documentStatus, blocks: stock.blocks };
}

async function restoreConfirmedSalesStockForEdit(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  invoiceId: string,
  invoiceNo: string,
): Promise<void> {
  const lines = await client.query(
    `SELECT * FROM sales_invoice_lines WHERE invoice_id=$1 AND company_id=$2 ORDER BY line_no`,
    [invoiceId, companyId],
  );
  for (const ln of lines.rows) {
    const snap = parseSalesLineMetadata(ln).inventory as SalesInventorySnapshot | undefined;
    const rollId = String(snap?.fabric_roll_id ?? ln.fabric_roll_id ?? '').trim();
    if (!rollId) continue;

    const roll = (await client.query<RollStock>(ROLL_STOCK_SQL, [rollId, companyId])).rows[0];
    if (!roll) throw Object.assign(new Error('الثوب غير موجود في المخزون'), { code: 'INVALID_STOCK' });
    await restoreSoldLineToRoll(client, {
      companyId, userId, rollId, invoiceId, referenceType: 'SALES_INVOICE_EDIT', invoiceNo,
      notes: `استرجاع مؤقت لتعديل فاتورة البيع ${invoiceNo}`, line: ln, snap, roll,
    });
  }
}

async function clearAndRepostSalesInvoiceGl(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  invoiceId: string,
  invoiceNo: string,
): Promise<void> {
  await reverseSalesInvoiceGl(client, { companyId, salesInvoiceId: invoiceId, invoiceNo, userId });
  await client.query(
    `DELETE FROM journal_entries
     WHERE company_id=$1 AND source_id=$2
       AND source_type IN ('SALES_INVOICE', 'SALES_INVOICE_REVERSAL')`,
    [companyId, invoiceId],
  );
  // التكلفة المتأخرة تدخل من جديد ضمن قيد الفاتورة المعاد ترحيله، فلا يبقى قيدها المستقل
  await client.query(
    `DELETE FROM journal_entries
     WHERE company_id=$1 AND source_type IN ('LATE_COGS', 'LATE_COGS_REVERSAL')
       AND source_id IN (SELECT id FROM sales_invoice_lines WHERE company_id=$1 AND invoice_id=$2)`,
    [companyId, invoiceId],
  );
  // وكذلك فروق تعديل السعر: السطر المعدَّل يأخذ تكلفة التوب الحالية كاملة
  await client.query(
    `WITH gone AS (DELETE FROM sales_cost_adjustments WHERE company_id=$1 AND sales_invoice_line_id IN (SELECT id FROM sales_invoice_lines WHERE company_id=$1 AND invoice_id=$2) RETURNING id)
     DELETE FROM journal_entries WHERE company_id=$1 AND source_type IN ('COST_ADJUSTMENT', 'COST_ADJUSTMENT_REVERSAL') AND source_id IN (SELECT id FROM gone)`,
    [companyId, invoiceId],
  );
}

export async function updateSalesInvoiceConfirmed(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  invoiceId: string,
  raw: unknown,
): Promise<void> {
  const parsed = salesInvoiceUpdateDraftSchema.safeParse(raw);
  if (!parsed.success) {
    throw Object.assign(new Error('بيانات فاتورة البيع غير صالحة'), { code: 'VALIDATION', details: parsed.error.flatten() });
  }
  if (!parsed.data.lines?.length) {
    throw Object.assign(new Error('يجب أن تحتوي الفاتورة على سطر واحد على الأقل'), { code: 'VALIDATION' });
  }

  const invRow = await client.query(`SELECT * FROM sales_invoices WHERE id=$1 AND company_id=$2 FOR UPDATE`, [
    invoiceId,
    companyId,
  ]);
  if (!invRow.rows.length) throw Object.assign(new Error('الفاتورة غير موجودة'), { code: 'NOT_FOUND' });
  await assertFreshVersion(client, 'sales_invoices', companyId, invoiceId, null, true);
  const inv = invRow.rows[0];
  if (inv.document_status !== 'CONFIRMED') {
    throw Object.assign(new Error('لا يمكن تعديل فاتورة غير مؤكدة من هذا المسار'), { code: 'INVALID_STATE' });
  }

  const eligibility = await checkConfirmedSalesInvoiceEditable(client, companyId, invoiceId);
  if (!eligibility.ok) {
    const first = eligibility.blocks[0];
    const detail = first?.barcode ? ` (${first.barcode}: ${first.reason})` : first?.reason ? ` (${first.reason})` : '';
    throw Object.assign(new Error(`لا يمكن تعديل الفاتورة${detail}`), { code: 'INVALID_STOCK' });
  }

  const d = parsed.data;
  const currentPaid = Number(inv.paid_amount);
  const nextPaid = d.paidAmount ?? currentPaid;
  if (Math.abs(nextPaid - currentPaid) > EPS) {
    throw Object.assign(new Error('لا يمكن تغيير الدفعة من شاشة التعديل — استخدم سندات القبض'), { code: 'VALIDATION' });
  }
  if (d.customerId && String(d.customerId) !== String(inv.customer_id)) {
    throw Object.assign(new Error('لا يمكن تغيير العميل بعد تأكيد الفاتورة بسبب القيود والسندات المرتبطة'), {
      code: 'VALIDATION',
    });
  }
  if (d.invoiceNo?.trim() && d.invoiceNo.trim() !== String(inv.invoice_no)) {
    throw Object.assign(new Error('لا يمكن تغيير رقم فاتورة البيع بعد التأكيد'), { code: 'VALIDATION' });
  }
  const nextTotal = d.totalAmount ?? Number(inv.total_amount);
  if (nextTotal + EPS < currentPaid) {
    throw Object.assign(new Error('إجمالي الفاتورة بعد التعديل أقل من المبلغ المقبوض'), { code: 'VALIDATION' });
  }

  const prevSnapshot = {
    subtotal: Number(inv.subtotal),
    discountTotal: Number(inv.discount_total),
    taxTotal: Number(inv.tax_total),
    totalAmount: Number(inv.total_amount),
    currencyCode: String(inv.currency_code || 'USD'),
  };

  const invoiceNo = String(inv.invoice_no);

  // فاتورة قص توب مؤكدة: لا يُسمح بتغيير الكميات أو الأتواب — فقط الأسعار والملاحظات (دون لمس المخزون أو سجل القص).
  const existingLinesRes = await client.query<{
    id: string;
    line_no: number;
    fabric_roll_id: string | null;
    quantity: string;
    unit: string;
    metadata: unknown;
    cost_unit_price: string | null;
    cost_unit_price_usd: string | null;
  }>(
    `SELECT id, line_no, fabric_roll_id, quantity::text, unit, metadata, cost_unit_price::text, cost_unit_price_usd::text
       FROM sales_invoice_lines
      WHERE invoice_id=$1 AND company_id=$2
      ORDER BY line_no ASC, id ASC`,
    [invoiceId, companyId],
  );
  const existingCutsMap = await loadSalesInvoiceCutsMap(client, companyId, invoiceId, existingLinesRes.rows);
  if (existingCutsMap.size > 0) {
    const incomingLines = d.lines;
    if (incomingLines) {
      if (incomingLines.length !== existingLinesRes.rows.length) {
        throw Object.assign(
          new Error('لا يمكن تغيير الأتواب أو الكميات في فاتورة قص مؤكدة — يمكنك تعديل السعر أو الملاحظات فقط، أو إلغاء الفاتورة'),
          { code: 'VALIDATION' },
        );
      }
      for (let i = 0; i < existingLinesRes.rows.length; i++) {
        const ex = existingLinesRes.rows[i];
        const incoming = incomingLines[i];
        const exRoll = String(ex.fabric_roll_id ?? '').trim();
        const inRoll = String(incoming.fabricRollId ?? '').trim();
        const exUnit = String(ex.unit ?? 'meter').trim();
        const inUnit = String(incoming.unit ?? 'meter').trim();
        if (Math.abs(Number(incoming.quantity) - Number(ex.quantity)) > EPS || exUnit !== inUnit || inRoll !== exRoll) {
          throw Object.assign(
            new Error('لا يمكن تغيير الأتواب أو الكميات في فاتورة قص مؤكدة — يمكنك تعديل السعر أو الملاحظات فقط، أو إلغاء الفاتورة'),
            { code: 'VALIDATION' },
          );
        }
      }
      assertSalesInvoiceLinesHaveMeterPrice(incomingLines);
    }

    const prevCcy = String(inv.currency_code ?? 'USD').trim().toUpperCase();
    const ccy = String(d.currencyCode ?? prevCcy).trim().toUpperCase();
    if (currentPaid > EPS && ccy !== prevCcy) {
      throw Object.assign(new Error('لا يمكن تغيير عملة فاتورة قص مؤكدة عليها دفعة مقبوضة'), { code: 'VALIDATION' });
    }
    const wasConverted = inv.usd_converted !== false;
    const nextConvertFlag = d.convertToUsd ?? wasConverted;
    const { rate: exchangeRateToUsd, usdConverted } = await resolveInvoiceRate(
      client,
      companyId,
      ccy,
      d.exchangeRateToUsd ?? (wasConverted && ccy === prevCcy ? Number(inv.exchange_rate_to_usd) : undefined),
      nextConvertFlag,
    );
    const usdRate = usdConverted ? exchangeRateToUsd : 0;

    let subtotal = 0;
    const linesForCogs: Array<{ quantityMeters: number; unitCostPerMeter: number | null }> = [];
    for (let i = 0; i < existingLinesRes.rows.length; i++) {
      const ex = existingLinesRes.rows[i];
      const qty = Number(ex.quantity);
      if (incomingLines) {
        const incoming = incomingLines[i];
        const unitPrice = round2(Number(incoming.unitPrice));
        const lineDiscount = round2(Number(incoming.lineDiscount ?? 0));
        const lineTax = round2(Number(incoming.lineTax ?? 0));
        const lineTotal = round2(qty * unitPrice - lineDiscount + lineTax);
        subtotal = round2(subtotal + lineTotal);

        await client.query(
          `UPDATE sales_invoice_lines
              SET unit_price=$3, line_discount=$4, line_tax=$5, line_total=$6,
                  unit_price_usd=$7, line_discount_usd=$8, line_tax_usd=$9, line_total_usd=$10
            WHERE id=$1 AND company_id=$2`,
          [
            ex.id,
            companyId,
            unitPrice,
            lineDiscount,
            lineTax,
            lineTotal,
            computeUsd(unitPrice, usdRate),
            computeUsd(lineDiscount, usdRate),
            computeUsd(lineTax, usdRate),
            computeUsd(lineTotal, usdRate),
          ],
        );
      } else {
        const existingTotRes = await client.query<{ line_total: string }>(
          `SELECT line_total::text FROM sales_invoice_lines WHERE id=$1 AND company_id=$2`,
          [ex.id, companyId],
        );
        subtotal = round2(subtotal + Number(existingTotRes.rows[0]?.line_total ?? 0));
      }

      const meta = parseSalesLineMetadata({ metadata: ex.metadata });
      const snapInv = meta.inventory as { qty_sold_m?: number } | undefined;
      const qtyFallback = ex.unit === 'kg' ? qty : quantityToMeters(qty, ex.unit === 'yard' ? 'yard' : 'meter');
      const qtyM = Number(snapInv?.qty_sold_m ?? qtyFallback);
      const ucUsd = ex.cost_unit_price_usd != null ? Number(ex.cost_unit_price_usd) : (ex.cost_unit_price != null ? Number(ex.cost_unit_price) : null);
      linesForCogs.push({ quantityMeters: qtyM, unitCostPerMeter: ucUsd });
    }

    const discountTotal = round2(Number(d.discountTotal ?? inv.discount_total ?? 0));
    const taxTotal = round2(Number(d.taxTotal ?? inv.tax_total ?? 0));
    const finalTotal = round2(Math.max(0, subtotal - discountTotal + taxTotal));
    if (finalTotal + EPS < currentPaid) {
      throw Object.assign(new Error('إجمالي الفاتورة بعد التعديل أقل من المبلغ المقبوض'), { code: 'VALIDATION' });
    }
    const pay = paymentStatuses(finalTotal, currentPaid);
    const nextDate = d.invoiceDate
      ? String(d.invoiceDate).slice(0, 10)
      : (inv.invoice_date instanceof Date ? inv.invoice_date.toISOString().slice(0, 10) : String(inv.invoice_date).slice(0, 10));
    const nextNotes = d.notes !== undefined ? (d.notes ?? null) : inv.notes;

    await client.query(
      `UPDATE sales_invoices
          SET invoice_date=$3::date, notes=$4, currency_code=$5, exchange_rate_to_usd=$6, usd_converted=$21,
              subtotal=$7, discount_total=$8, tax_total=$9, total_amount=$10,
              subtotal_usd=$11, discount_total_usd=$12, tax_total_usd=$13, total_amount_usd=$14,
              paid_amount=$15, remaining_amount=$16, payment_status=$17,
              paid_amount_usd=$18, remaining_amount_usd=$19,
              updated_by_user_id=$20, updated_at=now()
        WHERE id=$1 AND company_id=$2`,
      [
        invoiceId,
        companyId,
        nextDate,
        nextNotes,
        ccy,
        exchangeRateToUsd,
        subtotal,
        discountTotal,
        taxTotal,
        finalTotal,
        computeUsd(subtotal, usdRate),
        computeUsd(discountTotal, usdRate),
        computeUsd(taxTotal, usdRate),
        computeUsd(finalTotal, usdRate),
        currentPaid,
        pay.remaining,
        pay.paymentStatus,
        computeUsd(currentPaid, usdRate),
        computeUsd(pay.remaining, usdRate),
        userId,
        usdConverted,
      ],
    );

    await clearAndRepostSalesInvoiceGl(client, companyId, userId, invoiceId, invoiceNo);
    if (finalTotal > 0) {
      await postSalesInvoiceToGl(client, {
        companyId,
        salesInvoiceId: invoiceId,
        invoiceNo,
        invoiceDate: nextDate,
        customerId: String(inv.customer_id),
        totalAmountUsd: usdConverted ? computeUsd(finalTotal, usdRate) : finalTotal,
        currencyCode: ccy,
        ledgerCurrency: usdConverted ? undefined : ccy,
        userId,
        linesForCogs,
      });
    }

    await recordPartyAuditEvent(client, {
      companyId,
      userId,
      partyType: 'CUSTOMER',
      partyId: String(inv.customer_id),
      action: 'INVOICE_CONFIRMED_UPDATED',
      categoryGroup: 'FINANCIAL',
      entityType: 'sales_invoice',
      entityId: invoiceId,
      referenceType: 'SALE_INVOICE',
      referenceId: invoiceId,
      referenceNo: invoiceNo,
      status: 'CONFIRMED',
      amount: finalTotal,
      currencyCode: ccy,
      financialDelta: Math.round((finalTotal - prevSnapshot.totalAmount) * 100) / 100,
      description: `تعديل فاتورة قص مؤكدة رقم ${invoiceNo} (${prevSnapshot.totalAmount} ← ${finalTotal} ${ccy})`,
      before: prevSnapshot,
      after: { subtotal, discountTotal, taxTotal, totalAmount: finalTotal, currencyCode: ccy },
    });
    return;
  }

  await restoreConfirmedSalesStockForEdit(client, companyId, userId, invoiceId, invoiceNo);
  await clearAndRepostSalesInvoiceGl(client, companyId, userId, invoiceId, invoiceNo);

  await client.query(
    `UPDATE sales_invoices SET document_status='DRAFT', paid_amount=0, paid_amount_usd=0,
       remaining_amount=total_amount, remaining_amount_usd=total_amount_usd,
       payment_status='unpaid', updated_by_user_id=$3, updated_at=now()
     WHERE id=$1 AND company_id=$2`,
    [invoiceId, companyId, userId],
  );

  const safeUpdate = {
    ...(raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}),
    invoiceNo,
    customerId: String(inv.customer_id),
    paidAmount: 0,
  };
  await updateSalesInvoiceDraft(client, companyId, userId, invoiceId, safeUpdate, { skipAuditLog: true, skipVersionCheck: true });
  await confirmSalesInvoice(client, companyId, userId, invoiceId, { skipAuditLog: true });

  const refreshed = await client.query<{ total_amount: string; subtotal: string; discount_total: string; tax_total: string; currency_code: string; exchange_rate_to_usd: string; usd_converted: boolean }>(
    `SELECT total_amount, subtotal, discount_total, tax_total, currency_code, exchange_rate_to_usd, usd_converted FROM sales_invoices WHERE id=$1 AND company_id=$2`,
    [invoiceId, companyId],
  );
  const finalTotal = Number(refreshed.rows[0].total_amount);
  const finalRate = refreshed.rows[0].usd_converted === false ? 0 : Number(refreshed.rows[0].exchange_rate_to_usd);
  const pay = paymentStatuses(finalTotal, currentPaid);
  await client.query(
    `UPDATE sales_invoices SET paid_amount=$3, remaining_amount=$4, payment_status=$5,
       paid_amount_usd=$6, remaining_amount_usd=$7, updated_by_user_id=$8, updated_at=now()
     WHERE id=$1 AND company_id=$2`,
    [
      invoiceId,
      companyId,
      currentPaid,
      pay.remaining,
      pay.paymentStatus,
      computeUsd(currentPaid, finalRate),
      computeUsd(pay.remaining, finalRate),
      userId,
    ],
  );

  await recordPartyAuditEvent(client, {
    companyId,
    userId,
    partyType: 'CUSTOMER',
    partyId: String(inv.customer_id),
    action: 'INVOICE_CONFIRMED_UPDATED',
    categoryGroup: 'FINANCIAL',
    entityType: 'sales_invoice',
    entityId: invoiceId,
    referenceType: 'SALE_INVOICE',
    referenceId: invoiceId,
    referenceNo: invoiceNo,
    status: 'CONFIRMED',
    amount: finalTotal,
    currencyCode: refreshed.rows[0].currency_code,
    financialDelta: Math.round((finalTotal - prevSnapshot.totalAmount) * 100) / 100,
    description: `تعديل فاتورة مبيعات مؤكدة رقم ${invoiceNo} (${prevSnapshot.totalAmount} ← ${finalTotal} ${refreshed.rows[0].currency_code})`,
    before: prevSnapshot,
    after: {
      subtotal: Number(refreshed.rows[0].subtotal),
      discountTotal: Number(refreshed.rows[0].discount_total),
      taxTotal: Number(refreshed.rows[0].tax_total),
      totalAmount: finalTotal,
      currencyCode: refreshed.rows[0].currency_code,
    },
  });
}

/**
 * موازٍ تماماً لمنطق تأكيد سطر توب (الحلقة داخل confirmSalesInvoice) لكن على
 * دفعة خيط بالوزن (yarn_lots.weight_kg) بدل طول توب (fabric_rolls.length_m).
 * صفر تعديل على منطق التوب — دالة مستقلة بالكامل.
 */
async function confirmYarnSalesLine(
  client: PoolClient,
  companyId: string,
  invoiceId: string,
  invoiceNo: string,
  userId: string | null,
  ln: { id: string; quantity: unknown; yarn_lot_id: unknown; metadata: unknown },
  ccy: string,
  exchangeRateToUsd: number,
): Promise<{ quantityKg: number; unitCostPerKg: number | null } | null> {
  const qtyKg = Number(ln.quantity);
  const yarnLotId = (ln.yarn_lot_id as string | null) ?? null;

  if (!yarnLotId) {
    if (qtyKg > EPS) {
      throw Object.assign(
        new Error('سطر الفاتورة غير مربوط بدفعة خيط في المخزون — لا يمكن تأكيد البيع'),
        { code: 'VALIDATION' },
      );
    }
    return null;
  }

  const lotRow = await client.query<{
    id: string;
    weight_kg: string;
    status: string;
    unit_cost: string | null;
    currency_code: string | null;
  }>(
    `SELECT id, weight_kg, status, unit_cost, currency_code FROM yarn_lots WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [yarnLotId, companyId],
  );
  if (!lotRow.rows.length) throw Object.assign(new Error('دفعة الخيط غير موجودة'), { code: 'NOT_FOUND' });
  const lot = lotRow.rows[0];
  if (lot.status !== 'AVAILABLE' && lot.status !== 'RESERVED') {
    throw Object.assign(new Error(`دفعة الخيط ${yarnLotId} غير متاحة للبيع`), { code: 'INVALID_STOCK' });
  }

  const weight = Number(lot.weight_kg);
  if (qtyKg > weight + EPS) {
    throw Object.assign(new Error('الكمية المباعة أكبر من رصيد الوزن على دفعة الخيط'), { code: 'INVALID_STOCK' });
  }

  const uc = lot.unit_cost != null ? Number(lot.unit_cost) : null;
  const costSnapshot = await buildSalesLineCostSnapshot(
    client,
    companyId,
    qtyKg,
    uc,
    lot.currency_code,
    ccy,
    exchangeRateToUsd,
  );

  const soldQty = Math.min(qtyKg, weight);
  const newWeight = round3(weight - soldQty);
  const fullSale = soldQty >= weight - EPS || newWeight <= EPS;

  const meta: Record<string, unknown> = parseSalesLineMetadata(ln);
  meta.inventory = {
    yarn_lot_id: yarnLotId,
    prev_weight_kg: weight,
    qty_sold_kg: soldQty,
    final_weight_kg: fullSale ? 0 : newWeight,
    final_status: fullSale ? 'SOLD' : 'AVAILABLE',
  };

  if (fullSale) {
    await client.query(
      `UPDATE yarn_lots SET weight_kg=0, status='SOLD', updated_at=now() WHERE id=$1 AND company_id=$2`,
      [yarnLotId, companyId],
    );
  } else {
    await client.query(
      `UPDATE yarn_lots SET weight_kg=$3, status='AVAILABLE', updated_at=now() WHERE id=$1 AND company_id=$2`,
      [yarnLotId, companyId, newWeight],
    );
  }

  await client.query(
    `INSERT INTO yarn_lot_movements
       (company_id, yarn_lot_id, movement_type, weight_delta_kg, reference_type, reference_id, notes, created_by_user_id)
     VALUES ($1,$2,'SALE',$3,'SALES_INVOICE',$4,$5,$6)`,
    [companyId, yarnLotId, -soldQty, invoiceId, `بيع${fullSale ? '' : ' جزئي'} — ${invoiceNo}`, userId],
  );

  await client.query(
    `UPDATE sales_invoice_lines SET
       metadata=$3::jsonb,
       cost_unit_price=$4,
       cost_total=$5,
       cost_currency_code=$6,
       cost_exchange_rate_to_usd=$7,
       cost_unit_price_usd=$8,
       cost_total_usd=$9,
       cost_source=$10,
       cost_snapshot_at=now(),
       cost_missing=$11
     WHERE id=$1 AND company_id=$2`,
    [
      ln.id,
      companyId,
      JSON.stringify(meta),
      costSnapshot.costUnitPrice,
      costSnapshot.costTotal,
      costSnapshot.costCurrencyCode,
      costSnapshot.costExchangeRateToUsd,
      costSnapshot.costUnitPriceUsd,
      costSnapshot.costTotalUsd,
      costSnapshot.costMissing ? 'MISSING' : 'YARN_LOT_AT_CONFIRMATION',
      costSnapshot.costMissing,
    ],
  );

  return { quantityKg: qtyKg, unitCostPerKg: costSnapshot.costUnitPriceUsd ?? uc };
}

export async function deleteSalesInvoiceDraft(client: PoolClient, companyId: string, invoiceId: string, userId: string | null = null): Promise<void> {
  const cur = await client.query<{ document_status: string; invoice_no: string; customer_id: string; total_amount: string; subtotal: string; discount_total: string; tax_total: string; currency_code: string }>(
    `SELECT document_status, invoice_no, customer_id, total_amount, subtotal, discount_total, tax_total, currency_code FROM sales_invoices WHERE id=$1 AND company_id=$2`,
    [invoiceId, companyId],
  );
  if (!cur.rows.length) throw Object.assign(new Error('الفاتورة غير موجودة'), { code: 'NOT_FOUND' });
  if (cur.rows[0].document_status !== 'DRAFT') {
    throw Object.assign(new Error('لا يمكن حذف فاتورة مؤكدة. استخدم الإلغاء.'), { code: 'INVALID_STATE' });
  }
  const unpricedRes = await client.query<{ all_zero: boolean }>(
    `SELECT NOT EXISTS (SELECT 1 FROM sales_invoice_lines WHERE invoice_id=$1 AND company_id=$2 AND unit_price > 0) AS all_zero`,
    [invoiceId, companyId],
  );
  const isPendingPricing =
    Number(cur.rows[0].total_amount) === 0 &&
    Number(cur.rows[0].subtotal) === 0 &&
    Number(cur.rows[0].discount_total) === 0 &&
    Number(cur.rows[0].tax_total) === 0 &&
    Boolean(unpricedRes.rows[0]?.all_zero);
  await releaseAllDraftSalesInvoiceRollReservations(client, companyId, userId, invoiceId);
  await onSalesInvoiceDraftDeletedForReservation(client, companyId, invoiceId);
  await client.query(`DELETE FROM sales_invoices WHERE id=$1 AND company_id=$2`, [invoiceId, companyId]);
  await recordPartyAuditEvent(client, {
    companyId,
    userId,
    partyType: 'CUSTOMER',
    partyId: cur.rows[0].customer_id,
    action: 'INVOICE_DRAFT_DELETED',
    categoryGroup: 'FINANCIAL',
    entityType: 'sales_invoice',
    entityId: invoiceId,
    referenceType: 'SALE_INVOICE',
    referenceId: invoiceId,
    referenceNo: cur.rows[0].invoice_no,
    status: 'DELETED',
    amount: isPendingPricing ? null : Number(cur.rows[0].total_amount),
    currencyCode: cur.rows[0].currency_code,
    financialDelta: 0,
    description: `حذف مسودة فاتورة مبيعات رقم ${cur.rows[0].invoice_no}${isPendingPricing ? ' — كانت بانتظار التسعير' : ''}`,
    before: { documentStatus: 'DRAFT', invoiceNo: cur.rows[0].invoice_no, totalAmount: isPendingPricing ? null : Number(cur.rows[0].total_amount), currencyCode: cur.rows[0].currency_code },
    after: { documentStatus: 'DELETED' },
    extra: { amountKind: isPendingPricing ? 'PENDING_PRICING' : 'PRICED' },
  });
}

/**
 * إلغاء مسودة فاتورة بيع (بدل حذفها): تُحفظ كمستند ملغى VOIDED بكامل سطورها وباركوداتها وكمياتها ورقمها الأصلي،
 * وتُحرَّر أقفال الأتواب فقط. لا تدخل في المبيعات أو الذمم أو الحجوزات الفعالة (لم تُرحَّل أصلاً).
 * keepReservationLink: عند إلغاء الحجز نفسه تبقى الفاتورة مرتبطة به تاريخياً.
 */
export async function cancelSalesInvoiceDraft(
  client: PoolClient, companyId: string, userId: string | null, invoiceId: string, reason: string,
  opts: { keepReservationLink?: boolean } = {},
): Promise<{ invoiceNo: string }> {
  await lockInvoiceReservation(client, companyId, invoiceId);
  const cur = await client.query<{ document_status: string; invoice_no: string; customer_id: string; total_amount: string; subtotal: string; discount_total: string; tax_total: string; currency_code: string }>(
    `SELECT document_status, invoice_no, customer_id, total_amount, subtotal, discount_total, tax_total, currency_code FROM sales_invoices WHERE id=$1 AND company_id=$2 FOR UPDATE`, [invoiceId, companyId]);
  if (!cur.rows.length) throw Object.assign(new Error('الفاتورة غير موجودة'), { code: 'NOT_FOUND' });
  if (cur.rows[0].document_status !== 'DRAFT') {
    throw Object.assign(new Error('لا يمكن إلغاء فاتورة مؤكدة من هنا. استخدم إلغاء الفاتورة المؤكدة.'), { code: 'INVALID_STATE' });
  }
  const unpricedRes = await client.query<{ all_zero: boolean }>(
    `SELECT NOT EXISTS (SELECT 1 FROM sales_invoice_lines WHERE invoice_id=$1 AND company_id=$2 AND unit_price > 0) AS all_zero`,
    [invoiceId, companyId],
  );
  const isPendingPricing =
    Number(cur.rows[0].total_amount) === 0 &&
    Number(cur.rows[0].subtotal) === 0 &&
    Number(cur.rows[0].discount_total) === 0 &&
    Number(cur.rows[0].tax_total) === 0 &&
    Boolean(unpricedRes.rows[0]?.all_zero);
  await releaseAllDraftSalesInvoiceRollReservations(client, companyId, userId, invoiceId);
  if (!opts.keepReservationLink) await onSalesInvoiceDraftDeletedForReservation(client, companyId, invoiceId);
  await client.query(
    `UPDATE sales_invoices SET document_status='VOIDED', voided_at=now(), void_reason=$3, voided_by_user_id=$4, goods_delivered_at=NULL, updated_by_user_id=$4, updated_at=now()
      WHERE id=$1 AND company_id=$2`, [invoiceId, companyId, reason.trim() || 'إلغاء مسودة', userId]);
  await recordPartyAuditEvent(client, {
    companyId,
    userId,
    partyType: 'CUSTOMER',
    partyId: cur.rows[0].customer_id,
    action: 'INVOICE_VOIDED',
    categoryGroup: 'FINANCIAL',
    entityType: 'sales_invoice',
    entityId: invoiceId,
    referenceType: 'SALE_INVOICE',
    referenceId: invoiceId,
    referenceNo: cur.rows[0].invoice_no,
    status: 'VOIDED',
    amount: isPendingPricing ? null : Number(cur.rows[0].total_amount),
    currencyCode: cur.rows[0].currency_code,
    financialDelta: 0,
    reason: reason.trim() || 'إلغاء مسودة',
    description: `إلغاء مسودة فاتورة مبيعات رقم ${cur.rows[0].invoice_no}${isPendingPricing ? ' — كانت بانتظار التسعير' : ''}`,
    before: { documentStatus: 'DRAFT', totalAmount: isPendingPricing ? null : Number(cur.rows[0].total_amount), currencyCode: cur.rows[0].currency_code },
    after: { documentStatus: 'VOIDED' },
    extra: { amountKind: isPendingPricing ? 'PENDING_PRICING' : 'PRICED' },
    eventKey: `SI_VD:${invoiceId}`,
  });
  return { invoiceNo: cur.rows[0].invoice_no };
}

export async function confirmSalesInvoice(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  invoiceId: string,
  opts: { cashboxId?: string | null; partyNameForVoucher?: string | null; skipAuditLog?: boolean } = {},
): Promise<void> {
  await lockInvoiceReservation(client, companyId, invoiceId);
  const invRow = await client.query(
    `SELECT * FROM sales_invoices WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [invoiceId, companyId],
  );
  if (!invRow.rows.length) throw Object.assign(new Error('الفاتورة غير موجودة'), { code: 'NOT_FOUND' });
  const inv = invRow.rows[0];
  if (inv.document_status === 'VOIDED') {
    throw Object.assign(new Error('الفاتورة أُلغيت من مستخدم آخر ولا يمكن اعتمادها'), { code: 'INVALID_STATE' });
  }
  if (inv.document_status !== 'DRAFT') {
    throw Object.assign(new Error('الفاتورة مؤكدة مسبقاً (اعتمدها مستخدم آخر)'), { code: 'INVALID_STATE' });
  }

  await assertInvoiceOrderRemaining(client,companyId,invoiceId);

  const ccy = String(inv.currency_code || 'USD');
  const usdConverted = inv.usd_converted !== false;
  const rate = Number(inv.exchange_rate_to_usd) > 0 ? Number(inv.exchange_rate_to_usd) : (ccy.trim().toUpperCase() === 'USD' ? 1 : NaN);
  /** معدّل الحساب بالدولار: 0 = فاتورة بلا معادل دولار. */
  const exchangeRateToUsd = !usdConverted ? 0 : ccy.trim().toUpperCase() === 'USD' ? 1 : rate;
  if (usdConverted && (!Number.isFinite(exchangeRateToUsd) || exchangeRateToUsd <= 0)) {
    throw Object.assign(new Error('لا يمكن تأكيد الفاتورة بدون سعر صرف'), { code: 'VALIDATION' });
  }

  const lines = await client.query(
    `SELECT * FROM sales_invoice_lines WHERE invoice_id=$1 AND company_id=$2 ORDER BY line_no`,
    [invoiceId, companyId],
  );

  assertSalesInvoiceLinesHaveMeterPrice(lines.rows);

  const linesForCogs: (
    | { quantityMeters: number; unitCostPerMeter: number | null }
    | { quantityKg: number; unitCostPerKg: number | null }
  )[] = [];

  for (const ln of lines.rows) {
    // بيع "قماش بالكيلو" (commodity_type='FABRIC') يستخدم نفس مسار بيع الثوب
    // بالمتر أدناه حرفياً — الفرق الوحيد: الوزن (kg) هو أساس التسعير، لا الطول،
    // والنطاق الحالي هو بيع الثوب كاملاً فقط (لا تقسيم جزء من الوزن). التكلفة
    // (COGS) تبقى محسوبة من أساس الثوب الحقيقي (لكل متر) بصرف النظر عن وحدة
    // البيع — الثوب نفسه لم يتغيّر أساس تكلفته لمجرد بيعه بالكيلو.
    const isFabricKg = ln.unit === 'kg' && ln.commodity_type === 'FABRIC';
    if (ln.unit === 'kg' && !isFabricKg) {
      const cogsEntry = await confirmYarnSalesLine(
        client,
        companyId,
        invoiceId,
        String(inv.invoice_no),
        userId,
        ln,
        ccy,
        exchangeRateToUsd,
      );
      if (cogsEntry) linesForCogs.push({ quantityKg: cogsEntry.quantityKg, unitCostPerKg: cogsEntry.unitCostPerKg });
      continue;
    }

    // سِنتينل مؤقت لحين معرفة طول الثوب الفعلي أدناه — يضمن عدم تخطّي سطر
    // "قماش بالكيلو" خطأً باعتباره كمية صفرية قبل ربطه بثوب حقيقي.
    let qtyM = isFabricKg ? Number.POSITIVE_INFINITY : quantityToMeters(Number(ln.quantity), ln.unit as 'meter' | 'yard');

    if (isStatementImportLineMetadata(ln.metadata)) {
      const meta = parseSalesLineMetadata(ln);
      meta.inventory = { skipped: true, reason: 'STATEMENT_IMPORT' };
      await client.query(
        `UPDATE sales_invoice_lines SET
           metadata=$3::jsonb,
           cost_missing=true,
           cost_source='MISSING'
         WHERE id=$1 AND company_id=$2`,
        [ln.id, companyId, JSON.stringify(meta)],
      );
      continue;
    }

    // تسعير مؤجَّل لقص توب (TASK 009): متر هذا السطر خُصم أصلاً من التوب الأصلي عند حفظ القص (حركة CUT).
    // فلا خصم ثانٍ هنا؛ نحسب التكلفة من التوب الأصلي فقط (للقيد COGS) ونسجّل أن المخزون مُتجاوَز.
    // المفتاح rollCutPrededucted لا يضعه غير مسار تسعير القص — باقي الفواتير لا تتأثر إطلاقاً.
    const preCut = parseSalesLineMetadata(ln).rollCutPrededucted as { cutId?: string; originalRollId?: string } | undefined;
    if (preCut?.originalRollId && isFabricKg) qtyM = Number(ln.quantity); // قص توب بالكيلو: الكمية بالكيلو خُصمت عند القص
    if (preCut?.originalRollId && Number.isFinite(qtyM)) {
      const orig = await client.query<{ unit_cost: string | null; currency_code: string | null }>(
        `SELECT unit_cost, currency_code FROM fabric_rolls WHERE id=$1 AND company_id=$2 FOR UPDATE`,
        [preCut.originalRollId, companyId],
      );
      const ucPre = orig.rows[0]?.unit_cost != null && !(await isProductionCostPending(client, companyId, preCut.originalRollId))
        ? Number(orig.rows[0].unit_cost) : null;
      const snapPre = await buildSalesLineCostSnapshot(
        client,
        companyId,
        qtyM,
        ucPre,
        orig.rows[0]?.currency_code ?? null,
        ccy,
        exchangeRateToUsd,
      );
      linesForCogs.push({ quantityMeters: qtyM, unitCostPerMeter: snapPre.costUnitPriceUsd ?? ucPre });
      const metaPre = parseSalesLineMetadata(ln);
      metaPre.inventory = { skipped: true, reason: 'ROLL_CUT_PREDEDUCTED', cut_id: preCut.cutId ?? null, qty_sold_m: qtyM };
      await client.query(
        `UPDATE sales_invoice_lines SET
           metadata=$3::jsonb,
           cost_unit_price=$4, cost_total=$5, cost_currency_code=$6, cost_exchange_rate_to_usd=$7,
           cost_unit_price_usd=$8, cost_total_usd=$9, cost_source=$10, cost_snapshot_at=now(), cost_missing=$11
         WHERE id=$1 AND company_id=$2`,
        [
          ln.id,
          companyId,
          JSON.stringify(metaPre),
          snapPre.costUnitPrice,
          snapPre.costTotal,
          snapPre.costCurrencyCode,
          snapPre.costExchangeRateToUsd,
          snapPre.costUnitPriceUsd,
          snapPre.costTotalUsd,
          snapPre.costSource,
          snapPre.costMissing,
        ],
      );
      continue;
    }

    let rollId = await resolveFabricRollIdForSalesLine(client, companyId, ln);
    if (!rollId) {
      if (qtyM > EPS) {
        throw Object.assign(
          new Error('سطر الفاتورة غير مربوط بثوب في المخزون — لا يمكن تأكيد البيع'),
          { code: 'VALIDATION' },
        );
      }
      continue;
    }

    if (!ln.fabric_roll_id) {
      await client.query(
        `UPDATE sales_invoice_lines SET fabric_roll_id=$3 WHERE id=$1 AND company_id=$2`,
        [ln.id, companyId, rollId],
      );
    }

    const rollRow = await client.query<{
      id: string;
      length_m: string;
      status: string;
      unit_cost: string | null;
      currency_code: string | null;
      entry_basis: string | null;
      actual_weight_kg: string | null;
      calculated_weight_kg: string | null;
    }>(`SELECT id, length_m, status, unit_cost, currency_code, entry_basis, actual_weight_kg, calculated_weight_kg FROM fabric_rolls WHERE id=$1 AND company_id=$2 FOR UPDATE`, [
      rollId,
      companyId,
    ]);
    if (!rollRow.rows.length) {
      throw Object.assign(new Error('الثوب غير موجود'), { code: 'NOT_FOUND' });
    }
    const roll = rollRow.rows[0];
    await assertSaleUnitMatchesItem(client, companyId, rollId, ln.unit);
    await assertNoQualityHold(client, companyId, rollId);
    if (roll.status !== 'AVAILABLE' && roll.status !== 'RESERVED') {
      throw Object.assign(new Error(`الثوب ${rollId} غير متاح للبيع`), { code: 'INVALID_STOCK' });
    }
    if (roll.status === 'RESERVED' || await getRollReservation(client,companyId,rollId)) {
      await assertReservationForInvoice(client,companyId,rollId,invoiceId,ln.customer_order_line_id);
    }
    await consumeRollReservation(client,companyId,userId,rollId);

    const len = Number(roll.length_m);
    if (isFabricKg && roll.entry_basis === 'WEIGHT') {
      // توب مُدخل بالكيلو: كميته بالكيلو أصلاً، فيُباع جزئياً بالكيلو (القص/البيع الجزئي) ويُخصم المباع من رصيده.
      qtyM = Number(ln.quantity);
      if (!(qtyM > EPS)) throw Object.assign(new Error('كمية الكيلو يجب أن تكون أكبر من صفر'), { code: 'VALIDATION' });
      if (qtyM > len + EPS) throw Object.assign(new Error('الكمية المباعة أكبر من رصيد الكيلو على الثوب'), { code: 'INVALID_STOCK' });
    } else if (isFabricKg) {
      // توب مُدخل بالطول لخامة بالكيلو: يُباع كاملاً بوزنه الصافي الفعلي (الكمية = الوزن للتسعير)،
      // ويُخصم طوله كاملاً. الوزن المسجّل (إن وُجد) يجب أن يطابق الكمية، وإلا يُسجَّل الوزن المُدخل فعلياً.
      const kgQty = Number(ln.quantity);
      if (!(kgQty > EPS)) throw Object.assign(new Error('الوزن الصافي مطلوب لبيع هذا التوب بالكيلو'), { code: 'VALIDATION' });
      const recorded = Number(roll.actual_weight_kg) || 0;
      if (recorded > EPS && Math.abs(kgQty - recorded) > Math.max(0.05, recorded * 0.01)) {
        throw Object.assign(new Error(`التوب يُباع كاملاً بالكيلو: الكمية ${kgQty} لا تطابق وزنه المسجّل ${recorded} كغ`), { code: 'VALIDATION' });
      }
      if (!(recorded > EPS)) {
        await client.query(`UPDATE fabric_rolls SET actual_weight_kg=$3 WHERE id=$1 AND company_id=$2`, [rollId, companyId, kgQty]);
      }
      qtyM = len;
    } else if (qtyM > len + EPS) {
      throw Object.assign(new Error('الكمية المباعة أكبر من رصيد المتر على الثوب'), { code: 'INVALID_STOCK' });
    }

    // رول من إنتاج لم تُعتمد تكلفته: يُباع «بلا تكلفة بعد»، وتصله التكلفة عند اعتمادها (lateManufacturingCostService)
    const uc = roll.unit_cost != null && !(await isProductionCostPending(client, companyId, rollId)) ? Number(roll.unit_cost) : null;
    let costSnapshot = await buildSalesLineCostSnapshot(
      client,
      companyId,
      qtyM,
      uc,
      roll.currency_code,
      ccy,
      exchangeRateToUsd,
    );
    linesForCogs.push({ quantityMeters: qtyM, unitCostPerMeter: costSnapshot.costUnitPriceUsd ?? uc });
    // سطر بالكيلو من توب طول: تكلفة الوحدة المحفوظة = تكلفة الكيلو (إجمالي التكلفة ÷ الكيلوغرامات) لا تكلفة المتر
    if (isFabricKg && roll.entry_basis !== 'WEIGHT' && costSnapshot.costTotal != null && Number(ln.quantity) > EPS) {
      const kgQ = Number(ln.quantity);
      costSnapshot = {
        ...costSnapshot,
        costUnitPrice: round4(costSnapshot.costTotal / kgQ),
        costUnitPriceUsd: costSnapshot.costTotalUsd != null ? computeUsd4(costSnapshot.costTotalUsd, kgQ) : costSnapshot.costUnitPriceUsd,
      };
    }

    const soldQty = Math.min(qtyM, len);
    const newLen = round2(len - soldQty);
    const fullSale = soldQty >= len - EPS || newLen <= EPS;
    const preSaleStatus = roll.status === 'RESERVED' ? 'AVAILABLE' : roll.status;
    const prevActW = roll.actual_weight_kg != null ? Number(roll.actual_weight_kg) : null;
    const prevCalcW = roll.calculated_weight_kg != null ? Number(roll.calculated_weight_kg) : null;
    const saleRatio = len > EPS ? Math.min(1, soldQty / len) : 0;
    const soldActW = prevActW != null && prevActW > EPS ? Math.round((fullSale ? prevActW : prevActW * saleRatio) * 1000) / 1000 : null;
    const soldCalcW = prevCalcW != null && prevCalcW > EPS ? Math.round((fullSale ? prevCalcW : prevCalcW * saleRatio) * 1000) / 1000 : null;
    const soldWeightKg = soldActW ?? soldCalcW ?? (isFabricKg ? Number(ln.quantity) : null);

    let meta: Record<string, unknown> = parseSalesLineMetadata(ln);
    meta.inventory = {
      fabric_roll_id: rollId,
      prev_length_m: len,
      prev_actual_weight_kg: prevActW,
      prev_calculated_weight_kg: prevCalcW,
      prev_status: preSaleStatus,
      qty_sold_m: soldQty,
      sold_weight_kg: soldWeightKg,
      final_length_m: fullSale ? 0 : newLen,
      final_status: fullSale ? 'SOLD' : 'AVAILABLE',
    };

    if (fullSale) {
      await client.query(
        `UPDATE fabric_rolls
            SET length_m=0,
                actual_weight_kg=CASE WHEN actual_weight_kg IS NOT NULL THEN 0 ELSE NULL END,
                calculated_weight_kg=CASE WHEN calculated_weight_kg IS NOT NULL THEN 0 ELSE NULL END,
                status='SOLD', updated_at=now()
          WHERE id=$1 AND company_id=$2`,
        [rollId, companyId],
      );
      await client.query(
        `INSERT INTO inventory_movements (
           company_id, roll_id, movement_type, old_status, new_status,
           length_delta_m, weight_delta_kg, reference_type, reference_id, reference_no, notes, created_by_user_id
         ) VALUES ($1,$2,'SALE',$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          companyId,
          rollId,
          roll.status,
          'SOLD',
          -len,
          soldWeightKg != null ? -soldWeightKg : null,
          'SALES_INVOICE',
          invoiceId,
          inv.invoice_no,
          `بيع — ${inv.invoice_no}`,
          userId,
        ],
      );
    } else {
      const nextActW = prevActW != null && soldActW != null ? Math.max(0, Math.round((prevActW - soldActW) * 1000) / 1000) : prevActW;
      const nextCalcW = prevCalcW != null && soldCalcW != null ? Math.max(0, Math.round((prevCalcW - soldCalcW) * 1000) / 1000) : prevCalcW;
      await client.query(
        `UPDATE fabric_rolls
            SET length_m=$3, actual_weight_kg=$4, calculated_weight_kg=$5, status='AVAILABLE', updated_at=now()
          WHERE id=$1 AND company_id=$2`,
        [rollId, companyId, newLen, nextActW, nextCalcW],
      );
      await client.query(
        `INSERT INTO inventory_movements (
           company_id, roll_id, movement_type, old_status, new_status,
           length_delta_m, weight_delta_kg, reference_type, reference_id, reference_no, notes, created_by_user_id
         ) VALUES ($1,$2,'SALE',$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
        [
          companyId,
          rollId,
          roll.status,
          'AVAILABLE',
          -soldQty,
          soldWeightKg != null ? -soldWeightKg : null,
          'SALES_INVOICE',
          invoiceId,
          inv.invoice_no,
          `بيع جزئي — ${inv.invoice_no}`,
          userId,
        ],
      );
    }

    await client.query(
      `UPDATE sales_invoice_lines SET
         metadata=$3::jsonb,
         cost_unit_price=$4,
         cost_total=$5,
         cost_currency_code=$6,
         cost_exchange_rate_to_usd=$7,
         cost_unit_price_usd=$8,
         cost_total_usd=$9,
         cost_source=$10,
         cost_snapshot_at=now(),
         cost_missing=$11
       WHERE id=$1 AND company_id=$2`,
      [
        ln.id,
        companyId,
        JSON.stringify(meta),
        costSnapshot.costUnitPrice,
        costSnapshot.costTotal,
        costSnapshot.costCurrencyCode,
        costSnapshot.costExchangeRateToUsd,
        costSnapshot.costUnitPriceUsd,
        costSnapshot.costTotalUsd,
        costSnapshot.costSource,
        costSnapshot.costMissing,
      ],
    );
  }

  const totalAmt = Number(inv.total_amount);
  const paidAmt = Number(inv.paid_amount);
  const entryDate = inv.invoice_date instanceof Date ? inv.invoice_date.toISOString().slice(0, 10) : String(inv.invoice_date).slice(0, 10);
  const totalUsd = Number(inv.total_amount_usd ?? 0) || computeUsd(totalAmt, exchangeRateToUsd);
  const paidUsd = Number(inv.paid_amount_usd ?? 0) || computeUsd(paidAmt, exchangeRateToUsd);

  if (paidAmt > EPS) await lockInvoicePayment(client, companyId, 'CUSTOMER', String(inv.customer_id), opts.cashboxId);
  if (totalAmt > 0) {
    await postSalesInvoiceToGl(client, {
      companyId,
      salesInvoiceId: invoiceId,
      invoiceNo: String(inv.invoice_no),
      invoiceDate: entryDate,
      customerId: String(inv.customer_id),
      totalAmountUsd: usdConverted ? totalUsd : totalAmt,
      currencyCode: ccy,
      ledgerCurrency: usdConverted ? undefined : ccy.trim().toUpperCase(),
      userId,
      linesForCogs,
    });
  }

  let voucherIdOut: string | null = null;
  if (paidAmt > EPS) {
    const cashboxId = opts.cashboxId ?? null;
    if (!cashboxId) {
      throw Object.assign(new Error('دفعة تتطلب اختيار صندوق'), { code: 'VALIDATION' });
    }
    const cust = await assertCustomer(client, companyId, String(inv.customer_id));
    const partyName = opts.partyNameForVoucher?.trim() || cust.name;
    const vd = await insertDraftVoucher(client, {
      companyId,
      userId,
      voucherType: 'RECEIPT',
      voucherDate: entryDate,
      cashboxId,
      partyType: 'CUSTOMER',
      partyId: String(inv.customer_id),
      partyName,
      amount: paidAmt,
      currencyCode: ccy,
      exchangeRateToUsd: usdConverted ? exchangeRateToUsd : 1,
      amountUsd: paidUsd,
      usdConverted,
      description: `قبض — فاتورة مبيعات ${inv.invoice_no}`,
      notes: `مرتبطة بفاتورة ${invoiceId}`,
      referenceDocumentType: 'SALE_INVOICE',
      referenceDocumentNo: String(inv.invoice_no),
    });

    await applyVoucherConfirmation(client, {
      companyId,
      voucherId: vd.id,
      voucherNo: vd.voucherNo,
      voucherDate: entryDate,
      voucherType: 'RECEIPT',
      amount: paidAmt,
      currencyCode: ccy,
      exchangeRateToUsd: usdConverted ? exchangeRateToUsd : 1,
      amountUsd: paidUsd,
      usdConverted,
      cashboxId,
      partyType: 'CUSTOMER',
      partyId: String(inv.customer_id),
      partyName,
      description: `قبض — فاتورة مبيعات ${inv.invoice_no}`,
      userId,
    });

    await client.query(
      `UPDATE vouchers SET status='CONFIRMED', confirmed_at=now(), updated_at=now() WHERE id=$1 AND company_id=$2`,
      [vd.id, companyId],
    );
    voucherIdOut = vd.id;
  }

  const pay = paymentStatuses(totalAmt, paidAmt);
  const remainingUsd = computeUsd(pay.remaining, exchangeRateToUsd);
  await client.query(
    `UPDATE sales_invoices SET
       document_status='CONFIRMED',
       sales_rep_id = (SELECT c.sales_rep_id FROM customers c WHERE c.id = sales_invoices.customer_id AND c.company_id = sales_invoices.company_id),
       confirmed_at=now(),
       remaining_amount=$3,
       payment_status=$4,
       remaining_amount_usd=$7,
       total_amount_usd=COALESCE(NULLIF(total_amount_usd, 0), $8),
       paid_amount_usd=COALESCE(NULLIF(paid_amount_usd, 0), $9),
       payment_voucher_id=COALESCE($5, payment_voucher_id),
       updated_by_user_id=$6,
       updated_at=now()
     WHERE id=$1 AND company_id=$2`,
    [invoiceId, companyId, pay.remaining, pay.paymentStatus, voucherIdOut, userId, remainingUsd, totalUsd, paidUsd],
  );
  // الفاتورة وسندها صارا مثبّتين: «قبل السند» يشمل الفاتورة نفسها
  if (voucherIdOut) await saveVoucherBalanceSnapshot(client, companyId, voucherIdOut);

  // لقطة التكلفة الإدارية السرّية (للمالك فقط): خارج المحاسبة والمخزون، ولا يُعطَّل البيع إن فشلت.
  try {
    await client.query('SAVEPOINT admin_cost_snapshot');
    await snapshotAdminCostForInvoice(client, companyId, invoiceId);
    await client.query('RELEASE SAVEPOINT admin_cost_snapshot');
  } catch (e) {
    await client.query('ROLLBACK TO SAVEPOINT admin_cost_snapshot');
    console.error('[admin-cost] تعذّر حفظ لقطة التكلفة الإدارية', (e as Error).message);
  }

  await syncCustomerOrderFulfillmentForInvoice(client, companyId, invoiceId, userId);
  await onSalesInvoiceConfirmedForReservation(client, companyId, userId, invoiceId);
  if (!opts.skipAuditLog) {
    await recordPartyAuditEvent(client, {
      companyId,
      userId,
      approvedByUserId: userId,
      partyType: 'CUSTOMER',
      partyId: String(inv.customer_id),
      action: 'INVOICE_CONFIRMED',
      categoryGroup: 'FINANCIAL',
      entityType: 'sales_invoice',
      entityId: invoiceId,
      referenceType: 'SALE_INVOICE',
      referenceId: invoiceId,
      referenceNo: String(inv.invoice_no),
      status: 'CONFIRMED',
      amount: totalAmt,
      currencyCode: ccy,
      financialDelta: totalAmt,
      description: `اعتماد فاتورة مبيعات رقم ${inv.invoice_no} بقيمة ${totalAmt} ${ccy}`,
      before: { documentStatus: 'DRAFT' },
      after: { documentStatus: 'CONFIRMED', totalAmount: totalAmt, paidAmount: paidAmt, currencyCode: ccy },
      eventKey: `SI_CF:${invoiceId}`,
    });
  }
}

type VoucherReceiptRef = {
  voucherType: string;
  amount: number;
  referenceDocumentType: string | null;
  referenceDocumentNo: string | null;
  partyType: string | null;
  partyId: string | null;
  /** سياسة العملات (بشير) — عملة وسعر صرف السند نفسه، لتحويل مبلغه لعملة
   * الفاتورة قبل أي مقارنة بالمتبقي (لا مقارنة رقمية مباشرة بين عملتين). */
  currencyCode?: string;
  exchangeRateToUsd?: number;
  /** false = سند بلا سعر صرف: يجب أن تطابق عملته عملة الفاتورة. */
  usdConverted?: boolean;
};

export async function validateSaleInvoiceReceiptVoucher(
  client: PoolClient,
  companyId: string,
  voucher: VoucherReceiptRef,
): Promise<void> {
  if (voucher.voucherType !== 'RECEIPT') return;
  const refType = String(voucher.referenceDocumentType ?? '').trim();
  const refNo = String(voucher.referenceDocumentNo ?? '').trim();
  if (refType !== 'SALE_INVOICE' || !refNo) return;

  const inv = await client.query<{
    document_status: string;
    remaining_amount: string;
    payment_status: string;
    customer_id: string;
    currency_code: string;
    exchange_rate_to_usd: string;
    usd_converted: boolean;
  }>(
    `SELECT document_status, remaining_amount, payment_status, customer_id, currency_code, exchange_rate_to_usd, usd_converted
     FROM sales_invoices
     WHERE company_id=$1 AND invoice_no=$2
     FOR UPDATE`,
    [companyId, refNo],
  );
  if (!inv.rows.length) {
    throw Object.assign(new Error('فاتورة المبيعات المرجعية غير موجودة'), { code: 'VALIDATION' });
  }
  const row = inv.rows[0];
  if (row.document_status !== 'CONFIRMED') {
    throw Object.assign(new Error('يمكن ربط سند القبض بفاتورة مبيعات مؤكدة فقط'), { code: 'VALIDATION' });
  }
  if (voucher.partyType === 'CUSTOMER' && voucher.partyId && row.customer_id !== voucher.partyId) {
    throw Object.assign(new Error('العميل لا يطابق فاتورة المبيعات'), { code: 'VALIDATION' });
  }
  const remaining = round2(Number(row.remaining_amount) - await confirmedReturnsOf(client, companyId, 'SALE_INVOICE', refNo));
  if (remaining <= EPS) {
    throw Object.assign(new Error('الفاتورة مدفوعة بالكامل ولا يمكن قبض مبلغ إضافي'), { code: 'VALIDATION' });
  }
  // سياسة العملات: تحويل مبلغ السند لعملة الفاتورة أولاً — لا مقارنة رقمية
  // مباشرة بين عملتين مختلفتين (كانت هذه الثغرة موجودة سابقاً).
  if ((voucher.usdConverted === false || row.usd_converted === false) && String(voucher.currencyCode || 'USD').toUpperCase() !== String(row.currency_code).toUpperCase()) {
    throw Object.assign(new Error('السند أو الفاتورة بلا سعر صرف؛ يجب أن تتطابق عملتاهما أو فعّل سعر الصرف'), { code: 'VALIDATION' });
  }
  const amt = convertAmountToInvoiceCurrency({
    amount: Number(voucher.amount),
    fromCurrency: voucher.currencyCode || 'USD',
    fromExchangeRateToUsd: voucher.exchangeRateToUsd || 1,
    toCurrency: row.currency_code,
    toExchangeRateToUsd: Number(row.exchange_rate_to_usd) || 1,
  });
  if (amt > remaining + EPS) {
    throw Object.assign(new Error('مبلغ السند يتجاوز المتبقي على الفاتورة'), { code: 'VALIDATION' });
  }
}

export async function applySaleInvoiceReceiptOnVoucherConfirm(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  voucher: VoucherReceiptRef & { voucherId: string; exchangeRateToUsd: number },
): Promise<void> {
  if (voucher.voucherType !== 'RECEIPT') return;
  const refType = String(voucher.referenceDocumentType ?? '').trim();
  const refNo = String(voucher.referenceDocumentNo ?? '').trim();
  if (refType !== 'SALE_INVOICE' || !refNo) return;

  const inv = await client.query<{
    id: string;
    total_amount: string;
    paid_amount: string;
    remaining_amount: string;
    exchange_rate_to_usd: string;
    currency_code: string;
    usd_converted: boolean;
  }>(
    `SELECT id, total_amount, paid_amount, remaining_amount, exchange_rate_to_usd, currency_code, usd_converted
     FROM sales_invoices
     WHERE company_id=$1 AND invoice_no=$2 AND document_status='CONFIRMED'
     FOR UPDATE`,
    [companyId, refNo],
  );
  if (!inv.rows.length) return;

  const row = inv.rows[0];
  const totalAmt = Number(row.total_amount);
  const paidAmt = Number(row.paid_amount);
  const remaining = round2(Number(row.remaining_amount) - await confirmedReturnsOf(client, companyId, 'SALE_INVOICE', refNo));
  // سياسة العملات: تحويل مبلغ السند لعملة الفاتورة أولاً — paid_amount/
  // remaining_amount بالفاتورة دائماً بعملتها الأصلية، لا يجوز خصم مبلغ
  // سند بعملة مختلفة منها مباشرة دون تحويل (كانت هذه الثغرة موجودة سابقاً).
  const amountInInvoiceCurrency = convertAmountToInvoiceCurrency({
    amount: Number(voucher.amount),
    fromCurrency: voucher.currencyCode || 'USD',
    fromExchangeRateToUsd: voucher.exchangeRateToUsd || 1,
    toCurrency: row.currency_code,
    toExchangeRateToUsd: Number(row.exchange_rate_to_usd) || 1,
  });
  const applyAmt = Math.min(amountInInvoiceCurrency, Math.max(0, remaining));
  if (applyAmt <= EPS) return;

  // paid_amount/remaining_amount بعملة الفاتورة دائماً — سعر صرف الفاتورة
  // نفسه (لا سعر السند) هو الصحيح لتحويلهما لمعادل الدولار بعمودي
  // paid_amount_usd/remaining_amount_usd.
  const rate = row.usd_converted === false ? 0 : Number(row.exchange_rate_to_usd) > 0 ? Number(row.exchange_rate_to_usd) : 1;
  const newPaid = round2(paidAmt + applyAmt);
  const pay = paymentStatuses(totalAmt, newPaid);
  const paidUsd = computeUsd(newPaid, rate);
  const remainingUsd = computeUsd(pay.remaining, rate);

  // payment_voucher_id لسند الدفعة الذي أنشأته الفاتورة نفسها فقط: إلغاء الفاتورة يلغيه، ولا يلغي قبضاً سجّله المحاسب
  await client.query(
    `UPDATE sales_invoices SET
       paid_amount=$3,
       remaining_amount=$4,
       payment_status=$5,
       paid_amount_usd=$6,
       remaining_amount_usd=$7,
       updated_by_user_id=$8,
       updated_at=now()
     WHERE id=$1 AND company_id=$2`,
    [row.id, companyId, newPaid, pay.remaining, pay.paymentStatus, paidUsd, remainingUsd, userId],
  );
}

export async function voidSalesInvoice(
  client: PoolClient,
  companyId: string,
  userId: string | null,
  invoiceId: string,
): Promise<void> {
  await lockInvoiceReservation(client, companyId, invoiceId);
  const invRow = await client.query(
    `SELECT * FROM sales_invoices WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [invoiceId, companyId],
  );
  if (!invRow.rows.length) throw Object.assign(new Error('الفاتورة غير موجودة'), { code: 'NOT_FOUND' });
  const inv = invRow.rows[0];
  if (inv.document_status !== 'CONFIRMED') {
    throw Object.assign(new Error('يمكن إلغاء الفواتير المؤكدة فقط (الفاتورة ليست مؤكدة — ربما أُلغيت من مستخدم آخر)'), { code: 'INVALID_STATE' });
  }

  // فاتورة مرتبطة بحجز: لا نُرجع بضاعة للمخزون/الحجز إن وُجد مرتجع مؤكد أو حركة لاحقة على أي توب
  // (نفس فحص بصمة المخزون المستعمل لتعديل الفاتورة المؤكدة) — الإبطال يُرفض كاملاً بلا أثر جزئي.
  if (inv.stock_reservation_id) {
    const safe = await checkConfirmedSalesInvoiceEditable(client, companyId, invoiceId);
    if (!safe.ok) {
      const why = [...new Set(safe.blocks.map((b) => (b.barcode ? `${b.barcode}: ${b.reason}` : b.reason)))].slice(0, 5).join(' | ');
      throw Object.assign(new Error(`لا يمكن إلغاء الفاتورة ${inv.invoice_no} المرتبطة بحجز — ${why}`), { code: 'INVALID_STATE', blocks: safe.blocks });
    }
  }

  const lines = await client.query(`SELECT * FROM sales_invoice_lines WHERE invoice_id=$1 AND company_id=$2 ORDER BY line_no ASC, id ASC`, [
    invoiceId,
    companyId,
  ]);

  const cutsMap = await loadSalesInvoiceCutsMap(client, companyId, invoiceId, lines.rows, { forUpdate: true });
  const lockedCutPieces = new Map<string, { cut: SalesLineCutLink; piece: LockedCutPieceRow }>();

  {
    // 1) لا تُلغى فاتورة عليها مرتجع مؤكد: قيد المرتجع يبقى قائماً فينقص دين الزبون مرتين (الرفض كامل بلا أثر جزئي)
    const confirmedRet = await client.query<{ return_no: string }>(
      `SELECT return_no FROM return_invoices
        WHERE company_id=$1 AND original_sales_invoice_id=$2 AND status='CONFIRMED'
        ORDER BY created_at LIMIT 1`,
      [companyId, invoiceId],
    );
    if (confirmedRet.rows.length && !cutsMap.size) {
      throw Object.assign(
        new Error(`لا يمكن إلغاء الفاتورة ${inv.invoice_no}: عليها مرتجع مؤكد (${confirmedRet.rows[0].return_no}). ألغِ المرتجع أولاً`),
        { code: 'INVALID_STATE' },
      );
    }
    if (confirmedRet.rows.length) {
      const barcodes = [...new Set([...cutsMap.values()].map((c) => c.cutBarcode))].join('، ');
      throw Object.assign(
        new Error(
          `لا يمكن إلغاء فاتورة القص ${inv.invoice_no} (${barcodes}): توجد مرتجعات مبيعات مؤكدة مرتبطة بها (${confirmedRet.rows[0].return_no})`,
        ),
        { code: 'INVALID_STATE' },
      );
    }

  }

  if (cutsMap.size > 0) {
    // 2) للقص الفوري: قفل القطعة المقصوصة وفحص عدم وجود أي حركة لاحقة عليها قبل أي تعديل
    const cutBlocks: Array<{ barcode: string; reason: string }> = [];
    for (const ln of lines.rows) {
      const cut = cutsMap.get(String(ln.id));
      if (!cut || cut.isPrededucted) continue;
      const safePiece = await checkCutPieceSafeToRestoreOnVoid(client, companyId, cut, invoiceId);
      if (!safePiece.ok) {
        cutBlocks.push({ barcode: safePiece.barcode, reason: safePiece.reason });
      } else {
        lockedCutPieces.set(String(ln.id), { cut, piece: safePiece.piece });
      }
    }
    if (cutBlocks.length) {
      const detail = cutBlocks.map((b) => `${b.barcode}: ${b.reason}`).join(' | ');
      throw Object.assign(
        new Error(`لا يمكن إلغاء فاتورة القص ${inv.invoice_no} — ${detail}`),
        { code: 'INVALID_STATE', blocks: cutBlocks },
      );
    }
  }

  for (const ln of lines.rows) {
    const meta = parseSalesLineMetadata(ln);
    const snap = meta.inventory as
      | (SaleStockSnapshot & { sold_weight_kg?: number })
      | undefined;

    const cut = cutsMap.get(String(ln.id));
    if (cut && !cut.isPrededucted) {
      // قص مسعّر فوراً: التوب الأصلي يبقى على طوله بعد القص؛ القطعة المقصوصة وحدها تعود للمخزون كـ AVAILABLE.
      const locked = lockedCutPieces.get(String(ln.id));
      if (!locked) continue;
      const { piece } = locked;
      const dupVoid = await client.query(
        `SELECT 1 FROM inventory_movements
          WHERE company_id=$1 AND roll_id=$2 AND reference_type='SALES_INVOICE_VOID' AND reference_id=$3
          LIMIT 1`,
        [companyId, piece.id, invoiceId],
      );
      if (dupVoid.rows.length) continue;

      const restoredQty = Math.round(cut.cutLengthM * 1000) / 1000;
      const isWeightRoll = piece.entry_basis === 'WEIGHT';
      const curActualW = piece.actual_weight_kg != null ? Number(piece.actual_weight_kg) : null;
      const curCalcW = piece.calculated_weight_kg != null ? Number(piece.calculated_weight_kg) : null;
      const snapSoldW = snap?.sold_weight_kg != null && Number(snap.sold_weight_kg) > EPS ? Number(snap.sold_weight_kg) : null;
      const newActualW = isWeightRoll
        ? restoredQty
        : (curActualW != null && curActualW > EPS ? curActualW : (snapSoldW ?? curActualW));
      const newCalcW = isWeightRoll
        ? (curCalcW != null ? restoredQty : null)
        : curCalcW;
      const weightDelta = newActualW != null && newActualW > EPS
        ? newActualW
        : (newCalcW != null && newCalcW > EPS ? newCalcW : null);

      const restored = await client.query(
        `UPDATE fabric_rolls
            SET length_m=$3, status='AVAILABLE', actual_weight_kg=$4, calculated_weight_kg=$5, updated_at=now()
          WHERE id=$1 AND company_id=$2`,
        [piece.id, companyId, restoredQty, newActualW, newCalcW],
      );
      if (restored.rowCount !== 1) {
        throw Object.assign(
          new Error(`لا يمكن إلغاء الفاتورة ${inv.invoice_no}: فشل استرجاع القطعة المقصوصة ${cut.cutBarcode}`),
          { code: 'INVALID_STOCK' },
        );
      }
      await client.query(
        `INSERT INTO inventory_movements (
           company_id, roll_id, movement_type, old_status, new_status,
           length_delta_m, weight_delta_kg, reference_type, reference_id, reference_no, notes, created_by_user_id
         ) VALUES ($1,$2,'RETURN',$3,'AVAILABLE',$4,$5,'SALES_INVOICE_VOID',$6,$7,$8,$9)`,
        [
          companyId,
          piece.id,
          piece.status,
          restoredQty,
          weightDelta,
          invoiceId,
          inv.invoice_no,
          `عكس فاتورة قص — ${inv.invoice_no} (إعادة القطعة ${cut.cutBarcode})`,
          userId,
        ],
      );
      continue;
    }

    const rollId =
      String(snap?.fabric_roll_id ?? ln.fabric_roll_id ?? '').trim() ||
      await resolveSalesInvoiceLineRollId(client, companyId, ln, { requireAvailable: false });
    if (!rollId && (meta.rollCutPrededucted as { cutId?: string } | undefined)?.cutId) {
      // المتر خُصم عند القص لا بهذه الفاتورة ⇒ لا استرجاع مخزون؛ يعود القص «بانتظار التسعير» ليُسعَّر من جديد.
      await client.query(
        `UPDATE fabric_roll_cuts SET pricing_status='PENDING', sales_invoice_id=NULL, sales_invoice_no=NULL
          WHERE id=$1 AND company_id=$2`,
        [(meta.rollCutPrededucted as { cutId: string }).cutId, companyId],
      );
      // إرسالية قص مسعَّرة بهذه الفاتورة: تعود «غير مسعَّرة» لتُسعَّر من جديد.
      await client.query(
        `UPDATE roll_cut_dispatches SET status='UNPRICED', sales_invoice_id=NULL, sales_invoice_no=NULL, priced_at=NULL, priced_by_user_id=NULL
          WHERE company_id=$1 AND sales_invoice_id=$2`,
        [companyId, inv.id],
      );
      continue;
    }
    if (!rollId) {
      if (isStatementImportLineMetadata(ln.metadata) || Math.abs(Number(ln.quantity)) <= EPS) continue;
      throw Object.assign(
        new Error(`لا يمكن إلغاء الفاتورة ${inv.invoice_no}: تعذر تحديد ثوب مخزون لأحد السطور`),
        { code: 'INVALID_STOCK' },
      );
    }

    const roll = (await client.query<RollStock & { barcode: string }>(ROLL_STOCK_SQL, [rollId, companyId])).rows[0];
    if (!roll) {
      throw Object.assign(
        new Error(`لا يمكن إلغاء الفاتورة ${inv.invoice_no}: الثوب المرتبط بالسطر غير موجود في المخزون`),
        { code: 'INVALID_STOCK' },
      );
    }
    const blocked = await rollRestoreBlock(client, companyId, rollId, roll.status, { type: 'SALES_INVOICE', id: invoiceId });
    if (blocked) {
      throw Object.assign(new Error(`لا يمكن إلغاء الفاتورة ${inv.invoice_no}: التوب ${roll.barcode} ${blocked}`), { code: 'INVALID_STOCK' });
    }
    await restoreSoldLineToRoll(client, {
      companyId, userId, rollId, invoiceId, referenceType: 'SALES_INVOICE_VOID', invoiceNo: String(inv.invoice_no),
      notes: `عكس فاتورة — ${inv.invoice_no}`, line: ln, snap, roll,
    });
  }

  await lockVoucherForParentCancel(client, companyId, inv.payment_voucher_id as string | null);
  await reverseSalesInvoiceGl(client, {
    companyId,
    salesInvoiceId: invoiceId,
    invoiceNo: String(inv.invoice_no),
    userId,
  });

  const paymentVoucherId = inv.payment_voucher_id as string | null;
  if (paymentVoucherId) {
    await cancelConfirmedVoucher(client, {
      companyId,
      voucherId: paymentVoucherId,
      userId,
      reason: `إلغاء فاتورة البيع ${inv.invoice_no}`,
    });
  }

  await client.query(
    `UPDATE sales_invoices SET document_status='VOIDED', voided_at=now(), updated_by_user_id=$3, updated_at=now()
     WHERE id=$1 AND company_id=$2`,
    [invoiceId, companyId, userId],
  );

  await syncCustomerOrderFulfillmentForInvoice(client, companyId, invoiceId, userId);
  await onSalesInvoiceVoidedForReservation(client, companyId, userId, invoiceId);
  await recordPartyAuditEvent(client, {
    companyId,
    userId,
    partyType: 'CUSTOMER',
    partyId: String(inv.customer_id),
    action: 'INVOICE_VOIDED',
    categoryGroup: 'FINANCIAL',
    entityType: 'sales_invoice',
    entityId: invoiceId,
    referenceType: 'SALE_INVOICE',
    referenceId: invoiceId,
    referenceNo: String(inv.invoice_no),
    status: 'VOIDED',
    amount: Number(inv.total_amount),
    currencyCode: String(inv.currency_code || 'USD'),
    financialDelta: -Number(inv.total_amount),
    reason: inv.void_reason ? String(inv.void_reason) : null,
    description: `إلغاء فاتورة مبيعات مؤكدة رقم ${inv.invoice_no} (${inv.total_amount} ${inv.currency_code})`,
    before: { documentStatus: 'CONFIRMED', totalAmount: Number(inv.total_amount), currencyCode: inv.currency_code },
    after: { documentStatus: 'VOIDED' },
    eventKey: `SI_VD:${invoiceId}`,
  });
}

