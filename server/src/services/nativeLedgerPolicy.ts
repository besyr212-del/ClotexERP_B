/**
 * سياسة «الأستاذ بالعملة الأصلية» (فرع مصر): الفواتير والسندات والمرتجعات والخصومات والمصروفات والقيود
 * تُسجَّل وتُرحَّل بالجنيه المصري دائماً، ولا يُحوَّل القيد للدولار مهما كان سعر الصرف المُدخَل.
 *
 * فصل مفهومين (قرار المالك 2026-12-12):
 *  - سعر العرض: لعرض ما يعادل المبلغ بالدولار اختيارياً (كشوف/تقارير)؛ لا يُخزَّن في قيد ولا يغيّر رصيداً ولا ينشئ فروق صرف.
 *  - سعر التنفيذ: لعملية مالية فعلية بين عملتين مختلفتين (تحويل/صرف) — مسار مستقل مستقبلاً (convert_* في السند).
 * الفروع الأخرى (سوريا/تركيا) لا تتأثر: تبقى على منطقها الحالي إلى حين دراسة الأثر.
 */
type Db = { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }> };

/** فرع «الأستاذ الأصلي» هو الذي عملته الافتراضية الجنيه المصري. */
export async function nativeLedgerCurrency(db: Db, companyId: string): Promise<string | null> {
  const r = await db.query(`SELECT default_currency_code FROM companies WHERE id=$1`, [companyId]);
  const c = String(r.rows[0]?.default_currency_code ?? '').trim().toUpperCase();
  return c === 'EGP' ? 'EGP' : null;
}

/**
 * يعيد قيمة convertToUsd الفعلية: false دائماً لمستند بعملة الفرع الأصلية (EGP في فرع مصر)،
 * وإلا القيمة المطلوبة كما هي (سلوك الفروع الأخرى دون تغيير).
 */
export async function effectiveConvertToUsd(
  db: Db,
  companyId: string,
  currencyCode: string,
  requested: boolean | undefined,
): Promise<boolean | undefined> {
  const ccy = String(currencyCode || '').trim().toUpperCase();
  if (ccy === 'USD') return requested;
  const native = await nativeLedgerCurrency(db, companyId);
  if (native && ccy === native) return false;
  return requested;
}

/** استيراد كشوف/أرصدة افتتاحية: في فرع الأستاذ الأصلي (مصر) لا يُقبل إلا عملة الفرع (EGP) — منع تسجيل كشف بعملة خاطئة. */
export async function assertImportCurrencyMatchesBranch(db: Db, companyId: string, currencyCode: string): Promise<void> {
  const native = await nativeLedgerCurrency(db, companyId);
  const ccy = String(currencyCode || '').trim().toUpperCase();
  if (native && ccy !== native) {
    throw Object.assign(new Error(`عملة هذا الفرع هي ${native}: لا يمكن استيراد كشوف أو أرصدة بعملة ${ccy || '—'} — اختر ${native}`), { code: 'VALIDATION' });
  }
}
