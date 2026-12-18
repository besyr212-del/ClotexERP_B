import { useCallback, useEffect, useState } from 'react';
import { getDashboardLayout, resetDashboardLayout, saveDashboardLayout } from '../lib/api/dashboardLayoutApi';
import { resolveLayout, type WidgetPref } from '../lib/dashboardWidgets';

/** تخطيط لوحة التحكم الشخصي من الحساب (من أي جهاز). عند الفشل يُعرض الافتراضي. */
export function useDashboardLayout() {
  const [widgets, setWidgets] = useState<WidgetPref[]>(() => resolveLayout(null));
  const load = useCallback(async () => {
    try { const r = await getDashboardLayout(); setWidgets(resolveLayout(r.customized ? r.widgets : null, r.customized)); } catch { setWidgets(resolveLayout(null)); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const save = useCallback(async (w: WidgetPref[]) => { await saveDashboardLayout(w); await load(); }, [load]);
  const reset = useCallback(async () => { await resetDashboardLayout(); await load(); }, [load]);
  return { widgets, save, reset };
}
