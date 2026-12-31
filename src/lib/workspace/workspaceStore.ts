import type { Location, NavigateOptions, Navigator, To } from 'react-router-dom';
import { getStoredToken } from '../api/client';
import { halfKey, otherHalf } from './sideHalf';
import { forgetDirtyTab, isTabDirty, setActiveDirtyTab } from './dirtyTabs';

/**
 * مساحة العمل: كل تبويب شاشة مستقلة لها مسارها وسجل رجوعها، وتبقى محمّلة عند الانتقال إلى غيرها.
 * سجل المتصفح واحد لكل التبويبات، فنحفظ لكل خطوة فيه صاحبها كي يفتح زر الرجوع التبويب الصحيح.
 */
export type WsLocation = Location;
export interface WsTab {
  id: string;
  /** سجل الرجوع داخل التبويب؛ آخره هو الشاشة الظاهرة. */
  stack: WsLocation[];
  title: string;
  lastActive: number;
  /** التبويبات المستعادة بعد تحديث الصفحة لا تُحمَّل حتى تُفتح. */
  mounted: boolean;
  /** يتغيّر لإعادة بناء الشاشة من الصفر عند فتح مستند جديد مكان مستند من النوع نفسه. */
  nonce: number;
}
export type WsChange = 'switch' | 'push' | 'replace' | 'pop';
export interface WsState { tabs: WsTab[]; activeId: string; change: WsChange; scope: string | null }
export type WsNotice = { kind: 'busy' | 'elsewhere'; title: string };
type Entry = { tab: string; key: string; locKey: string };

/** شاشات الإدخال/التعديل: المستند الواحد لا يُفتح في تبويبين، وشاشته لا تُراح. */
export const EDIT_ROUTE = /(^|\/)(new|edit|create|new-invoice)(\/|$)|\/edit$|\/move$|\/receive$/;
/** لا حد لعدد التبويبات ولا إغلاق تلقائي؛ ما زاد عن هذا يُراح أقدمه من الذاكرة ويُحمَّل عند العودة إليه. */
export const MAX_MOUNTED_DESKTOP = 8;
export const MAX_MOUNTED_MOBILE = 5;
const STORE_KEY = halfKey('clotex:workspace:v1');
const MAX_STACK = 30;

export const isWorkspacePath = (pathname: string) => !/^\/(login|share)(\/|$)/.test(pathname);
export const tabLocation = (tab: WsTab): WsLocation => tab.stack[tab.stack.length - 1];
const urlOf = (l: Pick<WsLocation, 'pathname' | 'search' | 'hash'>) => `${l.pathname}${l.search}${l.hash}`;
const newId = () => crypto.randomUUID().slice(0, 8);

export interface WorkspaceEnv {
  scope: () => string;
  historyState: () => { idx?: number; key?: string; navModal?: number } | null;
  /** نافذة متصفح جديدة (قد ترث تخزين النافذة التي فتحتها): تبدأ بمساحة عمل فارغة. */
  freshWindow: () => boolean;
  maxMounted: () => number;
  storage: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> | null;
  /** شاشتان جنباً إلى جنب: هل المستند مفتوح في النصف الآخر؟ إن كان، يظهر هناك. */
  shownInOtherHalf?: (pathname: string) => boolean;
}

export function createWorkspace(env: WorkspaceEnv) {
  let state: WsState = { tabs: [], activeId: '', change: 'switch', scope: null };
  let entries: Record<number, Entry> = {};
  let raw: Navigator | null = null;
  let lastIdx = 0;
  let beforeSwitch: ((from: string, to: string) => void) | null = null;
  let mayLeave: (tab: string) => boolean = () => true;
  let mayLeaveAll: () => boolean = () => true;
  let onNotice: ((n: WsNotice) => void) | null = null;
  const listeners = new Set<() => void>();
  const navigators = new Map<string, Navigator>();

  const find = (id: string) => state.tabs.find((t) => t.id === id);
  const activeTab = () => find(state.activeId);
  const idxNow = () => env.historyState()?.idx ?? 0;

  function persist() {
    try {
      const tabs = state.tabs.map(({ id, stack, title, lastActive }) => ({ id, title, lastActive, stack: stack.slice(-MAX_STACK).map((l) => ({ ...l, state: null })) }));
      env.storage()?.setItem(STORE_KEY, JSON.stringify({ scope: state.scope, tabs, activeId: state.activeId, entries }));
    } catch { /* التخزين ممتلئ أو محجوب: تعمل التبويبات في الذاكرة */ }
  }
  /** يريح أقدم الشاشات التي لا إدخال فيها كي لا يثقل البرنامج؛ التبويب نفسه يبقى. */
  function rested(tabs: WsTab[], activeId: string): WsTab[] {
    const extra = tabs.filter((t) => t.mounted).length - env.maxMounted();
    if (extra <= 0) return tabs;
    const idle = tabs
      .filter((t) => t.mounted && t.id !== activeId && !isTabDirty(t.id) && !EDIT_ROUTE.test(tabLocation(t).pathname))
      .sort((x, y) => x.lastActive - y.lastActive)
      .slice(0, extra);
    return idle.length ? tabs.map((t) => (idle.includes(t) ? { ...t, mounted: false } : t)) : tabs;
  }
  function commit(next: Partial<WsState>) {
    const from = state.activeId;
    const to = next.activeId ?? from;
    if (from && to !== from) beforeSwitch?.(from, to);
    state = { ...state, ...next };
    state.tabs = rested(state.tabs, to);
    if (to !== from) setActiveDirtyTab(to);
    persist();
    listeners.forEach((l) => l());
  }
  const patchTab = (id: string, patch: Partial<WsTab>) => state.tabs.map((t) => (t.id === id ? { ...t, ...patch } : t));
  const visible = () => ({ lastActive: Date.now(), mounted: true });

  function load(scope: string) {
    entries = {};
    state = { tabs: [], activeId: '', change: 'switch', scope };
    if (env.freshWindow()) return;
    try {
      const saved = JSON.parse(env.storage()?.getItem(STORE_KEY) ?? 'null') as { scope: string; tabs: WsTab[]; activeId: string; entries: Record<number, Entry> } | null;
      if (!saved || saved.scope !== scope) return;
      const tabs = saved.tabs.filter((t) => t?.id && t.stack?.length).map((t) => ({ ...t, mounted: false, nonce: 0 }));
      state = { tabs, activeId: tabs.some((t) => t.id === saved.activeId) ? saved.activeId : '', change: 'switch', scope };
      entries = saved.entries ?? {};
      setActiveDirtyTab(state.activeId);
    } catch { /* نسخة محفوظة تالفة */ }
  }

  /** بعد خطوة في سجل المتصفح: من صاحبها؟ والخطوات التي بعدها أُلغيت. */
  function own(tab: string, locKey?: string) {
    const hs = env.historyState();
    const idx = hs?.idx ?? 0;
    const key = hs?.key ?? 'default';
    for (const k of Object.keys(entries)) if (Number(k) > idx || Number(k) < idx - 200) delete entries[Number(k)];
    entries[idx] = { tab, key, locKey: locKey ?? key };
    lastIdx = idx;
    return key;
  }
  /** خطوة حارس النافذة المنبثقة نسخة عن خطوة الشاشة التي تحتها، والراوتر لا يبلغنا عند الانتقال بينهما. */
  function entryAt(idx: number, key: string | undefined): Entry | undefined {
    let at = idx;
    while (env.historyState()?.navModal && at > 0 && entries[at]?.key !== key) at -= 1;
    return entries[at]?.key === key ? entries[at] : undefined;
  }
  const rawPush = (to: Partial<WsLocation>, st: unknown) => raw?.push({ pathname: to.pathname, search: to.search, hash: to.hash }, st);
  const toLoc = (to: To, st: unknown, key: string): WsLocation => {
    const p = typeof to === 'string' ? new URL(to, 'http://x') : to;
    return { pathname: p.pathname || '/', search: p.search || '', hash: p.hash || '', state: st ?? null, key } as WsLocation;
  };

  function drop(id: string) {
    navigators.delete(id); forgetDirtyTab(id);
    state = { ...state, tabs: state.tabs.filter((t) => t.id !== id) };
  }

  function activate(id: string) {
    const tab = find(id);
    if (!tab || id === state.activeId) return;
    const loc = tabLocation(tab);
    rawPush(loc, loc.state);
    own(id, loc.key);
    commit({ tabs: patchTab(id, visible()), activeId: id, change: tab.mounted ? 'switch' : 'pop' });
  }

  function openNew(to: To, st?: unknown) {
    const loc = toLoc(to, st, '');
    rawPush(loc, st);
    const id = newId();
    loc.key = own(id);
    commit({ tabs: [...state.tabs, { id, stack: [loc], title: '', nonce: 0, ...visible() }], activeId: id, change: 'push' });
  }

  /** المستند مفتوح في تبويب آخر: ننتقل إليه بدل نسخة ثانية؛ وإن طُلب محتوى مختلف وفيه تعديل لا نمسّه. */
  function useOpenDocument(target: WsLocation, st: unknown, except?: string): boolean {
    if (!EDIT_ROUTE.test(target.pathname)) return false;
    const other = state.tabs.find((t) => t.id !== except && tabLocation(t).pathname === target.pathname);
    if (!other) {
      if (!env.shownInOtherHalf?.(target.pathname)) return false;
      onNotice?.({ kind: 'elsewhere', title: '' });
      return true;
    }
    const same = !st && (tabLocation(other).search === target.search || !target.search);
    if (same) { activate(other.id); return true; }
    if (isTabDirty(other.id)) { onNotice?.({ kind: 'busy', title: other.title }); activate(other.id); return true; }
    rawPush(target, st);
    const loc = { ...target, state: st ?? null, key: own(other.id) } as WsLocation;
    commit({ tabs: patchTab(other.id, { stack: [...other.stack.slice(0, -1), loc], nonce: other.nonce + 1, ...visible() }), activeId: other.id, change: 'push' });
    return true;
  }

  /** من القوائم والبحث والإشعارات: التبويب المفتوح للشاشة نفسها، وإلا تبويب جديد. */
  function open(to: To, st?: unknown) {
    const target = toLoc(to, st, '');
    if (!isWorkspacePath(target.pathname)) { if (mayLeaveAll()) raw?.push(to, st); return; }
    if (useOpenDocument(target, st)) return;
    const exact = state.tabs.find((t) => urlOf(tabLocation(t)) === urlOf(target));
    const samePath = target.search || target.hash ? undefined : state.tabs.find((t) => tabLocation(t).pathname === target.pathname);
    const hit = exact ?? samePath;
    if (hit) { activate(hit.id); return; }
    openNew(target, st);
  }

  function navigateIn(id: string, to: To, st: unknown, replace: boolean, opts?: NavigateOptions) {
    const tab = find(id);
    const target = toLoc(to, st, '');
    if (!tab || !isWorkspacePath(target.pathname)) {
      if (!tab && state.tabs.length) return;                              // شاشة أُغلق تبويبها: لا تنقل غيرها
      if (!replace && !mayLeaveAll()) return;                               // مغادرة كل الشاشات (تسجيل الدخول)
      if (id === state.activeId || !tab) (replace ? raw?.replace : raw?.push)?.(to, st, opts);
      return;
    }
    const put = (loc: WsLocation) => (replace ? [...tab.stack.slice(0, -1), loc] : [...tab.stack, loc].slice(-MAX_STACK));
    if (id !== state.activeId) {                                          // حفظ انتهى بعد مغادرة التبويب: يتحرك هو وحده
      commit({ tabs: patchTab(id, { stack: put({ ...target, key: newId() }) }) });
      return;
    }
    if (!replace) {
      const here = tabLocation(tab);
      if (here.pathname !== target.pathname && useOpenDocument(target, st, id)) return;
      // الرئيسية ثابتة: ما يُفتح منها يأخذ تبويبه
      if (here.pathname === '/' && target.pathname !== '/') { open(target, st); return; }
    }
    if (replace) raw?.replace(to, st, opts); else raw?.push(to, st, opts);
    commit({ tabs: patchTab(id, { stack: put({ ...target, key: own(id) }), ...visible() }), change: replace ? 'replace' : 'push' });
  }

  function go(id: string, n: number) {
    const tab = find(id);
    if (!tab) { if (!state.tabs.length) raw?.go(n); return; }
    const prev = tab.stack[tab.stack.length - 2];
    if (id !== state.activeId) {
      if (n < 0 && prev) commit({ tabs: patchTab(id, { stack: tab.stack.slice(0, -1) }) });
      return;
    }
    const before = entries[idxNow() - 1];
    // خطوة المتصفح السابقة تخص تبويباً آخر: نرجع داخل هذا التبويب لا إلى غيره
    if (n === -1 && prev && !(before?.tab === id && before.locKey === prev.key)) {
      if (!mayLeave(id)) return;
      raw?.replace({ pathname: prev.pathname, search: prev.search, hash: prev.hash }, prev.state);
      own(id, prev.key);
      commit({ tabs: patchTab(id, { stack: tab.stack.slice(0, -1), ...visible() }), change: 'pop' });
      return;
    }
    raw?.go(n);
  }

  function close(id: string) {
    const at = state.tabs.findIndex((t) => t.id === id);
    if (at < 0) return;
    if (id !== state.activeId) { drop(id); commit({}); return; }
    const next = [...state.tabs].filter((t) => t.id !== id).sort((a, b) => b.lastActive - a.lastActive)[0];
    if (next) { activate(next.id); drop(id); commit({}); return; }
    drop(id); state = { ...state, activeId: '' };
    openNew('/');
  }

  /** يتابع موقع الراوتر: الخطوات التي بدأناها مسجّلة أصلاً؛ الباقي رجوع/تقدّم أو دخول مباشر من رابط. */
  function sync(loc: WsLocation, type: 'POP' | 'PUSH' | 'REPLACE') {
    if (!isWorkspacePath(loc.pathname)) return;
    const s = env.scope();
    if (s !== state.scope) { navigators.clear(); load(s); }          // دخول مستخدم أو فرع آخر: لا تختلط الشاشات
    const idx = idxNow();
    const dir = Math.sign(idx - lastIdx) || -1;
    // رابط كُتب في شريط العنوان: المتصفح يبدأ الترقيم من جديد فلا يصح ما حُفظ من خطوات
    if (idx === 0 && loc.key === 'default' && !find(entries[idx]?.tab)?.stack.some((l) => l.key === entries[idx].locKey && urlOf(l) === urlOf(loc))) entries = {};
    const e = entryAt(idx, loc.key);
    const act = activeTab();
    if (!e && env.historyState()?.navModal && act?.mounted) return;
    if (e) {
      const tab = find(e.tab);
      if (!tab) {                                                         // خطوة لتبويب أُغلق: نتخطاها
        lastIdx = idx;
        if (act && (dir > 0 || idx > 0)) { raw?.go(dir); return; }
        if (act) { const l = tabLocation(act); raw?.replace(l, l.state); own(act.id, l.key); return; }
      } else {
        lastIdx = idx;
        const cur = tabLocation(tab);
        if (cur.key === e.locKey) {
          if (tab.id !== state.activeId || !tab.mounted) commit({ tabs: patchTab(tab.id, visible()), activeId: tab.id, change: tab.mounted ? 'switch' : 'pop' });
          return;
        }
        const inStack = tab.stack.findIndex((l) => l.key === e.locKey);
        if (tab.id !== state.activeId && isTabDirty(tab.id)) {
          raw?.replace(cur, cur.state); own(tab.id, cur.key);
          commit({ tabs: patchTab(tab.id, visible()), activeId: tab.id, change: 'switch' });
          return;
        }
        const stack = inStack >= 0 ? tab.stack.slice(0, inStack + 1) : [...tab.stack, loc].slice(-MAX_STACK);
        commit({ tabs: patchTab(tab.id, { stack, ...visible() }), activeId: tab.id, change: 'pop' });
        return;
      }
    }
    // موقع لا نعرف صاحبه
    if (act && act.mounted && type !== 'POP') {
      own(act.id);
      commit({ tabs: patchTab(act.id, { stack: type === 'REPLACE' ? [...act.stack.slice(0, -1), loc] : [...act.stack, loc], ...visible() }), change: type === 'REPLACE' ? 'replace' : 'push' });
      return;
    }
    const known = state.tabs.find((t) => urlOf(tabLocation(t)) === urlOf(loc));
    if (known) { own(known.id, tabLocation(known).key); commit({ tabs: patchTab(known.id, visible()), activeId: known.id, change: known.mounted ? 'switch' : 'pop' }); return; }
    const id = newId();
    own(id);
    commit({ tabs: [...state.tabs, { id, stack: [loc], title: '', nonce: 0, ...visible() }], activeId: id, change: 'pop' });
  }

  /** ينقل داخل التبويب نفسه فقط؛ يُمرَّر لكل شاشة بدل ناقل المتصفح. */
  function navigatorFor(id: string): Navigator {
    let nav = navigators.get(id);
    if (!nav) {
      nav = {
        createHref: (to) => raw!.createHref(to),
        encodeLocation: raw?.encodeLocation ? (to) => raw!.encodeLocation!(to) : undefined,
        push: (to, st, opts) => navigateIn(id || state.activeId, to, st, false, opts),
        replace: (to, st, opts) => navigateIn(id || state.activeId, to, st, true, opts),
        go: (n) => go(id || state.activeId, n),
      };
      navigators.set(id, nav);
    }
    return nav;
  }
  /** للقوائم ورأس البرنامج. */
  const menuNavigator: Navigator = {
    createHref: (to) => raw!.createHref(to),
    encodeLocation: (to) => (raw?.encodeLocation ? raw.encodeLocation(to) : toLoc(to, null, '')),
    push: (to, st) => open(to, st),
    replace: (to, st, opts) => navigateIn(state.activeId, to, st, true, opts),
    go: (n) => go(state.activeId, n),
  };

  return {
    subscribe: (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; },
    get: () => state,
    bind: (n: Navigator) => { raw = n; },
    onBeforeSwitch: (f: typeof beforeSwitch) => { beforeSwitch = f; },
    onLeave: (f: typeof mayLeave) => { mayLeave = f; },
    onLeaveAll: (f: typeof mayLeaveAll) => { mayLeaveAll = f; },
    scopeNow: () => env.scope(),
    onNotice: (f: typeof onNotice) => { onNotice = f; },
    /** هل تنقل هذه الخطوة إلى تبويب آخر دون أن تُفقد الشاشة الحالية؟ */
    leavesActiveUntouched: (idx: number) => {
      const e = entryAt(idx, env.historyState()?.key ?? 'default');
      if (!e) return false;
      if (e.tab !== state.activeId) return true;
      const act = activeTab();
      return !!act && tabLocation(act).key === e.locKey;
    },
    backKeepsActive: () => activeTab()?.stack.length === 1,
    setTitle: (id: string, title: string) => { const t = find(id); if (t && title && t.title !== title) commit({ tabs: patchTab(id, { title }) }); },
    /** للنصف الآخر: يُظهر المستند إن كان مفتوحاً للتعديل هنا. */
    showDocument: (pathname: string) => {
      const tab = state.tabs.find((t) => EDIT_ROUTE.test(pathname) && tabLocation(t).pathname === pathname);
      if (tab) activate(tab.id);
      return !!tab;
    },
    sync, open, activate, close, navigatorFor, menuNavigator,
  };
}

export const workspace = createWorkspace({
  scope: () => (getStoredToken() ?? '').slice(-24) || 'anon',
  historyState: () => (typeof window === 'undefined' ? null : (window.history.state as { idx?: number; key?: string; navModal?: number } | null)),
  freshWindow: () => typeof window !== 'undefined' && window.history.length <= 1,
  maxMounted: () => (typeof window !== 'undefined' && window.matchMedia('(min-width: 1024px)').matches ? MAX_MOUNTED_DESKTOP : MAX_MOUNTED_MOBILE),
  shownInOtherHalf: (pathname) => otherHalf()?.showDocument(pathname) ?? false,
  storage: () => { try { return typeof sessionStorage === 'undefined' ? null : sessionStorage; } catch { return null; } },
});
