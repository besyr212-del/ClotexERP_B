import { useCallback, useEffect, useRef, useState } from 'react';
import { listPartnerAccounts, type PartnerAccount } from './api/partnerAccountsApi';
import { mergePickList } from './mergePickList';
import { useWorkspaceTabActive } from './workspace/tabContext';

export async function refreshPartnerPickListRows(
  previous: PartnerAccount[],
  selectedId: string,
  loader: () => Promise<PartnerAccount[]> = async () => (await listPartnerAccounts({ active: 'true' })).data,
): Promise<PartnerAccount[]> {
  try {
    const fresh = await loader();
    return mergePickList(previous, fresh, selectedId ? [selectedId] : []).rows;
  } catch {
    return previous;
  }
}

/**
 * C-093: يجلب حسابات الشركاء النشطة ويعيد جلبها عند العودة إلى التبويب (تبديل تبويب العمل أو تبويب المتصفح أو التركيز)
 * دون مسح أي حقل كتبه المستخدم أو تغيير الشريك المختار.
 */
export function usePartnerPickList(selectedPartnerId: string): [PartnerAccount[], (rows: PartnerAccount[]) => void] {
  const [partnerAccounts, setPartnerAccounts] = useState<PartnerAccount[]>([]);
  const selectedRef = useRef(selectedPartnerId);
  selectedRef.current = selectedPartnerId;
  const lastFetchAtRef = useRef(0);
  const active = useWorkspaceTabActive();
  const wasActiveRef = useRef(active);

  const reload = useCallback((force = false) => {
    const now = Date.now();
    if (!force && now - lastFetchAtRef.current < 1000) return;
    lastFetchAtRef.current = now;
    void listPartnerAccounts({ active: 'true' })
      .then((r) => {
        setPartnerAccounts((prev) =>
          mergePickList(prev, r.data, selectedRef.current ? [selectedRef.current] : []).rows,
        );
      })
      .catch(() => {
        // قد لا يملك المستخدم صلاحية الشركاء: تبقى القائمة كما هي بلا إزعاج
      });
  }, []);

  useEffect(() => {
    reload(true);
  }, [reload]);

  useEffect(() => {
    if (active && !wasActiveRef.current) {
      reload(false);
    }
    wasActiveRef.current = active;
  }, [active, reload]);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof document === 'undefined') return undefined;
    const onVisible = () => {
      if (!document.hidden && wasActiveRef.current) reload(false);
    };
    const onFocus = () => {
      if (wasActiveRef.current) reload(false);
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onFocus);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocus);
    };
  }, [reload]);

  return [partnerAccounts, setPartnerAccounts];
}
