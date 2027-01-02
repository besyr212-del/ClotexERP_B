import { apiFetch } from './client';

export interface ApiIntakeDispatchSlip {
  id: string;
  company_id: string;
  intake_operation_id: string;
  slip_no: string;
  slip_type: 'STOCK' | 'PURCHASE' | 'EXTERNAL' | 'ITEM_CREATION' | 'RETURN';
  warehouse_id: string;
  return_batch_id?: string | null;
  supplier_id: string | null;
  warehouse_name: string;
  supplier_name: string | null;
  order_no: string;
  operation_status: 'DRAFT' | 'COMPLETED' | 'VOID';
  purchase_invoice_id: string | null;
  purchase_invoice_no: string | null;
  line_count: number;
  priced_line_count: number;
  created_at: string;
  updated_at: string;
  /** تاريخ الحركة (يحدده المستخدم) — منفصل عن created_at */
  movement_date?: string;
}

export interface ApiIntakeDispatchSlipLine {
  id: string;
  slip_id: string;
  fabric_roll_id: string;
  unit_price: string | null;
  line_total: string | null;
  price_basis?: 'METER' | 'KG';
  weight_kg?: string | null;
  actual_weight_kg?: string | null;
  entry_basis?: 'LENGTH' | 'WEIGHT';
  barcode: string;
  length_m: string;
  item_name: string;
  color_name_ar: string | null;
  color_code?: string | null;
  item_id?: string | null;
  color_id?: string | null;
  lot_no?: string | null;
  width_cm?: string | null;
  gsm?: string | null;
  services?: string | null;
  item_code?: string | null;
  billable_qty?: string | null;
  /** الكمية المستلَمة من المورد، ولو قُصّ التوب أو بيع بعدها. */
  received_length_m?: string | null;
  received_weight_kg?: string | null;
}

export interface SlipLastPrice { itemName: string; colorName: string | null; level: 1 | 2; unitPrice: number; basis: 'METER' | 'KG'; slipNo: string; date: string }
export interface SuggestedSlipPrice { itemName: string; pricingUnit: 'METER' | 'KG'; unitPrice: number; currency: string; services: string[]; itemSpecific: boolean }

export async function listIntakeDispatchSlips(): Promise<ApiIntakeDispatchSlip[]> {
  const res = await apiFetch<{ ok: boolean; data: ApiIntakeDispatchSlip[] }>('/api/intake-dispatch-slips');
  return res.data;
}

export async function getIntakeDispatchSlip(
  id: string,
): Promise<{ slip: ApiIntakeDispatchSlip; lines: ApiIntakeDispatchSlipLine[]; suggestedPrices?: SuggestedSlipPrice[]; lastPrices?: SlipLastPrice[] }> {
  const res = await apiFetch<{ ok: boolean; data: { slip: ApiIntakeDispatchSlip; lines: ApiIntakeDispatchSlipLine[]; suggestedPrices?: SuggestedSlipPrice[]; lastPrices?: SlipLastPrice[] } }>(
    `/api/intake-dispatch-slips/${id}`,
  );
  return res.data;
}

export async function updateIntakeDispatchSlipLinePrices(
  id: string,
  lines: { lineId: string; unitPrice: number; basis?: 'METER' | 'KG'; billableQty?: number | null }[],
): Promise<void> {
  await apiFetch(`/api/intake-dispatch-slips/${id}/lines`, {
    method: 'PATCH',
    body: JSON.stringify({ lines }),
  });
}

/** إلغاء الإرسالية: أتوابها تخرج من المخزون، والسبب إلزامي. يُرفض كله إن استُعمل أي توب منها. */
export async function voidIntakeDispatchSlip(id: string, reason: string): Promise<{ rollCount: number; meters: number; kg: number }> {
  const res = await apiFetch<{ ok: boolean; data: { rollCount: number; meters: number; kg: number } }>(`/api/intake-dispatch-slips/${id}/void`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });
  return res.data;
}

/** يُرحِّل إرسالية شراء مُسعَّرة بالكامل إلى فاتورة شراء حقيقية مؤكَّدة —
 * بعدها تظهر بكشف حساب المورّد. متاح فقط لإرساليات slip_type='PURCHASE'. */
export async function createPurchaseInvoiceFromDispatchSlip(
  id: string,
): Promise<{ id: string; invoiceNo: string }> {
  const res = await apiFetch<{ ok: boolean; data: { id: string; invoiceNo: string } }>(
    `/api/intake-dispatch-slips/${id}/create-purchase-invoice`,
    { method: 'POST' },
  );
  return res.data;
}

/** إرسالية «إنشاء مادة جديدة» بعد إضافة الأتواب: تُرجع الإرسالية الجاهزة للطباعة. */
export async function createItemCreationSlip(rollIds: string[], movementDate?: string) {
  const res = await apiFetch<{ ok: boolean; data: { id: string; slipNo: string; lineCount: number } }>('/api/intake-dispatch-slips/item-creation', {
    method: 'POST',
    body: JSON.stringify({ rollIds, ...(movementDate ? { movementDate } : {}) }),
  });
  return res.data;
}

/** تعديل إرسالية مخزون/شراء قبل الترحيل: المورد وأطوال/أوزان الأتواب، مع سبب إلزامي (يُسجَّل بحركة تدقيق لكل توب). */
export async function editIntakeDispatchSlip(
  id: string,
  body: { supplierId?: string | null; movementDate?: string; warehouseId?: string; locationId?: string | null; removeLineIds?: string[]; addRolls?: { itemId: string; colorId?: string | null; variantId?: string | null; lengthM?: number; weightKg?: number; widthCm?: number | null; gsm?: number | null; lotNo?: string | null }[]; rolls: { lineId: string; itemId?: string; colorId?: string | null; lengthM?: number; weightKg?: number; widthCm?: number | null; gsm?: number | null; lotNo?: string | null }[]; reason: string; excess?: import('../externalOverReceiptPolicy').OverReceiptConfirmation },
): Promise<{ changed: number; changes: string[] }> {
  const res = await apiFetch<{ ok: boolean; data: { changed: number; changes: string[] } }>(`/api/intake-dispatch-slips/${id}/edit`, { method: 'PATCH', body: JSON.stringify(body) });
  return res.data;
}

export async function getIntakeSlipHistory(id: string) {
  const res = await apiFetch<{ ok: boolean; data: import('../../components/common/OperationHistoryModal').OperationHistoryEntry[] }>(`/api/intake-dispatch-slips/${id}/history`);
  return res.data;
}
