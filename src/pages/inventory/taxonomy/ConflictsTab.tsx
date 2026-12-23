import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fmtDateTime } from '../../../lib/dateFormat';
import { Loader2 } from 'lucide-react';
import {
  taxonomyApi, type ColorTableData, type ColorTableInput, type ColorTablePreview, type ConflictGroup, type InfoRoll, type ResolvedEntry, type StageFilter,
} from '../../../lib/api/taxonomyApi';
import { InfoCard } from './InfoCard';
import { DEFAULT_COLOR_SORT_MODE, sortColorEntries, type ColorSortMode } from '../../../lib/cartela/colorCodeSort';
import { ColorSortSelect } from '../../../components/cartela/ColorSortSelect';
import { notifyTaxonomyChanged } from '../../../lib/api/fabricCategoriesApi';

const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });
const norm = (v: string) => v.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

interface Draft {
  key: string; colorId?: string; rollIds?: string[]; curName: string; curCode: string; name: string; code: string;
  rolls: number; meters: number | null; kg: number | null; reserved: number | null; sources?: string[]; rollList?: InfoRoll[]; splitSel?: Set<string>;
  originals?: Array<{ name: string; code: string; rolls: number; files: string[] }>;
}
const changed = (d: Draft) => norm(d.name) !== norm(d.curName) || norm(d.code) !== norm(d.curCode);

function draftsFrom(t: ColorTableData): Draft[] {
  return t.rows.map((r) => ({ key: r.colorId, colorId: r.colorId, curName: r.name, curCode: r.code, name: r.name, code: r.code, rolls: r.rolls, meters: r.meters, kg: r.kg, reserved: r.reserved, originals: r.originals }));
}

/** جدول تصحيح خامة كاملة: كل ألوانها وأكوادها الحالية والأصلية، تعديل مستقل، اقتراح الأصل، معاينة ثم اعتماد. */
function ItemCorrection({ itemId, colorSort, onApplied, onMsg }: { itemId: string; colorSort: ColorSortMode; onApplied: () => void; onMsg: (m: { ok: boolean; text: string }) => void }) {
  const [table, setTable] = useState<ColorTableData | null>(null);
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [preview, setPreview] = useState<{ sig: string; data: ColorTablePreview } | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');

  const load = useCallback(async () => {
    const t = await taxonomyApi.colorTable(itemId);
    setTable(t); setDrafts(draftsFrom(t)); setPreview(null);
  }, [itemId]);
  useEffect(() => { void load().catch((e) => onMsg({ ok: false, text: (e as Error).message })); }, [load]); // eslint-disable-line react-hooks/exhaustive-deps

  const rowsOut = useMemo<ColorTableInput[]>(() => drafts.filter(changed).map((d) => ({
    colorId: d.rollIds ? undefined : d.colorId, rollIds: d.rollIds, name: d.name.trim(), code: d.code.trim(),
  })), [drafts]);
  const sig = JSON.stringify(rowsOut);
  const sortedDrafts = useMemo(() => {
    const parents: Draft[] = [];
    const childrenByParent = new Map<string, Draft[]>();
    for (const d of drafts) {
      const m = d.key.match(/^([^:]+):/);
      if (m && d.key !== m[1] && drafts.some((x) => x.key === m[1])) {
        (childrenByParent.get(m[1]) ?? childrenByParent.set(m[1], []).get(m[1])!).push(d);
      } else {
        parents.push(d);
      }
    }
    const orderedParents = sortColorEntries(parents, (d) => d.curCode, (d) => d.curName, colorSort, (d) => d.key);
    return orderedParents.flatMap((p) => [p, ...(childrenByParent.get(p.key) ?? [])]);
  }, [drafts, colorSort]);
  const upd = (key: string, patch: Partial<Draft>) => setDrafts((ds) => ds.map((d) => (d.key === key ? { ...d, ...patch } : d)));
  const guard = async (fn: () => Promise<void>) => { setBusy(true); try { await fn(); } catch (e) { onMsg({ ok: false, text: (e as Error).message }); } finally { setBusy(false); } };

  const suggest = () => guard(async () => {
    const s = await taxonomyApi.suggestOriginals(itemId);
    const base = draftsFrom(table!);
    const out: Draft[] = [];
    for (const d of base) {
      const mine = s.rows.filter((x) => x.fromColorId === d.colorId);
      if (mine.length === 1 && mine[0].rolls === d.rolls) { out.push({ ...d, name: mine[0].name, code: mine[0].code, sources: mine[0].sources }); continue; }
      out.push(d);
      for (const [i, m] of mine.entries()) out.push({ key: `${d.key}:s${i}`, rollIds: m.rollIds, curName: d.curName, curCode: d.curCode, name: m.name, code: m.code, rolls: m.rolls, meters: null, kg: null, reserved: null, sources: m.sources });
    }
    setDrafts(out); setPreview(null);
    setNote(`اقتراح فقط (لم يُطبَّق شيء): ${s.rows.filter((x) => x.changed).length} مجموعة تختلف عن الحالي، ${s.noSourceRolls} توب بلا مصدر استيراد تبقى كما هي. عدّل ما تشاء ثم عاين واعتمد.`);
  });

  const toggleSplit = (d: Draft) => guard(async () => {
    if (d.rollList) { upd(d.key, { rollList: undefined, splitSel: undefined }); return; }
    const all = await taxonomyApi.infoRolls(itemId, d.colorId);
    const list = d.rollIds ? all.filter((r) => d.rollIds!.includes(r.id)) : all.filter((r) => r.id); // لون كامل
    upd(d.key, { rollList: list, splitSel: new Set() });
  });
  const doSplit = (d: Draft) => {
    const sel = d.splitSel ?? new Set<string>();
    if (!sel.size || !d.rollList) return;
    const rest = d.rollList.filter((r) => !sel.has(r.id)).map((r) => r.id);
    if (!rest.length) { onMsg({ ok: false, text: 'اترك توباً واحداً على الأقل في الصف الأصلي أو عدّل الصف نفسه' }); return; }
    const moved = d.rollList.filter((r) => sel.has(r.id));
    setDrafts((ds) => {
      const i = ds.findIndex((x) => x.key === d.key);
      const parent: Draft = { ...d, rollIds: rest, rolls: rest.length, meters: null, kg: null, rollList: undefined, splitSel: undefined };
      const child: Draft = { key: `${d.key}:p${Date.now()}`, rollIds: moved.map((r) => r.id), curName: d.curName, curCode: d.curCode, name: d.name, code: d.code, rolls: moved.length, meters: null, kg: null, reserved: null };
      return [...ds.slice(0, i), parent, child, ...ds.slice(i + 1)];
    });
    setPreview(null);
  };

  const doPreview = () => guard(async () => {
    if (!rowsOut.length) throw new Error('لا تعديلات للمعاينة');
    setPreview({ sig, data: await taxonomyApi.previewColorTable(itemId, rowsOut) });
  });
  const doApply = () => guard(async () => {
    if (reason.trim().length < 3) throw new Error('اكتب سبب التصحيح');
    if (!preview || preview.sig !== sig) throw new Error('عاين التعديلات الحالية أولاً');
    if (!preview.data.ok) throw new Error('المعاينة تُظهر تعارضاً أو لا تغييراً — عالجه أولاً');
    const r = await taxonomyApi.applyColorTable(itemId, rowsOut, reason.trim(), taxonomyApi.newRequestKey());
    onMsg({ ok: true, text: `اعتُمد التصحيح: ${r.summary.rolls} توب أُعيد ربطه (الباركود والكميات والحجوزات كما هي، وقابل للتراجع من السجل)` });
    setReason(''); await load(); notifyTaxonomyChanged(); onApplied();
  });

  if (!table) return <div className="p-2 text-xs text-slate-400"><Loader2 className="inline h-3 w-3 animate-spin" /> تحميل جدول الخامة…</div>;
  return (
    <div className="space-y-2 rounded border bg-slate-50 p-2" onClick={(e) => e.stopPropagation()}>
      <InfoCard itemId={itemId} title="بطاقة الخامة" />
      <p className="text-xs text-slate-600">عدّل اسم/كود أي لون في عمود «الجديد». للدمج الاختياري اكتب نفس الاسم والكود لصفّين. التبديل بين عدة ألوان يُعتمد دفعة واحدة دون منع بسبب تعارض مؤقت. لا شيء يُطبَّق قبل «اعتماد».</p>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={busy} onClick={() => void suggest()} className="rounded border border-blue-400 px-2 py-0.5 text-xs text-blue-800">اقتراح التصنيفات الأصلية</button>
        <button type="button" disabled={busy} onClick={() => { setDrafts(draftsFrom(table)); setPreview(null); setNote(''); }} className="rounded border px-2 py-0.5 text-xs">إعادة ضبط الجدول</button>
        {busy && <Loader2 className="h-3 w-3 animate-spin" />}
      </div>
      {note && <div className="rounded bg-blue-50 p-1 text-xs text-blue-900">{note}</div>}
      <table className="w-full text-xs">
        <thead><tr className="border-b text-right text-slate-500"><th>الحالي</th><th>الأصل (مصدر الاستيراد)</th><th>الجديد: الاسم</th><th>الجديد: الكود</th><th>أتواب</th><th>متر/كغ</th><th>محجوز</th><th /></tr></thead>
        <tbody>
          {sortedDrafts.map((d) => (
            <>
              <tr key={d.key} className={`border-b align-top ${changed(d) ? 'bg-amber-50' : ''}`}>
                <td className="py-1">{d.curName} / <b>{d.curCode}</b>{d.rollIds && <span className="mr-1 text-slate-400">(أتواب محددة)</span>}</td>
                <td className="text-slate-600">{d.originals?.length ? d.originals.map((o, i) => <div key={i}>{o.name} / {o.code} <span className="text-slate-400">({o.rolls}{o.files[0] ? ` — ${o.files[0]}` : ''})</span></div>)
                  : d.sources ? <span>{d.sources.join('، ') || '—'}</span> : '—'}</td>
                <td><input className="w-32 rounded border px-1" value={d.name} onChange={(e) => { upd(d.key, { name: e.target.value }); setPreview(null); }} /></td>
                <td><input className="w-24 rounded border px-1" value={d.code} onChange={(e) => { upd(d.key, { code: e.target.value }); setPreview(null); }} /></td>
                <td>{d.rolls}</td><td>{d.meters == null ? '—' : `${fmt(d.meters)} / ${fmt(d.kg ?? 0)}`}</td><td>{d.reserved ?? '—'}</td>
                <td className="space-x-1 space-x-reverse whitespace-nowrap">
                  <button type="button" className="rounded border px-1" onClick={() => void toggleSplit(d)}>تقسيم الأتواب</button>
                  <button type="button" className="rounded border px-1" title="يضبط كل ألوان الخامة على هذا الاسم/الكود (دمج اختياري)"
                    onClick={() => { setDrafts((ds) => ds.map((x) => ({ ...x, name: d.curName, code: d.curCode }))); setPreview(null); }}>توحيد الكل عليه</button>
                  {changed(d) && <button type="button" className="rounded border px-1" onClick={() => { upd(d.key, { name: d.curName, code: d.curCode }); setPreview(null); }}>تراجع عن التعديل</button>}
                </td>
              </tr>
              {d.rollList && (
                <tr key={`${d.key}-split`}><td colSpan={8} className="bg-white p-1">
                  <div className="max-h-40 overflow-auto">
                    {d.rollList.map((r) => (
                      <label key={r.id} className="flex gap-3">
                        <input type="checkbox" checked={d.splitSel?.has(r.id) ?? false} onChange={(e) => { const n = new Set(d.splitSel); if (e.target.checked) n.add(r.id); else n.delete(r.id); upd(d.key, { splitSel: n }); }} />
                        <span className="w-32 font-mono">{r.barcode}</span><span>{fmt(r.quantity)} {r.unit === 'kg' ? 'كغ' : 'م'}</span>
                        <span className="text-slate-500">الأصل: {r.originalName ?? '—'} / {r.originalCode ?? '—'}</span>
                      </label>
                    ))}
                  </div>
                  <button type="button" className="mt-1 rounded border px-2" onClick={() => doSplit(d)}>نقل المحدد إلى صف مستقل (حدّد له اسماً/كوداً)</button>
                </td></tr>
              )}
            </>
          ))}
        </tbody>
      </table>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={busy || !rowsOut.length} onClick={() => void doPreview()} className="rounded border border-slate-400 px-2 py-0.5 text-xs">معاينة ({rowsOut.length} صف معدَّل)</button>
        <input className="w-64 rounded border px-2 py-0.5 text-xs" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="سبب التصحيح (إلزامي)" />
        <button type="button" disabled={busy || !preview || preview.sig !== sig || !preview.data.ok} onClick={() => void doApply()} className="rounded bg-green-700 px-3 py-0.5 text-xs text-white disabled:opacity-40">اعتماد</button>
      </div>
      {preview && preview.sig === sig && (
        <div className="space-y-1 rounded border bg-white p-2 text-xs">
          <div>سيُعاد ربط <b>{preview.data.changedRolls}</b> توب فعلياً (من أصل {preview.data.selectedRolls} محدَّد، {fmt(preview.data.meters)} م، {fmt(preview.data.kg)} كغ).</div>
          {preview.data.targets.map((t, i) => (
            <div key={i}>← «{t.name} / {t.code}» {t.willCreate ? '(لون جديد يُنشأ)' : '(لون موجود)'}: {t.rolls} توب — من: {t.fromLabels.join('، ')}</div>
          ))}
          {preview.data.conflicts.map((c, i) => <div key={i} className="text-red-700">⚠ تعارض في الحالة النهائية: {c}</div>)}
          {preview.data.remainingConflicts.length > 0 && <div className="text-amber-700">تعارضات أخرى متبقية لم تمسها هذه العملية: {preview.data.remainingConflicts.join('، ')}</div>}
          <div className="text-slate-500">لا يتغير: الباركود، الكميات، التكلفة، الأرقام الدفترية، الحجوزات، المستندات والحركات.</div>
        </div>
      )}
    </div>
  );
}

const KIND: Record<string, string> = { COLOR_MULTI_CODES: 'لون بعدة أكواد', CODE_MULTI_COLORS: 'كود لعدة ألوان' };

export function ConflictsTab({ stage, active, warehouses, onMsg, onChanged, colorSort: externalSort, onColorSortChange, scopedItemIds }: {
  stage: StageFilter; active: boolean; warehouses: Array<{ id: string; name: string }>;
  onMsg: (m: { ok: boolean; text: string }) => void; onChanged: () => void;
  colorSort?: ColorSortMode; onColorSortChange?: (m: ColorSortMode) => void; scopedItemIds?: string[] | null;
}) {
  const [localSort, setLocalSort] = useState<ColorSortMode>(DEFAULT_COLOR_SORT_MODE);
  const colorSort = externalSort ?? localSort;
  const setColorSort = onColorSortChange ?? setLocalSort;
  const [view, setView] = useState<'open' | 'resolved'>('open');
  const [q, setQ] = useState(''); const [kind, setKind] = useState(''); const [wh, setWh] = useState(''); const [sort, setSort] = useState<'rolls' | 'quantity'>('rolls');
  const [groups, setGroups] = useState<ConflictGroup[]>([]);
  const [resolved, setResolved] = useState<ResolvedEntry[]>([]);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const seq = useRef(0);

  const reload = useCallback(async () => {
    const my = ++seq.current; setLoading(true);
    try {
      if (view === 'open') { const g = await taxonomyApi.conflicts(stage, { q, kind: kind || undefined, warehouseId: wh || undefined, sort }); if (my === seq.current) setGroups(g); }
      else { const r = await taxonomyApi.resolvedConflicts(); if (my === seq.current) setResolved(r); }
    } catch (e) { onMsg({ ok: false, text: (e as Error).message }); } finally { if (my === seq.current) setLoading(false); }
  }, [view, stage, q, kind, wh, sort]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!active) return; const t = setTimeout(() => void reload(), q ? 300 : 0); return () => clearTimeout(t); }, [active, reload, q]);

  const scopedSet = useMemo(() => (scopedItemIds?.length ? new Set(scopedItemIds) : null), [scopedItemIds]);
  const [showAllItems, setShowAllItems] = useState(false);
  const byItem = useMemo(() => {
    const m = new Map<string, ConflictGroup[]>();
    for (const g of groups) {
      if (scopedSet && !showAllItems && !scopedSet.has(g.itemId)) continue;
      (m.get(g.itemId) ?? m.set(g.itemId, []).get(g.itemId)!).push({
        ...g,
        options: sortColorEntries(g.options, (o) => o.code, (o) => o.name, colorSort, (o) => o.colorId),
      });
    }
    return [...m.values()];
  }, [groups, scopedSet, showAllItems, colorSort]);
  useEffect(() => {
    if (scopedSet && byItem.length > 0) {
      setOpen((prev) => {
        const next = new Set(prev);
        for (const gs of byItem) next.add(gs[0].itemId);
        return next;
      });
    }
  }, [scopedSet, byItem.length]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="space-y-2 text-sm">
      <p>التعارضات تُعالَج على مستوى الخامة كاملة: افتح الخامة لترى كل ألوانها وأكوادها (الحالية والأصلية) وعدّلها معاً. الدمج خيار وليس إلزاماً. لا شيء يُنفَّذ تلقائياً.</p>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-1">
          {([['open', 'مفتوحة'], ['resolved', 'سجل المحسومة']] as const).map(([k, l]) => (
            <button key={k} type="button" onClick={() => setView(k)} className={`rounded-full border px-3 py-0.5 text-xs ${view === k ? 'border-blue-600 bg-blue-600 text-white' : 'border-slate-300'}`}>{l}</button>
          ))}
        </div>
        {view === 'open' && <>
          <input className="w-72 rounded border px-2 py-1" placeholder="بحث: اسم/كود الخامة، اسم/كود اللون، أو باركود" value={q} onChange={(e) => setQ(e.target.value)} />
          <select className="rounded border px-1 py-1" value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">كل أنواع التعارض</option><option value="COLOR_MULTI_CODES">لون بعدة أكواد</option><option value="CODE_MULTI_COLORS">كود لعدة ألوان</option>
          </select>
          <select className="rounded border px-1 py-1" value={wh} onChange={(e) => setWh(e.target.value)}>
            <option value="">كل المستودعات</option>{warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
          <select className="rounded border px-1 py-1" value={sort} onChange={(e) => setSort(e.target.value as 'rolls' | 'quantity')}>
            <option value="rolls">ترتيب الخامات: عدد الأتواب</option><option value="quantity">ترتيب الخامات: الكمية الإجمالية</option>
          </select>
          <ColorSortSelect value={colorSort} onChange={setColorSort} />
          {scopedSet && (
            <label className="text-xs text-slate-600"><input type="checkbox" checked={showAllItems} onChange={(e) => setShowAllItems(e.target.checked)} /> عرض بقية الخامات</label>
          )}
        </>}
        {loading && <Loader2 className="h-4 w-4 animate-spin" />}
      </div>

      {view === 'open' && (
        <>
          <div className="text-slate-500">{byItem.length} خامة بتعارض ({groups.length} مجموعة){stage !== 'ALL' ? ` — ${stage === 'RAW' ? 'خام' : 'جاهز'}` : ''}</div>
          {byItem.map((gs) => {
            const g0 = gs[0]; const isOpen = open.has(g0.itemId);
            return (
              <div key={g0.itemId} className="rounded border p-2">
                <button type="button" className="flex w-full flex-wrap items-center gap-2 text-right"
                  onClick={() => setOpen((s) => { const n = new Set(s); if (n.has(g0.itemId)) n.delete(g0.itemId); else n.add(g0.itemId); return n; })}>
                  <span className="font-medium">{isOpen ? '▾' : '◂'} {g0.itemName} / {g0.itemCode || '—'}</span>
                  <span className="text-slate-500">({Math.max(...gs.map((x) => x.totalRolls))} توب، {fmt(Math.max(...gs.map((x) => x.totalMeters)))} م)</span>
                  <span className="text-xs text-amber-800">{gs.map((x) => `${KIND[x.kind]}: ${x.options.map((o) => `${o.name} ${o.code || 'بلا كود'}`).join(' / ')}`).join(' | ')}</span>
                </button>
                {isOpen && <ItemCorrection itemId={g0.itemId} colorSort={colorSort} onMsg={onMsg} onApplied={() => { void reload(); onChanged(); }} />}
              </div>
            );
          })}
          {!loading && byItem.length === 0 && <div className="text-green-700">لا تعارضات مفتوحة بهذه المرشّحات.</div>}
        </>
      )}

      {view === 'resolved' && (
        <table className="w-full text-xs">
          <thead><tr className="border-b text-right text-slate-500"><th>التاريخ</th><th>الخامة</th><th>النوع</th><th>الأتواب</th><th>السبب</th><th>الحالة</th></tr></thead>
          <tbody>{resolved.map((r) => (
            <tr key={r.id} className="border-b"><td>{fmtDateTime(new Date(r.created_at))}</td><td>{r.item_name ?? '—'}</td>
              <td>{r.op_type === 'COLOR_TABLE' ? 'جدول تصحيح' : 'قرار تعارض'}</td><td>{r.summary?.rolls ?? ''}</td><td>{r.reason}</td><td>{r.status === 'UNDONE' ? 'متراجَع عنها' : 'منفّذة'}</td></tr>
          ))}</tbody>
        </table>
      )}
    </div>
  );
}
