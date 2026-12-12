import { apiFetch } from './client';
import type { AuditEntry } from '../../components/accounts/AuditTrailModal';

export interface CustodyRow {
  id: string; custodyNo: string; holderName: string; holderType: 'EMPLOYEE' | 'EXTERNAL'; purpose: string; department: string | null; currency: string; status: 'DRAFT' | 'OPEN' | 'CLOSED' | 'CANCELLED';
  expectedSettlementDate: string | null; createdAt: string; glAccountId: string; disbursed: number; returned: number; settled: number; balance: number; overdue: boolean;
}
export interface HolderOption { holderType: 'EMPLOYEE' | 'EXTERNAL'; id: string; code: string; name: string; phone: string | null; note: string | null }
export interface SettlementLine { id: string; invoice_id: string | null; line_no: number; kind: 'EXPENSE' | 'SUPPLIER_INVOICE' | 'LINK_ONLY'; amount: string; account_name: string | null; account_code: string | null; invoice_no: string | null; supplier_name: string | null; document_ref: string | null; description: string | null }
export interface CustodyDetail {
  custody: Record<string, any> & { balance: { disbursed: number; returned: number; settled: number; balance: number; draftSettlements: number } };
  movements: Array<{ id: string; kind: 'DISBURSEMENT' | 'RETURN'; amount: string; movement_date: string; status: string; voucher_no: string | null; cashbox_name: string | null; voucher_id: string | null; reversal_reason: string | null }>;
  settlements: Array<{ id: string; settlement_no: string; settlement_date: string; status: string; total_amount: string; excess_amount: string; notes: string | null; reversal_reason: string | null; lines: SettlementLine[] }>;
  due: { accountId: string | null; code: string | null; name: string | null; excessThisCustody: number; holderBalance: number };
  attachments: Array<{ id: string; settlement_id: string | null; file_name: string; content_type: string; created_at: string }>;
  audit: AuditEntry[];
}
export interface PersonBalance { holderName: string; holderType: string; glAccountId: string; byCurrency: Record<string, { openCount: number; balance: number; overdueBalance: number }>; ledger: Record<string, number>; reconciled: boolean }
export interface CustodySummary { byCurrency: Record<string, { openCount: number; overdueCount: number; openBalance: number; overdueBalance: number }>; closedCount: number }
export interface InvoiceOption { id: string; invoice_no: string; invoice_date: string; total_amount: string; remaining_amount: string; currency_code: string; supplier_name: string | null }

const j = <T,>(r: { ok: boolean; data: T }) => r.data;
const post = (path: string, b: unknown = {}) => apiFetch<{ ok: boolean; data?: any }>(path, { method: 'POST', body: JSON.stringify(b) });

export const custodyStatusLabel: Record<string, string> = { DRAFT: 'مسودة (لم تُصرف)', OPEN: 'مفتوحة', CLOSED: 'مقفلة', CANCELLED: 'ملغاة' };
export const settlementStatusLabel: Record<string, string> = { DRAFT: 'مسودة', APPROVED: 'معتمدة', REVERSED: 'معكوسة', CANCELLED: 'ملغاة' };

export const listCustodies = async (f: { status?: string; overdue?: boolean; search?: string; holderId?: string } = {}) => {
  const qs = new URLSearchParams(); if (f.status) qs.set('status', f.status); if (f.overdue) qs.set('overdue', '1'); if (f.search) qs.set('search', f.search); if (f.holderId) qs.set('holderId', f.holderId);
  return j(await apiFetch<{ ok: boolean; data: CustodyRow[] }>(`/api/custody${qs.toString() ? `?${qs}` : ''}`));
};
export const custodySummary = async () => j(await apiFetch<{ ok: boolean; data: CustodySummary }>('/api/custody/summary'));
export const custodyDetail = async (id: string) => j(await apiFetch<{ ok: boolean; data: CustodyDetail }>(`/api/custody/${id}`));
export const searchHolders = async (q: string) => j(await apiFetch<{ ok: boolean; data: { employees: HolderOption[]; externals: HolderOption[] } }>(`/api/custody/holders/search?q=${encodeURIComponent(q)}`));
export const createPerson = async (b: { name: string; phone?: string | null; relationType?: string | null; notes?: string | null }) => j(await post('/api/custody/persons', b) as { ok: boolean; data: { id: string } });
export const personBalances = async () => j(await apiFetch<{ ok: boolean; data: PersonBalance[] }>('/api/custody/reports/by-person'));
export const purposeReport = async () => j(await apiFetch<{ ok: boolean; data: Array<{ key: string; department: string | null; purpose: string; currency: string; count: number; balance: number }> }>('/api/custody/reports/by-purpose'));
export const createCustody = async (b: { holder: { type: 'EMPLOYEE' | 'EXTERNAL'; id: string }; purpose: string; department?: string | null; currencyCode: string; expectedSettlementDate?: string | null; notes?: string | null; purchasing?: boolean }) =>
  j(await post('/api/custody', b) as { ok: boolean; data: { id: string; custodyNo: string } });
export const disburseCustody = (id: string, b: { cashboxId: string; amount: number; date?: string; notes?: string | null }) => post(`/api/custody/${id}/disburse`, b);
export const returnRemaining = (id: string, b: { cashboxId: string; amount: number; date?: string; notes?: string | null }) => post(`/api/custody/${id}/return`, b);
export const closeCustody = (id: string) => post(`/api/custody/${id}/close`);
export const reopenCustody = (id: string, reason: string) => post(`/api/custody/${id}/reopen`, { reason });
export const cancelCustody = (id: string, reason: string) => post(`/api/custody/${id}/cancel`, { reason });
export const reverseCustodyMovement = (id: string, mid: string, reason: string) => post(`/api/custody/${id}/movements/${mid}/cancel`, { reason });
export const custodyInvoices = async (id: string, q: string) => j(await apiFetch<{ ok: boolean; data: InvoiceOption[] }>(`/api/custody/${id}/invoices?q=${encodeURIComponent(q)}`));
export const invoiceCheck = async (id: string, invoiceId: string) => j(await apiFetch<{ ok: boolean; data: Record<string, any> }>(`/api/custody/${id}/invoice-check/${invoiceId}`));
export const addCustodyAttachment = (id: string, b: { settlementId?: string | null; fileName: string; contentType: string; data: string }) => post(`/api/custody/${id}/attachments`, b);
export const getCustodyAttachment = async (id: string, mid: string) => j(await apiFetch<{ ok: boolean; data: { file_name: string; content_type: string; data: string } }>(`/api/custody/${id}/attachments/${mid}`));
export const createSettlement = async (b: { custodyId: string; date?: string; notes?: string | null; lines: Array<{ kind: 'EXPENSE' | 'SUPPLIER_INVOICE' | 'LINK_ONLY'; amount: number; glAccountId?: string | null; purchaseInvoiceId?: string | null; documentRef?: string | null; description?: string | null }> }) =>
  j(await post('/api/custody-settlements', b) as { ok: boolean; data: { id: string; settlementNo: string; total: number; expectedExcess: number } });
export const approveSettlement = (id: string) => post(`/api/custody-settlements/${id}/approve`);
export const cancelSettlement = (id: string, reason: string) => post(`/api/custody-settlements/${id}/cancel`, { reason });
