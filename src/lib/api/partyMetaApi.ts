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
