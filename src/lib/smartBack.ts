import { useCallback, useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';

/* ───────── تعديلات غير محفوظة (تُسجَّل من الشاشات التي تملك نموذج تحرير) ───────── */
const dirtySources = new Map<symbol, string>();
export function useUnsavedChanges(dirty: boolean, label = 'لديك تعديلات غير محفوظة. هل تريد المغادرة وفقدانها؟') {
  useEffect(() => {
    if (!dirty) return;
    const id = Symbol('dirty'); dirtySources.set(id, label);
    const onUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', onUnload);
    return () => { dirtySources.delete(id); window.removeEventListener('beforeunload', onUnload); };
  }, [dirty, label]);
}
/** true = يُسمح بالمغادرة (لا تعديلات، أو أكّد المستخدم). */
export function confirmLeave(): boolean {
  const first = [...dirtySources.values()][0];
  return !first || window.confirm(first);
}

/* ───────── النوافذ المنبثقة ───────── */
const OVERLAY_SEL = '[role="dialog"], [aria-modal="true"], div.fixed.inset-0';
export function findTopModal(): HTMLElement | null {
  const all = [...document.querySelectorAll<HTMLElement>(OVERLAY_SEL)].filter((el) => {
    if (el.closest('nav, [data-nav-ignore]')) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.pointerEvents === 'none') return false;
    if (el.getAttribute('role') === 'dialog' || el.getAttribute('aria-modal') === 'true') return true;
    return (parseInt(cs.zIndex, 10) || 0) >= 40 && el.getBoundingClientRect().width > window.innerWidth * 0.5;
  });
  return all.length ? all[all.length - 1] : null;
}
const CLOSE_TEXT = /^(إغلاق|اغلاق|إلغاء|الغاء|close|kapat|iptal|×|✕|x)$/i;
/** يغلق أعلى نافذة منبثقة بالطريقة نفسها التي يغلقها بها المستخدم؛ true إن وُجدت نافذة. */
export function closeTopModal(): boolean {
  const m = findTopModal(); if (!m) return false;
  const btns = [...m.querySelectorAll<HTMLElement>('button, [role="button"]')];
  const closer = btns.find((b) => /close|إغلاق|اغلاق/i.test(b.getAttribute('aria-label') || '') || b.getAttribute('data-testid')?.match(/close/i))
    ?? btns.find((b) => CLOSE_TEXT.test((b.textContent || '').trim()) && !b.querySelector('input'))
    ?? btns.find((b) => b.querySelector('svg.lucide-x, svg.lucide-circle-x'));
  if (closer) { closer.click(); return true; }
  const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  m.dispatchEvent(esc);
  return true;
}

/* ───────── الوجهة الاحتياطية عند الدخول من رابط مباشر (لا سجل داخلي) ───────── */
const PARENTS: [RegExp, string][] = [
  [/^\/samples\/work\/[^/]+$/, '/samples/work/overview'],
  [/^\/samples\/work\/?$/, '/samples'],
  [/^\/samples$/, '/samples/work/overview'],
  [/^\/invoices\/statement\/.+/, '/invoices/statement'],
  [/^\/customers\/statement/, '/customers'],
  [/^\/suppliers\/statement/, '/suppliers'],
  [/^\/suppliers\/[^/]+\/external/, '/suppliers'],
  [/^\/invoices\/sales\/.+/, '/invoices/sales'],
  [/^\/invoices\/purchases\/.+/, '/invoices/purchases'],
  [/^\/invoices\/(returns|exchange|statement)/, '/invoices/sales'],
  [/^\/inventory\/rolls\/.+/, '/inventory'],
  [/^\/inventory\/cut-dispatches\/.+/, '/inventory/cut-dispatches'],
  [/^\/inventory\/stocktake\/.+/, '/inventory/stocktake'],
  [/^\/inventory\/reservations/, '/inventory'],
  [/^\/inventory\/.+/, '/inventory'],
  [/^\/purchases\/external-jobs\/.+/, '/purchases/external-jobs'],
  [/^\/purchases\/(external|intake|import)[^/]*/, '/invoices/purchases'],
  [/^\/bonds\/records\/.+/, '/bonds/records'],
  [/^\/bonds\/.+/, '/bonds/records'],
  [/^\/treasury\/.+/, '/treasury'],
  [/^\/salaries\/.+/, '/salaries'],
  [/^\/hr\/.+/, '/hr'],
  [/^\/settings\/.+/, '/settings'],
  [/^\/customers\/.+/, '/customers'],
  [/^\/suppliers\/.+/, '/suppliers'],
  [/^\/cartela\/.+/, '/cartela'],
];
export function fallbackParent(pathname: string): string {
  for (const [re, to] of PARENTS) if (re.test(pathname) && to !== pathname) return to;
  return '/';
}

export function hasInAppHistory(): boolean {
  return typeof window !== 'undefined' && (window.history.state?.idx ?? 0) > 0;
}

/** رجوع موحّد: نافذة منبثقة أولاً، ثم تحذير التعديلات، ثم الشاشة السابقة الفعلية، وإلا القسم المرتبط (لا الرئيسية). */
export function useSmartBack() {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  return useCallback(() => {
    const goBack = () => {
      if (!confirmLeave()) return;
      if (hasInAppHistory()) navigate(-1);
      else navigate(fallbackParent(pathname), { replace: true });
    };
    const modal = findTopModal();
    if (modal) {
      closeTopModal();
      // لو لم تُغلق (طبقة تابعة للشاشة نفسها لا نافذة) نكمل الرجوع الطبيعي فلا يعلق المستخدم.
      window.setTimeout(() => { if (modal.isConnected && findTopModal() === modal) goBack(); }, 250);
      return;
    }
    goBack();
  }, [navigate, pathname]);
}
