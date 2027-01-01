import type { Invoice, InvoiceItem } from '../types';
import { resolveDisplayMaterialCode, displayItemCode } from './importDisplay';

/** عرض في نموذج إنشاء فاتورة جديدة قبل الحفظ — لا يُخزَّن كـ invoice_no. */
export const INVOICE_NUMBER_PENDING_LABEL = 'سيتم توليده عند الحفظ';

/** عرض عندما لا يوجد invoice_no في بيانات القائمة أو التفاصيل. */
export const INVOICE_NUMBER_MISSING_LABEL = 'بدون رقم';

export function normalizeStoredInvoiceNo(value: unknown): string {
  return String(value ?? '').trim();
}

/** رقم مخزَّن للعرض في القوائم والتفاصيل — لا يُستخدم كـ invoice_no في الطلبات. */
export function displayStoredInvoiceNo(value: unknown): string {
  const t = normalizeStoredInvoiceNo(value);
  return t || INVOICE_NUMBER_MISSING_LABEL;
}

function numFromDb(value: unknown): number {
  if (value == null || value === '') return 0;
  const n = typeof value === 'number' ? value : Number(String(value).replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
}

function optionalNumFromDb(value: unknown): number | undefined {
  if (value == null || value === '') return undefined;
  const n = typeof value === 'number' ? value : Number(String(value).replace(/,/g, ''));
  return Number.isFinite(n) ? n : undefined;
}

function isoDate(value: unknown): string {
  if (value == null) return '';
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function parseMetadata(value: unknown): Record<string, unknown> {
  if (!value) return {};
  if (typeof value === 'object') return value as Record<string, unknown>;
  if (typeof value !== 'string') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function stringFromMeta(meta: Record<string, unknown>, keys: string[], fallback = ''): string {
  for (const key of keys) {
    const value = meta[key];
    const s = String(value ?? '').trim();
    if (s) return s;
  }
  return fallback;
}

function mapLineToInvoiceItem(l: Record<string, unknown>): InvoiceItem {
  const unit = l.unit === 'kg' ? 'kg' : l.unit === 'yard' ? 'yard' : 'meter';
  const rollId =
    l.fabric_roll_id != null
      ? String(l.fabric_roll_id)
      : l.yarn_lot_id != null
        ? String(l.yarn_lot_id)
        : undefined;
  const meta = parseMetadata(l.metadata);
  const description = String(l.description ?? '');
  const cutBarcode = String(l.cut_barcode ?? '').trim();
  const rollItemName = String(l.roll_item_name ?? '').trim();
  // وصف سطر القص «قص توب» ليس اسم الخامة
  const materialName = stringFromMeta(meta, ['materialName', 'fabricName'], (cutBarcode && rollItemName) || description || rollItemName);
  // اللوط: من بيانات السطر إن وُجد، وإلا من التوب نفسه (يصل من الخادم كـ roll_lot_no)
  const rollNo = stringFromMeta(meta, ['rollNo', 'rollNumber']) || String(l.roll_lot_no ?? '').trim();
  // سطر القص يعرض باركود القطعة المباعة (هو المطلوب مسحه للمرتجع)، والأصل معلومة تحته
  const supplierBarcode = cutBarcode || stringFromMeta(meta, ['supplierBarcode', 'barcode']) || String(l.roll_barcode ?? '').trim();
  const printBarcode = cutBarcode || stringFromMeta(meta, ['printBarcode']);
  const rawQrPayload = stringFromMeta(meta, ['rawQrPayload']) || undefined;
  const storedDesignCode = stringFromMeta(meta, ['designCode', 'dsamNumber']);
  const supplierMaterialCode =
    stringFromMeta(meta, ['supplierMaterialCode', 'supplierCode', 'supplier_code_item']) ||
    String(l.item_supplier_code ?? '').trim();
  const itemInternalCode = displayItemCode(String(l.item_internal_code ?? '').trim());
  return {
    lineId: l.id != null ? String(l.id) : undefined,
    fabricId: rollId || String(l.id ?? ''),
    quantity: numFromDb(l.quantity),
    unitType: unit,
    unitPrice: numFromDb(l.unit_price ?? l.unit_cost),
    lineDiscount: numFromDb(l.line_discount),
    total: numFromDb(l.line_total),
    fabricName: materialName,
    materialName,
    designCode: resolveDisplayMaterialCode({
      internalCode: itemInternalCode || storedDesignCode,
      supplierCode: supplierMaterialCode,
      rawQrPayload,
    }),
    rollNumber: rollNo,
    rollNo,
    colorCode: (stringFromMeta(meta, ['colorCode']) || String(l.roll_color_code ?? '').trim()),
    colorName: (stringFromMeta(meta, ['colorName']) || String(l.roll_color_name ?? '').trim()),
    barcode: supplierBarcode,
    supplierBarcode,
    printBarcode,
    ...(cutBarcode ? { cutOriginalBarcode: String(l.cut_original_barcode ?? '').trim() || undefined } : {}),
    rollsCount: optionalNumFromDb(meta.rolls ?? meta.rollsCount),
    weightKg: lineWeightKg(l, meta),
    weight: lineWeightKg(l, meta),
    widthCm: optionalNumFromDb(meta.widthCm ?? l.roll_width_cm),
    gsm: optionalNumFromDb(meta.gsm ?? l.roll_gsm),
    internalRollId: rollId,
    rawQrPayload,
    rawBarcodePayload: stringFromMeta(meta, ['rawBarcodePayload']) || undefined,
    note: stringFromMeta(meta, ['note']) || '',
    lineDate: stringFromMeta(meta, ['rowDate']) || undefined,
    excelUnitPrice: optionalNumFromDb(meta.excelUnitPrice),
    statementImport: meta.statementImport === true,
    returnedQuantity: optionalNumFromDb(l.returned_quantity),
  };
}

/** وزن السطر. سطر القص: وزن القطعة المباعة، ووزن التوب المربوط به هو الباقي على الأصل فلا يُعرض. */
function lineWeightKg(l: Record<string, unknown>, meta: Record<string, unknown>): number | undefined {
  if (l.cut_barcode) return optionalNumFromDb(l.cut_weight_kg);
  return optionalNumFromDb(meta.weightKg ?? meta.weight ?? l.roll_weight_kg);
}

function normalizeDocumentStatus(value: unknown): Invoice['documentStatus'] | undefined {
  const s = String(value ?? '').toUpperCase();
  if (s === 'DRAFT' || s === 'CONFIRMED' || s === 'VOIDED') return s;
  return undefined;
}

function paymentFromHeader(h: Record<string, unknown>): Invoice['status'] {
  return (h.payment_status as Invoice['status']) || 'unpaid';
}

/** تحويل كمية السطر إلى أمتار للعرض في نموذج الفاتورة (النموذج يرسل meter عند الحفظ). */
function lineQuantityToDisplayMeters(line: Record<string, unknown>): number {
  const qty = numFromDb(line.quantity);
  const unit = line.unit === 'yard' ? 'yard' : 'meter';
  if (unit === 'yard') return Math.round(qty * 0.9144 * 1000) / 1000;
  return qty;
}

/** حقول سطر لملء `InvoiceForm` من استجابة GET الفاتورة (بدون `id` المحلي للنموذج). */
export type InvoiceFormLineDraft = {
  unit: 'meter' | 'kg';
  materialName: string;
  dsamNumber: string;
  rollNo: string;
  colorCode: string;
  colorName: string;
  length: string;
  widthCm: string;
  gsm: string;
  weight: string;
  price: string;
  note: string;
  supplierBarcode: string;
  printBarcode: string;
  qualityGrade: string;
  internalRollId: string;
  rawQrPayload: string;
  rawBarcodePayload: string;
  customerOrderLineId?: string;
  orderReferencePrice?:number;
  shownColor: { name: string; code: string };
  /** رقم السطر المحفوظ: يعيده الحفظ كي تُعدَّل سطور الخيط والمواد في مكانها. */
  savedLineId?: string;
};

export function buildInvoiceFormLineDraftsFromDbLines(lines: Record<string, unknown>[]): InvoiceFormLineDraft[] {
  return lines.map((l) => {
    const meta = parseMetadata(l.metadata);
    const description = String(l.description ?? '');
    // سطر «قص وبيع»: باركود القطعة المباعة واسم الخامة، كما في عرض الفاتورة، لا باركود الأصل ووصف «قص توب»
    const cutBarcode = String(l.cut_barcode ?? '').trim();
    const rollItemName = String(l.roll_item_name ?? '').trim();
    const materialName = stringFromMeta(meta, ['materialName', 'fabricName'], (cutBarcode && rollItemName) || description || rollItemName);
    const rollNo = stringFromMeta(meta, ['rollNo', 'rollNumber']) || String(l.roll_lot_no ?? '').trim();
    const supplierBarcode = cutBarcode || stringFromMeta(meta, ['supplierBarcode', 'barcode']) || String(l.roll_barcode ?? '').trim();
    const printBarcode = cutBarcode || stringFromMeta(meta, ['printBarcode']);
    // سطر الكيلو خيط (دفعة) أو قماش (توب): يُحفظ مرجعه أياً كان، وإلا أنشأ حفظ التعديل توباً جديداً
    const isKgLine = l.unit === 'kg';
    const rollId = String((isKgLine ? l.yarn_lot_id ?? l.fabric_roll_id : l.fabric_roll_id) ?? '').trim();
    const lengthM = lineQuantityToDisplayMeters(l);
    const priceNum = numFromDb(l.unit_cost ?? l.unit_price);
    const colorCode = stringFromMeta(meta, ['colorCode']) || String(l.roll_color_code ?? '').trim();
    const colorName = stringFromMeta(meta, ['colorName']) || String(l.roll_color_name ?? '').trim();
    const rawQrPayload = stringFromMeta(meta, ['rawQrPayload']) || '';
    const storedDesignCode = stringFromMeta(meta, ['designCode', 'dsamNumber']);
    const supplierMaterialCode =
      stringFromMeta(meta, ['supplierMaterialCode', 'supplierCode', 'supplier_code_item']) ||
      String(l.item_supplier_code ?? '').trim();
    const itemInternalCode = displayItemCode(String(l.item_internal_code ?? '').trim());
    return {
      unit: isKgLine ? 'kg' : 'meter',
      orderReferencePrice:optionalNumFromDb(meta.orderReferencePrice)??undefined,
      materialName,
      dsamNumber:
        storedDesignCode ||
        resolveDisplayMaterialCode({
          internalCode: itemInternalCode,
          supplierCode: supplierMaterialCode,
          rawQrPayload: rawQrPayload || undefined,
        }),
      rollNo,
      colorCode,
      colorName,
      shownColor: { name: colorName, code: colorCode },
      savedLineId: l.id != null ? String(l.id) : undefined,
      length: lengthM > 0 ? String(lengthM) : '',
      widthCm: optionalNumFromDb(meta.widthCm ?? l.roll_width_cm) != null ? String(meta.widthCm ?? l.roll_width_cm) : '',
      gsm: optionalNumFromDb(meta.gsm ?? l.roll_gsm) != null ? String(meta.gsm ?? l.roll_gsm) : '',
      weight:
        lineWeightKg(l, meta) != null ? String(lineWeightKg(l, meta)) : '',
      price: priceNum > 0 ? String(priceNum) : '',
      note: stringFromMeta(meta, ['note']) || '',
      supplierBarcode,
      printBarcode,
      qualityGrade: stringFromMeta(meta, ['qualityGrade']),
      internalRollId: rollId,
      rawQrPayload: stringFromMeta(meta, ['rawQrPayload']) || '',
      rawBarcodePayload: stringFromMeta(meta, ['rawBarcodePayload']) || '',
      customerOrderLineId:
        l.customer_order_line_id != null
          ? String(l.customer_order_line_id)
          : stringFromMeta(meta, ['customerOrderLineId']) || undefined,
    };
  });
}

/** تفاصيل كاملة من GET /api/sales-invoices/:id */
export function mapSalesInvoiceDetailToInvoice(data: {
  header: Record<string, unknown>;
  lines: Record<string, unknown>[];
}): Invoice {
  const h = data.header;
  const cn = h.customer_name != null ? String(h.customer_name).trim() : '';
  const cphone = h.customer_phone != null ? String(h.customer_phone).trim() : '';
  const caddr = h.customer_address != null ? String(h.customer_address).trim() : '';
  return {
    id: String(h.id),
    date: isoDate(h.invoice_date),
    type: 'sale',
    partyId: String(h.customer_id),
    partyDisplayName: cn || undefined,
    partyPhone: cphone || undefined,
    partyAddress: caddr || undefined,
    invoiceNumber: displayStoredInvoiceNo(h.invoice_no),
    currency: String(h.currency_code ?? 'USD'),
    exchangeRateToUsd: optionalNumFromDb(h.exchange_rate_to_usd),
    warehouse: h.warehouse_label ? String(h.warehouse_label) : undefined,
    notes: h.notes ? String(h.notes) : undefined,
    subtotal: numFromDb(h.subtotal),
    discountTotal: numFromDb(h.discount_total),
    taxTotal: numFromDb(h.tax_total),
    totalAmount: numFromDb(h.total_amount),
    paidAmount: numFromDb(h.paid_amount),
    remainingAmount: numFromDb(h.remaining_amount),
    subtotalUsd: optionalNumFromDb(h.subtotal_usd),
    discountUsd: optionalNumFromDb(h.discount_total_usd),
    taxUsd: optionalNumFromDb(h.tax_total_usd),
    totalAmountUsd: optionalNumFromDb(h.total_amount_usd),
    paidAmountUsd: optionalNumFromDb(h.paid_amount_usd),
    remainingAmountUsd: optionalNumFromDb(h.remaining_amount_usd),
    status: paymentFromHeader(h),
    paymentStatus: paymentFromHeader(h),
    documentStatus: normalizeDocumentStatus(h.document_status),
    items: data.lines.map(mapLineToInvoiceItem),
    returnedAmount: numFromDb(h.returned_amount),
    moneyHidden: Boolean(h.money_hidden),
  };
}

export function mapPurchaseInvoiceDetailToInvoice(data: {
  header: Record<string, unknown>;
  lines: Record<string, unknown>[];
}): Invoice {
  const h = data.header;
  const sn = h.supplier_name != null ? String(h.supplier_name).trim() : '';
  const sphone = h.supplier_phone != null ? String(h.supplier_phone).trim() : '';
  const saddr = h.supplier_address != null ? String(h.supplier_address).trim() : '';
  return {
    id: String(h.id),
    date: isoDate(h.invoice_date),
    type: 'purchase',
    partyId: String(h.supplier_id),
    partyDisplayName: sn || undefined,
    partyPhone: sphone || undefined,
    partyAddress: saddr || undefined,
    invoiceNumber: displayStoredInvoiceNo(h.invoice_no),
    currency: String(h.currency_code ?? 'USD'),
    exchangeRateToUsd: optionalNumFromDb(h.exchange_rate_to_usd),
    warehouse: h.warehouse_label ? String(h.warehouse_label) : undefined,
    notes: h.notes ? String(h.notes) : undefined,
    subtotal: numFromDb(h.subtotal),
    discountTotal: numFromDb(h.discount_total),
    taxTotal: numFromDb(h.tax_total),
    totalAmount: numFromDb(h.total_amount),
    paidAmount: numFromDb(h.paid_amount),
    remainingAmount: numFromDb(h.remaining_amount),
    subtotalUsd: optionalNumFromDb(h.subtotal_usd),
    discountUsd: optionalNumFromDb(h.discount_total_usd),
    taxUsd: optionalNumFromDb(h.tax_total_usd),
    totalAmountUsd: optionalNumFromDb(h.total_amount_usd),
    paidAmountUsd: optionalNumFromDb(h.paid_amount_usd),
    remainingAmountUsd: optionalNumFromDb(h.remaining_amount_usd),
    status: paymentFromHeader(h),
    paymentStatus: paymentFromHeader(h),
    documentStatus: normalizeDocumentStatus(h.document_status),
    items: data.lines.map(mapLineToInvoiceItem),
    moneyHidden: Boolean(h.money_hidden),
  };
}

export type ListedSaleInvoice = Invoice & { workflowState?: 'DRAFT' | 'RESERVED' | 'SENT' | 'PROCESSING' | 'PRICED' | 'DELIVERED' | 'APPROVED' | null; reservationId?: string | null; reservationNo?: string | null; sentAt?: string | null; sentByName?: string | null; partyLabel?: string; needsPricing?: boolean; pricingState?: 'WAITING' | 'PARTIAL' | 'FULL' | 'APPROVED' | null; moneyHidden?: boolean };

export function mapSalesListRowToInvoice(row: Record<string, unknown>): ListedSaleInvoice {
  const cn = row.customer_name != null ? String(row.customer_name).trim() : '';
  return {
    id: String(row.id),
    date: isoDate(row.invoice_date),
    type: 'sale',
    partyId: String(row.customer_id),
    partyDisplayName: cn || undefined,
    invoiceNumber: displayStoredInvoiceNo(row.invoice_no),
    currency: String(row.currency_code ?? 'USD'),
    exchangeRateToUsd: optionalNumFromDb(row.exchange_rate_to_usd),
    warehouse: row.warehouse_label ? String(row.warehouse_label) : undefined,
    notes: row.notes ? String(row.notes) : undefined,
    totalAmount: numFromDb(row.total_amount),
    paidAmount: numFromDb(row.paid_amount),
    remainingAmount: numFromDb(row.remaining_amount),
    returnedAmount: numFromDb(row.returned_amount),
    totalAmountUsd: optionalNumFromDb(row.total_amount_usd),
    paidAmountUsd: optionalNumFromDb(row.paid_amount_usd),
    remainingAmountUsd: optionalNumFromDb(row.remaining_amount_usd),
    status: (row.payment_status as Invoice['status']) || 'unpaid',
    paymentStatus: (row.payment_status as Invoice['status']) || 'unpaid',
    documentStatus: normalizeDocumentStatus(row.document_status),
    items: [],
    partyLabel: row.customer_name ? String(row.customer_name) : undefined,
    needsPricing: Boolean(row.needs_pricing),
    pricingState: (row.pricing_state as 'WAITING' | 'PARTIAL' | 'FULL' | 'APPROVED' | null) ?? null,
    workflowState: (row.workflow_state as ListedSaleInvoice['workflowState']) ?? null,
    reservationId: row.reservation_id ? String(row.reservation_id) : null,
    reservationNo: row.reservation_no ? String(row.reservation_no) : null,
    sentAt: row.sent_at ? String(row.sent_at) : null,
    sentByName: row.sent_by_name ? String(row.sent_by_name) : null,
    moneyHidden: Boolean(row.money_hidden),
  };
}

export type ListedPurchaseInvoice = Invoice & { partyLabel?: string; needsPricing?: boolean; pricingState?: 'WAITING' | 'PARTIAL' | 'FULL' | 'APPROVED' | null; moneyHidden?: boolean };

export function mapPurchaseListRowToInvoice(row: Record<string, unknown>): ListedPurchaseInvoice {
  const sn = row.supplier_name != null ? String(row.supplier_name).trim() : '';
  return {
    id: String(row.id),
    date: isoDate(row.invoice_date),
    type: 'purchase',
    partyId: String(row.supplier_id),
    partyDisplayName: sn || undefined,
    invoiceNumber: displayStoredInvoiceNo(row.invoice_no),
    currency: String(row.currency_code ?? 'USD'),
    exchangeRateToUsd: optionalNumFromDb(row.exchange_rate_to_usd),
    warehouse: row.warehouse_label ? String(row.warehouse_label) : undefined,
    notes: row.notes ? String(row.notes) : undefined,
    totalAmount: numFromDb(row.total_amount),
    paidAmount: numFromDb(row.paid_amount),
    remainingAmount: numFromDb(row.remaining_amount),
    totalAmountUsd: optionalNumFromDb(row.total_amount_usd),
    paidAmountUsd: optionalNumFromDb(row.paid_amount_usd),
    remainingAmountUsd: optionalNumFromDb(row.remaining_amount_usd),
    status: (row.payment_status as Invoice['status']) || 'unpaid',
    paymentStatus: (row.payment_status as Invoice['status']) || 'unpaid',
    documentStatus: normalizeDocumentStatus(row.document_status),
    items: [],
    partyLabel: row.supplier_name ? String(row.supplier_name) : undefined,
    needsPricing: Boolean(row.needs_pricing),
    pricingState: (row.pricing_state as 'WAITING' | 'PARTIAL' | 'FULL' | 'APPROVED' | null) ?? null,
    moneyHidden: Boolean(row.money_hidden),
  };
}
