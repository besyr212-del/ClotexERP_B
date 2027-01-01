/** عميل HTTP للـ API — لا يحتوي على اعتمادات قاعدة البيانات */

import { tx } from '../orders/orderI18n';
import { detectClientPlatform } from '../clientPlatform';
import i18n from '../../i18n/config';
import { halfKey, wholeWindow } from '../workspace/sideHalf';
import { serverErrorText } from '../serverTextTr';
import { translateManufacturingMessage } from '../externalManufacturingI18n';

const TOKEN_KEY = 'fabric_erp_api_token';

/**
 * LocalStorage key for user-configured API URL (Electron desktop settings page).
 */
const API_URL_STORAGE_KEY = 'fabric_erp_api_base_url';

function normalizeApiUrl(url: string | null | undefined): string {
  if (url == null) return '';
  return String(url).trim().replace(/\/+$/, '');
}

function isElectronRuntime(): boolean {
  return typeof window !== 'undefined' && Boolean(window.fabricApp?.isElectron);
}

/** Packaged renderer build (production Vite bundle) inside Electron desktop shell */
function electronPackagedRenderer(): boolean {
  return isElectronRuntime() && Boolean(import.meta.env?.PROD);
}

/** Vite dev server + Electron: not the production bundle */
function electronViteDevShell(): boolean {
  return isElectronRuntime() && !import.meta.env?.PROD;
}

function browserProductionMode(): boolean {
  return !isElectronRuntime() && Boolean(import.meta.env?.PROD);
}

function browserDevelopmentMode(): boolean {
  return !isElectronRuntime() && !import.meta.env?.PROD;
}

function isLoopbackApiUrl(url: string): boolean {
  return /^(https?:\/\/)(localhost|127\.0\.0\.1)(:\d+)?$/i.test(url.trim());
}

let loggedApiResolution = false;

function readDesktopBootUrl(): string {
  try {
    const boot =
      typeof window !== 'undefined' && window.fabricApp && 'desktopApiBaseAtBoot' in window.fabricApp
        ? (window.fabricApp as { desktopApiBaseAtBoot?: string }).desktopApiBaseAtBoot
        : '';
    return normalizeApiUrl(boot);
  } catch {
    return '';
  }
}

function readLocalStorageApiUrl(): string {
  try {
    if (typeof localStorage === 'undefined') return '';
    return normalizeApiUrl(localStorage.getItem(API_URL_STORAGE_KEY));
  } catch {
    return '';
  }
}

/**
 * Electron: persisted settings, then localStorage, then VITE.
 * Packaged production falls back to loopback bundled API.
 * Electron + Vite HMR falls back to local dev Fastify (4010).
 */
function resolveElectronDesktopApiUrl(): string {
  const ordered = [
    readDesktopBootUrl(),
    readLocalStorageApiUrl(),
    normalizeApiUrl(import.meta.env?.VITE_API_BASE_URL as string | undefined),
  ];

  const pack = electronPackagedRenderer();

  const firstNonEmpty = ordered.find((u) => !!u);
  if (firstNonEmpty) return firstNonEmpty;

  if (pack) {
    return 'http://127.0.0.1:4010';
  }

  if (electronViteDevShell()) {
    return 'http://127.0.0.1:4010';
  }

  return '';
}

function resolveBrowserApiUrl(): string {
  const fromVite = normalizeApiUrl(import.meta.env?.VITE_API_BASE_URL as string | undefined);

  // Production browser mode must route through the current origin + Nginx.
  // Ignore localStorage so old Electron/dev values such as localhost:4010
  // cannot hijack the live website.
  if (browserProductionMode()) {
    if (fromVite && !isLoopbackApiUrl(fromVite)) return fromVite;
    return '';
  }

  // Browser development may still use local overrides when needed.
  if (browserDevelopmentMode()) {
    const fromLs = readLocalStorageApiUrl();
    if (fromLs) return fromLs;
  }

  return fromVite;
}

export function getApiBaseUrl(): string {
  const resolved = isElectronRuntime() ? resolveElectronDesktopApiUrl() : resolveBrowserApiUrl();

  if (typeof window !== 'undefined' && !loggedApiResolution) {
    loggedApiResolution = true;
    console.info('[fabric-api] عنوان الـ API المستخدم الآن:', resolved || '(فارغ — راجع الإعدادات)');
    if (isElectronRuntime()) {
      console.info(
        '[fabric-api] Electron: desktopApiBaseAtBoot -> localStorage -> VITE -> http://127.0.0.1:4010 (HMR or packaged)',
      );
    } else if (browserProductionMode()) {
      console.info('[fabric-api] Browser production: same-origin requests active; localStorage and loopback VITE overrides ignored.');
    }
  }

  return resolved;
}

/** Set a runtime API URL override (used by DesktopSettings page) */
export function setApiBaseUrl(url: string): void {
  try {
    if (url && url.trim()) {
      localStorage.setItem(API_URL_STORAGE_KEY, url.replace(/\/$/, ''));
    } else {
      localStorage.removeItem(API_URL_STORAGE_KEY);
    }
  } catch {
    /* ignore */
  }
}

/**
 * Storage strategy for the auth token.
 *
 *  - Electron desktop: use `sessionStorage` so the token is wiped when the
 *    BrowserWindow is destroyed. Result: every fresh app launch requires a
 *    new login (matches the "login screen on every launch" requirement),
 *    but the token still survives renderer reloads / HMR inside one session.
 *
 *  - Web: keep `localStorage` so users stay logged in across tabs and reloads.
 *
 * On boot we also remove any stale token from `localStorage` while inside
 * Electron, in case a previous build wrote it there.
 */
function getTokenStorage(): Storage | null {
  try {
    if (typeof window === 'undefined') return null;
    return isElectronRuntime() ? window.sessionStorage : window.localStorage;
  } catch {
    return null;
  }
}

if (typeof window !== 'undefined' && isElectronRuntime()) {
  try {
    window.localStorage.removeItem(TOKEN_KEY);
  } catch {
    /* ignore */
  }
}

export function getStoredToken(): string | null {
  try {
    return getTokenStorage()?.getItem(TOKEN_KEY) ?? null;
  } catch {
    return null;
  }
}

/** صاحب رمز الدخول وفرعه. الرمز يتجدد لنفس الشخص والفرع، فالمقارنة بهما لا بالرمز. */
function tokenOwner(token: string | null): string {
  try {
    const { sub, companyId } = JSON.parse(atob(token!.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))) as { sub?: string; companyId?: string };
    return sub && companyId ? `${sub}:${companyId}` : '';
  } catch {
    return '';
  }
}

/** الشخص والفرع اللذان تعرض هذه الصفحة بياناتهما. */
let pageOwner = tokenOwner(getStoredToken());
let reloadAsked = false;

/**
 * رمز الدخول لطلبات هذه الصفحة. الرمز المخزَّن مشترك بين كل النوافذ، فإن صار لفرع أو شخص آخر توقفت الطلبات
 * وأُعيد التحميل، كي لا تُحفظ شاشة فرع في فرع آخر.
 */
export function sessionToken(): string | null {
  const token = getStoredToken();
  const owner = tokenOwner(token);
  if (!owner || owner === pageOwner) return token;
  if (!pageOwner) { pageOwner = owner; return token; }
  if (!reloadAsked) {
    reloadAsked = true;
    globalThis.setTimeout(() => wholeWindow().location.reload(), 0);
  }
  throw new ApiRequestError(i18n.t('sessionChanged', { ns: 'common' }), 0, { ok: false, code: 'SESSION_CHANGED' });
}

export function setStoredToken(token: string | null): void {
  if (token) pageOwner = tokenOwner(token);
  try {
    const storage = getTokenStorage();
    if (!storage) return;
    if (token) {
      storage.setItem(TOKEN_KEY, token);
    } else {
      storage.removeItem(TOKEN_KEY);
    }
  } catch {
    /* ignore */
  }
}

export type ApiErrorBody = {
  ok?: boolean;
  message?: string;
  error?: string;
  code?: string;
  details?: unknown;
};

export class ApiRequestError extends Error {
  constructor(
    message: string,
    public statusCode: number,
    public body?: ApiErrorBody,
  ) {
    super(serverErrorText(tx(translateManufacturingMessage(message, i18n.getFixedT(null, 'externalJobs')))));
    this.name = 'ApiRequestError';
  }
}

export function isUnknownOutcomeError(error: unknown): error is ApiRequestError {
  return (
    error instanceof ApiRequestError &&
    (error.body?.code === 'TIMEOUT' || error.body?.code === 'NETWORK')
  );
}

/** أذونات تعديل معتمدة بالذاكرة: entityId → requestId. تُرفَق تلقائياً بطلبات PUT/PATCH التي يحوي مسارها معرّف العنصر. */
const editGrants = new Map<string, string>();
export function setEditGrant(entityId: string, requestId: string | null): void {
  if (requestId) editGrants.set(entityId, requestId);
  else editGrants.delete(entityId);
}
const UUID_IN_PATH = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** نسخ الصفوف التي رآها هذا التبويب (من ترويسة x-row-version) — تُرسَل مع كل تعديل لمنع الحفظ فوق تعديل أحدث. */
const rowVersions = new Map<string, string>();
const VERSIONED_PATH = /\/api\/(sales-invoices|purchase-invoices|stock-reservations|external-jobs)\//;
const versionKey = (path: string): string | null => {
  const m = path.split('?')[0].match(VERSIONED_PATH); if (!m) return null;
  const id = path.split('?')[0].slice((m.index ?? 0) + m[0].length).split('/').find((p) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(p));
  return id ? `${m[1]}:${id.toLowerCase()}` : null;
};
function windowId(): string { try { return sessionStorage.getItem(halfKey('clotex.windowId')) ?? ''; } catch { return ''; } }

export async function apiFetch<T>(
  path: string,
  options: RequestInit & { skipAuth?: boolean; timeoutMs?: number } = {},
): Promise<T> {
  const base = getApiBaseUrl();
  if (!base) {
    const hint = isElectronRuntime() && electronPackagedRenderer()
      ? ' أضِف حقلاً صالحًا لـ apiPublicUrl في ملف vps-connection.json قبل بناء النسخة المثبتة.'
      : '';
    throw new ApiRequestError(
      `لم يُضبط عنوان خادم CLOTEX API (المتصفح أو المثبت).${hint}`,
      0,
      { ok: false, code: 'NETWORK' },
    );
  }

  const headers = new Headers(options.headers);
  if (!headers.has('Content-Type') && options.body && !(options.body instanceof FormData)) {
    headers.set('Content-Type', 'application/json; charset=utf-8');
  }

  if (!options.skipAuth) {
    const token = sessionToken();
    if (token) {
      headers.set('Authorization', `Bearer ${token}`);
    }
  }

  headers.set('X-Client-Platform', detectClientPlatform());
  const method = String(options.method ?? 'GET').toUpperCase();
  const w = windowId(); if (w) headers.set('X-Window-Id', w);
  const vKey = versionKey(path);
  if (vKey && method !== 'GET' && rowVersions.has(vKey)) headers.set('X-Expected-Version', rowVersions.get(vKey)!);
  if ((method === 'PUT' || method === 'PATCH') && editGrants.size) {
    const id = path.match(UUID_IN_PATH)?.[0]?.toLowerCase();
    const grant = id ? editGrants.get(id) : undefined;
    if (grant) headers.set('X-Edit-Request', grant);
  }

  const url = path.startsWith('http') ? path : `${base}${path.startsWith('/') ? '' : '/'}${path}`;

  let response: Response;
  const timeoutMs = options.timeoutMs ?? 45_000;
  const timeoutController = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timeoutId =
    timeoutController && timeoutMs > 0
      ? globalThis.setTimeout(() => timeoutController.abort(), timeoutMs)
      : null;
  try {
    const { timeoutMs: _timeoutMs, ...fetchOptions } = options;
    response = await fetch(url, {
      ...fetchOptions,
      headers,
      cache: fetchOptions.cache ?? (vKey && method === 'GET' ? 'no-store' : undefined),
      signal: fetchOptions.signal ?? timeoutController?.signal,
    });
  } catch (error) {
    if ((error as { name?: string })?.name === 'AbortError') {
      const isFileUpload = options.body instanceof FormData || /\/(upload|import)\b/i.test(path);
      throw new ApiRequestError(
        isFileUpload
          ? 'استغرقت عملية الاتصال وقتاً طويلاً. يرجى مراجعة سجل العملية أو المحاولة بملف أصغر.'
          : 'استغرقت عملية الاتصال وقتاً طويلاً. يرجى التحقق من سجل العملية قبل إعادة الإرسال.',
        0,
        { ok: false, code: 'TIMEOUT' },
      );
    }
    throw new ApiRequestError(
      `تعذّر الاتصال بخادم CLOTEX على العنوان ${base}. قد يكون الخادم غير متاح، عنوان apiPublicUrl خاطئ، مشكلة إنترنت، شهادة SSL، أو سياسات CORS تمنع الطلب.`,
      0,
      { ok: false, code: 'NETWORK' },
    );
  } finally {
    if (timeoutId != null) globalThis.clearTimeout(timeoutId);
  }

  if (method !== 'GET' && method !== 'HEAD' && typeof window !== 'undefined') {
    // إشارة نجاح/فشل عمليات الكتابة: طبقة التنقل تعتمدها لإسقاط تحذير «تعديلات غير محفوظة» فقط عند نجاح الحفظ فعلاً.
    window.dispatchEvent(new CustomEvent('clotex:api-write', { detail: { ok: response.ok, path, method } }));
  }
  const rv = response.headers.get('x-row-version');
  if (vKey && rv) rowVersions.set(vKey, rv);
  const contentType = response.headers.get('content-type') || '';
  const isJson = contentType.includes('application/json');

  let data: unknown = null;
  if (isJson) {
    try {
      data = await response.json();
    } catch {
      data = null;
    }
  }

  if (!response.ok) {
    const body = data as ApiErrorBody | undefined;
    // بعض المسارات ترسل الخطأ ككائن {code,message}
    const rawError: unknown = body?.error;
    const errorText = typeof rawError === 'object' && rawError !== null ? (rawError as { message?: string }).message : body?.error;
    const msg =
      body?.message ||
      errorText ||
      (response.status === 401
        ? 'يجب تسجيل الدخول أو انتهت الجلسة.'
        : `طلب غير ناجح (${response.status}${body?.code ? ' ' + String(body.code) : ''}).`) ||
      response.statusText;

    // Hard-evict any stale token on 401 so the route guard sends the user
    // back to /login. Skip when the caller explicitly opted out of auth
    // (e.g. the login request itself), to avoid clobbering the form.
    if (response.status === 401 && !options.skipAuth) {
      setStoredToken(null);
      if (typeof window !== 'undefined' && !window.location.pathname.endsWith('/login') && !window.location.hash.endsWith('/login')) {
        const target = isElectronRuntime() ? '#/login' : '/login';
        wholeWindow().location.assign(target);
      }
    }

    if (response.status === 409 && body?.code === 'STALE_DOCUMENT' && typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('clotex:stale', { detail: { message: msg } }));
      if (vKey) rowVersions.delete(vKey); // التالي يقرأ النسخة الحديثة
    }
    if (response.status === 409 && body?.code === 'CLASSIFICATION_CONFLICT' && typeof window !== 'undefined' && !path.includes('/api/entry-conflicts')) {
      // نافذة خيارات معالجة تعارض الإدخال (حدث عام): المدخلات تبقى في الشاشة ولا يُفقد منها شيء.
      const raw = typeof options.body === 'string' ? options.body : null;
      window.dispatchEvent(new CustomEvent('clotex:classification-conflict', {
        detail: { message: msg, conflict: (body as { conflict?: unknown }).conflict ?? null, method, path: path.replace(/^https?:\/\/[^/]+/, ''), body: raw },
      }));
    }
    // بوابة الطلبات الثقيلة: انتظار مؤقت لا فشل. نعيد المحاولة تلقائياً (3 مرات) مع تنبيه ظاهر، ثم نُظهر خطأً واضحاً قابلاً للإعادة.
    if (response.status === 503 && body?.code === 'BUSY' && method === 'GET' && (options as { _busyTry?: number })._busyTry !== 99) {
      const tryNo = ((options as { _busyTry?: number })._busyTry ?? 0) + 1;
      if (tryNo <= 3 && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('clotex:busy', { detail: { attempt: tryNo, of: 3, message: 'الخادم مشغول بتقارير ثقيلة — جارٍ إعادة المحاولة تلقائياً…' } }));
        await new Promise((r) => globalThis.setTimeout(r, [3000, 6000, 10000][tryNo - 1]));
        return apiFetch<T>(path, { ...options, _busyTry: tryNo } as never);
      }
    }
    throw new ApiRequestError(msg, response.status, body);
  }

  return data as T;
}
