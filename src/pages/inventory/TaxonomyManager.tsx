import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { exportHtmlToExcel } from '../../lib/excelExport';
import { fmtDateTime } from '../../lib/dateFormat';
import { useSearchParams } from 'react-router-dom';
import { displayItemCode } from '../../lib/importDisplay';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronLeft, Loader2, RotateCcw } from 'lucide-react';
import {
  taxonomyApi, type MergePreview, type RelinkPreviewData, type InfoState, type CorrectionPlan, type Finding, type Operation, type RollRow, type TreeRow, type StageFilter, type ReclassPreview,
} from '../../lib/api/taxonomyApi';
import { listWarehouses } from '../../lib/api/warehousesApi';
import { SearchSelect } from './taxonomy/SearchSelect';
import { InfoCard, BeforeAfterBox, stateBadge } from './taxonomy/InfoCard';
import { ConflictsTab } from './taxonomy/ConflictsTab';
import { ReconcileReviewTab } from './taxonomy/ReconcileReviewTab';
import { useScreenState } from '../../lib/navState';
import { DEFAULT_COLOR_SORT_MODE, sortColorEntries, type ColorSortMode } from '../../lib/cartela/colorCodeSort';
import { ColorSortSelect } from '../../components/cartela/ColorSortSelect';
import { notifyTaxonomyChanged } from '../../lib/api/fabricCategoriesApi';

type Tab = 'tree' | 'audit' | 'conflicts' | 'reconcile' | 'correction' | 'reclass' | 'log';
type Action =
  | { kind: 'edit-item'; itemId: string; name: string; code: string }
  | { kind: 'edit-color'; colorId: string; itemId: string; nameAr: string; code: string }
  | { kind: 'merge-item'; itemId: string; name: string }
  | { kind: 'merge-color'; colorId: string; itemId: string; name: string }
  | { kind: 'move-rolls'; itemId: string; colorId: string | null }
  | { kind: 'deactivate'; entity: 'item' | 'color'; id: string; name: string };

const KIND_LABEL: Record<string, string> = {
  ITEM_SAME_NAME_CODE: 'خامتان متطابقتان (اسم+كود)', ITEM_SAME_NAME_DIFF_CODE: 'نفس الاسم بكود مختلف', ITEM_PREFIX_CODE: 'كودان متداخلان',
  ITEM_FORMAT_ONLY_CODE: 'اختلاف تنسيق الكود فقط', ITEM_SIMILAR_NAME: 'أسماء متقاربة', COLOR_MULTI_CODES: 'لون بعدة أكواد',
  CODE_MULTI_COLORS: 'كود لعدة ألوان', UNUSED_ITEM: 'خامة بلا أتواب', UNUSED_COLOR: 'لون بلا أتواب',
};
import { exportPrintHtmlToPdf } from '../../lib/printing/documentPrint';
import { renderTaxonomyTreeA4Html } from '../../lib/printing/renderTaxonomyTreeA4';
const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });
const itemCode = (r: TreeRow) => displayItemCode(r.internal_code, r.supplier_code) || '—'; // الكود التجاري فقط؛ المعرّف التقني لا يُعرض

const PLAN_LABEL: Record<string, string> = {
  ALREADY_RAW: 'خام بالفعل — لا تغيير',
  SET_ITEM_STAGE: 'تعيين نوع الخامة «خام» (دون مس الأتواب)',
  MOVE_TO_EXISTING_RAW_TWIN: 'نقل أتواب المستودع إلى خامة «خام» موجودة',
  MOVE_TO_NEW_RAW_TWIN: 'إنشاء خامة «خام» مقابلة ونقل أتواب المستودع إليها',
};

export interface TaxonomyScope {
  branchName?: string | null;
  itemId?: string | null;
  itemIds?: string[];
  itemName?: string | null;
  designCode?: string | null;
  stage?: 'RAW' | 'FINISHED' | '';
  colorFilters?: Array<{ name?: string | null; code?: string | null }>;
  initialTab?: 'tree' | 'audit' | 'conflicts' | 'log';
  hideReconcileTab?: boolean;
  onMutated?: () => void;
}

const normScopeText = (v: string | null | undefined) => String(v ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const normScopeCode = (v: string | null | undefined) => String(v ?? '').normalize('NFKC').toUpperCase().replace(/\s+/g, '').trim();

export default function TaxonomyManager({ embedded = false, scope }: { embedded?: boolean; scope?: TaxonomyScope } = {}) {
  const [screenTab, setScreenTab] = useScreenState<Tab>('tab', 'tree');
  const [localTab, setLocalTab] = useState<Tab>(scope?.initialTab ?? 'tree');
  const tab = embedded ? localTab : screenTab;
  const setTab = embedded ? setLocalTab : setScreenTab;
  const [stage, setStage] = useState<StageFilter>(scope?.stage ? scope.stage : 'ALL');
  const [colorSort, setColorSort] = useState<ColorSortMode>(DEFAULT_COLOR_SORT_MODE);
  const [onlyScopedColor, setOnlyScopedColor] = useState<boolean>(Boolean(scope?.colorFilters?.length));
  const [onlyScopedAudit, setOnlyScopedAudit] = useState<boolean>(Boolean(scope?.itemId || scope?.itemIds?.length));
  const scopedIdsKey = scope?.itemId ? scope.itemId : (scope?.itemIds ?? []).join(',');
  const scopedItemIds = useMemo(() => (scopedIdsKey ? scopedIdsKey.split(',').filter(Boolean) : null), [scopedIdsKey]);
  const [useFullCompanyTree, setUseFullCompanyTree] = useState(false);
  const [rawWhs, setRawWhs] = useState<Array<{ id: string; name: string }>>([]);
  const [reclassWh, setReclassWh] = useState('');
  const [reclass, setReclass] = useState<ReclassPreview | null>(null);
  const [reclassReason, setReclassReason] = useState('');
  const canApplyReclass = true; // الخادم يتحقق من صلاحية الاعتماد
  const [tree, setTree] = useState<TreeRow[]>([]);
  const [findings, setFindings] = useState<Finding[]>([]);
  const [ops, setOps] = useState<Operation[]>([]);
  const [plan, setPlan] = useState<CorrectionPlan | null>(null);
  const [excluded, setExcluded] = useState<Set<string>>(new Set());
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [action, setAction] = useState<Action | null>(null);
  const [rolls, setRolls] = useState<RollRow[] | null>(null);
  const [rollSel, setRollSel] = useState<Set<string>>(new Set());
  const [targetItem, setTargetItem] = useState('');
  const [targetColor, setTargetColor] = useState('');
  const [f1, setF1] = useState(''); const [f2, setF2] = useState(''); const [reason, setReason] = useState('');
  const [preview, setPreview] = useState('');
  const [mergePv, setMergePv] = useState<MergePreview | null>(null);
  const [relinkPv, setRelinkPv] = useState<RelinkPreviewData | null>(null);
  const [showHidden, setShowHidden] = useState(Boolean(scope)); // إظهار الفارغ/المدمج/المؤرشف (مفعّل تلقائياً عند التدقيق من المطابقة)
  const [allWhs, setAllWhs] = useState<Array<{ id: string; name: string }>>([]);
  const [params] = useSearchParams();
  const preselected = useRef(false);
  const [dupSuggest, setDupSuggest] = useState<{ entity: 'item' | 'color'; sourceId: string; targetId: string; itemId?: string; text: string } | null>(null);

  const guard = async (fn: () => Promise<void>) => {
    setBusy(true); setMsg(null);
    try { await fn(); } catch (e) { const m = (e as Error).message || 'فشلت العملية'; setMsg({ ok: false, text: /403|forbidden|غير مصرح|صلاحية/i.test(m) ? `${m} — حسابك لا يملك صلاحيات «إدارة التصنيفات» (taxonomy.*). ادخل بحساب مدير النظام أو اطلب منحك الصلاحية من شاشة الصلاحيات.` : m }); } finally { setBusy(false); }
  };
  const loadTree = useCallback(() => guard(async () => {
    const opts = scopedItemIds && !useFullCompanyTree
      ? { itemId: scopedItemIds.length === 1 ? scopedItemIds[0] : null, itemIds: scopedItemIds.length > 1 ? scopedItemIds : null, includeEmpty: true }
      : undefined;
    setTree(await taxonomyApi.tree(stage, opts));
  }), [stage, scopedItemIds, useFullCompanyTree]);
  useEffect(() => { void loadTree(); }, [loadTree]);
  useEffect(() => {
    if (tab === 'log') void guard(async () => setOps(await taxonomyApi.operations()));
    if (tab === 'conflicts' && !allWhs.length) void guard(async () => setAllWhs((await listWarehouses()).map((w) => ({ id: w.id, name: w.name }))));
    if (tab === 'audit') void guard(async () => setFindings((await taxonomyApi.audit()).findings));
    if (tab === 'reclass' && !rawWhs.length) void guard(async () => setRawWhs((await listWarehouses()).filter((w) => w.fabric_stage === 'RAW').map((w) => ({ id: w.id, name: w.name }))));
  }, [tab, stage]);

  // فتح مباشر من الشاشات الأخرى: ?itemId= يحدّد الخامة ويوسّعها، و?q= يبحث بالنص (اسم لون/كود)
  useEffect(() => {
    if (preselected.current || tree.length === 0) return;
    preselected.current = true;
    if (scopedItemIds?.length) { setOpen(new Set(scopedItemIds)); return; }
    if (embedded) return;
    const itemId = params.get('itemId'), q = params.get('q');
    if (itemId) {
      const row = tree.find((r) => r.item_id === itemId);
      if (row) { setSearch(row.item_name); setOpen(new Set([itemId])); }
    } else if (q) {
      setSearch(q);
      setOpen(new Set(tree.filter((r) => `${r.name_ar ?? ''} ${r.color_code ?? ''}`.toLowerCase().includes(q.toLowerCase())).map((r) => r.item_id)));
    }
  }, [tree, params, scopedItemIds, embedded]);

  const scopedColorMatch = useCallback((c: TreeRow) => {
    if (!scope?.colorFilters?.length || !onlyScopedColor) return true;
    const cn = normScopeText(c.name_ar || c.name_tr || '');
    const cc = normScopeCode(c.color_code || c.supplier_color_code || '');
    return scope.colorFilters.some((f) => {
      const fn = normScopeText(f.name);
      const fc = normScopeCode(f.code);
      return (fn && cn === fn) || (fc && cc === fc);
    });
  }, [scope?.colorFilters, onlyScopedColor]);

  const items = useMemo(() => {
    const m = new Map<string, { row: TreeRow; colors: TreeRow[]; totalColors: number; rolls: number; meters: number; kg: number; reserved: number; state: InfoState }>();
    for (const r of tree) {
      const g = m.get(r.item_id) ?? { row: r, colors: [], totalColors: 0, rolls: 0, meters: 0, kg: 0, reserved: 0, state: 'ACTIVE' as InfoState };
      if (r.color_id || r.source === 'CATEGORY' || r.category_l3_id) {
        g.totalColors += 1;
        if (scopedColorMatch(r)) g.colors.push(r);
      }
      g.rolls += r.rolls; g.meters += r.meters; g.kg += r.kg; g.reserved += r.reserved ?? 0;
      m.set(r.item_id, g);
    }
    for (const g of m.values()) {
      g.state = g.rolls === 0 && g.row.merged_into ? 'MERGED' : g.row.item_active === false ? 'ARCHIVED' : g.rolls === 0 ? 'EMPTY' : 'ACTIVE';
      g.colors = sortColorEntries(
        g.colors,
        (c) => c.color_code || c.supplier_color_code || '',
        (c) => c.name_ar || c.name_tr || '',
        colorSort,
        (c) => c.color_id || c.category_l4_id || c.category_l3_id || '',
      );
    }
    const q = search.trim().toLowerCase();
    return [...m.values()].filter((g) => (showHidden || Boolean(scopedItemIds?.length) || g.state === 'ACTIVE') && (!q || `${g.row.item_name} ${itemCode(g.row)}`.toLowerCase().includes(q)
      || g.colors.some((c) => `${c.name_ar ?? ''} ${c.color_code ?? ''}`.toLowerCase().includes(q))));
  }, [tree, search, showHidden, colorSort, scopedColorMatch, scopedItemIds]);
  const exportTreeExcel = () => guard(async () => { await exportTreePdf(true); });
  const exportTreePdf = (excel = false) => guard(async () => {
    const stageLabel = stage === 'RAW' ? 'الخام' : stage === 'FINISHED' ? 'الجاهز' : 'الكل';
    const stLabel: Record<string, string> = { ACTIVE: 'فعّالة', EMPTY: 'فارغة', MERGED: 'مدمجة', ARCHIVED: 'مؤرشفة' };
    const html = renderTaxonomyTreeA4Html({
      withColors: true,
      filterLabel: `النوع: ${stageLabel}${search.trim() ? ` — بحث: ${search.trim()}` : ''}${showHidden ? ' — مع الفارغة والمدمجة والمؤرشفة' : ''}`,
      items: items.map((g) => ({ name: g.row.item_name, code: itemCode(g.row), stage: g.row.fabric_stage === 'RAW' ? 'خام' : g.row.fabric_stage === 'FINISHED' ? 'جاهز' : '—', state: stLabel[g.state] ?? g.state,
        rolls: g.rolls, meters: g.meters, kg: g.kg, reserved: g.reserved,
        colors: g.colors.map((c) => ({ name: c.name_ar || c.name_tr || '', code: c.color_code || c.supplier_color_code || '', rolls: c.rolls, meters: c.meters, kg: c.kg, reserved: c.reserved ?? 0 })) })),
    });
    if (excel === true) exportHtmlToExcel(html, 'شجرة_تصنيفات_الخامات', 'الشجرة');
    else await exportPrintHtmlToPdf(html, 'شجرة_تصنيفات_الخامات');
  });
  const hiddenCount = useMemo(() => {
    const act = new Map<string, boolean>();
    for (const r of tree) act.set(r.item_id, (act.get(r.item_id) ?? false) || (r.rolls > 0 && r.item_active !== false));
    return [...act.values()].filter((v) => !v).length;
  }, [tree]);

  const itemName = (id: string) => tree.find((r) => r.item_id === id)?.item_name ?? id.slice(0, 8);
  const allItems = useMemo(() => [...new Map(tree.map((r) => [r.item_id, r])).values()], [tree]);
  const liveItem = useMemo(() => {
    const live = new Set(tree.filter((r) => r.rolls > 0 && r.item_active !== false).map((r) => r.item_id));
    return (id: string) => live.has(id);
  }, [tree]);
  const itemOptions = useMemo(() => {
    const src = action && 'itemId' in action ? action.itemId : '';
    const excludeSrc = action?.kind === 'merge-item' || (action?.kind === 'move-rolls' && !action.colorId);
    return allItems.filter((r) => (!excludeSrc || r.item_id !== src) && (showHidden || liveItem(r.item_id)))
      .map((r) => ({ value: r.item_id, label: `${r.item_name} / ${itemCode(r)}`, hint: `${r.fabric_stage === 'RAW' ? 'خام' : r.fabric_stage === 'FINISHED' ? 'جاهز' : ''}${liveItem(r.item_id) ? '' : ' (فارغة/غير فعّالة)'}` }));
  }, [allItems, action, showHidden, liveItem]);
  const colorsOfTarget = useMemo(() => sortColorEntries(tree.filter((r) => r.item_id === targetItem && r.color_id), (c) => c.color_code || c.supplier_color_code || '', (c) => c.name_ar || c.name_tr || '', colorSort, (c) => c.color_id), [tree, targetItem, colorSort]);

  const startAction = (a: Action) => {
    setAction(a); setReason(''); setPreview(''); setMergePv(null); setRelinkPv(null); setTargetItem(''); setTargetColor(''); setRolls(null); setRollSel(new Set());
    if (a.kind === 'edit-item') { setF1(a.name); setF2(a.code); }
    if (a.kind === 'edit-color') { setF1(a.nameAr); setF2(a.code); }
    setDupSuggest(null);
    if (a.kind === 'move-rolls') void guard(async () => setRolls(await taxonomyApi.rolls(a.itemId, a.colorId)));
  };

  const run = () => guard(async () => {
    if (!action) return;
    if (reason.trim().length < 3) throw new Error('اكتب سبب العملية');
    let savedMsg: { ok: boolean; text: string } | null = null;
    if (action.kind === 'edit-item' || action.kind === 'edit-color') {
      if (!f1.trim()) throw new Error(action.kind === 'edit-item' ? 'اكتب اسم الخامة' : 'اكتب اسم اللون');
      try {
        if (action.kind === 'edit-item') {
          await taxonomyApi.edit('item', action.itemId, { name: f1.trim(), supplier_code: f2.trim() || null }, reason);
          savedMsg = { ok: true, text: 'تم تعديل الخامة بنجاح.' };
        } else {
          const r = await taxonomyApi.edit('color', action.colorId, { name_ar: f1.trim(), color_code: f2.trim() || null }, reason, { withinItemId: action.itemId });
          const iso = Boolean(r?.summary?.isolatedItemId);
          const detached = Number(r?.summary?.detachedRolls ?? 0);
          const cartelaCnt = Number(r?.summary?.cartelaColorsUpdated ?? 0);
          savedMsg = {
            ok: true,
            text: iso
              ? `تم عزل اللون وتعديله للخامة «${itemName(action.itemId)}» فقط (${detached} توب${cartelaCnt > 0 ? `، ${cartelaCnt} لون كارتيلة` : ''}) — بقيت الخامات الأخرى والباركودات المطبوعة دون تغيير.`
              : 'تم تعديل اللون بنجاح (بقيت الباركودات المطبوعة دون تغيير).',
          };
        }
      } catch (e) {
        const body = (e as { body?: { code?: string; duplicateId?: string } }).body;
        if (body?.code === 'DUPLICATE' && body.duplicateId) {
          setDupSuggest(action.kind === 'edit-item'
            ? { entity: 'item', sourceId: action.itemId, targetId: body.duplicateId, text: `الخامة «${f1.trim()} / ${f2.trim()}» موجودة مسبقاً. هل تدمج «${action.name}» فيها بدل إنشاء نسخة ثانية؟` }
            : { entity: 'color', sourceId: action.colorId, targetId: body.duplicateId, itemId: action.itemId, text: `اللون «${f1.trim()} / ${f2.trim()}» موجود مسبقاً. هل تدمج «${action.nameAr}» فيه (داخل هذه الخامة) بدل إنشاء نسخة ثانية؟` });
          return;
        }
        throw e;
      }
    }
    if (action.kind === 'deactivate') await taxonomyApi.edit(action.entity, action.id, { is_active: false }, reason);
    else if (action.kind === 'merge-item') {
      if (!targetItem) throw new Error('اختر الخامة الهدف');
      const r = await taxonomyApi.merge('item', action.itemId, targetItem, reason);
      savedMsg = { ok: true, text: `تم الدمج: ${r.summary.movedRolls} توب${r.summary.deactivatedSource ? ' — وعُطّلت الخامة المصدر' : ''}` };
    } else if (action.kind === 'merge-color') {
      if (!targetColor && !f2.trim()) throw new Error('اختر الكود البديل أو اكتب كوداً جديداً');
      if (targetColor) {
        const r = await taxonomyApi.merge('color', action.colorId, targetColor, reason, action.itemId);
        savedMsg = { ok: true, text: `نُقل ${r.summary.movedRolls} توب إلى الكود البديل${r.summary.deactivatedSource ? ' وعُطّل الكود الزائد' : ''}` };
      } else {
        const r = await taxonomyApi.applyDecision(action.itemId, [action.colorId], { name: action.name, code: f2.trim() }, reason);
        savedMsg = { ok: true, text: `نُقل ${r.summary.rolls} توب إلى الكود الجديد «${f2.trim()}»` };
      }
    } else if (action.kind === 'move-rolls') {
      if (!targetItem || rollSel.size === 0) throw new Error('اختر الأتواب والخامة الهدف');
      await taxonomyApi.relink([...rollSel], targetItem, targetColor || null, reason);
      savedMsg = { ok: true, text: `تم نقل ${rollSel.size} توب (لم تتغير الكميات ولا الباركود)` };
    }
    setAction(null);
    notifyTaxonomyChanged();
    scope?.onMutated?.();
    await loadTree();
    if (savedMsg) setMsg(savedMsg);
  });

  const doMergePreview = () => guard(async () => {
    setMergePv(null); setRelinkPv(null);
    if (action?.kind === 'merge-item') {
      if (!targetItem) throw new Error('اختر الخامة الهدف أولاً');
      setMergePv(await taxonomyApi.previewMerge('item', action.itemId, targetItem));
    } else if (action?.kind === 'merge-color') {
      if (!targetColor) throw new Error('اختر الكود البديل أولاً');
      setMergePv(await taxonomyApi.previewMerge('color', action.colorId, targetColor, action.itemId));
    }
  });

  const doPreview = () => guard(async () => {
    if (action?.kind !== 'move-rolls' || !targetItem || rollSel.size === 0) throw new Error('اختر الخامة الهدف وأتواباً أولاً');
    setRelinkPv(await taxonomyApi.previewRelink([...rollSel], targetItem, targetColor || null));
  });

  const Btn = (p: { onClick: () => void; children: React.ReactNode; danger?: boolean }) => (
    <button type="button" onClick={p.onClick} disabled={busy}
      className={`rounded border px-2 py-0.5 text-xs ${p.danger ? 'border-red-300 text-red-700' : 'border-slate-300 text-slate-700'} hover:bg-slate-50 disabled:opacity-50`}>{p.children}</button>
  );

  return (
    <div className={embedded ? 'relative h-full space-y-3 overflow-y-auto p-3' : 'space-y-4 p-4'} dir="rtl" data-testid={embedded ? 'taxonomy-manager-embedded' : 'taxonomy-manager-page'}>
      {scope && (
        <div className="rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs text-indigo-950" data-testid="taxonomy-scope-banner">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              {scope.branchName && <span>الفرع: <b>{scope.branchName}</b></span>}
              <span>الخامة: <b>{scope.itemName || '—'}</b></span>
              <span>الدسان: <b dir="ltr">{scope.designCode || '—'}</b></span>
              <span>المرحلة: <b>{scope.stage === 'RAW' ? 'خام' : scope.stage === 'FINISHED' ? 'جاهز' : 'الكل'}</b></span>
              {scopedItemIds?.length === 1 && <span className="font-mono text-[11px] text-indigo-700" dir="ltr">ID: {scopedItemIds[0].slice(0, 8)}</span>}
              {scopedItemIds && scopedItemIds.length > 1 && <span className="rounded bg-amber-100 px-1.5 py-0.5 font-bold text-amber-900">{scopedItemIds.length} أصناف مطابقة — لا تُدمج تلقائياً</span>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {scope.colorFilters?.length ? (
                <button type="button" onClick={() => setOnlyScopedColor((v) => !v)} className="rounded border border-indigo-300 bg-white px-2 py-0.5 font-bold text-indigo-800 hover:bg-indigo-100" data-testid="toggle-scoped-color">
                  {onlyScopedColor ? 'إظهار كل ألوان الخامة' : 'العودة للون المحدد وطرف التعارض'}
                </button>
              ) : null}
              {scopedItemIds?.length ? (
                <button type="button" onClick={() => setUseFullCompanyTree((v) => !v)} className="rounded border border-slate-300 bg-white px-2 py-0.5 text-slate-700 hover:bg-slate-100">
                  {useFullCompanyTree ? 'تقييد بالخامة الحالية فقط' : 'عرض كل خامات الفرع'}
                </button>
              ) : null}
            </div>
          </div>
          {scope.colorFilters?.length && onlyScopedColor ? (
            <p className="mt-1 text-[11px] text-indigo-800">
              نطاق اللون: <b>{scope.colorFilters.map((f) => [f.name, f.code].filter(Boolean).join(' ')).filter((v, i, a) => a.indexOf(v) === i).join(' · ')}</b> — يُعرض طرفا التعارض معاً بما في ذلك التعريفات الفارغة (0 توب)؛ الربط بمعرّف الخامة الفعلي لمنع اختلاط الدسانات المشتركة.
            </p>
          ) : (
            <p className="mt-1 text-[11px] text-indigo-800">التقييد يتم بمعرّف الخامة الفعلي فقط (لا بالاسم أو الدسان وحدهما)، مع إظهار التعريفات الفارغة (0 توب) والمتعارضة معاً.</p>
          )}
        </div>
      )}
      <h1 className="text-xl font-bold">إدارة تصنيفات الخامات</h1>
      <p className="text-sm text-slate-600">الهرمية: اسم الخامة ← كود الخامة ← اسم اللون ← كود اللون. كل العمليات تعيد الربط فقط (لا تغيّر الباركود ولا الكميات ولا التكلفة) وتُسجَّل وقابلة للتراجع.</p>
      <div className="flex gap-1" role="tablist" aria-label="نوع القماش">
        {([['ALL', 'الكل'], ['RAW', 'الخام'], ['FINISHED', 'الجاهز']] as const).map(([k, l]) => (
          <button key={k} type="button" role="tab" aria-selected={stage === k} onClick={() => setStage(k)}
            className={`rounded-full border px-4 py-1 text-sm ${stage === k ? 'border-blue-600 bg-blue-600 text-white' : 'border-slate-300 text-slate-600'}`}>{l}</button>
        ))}
      </div>
      <div className="flex gap-1 overflow-x-auto border-b">
        {([['tree', 'الشجرة'], ['audit', 'تدقيق التصنيفات'], ['conflicts', 'قرارات التعارض'], ['reconcile', 'مراجعة تعارض الشجرة/المخزون'], ['correction', 'تصحيح من تدقيق الاستيراد'], ['reclass', 'معاينة إعادة تصنيف مستودع خام'], ['log', 'سجل العمليات']] as const).filter(([k]) => !(scope?.hideReconcileTab && k === 'reconcile')).map(([k, l]) => (
          <button key={k} type="button" onClick={() => setTab(k)} className={`shrink-0 whitespace-nowrap px-3 py-2 text-sm ${tab === k ? 'border-b-2 border-blue-600 font-semibold' : 'text-slate-500'}`}>{l}</button>
        ))}
        {busy && <Loader2 className="mt-2 h-4 w-4 animate-spin" />}
      </div>
      {msg && (
        <div className={`${embedded ? 'sticky bottom-2 z-50 mr-auto' : 'fixed bottom-4 left-4 z-50'} max-w-md rounded border p-2 text-sm shadow-lg ${msg.ok ? 'border-green-300 bg-green-50 text-green-800' : 'border-red-300 bg-red-50 text-red-800'}`}>
          {msg.text} <button type="button" className="mr-2 underline" onClick={() => setMsg(null)}>إغلاق</button>
        </div>
      )}

      {dupSuggest && (
        <div className="space-y-2 rounded border border-amber-300 bg-amber-50 p-3 text-sm">
          <div>{dupSuggest.text}</div>
          <div className="flex gap-2">
            <Btn onClick={() => void guard(async () => {
              const r = await taxonomyApi.merge(dupSuggest.entity, dupSuggest.sourceId, dupSuggest.targetId, reason || 'دمج بعد اكتشاف تعريف مطابق', dupSuggest.itemId);
              setMsg({ ok: true, text: `تم الدمج: ${r.summary.movedRolls} توب` });
              setDupSuggest(null); setAction(null); notifyTaxonomyChanged(); scope?.onMutated?.(); await loadTree();
            })}>دمج في الموجود</Btn>
            <Btn onClick={() => setDupSuggest(null)}>تجاهل</Btn>
          </div>
        </div>
      )}

      {action && (
        <div className={`${embedded ? 'sticky inset-x-0 bottom-0 z-40' : 'fixed inset-x-0 bottom-0 z-40'} max-h-[70vh] space-y-2 overflow-auto border-t-2 border-blue-600 bg-slate-50 p-3 text-sm shadow-2xl`}>
          <div className="font-semibold">{{ 'edit-item': 'تعديل خامة', 'edit-color': 'تعديل لون', 'merge-item': `دمج الخامة «${(action as { name?: string }).name}» في خامة أخرى`, 'merge-color': `حذف/استبدال كود اللون «${(action as { name?: string }).name}» — تُنقل كل أتواب هذا الكود إلى الكود البديل ثم يُعطَّل الكود الزائد`, 'move-rolls': 'نقل أتواب مختارة', deactivate: `تعطيل «${(action as { name?: string }).name}» (غير مستخدم)` }[action.kind]}</div>
          {(action.kind === 'edit-item' || action.kind === 'edit-color') && (
            <div className="space-y-1.5">
              <div className="flex flex-wrap gap-2">
                <input className="rounded border px-2 py-1" value={f1} onChange={(e) => setF1(e.target.value)} placeholder="الاسم" />
                <input className="rounded border px-2 py-1" value={f2} onChange={(e) => setF2(e.target.value)} placeholder="الكود التجاري" />
              </div>
              {action.kind === 'edit-color' && (
                <div className="text-xs text-indigo-800" data-testid="edit-color-isolation-note">
                  سيُطبَّق التعديل على الخامة «<b>{itemName(action.itemId)}</b>» فقط؛ إن كان اللون مشتركاً مع خامات أخرى يُفصل تلقائياً لها وحدها مع حفظ الباركودات المطبوعة وبقية الخامات دون تغيير.
                </div>
              )}
            </div>
          )}
          {(action.kind === 'merge-item' || action.kind === 'move-rolls') && (
            <div className="flex flex-wrap items-center gap-2">
              <SearchSelect options={itemOptions} value={targetItem} placeholder="ابحث عن الخامة الهدف بالاسم أو الكود…"
                onChange={(v) => { setTargetItem(v); setTargetColor(''); setMergePv(null); setRelinkPv(null); }} />
              <label className="text-xs"><input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} /> إظهار الفارغة/المدمجة/المؤرشفة</label>
            </div>
          )}
          {action.kind === 'merge-item' && <div className="text-amber-700">إن اختلف الكود التجاري بين الخامتين (مثل 1300 و 261300) تحقق جيداً: لا يتم أي دمج تلقائي.</div>}
          {action.kind === 'move-rolls' && targetItem && (
            <SearchSelect className="w-72" emptyLabel="— إبقاء لون كل توب —" placeholder="ابحث عن لون الهدف (اسم/كود) أو اتركه…" value={targetColor}
              options={[...new Map(colorsOfTarget.map((c) => [c.color_id, c])).values()].map((c) => ({ value: c.color_id!, label: `${c.name_ar || c.name_tr || ''} / ${c.color_code || c.supplier_color_code || ''}` }))}
              onChange={(v) => { setTargetColor(v); setRelinkPv(null); }} />
          )}
          {action.kind === 'merge-color' && (
            <SearchSelect className="w-72" placeholder="ابحث عن الكود/اللون البديل الموجود…" value={targetColor}
              options={sortColorEntries(tree.filter((c) => c.item_id === action.itemId && c.color_id && c.color_id !== action.colorId && (showHidden || Boolean(scope) || c.rolls > 0)), (c) => c.color_code || c.supplier_color_code || '', (c) => c.name_ar || c.name_tr || '', colorSort, (c) => c.color_id)
                .map((c) => ({ value: c.color_id!, label: `${c.name_ar || c.name_tr || ''} / ${c.color_code || c.supplier_color_code || ''}`, hint: c.rolls > 0 ? `${c.rolls} توب` : '0 توب — تعريف فارغ' }))}
              onChange={(v) => { setTargetColor(v); setMergePv(null); }} />
          )}
          {action.kind === 'merge-color' && <input className="rounded border px-2 py-1" value={f2} onChange={(e) => setF2(e.target.value)} placeholder="أو كود جديد للاستبدال" />}
          {action.kind === 'move-rolls' && rolls && (
            <div className="max-h-48 overflow-auto rounded border bg-white">
              <label className="block border-b px-2 py-1"><input type="checkbox" checked={rollSel.size === rolls.length} onChange={(e) => setRollSel(e.target.checked ? new Set(rolls.map((r) => r.id)) : new Set())} /> الكل ({rolls.length})</label>
              {rolls.map((r) => (
                <label key={r.id} className="flex gap-3 px-2 py-0.5"><input type="checkbox" checked={rollSel.has(r.id)} onChange={(e) => { const n = new Set(rollSel); if (e.target.checked) n.add(r.id); else n.delete(r.id); setRollSel(n); }} />
                  <span className="w-40">{r.barcode}</span><span>{fmt(Number(r.length_m))} م</span><span>{r.status}</span><span>{r.lot_no}</span></label>
              ))}
            </div>
          )}
          {(action.kind === 'merge-item' || action.kind === 'move-rolls' || action.kind === 'merge-color') && (
            <div className="flex flex-wrap gap-2">
              <InfoCard title="المصدر" itemId={action.itemId} colorId={action.kind === 'merge-color' ? action.colorId : action.kind === 'move-rolls' ? action.colorId : null} />
              {action.kind === 'merge-color' && targetColor && <InfoCard title="الهدف" itemId={action.itemId} colorId={targetColor} />}
              {action.kind !== 'merge-color' && targetItem && <InfoCard title="الهدف" itemId={targetItem} colorId={action.kind === 'move-rolls' ? targetColor || null : null} />}
            </div>
          )}
          {mergePv && (
            <div className="space-y-1 rounded bg-blue-50 p-2 text-blue-900">
              <div className="flex flex-wrap gap-2">{mergePv.source && <BeforeAfterBox title="المصدر" v={mergePv.source} />}{mergePv.target && <BeforeAfterBox title="الهدف" v={mergePv.target} />}</div>
              <div>سيُنقل {mergePv.rolls} توب — {fmt(mergePv.meters)} م — {fmt(mergePv.kg)} كغ (المتبقي في المصدر: 0؛ يصبح «مدمج» ولا يُحذف).</div>
              {mergePv.unifiedColors.length > 0 && <div>ألوان تُوحَّد مع الموجود بالهدف: {mergePv.unifiedColors.join('، ')}</div>}
              {mergePv.addedColors.length > 0 && <div>ألوان/أكواد تُضاف للهدف: {mergePv.addedColors.join('، ')}</div>}
              {mergePv.conflict ? <div className="font-semibold text-red-700">⚠ تعارض جديد: {mergePv.conflict}</div> : <div>لا تعارض جديد.</div>}
              <div className="text-xs text-slate-600">الباركودات والكميات والتكاليف والمستودعات والحجوزات تبقى كما هي.</div>
            </div>
          )}
          {relinkPv && (
            <div className="space-y-1 rounded bg-blue-50 p-2 text-blue-900">
              <div className="flex flex-wrap gap-2">
                {relinkPv.sources?.map((x) => <BeforeAfterBox key={x.before.id} title={`المصدر (نُقل ${x.moved})`} v={x} />)}
                {relinkPv.target && <BeforeAfterBox title="الهدف" v={relinkPv.target} />}
              </div>
              <div>سيُنقل {relinkPv.rolls} توب — {fmt(relinkPv.meters)} م — {fmt(relinkPv.kg)} كغ ({relinkPv.alreadyCorrect} مرتبط مسبقاً). النقل الجزئي يُبقي المصدر ظاهراً بالمتبقي فقط.</div>
            </div>
          )}
          {preview && <div className="rounded bg-blue-50 p-2 text-blue-900">{preview}</div>}
          <input className="w-full rounded border px-2 py-1" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="سبب العملية (إلزامي)" />
          <div className="flex gap-2">
            {action.kind === 'move-rolls' && <Btn onClick={() => void doPreview()}>معاينة</Btn>}
            {(action.kind === 'merge-item' || action.kind === 'merge-color') && <Btn onClick={() => void doMergePreview()}>معاينة</Btn>}
            <Btn onClick={() => void run()}>تنفيذ</Btn><Btn onClick={() => setAction(null)}>إلغاء</Btn>
          </div>
        </div>
      )}

      {tab === 'tree' && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-3">
            <input className="w-72 rounded border px-2 py-1 text-sm" placeholder="بحث بالاسم أو الكود" value={search} onChange={(e) => setSearch(e.target.value)} />
            <ColorSortSelect value={colorSort} onChange={setColorSort} />
            <label className="text-xs text-slate-600"><input type="checkbox" checked={showHidden} onChange={(e) => setShowHidden(e.target.checked)} /> إظهار الفارغة والمدمجة والمؤرشفة ({hiddenCount} مخفية)</label>
            <button type="button" className="rounded border bg-white px-3 py-1 text-xs font-bold hover:bg-slate-50" onClick={() => void exportTreePdf()}>تصدير PDF</button>
            <button type="button" className="rounded border border-emerald-600 bg-white px-3 py-1 text-xs font-bold text-emerald-700 hover:bg-emerald-50" onClick={() => void exportTreeExcel()}>تصدير Excel</button>
          </div>
          <div className="overflow-x-auto"><table className="w-full min-w-[760px] text-sm">
            <thead><tr className="border-b text-right text-slate-500"><th>الخامة / اللون</th><th>الكود التجاري</th><th>النوع</th><th>أتواب</th><th>متر</th><th>كغ</th><th>محجوز</th><th>إجراءات</th></tr></thead>
            <tbody>
              {items.map((g) => {
                const isOpen = open.has(g.row.item_id);
                return (
                  <Fragment key={g.row.item_id}>
                    <tr className={`border-b bg-slate-50 font-medium ${g.row.item_active ? '' : 'opacity-50'}`}>
                      <td><button type="button" onClick={() => { const n = new Set(open); if (isOpen) n.delete(g.row.item_id); else n.add(g.row.item_id); setOpen(n); }}>{isOpen ? <ChevronDown className="inline h-4 w-4" /> : <ChevronLeft className="inline h-4 w-4" />} {g.row.item_name}</button> {g.state !== 'ACTIVE' && stateBadge(g.state)}</td>
                      <td>{itemCode(g.row)}</td><td>{g.row.fabric_stage === 'RAW' ? 'خام' : g.row.fabric_stage === 'FINISHED' ? 'جاهز' : '—'}</td><td>{g.rolls}</td><td>{fmt(g.meters)}</td><td>{fmt(g.kg)}</td><td>{g.reserved}</td>
                      <td className="space-x-1 space-x-reverse">
                        <Btn onClick={() => startAction({ kind: 'edit-item', itemId: g.row.item_id, name: g.row.item_name, code: g.row.supplier_code ?? '' })}>تعديل</Btn>
                        <Btn onClick={() => startAction({ kind: 'merge-item', itemId: g.row.item_id, name: g.row.item_name })}>دمج</Btn>
                        <Btn onClick={() => startAction({ kind: 'move-rolls', itemId: g.row.item_id, colorId: null })}>نقل أتواب</Btn>
                        {g.rolls === 0 && g.row.item_active && <Btn danger onClick={() => startAction({ kind: 'deactivate', entity: 'item', id: g.row.item_id, name: g.row.item_name })}>تعطيل</Btn>}
                      </td>
                    </tr>
                    {isOpen && g.colors.map((c) => {
                      const cCode = c.color_code || c.supplier_color_code || '';
                      const isEmpty = c.rolls === 0;
                      const isCatOnly = c.source === 'CATEGORY';
                      const isInactive = c.color_active === false || c.category_active === false || c.variant_active === false;
                      return (
                        <tr key={`${g.row.item_id}-${c.color_id ?? c.category_l4_id ?? c.category_l3_id ?? cCode}`} className={`border-b ${isEmpty ? 'bg-amber-50/40' : ''} ${isInactive ? 'opacity-60' : ''}`} data-testid="taxonomy-color-row">
                          <td className="pr-8">
                            {c.name_ar || c.name_tr}
                            {isCatOnly && <span className="mr-1.5 rounded bg-sky-100 px-1.5 py-0.5 text-[10px] font-bold text-sky-800">من الشجرة فقط</span>}
                            {!isCatOnly && isEmpty && <span className="mr-1.5 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">تعريف فارغ (0 توب)</span>}
                            {isInactive && <span className="mr-1.5 rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-bold text-slate-700">معطّل</span>}
                          </td>
                          <td className="px-2 py-1.5 text-center font-mono" dir="ltr">{cCode || '—'}</td>
                          <td className="px-2 py-1.5 text-center text-slate-400">—</td>
                          <td>{c.rolls}</td><td>{fmt(c.meters)}</td><td>{fmt(c.kg)}</td><td>{c.reserved ?? 0}</td>
                          <td className="space-x-1 space-x-reverse">
                            {c.color_id ? (
                              <>
                                <Btn onClick={() => startAction({ kind: 'edit-color', colorId: c.color_id!, itemId: g.row.item_id, nameAr: c.name_ar || c.name_tr || '', code: c.color_code || c.supplier_color_code || '' })}>تعديل</Btn>
                                <Btn onClick={() => startAction({ kind: 'merge-color', colorId: c.color_id!, itemId: g.row.item_id, name: c.name_ar ?? '' })}>حذف/استبدال الكود</Btn>
                                <Btn onClick={() => startAction({ kind: 'move-rolls', itemId: g.row.item_id, colorId: c.color_id })}>عرض/نقل الأتواب</Btn>
                                {isEmpty && c.color_active !== false && <Btn danger onClick={() => startAction({ kind: 'deactivate', entity: 'color', id: c.color_id!, name: `${c.name_ar ?? ''} ${cCode}`.trim() })}>تعطيل</Btn>}
                              </>
                            ) : (
                              <span className="text-[11px] text-slate-500">عقدة بالشجرة فقط — بلا سجل لون بالمخزون</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </Fragment>
                );
              })}
            </tbody>
          </table></div>
        </div>
      )}

      {tab === 'reclass' && (
        <div className="space-y-3">
          <p className="text-sm text-slate-600">معاينة فقط — لا يتغير أي شيء (لا باركود ولا كمية ولا تكلفة). التنفيذ الفعلي يتطلب اعتماد المعاينة.</p>
          <div className="flex items-center gap-2">
            <select className="rounded border px-2 py-1 text-sm" value={reclassWh} onChange={(e) => setReclassWh(e.target.value)}>
              <option value="">اختر مستودعاً خاماً…</option>
              {rawWhs.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
            </select>
            <button type="button" disabled={!reclassWh || busy} className="rounded bg-blue-600 px-3 py-1 text-sm text-white disabled:opacity-50"
              onClick={() => void guard(async () => setReclass(await taxonomyApi.previewReclass(reclassWh)))}>معاينة</button>
          </div>
          {reclass && (
            <div className="space-y-2 text-sm">
              <div className="rounded border bg-slate-50 p-2">
                {reclass.warehouse.name}: {reclass.totals.items} خامة · {reclass.totals.rolls} توب · {fmt(reclass.totals.meters)} متر · {fmt(reclass.totals.kg)} كغ
              </div>
              {canApplyReclass && (
                <div className="flex flex-wrap items-center gap-2 rounded border border-amber-300 bg-amber-50 p-2">
                  <input className="w-64 rounded border px-2 py-1" placeholder="سبب العملية (مطلوب)" value={reclassReason} onChange={(e) => setReclassReason(e.target.value)} />
                  <button type="button" disabled={busy || reclassReason.trim().length < 3} className="rounded bg-amber-600 px-3 py-1 text-white disabled:opacity-50"
                    onClick={() => { if (!window.confirm(`تنفيذ إعادة التصنيف لمستودع «${reclass.warehouse.name}»؟ (قابلة للتراجع من سجل العمليات)`)) return;
                      void guard(async () => { const r = await taxonomyApi.applyReclass(reclassWh, reclassReason.trim()); setMsg({ ok: r.summary.failed.length === 0, text: `تم: ${r.summary.items} خامة، ${r.summary.rolls} توب${r.summary.failed.length ? ` — تعذّر ${r.summary.failed.length}: ${r.summary.failed.map((f) => f.name).join('، ')}` : ''}` }); setReclass(await taxonomyApi.previewReclass(reclassWh)); void loadTree(); }); }}>
                    اعتماد وتنفيذ</button>
                </div>
              )}
              <ul className="list-disc pr-5 text-slate-600">{reclass.guarantees.map((g) => <li key={g}>{g}</li>)}</ul>
              <table className="w-full"><thead><tr className="border-b text-right text-slate-500"><th>الإجراء المقترح</th><th>خامات</th><th>أتواب</th><th>متر</th><th>كغ</th></tr></thead>
                <tbody>{reclass.byPlan.map((p) => (
                  <tr key={p.plan} className="border-b"><td>{PLAN_LABEL[p.plan] ?? p.plan}</td><td>{p.items}</td><td>{p.rolls}</td><td>{fmt(p.meters)}</td><td>{fmt(p.kg)}</td></tr>
                ))}</tbody></table>
              <table className="w-full"><thead><tr className="border-b text-right text-slate-500"><th>الخامة</th><th>الكود</th><th>النوع الحالي</th><th>أتواب هنا</th><th>متر</th><th>كغ</th><th>الإجراء</th></tr></thead>
                <tbody>{reclass.items.slice(0, 500).map((i) => (
                  <tr key={i.itemId} className="border-b"><td>{i.name}</td><td>{i.code}</td><td>{i.currentStage === 'RAW' ? 'خام' : i.currentStage === 'FINISHED' ? 'جاهز' : '—'}</td><td>{i.rollsHere}</td><td>{fmt(i.metersHere)}</td><td>{fmt(i.kgHere)}</td><td>{PLAN_LABEL[i.plan] ?? i.plan}</td></tr>
                ))}</tbody></table>
            </div>
          )}
        </div>
      )}

      {tab === 'audit' && (() => {
        const visibleFindings = sortColorEntries(
          findings.filter((f) => !scopedItemIds?.length || !onlyScopedAudit || f.itemIds.some((id) => scopedItemIds.includes(id))),
          (f) => f.message.match(/\b([Vv][0-9]+|[A-Za-z]*\d+[A-Za-z0-9-]*)\b/)?.[1] ?? '',
          (f) => f.message,
          colorSort,
        );
        return (
        <div className="space-y-2 text-sm">
          <div className="flex flex-wrap items-center gap-3">
            <ColorSortSelect value={colorSort} onChange={setColorSort} />
            {scopedItemIds?.length ? (
              <label className="text-xs text-slate-600"><input type="checkbox" checked={onlyScopedAudit} onChange={(e) => setOnlyScopedAudit(e.target.checked)} /> ملاحظات هذا النطاق فقط</label>
            ) : null}
          </div>
          {visibleFindings.length === 0 && !busy && <div className="flex items-center gap-2 text-green-700"><CheckCircle2 className="h-4 w-4" /> لا ملاحظات</div>}
          {visibleFindings.map((f, i) => (
            <div key={i} className="flex items-center gap-2 border-b py-1">
              <AlertTriangle className={`h-4 w-4 ${f.severity === 'conflict' ? 'text-red-600' : f.severity === 'review' ? 'text-amber-600' : 'text-slate-400'}`} />
              <span className="w-48 text-slate-500">{KIND_LABEL[f.kind] ?? f.kind}</span><span className="flex-1">{f.message}</span><span>{f.rolls} توب</span>
              {f.itemIds.length === 2 && <Btn onClick={() => { setTab('tree'); startAction({ kind: 'merge-item', itemId: f.itemIds[0], name: itemName(f.itemIds[0]) }); setTargetItem(f.itemIds[1]); }}>دمج…</Btn>}
              {f.kind === 'UNUSED_ITEM' && <Btn danger onClick={() => { setTab('tree'); startAction({ kind: 'deactivate', entity: 'item', id: f.itemIds[0], name: itemName(f.itemIds[0]) }); }}>تعطيل</Btn>}
            </div>
          ))}
        </div>
        );
      })()}

      <div hidden={tab !== 'conflicts'}>
        <ConflictsTab stage={stage} active={tab === 'conflicts'} warehouses={allWhs} colorSort={colorSort} onColorSortChange={setColorSort} scopedItemIds={useFullCompanyTree ? null : scopedItemIds} onMsg={setMsg} onChanged={() => { notifyTaxonomyChanged(); scope?.onMutated?.(); void loadTree(); }} />
      </div>

      <div hidden={tab !== 'reconcile'}><ReconcileReviewTab active={tab === 'reconcile'} onMsg={(text) => setMsg({ ok: true, text })} /></div>

      {tab === 'correction' && (
        <div className="space-y-3 text-sm">
          <p>يُحسب من تدقيق الاستيراد: الحالات المؤكدة فقط (ثقة عالية، بلا تعارض في المصدر). لا يُغيَّر أي باركود أو كمية أو تكلفة.</p>
          <Btn onClick={() => void guard(async () => { setPlan(await taxonomyApi.plan()); setExcluded(new Set()); })}>حساب الخطة</Btn>
          {plan && (
            <>
              <div>مؤهل للتصحيح: <b>{plan.eligibleRolls}</b> توب في {plan.groups.length} مجموعة — مستبعد: <b>{plan.excluded.length}</b></div>
              <div className="max-h-72 overflow-auto rounded border">
                {plan.groups.map((g) => (
                  <label key={g.key} className="flex gap-3 border-b px-2 py-1">
                    <input type="checkbox" checked={!g.rollIds.every((id) => excluded.has(id))} onChange={(e) => { const n = new Set(excluded); g.rollIds.forEach((id) => (e.target.checked ? n.delete(id) : n.add(id))); setExcluded(n); }} />
                    <span className="flex-1">{g.itemName} / {g.itemCode} — {g.colorName} / {g.colorCode}</span>
                    <span className="text-slate-500">من: {g.fromItems.join('، ')}</span><span>{g.rollIds.length} توب — {fmt(g.meters)} م</span>
                  </label>
                ))}
              </div>
              <input className="w-full rounded border px-2 py-1" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="سبب التصحيح (إلزامي)" />
              <Btn onClick={() => void guard(async () => {
                if (reason.trim().length < 3) throw new Error('اكتب سبب العملية');
                const r = await taxonomyApi.applyCorrection(reason, [...excluded]);
                setMsg({ ok: true, text: `نُفّذت ${r.operations.length} عملية؛ تخطّي ${r.skipped.length}` });
                setPlan(await taxonomyApi.plan());
              })}>اعتماد وتنفيذ المحدَّد</Btn>
              <details><summary>المستبعدة ({plan.excluded.length})</summary>
                {plan.excluded.slice(0, 500).map((e, i) => <div key={i} className="border-b py-0.5">{e.barcode} — {e.reason}</div>)}</details>
            </>
          )}
        </div>
      )}

      {tab === 'log' && (
        <table className="w-full text-sm">
          <thead><tr className="border-b text-right text-slate-500"><th>التاريخ</th><th>النوع</th><th>السبب</th><th>الأتواب</th><th>الحالة</th><th /></tr></thead>
          <tbody>
            {ops.map((o) => (
              <tr key={o.id} className="border-b">
                <td>{fmtDateTime(new Date(o.created_at))}</td><td>{o.op_type}</td><td>{o.reason}</td>
                <td>{String((o.summary as { rolls?: number; movedRolls?: number }).rolls ?? (o.summary as { movedRolls?: number }).movedRolls ?? '')}</td>
                <td>{o.status === 'UNDONE' ? 'متراجَع عنها' : 'منفّذة'}</td>
                <td>{o.status === 'APPLIED' && <Btn onClick={() => void guard(async () => { await taxonomyApi.undo(o.id); setOps(await taxonomyApi.operations()); notifyTaxonomyChanged(); scope?.onMutated?.(); await loadTree(); setMsg({ ok: true, text: 'تم التراجع' }); })}><RotateCcw className="inline h-3 w-3" /> تراجع</Btn>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
