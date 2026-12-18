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
