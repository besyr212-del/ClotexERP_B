import { apiFetch } from './client';

export type PartyKindPath = 'customers' | 'suppliers';
export interface PartyLocation { id: string; name: string; maps_url: string; is_primary: boolean; sort_order: number }
export interface PartyMetaSummaryRow { locationCount: number; primaryUrl: string | null; primaryName: string | null; categories: Array<{ id: string; name: string }> }

const send = (method: string, body: unknown) => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

export const getPartyMetaSummary = async (kind: PartyKindPath) =>
  (await apiFetch<{ ok: boolean; data: Record<string, PartyMetaSummaryRow> }>(`/api/${kind}/meta/summary`)).data;
export const listPartyLocations = async (kind: PartyKindPath, partyId: string) =>
  (await apiFetch<{ ok: boolean; data: PartyLocation[] }>(`/api/${kind}/${partyId}/locations`)).data;
export const addPartyLocation = (kind: PartyKindPath, partyId: string, b: { name: string; mapsUrl: string; isPrimary?: boolean }) =>
  apiFetch<{ ok: boolean; data: PartyLocation }>(`/api/${kind}/${partyId}/locations`, send('POST', b));
export const updatePartyLocation = (kind: PartyKindPath, partyId: string, locationId: string, b: { name?: string; mapsUrl?: string; isPrimary?: boolean; isActive?: boolean }) =>
  apiFetch<{ ok: boolean }>(`/api/${kind}/${partyId}/locations/${locationId}`, send('PATCH', b));

export interface PartyAttachment { id: string; title: string; url: string; created_at: string; by_user: string | null }
export interface PartyHistoryRow { id: string; activity_type: string; description: string; created_at: string; by_user: string | null; amount?: number | null; currency_code?: string | null }
export interface PartyProfileExtras { attachments: PartyAttachment[]; history: PartyHistoryRow[]; canWrite: boolean; canSeeFinance: boolean }
export const getPartyProfileExtras = async (kind: PartyKindPath, partyId: string) =>
  (await apiFetch<{ ok: boolean; data: PartyProfileExtras }>(`/api/${kind}/${partyId}/profile-extras`)).data;
export const addPartyNote = (kind: PartyKindPath, partyId: string, text: string) => apiFetch<{ ok: boolean }>(`/api/${kind}/${partyId}/notes`, send('POST', { text }));
export const addPartyAttachment = (kind: PartyKindPath, partyId: string, b: { title: string; url: string }) => apiFetch<{ ok: boolean }>(`/api/${kind}/${partyId}/attachments`, send('POST', b));
export const removePartyAttachment = (kind: PartyKindPath, partyId: string, attId: string) => apiFetch<{ ok: boolean }>(`/api/${kind}/${partyId}/attachments/${attId}/remove`, send('POST', {}));
