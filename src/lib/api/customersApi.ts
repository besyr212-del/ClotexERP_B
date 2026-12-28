import { apiFetch } from './client';

export interface ApiCustomer {
  id: string;
  code: string;
  name: string;
  phone: string;
  email: string | null;
  address: string;
  notes: string;
  telegram_chat_id: string | null;
  telegram_enabled: boolean;
  telegram_label: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  /** مندوب المبيعات (موظف من الموارد البشرية) — اختياري. */
  sales_rep_id?: string | null;
  sales_rep_name?: string | null;
  /** تصنيفات العميل (حريمي/رجالي/…)؛ فارغة = غير مصنف. */
  categories?: Array<{ id: string; name: string }>;
  /** المعلومات المالية لكل عملة — تصل فقط لمن يملك «عرض المعلومات المالية للعملاء». */
  finance?: CustomerCurrencyFinance[];
}

export interface CustomerCurrencyFinance {
  currency: string;
  previousBalance: number;
  ordersValue: number;
  payments: number;
  remaining: number;
}

export interface CustomerPayload {
  name: string;
  code?: string;
  phone?: string;
  email?: string;
  address?: string;
  notes?: string;
  telegramChatId?: string;
  telegramEnabled?: boolean;
  telegramLabel?: string;
  /** undefined = بلا تغيير، null = إزالة المندوب. */
  salesRepId?: string | null;
  /** تصنيفات العميل: غير المُرسَل = بلا تغيير، [] = غير مصنف. */
  categoryIds?: string[];
}

function normalizeCustomerPayload(payload: CustomerPayload): CustomerPayload {
  const text = (value?: string | null) => String(value ?? '').trim();
  const email = text(payload.email);
  const emailValid = !email || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
  return {
    name: text(payload.name),
    code: payload.code !== undefined ? text(payload.code) || undefined : undefined,
    phone: text(payload.phone),
    email: emailValid ? email : '',
    address: text(payload.address),
    notes: text(payload.notes),
    telegramChatId: text(payload.telegramChatId),
    telegramEnabled: Boolean(payload.telegramEnabled),
    telegramLabel: text(payload.telegramLabel),
    ...(payload.salesRepId !== undefined ? { salesRepId: payload.salesRepId } : {}),
    ...(payload.categoryIds !== undefined ? { categoryIds: payload.categoryIds } : {}),
  };
}

export interface CustomersListParams {
  search?: string;
  status?: 'active' | 'inactive';
  /** معرّف المندوب أو none لمن بلا مندوب. */
  salesRepId?: string;
  /** معرّفات تصنيفات و/أو 'none' (غير مصنف) — تُطابَق بـ«أي منها» دون تكرار العميل. */
  categoryIds?: string[];
  /** عملاء عليهم رصيد (يتطلب «عرض المعلومات المالية للعملاء»). */
  debtor?: boolean;
  /** طلب المعلومات المالية بالنتيجة (تُهمَل من الخادم لغير المخوّل). */
  finance?: boolean;
  page?: number;
  pageSize?: number;
}

export interface CustomersListResult {
  data: ApiCustomer[];
  total: number;
  page: number;
  pageSize: number;
  /** هل يحق للمستخدم رؤية المعلومات المالية (قرار الخادم). */
  canSeeFinance?: boolean;
  /** إجماليات كل عملة على كامل النتيجة (للمخوّل فقط). */
  financeTotals?: CustomerFinanceTotal[];
}
/** إجمالي نتيجة البحث بكل عملة: صافي، ومنه ما لنا على العملاء وما لهم علينا. */
export type CustomerFinanceTotal = CustomerCurrencyFinance & { customers: number; owedToUs: number; weOwe: number };

/** the server caps one page at 100 rows; callers asking for more (pickers) get ALL pages merged, never a silent cut. */
const SERVER_MAX_PAGE = 100;
export async function listCustomers(params: CustomersListParams = {}): Promise<CustomersListResult> {
  if ((params.pageSize ?? 0) > SERVER_MAX_PAGE && (params.page ?? 1) === 1) {
    const wanted = params.pageSize!;
    const first = await listCustomers({ ...params, page: 1, pageSize: SERVER_MAX_PAGE });
    const all = [...first.data];
    for (let page = 2; all.length < Math.min(first.total, wanted) && page <= 100; page += 1) {
      const next = await listCustomers({ ...params, page, pageSize: SERVER_MAX_PAGE });
      if (!next.data.length) break;
      all.push(...next.data);
    }
    return { ...first, data: all.slice(0, wanted), page: 1, pageSize: wanted };
  }
  const q = new URLSearchParams();
  if (params.search) q.set('search', params.search);
  if (params.status) q.set('status', params.status);
  if (params.salesRepId) q.set('salesRepId', params.salesRepId);
  if (params.categoryIds?.length) q.set('categoryIds', params.categoryIds.join(','));
  if (params.debtor) q.set('debtor', '1');
  if (params.finance) q.set('finance', '1');
  if (params.page) q.set('page', String(params.page));
  if (params.pageSize) q.set('pageSize', String(params.pageSize));
  const qs = q.toString() ? `?${q}` : '';
  const res = await apiFetch<CustomersListResult & { ok: boolean }>(`/api/customers${qs}`);
  return res;
}

export async function getCustomer(id: string): Promise<ApiCustomer> {
  const res = await apiFetch<{ ok: boolean; data: ApiCustomer }>(`/api/customers/${id}`);
  return res.data;
}

export async function createCustomer(payload: CustomerPayload): Promise<ApiCustomer> {
  const body = normalizeCustomerPayload(payload);
  const res = await apiFetch<{ ok: boolean; data: ApiCustomer }>('/api/customers', {
    method: 'POST',
    body: JSON.stringify(body),
  });
  return res.data;
}

/** يجد/ينشئ سجل عميل مطابق لمورّد — لاستخدامه بفاتورة بيع عند اختيار مورّد
 * من خانة "الجهة" الموحّدة لا يملك سجل عميل بعد. */
export async function findOrCreateCustomerFromSupplier(
  supplierId: string,
): Promise<{ id: string; code: string; name: string; created: boolean }> {
  const res = await apiFetch<{ ok: boolean; data: { id: string; code: string; name: string; created: boolean } }>(
    `/api/customers/from-supplier/${supplierId}`,
    { method: 'POST' },
  );
  return res.data;
}

export async function importCustomerStatement(payload: {
  fileName: string;
  customerName: string;
  orderDate: string;
  currencyCode: string;
  cashboxId?: string | null;
  saleLines: Array<{
    date: string;
    originalDateValue?: string;
    dateParseSource?: string;
    materialName: string;
    quantity: number;
    rolls: number;
    city: string;
    unitPrice: number;
    total: number;
    note: string;
  }>;
  payments: Array<{ date: string; originalDateValue?: string; dateParseSource?: string; amount: number; kind: 'payment' | 'return'; rawLabel: string }>;
  returnPayments: Array<{ date: string; originalDateValue?: string; dateParseSource?: string; amount: number; kind: 'payment' | 'return'; rawLabel: string }>;
  sheetBalance: number | null;
  computedSalesTotal: number;
  paymentsTotal: number;
  returnsTotal: number;
  computedBalance: number;
  balanceDifference: number;
}) {
  return apiFetch<{
    ok: boolean;
    data: {
      customer: ApiCustomer;
      invoiceNo: string;
      createdInvoice: boolean;
      createdReceipts: number;
      createdCredits: number;
      createdAdjustment: boolean;
      referenceNo: string;
    };
  }>('/api/customers/import-statement', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updateCustomer(id: string, payload: CustomerPayload): Promise<ApiCustomer> {
  const body = normalizeCustomerPayload(payload);
  const res = await apiFetch<{ ok: boolean; data: ApiCustomer }>(`/api/customers/${id}`, {
    method: 'PUT',
    body: JSON.stringify(body),
  });
  return res.data;
}

export async function toggleCustomerStatus(id: string): Promise<{ id: string; is_active: boolean }> {
  const res = await apiFetch<{ ok: boolean; data: { id: string; is_active: boolean } }>(
    `/api/customers/${id}/toggle-status`,
    { method: 'PATCH' },
  );
  return res.data;
}

export interface CustomerPurgePreviewDto {
  customer: { id: string; code: string; name: string };
  counts: {
    salesInvoicesDraft: number;
    salesInvoicesConfirmed: number;
    salesInvoicesVoided: number;
    vouchersActive: number;
    returnInvoicesActive: number;
    customerOrders: number;
  };
  closingBalance: number;
  warnings: string[];
}

export interface CustomerPurgeSummaryDto {
  voidedSalesInvoices: number;
  deletedDraftSalesInvoices: number;
  cancelledVouchers: number;
  cancelledReturnInvoices: number;
  deletedSalesInvoices: number;
  deletedVouchers: number;
  deletedReturnInvoices: number;
  deletedCustomerOrders: number;
  deletedJournalEntries: number;
  deletedCashboxMovements: number;
}

export async function previewCustomerPurge(id: string): Promise<CustomerPurgePreviewDto> {
  const res = await apiFetch<{ ok: boolean; data: CustomerPurgePreviewDto }>(
    `/api/customers/${encodeURIComponent(id)}/purge-preview`,
  );
  return res.data;
}

export async function deleteCustomerAccount(id: string): Promise<CustomerPurgeSummaryDto> {
  const res = await apiFetch<{ ok: boolean; data: CustomerPurgeSummaryDto; message?: string }>(
    `/api/customers/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
  return res.data;
}

export interface SalesRepCandidate { id: string; full_name: string; phone?: string | null; notes?: string | null; is_active?: boolean }

/** مندوبو المبيعات النشطون (قائمة مستقلة). */
export async function listSalesReps(): Promise<SalesRepCandidate[]> {
  const res = await apiFetch<{ ok: boolean; data: SalesRepCandidate[] }>('/api/customers/sales-reps');
  return res.data;
}

/** إضافة مندوب مبيعات (قائمة مستقلة عن الموارد البشرية). */
export async function createSalesRep(fullName: string, phone?: string): Promise<SalesRepCandidate> {
  const res = await apiFetch<{ ok: boolean; data: SalesRepCandidate }>('/api/customers/sales-reps', { method: 'POST', body: JSON.stringify({ fullName, phone: phone || null }) });
  return res.data;
}

// ───── تصنيفات العملاء ─────
export interface CustomerCategory { id: string; name: string; sortOrder: number; isActive: boolean; count: number }
export interface CustomerCategoriesResult { categories: CustomerCategory[]; unclassified: number; total: number }

export async function listCustomerCategories(): Promise<CustomerCategoriesResult> {
  const res = await apiFetch<{ ok: boolean; data: CustomerCategoriesResult }>('/api/customers/categories');
  return res.data;
}
export async function createCustomerCategory(name: string): Promise<void> {
  await apiFetch('/api/customers/categories', { method: 'POST', body: JSON.stringify({ name }) });
}
export async function updateCustomerCategory(id: string, patch: { name?: string; isActive?: boolean }): Promise<void> {
  await apiFetch(`/api/customers/categories/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(patch) });
}
export async function setCustomerCategories(customerId: string, categoryIds: string[]): Promise<void> {
  await apiFetch(`/api/customers/${encodeURIComponent(customerId)}/categories`, { method: 'PUT', body: JSON.stringify({ categoryIds }) });
}
export async function bulkAssignCustomerCategories(input: {
  customerIds?: string[];
  filters?: { search?: string; status?: string; salesRepId?: string; categoryIds?: string[] };
  categoryIds: string[];
  mode: 'set' | 'add';
}): Promise<{ matched: number; changed: number }> {
  const res = await apiFetch<{ ok: boolean; data: { matched: number; changed: number } }>('/api/customers/categories/bulk-assign', { method: 'POST', body: JSON.stringify(input) });
  return res.data;
}

// ───── بيانات الطباعة/التصدير (نطاق: الكل / نتيجة التصفية / المحدّدون) ─────
export type RegisterScope = 'all' | 'filtered' | 'selected';
export interface RegisterPrintRow {
  id: string; code: string; name: string; phone: string | null; address: string | null; notes: string | null; email: string | null;
  isActive: boolean; salesRepName: string | null; categories: Array<{ id: string; name: string }>;
  finance?: CustomerCurrencyFinance[];
}
export interface RegisterPrintData {
  rows: RegisterPrintRow[]; total: number; branchName: string; generatedAt: string;
  financeTotals?: Array<CustomerCurrencyFinance & { customers: number }>;
}
export async function fetchRegisterData(kind: 'print' | 'export', input: {
  scope: RegisterScope;
  filters?: { search?: string; status?: string; salesRepId?: string; categoryIds?: string[]; debtor?: boolean };
  ids?: string[];
  includeFinance?: boolean;
}): Promise<RegisterPrintData> {
  const res = await apiFetch<{ ok: boolean; data: RegisterPrintData }>(`/api/customers/register/${kind}`, { method: 'POST', body: JSON.stringify(input) });
  return res.data;
}
