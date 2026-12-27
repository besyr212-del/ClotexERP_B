import { Fragment, useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Eye,
  Layers,
  Loader2,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react';
import {
  taxonomyApi,
  type CorrectionPlan,
  type ImportAuditBatchPreviewResult,
  type ImportAuditConflictType,
  type ImportAuditItemDetailsResult,
  type ImportAuditItemSummary,
  type ImportAuditReasonCode,
  type ImportAuditScanTotals,
  type ImportAuditStatus,
  type StageFilter,
} from '../../../lib/api/taxonomyApi';
import { CartelaBulkColorModal } from '../../../components/cartela/CartelaBulkColorModal';
import { useToast } from '../../../components/NonBlockingToast';
import { fmtDateTime } from '../../../lib/dateFormat';
import {
  IMPORT_AUDIT_RETRY_NOTICE,
  IMPORT_AUDIT_UI_CHUNK_SIZE,
  ImportAuditChunkApplyError,
  applyImportAuditInChunks,
  previewImportAuditInChunks,
  type ImportAuditBatchProgress,
} from '../../../lib/inventory/importAuditBatchChunks';

const fmt = (n: number) => Number(n || 0).toLocaleString('en-US', { maximumFractionDigits: 2 });

const CONFLICT_TYPE_LABEL: Record<ImportAuditConflictType, string> = {
  ITEM_IDENTITY_MISMATCH: 'اختلاف اسم/كود الخامة',
  COLOR_NAME_OR_CODE_MISMATCH: 'اختلاف اسم/كود اللون',
  CODE_SWAP_OR_INTERNAL_CONFLICT: 'تبديل/تعارض أكواد',
  STOCK_TREE_CARTELA_DIFF: 'فرق مخزون/شجرة/كارتيلة',
  SHARED_OR_DUPLICATE_COLOR: 'ألوان مشتركة/مكررة',
  EMPTY_DEF: 'تعريفات فارغة',
  MISSING_IN_TREE_OR_CARTELA: 'ناقص بالشجرة/الكارتيلة',
  CONFLICTING_IMPORT_SOURCES: 'مصادر استيراد متضاربة',
  MISSING_COLOR_DATA: 'بيانات ألوان ناقصة',
};

const AUDIT_REASON_LABELS: Record<ImportAuditReasonCode, string> = {
  ITEM_NAME_DIFF: 'اختلاف اسم الخامة',
  ITEM_CODE_DIFF: 'اختلاف كود الخامة',
  COLOR_NAME_DIFF: 'اختلاف اسم',
  COLOR_CODE_DIFF: 'اختلاف كود',
  COLOR_BOTH_DIFF: 'اختلاف اسم وكود',
  ISOLATE_ONLY: 'عزل لون مشترك فقط بلا تغيير ظاهر',
  MISSING_IN_TREE: 'ناقص بالشجرة',
  MISSING_IN_CARTELA: 'ناقص بالكارتيلة',
  EMPTY_DEF: 'تعريف فارغ',
};

const STATUS_BADGE: Record<ImportAuditStatus, { label: string; cls: string }> = {
  OPEN: { label: 'تعارض مفتوح', cls: 'bg-red-100 text-red-800 border-red-200' },
  MANUAL_REVIEW: { label: 'مراجعة يدوية', cls: 'bg-amber-100 text-amber-900 border-amber-200' },
  REOPENED: { label: 'أُعيد فتحه', cls: 'bg-orange-100 text-orange-900 border-orange-200' },
  APPROVED_RESOLVED: { label: 'تم التصحيح والاعتماد', cls: 'bg-emerald-100 text-emerald-900 border-emerald-200' },
  CLEAN: { label: 'سليم', cls: 'bg-slate-100 text-slate-700 border-slate-200' },
};

const STAGE_LABEL = (s: 'RAW' | 'FINISHED' | null) =>
  s === 'RAW' ? { text: 'خام', cls: 'bg-amber-50 text-amber-900 border-amber-200' }
    : s === 'FINISHED' ? { text: 'جاهز', cls: 'bg-indigo-50 text-indigo-900 border-indigo-200' }
      : { text: 'غير محدد', cls: 'bg-slate-100 text-slate-600 border-slate-200' };

const EMPTY_TOTALS: ImportAuditScanTotals = {
  totalScanned: 0,
  conflicted: 0,
  manualReview: 0,
  missingData: 0,
  approvedResolved: 0,
  reopened: 0,
  remaining: 0,
  clean: 0,
};

export function ImportAuditCorrectionTab({
  stage: parentStage,
  active,
  onMsg,
  onChanged,
}: {
  stage: StageFilter;
  active: boolean;
  onMsg: (msg: { ok: boolean; text: string }) => void;
  onChanged: () => void;
}) {
  const { showToast } = useToast();
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState('');
  const [items, setItems] = useState<ImportAuditItemSummary[]>([]);
  const [totals, setTotals] = useState<ImportAuditScanTotals>(EMPTY_TOTALS);
  const [conflictTypeCounts, setConflictTypeCounts] = useState<Record<string, number>>({});
  const [reasonCounts, setReasonCounts] = useState<Record<string, number>>({});
  const [permissions, setPermissions] = useState({ edit: false, merge: false, move: false, undo: false, audit: false, approveBulk: false });

  // Filters
  const [search, setSearch] = useState('');
  const [stageFilter, setStageFilter] = useState<StageFilter>(parentStage);
  const [conflictType, setConflictType] = useState<ImportAuditConflictType | ''>('');
  const [reasonFilter, setReasonFilter] = useState<ImportAuditReasonCode | ''>('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | ImportAuditStatus | 'MISSING_DATA'>('ALL');
  const [sort, setSort] = useState<'conflicts' | 'rolls' | 'meters' | 'name'>('conflicts');

  // Reused N-0231 modal target
  const [activeItemId, setActiveItemId] = useState<string | null>(null);

  // Lazy-loaded per-item details
  const [expandedItemId, setExpandedItemId] = useState<string | null>(null);
  const [detailsCache, setDetailsCache] = useState<Record<string, ImportAuditItemDetailsResult>>({});
  const [detailsLoadingId, setDetailsLoadingId] = useState<string | null>(null);

  // Batch multi-item selection + preview/apply modal
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchProgress, setBatchProgress] = useState<(ImportAuditBatchProgress & { phase: 'preview' | 'apply' }) | null>(null);
  const [batchPreview, setBatchPreview] = useState<ImportAuditBatchPreviewResult | null>(null);
  const [batchReason, setBatchReason] = useState('');
  const [batchModalOpen, setBatchModalOpen] = useState(false);

  // Legacy roll-level correction tool (preserved collapsed)
  const [legacyPlan, setLegacyPlan] = useState<CorrectionPlan | null>(null);
  const [legacyExcluded, setLegacyExcluded] = useState<Set<string>>(new Set());
  const [legacyReason, setLegacyReason] = useState('');
  const [legacyBusy, setLegacyBusy] = useState(false);

  useEffect(() => {
    setStageFilter(parentStage);
  }, [parentStage]);

  const loadScan = useCallback(async () => {
    setLoading(true);
    setErr('');
    try {
      const res = await taxonomyApi.scanImportAuditItems({
        q: search,
        stage: stageFilter,
        conflictType,
        reason: reasonFilter,
        status: statusFilter,
        sort,
      });
      setItems(res.data.items);
      setTotals(res.data.totals);
      setConflictTypeCounts(res.data.conflictTypeCounts ?? {});
      setReasonCounts(res.data.reasonCounts ?? {});
      setDetailsCache({});
      if (res.permissions) setPermissions(res.permissions);
      setSelectedIds((prev) => {
        const eligibleNow = new Set(res.data.items.filter((i) => i.canBatchCorrect).map((i) => i.itemId));
        const next = new Set<string>();
        prev.forEach((id) => {
          if (eligibleNow.has(id)) next.add(id);
        });
        return next;
      });
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'تعذّر فحص تعارضات الاستيراد');
    } finally {
      setLoading(false);
    }
  }, [search, stageFilter, conflictType, reasonFilter, statusFilter, sort]);

  const toggleItemDetails = async (itemId: string) => {
    if (expandedItemId === itemId) {
      setExpandedItemId(null);
      return;
    }
    setExpandedItemId(itemId);
    if (detailsCache[itemId]) return;
    setDetailsLoadingId(itemId);
    try {
      const res = await taxonomyApi.fetchImportAuditItemDetails(itemId);
      setDetailsCache((prev) => ({ ...prev, [itemId]: res }));
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تحميل تفاصيل الخامة' });
    } finally {
      setDetailsLoadingId((cur) => (cur === itemId ? null : cur));
    }
  };

  useEffect(() => {
    if (!active) return;
    const t = setTimeout(() => { void loadScan(); }, 180);
    return () => clearTimeout(t);
  }, [active, loadScan]);

  const eligibleItems = useMemo(() => items.filter((i) => i.canBatchCorrect), [items]);
  const allEligibleSelected = eligibleItems.length > 0 && eligibleItems.every((i) => selectedIds.has(i.itemId));
  const canApprove = Boolean(permissions.approveBulk);

  const toggleSelect = (itemId: string) => {
    setSelectedIds((prev) => {
      const n = new Set(prev);
      if (n.has(itemId)) n.delete(itemId); else n.add(itemId);
      return n;
    });
  };

  const toggleSelectAllEligible = () => {
    if (allEligibleSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(eligibleItems.map((i) => i.itemId)));
    }
  };

  const openBatchPreview = async () => {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    setBatchBusy(true);
    setBatchModalOpen(true);
    setBatchPreview(null);
    setBatchProgress(null);
    setErr('');
    try {
      const pv = await previewImportAuditInChunks(
        ids,
        (chunkIds) => taxonomyApi.previewImportAuditBatch(chunkIds),
        {
          chunkSize: IMPORT_AUDIT_UI_CHUNK_SIZE,
          onProgress: (p) => setBatchProgress({ ...p, phase: 'preview' }),
        },
      );
      setBatchPreview(pv);
    } catch (e) {
      const rawMsg = e instanceof Error ? e.message : 'تعذّر حساب معاينة التصحيح الجماعي';
      const msg = rawMsg.includes(IMPORT_AUDIT_RETRY_NOTICE)
        ? rawMsg
        : `${rawMsg} — ${IMPORT_AUDIT_RETRY_NOTICE}.`;
      showToast({ message: msg, type: 'error' });
      onMsg({ ok: false, text: msg });
      setBatchModalOpen(false);
      await loadScan();
      setErr(msg);
    } finally {
      setBatchBusy(false);
      setBatchProgress(null);
    }
  };

  const confirmBatchApply = async () => {
    if (!batchPreview) return;
    const eligible = batchPreview.items.filter((i) => i.eligible);
    if (eligible.length === 0 || batchReason.trim().length < 3) return;
    setBatchBusy(true);
    setBatchProgress(null);
    try {
      const res = await applyImportAuditInChunks(
        eligible.map((i) => ({ itemId: i.itemId, previewToken: i.previewToken })),
        batchReason.trim(),
        (chunkItems, reason, requestKey) => taxonomyApi.applyImportAuditBatch(chunkItems, reason, requestKey),
        {
          chunkSize: IMPORT_AUDIT_UI_CHUNK_SIZE,
          baseRequestKey: taxonomyApi.newRequestKey(),
          onProgress: (p) => setBatchProgress({ ...p, phase: 'apply' }),
        },
      );
      const skippedTxt = res.skippedCount ? ` (استُبعدت ${res.skippedCount} خامة لبيانات ناقصة/غير موثوقة)` : '';
      const chunksTxt = res.chunkCount > 1 ? ` عبر ${res.chunkCount} دفعات` : '';
      const okMsg = `تم تنفيذ التصحيح الجماعي على ${res.totalItems} خامة (${res.totalRolls} توب)${chunksTxt} مع العزل التلقائي للألوان المشتركة${skippedTxt}.`;
      showToast({ message: okMsg, type: 'success' });
      onMsg({ ok: true, text: okMsg });
      setBatchModalOpen(false);
      setBatchPreview(null);
      setBatchReason('');
      setSelectedIds(new Set());
      onChanged();
      await loadScan();
    } catch (e) {
      const rawMsg = e instanceof Error ? e.message : 'فشل تنفيذ التصحيح الجماعي';
      const msg = rawMsg.includes(IMPORT_AUDIT_RETRY_NOTICE)
        ? rawMsg
        : `${rawMsg} — ${IMPORT_AUDIT_RETRY_NOTICE}.`;
      showToast({ message: msg, type: 'error' });
      onMsg({ ok: false, text: msg });
      if (e instanceof ImportAuditChunkApplyError && e.partialResult.applied.length > 0) {
        const appliedIds = new Set(e.partialResult.applied.map((a) => a.itemId));
        setSelectedIds((prev) => {
          const next = new Set(prev);
          appliedIds.forEach((id) => next.delete(id));
          return next;
        });
      }
      setBatchModalOpen(false);
      setBatchPreview(null);
      onChanged();
      await loadScan();
      setErr(msg);
    } finally {
      setBatchBusy(false);
      setBatchProgress(null);
    }
  };

  const openOnly = Math.max(0, totals.conflicted - totals.manualReview - totals.reopened);
  const kpiCards: Array<{ key: 'ALL' | ImportAuditStatus | 'MISSING_DATA'; label: string; value: number; cls: string }> = [
    { key: 'ALL', label: 'المفحوصة', value: totals.totalScanned, cls: 'border-slate-200 bg-white text-slate-900' },
    { key: 'OPEN', label: 'تعارضات مفتوحة', value: openOnly, cls: 'border-red-200 bg-red-50 text-red-900' },
    { key: 'MISSING_DATA', label: 'بيانات ناقصة', value: totals.missingData, cls: 'border-rose-200 bg-rose-50 text-rose-900' },
    { key: 'MANUAL_REVIEW', label: 'مراجعة يدوية', value: totals.manualReview, cls: 'border-amber-200 bg-amber-50 text-amber-900' },
    { key: 'REOPENED', label: 'أُعيد فتحها', value: totals.reopened, cls: 'border-orange-200 bg-orange-50 text-orange-900' },
    { key: 'APPROVED_RESOLVED', label: 'تم التصحيح والاعتماد', value: totals.approvedResolved, cls: 'border-emerald-200 bg-emerald-50 text-emerald-900' },
    { key: 'CLEAN', label: 'سليمة', value: totals.clean, cls: 'border-slate-200 bg-slate-50 text-slate-700' },
  ];

  const renderItemDetailsPanel = (itemId: string) => {
    const details = detailsCache[itemId];
    const isLoading = detailsLoadingId === itemId;
    if (isLoading) {
      return (
        <div className="flex items-center gap-2 rounded-lg border border-indigo-200 bg-indigo-50/50 p-3 text-xs text-indigo-800" data-testid={`import-audit-details-loading-${itemId}`}>
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          <span>جارٍ تحميل تفاصيل الفروقات والأثر…</span>
        </div>
      );
    }
    if (!details) {
      return (
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs text-slate-600">
          تعذّر عرض تفاصيل الخامة.
        </div>
      );
    }
    return (
      <div className="space-y-2.5 rounded-lg border border-indigo-200 bg-indigo-50/40 p-3 text-xs" data-testid={`import-audit-details-panel-${itemId}`}>
        {details.skipReason && (
          <div className="rounded border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-[11px] font-medium text-amber-950">
            ملاحظة الأهلية: {details.skipReason}
          </div>
        )}
        {details.itemRow && (
          <div className="rounded-lg border border-teal-200 bg-white p-2.5" data-testid={`import-audit-details-itemrow-${itemId}`}>
            <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
              <span className="font-bold text-teal-900">اختلاف هوية الخامة (صف مستقل)</span>
              <span className="rounded bg-teal-100 px-2 py-0.5 text-[10px] font-bold text-teal-900">{details.itemRow.reasonText}</span>
            </div>
            <div className="grid grid-cols-1 gap-2 text-[11px] sm:grid-cols-2">
              <div>
                <span className="text-slate-500">عند الاستيراد: </span>
                <b>{details.itemRow.origName || '—'}</b>{' '}
                <span className="font-mono text-slate-700" dir="ltr">{details.itemRow.origCode || '—'}</span>
              </div>
              <div>
                <span className="text-slate-500">الحالي بالنظام: </span>
                <b>{details.itemRow.curName || '—'}</b>{' '}
                <span className="font-mono text-slate-700" dir="ltr">{details.itemRow.curCode || '—'}</span>
              </div>
            </div>
          </div>
        )}
        <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table className="w-full min-w-[780px] text-right text-[11px]" data-testid={`import-audit-details-table-${itemId}`}>
            <thead className="bg-slate-100 text-slate-700">
              <tr>
                <th className="p-2">عند الاستيراد</th>
                <th className="p-2">الحالي</th>
                <th className="p-2">سيصبح</th>
                <th className="p-2">الأتواب / م / كغ</th>
                <th className="p-2">أثر الشجرة</th>
                <th className="p-2">أثر الكارتيلة</th>
                <th className="p-2">السبب</th>
              </tr>
            </thead>
            <tbody>
              {details.rows.length === 0 ? (
                <tr>
                  <td colSpan={7} className="p-3 text-center text-slate-500">لا توجد صفوف ألوان نشطة للعرض.</td>
                </tr>
              ) : details.rows.map((dr) => (
                <tr key={dr.rowKey} className="border-t border-slate-100 align-top">
                  <td className="p-2">
                    {dr.original.hasSource ? (
                      <div>
                        <span className="font-medium text-teal-900">{dr.original.name || '—'}</span>{' '}
                        <span className="font-mono text-teal-800" dir="ltr">{dr.original.code || '—'}</span>
                      </div>
                    ) : (
                      <span className="text-slate-400">غير متوفر</span>
                    )}
                  </td>
                  <td className="p-2">
                    <div>
                      <b>{dr.current.name || '—'}</b>{' '}
                      <span className="font-mono text-slate-600" dir="ltr">{dr.current.code || '—'}</span>
                    </div>
                  </td>
                  <td className="p-2">
                    <div>
                      <b className="text-indigo-900">{dr.willBecome.name || '—'}</b>{' '}
                      <span className="font-mono font-bold text-indigo-800" dir="ltr">{dr.willBecome.code || '—'}</span>
                    </div>
                  </td>
                  <td className="p-2 whitespace-nowrap">
                    <div><b>{dr.rolls}</b> توب</div>
                    <div className="text-slate-600">{fmt(dr.meters)} م · {fmt(dr.kg)} كغ</div>
                  </td>
                  <td className="p-2 text-slate-700">{dr.treeEffect}</td>
                  <td className="p-2 text-slate-700">{dr.cartelaEffect}</td>
                  <td className="p-2">
                    <div className="font-medium text-slate-800">{dr.reasonText}</div>
                    {dr.isShared && (
                      <span className="mt-0.5 inline-block rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-900">مشترك</span>
                    )}
                    {dr.manualCorrection && (
                      <div className="mt-0.5 inline-block rounded border border-violet-200 bg-violet-50 px-1.5 py-0.5 text-[10px] font-bold text-violet-900">
                        سبق تصحيحها يدوياً ({dr.manualCorrection.at.slice(0, 10)} — {dr.manualCorrection.userName})
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-3 text-sm" dir="rtl" data-testid="import-audit-tab">
      {/* Header info */}
      <div className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-indigo-200 bg-indigo-50/60 p-3">
        <div className="space-y-0.5 text-xs text-indigo-950">
          <div className="flex items-center gap-1.5 font-bold text-indigo-900">
            <ShieldCheck className="h-4 w-4" />
            <span>تصحيح من تدقيق الاستيراد (محرك N-0231 الموحّد مع العزل التلقائي والمزامنة الإلزامية)</span>
          </div>
          <p className="text-indigo-800">
            يقارن تلقائياً جميع الخامات (بما فيها المنتهية الرصيد أو بدون كارتيلات) بين: الأصل عند الاستيراد، الشجرة، المخزون، والكارتيلات المرتبطة (بما فيها الترويسة).
            يُستبعد تلقائياً من التصحيح الجماعي أي خامة ذات بيانات ألوان ناقصة أو بدون مصدر استيراد موثوق لتُعالَج يدوياً دون إيقاف بقية الدفعة.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadScan()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-300 bg-white px-3 py-1.5 text-xs font-bold text-indigo-800 hover:bg-indigo-100 disabled:opacity-50"
          data-testid="import-audit-refresh"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          <span>إعادة الفحص</span>
        </button>
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7" data-testid="import-audit-kpis">
        {kpiCards.map((k) => {
          const activeCard = statusFilter === k.key;
          return (
            <button
              key={k.key}
              type="button"
              onClick={() => setStatusFilter(k.key)}
              className={`rounded-xl border p-2.5 text-right transition ${k.cls} ${activeCard ? 'ring-2 ring-indigo-500' : 'hover:opacity-90'}`}
              data-testid={`import-audit-kpi-${k.key}`}
            >
              <div className="text-[11px] font-medium opacity-80">{k.label}</div>
              <div className="mt-0.5 text-lg font-extrabold">{k.value}</div>
            </button>
          );
        })}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
        <span>
          المتبقي للمعالجة: <b className="text-red-700">{totals.remaining}</b> خامة · بيانات ناقصة: <b className="text-rose-700">{totals.missingData}</b> · تم التصحيح والاعتماد: <b className="text-emerald-700">{totals.approvedResolved}</b>
        </span>
        {!canApprove && (
          <span className="inline-flex items-center gap-1 rounded bg-slate-100 px-2 py-0.5 text-[11px] font-bold text-slate-700">
            وضع القراءة فقط — لا تملك صلاحية اعتماد التصحيح الجماعي
          </span>
        )}
      </div>

      {/* Filter Bar */}
      <div className="grid grid-cols-1 gap-2 rounded-xl border border-slate-200 bg-white p-2.5 sm:grid-cols-2 lg:grid-cols-6">
        <label className="relative flex items-center lg:col-span-2">
          <Search className="pointer-events-none absolute right-2.5 h-3.5 w-3.5 text-slate-400" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="بحث باسم الخامة أو الكود/الدسان أو اللون أو رقم الكارتيلة..."
            className="w-full rounded-lg border border-slate-300 py-1.5 pr-8 pl-2.5 text-xs focus:border-indigo-500 focus:outline-none"
            data-testid="import-audit-search"
          />
        </label>

        <select
          value={stageFilter}
          onChange={(e) => setStageFilter(e.target.value as StageFilter)}
          className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
          data-testid="import-audit-stage"
        >
          <option value="ALL">كل المراحل</option>
          <option value="RAW">خام (RAW)</option>
          <option value="FINISHED">جاهز (FINISHED)</option>
        </select>

        <select
          value={conflictType}
          onChange={(e) => setConflictType(e.target.value as ImportAuditConflictType | '')}
          className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
          data-testid="import-audit-conflict-type"
        >
          <option value="">كل أنواع التعارضات</option>
          {(Object.keys(CONFLICT_TYPE_LABEL) as ImportAuditConflictType[]).map((ct) => (
            <option key={ct} value={ct}>
              {CONFLICT_TYPE_LABEL[ct]} ({conflictTypeCounts[ct] ?? 0})
            </option>
          ))}
        </select>

        <select
          value={reasonFilter}
          onChange={(e) => setReasonFilter(e.target.value as ImportAuditReasonCode | '')}
          className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-xs"
          data-testid="import-audit-reason-filter"
        >
          <option value="">كل الأسباب</option>
          {(Object.keys(AUDIT_REASON_LABELS) as ImportAuditReasonCode[]).map((rc) => (
            <option key={rc} value={rc}>
              {AUDIT_REASON_LABELS[rc]} ({reasonCounts[rc] ?? 0})
            </option>
          ))}
        </select>

        <div className="flex gap-1.5">
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as 'ALL' | ImportAuditStatus | 'MISSING_DATA')}
            className="min-w-0 flex-1 rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs"
            data-testid="import-audit-status"
          >
            <option value="ALL">كل الحالات</option>
            <option value="OPEN">تعارضات مفتوحة</option>
            <option value="MISSING_DATA">بيانات ناقصة ({totals.missingData})</option>
            <option value="MANUAL_REVIEW">مراجعة يدوية</option>
            <option value="REOPENED">أُعيد فتحها</option>
            <option value="APPROVED_RESOLVED">تم التصحيح والاعتماد</option>
            <option value="CLEAN">سليمة</option>
          </select>
          <select
            value={sort}
            onChange={(e) => setSort(e.target.value as 'conflicts' | 'rolls' | 'meters' | 'name')}
            className="rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs"
            data-testid="import-audit-sort"
          >
            <option value="conflicts">الأكثر تعارضاً</option>
            <option value="rolls">الأكثر أتواباً</option>
            <option value="meters">الأكثر أمتاراً</option>
            <option value="name">الاسم</option>
          </select>
        </div>
      </div>

      {/* Batch Toolbar */}
      {canApprove && eligibleItems.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50/70 px-3 py-2 text-xs">
          <label className="inline-flex items-center gap-2 font-bold text-amber-950">
            <input
              type="checkbox"
              checked={allEligibleSelected}
              onChange={toggleSelectAllEligible}
              data-testid="import-audit-select-all"
            />
            <span>تحديد الخامات المؤهلة للتصحيح الجماعي الآمن ({eligibleItems.length})</span>
          </label>
          <div className="flex items-center gap-2">
            {selectedIds.size > 0 && (
              <button
                type="button"
                onClick={() => setSelectedIds(new Set())}
                className="text-slate-600 underline hover:text-slate-900"
              >
                إلغاء التحديد
              </button>
            )}
            <button
              type="button"
              disabled={selectedIds.size === 0 || batchBusy}
              onClick={() => void openBatchPreview()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-40"
              data-testid="import-audit-batch-btn"
            >
              <Sparkles className="h-3.5 w-3.5" />
              <span>تصحيح جماعي للمحدد ({selectedIds.size})</span>
            </button>
          </div>
        </div>
      )}

      {err && (
        <div className="rounded-xl border border-red-300 bg-red-50 p-3 text-xs font-medium text-red-900">
          {err}
        </div>
      )}

      {/* Loading / Empty */}
      {loading && items.length === 0 ? (
        <div className="flex items-center justify-center gap-2 rounded-xl border border-slate-200 bg-white p-8 text-xs text-slate-500">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span>جارٍ فحص جميع الخامات والألوان والكارتيلات…</span>
        </div>
      ) : items.length === 0 ? (
        <div className="flex flex-col items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-white p-8 text-xs text-slate-500" data-testid="import-audit-empty">
          <CheckCircle2 className="h-6 w-6 text-emerald-600" />
          <span>لا توجد خامات مطابقة لمرشحات البحث الحالية.</span>
        </div>
      ) : (
        <>
          {/* Desktop Table */}
          <div className="hidden overflow-x-auto rounded-xl border border-slate-200 bg-white md:block" data-testid="import-audit-table">
            <table className="w-full min-w-[980px] text-right text-xs">
              <thead className="bg-slate-50 text-slate-600">
                <tr className="border-b border-slate-200">
                  <th className="w-8 p-2.5 text-center">#</th>
                  <th className="p-2.5">الخامة / الكود</th>
                  <th className="p-2.5">المرحلة</th>
                  <th className="p-2.5">الألوان</th>
                  <th className="p-2.5">التعارضات ونوعها</th>
                  <th className="p-2.5">الأتواب / الكمية</th>
                  <th className="p-2.5">مشتركة</th>
                  <th className="p-2.5">الكارتيلات</th>
                  <th className="p-2.5">الحالة</th>
                  <th className="p-2.5 text-left">إجراء</th>
                </tr>
              </thead>
              <tbody>
                {items.map((item) => {
                  const st = STATUS_BADGE[item.auditStatus];
                  const stageBadge = STAGE_LABEL(item.stage);
                  const checked = selectedIds.has(item.itemId);
                  const isExp = expandedItemId === item.itemId;
                  return (
                    <Fragment key={item.itemId}>
                      <tr
                        className={`border-b border-slate-100 align-top transition hover:bg-slate-50 ${checked ? 'bg-indigo-50/50' : ''}`}
                        data-testid={`import-audit-row-${item.itemId}`}
                      >
                        <td className="p-2.5 text-center">
                          {canApprove && item.canBatchCorrect ? (
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleSelect(item.itemId)}
                              title={item.batchPlanSummary ?? 'مؤهل للتصحيح الجماعي'}
                              data-testid={`import-audit-check-${item.itemId}`}
                            />
                          ) : (
                            <span className="text-slate-300">—</span>
                          )}
                        </td>
                        <td className="p-2.5">
                          <div className="font-bold text-slate-900">{item.itemName}</div>
                          <div className="font-mono text-[11px] text-slate-500" dir="ltr">{item.itemCode}</div>
                          {!item.hasImportSource && (
                            <span className="mt-0.5 inline-block rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-500">
                              بلا مرجع استيراد
                            </span>
                          )}
                          {item.hasMissingColorData && (
                            <span
                              className="mt-0.5 mr-1 inline-block rounded border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[10px] font-bold text-rose-800"
                              title={item.missingColorReasons.join(' · ')}
                              data-testid={`import-audit-missing-${item.itemId}`}
                            >
                              بيانات ناقصة ({item.missingColorDataCount})
                            </span>
                          )}
                          {item.canBatchCorrect && (
                            <div className="mt-1 inline-block rounded border border-emerald-200 bg-emerald-50 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800" data-testid={`import-audit-eligible-${item.itemId}`}>
                              مؤهل للتصحيح الجماعي
                            </div>
                          )}
                          {!item.canBatchCorrect && item.batchExcludeReason && (
                            <div
                              className={`mt-1 max-w-[280px] break-words rounded border px-1.5 py-0.5 text-[10px] leading-relaxed ${
                                item.batchExcludeKind === 'MANUAL_CORRECTED'
                                  ? 'border-violet-200 bg-violet-50 font-medium text-violet-900'
                                  : item.batchExcludeKind === 'MISSING_DATA'
                                    ? 'border-rose-200 bg-rose-50 text-rose-900'
                                    : item.batchExcludeKind === 'UNTRUSTED_SOURCE'
                                      ? 'border-amber-200 bg-amber-50 text-amber-900'
                                      : 'border-orange-200 bg-orange-50 text-orange-900'
                              }`}
                              data-testid={`import-audit-exclude-${item.itemId}`}
                            >
                              مستبعد من الجماعي: {item.batchExcludeReason}
                            </div>
                          )}
                        </td>
                        <td className="p-2.5 whitespace-nowrap">
                          <span className={`inline-block rounded-full border px-2 py-0.5 text-[10px] font-bold ${stageBadge.cls}`}>
                            {stageBadge.text}
                          </span>
                        </td>
                        <td className="p-2.5 whitespace-nowrap">
                          <b>{item.colorCount}</b>
                          {item.emptyDefCount > 0 && (
                            <div className="text-[10px] text-sky-700">فارغ: {item.emptyDefCount}</div>
                          )}
                        </td>
                        <td className="p-2.5 max-w-[260px]">
                          {item.conflictCount === 0 ? (
                            <span className="text-slate-400">0</span>
                          ) : (
                            <div className="space-y-1">
                              <span className="inline-block rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-extrabold text-red-800">
                                {item.conflictCount} تعارض
                              </span>
                              <div className="flex flex-wrap gap-1">
                                {item.conflictTypes.map((ct) => (
                                  <span
                                    key={ct}
                                    className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                                      ct === 'CONFLICTING_IMPORT_SOURCES'
                                        ? 'bg-amber-100 text-amber-900'
                                        : ct === 'MISSING_COLOR_DATA'
                                          ? 'bg-rose-100 text-rose-900'
                                          : 'bg-slate-100 text-slate-700'
                                    }`}
                                  >
                                    {CONFLICT_TYPE_LABEL[ct]}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}
                        </td>
                        <td className="p-2.5 whitespace-nowrap">
                          <div>
                            <b>{item.rollCount}</b> توب
                            {item.reservedRolls > 0 && <span className="text-amber-700"> (محجوز: {item.reservedRolls})</span>}
                          </div>
                          <div className="text-[11px] text-slate-500">
                            {fmt(item.meters)} م · {fmt(item.kg)} كغ
                          </div>
                        </td>
                        <td className="p-2.5 whitespace-nowrap">
                          {item.sharedColorCount > 0 ? (
                            <span className="inline-flex items-center gap-0.5 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-900">
                              <AlertTriangle className="h-2.5 w-2.5" /> {item.sharedColorCount}
                            </span>
                          ) : (
                            <span className="text-slate-400">0</span>
                          )}
                        </td>
                        <td className="p-2.5">
                          {item.linkedCartelas.length > 0 ? (
                            <div className="flex flex-wrap gap-1">
                              {item.linkedCartelas.map((c) => (
                                <span key={c.id} className="rounded border border-purple-200 bg-purple-50 px-1.5 py-0.5 font-mono text-[10px] font-bold text-purple-800" dir="ltr">
                                  #{c.serialNo}{c.approved ? ' ✓' : ''}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className="text-slate-400">—</span>
                          )}
                        </td>
                        <td className="p-2.5">
                          <span className={`inline-block whitespace-nowrap rounded-full border px-2 py-0.5 text-[10px] font-bold ${st.cls}`}>
                            {st.label}
                          </span>
                          {item.approvedDecision && (
                            <div className="mt-1 max-w-[160px] text-[10px] text-emerald-800">
                              {fmtDateTime(new Date(item.approvedDecision.decidedAt))}
                              <div className="truncate text-slate-500" title={item.approvedDecision.reason}>{item.approvedDecision.reason}</div>
                            </div>
                          )}
                        </td>
                        <td className="p-2.5 whitespace-nowrap text-left">
                          <div className="flex items-center justify-end gap-1.5">
                            <button
                              type="button"
                              onClick={() => void toggleItemDetails(item.itemId)}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-[11px] font-bold text-slate-700 hover:bg-slate-100"
                              data-testid={`import-audit-details-btn-${item.itemId}`}
                            >
                              {isExp ? <ChevronUp className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                              <span>تفاصيل</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => setActiveItemId(item.itemId)}
                              className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-2.5 py-1.5 text-[11px] font-bold text-white hover:bg-indigo-700"
                              data-testid={`import-audit-review-${item.itemId}`}
                            >
                              <Layers className="h-3 w-3" />
                              <span>مراجعة وتصحيح</span>
                            </button>
                          </div>
                        </td>
                      </tr>
                      {isExp && (
                        <tr className="border-b border-indigo-200 bg-indigo-50/20">
                          <td colSpan={10} className="p-2.5">
                            {renderItemDetailsPanel(item.itemId)}
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Mobile Cards */}
          <div className="space-y-2 md:hidden" data-testid="import-audit-cards">
            {items.map((item) => {
              const st = STATUS_BADGE[item.auditStatus];
              const stageBadge = STAGE_LABEL(item.stage);
              const checked = selectedIds.has(item.itemId);
              return (
                <div
                  key={item.itemId}
                  className={`space-y-2 rounded-xl border p-3 text-xs ${checked ? 'border-indigo-400 bg-indigo-50/40' : 'border-slate-200 bg-white'}`}
                  data-testid={`import-audit-card-${item.itemId}`}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-start gap-2">
                      {canApprove && item.canBatchCorrect && (
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleSelect(item.itemId)}
                          className="mt-1 shrink-0"
                        />
                      )}
                      <div className="min-w-0">
                        <div className="break-words font-bold text-slate-900">{item.itemName}</div>
                        <div className="font-mono text-[11px] text-slate-500" dir="ltr">{item.itemCode}</div>
                      </div>
                    </div>
                    <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-bold ${st.cls}`}>{st.label}</span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className={`rounded-full border px-2 py-0.5 text-[10px] font-bold ${stageBadge.cls}`}>{stageBadge.text}</span>
                    <span><b>{item.colorCount}</b> لون</span>
                    <span><b>{item.rollCount}</b> توب</span>
                    <span>{fmt(item.meters)} م</span>
                    <span>{fmt(item.kg)} كغ</span>
                    {item.sharedColorCount > 0 && (
                      <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-900">مشترك: {item.sharedColorCount}</span>
                    )}
                    {item.hasMissingColorData && (
                      <span className="rounded border border-rose-200 bg-rose-50 px-1.5 py-0.5 text-[10px] font-bold text-rose-800">
                        بيانات ناقصة ({item.missingColorDataCount})
                      </span>
                    )}
                    {item.linkedCartelas.map((c) => (
                      <span key={c.id} className="rounded bg-purple-50 px-1.5 py-0.5 font-mono text-[10px] font-bold text-purple-800" dir="ltr">
                        #{c.serialNo}
                      </span>
                    ))}
                  </div>

                  {item.canBatchCorrect && (
                    <div className="inline-block rounded border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                      مؤهل للتصحيح الجماعي
                    </div>
                  )}
                  {!item.canBatchCorrect && item.batchExcludeReason && (
                    <div
                      className={`break-words rounded border px-2 py-1 text-[10px] leading-relaxed ${
                        item.batchExcludeKind === 'MANUAL_CORRECTED'
                          ? 'border-violet-200 bg-violet-50 font-medium text-violet-900'
                          : item.batchExcludeKind === 'MISSING_DATA'
                            ? 'border-rose-200 bg-rose-50 text-rose-900'
                            : item.batchExcludeKind === 'UNTRUSTED_SOURCE'
                              ? 'border-amber-200 bg-amber-50 text-amber-900'
                              : 'border-orange-200 bg-orange-50 text-orange-900'
                      }`}
                    >
                      مستبعد من الجماعي: {item.batchExcludeReason}
                    </div>
                  )}

                  {item.conflictTypes.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      <span className="rounded bg-red-100 px-1.5 py-0.5 text-[10px] font-bold text-red-800">{item.conflictCount} تعارض</span>
                      {item.conflictTypes.map((ct) => (
                        <span key={ct} className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] text-slate-700">
                          {CONFLICT_TYPE_LABEL[ct]}
                        </span>
                      ))}
                    </div>
                  )}

                  {item.approvedDecision && (
                    <div className="rounded bg-emerald-50 px-2 py-1 text-[10px] text-emerald-900">
                      معتمد في {fmtDateTime(new Date(item.approvedDecision.decidedAt))}: {item.approvedDecision.reason}
                    </div>
                  )}

                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => void toggleItemDetails(item.itemId)}
                      className="flex flex-1 items-center justify-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100"
                    >
                      {expandedItemId === item.itemId ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
                      <span>تفاصيل</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveItemId(item.itemId)}
                      className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-700"
                    >
                      <Layers className="h-3.5 w-3.5" />
                      <span>مراجعة وتصحيح</span>
                    </button>
                  </div>
                  {expandedItemId === item.itemId && renderItemDetailsPanel(item.itemId)}
                </div>
              );
            })}
          </div>
        </>
      )}

      {/* Preserved Legacy Plan Correction */}
      <details className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs">
        <summary className="cursor-pointer font-bold text-slate-700">
          أدوات تصحيح الاستيراد السابقة (مطابقة الأتواب المباشرة عالية الثقة)
        </summary>
        <div className="mt-2.5 space-y-2.5">
          <p className="text-slate-600">
            يُحسب من تدقيق الاستيراد للأتواب غير المعتمدة مسبقاً فقط (تُتجاهل الأتواب التي اعتُمد قرار تصحيحها هنا تلقائياً لمنع إعادة فتح التعارضات).
          </p>
          <button
            type="button"
            disabled={legacyBusy}
            onClick={() => void (async () => {
              setLegacyBusy(true);
              try {
                setLegacyPlan(await taxonomyApi.plan());
                setLegacyExcluded(new Set());
              } catch (e) {
                onMsg({ ok: false, text: e instanceof Error ? e.message : 'فشل حساب الخطة' });
              } finally {
                setLegacyBusy(false);
              }
            })()}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 font-bold text-slate-700 hover:bg-slate-100 disabled:opacity-50"
          >
            {legacyBusy ? 'جارٍ الحساب…' : 'حساب الخطة السابقة'}
          </button>
          {legacyPlan && (
            <div className="space-y-2">
              <div>مؤهل للتصحيح: <b>{legacyPlan.eligibleRolls}</b> توب في {legacyPlan.groups.length} مجموعة — مستبعد: <b>{legacyPlan.excluded.length}</b></div>
              <div className="max-h-60 overflow-auto rounded border bg-white">
                {legacyPlan.groups.map((g) => (
                  <label key={g.key} className="flex flex-wrap gap-2 border-b px-2 py-1">
                    <input
                      type="checkbox"
                      checked={!g.rollIds.every((id) => legacyExcluded.has(id))}
                      onChange={(e) => {
                        const n = new Set(legacyExcluded);
                        g.rollIds.forEach((id) => (e.target.checked ? n.delete(id) : n.add(id)));
                        setLegacyExcluded(n);
                      }}
                    />
                    <span className="flex-1">{g.itemName} / {g.itemCode} — {g.colorName} / {g.colorCode}</span>
                    <span className="text-slate-500">من: {g.fromItems.join('، ')}</span>
                    <span>{g.rollIds.length} توب — {fmt(g.meters)} م</span>
                  </label>
                ))}
              </div>
              <input
                className="w-full rounded border bg-white px-2.5 py-1.5"
                value={legacyReason}
                onChange={(e) => setLegacyReason(e.target.value)}
                placeholder="سبب التصحيح (إلزامي)"
              />
              <button
                type="button"
                disabled={legacyBusy || !canApprove || legacyReason.trim().length < 3}
                onClick={() => void (async () => {
                  setLegacyBusy(true);
                  try {
                    const r = await taxonomyApi.applyCorrection(legacyReason.trim(), [...legacyExcluded]);
                    onMsg({ ok: true, text: `نُفّذت ${r.operations.length} عملية؛ تخطّي ${r.skipped.length}` });
                    setLegacyPlan(await taxonomyApi.plan());
                    onChanged();
                    await loadScan();
                  } catch (e) {
                    onMsg({ ok: false, text: e instanceof Error ? e.message : 'فشل تطبيق الخطة' });
                  } finally {
                    setLegacyBusy(false);
                  }
                })()}
                className="rounded-lg bg-emerald-600 px-3 py-1.5 font-bold text-white hover:bg-emerald-700 disabled:opacity-40"
              >
                اعتماد وتنفيذ المحدَّد
              </button>
              <details>
                <summary className="cursor-pointer text-slate-600">المستبعدة ({legacyPlan.excluded.length})</summary>
                <div className="mt-1 max-h-40 overflow-auto rounded border bg-white p-2">
                  {legacyPlan.excluded.slice(0, 500).map((ex, i) => (
                    <div key={i} className="border-b py-0.5">{ex.barcode} — {ex.reason}</div>
                  ))}
                </div>
              </details>
            </div>
          )}
        </div>
      </details>

      {/* Reused N-0231 Bulk Color Correction Modal */}
      {activeItemId && (
        <CartelaBulkColorModal
          itemId={activeItemId}
          onClose={() => setActiveItemId(null)}
          onApplied={async () => {
            onChanged();
            await loadScan();
          }}
        />
      )}

      {/* Batch Multi-Item Preview & Apply Modal */}
      {batchModalOpen && (
        <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-slate-900/50 p-3" dir="rtl" data-testid="import-audit-batch-modal">
          <div className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b bg-slate-50 px-4 py-3">
              <div className="flex items-center gap-2 font-bold text-slate-900">
                <Eye className="h-4 w-4 text-indigo-600" />
                <span>معاينة التصحيح الجماعي لعدة خامات</span>
              </div>
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => setBatchModalOpen(false)}
                className="rounded-lg p-1 text-slate-500 hover:bg-slate-200 disabled:opacity-40"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex-1 space-y-3 overflow-y-auto p-4 text-xs">
              {batchBusy && !batchPreview ? (
                <div className="flex items-center justify-center gap-2 py-8 text-slate-500">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>
                    {batchProgress && batchProgress.totalChunks > 1
                      ? `جارٍ حساب المعاينة الآمنة (الدفعة ${Math.min(batchProgress.completedChunks + 1, batchProgress.totalChunks)} من ${batchProgress.totalChunks} — ${batchProgress.processedItems} / ${batchProgress.totalItems} خامة، ${IMPORT_AUDIT_UI_CHUNK_SIZE} لكل دفعة)…`
                      : 'جارٍ حساب المعاينة الآمنة لكل خامة…'}
                  </span>
                </div>
              ) : batchPreview ? (
                <>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-2">مؤهلة: <b>{batchPreview.eligibleCount}</b></div>
                    <div className="rounded-lg border border-amber-200 bg-amber-50 p-2">مستبعدة: <b>{batchPreview.excludedCount}</b>{(batchPreview.missingDataCount ?? 0) > 0 ? <span className="text-rose-800"> (ناقصة: {batchPreview.missingDataCount})</span> : null}</div>
                    <div className="rounded-lg border border-slate-200 bg-slate-50 p-2">الأتواب المتأثرة: <b>{batchPreview.totalRolls}</b></div>
                    <div className="rounded-lg border border-indigo-200 bg-indigo-50 p-2">عزل ألوان مشتركة: <b>{batchPreview.totalSharedIsolations}</b></div>
                  </div>

                  {batchPreview.eligibleCount > IMPORT_AUDIT_UI_CHUNK_SIZE && (
                    <div className="rounded-lg border border-indigo-200 bg-indigo-50/70 px-3 py-2 text-[11px] text-indigo-900">
                      سيتم تنفيذ الاعتماد تلقائياً على{' '}
                      <b>{Math.ceil(batchPreview.eligibleCount / IMPORT_AUDIT_UI_CHUNK_SIZE)}</b> دفعات متتالية (بحجم{' '}
                      <b>{IMPORT_AUDIT_UI_CHUNK_SIZE}</b> خامة لكل دفعة) ضمن الفرع النشط بالجلسة مع الحفاظ الكامل على استبعاد الحالات غير المؤهلة.
                    </div>
                  )}

                  <div className="max-h-72 overflow-auto rounded-lg border border-slate-200">
                    {batchPreview.items.map((bi) => (
                      <div
                        key={bi.itemId}
                        className={`flex flex-wrap items-center justify-between gap-2 border-b p-2.5 ${bi.eligible ? 'bg-white' : 'bg-amber-50/60'}`}
                      >
                        <div>
                          <div className="font-bold text-slate-900">
                            {bi.itemName} <span className="font-mono text-slate-500" dir="ltr">{bi.itemCode}</span>
                          </div>
                          {bi.eligible ? (
                            <div className="text-[11px] text-emerald-800">
                              جاهز: {bi.changedRolls} توب · {fmt(bi.meters)} م · عزل مشترك: {bi.sharedIsolations} · شجرة: {bi.treeChanges} · كارتيلة: {bi.cartelaChanges}
                            </div>
                          ) : (
                            <div className="text-[11px] text-amber-900">
                              مستبعدة: {bi.skipReason || [...bi.blockers, ...bi.conflicts].join(' · ')}
                            </div>
                          )}
                        </div>
                        <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${bi.eligible ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-100 text-amber-900'}`}>
                          {bi.eligible ? 'سيُنفّذ' : 'مستبعد'}
                        </span>
                      </div>
                    ))}
                  </div>

                  <input
                    value={batchReason}
                    onChange={(e) => setBatchReason(e.target.value)}
                    placeholder="سبب التصحيح الجماعي (مطلوب — 3 أحرف على الأقل)"
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs"
                    data-testid="import-audit-batch-reason"
                  />
                </>
              ) : null}
            </div>

            <div className="flex items-center justify-end gap-2 border-t bg-slate-50 px-4 py-3">
              <button
                type="button"
                disabled={batchBusy}
                onClick={() => setBatchModalOpen(false)}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-100 disabled:opacity-40"
              >
                إلغاء
              </button>
              <button
                type="button"
                disabled={batchBusy || !batchPreview || batchPreview.eligibleCount === 0 || batchReason.trim().length < 3}
                onClick={() => void confirmBatchApply()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-40"
                data-testid="import-audit-batch-confirm"
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                <span>
                  {batchBusy
                    ? batchProgress?.phase === 'apply' && batchProgress.totalChunks > 1
                      ? `جارٍ التنفيذ (الدفعة ${Math.min(batchProgress.completedChunks + 1, batchProgress.totalChunks)}/${batchProgress.totalChunks} — ${batchProgress.processedItems}/${batchProgress.totalItems})…`
                      : 'جارٍ التنفيذ…'
                    : `اعتماد وتنفيذ (${batchPreview?.eligibleCount ?? 0} خامة)`}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
