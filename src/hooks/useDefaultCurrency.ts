import { useEffect, useRef, useState } from 'react';
import { fetchMe } from '../lib/api/authApi';

const EGYPT_CODE_RE = /^(?:EG|EGY|EGYPT|مصر)$/i;
const EGYPT_NAME_RE = /(?:^|\s)مصر(?:\s|$)|egypt/i;
const USD_BRANCH_CODE_RE = /^(?:SY|SYR|SYRIA|CLOTEX-MAIN|سوريا|TR|TUR|TURKEY|تركيا)$/i;
const USD_BRANCH_NAME_RE = /(?:سوريا|تركيا|syria|turkey|türkiye)/i;

/**
 * السياسة الصارمة لعملة الفرع الافتراضية (N-0264):
 * - مصر (`مصر` / `EG` أو `EGP`) ⇒ EGP (مقفل في التسعير).
 * - سوريا (`CLOTEX-MAIN` / `SY`) وتركيا (`تركيا` / `TR`) ⇒ USD.
 */
export function inferFrontendBranchCurrency(
  u: { companyCode?: string | null; companyName?: string | null; companyDefaultCurrency?: string | null } | null | undefined,
): 'EGP' | 'USD' {
  const code = String(u?.companyCode ?? '').trim();
  const name = String(u?.companyName ?? '').trim();
  const stored = String(u?.companyDefaultCurrency ?? '').trim().toUpperCase();
  if (EGYPT_CODE_RE.test(code) || EGYPT_NAME_RE.test(name) || stored === 'EGP') return 'EGP';
  if (USD_BRANCH_CODE_RE.test(code) || USD_BRANCH_NAME_RE.test(name)) return 'USD';
  return stored === 'EGP' ? 'EGP' : 'USD';
}

/**
 * ملاحظة مدير بشير: العملة الافتراضية للمعاملات بفرع مصر = الجنيه (مع السماح بتغييرها في غير تسعير المصنعية).
 * تأتي من إعداد الفرع (/auth/me → companyDefaultCurrency). نخزّن الطلب مؤقتاً بالذاكرة ليُشارَك بين النماذج،
 * ونفرّغه عند تبديل الفرع (clearDefaultCurrencyCache).
 */
let cache: Promise<string> | null = null;

const PREFERRED_KEY = 'clotex.preferredCurrency';

/** عملة يفضّلها المستخدم — مخزّنة على هذا المتصفح فقط. */
export function getPreferredCurrency(): string | null {
  try {
    const v = localStorage.getItem(PREFERRED_KEY);
    return v && /^[A-Z]{3}$/.test(v) ? v : null;
  } catch {
    return null;
  }
}

export function setPreferredCurrency(code: string): void {
  try {
    localStorage.setItem(PREFERRED_KEY, String(code).toUpperCase());
  } catch {
    /* التخزين غير متاح — يبقى الافتراضي للفرع */
  }
}

export function clearDefaultCurrencyCache(): void {
  cache = null;
  branchCache = null;
}

/** يحفظ تفضيل المستخدم ويُبطل الذاكرة لتتبنّاه النماذج التالية. */
export function savePreferredCurrency(code: string): void {
  setPreferredCurrency(code);
  cache = null;
}

function loadDefaultCurrency(): Promise<string> {
  if (!cache) {
    cache = fetchMe()
      .then((u) => inferFrontendBranchCurrency(u))
      .catch(() => {
        cache = null; // لا نخزّن الفشل
        return 'USD';
      });
  }
  return cache;
}

/** العملة الافتراضية للفرع الحالي ('USD' حتى تصل أو إن لم تُضبط). */
export function useDefaultCurrency(): { defaultCurrency: string; loaded: boolean } {
  const [state, setState] = useState<{ defaultCurrency: string; loaded: boolean }>({ defaultCurrency: 'USD', loaded: false });
  useEffect(() => {
    let cancelled = false;
    void loadDefaultCurrency().then((c) => {
      if (!cancelled) setState({ defaultCurrency: c, loaded: true });
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return state;
}

/**
 * حالة عملة نموذج: تبدأ USD ثم تتبنّى عملة الفرع الافتراضية فور وصولها — فقط إن لم يغيّرها المستخدم يدوياً.
 * `allowed` يحصر القيم المقبولة (نماذج تدعم قائمة عملات محدودة)؛ خارجها يبقى USD.
 */
export function useCurrencyWithBranchDefault<T extends string = string>(allowed?: readonly T[]): [T, (v: T) => void] {
  const { defaultCurrency, loaded } = useDefaultCurrency();
  const [value, setValue] = useState<T>('USD' as T);
  const touched = useRef(false);
  useEffect(() => {
    if (!loaded || touched.current) return;
    const ok = !allowed || (allowed as readonly string[]).includes(defaultCurrency);
    if (ok) setValue(defaultCurrency as T);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, defaultCurrency]);
  return [
    value,
    (v: T) => {
      touched.current = true;
      setValue(v);
    },
  ];
}

let branchCache: Promise<'EGP' | 'USD'> | null = null;
/**
 * عملة التسعير الملزِمة للفرع النشط:
 * - مصر (`مصر` / `EG` / `EGP`) ⇒ `EGP` ومُقفلة (`locked: true`).
 * - سوريا وتركيا (`CLOTEX-MAIN` / `SY` / `تركيا` / `TR`) ⇒ `USD` افتراضياً مع إمكانية التعديل وتنبيه المخالفة.
 */
export function useBranchPricingCurrency(): { currency: 'EGP' | 'USD'; locked: boolean; loaded: boolean } {
  const [state, setState] = useState<{ currency: 'EGP' | 'USD'; loaded: boolean }>({ currency: 'USD', loaded: false });
  useEffect(() => {
    let cancelled = false;
    if (!branchCache) {
      branchCache = fetchMe()
        .then((u) => inferFrontendBranchCurrency(u))
        .catch(() => {
          branchCache = null;
          return 'USD';
        });
    }
    void branchCache.then((v) => {
      if (!cancelled) setState({ currency: v, loaded: true });
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return { currency: state.currency, locked: state.currency === 'EGP', loaded: state.loaded };
}

