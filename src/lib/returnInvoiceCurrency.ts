import { inferFrontendBranchCurrency } from '../hooks/useDefaultCurrency';
import type { SupportedCurrencyCode } from './api/exchangeRatesApi';

export const RETURN_ALLOWED_CURRENCIES = ['USD', 'SYP', 'TRY', 'EGP'] as const satisfies readonly SupportedCurrencyCode[];

export type ReturnCurrencyRateEntry = {
  currency_code: string;
  exchange_rate_to_usd: number | string;
};

export type ResolvedReturnCurrency = {
  currencyCode: SupportedCurrencyCode;
  exchangeRateToUsd: string;
};

export function normalizeReturnCurrency(
  code: string | null | undefined,
  fallback: SupportedCurrencyCode = 'USD',
): SupportedCurrencyCode {
  const upper = String(code ?? '').trim().toUpperCase() as SupportedCurrencyCode;
  return (RETURN_ALLOWED_CURRENCIES as readonly string[]).includes(upper) ? upper : fallback;
}

export function resolveRateForCurrency(
  currencyCode: SupportedCurrencyCode,
  exchangeRates: readonly ReturnCurrencyRateEntry[],
  fallbackRate = '1',
): string {
  if (currencyCode === 'USD') return '1';
  const found = exchangeRates.find(
    (x) => String(x.currency_code ?? '').trim().toUpperCase() === currencyCode,
  );
  if (found != null) {
    const n = Number(found.exchange_rate_to_usd);
    if (Number.isFinite(n) && n > 0) return String(found.exchange_rate_to_usd);
  }
  return fallbackRate;
}

/**
 * يحدّد عملة الفرع الافتراضية وسعر صرفها للمرتجع المستقل (مصر EGP، سوريا وتركيا USD).
 */
export function resolveBranchDefaultReturnCurrency(
  branchOrCurrency:
    | string
    | { companyCode?: string | null; companyName?: string | null; companyDefaultCurrency?: string | null }
    | null
    | undefined,
  exchangeRates: readonly ReturnCurrencyRateEntry[],
): ResolvedReturnCurrency {
  const rawCode =
    typeof branchOrCurrency === 'string'
      ? branchOrCurrency
      : inferFrontendBranchCurrency(branchOrCurrency);
  const currencyCode = normalizeReturnCurrency(rawCode, 'USD');
  return {
    currencyCode,
    exchangeRateToUsd: resolveRateForCurrency(currencyCode, exchangeRates, '1'),
  };
}

/**
 * المرتجع المرتبط بفاتورة يحتفظ بعملة الفاتورة الأصلية وسعر صرفها.
 */
export function resolveLinkedReturnCurrency(
  sourceHeader: { currency_code?: string | null; exchange_rate_to_usd?: number | string | null } | null | undefined,
  fallbackCurrency: SupportedCurrencyCode,
  exchangeRates: readonly ReturnCurrencyRateEntry[],
): ResolvedReturnCurrency {
  const currencyCode = normalizeReturnCurrency(sourceHeader?.currency_code, fallbackCurrency);
  const rawRate = sourceHeader?.exchange_rate_to_usd;
  const numRate = rawRate != null ? Number(rawRate) : NaN;
  const exchangeRateToUsd =
    currencyCode === 'USD'
      ? '1'
      : Number.isFinite(numRate) && numRate > 0
        ? String(rawRate)
        : resolveRateForCurrency(currencyCode, exchangeRates, '1');
  return { currencyCode, exchangeRateToUsd };
}

/**
 * تعديل مسودة مرتجع يحتفظ بالعملة وسعر الصرف المحفوظين في المسودة.
 */
export function resolveDraftReturnCurrency(
  saved: { currency_code?: string | null; exchange_rate_to_usd?: number | string | null } | null | undefined,
  branchDefaultCurrency: SupportedCurrencyCode,
  exchangeRates: readonly ReturnCurrencyRateEntry[],
): ResolvedReturnCurrency {
  const currencyCode = normalizeReturnCurrency(saved?.currency_code, branchDefaultCurrency);
  const rawRate = saved?.exchange_rate_to_usd;
  const numRate = rawRate != null ? Number(rawRate) : NaN;
  const exchangeRateToUsd =
    currencyCode === 'USD'
      ? '1'
      : Number.isFinite(numRate) && numRate > 0
        ? String(rawRate)
        : resolveRateForCurrency(currencyCode, exchangeRates, '1');
  return { currencyCode, exchangeRateToUsd };
}
