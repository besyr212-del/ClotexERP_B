import { apiFetch } from './client';

export interface StickerPrintEvent {
  id: string; batch_id: string; roll_id: string | null; barcode: string; requested_at: string; result_at: string | null;
  status: 'REQUESTED' | 'SENT' | 'FAILED' | 'CONFIRMED'; copies: number; is_reprint: boolean; source: string;
  context_type: string | null; context_id: string | null; context_no: string | null; printer_name: string | null; error: string | null;
  draft_id: string | null; warehouse_id: string | null; warehouse_name: string | null; printed_by: string | null;
  snapshot: { item_name?: string; internal_code?: string; color_name?: string; color_code?: string; length_m?: number; weight_kg?: number; lot_no?: string; unsaved?: boolean };
}
export interface PrintLogFilters { barcode?: string; material?: string; user?: string; warehouseId?: string; source?: string; status?: string; reprint?: '' | '0' | '1'; from?: string; to?: string; rollId?: string; page?: number; pageSize?: number }
const qs = (f: PrintLogFilters) => { const p = new URLSearchParams(); for (const [k, v] of Object.entries(f)) if (v !== undefined && v !== '' && v !== null) p.set(k, String(v)); const s = p.toString(); return s ? `?${s}` : ''; };
export const listPrintLog = (f: PrintLogFilters) => apiFetch<{ ok: boolean; data: StickerPrintEvent[]; total: number; page: number; pageSize: number }>(`/api/labels/print-log${qs(f)}`);
export const exportPrintLog = (f: PrintLogFilters) => apiFetch<{ ok: boolean; data: StickerPrintEvent[]; total: number }>(`/api/labels/print-log/export${qs({ ...f, page: undefined, pageSize: undefined })}`);

export const SOURCE_LABEL: Record<string, string> = {
  AFTER_SAVE: 'بعد حفظ الأتواب', INTAKE_AUTO: 'طباعة تلقائية عند الإدخال', STICKER_SCREEN: 'شاشة طباعة الستيكرات', DISPATCH_SLIP: 'إرسالية', PURCHASE_RECEIPT: 'استلام مشتريات',
  INTAKE_REVIEW: 'مراجعة عملية إدخال', INSPECTION: 'الفحص', ROLL_CUT: 'القص', ADHOC: 'لصاقة منفردة', GENERIC: 'أخرى',
};
export const STATUS_LABEL: Record<string, string> = { REQUESTED: 'طُلبت (بلا نتيجة)', SENT: 'أُرسلت للطابعة', FAILED: 'فشلت', CONFIRMED: 'مؤكَّدة' };
