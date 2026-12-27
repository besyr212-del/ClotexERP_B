import { useSyncExternalStore } from 'react';
import { workspace } from './workspace/workspaceStore';

/**
 * مرسى زرَّي المحادثة والمساعد: شاشة العمل التي تحتاج كامل مساحتها تضع عنصراً في رأسها،
 * فينتقل إليه الزران بدل أن يطفوا فوق المحتوى. بلا مرسى يبقيان عائمين كالمعتاد.
 */
const docks = new Map<HTMLElement, string>();
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  const unsubscribe = workspace.subscribe(listener);
  return () => { listeners.delete(listener); unsubscribe(); };
};

/** يُمرَّر كـ ref للعنصر المضيف. */
export const setLauncherDock = (el: HTMLElement | null) => {
  if (!el) return undefined;
  docks.set(el, el.closest<HTMLElement>('[data-ws-pane]')?.dataset.wsPane ?? '');
  emit();
  return () => { docks.delete(el); emit(); };
};

/** مرسى الشاشة الظاهرة فقط: مرسى تبويب مخفي يُخفي الزرين معه. */
const currentDock = () => {
  const active = workspace.get().activeId;
  for (const [el, tab] of docks) if (!tab || tab === active) return el;
  return null;
};

export const useLauncherDock = () => useSyncExternalStore(subscribe, currentDock, () => null);
