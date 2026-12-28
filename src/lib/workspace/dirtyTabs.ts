/**
 * التعديلات غير المحفوظة لكل تبويب عمل على حدة: مغادرة شاشة لا تسأل عن تعديلات شاشة أخرى مفتوحة،
 * وإغلاق تبويب يعرف تعديلاته هو فقط.
 */
import { otherHalf } from './sideHalf';

const sources = new Map<symbol, { tab: string; label: string }>();
/** تعديلات تُكتشف مركزياً في شاشات الإدخال/التعديل (NavigationManager) دون ربط كل شاشة. */
const generic = new Set<string>();
const listeners = new Set<() => void>();
let active = '';
let version = 0;

const emit = () => { version += 1; listeners.forEach((l) => l()); };

export const DEFAULT_LEAVE_MESSAGE = 'لديك تعديلات غير محفوظة. هل تريد المغادرة وفقدانها؟';

export const setActiveDirtyTab = (tab: string) => { active = tab; };
export const activeDirtyTab = () => active;
export const subscribeDirty = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export const dirtyVersion = () => version;

export function addDirtySource(tab: string, label: string): () => void {
  const id = Symbol('dirty');
  sources.set(id, { tab, label }); emit();
  return () => { if (sources.delete(id)) emit(); };
}
export function setGenericDirtyFor(tab: string, v: boolean) {
  if (generic.has(tab) === v) return;
  if (v) generic.add(tab); else generic.delete(tab);
  emit();
}
export const isTabDirty = (tab: string): boolean => generic.has(tab) || [...sources.values()].some((s) => s.tab === tab);
export const anyTabDirty = (): boolean => generic.size > 0 || sources.size > 0;
export const leaveMessage = (tab: string): string => [...sources.values()].find((s) => s.tab === tab)?.label ?? DEFAULT_LEAVE_MESSAGE;
/** وافق المستخدم على مغادرة البرنامج كله (تبديل فرع أو مستخدم): لا يُسأل مرة ثانية عند إعادة تحميل الصفحة. */
let unloadApproved = false;
export const approveUnloadHere = (v: boolean) => { unloadApproved = v; };
/** في وضع الشاشتين تُغادر الصفحتان معاً، فالموافقة تشملهما. */
export const setUnloadApproved = (v: boolean) => { approveUnloadHere(v); otherHalf()?.approveUnload(v); };
export const isUnloadApproved = () => unloadApproved;
export const forgetAllDirty = () => { generic.clear(); emit(); };
export const forgetDirtyTab = (tab: string) => setGenericDirtyFor(tab, false);
