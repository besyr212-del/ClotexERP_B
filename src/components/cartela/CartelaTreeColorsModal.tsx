import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, Settings2, X } from 'lucide-react';
import { Categories } from '../../pages/inventory/Categories';
import { TAXONOMY_CHANGED_EVENT } from '../../lib/api/fabricCategoriesApi';
import {
  addColorToTreeFromCartela,
  addTreeColorsToCartela,
  fetchTreeColorSuggestions,
  linkCartelaToTree,
  type TreeColorSuggestions,
} from '../../lib/api/cartelaApi';
import { useToast } from '../NonBlockingToast';
import { DEFAULT_COLOR_SORT_MODE, sortColorEntries, type ColorSortMode } from '../../lib/cartela/colorCodeSort';
import { ColorSortSelect } from './ColorSortSelect';
import type { TaxonomyScope } from '../../pages/inventory/TaxonomyManager';

const LazyTaxonomyManager = lazy(() => import('../../pages/inventory/TaxonomyManager'));

/**
 * نافذة «إدارة التصنيفات والألوان»: نفس مكوّن شجرة /inventory/categories (لا شجرة منفصلة) داخل نافذة،
 * فلا تُغادر شاشة الكارتيلة ولا تُفقد بياناتها غير المحفوظة.
 */
export function TaxonomyManagerModal({ focusCategoryId, onClose, onSaveAndAdd }: {
  focusCategoryId?: string | null;
  onClose: () => void;
  /** يظهر زر «حفظ التصنيف وإضافته للكارتيلة»: يُغلق النافذة ويعرض الألوان الجديدة محدَّدة للتأكيد. */
  onSaveAndAdd?: () => void;
}) {
  return (
    <div className="fixed inset-0 z-[1250] flex items-center justify-center bg-black/50 p-2 sm:p-4" role="dialog" aria-modal="true" data-testid="taxonomy-modal">
      <div className="flex h-[92vh] w-full max-w-[1500px] flex-col overflow-hidden rounded-2xl bg-slate-50 shadow-2xl">
        <div className="flex items-center justify-between gap-3 border-b border-slate-200 bg-white px-4 py-2">
          <h3 className="flex items-center gap-2 text-base font-black text-slate-900"><Settings2 className="h-5 w-5 text-indigo-600" /> إدارة التصنيفات والألوان</h3>
          <div className="flex items-center gap-2">
            {onSaveAndAdd && (
              <button type="button" onClick={onSaveAndAdd} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-sm font-bold text-white hover:bg-emerald-700" data-testid="taxonomy-save-and-add">
                حفظ التصنيف وإضافته للكارتيلة
              </button>
            )}
            <button type="button" onClick={onClose} className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-bold text-slate-700 hover:bg-slate-100" data-testid="taxonomy-close">
              <X className="inline h-4 w-4" /> إغلاق
            </button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden p-2">
          <Categories embedded focusCategoryId={focusCategoryId ?? null} />
        </div>
      </div>
    </div>
  );
}

const key = (c: { categoryId: string; codeCategoryId?: string }) => c.codeCategoryId || c.categoryId;
/** نافذة «تدقيق التصنيفات»: تعيد استخدام شاشة TaxonomyManager الأصلية فوق نافذة المطابقة دون تكرار المنطق البرمجي. */
export function TaxonomyAuditModal({ scope, onClose }: {
  scope: TaxonomyScope;
  onClose: () => void;
}) {
  const titleSuffix = (scope.itemName ? ` — ${scope.itemName}` : "") + (scope.designCode ? ` (${scope.designCode})` : "");
  return (
    <div className="fixed inset-0 z-[1300] flex items-center justify-center bg-black/60 p-1.5 sm:p-4" role="dialog" aria-modal="true" data-testid="taxonomy-audit-modal" dir="rtl">
      <div className="flex h-[94vh] w-full max-w-[1520px] flex-col overflow-hidden rounded-2xl bg-slate-50 shadow-2xl">
        <div className="flex items-center justify-between gap-3 border-b border-slate-200 bg-white px-4 py-2">
          <h3 className="flex items-center gap-2 text-base font-black text-slate-900">
            <Settings2 className="h-5 w-5 text-indigo-600" /> تدقيق التصنيفات{titleSuffix}
          </h3>
          <button type="button" onClick={onClose} className="shrink-0 whitespace-nowrap rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-bold text-slate-700 hover:bg-slate-100" data-testid="taxonomy-audit-close">
            <X className="inline h-4 w-4" /> إغلاق<span className="hidden sm:inline"> والعودة للمطابقة</span>
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden">
          <Suspense fallback={<div className="flex h-full items-center justify-center text-sm text-slate-500">جارٍ تحميل شاشة تدقيق التصنيفات…</div>}>
            <LazyTaxonomyManager embedded scope={scope} />
          </Suspense>
        </div>
      </div>
    </div>
  );
}

const stockText = (c: { stockRolls: number; stockMeters: number }) => `${c.stockRolls} توب — ${Number(c.stockMeters || 0).toFixed(2)} م`;

/**
 * نافذة «اقتراح الألوان الفرعية» (واحدة لكل الشاشات: بعد التوليد، داخل الكارتيلة، المكتبة، التنبيهات، ربط الخارجية).
 * المصدر: شجرة التصنيفات (الفعّالة فقط). المخزون يُظهر الكميات فقط. «تخطي» يُغلق ولا يُلغي الاستدعاء لاحقاً.
 */
export function CartelaTreeColorsModal({ cartelaId, onClose, onChanged, initialOpenTaxonomy = false }: {
  cartelaId: string;
  onClose: () => void;
  /** بعد أي إضافة/ربط ناجح — لتحديث الأعداد والقوائم فوراً */
  onChanged: () => void;
  initialOpenTaxonomy?: boolean;
}) {
  const { showToast } = useToast();
  const [data, setData] = useState<TreeColorSuggestions | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [taxOpen, setTaxOpen] = useState(initialOpenTaxonomy);
  /** عند وجود أكثر من تصنيف محتمل: التصنيف الذي حدّده المستخدم صراحةً (لا اختيار تلقائي). */
  const [chosenL2, setChosenL2] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [newCode, setNewCode] = useState('');
  const [colorSort, setColorSort] = useState<ColorSortMode>(DEFAULT_COLOR_SORT_MODE);
  const known = useRef<Set<string> | null>(null);
  const autoPickNew = useRef(false);

  const load = useCallback(async () => {
    setErr('');
    try {
      const d = await fetchTreeColorSuggestions(cartelaId, chosenL2);
      setData(d);
      const keys = d.candidates.map(key);
      setPicked((cur) => {
        const next = new Set([...cur].filter((k) => keys.includes(k)));
        // أول فتح: الكل محدد. بعد تعريف ألوان جديدة بالشجرة: الجديدة تُحدَّد تلقائياً للتأكيد.
        if (known.current === null) keys.forEach((k) => next.add(k));
        else if (autoPickNew.current) keys.filter((k) => !known.current!.has(k)).forEach((k) => next.add(k));
        return next;
      });
      known.current = new Set(keys);
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'تعذّر جلب الألوان المقترحة');
    } finally {
      setLoading(false);
    }
  }, [cartelaId, chosenL2]);

  useEffect(() => { setLoading(true); known.current = null; void load(); }, [load]);
  // تحديث مباشر: أي تعديل بالشجرة يعيد الاستعلام فوراً دون إعادة تحميل الصفحة
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const h = () => { if (t) clearTimeout(t); t = setTimeout(() => void load(), 250); };
    window.addEventListener(TAXONOMY_CHANGED_EVENT, h);
    return () => { window.removeEventListener(TAXONOMY_CHANGED_EVENT, h); if (t) clearTimeout(t); };
  }, [load]);

  const candidates = useMemo(() => sortColorEntries(data?.candidates ?? [], (c) => c.colorCode, (c) => c.colorName, colorSort, (c) => key(c)), [data?.candidates, colorSort]);
  const stockUnmapped = useMemo(() => sortColorEntries(data?.stockUnmapped ?? [], (u) => u.colorCode, (u) => u.colorName, colorSort), [data?.stockUnmapped, colorSort]);
  const blocked = useMemo(() => sortColorEntries(data?.blocked ?? [], (b) => b.codes[0] ?? '', (b) => b.colorName, colorSort, (b) => b.categoryId), [data?.blocked, colorSort]);
  const inStock = candidates.filter((c) => c.source === 'STOCK').length;
  const toggle = (k: string) => setPicked((p) => { const n = new Set(p); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  const allPicked = candidates.length > 0 && candidates.every((c) => picked.has(key(c)));

  const confirm = async () => {
    if (!picked.size || busy) return;
    setBusy(true);
    try {
      const res = await addTreeColorsToCartela(cartelaId, [...picked], chosenL2);
      showToast({ type: res.skipped.length ? 'warning' : 'success', message: res.skipped.length ? `أُضيف ${res.created.length} وتخطّى ${res.skipped.length}: ${res.skipped[0].message}` : `أُضيف ${res.created.length} لون فرعي إلى الكارتيلة` });
      onChanged();
      autoPickNew.current = false;
      await load();
      if (!res.skipped.length) onClose();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّرت إضافة الألوان' });
    } finally { setBusy(false); }
  };

  const link = async () => {
    setBusy(true);
    try {
      await linkCartelaToTree(cartelaId, chosenL2);
      showToast({ type: 'success', message: 'رُبطت الكارتيلة بالخامة والدسان المطابقين بشجرة التصنيفات' });
      onChanged();
      await load();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر الربط' });
    } finally { setBusy(false); }
  };

  const addNewColour = async () => {
    if (!newName.trim() || !newCode.trim() || busy) return;
    setBusy(true);
    try {
      const r = await addColorToTreeFromCartela(cartelaId, { name: newName.trim(), code: newCode.trim(), level2Id: chosenL2 });
      showToast({ type: 'success', message: r.createdColour || r.createdCode ? 'أُضيف اللون وكوده إلى الشجرة وإلى الكارتيلة' : 'اللون موجود بالشجرة: أُضيف للكارتيلة دون تكرار' });
      setNewName(''); setNewCode('');
      window.dispatchEvent(new Event(TAXONOMY_CHANGED_EVENT));
      onChanged();
      await load();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّرت إضافة اللون' });
    } finally { setBusy(false); }
  };

  return (
    <>
      <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-black/40 p-3" role="dialog" aria-modal="true" data-testid="tree-colors-modal">
        <div className="flex max-h-[90vh] w-full max-w-2xl flex-col gap-3 overflow-hidden rounded-2xl bg-white p-5 shadow-2xl">
          <div className="flex items-start justify-between gap-3">
            <div>
              <h3 className="text-base font-black text-slate-900">اقتراح الألوان الفرعية</h3>
              {data && <p className="text-xs text-slate-500" dir="auto">{data.material} {data.dsan ? `— ${data.dsan}` : ''}</p>}
            </div>
            <button type="button" onClick={onClose} className="rounded-lg p-1 text-slate-500 hover:bg-slate-100" aria-label="إغلاق"><X className="h-5 w-5" /></button>
          </div>

          {loading && <div className="flex items-center gap-2 text-sm text-slate-600"><Loader2 className="h-4 w-4 animate-spin" /> جارٍ الاستعلام من شجرة التصنيفات…</div>}
          {err && <p className="rounded-lg bg-rose-50 p-2 text-sm text-rose-700">{err}</p>}

          {data?.identityMismatch && !loading && (
            <p className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800">{data.identityMismatch}</p>
          )}
          {data && data.ambiguousMatches.length > 0 && !loading && (
            <div className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900" data-testid="tree-ambiguous">
              <p className="mb-2 font-bold">يوجد أكثر من تصنيف محتمل لهذه الخامة والدسان — لن يُربط تلقائياً. حدّدي التصنيف الصحيح:</p>
              <ul className="space-y-1">
                {data.ambiguousMatches.map((m) => (
                  <li key={m.level2Id}>
                    <button type="button" onClick={() => { known.current = null; setChosenL2(m.level2Id); }} className="w-full rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-start font-bold hover:bg-amber-100" data-testid="tree-pick-class">
                      {m.material} — {m.dsan}{m.stage ? ` (${m.stage === 'RAW' ? 'خام' : 'جاهز'})` : ''}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {data && !data.treeMatched && !data.identityMismatch && data.ambiguousMatches.length === 0 && !loading && (
            <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-900" data-testid="tree-no-match">
              لا يوجد تطابق مؤكد بين هذه الكارتيلة (الخامة + كود الدسان) وشجرة التصنيفات، فلا يُقترح ربط تلقائي. عرّفي الخامة وكود الدسان من «إدارة التصنيفات والألوان» ثم أعيدي الاستعلام.
            </p>
          )}
          {data && data.treeMatched && !data.linked && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-indigo-50 p-3 text-sm text-indigo-900">
              <span>كارتيلة خارجية غير مرتبطة — وُجد تطابق مؤكد (الخامة + الدسان) بالشجرة، حتى بلا مخزون.</span>
              <button type="button" disabled={busy} onClick={() => void link()} className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50" data-testid="tree-link">ربط بالتصنيف</button>
            </div>
          )}

          {data && data.treeMatched && !loading && (
            candidates.length === 0 ? (
              <p className="rounded-lg bg-slate-50 p-3 text-sm text-slate-700" data-testid="tree-none">
                لا توجد ألوان فعالة جديدة غير مضافة لهذه الكارتيلة{data.alreadyAdded ? ` (${data.alreadyAdded} لوناً مضافاً مسبقاً)` : ''}. عرّفي ألواناً من «إدارة التصنيفات والألوان» وستظهر هنا فوراً.
              </p>
            ) : (
              <>
                <p className="text-sm font-bold text-slate-800">
                  تم العثور على {candidates.length} لون فعال غير مضاف — {inStock} بالمخزون و{candidates.length - inStock} من شجرة التصنيفات فقط
                </p>
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <button type="button" className="font-bold text-indigo-700" onClick={() => setPicked(allPicked ? new Set() : new Set(candidates.map(key)))}>تحديد/إلغاء الكل</button>
                  <div className="flex items-center gap-3">
                    <ColorSortSelect value={colorSort} onChange={setColorSort} compact />
                    <span className="text-slate-500">المحدد: {picked.size}</span>
                  </div>
                </div>
                <ul className="min-h-0 flex-1 space-y-1 overflow-y-auto rounded-lg border border-slate-200 p-1" data-testid="tree-candidates">
                  {candidates.map((c) => (
                    <li key={key(c)}>
                      <label className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-1.5 text-sm hover:bg-slate-50">
                        <input type="checkbox" checked={picked.has(key(c))} onChange={() => toggle(key(c))} />
                        <span className="font-mono font-bold text-slate-900" dir="ltr">{c.colorCode}</span>
                        <span className="text-slate-500">—</span>
                        <span className="flex-1 truncate text-slate-800">{c.colorName}</span>
                        {c.source === 'STOCK'
                          ? <span className="rounded bg-emerald-100 px-2 py-0.5 text-xs font-bold text-emerald-800">بالمخزون · {stockText(c)}</span>
                          : <span className="rounded bg-sky-100 px-2 py-0.5 text-xs font-bold text-sky-800">من الشجرة</span>}
                      </label>
                    </li>
                  ))}
                </ul>
              </>
            )
          )}

          {data && (data.stockUnmapped?.length ?? 0) > 0 && (
            <details className="rounded-lg border border-violet-200 bg-violet-50 p-2 text-xs text-violet-900" data-testid="stock-unmapped">
              <summary className="cursor-pointer font-bold">{data.stockUnmapped!.length} لون بالمخزون غير معرّف بالشجرة (للمراجعة)</summary>
              <ul className="mt-1 space-y-1">
                {stockUnmapped.map((u) => (
                  <li key={`${u.colorName}|${u.colorCode}`} className="flex flex-wrap items-center gap-2">
                    <span className="font-mono font-bold" dir="ltr">{u.colorCode}</span>
                    <span className="flex-1">{u.colorName} — {u.reason === 'CODE_DIFFERS' ? `الكود يختلف عن الشجرة (${u.treeCodes.join('، ')})` : u.reason === 'NAME_DIFFERS' ? `الاسم يختلف عن الشجرة (${u.treeNames.join('، ')})` : 'غير موجود بالشجرة'} · {stockText(u)}</span>
                    <button type="button" disabled={busy || !data.level2Id} className="rounded bg-violet-600 px-2 py-1 font-bold text-white disabled:opacity-50" onClick={async () => { setBusy(true); try { await addColorToTreeFromCartela(cartelaId, { name: u.colorName, code: u.colorCode, level2Id: data.level2Id }); onChanged(); await load(); } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّرت الإضافة للشجرة' }); } finally { setBusy(false); } }}>إضافة للشجرة</button>
                  </li>
                ))}
              </ul>
            </details>
          )}

          {data && data.blocked.length > 0 && (
            <details className="rounded-lg border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">
              <summary className="cursor-pointer font-bold">{data.blocked.length} لون يحتاج مراجعة بالشجرة (لا يُقترح)</summary>
              <ul className="mt-1 space-y-0.5">
                {blocked.map((b) => (
                  <li key={b.categoryId}>{b.colorName}: {b.reason === 'NO_CODE' ? 'بلا كود لون' : b.reason === 'MULTIPLE_CODES' ? `أكثر من كود (${b.codes.join('، ')})` : `كود غير صالح (${b.codes.join('، ')})`}</li>
                ))}
              </ul>
            </details>
          )}

          {data && data.treeMatched && !loading && (
            <div className="flex flex-wrap items-end gap-2 rounded-lg border border-slate-200 p-2 text-sm" data-testid="tree-add-colour">
              <label className="flex flex-col text-xs font-bold text-slate-600">اسم اللون<input value={newName} onChange={(e) => setNewName(e.target.value)} className="mt-1 rounded border border-slate-300 px-2 py-1 text-sm font-normal" data-testid="tree-new-name" /></label>
              <label className="flex flex-col text-xs font-bold text-slate-600">كود اللون<input value={newCode} onChange={(e) => setNewCode(e.target.value)} dir="ltr" className="mt-1 w-28 rounded border border-slate-300 px-2 py-1 text-sm font-normal" data-testid="tree-new-code" /></label>
              <button type="button" disabled={busy || !newName.trim() || !newCode.trim()} onClick={() => void addNewColour()} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50" data-testid="tree-new-add">إضافة لون جديد للشجرة وللكارتيلة</button>
            </div>
          )}

          <p className="text-xs text-slate-500">تُضاف الألوان كألوان فرعية داخل الكارتيلة نفسها: الاسم والكود من الشجرة، ومواصفات الستيكر من الكارتيلة الرئيسية، وباركود مستقل لكل لون. لا يُنشأ مخزون.</p>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button type="button" onClick={() => { autoPickNew.current = true; setTaxOpen(true); }} className="flex items-center gap-1 rounded-lg border border-slate-300 px-3 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50" data-testid="open-taxonomy">
              <Settings2 className="h-4 w-4" /> إدارة التصنيفات والألوان
            </button>
            <div className="flex gap-2">
              <button type="button" onClick={onClose} className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-bold text-slate-700" data-testid="tree-skip">تخطّي</button>
              <button type="button" disabled={busy || picked.size === 0} onClick={() => void confirm()} className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-bold text-white disabled:opacity-50" data-testid="tree-confirm">
                {busy ? 'جارٍ الإضافة…' : `إضافة ${picked.size} لون فرعي`}
              </button>
            </div>
          </div>
        </div>
      </div>
      {taxOpen && (
        <TaxonomyManagerModal
          focusCategoryId={data?.level2Id ?? null}
          onClose={() => { setTaxOpen(false); void load(); }}
          onSaveAndAdd={() => { setTaxOpen(false); void load(); }}
        />
      )}
    </>
  );
}
