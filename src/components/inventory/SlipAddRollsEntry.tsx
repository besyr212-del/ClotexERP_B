import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, Pencil, Plus, X } from 'lucide-react';
import { entryFieldClass, entryLabelClass } from '../invoices/SalesEntryLayout';
import { MixedQty, Qty } from './Qty';
import { ICON_BUTTON, SECONDARY } from './screenUi';
import { getCategoryTree, type ApiCategory } from '../../lib/api/fabricCategoriesApi';
import { resolveFabricClassification } from '../../lib/api/fabricClassificationApi';
import { getCategoryCode, getCategoryLabel } from '../../lib/fabricCategoryValues';

/** توب جديد جُهّز للإضافة لإرسالية قائمة: التصنيف محلول من الشجرة (خامة + دسان + لون + كود) بنفس خدمة شاشة الاستلام. */
export interface SlipNewRoll {
  key: string; itemId: string; colorId: string | null; variantId: string | null;
  material: string; dsan: string; colorName: string; colorCode: string;
  basis: 'LENGTH' | 'WEIGHT'; qty: number; widthCm: number | null; gsm: number | null; lotNo: string; notes: string;
}

let seq = 0;
const act = (list: ApiCategory[] | undefined) => (list ?? []).filter((c) => c.is_active !== false);

/**
 * إدخال أتواب جديدة أثناء تعديل إرسالية — نفس تجربة الاستلام الأول: اختيار الخامة ← كود الخامة (الدسان) ← اللون ← كود اللون من شجرة التصنيفات
 * (مع بحث)، ثم بيانات التوب، ثم «إضافة إلى القائمة»؛ تُعرض الأتواب المضافة بكل بياناتها وإجمالياتها وتُعدَّل/تُزال قبل الحفظ.
 * التصنيف يُحلّ عبر /fabric-classification/resolve نفسها (حارس نوع القماش وحمايات التعارض). الباركود يُولَّد تلقائياً عند الحفظ.
 */
export function SlipAddRollsEntry({ stage: initialStage, warehouseId, rolls, onChange }: { stage: 'RAW' | 'FINISHED'; warehouseId: string | null; rolls: SlipNewRoll[]; onChange: (r: SlipNewRoll[]) => void }) {
  const { t } = useTranslation('intakeOperations');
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
    getCategoryTree(stage).then((next) => { if (live) setTree(next); }).catch((e) => { if (live) { setTree([]); setTreeErr(e instanceof Error ? e.message : t('slipEdit.treeFailed')); } });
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
    if (!c1 || !c2) { setErr(t('slipEdit.pickItem')); return; }
    const q = Number(qty);
    if (!(q > 0)) { setErr(t(basis === 'WEIGHT' ? 'slipEdit.enterWeight' : 'slipEdit.enterLength')); return; }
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
    } catch (e) { setErr(e instanceof Error ? e.message : t('slipEdit.classifyFailed')); } finally { setBusy(false); }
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
  const field = (label: string, control: ReactNode) => <label className="block min-w-0"><span className={entryLabelClass}>{label}</span>{control}</label>;
  const cls = entryFieldClass();

  return (
    <section className="space-y-3 rounded-xl border border-[#E5E3EB] p-3.5" data-testid="slip-add-rolls">
      <h4 className="font-bold text-[#242333]">{t('slipEdit.add')}</h4>
      {treeErr && <p role="alert" className="text-sm font-bold text-rose-700">{treeErr}</p>}
      <div className="grid grid-cols-2 gap-3">
        {field(t('slipEdit.stage'), (
          <select className={cls} value={stage} onChange={(e) => { setStage(e.target.value as 'RAW' | 'FINISHED'); setL1(''); setL2(''); setL3(''); setL4(''); }}>
            <option value="FINISHED">{t('slipEdit.finished')}</option><option value="RAW">{t('slipEdit.raw')}</option>
          </select>
        ))}
        {field(t('slipEdit.search'), <input data-testid="slip-new-search" className={cls} value={search} onChange={(e) => setSearch(e.target.value)} />)}
        {field(t('slipEdit.item'), (
          <select data-testid="slip-new-item" className={cls} value={l1} onChange={(e) => { setL1(e.target.value); setL2(''); setL3(''); setL4(''); }}>
            <option value="">{t('slipEdit.choose')}</option>{l1Options.map((c) => <option key={c.id} value={c.id}>{getCategoryLabel(c)}</option>)}
          </select>
        ))}
        {field(t('slipEdit.itemCode'), (
          <select data-testid="slip-new-code" className={cls} disabled={!c1} value={l2} onChange={(e) => { setL2(e.target.value); setL3(''); setL4(''); }}>
            <option value="">{t('slipEdit.choose')}</option>{act(c1?.children).map((c) => <option key={c.id} value={c.id}>{getCategoryCode(c)}</option>)}
          </select>
        ))}
        {field(t('slipEdit.color'), (
          <select data-testid="slip-new-color" className={cls} disabled={!c2} value={l3} onChange={(e) => { setL3(e.target.value); setL4(''); }}>
            <option value="">{t('slipEdit.noColor')}</option>{act(c2?.children).map((c) => <option key={c.id} value={c.id}>{getCategoryLabel(c)}</option>)}
          </select>
        ))}
        {field(t('slipEdit.colorCode'), (
          <select className={cls} disabled={!c3} value={l4} onChange={(e) => setL4(e.target.value)}>
            <option value="">{t('slipEdit.noCode')}</option>{act(c3?.children).map((c) => <option key={c.id} value={c.id}>{getCategoryCode(c)}</option>)}
          </select>
        ))}
        {field(t('slipEdit.unit'), (
          <select className={cls} value={basis} onChange={(e) => setBasis(e.target.value as 'LENGTH' | 'WEIGHT')}>
            <option value="LENGTH">{t('slipEdit.length')}</option><option value="WEIGHT">{t('slipEdit.weight')}</option>
          </select>
        ))}
        {field(t(basis === 'WEIGHT' ? 'slipEdit.weight' : 'slipEdit.length'), <input data-testid="slip-new-qty" type="number" inputMode="decimal" min="0" step="any" dir="ltr" className={`${cls} text-end`} value={qty} onChange={(e) => setQty(e.target.value)} />)}
        {field(t('slipEdit.width'), <input type="number" inputMode="decimal" min="0" step="any" dir="ltr" className={`${cls} text-end`} value={w} onChange={(e) => setW(e.target.value)} />)}
        {field('GSM', <input type="number" inputMode="decimal" min="0" step="any" dir="ltr" className={`${cls} text-end`} value={g} onChange={(e) => setG(e.target.value)} />)}
        {field(t('slipEdit.lot'), <input dir="ltr" className={cls} value={lot} onChange={(e) => setLot(e.target.value)} />)}
        {field(t('slipEdit.notes'), <input className={cls} value={notes} onChange={(e) => setNotes(e.target.value)} />)}
      </div>
      {err && <p role="alert" className="text-sm font-bold text-rose-700">{err}</p>}
      <button type="button" disabled={busy} onClick={() => void add()} className={`${SECONDARY} w-full`} data-testid="slip-add-to-list">{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} {t('slipEdit.addToList')}</button>

      {rolls.length > 0 && (
        <div data-testid="slip-new-rolls">
          <ul className="divide-y divide-[#E5E3EB]">
            {rolls.map((r) => (
              <li key={r.key} className="flex items-center gap-2 py-1.5">
                <span className="min-w-0 flex-1">
                  <bdi className="font-bold text-[#242333]">{r.material} {r.dsan}</bdi>
                  <span className="block truncate text-xs text-[#68657A]"><bdi>{[r.colorName, r.colorCode].filter(Boolean).join(' ') || t('slipEdit.noColor')}</bdi>{r.lotNo && <> · {t('slipEdit.lot')} <bdi dir="ltr">{r.lotNo}</bdi></>}</span>
                </span>
                <span className="font-bold tabular-nums"><Qty value={r.qty} unit={r.basis === 'WEIGHT' ? 'kg' : 'm'} /></span>
                <button type="button" className={ICON_BUTTON} aria-label={t('slipEdit.editRoll')} onClick={() => edit(r)}><Pencil className="h-4 w-4" /></button>
                <button type="button" className={ICON_BUTTON} aria-label={t('slipEdit.remove')} onClick={() => onChange(rolls.filter((x) => x.key !== r.key))}><X className="h-4 w-4" /></button>
              </li>
            ))}
          </ul>
          <p className="flex justify-between border-t border-[#E5E3EB] pt-2 font-bold" data-testid="slip-new-totals"><span>{t('slipEdit.newCount', { count: rolls.length })}</span><MixedQty meters={totM} kg={totK} /></p>
        </div>
      )}
    </section>
  );
}
