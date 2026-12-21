import { useEffect, useMemo, useState } from 'react';
import { getCategoryTree, type ApiCategory } from '../../lib/api/fabricCategoriesApi';
import { resolveFabricClassification } from '../../lib/api/fabricClassificationApi';
import { getCategoryCode, getCategoryLabel } from '../../lib/fabricCategoryValues';

/** توب جديد جُهّز للإضافة لإرسالية قائمة: التصنيف محلول من الشجرة (خامة + دسان + لون + كود) بنفس خدمة شاشة الاستلام. */
export interface SlipNewRoll {
  key: string; itemId: string; colorId: string | null; variantId: string | null;
  material: string; dsan: string; colorName: string; colorCode: string;
  basis: 'LENGTH' | 'WEIGHT'; qty: number; widthCm: number | null; gsm: number | null; lotNo: string; notes: string;
}

const cls = 'w-full rounded-lg border border-slate-300 bg-white p-2 text-sm';
let seq = 0;
const act = (list: ApiCategory[] | undefined) => (list ?? []).filter((c) => c.is_active !== false);

/**
 * إدخال أتواب جديدة أثناء تعديل إرسالية — نفس تجربة الاستلام الأول: اختيار الخامة ← كود الخامة (الدسان) ← اللون ← كود اللون من شجرة التصنيفات
 * (مع بحث)، ثم بيانات التوب، ثم «إضافة إلى القائمة»؛ تُعرض الأتواب المضافة بكل بياناتها وإجمالياتها وتُعدَّل/تُزال قبل الحفظ.
 * التصنيف يُحلّ عبر /fabric-classification/resolve نفسها (حارس نوع القماش وحمايات التعارض). الباركود يُولَّد تلقائياً عند الحفظ.
 */
export function SlipAddRollsEntry({ stage: initialStage, warehouseId, rolls, onChange }: { stage: 'RAW' | 'FINISHED'; warehouseId: string | null; rolls: SlipNewRoll[]; onChange: (r: SlipNewRoll[]) => void }) {
  const [stage, setStage] = useState<'RAW' | 'FINISHED'>(initialStage);
  const [tree, setTree] = useState<ApiCategory[]>([]);
  const [treeErr, setTreeErr] = useState('');
  const [search, setSearch] = useState('');
  const [l1, setL1] = useState(''); const [l2, setL2] = useState(''); const [l3, setL3] = useState(''); const [l4, setL4] = useState('');
  const [basis, setBasis] = useState<'LENGTH' | 'WEIGHT'>('LENGTH');
  const [qty, setQty] = useState(''); const [w, setW] = useState(''); const [g, setG] = useState(''); const [lot, setLot] = useState(''); const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false); const [err, setErr] = useState('');

  useEffect(() => {
    let live = true; setTreeErr('');
    getCategoryTree(stage).then((t) => { if (live) setTree(t); }).catch((e) => { if (live) { setTree([]); setTreeErr(e instanceof Error ? e.message : 'تعذّر تحميل شجرة التصنيفات'); } });
    return () => { live = false; };
  }, [stage]);

  const c1 = useMemo(() => act(tree).find((c) => c.id === l1) ?? null, [tree, l1]);
  const c2 = useMemo(() => act(c1?.children).find((c) => c.id === l2) ?? null, [c1, l2]);
  const c3 = useMemo(() => act(c2?.children).find((c) => c.id === l3) ?? null, [c2, l3]);
  const c4 = useMemo(() => act(c3?.children).find((c) => c.id === l4) ?? null, [c3, l4]);
  const l1Options = useMemo(() => {
    const q = search.trim().toLowerCase();
    return act(tree).filter((c) => !q || `${c.name} ${c.code}`.toLowerCase().includes(q) || act(c.children).some((d) => `${d.code} ${d.name}`.toLowerCase().includes(q)));
  }, [tree, search]);

  const reset = () => { setQty(''); setNotes(''); setErr(''); };
  const add = async () => {
    setErr('');
    if (!c1 || !c2) { setErr('اختر الخامة وكود الخامة (الدسان) من الشجرة'); return; }
    const q = Number(qty);
    if (!(q > 0)) { setErr(basis === 'WEIGHT' ? 'أدخل الوزن (كغ)' : 'أدخل الطول (م)'); return; }
    setBusy(true);
    try {
      const r = await resolveFabricClassification({
        level1CategoryId: c1.id, level2CategoryId: c2.id, ...(c3 ? { level3CategoryId: c3.id } : {}), ...(c4 ? { level4CategoryId: c4.id } : {}),
        widthCm: w ? Number(w) : null, gsm: g ? Number(g) : null, fabricStage: stage, warehouseId: warehouseId || null,
      });
      onChange([...rolls, {
        key: `n${++seq}`, itemId: r.itemId, colorId: r.colorId, variantId: r.variantId,
        material: getCategoryLabel(c1), dsan: getCategoryCode(c2), colorName: c3 ? getCategoryLabel(c3) : '', colorCode: c4 ? getCategoryCode(c4) : '',
        basis, qty: q, widthCm: w ? Number(w) : null, gsm: g ? Number(g) : null, lotNo: lot.trim(), notes: notes.trim(),
      }]);
      reset(); // يبقى التصنيف والعرض/GSM/اللوط لتسريع إدخال أتواب متشابهة (كما بالاستلام الأول)
    } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر تحديد التصنيف'); } finally { setBusy(false); }
  };
  const edit = (r: SlipNewRoll) => {
    // تعديل: يُعاد التوب إلى نموذج الإدخال ويُزال من القائمة ليُضاف بعد التعديل
    const m = act(tree).find((c) => getCategoryLabel(c) === r.material && act(c.children).some((d) => getCategoryCode(d) === r.dsan));
    const d = act(m?.children).find((x) => getCategoryCode(x) === r.dsan);
    const col = act(d?.children).find((x) => getCategoryLabel(x) === r.colorName);
    const cod = act(col?.children).find((x) => getCategoryCode(x) === r.colorCode);
    setL1(m?.id ?? ''); setL2(d?.id ?? ''); setL3(col?.id ?? ''); setL4(cod?.id ?? '');
    setBasis(r.basis); setQty(String(r.qty)); setW(r.widthCm ? String(r.widthCm) : ''); setG(r.gsm ? String(r.gsm) : ''); setLot(r.lotNo); setNotes(r.notes);
    onChange(rolls.filter((x) => x.key !== r.key));
  };
  const totM = rolls.filter((r) => r.basis === 'LENGTH').reduce((s, r) => s + r.qty, 0);
  const totK = rolls.filter((r) => r.basis === 'WEIGHT').reduce((s, r) => s + r.qty, 0);
  const n = (v: number) => v.toLocaleString('en', { maximumFractionDigits: 2 });

  return (
    <div className="space-y-2" data-testid="slip-add-rolls">
      {treeErr && <p className="rounded bg-rose-50 p-2 text-xs font-bold text-rose-700">{treeErr}</p>}
      <div className="grid gap-2 md:grid-cols-5">
        <label className="space-y-1 text-xs font-bold text-slate-700">نوع القماش
          <select aria-label="نوع القماش" className={cls} value={stage} onChange={(e) => { setStage(e.target.value as 'RAW' | 'FINISHED'); setL1(''); setL2(''); setL3(''); setL4(''); }}>
            <option value="FINISHED">جاهز</option><option value="RAW">خام</option>
          </select>
        </label>
        <label className="space-y-1 text-xs font-bold text-slate-700 md:col-span-4">بحث في الشجرة (اسم الخامة أو الدسان)
          <input aria-label="بحث في الشجرة" className={cls} value={search} onChange={(e) => setSearch(e.target.value)} placeholder="اكتب جزءاً من اسم الخامة أو كود الدسان" />
        </label>
      </div>
      <div className="grid gap-2 sm:grid-cols-2 md:grid-cols-4">
        <label className="space-y-1 text-xs font-bold text-slate-700">اسم الخامة
          <select aria-label="اسم الخامة" className={cls} value={l1} onChange={(e) => { setL1(e.target.value); setL2(''); setL3(''); setL4(''); }}>
            <option value="">— اختر الخامة —</option>{l1Options.map((c) => <option key={c.id} value={c.id}>{getCategoryLabel(c)}</option>)}
          </select>
        </label>
        <label className="space-y-1 text-xs font-bold text-slate-700">كود الخامة (الدسان)
          <select aria-label="كود الخامة (الدسان)" className={cls} disabled={!c1} value={l2} onChange={(e) => { setL2(e.target.value); setL3(''); setL4(''); }}>
            <option value="">— اختر الدسان —</option>{act(c1?.children).map((c) => <option key={c.id} value={c.id}>{getCategoryCode(c)}</option>)}
          </select>
        </label>
        <label className="space-y-1 text-xs font-bold text-slate-700">اسم اللون
          <select aria-label="اسم اللون" className={cls} disabled={!c2} value={l3} onChange={(e) => { setL3(e.target.value); setL4(''); }}>
            <option value="">بلا لون</option>{act(c2?.children).map((c) => <option key={c.id} value={c.id}>{getCategoryLabel(c)}</option>)}
          </select>
        </label>
        <label className="space-y-1 text-xs font-bold text-slate-700">كود اللون
          <select aria-label="كود اللون" className={cls} disabled={!c3} value={l4} onChange={(e) => setL4(e.target.value)}>
            <option value="">بلا كود</option>{act(c3?.children).map((c) => <option key={c.id} value={c.id}>{getCategoryCode(c)}</option>)}
          </select>
        </label>
      </div>
      <div className="grid gap-2 sm:grid-cols-3 md:grid-cols-6">
        <label className="space-y-1 text-xs font-bold text-slate-700">وحدة الإدخال
          <select aria-label="وحدة الإدخال" className={cls} value={basis} onChange={(e) => setBasis(e.target.value as 'LENGTH' | 'WEIGHT')}><option value="LENGTH">طول (م)</option><option value="WEIGHT">وزن (كغ)</option></select>
        </label>
        <label className="space-y-1 text-xs font-bold text-slate-700">{basis === 'WEIGHT' ? 'الوزن (كغ)' : 'الطول (م)'}
          <input aria-label={basis === 'WEIGHT' ? 'الوزن' : 'الطول'} type="number" inputMode="decimal" min="0" step="0.01" className={cls} value={qty} onChange={(e) => setQty(e.target.value)} />
        </label>
        <label className="space-y-1 text-xs font-bold text-slate-700">العرض (سم)
          <input aria-label="العرض" type="number" inputMode="decimal" min="0" step="0.1" className={cls} value={w} onChange={(e) => setW(e.target.value)} />
        </label>
        <label className="space-y-1 text-xs font-bold text-slate-700">GSM
          <input aria-label="GSM" type="number" inputMode="decimal" min="0" className={cls} value={g} onChange={(e) => setG(e.target.value)} />
        </label>
        <label className="space-y-1 text-xs font-bold text-slate-700">اللوط
          <input aria-label="اللوط" className={cls} value={lot} onChange={(e) => setLot(e.target.value)} />
        </label>
        <label className="space-y-1 text-xs font-bold text-slate-700">ملاحظات / عيوب
          <input aria-label="ملاحظات" className={cls} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </label>
      </div>
      <p className="text-[11px] text-slate-500">الباركود يُولَّد تلقائياً (رقم جديد) عند الحفظ، ويمكن طباعة ستيكراته بعد الحفظ مباشرة.</p>
      {err && <p role="alert" className="rounded bg-rose-50 p-2 text-xs font-bold text-rose-700">{err}</p>}
      <button type="button" disabled={busy} onClick={() => void add()} className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-bold text-white disabled:opacity-40" data-testid="slip-add-to-list">{busy ? 'جارٍ التحقق…' : 'إضافة إلى القائمة'}</button>

      {rolls.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-slate-200" data-testid="slip-new-rolls">
          <table className="w-full text-xs">
            <thead className="bg-slate-50 text-slate-600"><tr className="text-right"><th className="p-1.5">#</th><th>الخامة</th><th>كود الخامة</th><th>اللون</th><th>كود اللون</th><th>الكمية</th><th>العرض</th><th>GSM</th><th>اللوط</th><th>ملاحظات</th><th /></tr></thead>
            <tbody>{rolls.map((r, i) => (
              <tr key={r.key} className="border-t">
                <td className="p-1.5">{i + 1}</td><td className="px-2 font-bold">{r.material}</td><td className="px-2 font-mono"><bdi>{r.dsan}</bdi></td><td className="px-2">{r.colorName || '—'}</td><td className="px-2 font-mono"><bdi>{r.colorCode || '—'}</bdi></td>
                <td className="px-2 whitespace-nowrap">{n(r.qty)} {r.basis === 'WEIGHT' ? 'كغ' : 'م'}</td><td>{r.widthCm ?? '—'}</td><td>{r.gsm ?? '—'}</td><td>{r.lotNo || '—'}</td><td className="max-w-[140px] truncate">{r.notes || '—'}</td>
                <td className="whitespace-nowrap"><button type="button" className="px-1 text-indigo-700" onClick={() => edit(r)}>تعديل</button><button type="button" className="px-1 text-rose-700" aria-label="إزالة التوب الجديد" onClick={() => onChange(rolls.filter((x) => x.key !== r.key))}>✕</button></td>
              </tr>))}
            </tbody>
          </table>
          <p className="border-t bg-slate-50 p-1.5 text-xs font-bold text-slate-700" data-testid="slip-new-totals">الإجمالي: {rolls.length} توب{totM ? ` — ${n(totM)} م` : ''}{totK ? ` — ${n(totK)} كغ` : ''}</p>
        </div>
      )}
    </div>
  );
}
