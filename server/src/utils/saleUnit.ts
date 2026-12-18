/** وحدة بيع القماش حسب تعريف الخامة (fabric_items.unit) — نفس قواعد src/lib/saleUnit.ts (الواجهة). */
export type SaleUnit = 'meter' | 'kg';
const KG = new Set(['kg', 'kgs', 'kilo', 'kilogram', 'كغ', 'كج', 'كجم', 'كيلو', 'كيلوغرام', 'كيلوجرام']);
const METER = new Set(['meter', 'meters', 'metre', 'm', 'متر', 'م', 'أمتار', 'امتار']);
export function normalizeItemUnit(raw: unknown): SaleUnit | null {
  const v = String(raw ?? '').trim().toLowerCase();
  if (!v) return null;
  if (KG.has(v)) return 'kg';
  if (METER.has(v)) return 'meter';
  return null;
}
/** وحدة السطر المحفوظة (meter/yard/kg) مقابل وحدة الخامة: الياردة تُعدّ متراً (تحويل طول). */
export const lineSaleUnit = (u: string | null | undefined): SaleUnit => (u === 'kg' ? 'kg' : 'meter');

/**
 * وحدة وكمية سطر البيع الناشئ من توب (مسودة بيع/حجز/مزامنة المخزن): من تعريف الخامة إن عُرّفت، وإلا من أساس الإدخال.
 * لا تبديل تلقائي: تعارض أو وزن مفقود = خطأ VALIDATION برسالة واضحة.
 */
export function draftRollSale(r: { barcode?: string | null; entry_basis?: string | null; length_m?: unknown; kg?: unknown; item_unit?: unknown }): { unit: SaleUnit; quantity: number } {
  const fail = (m: string): never => { throw Object.assign(new Error(m), { code: 'VALIDATION' }); };
  const byWeight = r.entry_basis === 'WEIGHT';
  const itemUnit = normalizeItemUnit(r.item_unit);
  if (itemUnit === 'meter' && byWeight) fail(`التوب ${r.barcode ?? ''} مُدخل بالوزن لكن وحدة خامته «متر»: صحّح بيانات الخامة أو التوب قبل بيعه`);
  if (itemUnit === 'kg' && !byWeight) fail(`التوب ${r.barcode ?? ''} مُدخل بالطول لكن وحدة خامته «كيلو»: أعد إدخاله بالوزن أو صحّح وحدة الخامة قبل بيعه`);
  const kg = itemUnit ? itemUnit === 'kg' : byWeight;
  const quantity = kg ? Number(r.length_m) || 0 : Number(r.length_m) || 0; // توب الوزن: length_m = كغ
  if (kg && itemUnit && quantity <= 0) fail(`وزن التوب ${r.barcode ?? ''} غير مسجّل: أدخل الوزن الصافي لبيعه بالكيلو`);
  return { unit: kg ? 'kg' : 'meter', quantity };
}
