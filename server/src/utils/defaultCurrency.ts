/**
 * ملاحظة مدير بشير: «في المعاملات المادية لفرع مصر اعتماد الجنيه كعملة افتراضية، مع السماح بتغييرها».
 * العملة الافتراضية للمعاملات إعداد لكل فرع (مثل اللغة الافتراضية)، وتختلف عن عملة الأساس المحاسبية
 * (USD ثابتة). هي فقط القيمة الابتدائية بنماذج الفواتير والمصروفات…، ويظل تغييرها يدوياً مسموحاً.
 */

export const SUPPORTED_TRANSACTION_CURRENCIES = ['USD', 'EGP', 'TRY', 'SYP'] as const;
export type TransactionCurrency = (typeof SUPPORTED_TRANSACTION_CURRENCIES)[number];

/** يرجع الرمز بحروف كبيرة إن كان مدعوماً، وإلا null. */
export function normalizeTransactionCurrency(value: unknown): TransactionCurrency | null {
  const v = String(value ?? '').trim().toUpperCase();
  return (SUPPORTED_TRANSACTION_CURRENCIES as readonly string[]).includes(v) ? (v as TransactionCurrency) : null;
}

/** القيمة الفعلية للفرع: المضبوطة وإلا USD (سلوك ما قبل الإعداد دون أي تغيير). */
export function effectiveDefaultCurrency(stored: unknown): TransactionCurrency {
  return normalizeTransactionCurrency(stored) ?? 'USD';
}

/**
 * عملة التسعير الملزِمة لفرع ما: إن كانت عملته الافتراضية غير USD (مثل مصر = EGP) فالتسعير بها فقط؛
 * الفروع بلا عملة مضبوطة (سوريا/تركيا حالياً) لا قيد عليها (null).
 */
export function enforcedPricingCurrency(stored: unknown): TransactionCurrency | null {
  const eff = normalizeTransactionCurrency(stored);
  return eff && eff !== 'USD' ? eff : null;
}

/** يستعلم عن العملة الافتراضية الفعلية للفرع من جدول companies (مع السقوط لـ USD عند الفراغ). */
export async function resolveCompanyDefaultCurrency(
  db: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<{ default_currency_code?: string | null }> }> },
  companyId: string,
): Promise<TransactionCurrency> {
  const r = await db.query(`SELECT default_currency_code FROM companies WHERE id = $1`, [companyId]);
  return effectiveDefaultCurrency(r.rows[0]?.default_currency_code);
}

