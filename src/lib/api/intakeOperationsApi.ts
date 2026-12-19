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
): Promise<FinalizeIntakeOperationResult> {
  const res = await apiFetch<{ ok: boolean; data: FinalizeIntakeOperationResult }>(
    `/api/intake-operations/${id}/finalize`,
    { method: 'POST', body: JSON.stringify(sale ?? {}) },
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
