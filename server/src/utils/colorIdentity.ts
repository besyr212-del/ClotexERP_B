/**
 * هوية اللون التجارية: كود اللون التجاري هو عقدة المستوى الرابع في شجرة التصنيفات حصراً.
 * «لا كود» = فارغ أو 0 (كود الخام المعتمد) أو مطابق لاسم اللون (بقايا نسخ الاسم إلى الكود في نسخ قديمة).
 * لا يُعتبر الاسم ولا المعرّف الداخلي/التقني كوداً تجارياً.
 */
const clean = (v: unknown) => String(v ?? '').normalize('NFKC').replace(/ـ/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

export function isNoCommercialCode(code: unknown, names: unknown[] = []): boolean {
  const c = clean(code);
  if (!c || c === '0') return true;
  return names.some((n) => clean(n) === c);
}

/** الكود التجاري الفعلي كما أُدخل، أو '' عند غيابه. */
export function commercialColorCode(code: unknown, ...names: unknown[]): string {
  return isNoCommercialCode(code, names) ? '' : String(code).trim();
}

export function sameColorCode(a: unknown, b: unknown): boolean {
  return clean(a) === clean(b);
}
