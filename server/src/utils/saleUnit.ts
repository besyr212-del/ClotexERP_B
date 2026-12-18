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
  const kg = itemUnit ? itemUnit === 'kg' : byWeight;
  // توب الوزن: length_m = كغ. توب الطول لخامة بالكيلو: يُباع كاملاً بوزنه الفعلي المسجّل (أو المحسوب إن لم يوجد فعلي).
  const quantity = kg && !byWeight ? Number(r.kg) || 0 : Number(r.length_m) || 0;
  if (kg && itemUnit && quantity <= 0) fail(`وزن التوب ${r.barcode ?? ''} غير مسجّل: أدخل الوزن الصافي الفعلي لبيعه بالكيلو`);
  return { unit: kg ? 'kg' : 'meter', quantity };
}

/** هل يُباع/يُحجز التوب بالكيلو؟ وحدة الخامة إن عُرّفت، وإلا أساس إدخال التوب. */
export function rollIsKg(itemUnit: unknown, entryBasis: string | null | undefined): boolean {
  const u = normalizeItemUnit(itemUnit);
  return u ? u === 'kg' : entryBasis === 'WEIGHT';
}

const KG_LIST = "'kg','kgs','kilo','kilogram','كغ','كج','كجم','كيلو','كيلوغرام','كيلوجرام'";
const METER_LIST = "'meter','meters','metre','m','متر','م','أمتار','امتار'";
/** تعبير SQL مكافئ لـ rollIsKg لتوب بالاسم المستعار fr (يقرأ وحدة الخامة بمستعلم فرعي). */
export const rollIsKgSql = (fr: string): string => {
  const u = `lower(trim((SELECT fiu.unit FROM fabric_items fiu WHERE fiu.id=${fr}.item_id)))`;
  return `(CASE WHEN ${u} IN (${KG_LIST}) THEN true WHEN ${u} IN (${METER_LIST}) THEN false ELSE ${fr}.entry_basis='WEIGHT' END)`;
};

/** كمية التوب بالأمتار لحسابات الأوردرات/الحجوزات: توب الوزن أو توب لخامة تُباع بالكيلو لا يُحتسب أمتاراً. */
export const orderMetersSql = (a: string): string => `CASE WHEN ${a}.entry_basis='WEIGHT' OR ${rollIsKgSql(a)} THEN 0 ELSE ${a}.length_m END`;
/** كمية التوب بالكيلو: توب الوزن (length_m=كغ)، أو توب طول لخامة بالكيلو بوزنه المسجّل (فعلي ثم محسوب؛ بلا وزن = 0). */
export const orderKgSql = (a: string): string => `CASE WHEN ${a}.entry_basis='WEIGHT' THEN COALESCE(${a}.actual_weight_kg,${a}.calculated_weight_kg,${a}.length_m) WHEN ${rollIsKgSql(a)} THEN COALESCE(${a}.actual_weight_kg,${a}.calculated_weight_kg,0) ELSE 0 END`;
