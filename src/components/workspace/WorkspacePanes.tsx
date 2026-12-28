import React, { memo, useContext, useEffect, useLayoutEffect, useMemo, useRef } from 'react';
import { Routes, UNSAFE_NavigationContext as NavigationContext } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { getSnap, restoreSnap } from '../../lib/navState';
import { WorkspaceTabActiveContext, WorkspaceTabIdContext, activePane } from '../../lib/workspace/tabContext';
import { tabLocation, workspace, type WsLocation } from '../../lib/workspace/workspaceStore';
import { useToast } from '../NonBlockingToast';
import { useWorkspace } from './WorkspaceRouter';
import { screenTitle } from './tabTitle';

interface PaneProps { id: string; location: WsLocation; nonce: number; active: boolean; allowed: boolean; routes: React.ReactNode }

const Pane = memo(({ id, location, nonce, active, allowed, routes }: PaneProps) => {
  const nav = useContext(NavigationContext);
  const value = useMemo(() => ({ ...nav, navigator: workspace.navigatorFor(id) }), [nav, id]);

  const { i18n } = useTranslation();
  const pane = useRef<HTMLDivElement>(null);
  const titleLanguage = useRef(i18n.language);

  useEffect(() => {
    if (titleLanguage.current === i18n.language) return undefined;
    titleLanguage.current = i18n.language;
    // تغيّرت اللغة: عنوان كل تبويب محمّل يُقرأ من جديد، وإلا بقي باللغة القديمة
    const timer = window.setTimeout(() => workspace.setTitle(id, screenTitle(pane.current, location, !active)), 250);
    return () => window.clearTimeout(timer);
  }, [i18n.language, id, location, active]);

  useEffect(() => {
    if (!active) return undefined;
    // العنوان يظهر بعد تحميل الشاشة، وبعض الشاشات تكتب فيه رقم المستند بعد جلبه
    const read = () => workspace.setTitle(id, screenTitle(activePane(), location));
    const timers = [250, 1000, 3000].map((ms) => window.setTimeout(read, ms));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [id, location, active]);

  return (
    <WorkspaceTabIdContext.Provider value={id}>
      <WorkspaceTabActiveContext.Provider value={active}>
        <NavigationContext.Provider value={value}>
          <div ref={pane} data-ws-pane={id} data-active={active ? '1' : '0'} className={active ? 'contents' : 'hidden'}>
            {allowed ? <Routes key={nonce} location={location}>{routes}</Routes> : (
              <div role="alert" className="mx-auto mt-16 max-w-md rounded-[12px] border border-rose-200 bg-rose-50 p-8 text-center">
                <p className="text-lg font-bold text-rose-800">ليست لديك صلاحية على هذه الصفحة</p>
                <p className="mt-2 text-sm text-rose-700">راجع المدير إن كنت تحتاجها.</p>
              </div>
            )}
          </div>
        </NavigationContext.Provider>
      </WorkspaceTabActiveContext.Provider>
    </WorkspaceTabIdContext.Provider>
  );
});

/** ما لا يحفظه المتصفح لشاشة مخفية: التمرير، والنوافذ المفتوحة منها خارج إطارها. */
interface Parked { y: number; main: number; scrollers: Array<[Element, number, number]>; overlays: Array<[HTMLElement, string]>; overflow: string }

const park = (): Parked => {
  const pane = activePane();
  const overlays = [...document.body.children].filter((el): el is HTMLElement => el instanceof HTMLElement
    && el.id !== 'root' && !el.matches('[data-ws-global], [data-app-toast-layer]')
    && (el.matches('[role="dialog"], [aria-modal="true"], .fixed.inset-0') || Boolean(el.querySelector('[role="dialog"], [aria-modal="true"]'))));
  const parked: Parked = {
    y: window.scrollY,
    main: document.querySelector('main')?.scrollTop ?? 0,
    scrollers: [...(pane?.querySelectorAll('*') ?? [])].filter((el) => el.scrollTop || el.scrollLeft).map((el) => [el, el.scrollTop, el.scrollLeft]),
    overlays: overlays.map((el) => [el, el.style.display]),
    overflow: document.body.style.overflow,
  };
  overlays.forEach((el) => { el.style.display = 'none'; });
  document.body.style.overflow = '';
  return parked;
};

/** كل التبويبات المفتوحة محمّلة معاً، والظاهر منها واحد: الإدخال والفلاتر تبقى كما تُركت. */
export const WorkspacePanes: React.FC<{ routes: React.ReactNode; canOpen: (pathname: string) => boolean }> = ({ routes, canOpen }) => {
  const { tabs, activeId, change, scope } = useWorkspace();
  const { t } = useTranslation('workspace');
  const { showToast } = useToast();
  const parked = useRef(new Map<string, Parked>());

  useEffect(() => {
    workspace.onBeforeSwitch((from) => { parked.current.set(from, park()); });
    return () => workspace.onBeforeSwitch(null);
  }, []);
  useEffect(() => {
    workspace.onNotice(({ kind, title }) => showToast({ type: kind === 'recycled' ? 'info' : 'warning', message: t(kind, { title }) }));
    return () => workspace.onNotice(null);
  }, [showToast, t]);

  const activeTab = tabs.find((tab) => tab.id === activeId);
  const firstShow = useRef(new Set<string>());
  useLayoutEffect(() => {
    if (!activeTab) return undefined;
    const saved = parked.current.get(activeId);
    parked.current.delete(activeId);
    for (const id of parked.current.keys()) if (!tabs.some((tab) => tab.id === id)) parked.current.delete(id);
    const shownBefore = firstShow.current.has(activeId);
    firstShow.current.add(activeId);
    if (!saved || change !== 'switch') {
      saved?.overlays.forEach(([el, display]) => { el.style.display = display; });
      // تبويب مستعاد بعد تحديث الصفحة يُبنى الآن أول مرة
      const snap = !shownBefore && change === 'switch' ? getSnap(tabLocation(activeTab).key) : undefined;
      return snap ? restoreSnap(snap) : undefined;
    }
    saved.overlays.forEach(([el, display]) => { el.style.display = display; });
    if (saved.overlays.length) document.body.style.overflow = saved.overflow;
    const apply = () => {
      window.scrollTo(0, saved.y);
      const main = document.querySelector('main'); if (main) main.scrollTop = saved.main;
      saved.scrollers.forEach(([el, top, left]) => { el.scrollTop = top; el.scrollLeft = left; });
    };
    apply();
    const frame = window.requestAnimationFrame(apply);                    // المتصفح يعيد تمريره هو بعد زر الرجوع
    return () => window.cancelAnimationFrame(frame);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);

  if (scope !== workspace.scopeNow()) return null;
  return (
    <>
      {tabs.filter((tab) => tab.mounted).map((tab) => (
        <Pane key={tab.id} id={tab.id} nonce={tab.nonce} location={tabLocation(tab)} active={tab.id === activeId} allowed={canOpen(tabLocation(tab).pathname)} routes={routes} />
      ))}
    </>
  );
};
