import { useCallback, useEffect, useState } from 'react';
import { getEgyptRules, type EgyptRules } from '../lib/api/egyptPayrollApi';

/** قواعد رواتب مصر للفرع الحالي؛ null لبقية الفروع ولمن لا يملك عرض الرواتب. */
export function useEgyptRules() {
  const [rules, setRules] = useState<EgyptRules | null>(null);
  const reload = useCallback(async () => {
    try { const r = await getEgyptRules(); setRules(r.data?.egypt ? r.data : null); } catch { setRules(null); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  return { rules, reload };
}
