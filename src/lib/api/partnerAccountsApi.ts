import { apiFetch } from './client';

export type PartnerKind = 'PARTNER' | 'MANAGEMENT' | 'FINANCER';
export type PartnerClassification = 'EQUITY_CURRENT' | 'MANAGEMENT_CURRENT' | 'LOAN';
export type PartnerTxnType = 'OPENING' | 'COMPANY_EXPENSE_BY_PARTNER' | 'TRANSFER' | 'PROFIT_ALLOCATION' | 'ADJUSTMENT';

export interface PartnerAccount {
  id: string; code: string; name: string; kind: PartnerKind; classification: PartnerClassification;
  glAccountId: string; glAccountCode: string | null; glAccountName: string | null;
  phone: string | null; ownershipPercent: number | null; notes: string | null; isActive: boolean; createdAt: string;
  /** موجب = للشريك (دائن)، سالب = على الشريك (مدين) — لكل عملة */
  balances: Record<string, number>;
}

export interface PartnerSummary {
  byCurrency: Record<string, {
    toPartners: number; byPartners: number; net: number;
    byKind: Record<string, { toPartners: number; byPartners: number }>;
    byClassification: Record<string, { toPartners: number; byPartners: number }>;
  }>;
}

export interface PartnerStatementRow {
  date: string; entryNo: string; reference: string; sourceType: string; description: string; currency: string;
  debit: number; credit: number; balance: number;
}
export interface PartnerStatement {
  partner: PartnerAccount; from: string | null; to: string | null; currencies: string[];
  opening: Record<string, number>; rows: PartnerStatementRow[];
  totals: Record<string, { debit: number; credit: number; closing: number }>;
}

export interface PartnerTxn {
  id: string; txnNo: string; txnType: PartnerTxnType; partnerId: string; partnerName: string;
  counterPartnerId: string | null; counterPartnerName: string | null; counterGlAccountId: string | null; counterGlAccountName: string | null;
  direction: 'CREDIT' | 'DEBIT'; amount: number; currencyCode: string; txnDate: string;
  description: string | null; referenceNo: string | null; decisionRef: string | null;
  status: 'DRAFT' | 'POSTED' | 'CANCELLED'; createdAt: string; cancelReason: string | null;
}

export interface PartnerTxnPayload {
  clientRequestId?: string | null;
  txnType: PartnerTxnType; partnerId: string; counterPartnerId?: string | null; counterGlAccountId?: string | null;
  direction?: 'CREDIT' | 'DEBIT'; amount: number; currencyCode: string; txnDate?: string;
  description?: string | null; referenceNo?: string | null; decisionRef?: string | null;
}

const qs = (o: Record<string, string | undefined>) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(o)) if (v) p.set(k, v);
  const s = p.toString();
  return s ? `?${s}` : '';
};
const json = (method: string, body: unknown) => ({ method, body: JSON.stringify(body) });
const B = '/api/partner-accounts';

export const listPartnerAccounts = (f: { kind?: string; search?: string; active?: string } = {}) =>
  apiFetch<{ ok: boolean; data: PartnerAccount[] }>(`${B}${qs(f)}`);
export const getPartnersSummary = (kind?: string) => apiFetch<{ ok: boolean; data: PartnerSummary }>(`${B}/summary${qs({ kind })}`);
export const createPartnerAccount = (p: { name: string; kind: PartnerKind; classification?: 'EQUITY_CURRENT' | 'LOAN'; phone?: string | null; ownershipPercent?: number | null; notes?: string | null }) =>
  apiFetch<{ ok: boolean; data: PartnerAccount }>(B, json('POST', p));
export const updatePartnerAccount = (id: string, p: { name?: string; phone?: string | null; ownershipPercent?: number | null; notes?: string | null; isActive?: boolean }) =>
  apiFetch<{ ok: boolean; data: PartnerAccount }>(`${B}/${id}`, json('PATCH', p));
export const getPartnerStatement = (id: string, f: { from?: string; to?: string; currency?: string } = {}, mode: '' | '/print' | '/export' = '') =>
  apiFetch<{ ok: boolean; data: PartnerStatement }>(`${B}/${id}/statement${mode}${qs(f)}`);
export const listPartnerTxns = (f: { partnerId?: string; status?: string; type?: string; from?: string; to?: string } = {}) =>
  apiFetch<{ ok: boolean; data: PartnerTxn[] }>(`${B}/transactions${qs(f)}`);
export const createPartnerTxn = (p: PartnerTxnPayload) => apiFetch<{ ok: boolean; data: PartnerTxn }>(`${B}/transactions`, json('POST', p));
export const approvePartnerTxn = (id: string) => apiFetch<{ ok: boolean; data: PartnerTxn }>(`${B}/transactions/${id}/approve`, json('POST', {}));
export const cancelPartnerTxn = (id: string, reason: string) => apiFetch<{ ok: boolean; data: PartnerTxn }>(`${B}/transactions/${id}/cancel`, json('POST', { reason }));
