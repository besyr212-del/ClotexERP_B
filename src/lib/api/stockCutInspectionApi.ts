import { apiFetch } from './client';
import type { OperationHistoryEntry } from '../../components/common/OperationHistoryModal';

type Ok<T> = { ok: boolean; data: T };
const get = async <T,>(url: string) => (await apiFetch<Ok<T>>(url)).data;
const post = async <T,>(url: string, body?: unknown, method: 'POST' | 'PATCH' = 'POST') => (await apiFetch<Ok<T>>(url, { method, body: JSON.stringify(body ?? {}) })).data;
export const newRequestKey = () => (globalThis.crypto?.randomUUID?.() ?? `k-${Date.now()}-${Math.random().toString(36).slice(2)}`);

// ───── القص المخزني ─────
/** وحدة التوب. توب الوزن يحمل كيلوه في حقول الطول نفسها. */
export type RollUnit = 'meter' | 'kg';
export interface StockCutLine { originalRollId: string; originalBarcode: string; lengthBeforeM: number; weightBeforeKg: number | null; pieceRollId: string; pieceBarcode: string; seq: number; isOriginal: boolean; lengthAfterM: number; weightAfterKg: number | null; unit?: RollUnit; itemName?: string | null; itemCode?: string | null; colorName?: string | null }
export interface StockCutDoc { id: string; dispatch_no: string; movement_date: string; reason: string | null; notes: string | null; status: 'CONFIRMED' | 'VOID'; created_at: string; created_by_name: string | null; lines: StockCutLine[]; totals: { originalRolls: number; resultRolls: number; lengthBeforeM: number; lengthAfterM: number; kgBefore?: number; kgAfter?: number } }
export interface StockCutRow { id: string; dispatch_no: string; movement_date: string; reason: string | null; status: string; created_at: string; created_by_name: string | null; original_rolls: number; result_rolls: number }
export const createStockCut = (b: { movementDate?: string; reason?: string; notes?: string; requestKey: string; cuts: Array<{ rollId: string; pieces: number[] }> }) =>
  post<{ dispatchId: string; dispatchNo: string; duplicate: boolean; lines: StockCutLine[] }>('/api/stock-cuts', b);
export const listStockCuts = (search = '') => get<StockCutRow[]>(`/api/stock-cuts?search=${encodeURIComponent(search)}`);
export const getStockCut = (id: string) => get<StockCutDoc>(`/api/stock-cuts/${id}`);
export const editStockCut = (id: string, b: { movementDate?: string; reason?: string | null; notes?: string | null; changeReason: string }) => post(`/api/stock-cuts/${id}`, b, 'PATCH');
export const voidStockCut = (id: string, reason: string) => post(`/api/stock-cuts/${id}/void`, { reason });
export const stockCutHistory = (id: string) => get<OperationHistoryEntry[]>(`/api/stock-cuts/${id}/history`);
export const logStockCutPrint = (id: string) => post(`/api/stock-cuts/${id}/print`);

// ───── الفحص والجودة ─────
export interface InspPiece { id: string; roll_id: string; barcode: string; seq: number; kind: 'GOOD' | 'DEFECT'; is_original: boolean; length_m: number; weight_kg: number | null; fate: string | null }
export interface InspLine {
  id: string; roll_id: string; barcode: string; source_type: string; source_doc_no: string | null; line_status: 'SENT' | 'RECEIVED' | 'INSPECTED' | 'IN_RECEIPT' | 'RETURNED' | 'CANCELLED';
  length_sent_m: number; weight_sent_kg: number | null; result_code: string | null; length_after_m: number | null; defect_length_m: number | null; defect_pct: number | null; variance_m: number | null;
  responsible_party: string | null; defect_fate: string | null; defect_type_name: string | null; item_name: string; item_code: string | null; color_name: string | null; color_code: string | null;
  width_cm: number | null; gsm: number | null; lot_no: string | null; warehouse_name: string | null; pieces: InspPiece[]; verified_at?: string | null; unit?: RollUnit;
}
export interface InspDispatch { id: string; dispatch_no: string; movement_date: string; status: string; reason: string | null; notes: string | null; created_at: string; created_by_name: string | null; lines: InspLine[]; receipts: Array<{ id: string; receipt_no: string; status: string }>; totals: { rolls: number; lengthSentM: number; weightSentKg: number; lengthGoodM: number; defectM: number; kgSent?: number; kgGood?: number; kgDefect?: number } }
export interface InspDispatchRow { id: string; dispatch_no: string; movement_date: string; status: string; reason: string | null; created_by_name: string | null; rolls: number; awaiting_receive: number; in_inspection: number; awaiting_return: number; returned: number; total_m: number }
export interface InspReceipt { id: string; receipt_no: string; dispatch_id: string; dispatch_no: string; movement_date: string; status: 'DRAFT' | 'SUBMITTED' | 'RETURNED' | 'APPROVED' | 'VOID'; statusLabel: string; notes: string | null; return_reason: string | null; created_by_name: string | null; lines: InspLine[]; totals: { rolls: number; lengthSentM: number; lengthGoodM: number; defectM: number; varianceM: number; kgSent?: number; kgGood?: number; kgDefect?: number; kgVariance?: number } }
export interface InspReceiptRow { id: string; receipt_no: string; dispatch_no: string; movement_date: string; status: string; return_reason: string | null; created_by_name: string | null; rolls: number }
export interface InspEnums { results: Record<string, string>; fates: Record<string, string>; responsible: Record<string, string>; sources: Record<string, string>; custody: Record<string, string> }
export interface DefectType { id: string; code: string; name_ar: string; is_active: boolean; sort_order: number }
export interface PendingPiece { id: string; barcode: string; length_m: number; fate: string; fate_label: string; dispatch_no: string; original_barcode: string; defect_type: string | null; responsible_name: string | null; responsible_party?: string | null; item_name: string; color_name: string | null; unit?: RollUnit }
export interface InspReportRow { name: string; code?: string; rolls: number; meters: number; kg?: number }
export interface InspReport { totals: Record<string, number>; byDefect: InspReportRow[]; byResponsible: InspReportRow[]; bySource: InspReportRow[] }

export const inspEnums = () => get<InspEnums>('/api/inspection/lookups/enums');
export const defectTypes = () => get<DefectType[]>('/api/inspection/lookups/defect-types');
export const allDefectTypes = () => get<DefectType[]>('/api/inspection/settings/defect-types');
export const saveDefectType = (b: { id?: string; nameAr: string; isActive?: boolean; sortOrder?: number }) => post('/api/inspection/settings/defect-types', b, b.id ? 'PATCH' : 'POST');
export const sendToInspection = (b: { rolls: string[]; movementDate?: string; reason?: string; notes?: string; requestKey: string }) => post<{ id: string; dispatchNo: string; duplicate: boolean }>('/api/inspection/send', b);
export const listInspDispatches = (search = '', status = '', sort: 'asc' | 'desc' = 'desc') => get<InspDispatchRow[]>(`/api/inspection/work/dispatches?search=${encodeURIComponent(search)}${status ? `&status=${status}` : ''}&sort=${sort}`);
export const getInspDispatch = (id: string) => get<InspDispatch>(`/api/inspection/work/dispatches/${id}`);
export const voidInspDispatch = (id: string, reason: string) => post(`/api/inspection/send/${id}/void`, { reason });
export const inspDispatchHistory = (id: string) => get<OperationHistoryEntry[]>(`/api/inspection/send/${id}/history`);
export const logInspDispatchPrint = (id: string) => post(`/api/inspection/send/${id}/print`);
export const receiveInsp = (id: string, b: { all?: boolean; barcodes?: string[] }) => post<{ received: number }>(`/api/inspection/work/dispatches/${id}/receive`, b);
export interface ResultInput { resultCode: string; lengthAfterM?: number; goodPieces?: number[]; defectLengthM?: number; weightAfterKg?: number; defectTypeId?: string | null; responsible?: string; defectFate?: string; notes?: string }
export const recordInspResult = (lineId: string, b: ResultInput) => post<{ barcode: string; goodM: number; defectM: number; defectPct: number; varianceM: number; newBarcodes: string[] }>(`/api/inspection/work/lines/${lineId}/result`, b);
export const resetInspResult = (lineId: string, reason: string) => post(`/api/inspection/work/lines/${lineId}/reset`, { reason });
export const createInspReceipt = (b: { dispatchId: string; lineIds: string[]; movementDate?: string; notes?: string; requestKey: string }) => post<{ id: string; receiptNo: string; duplicate: boolean }>('/api/inspection/work/receipts', b);
export const listInspReceipts = (status = '', sort: 'asc' | 'desc' = 'desc') => get<InspReceiptRow[]>(`/api/inspection/work/receipts?sort=${sort}${status ? `&status=${status}` : ''}`);
export const getInspReceipt = (id: string) => get<InspReceipt>(`/api/inspection/work/receipts/${id}`);
export const editInspReceipt = (id: string, b: { movementDate?: string; notes?: string | null; addLineIds?: string[]; removeLineIds?: string[] }) => post(`/api/inspection/work/receipts/${id}`, b, 'PATCH');
export const submitInspReceipt = (id: string) => post(`/api/inspection/work/receipts/${id}/submit`);
export const inspReceiptHistory = (id: string) => get<OperationHistoryEntry[]>(`/api/inspection/work/receipts/${id}/history`);
export const logInspReceiptPrint = (id: string, rollIds?: string[]) => post(`/api/inspection/work/receipts/${id}/print`, { rollIds });
export const listApprovalReceipts = (status = 'SUBMITTED', sort: 'asc' | 'desc' = 'desc') => get<InspReceiptRow[]>(`/api/inspection/approve/receipts?status=${status}&sort=${sort}`);
export const verifyInspReceipt = (id: string, barcodes: string[]) => post<{ verified: string[]; unknown: string[]; remaining: number }>(`/api/inspection/approve/receipts/${id}/verify`, { barcodes });
export const returnInspReceipt = (id: string, reason: string) => post(`/api/inspection/approve/receipts/${id}/return`, { reason });
export const approveInspReceipt = (id: string, b: { skipVerification?: boolean; placements?: Array<{ lineId: string; warehouseId: string; locationId?: string | null }> }) => post<{ approved: number; releasedGood: number; releasedOther: number; held: number }>(`/api/inspection/approve/receipts/${id}/approve`, b);
export const pendingDefectPieces = () => get<PendingPiece[]>('/api/inspection/disposal/pieces');
export const decidePiece = (id: string, fate: string, reason: string) => post(`/api/inspection/disposal/pieces/${id}/decide`, { fate, reason });
export const approveScrap = (id: string, reason: string) => post(`/api/inspection/disposal/pieces/${id}/approve`, { reason });
export const inspReport = (q: Record<string, string>) => get<InspReport>(`/api/inspection/reports/summary?${new URLSearchParams(Object.entries(q).filter(([, v]) => v)).toString()}`);
export const trackRollApi = (barcode: string) => get<{ roll: { barcode: string; status: string; len: number; unit?: RollUnit; item_name: string; color_name: string | null; warehouse_name: string | null }; state: string; stateLabel: string; inspections: Array<{ dispatch_no: string; receipt_no: string | null; line_status: string; result_code: string | null }>; stockCuts: Array<{ dispatch_no: string }>; movements: Array<{ movement_type: string; delta: number; reference_no: string | null; notes: string | null; created_at: string }> }>(`/api/inspection/track/${encodeURIComponent(barcode)}`);
export const staleStickersApi = (ids: string[]) => get<Array<{ barcode: string; lengthNow: number; lengthPrinted: number }>>(`/api/inspection/lookups/stale-stickers?ids=${ids.join(',')}`);
