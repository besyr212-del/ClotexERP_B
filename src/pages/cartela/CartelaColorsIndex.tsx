import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronLeft, ListTree, Loader2, Printer, Search, Table2 } from 'lucide-react';
import { listCartelaColorsIndex, type CartelaColorIndexRow } from '../../lib/api/cartelaColorApi';
import { CartelaColorLabelPrintModal } from '../../components/cartela/CartelaColorLabelPrintModal';
import { useScreenState } from '../../lib/navState';
import { compareColorCodes, DEFAULT_COLOR_SORT_MODE, sortColorEntries, type ColorSortMode } from '../../lib/cartela/colorCodeSort';
import { ColorSortSelect } from '../../components/cartela/ColorSortSelect';

type View = 'table' | 'tree';

const displayName = (r: CartelaColorIndexRow) => r.name_ar || r.name_tr || '—';

/** ألوان كل الكارتيلات في شاشة واحدة: جدول بحث + شجرة (الخامة ← الكارتيلة ← الألوان) مع تحديد وطباعة ملصقات 5×2.5. */
export const CartelaColorsIndex: React.FC<{
  embedded?: boolean;
  onOpenCartela?: (cartelaId: string) => void;
}> = ({ embedded = false, onOpenCartela }) => {
  const [view, setView] = useScreenState<View>('view', 'table');
  const [search, setSearch] = useState('');
  const [allRows, setAllRows] = useState<CartelaColorIndexRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [openKeys, setOpenKeys] = useState<Set<string>>(new Set());
  const [printing, setPrinting] = useState<CartelaColorIndexRow[] | null>(null);
  const [fabricFilter, setFabricFilter] = useState('');
  const [codeFilter, setCodeFilter] = useState('');
  const [colorSort, setColorSort] = useState<ColorSortMode>(DEFAULT_COLOR_SORT_MODE);

  const load = useCallback(async (term: string) => {
    setLoading(true);
    setError('');
    try {
      setAllRows(await listCartelaColorsIndex(term));
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذّر تحميل الألوان');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const id = window.setTimeout(() => void load(search), 350);
    return () => window.clearTimeout(id);
  }, [search, load]);

  const fabricOptions = useMemo(() => [...new Set(allRows.map((r) => r.fabric_name).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ar')), [allRows]);
  const codeOptions = useMemo(
    () => [...new Set(allRows.filter((r) => !fabricFilter || r.fabric_name === fabricFilter).map((r) => r.dsan_code ?? '').filter(Boolean))].sort((a, b) => compareColorCodes(a, b, 'asc')),
    [allRows, fabricFilter],
  );
  const rows = useMemo(() => {
    const filtered = allRows.filter((r) => (!fabricFilter || r.fabric_name === fabricFilter) && (!codeFilter || (r.dsan_code ?? '') === codeFilter));
    const groups = new Map<string, CartelaColorIndexRow[]>();
    for (const r of filtered) {
      const gk = `${r.fabric_name}|${r.dsan_code ?? ''}|${r.cartela_label_id}`;
      (groups.get(gk) ?? groups.set(gk, []).get(gk)!).push(r);
    }
    const out: CartelaColorIndexRow[] = [];
    for (const list of groups.values()) {
      out.push(...sortColorEntries(list, (r) => r.color_code, (r) => displayName(r), colorSort, (r) => r.id));
    }
    return out;
  }, [allRows, fabricFilter, codeFilter, colorSort]);

  const tree = useMemo(() => {
    const fabrics = new Map<string, Map<string, { title: string; serial: string; material: string; colors: CartelaColorIndexRow[] }>>();
    for (const r of rows) {
      const f = r.fabric_name || '—';
      if (!fabrics.has(f)) fabrics.set(f, new Map());
      const cartelas = fabrics.get(f)!;
      if (!cartelas.has(r.cartela_label_id)) {
        cartelas.set(r.cartela_label_id, { title: r.cartela_title, serial: r.cartela_serial, material: r.dsan_code ?? '', colors: [] });
      }
      cartelas.get(r.cartela_label_id)!.colors.push(r);
    }
    return [...fabrics.entries()].map(([name, cartelas]) => ({ name, cartelas: [...cartelas.entries()].map(([id, c]) => ({ id, ...c })) }));
  }, [rows]);

  const allPicked = rows.length > 0 && rows.every((r) => picked.has(r.id));
  const toggleOne = (id: string) =>
    setPicked((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const toggleMany = (ids: string[]) =>
    setPicked((cur) => {
      const next = new Set(cur);
      const all = ids.every((i) => next.has(i));
      for (const i of ids) {
        if (all) next.delete(i);
        else next.add(i);
      }
      return next;
    });
  const toggleOpen = (key: string) =>
    setOpenKeys((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const searchActive = search.trim().length > 0;
  const isOpen = (key: string) => searchActive || openKeys.has(key);
  const selectedRows = rows.filter((r) => picked.has(r.id));

  return (
    <div className={embedded ? 'space-y-4' : 'space-y-4 pb-28'} dir="rtl">
      {!embedded && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-bold text-[#242333]">ألوان الكارتيلات</h1>
            <p className="text-sm text-[#68657A]">كل الألوان الفرعية لكل الكارتيلات — ابحث بالخامة أو الدسان أو كود اللون أو الباركود.</p>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-[260px] flex-1">
          <Search className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#68657A]" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="بحث: اسم الخامة (ART CODE)، كود الدسان، كود اللون، اسم اللون، الباركود…"
            className="w-full rounded-lg border border-[#E5E3EB] bg-white py-2 pe-3 ps-3 pr-9 text-sm text-[#242333] focus:border-[#54349A] focus:outline-none"
          />
        </div>
        <div className="inline-flex overflow-hidden rounded-lg border border-[#E5E3EB] bg-white text-sm font-bold">
          <button type="button" onClick={() => setView('table')} className={`inline-flex items-center gap-1.5 px-3 py-2 ${view === 'table' ? 'bg-[#54349A] text-white' : 'text-[#4C495E] hover:bg-[#F8F8FA]'}`}>
            <Table2 className="h-4 w-4" /> جدول
          </button>
          <button type="button" onClick={() => setView('tree')} className={`inline-flex items-center gap-1.5 px-3 py-2 ${view === 'tree' ? 'bg-[#54349A] text-white' : 'text-[#4C495E] hover:bg-[#F8F8FA]'}`}>
            <ListTree className="h-4 w-4" /> شجرة
          </button>
        </div>
        <select value={fabricFilter} onChange={(e) => { setFabricFilter(e.target.value); setCodeFilter(''); }} className="rounded-lg border border-[#E5E3EB] bg-white px-3 py-2 text-sm text-[#242333]" aria-label="تصفية حسب الخامة">
          <option value="">كل الخامات</option>
          {fabricOptions.map((f) => <option key={f} value={f}>{f}</option>)}
        </select>
        <select value={codeFilter} onChange={(e) => setCodeFilter(e.target.value)} className="rounded-lg border border-[#E5E3EB] bg-white px-3 py-2 text-sm text-[#242333]" aria-label="تصفية حسب كود الدسان" dir="ltr">
          <option value="">كل أكواد الدسان</option>
          {codeOptions.map((c) => <option key={c} value={c}>{c}</option>)}
        </select>
        <ColorSortSelect value={colorSort} onChange={setColorSort} />
        <span className="text-xs font-semibold text-[#68657A] tabular-nums">
          {loading ? <Loader2 className="inline h-4 w-4 animate-spin text-[#54349A]" /> : `${rows.length} لون`}
        </span>
      </div>

      {selectedRows.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#D9CEF0] bg-[#F4F1FA] px-4 py-2.5">
          <span className="text-xs font-bold text-[#54349A] tabular-nums">
            تم تحديد {selectedRows.length} لون للطباعة
          </span>
          <div className="flex items-center gap-2">
            <button type="button" onClick={() => setPicked(new Set())} className="rounded-lg border border-[#E5E3EB] bg-white px-3 py-1.5 text-xs font-bold text-[#4C495E] hover:bg-[#F8F8FA]">
              إلغاء التحديد
            </button>
            <button
              type="button"
              onClick={() => setPrinting(selectedRows)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#54349A] px-3.5 py-1.5 text-xs font-bold text-white hover:bg-[#462984]"
            >
              <Printer className="h-3.5 w-3.5" />
              طباعة ملصقات 5×2.5 ({selectedRows.length})
            </button>
          </div>
        </div>
      )}

      {error && <p className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">{error}</p>}

      {view === 'table' ? (
        <div className="overflow-x-auto rounded-xl border border-[#E5E3EB] bg-white">
          <table className="w-full text-right text-sm">
            <thead className="bg-[#F4F3F8] text-xs font-bold text-[#68657A]">
              <tr>
                <th className="p-3">
                  <input type="checkbox" checked={allPicked} onChange={() => toggleMany(rows.map((r) => r.id))} aria-label="تحديد الكل" className="accent-[#54349A]" />
                </th>
                <th className="p-3">ART CODE — الخامة</th>
                <th className="p-3">DESIGN NO — الدسان</th>
                <th className="p-3">SERIAL</th>
                <th className="p-3">كود اللون</th>
                <th className="p-3">اسم اللون</th>
                <th className="p-3">باركود اللون</th>
                <th className="p-3">طباعة</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-t border-[#EFEDF4] hover:bg-[#F8F8FA]/70">
                  <td className="p-3">
                    <input type="checkbox" checked={picked.has(r.id)} onChange={() => toggleOne(r.id)} className="accent-[#54349A]" />
                  </td>
                  <td className="p-3 font-bold text-[#242333]">{r.fabric_name || '—'}</td>
                  <td className="p-3 font-mono text-xs text-[#4C495E]" dir="ltr">{r.dsan_code || '—'}</td>
                  <td className="p-3 font-mono text-xs font-bold text-[#54349A] tabular-nums" dir="ltr">
                    {onOpenCartela ? (
                      <button type="button" onClick={() => onOpenCartela(r.cartela_label_id)} className="hover:underline">
                        #{r.cartela_serial}
                      </button>
                    ) : (
                      `#${r.cartela_serial}`
                    )}
                  </td>
                  <td className="p-3 font-mono font-bold text-[#242333]" dir="ltr">{r.color_code}</td>
                  <td className="p-3 text-[#242333]">{displayName(r)}</td>
                  <td className="p-3 font-mono text-xs text-[#68657A]" dir="ltr">{r.barcode_code}</td>
                  <td className="p-3">
                    <button type="button" onClick={() => setPrinting([r])} title="طباعة ملصق هذا اللون" className="inline-flex items-center gap-1 rounded-lg border border-[#E5E3EB] bg-white px-2 py-1 text-xs font-bold text-[#4C495E] hover:bg-[#F8F8FA]">
                      <Printer className="h-3.5 w-3.5" />
                    </button>
                  </td>
                </tr>
              ))}
              {!rows.length && !loading && (
                <tr>
                  <td colSpan={8} className="p-8 text-center text-[#68657A]">لا توجد ألوان مطابقة.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="space-y-2">
          {tree.map((fabric) => {
            const fKey = `f:${fabric.name}`;
            return (
              <div key={fKey} className="rounded-lg border border-slate-200 bg-white">
                <button type="button" onClick={() => toggleOpen(fKey)} className="flex w-full items-center gap-2 px-3 py-2.5 text-right hover:bg-slate-50" aria-expanded={isOpen(fKey)}>
                  {isOpen(fKey) ? <ChevronDown className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
                  <span className="font-bold text-slate-900">{fabric.name}</span>
                  <span className="text-xs text-slate-500">{fabric.cartelas.reduce((s, c) => s + c.colors.length, 0)} لون</span>
                </button>
                {isOpen(fKey) &&
                  fabric.cartelas.map((c) => {
                    const cKey = `c:${c.id}`;
                    return (
                      <div key={cKey} className="border-t border-slate-100 ps-6">
                        <div className="flex items-center gap-2 px-3 py-2">
                          <button type="button" onClick={() => toggleOpen(cKey)} className="flex flex-1 items-center gap-2 text-right" aria-expanded={isOpen(cKey)}>
                            {isOpen(cKey) ? <ChevronDown className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
                            <span className="font-mono text-xs" dir="ltr">{c.material || '—'}</span>
                            <span className="font-mono text-xs text-slate-500" dir="ltr">{c.serial}</span>
                            <span className="text-xs text-slate-500">{c.colors.length} لون</span>
                          </button>
                          <input type="checkbox" checked={c.colors.every((x) => picked.has(x.id))} onChange={() => toggleMany(c.colors.map((x) => x.id))} aria-label="تحديد ألوان الكارتيلة" />
                        </div>
                        {isOpen(cKey) && (
                          <ul className="space-y-1 pb-2 ps-6 pe-3">
                            {c.colors.map((x) => (
                              <li key={x.id} className="flex items-center gap-3 rounded-lg bg-slate-50 px-3 py-1.5 text-sm">
                                <input type="checkbox" checked={picked.has(x.id)} onChange={() => toggleOne(x.id)} />
                                <span className="font-mono font-bold" dir="ltr">{x.color_code}</span>
                                <span className="flex-1">{displayName(x)}</span>
                                <span className="font-mono text-xs text-slate-500" dir="ltr">{x.barcode_code}</span>
                                <button type="button" onClick={() => setPrinting([x])} title="طباعة ملصق هذا اللون" className="rounded-lg border border-slate-200 p-1 text-slate-600 hover:bg-white"><Printer className="h-3.5 w-3.5" /></button>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    );
                  })}
              </div>
            );
          })}
          {!tree.length && !loading && <p className="p-8 text-center text-slate-400">لا توجد ألوان مطابقة.</p>}
        </div>
      )}

      {printing && <CartelaColorLabelPrintModal colors={printing} initialSortMode={colorSort} onClose={() => setPrinting(null)} />}
    </div>
  );
};
