import { apiFetch } from './client';

export interface PartyStatementRow {
  date: string;
  type: string;
  typeLabel: string;
  documentNo: string;
  /** رقم القيد: لسطر فاتورة المصنعية فقط، لأن رقم المستند فيه رقم الفاتورة. */
  entryNo?: string;
  description: string;
  debit: number;
  credit: number;
  balance: number;
  debitOriginal?: number;
  creditOriginal?: number;
  currency: string;
  sourceType: string;
  sourceId: string;
  status: string;
  notes: string | null;
  /** N-0244: رصيد افتتاحي / حركة تاريخية مستوردة / حركة فعلية بالنظام. */
  origin?: 'OPENING' | 'HISTORICAL' | 'ACTUAL';
  /** تاريخ الترحيل الفعلي إن اختلف عن التاريخ الأصلي المعروض. */
  postedDate?: string | null;
  /** دفعة ارتجعت شيكاتها كلها: لا تُحسب «آخر دفعة». */
  isReturnedCheckReceipt?: boolean;
}

/** N-0244: «كامل الفترة» (افتراضي) أو «فترة مخصصة». */
export type StatementPeriodMode = 'full' | 'custom';

export interface PartyStatementPeriod {
  from: string | null;
  to: string | null;
  mode?: StatementPeriodMode;
  firstMovementDate?: string | null;
  lastMovementDate?: string | null;
}

export interface PartyStatementRange {
  firstMovementDate: string | null;
  firstOpeningDate: string | null;
  lastMovementDate: string | null;
  fullFrom: string;
  fullTo: string;
  currencies: string[];
  rowCount: number;
}

export interface PartyStatementParty {
  id: string;
  code?: string | null;
  name: string;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  telegram_chat_id?: string | null;
  telegram_enabled?: boolean;
  telegram_label?: string | null;
}

export interface PendingCheck {
  checkId: string; checkNo: string; bankName: string; dueDate: string; status: string;
  voucherNo: string; currency: string; amount: number; amountUsd: number;
}

export interface PartyStatementData {
  customer?: PartyStatementParty;
  supplier?: PartyStatementParty;
  period: PartyStatementPeriod;
  openingBalance: number;
  rows: PartyStatementRow[];
  totals: {
    debit: number;
    credit: number;
    closingBalance: number;
    /** شيكات قيد التحصيل (مخصومة من الرصيد أصلاً) وإجمالي التعرض المالي. */
    pendingChecksTotal?: number;
    expectedBalance?: number;
  };
  pendingChecks?: PendingCheck[];
}

type StatementQueryParams = { fromDate?: string; toDate?: string; currency?: string; period?: StatementPeriodMode };

function buildStatementQuery(params: StatementQueryParams) {
  const q = new URLSearchParams();
  if (params.period === 'full') q.set('period', 'full');
  if (params.fromDate) q.set('fromDate', params.fromDate);
  if (params.toDate) q.set('toDate', params.toDate);
  if (params.currency) q.set('currency', params.currency);
  return q.toString() ? `?${q}` : '';
}

export async function getCustomerStatement(
  customerId: string,
  params: StatementQueryParams,
) {
  return apiFetch<{ ok: boolean; data: PartyStatementData }>(
    `/api/customers/${customerId}/statement${buildStatementQuery(params)}`,
  );
}

export async function getSupplierStatement(
  supplierId: string,
  params: StatementQueryParams,
) {
  return apiFetch<{ ok: boolean; data: PartyStatementData }>(
    `/api/suppliers/${supplierId}/statement${buildStatementQuery(params)}`,
  );
}

export interface ServiceInvoiceLineDetail {
  lineId: string; jobNo: string; dyePaperNo: string | null; receivedAt: string | null;
  fabricId: string | null; fabricName: string | null; designCode: string | null; internalCode: string | null;
  colors: string; colorCodes: string; service: string; pricingUnit: string;
  rolls: number; qty: number; unitPrice: number; total: number; currency: string | null;
  physicalRolls: number; physicalMeters: number; physicalKg: number;
}
export interface ServiceInvoiceDetail {
  invoiceId: string; invoiceNo: string; supplierInvoiceNo: string; supplierInvoiceDate: string; currency: string;
  entryNo: string | null; subtotal: number; discountAmount: number; taxAmount: number; total: number; status: string;
  revisionNo?: number; laterAdjustments?: number; adjustments?: Array<{ revisionNo: number; entryNo: string | null; entryDate: string | null; amount: number; reason: string }>;
  lines: ServiceInvoiceLineDetail[];
}
/** تفاصيل فواتير الخدمات المصنعية المرحّلة داخل كشف المورد (قراءة فقط). */
export async function getSupplierServiceInvoiceDetails(supplierId: string, params: { fromDate?: string; toDate?: string }) {
  return apiFetch<{ ok: boolean; data: ServiceInvoiceDetail[] }>(
    `/api/suppliers/${supplierId}/service-invoice-details${buildStatementByCurrencyQuery(params)}`,
  );
}

/** سياسة العملات (بشير) — البند 2: رصيد مستقل لكل عملة فعلية للعميل/المورّد. */
export interface PartyStatementByCurrencyEntry {
  currency: string;
  openingBalance: number;
  rows: PartyStatementRow[];
  totals: {
    debit: number;
    credit: number;
    closingBalance: number;
    pendingChecksTotal?: number;
    expectedBalance?: number;
  };
  pendingChecks?: PendingCheck[];
}

export interface PartyStatementByCurrencyData {
  customer?: PartyStatementParty;
  supplier?: PartyStatementParty;
  period: PartyStatementPeriod;
  byCurrency: PartyStatementByCurrencyEntry[];
}

function buildStatementByCurrencyQuery(params: { fromDate?: string; toDate?: string; period?: StatementPeriodMode }) {
  const q = new URLSearchParams();
  if (params.period === 'full') q.set('period', 'full');
  if (params.fromDate) q.set('fromDate', params.fromDate);
  if (params.toDate) q.set('toDate', params.toDate);
  return q.toString() ? `?${q}` : '';
}

export async function getCustomerStatementByCurrency(
  customerId: string,
  params: { fromDate?: string; toDate?: string; period?: StatementPeriodMode },
) {
  return apiFetch<{ ok: boolean; data: PartyStatementByCurrencyData }>(
    `/api/customers/${customerId}/statement-by-currency${buildStatementByCurrencyQuery(params)}`,
  );
}

export async function getSupplierStatementByCurrency(
  supplierId: string,
  params: { fromDate?: string; toDate?: string; period?: StatementPeriodMode },
) {
  return apiFetch<{ ok: boolean; data: PartyStatementByCurrencyData }>(
    `/api/suppliers/${supplierId}/statement-by-currency${buildStatementByCurrencyQuery(params)}`,
  );
}

/** N-0244: نطاق «كامل الفترة» لطرف (أقدم حركة بتاريخها الأصلي حتى اليوم) وعملاته الفعلية. */
export async function getPartyStatementRange(kind: 'customer' | 'supplier', partyId: string, currency?: string) {
  const q = currency ? `?currency=${encodeURIComponent(currency)}` : '';
  return apiFetch<{ ok: boolean; data: PartyStatementRange }>(`/api/${kind === 'customer' ? 'customers' : 'suppliers'}/${partyId}/statement-range${q}`);
}

/** N-0244: نطاقات «كامل الفترة» لعدة أطراف (التصدير الجماعي) — طلب واحد لكل 200 طرف. */
export async function getPartyStatementRanges(kind: 'customer' | 'supplier', partyIds: string[]) {
  const out: Array<PartyStatementRange & { partyId: string }> = [];
  for (let i = 0; i < partyIds.length; i += 200) {
    const res = await apiFetch<{ ok: boolean; data: Array<PartyStatementRange & { partyId: string }> }>(
      `/api/${kind === 'customer' ? 'customers' : 'suppliers'}/statement-ranges`,
      { method: 'POST', body: JSON.stringify({ ids: partyIds.slice(i, i + 200) }) },
    );
    out.push(...res.data);
  }
  return out;
}
