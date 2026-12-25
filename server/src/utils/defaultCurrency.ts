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

const EGYPT_CODE_RE = /^(?:EG|EGY|EGYPT|مصر)$/i;
const EGYPT_NAME_RE = /(?:^|\s)مصر(?:\s|$)|egypt/i;
const USD_BRANCH_CODE_RE = /^(?:SY|SYR|SYRIA|CLOTEX-MAIN|سوريا|TR|TUR|TURKEY|تركيا)$/i;
const USD_BRANCH_NAME_RE = /(?:سوريا|تركيا|syria|turkey|türkiye)/i;

/**
 * السياسة الصارمة لعملة الفرع الافتراضية (N-0264):
 * - مصر (`مصر` / `EG` أو عملة محفوظة EGP) ⇒ EGP حصراً.
 * - سوريا (`CLOTEX-MAIN` / `SY`) وتركيا (`تركيا` / `TR`) ⇒ USD حصراً.
 */
export function inferBranchPolicyCurrency(
  company: { code?: unknown; name?: unknown; default_currency_code?: unknown } | null | undefined,
): 'EGP' | 'USD' {
  const code = String(company?.code ?? '').trim();
  const name = String(company?.name ?? '').trim();
  const stored = normalizeTransactionCurrency(company?.default_currency_code);
  if (EGYPT_CODE_RE.test(code) || EGYPT_NAME_RE.test(name) || stored === 'EGP') return 'EGP';
  if (USD_BRANCH_CODE_RE.test(code) || USD_BRANCH_NAME_RE.test(name)) return 'USD';
  return 'USD';
}

/**
 * عملة التسعير الملزِمة لفرع ما: إن كانت عملته الافتراضية غير USD (مثل مصر = EGP) فالتسعير بها فقط؛
 * الفروع بلا عملة مضبوطة (سوريا/تركيا حالياً) لا قيد عليها (null).
 */
export function enforcedPricingCurrency(stored: unknown): TransactionCurrency | null {
  const eff = normalizeTransactionCurrency(stored);
  return eff && eff !== 'USD' ? eff : null;
}

/**
 * عملة التسعير الملزِمة على مستوى الفرع (N-0264):
 * - مصر (`مصر` / `EG` / `EGP`) ⇒ تُلزم بـ EGP حصراً.
 * - سوريا وتركيا ⇒ افتراض USD دون حظر التجاوز اليدوي الصريح للعمليات المحلية.
 */
export function enforcedBranchPricingCurrency(
  company: { code?: unknown; name?: unknown; default_currency_code?: unknown } | null | undefined,
): 'EGP' | null {
  return inferBranchPolicyCurrency(company) === 'EGP' ? 'EGP' : null;
}

/** يستعلم عن العملة الافتراضية الفعلية للفرع وفق سياسة الفروع (مصر EGP، سوريا/تركيا USD). */
export async function resolveCompanyDefaultCurrency(
  db: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<{ code?: string | null; name?: string | null; default_currency_code?: string | null }> }> },
  companyId: string,
): Promise<'EGP' | 'USD'> {
  const r = await db.query(`SELECT code, name, default_currency_code FROM companies WHERE id = $1`, [companyId]);
  return inferBranchPolicyCurrency(r.rows[0]);
}
