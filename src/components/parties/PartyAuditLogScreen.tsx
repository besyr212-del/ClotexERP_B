import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { auditActivityLabel, auditAmountChange, auditFullDescription, auditShortNote, auditStatusLabel } from '../../lib/parties/auditLabels';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Download, ExternalLink, FileSpreadsheet, FileText, LayoutGrid, Loader2, Printer, RefreshCw, Search, SlidersHorizontal, Table2, X } from 'lucide-react';
import { DateInput } from '../common/DateInput';
import { A4PreviewModal } from '../printing/A4PreviewModal';
import { useToast } from '../NonBlockingToast';
import { PartyAuditDetailDrawer } from './PartyAuditDetailDrawer';
import { FilterChip, PartyNameCell } from './registerUi';
import { StickyTable } from '../common/StickyTable';
import { ICON_BUTTON, SECONDARY, TABLE_HEAD, TABLE_ROW } from '../inventory/screenUi';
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
      <span className="inline-flex rounded-md bg-amber-50 px-2 py-0.5 text-xs font-bold text-amber-800 ring-1 ring-amber-200">
        {t('amountState.redacted')}
      </span>
    );
  }
  if (r.amountKind === 'PENDING_PRICING') {
    return (
      <span
        data-testid="audit-amount-pending"
        className="inline-flex rounded-md border border-[#54349A]/25 bg-[#F1EDFA] px-2 py-0.5 text-xs font-bold text-[#54349A]"
      >
        {t('amountState.pendingPricing')}
      </span>
    );
  }
  if (r.amountKind === 'NON_FINANCIAL') {
    return (
      <span className="inline-flex rounded-md bg-slate-100 px-2 py-0.5 text-xs font-bold text-slate-600">
        {t('amountState.nonFinancial')}
      </span>
    );
  }
  if (r.amountKind === 'UNSPECIFIED' || r.amount === null) {
    return (
      <span className="inline-flex rounded-md bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-500">
        {t('amountState.unspecified')}
      </span>
    );
  }
  return (
    <bdi dir="ltr" className="whitespace-nowrap text-[15px] font-bold tabular-nums text-[#242333]">
      {moneyText(r.amount)} <span className="text-xs font-normal text-[#68657A]">{r.currencyCode}</span>
    </bdi>
  );
}

interface PartyAuditLogScreenProps {
  side: PartyAuditSide;
}

const FIELD = 'min-h-10 w-full rounded-lg border border-[#E5E3EB] bg-white px-3 text-sm text-[#242333] focus:border-[#54349A] focus:outline-none';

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
  const [excelBusy, setExcelBusy] = useState(false);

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
    Boolean(salesRepId),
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
      { key: 'activity', label: t('table.type') },
      { key: 'referenceNo', label: t('table.reference') },
      ...(canSeeCost ? [{ key: 'amount', label: t('table.amount') }] : []),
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

  const exportExcel = async () => {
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

  const handleExportExcel = async () => {
    setExcelBusy(true);
    try {
      await exportExcel();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : t('errors.excel'));
    } finally {
      setExcelBusy(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const statementRoute = side === 'customers' ? '/customers/statement' : '/suppliers/statement';
  const showStatementLink =
    canAccessRoute(me, statementRoute) &&
    canSeeFinanceUser(me, side);
  const statementHref = partyId
    ? `${statementRoute}?${side === 'customers' ? 'customerId' : 'supplierId'}=${encodeURIComponent(partyId)}`
    : statementRoute;

  /** شارات النتيجة: عدد كل نوع، والضغط يصفّي. الأنواع بلا حركات لا تظهر. */
  const kpiChips = ([
    ['all', summary.total],
    ['accountsCreated', summary.accountsCreated],
    ['financialOps', summary.financialOps],
    ['priceEdits', summary.priceEdits],
    ['modifications', summary.modifications],
    ['returns', summary.returns],
    ['cancellations', summary.cancellations],
    ['deletionsAndDisabled', summary.deletionsAndDisabled],
  ] as Array<[PartyAuditKpiKey, number]>).filter(([key, count]) => key === 'all' || key === kpiFilter || count > 0);

  const buildAuditRowActions = (r: PartyAuditLogRow): RowActionItem[] => {
    const items: RowActionItem[] = [];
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

  const partyCell = (r: PartyAuditLogRow) => (
    <PartyNameCell name={r.partyName} code={r.partyCode} badge={r.partyDeleted ? t('table.deletedTag') : undefined} onOpen={() => setDetailRow(r)} />
  );
  const statusBadge = (r: PartyAuditLogRow) => (
    <span className={`inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-bold ring-1 ${statusBadgeClass(r.status)}`}>{auditStatusLabel(r.status, r.statusLabelAr)}</span>
  );
  const rowActions = (r: PartyAuditLogRow) => (
    <div className="flex items-center gap-1.5">
      <button type="button" data-testid="audit-row-eye" onClick={() => setDetailRow(r)} className="min-h-9 whitespace-nowrap rounded-lg border border-[#E5E3EB] bg-white px-3 text-[13px] font-bold text-[#54349A] hover:bg-[#F1EDFA]">{t('actions.details')}</button>
      <RowActionsMenu buttonTestId={`audit-row-menu-${r.eventKey}`} items={buildAuditRowActions(r)} />
    </div>
  );
  const busyIcon = (busy: boolean, icon: React.ReactNode) => (busy ? <Loader2 className="h-4 w-4 animate-spin" /> : icon);
  const cards = effectiveView === 'cards';

  return (
    <div className="mx-auto max-w-7xl space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold text-[#242333]">{side === 'customers' ? t('customersTitle') : t('suppliersTitle')}</h2>
          <p className="mt-1 text-sm text-[#68657A]">{side === 'customers' ? t('customersSubtitle') : t('suppliersSubtitle')}</p>
          {!canSeeCost && !loading && <p className="mt-1 text-[13px] text-amber-800">{t('financeRedactedBadge')}</p>}
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <RowActionsMenu label={t('actions.more')} buttonTestId="audit-more" items={[
            ...(perms.print ? [{ key: 'print', label: t('actions.printA4'), icon: busyIcon(printBusy, <Printer className="h-4 w-4" />), disabled: printBusy, onClick: () => void handleOpenPrintA4(), testId: 'audit-print-a4' }] : []),
            ...(perms.export ? [
              { key: 'pdf', label: t('actions.downloadPdf'), icon: busyIcon(pdfBusy, <Download className="h-4 w-4" />), disabled: pdfBusy, onClick: () => void handleDownloadPdf(), testId: 'audit-export-pdf' },
              { key: 'excel', label: t('actions.exportExcel'), icon: busyIcon(excelBusy, <FileSpreadsheet className="h-4 w-4" />), disabled: excelBusy, onClick: () => void handleExportExcel(), testId: 'export-excel' },
            ] : []),
            { key: 'view', label: t(cards ? 'view.asTable' : 'view.asCards'), icon: cards ? <Table2 className="h-4 w-4" /> : <LayoutGrid className="h-4 w-4" />, onClick: () => setViewMode(cards ? 'table' : 'cards'), testId: 'audit-view-toggle' },
          ]} />
          <button type="button" onClick={refreshAll} disabled={loading} aria-label={t('actions.refresh')} title={t('actions.refresh')} className={ICON_BUTTON}><RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} /></button>
          {showStatementLink && (
            <button type="button" onClick={() => navigate(statementHref)} className={`${SECONDARY} max-sm:flex-1`}><FileText className="h-4 w-4" />{side === 'customers' ? t('statementLinkCustomer') : t('statementLinkSupplier')}</button>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2" data-testid="audit-kpi-grid">
        {kpiChips.map(([key, count]) => (
          <FilterChip key={key} testId={`audit-kpi-${key}`} on={kpiFilter === key} count={count} onClick={() => { setKpiFilter((prev) => (prev === key ? 'all' : key)); setPage(1); }}>{t(`kpi.${key}`)}</FilterChip>
        ))}
      </div>
      {canSeeCost && summary.currencyTotals.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-[13px] text-[#68657A]">
          <span>{t('kpi.totalByCurrency')}</span>
          {summary.currencyTotals.map((ct) => (
            <FilterChip key={ct.currencyCode} testId={`audit-currency-kpi-${ct.currencyCode}`} on={currencyCode === ct.currencyCode} count={`(${ct.count})`} onClick={() => { setCurrencyCode((prev) => (prev === ct.currencyCode ? '' : ct.currencyCode)); setPage(1); }}>
              <bdi dir="ltr">{moneyText(ct.totalAmount)} {ct.currencyCode}</bdi>
            </FilterChip>
          ))}
          <span className="w-full" data-testid="audit-total-note">{t('kpi.totalNote')}</span>
        </div>
      )}

      <div className="rounded-xl border [&>:first-child]:rounded-t-xl [&>:last-child]:rounded-b-xl border-[#E5E3EB] bg-white">
        <div className="space-y-3 border-b border-[#E5E3EB] p-3.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative min-w-0 flex-1 basis-64">
              <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#68657A]" />
              <input type="text" data-testid="audit-search-input" value={searchInput} onChange={(e) => setSearchInput(e.target.value)} placeholder={t('searchPlaceholder')} className={`${FIELD} pe-9 ps-9`} />
              {searchInput && <button type="button" onClick={() => setSearchInput('')} className="absolute end-1 top-1/2 flex h-9 w-9 -translate-y-1/2 items-center justify-center text-[#68657A]" aria-label={t('clearSearch')}><X className="h-4 w-4" /></button>}
            </div>
            <div className="w-full sm:w-60">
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
                placeholder={side === 'customers' ? t('filters.partyCustomer') : t('filters.partySupplier')}
                allLabel={t('filters.allParties')}
                ariaLabel={side === 'customers' ? t('filters.partyCustomer') : t('filters.partySupplier')}
              />
            </div>
            <select
              data-testid="audit-filter-period"
              aria-label={t('chips.period')}
              value={period}
              onChange={(e) => {
                const next = e.target.value as typeof period;
                setPeriod(next);
                if (next === 'custom') setShowAdvanced(true);
                else { setDateFrom(''); setDateTo(''); }
                setPage(1);
              }}
              className={`${FIELD} !w-auto`}
            >
              {(['all', 'today', 'week', 'month', 'custom'] as const).map((key) => <option key={key} value={key}>{key === 'all' ? t('filters.allPeriods') : t(`filters.${key}`)}</option>)}
            </select>
            <button type="button" data-testid="audit-adv-toggle" aria-expanded={showAdvanced} onClick={() => setShowAdvanced((v) => !v)} className={`inline-flex min-h-10 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-bold ${advancedActiveCount > 0 ? 'border-[#54349A] bg-[#F1EDFA] text-[#54349A]' : 'border-[#E5E3EB] bg-white text-[#242333] hover:bg-[#F8F8FA]'}`}>
              <SlidersHorizontal className="h-4 w-4" />{t('filters.toggleAdvanced')}{advancedActiveCount > 0 && <span>({advancedActiveCount})</span>}
              <ChevronDown className={`h-4 w-4 transition ${showAdvanced ? 'rotate-180' : ''}`} />
            </button>
            {!cards && <span className="ms-auto inline-flex"><ColumnCustomizerPopover columns={allAuditCols} visibleKeys={visibleCols} onChange={(next) => setSavedColKeys(next)} onReset={() => setSavedColKeys(null)} buttonLabel={t('view.columns')} testId="audit-columns-btn" /></span>}
          </div>
          {showAdvanced && (
            <div data-testid="audit-adv-panel" className="grid grid-cols-1 gap-2.5 border-t border-[#E5E3EB] pt-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-5">
            {side === 'customers' && (
              <div>
                <label className="mb-1 block text-[13px] text-[#68657A]">{t('filters.salesRep')}</label>
                <SearchableFilterSelect
                  testId="audit-filter-rep"
                  value={salesRepId}
                  onChange={(v) => { setSalesRepId(v); setPage(1); }}
                  options={repSelectOptions}
                  placeholder={t('filters.allSalesReps')}
                  allLabel={t('filters.allSalesReps')}
                  ariaLabel={t('filters.salesRep')}
                />
              </div>
            )}

            <div>
              <label className="mb-1 block text-[13px] text-[#68657A]">{t('filters.dateFrom')}</label>
              <DateInput
                value={dateFrom}
                onChange={(e) => {
                  setDateFrom(e.target.value);
                  setPeriod('custom');
                  setPage(1);
                }}
                className={FIELD}
              />
            </div>

            <div>
              <label className="mb-1 block text-[13px] text-[#68657A]">{t('filters.dateTo')}</label>
              <DateInput
                value={dateTo}
                onChange={(e) => {
                  setDateTo(e.target.value);
                  setPeriod('custom');
                  setPage(1);
                }}
                className={FIELD}
              />
            </div>

            <div>
              <label className="mb-1 block text-[13px] text-[#68657A]">{t('filters.actor')}</label>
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
              <label className="mb-1 block text-[13px] text-[#68657A]">{t('filters.categoryGroup')}</label>
              <select
                data-testid="audit-filter-category"
                value={categoryGroup}
                onChange={(e) => {
                  setCategoryGroup(e.target.value as '' | PartyAuditCategoryGroup);
                  setActivityType('');
                  setPage(1);
                }}
                className={FIELD}
              >
                <option value="">{t('filters.allCategories')}</option>
                <option value="FINANCIAL">{t('filters.financialOnly')}</option>
                <option value="ADMIN">{t('filters.adminOnly')}</option>
              </select>
            </div>

            <div>
              <label className="mb-1 block text-[13px] text-[#68657A]">{t('filters.activityType')}</label>
              <select
                data-testid="audit-filter-type"
                value={activityType}
                onChange={(e) => {
                  setActivityType(e.target.value);
                  setPage(1);
                }}
                className={FIELD}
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
              <label className="mb-1 block text-[13px] text-[#68657A]">{t('filters.status')}</label>
              <select
                data-testid="audit-filter-status"
                value={status}
                onChange={(e) => {
                  setStatus(e.target.value);
                  setPage(1);
                }}
                className={FIELD}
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
                  <label className="mb-1 block text-[13px] text-[#68657A]">{t('filters.currency')}</label>
                  <select
                    data-testid="audit-filter-currency"
                    value={currencyCode}
                    onChange={(e) => {
                      setCurrencyCode(e.target.value);
                      setPage(1);
                    }}
                    className={FIELD}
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
                  <label className="mb-1 block text-[13px] text-[#68657A]">{t('filters.amountMin')}</label>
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
                    className={FIELD}
                  />
                </div>

                <div>
                  <label className="mb-1 block text-[13px] text-[#68657A]">{t('filters.amountMax')}</label>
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
                    className={FIELD}
                  />
                </div>
              </>
            )}

            <div>
              <label className="mb-1 block text-[13px] text-[#68657A]">{t('filters.sortBy')}</label>
              <select
                data-testid="audit-sort-by"
                value={sortBy}
                onChange={(e) => {
                  setSortBy(e.target.value as PartyAuditSortBy);
                  setPage(1);
                }}
                className={FIELD}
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
          <ActiveFilterBar chips={activeChips} onClearAll={clearAllFilters} clearLabel={t('filters.clearAll')} />
        </div>

        {error && <div className="border-b border-rose-200 bg-rose-50 px-4 py-3 text-sm font-bold text-rose-700">{error}</div>}

        {loading && rows.length === 0 ? (
          <div className="py-12"><Loader2 className="mx-auto h-6 w-6 animate-spin text-[#68657A]" /></div>
        ) : rows.length === 0 ? (
          <div className="px-4 py-12 text-center text-sm text-[#68657A]">{t('table.noResults')}</div>
        ) : cards ? (
          <div className={`divide-y divide-[#E5E3EB] ${loading ? 'opacity-60' : ''}`} data-testid="audit-mobile-list">
            {rows.map((r) => (
              <div key={r.eventKey} data-testid="audit-mobile-card" className="space-y-2 p-3.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">{partyCell(r)}</div>
                  {canSeeCost && <div className="shrink-0">{renderAuditAmountBadge(r, canSeeCost, t)}</div>}
                </div>
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[13px]">
                  <span className="font-bold text-[#54349A]">{auditActivityLabel(r.activityType, r.activityLabelAr)}</span>
                  {r.referenceNo && <bdi dir="ltr">{r.referenceNo}</bdi>}
                  {statusBadge(r)}
                </div>
                <AuditNote row={r} />
                <div className="flex items-center justify-between gap-2 text-[13px] text-[#68657A]">
                  <span><bdi dir="ltr">{fmtDateTime(r.eventAt)}</bdi> · <bdi>{r.actorName || t('table.systemActor')}</bdi></span>
                  {rowActions(r)}
                </div>
              </div>
            ))}
          </div>
        ) : (
          <StickyTable className="@container">
            {/* أضيق من 72rem: حشوة أقل. زر التفاصيل ثابت عند الحافة، ظاهر حتى لو احتاج الجدول سحباً */}
            <table className={`w-full text-sm @max-[72rem]:[&_:is(td,th)]:px-2! ${loading ? 'opacity-60' : ''}`} data-testid="audit-desktop-table">
              <thead>
                <tr className={TABLE_HEAD}>
                  <th>{t('table.party')}</th>
                  <th>{t('table.dateTime')}</th>
                  {hasCol('activity') && <th>{t('table.type')}</th>}
                  {hasCol('referenceNo') && <th>{t('table.reference')}</th>}
                  {canSeeCost && hasCol('amount') && <th>{t('table.amount')}</th>}
                  {hasCol('actor') && <th>{t('table.actor')}</th>}
                  {hasCol('status') && <th>{t('table.status')}</th>}
                  {hasCol('description') && <th>{t('table.description')}</th>}
                  <th className="sticky end-0 bg-[#F8F8FA]">{t('table.detailsAction')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.eventKey} className={`${TABLE_ROW} group hover:bg-[#F8F8FA]`} data-testid="audit-table-row">
                    <td className="min-w-[9rem]">{partyCell(r)}{side === 'customers' && r.salesRepName && <div className="text-xs text-[#68657A]"><bdi>{r.salesRepName}</bdi></div>}</td>
                    <td className="whitespace-nowrap text-[13px]"><bdi dir="ltr">{fmtDateTime(r.eventAt)}</bdi></td>
                    {hasCol('activity') && <td className="text-[13px] font-bold">{auditActivityLabel(r.activityType, r.activityLabelAr)}</td>}
                    {hasCol('referenceNo') && <td className="text-[13px]"><bdi dir="ltr" className="break-words">{r.referenceNo || '—'}</bdi></td>}
                    {canSeeCost && hasCol('amount') && <td>{renderAuditAmountBadge(r, canSeeCost, t)}</td>}
                    {hasCol('actor') && (
                      <td className="text-[13px]">
                        <bdi>{r.actorName || t('table.systemActor')}</bdi>
                        {r.approverName && r.approverName !== r.actorName && <div className="text-xs text-emerald-700">{t('modal.approver')}: <bdi>{r.approverName}</bdi></div>}
                      </td>
                    )}
                    {hasCol('status') && <td>{statusBadge(r)}</td>}
                    {hasCol('description') && <td className="max-w-xs"><AuditNote row={r} /></td>}
                    <td className="sticky end-0 z-10 bg-white group-hover:bg-[#F8F8FA]">{rowActions(r)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </StickyTable>
        )}

        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#E5E3EB] px-4 py-2.5 text-[13px] text-[#68657A]">
          <span>{t('actions.pageOf', { page, totalPages, total })}</span>
          <div className="flex gap-2">
            <button type="button" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))} className={SECONDARY}>{t('actions.prevPage')}</button>
            <button type="button" disabled={page >= totalPages} onClick={() => setPage((p) => Math.min(totalPages, p + 1))} className={SECONDARY}>{t('actions.nextPage')}</button>
          </div>
        </div>
      </div>

      {detailRow && <PartyAuditDetailDrawer key={detailRow.eventKey} side={side} initialRow={detailRow} canSeeCost={canSeeCost} me={me} onClose={() => setDetailRow(null)} />}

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
