import { mergePages, SERVER_MAX_PAGE } from './pagedAll';
import { apiFetch } from './client';
import type { SalesInvoiceLinePayload, SalesInvoiceCreatePayload } from './salesInvoicesApi';

export type PurchaseInvoiceLinePayload = SalesInvoiceLinePayload;

export type PurchaseInvoiceCreatePayload = Omit<SalesInvoiceCreatePayload, 'customerId'> & {
  /** «استلام عبر المخزن»: لا تُنشئ الفاتورة أتواباً/دفعات؛ يستلمها المخزن لاحقاً (كامل أو دفعات). */
  receiveViaWarehouse?: boolean;
  supplierId: string;
  supplierInvoiceNo?: string | null;
};

export interface PurchaseInvoiceListParams {
  search?: string;
  dateFrom?: string;
  dateTo?: string;
  supplierId?: string;
  documentStatus?: string;
  pricingState?: string;
  page?: number;
  pageSize?: number;
}

export interface PurchaseInvoiceListResponse {
  ok: boolean;
  rows: Record<string, unknown>[];
  total: number;
  page: number;
  pageSize: number;
  counts?: { needsPricing: number };
}

export async function listPurchaseInvoices(params: PurchaseInvoiceListParams = {}): Promise<PurchaseInvoiceListResponse> {
  if ((params.pageSize ?? 0) > SERVER_MAX_PAGE && (params.page ?? 1) === 1) {
    return mergePages((page, pageSize) => listPurchaseInvoices({ ...params, page, pageSize }) as never, params.pageSize!) as never;
  }
  const q = new URLSearchParams();
  if (params.search) q.set('search', params.search);
  if (params.dateFrom) q.set('dateFrom', params.dateFrom);
  if (params.dateTo) q.set('dateTo', params.dateTo);
  if (params.supplierId) q.set('supplierId', params.supplierId);
  if (params.documentStatus) q.set('documentStatus', params.documentStatus);
  if (params.pricingState) q.set('pricingState', params.pricingState);
  if (params.page) q.set('page', String(params.page));
  if (params.pageSize) q.set('pageSize', String(params.pageSize));
  const qs = q.toString() ? `?${q}` : '';
  return apiFetch<PurchaseInvoiceListResponse>(`/api/purchase-invoices${qs}`);
}

export async function getPurchaseInvoice(id: string): Promise<{
  ok: boolean;
  data: { header: Record<string, unknown>; lines: Record<string, unknown>[] };
}> {
  return apiFetch(`/api/purchase-invoices/${id}`);
}

export async function createPurchaseInvoice(
  payload: PurchaseInvoiceCreatePayload,
): Promise<{ ok: boolean; data: { id: string; invoiceNo: string; documentStatus: string } }> {
  return apiFetch(`/api/purchase-invoices`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updatePurchaseInvoice(
  id: string,
  partial: Partial<PurchaseInvoiceCreatePayload>,
): Promise<{ ok: boolean }> {
  return apiFetch(`/api/purchase-invoices/${id}`, {
    method: 'PUT',
    body: JSON.stringify(partial),
  });
}

export async function deletePurchaseInvoice(id: string): Promise<{ ok: boolean }> {
  return apiFetch(`/api/purchase-invoices/${id}`, { method: 'DELETE' });
}

export async function purgeVoidedPurchaseInvoice(id: string): Promise<{
  ok: boolean;
  data: { invoiceNo: string; rollsDeactivated?: number };
}> {
  return apiFetch(`/api/purchase-invoices/${id}/purge`, { method: 'DELETE' });
}

export async function repairStalePurchaseInvoiceRolls(body?: {
  invoiceNos?: string[];
}): Promise<{
  ok: boolean;
  data: { deactivated: number; barcodes: string[]; skippedSold: number; barcodesReleased?: string[] };
}> {
  return apiFetch(`/api/purchase-invoices/repair-stale-rolls`, {
    method: 'POST',
    body: JSON.stringify(body ?? {}),
  });
}

export async function confirmPurchaseInvoice(
  id: string,
  body?: { cashboxId?: string | null; partyNameForVoucher?: string | null },
): Promise<{ ok: boolean }> {
  return apiFetch(`/api/purchase-invoices/${id}/confirm`, {
    method: 'POST',
    body: JSON.stringify(body ?? {}),
  });
}

export async function voidPurchaseInvoice(id: string): Promise<{ ok: boolean }> {
  return apiFetch(`/api/purchase-invoices/${id}/void`, { method: 'POST', body: JSON.stringify({}) });
}

export type PurchaseInvoiceEditEligibility = {
  editable: boolean;
  documentStatus: string;
  blocks: Array<{ rollId: string; barcode: string; reason: string }>;
};

export async function getPurchaseInvoiceEditEligibility(id: string): Promise<{
  ok: boolean;
  data: PurchaseInvoiceEditEligibility;
}> {
  return apiFetch(`/api/purchase-invoices/${id}/edit-eligibility`);
}

export async function updatePurchaseInvoiceConfirmed(
  id: string,
  partial: Partial<PurchaseInvoiceCreatePayload>,
): Promise<{ ok: boolean }> {
  return apiFetch(`/api/purchase-invoices/${id}/confirmed`, {
    method: 'PUT',
    body: JSON.stringify(partial),
  });
}

export async function getPurchasePricingView(id: string): Promise<import('./salesInvoicesApi').SalesPricingView> {
  const res = await apiFetch<{ ok: boolean; data: import('./salesInvoicesApi').SalesPricingView }>(`/api/purchase-invoices/${encodeURIComponent(id)}/pricing-view`);
  return res.data;
}
export async function savePurchaseDraftPricing(id: string, body: Omit<import('./salesInvoicesApi').DraftPricingPayload, 'saleType'>) {
  return (await apiFetch<{ ok: boolean; data: { subtotal: number; discountTotal: number; taxTotal: number; total: number; paid: number } }>(`/api/purchase-invoices/${encodeURIComponent(id)}/draft-pricing`, { method: 'PUT', body: JSON.stringify(body) })).data;
}
