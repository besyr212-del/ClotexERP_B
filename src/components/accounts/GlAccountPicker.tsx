import { useEffect, useMemo, useState } from 'react';
import { fetchUsableAccounts, type UsableAccount } from '../../lib/api/accountsApi';

/** اختيار حساب محاسبي مسموح استخدامه مباشرة بالسندات (يظهر فقط ما أتاحه الخادم: قابل للترحيل/فعّال/غير رقابي). */
export function GlAccountPicker({ value, onChange, className = '' }: { value: string; onChange: (id: string, acc: UsableAccount | null) => void; className?: string }) {
  const [list, setList] = useState<UsableAccount[]>([]);
  const [q, setQ] = useState('');
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { fetchUsableAccounts().then(setList).catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر جلب الحسابات')); }, []);
  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return (s ? list.filter((a) => `${a.code} ${a.name} ${a.path}`.toLowerCase().includes(s)) : list).slice(0, 200);
  }, [list, q]);
  return (
    <div className={`space-y-2 ${className}`} data-testid="gl-account-picker">
      <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="ابحث برقم الحساب أو اسمه" className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-lg" />
      <select value={value} onChange={(e) => onChange(e.target.value, list.find((a) => a.id === e.target.value) ?? null)} className="w-full p-2.5 bg-slate-50 border border-slate-200 rounded-lg" data-testid="gl-account-select">
        <option value="">اختر الحساب المحاسبي</option>
        {shown.map((a) => <option key={a.id} value={a.id}>{a.code} — {a.name} ({a.path})</option>)}
      </select>
      {err && <p className="text-xs text-rose-600">{err}</p>}
      {!err && list.length === 0 && <p className="text-xs text-amber-700">لا توجد حسابات مفعَّلة للسندات المباشرة. فعّلها من «شجرة الحسابات».</p>}
    </div>
  );
}
