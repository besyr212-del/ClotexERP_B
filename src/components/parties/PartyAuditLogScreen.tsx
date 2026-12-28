import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { auditActivityLabel, auditAmountChange, auditFullDescription, auditShortNote, auditStatusLabel } from '../../lib/parties/auditLabels';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  Activity,
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  ExternalLink,
  Eye,
  FileEdit,
  FileText,
  Filter,
  LayoutGrid,
  Loader2,
  Lock,
  Printer,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Table2,
  Tag,
  Trash2,
  UserPlus,
  Users,
  Wallet,
  X,
} from 'lucide-react';
import { DateInput } from '../common/DateInput';
import { ExportExcelButton } from '../common/ExportExcelButton';
import { A4PreviewModal } from '../printing/A4PreviewModal';
import { useToast } from '../NonBlockingToast';
import { PartyAuditDetailModal } from './PartyAuditDetailModal';
import { PartyScreenHeader } from './PartyScreenHeader';
import { PartyKpiCard, type KpiTone } from './PartyKpiCard';
import { ActiveFilterBar, type ActiveFilterChip } from './ActiveFilterBar';
import { SearchableFilterSelect, type SearchableFilterOption } from './SearchableFilterSelect';
import { RowActionsMenu, type RowActionItem } from './RowActionsMenu';
import { ColumnCustomizerPopover, type CustomizableColumnDef } from './ColumnCustomizerPopover';
import { fetchMe, type AuthUser } from '../../lib/api/authApi';
import { ApiRequestError } from '../../lib/api/client';
import {
  exportPartyAuditLogsApi,
  listPartyAuditLogsApi,
  type PartyAuditCategoryGroup,
  type PartyAuditFilterOptions,
  type PartyAuditKpiKey,
  type PartyAuditLogRow,
  type PartyAuditPermissions,
  type PartyAuditQueryFilters,
  type PartyAuditSide,
  type PartyAuditSortBy,
  type PartyAuditSummary,
} from '../../lib/api/partyLogsApi';
import { fmtDateTime } from '../../lib/dateFormat';
import { exportRowsToExcel } from '../../lib/excelExport';
import { useLiveRefresh } from '../../lib/liveSync';
import { canAccessRoute } from '../../lib/permissionNav';
import { canSeeFinanceUser } from '../../lib/priceAccess';
import { exportPrintHtmlToPdf, resolveDocumentPdfOptions } from '../../lib/printing/documentPrint';
import { renderPartyAuditLogA4 } from '../../lib/printing/renderPartyAuditLogA4';
import { useUserUiPref } from '../../lib/useUserUiPref';
import { todayYmd } from '../../lib/businessDate';

const EMPTY_SUMMARY: PartyAuditSummary = {
  total: 0,
  accountsCreated: 0,
  financialOps: 0,
  priceEdits: 0,
  modifications: 0,
  returns: 0,
  cancellations: 0,
  deletionsAndDisabled: 0,
  currencyTotals: [],
};

const EMPTY_OPTIONS: PartyAuditFilterOptions = {
  parties: [],
  salesReps: [],
  actors: [],
  activityTypes: [],
  statuses: [],
  currencies: [],
  canSeeCost: false,
};

function statusBadgeClass(status: string): string {
  switch (status) {
    case 'CONFIRMED':
    case 'ACTIVE':
      return 'bg-emerald-50 text-emerald-700 ring-emerald-200';
    case 'DRAFT':
    case 'PENDING':
      return 'bg-amber-50 text-amber-700 ring-amber-200';
    case 'VOIDED':
    case 'CANCELLED':
    case 'INACTIVE':
      return 'bg-orange-50 text-orange-700 ring-orange-200';
    case 'DELETED':
      return 'bg-rose-50 text-rose-700 ring-rose-200';
    default:
      return 'bg-slate-100 text-slate-700 ring-slate-200';
  }
}

function moneyText(n: number | null): string {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  return (Math.round(Number(n) * 100) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** وصف مختصر: أثر العملية على القيمة ثم ملاحظتها. الوصف الكامل بالتلميح وبنافذة التفاصيل. */
const AuditNote = ({ row }: { row: PartyAuditLogRow }) => {
  const { t } = useTranslation('partiesLog');
  const change = auditAmountChange(row);
  const note = [auditShortNote(row), row.reason && `${t('modal.reason')}: ${row.reason}`].filter(Boolean).join(' · ');
  return (
    <div className="text-xs leading-relaxed text-slate-700" title={auditFullDescription(row)} data-testid="audit-note">
      {change && (
        <div className="whitespace-nowrap font-bold" dir="ltr">
          {moneyText(change.before)} → {moneyText(change.after)}{' '}
          <span className={change.delta > 0 ? 'text-emerald-700' : 'text-rose-700'}>({change.delta > 0 ? '+' : ''}{moneyText(change.delta)})</span>
        </div>
      )}
      {note ? <div className="line-clamp-2 break-words">{note}</div> : !change && <span className="text-slate-400">—</span>}
    </div>
  );
};

function renderAuditAmountBadge(
  r: PartyAuditLogRow,
  canSeeCost: boolean,
  t: (k: string) => string,
): React.ReactNode {
  if (!canSeeCost || r.financialRedacted || r.amountKind === 'REDACTED') {
    return (
      <span className="inline-flex rounded-md bg-amber-50 px-2 py-0.5 text-[10px] font-bold text-amber-800 ring-1 ring-amber-200">
        {t('amountState.redacted')}
      </span>
    );
  }
  if (r.amountKind === 'PENDING_PRICING') {
    return (
      <span
        data-testid="audit-amount-pending"
        className="inline-flex rounded-md border border-[#4C3890]/25 bg-[#f6f3fc] px-2 py-0.5 text-[10px] font-bold text-[#4C3890]"
      >
        {t('amountState.pendingPricing')}
      </span>
    );
  }
  if (r.amountKind === 'NON_FINANCIAL') {
    return (
      <span className="inline-flex rounded-md bg-slate-100 px-2 py-0.5 text-[10px] font-bold text-slate-600">
        {t('amountState.nonFinancial')}
      </span>
    );
  }
  if (r.amountKind === 'UNSPECIFIED' || r.amount === null) {
    return (
      <span className="inline-flex rounded-md bg-slate-100 px-2 py-0.5 text-[10px] font-medium text-slate-500">
        {t('amountState.unspecified')}
      </span>
    );
  }
  return (
    <span className="font-mono text-xs font-black text-slate-900 tabular-nums" dir="ltr">
      {moneyText(r.amount)}
    </span>
  );
}

interface PartyAuditLogScreenProps {
  side: PartyAuditSide;
}

export const PartyAuditLogScreen: React.FC<PartyAuditLogScreenProps> = ({ side }) => {
  const { t } = useTranslation('partiesLog');
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { showToast } = useToast();
  const toast = useMemo(
    () => ({
      success: (message: string) => showToast({ type: 'success', message }),
      error: (message: string) => showToast({ type: 'error', message }),
    }),
    [showToast],
  );

  const initialPartyId = searchParams.get('partyId') || '';
  const initialSearch = searchParams.get('search') || '';

  const [me, setMe] = useState<AuthUser | null>(null);
  const [rows, setRows] = useState<PartyAuditLogRow[]>([]);
  const [total, setTotal] = useState(0);
  const [summary, setSummary] = useState<PartyAuditSummary>(EMPTY_SUMMARY);
  const [options, setOptions] = useState<PartyAuditFilterOptions>(EMPTY_OPTIONS);
  const partyCacheRef = useRef<Map<string, SearchableFilterOption>>(new Map());
  const repCacheRef = useRef<Map<string, SearchableFilterOption>>(new Map());
  const actorCacheRef = useRef<Map<string, SearchableFilterOption>>(new Map());
  const [canSeeCost, setCanSeeCost] = useState(false);
  const [perms, setPerms] = useState<PartyAuditPermissions>({
    view: true,
    costView: false,
    print: false,
    export: false,
  });

  const [searchInput, setSearchInput] = useState(initialSearch);
  const [debouncedSearch, setDebouncedSearch] = useState(initialSearch);
  const [period, setPeriod] = useState<'all' | 'today' | 'week' | 'month' | 'custom'>('all');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [partyId, setPartyId] = useState(initialPartyId);
  const [salesRepId, setSalesRepId] = useState('');
  const [actorUserId, setActorUserId] = useState('');
  const [categoryGroup, setCategoryGroup] = useState<'' | PartyAuditCategoryGroup>('');
  const [activityType, setActivityType] = useState('');
  const [status, setStatus] = useState('');
  const [currencyCode, setCurrencyCode] = useState('');
  const [amountMin, setAmountMin] = useState('');
  const [amountMax, setAmountMax] = useState('');
  const [kpiFilter, setKpiFilter] = useState<PartyAuditKpiKey>('all');
  const [sortBy, setSortBy] = useState<PartyAuditSortBy>('eventAtDesc');
  const [page, setPage] = useState(1);
  const [pageSize] = useState(50);

  // تفضيلات الفلاتر المتقدمة (مغلقة افتراضياً)، الأعمدة الظاهرة، ونمط البطاقات/الجدول
  const [showAdvanced, setShowAdvanced] = useUserUiPref<boolean>(me?.id, `auditAdvOpen:${side}`, false);
  const [savedColKeys, setSavedColKeys] = useUserUiPref<string[] | null>(me?.id, `auditCols:${side}`, null);
  const [viewMode, setViewMode] = useUserUiPref<'auto' | 'cards' | 'table'>(me?.id, `auditView:${side}`, 'auto');
  const [isMobileViewport, setIsMobileViewport] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 768 : false,
  );
  useEffect(() => {
    const onResize = () => setIsMobileViewport(window.innerWidth < 768);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const effectiveView = viewMode === 'auto' ? (isMobileViewport ? 'cards' : 'table') : viewMode;

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [detailRow, setDetailRow] = useState<PartyAuditLogRow | null>(null);
  const [printOpen, setPrintOpen] = useState(false);
  const [printHtml, setPrintHtml] = useState('');
  const [printBusy, setPrintBusy] = useState(false);
  const [pdfBusy, setPdfBusy] = useState(false);

  useEffect(() => {
    void fetchMe().then(setMe).catch(() => setMe(null));
  }, []);

  useEffect(() => {
    const paramParty = searchParams.get('partyId') || '';
    if (paramParty !== partyId) {
      setPartyId(paramParty);
      setPage(1);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  useEffect(() => {
    const id = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setPage(1);
    }, 250);
    return () => window.clearTimeout(id);
  }, [searchInput]);

  const activeFilters: PartyAuditQueryFilters = useMemo(
    () => ({
      search: debouncedSearch || undefined,
      period: period === 'custom' || period === 'all' ? undefined : period,
      dateFrom: dateFrom || undefined,
      dateTo: dateTo || undefined,
      partyId: partyId || undefined,
      salesRepId: side === 'customers' && salesRepId ? salesRepId : undefined,
      actorUserId: actorUserId || undefined,
      categoryGroup: categoryGroup || undefined,
      activityType: activityType || undefined,
      status: status || undefined,
      currencyCode: canSeeCost && currencyCode ? currencyCode : undefined,
      amountMin: canSeeCost && amountMin !== '' ? amountMin : undefined,
      amountMax: canSeeCost && amountMax !== '' ? amountMax : undefined,
      kpiFilter,
      sortBy: !canSeeCost && (sortBy === 'amountDesc' || sortBy === 'amountAsc') ? 'eventAtDesc' : sortBy,
      page,
      pageSize,
    }),
    [
      debouncedSearch,
      period,
      dateFrom,
      dateTo,
      partyId,
      side,
      salesRepId,
      actorUserId,
      categoryGroup,
      activityType,
      status,
      canSeeCost,
      currencyCode,
      amountMin,
      amountMax,
      kpiFilter,
      sortBy,
      page,
      pageSize,
    ],
  );

  const loadList = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listPartyAuditLogsApi(side, { ...activeFilters, includeFilters: true });
      setRows(res.rows ?? []);
      setTotal(res.total ?? 0);
      setSummary(res.summary ?? EMPTY_SUMMARY);
      const costAllowed = Boolean(res.canSeeCost);
      setCanSeeCost(costAllowed);
      if (res.permissions) setPerms(res.permissions);
      if (res.filters) {
        setOptions({ ...res.filters, canSeeCost: costAllowed });
        for (const p of res.filters.parties) {
          partyCacheRef.current.set(p.id, {
            value: p.id,
            label: p.name,
            sublabel: p.code || null,
            keywords: [p.code],
          });
        }
        for (const rep of res.filters.salesReps) {
          repCacheRef.current.set(rep.id, { value: rep.id, label: rep.name });
        }
        for (const ac of res.filters.actors) {
          actorCacheRef.current.set(ac.id, { value: ac.id, label: ac.name });
        }
      }
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.message : t('errors.load'));
    } finally {
      setLoading(false);
    }
  }, [side, activeFilters]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  const refreshAll = useCallback(() => {
    void loadList();
  }, [loadList]);

  useLiveRefresh(
    ['customers', 'suppliers', 'sales', 'purchases', 'vouchers', 'checks', 'opening_balances', 'accounting'],
    refreshAll,
  );

  const partySelectOptions = useMemo(() => {
    const map = new Map(partyCacheRef.current);
    for (const p of options.parties) {
      map.set(p.id, { value: p.id, label: p.name, sublabel: p.code || null, keywords: [p.code] });
    }
    return [...map.values()];
  }, [options.parties]);

  const repSelectOptions = useMemo(() => {
    const map = new Map(repCacheRef.current);
    for (const rep of options.salesReps) {
      map.set(rep.id, { value: rep.id, label: rep.name });
    }
    return [...map.values()];
  }, [options.salesReps]);

  const actorSelectOptions = useMemo(() => {
    const map = new Map(actorCacheRef.current);
    for (const ac of options.actors) {
      map.set(ac.id, { value: ac.id, label: ac.name });
    }
    return [...map.values()];
  }, [options.actors]);

  const clearAllFilters = () => {
    setSearchInput('');
    setDebouncedSearch('');
    setPeriod('all');
    setDateFrom('');
    setDateTo('');
    setPartyId('');
    setSalesRepId('');
    setActorUserId('');
    setCategoryGroup('');
    setActivityType('');
    setStatus('');
    setCurrencyCode('');
    setAmountMin('');
    setAmountMax('');
    setKpiFilter('all');
    setSortBy('eventAtDesc');
    setPage(1);
    if (searchParams.has('partyId') || searchParams.has('search')) {
      setSearchParams({});
    }
  };

  const activeChips = useMemo<ActiveFilterChip[]>(() => {
    const chips: ActiveFilterChip[] = [];
    if (debouncedSearch) {
      chips.push({
        key: 'search',
        label: t('chips.search'),
        value: debouncedSearch,
        onClear: () => {
          setSearchInput('');
          setDebouncedSearch('');
          setPage(1);
        },
      });
    }
    if (period !== 'all' && period !== 'custom') {
      chips.push({
        key: 'period',
        label: t('chips.period'),
        value: t(`filters.${period}`),
        onClear: () => {
          setPeriod('all');
          setPage(1);
        },
      });
    }
    if (dateFrom || dateTo) {
      chips.push({
        key: 'date',
        label: t('chips.date'),
        value: `${dateFrom || '...'} → ${dateTo || '...'}`,
        onClear: () => {
          setDateFrom('');
          setDateTo('');
          if (period === 'custom') setPeriod('all');
          setPage(1);
        },
      });
    }
    if (partyId) {
      const p = partySelectOptions.find((x) => x.value === partyId);
      chips.push({
        key: 'partyId',
        label: side === 'customers' ? t('filters.partyCustomer') : t('filters.partySupplier'),
        value: p?.label ?? partyId,
        onClear: () => {
          setPartyId('');
          setPage(1);
          if (searchParams.has('partyId')) {
            const next = new URLSearchParams(searchParams);
            next.delete('partyId');
            setSearchParams(next);
          }
        },
      });
    }
    if (side === 'customers' && salesRepId) {
      const rep = repSelectOptions.find((x) => x.value === salesRepId);
      chips.push({
        key: 'salesRepId',
        label: t('filters.salesRep'),
        value: rep?.label ?? salesRepId,
        onClear: () => {
          setSalesRepId('');
          setPage(1);
        },
      });
    }
    if (actorUserId) {
      const ac = actorSelectOptions.find((x) => x.value === actorUserId);
      chips.push({
        key: 'actorUserId',
        label: t('filters.actor'),
        value: ac?.label ?? actorUserId,
        onClear: () => {
          setActorUserId('');
          setPage(1);
        },
      });
    }
    if (categoryGroup) {
      chips.push({
        key: 'categoryGroup',
        label: t('filters.categoryGroup'),
        value: t(categoryGroup === 'FINANCIAL' ? 'categoryFinancial' : 'categoryAdmin'),
        onClear: () => {
          setCategoryGroup('');
          setPage(1);
        },
      });
    }
    if (activityType) {
      const tp = options.activityTypes.find((x) => x.code === activityType);
      chips.push({
        key: 'activityType',
        label: t('filters.activityType'),
        value: tp ? auditActivityLabel(tp.code, tp.labelAr) : activityType,
        onClear: () => {
          setActivityType('');
          setPage(1);
        },
      });
    }
    if (status) {
      const st = options.statuses.find((x) => x.code === status);
      chips.push({
        key: 'status',
        label: t('filters.status'),
        value: st ? auditStatusLabel(st.code, st.labelAr) : status,
        onClear: () => {
          setStatus('');
          setPage(1);
        },
      });
    }
    if (canSeeCost && currencyCode) {
      chips.push({
        key: 'currencyCode',
        label: t('filters.activeChipCurrency'),
        value: currencyCode,
        onClear: () => {
          setCurrencyCode('');
          setPage(1);
        },
      });
    }
    if (canSeeCost && (amountMin || amountMax)) {
      chips.push({
        key: 'amountRange',
        label: t('table.amount'),
        value: `${amountMin || '0'} - ${amountMax || '∞'}`,
        onClear: () => {
          setAmountMin('');
          setAmountMax('');
          setPage(1);
        },
      });
    }
    if (kpiFilter !== 'all') {
      chips.push({
        key: 'kpiFilter',
        label: t('filters.activeChipKpi'),
        value: t(`kpi.${kpiFilter}`),
        onClear: () => {
          setKpiFilter('all');
          setPage(1);
        },
      });
    }
    return chips;
  }, [
    debouncedSearch,
    period,
    dateFrom,
    dateTo,
    partyId,
    partySelectOptions,
    side,
    salesRepId,
    repSelectOptions,
    actorUserId,
    actorSelectOptions,
    categoryGroup,
    activityType,
    status,
    options,
    canSeeCost,
    currencyCode,
    amountMin,
    amountMax,
    kpiFilter,
    t,
    searchParams,
    setSearchParams,
  ]);

  const activeFilterLabels = useMemo(
    () => activeChips.map((c) => `${c.label}: ${c.value}`),
    [activeChips],
  );

  const advancedActiveCount = [
    Boolean(dateFrom || dateTo),
    Boolean(actorUserId),
    Boolean(categoryGroup),
    Boolean(activityType),
    Boolean(status),
    Boolean(canSeeCost && currencyCode),
    Boolean(canSeeCost && (amountMin || amountMax)),
    sortBy !== 'eventAtDesc',
  ].filter(Boolean).length;

  const allAuditCols = useMemo<CustomizableColumnDef[]>(
    () => [
      { key: 'eventAt', label: t('table.dateTime'), locked: true },
      { key: 'partyName', label: t('table.party'), locked: true },
      { key: 'partyCode', label: t('table.code') },
      { key: 'activity', label: t('table.type') },
      { key: 'referenceNo', label: t('table.reference') },
      ...(canSeeCost
        ? [
            { key: 'amount', label: t('table.amount') },
            { key: 'currencyCode', label: t('table.currency') },
          ]
        : []),
      { key: 'actor', label: t('table.actor') },
      { key: 'status', label: t('table.status') },
      { key: 'description', label: t('table.description') },
    ],
    [canSeeCost, t],
  );

  const visibleCols = useMemo(() => {
    const allowed = new Set(allAuditCols.map((c) => c.key));
    if (!savedColKeys || savedColKeys.length === 0) return allAuditCols.map((c) => c.key);
    const merged = new Set(savedColKeys.filter((k) => allowed.has(k)));
    for (const c of allAuditCols) {
      if (c.locked) merged.add(c.key);
    }
    return allAuditCols.map((c) => c.key).filter((k) => merged.has(k));
  }, [allAuditCols, savedColKeys]);

  const hasCol = (k: string) => visibleCols.includes(k);

  const handleOpenPrintA4 = async () => {
    setPrintBusy(true);
    try {
      const res = await exportPartyAuditLogsApi(side, activeFilters, 'print');
      const html = renderPartyAuditLogA4({
        side,
        companyName: me?.companyName || 'CLOTEX',
        rows: res.rows,
        summary: res.summary,
        canSeeCost: res.canSeeCost,
        filterLabels: activeFilterLabels,
        printedBy: me?.fullName || me?.username || null,
      });
      setPrintHtml(html);
      setPrintOpen(true);
    } catch (e) {
      toast.error(e instanceof ApiRequestError ? e.message : t('errors.print'));
    } finally {
      setPrintBusy(false);
    }
  };

  const handleDownloadPdf = async () => {
    setPdfBusy(true);
    try {
      const res = await exportPartyAuditLogsApi(side, activeFilters, 'pdf');
      const html = renderPartyAuditLogA4({
        side,
        companyName: me?.companyName || 'CLOTEX',
        rows: res.rows,
        summary: res.summary,
        canSeeCost: res.canSeeCost,
        filterLabels: activeFilterLabels,
        printedBy: me?.fullName || me?.username || null,
      });
      const prefix = side === 'customers' ? 'customers-audit-log' : 'suppliers-audit-log';
      await exportPrintHtmlToPdf(html, prefix, resolveDocumentPdfOptions(html, { orientation: 'landscape', pageSize: 'A4' }));
      toast.success(t('pdfDone'));
    } catch (e) {
      toast.error(e instanceof ApiRequestError ? e.message : t('errors.pdf'));
    } finally {
      setPdfBusy(false);
    }
  };

  const handleExportExcel = async () => {
    const res = await exportPartyAuditLogsApi(side, activeFilters, 'excel');
    const partyHeader = side === 'customers' ? t('filters.partyCustomer') : t('filters.partySupplier');
    const headers = [
      t('table.dateTime'),
      partyHeader,
      t('table.code'),
      ...(side === 'customers' ? [t('filters.salesRep')] : []),
      t('table.type'),
      t('modal.category'),
      t('table.reference'),
      ...(res.canSeeCost ? [t('table.amount'), t('table.currency'), t('modal.financialDelta')] : []),
      t('table.actor'),
      t('modal.approver'),
      t('table.status'),
      t('table.description'),
      t('modal.reason'),
    ];
    const sheetRows: Array<Array<string | number | null>> = [headers];
    for (const r of res.rows) {
      const safeReason = res.canSeeCost ? (r.reason || '') : (r.financialRedacted ? '' : (r.reason || ''));
      const amountCell: string | number | null =
        r.amountKind === 'PENDING_PRICING'
          ? t('amountState.pendingPricing')
          : r.amountKind === 'NON_FINANCIAL'
            ? t('amountState.nonFinancial')
            : r.amountKind === 'UNSPECIFIED'
              ? t('amountState.unspecified')
              : r.amount;
      sheetRows.push([
        fmtDateTime(r.eventAt),
        r.partyDeleted ? `${r.partyName} (${t('table.deletedTag')})` : r.partyName,
        r.partyCode || '',
        ...(side === 'customers' ? [r.salesRepName || ''] : []),
        auditActivityLabel(r.activityType, r.activityLabelAr),
        t(r.categoryGroup === 'FINANCIAL' ? 'categoryFinancial' : 'categoryAdmin'),
        r.referenceNo || '',
        ...(res.canSeeCost ? [amountCell, r.currencyCode || '', r.financialDelta] : []),
        r.actorName || t('table.systemActor'),
        r.approverName || '',
        auditStatusLabel(r.status, r.statusLabelAr),
        r.description,
        safeReason,
      ]);
    }
    const prefix = side === 'customers' ? 'customers-audit-log' : 'suppliers-audit-log';
    exportRowsToExcel(sheetRows, `${prefix}-${todayYmd()}.xlsx`, 'AuditLog');
    toast.success(t('excelDone', { count: res.rows.length }));
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const statementRoute = side === 'customers' ? '/customers/statement' : '/suppliers/statement';
  const showStatementLink =
    canAccessRoute(me, statementRoute) &&
    canSeeFinanceUser(me, side);
  const statementHref = partyId
    ? `${statementRoute}?${side === 'customers' ? 'customerId' : 'supplierId'}=${encodeURIComponent(partyId)}`
    : statementRoute;

  const kpiCards: Array<{
    key: PartyAuditKpiKey;
    label: string;
    value: number;
    tone: KpiTone;
    icon: React.ReactNode;
  }> = [
    { key: 'all', label: t('kpi.all'), value: summary.total, tone: 'purple', icon: <Activity className="h-3.5 w-3.5" /> },
    { key: 'accountsCreated', label: t('kpi.accountsCreated'), value: summary.accountsCreated, tone: 'credit', icon: <UserPlus className="h-3.5 w-3.5" /> },
    { key: 'financialOps', label: t('kpi.financialOps'), value: summary.financialOps, tone: 'net', icon: <Wallet className="h-3.5 w-3.5" /> },
    { key: 'priceEdits', label: t('kpi.priceEdits'), value: summary.priceEdits, tone: 'pending', icon: <Tag className="h-3.5 w-3.5" /> },
    { key: 'modifications', label: t('kpi.modifications'), value: summary.modifications, tone: 'neutral', icon: <FileEdit className="h-3.5 w-3.5" /> },
    { key: 'returns', label: t('kpi.returns'), value: summary.returns, tone: 'pending', icon: <RotateCcw className="h-3.5 w-3.5" /> },
    { key: 'cancellations', label: t('kpi.cancellations'), value: summary.cancellations, tone: 'danger', icon: <Ban className="h-3.5 w-3.5" /> },
    { key: 'deletionsAndDisabled', label: t('kpi.deletionsAndDisabled'), value: summary.deletionsAndDisabled, tone: 'danger', icon: <Trash2 className="h-3.5 w-3.5" /> },
  ];

  const buildAuditRowActions = (r: PartyAuditLogRow): RowActionItem[] => {
    const items: RowActionItem[] = [
      {
        key: 'details',
        label: t('actions.viewDetails'),
        icon: <Eye className="h-3.5 w-3.5" />,
        onClick: () => setDetailRow(r),
        tone: 'purple',
      },
    ];
    if (!r.partyDeleted && showStatementLink) {
      items.push({
        key: 'statement',
        label: t('actions.openStatement'),
        icon: <FileText className="h-3.5 w-3.5" />,
        to: `${statementRoute}?${side === 'customers' ? 'customerId' : 'supplierId'}=${encodeURIComponent(r.partyId)}`,
        tone: 'default',
      });
    }
    const targetBasePath = r.targetPath ? r.targetPath.split(/[?#]/)[0] : null;
    if (r.targetPath && targetBasePath && !r.partyDeleted && canAccessRoute(me, targetBasePath)) {
      items.push({
        key: 'document',
        label: t('actions.openDocument'),
        icon: <ExternalLink className="h-3.5 w-3.5" />,
        to: r.targetPath,
        tone: 'primary',
      });
    }
    return items;
  };

  return (
    <div className="space-y-4 pb-24">
      <PartyScreenHeader
        title={side === 'customers' ? t('customersTitle') : t('suppliersTitle')}
        subtitle={side === 'customers' ? t('customersSubtitle') : t('suppliersSubtitle')}
        infoTitle={t('view.infoTitle')}
        infoBody={<p>{t('view.infoBody')}</p>}
        infoButtonTestId="audit-info-btn"
        badges={
          <>
            <span className="inline-flex items-center gap-1 rounded-full border border-[#B89854]/40 bg-amber-50/70 px-2.5 py-0.5 text-[11px] font-bold text-slate-800">
              <Lock className="h-3 w-3 text-[#4C3890]" />
              {t('readOnlyBadge')}
            </span>
            <span className="inline-flex items-center gap-1 rounded-full border border-[#4C3890]/25 bg-[#f6f3fc] px-2.5 py-0.5 text-[11px] font-bold text-[#4C3890]">
              <Users className="h-3 w-3" />
              {t('recordCount', { count: total })}
            </span>
            {!canSeeCost && (
              <span className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-100 px-2.5 py-0.5 text-[11px] font-bold text-slate-700">
                <ShieldCheck className="h-3 w-3 text-slate-600" />
                {t('financeRedactedBadge')}
              </span>
            )}
          </>
        }
        actions={
          <>
            <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5" role="group" aria-label={t('view.mode')}>
              <button
                type="button"
                data-testid="audit-view-cards"
                onClick={() => setViewMode('cards')}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-bold transition ${
                  effectiveView === 'cards' ? 'bg-[#4C3890] text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">{t('view.cards')}</span>
              </button>
              <button
                type="button"
                data-testid="audit-view-table"
                onClick={() => setViewMode('table')}
                className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-bold transition ${
                  effectiveView === 'table' ? 'bg-[#4C3890] text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Table2 className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">{t('view.table')}</span>
              </button>
            </div>
            <ColumnCustomizerPopover
              columns={allAuditCols}
              visibleKeys={visibleCols}
              onChange={(next) => setSavedColKeys(next)}
              onReset={() => setSavedColKeys(null)}
              buttonLabel={t('view.columns')}
              testId="audit-columns-btn"
            />
            {showStatementLink && (
              <button
                type="button"
                onClick={() => navigate(statementHref)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#4C3890]/30 bg-[#f6f3fc] px-2.5 py-1.5 text-xs font-bold text-[#4C3890] transition hover:bg-[#ede8f9]"
              >
                <FileText className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">
                  {side === 'customers' ? t('statementLinkCustomer') : t('statementLinkSupplier')}
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={refreshAll}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-700 transition hover:bg-slate-50 disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
              <span className="hidden sm:inline">{t('actions.refresh')}</span>
            </button>
            {perms.print && (
              <button
                type="button"
                data-testid="audit-print-a4"
                onClick={() => void handleOpenPrintA4()}
                disabled={printBusy}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#4C3890] px-3 py-1.5 text-xs font-bold text-white transition hover:bg-[#3d2d75] disabled:opacity-60"
              >
                {printBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Printer className="h-3.5 w-3.5" />}
                {t('actions.printA4')}
              </button>
            )}
            {perms.export && (
              <>
                <button
                  type="button"
                  data-testid="audit-export-pdf"
                  onClick={() => void handleDownloadPdf()}
                  disabled={pdfBusy}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#4C3890]/35 bg-white px-2.5 py-1.5 text-xs font-bold text-[#4C3890] transition hover:bg-[#f6f3fc] disabled:opacity-60"
                >
                  {pdfBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Download className="h-3.5 w-3.5" />}
                  {t('actions.downloadPdf')}
                </button>
                <ExportExcelButton
                  onExport={handleExportExcel}
                  label={t('actions.exportExcel')}
                  onError={(msg) => toast.error(msg)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50/70 px-2.5 py-1.5 text-xs font-bold text-emerald-800 transition hover:bg-emerald-100 disabled:opacity-60"
                />
              </>
            )}
          </>
        }
      />

      {/* بطاقات المؤشرات التفاعلية الثماني */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-8" data-testid="audit-kpi-grid">
        {kpiCards.map((card) => (
          <PartyKpiCard
            key={card.key}
            testId={`audit-kpi-${card.key}`}
            label={card.label}
            value={card.value}
            tone={card.tone}
            icon={card.icon}
            compact
            active={kpiFilter === card.key}
            onClick={() => {
              setKpiFilter((prev) => (prev === card.key && card.key !== 'all' ? 'all' : card.key));
              setPage(1);
            }}
          />
        ))}
      </div>

      {canSeeCost && summary.currencyTotals.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[#4C3890]/20 bg-[#f6f3fc]/70 px-3.5 py-2 text-xs">
          <span className="font-black text-[#4C3890]">{t('kpi.totalByCurrency')}:</span>
          {summary.currencyTotals.map((ct) => {
            const activeCurr = currencyCode === ct.currencyCode;
            return (
              <button
                key={ct.currencyCode}
                type="button"
                data-testid={`audit-currency-kpi-${ct.currencyCode}`}
                onClick={() => {
                  setCurrencyCode((prev) => (prev === ct.currencyCode ? '' : ct.currencyCode));
                  setPage(1);
                }}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 font-bold transition ${
                  activeCurr
                    ? 'border-[#4C3890] bg-[#4C3890] text-white shadow-xs'
                    : 'border-[#4C3890]/25 bg-white text-slate-800 hover:border-[#4C3890]'
                }`}
              >
                <span className={activeCurr ? 'text-white' : 'text-[#4C3890]'}>{ct.currencyCode}</span>
                <span dir="ltr" className="font-mono tabular-nums">
                  {moneyText(ct.totalAmount)}
                </span>
                <span className={`text-[11px] ${activeCurr ? 'text-white/80' : 'text-slate-500'}`}>
                  ({ct.count})
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* شريط البحث والفلاتر المترابطة */}
      <div className="space-y-3 rounded-2xl border border-slate-200/90 bg-white p-3.5 shadow-sm">
        <div className="grid grid-cols-1 gap-2 md:grid-cols-12 md:items-center">
          <div className="relative md:col-span-5">
            <Search className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              data-testid="audit-search-input"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder={t('searchPlaceholder')}
              className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pr-9 pl-7 text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#4C3890] focus:outline-none focus:ring-2 focus:ring-[#4C3890]/15"
            />
            {searchInput && (
              <button
                type="button"
                onClick={() => setSearchInput('')}
                className="absolute left-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                aria-label={t('clearSearch')}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div className={side === 'customers' ? 'md:col-span-3' : 'md:col-span-4'}>
            <SearchableFilterSelect
              testId="audit-filter-party"
              value={partyId}
              onChange={(v) => {
                setPartyId(v);
                setPage(1);
                if (!v && searchParams.has('partyId')) {
                  const next = new URLSearchParams(searchParams);
                  next.delete('partyId');
                  setSearchParams(next);
                }
              }}
              options={partySelectOptions}
              placeholder={side === 'customers' ? `${t('filters.partyCustomer')}: ${t('filters.searchOptionPlaceholder')}` : `${t('filters.partySupplier')}: ${t('filters.searchOptionPlaceholder')}`}
              allLabel={t('filters.allParties')}
              ariaLabel={side === 'customers' ? t('filters.partyCustomer') : t('filters.partySupplier')}
            />
          </div>

          {side === 'customers' && (
            <div className="md:col-span-2">
              <SearchableFilterSelect
                testId="audit-filter-rep"
                value={salesRepId}
                onChange={(v) => {
                  setSalesRepId(v);
                  setPage(1);
                }}
                options={repSelectOptions}
                placeholder={t('filters.salesRep')}
                allLabel={t('filters.allSalesReps')}
                ariaLabel={t('filters.salesRep')}
              />
            </div>
          )}

          <div className={`flex flex-wrap items-center justify-end gap-1.5 ${side === 'customers' ? 'md:col-span-2' : 'md:col-span-3'}`}>
            <button
              type="button"
              data-testid="audit-adv-toggle"
              aria-expanded={showAdvanced}
              onClick={() => setShowAdvanced((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-bold transition ${
                showAdvanced || advancedActiveCount > 0
                  ? 'border-[#4C3890]/40 bg-[#f6f3fc] text-[#4C3890]'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
              }`}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              <span>{t('filters.toggleAdvanced')}</span>
              {advancedActiveCount > 0 && (
                <span className="rounded-full bg-[#4C3890] px-1.5 py-0.5 text-[10px] font-black text-white">
                  {advancedActiveCount}
                </span>
              )}
              {showAdvanced ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            </button>

            {(activeChips.length > 0 || sortBy !== 'eventAtDesc') && (
              <button
                type="button"
                data-testid="audit-clear-filters"
                onClick={clearAllFilters}
                className="inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-rose-50/70 px-2.5 py-1.5 text-xs font-bold text-rose-700 transition hover:bg-rose-100"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>{t('filters.clearAll')} ({activeChips.length})</span>
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {(['all', 'today', 'week', 'month'] as const).map((pKey) => (
            <button
              key={pKey}
              type="button"
              onClick={() => {
                setPeriod(pKey);
                if (pKey !== 'all') {
                  setDateFrom('');
                  setDateTo('');
                }
                setPage(1);
              }}
              className={`rounded-full border px-3 py-1 text-xs font-bold transition ${
                period === pKey
                  ? 'border-[#4C3890] bg-[#4C3890] text-white'
                  : 'border-slate-200 bg-white text-slate-700 hover:border-[#4C3890]/50'
              }`}
            >
              {t(`filters.${pKey}`)}
            </button>
          ))}
        </div>

        {showAdvanced && (
          <div
            data-testid="audit-adv-panel"
            className="grid grid-cols-1 gap-2.5 border-t border-slate-100 pt-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-5"
          >
            <div>
              <label className="mb-1 block text-[11px] font-bold text-slate-600">{t('filters.dateFrom')}</label>
              <DateInput
                value={dateFrom}
                onChange={(e) => {
                  setDateFrom(e.target.value);
                  setPeriod('custom');
                  setPage(1);
                }}
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-bold text-slate-600">{t('filters.dateTo')}</label>
              <DateInput
                value={dateTo}
                onChange={(e) => {
                  setDateTo(e.target.value);
                  setPeriod('custom');
                  setPage(1);
                }}
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-bold text-slate-600">{t('filters.actor')}</label>
              <SearchableFilterSelect
                testId="audit-filter-actor"
                value={actorUserId}
                onChange={(v) => {
                  setActorUserId(v);
                  setPage(1);
                }}
                options={actorSelectOptions}
                placeholder={t('filters.allActors')}
                allLabel={t('filters.allActors')}
                ariaLabel={t('filters.actor')}
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-bold text-slate-600">{t('filters.categoryGroup')}</label>
              <select
                data-testid="audit-filter-category"
                value={categoryGroup}
                onChange={(e) => {
                  setCategoryGroup(e.target.value as '' | PartyAuditCategoryGroup);
                  setActivityType('');
                  setPage(1);
                }}
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
              >
                <option value="">{t('filters.allCategories')}</option>
                <option value="FINANCIAL">{t('filters.financialOnly')}</option>
                <option value="ADMIN">{t('filters.adminOnly')}</option>
              </select>
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-bold text-slate-600">{t('filters.activityType')}</label>
              <select
                data-testid="audit-filter-type"
                value={activityType}
                onChange={(e) => {
                  setActivityType(e.target.value);
                  setPage(1);
                }}
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
              >
                <option value="">{t('filters.allTypes')}</option>
                {options.activityTypes.map((tp) => (
                  <option key={tp.code} value={tp.code}>
                    {auditActivityLabel(tp.code, tp.labelAr)} ({tp.count})
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-bold text-slate-600">{t('filters.status')}</label>
              <select
                data-testid="audit-filter-status"
                value={status}
                onChange={(e) => {
                  setStatus(e.target.value);
                  setPage(1);
                }}
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
              >
                <option value="">{t('filters.allStatuses')}</option>
                {options.statuses.map((st) => (
                  <option key={st.code} value={st.code}>
                    {auditStatusLabel(st.code, st.labelAr)} ({st.count})
                  </option>
                ))}
              </select>
            </div>

            {canSeeCost && (
              <>
                <div>
                  <label className="mb-1 block text-[11px] font-bold text-slate-600">{t('filters.currency')}</label>
                  <select
                    data-testid="audit-filter-currency"
                    value={currencyCode}
                    onChange={(e) => {
                      setCurrencyCode(e.target.value);
                      setPage(1);
                    }}
                    className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
                  >
                    <option value="">{t('filters.allCurrencies')}</option>
                    {options.currencies.map((c) => (
                      <option key={c} value={c}>
                        {c}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-bold text-slate-600">{t('filters.amountMin')}</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={amountMin}
                    onChange={(e) => {
                      setAmountMin(e.target.value);
                      setPage(1);
                    }}
                    placeholder="0.00"
                    dir="ltr"
                    className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
                  />
                </div>

                <div>
                  <label className="mb-1 block text-[11px] font-bold text-slate-600">{t('filters.amountMax')}</label>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={amountMax}
                    onChange={(e) => {
                      setAmountMax(e.target.value);
                      setPage(1);
                    }}
                    placeholder="∞"
                    dir="ltr"
                    className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
                  />
                </div>
              </>
            )}

            <div>
              <label className="mb-1 block text-[11px] font-bold text-slate-600">{t('filters.sortBy')}</label>
              <select
                data-testid="audit-sort-by"
                value={sortBy}
                onChange={(e) => {
                  setSortBy(e.target.value as PartyAuditSortBy);
                  setPage(1);
                }}
                className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
              >
                <option value="eventAtDesc">{t('sort.eventAtDesc')}</option>
                <option value="eventAtAsc">{t('sort.eventAtAsc')}</option>
                {canSeeCost && <option value="amountDesc">{t('sort.amountDesc')}</option>}
                {canSeeCost && <option value="amountAsc">{t('sort.amountAsc')}</option>}
                <option value="partyNameAsc">{t('sort.partyNameAsc')}</option>
                <option value="activityTypeAsc">{t('sort.activityTypeAsc')}</option>
              </select>
            </div>
          </div>
        )}
      </div>

      <ActiveFilterBar chips={activeChips} onClearAll={clearAllFilters} clearLabel={t('filters.clearAll')} />

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm font-bold text-rose-700">
          {error}
        </div>
      )}

      {effectiveView === 'cards' ? (
        <div className="space-y-2.5" data-testid="audit-mobile-list">
          {loading ? (
            <div className="flex items-center justify-center rounded-2xl border border-slate-200 bg-white py-12 text-slate-500">
              <Loader2 className="h-6 w-6 animate-spin text-[#4C3890]" />
            </div>
          ) : rows.length === 0 ? (
            <div className="rounded-2xl border border-slate-200 bg-white px-4 py-10 text-center text-sm text-slate-500">
              <Filter className="mx-auto mb-2 h-8 w-8 text-slate-300" />
              {t('table.noResults')}
            </div>
          ) : (
            rows.map((r) => (
              <div
                key={r.eventKey}
                data-testid="audit-mobile-card"
                className="space-y-2 rounded-2xl border border-slate-200 bg-white p-3.5 shadow-xs"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-[11px] font-semibold text-slate-500 tabular-nums" dir="ltr">
                      {fmtDateTime(r.eventAt)}
                    </span>
                    <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ring-1 ${statusBadgeClass(r.status)}`}>
                      {auditStatusLabel(r.status, r.statusLabelAr)}
                    </span>
                  </div>
                  <RowActionsMenu
                    compact
                    buttonTestId={`audit-card-menu-${r.eventKey}`}
                    items={buildAuditRowActions(r)}
                  />
                </div>

                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5 font-black text-slate-900">
                      {!r.partyDeleted && showStatementLink ? (
                        <Link
                          to={`${statementRoute}?${side === 'customers' ? 'customerId' : 'supplierId'}=${encodeURIComponent(r.partyId)}`}
                          className="text-[#4C3890] hover:underline"
                        >
                          {r.partyName}
                        </Link>
                      ) : (
                        <span>{r.partyName}</span>
                      )}
                      {r.partyDeleted && (
                        <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-black text-rose-700">
                          {t('table.deletedTag')}
                        </span>
                      )}
                    </div>
                    {r.partyCode && <div className="font-mono text-[11px] text-slate-500">{r.partyCode}</div>}
                  </div>
                  {canSeeCost && (
                    <div className="shrink-0 text-left">
                      {renderAuditAmountBadge(r, canSeeCost, t)}
                      {!r.financialRedacted && r.currencyCode && r.amountKind !== 'NON_FINANCIAL' && (
                        <div className="mt-0.5 text-center font-mono text-[10px] font-bold text-slate-500">
                          {r.currencyCode}
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="rounded-lg bg-[#4C3890]/10 px-2 py-0.5 text-[11px] font-bold text-[#4C3890]">
                    {auditActivityLabel(r.activityType, r.activityLabelAr)}
                  </span>
                  {r.referenceNo && (
                    <span className="rounded-lg bg-slate-100 px-2 py-0.5 font-mono text-[11px] text-slate-700">
                      {r.referenceNo}
                    </span>
                  )}
                </div>

                <AuditNote row={r} />

                <div className="flex items-center justify-between border-t border-slate-100 pt-2 text-xs text-slate-500">
                  <span>{r.actorName || t('table.systemActor')}</span>
                  <button
                    type="button"
                    data-testid="audit-row-eye"
                    onClick={() => setDetailRow(r)}
                    className="inline-flex items-center gap-1 rounded-lg bg-[#4C3890] px-2.5 py-1 text-[11px] font-bold text-white transition hover:bg-[#3d2d75]"
                  >
                    <Eye className="h-3.5 w-3.5" />
                    {t('actions.viewDetails')}
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      ) : (
        <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
          <div className="max-h-[70vh] overflow-auto">
            <table className="w-full border-collapse text-start text-xs sm:text-sm" data-testid="audit-desktop-table">
              <thead className="sticky top-0 z-10 bg-[#4C3890] text-xs font-bold text-white shadow-xs">
                <tr>
                  <th className="whitespace-nowrap px-2.5 py-2.5 text-center">{t('table.detailsAction')}</th>
                  {hasCol('eventAt') && <th className="whitespace-nowrap px-3 py-2.5">{t('table.dateTime')}</th>}
                  {hasCol('partyName') && <th className="px-3 py-2.5">{t('table.party')}</th>}
                  {hasCol('partyCode') && <th className="whitespace-nowrap px-3 py-2.5 text-center">{t('table.code')}</th>}
                  {hasCol('activity') && <th className="whitespace-nowrap px-3 py-2.5">{t('table.type')}</th>}
                  {hasCol('referenceNo') && <th className="whitespace-nowrap px-3 py-2.5 text-center">{t('table.reference')}</th>}
                  {canSeeCost && hasCol('amount') && (
                    <th className="whitespace-nowrap px-3 py-2.5 text-left">{t('table.amount')}</th>
                  )}
                  {canSeeCost && hasCol('currencyCode') && (
                    <th className="whitespace-nowrap px-3 py-2.5 text-center">{t('table.currency')}</th>
                  )}
                  {hasCol('actor') && <th className="whitespace-nowrap px-3 py-2.5">{t('table.actor')}</th>}
                  {hasCol('status') && <th className="whitespace-nowrap px-3 py-2.5 text-center">{t('table.status')}</th>}
                  {hasCol('description') && <th className="px-3 py-2.5">{t('table.description')}</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loading ? (
                  <tr>
                    <td colSpan={visibleCols.length + 1} className="px-4 py-12 text-center text-slate-500">
                      <Loader2 className="mx-auto h-6 w-6 animate-spin text-[#4C3890]" />
                    </td>
                  </tr>
                ) : rows.length === 0 ? (
                  <tr>
                    <td colSpan={visibleCols.length + 1} className="px-4 py-12 text-center text-slate-400">
                      <Filter className="mx-auto mb-2 h-8 w-8 text-slate-300" />
                      {t('table.noResults')}
                    </td>
                  </tr>
                ) : (
                  rows.map((r) => (
                    <tr key={r.eventKey} className="transition hover:bg-[#f6f3fc]/55" data-testid="audit-table-row">
                      <td className="whitespace-nowrap px-2.5 py-2 text-center">
                        <div className="inline-flex items-center gap-1">
                          <button
                            type="button"
                            data-testid="audit-row-eye"
                            onClick={() => setDetailRow(r)}
                            title={t('actions.viewDetails')}
                            className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[#4C3890]/25 bg-[#f6f3fc] text-[#4C3890] transition hover:bg-[#4C3890] hover:text-white"
                          >
                            <Eye className="h-3.5 w-3.5" />
                          </button>
                          <RowActionsMenu
                            compact
                            buttonTestId={`audit-row-menu-${r.eventKey}`}
                            items={buildAuditRowActions(r)}
                          />
                        </div>
                      </td>
                      {hasCol('eventAt') && (
                        <td className="whitespace-nowrap px-3 py-2 font-mono text-xs text-slate-600 tabular-nums" dir="ltr">
                          {fmtDateTime(r.eventAt)}
                        </td>
                      )}
                      {hasCol('partyName') && (
                        <td className="px-3 py-2">
                          <div className="flex flex-wrap items-center gap-1.5 font-bold text-slate-900">
                            {!r.partyDeleted && showStatementLink ? (
                              <Link
                                to={`${statementRoute}?${side === 'customers' ? 'customerId' : 'supplierId'}=${encodeURIComponent(r.partyId)}`}
                                className="text-[#4C3890] hover:underline"
                              >
                                {r.partyName}
                              </Link>
                            ) : (
                              <span>{r.partyName}</span>
                            )}
                            {r.partyDeleted && (
                              <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-black text-rose-700">
                                {t('table.deletedTag')}
                              </span>
                            )}
                          </div>
                          {side === 'customers' && r.salesRepName && (
                            <div className="text-[11px] text-slate-500">{r.salesRepName}</div>
                          )}
                        </td>
                      )}
                      {hasCol('partyCode') && (
                        <td className="whitespace-nowrap px-3 py-2 text-center font-mono text-xs text-slate-600">
                          {r.partyCode || '—'}
                        </td>
                      )}
                      {hasCol('activity') && (
                        <td className="whitespace-nowrap px-3 py-2">
                          <span
                            className={`inline-flex items-center rounded-lg px-2 py-0.5 text-xs font-bold ${
                              r.categoryGroup === 'FINANCIAL'
                                ? 'bg-[#f6f3fc] text-[#4C3890]'
                                : 'bg-slate-100 text-slate-700'
                            }`}
                          >
                            {auditActivityLabel(r.activityType, r.activityLabelAr)}
                          </span>
                        </td>
                      )}
                      {hasCol('referenceNo') && (
                        <td className="whitespace-nowrap px-3 py-2 text-center font-mono text-xs font-semibold text-slate-700">
                          {r.referenceNo || '—'}
                        </td>
                      )}
                      {canSeeCost && hasCol('amount') && (
                        <td className="whitespace-nowrap px-3 py-2 text-left">
                          {renderAuditAmountBadge(r, canSeeCost, t)}
                        </td>
                      )}
                      {canSeeCost && hasCol('currencyCode') && (
                        <td className="whitespace-nowrap px-3 py-2 text-center font-mono text-xs font-bold text-slate-600">
                          {r.financialRedacted || r.amountKind === 'NON_FINANCIAL' ? '—' : r.currencyCode || '—'}
                        </td>
                      )}
                      {hasCol('actor') && (
                        <td className="whitespace-nowrap px-3 py-2 text-xs">
                          <div className="font-semibold text-slate-800">{r.actorName || t('table.systemActor')}</div>
                          {r.approverName && r.approverName !== r.actorName && (
                            <div className="inline-flex items-center gap-0.5 text-[10px] text-emerald-700">
                              <CheckCircle2 className="h-3 w-3" />
                              {r.approverName}
                            </div>
                          )}
                        </td>
                      )}
                      {hasCol('status') && (
                        <td className="whitespace-nowrap px-3 py-2 text-center">
                          <span
                            className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-bold ring-1 ${statusBadgeClass(r.status)}`}
                          >
                            {auditStatusLabel(r.status, r.statusLabelAr)}
                          </span>
                        </td>
                      )}
                      {hasCol('description') && (
                        <td className="max-w-xs px-3 py-2 text-xs text-slate-700">
                          <AuditNote row={r} />
                        </td>
                      )}
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* الترقيم والصفحات */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs font-bold text-slate-600 shadow-2xs">
        <span>{t('actions.pageOf', { page, totalPages, total })}</span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-slate-700 transition hover:bg-slate-50 disabled:opacity-40"
          >
            {t('actions.prevPage')}
          </button>
          <button
            type="button"
            disabled={page >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-slate-700 transition hover:bg-slate-50 disabled:opacity-40"
          >
            {t('actions.nextPage')}
          </button>
        </div>
      </div>

      <PartyAuditDetailModal
        open={Boolean(detailRow)}
        side={side}
        initialRow={detailRow}
        canSeeCost={canSeeCost}
        me={me}
        onClose={() => setDetailRow(null)}
      />

      <A4PreviewModal
        open={printOpen}
        title={side === 'customers' ? t('customersTitle') : t('suppliersTitle')}
        html={printHtml}
        pageSize="A4"
        orientation="landscape"
        defaultFileName={side === 'customers' ? 'customers-audit-log' : 'suppliers-audit-log'}
        onClose={() => setPrintOpen(false)}
      />
    </div>
  );
};
