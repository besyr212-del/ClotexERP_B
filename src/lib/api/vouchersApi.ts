import { apiFetch } from './client';
import type { VoucherPurpose } from '../voucherPurpose';

export type VoucherType = 'RECEIPT' | 'PAYMENT';
export type VoucherStatus = 'DRAFT' | 'CONFIRMED' | 'CANCELLED';

export type VoucherLinePaymentMethod = 'CASH' | 'BANK' | 'WALLET' | 'CHECK';

export interface VoucherLineInput {
  /** اختياري لبند الشيك الجديد: يُحدِّد الخادم خزينة الشيكات بعملة السند (وينشئها إن لزم). */
  cashboxId?: string | null;
  paymentMethod?: VoucherLinePaymentMethod;
  /** اسم للعرض فقط: القيد حسب نوع الحساب. */
  channel?: 'INSTAPAY';
  amount: number;
  transactionRef?: string | null;
  transactionDate?: string | null;
  attachmentImage?: string | null;
  /** دفع بشيك مستلَم سابقاً — سند دفع فقط. */
  checkId?: string | null;
  /** شيك جديد يُستلَم بسند القبض (يُنشأ سجله عند التأكيد). */
  checkDetails?: { checkNo: string; bankName: string; accountHolderName?: string | null; beneficiaryName?: string | null; dueDate: string; imageData?: string | null } | null;
  /** تعديل مسودة: صورة الشيك المحفوظة في هذا البند تبقى كما هي. */
  keepCheckImageFromLineId?: string;
}

export interface OpenInvoice { id: string; invoiceNo: string; invoiceDate: string; currencyCode: string; total: number; paid: number; returned: number; remaining: number }

/** فواتير الطرف المؤكدة التي بقي عليها مبلغ، من الأقدم. */
export async function listOpenInvoices(partyType: 'CUSTOMER' | 'SUPPLIER', partyId: string): Promise<OpenInvoice[]> {
  return (await apiFetch<{ data: OpenInvoice[] }>(`/api/vouchers/open-invoices?partyType=${partyType}&partyId=${partyId}`)).data;
}

export interface VoucherLineRow {
  id: string;
  cashbox_id: string;
  cashbox_name: string;
  account_kind: string;
  payment_method: VoucherLinePaymentMethod;
  amount: string;
  currency_code: string;
  transaction_ref: string | null;
  transaction_date: string | null;
  attachment_image: string | null;
  sort_order: number;
  check_id?: string | null;
  check_no?: string | null;
  check_bank_name?: string | null;
  check_due_date?: string | null;
  check_status?: string | null;
  check_has_image?: boolean;
  channel?: 'INSTAPAY' | null;
  check_details?: { checkNo: string; bankName: string; accountHolderName?: string | null; beneficiaryName?: string | null; dueDate: string } | null;
}

export interface VoucherRow {
  id: string;
  voucher_no: string;
  voucher_type: VoucherType;
  voucher_date: string;
  cashbox_id: string | null;
  cashbox_code?: string | null;
  cashbox_name?: string | null;
  cashbox_kind?: string | null;
  party_type: string | null;
  party_id: string | null;
  party_name: string;
  amount: string;
  currency_code: string;
  exchange_rate_to_usd?: string;
  amount_usd?: string;
  usd_converted?: boolean;
  convert_to_currency_code?: string | null;
  convert_rate?: string | null;
  converted_amount?: string | null;
  payment_method: string;
  status: VoucherStatus;
  purpose?: VoucherPurpose | string | null;
  description: string | null;
  notes?: string | null;
  reference_document_type?: string | null;
  reference_document_no?: string | null;
  confirmed_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  lines?: VoucherLineRow[];
  /** سند التصحيح والسند الملغى الذي يصححه: كلٌّ يعرف الآخر. */
  corrects_voucher_id?: string | null;
  corrects_voucher_no?: string | null;
  corrected_by_voucher_id?: string | null;
  corrected_by_voucher_no?: string | null;
  /** رصيد الطرف قبل السند وبعده والآن. null لمن لا يرى مالية الطرف. */
  party_balance?: { source: 'SAVED' | 'COMPUTED' | 'DRAFT' | 'UNAVAILABLE'; rows: Array<{ currency: string; before: number | null; after: number | null; now: number | null }> } | null;
}

export async function listVouchers(params: {
  type?: VoucherType;
  status?: VoucherStatus;
  cashboxId?: string;
  paymentMethod?: string;
  partyType?: string;
  partyId?: string;
  purpose?: VoucherPurpose | string;
  search?: string;
  dateFrom?: string;
  dateTo?: string;
  page?: number;
  pageSize?: number;
} = {}) {
  const q = new URLSearchParams();
  if (params.type) q.set('type', params.type);
  if (params.status) q.set('status', params.status);
  if (params.cashboxId) q.set('cashboxId', params.cashboxId);
  if (params.paymentMethod) q.set('paymentMethod', params.paymentMethod);
  if (params.partyType) q.set('partyType', params.partyType);
  if (params.partyId) q.set('partyId', params.partyId);
  if (params.purpose) q.set('purpose', params.purpose);
  if (params.search) q.set('search', params.search);
  if (params.dateFrom) q.set('dateFrom', params.dateFrom);
  if (params.dateTo) q.set('dateTo', params.dateTo);
  if (params.page) q.set('page', String(params.page));
  if (params.pageSize) q.set('pageSize', String(params.pageSize));
  const qs = q.toString() ? `?${q}` : '';
  return apiFetch<{ ok: boolean; data: VoucherRow[]; total: number; page: number; pageSize: number }>(
    `/api/vouchers${qs}`,
  );
}

export async function getVoucher(id: string) {
  return apiFetch<{ ok: boolean; data: VoucherRow }>(`/api/vouchers/${id}`);
}

export interface VoucherPayload {
  clientRequestId?: string | null;
  voucherType: VoucherType;
  voucherDate?: string;
  cashboxId?: string | null;
  partyType?: 'CUSTOMER' | 'SUPPLIER' | 'EMPLOYEE' | 'PARTNER' | 'GL_ACCOUNT' | 'OTHER' | null;
  partyId?: string | null;
  partyName: string;
  amount: number;
  currencyCode?: string;
  exchangeRateToUsd?: number;
  /** false = تسجيل بالعملة فقط بلا معادل دولار (سعر الصرف مطفأ). */
  convertToUsd?: boolean;
  amountUsd?: number;
  convertToCurrencyCode?: string | null;
  convertRate?: number | null;
  paymentMethod?: 'CASH' | 'BANK' | 'TRANSFER' | 'OTHER';
  purpose?: VoucherPurpose;
  description?: string | null;
  notes?: string | null;
  referenceDocumentType?: string | null;
  referenceDocumentNo?: string | null;
  /** تقسيم السند على أكثر من حساب/وسيلة — اختياري. عند إرسالها، يجب أن يساوي
   * مجموع مبالغها amount تماماً وإلا يرفض الخادم الحفظ. */
  lines?: VoucherLineInput[];
  /** السند الملغى الذي يصححه هذا السند. */
  correctsVoucherId?: string | null;
}

const voucherBody = (payload: VoucherPayload) => ({
  voucherType: payload.voucherType,
  voucherDate: payload.voucherDate,
  cashboxId: payload.cashboxId ?? null,
  partyType: payload.partyType ?? null,
  partyId: payload.partyId ?? null,
  partyName: payload.partyName,
  amount: payload.amount,
  currencyCode: payload.currencyCode ?? 'USD',
  exchangeRateToUsd: payload.exchangeRateToUsd,
  convertToUsd: payload.convertToUsd,
  amountUsd: payload.amountUsd,
  convertToCurrencyCode: payload.convertToCurrencyCode ?? null,
  convertRate: payload.convertRate ?? null,
  paymentMethod: payload.paymentMethod ?? 'CASH',
  purpose: payload.purpose ?? 'INVOICE_PAYMENT',
  description: payload.description ?? null,
  notes: payload.notes ?? null,
  referenceDocumentType: payload.referenceDocumentType ?? null,
  referenceDocumentNo: payload.referenceDocumentNo ?? null,
  lines: payload.lines && payload.lines.length > 0 ? payload.lines : undefined,
});

export async function createVoucher(payload: VoucherPayload) {
  return apiFetch<{ ok: boolean; data: VoucherRow; idempotentReplay?: boolean }>('/api/vouchers', {
    method: 'POST',
    body: JSON.stringify({
      ...(payload.clientRequestId ? { clientRequestId: payload.clientRequestId } : {}),
      ...(payload.correctsVoucherId ? { correctsVoucherId: payload.correctsVoucherId } : {}),
      ...voucherBody(payload),
    }),
  });
}

export async function confirmVoucher(id: string) {
  return apiFetch<{ ok: boolean; data: { id: string; status: string } }>(`/api/vouchers/${id}/confirm`, {
    method: 'PATCH',
    body: '{}',
  });
}

/**
 * C-060: إعادة تأكيد سند ضمن المحاولة نفسها بعد انقطاع رد التأكيد.
 * لا يغيّر رفض الخادم لتأكيد ثانٍ؛ إذا كان السند مؤكداً بالفعل من نفس المحاولة يُقرأ وتُعرض النتيجة ناجحة.
 */
export async function confirmVoucherForAttempt(
  id: string,
  options: { confirmAlreadySentInThisAttempt: boolean; knownStatus?: string | null },
): Promise<VoucherRow> {
  if (options.knownStatus === 'CONFIRMED') {
    return (await getVoucher(id)).data;
  }
  if (options.confirmAlreadySentInThisAttempt) {
    const current = (await getVoucher(id)).data;
    if (current.status === 'CONFIRMED') {
      return current;
    }
  }
  await confirmVoucher(id);
  return (await getVoucher(id)).data;
}

export async function endorseCheckAtomic(payload: {
  clientRequestId?: string | null;
  checkId: string;
  partyType: 'SUPPLIER' | 'CUSTOMER' | 'OTHER' | 'PARTNER';
  partyId?: string | null;
  partyName: string;
  voucherDate?: string;
  purpose?: VoucherPurpose;
  description?: string | null;
  notes?: string | null;
  exchangeRateToUsd?: number;
  convertToUsd?: boolean;
}) {
  return apiFetch<{ ok: boolean; data: VoucherRow & { cashboxId?: string }; idempotentReplay?: boolean }>('/api/vouchers/endorse-check', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/** السبب إلزامي (3 أحرف على الأقل)، ويُحفظ في سجل العمليات. */
export async function cancelVoucher(id: string, reason: string) {
  return apiFetch<{ ok: boolean; data: { id: string; status: string } }>(`/api/vouchers/${id}/cancel`, { method: 'PATCH', body: JSON.stringify({ reason }) });
}

export interface VoucherCancelPreview {
  block: { kind: 'CANCELLED' | 'CUSTODY' | 'EMPLOYEE_ADVANCE' | 'CHECK'; message: string; checkId: string | null } | null;
  cashboxes: Array<{ id: string; name: string; currency: string; before: number; after: number }>;
  party: Array<{ currency: string; before: number; after: number }> | null;
  invoice: { no: string; currency: string; before: number; after: number } | null;
  checks: Array<{ id: string; no: string; status: string; nextStatus: string }>;
}

/** ما سيتغير لو أُلغي السند الآن، وسبب المنع إن وُجد. قراءة فقط. */
export async function getVoucherCancelPreview(id: string) {
  return (await apiFetch<{ ok: boolean; data: VoucherCancelPreview }>(`/api/vouchers/${id}/cancel-preview`)).data;
}

/** تعديل سند مسودة فقط (الخادم يرفض أي حالة أخرى). نفس حمولة الإنشاء. */
export async function updateVoucher(id: string, payload: VoucherPayload) {
  return apiFetch<{ ok: boolean; data: VoucherRow }>(`/api/vouchers/${id}`, { method: 'PUT', body: JSON.stringify(voucherBody(payload)) });
}
