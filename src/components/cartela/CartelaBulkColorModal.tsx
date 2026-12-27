import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, Eye, Layers, RefreshCw, ShieldAlert, Sparkles, X } from 'lucide-react';
import {
  applyBulkColors,
  fetchBulkColorTable,
  fetchBulkRowRolls,
  previewBulkColors,
  type BulkColorRow,
  type BulkColorTableResult,
  type BulkEditRowInput,
  type BulkPreviewResult,
  type BulkRollDetail,
  type ReconcilePermissions,
} from '../../lib/api/cartelaApi';
import { useToast } from '../NonBlockingToast';
import { ColorSortSelect } from './ColorSortSelect';
import { DEFAULT_COLOR_SORT_MODE, sortColorEntries, type ColorSortMode } from '../../lib/cartela/colorCodeSort';
import { taxonomyApi } from '../../lib/api/taxonomyApi';

type BulkFilter = 'ALL' | 'CONFLICTS' | 'SHARED' | 'EMPTY' | 'MISSING_CARTELA' | 'EDITED';

interface DraftRow {
  targetName: string;
  targetCode: string;
  addToCartela: boolean;
  deactivateEmpty: boolean;
  isolateShared: boolean;
}

const num = (n: number) => Number(n || 0).toLocaleString('en', { maximumFractionDigits: 3 });
const newKey = () => (globalThis.crypto?.randomUUID?.() ?? `bk-${Date.now()}-${Math.random().toString(36).slice(2)}`);

const ROLL_STATUS_AR: Record<string, string> = {
  AVAILABLE: 'متاح',
  RESERVED: 'محجوز',
  SOLD: 'مباع',
  AT_EXTERNAL_JOB: 'مصنعية خارجية',
  INACTIVE: 'غير فعال',
};

const ROW_STATUS_CLS: Record<BulkColorRow['status'], string> = {
  MATCHED: 'bg-emerald-100 text-emerald-800',
  DIFFERS: 'bg-red-100 text-red-800',
  MISSING_IN_CARTELA: 'bg-amber-100 text-amber-800',
  STOCK_NOT_IN_TREE: 'bg-orange-100 text-orange-800',
  EMPTY_DEF: 'bg-sky-100 text-sky-800',
  CARTELA_ONLY: 'bg-purple-100 text-purple-800',
};

function isDraftChanged(row: BulkColorRow, d?: DraftRow): boolean {
  if (!d) return false;
  return (
    d.targetName.trim() !== row.defaultTargetName.trim()
    || d.targetCode.trim().toUpperCase() !== row.defaultTargetCode.trim().toUpperCase()
    || d.addToCartela
    || d.deactivateEmpty
    || d.isolateShared
  );
}

export function CartelaBulkColorModal({
  cartelaId,
  itemId: propItemId,
  chosenItemId,
  onClose,
  onApplied,
}: {
  cartelaId?: string | null;
  itemId?: string | null;
  chosenItemId?: string | null;
  onClose: () => void;
  onApplied: () => void | Promise<void>;
}) {
  const isItemMode = !cartelaId && Boolean(propItemId);
  const { showToast } = useToast();
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [err, setErr] = useState('');
  const [data, setData] = useState<BulkColorTableResult | null>(null);
  const [perm, setPerm] = useState<ReconcilePermissions>({ move: false, edit: false, undo: false, merge: false, audit: false, approveBulk: false });
  const [pickedItemId, setPickedItemId] = useState<string | null>(chosenItemId ?? propItemId ?? null);
  const [drafts, setDrafts] = useState<Record<string, DraftRow>>({});
  const [itemNameDraft, setItemNameDraft] = useState('');
  const [itemCodeDraft, setItemCodeDraft] = useState('');
  const [itemDesignNoDraft, setItemDesignNoDraft] = useState('');
  const [filter, setFilter] = useState<BulkFilter>('ALL');
  const [search, setSearch] = useState('');
  const [colorSort, setColorSort] = useState<ColorSortMode>(DEFAULT_COLOR_SORT_MODE);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const [rollsCache, setRollsCache] = useState<Record<string, BulkRollDetail[]>>({});
  const [rollsLoadingKey, setRollsLoadingKey] = useState<string | null>(null);
  const [updateStock, setUpdateStock] = useState(true);
  const [updateTree, setUpdateTree] = useState(true);
  const [selectedCartelas, setSelectedCartelas] = useState<Set<string>>(new Set(cartelaId ? [cartelaId] : []));
  const [reason, setReason] = useState('');
  const [preview, setPreview] = useState<BulkPreviewResult | null>(null);
  const [showAllBarcodes, setShowAllBarcodes] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reqKey, setReqKey] = useState(newKey);
  const [showDisabled, setShowDisabled] = useState(false);
  const [lastApplyResult, setLastApplyResult] = useState<{
    rolls: number;
    treeNodesUpdated: number;
    cartelaColorsUpdated: number;
    cartelaColorsAdded: number;
    cartelaColorsDeleted: number;
    cartelaRelinked: number;
    variantsDeactivated: number;
    isolatedColorsCount: number;
    remainingConflicts: number;
    remainingConflictDetails: Array<{ rowKey: string; label: string; conflicts: string[] }>;
  } | null>(null);

  const canApply = Boolean(perm.approveBulk);
  const canPreview = Boolean(perm.audit || perm.edit || perm.approveBulk);

  const initDrafts = (rows: BulkColorRow[]) => {
    const next: Record<string, DraftRow> = {};
    for (const r of rows) {
      next[r.rowKey] = {
        targetName: r.defaultTargetName,
        targetCode: r.defaultTargetCode,
        addToCartela: false,
        deactivateEmpty: false,
        isolateShared: false,
      };
    }
    return next;
  };

  const load = useCallback(async (background = false, explicitItemId?: string | null) => {
    setErr('');
    if (background) setRefreshing(true);
    else {
      setLoading(true);
      setLastApplyResult(null);
    }
    try {
      const targetItem = explicitItemId !== undefined ? explicitItemId : pickedItemId;
      const res = isItemMode && propItemId
        ? await taxonomyApi.fetchImportAuditBulkTable(propItemId)
        : await fetchBulkColorTable(cartelaId!, targetItem);
      setData(res.data);
      setPerm(res.permissions);
      setDrafts(initDrafts(res.data.rows));
      setItemNameDraft(res.data.item.name);
      setItemCodeDraft(res.data.item.dsan);
      setItemDesignNoDraft(res.data.item.designNo ?? '');
      setRollsCache({});
      setExpandedKey(null);
      setPreview(null);
      setSelectedCartelas(new Set((res.data.linkedCartelas ?? []).map((c) => c.id)));
      setReqKey(newKey());
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'تعذّر تحميل جدول التصحيح الجماعي');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [cartelaId, isItemMode, propItemId, pickedItemId]);

  useEffect(() => { void load(); }, [load]);

  const updateDraft = (rowKey: string, patch: Partial<DraftRow>) => {
    setPreview(null);
    setReqKey(newKey());
    setDrafts((prev) => {
      const cur = prev[rowKey];
      if (!cur) return prev;
      return { ...prev, [rowKey]: { ...cur, ...patch } };
    });
  };

  const toggleRolls = async (row: BulkColorRow) => {
    if (expandedKey === row.rowKey) {
      setExpandedKey(null);
      return;
    }
    setExpandedKey(row.rowKey);
    if (!row.colorId || rollsCache[row.rowKey]) return;
    setRollsLoadingKey(row.rowKey);
    try {
      const rolls = isItemMode && propItemId
        ? await taxonomyApi.fetchImportAuditBulkRolls(propItemId, row.rowKey)
        : await fetchBulkRowRolls(cartelaId!, row.rowKey, data?.item.id ?? pickedItemId);
      setRollsCache((prev) => ({ ...prev, [row.rowKey]: rolls }));
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر جلب تفاصيل الأتواب' });
    } finally {
      setRollsLoadingKey(null);
    }
  };

  const itemIdentityChanged = Boolean(
    isItemMode && data && (
      itemNameDraft.trim() !== data.item.name.trim()
      || itemCodeDraft.trim().toUpperCase() !== data.item.dsan.trim().toUpperCase()
      || itemDesignNoDraft.trim().toUpperCase() !== (data.item.designNo ?? '').trim().toUpperCase()
    ),
  );

  const editedCount = useMemo(
    () => (data?.rows ?? []).filter((r) => isDraftChanged(r, drafts[r.rowKey])).length + (itemIdentityChanged ? 1 : 0),
    [data, drafts, itemIdentityChanged],
  );

  const isDisabledRow = (r: BulkColorRow) =>
    r.sourceKind === 'EMPTY_VARIANT' && r.variantActive === false && !r.tree && !r.cartela;

  const disabledCount = useMemo(
    () => (data?.rows ?? []).filter(isDisabledRow).length,
    [data],
  );

  const visibleRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = (data?.rows ?? []).filter((r) => {
      if (!showDisabled && isDisabledRow(r)) return false;
      if (filter === 'CONFLICTS' && !r.conflicts.length) return false;
      if (filter === 'SHARED' && !r.isShared) return false;
      if (filter === 'EMPTY' && !r.isEmpty) return false;
      if (filter === 'MISSING_CARTELA' && !r.canAddToCartela) return false;
      if (filter === 'EDITED' && !isDraftChanged(r, drafts[r.rowKey])) return false;
      if (!q) return true;
      const hay = [
        r.originalImport.label,
        r.tree?.name, r.tree?.code,
        r.stock?.name, r.stock?.code,
        r.cartela?.name, r.cartela?.code, r.cartela?.barcodeCode,
        drafts[r.rowKey]?.targetName, drafts[r.rowKey]?.targetCode,
      ].filter(Boolean).join(' ').toLowerCase();
      return hay.includes(q);
    });
    return sortColorEntries(
      list,
      (r) => drafts[r.rowKey]?.targetCode ?? r.defaultTargetCode,
      (r) => drafts[r.rowKey]?.targetName ?? r.defaultTargetName,
      colorSort,
      (r) => r.rowKey,
    );
  }, [data, filter, search, drafts, colorSort, showDisabled]);

  const fillFrom = (mode: 'CARTELA' | 'TREE' | 'ORIGINAL') => {
    if (!data) return;
    setPreview(null);
    setReqKey(newKey());
    setDrafts((prev) => {
      const next = { ...prev };
      let touched = 0;
      let skippedConflict = 0;
      let skippedManual = 0;
      for (const r of data.rows) {
        const cur = next[r.rowKey];
        if (!cur) continue;
        if (mode === 'CARTELA' && r.cartela) {
          next[r.rowKey] = { ...cur, targetName: r.cartela.name, targetCode: r.cartela.code };
          touched += 1;
        } else if (mode === 'TREE' && r.tree) {
          next[r.rowKey] = { ...cur, targetName: r.tree.name, targetCode: r.tree.code };
          touched += 1;
        } else if (mode === 'ORIGINAL' && r.originalImport.hasSource) {
          if (r.manualCorrection && !r.manualCorrection.displayOnly) {
            skippedManual += 1;
            continue;
          }
          if (r.originalImport.hasConflictingSources || r.originalImport.entries.length !== 1) {
            skippedConflict += 1;
            continue;
          }
          const oe = r.originalImport.entries[0];
          if (oe.name && oe.code) {
            next[r.rowKey] = { ...cur, targetName: oe.name, targetCode: oe.code };
            touched += 1;
          }
        }
      }
      const skipParts: string[] = [];
      if (skippedManual > 0) skipParts.push(`تُخطّيت ${skippedManual} صفوف سبق تصحيحها يدوياً`);
      if (skippedConflict > 0) skipParts.push(`تُخطّيت ${skippedConflict} صفوف متعارضة المصدر`);
      const skipSuffix = skipParts.length ? ` — ${skipParts.join('، ')}` : '';
      if (touched === 0) {
        showToast({ type: 'info', message: skipParts.length ? skipParts.join('، ') : 'لا توجد صفوف مؤهّلة لهذه التعبئة' });
      } else {
        showToast({ type: 'success', message: `تمت تعبئة ${touched} صفاً للمراجعة (لم يُحفظ شيء بعد)${skipSuffix}` });
      }
      return next;
    });
  };

  const markAllSharedForIsolation = () => {
    if (!data) return;
    setPreview(null);
    setReqKey(newKey());
    setDrafts((prev) => {
      const next = { ...prev };
      let count = 0;
      for (const r of data.rows) {
        if (!r.isShared || r.isEmpty) continue;
        const cur = next[r.rowKey];
        if (!cur) continue;
        next[r.rowKey] = { ...cur, isolateShared: true };
        count += 1;
      }
      showToast({
        type: count > 0 ? 'success' : 'info',
        message: count > 0 ? `حُدّد ${count} لوناً مشتركاً للعزل التلقائي (اضغط معاينة ثم اعتماد)` : 'لا توجد ألوان مشتركة ذات أتواب فعّالة',
      });
      return next;
    });
  };

  const buildPayloadRows = (): BulkEditRowInput[] => {
    if (!data) return [];
    const out: BulkEditRowInput[] = [];
    for (const r of data.rows) {
      const d = drafts[r.rowKey];
      if (!d) continue;
      if (!isDraftChanged(r, d)) continue;
      out.push({
        rowKey: r.rowKey,
        targetName: d.targetName.trim() || r.defaultTargetName,
        targetCode: d.targetCode.trim() || r.defaultTargetCode,
        addToCartela: d.addToCartela || undefined,
        deactivateEmpty: d.deactivateEmpty || undefined,
        isolateShared: r.isShared ? true : (d.isolateShared || undefined),
      });
    }
    return out;
  };

  const buildItemPatch = () => (
    itemIdentityChanged
      ? {
          name: itemNameDraft.trim(),
          code: itemCodeDraft.trim() || null,
          designNo: itemDesignNoDraft.trim() || null,
        }
      : null
  );

  const doPreview = async () => {
    if (!data) return;
    const rows = buildPayloadRows();
    const itemPatch = buildItemPatch();
    if (!rows.length && !itemPatch) {
      showToast({ type: 'info', message: 'عدّل لوناً أو هوية الخامة أو اختر إضافة/تعطيل/عزل قبل المعاينة' });
      return;
    }
    setBusy(true);
    setPreview(null);
    setShowAllBarcodes(false);
    try {
      const pv = isItemMode && propItemId
        ? await taxonomyApi.previewImportAuditBulk(propItemId, {
            rows,
            itemPatch,
            targets: {
              stock: true,
              tree: true,
              preserveBarcodes: true,
              autoIsolateShared: true,
            },
          })
        : await previewBulkColors(cartelaId!, {
            chosenItemId: data.item.id ?? pickedItemId,
            rows,
            targets: {
              stock: updateStock,
              tree: updateTree,
              cartelaIds: [...selectedCartelas],
              preserveBarcodes: true,
            },
          });
      setPreview(pv);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّرت المعاينة' });
    } finally {
      setBusy(false);
    }
  };

  const doApply = async () => {
    if (!data || !preview?.ok) return;
    const rows = buildPayloadRows();
    const itemPatch = buildItemPatch();
    if (!rows.length && !itemPatch) return;
    setBusy(true);
    try {
      const res = isItemMode && propItemId
        ? await taxonomyApi.applyImportAuditBulk(propItemId, {
            rows,
            itemPatch,
            targets: {
              stock: true,
              tree: true,
              preserveBarcodes: true,
              autoIsolateShared: true,
            },
            previewToken: preview.previewToken,
            reason: reason.trim(),
            requestKey: reqKey,
          })
        : await applyBulkColors(cartelaId!, {
            chosenItemId: data.item.id ?? pickedItemId,
            rows,
            targets: {
              stock: updateStock,
              tree: updateTree,
              cartelaIds: [...selectedCartelas],
              preserveBarcodes: true,
            },
            previewToken: preview.previewToken,
            reason: reason.trim(),
            requestKey: reqKey,
          });
      const s = (res.summary ?? {}) as Record<string, unknown>;
      const applySummary = {
        rolls: Number(s.rolls ?? 0),
        treeNodesUpdated: Number(s.treeNodesUpdated ?? 0),
        cartelaColorsUpdated: Number(s.cartelaColorsUpdated ?? 0),
        cartelaColorsAdded: Number(s.cartelaColorsAdded ?? 0),
        cartelaColorsDeleted: Number(s.cartelaColorsDeleted ?? 0),
        cartelaRelinked: Number(s.cartelaRelinked ?? 0),
        variantsDeactivated: Number(s.variantsDeactivated ?? 0),
        isolatedColorsCount: Number(s.isolatedColorsCount ?? 0),
        remainingConflicts: Number(s.remainingConflicts ?? 0),
        remainingConflictDetails: Array.isArray(s.remainingConflictDetails)
          ? (s.remainingConflictDetails as Array<{ rowKey: string; label: string; conflicts: string[] }>)
          : [],
      };
      setLastApplyResult(applySummary);
      const parts = [
        `${applySummary.rolls} توب`,
        `${applySummary.treeNodesUpdated} عقدة شجرة`,
        `${applySummary.cartelaColorsUpdated} لون كارتيلة محدّث`,
        `${applySummary.cartelaColorsAdded} مضاف`,
      ];
      if (applySummary.cartelaColorsDeleted > 0) parts.push(`${applySummary.cartelaColorsDeleted} محذوف من الكارتيلة`);
      if (applySummary.cartelaRelinked > 0) parts.push(`${applySummary.cartelaRelinked} إعادة ربط كارتيلة`);
      if (applySummary.variantsDeactivated > 0) parts.push(`${applySummary.variantsDeactivated} معطّل`);
      if (applySummary.isolatedColorsCount > 0) parts.push(`عزل ${applySummary.isolatedColorsCount} مشترك`);
      showToast({
        type: applySummary.remainingConflicts > 0 ? 'info' : 'success',
        message: applySummary.remainingConflicts > 0
          ? `تم تنفيذ التصحيح (${parts.join(' · ')}) وبقي ${applySummary.remainingConflicts} تعارض`
          : `تم اعتماد التصحيح الجماعي (${parts.join(' · ')}) — قابل للتراجع من سجل العمليات`,
      });
      setReason('');
      await onApplied();
      await load(true);
    } catch (e) {
      const msg = e instanceof Error ? e.message : 'تعذّر اعتماد التصحيح الجماعي';
      showToast({ type: 'error', message: msg });
      if (/تغيّرت البيانات|STALE_PREVIEW/.test(msg)) {
        setPreview(null);
        await load(true);
      }
    } finally {
      setBusy(false);
    }
  };

  const renderRollDetailsPanel = (r: BulkColorRow) => {
    const rolls = rollsCache[r.rowKey];
    const loadingHere = rollsLoadingKey === r.rowKey;
    return (
      <div className="space-y-2 rounded-lg border border-indigo-200 bg-indigo-50/50 p-2.5 text-xs" data-testid={`bulk-rolls-panel-${r.rowKey}`}>
        {r.isShared && (
          <div className="rounded border border-amber-300 bg-amber-50 p-2 text-amber-900">
            <b>⚠ لون مشترك مع خامات/سجلات أخرى (سيُعزل تلقائياً لهذه الخامة فقط):</b>{' '}
            {r.sharing.isGlobal && <span className="mr-1 font-bold">تعريف عام بلا شركة · </span>}
            {r.sharing.unlinkedCartelas > 0 && <span className="mr-1">{r.sharing.unlinkedCartelas} كارتيلة غير مرتبطة · </span>}
            {r.sharing.otherItems.map((o) => `${o.name}${o.code ? ` (${o.code})` : ''} — ${o.rolls} توب${o.otherCompany ? ' [فرع آخر]' : ''}`).join(' · ')}
          </div>
        )}
        {r.originalImport.noSourceRolls > 0 && (
          <div className="text-[11px] text-slate-600">
            ملاحظة: {r.originalImport.noSourceRolls} من أتواب هذا اللون بدون مرجع استيراد أصلي مرتبط بـ <span className="font-mono">created_roll_id</span> (لا يتم التخمين بالكميات أو الأمتار).
          </div>
        )}
        {!r.colorId ? (
          <div className="text-slate-600">تعريف بلا سجل مخزون مرتبط حالياً (0 توب).</div>
        ) : loadingHere ? (
          <div className="text-indigo-700">جارٍ تحميل تفاصيل الأتواب…</div>
        ) : !rolls?.length ? (
          <div className="text-slate-600">لا توجد أتواب فعالة مرتبطة بهذا اللون في هذه الخامة (0 توب).</div>
        ) : (
          <div className="max-h-52 overflow-auto rounded border border-slate-200 bg-white">
            <table className="w-full min-w-[520px] text-right text-[11px]">
              <thead className="sticky top-0 bg-slate-100 text-slate-700">
                <tr>
                  <th className="p-1.5">الباركود</th>
                  <th className="p-1.5">رقم التوب / اللوط</th>
                  <th className="p-1.5">الكمية</th>
                  <th className="p-1.5">الحالة</th>
                  <th className="p-1.5">المستودع</th>
                  <th className="p-1.5">الأصل من الاستيراد</th>
                </tr>
              </thead>
              <tbody>
                {rolls.map((x) => (
                  <tr key={x.id} className="border-t border-slate-100">
                    <td className="p-1.5 font-mono" dir="ltr">{x.barcode}</td>
                    <td className="p-1.5">{[x.rollNo, x.lotNo].filter(Boolean).join(' / ') || '—'}</td>
                    <td className="p-1.5 font-bold">{num(x.quantity)} {x.unit === 'kg' ? 'كغ' : 'م'}</td>
                    <td className="p-1.5">{ROLL_STATUS_AR[x.status] ?? x.status}</td>
                    <td className="p-1.5">{x.warehouse ?? '—'}</td>
                    <td className="p-1.5">
                      {x.origName || x.origCode
                        ? <span>{x.origName ?? '—'} <span className="font-mono" dir="ltr">{x.origCode ?? ''}</span>{x.sourceFile ? <span className="text-slate-400"> ({x.sourceFile})</span> : ''}</span>
                        : <span className="text-slate-400">غير متوفر</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-[1280] flex items-stretch justify-center bg-black/60 p-0 md:items-center md:p-3"
      role="dialog"
      aria-modal="true"
      data-testid="bulk-color-modal"
    >
      <div className="flex h-full w-full max-w-[1400px] flex-col overflow-hidden bg-white md:h-[95vh] md:rounded-xl" dir="rtl">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-3 py-2.5">
          <div className="min-w-0">
            <h3 className="flex items-center gap-1.5 text-sm font-bold text-slate-900 sm:text-base">
              <Layers className="h-4 w-4 shrink-0 text-indigo-600" />
              <span>التصحيح الجماعي للألوان والأكواد</span>
            </h3>
            <p className="truncate text-xs text-slate-600">
              {data ? (
                <>
                  {data.item.name} / {data.item.dsan || '—'}
                  {data.item.stage ? ` · ${data.item.stage === 'RAW' ? 'خام' : 'جاهز'}` : ''}
                  {data.cartela?.serialNo ? ` · كارتيلة ${data.cartela.serialNo}` : data.linkedCartelas.length > 0 ? ` · ${data.linkedCartelas.length} كارتيلة مرتبطة` : ' · دون كارتيلة'}
                  {data.item.branchName ? ` · ${data.item.branchName}` : ''}
                </>
              ) : 'جارٍ التحميل…'}
              {data?.item.id && <span className="mr-1 font-mono text-[10px] text-slate-400" dir="ltr">({data.item.id.slice(0, 8)})</span>}
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            {refreshing && <span className="text-xs text-indigo-600">تحديث…</span>}
            <button
              type="button"
              onClick={() => void load(true)}
              disabled={loading || refreshing || busy}
              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-100 disabled:opacity-40"
              data-testid="bulk-refresh"
            >
              <RefreshCw className="h-3.5 w-3.5" /> تحديث
            </button>
            <button type="button" onClick={onClose} aria-label="إغلاق" className="rounded-lg p-1.5 hover:bg-slate-200" data-testid="bulk-close">
              <X className="h-5 w-5" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto overflow-x-hidden p-3">
          {loading && <p className="text-sm text-slate-500">جارٍ تحميل جدول الألوان…</p>}
          {err && <div className="rounded-lg border border-red-200 bg-red-50 p-2.5 text-sm text-red-800">{err}</div>}

          {data && data.ambiguousItems.length > 0 && (
            <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm">
              <div className="font-bold text-amber-900">⚠ توجد أكثر من خامة تحمل الاسم والدسان نفسيهما — اختر الخامة الصحيحة:</div>
              <div className="mt-2 flex flex-wrap gap-2">
                {data.ambiguousItems.map((it) => (
                  <button
                    key={it.id}
                    type="button"
                    onClick={() => { setPickedItemId(it.id); void load(false, it.id); }}
                    className="rounded-lg border border-amber-400 bg-white px-3 py-1.5 text-xs font-bold text-amber-900 hover:bg-amber-100"
                  >
                    {it.name} / {it.code} ({it.rolls} توب) — {it.id.slice(0, 8)}
                  </button>
                ))}
              </div>
            </div>
          )}

          {data && data.item.id && (
            <>
              {!canApply && (
                <div className="flex items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 p-2 text-xs text-amber-900" data-testid="bulk-readonly-banner">
                  <ShieldAlert className="h-4 w-4 shrink-0" />
                  <span>وضع القراءة فقط — اعتماد التصحيح الجماعي يتطلب صلاحية <b className="font-mono">taxonomy.approve_bulk</b>.</span>
                </div>
              )}

              {data.approvedDecision && (
                data.totals.conflicts === 0 ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-300 bg-emerald-50 p-2.5 text-xs text-emerald-900" data-testid="bulk-approved-decision-banner">
                    <div className="flex items-center gap-1.5">
                      <CheckCircle2 className="h-4 w-4 shrink-0" />
                      <span>
                        <b>قرار تصحيح معتمد سابقاً</b> — السبب: «{data.approvedDecision.reason}».
                        صفر تعارضات حالياً؛ البيانات الأصلية عند الاستيراد محفوظة أدناه للمقارنة فقط.
                      </span>
                    </div>
                  </div>
                ) : (
                  <div className="space-y-1.5 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-950" data-testid="bulk-approved-decision-banner">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 font-bold">
                        <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700" />
                        <span>اعتُمد سابقاً وبقي {data.totals.conflicts} تعارض</span>
                      </div>
                      <span className="text-[11px] text-amber-800">السبب السابق: «{data.approvedDecision.reason}» — إعادة التصحيح متاحة</span>
                    </div>
                    <ul className="list-disc space-y-0.5 pr-5 text-[11px] text-amber-900">
                      {data.rows.filter((r) => r.conflicts.length > 0).map((r) => (
                        <li key={r.rowKey}>
                          <b>{r.defaultTargetName || '—'}</b>{' '}
                          {r.defaultTargetCode ? <span className="font-mono" dir="ltr">{r.defaultTargetCode}</span> : null}
                          {': '}
                          {r.conflicts.join(' · ')}
                        </li>
                      ))}
                    </ul>
                  </div>
                )
              )}

              {lastApplyResult && (
                <div
                  className={`space-y-1.5 rounded-lg border p-2.5 text-xs ${
                    lastApplyResult.remainingConflicts === 0
                      ? 'border-emerald-300 bg-emerald-50/80 text-emerald-950'
                      : 'border-amber-300 bg-amber-50/80 text-amber-950'
                  }`}
                  data-testid="bulk-last-apply-result"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 font-bold">
                      {lastApplyResult.remainingConflicts === 0
                        ? <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-700" />
                        : <AlertTriangle className="h-4 w-4 shrink-0 text-amber-700" />}
                      <span>نتيجة آخر اعتماد (قابل للتراجع من سجل العمليات)</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setLastApplyResult(null)}
                      className="text-[11px] underline opacity-75 hover:opacity-100"
                    >
                      إخفاء
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-1.5 text-[11px]">
                    <span className="rounded bg-white/80 px-2 py-0.5">أتواب: <b>{lastApplyResult.rolls}</b></span>
                    <span className="rounded bg-white/80 px-2 py-0.5">شجرة: <b>{lastApplyResult.treeNodesUpdated}</b></span>
                    <span className="rounded bg-white/80 px-2 py-0.5">كارتيلة محدّث: <b>{lastApplyResult.cartelaColorsUpdated}</b></span>
                    <span className="rounded bg-white/80 px-2 py-0.5">مضاف: <b>{lastApplyResult.cartelaColorsAdded}</b></span>
                    <span className="rounded bg-white/80 px-2 py-0.5">محذوف من الكارتيلة: <b>{lastApplyResult.cartelaColorsDeleted}</b></span>
                    <span className="rounded bg-white/80 px-2 py-0.5">إعادة ربط: <b>{lastApplyResult.cartelaRelinked}</b></span>
                    <span className="rounded bg-white/80 px-2 py-0.5">معطّل: <b>{lastApplyResult.variantsDeactivated}</b></span>
                    <span className="rounded bg-white/80 px-2 py-0.5">معزول: <b>{lastApplyResult.isolatedColorsCount}</b></span>
                  </div>
                  {lastApplyResult.remainingConflicts === 0 ? (
                    <div className="text-[11px] font-bold text-emerald-800">المتبقي: 0 تعارضات — الخامة متطابقة بالكامل.</div>
                  ) : (
                    <div className="space-y-0.5 text-[11px] text-amber-900">
                      <div className="font-bold">المتبقي: {lastApplyResult.remainingConflicts} تعارض:</div>
                      <ul className="list-disc space-y-0.5 pr-5">
                        {lastApplyResult.remainingConflictDetails.map((d) => (
                          <li key={d.rowKey}><b>{d.label}</b>: {d.conflicts.join(' · ')}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {isItemMode && (
                <div className="rounded-lg border border-indigo-200 bg-indigo-50/40 p-2.5 text-xs space-y-2" data-testid="bulk-item-identity-box">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-bold text-indigo-950">هوية الخامة (الاسم وكود الدسان)</div>
                    {data.itemOriginals?.hasSource && !data.itemOriginals.hasConflictingSources && data.itemOriginals.entries.length === 1 && (
                      <button
                        type="button"
                        disabled={!canApply}
                        onClick={() => {
                          const oe = data.itemOriginals!.entries[0];
                          setPreview(null);
                          if (oe.name) setItemNameDraft(oe.name);
                          if (oe.code !== undefined) setItemCodeDraft(oe.code);
                        }}
                        className="rounded border border-teal-300 bg-white px-2 py-0.5 font-bold text-teal-800 hover:bg-teal-50 disabled:opacity-40"
                      >
                        تعبئة هوية الخامة من الأصل
                      </button>
                    )}
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-5">
                    <div className="rounded border border-slate-200 bg-white p-1.5">
                      <div className="text-[10px] text-slate-500">الأصل عند الاستيراد (للقراءة فقط)</div>
                      {data.itemOriginals?.hasSource ? (
                        <div className="font-medium text-teal-900">
                          {data.itemOriginals.entries.map((o) => `${o.name || '—'} / ${o.code || '—'}`).join(' · ')}
                          {data.itemOriginals.hasConflictingSources && (
                            <span className="mr-1 inline-block rounded bg-amber-100 px-1 text-[10px] font-bold text-amber-900">مصادر متعارضة</span>
                          )}
                        </div>
                      ) : <span className="text-slate-400">غير متوفر</span>}
                    </div>
                    <div className="rounded border border-slate-200 bg-white p-1.5">
                      <div className="text-[10px] text-slate-500">الحالي بالنظام</div>
                      <div className="font-bold text-slate-900">
                        {data.item.name} / <span className="font-mono" dir="ltr">{data.item.dsan || '—'}</span>
                        {data.item.designNo ? <div className="text-[10px] font-normal text-slate-600">الدسان: <span className="font-mono" dir="ltr">{data.item.designNo}</span></div> : null}
                      </div>
                    </div>
                    <label className="flex flex-col text-[10px] font-bold text-slate-700">اسم الخامة الصحيح
                      <input
                        value={itemNameDraft}
                        disabled={!canApply}
                        onChange={(e) => { setItemNameDraft(e.target.value); setPreview(null); setReqKey(newKey()); }}
                        className="mt-0.5 rounded border border-slate-300 bg-white px-2 py-1 text-xs font-normal disabled:bg-slate-100"
                        data-testid="bulk-item-name-input"
                      />
                    </label>
                    <label className="flex flex-col text-[10px] font-bold text-slate-700">كود الخامة التجاري الصحيح
                      <input
                        value={itemCodeDraft}
                        disabled={!canApply}
                        onChange={(e) => { setItemCodeDraft(e.target.value); setPreview(null); setReqKey(newKey()); }}
                        dir="ltr"
                        className="mt-0.5 rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs font-normal disabled:bg-slate-100"
                        data-testid="bulk-item-code-input"
                      />
                    </label>
                    <label className="flex flex-col text-[10px] font-bold text-slate-700">الدسان (design_no)
                      <input
                        value={itemDesignNoDraft}
                        disabled={!canApply}
                        onChange={(e) => { setItemDesignNoDraft(e.target.value); setPreview(null); setReqKey(newKey()); }}
                        dir="ltr"
                        className="mt-0.5 rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs font-normal disabled:bg-slate-100"
                        data-testid="bulk-item-design-input"
                      />
                    </label>
                  </div>
                </div>
              )}

              {/* KPI Strip */}
              <div className="grid grid-cols-2 gap-1.5 text-xs sm:grid-cols-4 lg:grid-cols-8">
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-2">الصفوف: <b>{data.totals.rows}</b></div>
                <div className={`rounded-lg border p-2 ${data.totals.conflicts ? 'border-red-300 bg-red-50 text-red-900' : 'border-emerald-200 bg-emerald-50 text-emerald-900'}`}>تعارضات: <b>{data.totals.conflicts}</b></div>
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-2 text-amber-900">مشترك: <b>{data.totals.sharedRows}</b></div>
                <div className="rounded-lg border border-sky-200 bg-sky-50 p-2 text-sky-900">فارغ (0): <b>{data.totals.emptyRows}</b></div>
                <div className="rounded-lg border border-slate-200 bg-white p-2">أتواب: <b>{data.totals.rolls}</b></div>
                <div className="rounded-lg border border-slate-200 bg-white p-2">أمتار: <b>{num(data.totals.meters)} م</b></div>
                <div className="rounded-lg border border-slate-200 bg-white p-2">كغ: <b>{num(data.totals.kg)} كغ</b></div>
                <div className="rounded-lg border border-slate-200 bg-white p-2">محجوز: <b>{data.totals.reserved}</b></div>
              </div>

              {/* Filter & Quick Fill Toolbar */}
              <div className="flex flex-col gap-2 lg:flex-row lg:items-center lg:justify-between">
                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  {([
                    ['ALL', `الكل (${data.rows.length})`],
                    ['CONFLICTS', `تعارض (${data.totals.conflicts})`],
                    ['SHARED', `مشترك (${data.totals.sharedRows})`],
                    ['EMPTY', `فارغ (${data.totals.emptyRows})`],
                    ['MISSING_CARTELA', `ناقص بالكارتيلة (${data.rows.filter((r) => r.canAddToCartela).length})`],
                    ['EDITED', `معدّل (${editedCount})`],
                  ] as Array<[BulkFilter, string]>).map(([f, lbl]) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => setFilter(f)}
                      className={`rounded-full px-2.5 py-1 font-bold ${filter === f ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}
                      data-testid={`bulk-filter-${f}`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="بحث باللون / الكود / الباركود / الأصل…"
                    className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs sm:w-56"
                    data-testid="bulk-search"
                  />
                  <ColorSortSelect value={colorSort} onChange={setColorSort} />
                  <label className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-700">
                    <input
                      type="checkbox"
                      checked={showDisabled}
                      onChange={(e) => setShowDisabled(e.target.checked)}
                      data-testid="bulk-show-disabled"
                    />
                    <span>إظهار المعطّل ({disabledCount})</span>
                  </label>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-200 bg-slate-50 p-2 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-bold text-slate-700">تعبئة مساعدة (لا تحفظ تلقائياً):</span>
                  <button type="button" disabled={!canApply || !data.linkedCartelas.length} onClick={() => fillFrom('CARTELA')} className="rounded border border-purple-300 bg-white px-2 py-1 font-bold text-purple-800 hover:bg-purple-50 disabled:opacity-40" data-testid="bulk-fill-cartela">من الكارتيلة</button>
                  <button type="button" disabled={!canApply} onClick={() => fillFrom('TREE')} className="rounded border border-indigo-300 bg-white px-2 py-1 font-bold text-indigo-800 hover:bg-indigo-50 disabled:opacity-40" data-testid="bulk-fill-tree">من الشجرة</button>
                  <button type="button" disabled={!canApply} onClick={() => fillFrom('ORIGINAL')} className="rounded border border-teal-300 bg-white px-2 py-1 font-bold text-teal-800 hover:bg-teal-50 disabled:opacity-40" data-testid="bulk-fill-original">من الأصل الموثّق</button>
                  {data.totals.sharedRows > 0 && (
                    <button type="button" disabled={!canApply} onClick={markAllSharedForIsolation} className="rounded border border-amber-400 bg-amber-50 px-2 py-1 font-bold text-amber-900 hover:bg-amber-100 disabled:opacity-40" data-testid="bulk-isolate-all-shared">
                      تحديد عزل المشتركة ({data.totals.sharedRows})
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => { setDrafts(initDrafts(data.rows)); setItemNameDraft(data.item.name); setItemCodeDraft(data.item.dsan); setPreview(null); }}
                    className="rounded border border-slate-300 bg-white px-2 py-1 font-bold text-slate-700 hover:bg-slate-100"
                    data-testid="bulk-reset"
                  >
                    إعادة ضبط
                  </button>
                </div>
                <span className="text-[11px] text-slate-600">
                  التبديلات الثنائية والدائرية (مثل <span className="font-mono" dir="ltr">V1→V2→V3→V1</span>) تُقيَّم على الحالة النهائية لجميع التعديلات معاً.
                </span>
              </div>

              {/* Desktop Table */}
              <div className="hidden overflow-x-auto rounded-lg border border-slate-200 md:block">
                <table className="w-full min-w-[1120px] text-right text-xs" data-testid="bulk-color-table">
                  <thead className="sticky top-0 z-10 bg-slate-100 text-slate-700">
                    <tr>
                      <th className="p-2">الأصل عند الاستيراد<div className="text-[10px] font-normal text-slate-500">للقراءة فقط</div></th>
                      <th className="p-2">الشجرة</th>
                      <th className="p-2">المخزون</th>
                      <th className="p-2">الكارتيلة</th>
                      <th className="p-2">أتواب / أمتار / كغ / محجوز</th>
                      <th className="p-2 w-40">الاسم الصحيح</th>
                      <th className="p-2 w-28">الكود الصحيح</th>
                      <th className="p-2">خيارات</th>
                      <th className="p-2">الحالة والتعارض</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRows.map((r) => {
                      const d = drafts[r.rowKey] ?? { targetName: r.defaultTargetName, targetCode: r.defaultTargetCode, addToCartela: false, deactivateEmpty: false, isolateShared: false };
                      const edited = isDraftChanged(r, d);
                      const isExp = expandedKey === r.rowKey;
                      return (
                        <Fragment key={r.rowKey}>
                          <tr
                            className={`border-t border-slate-200 align-top ${d.deactivateEmpty ? 'bg-slate-100 opacity-70' : edited ? 'bg-indigo-50/40' : ''}`}
                            data-testid={`bulk-row-${r.rowKey}`}
                          >
                            <td className="p-2">
                                {r.originalImport.hasConflictingSources ? (
                                <div className="space-y-0.5">
                                  <div className="font-medium text-amber-900">{r.originalImport.label || 'تعارض مصادر'}</div>
                                  <span className="inline-flex items-center gap-0.5 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-900" data-testid={`bulk-conflict-src-${r.rowKey}`}>
                                    <AlertTriangle className="h-2.5 w-2.5" /> مصادر متضاربة — مراجعة يدوية
                                  </span>
                                </div>
                              ) : r.originalImport.hasSource
                                ? <div className="font-medium text-teal-900">{r.originalImport.label}</div>
                                : <span className="text-slate-400">غير متوفر</span>}
                              {r.manualCorrection && (
                                <div
                                  className="mt-1 inline-flex items-center gap-0.5 rounded border border-violet-200 bg-violet-50 px-1.5 py-0.5 text-[10px] font-bold text-violet-900"
                                  title={r.manualCorrection.reason || undefined}
                                  data-testid={`bulk-manual-badge-${r.rowKey}`}
                                >
                                  سبق تصحيحها يدوياً ({r.manualCorrection.at.slice(0, 10)} — {r.manualCorrection.userName})
                                </div>
                              )}
                            </td>
                            <td className="p-2">
                              {r.tree
                                ? <div><b>{r.tree.name}</b> <span className="font-mono text-indigo-700" dir="ltr">{r.tree.code}</span></div>
                                : <span className="text-slate-400">—</span>}
                            </td>
                            <td className="p-2">
                              {r.stock ? (
                                <div className="space-y-0.5">
                                  <div><b>{r.stock.name}</b> <span className="font-mono text-slate-700" dir="ltr">{r.stock.code}</span></div>
                                  {r.isShared && (
                                    <span className="inline-flex items-center gap-0.5 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-900" data-testid={`bulk-shared-badge-${r.rowKey}`}>
                                      <AlertTriangle className="h-2.5 w-2.5" /> مشترك (يُعزل تلقائياً)
                                    </span>
                                  )}
                                  {r.sourceKind === 'EMPTY_VARIANT' && r.variantActive === false && (
                                    <span className="inline-block rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-bold text-slate-700">متغير معطّل</span>
                                  )}
                                </div>
                              ) : <span className="text-slate-400">—</span>}
                            </td>
                            <td className="p-2">
                              {r.cartela ? (
                                <div>
                                  <div><b>{r.cartela.name}</b> <span className="font-mono text-purple-700" dir="ltr">{r.cartela.code}</span></div>
                                  <div className="font-mono text-[10px] text-slate-500" dir="ltr">{r.cartela.barcodeCode}</div>
                                  {isItemMode && data.linkedCartelas.length > 1 && (
                                    <div className="text-[10px] font-bold text-purple-800">كارتيلة {r.cartela.serialNo}</div>
                                  )}
                                </div>
                              ) : <span className="text-slate-400">—</span>}
                            </td>
                            <td className="p-2 whitespace-nowrap">
                              <div className="flex flex-col gap-0.5 text-[11px]">
                                <span><b>{r.stock?.rolls ?? 0}</b> توب {r.stock?.reserved ? <span className="text-amber-700">(محجوز: {r.stock.reserved})</span> : null}</span>
                                <span className="text-slate-600">{num(r.stock?.meters ?? 0)} م · {num(r.stock?.kg ?? 0)} كغ</span>
                              </div>
                            </td>
                            <td className="p-2">
                              <input
                                value={d.targetName}
                                disabled={!canApply || d.deactivateEmpty}
                                onChange={(e) => updateDraft(r.rowKey, { targetName: e.target.value })}
                                className="w-full rounded border border-slate-300 bg-white px-2 py-1 text-xs disabled:bg-slate-100"
                                data-testid={`bulk-name-${r.rowKey}`}
                              />
                            </td>
                            <td className="p-2">
                              <input
                                value={d.targetCode}
                                disabled={!canApply || d.deactivateEmpty}
                                onChange={(e) => updateDraft(r.rowKey, { targetCode: e.target.value })}
                                dir="ltr"
                                className="w-full rounded border border-slate-300 bg-white px-2 py-1 font-mono text-xs disabled:bg-slate-100"
                                data-testid={`bulk-code-${r.rowKey}`}
                              />
                            </td>
                            <td className="p-2 space-y-1 text-[11px]">
                              {r.canAddToCartela && (
                                <label className="flex items-center gap-1 whitespace-nowrap">
                                  <input
                                    type="checkbox"
                                    checked={d.addToCartela}
                                    disabled={!canApply || d.deactivateEmpty}
                                    onChange={(e) => updateDraft(r.rowKey, { addToCartela: e.target.checked })}
                                    data-testid={`bulk-add-cartela-${r.rowKey}`}
                                  />
                                  <span>إضافة للكارتيلة</span>
                                </label>
                              )}
                              {r.canDeactivateEmpty && (
                                <label className="flex items-center gap-1 whitespace-nowrap text-red-800">
                                  <input
                                    type="checkbox"
                                    checked={d.deactivateEmpty}
                                    disabled={!canApply}
                                    onChange={(e) => updateDraft(r.rowKey, { deactivateEmpty: e.target.checked, addToCartela: false })}
                                    data-testid={`bulk-deactivate-${r.rowKey}`}
                                  />
                                  <span>تعطيل وحذف</span>
                                </label>
                              )}
                              {r.isShared && (
                                <label className="flex items-center gap-1 whitespace-nowrap text-amber-900" title="أي تعديل يعزل اللون تلقائياً؛ فعّل الخيار لعزله حتى دون تغيير الاسم أو الكود">
                                  <input
                                    type="checkbox"
                                    checked={d.isolateShared}
                                    disabled={!canApply || d.deactivateEmpty}
                                    onChange={(e) => updateDraft(r.rowKey, { isolateShared: e.target.checked })}
                                    data-testid={`bulk-isolate-${r.rowKey}`}
                                  />
                                  <span>عزل حتى بدون تعديل</span>
                                </label>
                              )}
                              <button
                                type="button"
                                onClick={() => void toggleRolls(r)}
                                className="inline-flex items-center gap-0.5 font-bold text-indigo-700 hover:underline"
                                data-testid={`bulk-details-${r.rowKey}`}
                              >
                                {isExp ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                                <span>تفاصيل ({r.stock?.rolls ?? 0})</span>
                              </button>
                            </td>
                            <td className="p-2">
                              <span className={`inline-block rounded-full px-2 py-0.5 text-[10px] font-bold ${ROW_STATUS_CLS[r.status]}`}>{r.statusLabel}</span>
                              {r.conflicts.length > 0 && (
                                <ul className="mt-1 space-y-0.5 text-[10px] text-red-700">
                                  {r.conflicts.map((msg) => <li key={msg}>• {msg}</li>)}
                                </ul>
                              )}
                            </td>
                          </tr>
                          {isExp && (
                            <tr className="border-t border-indigo-100">
                              <td colSpan={9} className="p-2">{renderRollDetailsPanel(r)}</td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Mobile Cards */}
              <div className="space-y-2 md:hidden" data-testid="bulk-color-cards">
                {visibleRows.map((r) => {
                  const d = drafts[r.rowKey] ?? { targetName: r.defaultTargetName, targetCode: r.defaultTargetCode, addToCartela: false, deactivateEmpty: false, isolateShared: false };
                  const edited = isDraftChanged(r, d);
                  const isExp = expandedKey === r.rowKey;
                  return (
                    <div
                      key={r.rowKey}
                      className={`space-y-2 rounded-xl border p-2.5 text-xs ${d.deactivateEmpty ? 'border-slate-300 bg-slate-100 opacity-75' : edited ? 'border-indigo-400 bg-indigo-50/40' : 'border-slate-200 bg-white'}`}
                      data-testid={`bulk-card-${r.rowKey}`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-bold text-slate-900">
                            {r.defaultTargetName} <span className="font-mono text-indigo-700" dir="ltr">{r.defaultTargetCode}</span>
                          </div>
                          <div className="mt-0.5 text-[11px] text-slate-600">
                            الأصل:{' '}
                            {r.originalImport.hasConflictingSources ? (
                              <span className="inline-flex items-center gap-0.5 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-900">
                                <AlertTriangle className="h-2.5 w-2.5" /> مصادر متضاربة ({r.originalImport.label || 'مراجعة يدوية'})
                              </span>
                            ) : r.originalImport.hasSource ? r.originalImport.label : <span className="text-slate-400">غير متوفر</span>}
                          </div>
                          {r.manualCorrection && (
                            <div className="mt-1 inline-flex items-center gap-0.5 rounded border border-violet-200 bg-violet-50 px-1.5 py-0.5 text-[10px] font-bold text-violet-900">
                              سبق تصحيحها يدوياً ({r.manualCorrection.at.slice(0, 10)} — {r.manualCorrection.userName})
                            </div>
                          )}
                        </div>
                        <span className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${ROW_STATUS_CLS[r.status]}`}>{r.statusLabel}</span>
                      </div>

                      <div className="grid grid-cols-3 gap-1 rounded-lg bg-slate-50 p-1.5 text-[11px]">
                        <div><div className="text-slate-400">الشجرة</div><div>{r.tree ? `${r.tree.name} ${r.tree.code}` : '—'}</div></div>
                        <div><div className="text-slate-400">المخزون</div><div>{r.stock ? `${r.stock.name} ${r.stock.code}` : '—'}</div></div>
                        <div>
                          <div className="text-slate-400">الكارتيلة</div>
                          <div>
                            {r.cartela ? `${r.cartela.name} ${r.cartela.code}` : '—'}
                            {r.cartela && isItemMode && data.linkedCartelas.length > 1 ? ` (#${r.cartela.serialNo})` : ''}
                          </div>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 text-[11px]">
                        <span><b>{r.stock?.rolls ?? 0}</b> توب</span>
                        <span>{num(r.stock?.meters ?? 0)} م</span>
                        <span>{num(r.stock?.kg ?? 0)} كغ</span>
                        <span>محجوز: <b>{r.stock?.reserved ?? 0}</b></span>
                        {r.isShared && <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-900">مشترك — يُعزل تلقائياً</span>}
                      </div>

                      <div className="grid grid-cols-2 gap-1.5">
                        <label className="flex flex-col text-[10px] font-bold text-slate-700">الاسم الصحيح
                          <input value={d.targetName} disabled={!canApply || d.deactivateEmpty} onChange={(e) => updateDraft(r.rowKey, { targetName: e.target.value })} className="mt-0.5 rounded border border-slate-300 bg-white px-2 py-1.5 text-xs font-normal disabled:bg-slate-100" />
                        </label>
                        <label className="flex flex-col text-[10px] font-bold text-slate-700">الكود الصحيح
                          <input value={d.targetCode} disabled={!canApply || d.deactivateEmpty} onChange={(e) => updateDraft(r.rowKey, { targetCode: e.target.value })} dir="ltr" className="mt-0.5 rounded border border-slate-300 bg-white px-2 py-1.5 font-mono text-xs font-normal disabled:bg-slate-100" />
                        </label>
                      </div>

                      <div className="flex flex-wrap items-center gap-3 text-[11px]">
                        {r.canAddToCartela && (
                          <label className="inline-flex items-center gap-1"><input type="checkbox" checked={d.addToCartela} disabled={!canApply || d.deactivateEmpty} onChange={(e) => updateDraft(r.rowKey, { addToCartela: e.target.checked })} /> إضافة للكارتيلة</label>
                        )}
                        {r.canDeactivateEmpty && (
                          <label className="inline-flex items-center gap-1 text-red-800"><input type="checkbox" checked={d.deactivateEmpty} disabled={!canApply} onChange={(e) => updateDraft(r.rowKey, { deactivateEmpty: e.target.checked, addToCartela: false })} /> تعطيل وحذف</label>
                        )}
                        {r.isShared && (
                          <label className="inline-flex items-center gap-1 text-amber-900"><input type="checkbox" checked={d.isolateShared} disabled={!canApply || d.deactivateEmpty} onChange={(e) => updateDraft(r.rowKey, { isolateShared: e.target.checked })} /> عزل حتى بدون تعديل</label>
                        )}
                        <button type="button" onClick={() => void toggleRolls(r)} className="mr-auto font-bold text-indigo-700">
                          {isExp ? 'إخفاء التفاصيل' : `تفاصيل الأتواب (${r.stock?.rolls ?? 0})`}
                        </button>
                      </div>

                      {r.conflicts.length > 0 && <div className="text-[11px] text-red-700">{r.conflicts.join(' · ')}</div>}
                      {isExp && renderRollDetailsPanel(r)}
                    </div>
                  );
                })}
              </div>

              {/* Targets + Reason + Preview/Apply */}
              <div className="space-y-2.5 rounded-xl border border-slate-300 bg-slate-50 p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-3">
                    <span className="font-bold text-slate-800">{isItemMode ? 'مزامنة إلزامية:' : 'الجهات المستهدفة:'}</span>
                    <label className="inline-flex items-center gap-1">
                      <input type="checkbox" checked={isItemMode ? true : updateStock} disabled={isItemMode} onChange={(e) => { setUpdateStock(e.target.checked); setPreview(null); }} />
                      المخزون (الأتواب)
                    </label>
                    <label className="inline-flex items-center gap-1">
                      <input type="checkbox" checked={isItemMode ? true : updateTree} disabled={isItemMode} onChange={(e) => { setUpdateTree(e.target.checked); setPreview(null); }} />
                      شجرة التصنيفات
                    </label>
                    {isItemMode && data.linkedCartelas.length > 0 && (
                      <span className="rounded bg-purple-100 px-2 py-0.5 text-[11px] font-bold text-purple-900">
                        + جميع الكارتيلات المرتبطة ({data.linkedCartelas.length}) بما فيها الترويسة
                      </span>
                    )}
                  </div>
                  <span className="rounded bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-900">
                    الباركودات المطبوعة محفوظة وثابتة ولن تتغيّر
                  </span>
                </div>

                {data.linkedCartelas.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-bold text-slate-700">الكارتيلات المرتبطة:</span>
                    {data.linkedCartelas.map((c) => (
                      <label key={c.id} className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-0.5">
                        <input
                          type="checkbox"
                          checked={isItemMode ? true : selectedCartelas.has(c.id)}
                          disabled={isItemMode}
                          onChange={() => {
                            if (isItemMode) return;
                            setPreview(null);
                            setSelectedCartelas((prev) => {
                              const n = new Set(prev);
                              if (n.has(c.id)) n.delete(c.id); else n.add(c.id);
                              return n;
                            });
                          }}
                          data-testid={`bulk-cartela-${c.serialNo}`}
                        />
                        <span>كارتيلة <b>{c.serialNo}</b>{c.approved ? ' ✓' : ''}</span>
                      </label>
                    ))}
                  </div>
                )}

                <input
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  disabled={!canApply}
                  placeholder="سبب التصحيح الجماعي (مطلوب — 3 أحرف على الأقل، مثال: توحيد الألوان مع الكارتيلة الفعلية 0188)"
                  className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs disabled:bg-slate-100"
                  data-testid="bulk-reason"
                />

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={busy || !canPreview || editedCount === 0}
                    onClick={() => void doPreview()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-400 bg-white px-3 py-2 text-xs font-bold text-indigo-800 hover:bg-indigo-50 disabled:opacity-40"
                    data-testid="bulk-preview-btn"
                  >
                    <Eye className="h-3.5 w-3.5" /> معاينة قبل وبعد ({editedCount} صف معدّل)
                  </button>
                  <button
                    type="button"
                    disabled={busy || !canApply || !preview?.ok || reason.trim().length < 3}
                    onClick={() => void doApply()}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-40"
                    data-testid="bulk-apply-btn"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" /> {busy ? 'جارٍ التنفيذ…' : 'اعتماد وتنفيذ التصحيح'}
                  </button>
                </div>

                {/* Preview Box */}
                {preview && (
                  <div className="space-y-2 rounded-lg border border-slate-300 bg-white p-3 text-xs" data-testid="bulk-preview-box">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 font-bold text-slate-900">
                        <Sparkles className="h-4 w-4 text-indigo-600" />
                        <span>معاينة الأثر النهائي (لم يُنفَّذ شيء بعد)</span>
                      </div>
                      <span className="rounded bg-slate-100 px-2 py-0.5 font-mono text-[10px]" dir="ltr">token: {preview.previewToken.slice(0, 10)}</span>
                    </div>

                    {preview.conflicts.length > 0 || preview.blockers.length > 0 ? (
                      <div className="rounded-lg border border-red-300 bg-red-50 p-2 text-red-900" data-testid="bulk-preview-conflicts">
                        <div className="font-bold">⛔ يمنع الاعتماد وجود التعارضات/العوائق التالية في الحالة النهائية:</div>
                        <ul className="mt-1 list-disc pr-4 space-y-0.5">
                          {[...preview.blockers, ...preview.conflicts].map((m) => <li key={m}>{m}</li>)}
                        </ul>
                      </div>
                    ) : preview.hasAnyChange ? (
                      <div className="rounded-lg border border-emerald-300 bg-emerald-50 p-2 font-bold text-emerald-900" data-testid="bulk-preview-ok">
                        ✅ صفر تعارضات في الحالة النهائية — جاهز للاعتماد ضمن معاملة ذرية واحدة.
                      </div>
                    ) : null}

                    {preview.warnings.length > 0 && (
                      <ul className="rounded-lg border border-amber-200 bg-amber-50 p-2 text-amber-900 list-disc pr-4 space-y-0.5">
                        {preview.warnings.map((w) => <li key={w}>{w}</li>)}
                      </ul>
                    )}

                    <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                      <div className="rounded border border-slate-200 bg-slate-50 p-1.5">الأتواب المتأثرة: <b>{preview.totals.changedRolls}</b></div>
                      <div className="rounded border border-slate-200 bg-slate-50 p-1.5">الأمتار: <b>{num(preview.totals.meters)} م</b></div>
                      <div className="rounded border border-slate-200 bg-slate-50 p-1.5">الأوزان: <b>{num(preview.totals.kg)} كغ</b></div>
                      <div className="rounded border border-slate-200 bg-slate-50 p-1.5">عزل ألوان مشتركة: <b>{preview.sharedIsolations.length}</b></div>
                    </div>

                    {preview.itemPatch && (
                      <div className="rounded border border-teal-200 bg-teal-50/70 p-2 text-teal-950" data-testid="bulk-preview-item-patch">
                        <div className="font-bold">تعديل هوية الخامة:</div>
                        <div>
                          {preview.itemPatch.oldName} <span className="font-mono" dir="ltr">{preview.itemPatch.oldCode || '—'}</span>
                          {preview.itemPatch.designNoChanged ? <> (دسان: <span className="font-mono" dir="ltr">{preview.itemPatch.oldDesignNo || '—'}</span>)</> : null}
                          {' ← '}
                          <b>{preview.itemPatch.newName} <span className="font-mono" dir="ltr">{preview.itemPatch.newCode || '—'}</span></b>
                          {preview.itemPatch.designNoChanged ? <> (دسان: <b className="font-mono" dir="ltr">{preview.itemPatch.newDesignNo || '—'}</b>)</> : null}
                        </div>
                      </div>
                    )}

                    {preview.cartelaHeaderUpdates && preview.cartelaHeaderUpdates.length > 0 && (
                      <div className="rounded border border-purple-200 bg-purple-50/70 p-2 text-purple-950 space-y-1" data-testid="bulk-preview-cartela-headers">
                        <div className="font-bold">تحديث ترويسة الكارتيلات المرتبطة ({preview.cartelaHeaderUpdates.length}):</div>
                        {preview.cartelaHeaderUpdates.map((hu) => (
                          <div key={hu.cartelaId} className="text-[11px]">
                            • كارتيلة <b className="font-mono" dir="ltr">#{hu.serialNo}</b>:{' '}
                            {hu.oldTitle !== hu.newTitle ? <span>الاسم: {hu.oldTitle || '—'} ← <b>{hu.newTitle || '—'}</b> · </span> : null}
                            {hu.oldArtCode !== hu.newArtCode ? <span>art: <span className="font-mono" dir="ltr">{hu.oldArtCode || '—'}</span> ← <b className="font-mono" dir="ltr">{hu.newArtCode || '—'}</b> · </span> : null}
                            {hu.oldDesignNo !== hu.newDesignNo ? <span>الدسان: <span className="font-mono" dir="ltr">{hu.oldDesignNo || '—'}</span> ← <b className="font-mono" dir="ltr">{hu.newDesignNo || '—'}</b></span> : null}
                          </div>
                        ))}
                      </div>
                    )}

                    {preview.needsTreeChainCreate && (
                      <div className="rounded border border-indigo-200 bg-indigo-50/70 p-2 font-medium text-indigo-950" data-testid="bulk-preview-tree-chain">
                        سيتم إنشاء سلسلة الخامة الناقصة في شجرة التصنيفات (L1/L2) تلقائياً ضمن نفس المعاملة.
                      </div>
                    )}

                    {preview.sharedIsolations.length > 0 && (
                      <div className="rounded border border-amber-200 bg-amber-50/70 p-2">
                        <div className="font-bold text-amber-900">الألوان المشتركة التي ستُعزل تلقائياً:</div>
                        <ul className="mt-1 space-y-0.5 text-amber-950">
                          {preview.sharedIsolations.map((si) => (
                            <li key={si.rowKey}>• <b>{si.label}</b> ← <b>{si.targetName} {si.targetCode}</b> (تبقى دون تغيير: {si.otherItems.join('، ') || (si.isGlobal ? 'سجل عام' : 'كارتيلة غير مرتبطة')})</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {(preview.treeMoves.length > 0 || preview.treeCreates.length > 0 || preview.treeDeactivations.length > 0) && (
                      <div className="rounded border border-indigo-200 bg-indigo-50/50 p-2 space-y-1">
                        <div className="font-bold text-indigo-900">تغييرات شجرة التصنيفات:</div>
                        {preview.treeMoves.map((m) => (
                          <div key={m.l4Id}>• تعديل: {m.oldName} <span className="font-mono" dir="ltr">{m.oldCode}</span> ← <b>{m.newName} <span className="font-mono" dir="ltr">{m.newCode}</span></b></div>
                        ))}
                        {preview.treeCreates.map((c) => (
                          <div key={`${c.name}|${c.code}`} className="text-emerald-800">• إنشاء عقدة: <b>{c.name} <span className="font-mono" dir="ltr">{c.code}</span></b></div>
                        ))}
                        {preview.treeDeactivations.map((d) => (
                          <div key={d.l4Id} className="text-amber-800">• تعطيل فارغ: {d.oldName} <span className="font-mono" dir="ltr">{d.oldCode}</span></div>
                        ))}
                      </div>
                    )}

                    {preview.variantDeactivations.length > 0 && (
                      <div className="rounded border border-amber-200 bg-amber-50/50 p-2">
                        <b>تعطيل متغيرات فارغة (0 توب):</b> {preview.variantDeactivations.map((v) => v.label).join('، ')}
                      </div>
                    )}

                    {(preview.cartelaUpdates.length > 0 || preview.cartelaAdditions.length > 0 || (preview.cartelaDeletions?.length ?? 0) > 0 || (preview.cartelaRelinks?.length ?? 0) > 0) && (
                      <div className="rounded border border-purple-200 bg-purple-50/50 p-2 space-y-1">
                        <div className="font-bold text-purple-900">تغييرات الكارتيلات (الباركود المطبوع ثابت):</div>
                        {preview.cartelaUpdates.map((u) => (
                          <div key={u.cartelaColorId}>
                            • كارتيلة <b>{u.serialNo}</b>: {u.oldName} <span className="font-mono" dir="ltr">{u.oldCode}</span> ← <b>{u.newName} <span className="font-mono" dir="ltr">{u.newCode}</span></b>{' '}
                            <span className="text-[10px] text-slate-600">(باركود محفوظ: <span className="font-mono" dir="ltr">{u.oldBarcode}</span>)</span>
                          </div>
                        ))}
                        {preview.cartelaAdditions.map((a) => (
                          <div key={`${a.cartelaId}-${a.colorCode}`} className="text-emerald-800">
                            • إضافة لكارتيلة <b>{a.serialNo}</b>: <b>{a.nameAr} <span className="font-mono" dir="ltr">{a.colorCode}</span></b>{' '}
                            <span className="text-[10px] text-slate-600">(باركود جديد: <span className="font-mono" dir="ltr">{a.previewBarcode}</span>)</span>
                          </div>
                        ))}
                        {(preview.cartelaRelinks ?? []).map((rl) => (
                          <div key={`relink-${rl.cartelaColorId}`} className="text-indigo-800" data-testid={`bulk-preview-relink-${rl.cartelaColorId}`}>
                            • إعادة ربط كارتيلة <b>{rl.serialNo}</b>: <b>{rl.nameAr} <span className="font-mono" dir="ltr">{rl.colorCode}</span></b> بالسجل المعزول{' '}
                            <span className="text-[10px] text-slate-600">(باركود/اسم/كود ثابت: <span className="font-mono" dir="ltr">{rl.barcodeCode}</span>)</span>
                          </div>
                        ))}
                        {(preview.cartelaDeletions ?? []).map((dl) => (
                          <div key={`del-${dl.cartelaColorId}`} className="text-red-800" data-testid={`bulk-preview-delete-${dl.cartelaColorId}`}>
                            • إزالة من كارتيلة <b>{dl.serialNo}</b>: {dl.nameAr} <span className="font-mono" dir="ltr">{dl.colorCode}</span>{' '}
                            <span className="text-[10px] text-slate-600">(باركود: <span className="font-mono" dir="ltr">{dl.barcodeCode}</span> — محفوظ بالكامل للتراجع)</span>
                          </div>
                        ))}
                      </div>
                    )}

                    {preview.barcodes.length > 0 && (
                      <div className="rounded border border-slate-200 bg-slate-50 p-2">
                        <div className="flex items-center justify-between">
                          <span className="font-bold">باركودات الأتواب المتأثرة ({preview.totalBarcodes})</span>
                          {preview.barcodes.length > 12 && (
                            <button type="button" onClick={() => setShowAllBarcodes((v) => !v)} className="text-indigo-700 underline">
                              {showAllBarcodes ? 'طي' : `عرض الكل (${preview.barcodes.length})`}
                            </button>
                          )}
                        </div>
                        <div className="mt-1 max-h-24 overflow-y-auto font-mono text-[10px] text-slate-700" dir="ltr">
                          {(showAllBarcodes ? preview.barcodes : preview.barcodes.slice(0, 12)).join(' · ')}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
