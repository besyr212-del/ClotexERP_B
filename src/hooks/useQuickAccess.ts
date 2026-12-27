import { useCallback, useEffect, useMemo, useState } from 'react';
import { usePermissions } from './usePermissions';
import { getQuickAccess, resetQuickAccess, saveQuickAccess } from '../lib/api/quickAccessApi';
import { defaultItems, filterActiveQuickItems, itemsFromLegacyIds, pathOnly, type QuickItem } from '../lib/quickAccessCatalog';

const LEGACY_KEY = 'erp_quick_links';
const LEGACY_DONE = 'erp_quick_links_migrated';
export const QUICK_ACCESS_CHANGED_EVENT = 'clotex:quick-access-changed';

const emitQuickAccessChanged = () => {
  try {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent(QUICK_ACCESS_CHANGED_EVENT));
    }
  } catch {
    // لا نكسر الواجهة إذا تعذّر إرسال الحدث
  }
};

const fallbackStorageKey = (companyId?: string | null, userId?: string | null): string => {
  const c = String(companyId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  const u = String(userId || 'guest').replace(/[^a-zA-Z0-9_-]/g, '_');
  return `clotex:quick-pins:v1:${c}:${u}`;
};

const readFallbackPins = (key: string): QuickItem[] | null => {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as QuickItem[]) : null;
  } catch {
    return null;
  }
};

const writeFallbackPins = (key: string, next: QuickItem[] | null) => {
  try {
    if (next === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(next));
  } catch {
    // السقوط الآمن عند حظر التخزين المحلي
  }
};

/**
 * الوصول السريع الشخصي من قاعدة البيانات (يظهر من أي جهاز) مع مزامنة فورية بين
 * الشريط العلوي والقوائم ولوحة التحكم عبر حدث clotex:quick-access-changed.
 */
const normalizeQuickItem = (item: QuickItem): QuickItem => {
  const clean = item.path.split('?')[0].split('#')[0];
  if (
    clean === '/inventory/create' &&
    !item.path.includes('intakeOperationId=') &&
    !item.path.includes('externalJobId=') &&
    !item.path.includes('productionBatchId=')
  ) {
    return { ...item, path: '/purchases/intake-operations/new' };
  }
  return item;
};

const normalizeQuickList = (list: readonly QuickItem[]): QuickItem[] =>
  filterActiveQuickItems(list.map(normalizeQuickItem));

export function useQuickAccess() {
  const { user } = usePermissions();
  const localKey = useMemo(
    () => fallbackStorageKey(user?.companyId, user?.id),
    [user?.companyId, user?.id]
  );

  /** ما حفظه المستخدم فعلاً؛ الافتراضي يُحسب لاحقاً بحسب صلاحياته ولا يُحفظ. */
  const [savedItems, setItems] = useState<QuickItem[]>([]);
  const [initialized, setInitialized] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const s = await getQuickAccess();
      if (s.initialized) {
        const normalized = normalizeQuickList(s.items);
        setItems(normalized);
        setInitialized(true);
        writeFallbackPins(localKey, normalized);
        setError(null);
        return;
      }
      let legacy: QuickItem[] = [];
      try {
        const raw = localStorage.getItem(LEGACY_KEY);
        if (raw && !localStorage.getItem(LEGACY_DONE)) {
          legacy = normalizeQuickList(itemsFromLegacyIds(JSON.parse(raw)));
        }
      } catch {
        legacy = [];
      }
      if (legacy.length) {
        await saveQuickAccess(legacy, 'LOCAL_MIGRATION');
        try { localStorage.setItem(LEGACY_DONE, '1'); } catch { /* لا شيء */ }
        const again = await getQuickAccess();
        const normalized = normalizeQuickList(again.items);
        setItems(normalized);
        setInitialized(true);
        writeFallbackPins(localKey, normalized);
      } else {
        setItems([]);
        setInitialized(false);
        writeFallbackPins(localKey, null);
      }
      setError(null);
    } catch (e) {
      const cached = readFallbackPins(localKey);
      if (cached) {
        setItems(normalizeQuickList(cached));
        setInitialized(true);
        setError(null);
      } else {
        setItems([]);
        setError(e instanceof Error ? e.message : 'تعذّر تحميل الوصول السريع');
      }
    } finally {
      setLoading(false);
    }
  }, [localKey]);

  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onChanged = () => { void load(); };
    window.addEventListener(QUICK_ACCESS_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(QUICK_ACCESS_CHANGED_EVENT, onChanged);
  }, [load]);

  const items = useMemo(
    () => normalizeQuickList(initialized ? savedItems : defaultItems(user)),
    [initialized, savedItems, user]
  );

  /** هل توجد حالة تثبيت صريحة حفظها المستخدم فعلاً؟ إن لم يخصّص بعد (!initialized) نعرض أول 6 افتراضياً فقط. */
  const hasExplicitPinState = useMemo(
    () => initialized && items.some((i) => typeof i.pinned === 'boolean'),
    [initialized, items]
  );

  /** العناصر المثبتة فعلياً في الشريط العلوي — عند إلغاء تثبيت الكل يبقى الشريط فارغاً ولا يُعيد التثبيت تلقائياً. */
  const barItems = useMemo(() => {
    if (hasExplicitPinState) return items.filter((i) => i.pinned === true);
    return items.slice(0, 6);
  }, [items, hasExplicitPinState]);

  const save = useCallback(async (next: QuickItem[]) => {
    const normalized = normalizeQuickList(next);
    setItems(normalized);
    setInitialized(true);
    writeFallbackPins(localKey, normalized);
    try {
      await saveQuickAccess(normalized);
    } catch {
      // نبقي النسخة المحلية المعزولة للمستخدم عند تعذّر الاتصال المؤقت
    }
    emitQuickAccessChanged();
  }, [localKey]);

  const reset = useCallback(async () => {
    writeFallbackPins(localKey, null);
    try {
      await resetQuickAccess();
    } catch {
      // نستمر بإعادة الضبط المحلي الآمن
    }
    setItems([]);
    setInitialized(false);
    emitQuickAccessChanged();
  }, [localKey]);

  const isPinned = useCallback(
    (targetPath: string) => {
      const clean = pathOnly(targetPath);
      return items.some((i) => i.path === targetPath || pathOnly(i.path) === clean);
    },
    [items]
  );

  const isBarPinned = useCallback(
    (targetPath: string) => {
      const clean = pathOnly(targetPath);
      return barItems.some((i) => i.path === targetPath || pathOnly(i.path) === clean);
    },
    [barItems]
  );

  /** يضيف شاشة (أو شاشة بفلاتر) في آخر القائمة إن لم تكن موجودة. */
  const add = useCallback(async (item: QuickItem) => {
    const base = items;
    if (base.some((i) => i.path === item.path)) return false;
    await save([...base, item]);
    return true;
  }, [items, save]);

  /** تبديل تثبيت شاشة في شريط الوصول السريع العلوي (من القوائم المنسدلة أو الجانبية أو البحث). */
  const toggleBarPin = useCallback(async (item: Omit<QuickItem, 'pinned'>) => {
    const clean = pathOnly(item.path);
    const working = hasExplicitPinState
      ? items
      : items.map((entry, idx) => ({ ...entry, pinned: idx < 6 }));
    const existingIdx = working.findIndex((i) => i.path === item.path || pathOnly(i.path) === clean);
    if (existingIdx >= 0) {
      const existing = working[existingIdx];
      const next = working.map((entry, idx) =>
        idx === existingIdx ? { ...entry, pinned: !existing.pinned } : entry
      );
      await save(next);
      return !existing.pinned;
    }
    await save([...working, { ...item, pinned: true }]);
    return true;
  }, [items, hasExplicitPinState, save]);

  /** إلغاء تثبيت عنصر من الشريط العلوي بنقرة واحدة مع إبقائه متاحاً إن كان ضمن القائمة. */
  const unpinFromBar = useCallback(async (targetPath: string) => {
    const clean = pathOnly(targetPath);
    const working = hasExplicitPinState
      ? items
      : items.map((entry, idx) => ({ ...entry, pinned: idx < 6 }));
    const next = working
      .map((entry) =>
        entry.path === targetPath || pathOnly(entry.path) === clean
          ? { ...entry, pinned: false }
          : entry
      );
    await save(next);
  }, [items, hasExplicitPinState, save]);

  return {
    items,
    barItems,
    initialized,
    loading,
    error,
    save,
    reset,
    add,
    reload: load,
    isPinned,
    isBarPinned,
    toggleBarPin,
    unpinFromBar,
  };
}
