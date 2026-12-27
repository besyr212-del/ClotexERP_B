import { createContext, useContext } from 'react';

/** التبويب الذي تعيش فيه الشاشة، وهل هو الظاهر الآن. خارج مساحة العمل: بلا معرّف وظاهر دائماً. */
export const WorkspaceTabIdContext = createContext('');
export const WorkspaceTabActiveContext = createContext(true);
export const useWorkspaceTabId = () => useContext(WorkspaceTabIdContext);
export const useWorkspaceTabActive = () => useContext(WorkspaceTabActiveContext);

const ACTIVE_PANE = 'main [data-ws-pane][data-active="1"]';
/** جذر الشاشة الظاهرة: البحث داخله لا يلتقط عناصر شاشة مخفية تحمل المعرّف نفسه. */
export const activePane = (): HTMLElement | null => document.querySelector<HTMLElement>(ACTIVE_PANE) ?? document.querySelector<HTMLElement>('main');
export const byIdInPane = (id: string): HTMLElement | null => activePane()?.querySelector<HTMLElement>(`#${CSS.escape(id)}`) ?? null;
