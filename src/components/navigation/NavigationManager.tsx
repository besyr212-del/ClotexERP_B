import { useEffect, useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { captureNow, getSnap, restoreSnap, snapFits } from '../../lib/navState';
import { activeDirtyTab } from '../../lib/workspace/dirtyTabs';
import { activePane } from '../../lib/workspace/tabContext';
import { EDIT_ROUTE, workspace } from '../../lib/workspace/workspaceStore';
import { closeTopModal, confirmLeave, findTopModal, guardState, isDirty, setGenericDirty } from '../../lib/smartBack';

const SAVE_LABEL = /(حفظ|تأكيد|اعتماد|إرسال|ارسال|إصدار|تسجيل|إنشاء|ترحيل|save|submit|confirm|kaydet|onayla)/i;
/** سند القبض والدفع شاشتا إدخال وإن لم يدلّ عنوانهما على ذلك. */
const VOUCHER_ENTRY = /^\/bonds\/(collection|payment)$/;
const SEARCHY = /(search|بحث|filter|فلتر|q$)/i;

/** كلمات «افتح» لأزرار العرض فقط (لا نضغط أبداً حذف/إلغاء/تأكيد/تسعير). */
const OPEN_LABELS = /^(عرض|معاينة|معاينة \/ PDF|عرض التفاصيل|التفاصيل|فتح|الملف|تفاصيل|view|open|details|görüntüle|aç)$/i;
/** أزرار أيقونة بلا نص: يُعرف زر الفتح من عنوانه (title/aria-label). */
const OPEN_TITLE = /(عرض|تفاصيل|معاينة|فتح|view|detail|open|preview|görüntüle|aç)/i;
const DOC_NO = /^[A-Za-z]{1,6}([-\s/][A-Za-z]{1,6})?[-\s/]?\d{3,}$|^\d{4,}$/;
/** روابط تفتح المستند نفسه بترتيب الأفضلية (لا روابط مستندات مرتبطة ولا كشوف أطراف). */
const DOC_HREFS = [
  /^\/invoices\/statement\/[^/?#]+/, /^\/inventory\/cut-dispatches\/[^/?#]+/, /^\/inventory\/stocktake\/[^/?#]+/,
  /^\/bonds\/records\/[^/?#]+/, /^\/purchases\/external-jobs\/[^/?#]+/, /^\/inventory\/rolls\/[^/?#]+$/, /^\/invoices\/(sales|purchases)\/[^/]+\/edit/,
];
const INTERACTIVE = 'button, a, input, select, textarea, label, summary, [role="button"], [role="checkbox"], [role="menuitem"], [data-nav-noopen]';

/** يحدد عنصر «فتح المستند» داخل صف جدول دون تعديل أي شاشة. null = لا يوجد (أو الصف نفسه يفتح بنقرة). */
export function resolveRowOpener(row: HTMLElement): HTMLElement | null {
  const explicit = row.querySelector<HTMLElement>('[data-open-doc]'); if (explicit) return explicit;
  const btns = [...row.querySelectorAll<HTMLElement>('button, [role="button"]')].filter((b) => !(b as HTMLButtonElement).disabled);
  const byNo = btns.find((b) => DOC_NO.test((b.textContent || '').trim())); if (byNo) return byNo;
  const byLabel = btns.find((b) => OPEN_LABELS.test((b.textContent || '').trim())); if (byLabel) return byLabel;
  const byTitle = btns.find((b) => !(b.textContent || '').trim() && OPEN_TITLE.test(`${b.getAttribute('title') ?? ''} ${b.getAttribute('aria-label') ?? ''}`)); if (byTitle) return byTitle;
  const links = [...row.querySelectorAll<HTMLAnchorElement>('a[href^="/"]')];
  for (const re of DOC_HREFS) { const hit = links.find((a) => re.test(a.getAttribute('href') || '')); if (hit) return hit; }
  return null;
}

/** عنصر تفاعلي داخل الصف (لا الصف نفسه حتى لو وُسم role=button). */
function interactiveIn(target: EventTarget | null, row: HTMLElement): boolean {
  const i = (target as Element | null)?.closest?.(INTERACTIVE) ?? null;
  return !!i && i !== row && row.contains(i);
}

function rowOf(t: EventTarget | null): HTMLElement | null {
  const el = t instanceof Element ? t : null; if (!el) return null;
  const row = el.closest('main tbody tr, main [data-nav-row]') as HTMLElement | null;
  return row && !row.closest('[role="dialog"], [aria-modal="true"]') ? row : null;
}

export function NavigationManager() {
  const location = useLocation();
  const navType = useNavigationType();
  const navigate = useNavigate();
  const keyRef = useRef(location.key);
  const pathRef = useRef(location.pathname);
  const quietUntil = useRef(0);
  const cancelRestore = useRef<null | (() => void)>(null);
  const sentinel = { get current() { return guardState.sentinel; }, set current(v: boolean) { guardState.sentinel = v; } };
  const ignorePop = { get current() { return guardState.ignorePop; }, set current(v: boolean) { guardState.ignorePop = v; } };
  const ignoredModal = useRef<Element | null>(null);
  const navLock = useRef(0);
  const lastClickPos = useRef<{ x: number; y: number } | null>(null);

  // تغيّر إدخال السجل: نتوقف عن الالتقاط لحظة لئلا يُحفظ تمرير الصفحة الجديدة على القديمة، ثم نستعيد عند الرجوع.
  useLayoutEffect(() => {
    const pathChanged = pathRef.current !== location.pathname;
    keyRef.current = location.key; pathRef.current = location.pathname;
    quietUntil.current = Date.now() + 500;
    if (pathChanged) navLock.current = Date.now() + 450; // النقرة الثانية من النقر المزدوج لا تصل للشاشة الجديدة
    guardState.lastIdx = window.history.state?.idx ?? 0;
    cancelRestore.current?.(); cancelRestore.current = null;
    if (workspace.get().change === 'switch') return;                      // الشاشة نفسها ظهرت من جديد: تمريرها وتعديلاتها كما تُركت
    if (pathChanged) setGenericDirty(false);
    if (navType === 'POP') {
      const snap = getSnap(location.key);
      if (snap && snapFits(location.key, snap)) cancelRestore.current = restoreSnap(snap);
    } else if (pathChanged && !location.hash) {
      window.scrollTo(0, 0);
      const main = document.querySelector('main'); if (main) main.scrollTop = 0;
    }
  }, [location.key, location.pathname, location.hash, navType]);

  useEffect(() => {
    let t: number | null = null;
    const soon = () => { if (Date.now() < quietUntil.current) return; if (t) window.clearTimeout(t); t = window.setTimeout(() => captureNow(keyRef.current), 120); };
    const now = () => { if (Date.now() >= quietUntil.current) captureNow(keyRef.current); };
    document.addEventListener('scroll', soon, true);
    document.addEventListener('input', soon, true);
    document.addEventListener('change', soon, true);
    document.addEventListener('click', now, true); // قبل أي معالج تنقل
    window.addEventListener('pagehide', now);
    return () => {
      document.removeEventListener('scroll', soon, true); document.removeEventListener('input', soon, true);
      document.removeEventListener('change', soon, true); document.removeEventListener('click', now, true);
      window.removeEventListener('pagehide', now); if (t) window.clearTimeout(t);
    };
  }, []);

  // القفل بعد التنقل + تحديد الصف بنقرة + فتح المستند بنقرتين (حاسوب) أو بلمسة على رقم المستند (هاتف)،
  // دون التعارض مع الأزرار/الخلايا التفاعلية/التحديد المتعدد.
  useEffect(() => {
    let lastOpen = 0; let replaying = false; let lastTarget: Element | null = null;
    const coarse = () => window.matchMedia?.('(pointer: coarse)').matches;
    // صف للشاشة نفسها سلوك نقر (cursor-pointer) = يفتح بنقرة واحدة حالياً؛ نوحّده: نقرة تحدّد، نقرتان تفتح.
    const isClickRow = (row: HTMLElement) => {
      if (row.hasAttribute('data-nav-noopen') || row.hasAttribute('data-open-path') || row.querySelector('input[type="checkbox"]')) return false;
      return /(^|\s)cursor-pointer(\s|$)/.test(row.className);
    };
    const open = (row: HTMLElement): boolean => {
      if (Date.now() - lastOpen < 800) return true; // منع التكرار
      const path = row.getAttribute('data-open-path');
      if (path) { lastOpen = Date.now(); navigate(path); return true; }
      const op = resolveRowOpener(row); if (!op) return false;
      const href = op instanceof HTMLAnchorElement ? op.getAttribute('href') : null;
      if (href && href === pathRef.current + window.location.search) return true; // لا نفتح الشاشة الحالية
      lastOpen = Date.now(); op.click(); return true;
    };
    // (1) قفل النقر بعد الانتقال: النقرة الثانية من النقر المزدوج تُبتلع
    // يُبتلع فقط ما كان تتمّة نقرة مزدوجة: نفس الموضع تقريباً (≤12px) وخلال 450ms من النقرة التي سبّبت الانتقال؛ أي نقرة أخرى تمرّ طبيعياً.
    const lock = (e: Event) => {
      if (!e.isTrusted || Date.now() >= navLock.current) return;
      const m = e as MouseEvent; const c = lastClickPos.current;
      if (c && Math.hypot((m.clientX ?? 0) - c.x, (m.clientY ?? 0) - c.y) <= 12) { e.stopPropagation(); e.preventDefault(); }
    };
    const trackClick = (e: MouseEvent) => { if (e.isTrusted && Date.now() >= navLock.current) lastClickPos.current = { x: e.clientX, y: e.clientY }; };
    window.addEventListener('click', trackClick, true);
    ['click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup'].forEach((ev) => window.addEventListener(ev, lock, true));
    // (2) توحيد: صف يفتح بنقرة واحدة يصير «نقرة تحدّد، نقرتان تفتح» على الحاسوب
    const onClickCapture = (e: MouseEvent) => {
      if (replaying || !e.isTrusted || coarse()) return;
      const row = rowOf(e.target); if (!row || interactiveIn(e.target, row)) return;
      if (!isClickRow(row)) return;
      e.stopPropagation(); lastTarget = e.target as Element;
      activePane()?.querySelectorAll('[data-nav-selected]').forEach((r) => { if (r !== row) r.removeAttribute('data-nav-selected'); });
      row.setAttribute('data-nav-selected', '1');
    };
    window.addEventListener('click', onClickCapture, true);
    // (3) حارس الروابط الداخلية عند وجود تعديلات غير محفوظة (القوائم/الروابط)
    const onAnchor = (e: MouseEvent) => {
      if (!e.isTrusted || !isDirty()) return;
      const a = (e.target as Element).closest?.('a[href]') as HTMLAnchorElement | null;
      // روابط القوائم خارج الشاشة تفتح في تبويب آخر، فلا تُفقد الشاشة
      if (!a || !a.closest('[data-ws-pane]') || a.target === '_blank' || !(a.getAttribute('href') || '').startsWith('/')) return;
      if (!confirmLeave()) { e.preventDefault(); e.stopPropagation(); }
    };
    window.addEventListener('click', onAnchor, true);
    const onClick = (e: MouseEvent) => {
      const row = rowOf(e.target); if (!row) return;
      const interactive = interactiveIn(e.target, row);
      activePane()?.querySelectorAll('[data-nav-selected]').forEach((r) => { if (r !== row) r.removeAttribute('data-nav-selected'); });
      if (!interactive) row.setAttribute('data-nav-selected', '1');
      // الهاتف: لمسة على خلية رقم المستند تفتحه
      if (!interactive && coarse() && row.hasAttribute('data-open-path')) { open(row); return; }
      if (!interactive && coarse()) {
        const cell = (e.target as Element).closest('td'); const txt = (cell?.textContent || '').trim();
        if (cell && DOC_NO.test(txt)) open(row);
      }
    };
    const onDbl = (e: MouseEvent) => {
      const row = rowOf(e.target); if (!row) return;
      if (interactiveIn(e.target, row)) return;
      if (open(row)) { e.preventDefault(); window.getSelection()?.removeAllRanges(); return; }
      if (lastTarget && row.contains(lastTarget) && isClickRow(row)) { // أعد النقرة الأصلية لتفتح الشاشة كما اعتادت
        window.getSelection()?.removeAllRanges(); replaying = true; try { (lastTarget as HTMLElement).click(); } finally { replaying = false; }
      }
    };
    const onOver = (e: MouseEvent) => {
      const row = rowOf(e.target); if (!row || row.hasAttribute('data-nav-checked')) return;
      row.setAttribute('data-nav-checked', '1');
      if (resolveRowOpener(row) || row.hasAttribute('data-open-path')) row.setAttribute('data-nav-openable', '1');
    };
    document.addEventListener('click', onClick);
    document.addEventListener('dblclick', onDbl);
    document.addEventListener('mouseover', onOver);
    return () => {
      ['click', 'dblclick', 'mousedown', 'mouseup', 'pointerdown', 'pointerup'].forEach((ev) => window.removeEventListener(ev, lock, true));
      window.removeEventListener('click', trackClick, true);
      window.removeEventListener('click', onClickCapture, true); window.removeEventListener('click', onAnchor, true);
      document.removeEventListener('click', onClick); document.removeEventListener('dblclick', onDbl); document.removeEventListener('mouseover', onOver);
    };
  }, [navigate]);

  // اكتشاف التعديلات غير المحفوظة مركزياً في شاشات الإدخال/التعديل، وحارس زر الرجوع (نظام/متصفح/هاتف).
  useEffect(() => {
    const onEdit = (e: Event) => {
      if (!e.isTrusted || !(EDIT_ROUTE.test(pathRef.current) || VOUCHER_ENTRY.test(pathRef.current))) return;
      const t = e.target as HTMLElement | null; if (!t || !t.closest?.('main')) return;
      const el = t as HTMLInputElement; const sig = `${el.getAttribute?.('data-testid') ?? ''} ${el.placeholder ?? ''} ${el.name ?? ''} ${el.getAttribute?.('aria-label') ?? ''}`;
      if (el.type === 'search' || SEARCHY.test(sig) || el.type === 'file' || el.type === 'password') return;
      setGenericDirty(true);
    };
    // الحفظ: لا نُسقط التحذير بمجرد الضغط؛ نسقطه فقط عند نجاح طلب كتابة بعد الضغط (فشل الحفظ يُبقيه).
    let saveClickAt = 0; let saveTab = '';
    const onSave = (e: MouseEvent) => {
      if (!e.isTrusted) return;
      const b = (e.target as Element).closest?.('button'); if (!b) return;
      if (SAVE_LABEL.test((b.textContent || '').trim()) || b.getAttribute('type') === 'submit') { saveClickAt = Date.now(); saveTab = activeDirtyTab(); }
    };
    const onWrite = (e: Event) => {
      const d = (e as CustomEvent<{ ok: boolean; path: string }>).detail;
      if (!d?.ok || !saveClickAt || Date.now() - saveClickAt > 30000) return;
      if (/entry-drafts|quick-access|dashboard-layout|presence|chat|live/.test(d.path)) return; // كتابات خلفية لا تُعدّ حفظاً
      saveClickAt = 0; setGenericDirty(false, saveTab);
    };
    window.addEventListener('clotex:api-write', onWrite);
    document.addEventListener('input', onEdit, true); document.addEventListener('change', onEdit, true); document.addEventListener('click', onSave, true);
    return () => {
      document.removeEventListener('input', onEdit, true); document.removeEventListener('change', onEdit, true); document.removeEventListener('click', onSave, true);
      window.removeEventListener('clotex:api-write', onWrite);
    };
  }, []);

  // زر الرجوع في الهاتف/المتصفح: إن كانت نافذة منبثقة مفتوحة تُغلق أولاً (إدخال حارس في السجل يُسحب عند الإغلاق).
  useEffect(() => {
    const mo = new MutationObserver(() => {
      const top = findTopModal();
      const open = !!top;
      // طبقة ظهرت مع دخول الشاشة نفسها (لوحة تفاصيل مرتبطة بالرابط) ليست نافذة منبثقة: الرجوع منها يرجع للشاشة السابقة مباشرة.
      if (top && !sentinel.current && Date.now() <= quietUntil.current + 700) ignoredModal.current = top;
      if (!top) ignoredModal.current = null;
      if (open && !sentinel.current && top !== ignoredModal.current) {
        sentinel.current = true;
        const st = window.history.state ?? {};
        window.history.pushState({ ...st, idx: (st.idx ?? 0) + 1, navModal: 1 }, '');
      } else if (!open && sentinel.current) {
        sentinel.current = false;
        if (window.history.state?.navModal) { ignorePop.current = true; window.history.back(); }
      }
    });
    mo.observe(document.body, { childList: true, subtree: true });
    const onPop = () => {
      if (ignorePop.current) { ignorePop.current = false; return; }
      if (sentinel.current) { // رجوع مع نافذة مفتوحة: أغلقها فقط (الحارس سُحب بالفعل)
        sentinel.current = false;
        closeTopModal();
        return;
      }
      if (window.history.state?.navModal) window.history.back(); // حارس قديم متروك بعد انتقال: تخطَّه
    };
    window.addEventListener('popstate', onPop);
    return () => { mo.disconnect(); window.removeEventListener('popstate', onPop); };
  }, [navigate]);

  return null;
}
