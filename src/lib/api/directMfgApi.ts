import { apiFetch } from './client';

const D = '/api/direct-mfg';
const send = (method: 'POST' | 'PUT', body: unknown) => ({ method, body: JSON.stringify(body ?? {}) });
const data = async <T,>(p: Promise<{ ok: boolean; data: T }>) => (await p).data;

export const DM_STAGES = ['AWAITING_TECH', 'AWAITING_MFG', 'WEAVING', 'AWAITING_FINISHING', 'FINISHING', 'AWAITING_QC_RECEIPT', 'READY_IN_STOCK'] as const;
export const DM_STATUS_AR: Record<string, string> = {
  AWAITING_TECH: 'بانتظار الدراسة الفنية', AWAITING_MFG: 'بانتظار التصنيع', WEAVING: 'قيد الحياكة', AWAITING_FINISHING: 'بانتظار التجهيز', FINISHING: 'قيد التجهيز',
  AWAITING_QC_RECEIPT: 'بانتظار الفحص والاستلام', READY_IN_STOCK: 'جاهزة في المخزون', ON_HOLD: 'معلّقة', CANCELLED: 'ملغاة', RETURNED_FOR_EDIT: 'أُعيدت للتعديل',
};
export interface DmColor { name: string; code?: string; qty: number }
export interface DmRow {
  id: string; orderNo: string; materialName: string; customer: string | null; status: string; priority: string; totalQty: number; unitType: string; colors: DmColor[];
  expectedReadyDate: string | null; overdue: boolean; statusReason: string | null; route: string[]; createdAt: string; distributedQty: number; undistributedQty: number;
}
export interface DmEvent { id: string; event_type: string; from_status: string | null; to_status: string | null; note: string | null; created_at: string; user_name: string | null }
export interface DmDetail { order: DmRow & Record<string, unknown>; events: DmEvent[]; statusLabels: Record<string, string> }
export interface DmCreate {
  customerId?: string | null; prospectName?: string | null; materialName: string; description?: string | null; spec?: Record<string, unknown>; totalQty: number; unitType?: 'meter' | 'yard' | 'kg';
  colors?: DmColor[]; needsTech?: boolean; needsFinishing?: boolean; route?: string[]; priority?: string; expectedReadyDate?: string | null; notes?: string | null;
}

export const listDirectMfg = (f: { status?: string; q?: string; mine?: boolean; overdue?: boolean } = {}) => {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(f)) if (v !== undefined && v !== '' && v !== false) p.set(k, String(v));
  return data<DmRow[]>(apiFetch(`${D}?${p}`));
};
export const getDirectMfg = (id: string) => data<DmDetail>(apiFetch(`${D}/${id}`));
export const createDirectMfg = (b: DmCreate) => data<{ id: string; orderNo: string }>(apiFetch(D, send('POST', b)));
export const advanceDirectMfg = (id: string, from: string, note?: string) => data<{ duplicate: boolean; status: string }>(apiFetch(`${D}/${id}/advance`, send('POST', { from, note: note ?? null })));
export const setDirectMfgSpec = (id: string, spec: Record<string, unknown>, description?: string) => data<unknown>(apiFetch(`${D}/${id}/spec`, send('PUT', { spec, description: description ?? null })));
export const setDirectMfgProgress = (id: string, expectedReadyDate: string | null, note?: string) => data<unknown>(apiFetch(`${D}/${id}/progress`, send('PUT', { expectedReadyDate, note: note ?? null })));
export const reasonActionDirectMfg = (id: string, action: 'hold' | 'cancel' | 'return', reason: string) => data<unknown>(apiFetch(`${D}/${id}/${action}`, send('POST', { reason })));
export const resumeDirectMfg = (id: string) => data<unknown>(apiFetch(`${D}/${id}/resume`, send('POST', {})));
export const resubmitDirectMfg = (id: string, b: { description?: string | null }) => data<unknown>(apiFetch(`${D}/${id}/resubmit`, send('POST', b)));
