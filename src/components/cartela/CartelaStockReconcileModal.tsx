import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeftRight, CheckCircle2, Layers, RotateCcw, Settings2, X } from 'lucide-react';
import {
  approveStockReconcile,
  fetchReconcileActions,
  fetchReconcileRolls,
  fetchStockReconcile,
  resolveStockReconcile,
  undoStockReconcile,
  type ReconcileAction,
  type ReconcileActionLog,
  type ReconcilePermissions,
  type ReconcileResolveResult,
  type ReconcileResult,
  type ReconcileRoll,
  type ReconcileRow,
  type ReconcileStatus,
  type ReviewState,
  type UnifiedReconcilePreview,
} from '../../lib/api/cartelaApi';
import { useToast } from '../NonBlockingToast';
import { TaxonomyAuditModal } from './CartelaTreeColorsModal';
import { CartelaBulkColorModal } from './CartelaBulkColorModal';
import type { TaxonomyScope } from '../../pages/inventory/TaxonomyManager';
import { ColorSortSelect } from './ColorSortSelect';
import { DEFAULT_COLOR_SORT_MODE, sortColorEntries, type ColorSortMode } from '../../lib/cartela/colorCodeSort';

export const STATUS_META: Record<ReconcileStatus, { label: string; icon: string; cls: string }> = {
  MATCHED: { label: 'متطابق', icon: '🟢', cls: 'bg-emerald-100 text-emerald-800' },
  TREE_STOCK_NOT_IN_CARTELA: { label: 'غير مضاف للكارتيلة', icon: '🟡', cls: 'bg-amber-100 text-amber-800' },
  STOCK_NOT_IN_TREE: { label: 'بالمخزون وليس بالشجرة', icon: '🟠', cls: 'bg-orange-100 text-orange-800' },
  DIFFERS: { label: 'يختلف عن الشجرة', icon: '🔴', cls: 'bg-red-100 text-red-800' },
  TREE_NO_STOCK: { label: 'بالشجرة بلا رصيد', icon: '🔵', cls: 'bg-sky-100 text-sky-800' },
  CARTELA_NOT_IN_TREE: { label: 'بالكارتيلة فقط', icon: '🟣', cls: 'bg-purple-100 text-purple-800' },
};
export const REVIEW_META: Record<ReviewState, { label: string; cls: string }> = {
  NOT_REVIEWED: { label: 'غير مراجَعة', cls: 'bg-slate-100 text-slate-700' },
  NEEDS_RECONCILE: { label: 'تحتاج مطابقة', cls: 'bg-amber-100 text-amber-800' },
  PARTIAL: { label: 'مطابقة جزئية', cls: 'bg-sky-100 text-sky-800' },
  APPROVED: { label: 'معتمدة', cls: 'bg-emerald-100 text-emerald-800' },
  NEW_DIFFERENCES: { label: 'ظهرت اختلافات جديدة', cls: 'bg-red-100 text-red-800' },
};
const ACTION_LABEL: Record<string, string> = {
  ADOPT_TREE: 'اعتماد تصنيف الشجرة',
  ADOPT_STOCK: 'اعتماد تصنيف المخزون',
  ADOPT_CARTELA: 'اعتماد الكارتيلة',
  MANUAL_EDIT: 'تعديل الاسم والكود يدوياً',
  ADD_SHADE: 'إضافة درجة لونية جديدة',
  MERGE_INTO: 'دمج في اللون الصحيح وتعطيل الخاطئ',
  CARTELA_ONLY: 'إضافة للكارتيلة فقط',
  SWAP_CODES: 'تبديل الأكواد بين لونين',
  BULK_COLOR_CORRECTION: 'التصحيح الجماعي للألوان والأكواد',
  DEFER: 'تأجيل المراجعة',
};
const num = (n: number) => Number(n).toLocaleString('en', { maximumFractionDigits: 3 });
const qtyText = (r: ReconcileRow) => r.qty.rolls ? `${r.qty.rolls} توب` : '—';
const newKey = () => (globalThis.crypto?.randomUUID?.() ?? `k-${Date.now()}-${Math.random().toString(36).slice(2)}`);

function UnifiedPreviewCard({ pv, showAllBarcodes, onToggleBarcodes }: { pv: UnifiedReconcilePreview; showAllBarcodes: boolean; onToggleBarcodes: () => void }) {
  const bc = pv.rolls.barcodes ?? [];
  const visibleBc = showAllBarcodes ? bc : bc.slice(0, 12);
  return (
    <div className="space-y-2 rounded-lg border border-slate-300 bg-slate-50 p-2.5 text-xs" data-testid="reconcile-preview-box">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="font-bold text-slate-900">المعاينة الموحّدة (لم يُنفَّذ شيء بعد)</div>
        <span className="rounded bg-white px-2 py-0.5 text-[11px] text-slate-600 border border-slate-200">
          {pv.item.name} / {pv.item.dsan} · {pv.item.stage === 'FINISHED' ? 'جاهز' : 'خام'}{pv.item.branchName ? ` · ${pv.item.branchName}` : ''}
        </span>
      </div>
      <div className="rounded border border-slate-200 bg-white p-2">
        <span className="text-slate-500">قبل: </span><b>{pv.before.name ?? '—'} {pv.before.code ?? ''}</b>
        <span className="mx-2 text-indigo-600 font-bold">←</span>
        <span className="text-slate-500">بعد: </span><b className="text-emerald-800">{pv.after.name ?? '—'} {pv.after.code ?? ''}</b>
      </div>
      <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
        <div className="rounded bg-white p-1.5 border border-slate-200">الأتواب: <b>{pv.rolls.totalBarcodes}</b></div>
        <div className="rounded bg-white p-1.5 border border-slate-200">الأمتار: <b>{num(pv.totals.meters)} م</b></div>
        <div className="rounded bg-white p-1.5 border border-slate-200">الأوزان: <b>{num(pv.totals.kg)} كغ</b></div>
        <div className="rounded bg-white p-1.5 border border-slate-200">رمز التحقق: <b className="font-mono" dir="ltr">{pv.previewToken.slice(0, 8)}</b></div>
      </div>
      <div className="flex flex-wrap gap-1.5 text-[11px]">
        <span className="rounded-full bg-emerald-100 px-2 py-0.5 font-bold text-emerald-800">متاح: {pv.breakdown.available}</span>
        <span className="rounded-full bg-amber-100 px-2 py-0.5 font-bold text-amber-800">محجوز: {pv.breakdown.reserved}</span>
        <span className="rounded-full bg-slate-200 px-2 py-0.5 font-bold text-slate-800">مباع: {pv.breakdown.sold}</span>
        <span className="rounded-full bg-indigo-100 px-2 py-0.5 font-bold text-indigo-800">مصنعية خارجية: {pv.breakdown.externalMfg}</span>
      </div>
      {bc.length > 0 && (
        <div className="rounded border border-slate-200 bg-white p-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-bold text-slate-700">الباركودات المتأثرة ({pv.rolls.totalBarcodes})</span>
            {bc.length > 12 && (
              <button type="button" onClick={onToggleBarcodes} className="text-indigo-700 underline" data-testid="toggle-all-barcodes">
                {showAllBarcodes ? 'طي القائمة' : `عرض جميع الباركودات (${bc.length})`}
              </button>
            )}
          </div>
          <div className="mt-1 max-h-32 overflow-y-auto font-mono text-[11px] text-slate-700" dir="ltr">
            {visibleBc.join(' · ')}{!showAllBarcodes && bc.length > 12 ? ` … (+${bc.length - 12})` : ''}
          </div>
        </div>
      )}
      {pv.affectedCartelas.length > 0 && (
        <div className="rounded border border-slate-200 bg-white p-2">
          <div className="font-bold text-slate-700 mb-1">الكارتيلات المتأثرة ({pv.affectedCartelas.length})</div>
          <ul className="space-y-0.5">
            {pv.affectedCartelas.map((c, idx) => (
              <li key={`${c.id}-${c.currentCode ?? idx}`} className="flex flex-wrap items-center justify-between gap-2">
                <span>كارتيلة <b>{c.serialNo}</b> {c.hasColor ? `(${c.currentName ?? ''} ${c.currentCode ?? ''}${c.barcodeCode ? ` · ${c.barcodeCode}` : ''})` : '(لا تحتوي اللون حالياً)'}</span>
                <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${c.willUpdate ? 'bg-emerald-100 text-emerald-800' : c.willConflict ? 'bg-red-100 text-red-800' : 'bg-slate-100 text-slate-600'}`}>
                  {c.willUpdate ? 'سيُحدَّث' : c.willConflict ? 'سيحتاج مراجعة' : 'غير متأثرة'}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {(pv.changes.create.length > 0 || pv.changes.update.length > 0 || pv.changes.deactivate.length > 0) && (
        <div className="grid grid-cols-1 gap-1 sm:grid-cols-3">
          {pv.changes.create.length > 0 && <div className="rounded bg-emerald-50 p-1.5 text-emerald-900"><b>سيُنشأ:</b> {pv.changes.create.join('، ')}</div>}
          {pv.changes.update.length > 0 && <div className="rounded bg-indigo-50 p-1.5 text-indigo-900"><b>سيُعدَّل:</b> {pv.changes.update.join('، ')}</div>}
          {pv.changes.deactivate.length > 0 && <div className="rounded bg-amber-50 p-1.5 text-amber-900"><b>سيُعطَّل:</b> {pv.changes.deactivate.join('، ')}</div>}
        </div>
      )}
      <div className="flex flex-wrap gap-3 text-[11px] text-slate-600">
        <span>تعارضات متوقع حلّها: <b className="text-emerald-700">{pv.conflicts.resolved.length}</b></span>
        <span>تعارضات متبقية: <b className="text-amber-700">{pv.conflicts.remaining.length}</b></span>
      </div>
      {pv.blockers.map((b) => <div key={b} className="rounded bg-red-50 p-1.5 font-bold text-red-800">⛔ مانع تنفيذ: {b}</div>)}
      {pv.warnings.map((w) => <div key={w} className="text-amber-800">⚠ {w}</div>)}
    </div>
  );
}

/** نافذة «مطابقة مع المخزون»: مقارنة ثلاثية + جميع أدوات التصحيح الـ11 + تبديل الأكواد الذري + اختيار الجهات والكارتيلات + معاينة موحّدة. */
export function CartelaStockReconcileModal({ cartelaId, onClose, onChanged }: { cartelaId: string; onClose: () => void; onChanged: () => void }) {
  const { showToast } = useToast();
  const [data, setData] = useState<ReconcileResult | null>(null);
  const [perm, setPerm] = useState<ReconcilePermissions>({ move: false, edit: false, undo: false, merge: false, audit: false, delete: false, approveBulk: false });
  const [chosenItemId, setChosenItemId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [filter, setFilter] = useState<'ALL' | ReconcileStatus>('ALL');
  const [open, setOpen] = useState<string | null>(null);
  const [rolls, setRolls] = useState<ReconcileRoll[] | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [action, setAction] = useState<ReconcileAction | null>(null);
  const [target, setTarget] = useState<string>('');
  const [swapWith, setSwapWith] = useState<string>('');
  const [manualName, setManualName] = useState<string>('');
  const [manualCode, setManualCode] = useState<string>('');
  const [updateTree, setUpdateTree] = useState(true);
  const [updateStock, setUpdateStock] = useState(true);
  const [selectedCartelas, setSelectedCartelas] = useState<Set<string>>(new Set());
  const [reason, setReason] = useState('');
  const [note, setNote] = useState('');
  const [preview, setPreview] = useState<ReconcileResolveResult | null>(null);
  const [showAllBarcodes, setShowAllBarcodes] = useState(false);
  const [busy, setBusy] = useState(false);
  const [history, setHistory] = useState<ReconcileActionLog[]>([]);
  const [colorSort, setColorSort] = useState<ColorSortMode>(DEFAULT_COLOR_SORT_MODE);
  const [refreshing, setRefreshing] = useState(false);
  const [auditScope, setAuditScope] = useState<TaxonomyScope | null>(null);
  const [showBulkModal, setShowBulkModal] = useState(false);
  const auditMutatedRef = useRef(false);
  const [reqKey, setReqKey] = useState(newKey());

  const load = useCallback(async (background = false, explicitItemId?: string | null) => {
    setErr('');
    if (background) setRefreshing(true);
    try {
      const r = await fetchStockReconcile(cartelaId, { itemId: explicitItemId !== undefined ? explicitItemId : chosenItemId });
      setData(r.data); setPerm(r.permissions);
      setSelectedCartelas((prev) => prev.size ? prev : new Set((r.data.linkedCartelas ?? []).map((c) => c.id)));
      setHistory(await fetchReconcileActions(cartelaId).catch(() => []));
      return r.data;
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'تعذّر جلب المطابقة');
      return null;
    } finally {
      if (background) setRefreshing(false);
      else setLoading(false);
    }
  }, [cartelaId, chosenItemId]);
  useEffect(() => { void load(); }, [load]);

  const row = useMemo(() => data?.rows.find((r) => r.key === open) ?? null, [data, open]);
  const rows = useMemo(() => sortColorEntries(
    (data?.rows ?? []).filter((r) => filter === 'ALL' || r.status === filter),
    (r) => r.treeCode ?? r.stockCode ?? r.cartelaCode ?? '',
    (r) => r.colorName,
    colorSort,
    (r) => r.key,
  ), [data, filter, colorSort]);
  const targetOptions = useMemo(() => {
    const opts = (data?.rows ?? []).filter((r) => r.treeCodeCategoryId);
    const sameName = opts.filter((r) => r.colorName === row?.colorName);
    const others = opts.filter((r) => r.colorName !== row?.colorName);
    return [
      ...sortColorEntries(sameName, (r) => r.treeCode, (r) => r.treeName ?? r.colorName, colorSort, (r) => r.key),
      ...sortColorEntries(others, (r) => r.treeCode, (r) => r.treeName ?? r.colorName, colorSort, (r) => r.key),
    ];
  }, [data, row, colorSort]);
  const swapOptions = useMemo(() => sortColorEntries(
    (data?.rows ?? []).filter((r) => r.key !== row?.key && (r.stockCode || r.treeCode || r.cartelaCode)),
    (r) => r.stockCode ?? r.treeCode ?? r.cartelaCode ?? '',
    (r) => r.colorName,
    colorSort,
    (r) => r.key,
  ), [data, row, colorSort]);

  const buildAuditScope = useCallback((targetRow?: ReconcileRow | null): TaxonomyScope => {
    const matchedIds = data?.matchedItemIds ?? [];
    const primaryItemId = data?.fabricItemId ?? (matchedIds.length === 1 ? matchedIds[0] : null);
    const colorFilters: Array<{ name?: string | null; code?: string | null }> = [];
    if (targetRow) {
      colorFilters.push({ name: targetRow.colorName, code: targetRow.treeCode ?? targetRow.stockCode ?? targetRow.cartelaCode });
      if (targetRow.stockName || targetRow.stockCode) colorFilters.push({ name: targetRow.stockName, code: targetRow.stockCode });
      if (targetRow.treeName || targetRow.treeCode) colorFilters.push({ name: targetRow.treeName, code: targetRow.treeCode });
      if (targetRow.cartelaName || targetRow.cartelaCode) colorFilters.push({ name: targetRow.cartelaName, code: targetRow.cartelaCode });
      for (const rel of targetRow.related) colorFilters.push({ name: rel.name, code: rel.code });
    }
    return {
      branchName: data?.branchName || undefined,
      itemId: primaryItemId,
      itemIds: primaryItemId ? undefined : matchedIds,
      itemName: data?.material || undefined,
      designCode: data?.dsan || undefined,
      stage: data?.stage ?? 'FINISHED',
      colorFilters: targetRow ? colorFilters : undefined,
      initialTab: 'tree',
      hideReconcileTab: true,
      onMutated: () => { auditMutatedRef.current = true; },
    };
  }, [data]);

  const openAudit = (targetRow?: ReconcileRow | null) => {
    auditMutatedRef.current = false;
    setAuditScope(buildAuditScope(targetRow));
  };

  const closeAudit = async () => {
    const hadMutation = auditMutatedRef.current;
    setAuditScope(null);
    const prevOpenKey = open;
    const fresh = await load(true);
    if (fresh) {
      if (prevOpenKey) {
        const updatedRow = fresh.rows.find((r) => r.key === prevOpenKey);
        if (!updatedRow) {
          setOpen(null); setAction(null); setPreview(null); setRolls(null);
        } else {
          if (action && !updatedRow.allowedActions.includes(action)) { setAction(null); setPreview(null); }
          if (updatedRow.stockColorIds.length) {
            try { setRolls(await fetchReconcileRolls(cartelaId, prevOpenKey, chosenItemId)); } catch { /* keep */ }
          } else setRolls([]);
        }
      }
      if (hadMutation) onChanged();
    }
  };

  const openRow = async (r: ReconcileRow, presetAction?: ReconcileAction) => {
    setOpen(r.key); setAction(presetAction ?? null); setPreview(null); setShowAllBarcodes(false);
    setPicked(new Set()); setReason(''); setNote(''); setRolls(null); setSwapWith('');
    setManualName(r.stockName ?? r.treeName ?? r.cartelaName ?? r.colorName);
    setManualCode(r.stockCode ?? r.treeCode ?? r.cartelaCode ?? '');
    setUpdateTree(true);
    setUpdateStock(r.stockColorIds.length > 0);
    setSelectedCartelas(new Set((data?.linkedCartelas ?? []).map((c) => c.id)));
    setTarget(r.suggestedTargetCodeCategoryId ?? data?.rows.find((x) => x.treeCodeCategoryId && x.colorName === r.colorName && x.key !== r.key)?.treeCodeCategoryId ?? '');
    if (r.stockColorIds.length) {
      try { setRolls(await fetchReconcileRolls(cartelaId, r.key, chosenItemId)); } catch { setRolls([]); }
    }
  };

  const openQuickSwap = () => {
    if (!data || data.rows.length < 2) return;
    const first = rows[0] ?? data.rows[0];
    if (first) void openRow(first, 'SWAP_CODES');
  };

  const allowedForUser = (a: ReconcileAction) =>
    a === 'ADOPT_TREE' ? perm.move
      : a === 'ADOPT_STOCK' ? perm.edit
      : a === 'ADD_SHADE' ? perm.move && perm.edit
      : a === 'MERGE_INTO' ? perm.move && perm.merge
      : a === 'SWAP_CODES' ? perm.move && perm.edit
      : a === 'ADOPT_CARTELA' ? perm.edit && (updateStock ? perm.move : true)
      : a === 'MANUAL_EDIT' ? perm.edit && (updateStock ? perm.move : true)
      : perm.edit;

  const body = (previewFlag: boolean, key: string) => ({
    action: action!,
    rowKey: row!.key,
    targetCodeCategoryId: action === 'ADOPT_TREE' || action === 'MERGE_INTO' ? target || null : null,
    swapWithRowKey: action === 'SWAP_CODES' ? swapWith || null : null,
    manualName: action === 'MANUAL_EDIT' ? manualName.trim() : null,
    manualCode: action === 'MANUAL_EDIT' ? manualCode.trim() : null,
    rollIds: picked.size ? [...picked] : undefined,
    updateTree: action === 'SWAP_CODES' || action === 'ADOPT_CARTELA' || action === 'MANUAL_EDIT' ? updateTree : undefined,
    updateStock: action === 'SWAP_CODES' || action === 'ADOPT_CARTELA' || action === 'MANUAL_EDIT' ? updateStock : undefined,
    selectedCartelaIds: (data?.linkedCartelas?.length ?? 0) > 0 && (action === 'SWAP_CODES' || action === 'ADOPT_STOCK' || action === 'MANUAL_EDIT' || action === 'ADOPT_CARTELA') ? [...selectedCartelas] : undefined,
    chosenItemId,
    previewToken: !previewFlag ? (preview?.unifiedPreview?.previewToken ?? data?.previewToken ?? null) : null,
    reason: reason.trim(),
    note: note.trim() || null,
    requestKey: key,
    preview: previewFlag,
  });

  const doPreview = async () => {
    if (!row || !action) return;
    setBusy(true); setPreview(null); setShowAllBarcodes(false);
    try { setPreview(await resolveStockReconcile(cartelaId, body(true, reqKey))); }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّرت المعاينة' }); }
    finally { setBusy(false); }
  };

  const doApply = async () => {
    if (!row || !action) return;
    setBusy(true);
    try {
      await resolveStockReconcile(cartelaId, body(false, reqKey));
      showToast({ type: 'success', message: 'تم تنفيذ القرار وتسجيله (قابل للتراجع من سجل الإجراءات)' });
      setAction(null); setPreview(null); setOpen(null); setReqKey(newKey()); onChanged(); await load(true);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'تعذّر التنفيذ';
      showToast({ type: 'error', message: msg });
      if (/تغيّرت البيانات|STALE_PREVIEW/.test(msg)) { setPreview(null); await load(true); }
    } finally { setBusy(false); }
  };

  const undo = async (id: string) => {
    if (!window.confirm('التراجع عن هذا الإجراء وإعادة الحالة السابقة بالكامل؟')) return;
    try { await undoStockReconcile(cartelaId, id); showToast({ type: 'success', message: 'تم التراجع بالكامل' }); onChanged(); await load(true); }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر التراجع' }); }
  };

  const approve = async () => {
    setBusy(true);
    try { setData(await approveStockReconcile(cartelaId, chosenItemId)); showToast({ type: 'success', message: 'اعتُمدت مطابقة الكارتيلة' }); onChanged(); await load(true); }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر الاعتماد' }); }
    finally { setBusy(false); }
  };

  const needsReason = reason.trim().length >= 3;
  const actionReady = action
    && needsReason
    && !((action === 'ADOPT_TREE' || action === 'MERGE_INTO') && !target)
    && !(action === 'SWAP_CODES' && !swapWith)
    && !(action === 'MANUAL_EDIT' && (!manualName.trim() || !manualCode.trim()));

  return (
    <div className="fixed inset-0 z-[1200] flex items-stretch justify-center bg-black/50 p-0 md:items-center md:p-4" role="dialog" aria-modal="true" data-testid="stock-reconcile-modal">
      <div className="flex h-full w-full max-w-6xl flex-col bg-white md:h-auto md:max-h-[94vh] md:rounded-xl" dir="rtl">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 p-3">
          <div>
            <h3 className="text-base font-bold text-slate-900">مطابقة مع المخزون — كارتيلة {data?.serialNo ?? ''}</h3>
            <p className="text-xs text-slate-500">{data ? `${data.material} / ${data.dsan}` : ''}{data?.branchName ? ` · ${data.branchName}` : ''}{data && !data.treeMatched ? ' — لا تطابق مؤكد بشجرة التصنيفات' : ''}</p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {data && data.rows.length >= 2 && perm.edit && perm.move && (
              <button
                type="button"
                onClick={openQuickSwap}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-xs font-bold text-amber-900 hover:bg-amber-100"
                data-testid="open-swap-codes"
              >
                <ArrowLeftRight className="h-3.5 w-3.5" /> تبديل كودين
              </button>
            )}
            {data && (
              <button
                type="button"
                onClick={() => setShowBulkModal(true)}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-emerald-300 bg-emerald-50 px-2.5 py-1.5 text-xs font-bold text-emerald-900 hover:bg-emerald-100"
                title={perm.approveBulk ? 'فتح التصحيح الجماعي لكل ألوان الخامة والأكواد في جدول واحد' : 'عرض جدول التصحيح الجماعي (اعتماد التغييرات يتطلب taxonomy.approve_bulk)'}
                data-testid="open-bulk-color-correction"
              >
                <Layers className="h-3.5 w-3.5" /> التصحيح الجماعي للألوان والأكواد
              </button>
            )}
            {data && (
              <button
                type="button"
                onClick={() => openAudit(null)}
                className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-indigo-300 bg-indigo-50 px-2.5 py-1.5 text-xs font-bold text-indigo-800 hover:bg-indigo-100"
                title={perm.audit === false ? 'يتطلب صلاحية تدقيق التصنيفات (taxonomy.audit)' : 'فتح تدقيق التصنيفات لكل ألوان هذه الخامة والدسان'}
                data-testid="open-taxonomy-audit-all"
              >
                <Settings2 className="h-3.5 w-3.5" /> تدقيق التصنيفات
              </button>
            )}
            {data && <span className={`whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-bold ${REVIEW_META[data.review.state].cls}`} data-testid="reconcile-state">{REVIEW_META[data.review.state].label}{data.remaining ? ` · ${data.remaining} متبقٍ` : ''}</span>}
            {refreshing && <span className="text-xs text-indigo-600">تحديث…</span>}
            <button type="button" onClick={onClose} aria-label="إغلاق" className="rounded-lg p-1.5 hover:bg-slate-100"><X className="h-5 w-5" /></button>
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
          {loading && <p className="text-sm text-slate-500">جارٍ التحميل…</p>}
          {err && <p className="rounded bg-red-50 p-2 text-sm text-red-700">{err}</p>}

          {data && (data.ambiguousItems?.length ?? 0) > 0 && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm" data-testid="ambiguous-items-picker">
              <div className="font-bold text-amber-900">⚠ توجد أكثر من خامة تحمل الاسم والدسان نفسيهما — اختر الخامة الصحيحة قبل المتابعة:</div>
              <div className="mt-2 flex flex-wrap gap-2">
                {data.ambiguousItems!.map((it) => (
                  <button key={it.id} type="button" onClick={() => { setChosenItemId(it.id); void load(true, it.id); }}
                    className="rounded-lg border border-amber-400 bg-white px-3 py-1.5 text-xs font-bold text-amber-900 hover:bg-amber-100">
                    {it.name} / {it.code} ({it.rolls} توب) — {it.id.slice(0, 8)}
                  </button>
                ))}
              </div>
            </div>
          )}

          {data && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap gap-1.5 text-xs" data-testid="reconcile-legend">
                  <button type="button" onClick={() => setFilter('ALL')} className={`rounded-full px-2.5 py-1 font-bold ${filter === 'ALL' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700'}`}>الكل ({data.rows.length})</button>
                  {(Object.keys(STATUS_META) as ReconcileStatus[]).map((s) => (
                    <button key={s} type="button" onClick={() => setFilter(filter === s ? 'ALL' : s)} className={`rounded-full px-2.5 py-1 font-bold ${STATUS_META[s].cls} ${filter === s ? 'ring-2 ring-slate-900' : ''}`}>{STATUS_META[s].icon} {STATUS_META[s].label} ({data.counts[s]})</button>
                  ))}
                </div>
                <ColorSortSelect value={colorSort} onChange={setColorSort} />
              </div>
              <p className="text-xs text-slate-600">إجمالي المخزون المقارَن: {data.totals.rolls} توب — {num(data.totals.meters)} م — {num(data.totals.kg)} كغ (لا تتغير بأي معالجة · الباركودات المطبوعة ثابتة افتراضياً)</p>

              <div className="hidden overflow-x-auto md:block">
                <table className="w-full text-sm" data-testid="reconcile-table">
                  <thead className="bg-slate-50 text-xs text-slate-600"><tr>
                    <th className="p-2 text-right">اللون</th><th className="p-2">الشجرة</th><th className="p-2">المخزون</th><th className="p-2">الكارتيلة</th>
                    <th className="p-2">الأتواب</th><th className="p-2">أمتار</th><th className="p-2">كغ</th><th className="p-2">متاح/محجوز</th><th className="p-2 text-right">الحالة</th><th className="p-2 text-right">الإجراء المقترح</th><th className="p-2 text-center">تدقيق</th>
                  </tr></thead>
                  <tbody>
                    {rows.map((r) => (
                      <tr key={r.key} className={`cursor-pointer border-t hover:bg-slate-50 ${open === r.key ? 'bg-indigo-50' : ''}`} onClick={() => void openRow(r)} data-testid="reconcile-row">
                        <td className="p-2 font-bold">{r.colorName}</td>
                        <td className="p-2 text-center font-mono" dir="ltr">{r.treeCode ?? '—'}</td>
                        <td className="p-2 text-center font-mono" dir="ltr">{r.stockCode ?? '—'}</td>
                        <td className="p-2 text-center font-mono" dir="ltr">{r.cartelaCode ?? '—'}</td>
                        <td className="p-2 text-center">{qtyText(r)}</td>
                        <td className="p-2 text-center">{r.qty.meters ? num(r.qty.meters) : '—'}</td>
                        <td className="p-2 text-center">{r.qty.kg ? num(r.qty.kg) : '—'}</td>
                        <td className="p-2 text-center text-xs">{r.qty.rolls ? `${r.qty.availableRolls} / ${r.qty.reservedRolls}` : '—'}</td>
                        <td className="p-2"><span className={`rounded-full px-2 py-0.5 text-xs font-bold ${STATUS_META[r.status].cls}`}>{STATUS_META[r.status].icon} {STATUS_META[r.status].label}</span>{r.deferredNote !== null && <span className="mr-1 text-[11px] text-slate-500">⏸ {r.deferredNote || 'مؤجّل'}</span>}</td>
                        <td className="p-2 text-xs text-slate-600">{r.suggestedAction}</td>
                        <td className="p-2 text-center">
                          <button type="button" onClick={(e) => { e.stopPropagation(); openAudit(r); }} className="inline-flex items-center gap-1 whitespace-nowrap rounded-md border border-indigo-200 bg-white px-2 py-1 text-[11px] font-bold text-indigo-700 hover:bg-indigo-50" title="تدقيق التصنيفات لهذا اللون وطرف التعارض" data-testid="row-taxonomy-audit">
                            <Settings2 className="h-3 w-3" /> تدقيق
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <ul className="space-y-2 md:hidden" data-testid="reconcile-cards">
                {rows.map((r) => (
                  <li key={r.key} className={`rounded-lg border p-2 text-sm ${open === r.key ? 'border-indigo-400 bg-indigo-50' : 'border-slate-200'}`} onClick={() => void openRow(r)}>
                    <div className="flex items-center justify-between"><b>{r.colorName}</b><span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${STATUS_META[r.status].cls}`}>{STATUS_META[r.status].icon} {STATUS_META[r.status].label}</span></div>
                    <div className="mt-1 grid grid-cols-3 gap-1 text-center text-xs"><span>شجرة <b dir="ltr">{r.treeCode ?? '—'}</b></span><span>مخزون <b dir="ltr">{r.stockCode ?? '—'}</b></span><span>كارتيلة <b dir="ltr">{r.cartelaCode ?? '—'}</b></span></div>
                    <div className="mt-1 text-xs text-slate-600">{qtyText(r)}{r.qty.meters ? ` · ${num(r.qty.meters)} م` : ''}{r.qty.kg ? ` · ${num(r.qty.kg)} كغ` : ''}{r.qty.rolls ? ` · متاح ${r.qty.availableRolls} / محجوز ${r.qty.reservedRolls}` : ''}</div>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      <div className="text-[11px] text-slate-500">{r.suggestedAction}</div>
                      <button type="button" onClick={(e) => { e.stopPropagation(); openAudit(r); }} className="inline-flex shrink-0 items-center gap-1 rounded-md border border-indigo-200 bg-white px-2 py-1 text-[11px] font-bold text-indigo-700 hover:bg-indigo-50" data-testid="row-taxonomy-audit-mobile">
                        <Settings2 className="h-3 w-3" /> تدقيق
                      </button>
                    </div>
                  </li>
                ))}
              </ul>

              {row && (
                <div className="space-y-2 rounded-lg border border-indigo-200 bg-indigo-50/40 p-3" data-testid="reconcile-detail">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <b>{row.colorName} — {STATUS_META[row.status].icon} {STATUS_META[row.status].label}</b>
                    <div className="flex items-center gap-2">
                      <button type="button" onClick={() => openAudit(row)} className="inline-flex items-center gap-1 rounded border border-indigo-300 bg-white px-2 py-0.5 text-xs font-bold text-indigo-800 hover:bg-indigo-50" data-testid="detail-taxonomy-audit"><Settings2 className="h-3 w-3" /> تدقيق التصنيفات لهذا اللون</button>
                      <button type="button" className="text-xs text-slate-500" onClick={() => setOpen(null)}>إخفاء</button>
                    </div>
                  </div>
                  {row.blockedReason && <p className="rounded border border-amber-300 bg-amber-50 p-2 text-xs font-bold text-amber-900" data-testid="reconcile-blocked">⚠ {row.blockedReason}</p>}
                  {row.related.length > 0 && <p className="text-xs text-slate-700">أكواد/أسماء مقابلة: {row.related.map((x) => `${x.source === 'TREE' ? 'الشجرة' : x.source === 'STOCK' ? 'المخزون' : 'الكارتيلة'}: ${x.name} ${x.code}`).join('، ')}</p>}

                  {rolls && rolls.length > 0 && (
                    <details open={rolls.length <= 12} className="rounded border border-slate-200 bg-white p-2 text-xs">
                      <summary className="cursor-pointer font-bold">أتواب اللون بالمخزون ({rolls.length}) — حدّد أتواباً بعينها لمعالجتها منفردة{picked.size ? ` (محدد ${picked.size})` : ''}</summary>
                      <div className="mt-1 max-h-48 overflow-y-auto">
                        {rolls.map((x) => (
                          <label key={x.id} className="flex items-center gap-2 py-0.5">
                            <input type="checkbox" checked={picked.has(x.id)} onChange={() => { setPreview(null); setPicked((p) => { const n = new Set(p); if (n.has(x.id)) n.delete(x.id); else n.add(x.id); return n; }); }} />
                            <span className="font-mono" dir="ltr">{x.barcode}</span><span>{num(x.qty)} {x.entry_basis === 'WEIGHT' ? 'كغ' : 'م'}</span><span className="text-slate-500">{x.status === 'RESERVED' ? 'محجوز' : 'متاح'}</span><span className="text-slate-400">{x.warehouse ?? ''}</span>
                          </label>
                        ))}
                      </div>
                    </details>
                  )}

                  <div className="flex flex-wrap gap-1.5">
                    {row.allowedActions.map((a) => (
                      <button key={a} type="button" disabled={!allowedForUser(a)} title={allowedForUser(a) ? '' : 'يتطلب صلاحية إدارة التصنيفات'} onClick={() => { setAction(a); setPreview(null); setReqKey(newKey()); }}
                        className={`rounded-lg px-3 py-1.5 text-xs font-bold disabled:opacity-40 ${action === a ? 'bg-indigo-600 text-white' : 'border border-indigo-300 bg-white text-indigo-800'}`} data-testid={`act-${a}`}>
                        {a === 'ADOPT_TREE' && row.blockedReason ? 'نقل الأتواب إلى اللون الموجود بالكارتيلة' : ACTION_LABEL[a]}
                      </button>
                    ))}
                  </div>

                  {action && (
                    <div className="space-y-2 rounded border border-slate-200 bg-white p-2.5 text-sm">
                      {(action === 'ADOPT_TREE' || action === 'MERGE_INTO') && (
                        <label className="flex flex-col text-xs font-bold">{action === 'MERGE_INTO' ? 'اللون الصحيح الذي يُدمج فيه' : 'لون الشجرة المعتمد'}
                          <select value={target} onChange={(e) => { setTarget(e.target.value); setPreview(null); }} className="mt-1 rounded border border-slate-300 p-1.5 text-sm font-normal" data-testid="reconcile-target">
                            <option value="">— اختر —</option>
                            {targetOptions.map((r) => <option key={r.treeCodeCategoryId!} value={r.treeCodeCategoryId!}>{r.treeName} — {r.treeCode}</option>)}
                          </select>
                        </label>
                      )}

                      {action === 'SWAP_CODES' && (
                        <label className="flex flex-col text-xs font-bold">التبديل مع اللون الثاني (تبديل ذري: {row.colorName} {row.stockCode ?? row.treeCode ?? row.cartelaCode} ↔ …)
                          <select value={swapWith} onChange={(e) => { setSwapWith(e.target.value); setPreview(null); }} className="mt-1 rounded border border-slate-300 p-1.5 text-sm font-normal" data-testid="reconcile-swap-with">
                            <option value="">— اختر اللون الثاني —</option>
                            {swapOptions.map((r) => (
                              <option key={r.key} value={r.key}>{r.colorName} — {r.stockCode ?? r.treeCode ?? r.cartelaCode}</option>
                            ))}
                          </select>
                        </label>
                      )}

                      {action === 'MANUAL_EDIT' && (
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <label className="flex flex-col text-xs font-bold">اسم اللون الجديد
                            <input value={manualName} onChange={(e) => { setManualName(e.target.value); setPreview(null); }} className="mt-1 rounded border border-slate-300 p-1.5 text-sm font-normal" data-testid="reconcile-manual-name" />
                          </label>
                          <label className="flex flex-col text-xs font-bold">كود اللون الجديد
                            <input value={manualCode} onChange={(e) => { setManualCode(e.target.value); setPreview(null); }} dir="ltr" className="mt-1 rounded border border-slate-300 p-1.5 font-mono text-sm font-normal" data-testid="reconcile-manual-code" />
                          </label>
                        </div>
                      )}

                      {(action === 'SWAP_CODES' || action === 'ADOPT_CARTELA' || action === 'MANUAL_EDIT' || action === 'ADOPT_STOCK') && (
                        <div className="space-y-1.5 rounded border border-slate-200 bg-slate-50 p-2 text-xs" data-testid="reconcile-targets-box">
                          <div className="font-bold text-slate-700">الجهات المستهدفة بالتحديث:</div>
                          <div className="flex flex-wrap gap-3">
                            {(action === 'SWAP_CODES' || action === 'ADOPT_CARTELA' || action === 'MANUAL_EDIT') && (
                              <label className="inline-flex items-center gap-1.5"><input type="checkbox" checked={updateTree} onChange={(e) => { setUpdateTree(e.target.checked); setPreview(null); }} /> شجرة التصنيفات</label>
                            )}
                            {(action === 'SWAP_CODES' || action === 'ADOPT_CARTELA' || action === 'MANUAL_EDIT') && row.stockColorIds.length > 0 && (
                              <label className="inline-flex items-center gap-1.5"><input type="checkbox" checked={updateStock} onChange={(e) => { setUpdateStock(e.target.checked); setPreview(null); }} /> المخزون (الأتواب)</label>
                            )}
                          </div>
                          {(data.linkedCartelas?.length ?? 0) > 0 && (
                            <div className="pt-1">
                              <div className="text-[11px] font-bold text-slate-600 mb-1">الكارتيلات المرتبطة (غير المحدّدة ستتحول إلى «تحتاج مراجعة»):</div>
                              <div className="flex flex-wrap gap-2">
                                {data.linkedCartelas!.map((c) => (
                                  <label key={c.id} className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5">
                                    <input
                                      type="checkbox"
                                      checked={selectedCartelas.has(c.id)}
                                      onChange={() => {
                                        setPreview(null);
                                        setSelectedCartelas((prev) => { const n = new Set(prev); if (n.has(c.id)) n.delete(c.id); else n.add(c.id); return n; });
                                      }}
                                      data-testid={`target-cartela-${c.serialNo}`}
                                    />
                                    <span>كارتيلة <b>{c.serialNo}</b>{c.approved ? ' ✓' : ''}</span>
                                  </label>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}

                      {action === 'DEFER' && <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="ملاحظة للعودة إليها لاحقاً" className="w-full rounded border border-slate-300 p-1.5 text-sm" data-testid="reconcile-note" />}
                      <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="سبب القرار (مطلوب — 3 أحرف على الأقل)" className="w-full rounded border border-slate-300 p-1.5 text-sm" data-testid="reconcile-reason" />
                      <div className="flex flex-wrap gap-2">
                        {action !== 'DEFER' && action !== 'CARTELA_ONLY' && (
                          <button type="button" disabled={busy || !actionReady} onClick={() => void doPreview()} className="rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-bold disabled:opacity-40" data-testid="reconcile-preview">معاينة قبل التنفيذ</button>
                        )}
                        <button
                          type="button"
                          disabled={busy || !actionReady || (action !== 'DEFER' && action !== 'CARTELA_ONLY' && (!preview || (preview.unifiedPreview?.blockers?.length ?? 0) > 0))}
                          onClick={() => void doApply()}
                          className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-40"
                          data-testid="reconcile-apply"
                        >
                          {busy ? 'جارٍ…' : 'تنفيذ القرار'}
                        </button>
                      </div>
                      {preview?.unifiedPreview && (
                        <UnifiedPreviewCard pv={preview.unifiedPreview} showAllBarcodes={showAllBarcodes} onToggleBarcodes={() => setShowAllBarcodes((v) => !v)} />
                      )}
                    </div>
                  )}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-2">
                <div className="text-xs text-slate-600">{data.review.reviewedBy ? `آخر مراجعة: ${data.review.reviewedBy}${data.review.reviewedAt ? ' — ' + new Date(data.review.reviewedAt).toLocaleString('en-GB') : ''}` : 'لم تُراجع بعد'}{data.review.state === 'NEW_DIFFERENCES' && data.review.newKeys.length ? ` — ${data.review.newKeys.length} لون جديد بالمخزون بعد الاعتماد` : ''}</div>
                <button type="button" disabled={busy || data.remaining > 0 || !perm.edit || (data.ambiguousItems?.length ?? 0) > 0} onClick={() => void approve()} className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-40" title={data.remaining > 0 ? 'عالج الاختلافات المتبقية أولاً' : perm.edit ? '' : 'يتطلب صلاحية إدارة التصنيفات'} data-testid="reconcile-approve"><CheckCircle2 className="h-4 w-4" /> اعتماد المطابقة</button>
              </div>
              {history.length > 0 && (
                <details className="rounded border border-slate-200 p-2 text-xs">
                  <summary className="cursor-pointer font-bold">سجل الإجراءات ({history.length})</summary>
                  <ul className="mt-1 space-y-1">
                    {history.map((h) => (
                      <li key={h.id} className="flex flex-wrap items-center gap-2">
                        <span>{new Date(h.created_at).toLocaleString('en-GB')}</span><b>{ACTION_LABEL[h.action as ReconcileAction] ?? h.action}</b><span>{h.color_key}</span><span className="text-slate-500">{h.user_name ?? ''}</span><span className="text-slate-500">{h.reason ?? ''}</span>
                        <span className={h.status === 'UNDONE' || h.status === 'CLEARED' ? 'text-slate-400' : 'text-emerald-700'}>{h.status === 'UNDONE' ? 'مُتراجَع عنه' : h.status === 'CLEARED' ? 'أُلغي' : h.status === 'DEFERRED' ? 'مؤجّل' : 'نُفّذ'}</span>
                        {(h.status === 'APPLIED' || h.status === 'DEFERRED') && perm.undo && <button type="button" onClick={() => void undo(h.id)} className="inline-flex items-center gap-1 text-red-700" data-testid={`undo-${h.id}`}><RotateCcw className="h-3 w-3" />تراجع</button>}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </>
          )}
        </div>
      </div>
      {auditScope && <TaxonomyAuditModal scope={auditScope} onClose={() => void closeAudit()} />}
      {showBulkModal && (
        <CartelaBulkColorModal
          cartelaId={cartelaId}
          chosenItemId={data?.fabricItemId ?? chosenItemId}
          onClose={() => setShowBulkModal(false)}
          onApplied={async () => { onChanged(); await load(true); }}
        />
      )}
    </div>
  );
}
