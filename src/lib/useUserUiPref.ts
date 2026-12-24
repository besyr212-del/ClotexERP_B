import { useCallback, useEffect, useState } from 'react';

/**
 * قراءة وحفظ تفضيلات الواجهة لكل مستخدم محلياً بشكل آمن (بدون تداخل بين المستخدمين أو أخطاء التخزين).
 */
export function useUserUiPref<T>(
  userId: string | null | undefined,
  prefKey: string,
  defaultValue: T,
): [T, (next: T | ((prev: T) => T)) => void] {
  const storageKey = userId ? `clotex.uiPref.v1:${userId}:${prefKey}` : `clotex.uiPref.v1:anon:${prefKey}`;

  const readStored = useCallback((): T => {
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (raw === null) return defaultValue;
      return JSON.parse(raw) as T;
    } catch {
      return defaultValue;
    }
  }, [storageKey, defaultValue]);

  const [value, setValue] = useState<T>(readStored);

  useEffect(() => {
    setValue(readStored());
  }, [readStored]);

  const update = useCallback(
    (next: T | ((prev: T) => T)) => {
      setValue((prev) => {
        const resolved = typeof next === 'function' ? (next as (p: T) => T)(prev) : next;
        try {
          window.localStorage.setItem(storageKey, JSON.stringify(resolved));
        } catch {
          /* تجاهل امتلاء التخزين المحلي */
        }
        return resolved;
      });
    },
    [storageKey],
  );

  return [value, update];
}
