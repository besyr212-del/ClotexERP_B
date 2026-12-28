import { EDIT_ROUTE, tabLocation, workspace } from './workspaceStore';
import { anyTabDirty, approveUnloadHere } from './dirtyTabs';
import { IS_SIDE, SIDE_URL_KEY, otherHalf } from './sideHalf';
import { clampShare, scaleWidths } from './splitShare';

/** أقل عرض نافذة نعرض فيه الزر؛ دونه يصير كل نصف أضيق من هاتف عريض. */
export const SPLIT_MIN_WIDTH = 1100;

const SHARE_KEY = 'clotex:split-share';
let url: string | null = null;
let share = 0.5;
const listeners = new Set<() => void>();
/** النصف يُفتح من جديد: شاشته الأولى لا ترث حقول المرة السابقة (تحديث الصفحة وهو مفتوح لا يمر من هنا). */
const SIDE_LEFTOVERS = ['clotex:navsnap:v1:side', 'clotex:route-trail:v1:side'];
const set = (next: string | null) => {
  if (url === null && next !== null) try { SIDE_LEFTOVERS.forEach((k) => sessionStorage.removeItem(k)); } catch { /* التخزين محجوب */ }
  url = next;
  try { if (next === null) sessionStorage.removeItem(SIDE_URL_KEY); else sessionStorage.setItem(SIDE_URL_KEY, next); } catch { /* التخزين محجوب */ }
  listeners.forEach((l) => l());
};
if (!IS_SIDE && typeof window !== 'undefined') {
  try { url = sessionStorage.getItem(SIDE_URL_KEY); share = Number(localStorage.getItem(SHARE_KEY)) || 0.5; } catch { /* التخزين محجوب */ }
}

export const splitView = {
  subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
  /** عنوان أول شاشة في النصف الثاني، أو null وهو مغلق. */
  get: () => url,
  /** داخل النصف الثاني، وفي تطبيق سطح المكتب (ملفات محلية)، لا يُعرض. */
  available: () => !IS_SIDE && /^https?:$/.test(window.location.protocol),
  /** يبدأ بنسخة من آخر شاشة استُعملت غير الظاهرة (لا شاشة إدخال)، وإلا الرئيسية. */
  open: () => {
    const { tabs, activeId } = workspace.get();
    const last = tabs.filter((tab) => tab.id !== activeId && !EDIT_ROUTE.test(tabLocation(tab).pathname)).sort((a, b) => b.lastActive - a.lastActive)[0];
    const loc = last && tabLocation(last);
    set(loc ? `${loc.pathname}${loc.search}${loc.hash}` : '/');
  },
  close: () => set(null),
  /** هل تتسع النافذة لشاشة بجانب الحالية (أو هي مفتوحة أصلاً)؟ */
  canOpenBeside: () => splitView.available() && (url !== null || document.documentElement.clientWidth >= SPLIT_MIN_WIDTH),
  /** يفتح شاشة بعينها بجانب الحالية؛ وإن كانت الثانية مفتوحة تُضاف إليها تبويباً. */
  openBeside: (path: string) => { if (url === null) set(path); else otherHalf()?.open(path); },
  /** حصة الشاشة الأساسية من عرض النافذة. */
  share: () => clampShare(share, document.documentElement.clientWidth),
  setShare: (next: number) => {
    share = clampShare(next, document.documentElement.clientWidth);
    try { localStorage.setItem(SHARE_KEY, String(share)); } catch { /* التخزين محجوب */ }
    listeners.forEach((l) => l());
  },
};

window.clotexHalf = {
  showDocument: (pathname) => workspace.showDocument(pathname),
  open: (path) => workspace.open(path),
  dirty: anyTabDirty,
  approveUnload: approveUnloadHere,
  closeSplit: () => { window.dispatchEvent(new Event('clotex:close-split')); },
};

/* ───────── تضييق الشاشة الأساسية إلى حصتها من النافذة ───────── */
/**
 * الشاشة الأساسية تبقى محمّلة كما هي (إدخالاتها محفوظة) وتُرتَّب كأن النافذة بعرضها هي:
 * شروط العرض في CSS تُقسم قيمها على الحصة، و«body» يصير هو إطار العناصر الثابتة والنوافذ (index.css).
 */
const WIDTH_TEST = /width/;
const original = new Map<CSSMediaRule, string>();

function eachMediaRule(rules: CSSRuleList, visit: (r: CSSMediaRule) => void) {
  for (const rule of rules) {
    if (rule instanceof CSSMediaRule && WIDTH_TEST.test(rule.media.mediaText)) visit(rule);
    const inner = (rule as CSSGroupingRule).cssRules;
    if (inner) eachMediaRule(inner, visit);
  }
}
const narrowStyles = () => {
  const factor = 1 / splitView.share();                                  // مرة واحدة: قراءة العرض بين تعديل وآخر تعيد ترتيب الصفحة كلها
  for (const sheet of document.styleSheets) {
    let rules: CSSRuleList;
    try { rules = sheet.cssRules; } catch { continue; }                 // خطوط من موقع آخر
    eachMediaRule(rules, (rule) => {
      if (!original.has(rule)) original.set(rule, rule.media.mediaText);
      const text = scaleWidths(original.get(rule)!, factor);
      if (rule.media.mediaText !== text) rule.media.mediaText = text;
    });
  }
};
const restoreStyles = () => { original.forEach((text, rule) => { rule.media.mediaText = text; }); original.clear(); };

const placeDivider = (value: number) => document.documentElement.style.setProperty('--split-main', `${value * 100}vw`);
/** أثناء السحب يتحرك الفاصل وحده؛ وعند تركه يُعاد ترتيب الشاشة لعرضها الجديد. */
export const previewShare = (value: number) => placeDivider(clampShare(value, document.documentElement.clientWidth));
export function applyShare() {
  placeDivider(splitView.share());
  narrowStyles();
  window.dispatchEvent(new Event('resize'));
}

/** يضيّق الشاشة الأساسية إلى حصتها ويعيد دالة ترجع كل شيء كما كان. */
export function applySplitWidth(): () => void {
  const root = document.getElementById('root')!;
  const y = window.scrollY;
  const saved = (['innerWidth', 'scrollX', 'scrollY', 'scrollTo'] as const).map((name) => [name, Object.getOwnPropertyDescriptor(window, name)] as const);
  const fullWidth = saved[0][1]?.get?.bind(window) ?? (() => document.documentElement.clientWidth);
  narrowStyles();
  placeDivider(splitView.share());
  document.documentElement.dataset.split = '1';
  // الشاشات تقرأ عرض النافذة وتمريرها من window؛ في هذا الوضع العرض حصة الشاشة والتمرير داخل #root
  Object.defineProperties(window, {
    innerWidth: { configurable: true, get: () => Math.round(fullWidth() * splitView.share()) },
    scrollX: { configurable: true, get: () => root.scrollLeft },
    scrollY: { configurable: true, get: () => root.scrollTop },
    scrollTo: { configurable: true, writable: true, value: (...args: [ScrollToOptions] | [number, number]) => { if (typeof args[0] === 'object') root.scrollTo(args[0]); else root.scrollTo(args[0], args[1]!); } },
  });
  root.scrollTop = y;

  // ملفات تنسيق تُحمَّل لاحقاً مع شاشاتها
  const seen = new MutationObserver(narrowStyles);
  seen.observe(document.head, { childList: true });
  const onLoad = (e: Event) => { if (e.target instanceof HTMLLinkElement) narrowStyles(); };
  document.head.addEventListener('load', onLoad, true);
  // الطباعة لا تتأثر بالنصفين
  window.addEventListener('beforeprint', restoreStyles);
  window.addEventListener('afterprint', narrowStyles);
  window.dispatchEvent(new Event('resize'));

  return () => {
    const top = root.scrollTop;
    seen.disconnect();
    document.head.removeEventListener('load', onLoad, true);
    window.removeEventListener('beforeprint', restoreStyles);
    window.removeEventListener('afterprint', narrowStyles);
    restoreStyles();
    delete document.documentElement.dataset.split;
    document.documentElement.style.removeProperty('--split-main');
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(window, name, descriptor); else delete (window as unknown as Record<string, unknown>)[name];
    }
    window.scrollTo(0, top);
    window.dispatchEvent(new Event('resize'));
  };
}
