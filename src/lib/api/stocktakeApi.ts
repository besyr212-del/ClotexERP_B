import { apiFetch } from './client';

export interface StocktakeSummary {
  id: string; sessionNo: string; warehouseId: string; warehouseName: string; status: 'OPEN' | 'CLOSED';
  notes: string | null; createdAt: string; closedAt: string | null;
  expected?: number; counted?: number; extras?: number; missing?: number;
}
export type ScanResultKind = 'COUNTED' | 'OTHER_WAREHOUSE' | 'NOT_IN_STOCK' | 'UNKNOWN' | 'DUPLICATE';
export interface StocktakeScanResult { barcode: string; result: ScanResultKind; itemName: string | null; itemCode: string | null; colorName: string | null; lengthM: number | null; entryBasis: string | null }
export interface StocktakeRollRow { barcode: string; item_name: string | null; internal_code: string | null; color_name: string | null; length_m: number; /** لقطات قديمة لا تحملها. */ entry_basis?: string | null; weight_kg?: number | null; status: string; warehouse_name: string | null; reservation_no?: string | null }
export interface StocktakeExtraRow { barcode: string; result: string; item_name: string | null; warehouse_name: string | null; status: string | null }
export interface StocktakeReport { session: StocktakeSummary; missing: StocktakeRollRow[]; extras: StocktakeExtraRow[]; counted: StocktakeRollRow[] }

const json = (body: unknown) => ({ method: 'POST', body: JSON.stringify(body) });

export async function listStocktakes(sort: 'asc' | 'desc' = 'desc'): Promise<StocktakeSummary[]> {
  return (await apiFetch<{ ok: boolean; data: StocktakeSummary[] }>(`/api/stocktake?sort=${sort}`)).data;
}
export async function createStocktake(warehouseId: string, notes?: string): Promise<{ id: string; sessionNo: string }> {
  return (await apiFetch<{ ok: boolean; data: { id: string; sessionNo: string } }>('/api/stocktake', json({ warehouseId, notes }))).data;
}
export async function getStocktake(id: string): Promise<StocktakeSummary> {
  return (await apiFetch<{ ok: boolean; data: StocktakeSummary }>(`/api/stocktake/${id}`)).data;
}
export async function scanStocktake(id: string, barcodes: string[]): Promise<{ results: StocktakeScanResult[]; summary: StocktakeSummary }> {
  return (await apiFetch<{ ok: boolean; data: { results: StocktakeScanResult[]; summary: StocktakeSummary } }>(`/api/stocktake/${id}/scan`, json({ barcodes }))).data;
}
export async function getStocktakeReport(id: string, cls: { season?: string; patternId?: string; availableOnly?: boolean } = {}): Promise<StocktakeReport> {
  const q = new URLSearchParams();
  if (cls.season) q.set('season', cls.season);
  if (cls.patternId) q.set('patternId', cls.patternId);
  if (cls.availableOnly) q.set('availableOnly', 'true');
  return (await apiFetch<{ ok: boolean; data: StocktakeReport }>(`/api/stocktake/${id}/report${q.toString() ? `?${q}` : ''}`)).data;
}
export async function closeStocktake(id: string): Promise<void> {
  await apiFetch(`/api/stocktake/${id}/close`, json({}));
}
