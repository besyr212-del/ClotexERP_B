import { apiFetch } from './client';

export type EntryDraftKind = 'LEGACY_RECEIPT' | 'JOB_RECEIPT' | 'ROLL_INTAKE' | 'SALES_INVOICE' | 'PURCHASE_INVOICE' | 'DISPATCH_SLIP' | 'CUSTOMER_ORDER' | 'RETURN_INVOICE' | 'MANUFACTURING';
export interface EntryDraftSummary { id: string; kind: EntryDraftKind; title: string | null; rollCount: number; version: number; updatedAt: string; openElsewhere: boolean; openWindow: string | null }

export const listEntryDrafts = async (kind?: EntryDraftKind) =>
  (await apiFetch<{ ok: boolean; data: EntryDraftSummary[] }>(`/api/entry-drafts${kind ? `?kind=${kind}` : ''}`)).data;
export const getEntryDraft = async (id: string) =>
  (await apiFetch<{ ok: boolean; data: EntryDraftSummary & { payload: Record<string, unknown> } }>(`/api/entry-drafts/${id}`)).data;
export const saveEntryDraft = async (id: string, body: { kind: EntryDraftKind; title?: string; payload: Record<string, unknown>; rollCount: number; baseVersion: number; windowId: string; force?: boolean }) =>
  (await apiFetch<{ ok: boolean; data: { id: string; version: number } }>(`/api/entry-drafts/${id}`, { method: 'PUT', body: JSON.stringify(body) })).data;
export const completeEntryDraft = (id: string) => apiFetch(`/api/entry-drafts/${id}/complete`, { method: 'POST', body: '{}' });
export const discardEntryDraft = (id: string) => apiFetch(`/api/entry-drafts/${id}`, { method: 'DELETE' });
