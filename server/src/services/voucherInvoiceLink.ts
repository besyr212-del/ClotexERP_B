import type { PoolClient } from 'pg';
import { convertAmountToInvoiceCurrency } from './invoiceAmountHelpers.js';

type Db = { query: PoolClient['query'] };
export type InvoiceRefType = 'SALE_INVOICE' | 'PURCHASE_INVOICE';
const EPS = 0.01;
const round2 = (n: number) => Math.round(n * 100) / 100;

const SIDES = {
  SALE_INVOICE: { table: 'sales_invoices', party: 'customer_id', returned: 'original_sales_invoice_id' },
  PURCHASE_INVOICE: { table: 'purchase_invoices', party: 'supplier_id', returned: 'original_purchase_invoice_id' },
} as const;

/** ما أُرجع من الفاتورة بمرتجعات مؤكدة، بعملة الفاتورة: لا يُقبض ولا يُدفع مرة ثانية. */
export async function confirmedReturnsOf(db: Db, companyId: string, ref: InvoiceRefType, invoiceNo: string): Promise<number> {
  const s = SIDES[ref];
  const r = await db.query(
    `SELECT COALESCE(SUM(ri.total_amount), 0) AS returned
       FROM return_invoices ri JOIN ${s.table} i ON i.id = ri.${s.returned} AND i.company_id = ri.company_id
      WHERE i.company_id=$1 AND i.invoice_no=$2 AND ri.status='CONFIRMED'`, [companyId, invoiceNo]);
  return Number(r.rows[0]?.returned ?? 0);
}

/** فواتير الطرف المؤكدة التي بقي عليها مبلغ، من الأقدم. */
export async function listOpenPartyInvoices(db: Db, companyId: string, partyType: 'CUSTOMER' | 'SUPPLIER', partyId: string) {
  const s = SIDES[partyType === 'CUSTOMER' ? 'SALE_INVOICE' : 'PURCHASE_INVOICE'];
  const r = await db.query(
    `SELECT * FROM (
       SELECT i.id, i.invoice_no, i.invoice_date::text AS invoice_date, upper(i.currency_code) AS currency_code, i.total_amount::float8 AS total,
              i.paid_amount::float8 AS paid, COALESCE(ret.returned, 0)::float8 AS returned,
              (i.total_amount - i.paid_amount - COALESCE(ret.returned, 0))::numeric(14,2)::float8 AS remaining, i.created_at
         FROM ${s.table} i
         LEFT JOIN LATERAL (SELECT SUM(ri.total_amount) AS returned FROM return_invoices ri
                             WHERE ri.company_id = i.company_id AND ri.${s.returned} = i.id AND ri.status = 'CONFIRMED') ret ON true
        WHERE i.company_id=$1 AND i.${s.party}=$2 AND i.document_status='CONFIRMED') x
      WHERE x.remaining >= ${EPS}
      ORDER BY x.invoice_date, x.created_at, x.invoice_no`, [companyId, partyId]);
  return r.rows.map((x) => ({
    id: x.id as string, invoiceNo: x.invoice_no as string, invoiceDate: String(x.invoice_date).slice(0, 10), currencyCode: x.currency_code as string,
    total: Number(x.total), paid: Number(x.paid), returned: Number(x.returned), remaining: Number(x.remaining),
  }));
}

/** سند فيه شيك لا يُربط بفاتورة: ارتجاع الشيك لاحقاً يعيد الدين ولا يعيد الفاتورة مفتوحة. */
export function assertNoCheckOnInvoiceLink(d: { referenceDocumentType?: string | null; referenceDocumentNo?: string | null; hasCheck: boolean }): void {
  const ref = String(d.referenceDocumentType ?? '').trim();
  if (!d.hasCheck || !String(d.referenceDocumentNo ?? '').trim() || (ref !== 'SALE_INVOICE' && ref !== 'PURCHASE_INVOICE')) return;
  throw Object.assign(new Error('سند الشيك يُسجَّل على الحساب ولا يُربط بفاتورة'), { code: 'VALIDATION' });
}

/** الفاتورة التي يسدّدها السند: القبض فاتورة بيع، والدفع فاتورة شراء. */
export function linkedInvoiceOf(voucherType: string, referenceDocumentType: string | null | undefined, referenceDocumentNo: string | null | undefined): { type: InvoiceRefType; no: string } | null {
  const ref = String(referenceDocumentType ?? '').trim();
  const no = String(referenceDocumentNo ?? '').trim();
  if (!no || !((ref === 'SALE_INVOICE' && voucherType === 'RECEIPT') || (ref === 'PURCHASE_INVOICE' && voucherType === 'PAYMENT'))) return null;
  return { type: ref as InvoiceRefType, no };
}

export async function loadLinkedInvoice(db: Db, companyId: string, ref: { type: InvoiceRefType; no: string }, lock: boolean) {
  return (await db.query(
    `SELECT id, total_amount, paid_amount, currency_code, exchange_rate_to_usd, usd_converted FROM ${SIDES[ref.type].table}
      WHERE company_id=$1 AND invoice_no=$2 AND document_status='CONFIRMED'${lock ? ' FOR UPDATE' : ''}`, [companyId, ref.no])).rows[0] ?? null;
}

/** قفل فاتورة السند قبل السند نفسه: إلغاء الفاتورة يقفلها ثم يقفل سندها، فالترتيب واحد. */
export async function lockInvoiceBeforeVoucher(client: PoolClient, companyId: string, voucherId: string): Promise<void> {
  const v = (await client.query(`SELECT voucher_type, reference_document_type, reference_document_no FROM vouchers WHERE id=$1 AND company_id=$2`, [voucherId, companyId])).rows[0];
  const ref = v ? linkedInvoiceOf(v.voucher_type, v.reference_document_type, v.reference_document_no) : null;
  if (ref) await client.query(`SELECT id FROM ${SIDES[ref.type].table} WHERE company_id=$1 AND invoice_no=$2 FOR UPDATE`, [companyId, ref.no]);
}

/** إلغاء سند مثبّت مربوط بفاتورة يعيد مبلغه إلى المتبقي عليها. */
export async function releaseInvoicePaymentOnVoucherCancel(client: PoolClient, companyId: string, userId: string | null, v: {
  voucherType: string; amount: number; currencyCode: string; exchangeRateToUsd: number; referenceDocumentType: string | null; referenceDocumentNo: string | null;
}): Promise<void> {
  const ref = linkedInvoiceOf(v.voucherType, v.referenceDocumentType, v.referenceDocumentNo);
  if (!ref) return;
  const { table } = SIDES[ref.type];
  const inv = await loadLinkedInvoice(client, companyId, ref, true);
  if (!inv) return;
  const amount = convertAmountToInvoiceCurrency({
    amount: v.amount, fromCurrency: v.currencyCode, fromExchangeRateToUsd: v.exchangeRateToUsd,
    toCurrency: inv.currency_code, toExchangeRateToUsd: Number(inv.exchange_rate_to_usd) || 1,
  });
  const total = Number(inv.total_amount);
  const paid = round2(Math.max(0, Number(inv.paid_amount) - amount));
  const remaining = round2(Math.max(0, total - paid));
  const rate = inv.usd_converted === false ? 0 : Number(inv.exchange_rate_to_usd) || 1;
  const usd = (n: number) => (rate > 0 ? round2(n / rate) : 0);
  await client.query(
    `UPDATE ${table} SET paid_amount=$3, remaining_amount=$4, payment_status=$5, paid_amount_usd=$6, remaining_amount_usd=$7, updated_by_user_id=$8, updated_at=now()
      WHERE id=$1 AND company_id=$2`,
    [inv.id, companyId, paid, remaining, paid < EPS ? 'unpaid' : remaining < EPS ? 'paid' : 'partial', usd(paid), usd(remaining), userId]);
}
