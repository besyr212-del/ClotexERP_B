import { otherHalf } from './workspace/sideHalf';
import { useCallback, useEffect } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import {
  DEFAULT_LEAVE_MESSAGE, activeDirtyTab, addDirtySource, anyTabDirty, forgetAllDirty, isUnloadApproved, forgetDirtyTab, isTabDirty, leaveMessage, setGenericDirtyFor,
} from './workspace/dirtyTabs';
import i18n from '../i18n/config';
import { useWorkspaceTabId } from './workspace/tabContext';
import { workspace } from './workspace/workspaceStore';

/* ───────── تعديلات غير محفوظة (تُسجَّل من الشاشات التي تملك نموذج تحرير) ───────── */
export function useUnsavedChanges(dirty: boolean, label = DEFAULT_LEAVE_MESSAGE) {
  const tab = useWorkspaceTabId();
  useEffect(() => {
    if (!dirty) return;
    const forget = addDirtySource(tab, label);
    const onUnload = (e: BeforeUnloadEvent) => { if (isUnloadApproved()) return; e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', onUnload);
    return () => { forget(); window.removeEventListener('beforeunload', onUnload); };
  }, [dirty, label, tab]);
}
/** تعديلات تُكتشف مركزياً في شاشات الإدخال/التعديل (NavigationManager) دون ربط كل شاشة. */
export function setGenericDirty(v: boolean, tab = activeDirtyTab()) { setGenericDirtyFor(tab, v); }
export function isDirty(): boolean { return isTabDirty(activeDirtyTab()); }
/** true = يُسمح بمغادرة شاشة التبويب (لا تعديلات، أو أكّد المستخدم). */
export function confirmLeave(tab = activeDirtyTab()): boolean {
  if (!isTabDirty(tab)) return true;
  if (guardState.confirmed === tab) return true;                          // سُئل للتوّ عن المغادرة نفسها
  const ok = window.confirm(leaveMessage(tab));
  if (ok) {
    forgetDirtyTab(tab);
    guardState.confirmed = tab;
    window.setTimeout(() => { guardState.confirmed = null; }, 300);
  }
  return ok;
}
workspace.onLeave((tab) => confirmLeave(tab));
/** مغادرة كل الشاشات المفتوحة معاً (تبديل فرع أو مستخدم): سؤال واحد قبل أي تغيير. */
export function confirmLeaveAll(): boolean {
  return !(anyTabDirty() || otherHalf()?.dirty()) || window.confirm(i18n.t('workspace:leaveAll'));
}
workspace.onLeaveAll(() => {
  if (!confirmLeaveAll()) return false;
  forgetAllDirty();
  return true;
});

/* ───────── حارس رجوع المتصفح/الهاتف مع تعديلات غير محفوظة ─────────
 * يُسجَّل عند تحميل الوحدة (قبل مستمع الراوتر) ليعترض popstate قبل أن تُفكَّك الشاشة. */
export const guardState = {
  sentinel: false,
  /** رجوع برمجي يسحب حارس نافذة أُغلقت داخل الصفحة: ليس مغادرة، فلا يُسأل عنه المستخدم. */
  ignorePop: false,
  revert: false, bypass: false,
  /** تبويب وافق المستخدم على مغادرة شاشته قبل لحظة. */
  confirmed: null as string | null,
  lastIdx: typeof window !== 'undefined' ? ((window.history.state as { idx?: number } | null)?.idx ?? 0) : 0,
};
function onPopGuard(e: PopStateEvent) {
  if (guardState.bypass) return;
  const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0;
  if (guardState.revert) { guardState.revert = false; e.stopImmediatePropagation(); return; }
  // الرجوع إلى تبويب آخر لا يُفقد شيئاً: الشاشة الحالية تبقى مفتوحة كما هي
  if (guardState.ignorePop || guardState.sentinel || !isDirty() || workspace.leavesActiveUntouched(idx)) { guardState.lastIdx = idx; return; }
  e.stopImmediatePropagation();
  const delta = idx - guardState.lastIdx;
  if (confirmLeave()) {
    guardState.bypass = true;
    try { window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state })); } finally { guardState.bypass = false; }
  } else if (delta !== 0) {
    guardState.revert = true; window.history.go(-delta);
  }
}
if (typeof window !== 'undefined') {
  const w = window as unknown as { __clotexPopGuard?: (e: PopStateEvent) => void };
  if (w.__clotexPopGuard) window.removeEventListener('popstate', w.__clotexPopGuard, true);
  w.__clotexPopGuard = onPopGuard; window.addEventListener('popstate', onPopGuard, true);
}

/* ───────── النوافذ المنبثقة ───────── */
const OVERLAY_SEL = '[role="dialog"], [aria-modal="true"], div.fixed.inset-0';
export function findTopModal(): HTMLElement | null {
  const all = [...document.querySelectorAll<HTMLElement>(OVERLAY_SEL)].filter((el) => {
    if (el.closest('nav, [data-nav-ignore]')) return false;
    if (el.getClientRects().length === 0) return false;                  // داخل تبويب مخفي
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
  const closer = btns.find((b) => b.hasAttribute('data-nav-close'))
    ?? btns.find((b) => /close|إغلاق|اغلاق/i.test(b.getAttribute('aria-label') || '') || b.getAttribute('data-testid')?.match(/close/i))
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
  [/^\/invoices\/returns\/.+/, '/invoices/returns'],
  [/^\/invoices\/(returns|exchange|statement)/, '/invoices/sales'],
  [/^\/inventory\/rolls\/.+/, '/inventory'],
  [/^\/inventory\/cut-dispatches\/.+/, '/inventory/cut-dispatches'],
  [/^\/inventory\/stocktake\/.+/, '/inventory/stocktake'],
  [/^\/inventory\/reservations\/.+/, '/inventory/reservations'],
  [/^\/inventory\/transfers\/.+/, '/inventory/transfers'],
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
      // تبويب بلا شاشة سابقة: الرجوع يعرض تبويباً آخر ويبقى هذا مفتوحاً بما فيه، فلا شيء يُفقد
      if (!(hasInAppHistory() && workspace.backKeepsActive()) && !confirmLeave()) return;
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
