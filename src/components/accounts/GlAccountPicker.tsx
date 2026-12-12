import { useEffect, useMemo, useRef, useState } from 'react';
import { fetchUsableAccounts, type UsableAccount } from '../../lib/api/accountsApi';
import { SearchPicker, type PickerItem } from './SearchPicker';

const TYPE_AR: Record<string, string> = { ASSET: 'أصول', LIABILITY: 'خصوم', EQUITY: 'حقوق ملكية', REVENUE: 'إيرادات', EXPENSE: 'مصروفات' };

/**
 * اختيار حساب محاسبي بحقل بحث تفاعلي موحّد. يعرض كود الحساب واسمه ومساره في الشجرة وطبيعته.
 * لا تظهر إلا الحسابات التي أتاحها الخادم للسندات (قابلة للترحيل + فعّالة + غير رقابية + مفعَّلة للسندات).
 */
export function GlAccountPicker({ value, onChange, className = '' }: { value: string; onChange: (id: string, acc: UsableAccount | null) => void; className?: string }) {
  const [list, setList] = useState<UsableAccount[]>([]);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { fetchUsableAccounts().then(setList).catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر جلب الحسابات')); }, []);
  const synced = useRef(false);
  // قيمة مبدئية (مثل فتح السند من شاشة العهدة): نُبلغ الصفحة ببيانات الحساب بعد تحميل القائمة.
  useEffect(() => { if (!synced.current && value && list.length) { synced.current = true; const a = list.find((x) => x.id === value); if (a) onChange(value, a); } }, [list, value, onChange]);
  const items = useMemo<PickerItem[]>(() => list.map((a) => ({ id: a.id, title: `${a.code} — ${a.name}`, subtitle: a.path, badge: TYPE_AR[a.type] ?? a.type })), [list]);
  return (
    <div className={`space-y-1 ${className}`} data-testid="gl-account-picker">
      <SearchPicker items={items} value={value} placeholder="ابحث برقم الحساب أو اسمه أو مساره" testId="gl-account-select"
        onChange={(id) => onChange(id, list.find((a) => a.id === id) ?? null)} emptyText="لا حساب مطابق — الحسابات التجميعية والموقوفة والرقابية غير متاحة هنا" />
      {err && <p className="text-xs text-rose-600">{err}</p>}
      {!err && list.length === 0 && <p className="text-xs text-amber-700">لا توجد حسابات مفعَّلة للسندات المباشرة. فعّلها من «شجرة الحسابات».</p>}
    </div>
  );
}
