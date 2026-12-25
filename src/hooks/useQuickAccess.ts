import { useCallback, useEffect, useMemo, useState } from 'react';
import { usePermissions } from './usePermissions';
import { getQuickAccess, resetQuickAccess, saveQuickAccess } from '../lib/api/quickAccessApi';
import { defaultItems, itemsFromLegacyIds, type QuickItem } from '../lib/quickAccessCatalog';

const LEGACY_KEY = 'erp_quick_links';
const LEGACY_DONE = 'erp_quick_links_migrated';

/**
 * الوصول السريع الشخصي من قاعدة البيانات (يظهر من أي جهاز).
 * - لم يخصّص بعد: يُعرض الافتراضي دون حفظ.
 * - لديه قائمة قديمة في هذا المتصفح (erp_quick_links): تُرحَّل مرة واحدة إلى حسابه ثم تُعلَّم مرحَّلة.
 */
const normalizeQuickItem = (item: QuickItem): QuickItem => {
  const clean = item.path.split('?')[0].split('#')[0];
  if (clean === '/inventory/create' && !item.path.includes('intakeOperationId=') && !item.path.includes('externalJobId=') && !item.path.includes('productionBatchId=')) {
    return { ...item, path: '/purchases/intake-operations/new' };
  }
  return item;
};

export function useQuickAccess() {
  const { user } = usePermissions();
  /** ما حفظه المستخدم فعلاً؛ الافتراضي يُحسب لاحقاً بحسب صلاحياته ولا يُحفظ. */
  const [savedItems, setItems] = useState<QuickItem[]>([]);
  const [initialized, setInitialized] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const s = await getQuickAccess();
      if (s.initialized) { setItems(s.items.map(normalizeQuickItem)); setInitialized(true); setError(null); return; }
      let legacy: QuickItem[] = [];
      try {
        const raw = localStorage.getItem(LEGACY_KEY);
        if (raw && !localStorage.getItem(LEGACY_DONE)) legacy = itemsFromLegacyIds(JSON.parse(raw)).map(normalizeQuickItem);
      } catch { legacy = []; }
      if (legacy.length) {
        await saveQuickAccess(legacy, 'LOCAL_MIGRATION');
        try { localStorage.setItem(LEGACY_DONE, '1'); } catch { /* لا شيء */ }
        const again = await getQuickAccess();
        setItems(again.items.map(normalizeQuickItem)); setInitialized(true);
      } else { setItems([]); setInitialized(false); }
      setError(null);
    } catch (e) {
      setItems([]); setError(e instanceof Error ? e.message : 'تعذّر تحميل الوصول السريع');
    } finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const items = useMemo(() => (initialized ? savedItems : defaultItems(user)).map(normalizeQuickItem), [initialized, savedItems, user]);

  const save = useCallback(async (next: QuickItem[]) => { await saveQuickAccess(next); await load(); }, [load]);
  const reset = useCallback(async () => { await resetQuickAccess(); await load(); }, [load]);
  /** يضيف شاشة (أو شاشة بفلاتر) في آخر القائمة إن لم تكن موجودة. */
  const add = useCallback(async (item: QuickItem) => {
    const base = items;
    if (base.some((i) => i.path === item.path)) return false;
    await save([...base, item]);
    return true;
  }, [items, initialized, save]);
  return { items, initialized, loading, error, save, reset, add, reload: load };
}
