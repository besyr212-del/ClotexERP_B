import { useSyncExternalStore } from 'react';

/**
 * مرسى زرَّي المحادثة والمساعد: شاشة العمل التي تحتاج كامل مساحتها تضع عنصراً في رأسها،
 * فينتقل إليه الزران بدل أن يطفوا فوق المحتوى. بلا مرسى يبقيان عائمين كالمعتاد.
 */
let dock: HTMLElement | null = null;
const listeners = new Set<() => void>();

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

/** يُمرَّر كـ ref للعنصر المضيف. */
export const setLauncherDock = (el: HTMLElement | null) => {
  dock = el;
  listeners.forEach((listener) => listener());
};

export const useLauncherDock = () => useSyncExternalStore(subscribe, () => dock, () => null);
