/**
 * حالة الشاشة لكل إدخال في سجل التنقل (location.key) ولكل تبويب متصفح (sessionStorage):
 * تُلتقط تلقائياً أثناء عرض الشاشة (تمرير، حقول بحث/فلاتر، تبويبات مسجَّلة) وتُستعاد عند الرجوع إليها.
 * لا تمسّ البيانات: تعيد الواجهة فقط، والبيانات تُجلب من جديد عبر حقول الفلاتر نفسها.
 */
import { useCallback, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';
import { halfKey } from './workspace/sideHalf';
import { getStoredToken } from './api/client';
import { activePane } from './workspace/tabContext';
import { clearAllCreateItemDraftOrders } from './inventory/createItemRollOrder';

export type ScrollerSnap = { i: number; t: number; l: number };
export type ScreenSnap = {
  y: number; x: number; main: number; scrollers: ScrollerSnap[];
  ctl: Record<string, string | boolean>;
  states: Record<string, unknown>;
  ts: number;
  /** الرابط الذي التُقطت عنده الحقول والتمرير. */
  url?: string;
};

const urlNow = () => window.location.pathname + window.location.search;
/** كل فتح كامل للصفحة يحمل المفتاح نفسه «default»: لقطته تخص رابطها وحده، فلا تُصبّ حقول رابط (مبلغ مثلاً) على رابط آخر. */
export const snapFits = (key: string, snap: ScreenSnap) => key !== 'default' || !snap.url || snap.url === urlNow();

const STORE_KEY = halfKey('clotex:navsnap:v1');
const SCOPE_KEY = halfKey('clotex:navsnap:scope');
const TRAIL_KEY = halfKey('clotex:route-trail:v1');

/** بصمة الجلسة الحالية: تغيّر المستخدم أو الفرع (توكن مختلف) تُسقط كل حالة الشاشات المحفوظة. */
function scopeNow(): string { const t = getStoredToken() ?? ''; return t ? t.slice(-24) : 'anon'; }
/** يمسح كل حالة التنقل المحفوظة (تسجيل خروج/دخول/تبديل فرع). */
export function clearNavState() {
  mem = {};
  try {
    sessionStorage.removeItem(STORE_KEY);
    sessionStorage.removeItem(TRAIL_KEY);
    clearAllCreateItemDraftOrders();
    sessionStorage.setItem(SCOPE_KEY, scopeNow());
  } catch { /* */ }
}
const MAX_ENTRIES = 80;

let mem: Record<string, ScreenSnap> | null = null;
function load(): Record<string, ScreenSnap> {
  try { if (sessionStorage.getItem(SCOPE_KEY) !== scopeNow()) { clearNavState(); } } catch { /* */ }
  if (mem) return mem;
  try { mem = JSON.parse(sessionStorage.getItem(STORE_KEY) || '{}') as Record<string, ScreenSnap>; } catch { mem = {}; }
  return mem!;
}
let saveTimer: number | null = null;
function persistSoon() {
  if (saveTimer != null) return;
  saveTimer = window.setTimeout(() => {
    saveTimer = null;
    const m = load();
    const keys = Object.keys(m);
    if (keys.length > MAX_ENTRIES) keys.sort((a, b) => m[a].ts - m[b].ts).slice(0, keys.length - MAX_ENTRIES).forEach((k) => { delete m[k]; });
    try { sessionStorage.setItem(STORE_KEY, JSON.stringify(m)); } catch { /* تجاوز السعة: نكمل بالذاكرة */ }
  }, 250);
}

export function getSnap(key: string): ScreenSnap | undefined { return load()[key]; }
export function patchSnap(key: string, patch: Partial<ScreenSnap>) {
  const m = load();
  const cur = m[key] ?? { y: 0, x: 0, main: 0, scrollers: [], ctl: {}, states: {}, ts: 0 };
  m[key] = { ...cur, ...patch, ts: Date.now() };
  persistSoon();
}

/** حالة شاشة مُسجَّلة (تبويب، عميل محدد، صفحة، فترة…): تُستعاد عند الرجوع لنفس إدخال السجل فقط، وتبدأ جديدة عند أي دخول جديد. */
export function useScreenState<T>(name: string, initial: T | (() => T)): [T, (v: T | ((p: T) => T)) => void] {
  const { key } = useLocation();
  const keyRef = useRef(key); keyRef.current = key;
  const [val, setVal] = useState<T>(() => {
    const saved = getSnap(key)?.states?.[name];
    if (saved !== undefined) return saved as T;
    return typeof initial === 'function' ? (initial as () => T)() : initial;
  });
  const set = useCallback((v: T | ((p: T) => T)) => {
    setVal((prev) => {
      const next = typeof v === 'function' ? (v as (p: T) => T)(prev) : v;
      const snap = getSnap(keyRef.current);
      patchSnap(keyRef.current, { states: { ...(snap?.states ?? {}), [name]: next } });
      return next;
    });
  }, [name]);
  return [val, set];
}

/** رقم صفحة الجدول: يُستعاد عند الرجوع، ونتجاهل أي «رجوع للصفحة 1» تلقائي من الشاشة نفسها أثناء الاستعادة. */
export function useScreenPage(name = 'page', initial = 1): [number, (v: number | ((p: number) => number)) => void] {
  const { key } = useLocation();
  const hadSaved = useRef(getSnap(key)?.states?.[name] !== undefined);
  const mountedAt = useRef(Date.now());
  const [v, set] = useScreenState<number>(name, initial);
  const guarded = useCallback((next: number | ((p: number) => number)) => {
    if (hadSaved.current && Date.now() - mountedAt.current < 1800 && typeof next === 'number' && next === initial) return;
    set(next);
  }, [set, initial]);
  return [v, guarded];
}

/* ───────── التقاط/استعادة DOM (للصفحات غير المسجَّلة) ───────── */
const SKIP_TYPES = new Set(['password', 'file', 'hidden', 'button', 'submit', 'reset', 'image']);
const mainEl = () => document.querySelector('main') as HTMLElement | null;

function controlsOf(root: ParentNode): HTMLInputElement[] {
  return [...root.querySelectorAll('input, select, textarea')].filter((el) => {
    const e = el as HTMLInputElement;
    if (SKIP_TYPES.has((e.type || '').toLowerCase())) return false;
    if (e.closest('[data-nav-skip], [role="dialog"], [aria-modal="true"]')) return false;
    return true;
  }) as HTMLInputElement[];
}
function sigOf(e: HTMLInputElement): string {
  return `${e.tagName}:${e.type}:${e.name || e.id || e.getAttribute('data-testid') || e.getAttribute('aria-label') || e.placeholder || ''}`;
}
export function controlKeys(root: ParentNode): Map<string, HTMLInputElement> {
  const seen = new Map<string, number>(); const out = new Map<string, HTMLInputElement>();
  for (const e of controlsOf(root)) { const s = sigOf(e); const n = seen.get(s) ?? 0; seen.set(s, n + 1); out.set(`${s}#${n}`, e); }
  return out;
}
function scrollersOf(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll('*')].filter((el) => {
    const h = el as HTMLElement;
    if (h.scrollHeight <= h.clientHeight + 4 && h.scrollWidth <= h.clientWidth + 4) return false;
    const cs = getComputedStyle(h);
    return /(auto|scroll)/.test(cs.overflowY + cs.overflowX);
  }) as HTMLElement[];
}

export function captureNow(key: string) {
  const main = mainEl(); const pane = activePane(); if (!main || !pane) return;
  const ctl: Record<string, string | boolean> = {};
  controlKeys(pane).forEach((e, k) => { ctl[k] = e.type === 'checkbox' || e.type === 'radio' ? e.checked : e.value; });
  const scrollers = scrollersOf(pane).map((el, i) => ({ i, t: el.scrollTop, l: el.scrollLeft })).filter((s) => s.t > 0 || s.l > 0);
  patchSnap(key, { y: window.scrollY, x: window.scrollX, main: main.scrollTop, scrollers, ctl, url: urlNow() });
}

function setNative(el: HTMLInputElement, v: string) {
  const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(el, v);
  el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
}

/** يستعيد الحقول ثم التمرير مع إعادة المحاولة حتى تظهر البيانات (حتى ~4 ثوانٍ)؛ يُلغى عند أول تفاعل للمستخدم. */
export function restoreSnap(snap: ScreenSnap): () => void {
  let cancelled = false; const done = new Set<string>(); let scrolled = false;
  const stop = () => { cancelled = true; };
  const userEvents = ['wheel', 'touchstart', 'keydown', 'mousedown'] as const;
  userEvents.forEach((ev) => window.addEventListener(ev, stop, { once: true, passive: true, capture: true }));
  const startedAt = Date.now();
  const attempt = () => {
    if (cancelled) return cleanup();
    const main = mainEl(); const pane = activePane();
    if (main && pane) {
      const live = controlKeys(pane);
      for (const [k, v] of Object.entries(snap.ctl)) {
        if (done.has(k)) continue;
        const el = live.get(k); if (!el) continue;
        if (el.type === 'checkbox' || el.type === 'radio') { if (el.checked !== v) el.click(); done.add(k); }
        else if (el.value === v) done.add(k);
        else { setNative(el, String(v)); if (el.value === v) done.add(k); }
      }
      const tall = Math.max(document.documentElement.scrollHeight, document.getElementById('root')?.scrollHeight ?? 0) >= snap.y + window.innerHeight - 8;
      const scrollers = scrollersOf(pane);
      const scOk = snap.scrollers.every((s) => scrollers[s.i] && scrollers[s.i].scrollHeight - scrollers[s.i].clientHeight >= s.t - 4);
      const mainOk = main.scrollHeight - main.clientHeight >= snap.main - 4;
      const ready = (snap.y === 0 || tall) && scOk && mainOk;
      if (!scrolled && (ready || Date.now() - startedAt > 3500)) {
        scrolled = true;
        if (snap.y || snap.x) window.scrollTo(snap.x, snap.y);
        if (snap.main) main.scrollTop = snap.main;
        snap.scrollers.forEach((s) => { const el = scrollers[s.i]; if (el) { el.scrollTop = s.t; el.scrollLeft = s.l; } });
      }
      if (scrolled && done.size >= Object.keys(snap.ctl).length) return cleanup();
    }
    if (Date.now() - startedAt > 5000) return cleanup();
    window.setTimeout(attempt, 150);
  };
  function cleanup() { cancelled = true; userEvents.forEach((ev) => window.removeEventListener(ev, stop, { capture: true } as EventListenerOptions)); }
  window.setTimeout(attempt, 60);
  return cleanup;
}
