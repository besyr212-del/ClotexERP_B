import { SmartPartySearch } from '../../components/SmartPartySearch';
import { displayItemCode } from '../../lib/importDisplay';
import { Link } from 'react-router-dom';
import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Check, Loader2, Palette, Pencil, Plus, RefreshCw, Search, Shapes, Shirt, X,
  Barcode,   // ← إضافة أيقونة الباركود
} from 'lucide-react';
import { type ApiCategory, listCategories } from '../../lib/api/fabricCategoriesApi';
import {
  type ApiFabricColor,
  type FabricColorPayload,
  createFabricColor,
  listFabricColors,
  toggleFabricColorStatus,
  updateFabricColor,
} from '../../lib/api/fabricColorsApi';
import {
  type ApiFabricItem,
  type FabricItemPayload,
  createFabricItem,
  getFabricItem,
  listFabricItems,
  toggleFabricItemStatus,
  updateFabricItem,
} from '../../lib/api/fabricItemsApi';
import { classifyItems, getSeasonSummary, listPatterns, SEASON_LABELS, SEASON_ORDER, type FabricPattern, type FabricSeason, type SeasonSummaryRow } from '../../lib/api/seasonApi';
import { PatternManager } from './PatternManager';
import {
  type ApiFabricVariant,
  type FabricVariantPayload,
  createFabricVariant,
  listFabricVariants,
  toggleFabricVariantStatus,
  updateFabricVariant,
} from '../../lib/api/fabricVariantsApi';
import { type ApiSupplier, listSuppliers } from '../../lib/api/suppliersApi';
import { parseCompositionLines } from '../../lib/api/cartelaApi';
import { compositionSum, validateCompositionLines, type CartelaCompositionLine } from '../../lib/cartela/careSymbols';
import { useScreenPage, useScreenState } from '../../lib/navState';
import { usePermissions } from '../../hooks/usePermissions';

type Tab = 'items' | 'colors' | 'variants';

const emptyCompositionLine = (): CartelaCompositionLine => ({ percent: 0, fiberTypeId: null, fiberName: '' });

// ─────────────────────────────────────────────────────────────────────────────
// Items Tab
// ─────────────────────────────────────────────────────────────────────────────
function ItemsTab() {
  const { has } = usePermissions(); const canEdit = has('taxonomy.edit'); const canDel = has('taxonomy.delete');
  const { t } = useTranslation('fabricMasterData');
  const [items, setItems] = useState<ApiFabricItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [page, setPage] = useScreenPage('page1', 1);
  const pageSize = 20;
  // التصنيف الموسمي (داخلي): فلتر + تحديد جماعي + إجماليات لكل موسم
  const [seasonFilter, setSeasonFilter] = useState<FabricSeason | ''>('');
  const [patternFilter, setPatternFilter] = useState('');
  const [patterns, setPatterns] = useState<FabricPattern[]>([]);
  const loadPatterns = useCallback(() => { void listPatterns().then(setPatterns).catch(() => setPatterns([])); }, []);
  useEffect(() => { loadPatterns(); }, [loadPatterns]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [seasonSummary, setSeasonSummary] = useState<SeasonSummaryRow[]>([]);
  const [seasonBusy, setSeasonBusy] = useState(false);
  const loadSeasonSummary = useCallback(() => { void getSeasonSummary().then(setSeasonSummary).catch(() => setSeasonSummary([])); }, []);
  useEffect(() => { loadSeasonSummary(); }, [loadSeasonSummary]);
  const applySeason = async (ids: string[], season: FabricSeason) => applyClass(ids, { season });
  const applyClass = async (ids: string[], patch: { season?: FabricSeason; patternId?: string | null }) => {
    if (!ids.length) return;
    setSeasonBusy(true);
    try {
      await classifyItems(ids, patch);
      setItems((prev) => prev.map((x) => (ids.includes(x.id) ? {
        ...x,
        ...(patch.season !== undefined ? { season: patch.season } : {}),
        ...(patch.patternId !== undefined ? { pattern_id: patch.patternId, pattern_name: patch.patternId ? patterns.find((p) => p.id === patch.patternId)?.name ?? null : null } : {}),
      } : x)));
      setSelected(new Set());
      loadSeasonSummary();
    } catch (e) { setError(e instanceof Error ? e.message : 'تعذّر التصنيف'); }
    finally { setSeasonBusy(false); }
  };

  const [categories, setCategories] = useState<ApiCategory[]>([]);
  const [suppliers, setSuppliers] = useState<ApiSupplier[]>([]);

   const [isOpen, setIsOpen] = useState(false);
   const [editTarget, setEditTarget] = useState<ApiFabricItem | null>(null);
  const [form, setForm] = useState<FabricItemPayload>({
    name: '', internal_code: '', supplier_code: '', fabric_type: '', unit: 'meter', notes: '',
    category_id: null, supplier_id: null, design_code: '', design_no: '',
    composition_lines: [emptyCompositionLine()],
  });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [editLoading, setEditLoading] = useState(false);

  const activeCompositionLines = (lines: CartelaCompositionLine[] = []) =>
    lines.filter((line) => line.percent > 0 && line.fiberName.trim());

  const patchCompositionLine = (index: number, patch: Partial<CartelaCompositionLine>) => {
    setForm((f) => ({
      ...f,
      composition_lines: (f.composition_lines ?? []).map((line, i) => (i === index ? { ...line, ...patch } : line)),
    }));
  };
  const addCompositionLine = () => {
    setForm((f) => {
      const lines = f.composition_lines ?? [];
      return lines.length >= 5 ? f : { ...f, composition_lines: [...lines, emptyCompositionLine()] };
    });
  };
  const removeCompositionLine = (index: number) => {
    setForm((f) => {
      const lines = f.composition_lines ?? [];
      if (lines.length <= 1) return { ...f, composition_lines: [emptyCompositionLine()] };
      return { ...f, composition_lines: lines.filter((_, i) => i !== index) };
    });
  };

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const [res, cats, sups] = await Promise.all([
        listFabricItems({ search: search || undefined, season: seasonFilter || undefined, patternId: patternFilter || undefined, page, pageSize }),
        listCategories(),
        listSuppliers({ pageSize: 200 }),
      ]);
      setItems(res.data); setTotal(res.total);
      setCategories(cats); setSuppliers(sups.data);
    } catch (e) { setError(e instanceof Error ? e.message : t('errors.generic')); }
    finally { setLoading(false); }
  }, [search, page, seasonFilter, patternFilter, t]);

  useEffect(() => { load(); }, [load]);

  const openAdd = () => {
    setEditTarget(null);
    setForm({
      name: '', internal_code: '', supplier_code: '', fabric_type: '', unit: 'meter', notes: '',
      category_id: null, supplier_id: null, design_code: '', design_no: '',
      composition_lines: [emptyCompositionLine()],
    });
    setSaveError(null); setIsOpen(true);
  };
  const openEdit = async (it: ApiFabricItem) => {
    setEditTarget(it);
    setForm({
      name: it.name, internal_code: it.internal_code, supplier_code: it.supplier_code,
      fabric_type: it.fabric_type, unit: it.unit, notes: it.notes,
      category_id: it.category_id, supplier_id: it.supplier_id,
      design_code: it.design_code ?? '', design_no: it.design_no ?? '',
      season: it.season ?? 'UNCLASSIFIED',
      pattern_id: it.pattern_id ?? null,
      composition_lines: [emptyCompositionLine()],
    });
    setSaveError(null); setIsOpen(true);
    setEditLoading(true);
    try {
      const full = await getFabricItem(it.id);
      const lines = parseCompositionLines(full.composition_lines);
      setForm((f) => ({
        ...f,
        design_code: full.design_code ?? '',
        design_no: full.design_no ?? '',
        composition_lines: lines.length ? lines : [emptyCompositionLine()],
      }));
    } catch { /* الحقول الأساسية بالأعلى تبقى كافية لو فشل الجلب */ }
    finally { setEditLoading(false); }
  };
  const close = () => { setIsOpen(false); setEditTarget(null); };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const active = activeCompositionLines(form.composition_lines);
    const compositionError = validateCompositionLines(active);
    if (compositionError) { setSaveError(compositionError); return; }
    setSaving(true); setSaveError(null);
    try {
      const payload = { ...form, composition_lines: active };
      if (editTarget) await updateFabricItem(editTarget.id, payload);
      else await createFabricItem(payload);
      close(); load();
    } catch (e) { setSaveError(e instanceof Error ? e.message : t('errors.saveFailed')); }
    finally { setSaving(false); }
  };

  const toggle = async (id: string) => {
    try {
      const r = await toggleFabricItemStatus(id);
      setItems(prev => prev.map(x => x.id === id ? { ...x, is_active: r.is_active } : x));
    } catch { /* no-op */ }
  };

  const totalPages = Math.ceil(total / pageSize);

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex max-w-sm flex-1 basis-[10rem] items-center gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute right-3 top-2.5" />
            <input type="text" placeholder={t('common.searchByNameOrCode')} value={search}
              onChange={e => { setSearch(e.target.value); setPage(1); }}
              className="w-full pr-9 pl-4 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500" />
          </div>
          <button onClick={load} className="p-2 text-slate-500 hover:text-indigo-600 rounded-lg"><RefreshCw className="w-4 h-4" /></button>
        </div>
        <button onClick={openAdd} disabled={!canEdit} title={canEdit ? '' : 'يتطلب صلاحية taxonomy.edit'} className="bg-indigo-600 text-white px-3 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-700 transition text-sm disabled:opacity-40">
          <Plus className="w-4 h-4" /><span>{t('items.addItem')}</span>
        </button>
      </div>

      {error && <p className="mb-3 text-sm text-rose-600 bg-rose-50 p-2 rounded-lg">{error}</p>}

      <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
        <span className="font-bold text-slate-600">الموسم (داخلي):</span>
        {(['', ...SEASON_ORDER] as Array<FabricSeason | ''>).map((s) => (
          <button key={s || 'all'} type="button" onClick={() => { setSeasonFilter(s); setPage(1); setSelected(new Set()); }}
            className={`rounded-full px-3 py-1 font-bold ${seasonFilter === s ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-slate-600 hover:bg-slate-200'}`}>
            {s ? SEASON_LABELS[s] : 'الكل'}
          </button>
        ))}
        <span className="mr-2 font-bold text-slate-600">النمط:</span>
        <select value={patternFilter} onChange={(e) => { setPatternFilter(e.target.value); setPage(1); setSelected(new Set()); }} aria-label="نمط القماش" className="rounded-lg border border-slate-300 bg-white px-2 py-1">
          <option value="">الكل</option>
          <option value="none">غير مصنف</option>
          {patterns.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        {(seasonFilter || patternFilter) && (
          <button type="button" onClick={() => { setSeasonFilter(''); setPatternFilter(''); setPage(1); }} className="rounded-lg bg-slate-800 px-3 py-1 font-bold text-white">عرض الجميع</button>
        )}
        <PatternManager onChanged={loadPatterns} />
        {seasonSummary.map((r) => (
          <span key={r.season} className="rounded-full bg-slate-50 px-3 py-1 text-slate-600 ring-1 ring-slate-200">
            {SEASON_LABELS[r.season]}: {r.items} خامة · {r.rolls} توب · {r.meters.toLocaleString('en', { maximumFractionDigits: 0 })} م · {r.kg.toLocaleString('en', { maximumFractionDigits: 0 })} كغ
            {r.value && r.value.length > 0 && <> · {r.value.map((v) => `${v.amount.toLocaleString('en', { maximumFractionDigits: 0 })} ${v.currency}`).join(' + ')}</>}
          </span>
        ))}
      </div>
      {selected.size > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-indigo-200 bg-indigo-50 p-2 text-sm">
          <span className="font-bold text-indigo-800">المحدد: {selected.size}</span>
          {SEASON_ORDER.map((s) => (
            <button key={s} type="button" disabled={seasonBusy} onClick={() => void applySeason([...selected], s)}
              className="rounded-lg bg-white px-3 py-1 text-xs font-bold text-slate-700 ring-1 ring-slate-300 hover:bg-slate-50 disabled:opacity-50">
              تصنيف المحدد: {SEASON_LABELS[s]}
            </button>
          ))}
          <select disabled={seasonBusy} defaultValue="" aria-label="نمط المحدد"
            onChange={(e) => { const v = e.target.value; if (!v) return; void applyClass([...selected], { patternId: v === 'none' ? null : v }); e.target.value = ''; }}
            className="rounded-lg bg-white px-2 py-1 text-xs ring-1 ring-slate-300">
            <option value="">نمط المحدد…</option>
            <option value="none">غير مصنف</option>
            {patterns.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
          <button type="button" onClick={() => setSelected(new Set())} className="text-xs text-slate-500 hover:underline">إلغاء التحديد</button>
        </div>
      )}

      <div className="cx-table-wrap rounded-xl border border-slate-200">
        <table className="w-full text-right text-sm">
          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-medium">
            <tr>
              <th className="px-3 py-3 w-8">
                <input type="checkbox" aria-label="تحديد الكل" checked={items.length > 0 && items.every((x) => selected.has(x.id))}
                  onChange={(e) => setSelected(e.target.checked ? new Set(items.map((x) => x.id)) : new Set())} />
              </th>
              <th className="px-4 py-3">الموسم</th>
              <th className="px-4 py-3">النمط</th>
              <th className="px-4 py-3">{t('items.colInternalCode')}</th>
              <th className="px-4 py-3">{t('items.colName')}</th>
              <th className="px-4 py-3">{t('items.colType')}</th>
              <th className="px-4 py-3">{t('items.colUnit')}</th>
              <th className="px-4 py-3">{t('items.colCategory')}</th>
              <th className="px-4 py-3">{t('items.colSupplier')}</th>
              <th className="px-4 py-3">{t('items.colStatus')}</th>
              <th className="px-4 py-3"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {loading ? (
              <tr><td colSpan={11} className="py-8 text-center"><Loader2 className="w-5 h-5 animate-spin mx-auto text-slate-400" /></td></tr>
            ) : items.length === 0 ? (
              <tr><td colSpan={11} className="py-8 text-center text-slate-400">{t('items.noItems')}</td></tr>
            ) : items.map(it => (
              <tr key={it.id} className="hover:bg-slate-50/50 bg-white">
                <td className="px-3 py-3">
                  <input type="checkbox" aria-label="تحديد" checked={selected.has(it.id)}
                    onChange={(e) => setSelected((prev) => { const n = new Set(prev); if (e.target.checked) n.add(it.id); else n.delete(it.id); return n; })} />
                </td>
                <td className="px-4 py-3">
                  <select value={it.season ?? 'UNCLASSIFIED'} disabled={seasonBusy} aria-label="الموسم"
                    onChange={(e) => void applySeason([it.id], e.target.value as FabricSeason)}
                    className={`rounded-full border-0 px-2 py-1 text-xs font-bold ${it.season === 'SUMMER' ? 'bg-amber-100 text-amber-800' : it.season === 'WINTER' ? 'bg-sky-100 text-sky-800' : 'bg-slate-100 text-slate-600'}`}>
                    {SEASON_ORDER.map((s) => <option key={s} value={s}>{SEASON_LABELS[s]}</option>)}
                  </select>
                </td>
                <td className="px-4 py-3">
                  <select value={it.pattern_id ?? ''} disabled={seasonBusy} aria-label="نمط القماش"
                    onChange={(e) => void applyClass([it.id], { patternId: e.target.value || null })}
                    className="rounded-full border-0 bg-violet-50 px-2 py-1 text-xs font-bold text-violet-800">
                    <option value="">غير مصنف</option>
                    {patterns.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </td>
                <td className="px-4 py-3 font-mono text-xs text-slate-500">{displayItemCode(it.internal_code, it.supplier_code)}</td>
                <td className="px-4 py-3 font-semibold text-slate-900">{it.name}</td>
                <td className="px-4 py-3 text-slate-600">{it.fabric_type || '—'}</td>
                <td className="px-4 py-3 text-slate-500">{it.unit}</td>
                <td className="px-4 py-3 text-slate-500">{it.category_name || '—'}</td>
                <td className="px-4 py-3 text-slate-500">{it.supplier_name || '—'}</td>
                <td className="px-4 py-3">
                  <button disabled={!canDel} title={canDel ? '' : 'يتطلب صلاحية taxonomy.delete'} onClick={() => toggle(it.id)}
                    className={`px-2.5 py-1 rounded-full text-xs font-bold ${it.is_active ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
                    {it.is_active ? t('common.active') : t('common.inactive')}
                  </button>
                </td>
                <td className="px-4 py-3">
                  <button disabled={!canEdit} title={canEdit ? '' : 'يتطلب صلاحية taxonomy.edit'} onClick={() => openEdit(it)} className="p-1.5 text-slate-400 hover:text-indigo-600 rounded-lg disabled:opacity-30"><Pencil className="w-3.5 h-3.5" /></button>
                  <Link to={`/inventory/taxonomy?itemId=${it.id}`} className="mr-1 rounded border border-indigo-200 px-1.5 py-0.5 text-[11px] font-bold text-indigo-700 hover:bg-indigo-50" title="دمج / نقل / توحيد الأكواد / عرض الأتواب">إدارة التصنيف</Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {totalPages > 1 && (
        <div className="mt-3 flex items-center justify-between text-sm text-slate-600">
          <span>{t('items.totalCount', { count: total })}</span>
          <div className="flex gap-1">
            <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page === 1} className="px-3 py-1.5 rounded-lg border disabled:opacity-40">{t('common.prev')}</button>
            <span className="px-3 py-1.5">{page}/{totalPages}</span>
            <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page === totalPages} className="px-3 py-1.5 rounded-lg border disabled:opacity-40">{t('common.next')}</button>
          </div>
        </div>
      )}

      {isOpen && (
        <div className="fixed inset-0 bg-slate-900/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-lg overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 flex justify-between items-center">
              <h3 className="font-bold text-lg">{editTarget ? t('items.editTitle') : t('items.addTitle')}</h3>
              <button onClick={close}><X className="w-5 h-5 text-slate-400" /></button>
            </div>
            <form onSubmit={save} className="p-6 space-y-4">
              {saveError && <p className="text-sm text-rose-600 bg-rose-50 p-2 rounded-lg">{saveError}</p>}
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('items.nameLabel')}</label>
                  <input required type="text" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('items.internalCodeLabel')}</label>
                  <input required type="text" value={form.internal_code} onChange={e => setForm(f => ({ ...f, internal_code: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" dir="ltr" />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('items.typeLabel')}</label>
                  <input type="text" value={form.fabric_type || ''} onChange={e => setForm(f => ({ ...f, fabric_type: e.target.value }))}
                    placeholder={t('items.typePlaceholder')} className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('items.unitLabel')}</label>
                  <select value={form.unit} onChange={e => setForm(f => ({ ...f, unit: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white focus:ring-2 focus:ring-indigo-500 focus:outline-none">
                    <option value="meter">{t('units.meter')}</option>
                    <option value="yard">{t('units.yard')}</option>
                    <option value="kg">{t('units.kg')}</option>
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('items.categoryLabel')}</label>
                  <select value={form.category_id || ''} onChange={e => setForm(f => ({ ...f, category_id: e.target.value || null }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white focus:ring-2 focus:ring-indigo-500 focus:outline-none">
                    <option value="">{t('items.noCategoryOption')}</option>
                    {categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('items.supplierLabel')}</label>
                  <SmartPartySearch options={suppliers} selectedId={form.supplier_id || ''} onSelect={(id: string) => { setForm(f => ({ ...f, supplier_id: id || null })); }} placeholder={t('items.noSupplierOption')} className="min-w-[180px]" />
                </div>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">{t('items.supplierCodeLabel')}</label>
                <input type="text" value={form.supplier_code || ''} onChange={e => setForm(f => ({ ...f, supplier_code: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" dir="ltr" />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">الموسم (داخلي)</label>
                <select value={form.season ?? 'UNCLASSIFIED'} onChange={e => setForm(f => ({ ...f, season: e.target.value as FabricSeason }))}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white focus:ring-2 focus:ring-indigo-500 focus:outline-none">
                  {SEASON_ORDER.map((s) => <option key={s} value={s}>{SEASON_LABELS[s]}</option>)}
                </select>
                <label className="block text-sm font-medium text-slate-700 mb-1 mt-3">نمط القماش (داخلي)</label>
                <select value={form.pattern_id ?? ''} onChange={e => setForm(f => ({ ...f, pattern_id: e.target.value || null }))}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white focus:ring-2 focus:ring-indigo-500 focus:outline-none">
                  <option value="">غير مصنف</option>
                  {patterns.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('items.designCodeLabel')}</label>
                  <input type="text" value={form.design_code || ''} onChange={e => setForm(f => ({ ...f, design_code: e.target.value }))}
                    placeholder={t('items.designCodePlaceholder')}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" dir="ltr" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('items.designNoLabel')}</label>
                  <input type="text" value={form.design_no || ''} onChange={e => setForm(f => ({ ...f, design_no: e.target.value }))}
                    placeholder={t('items.designNoPlaceholder')}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" dir="ltr" />
                </div>
              </div>

              <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium text-slate-700">{t('items.compositionLabel')}</span>
                  {editLoading ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-slate-400" />
                  ) : (
                    <span className={`text-xs font-bold px-2 py-0.5 rounded-full ${
                      activeCompositionLines(form.composition_lines).length === 0
                        ? 'bg-slate-200 text-slate-600'
                        : compositionSum(activeCompositionLines(form.composition_lines)) === 100
                          ? 'bg-emerald-100 text-emerald-700'
                          : 'bg-rose-100 text-rose-700'
                    }`}>
                      {t('items.compositionTotal', { value: compositionSum(activeCompositionLines(form.composition_lines)) })}
                    </span>
                  )}
                </div>
                <div className="space-y-2">
                  {(form.composition_lines ?? []).map((line, index) => (
                    <div key={index} className="grid grid-cols-[88px_1fr_auto] gap-2 items-center">
                      <input type="number" min={0} max={100} step={1} value={line.percent || ''}
                        onChange={e => patchCompositionLine(index, { percent: Math.round(Number(e.target.value)) || 0 })}
                        placeholder="%"
                        className="w-full px-2 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" dir="ltr" />
                      <input type="text" value={line.fiberName}
                        onChange={e => patchCompositionLine(index, { fiberName: e.target.value })}
                        placeholder={t('items.fiberNamePlaceholder')}
                        className="w-full px-2 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" dir="ltr" />
                      <button type="button" onClick={() => removeCompositionLine(index)}
                        className="px-2 py-2 border border-rose-200 text-rose-600 rounded-lg text-xs font-bold hover:bg-rose-50">
                        {t('items.removeLine')}
                      </button>
                    </div>
                  ))}
                </div>
                {(form.composition_lines ?? []).length < 5 && (
                  <button type="button" onClick={addCompositionLine}
                    className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-bold text-indigo-700 hover:bg-indigo-100">
                    <Plus className="w-3.5 h-3.5" />{t('items.addCompositionLine')}
                  </button>
                )}
              </div>

              <div className="pt-2 flex justify-end gap-3">
                <button type="button" onClick={close} className="px-4 py-2 border border-slate-300 text-slate-700 rounded-lg text-sm">{t('common.cancel')}</button>
                <button type="submit" disabled={saving} className="px-4 py-2 bg-indigo-600 text-white rounded-lg text-sm flex items-center gap-2 disabled:opacity-60">
                  {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                  {editTarget ? t('common.save') : t('common.add')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Colors Tab
// ─────────────────────────────────────────────────────────────────────────────
function ColorsTab() {
  const { has } = usePermissions(); const canEdit = has('taxonomy.edit'); const canDel = has('taxonomy.delete');
  const { t } = useTranslation('fabricMasterData');
  const [colors, setColors] = useState<ApiFabricColor[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [page, setPage] = useScreenPage('page2', 1);
  const pageSize = 20;

  const [isOpen, setIsOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ApiFabricColor | null>(null);
  const [form, setForm] = useState<FabricColorPayload>({ name_ar: '', name_tr: '', color_code: '', supplier_color_code: '', hex_color: '', notes: '' });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const res = await listFabricColors({ search: search || undefined, page, pageSize });
      setColors(res.data); setTotal(res.total);
    } catch (e) { setError(e instanceof Error ? e.message : t('errors.generic')); }
    finally { setLoading(false); }
  }, [search, page, t]);

  useEffect(() => { load(); }, [load]);

  const openAdd = () => {
    setEditTarget(null);
    setForm({ name_ar: '', name_tr: '', color_code: '', supplier_color_code: '', hex_color: '', notes: '' });
    setSaveError(null); setIsOpen(true);
  };
  const openEdit = (c: ApiFabricColor) => {
    setEditTarget(c);
    setForm({ name_ar: c.name_ar, name_tr: c.name_tr, color_code: c.color_code, supplier_color_code: c.supplier_color_code, hex_color: c.hex_color || '', notes: c.notes });
    setSaveError(null); setIsOpen(true);
  };
  const close = () => { setIsOpen(false); setEditTarget(null); };

  const save = async (e: React.FormEvent) => {
    e.preventDefault(); setSaving(true); setSaveError(null);
    try {
      if (editTarget) await updateFabricColor(editTarget.id, form);
      else await createFabricColor(form);
      close(); load();
    } catch (e) { setSaveError(e instanceof Error ? e.message : t('errors.saveFailed')); }
    finally { setSaving(false); }
  };

  const toggle = async (id: string) => {
    try {
      const r = await toggleFabricColorStatus(id);
      setColors(prev => prev.map(x => x.id === id ? { ...x, is_active: r.is_active } : x));
    } catch { /* no-op */ }
  };

  const totalPages = Math.ceil(total / pageSize);

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex max-w-sm flex-1 basis-[10rem] items-center gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute right-3 top-2.5" />
            <input type="text" placeholder={t('common.searchByNameOrCode')} value={search}
              onChange={e => { setSearch(e.target.value); setPage(1); }}
              className="w-full pr-9 pl-4 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500" />
          </div>
          <button onClick={load} className="p-2 text-slate-500 hover:text-indigo-600 rounded-lg"><RefreshCw className="w-4 h-4" /></button>
        </div>
        <button onClick={openAdd} disabled={!canEdit} title={canEdit ? '' : 'يتطلب صلاحية taxonomy.edit'} className="bg-indigo-600 text-white px-3 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-700 transition text-sm disabled:opacity-40">
          <Plus className="w-4 h-4" /><span>{t('colors.addColor')}</span>
        </button>
      </div>

      {error && <p className="mb-3 text-sm text-rose-600 bg-rose-50 p-2 rounded-lg">{error}</p>}

      <div className="cx-table-wrap rounded-xl border border-slate-200">
        <table className="w-full text-right text-sm">
          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-medium">
            <tr>
              <th className="px-4 py-3">{t('colors.colColor')}</th>
              <th className="px-4 py-3">{t('colors.colNameAr')}</th>
              <th className="px-4 py-3">{t('colors.colNameTr')}</th>
              <th className="px-4 py-3">{t('colors.colColorCode')}</th>
              <th className="px-4 py-3">{t('colors.colSupplierCode')}</th>
              <th className="px-4 py-3">{t('colors.colStatus')}</th>
              <th className="px-4 py-3"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {loading ? (
              <tr><td colSpan={7} className="py-8 text-center"><Loader2 className="w-5 h-5 animate-spin mx-auto text-slate-400" /></td></tr>
            ) : colors.length === 0 ? (
              <tr><td colSpan={7} className="py-8 text-center text-slate-400">{t('colors.noColors')}</td></tr>
            ) : colors.map(c => (
              <tr key={c.id} className="hover:bg-slate-50/50 bg-white">
                <td className="px-4 py-3">
                  <div className="w-6 h-6 rounded-full border border-slate-200 shadow-sm"
                    style={{ background: c.hex_color || '#e2e8f0' }} title={c.hex_color || ''} />
                </td>
                <td className="px-4 py-3 font-semibold text-slate-900">{c.name_ar}</td>
                <td className="px-4 py-3 text-slate-600">{c.name_tr || '—'}</td>
                <td className="px-4 py-3 font-mono text-xs text-slate-500">{c.color_code}</td>
                <td className="px-4 py-3 text-slate-500">{c.supplier_color_code || '—'}</td>
                <td className="px-4 py-3">
                  <button disabled={!canDel} title={canDel ? '' : 'يتطلب صلاحية taxonomy.delete'} onClick={() => toggle(c.id)}
                    className={`px-2.5 py-1 rounded-full text-xs font-bold ${c.is_active ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
                    {c.is_active ? t('common.active') : t('common.inactive')}
                  </button>
                </td>
                <td className="px-4 py-3">
                  <button disabled={!canEdit} title={canEdit ? '' : 'يتطلب صلاحية taxonomy.edit'} onClick={() => openEdit(c)} className="p-1.5 text-slate-400 hover:text-indigo-600 rounded-lg disabled:opacity-30"><Pencil className="w-3.5 h-3.5" /></button>
                  <Link to={`/inventory/taxonomy?q=${encodeURIComponent(c.name_ar ?? '')}`} className="mr-1 rounded border border-indigo-200 px-1.5 py-0.5 text-[11px] font-bold text-indigo-700 hover:bg-indigo-50" title="دمج / حذف الكود الزائد / نقل الأتواب">إدارة التصنيف</Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {totalPages > 1 && (
        <div className="mt-3 flex items-center justify-between text-sm text-slate-600">
          <span>{t('colors.totalCount', { count: total })}</span>
          <div className="flex gap-1">
            <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page === 1} className="px-3 py-1.5 rounded-lg border disabled:opacity-40">{t('common.prev')}</button>
            <span className="px-3 py-1.5">{page}/{totalPages}</span>
            <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page === totalPages} className="px-3 py-1.5 rounded-lg border disabled:opacity-40">{t('common.next')}</button>
          </div>
        </div>
      )}

      {isOpen && (
        <div className="fixed inset-0 bg-slate-900/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 flex justify-between items-center">
              <h3 className="font-bold text-lg">{editTarget ? t('colors.editTitle') : t('colors.addTitle')}</h3>
              <button onClick={close}><X className="w-5 h-5 text-slate-400" /></button>
            </div>
            <form onSubmit={save} className="p-6 space-y-4">
              {saveError && <p className="text-sm text-rose-600 bg-rose-50 p-2 rounded-lg">{saveError}</p>}
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('colors.nameArLabel')}</label>
                  <input required type="text" value={form.name_ar} onChange={e => setForm(f => ({ ...f, name_ar: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('colors.nameTrLabel')}</label>
                  <input type="text" value={form.name_tr || ''} onChange={e => setForm(f => ({ ...f, name_tr: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('colors.colorCodeLabel')}</label>
                  <input type="text" placeholder="اختياري — يُترك فارغاً إن لم يكن للّون كود تجاري" value={form.color_code} onChange={e => setForm(f => ({ ...f, color_code: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" dir="ltr" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('items.supplierCodeLabel')}</label>
                  <input type="text" value={form.supplier_color_code || ''} onChange={e => setForm(f => ({ ...f, supplier_color_code: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" dir="ltr" />
                </div>
              </div>
              <div className="flex items-end gap-3">
                <div className="flex-1">
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('colors.hexColorLabel')}</label>
                  <input type="text" value={form.hex_color || ''} onChange={e => setForm(f => ({ ...f, hex_color: e.target.value }))}
                    placeholder="#RRGGBB"
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" dir="ltr" />
                </div>
                {form.hex_color && /^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/.test(form.hex_color) && (
                  <div className="w-10 h-10 rounded-lg border border-slate-300 shadow-sm mb-0.5 shrink-0"
                    style={{ background: form.hex_color }} />
                )}
              </div>
              <div className="pt-2 flex justify-end gap-3">
                <button type="button" onClick={close} className="px-4 py-2 border border-slate-300 text-slate-700 rounded-lg text-sm">{t('common.cancel')}</button>
                <button type="submit" disabled={saving} className="px-4 py-2 bg-indigo-600 text-white rounded-lg text-sm flex items-center gap-2 disabled:opacity-60">
                  {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                  {editTarget ? t('common.save') : t('common.add')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Variants Tab
// ─────────────────────────────────────────────────────────────────────────────
interface VariantsTabProps {
  onOpenBulkBarcode: () => void;
}

function VariantsTab({ onOpenBulkBarcode }: VariantsTabProps) {
  const { has } = usePermissions(); const canEdit = has('taxonomy.edit');
  const { t } = useTranslation('fabricMasterData');
  const [variants, setVariants] = useState<ApiFabricVariant[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [page, setPage] = useScreenPage('page3', 1);
  const pageSize = 20;

  const [fabricItems, setFabricItems] = useState<ApiFabricItem[]>([]);
  const [fabricColors, setFabricColors] = useState<ApiFabricColor[]>([]);

  const [isOpen, setIsOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ApiFabricVariant | null>(null);
  const [form, setForm] = useState<FabricVariantPayload>({ item_id: '', color_id: '', variant_code: '', width_cm: null, gsm: null });
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const [res, items, colors] = await Promise.all([
        listFabricVariants({ search: search || undefined, page, pageSize }),
        listFabricItems({ pageSize: 200 }),
        listFabricColors({ pageSize: 200 }),
      ]);
      setVariants(res.data); setTotal(res.total);
      setFabricItems(items.data); setFabricColors(colors.data);
    } catch (e) { setError(e instanceof Error ? e.message : t('errors.generic')); }
    finally { setLoading(false); }
  }, [search, page, t]);

  useEffect(() => { load(); }, [load]);

  const openAdd = () => {
    setEditTarget(null);
    setForm({ item_id: fabricItems[0]?.id || '', color_id: fabricColors[0]?.id || '', variant_code: '', width_cm: null, gsm: null });
    setSaveError(null); setIsOpen(true);
  };
  const openEdit = (v: ApiFabricVariant) => {
    setEditTarget(v);
    setForm({ item_id: v.item_id, color_id: v.color_id, variant_code: v.variant_code, width_cm: v.width_cm, gsm: v.gsm });
    setSaveError(null); setIsOpen(true);
  };
  const close = () => { setIsOpen(false); setEditTarget(null); };

  const save = async (e: React.FormEvent) => {
    e.preventDefault(); setSaving(true); setSaveError(null);
    try {
      if (editTarget) await updateFabricVariant(editTarget.id, form);
      else await createFabricVariant(form);
      close(); load();
    } catch (e) { setSaveError(e instanceof Error ? e.message : t('errors.saveFailed')); }
    finally { setSaving(false); }
  };

  const toggle = async (id: string) => {
    try {
      const r = await toggleFabricVariantStatus(id);
      setVariants(prev => prev.map(x => x.id === id ? { ...x, is_active: r.is_active } : x));
    } catch { /* no-op */ }
  };

  const totalPages = Math.ceil(total / pageSize);

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex max-w-sm flex-1 basis-[10rem] items-center gap-3">
          <div className="relative flex-1">
            <Search className="w-4 h-4 text-slate-400 absolute right-3 top-2.5" />
            <input type="text" placeholder={t('variants.searchPlaceholder')} value={search}
              onChange={e => { setSearch(e.target.value); setPage(1); }}
              className="w-full pr-9 pl-4 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500" />
          </div>
          <button onClick={load} className="p-2 text-slate-500 hover:text-indigo-600 rounded-lg"><RefreshCw className="w-4 h-4" /></button>
        </div>
        <button onClick={openAdd} disabled={!canEdit} title={canEdit ? '' : 'يتطلب صلاحية taxonomy.edit'} className="bg-indigo-600 text-white px-3 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-700 transition text-sm disabled:opacity-40">
          <Plus className="w-4 h-4" /><span>{t('variants.addVariant')}</span>
        </button>
      </div>

      {error && <p className="mb-3 text-sm text-rose-600 bg-rose-50 p-2 rounded-lg">{error}</p>}

      <div className="cx-table-wrap rounded-xl border border-slate-200">
        <table className="w-full text-right text-sm">
          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 font-medium">
            <tr>
              <th className="px-4 py-3">{t('variants.colVariantCode')}</th>
              <th className="px-4 py-3">{t('variants.colMaterial')}</th>
              <th className="px-4 py-3">{t('variants.colColor')}</th>
              <th className="px-4 py-3">{t('variants.colWidthCm')}</th>
              <th className="px-4 py-3">{t('variants.colGsm')}</th>
              <th className="px-4 py-3">{t('variants.colStatus')}</th>
              <th className="px-4 py-3"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {loading ? (
              <tr><td colSpan={7} className="py-8 text-center"><Loader2 className="w-5 h-5 animate-spin mx-auto text-slate-400" /></td></tr>
            ) : variants.length === 0 ? (
              <tr><td colSpan={7} className="py-8 text-center text-slate-400">{t('variants.noVariants')}</td></tr>
            ) : variants.map(v => (
              <tr key={v.id} className="hover:bg-slate-50/50 bg-white">
                <td className="px-4 py-3 font-mono text-xs text-slate-500">{v.variant_code}</td>
                <td className="px-4 py-3 text-slate-900">{v.item_name || '—'}</td>
                <td className="px-4 py-3">
         <div className="flex items-center gap-2">
           <div className="relative flex-1 max-w-sm">
             <input type="text" placeholder={t('common.searchByNameOrCode')} value={search}
               onChange={e => { setSearch(e.target.value); setPage(1); }}
               className="w-full pr-9 pl-4 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500" />
           </div>
           <button onClick={load} className="p-2 text-slate-500 hover:text-indigo-600 rounded-lg"><RefreshCw className="w-4 h-4" /></button>
           <button onClick={openAdd} disabled={!canEdit} title={canEdit ? '' : 'يتطلب صلاحية taxonomy.edit'} className="bg-indigo-600 text-white px-3 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-700 transition text-sm disabled:opacity-40">
             <Plus className="w-4 h-4" /><span>{t('items.addItem')}</span>
           </button>
           <button onClick={onOpenBulkBarcode} className="bg-emerald-600 text-white px-3 py-2 rounded-lg flex items-center gap-2 hover:bg-emerald-700 transition text-sm">
             <Barcode className="w-4 h-4" /><span>{t('variants.bulkBarcodeGenerate')}</span>
           </button>
         </div>
                </td>
                <td className="px-4 py-3 text-slate-600">{v.width_cm ?? '—'}</td>
                <td className="px-4 py-3 text-slate-600">{v.gsm ?? '—'}</td>
                <td className="px-4 py-3">
                  <button onClick={() => toggle(v.id)}
                    className={`px-2.5 py-1 rounded-full text-xs font-bold ${v.is_active ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>
                    {v.is_active ? t('common.active') : t('common.inactive')}
                  </button>
                </td>
                <td className="px-4 py-3">
                  <button onClick={() => openEdit(v)} className="p-1.5 text-slate-400 hover:text-indigo-600 rounded-lg"><Pencil className="w-3.5 h-3.5" /></button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {totalPages > 1 && (
        <div className="mt-3 flex items-center justify-between text-sm text-slate-600">
          <span>{t('variants.totalCount', { count: total })}</span>
          <div className="flex gap-1">
            <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page === 1} className="px-3 py-1.5 rounded-lg border disabled:opacity-40">{t('common.prev')}</button>
            <span className="px-3 py-1.5">{page}/{totalPages}</span>
            <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page === totalPages} className="px-3 py-1.5 rounded-lg border disabled:opacity-40">{t('common.next')}</button>
          </div>
        </div>
      )}

      {isOpen && (
        <div className="fixed inset-0 bg-slate-900/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-md overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 flex justify-between items-center">
              <h3 className="font-bold text-lg">{editTarget ? t('variants.editTitle') : t('variants.addTitle')}</h3>
              <button onClick={close}><X className="w-5 h-5 text-slate-400" /></button>
            </div>
            <form onSubmit={save} className="p-6 space-y-4">
              {saveError && <p className="text-sm text-rose-600 bg-rose-50 p-2 rounded-lg">{saveError}</p>}
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">{t('variants.variantCodeLabel')}</label>
                <input required type="text" value={form.variant_code} onChange={e => setForm(f => ({ ...f, variant_code: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" dir="ltr" />
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('variants.materialLabel')}</label>
                  <select required value={form.item_id} onChange={e => setForm(f => ({ ...f, item_id: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white focus:ring-2 focus:ring-indigo-500 focus:outline-none">
                    <option value="">{t('variants.chooseMaterialOption')}</option>
                    {fabricItems.map(it => <option key={it.id} value={it.id}>{it.name}</option>)}
                  </select>
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('variants.colorLabel')}</label>
                  <select required value={form.color_id} onChange={e => setForm(f => ({ ...f, color_id: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white focus:ring-2 focus:ring-indigo-500 focus:outline-none">
                    <option value="">{t('variants.chooseColorOption')}</option>
                    {fabricColors.map(c => <option key={c.id} value={c.id}>{c.name_ar}</option>)}
                  </select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('variants.widthLabel')}</label>
                  <input type="number" min="0" step="0.01"
                    value={form.width_cm ?? ''} onChange={e => setForm(f => ({ ...f, width_cm: e.target.value ? parseFloat(e.target.value) : null }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" dir="ltr" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">GSM</label>
                  <input type="number" min="0" step="0.01"
                    value={form.gsm ?? ''} onChange={e => setForm(f => ({ ...f, gsm: e.target.value ? parseFloat(e.target.value) : null }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" dir="ltr" />
                </div>
              </div>
              <div className="pt-2 flex justify-end gap-3">
                <button type="button" onClick={close} className="px-4 py-2 border border-slate-300 text-slate-700 rounded-lg text-sm">{t('common.cancel')}</button>
                <button type="submit" disabled={saving} className="px-4 py-2 bg-indigo-600 text-white rounded-lg text-sm flex items-center gap-2 disabled:opacity-60">
                  {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                  {editTarget ? t('common.save') : t('common.add')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// Main Page
// ─────────────────────────────────────────────────────────────────────────────

 // ─────────────────────────────────────────────────────────────────────────────
 // Bulk Barcode Modal Component
 // ─────────────────────────────────────────────────────────────────────────────

 interface BulkBarcodeModalProps {
   open: boolean;
   onClose: () => void;
   onSuccess: () => void;
 }

 // `ApiFabricItem` لا يصرّح بحقل `barcode` في الواجهة الحالية، لكنه موجود على
 // الـ backend ويُرجعه عند توفره. نستخدم نوعًا موسّعًا محليًا حتى يبقى ضبط
 // TypeScript صارمًا دون تعطيل المنطق.
 type FabricItemWithBarcode = ApiFabricItem & { barcode?: string | null };

 function getErrorMessage(err: unknown, fallback: string): string {
   if (err && typeof err === 'object' && 'message' in err) {
     const msg = (err as { message?: unknown }).message;
     if (typeof msg === 'string' && msg.length > 0) return msg;
   }
   return fallback;
 }

 function BulkBarcodeModal({ open, onClose, onSuccess }: BulkBarcodeModalProps) {
   const { t } = useTranslation('fabricMasterData');
   const [itemsWithoutBarcode, setItemsWithoutBarcode] = useState<FabricItemWithBarcode[]>([]);
   const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
   const [loading, setLoading] = useState(false);
   const [generating, setGenerating] = useState(false);
   const [error, setError] = useState<string | null>(null);

   useEffect(() => {
     if (!open) return;
     const fetchItems = async () => {
       setLoading(true);
       setError(null);
       try {
         const res = await listFabricItems({ pageSize: 10000, status: 'active' });
         const withoutBarcode = (res.data as FabricItemWithBarcode[]).filter((item) => {
           const bc = item.barcode;
           return !bc || bc.trim() === '';
         });
         setItemsWithoutBarcode(withoutBarcode);
       } catch (err: unknown) {
         setError(getErrorMessage(err, t('bulkBarcode.loadFailed')));
       } finally {
         setLoading(false);
       }
     };
     fetchItems();
   }, [open, t]);

   const toggleSelect = (id: string) => {
     setSelectedIds(prev => {
       const next = new Set(prev);
       if (next.has(id)) next.delete(id);
       else next.add(id);
       return next;
     });
   };

   const selectAll = () => {
     if (selectedIds.size === itemsWithoutBarcode.length) {
       setSelectedIds(new Set());
     } else {
       setSelectedIds(new Set(itemsWithoutBarcode.map(it => it.id)));
     }
   };

   const generateAndSave = async () => {
     if (selectedIds.size === 0) return;
     setGenerating(true);
     setError(null);
     try {
       for (const item of itemsWithoutBarcode.filter(it => selectedIds.has(it.id))) {
         const newBarcode = `AUTO-${item.id.slice(0, 8)}`;
         // `barcode` ليس مُعلنًا في `FabricItemPayload` لكنه مدعوم على الـ backend.
         await updateFabricItem(
           item.id,
           { barcode: newBarcode } as unknown as Parameters<typeof updateFabricItem>[1],
         );
       }
       onSuccess();
       onClose();
     } catch (err: unknown) {
       setError(getErrorMessage(err, t('bulkBarcode.saveFailed')));
     } finally {
       setGenerating(false);
     }
   };

   if (!open) return null;

   return (
     <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
       <div className="bg-white rounded-xl shadow-xl w-full max-w-3xl" dir="rtl">
         <div className="p-5 border-b border-slate-200 flex justify-between items-center">
           <div>
             <h3 className="font-bold text-lg text-slate-900">{t('bulkBarcode.title')}</h3>
             <p className="text-xs text-slate-500 mt-1">{t('bulkBarcode.itemsWithoutBarcodeCount', { count: itemsWithoutBarcode.length })}</p>
           </div>
           <button onClick={onClose} className="p-2 hover:bg-slate-100 rounded-lg"><X className="w-5 h-5 text-slate-400" /></button>
         </div>

         <div className="p-5 max-h-[60vh] overflow-y-auto">
           {error && <p className="mb-3 text-sm text-rose-600 bg-rose-50 p-2 rounded-lg">{error}</p>}

           {loading ? (
             <div className="py-8 text-center text-slate-500"><Loader2 className="w-5 h-5 animate-spin mx-auto" /></div>
           ) : itemsWithoutBarcode.length === 0 ? (
             <p className="py-8 text-center text-slate-500">{t('bulkBarcode.allHaveBarcode')}</p>
           ) : (
             <>
               <div className="mb-3 flex items-center gap-2">
                 <button onClick={selectAll} className="text-xs px-3 py-1.5 bg-slate-100 hover:bg-slate-200 rounded-lg">
                   {selectedIds.size === itemsWithoutBarcode.length ? t('bulkBarcode.deselectAll') : t('bulkBarcode.selectAll')}
                 </button>
                 <span className="text-xs text-slate-500">{t('bulkBarcode.selectedOfTotal', { selected: selectedIds.size, total: itemsWithoutBarcode.length })}</span>
               </div>
               <table className="w-full text-sm border border-slate-200 rounded-lg overflow-hidden">
                 <thead className="bg-slate-50">
                   <tr>
                     <th className="px-4 py-2 w-12 text-center">✓</th>
                     <th className="px-4 py-2 text-right">{t('items.colInternalCode')}</th>
                     <th className="px-4 py-2 text-right">{t('bulkBarcode.colItemName')}</th>
                     <th className="px-4 py-2 text-right">{t('items.colType')}</th>
                   </tr>
                 </thead>
                 <tbody className="divide-y divide-slate-100">
                   {itemsWithoutBarcode.map(item => (
                     <tr key={item.id} className={`hover:bg-slate-50 cursor-pointer ${selectedIds.has(item.id) ? 'bg-indigo-50/50' : ''}`}
                       onClick={() => toggleSelect(item.id)}>
                       <td className="px-4 py-2 text-center">
                         <input
                           type="checkbox"
                           checked={selectedIds.has(item.id)}
                           onChange={() => toggleSelect(item.id)}
                           onClick={e => e.stopPropagation()}
                         />
                       </td>
                       <td className="px-4 py-2 font-mono text-xs text-slate-600">{displayItemCode(item.internal_code, (item as { supplier_code?: string | null }).supplier_code)}</td>
                       <td className="px-4 py-2 font-bold text-slate-900">{item.name}</td>
                       <td className="px-4 py-2 text-slate-600">{item.fabric_type}</td>
                     </tr>
                   ))}
                 </tbody>
               </table>
             </>
           )}
         </div>

         <div className="p-5 border-t border-slate-200 flex justify-between">
           <button onClick={onClose} className="px-4 py-2 border border-slate-300 text-slate-700 rounded-lg hover:bg-slate-50">{t('common.cancel')}</button>
           <button
             onClick={generateAndSave}
             disabled={generating || selectedIds.size === 0}
             className="px-5 py-2 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 disabled:opacity-50 flex items-center gap-2"
           >
             {generating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Barcode className="w-4 h-4" />}
             {t('bulkBarcode.generateAndSave', { count: selectedIds.size })}
           </button>
         </div>
       </div>
     </div>
   );
 }

 export const FabricMasterData = () => {
   const { t } = useTranslation('fabricMasterData');
   const TABS: { id: Tab; label: string; icon: React.ReactNode }[] = [
     { id: 'items', label: t('tabs.items'), icon: <Shirt className="w-4 h-4" /> },
     { id: 'colors', label: t('tabs.colors'), icon: <Palette className="w-4 h-4" /> },
     { id: 'variants', label: t('tabs.variants'), icon: <Shapes className="w-4 h-4" /> },
   ];
   const [activeTab, setActiveTab] = useScreenState<Tab>('activeTab', 'items');
   const [, setRefreshKey] = useState(0);
   const [showBulkBarcodeModal, setShowBulkBarcodeModal] = useState(false);

   const load = useCallback(() => {
     setRefreshKey(k => k + 1);
   }, []);

   const handleBulkSuccess = () => {
     load(); // Reload items table
   };

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold text-slate-900">{t('page.title')}</h2>
          <p className="text-slate-500 mt-1">{t('page.subtitle')}</p>
        </div>
        <Link to="/inventory/taxonomy" data-testid="open-taxonomy-manager"
          className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-black text-white shadow hover:bg-indigo-700">
          إدارة التصنيف — تعديل / دمج / نقل أتواب / قرارات التعارض
        </Link>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm">
        <div className="cx-tab-row border-b border-slate-200 px-1 pt-1">
          {TABS.map(tab => (
            <button key={tab.id} onClick={() => setActiveTab(tab.id)}
              className={`flex items-center gap-1.5 sm:gap-2 px-3 sm:px-6 py-2.5 sm:py-4 text-sm font-semibold transition border-b-2 -mb-px
                ${activeTab === tab.id
                  ? 'border-indigo-600 text-indigo-700 bg-indigo-50/50'
                  : 'border-transparent text-slate-600 hover:text-slate-900 hover:bg-slate-50'}`}>
              {tab.icon}{tab.label}
            </button>
          ))}
        </div>
        <div className="p-3 sm:p-6">
          {activeTab === 'items' && <ItemsTab />}
          {activeTab === 'colors' && <ColorsTab />}
          {activeTab === 'variants' && (
            <VariantsTab onOpenBulkBarcode={() => setShowBulkBarcodeModal(true)} />
          )}
         </div>
       </div>

       {/* Bulk Barcode Modal */}
       <BulkBarcodeModal
         open={showBulkBarcodeModal}
         onClose={() => setShowBulkBarcodeModal(false)}
         onSuccess={handleBulkSuccess}
       />
     </div>
   );
 };
