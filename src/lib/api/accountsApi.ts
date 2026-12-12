import { apiFetch } from './client';

export type GlAccountType = 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE';
export type CcyBalance = Record<string, { debit: number; credit: number; balance: number }>;
export interface AccountNode {
  id: string; code: string; name: string; parentId: string | null; type: GlAccountType; isPosting: boolean; isActive: boolean; voucherUsable: boolean;
  systemKey: string | null; role: string | null; description: string | null; hasMovements: boolean; childCount: number; byCurrency?: CcyBalance;
}
export interface StatementRow {
  date: string; entryNo: string; entryId: string; sourceType: string; typeLabel: string; description: string; documentNo: string; sourceId: string | null;
  voucherId: string | null; debit: number; credit: number; balance: number; currency: string; accountId: string; accountLabel: string;
}
export interface AccountStatement {
  account: { id: string; code: string; name: string; type: GlAccountType; isPosting: boolean; isGroup: boolean; includedAccounts: number };
  opening: Record<string, number>; rows: StatementRow[]; totals: Record<string, { debit: number; credit: number }>; closing: Record<string, number>; truncated: boolean; note: string | null;
}
export interface UsableAccount { id: string; code: string; name: string; type: string; path: string }

const j = <T,>(r: { ok: boolean; data: T }) => r.data;
export const accountTypeLabel: Record<GlAccountType, string> = { ASSET: 'أصول', LIABILITY: 'خصوم', EQUITY: 'حقوق ملكية', REVENUE: 'إيرادات', EXPENSE: 'مصروفات' };

export const fetchAccountTree = async (asOf?: string) => j(await apiFetch<{ ok: boolean; data: AccountNode[] }>(`/api/accounts-tree/balances/tree${asOf ? `?asOf=${asOf}` : ''}`));
export const fetchAccountStructure = async () => j(await apiFetch<{ ok: boolean; data: AccountNode[] }>('/api/accounts-tree/structure'));
export const fetchAccountStatement = async (id: string, f: { dateFrom?: string; dateTo?: string; currency?: string; sourceType?: string; search?: string }, mode: '' | '/print' | '/export' = '') => {
  const qs = new URLSearchParams(Object.entries(f).filter(([, v]) => v) as [string, string][]).toString();
  return j(await apiFetch<{ ok: boolean; data: AccountStatement }>(`/api/accounts-tree/statement/${id}${mode}${qs ? `?${qs}` : ''}`));
};
export const fetchUsableAccounts = async () => j(await apiFetch<{ ok: boolean; data: UsableAccount[] }>('/api/accounts-tree/usable'));
export const createGlAccount = async (b: { parentId?: string | null; code?: string | null; name: string; accountType?: GlAccountType; isPosting: boolean; voucherUsable?: boolean; description?: string | null }) =>
  j(await apiFetch<{ ok: boolean; data: { id: string } }>('/api/accounts-tree', { method: 'POST', body: JSON.stringify(b) }));
export const updateGlAccount = (id: string, b: Record<string, unknown> & { reason: string }) => apiFetch<{ ok: boolean }>(`/api/accounts-tree/${id}`, { method: 'PATCH', body: JSON.stringify(b) });
export const setGlAccountActive = (id: string, active: boolean, reason: string) => apiFetch<{ ok: boolean }>(`/api/accounts-tree/${id}/status`, { method: 'PATCH', body: JSON.stringify({ active, reason }) });
export const deleteGlAccount = (id: string, reason: string) => apiFetch<{ ok: boolean }>(`/api/accounts-tree/${id}`, { method: 'DELETE', body: JSON.stringify({ reason }) });
export const seedOperatingAccounts = async () => j(await apiFetch<{ ok: boolean; data: { created: string[] } }>('/api/accounts-tree/seed-operating', { method: 'POST', body: '{}' }));
