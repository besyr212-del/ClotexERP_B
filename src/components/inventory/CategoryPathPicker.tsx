import { useEffect, useMemo, useState } from 'react';
import { getCategoryTree, type ApiCategory } from '../../lib/api/fabricCategoriesApi';

export type CategoryPath = { material: string; dsan: string; colorName: string; colorCode: string };
export const emptyCategoryPath: CategoryPath = { material: '', dsan: '', colorName: '', colorCode: '' };

const cls = 'w-full p-2.5 bg-white border border-slate-300 rounded-lg text-sm';

/**
 * اختيار الخامة ← الدسان ← اللون ← الكود التجاري من شجرة التصنيفات بمرحلة محددة (خام/جاهز):
 * لا تظهر إلا تصنيفات المرحلة المطلوبة، واللون والكود اختياريان.
 */
export function CategoryPathPicker({ stage, value, onChange }: { stage: 'RAW' | 'FINISHED'; value: CategoryPath; onChange: (v: CategoryPath) => void }) {
  const [tree, setTree] = useState<ApiCategory[]>([]);
  useEffect(() => {
    let active = true;
    getCategoryTree(stage).then((t) => { if (active) setTree(t); }).catch(() => { if (active) setTree([]); });
    return () => { active = false; };
  }, [stage]);
  const act = (list: ApiCategory[] | undefined) => (list ?? []).filter((c) => c.is_active !== false);
  const l1 = useMemo(() => act(tree).find((c) => c.name === value.material), [tree, value.material]);
  const l2 = useMemo(() => act(l1?.children).find((c) => c.name === value.dsan), [l1, value.dsan]);
  const l3 = useMemo(() => act(l2?.children).find((c) => c.name === value.colorName), [l2, value.colorName]);
  return (
    <div className="grid sm:grid-cols-2 md:grid-cols-4 gap-3">
      <div className="space-y-1">
        <label className="text-sm font-bold text-slate-700">اسم الخامة</label>
        <select aria-label="اسم الخامة الناتجة" className={cls} value={value.material} onChange={(e) => onChange({ ...emptyCategoryPath, material: e.target.value })}>
          <option value="">— نفس خامة الإرسال —</option>
          {act(tree).map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}
        </select>
      </div>
      <div className="space-y-1">
        <label className="text-sm font-bold text-slate-700">كود الخامة (الدسان)</label>
        <select aria-label="الدسان الناتج" className={cls} disabled={!l1} value={value.dsan} onChange={(e) => onChange({ ...value, dsan: e.target.value, colorName: '', colorCode: '' })}>
          <option value="">اختر الدسان</option>
          {act(l1?.children).map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}
        </select>
      </div>
      <div className="space-y-1">
        <label className="text-sm font-bold text-slate-700">اللون (اختياري)</label>
        <select aria-label="اللون الناتج" className={cls} disabled={!l2} value={value.colorName} onChange={(e) => onChange({ ...value, colorName: e.target.value, colorCode: '' })}>
          <option value="">بلا لون</option>
          {act(l2?.children).map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}
        </select>
      </div>
      <div className="space-y-1">
        <label className="text-sm font-bold text-slate-700">الكود التجاري (اختياري)</label>
        <select aria-label="الكود التجاري الناتج" className={cls} disabled={!l3} value={value.colorCode} onChange={(e) => onChange({ ...value, colorCode: e.target.value })}>
          <option value="">بلا كود</option>
          {act(l3?.children).map((c) => <option key={c.id} value={c.name}>{c.name}</option>)}
        </select>
      </div>
    </div>
  );
}
