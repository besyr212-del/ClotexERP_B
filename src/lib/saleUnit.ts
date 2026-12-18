/**
 * وحدة بيع القماش تُؤخذ من تعريف الخامة (fabric_items.unit) — لا تعريف جديد ولا تغيير للخامات.
 * القيم الموجودة في البيانات غير موحّدة ('meter' و'متر' و'kg'…) فتُوحَّد عند القراءة فقط.
 * لا تُبدَّل الوحدة تلقائياً أبداً عند نقص الطول/الوزن: تُرجَع رسالة تنبيه ويبقى السطر بوحدته.
 */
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

const pos = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(String(v ?? '').replace(/,/g, ''));
  return Number.isFinite(n) && n > 1e-6 ? n : 0;
};

export type RollSaleUnitInput = {
  itemUnit?: unknown;
  /** 'LENGTH' | 'WEIGHT' كما أُدخل التوب بالمخزون. */
  entryBasis?: string | null;
  /** length_m: متراً لتوب الطول، وكيلوغراماً لتوب الوزن (كميته أصلاً بالكيلو). */
  lengthM?: unknown;
  actualWeightKg?: unknown;
  calculatedWeightKg?: unknown;
};

export type RollSaleUnitResult = {
  unit: SaleUnit | null;
  /** الكمية المقترحة بوحدة البيع؛ null إن كانت ناقصة (لا تُستبدل الوحدة). */
  quantity: number | null;
  /** true = لا يُباع التوب بهذه الفاتورة حتى تُصحَّح البيانات (وحدة غير معرّفة/تعارض). */
  blocked: boolean;
  /** تنبيه واضح للمستخدم (للمنع أو لنقص بيانات). */
  warning: string | null;
};

/** يحدّد وحدة بيع التوب وكميته حسب تعريف الخامة، دون أي تبديل تلقائي. */
export function resolveRollSaleUnit(i: RollSaleUnitInput): RollSaleUnitResult {
  const unit = normalizeItemUnit(i.itemUnit);
  const byWeight = String(i.entryBasis ?? '').toUpperCase() === 'WEIGHT';
  if (!unit) return { unit: null, quantity: null, blocked: true, warning: 'وحدة الخامة غير معرّفة (متر/كيلو): عرّفها في بيانات الخامة قبل بيع هذا التوب.' };
  if (unit === 'meter') {
    if (byWeight) return { unit, quantity: null, blocked: true, warning: 'هذا التوب مُدخل بالوزن لكن وحدة خامته «متر»: صحّح بيانات الخامة أو التوب قبل بيعه. لم تُبدَّل الوحدة تلقائياً.' };
    const q = pos(i.lengthM);
    return { unit, quantity: q || null, blocked: false, warning: q ? null : 'طول هذا التوب غير مسجّل: أدخل الطول لإتمام البيع بالمتر. لم تُبدَّل الوحدة تلقائياً.' };
  }
  // خامة بالكيلو: لا يُباع إلا توب مُدخل بالوزن (كميته length_m = كغ). توب الطول لخامة بالكيلو تعارض بيانات: يُمنع (لا تبديل تلقائي).
  if (!byWeight) return { unit, quantity: null, blocked: true, warning: 'وحدة هذه الخامة «كيلو» لكن التوب مُدخل بالطول: أعد إدخاله بالوزن أو صحّح وحدة الخامة قبل بيعه. لم تُبدَّل الوحدة تلقائياً.' };
  const q = pos(i.lengthM);
  return { unit, quantity: q || null, blocked: false, warning: q ? null : 'وزن هذا التوب غير مسجّل: أدخل الوزن الصافي لإتمام البيع بالكيلو. لم تُبدَّل الوحدة تلقائياً.' };
}

/** قيمة السطر = الكمية بوحدته × سعر وحدته (متر: الطول × سعر المتر، كيلو: الوزن الصافي × سعر الكيلو). */
export const lineAmount = (quantity: unknown, price: unknown): number => {
  const q = Number(quantity), p = Number(price);
  return Number.isFinite(q) && Number.isFinite(p) ? Math.round((q * p + Number.EPSILON) * 100) / 100 : 0;
};

export const unitLabelAr = (u: SaleUnit | 'yard' | null | undefined): string => (u === 'kg' ? 'كغ' : u === 'yard' ? 'ياردة' : 'م');
