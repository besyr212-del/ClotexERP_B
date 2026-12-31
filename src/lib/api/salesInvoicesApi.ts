import { mergePages, SERVER_MAX_PAGE } from './pagedAll';
import { apiFetch } from './client';

export interface SalesInvoiceLinePayload {
  fabricRollId?: string | null;
  yarnLotId?: string | null;
  /** عند unit='kg': يميّز "قماش بالكيلو" (fabricRollId) عن "خيوط بالكيلو" (yarnLotId). افتراضي YARN بالخادم إن لم تُرسَل. */
  commodityType?: 'FABRIC' | 'YARN';
  fabricItemId?: string | null;
  variantId?: string | null;
  warehouseId?: string | null;
  description?: string;
  quantity: number;
  unit: 'meter' | 'yard' | 'kg';
  unitPrice: number;
  lineDiscount?: number;
  lineTax?: number;
  lineTotal: number;
  metadata?: Record<string, unknown> | null;
  customerOrderLineId?: string | null;
}

export interface SalesInvoiceCreatePayload {
  invoiceNo: string;
  invoiceDate: string;
  customerId: string;
  warehouseId?: string | null;
  warehouseLabel?: string | null;
  currencyCode?: string;
  exchangeRateToUsd?: number;
  notes?: string | null;
  subtotal: number;
  discountTotal?: number;
  taxTotal?: number;
  totalAmount: number;
  paidAmount?: number;
  remainingAmount: number;
  subtotalUsd?: number;
  discountTotalUsd?: number;
  taxTotalUsd?: number;
  totalAmountUsd?: number;
  paidAmountUsd?: number;
  remainingAmountUsd?: number;
  paymentStatus?: 'unpaid' | 'partial' | 'paid';
  lines: SalesInvoiceLinePayload[];
  confirm?: boolean;
  customerOrderId?: string | null;
  cashboxId?: string | null;
  partyNameForVoucher?: string | null;
}

export interface SalesInvoiceListParams {
  search?: string;
  dateFrom?: string;
  dateTo?: string;
  customerId?: string;
  documentStatus?: string;
  workflowState?: string;
  page?: number;
  pageSize?: number;
}

/** أعداد التبويبات ضمن البحث والتاريخ، بلا أثر للتبويب المفتوح. */
export interface SalesListCounts {
  all: number;
  needsPricing: number;
  awaitingApproval: number;
  delivered: number;
  drafts: number;
  confirmed: number;
  voided: number;
}

/** قص بلا سعر: لا فاتورة له بعد، فيظهر مع «مطلوب تسعيرها» ويُفتح في شاشة تسعير القص. */
export interface PendingCut {
  kind: 'CUT' | 'CUT_DISPATCH';
  id: string;
  no: string;
  date: string;
  partyName: string;
  materials: string;
  pieces: number;
  meters: number;
  kg: number;
  href: string;
}

export interface SalesInvoiceListResponse {
  ok: boolean;
  rows: Record<string, unknown>[];
  total: number;
  page: number;
  pageSize: number;
  counts?: SalesListCounts;
  pendingCuts?: PendingCut[];
}

export async function listSalesInvoices(params: SalesInvoiceListParams = {}): Promise<SalesInvoiceListResponse> {
  if ((params.pageSize ?? 0) > SERVER_MAX_PAGE && (params.page ?? 1) === 1) {
    return mergePages((page, pageSize) => listSalesInvoices({ ...params, page, pageSize }) as never, params.pageSize!) as never;
  }
  const q = new URLSearchParams();
  if (params.search) q.set('search', params.search);
  if (params.dateFrom) q.set('dateFrom', params.dateFrom);
  if (params.dateTo) q.set('dateTo', params.dateTo);
  if (params.customerId) q.set('customerId', params.customerId);
  if (params.documentStatus) q.set('documentStatus', params.documentStatus);
  if (params.workflowState) q.set('workflowState', params.workflowState);
  if (params.page) q.set('page', String(params.page));
  if (params.pageSize) q.set('pageSize', String(params.pageSize));
  const qs = q.toString() ? `?${q}` : '';
  return apiFetch<SalesInvoiceListResponse>(`/api/sales-invoices${qs}`);
}

export async function getSalesInvoice(id: string): Promise<{
  ok: boolean;
  data: { header: Record<string, unknown>; lines: Record<string, unknown>[] };
}> {
  return apiFetch(`/api/sales-invoices/${id}`);
}

export async function createSalesInvoice(
  payload: SalesInvoiceCreatePayload,
): Promise<{ ok: boolean; data: { id: string; invoiceNo: string; documentStatus: string } }> {
  return apiFetch(`/api/sales-invoices`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function setSalesInvoiceDeliveryLocation(id: string, locationId: string | null): Promise<{ ok: boolean }> {
  return apiFetch(`/api/sales-invoices/${id}/delivery-location`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ locationId }),
  });
}

export async function updateSalesInvoice(id: string, partial: Partial<SalesInvoiceCreatePayload>): Promise<{ ok: boolean }> {
  return apiFetch(`/api/sales-invoices/${id}`, {
    method: 'PUT',
    body: JSON.stringify(partial),
  });
}

export type SalesInvoiceEditEligibility = {
  editable: boolean;
  documentStatus: string;
  blocks: Array<{ rollId: string; barcode: string; reason: string }>;
};

export async function getSalesInvoiceEditEligibility(id: string): Promise<{
  ok: boolean;
  data: SalesInvoiceEditEligibility;
}> {
  return apiFetch(`/api/sales-invoices/${id}/edit-eligibility`);
}

export async function updateSalesInvoiceConfirmed(
  id: string,
  partial: Partial<SalesInvoiceCreatePayload>,
): Promise<{ ok: boolean }> {
  return apiFetch(`/api/sales-invoices/${id}/confirmed`, {
    method: 'PUT',
    body: JSON.stringify(partial),
  });
}

export async function deleteSalesInvoice(id: string): Promise<{ ok: boolean }> {
  return apiFetch(`/api/sales-invoices/${id}`, { method: 'DELETE' });
}

export async function confirmSalesInvoice(
  id: string,
  body?: { cashboxId?: string | null; partyNameForVoucher?: string | null },
): Promise<{ ok: boolean }> {
  return apiFetch(`/api/sales-invoices/${id}/confirm`, {
    method: 'POST',
    body: JSON.stringify(body ?? {}),
  });
}

export async function voidSalesInvoice(id: string): Promise<{ ok: boolean }> {
  return apiFetch(`/api/sales-invoices/${id}/void`, { method: 'POST', body: JSON.stringify({}) });
}

/** بيع جماعي من شاشات الإدخال: مسودة فاتورة بيع للعميل بالأتواب المحدَّدة (الأسعار اختيارية؛ التسعير والاعتماد لاحقاً). */
export async function createDraftSaleFromRolls(body: { customerId: string; rolls: { rollId: string; unitPrice?: number }[]; notes?: string }): Promise<{ id: string; invoiceNo: string }> {
  const res = await apiFetch<{ ok: boolean; data: { id: string; invoiceNo: string } }>('/api/sales-invoices/draft-from-rolls', { method: 'POST', body: JSON.stringify(body) });
  return res.data;
}

/** ملاحظات أسطر الفاتورة (مثل رقم موديل القص): وصفية فقط ومسموحة بعد الاعتماد. نص فارغ = حذف الملاحظة. */
export async function saveInvoiceLineNotes(kind: 'sale' | 'purchase', invoiceId: string, notes: { lineId: string; note: string }[]): Promise<void> {
  await apiFetch(`/api/${kind === 'sale' ? 'sales-invoices' : 'purchase-invoices'}/${invoiceId}/line-notes`, { method: 'PATCH', body: JSON.stringify({ notes }) });
}

export interface SalesPricingViewLine {
  id: string; lineNo: number; itemId: string | null; itemName: string | null; chain: string[]; chainCodes?: Array<string | null>; itemCode?: string | null; colorCode?: string | null; colorName: string | null; barcode: string | null;
  quantity: number; unit: string; weightKg: number | null; unitPrice: number; lineTotal: number;
}
export interface SalesLastPrice {
  price: number; unit: string; date: string; invoiceNo: string; level: 1 | 2 | 3;
  materialName: string; dsanName: string; dsanCode: string; colorName: string; colorCode: string;
}
export interface SalesPricingView {
  invoiceId: string; invoiceNo: string; status: string; currency: string; customerName: string; totalAmount: number;
  subtotal: number; discountTotal: number; taxTotal: number; paidAmount: number;
  lines: SalesPricingViewLine[];
  /** آخر سعر بيع معتمد لكل بند (حسب الأولوية: خامة+دسان+لون ← خامة+دسان ← خامة) */
  lastPriceByLine: Record<string, SalesLastPrice>;
}
export interface DraftPricingPayload {
  lines: Array<{ lineId: string; unitPrice: number }>;
  discount?: { mode: 'PERCENT' | 'FIXED'; value: number };
  tax?: { mode: 'PERCENT' | 'FIXED'; value: number };
  saleType?: 'credit' | 'cash';
  note?: string;
}
export async function saveSalesDraftPricing(id: string, body: DraftPricingPayload) {
  return (await apiFetch<{ ok: boolean; data: { subtotal: number; discountTotal: number; taxTotal: number; total: number; paid: number } }>(`/api/sales-invoices/${encodeURIComponent(id)}/draft-pricing`, { method: 'PUT', body: JSON.stringify(body) })).data;
}
export async function getSalesPricingView(id: string): Promise<SalesPricingView> {
  const res = await apiFetch<{ ok: boolean; data: SalesPricingView }>(`/api/sales-invoices/${encodeURIComponent(id)}/pricing-view`);
  return res.data;
}

