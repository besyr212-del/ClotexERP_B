import { useCallback, useState } from 'react';

export type DateSortDir = 'desc' | 'asc';

/** اتجاه ترتيب التاريخ لشاشة معيّنة، يُحفظ آخر اختيار ويُستعاد عند العودة (الافتراضي: الأحدث أولاً). */
export function useDateSort(screenKey: string): [DateSortDir, (d: DateSortDir) => void] {
  const storageKey = `dateSort:${screenKey}`;
  const [dir, setDirState] = useState<DateSortDir>(() => {
    try { return localStorage.getItem(storageKey) === 'asc' ? 'asc' : 'desc'; } catch { return 'desc'; }
  });
  const setDir = useCallback((d: DateSortDir) => {
    setDirState(d);
    try { localStorage.setItem(storageKey, d); } catch { /* التخزين غير متاح */ }
  }, [storageKey]);
  return [dir, setDir];
}

/** ترتيب ثابت حسب تاريخ الحركة (نص ISO/YYYY-MM-DD)، والتعادل بتاريخ الإنشاء ثم المعرّف؛ لا يعدّل المصفوفة الأصلية. */
export function sortByDate<T>(rows: T[], dir: DateSortDir, getDate: (r: T) => string | null | undefined, getTie?: (r: T) => string | null | undefined): T[] {
  const k = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    const da = String(getDate(a) ?? ''), db = String(getDate(b) ?? '');
    if (da !== db) return da < db ? -k : k;
    const ta = String(getTie?.(a) ?? ''), tb = String(getTie?.(b) ?? '');
    if (ta !== tb) return ta < tb ? -k : k;
    return 0;
  });
}
