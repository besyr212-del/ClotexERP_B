import { useCallback, useEffect, useRef, useState } from 'react';
import { fetchMe, type AuthUser } from '../lib/api/authApi';
import { getStoredToken } from '../lib/api/client';
import {
  getBranchCurrencySessionEpoch,
  invalidateBranchCurrencySession,
  onBranchCurrencySessionReset,
} from '../lib/branchCurrencySession';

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

export interface BranchCurrencyStoreSnapshot {
  currency: 'EGP' | 'USD';
  loaded: boolean;
  loading: boolean;
  failed: boolean;
  epoch: number;
}

type BranchUserIdentity = Pick<AuthUser, 'companyCode' | 'companyName' | 'companyDefaultCurrency'> & {
  companyId?: string | null;
};

type BranchCurrencyFetcher = () => Promise<BranchUserIdentity>;

const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [500, 1200];

let fetcher: BranchCurrencyFetcher = fetchMe;
let retryDelaysMs: readonly number[] = DEFAULT_RETRY_DELAYS_MS;

function readActiveTokenIdentity(): string {
  try {
    const tok = getStoredToken();
    if (!tok) return '';
    const parts = tok.split('.');
    if (parts.length === 3) {
      const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const json = typeof atob === 'function' ? atob(b64) : Buffer.from(b64, 'base64').toString('utf8');
      const payload = JSON.parse(json) as { sub?: string; companyId?: string };
      if (payload.sub || payload.companyId) {
        return `${payload.sub ?? ''}:${payload.companyId ?? ''}`;
      }
    }
    return tok;
  } catch {
    return '';
  }
}

let storeEpoch = getBranchCurrencySessionEpoch();
let storeTokenKey: string | null = null;
let inFlightPromise: Promise<void> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let autoRetryIndex = 0;

let snapshot: BranchCurrencyStoreSnapshot = {
  currency: 'USD',
  loaded: false,
  loading: false,
  failed: false,
  epoch: storeEpoch,
};

const subscribers = new Set<(next: BranchCurrencyStoreSnapshot) => void>();

function cancelRetryTimer() {
  if (retryTimer !== null) {
    globalThis.clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function emitSnapshot() {
  const copy = { ...snapshot };
  for (const sub of Array.from(subscribers)) {
    sub(copy);
  }
}

function resetInternalStore(nextEpoch: number) {
  cancelRetryTimer();
  inFlightPromise = null;
  autoRetryIndex = 0;
  storeEpoch = nextEpoch;
  storeTokenKey = readActiveTokenIdentity();
  snapshot = {
    currency: 'USD',
    loaded: false,
    loading: false,
    failed: false,
    epoch: nextEpoch,
  };
  emitSnapshot();
}

onBranchCurrencySessionReset((newEpoch) => {
  resetInternalStore(newEpoch);
  if (subscribers.size > 0 && (fetcher !== fetchMe || Boolean(getStoredToken()))) {
    void ensureBranchCurrencyLoaded();
  }
});

function syncTokenChangeIfNeeded() {
  const currentTok = readActiveTokenIdentity();
  if (storeTokenKey !== null && currentTok !== storeTokenKey) {
    // تغيّر رمز الجلسة/الفرع مباشرةً دون المرور بدوال الدخول المعتادة
    invalidateBranchCurrencySession();
  } else if (storeTokenKey === null) {
    storeTokenKey = currentTok;
  }
}

export function getBranchCurrencySnapshot(): BranchCurrencyStoreSnapshot {
  syncTokenChangeIfNeeded();
  return { ...snapshot };
}

export function subscribeBranchCurrency(listener: (next: BranchCurrencyStoreSnapshot) => void): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}

export function ensureBranchCurrencyLoaded(): Promise<void> {
  syncTokenChangeIfNeeded();
  if (snapshot.loaded && snapshot.epoch === storeEpoch) {
    return Promise.resolve();
  }
  if (inFlightPromise) {
    return inFlightPromise;
  }

  cancelRetryTimer();
  const startedEpoch = storeEpoch;
  const startedTokenKey = storeTokenKey;
  snapshot = {
    ...snapshot,
    loading: true,
  };
  emitSnapshot();

  const p = fetcher()
    .then((user) => {
      if (startedEpoch !== storeEpoch || readActiveTokenIdentity() !== startedTokenKey) {
        return;
      }
      inFlightPromise = null;
      autoRetryIndex = 0;
      const resolved = inferFrontendBranchCurrency(user);
      snapshot = {
        currency: resolved,
        loaded: true,
        loading: false,
        failed: false,
        epoch: storeEpoch,
      };
      emitSnapshot();
    })
    .catch(() => {
      if (startedEpoch !== storeEpoch || readActiveTokenIdentity() !== startedTokenKey) {
        return;
      }
      inFlightPromise = null;
      snapshot = {
        ...snapshot,
        loaded: false,
        loading: false,
        failed: true,
        epoch: storeEpoch,
      };
      emitSnapshot();

      if (autoRetryIndex < retryDelaysMs.length) {
        const delay = retryDelaysMs[autoRetryIndex++];
        retryTimer = globalThis.setTimeout(() => {
          retryTimer = null;
          if (startedEpoch === storeEpoch && !snapshot.loaded) {
            void ensureBranchCurrencyLoaded();
          }
        }, delay);
      }
    });

  inFlightPromise = p;
  return p;
}

export function retryBranchCurrency(): Promise<void> {
  syncTokenChangeIfNeeded();
  cancelRetryTimer();
  autoRetryIndex = 0;
  if (snapshot.loaded) {
    return Promise.resolve();
  }
  return ensureBranchCurrencyLoaded();
}

export function clearDefaultCurrencyCache(): void {
  invalidateBranchCurrencySession();
}

/** للاختبارات المعزولة فقط: تبديل دالة الجلب ومهل إعادة المحاولة التلقائية. */
export function setBranchCurrencyFetcherForTests(
  customFetcher: BranchCurrencyFetcher | null,
  customRetryDelaysMs?: readonly number[] | null,
): void {
  fetcher = customFetcher ?? fetchMe;
  retryDelaysMs = customRetryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
}

/** يحفظ تفضيل المستخدم دون إسقاط عملة الفرع المؤكدة. */
export function savePreferredCurrency(code: string): void {
  setPreferredCurrency(code);
}

function useBranchCurrencyStoreState(): BranchCurrencyStoreSnapshot {
  const [state, setState] = useState<BranchCurrencyStoreSnapshot>(() => getBranchCurrencySnapshot());
  useEffect(() => {
    const unsub = subscribeBranchCurrency((next) => {
      setState(next);
    });
    const current = getBranchCurrencySnapshot();
    setState(current);
    if (!current.loaded) {
      void ensureBranchCurrencyLoaded();
    }
    return unsub;
  }, []);
  return state;
}

/**
 * العملة الافتراضية للفرع الحالي.
 * C-061: عند فشل جلب بيانات الفرع يبقى loaded=false ولا يُعتمد USD كعملة مؤكدة.
 */
export function useDefaultCurrency(): {
  defaultCurrency: string;
  loaded: boolean;
  loading: boolean;
  failed: boolean;
  epoch: number;
  retry: () => void;
} {
  const state = useBranchCurrencyStoreState();
  const retry = useCallback(() => {
    void retryBranchCurrency();
  }, []);
  return {
    defaultCurrency: state.currency,
    loaded: state.loaded,
    loading: state.loading,
    failed: state.failed,
    epoch: state.epoch,
    retry,
  };
}

/**
 * حالة عملة نموذج: تبدأ USD مؤقتاً ثم تتبنّى عملة الفرع الافتراضية فور وصولها — فقط إن لم يغيّرها المستخدم يدوياً ضمن نفس جلسة الفرع.
 * عند تبديل الفرع (تغيُّر epoch) يُعاد الضبط تلقائياً ليتبنّى عملة الفرع الجديد.
 */
export function useCurrencyWithBranchDefault<T extends string = string>(
  allowed?: readonly T[],
): [T, (v: T) => void] {
  const { defaultCurrency, loaded, epoch } = useDefaultCurrency();
  const [value, setValue] = useState<T>(() => {
    const snap = getBranchCurrencySnapshot();
    if (snap.loaded && (!allowed || (allowed as readonly string[]).includes(snap.currency))) {
      return snap.currency as T;
    }
    return 'USD' as T;
  });
  const touched = useRef(false);
  const lastEpochRef = useRef(epoch);

  useEffect(() => {
    if (lastEpochRef.current !== epoch) {
      lastEpochRef.current = epoch;
      touched.current = false;
      if (!loaded) {
        setValue('USD' as T);
        return;
      }
    }
    if (!loaded || touched.current) return;
    const ok = !allowed || (allowed as readonly string[]).includes(defaultCurrency);
    if (ok) setValue(defaultCurrency as T);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loaded, defaultCurrency, epoch]);

  return [
    value,
    (v: T) => {
      touched.current = true;
      setValue(v);
    },
  ];
}

/**
 * عملة التسعير الملزِمة للفرع النشط:
 * - مصر (`مصر` / `EG` / `EGP`) ⇒ `EGP` ومُقفلة (`locked: true` بعد `loaded: true`).
 * - سوريا وتركيا (`CLOTEX-MAIN` / `SY` / `تركيا` / `TR`) ⇒ `USD` افتراضياً مع إمكانية التعديل وتنبيه المخالفة.
 */
export function useBranchPricingCurrency(): {
  currency: 'EGP' | 'USD';
  locked: boolean;
  loaded: boolean;
  loading: boolean;
  failed: boolean;
  epoch: number;
  retry: () => void;
} {
  const state = useBranchCurrencyStoreState();
  const retry = useCallback(() => {
    void retryBranchCurrency();
  }, []);
  return {
    currency: state.currency,
    locked: state.loaded && state.currency === 'EGP',
    loaded: state.loaded,
    loading: state.loading,
    failed: state.failed,
    epoch: state.epoch,
    retry,
  };
}
