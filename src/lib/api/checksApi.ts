import { apiFetch } from './client';

export type CheckStatus = 'RECEIVED' | 'DEPOSITED' | 'CLEARED' | 'RETURNED' | 'PAID_OUT' | 'CANCELLED';

export interface CheckDto {
  id: string;
  check_no: string;
  bank_name: string;
  account_holder_name: string | null;
  /** اسم المستفيد (نص حر اختياري؛ الشيكات السابقة null). */
  beneficiary_name?: string | null;
  party_type: string | null;
  party_id: string | null;
  party_name: string | null;
  amount: string;
  currency_code: string;
  received_date: string;
  due_date: string;
  image_data: string | null;
  /** القوائم لا تحمل الصورة؛ تُجلب بـ getCheckImage. */
  has_image?: boolean;
  /** سند القبض الذي استُلم به الشيك (إن كان بسند). */
  voucher_no?: string | null;
  voucher_id?: string | null;
  /** تظهير: الطرف الذي سُلّم له الشيك بسند دفع + رقم السند وتاريخه. */
  endorsed_to_name?: string | null;
  endorsed_voucher_no?: string | null;
  endorsed_date?: string | null;
  /** عميل الشيك ومن سُلّم له، لعرض رصيديهما قبل الارتجاع وبعده. */
  customer_id?: string | null;
  endorsed_to_type?: string | null;
  endorsed_to_id?: string | null;
  status: CheckStatus;
  needs_review: boolean;
  /** NORMAL | OPENING (شيك افتتاحي). */
  check_kind?: 'NORMAL' | 'OPENING';
  /** للافتتاحي: قيمته مخصومة مسبقاً من رصيد العميل المستورد. */
  opening_pre_deducted?: boolean | null;
  deposited_to_cashbox_id?: string | null;
  /** صندوق الشيكات الذي دخله الشيك عند القبض. */
  received_cashbox_id?: string | null;
  /** سُوّي تحصيله فعلاً (دخل البنك). */
  collection_settled?: boolean;
  /** كيف عولج الشيك المرتجع، إن سُجّلت معالجته. */
  replacement_kind?: 'CHEQUE' | 'CASH' | 'BANK_TRANSFER' | 'LEFT_ON_CUSTOMER' | null;
  created_at: string;
  updated_at: string;
}

export type CheckSortBy = 'dueDate' | 'amountDesc' | 'amountAsc' | 'receivedDesc' | 'receivedAsc' | 'openFirst';

export async function listChecks(params: {
  status?: CheckStatus;
  kind?: 'NORMAL' | 'OPENING';
  search?: string;
  currency?: string;
  dueFrom?: string;
  dueTo?: string;
  sortBy?: CheckSortBy;
  page?: number;
  pageSize?: number;
} = {}) {
  const q = new URLSearchParams();
  if (params.status) q.set('status', params.status);
  if (params.kind) q.set('kind', params.kind);
  if (params.search) q.set('search', params.search);
  if (params.currency) q.set('currency', params.currency);
  if (params.dueFrom) q.set('dueFrom', params.dueFrom);
  if (params.dueTo) q.set('dueTo', params.dueTo);
  if (params.sortBy) q.set('sortBy', params.sortBy);
  if (params.page) q.set('page', String(params.page));
  if (params.pageSize) q.set('pageSize', String(params.pageSize));
  const qs = q.toString() ? `?${q}` : '';
  return apiFetch<{ ok: boolean; rows: CheckDto[]; total: number; page: number; pageSize: number }>(`/api/checks${qs}`);
}

export async function createCheck(payload: {
  checkNo: string;
  bankName: string;
  accountHolderName?: string | null;
  beneficiaryName?: string | null;
  partyType?: 'CUSTOMER' | 'SUPPLIER' | 'OTHER' | null;
  partyId?: string | null;
  partyName?: string | null;
  amount: number;
  currencyCode?: string;
  receivedDate?: string | null;
  dueDate: string;
  imageData?: string | null;
  checkKind?: 'NORMAL' | 'OPENING';
  openingPreDeducted?: boolean | null;
}) {
  return apiFetch<{ ok: boolean; data: CheckDto }>('/api/checks', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function depositCheck(id: string, bankCashboxId: string, depositDate?: string) {
  return apiFetch<{ ok: boolean; data: CheckDto }>(`/api/checks/${id}/deposit`, {
    method: 'POST',
    body: JSON.stringify({ bankCashboxId, depositDate }),
  });
}

export async function markCheckCleared(id: string, opts?: { collectDate?: string | null; note?: string | null; collectionFee?: { amount: number; reason?: string | null } | null }) {
  return apiFetch<{ ok: boolean; data: CheckDto }>(`/api/checks/${id}/clear`, {
    method: 'POST',
    body: JSON.stringify({ collectDate: opts?.collectDate || undefined, note: opts?.note ?? null, collectionFee: opts?.collectionFee ?? null }),
  });
}

export async function returnCheck(id: string, note?: string | null, fee?: { amount: number; bearer: 'COMPANY' | 'CUSTOMER' | 'SUPPLIER' | 'NONE'; reason?: string | null; cashboxId?: string | null } | null) {
  return apiFetch<{ ok: boolean; data: CheckDto }>(`/api/checks/${id}/return`, {
    method: 'POST',
    body: JSON.stringify({ note: note ?? null, fee: fee ?? null }),
  });
}

/** صورة الشيك (data URL) أو null — منفصلة عن القائمة لتخفيف التحميل. */
export async function getCheckImage(id: string): Promise<string | null> {
  const res = await apiFetch<{ ok: boolean; data: { image: string | null } }>(`/api/checks/${id}/image`);
  return res.data.image;
}

export interface CheckDueItem { id: string; check_no: string; bank_name: string; party_name: string | null; amount: string; currency_code: string; due_date: string; status: CheckStatus; days_remaining: number }
export async function getCheckDueSummary() {
  return apiFetch<{ ok: boolean; data: { overdue: number; dueSoon: number; items: CheckDueItem[] } }>('/api/checks/due-summary');
}

/** تعديل اسم المستفيد فقط (محاسب/مدير): لا أثر على الحالة أو القيود أو الأرصدة. */
export async function updateCheckBeneficiary(id: string, beneficiaryName: string | null): Promise<{ id: string; beneficiary_name: string | null }> {
  const res = await apiFetch<{ ok: boolean; data: { id: string; beneficiary_name: string | null } }>(`/api/checks/${id}/beneficiary`, { method: 'PATCH', body: JSON.stringify({ beneficiaryName }) });
  return res.data;
}

/** CHEQUE_POLICY_V2: إجماليات المحفظة (لكل حالة وعملة) و«غير المحصّل» (بحوزتنا + مودَع + مظهّر). */
export interface ChecksPortfolioSummary {
  byStatus: Array<{ status: CheckStatus; currency: string; count: number; total: number }>;
  uncollected: Array<{ currency: string; count: number; total: number }>;
  /** المفتوحة المتأخرة والمستحقة اليوم. */
  late: Array<{ currency: string; count: number; total: number }>;
  dueToday: Array<{ currency: string; count: number; total: number }>;
}
export async function getChecksPortfolioSummary() {
  return (await apiFetch<{ ok: boolean; data: ChecksPortfolioSummary }>('/api/checks/summary')).data;
}

export interface CheckTimelineEvent { at: string; kind: 'STATUS' | 'RECEIPT' | 'ENDORSE' | 'GL' | 'FEE' | 'REPLACEMENT'; label: string; ref?: string | null; user?: string | null }
export async function getCheckTimeline(id: string) {
  return (await apiFetch<{ ok: boolean; data: { events: CheckTimelineEvent[] } }>(`/api/checks/${id}/timeline`)).data.events;
}
