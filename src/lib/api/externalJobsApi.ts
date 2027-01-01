import { apiFetch } from './client';

export type ExternalJobDocumentStatus = 'DRAFT' | 'CONFIRMED' | 'VOIDED';
export type ExternalJobLineStatus = 'SENT' | 'RECEIVED' | 'CANCELLED';
export type ExternalJobKind = 'GENERAL' | 'PROCESSING';
export type FabricStage = 'RAW' | 'FINISHED';

export interface ExternalJob {
  id: string;
  company_id: string;
  job_no: string;
  supplier_id: string;
  supplier_name?: string;
  sent_date: string;
  notes: string | null;
  fee_amount: string | number | null;
  fee_currency_code: string | null;
  fee_exchange_rate_to_usd: string | number | null;
  fee_posted_at: string | null;
  pricing_method: 'BY_KG' | 'BY_METER' | null;
  approved_quantity: string | number | null;
  unit_price: string | number | null;
  document_status: ExternalJobDocumentStatus;
  job_kind: ExternalJobKind;
  fabric_stage: FabricStage | null;
  preparation_type_id: string | null;
  preparation_type_name?: string | null;
  source_warehouse_id: string | null;
  source_warehouse_name?: string | null;
  supplier_order_no: number | null;
  process_description: string | null;
  /** نسبة الخيسان المتوقعة % — داخلية (لا تظهر في المطبوعات). */
  expected_shrinkage_percent?: string | number | null;
  raw_width_cm?: string | null;
  finished_width_cm?: string | null;
  raw_gsm?: string | null;
  finished_gsm?: string | null;
  line_count?: number;
  received_count?: number;
  sent_m?: string;
  returned_m?: string;
  shortage_m?: string;
  excess_m?: string;
  open_defects?: boolean;
  lifecycle_closed_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface PreparationType {
  id: string;
  name: string;
  default_waste_pct: string | number | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface CreateProcessingJobPayload {
  /** حفظ كمسودة: تحجز الأتواب دون إخراجها من المخزون ويؤكدها من يملك صلاحية التأكيد. */
  saveAsDraft?: boolean;
  /** موقع المورد للإرسالية (اختياري). */
  locationId?: string | null;
  previousJobId?: string | null;
  /** إعادة إرسال لنفس الجهة (بنوع يختاره المستخدم صراحةً): مجانية/تبديل/مدفوعة. */
  reworkKind?: 'FREE_REDO' | 'REPLACEMENT' | 'PAID_REDO' | null;
  reworkReason?: string | null;
  services?: Array<{ name?: string; serviceId?: string; quantity: number; basis: 'METER' | 'KG' | 'FIXED' | 'ROLL'; scopeType?: 'JOB' | 'ITEM' | 'ROLLS'; scopeItemId?: string | null; scopeRollIds?: string[] }>;
  /** موعد الاستلام المتوقع (لحساب التأخير). */
  dueDate?: string | null;
  supplierId: string;
  fabricStage: FabricStage;
  /** اختياري عند اختيار خدمات من خدمات المورد (يُشتق من أول خدمة). */
  preparationTypeId?: string;
  sourceWarehouseId: string;
  processDescription?: string | null;
  /** نسبة الخيسان المتوقعة % — معلومة داخلية لا تُطبع. */
  expectedShrinkagePercent?: number | null;
  notes?: string | null;
  rollIds: string[];
  /** الورقة العامة: العرض ووزن المتر المربع خام/محضّر (اختياري). */
  rawWidthCm?: number | null;
  finishedWidthCm?: number | null;
  rawGsm?: number | null;
  finishedGsm?: number | null;
  lineReferences?: ExternalLineReference[];
  traceabilityOnly?: boolean;
}

export interface CreateProcessingJobResult {
  id: string;
  jobNo: string;
  supplierOrderNo: number;
  totalRolls: number;
  totalM: number;
  totalKg: number;
}

export interface ExternalJobLine {
  customer_order_id: string | null;
  customer_order_line_id: string | null;
  id: string;
  job_id: string;
  roll_id: string;
  line_status: ExternalJobLineStatus;
  sent_color_id: string | null;
  sent_length_m: string | number | null;
  sent_barcode: string | null;
  sent_color_name_ar?: string | null;
  sent_color_code?: string | null;
  received_at: string | null;
  received_by_user_id: string | null;
  new_color_id: string | null;
  new_barcode: string | null;
  new_length_m: string | number | null;
  new_color_name_ar?: string | null;
  new_color_code?: string | null;
  receipt_notes: string | null;
  current_barcode?: string | null;
  roll_lot_no?: string | null;
  current_length_m?: string | number | null;
  current_color_name_ar?: string | null;
  current_color_code?: string | null;
  roll_status?: string | null;
  roll_width_cm?: string | number | null;
  roll_gsm?: string | number | null;
  roll_weight_kg?: string | number | null;
  item_name?: string | null;
  item_internal_code?: string | null;
  item_supplier_code?: string | null;
}

export interface DraftServiceChange { name: string; basis: string; before: number; quantity: number; sent: number | null; state: 'FOLLOWED' | 'MANUAL' }

export interface ExternalJobDetail extends ExternalJob {
  lines: ExternalJobLine[];
  draft_services?: Array<{ name: string; quantity: number; basis: string }> | null;
  supplier_phone?: string | null;
  /** موقع الإرسالية المختار (لقطة تاريخية وقت الإنشاء). */
  dispatch_location_id?: string | null;
  dispatch_location_name?: string | null;
  dispatch_location_url?: string | null;
  preparation_type_default_waste_pct?: string | number | null;
}

export interface CreateExternalJobPayload {
  supplierId: string;
  sentDate?: string;
  notes?: string | null;
  feeAmount?: number | null;
  feeCurrencyCode?: string | null;
  lines: ExternalLineReference[];
}

export interface ReceiveExternalJobLinePayload {
  newColorName?: string | null;
  newColorCode?: string | null;
  newBarcode?: string | null;
  newLengthM?: number | null;
  receiptNotes?: string | null;
}

export async function listExternalJobs(params: {
  search?: string;
  supplierId?: string;
  documentStatus?: ExternalJobDocumentStatus | 'ALL';
  dateFrom?: string;
  dateTo?: string;
  jobKind?: ExternalJobKind;
  /** OPEN = سارية للاستلام، CLOSED = مقفلة (أرشيف). */
  lifecycle?: 'OPEN' | 'CLOSED';
  page?: number;
  pageSize?: number;
} = {}) {
  const q = new URLSearchParams();
  if (params.search) q.set('search', params.search);
  if (params.supplierId) q.set('supplierId', params.supplierId);
  if (params.documentStatus) q.set('documentStatus', params.documentStatus);
  if (params.dateFrom) q.set('dateFrom', params.dateFrom);
  if (params.dateTo) q.set('dateTo', params.dateTo);
  if (params.jobKind) q.set('jobKind', params.jobKind);
  if (params.lifecycle) q.set('lifecycle', params.lifecycle);
  if (params.page) q.set('page', String(params.page));
  if (params.pageSize) q.set('pageSize', String(params.pageSize));
  const qs = q.toString() ? `?${q}` : '';
  return apiFetch<{ ok: boolean; rows: ExternalJob[]; total: number; page: number; pageSize: number }>(
    `/api/external-jobs${qs}`,
  );
}

export async function getExternalJob(id: string) {
  const response=await apiFetch<{ok:boolean;data:ExternalJobDetail|{header:ExternalJob;lines:ExternalJobLine[]}}>(`/api/external-jobs/${id}`);
  // The backend deliberately separates its header and lines. Present the flat
  // detail model consumed by the receipt page, without changing the server contract.
  return {...response,data:'header' in response.data?{...response.data.header,lines:response.data.lines}:response.data};
}

export async function createExternalJob(payload: CreateExternalJobPayload) {
  return apiFetch<{ ok: boolean; data: { id: string; jobNo: string } }>('/api/external-jobs', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function confirmExternalJob(id: string) {
  return apiFetch<{ ok: boolean }>(`/api/external-jobs/${id}/confirm`, { method: 'POST', body: '{}' });
}

export async function receiveExternalJobLine(jobId: string, lineId: string, payload: ReceiveExternalJobLinePayload) {
  return apiFetch<{ ok: boolean }>(`/api/external-jobs/${jobId}/lines/${lineId}/receive`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function setExternalJobFee(id: string, feeAmount: number, feeCurrencyCode: string) {
  return apiFetch<{ ok: boolean }>(`/api/external-jobs/${id}/fee`, {
    method: 'POST',
    body: JSON.stringify({ feeAmount, feeCurrencyCode }),
  });
}

export async function setExternalJobProcessingPricing(
  id: string,
  payload: { pricingMethod: 'BY_KG' | 'BY_METER'; approvedQuantity: number; unitPrice: number; feeCurrencyCode: string },
) {
  return apiFetch<{ ok: boolean }>(`/api/external-jobs/${id}/pricing`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function postExternalJobFee(id: string) {
  return apiFetch<{ ok: boolean }>(`/api/external-jobs/${id}/post-fee`, { method: 'POST', body: '{}' });
}

export interface ExternalJobReceiptDto {
  id: string;
  job_id: string;
  returned_length_m: string;
  returned_weight_kg: string | null;
  destination_warehouse_id: string;
  destination_warehouse_name?: string;
  roll_status: 'AVAILABLE' | 'DAMAGED';
  result_roll_id: string | null;
  result_roll_barcode?: string | null;
  notes: string | null;
  received_at: string;
  shortage_approved_length_m: string;
  shortage_notes: string | null;
  shortage_approved_at: string | null;
}

export interface GetExternalJobReceiptResult {
  receipt: ExternalJobReceiptDto | null;
  sentLengthM: number;
  sentWeightKg: number;
}

export async function getExternalJobReceipt(jobId: string) {
  return apiFetch<{ ok: boolean; data: GetExternalJobReceiptResult }>(`/api/external-jobs/${jobId}/receipt`);
}

export async function createExternalJobReceipt(
  jobId: string,
  payload: {
    returnedLengthM: number;
    returnedWeightKg?: number | null;
    destinationWarehouseId: string;
    rollStatus: 'AVAILABLE' | 'DAMAGED';
    resultItemId?: string | null;
    resultMaterialName?: string | null;
    resultDsan?: string | null;
    resultColorName?: string | null;
    resultColorCode?: string | null;
    notes?: string | null;
  },
) {
  return apiFetch<{ ok: boolean; data: { receipt: ExternalJobReceiptDto; sentLengthM: number; sentWeightKg: number } }>(
    `/api/external-jobs/${jobId}/receipt`,
    { method: 'POST', body: JSON.stringify(payload) },
  );
}

export async function approveExternalJobReceiptShortage(
  jobId: string,
  payload: { amountM: number; notes?: string | null },
) {
  return apiFetch<{ ok: boolean; data: ExternalJobReceiptDto }>(`/api/external-jobs/${jobId}/receipt/approve-shortage`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function voidExternalJob(id: string, reason?: string | null) {
  return apiFetch<{ ok: boolean }>(`/api/external-jobs/${id}/void`, {
    method: 'POST',
    body: JSON.stringify({ reason: reason ?? null }),
  });
}

// ─── Preparation types ("مصنعية") ────────────────────────────────────────────

export async function listPreparationTypes(includeInactive = false) {
  const qs = includeInactive ? '?includeInactive=true' : '';
  return apiFetch<{ ok: boolean; data: PreparationType[] }>(`/api/external-jobs/preparation-types${qs}`);
}

export async function createPreparationType(payload: { name: string; defaultWastePct?: number | null }) {
  return apiFetch<{ ok: boolean; data: PreparationType }>('/api/external-jobs/preparation-types', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updatePreparationType(
  id: string,
  payload: { name?: string; defaultWastePct?: number | null; isActive?: boolean },
) {
  return apiFetch<{ ok: boolean; data: PreparationType }>(`/api/external-jobs/preparation-types/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

// ─── Processing ("مصنعية") dispatch ──────────────────────────────────────────

export async function createProcessingExternalJob(payload: CreateProcessingJobPayload) {
  return apiFetch<{ ok: boolean; data: CreateProcessingJobResult }>('/api/external-jobs/processing', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function editProcessingExternalJob(
  id: string,
  payload: { password: string; processDescription?: string | null; notes?: string | null; preparationTypeId?: string },
) {
  return apiFetch<{ ok: boolean }>(`/api/external-jobs/${id}/processing`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export async function voidProcessingExternalJob(id: string, payload: { password: string; reason?: string | null }) {
  return apiFetch<{ ok: boolean }>(`/api/external-jobs/${id}/void-processing`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export interface ExternalLineReference { rollId: string; customerOrderId?: string | null; customerOrderLineId?: string | null }
export interface ExternalOrderChoice { order_id: string; order_no: string; customer_name: string; line_id: string; line_no: number; material_name: string; color_name: string; color_code: string }
export const searchExternalOrderLines = (search: string) => apiFetch<{ok: boolean; data: ExternalOrderChoice[]}>(`/api/external-jobs/customer-order-lines?search=${encodeURIComponent(search)}`);

export async function updateExternalJobDraftRolls(id: string, rollIds: string[]) {
  return apiFetch<{ ok: boolean; data: { added: number; removed: number; services: DraftServiceChange[] } }>(`/api/external-jobs/${id}/draft-rolls`, { method: 'PUT', body: JSON.stringify({ rollIds }) });
}

export async function updateExternalJobDraftServices(id: string, quantities: Array<number | null>) {
  return apiFetch<{ ok: boolean; data: { services: DraftServiceChange[] } }>(`/api/external-jobs/${id}/draft-services`, { method: 'PUT', body: JSON.stringify({ quantities }) });
}
