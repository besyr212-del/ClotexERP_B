import { apiFetch } from './client';
import type { AccountStatement } from './accountsApi';

export interface TbLine { accountId: string; code: string; name: string; level: number; isPosting: boolean; currency: string; openingDebit: number; openingCredit: number; periodDebit: number; periodCredit: number; closingDebit: number; closingCredit: number }
export interface TbTotal { currency: string; openingDebit: number; openingCredit: number; periodDebit: number; periodCredit: number; closingDebit: number; closingCredit: number; balanced: boolean }
export interface IncomeLine { code: string; name: string; amount: number }
export interface IncomeCurrency { currency: string; sales: IncomeLine[]; salesDeductions: IncomeLine[]; netSales: number; costOfSales: IncomeLine[]; totalCostOfSales: number; grossProfit: number; operatingExpenses: IncomeLine[]; totalOperatingExpenses: number; operatingResult: number; otherIncome: IncomeLine[]; otherExpenses: IncomeLine[]; netResult: number }
export interface IncomeStatement { currencies: IncomeCurrency[]; coverage: { salesInvoices: number; withoutJournal: number; withoutCogs: number }; warnings: string[]; knownGaps: string[]; complete: boolean; statusLabel: string }
export interface Period { fromDate?: string; toDate?: string; currency?: string }

const qs = (o: object) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(o as Record<string, string | undefined>)) if (v) p.set(k, v); const s = p.toString(); return s ? `?${s}` : ''; };
export const fetchTrialBalance = async (f: Period & { mode?: 'detail' | 'tree' }) => (await apiFetch<{ ok: boolean; data: { rows: TbLine[]; totals: TbTotal[] } }>(`/api/accounting-reports/trial-balance${qs(f)}`)).data;
export const fetchIncomeStatement = async (f: Period) => (await apiFetch<{ ok: boolean; data: IncomeStatement }>(`/api/accounting-reports/income-statement${qs(f)}`)).data;
export const fetchGeneralLedger = async (f: Period & { accountId?: string; search?: string }) => (await apiFetch<{ ok: boolean; data: { truncated: boolean; note?: string; accounts: AccountStatement[] } }>(`/api/accounting-reports/general-ledger${qs(f)}`)).data;
export const fetchGroupBalances = async (id: string) => (await apiFetch<{ ok: boolean; data: { group: { id: string; code: string; name: string }; accounts: Array<{ id: string; code: string; name: string; isActive: boolean; byCurrency: Record<string, { debit: number; credit: number; balance: number }> }> } }>(`/api/accounts-tree/balances/group/${id}`)).data;

export interface EntrySource {
  entry: { id: string; entryNo: string; date: string | null; description: string | null; sourceType: string; sourceId: string | null; status: string; createdAt: string; createdBy: string | null };
  lines: Array<{ code: string; name: string; debit: number; credit: number; currency: string; description: string | null; partyType: string | null }>;
  summary: { docNo: string | null; date: string | null; party: string | null; amount: number | null; currency: string | null; status: string | null; description: string | null; openPath: string | null } | null;
}
export const fetchEntrySource = async (entryId: string) => (await apiFetch<{ ok: boolean; data: EntrySource }>(`/api/accounting-reports/entry/${entryId}`)).data;
