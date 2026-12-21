import { apiFetch } from './client';

export type IntakeActionType = 'PROCESSING' | 'STOCK' | 'RETURN' | 'PURCHASE';

export interface ApiIntakeOperation {
  id: string;
  company_id: string;
  order_no: string;
  /** NULL فقط عند action_type='RETURN' — الجهة الفعلية عميل لا مورّد. */
  supplier_id: string | null;
  warehouse_id: string;
  action_type: IntakeActionType;
  customer_id: string | null;
  fabric_stage: 'RAW' | 'FINISHED' | null;
  preparation_type_id: string | null;
  status: 'DRAFT' | 'COMPLETED' | 'VOID';
  result_external_job_id: string | null;
  result_dispatch_slip_id: string | null;
  result_return_invoice_id: string | null;
  result_sales_invoice_id: string | null;
  created_at: string;
  updated_at: string;
  /** عدد الأتواب المُدخلة بالعملية (من GET فقط). */
  rolls_count?: number;
}

export interface CreateIntakeOperationPayload {
  /** اختياري فقط عند actionType='RETURN'. */
  supplierId?: string | null;
  warehouseId: string;
  actionType: IntakeActionType;
  customerId?: string | null;
  fabricStage?: 'RAW' | 'FINISHED' | null;
  preparationTypeId?: string | null;
  /** مرتجع: فاتورة بيع أصلية من البرنامج، أو رقم فاتورة خارجية (إما/أو). */
  originalSalesInvoiceId?: string | null;
  externalInvoiceNo?: string | null;
  /** تاريخ الحركة YYYY-MM-DD (الافتراضي اليوم) */
  movementDate?: string | null;
}

export interface FinalizeIntakeOperationResult {
  operation: ApiIntakeOperation;
  externalJob?: { id: string; jobNo: string };
  dispatchSlip?: { id: string; slipNo: string };
  returnInvoice?: { id: string; returnNo: string };
  salesInvoice?: { id: string; invoiceNo: string };
}

/** عند actionType='STOCK' فقط — الأتواب المحدَّدة للبيع (بسعر كل منها) وعميل
 * واحد لها جميعاً؛ الباقي يذهب لإرسالية المخزون كالمعتاد. */
export interface FinalizeIntakeOperationSalePayload {
  customerId: string;
  lines: { rollId: string; unitPrice: number }[];
}

export async function getIntakeOperation(id: string): Promise<ApiIntakeOperation> {
  const res = await apiFetch<{ ok: boolean; data: ApiIntakeOperation }>(`/api/intake-operations/${id}`);
  return res.data;
}

export async function createIntakeOperation(payload: CreateIntakeOperationPayload): Promise<ApiIntakeOperation> {
  const res = await apiFetch<{ ok: boolean; data: ApiIntakeOperation }>('/api/intake-operations', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return res.data;
}

export async function finalizeIntakeOperation(
  id: string,
  sale?: FinalizeIntakeOperationSalePayload,
  expectedRollsCount?: number,
): Promise<FinalizeIntakeOperationResult> {
  const res = await apiFetch<{ ok: boolean; data: FinalizeIntakeOperationResult }>(
    `/api/intake-operations/${id}/finalize`,
    { method: 'POST', body: JSON.stringify({ ...(sale ?? {}), ...(expectedRollsCount !== undefined ? { expectedRollsCount } : {}) }) },
  );
  return res.data;
}

export interface IntakeOperationListRow {
  id: string; order_no: string; action_type: IntakeActionType; status: 'DRAFT' | 'COMPLETED' | 'VOID';
  movement_date: string | null; created_at: string; warehouse_name: string | null; party_name: string | null;
  created_by_name: string | null; rolls_count: number;
  result_return_invoice_id: string | null; result_dispatch_slip_id: string | null; result_sales_invoice_id: string | null; result_external_job_id: string | null;
}

/** عمليات الإدخال: «pending» = مسودة فيها أتواب لم تُنهَ (الافتراضي)، «all» = آخر 200. */
export async function listIntakeOperations(scope: 'pending' | 'all' = 'pending'): Promise<IntakeOperationListRow[]> {
  const r = await apiFetch<{ ok: boolean; data: IntakeOperationListRow[] }>(`/api/intake-operations?scope=${scope}`);
  return r.data;
}

// ─── مراجعة واستكمال عملية إدخال غير منتهية (N-0213 استكمال) ─────────────────

export interface IntakeReviewOperation {
  id: string; order_no: string; action_type: IntakeActionType; status: 'DRAFT' | 'COMPLETED' | 'VOID';
  movement_date: string | null; created_at: string; warehouse_id: string; warehouse_name: string | null;
  party_name: string | null; party_kind: 'customer' | 'supplier' | null; created_by_name: string | null;
  result_return_invoice_id: string | null; result_dispatch_slip_id: string | null;
  result_sales_invoice_id: string | null; result_external_job_id: string | null;
  original_sales_invoice_id: string | null; external_invoice_no: string | null;
}

export interface IntakeReviewRoll {
  id: string; barcode: string; roll_no: string | null; status: string;
  item_id: string; item_name: string; item_code: string | null; design_code: string | null;
  variant_id: string | null; variant_code: string | null;
  color_id: string | null; color_code: string | null; color_name: string | null;
  length_m: number; weight_kg: number | null; entry_basis: 'LENGTH' | 'WEIGHT';
  width_cm: number | null; gsm: number | null; lot_no: string | null; notes: string | null;
  created_at: string; later_movements: number; editable: boolean; block_reason: string | null;
}

export async function getIntakeOperationReview(id: string): Promise<{ operation: IntakeReviewOperation; rolls: IntakeReviewRoll[] }> {
  const r = await apiFetch<{ ok: boolean; data: { operation: IntakeReviewOperation; rolls: IntakeReviewRoll[] } }>(`/api/intake-operations/${id}/rolls`);
  return r.data;
}

export interface UpdateReviewRollPayload {
  reason: string; lengthM?: number; weightKg?: number; widthCm?: number | null; gsm?: number | null;
  lotNo?: string | null; notes?: string | null; colorId?: string | null; variantId?: string | null;
}

export async function updateIntakeOperationRoll(operationId: string, rollId: string, payload: UpdateReviewRollPayload): Promise<void> {
  await apiFetch(`/api/intake-operations/${operationId}/rolls/${rollId}`, { method: 'PATCH', body: JSON.stringify(payload) });
}

export async function removeIntakeOperationRoll(operationId: string, rollId: string, reason: string): Promise<void> {
  await apiFetch(`/api/intake-operations/${operationId}/rolls/${rollId}`, { method: 'DELETE', body: JSON.stringify({ reason }) });
}
