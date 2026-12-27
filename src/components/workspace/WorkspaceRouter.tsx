import React, { useContext, useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import {
  UNSAFE_LocationContext as LocationContext, UNSAFE_NavigationContext as NavigationContext, NavigationType, useLocation, useNavigationType,
} from 'react-router-dom';
import { anyTabDirty, isUnloadApproved } from '../../lib/workspace/dirtyTabs';
import { isWorkspacePath, tabLocation, workspace, type WsState } from '../../lib/workspace/workspaceStore';

const NAV_TYPE = { switch: NavigationType.Replace, push: NavigationType.Push, replace: NavigationType.Replace, pop: NavigationType.Pop } as const;

export const useWorkspace = (): WsState => useSyncExternalStore(workspace.subscribe, workspace.get, workspace.get);

/** يجعل «الموقع الحالي» لكل ما هو خارج الشاشات (القوائم، الرجوع، الصلاحيات) موقع التبويب الظاهر. */
export const WorkspaceRouter: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const nav = useContext(NavigationContext);
  const location = useLocation();
  const type = useNavigationType();
  workspace.bind(nav.navigator);
  useLayoutEffect(() => { workspace.sync(location, type); }, [location, type]);

  const { tabs, activeId, change, scope } = useWorkspace();
  const inside = isWorkspacePath(location.pathname);
  const tab = inside && scope === workspace.scopeNow() ? tabs.find((t) => t.id === activeId) : undefined;
  const current = tab ? tabLocation(tab) : null;

  // المتصفح لا يحذّر عند تحديث الصفحة من إدخال في شاشات بلا مسودة، ومع عدة تبويبات تكون الخسارة أكبر
  useEffect(() => {
    if (window.location.protocol === 'file:') return undefined;          // تطبيق سطح المكتب: المنع يعطّل زر الإغلاق بلا سؤال
    const onUnload = (e: BeforeUnloadEvent) => { if (!isUnloadApproved() && anyTabDirty()) { e.preventDefault(); e.returnValue = ''; } };
    window.addEventListener('beforeunload', onUnload);
    return () => window.removeEventListener('beforeunload', onUnload);
  }, []);

  const navValue = useMemo(() => (inside ? { ...nav, navigator: workspace.navigatorFor('') } : nav), [nav, inside]);
  const locValue = useMemo(
    () => (current ? { location: current, navigationType: NAV_TYPE[change] } : { location, navigationType: type }),
    [current, change, location, type],
  );
  return (
    <NavigationContext.Provider value={navValue}>
      <LocationContext.Provider value={locValue}>{children}</LocationContext.Provider>
    </NavigationContext.Provider>
  );
};

/** القوائم ورأس البرنامج: اختيار شاشة يفتحها في تبويبها بدل أن يستبدل الشاشة الحالية. */
export const WorkspaceMenuScope: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const nav = useContext(NavigationContext);
  const value = useMemo(() => ({ ...nav, navigator: workspace.menuNavigator }), [nav]);
  return <NavigationContext.Provider value={value}>{children}</NavigationContext.Provider>;
};
