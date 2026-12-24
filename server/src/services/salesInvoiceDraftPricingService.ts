import type { PoolClient } from 'pg';
import { lockInvoiceReservation } from './stockReservationInvoiceHooks.js';
import { allocateHeaderDiscountToLines, grossLineTotal, round2 } from './invoiceAmountHelpers.js';
import { paymentStatuses } from './salesInvoiceService.js';
import { insertPartyActivityLog } from './partyActivityLogService.js';
import { recordPartyAuditEvent } from './partyAuditLogService.js';

const round4 = (n: number) => Math.round((Number(n) || 0) * 10000) / 10000;
const fail = (message: string, code: string): never => { throw Object.assign(new Error(message), { code }); };

export type AmountMode = 'PERCENT' | 'FIXED';
export interface DraftPricingInput {
  lines: Array<{ lineId: string; unitPrice: number }>;
  discount?: { mode: AmountMode; value: number };
  tax?: { mode: AmountMode; value: number };
  saleType?: 'credit' | 'cash';
  note?: string;
}

/** نفس معادلة شاشة الفاتورة: الحسم من المجموع الفرعي، والضريبة على الصافي بعد الحسم. */
export function computeDraftTotals(subtotal: number, discount?: { mode: AmountMode; value: number }, tax?: { mode: AmountMode; value: number }) {
  const dv = discount && discount.value > 0 ? discount.value : 0;
  const rawDisc = discount?.mode === 'PERCENT' ? subtotal * (dv / 100) : dv;
  const discountTotal = round2(Math.max(0, Math.min(rawDisc, subtotal)));
  const tv = tax && tax.value > 0 ? tax.value : 0;
  const net = Math.max(0, subtotal - discountTotal);
  const taxTotal = round2(Math.max(0, tax?.mode === 'PERCENT' ? net * (tv / 100) : tv));
  return { discountTotal, taxTotal, total: round2(subtotal - discountTotal + taxTotal) };
}

/**
 * تسعير مسودة بيع بخطوة واحدة: الأسعار + الحسم + الضريبة + نوع البيع (آجل/نقدي).
 * مسودة فقط: لا قيد محاسبي ولا تغيير بالكمية أو المخزون. الحسم يُوزَّع على البنود كما في شاشة الفاتورة
 * (line_total صافٍ بعد الحسم) والضريبة على مستوى الفاتورة. النقدي = مدفوع كامل الإجمالي (يتطلب صندوقاً عند الاعتماد).
 */
export async function applyDraftSalesPricing(
  client: PoolClient, companyId: string, userId: string | null, invoiceId: string, input: DraftPricingInput,
) {
  await lockInvoiceReservation(client, companyId, invoiceId, { forPricing: true });
  const inv = (await client.query<Record<string, any>>(
    `SELECT * FROM sales_invoices WHERE id=$1 AND company_id=$2 FOR UPDATE`, [invoiceId, companyId])).rows[0];
  if (!inv) fail('فاتورة المبيعات غير موجودة', 'NOT_FOUND');
  if (inv.document_status !== 'DRAFT') fail('التسعير الشامل (حسم/ضريبة/نوع البيع) متاح للمسودات فقط', 'INVALID_STATE');
  if (input.discount?.mode === 'PERCENT' && input.discount.value > 100) fail('نسبة الحسم لا تتجاوز 100%', 'VALIDATION');
  if ((input.discount?.value ?? 0) < 0 || (input.tax?.value ?? 0) < 0) fail('الحسم والضريبة لا يكونان سالبين', 'VALIDATION');

  const lines = (await client.query<Record<string, any>>(
    `SELECT id, line_no, quantity, unit_price FROM sales_invoice_lines WHERE invoice_id=$1 AND company_id=$2 ORDER BY line_no`,
    [invoiceId, companyId])).rows;
  if (!lines.length) fail('الفاتورة بلا بنود', 'VALIDATION');
  const edits = new Map<string, number>();
  for (const e of input.lines) {
    if (!lines.some((l) => l.id === e.lineId)) fail('بند لا يتبع هذه الفاتورة', 'VALIDATION');
    if (!Number.isFinite(e.unitPrice) || e.unitPrice < 0) fail('السعر يجب أن يكون رقماً غير سالب', 'VALIDATION');
    edits.set(e.lineId, round4(e.unitPrice));
  }

  const work = lines.map((l) => {
    const oldPrice = Number(l.unit_price);
    const price = edits.has(l.id) ? edits.get(l.id)! : oldPrice;
    const qty = Number(l.quantity);
    return { id: String(l.id), quantity: qty, unitPrice: price, oldPrice, lineTotal: grossLineTotal(qty, price), lineDiscount: 0 };
  });
  const subtotal = round2(work.reduce((s, l) => s + grossLineTotal(l.quantity, l.unitPrice), 0));
  const { discountTotal, taxTotal, total } = computeDraftTotals(subtotal, input.discount, input.tax);
  const allocated = allocateHeaderDiscountToLines(work, discountTotal);

  const paid = input.saleType === 'cash' ? total : input.saleType === 'credit' ? 0 : Number(inv.paid_amount);
  if (paid - total > 1e-4) fail('المبلغ المدفوع أكبر من إجمالي الفاتورة بعد الحسم والضريبة', 'VALIDATION');
  const pay = paymentStatuses(total, paid);

  const usdConverted = inv.usd_converted !== false;
  const rate = usdConverted && Number(inv.exchange_rate_to_usd) > 0 ? Number(inv.exchange_rate_to_usd) : 0;
  const usd = (n: number) => (rate > 0 ? round2(n / rate) : 0);
  const usd4 = (n: number) => (rate > 0 ? round4(n / rate) : 0);
  const at = new Date().toISOString();

  for (const l of allocated) {
    const changed = Math.abs(l.unitPrice - l.oldPrice) > 1e-6;
    const hist = changed ? JSON.stringify([{ at, by: userId, from: l.oldPrice, to: l.unitPrice, ...(input.note ? { note: input.note } : {}) }]) : null;
    await client.query(
      `UPDATE sales_invoice_lines SET unit_price=$3, unit_price_usd=$4, line_discount=$5, line_discount_usd=$6, line_total=$7, line_total_usd=$8,
         metadata = CASE WHEN $9::jsonb IS NULL THEN metadata
           ELSE jsonb_set(COALESCE(metadata,'{}'::jsonb), '{priceEdits}', COALESCE(metadata->'priceEdits','[]'::jsonb) || $9::jsonb, true) END
       WHERE id=$1 AND company_id=$2`,
      [l.id, companyId, l.unitPrice, usd4(l.unitPrice), l.lineDiscount ?? 0, usd(l.lineDiscount ?? 0), l.lineTotal, usd(l.lineTotal), hist]);
  }
  await client.query(
    `UPDATE sales_invoices SET subtotal=$3, subtotal_usd=$4, discount_total=$5, discount_total_usd=$6, tax_total=$7, tax_total_usd=$8,
       total_amount=$9, total_amount_usd=$10, paid_amount=$11, paid_amount_usd=$12, remaining_amount=$13, remaining_amount_usd=$14,
       payment_status=$15, updated_by_user_id=$16, updated_at=now()
     WHERE id=$1 AND company_id=$2`,
    [invoiceId, companyId, subtotal, usd(subtotal), discountTotal, usd(discountTotal), taxTotal, usd(taxTotal), total, usd(total),
      paid, usd(paid), pay.remaining, usd(pay.remaining), pay.paymentStatus, userId]);

  const party = (await client.query<{ name: string }>(`SELECT name FROM customers WHERE id=$1 AND company_id=$2`, [inv.customer_id, companyId])).rows[0];
  const desc = `تسعير مسودة ${inv.invoice_no}: المجموع ${subtotal}، حسم ${discountTotal}، ضريبة ${taxTotal}، الصافي ${total} ${inv.currency_code}`
    + ` — ${paid > 0 ? 'نقدي' : 'آجل'}`;
  const partyLogId = await insertPartyActivityLog(client, {
    companyId, partyType: 'CUSTOMER', partyId: String(inv.customer_id), partyName: party?.name ?? '', activityType: 'PRICE_EDIT',
    description: desc,
    userId, referenceType: 'SALES_INVOICE', referenceId: invoiceId, referenceNo: String(inv.invoice_no), amount: total, currencyCode: String(inv.currency_code),
  });
  await recordPartyAuditEvent(client, {
    companyId, userId, partyType: 'CUSTOMER', partyId: String(inv.customer_id), partyName: party?.name ?? '',
    action: 'PRICE_EDIT', categoryGroup: 'FINANCIAL', entityType: 'sales_invoice', entityId: invoiceId,
    referenceType: 'SALE_INVOICE', referenceId: invoiceId, referenceNo: String(inv.invoice_no),
    status: 'DRAFT', amount: total, currencyCode: String(inv.currency_code),
    financialDelta: round2(total - Number(inv.total_amount || 0)),
    reason: input.note?.trim() || null, description: desc,
    before: { subtotal: Number(inv.subtotal || 0), discountTotal: Number(inv.discount_total || 0), taxTotal: Number(inv.tax_total || 0), totalAmount: Number(inv.total_amount || 0) },
    after: { subtotal, discountTotal, taxTotal, totalAmount: total, paidAmount: paid },
    partyLogId,
  });
  return { subtotal, discountTotal, taxTotal, total, paid, remaining: pay.remaining, paymentStatus: pay.paymentStatus };
}
