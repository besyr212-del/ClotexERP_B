import React, { useEffect, useState } from 'react';
import { Globe2, Loader2 } from 'lucide-react';
import { confirmLeaveAll } from '../../lib/smartBack';
import { setUnloadApproved } from '../../lib/workspace/dirtyTabs';
import { wholeWindow } from '../../lib/workspace/sideHalf';
import { fetchMe, switchCompanyApi } from '../../lib/api/authApi';
import { listCompanies, type ApiCompany } from '../../lib/api/companiesApi';
import { applyCompanyDefaultLanguage } from '../../i18n/applyCompanyLanguage';

/**
 * يظهر فقط لمدير المنصة (isPlatformAdmin) — يسمح له بمشاهدة/العمل ضمن أي
 * حساب من القائمة عبر إصدار توكن جديد بنفس هويته لكن بحساب مختلف.
 * غير مرئي إطلاقاً لأي مستخدم عادي (لا يستدعي حتى /api/companies بالنسبة له).
 */
export function CompanySwitcher() {
  const [isPlatformAdmin, setIsPlatformAdmin] = useState(false);
  const [companies, setCompanies] = useState<ApiCompany[]>([]);
  const [currentCompanyId, setCurrentCompanyId] = useState('');
  const [switching, setSwitching] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void fetchMe()
      .then((me) => {
        if (cancelled) return;
        setIsPlatformAdmin(me.isPlatformAdmin);
        setCurrentCompanyId(me.companyId);
        if (me.isPlatformAdmin) {
          void listCompanies()
            .then((rows) => { if (!cancelled) setCompanies(rows); })
            .catch(() => { if (!cancelled) setCompanies([]); });
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  if (!isPlatformAdmin) return null;

  const handleChange = async (companyId: string) => {
    if (!companyId || companyId === currentCompanyId) return;
    if (!confirmLeaveAll()) return;
    setSwitching(true);
    setUnloadApproved(true);
    try {
      const user = await switchCompanyApi(companyId);
      await applyCompanyDefaultLanguage(user.companyDefaultLanguage);
      wholeWindow().location.reload();
    } catch {
      setUnloadApproved(false);
      setSwitching(false);
    }
  };

  return (
    <div className="flex w-full items-center gap-1.5 rounded-[9px] border border-[#E5E3EB] bg-[#F8F8FA] px-2.5 py-1.5">
      <Globe2 className="h-4 w-4 shrink-0 text-[#54349A]" />
      {switching ? (
        <Loader2 className="h-4 w-4 animate-spin text-[#68657A]" />
      ) : (
        <select
          value={currentCompanyId}
          onChange={(e) => void handleChange(e.target.value)}
          className="w-full bg-transparent text-xs font-semibold text-[#242333] outline-none"
        >
          {companies.map((c) => (
            <option key={c.id} value={c.id}>{c.name}</option>
          ))}
        </select>
      )}
    </div>
  );
}
