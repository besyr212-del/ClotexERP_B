import { apiFetch } from './client';

// TASK 009 (بشير): قص التوب والبيع المباشر — عميل API يستدعي محرك البيع الخلفي الحالي.

export interface RollCutPayload {
  originalRollId: string;
  cutLengthM: number;
  customerId: string;
  /** اختياري: غيابه = حفظ القص بلا تسعير (فاتورة معلّقة). الخادم يفرض الصلاحية. */
  unitPrice?: number;
  deferPricing?: boolean;
  unit?: 'meter' | 'yard' | 'kg';
  currencyCode?: string;
  exchangeRateToUsd?: number;
  invoiceDate?: string;
  paidAmount?: number;
  cashboxId?: string | null;
  notes?: string | null;
}

export interface RollCutResult {
  pricingStatus: 'PRICED' | 'PENDING';
  invoice: { id: string; invoiceNo: string } | null;
  originalRoll: { id: string; barcode: string; remainingLengthM: number };
  cutPiece: { id: string; barcode: string; lengthM: number };
  cutLogId: string;
}

export interface RollCutLogItem {
  id: string;
  pricing_status: 'PENDING' | 'PRICED' | 'CANCELLED';
  cancel_reason?: string | null;
  sales_invoice_id: string | null;
  sales_invoice_no: string | null;
  invoice_status?: string | null;
  original_roll_id: string;
  cut_piece_roll_id: string;
  /** القطعة خارج مستودعات المستخدم: الخادم يرفض إلغاء قصها. */
  other_warehouse?: boolean;
  cut_piece_status?: string | null;
  cut_piece_length_m?: string | null;
  returned_qty?: number;
  piece_lifecycle_status?: 'PENDING' | 'SOLD' | 'PARTIALLY_RETURNED' | 'FULLY_RETURNED' | 'VOIDED' | 'VOIDED_INVOICE' | 'CANCELLED';
  dispatch_id?: string | null;
  dispatch_no?: string | null;
  original_barcode: string;
  cut_barcode: string;
  cut_length_m: string;
  original_length_before_m: string;
  original_length_after_m: string;
  customer_name: string | null;
  unit?: 'kg' | 'meter';
  item_name: string | null;
  created_at: string;
}

export async function cutAndSellRoll(payload: RollCutPayload): Promise<RollCutResult> {
  const res = await apiFetch<{ ok: boolean; data: RollCutResult }>('/api/inventory/rolls/cut', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return res.data;
}

export interface RollCutBatchPayload {
  customerId: string;
  cuts: Array<{ originalRollId: string; cutLengthM: number }>;
  currencyCode?: string;
  notes?: string | null;
  deliveryLocationId?: string | null;
}

/** إنشاء «إرسالية قص» لعدة خامات لنفس الزبون (ذرّي): قصوص معلّقة تُسعَّر لاحقاً من داخل الإرسالية. */
export async function cutAndSellBatch(payload: RollCutBatchPayload): Promise<{ dispatch: { id: string; dispatchNo: string }; results: RollCutResult[] }> {
  const res = await apiFetch<{ ok: boolean; data: { dispatch: { id: string; dispatchNo: string }; results: RollCutResult[] } }>('/api/inventory/rolls/cut-batch', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return res.data;
}

export interface CutDispatchLine {
  cutId: string; originalRollId: string; cutPieceRollId: string; originalBarcode: string; cutBarcode: string;
  cutLengthM: number; remainingLengthM: number; itemId: string; itemName: string | null; materialCode: string | null;
  colorId: string | null; colorName: string | null; colorCode: string | null; lotNo: string | null; warehouseName: string | null;
  /** كمية توب الوزن بالكيلو وإن كان اسم الحقل cutLengthM. */
  unit?: 'kg' | 'meter';
  pricingStatus: 'PENDING' | 'PRICED' | 'CANCELLED';
  cancelReason?: string | null;
  otherWarehouse?: boolean;
}

export interface CutDispatchDetail {
  id: string; dispatchNo: string; status: 'UNPRICED' | 'PRICED' | 'CANCELLED'; createdAt: string; pricedAt: string | null;
  customerId: string; customerName: string | null; warehouseName: string | null; currencyCode: string; notes: string | null;
  salesInvoiceId: string | null; salesInvoiceNo: string | null; createdBy: string | null;
  deliveryLocation?: { id: string; name: string; url: string } | null;
  lines: CutDispatchLine[];
  /** أُلغيت قبل التسعير: خارج المجاميع والطباعة. */
  cancelledLines?: CutDispatchLine[];
  groupPrices: Array<{ itemId: string; colorId: string | null; unit: 'meter' | 'kg'; unitPrice: number }>;
}

export const setCutDispatchLocation = (id: string, locationId: string | null) =>
  apiFetch<{ ok: boolean }>(`/api/inventory/rolls/cut-dispatches/${id}/delivery-location`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ locationId }) });

export interface CutDispatchListRow {
  id: string; dispatchNo: string; status: 'UNPRICED' | 'PRICED' | 'CANCELLED'; createdAt: string; customerName: string | null;
  rolls: number; totalMeters: number; totalKg?: number; salesInvoiceNo: string | null; currencyCode: string;
}

export async function listCutDispatches(params: { search?: string; limit?: number; sort?: 'asc' | 'desc' } = {}): Promise<CutDispatchListRow[]> {
  const q = new URLSearchParams();
  if (params.sort) q.set('sort', params.sort);
  if (params.search) q.set('search', params.search);
  if (params.limit) q.set('limit', String(params.limit));
  const qs = q.toString() ? `?${q}` : '';
  return (await apiFetch<{ ok: boolean; data: CutDispatchListRow[] }>(`/api/inventory/rolls/cut-dispatches${qs}`)).data;
}

export async function getCutDispatch(id: string): Promise<CutDispatchDetail> {
  return (await apiFetch<{ ok: boolean; data: CutDispatchDetail }>(`/api/inventory/rolls/cut-dispatches/${id}`)).data;
}

/** تسعير الإرسالية من داخلها: سعر المتر لكل مجموعة (خامة+لون) ← فاتورة بيع واحدة. */
export async function priceCutDispatch(id: string, payload: { groups: Array<{ itemId: string; colorId: string | null; unit: 'meter' | 'kg'; unitPrice: number }>; currencyCode?: string; notes?: string | null }): Promise<{ dispatchId: string; invoice: { id: string; invoiceNo: string } }> {
  return (await apiFetch<{ ok: boolean; data: { dispatchId: string; invoice: { id: string; invoiceNo: string } } }>(`/api/inventory/rolls/cut-dispatches/${id}/price`, {
    method: 'POST',
    body: JSON.stringify(payload),
  })).data;
}

export async function listRollCuts(params: { search?: string; limit?: number; pending?: boolean } = {}): Promise<RollCutLogItem[]> {
  const q = new URLSearchParams();
  if (params.search) q.set('search', params.search);
  if (params.pending) q.set('pending', '1');
  if (params.limit) q.set('limit', String(params.limit));
  const qs = q.toString() ? `?${q}` : '';
  const res = await apiFetch<{ ok: boolean; data: RollCutLogItem[] }>(`/api/inventory/rolls/cut-log${qs}`);
  return res.data;
}

export interface PriceRollCutPayload {
  unitPrice: number;
  currencyCode?: string;
  exchangeRateToUsd?: number;
  invoiceDate?: string;
  paidAmount?: number;
  cashboxId?: string | null;
  notes?: string | null;
}

export async function priceRollCut(cutId: string, payload: PriceRollCutPayload): Promise<{ cutId: string; invoice: { id: string; invoiceNo: string } }> {
  const res = await apiFetch<{ ok: boolean; data: { cutId: string; invoice: { id: string; invoiceNo: string } } }>(
    `/api/inventory/rolls/cut/${cutId}/price`,
    { method: 'POST', body: JSON.stringify(payload) },
  );
  return res.data;
}

/** إلغاء قص قبل تسعيره (المدير، ومن له صلاحية «إلغاء القص»): القطعة ترجع للمخزون بباركودها، والأصل يبقى على باقيه. */
export async function cancelRollCut(cutId: string, reason: string): Promise<{ cutId: string; piece: { id: string; barcode: string; quantity: number }; dispatchCancelled: boolean }> {
  return (await apiFetch<{ ok: boolean; data: { cutId: string; piece: { id: string; barcode: string; quantity: number }; dispatchCancelled: boolean } }>(
    `/api/inventory/rolls/cut/${cutId}/cancel`,
    { method: 'POST', body: JSON.stringify({ reason }) },
  )).data;
}
