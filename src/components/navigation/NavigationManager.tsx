import { useEffect, useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigate, useNavigationType } from 'react-router-dom';
import { captureNow, getSnap, restoreSnap } from '../../lib/navState';
import { closeTopModal, findTopModal } from '../../lib/smartBack';

/** كلمات «افتح» لأزرار العرض فقط (لا نضغط أبداً حذف/إلغاء/تأكيد/تسعير). */
const OPEN_LABELS = /^(عرض|معاينة|معاينة \/ PDF|عرض التفاصيل|التفاصيل|فتح|الملف|تفاصيل|view|open|details|görüntüle|aç)$/i;
const DOC_NO = /^[A-Za-z]{1,6}[-\s/]?\d{3,}$|^\d{4,}$/;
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
  const links = [...row.querySelectorAll<HTMLAnchorElement>('a[href^="/"]')];
  for (const re of DOC_HREFS) { const hit = links.find((a) => re.test(a.getAttribute('href') || '')); if (hit) return hit; }
  return null;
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
  const sentinel = useRef(false);
  const ignorePop = useRef(false);
  const ignoredModal = useRef<Element | null>(null);

  // تغيّر إدخال السجل: نتوقف عن الالتقاط لحظة لئلا يُحفظ تمرير الصفحة الجديدة على القديمة، ثم نستعيد عند الرجوع.
  useLayoutEffect(() => {
    const pathChanged = pathRef.current !== location.pathname;
    keyRef.current = location.key; pathRef.current = location.pathname;
    quietUntil.current = Date.now() + 500;
    cancelRestore.current?.(); cancelRestore.current = null;
    if (navType === 'POP') {
      const snap = getSnap(location.key);
      if (snap) cancelRestore.current = restoreSnap(snap);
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

  // تحديد الصف بنقرة + فتح المستند بنقرتين (حاسوب) أو بلمسة على رقم المستند (هاتف)، دون التعارض مع الأزرار/الخلايا التفاعلية.
  useEffect(() => {
    let lastOpen = 0;
    const coarse = () => window.matchMedia?.('(pointer: coarse)').matches;
    const open = (row: HTMLElement): boolean => {
      if (Date.now() - lastOpen < 800) return true; // منع التكرار
      const op = resolveRowOpener(row); if (!op) return false;
      const href = op instanceof HTMLAnchorElement ? op.getAttribute('href') : null;
      if (href && href === pathRef.current + window.location.search) return true; // لا نفتح الشاشة الحالية
      lastOpen = Date.now(); op.click(); return true;
    };
    const onClick = (e: MouseEvent) => {
      const row = rowOf(e.target); if (!row) return;
      const interactive = (e.target as Element).closest(INTERACTIVE);
      document.querySelectorAll('[data-nav-selected]').forEach((r) => { if (r !== row) r.removeAttribute('data-nav-selected'); });
      if (!interactive) row.setAttribute('data-nav-selected', '1');
      // الهاتف: لمسة على خلية رقم المستند تفتحه
      if (!interactive && coarse()) {
        const cell = (e.target as Element).closest('td'); const txt = (cell?.textContent || '').trim();
        if (cell && DOC_NO.test(txt)) open(row);
      }
    };
    const onDbl = (e: MouseEvent) => {
      const row = rowOf(e.target); if (!row) return;
      if ((e.target as Element).closest(INTERACTIVE)) return;
      if (open(row)) { e.preventDefault(); window.getSelection()?.removeAllRanges(); }
    };
    const onOver = (e: MouseEvent) => {
      const row = rowOf(e.target); if (!row || row.hasAttribute('data-nav-checked')) return;
      row.setAttribute('data-nav-checked', '1');
      if (resolveRowOpener(row)) row.setAttribute('data-nav-openable', '1');
    };
    document.addEventListener('click', onClick);
    document.addEventListener('dblclick', onDbl);
    document.addEventListener('mouseover', onOver);
    return () => { document.removeEventListener('click', onClick); document.removeEventListener('dblclick', onDbl); document.removeEventListener('mouseover', onOver); };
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
