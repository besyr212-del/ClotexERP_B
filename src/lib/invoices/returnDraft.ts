import type { ReturnLineInput, ReturnType, SourceInvoiceLineForReturn } from '../api/returnsApi';

/** منطق مسودة المرتجع بلا واجهة: المتاح، والحسم والضريبة التناسبيان، والإجماليات بنفس تقريب الخادم. */

export type ReturnUnit = 'meter' | 'yard' | 'kg';

export interface ReturnItem {
  /** رقم ثابت على الشاشة، لا يُحفظ. */
  key: number;
  /** سطر الفاتورة الأصلية، أو null لمرتجع بلا فاتورة. */
  source: SourceInvoiceLineForReturn | null;
  description: string;
  name: string;
  code: string;
  color: string;
  barcode: string;
  unit: ReturnUnit;
  quantity: string;
  unitPrice: string;
  reason: string;
  /** معرّف التوب أو باركوده: الخادم يقبل الاثنين. */
  rollRef: string;
}

export interface SourceAmounts { subtotal: number; discountTotal: number; taxTotal: number }

const YARD = 0.9144;
const EPS = 1e-6;
const round2 = (n: number) => Math.round(n * 100) / 100;
const round3 = (n: number) => Math.round(n * 1000) / 1000;

export const unitOfLine = (unit: string): ReturnUnit => (unit === 'yard' ? 'yard' : unit === 'kg' ? 'kg' : 'meter');
export const quantityOf = (item: Pick<ReturnItem, 'quantity'>) => Math.max(0, Number(item.quantity) || 0);
export const metersOf = (item: Pick<ReturnItem, 'quantity' | 'unit'>) =>
  item.unit === 'kg' ? 0 : quantityOf(item) * (item.unit === 'yard' ? YARD : 1);

/** المتاح للإرجاع بوحدة السطر (الخادم يعيده بالأمتار، وبالكيلو لأسطر الكيلو). */
export const availableOf = (line: SourceInvoiceLineForReturn) =>
  round3(line.unit === 'yard' ? line.available_meters / YARD : line.available_meters);

/** وزن المرتجَع: السطر بالكيلو كميته وزنه، وسطر المتر حصته من الوزن المباع. null = غير معروف، ولا يُعرض صفراً. */
export const weightOf = (item: ReturnItem): number | null => {
  if (item.unit === 'kg') return quantityOf(item);
  const sold = Number(item.source?.quantity);
  const weight = Number(item.source?.roll_weight_kg);
  return weight > 0 && sold > 0 ? weight * Math.min(1, quantityOf(item) / sold) : null;
};

/** سبب يمنع حفظ السطر، أو null. عدة أسطر قد تخص سطر الفاتورة نفسه، فيُفحص مجموعها. */
export const itemProblem = (item: ReturnItem, items: readonly ReturnItem[]): 'quantity' | 'available' | 'description' | null => {
  if (quantityOf(item) <= 0) return 'quantity';
  if (!item.source) return item.description.trim() ? null : 'description';
  const taken = items.reduce((sum, other) => sum + (other.source?.id === item.source!.id ? quantityOf(other) : 0), 0);
  return taken > availableOf(item.source) + EPS ? 'available' : null;
};

export interface ReturnTotals { subtotal: number; discount: number; tax: number; total: number }

/** حصة المرتجع من حسم الفاتورة وضريبتها بنسبة قيمته، ما لم يكتبها المستخدم (`manual`). */
export const returnTotals = (
  items: readonly Pick<ReturnItem, 'quantity' | 'unitPrice'>[],
  source: SourceAmounts | null,
  manual: { discount: string | null; tax: string | null },
): ReturnTotals => {
  const subtotal = round2(items.reduce((sum, item) => sum + round2(quantityOf(item) * (Number(item.unitPrice) || 0)), 0));
  const ratio = source && source.subtotal > 0 ? Math.min(1, subtotal / source.subtotal) : 0;
  const pick = (typed: string | null, whole: number) => (typed != null ? round2(Math.max(0, Number(typed) || 0)) : round2(whole * ratio));
  const discount = pick(manual.discount, source?.discountTotal ?? 0);
  const tax = pick(manual.tax, source?.taxTotal ?? 0);
  return { subtotal, discount, tax, total: round2(subtotal - discount + tax) };
};

export const returnLines = (items: readonly ReturnItem[], type: ReturnType, fallbackDescription: string): ReturnLineInput[] =>
  items.map((item) => ({
    description: item.description.trim() || fallbackDescription,
    quantity: quantityOf(item),
    unitPrice: Number(item.unitPrice) || 0,
    unit: item.unit,
    fabricRollId: item.rollRef.trim() || item.source?.fabric_roll_id || null,
    fabricItemId: item.source?.fabric_item_id ?? null,
    ...(item.source && (type === 'SALES_RETURN' ? { originalSalesInvoiceLineId: item.source.id } : { originalPurchaseInvoiceLineId: item.source.id })),
    returnReason: item.reason.trim() || null,
  }));
