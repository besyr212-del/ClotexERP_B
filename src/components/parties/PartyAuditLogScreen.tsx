import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  Activity,
  Ban,
  CheckCircle2,
  Download,
  Eye,
  FileEdit,
  FileText,
  Filter,
  Loader2,
  Lock,
  Printer,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Truck,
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
import { fetchMe, type AuthUser } from '../../lib/api/authApi';
import { ApiRequestError } from '../../lib/api/client';
import {
  exportPartyAuditLogsApi,
  getPartyAuditFilterOptionsApi,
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

const EMPTY_SUMMARY: PartyAuditSummary = {
  total: 0,
  accountsCreated: 0,
  financialOps: 0,
  modifications: 0,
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
  const [showAdvanced, setShowAdvanced] = useState(true);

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
      const res = await listPartyAuditLogsApi(side, activeFilters);
      setRows(res.rows ?? []);
      setTotal(res.total ?? 0);
      setSummary(res.summary ?? EMPTY_SUMMARY);
      setCanSeeCost(Boolean(res.canSeeCost));
      if (res.permissions) setPerms(res.permissions);
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.message : 'تعذر تحميل سجل الرقابة والتدقيق');
    } finally {
      setLoading(false);
    }
  }, [side, activeFilters]);

  const loadOptions = useCallback(async () => {
    try {
      const res = await getPartyAuditFilterOptionsApi(side, {
        period: period === 'custom' || period === 'all' ? undefined : period,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        partyId: partyId || undefined,
        salesRepId: side === 'customers' && salesRepId ? salesRepId : undefined,
        categoryGroup: categoryGroup || undefined,
      });
      setOptions(res);
      setCanSeeCost(Boolean(res.canSeeCost));
    } catch {
      // تبقى الخيارات السابقة عند فشل تحديث عابر
    }
  }, [side, period, dateFrom, dateTo, partyId, salesRepId, categoryGroup]);

  useEffect(() => {
    void loadList();
  }, [loadList]);

  useEffect(() => {
    void loadOptions();
  }, [loadOptions]);

  const refreshAll = useCallback(() => {
    void loadList();
    void loadOptions();
  }, [loadList, loadOptions]);

  useLiveRefresh(
    ['customers', 'suppliers', 'sales', 'purchases', 'vouchers', 'checks', 'opening_balances', 'accounting'],
    refreshAll,
  );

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

  const hasActiveFilters = Boolean(
    debouncedSearch ||
      period !== 'all' ||
      dateFrom ||
      dateTo ||
      partyId ||
      salesRepId ||
      actorUserId ||
      categoryGroup ||
      activityType ||
      status ||
      currencyCode ||
      amountMin ||
      amountMax ||
      kpiFilter !== 'all' ||
      sortBy !== 'eventAtDesc',
  );

  const activeFilterLabels = useMemo(() => {
    const out: string[] = [];
    if (debouncedSearch) out.push(`بحث: ${debouncedSearch}`);
    if (period !== 'all' && period !== 'custom') out.push(`الفترة: ${t(`filters.${period}`)}`);
    if (dateFrom || dateTo) out.push(`التاريخ: ${dateFrom || '...'} -> ${dateTo || '...'}`);
    if (partyId) {
      const p = options.parties.find((x) => x.id === partyId);
      out.push(`${side === 'customers' ? t('filters.partyCustomer') : t('filters.partySupplier')}: ${p?.name ?? partyId}`);
    }
    if (salesRepId) {
      const rep = options.salesReps.find((x) => x.id === salesRepId);
      out.push(`${t('filters.salesRep')}: ${rep?.name ?? salesRepId}`);
    }
    if (actorUserId) {
      const ac = options.actors.find((x) => x.id === actorUserId);
      out.push(`${t('filters.actor')}: ${ac?.name ?? actorUserId}`);
    }
    if (categoryGroup) out.push(`${t('filters.categoryGroup')}: ${categoryGroup === 'FINANCIAL' ? 'مالية' : 'إدارية'}`);
    if (activityType) {
      const tp = options.activityTypes.find((x) => x.code === activityType);
      out.push(`${t('filters.activityType')}: ${tp?.labelAr ?? activityType}`);
    }
    if (status) {
      const st = options.statuses.find((x) => x.code === status);
      out.push(`${t('filters.status')}: ${st?.labelAr ?? status}`);
    }
    if (canSeeCost && currencyCode) out.push(`${t('filters.currency')}: ${currencyCode}`);
    if (canSeeCost && (amountMin || amountMax)) out.push(`المبلغ: ${amountMin || '0'} - ${amountMax || '∞'}`);
    if (kpiFilter !== 'all') out.push(`المؤشر: ${t(`kpi.${kpiFilter}`)}`);
    return out;
  }, [
    debouncedSearch,
    period,
    dateFrom,
    dateTo,
    partyId,
    options,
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
    t,
  ]);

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
      toast.error(e instanceof ApiRequestError ? e.message : 'تعذر تجهيز معاينة الطباعة');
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
      toast.success('تم تصدير ملف PDF بنجاح');
    } catch (e) {
      toast.error(e instanceof ApiRequestError ? e.message : 'تعذر تصدير ملف PDF');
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
      sheetRows.push([
        fmtDateTime(r.eventAt),
        r.partyDeleted ? `${r.partyName} (${t('table.deletedTag')})` : r.partyName,
        r.partyCode || '',
        ...(side === 'customers' ? [r.salesRepName || ''] : []),
        r.activityLabelAr,
        r.categoryLabelAr,
        r.referenceNo || '',
        ...(res.canSeeCost ? [r.amount, r.currencyCode || '', r.financialDelta] : []),
        r.actorName || t('table.systemActor'),
        r.approverName || '',
        r.statusLabelAr,
        r.description,
        r.reason || '',
      ]);
    }
    const prefix = side === 'customers' ? 'customers-audit-log' : 'suppliers-audit-log';
    exportRowsToExcel(sheetRows, `${prefix}-${new Date().toISOString().slice(0, 10)}.xlsx`, 'AuditLog');
    toast.success(`تم تصدير ${res.rows.length} سجل إلى Excel`);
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
    icon: React.ReactNode;
    accent: string;
  }> = [
    {
      key: 'all',
      label: t('kpi.all'),
      value: summary.total,
      icon: <Activity className="h-4 w-4 text-[#4C3890]" />,
      accent: 'border-[#4C3890]/25 bg-indigo-50/40',
    },
    {
      key: 'accountsCreated',
      label: t('kpi.accountsCreated'),
      value: summary.accountsCreated,
      icon: <UserPlus className="h-4 w-4 text-emerald-700" />,
      accent: 'border-emerald-200 bg-emerald-50/40',
    },
    {
      key: 'financialOps',
      label: t('kpi.financialOps'),
      value: summary.financialOps,
      icon: <Wallet className="h-4 w-4 text-indigo-700" />,
      accent: 'border-indigo-200 bg-indigo-50/40',
    },
    {
      key: 'modifications',
      label: t('kpi.modifications'),
      value: summary.modifications,
      icon: <FileEdit className="h-4 w-4 text-amber-700" />,
      accent: 'border-amber-200 bg-amber-50/40',
    },
    {
      key: 'cancellations',
      label: t('kpi.cancellations'),
      value: summary.cancellations,
      icon: <Ban className="h-4 w-4 text-orange-700" />,
      accent: 'border-orange-200 bg-orange-50/40',
    },
    {
      key: 'deletionsAndDisabled',
      label: t('kpi.deletionsAndDisabled'),
      value: summary.deletionsAndDisabled,
      icon: <Trash2 className="h-4 w-4 text-rose-700" />,
      accent: 'border-rose-200 bg-rose-50/40',
    },
  ];

  return (
    <div className="space-y-5" dir="rtl">
      {/* الترويسة الموحدة مع شاشتَي العملاء والموردين */}
      <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm sm:p-5">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-[#4C3890] text-white shadow-sm">
                {side === 'customers' ? <Users className="h-5 w-5" /> : <Truck className="h-5 w-5" />}
              </div>
              <div>
                <h1 className="text-xl font-black text-slate-900 sm:text-2xl">
                  {side === 'customers' ? t('customersTitle') : t('suppliersTitle')}
                </h1>
                <p className="text-xs text-slate-500 sm:text-sm">
                  {side === 'customers' ? t('customersSubtitle') : t('suppliersSubtitle')}
                </p>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[#B89854]/40 bg-amber-50/70 px-3 py-1 text-xs font-bold text-slate-800">
                <Lock className="h-3.5 w-3.5 text-[#4C3890]" />
                {t('readOnlyBadge')}
              </span>
              {!canSeeCost && (
                <span className="inline-flex items-center gap-1.5 rounded-full border border-slate-300 bg-slate-100 px-3 py-1 text-xs font-bold text-slate-700">
                  <ShieldCheck className="h-3.5 w-3.5 text-slate-600" />
                  {t('financeRedactedBadge')}
                </span>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {showStatementLink && (
              <button
                type="button"
                onClick={() => navigate(statementHref)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-xs font-bold text-[#4C3890] transition hover:bg-indigo-100"
              >
                <FileText className="h-4 w-4" />
                {side === 'customers' ? t('statementLinkCustomer') : t('statementLinkSupplier')}
              </button>
            )}
            <button
              type="button"
              onClick={refreshAll}
              disabled={loading}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold text-slate-700 transition hover:bg-slate-50 disabled:opacity-60"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
              {t('actions.refresh')}
            </button>
            {perms.print && (
              <button
                type="button"
                data-testid="audit-print-a4"
                onClick={() => void handleOpenPrintA4()}
                disabled={printBusy}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#4C3890] px-3.5 py-2 text-xs font-bold text-white transition hover:bg-[#3d2d75] disabled:opacity-60"
              >
                {printBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Printer className="h-4 w-4" />}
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
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#4C3890] bg-white px-3 py-2 text-xs font-bold text-[#4C3890] transition hover:bg-indigo-50 disabled:opacity-60"
                >
                  {pdfBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                  {t('actions.downloadPdf')}
                </button>
                <ExportExcelButton
                  onExport={handleExportExcel}
                  label={t('actions.exportExcel')}
                  onError={(msg) => toast.error(msg)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-600 bg-white px-3 py-2 text-xs font-bold text-emerald-700 transition hover:bg-emerald-50 disabled:opacity-60"
                />
              </>
            )}
          </div>
        </div>
      </div>

      {/* بطاقات المؤشرات التفاعلية */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6" data-testid="audit-kpi-grid">
        {kpiCards.map((card) => {
          const active = kpiFilter === card.key;
          return (
            <button
              key={card.key}
              type="button"
              data-testid={`audit-kpi-${card.key}`}
              onClick={() => {
                setKpiFilter((prev) => (prev === card.key && card.key !== 'all' ? 'all' : card.key));
                setPage(1);
              }}
              className={`flex flex-col items-start justify-between rounded-xl border p-3 text-right transition ${
                active
                  ? 'border-[#4C3890] bg-[#4C3890] text-white shadow-md'
                  : `border-slate-200 bg-white text-slate-900 hover:border-[#4C3890]/50 ${card.accent}`
              }`}
            >
              <div className="flex w-full items-center justify-between gap-2">
                <span className={`text-xs font-bold ${active ? 'text-white/90' : 'text-slate-600'}`}>{card.label}</span>
                <span className={active ? 'rounded-lg bg-white/20 p-1 text-white' : 'rounded-lg bg-white p-1 shadow-2xs'}>
                  {card.icon}
                </span>
              </div>
              <div className={`mt-2 text-2xl font-black tabular-nums ${active ? 'text-white' : 'text-slate-900'}`}>
                {card.value}
              </div>
            </button>
          );
        })}
      </div>

      {canSeeCost && summary.currencyTotals.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-indigo-200/80 bg-indigo-50/40 px-4 py-2.5 text-xs">
          <span className="font-black text-[#4C3890]">{t('kpi.totalByCurrency')}:</span>
          {summary.currencyTotals.map((ct) => (
            <span
              key={ct.currencyCode}
              className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-white px-2.5 py-1 font-bold text-slate-800"
            >
              <span className="text-[#4C3890]">{ct.currencyCode}</span>
              <span dir="ltr" className="font-mono">
                {moneyText(ct.totalAmount)}
              </span>
              <span className="text-[11px] text-slate-500">({ct.count})</span>
            </span>
          ))}
        </div>
      )}

      {/* شريط البحث والفلاتر المترابطة */}
      <div className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex flex-col gap-3 md:flex-row md:items-center">
          <div className="relative flex-1">
            <Search className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              data-testid="audit-search-input"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder={t('searchPlaceholder')}
              className="w-full rounded-xl border border-slate-300 bg-white py-2.5 pr-10 pl-8 text-sm text-slate-900 placeholder:text-slate-400 focus:border-[#4C3890] focus:outline-none focus:ring-2 focus:ring-[#4C3890]/15"
            />
            {searchInput && (
              <button
                type="button"
                onClick={() => setSearchInput('')}
                className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                aria-label="مسح البحث"
              >
                <X className="h-4 w-4" />
              </button>
            )}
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
                className={`rounded-full border px-3 py-1.5 text-xs font-bold transition ${
                  period === pKey
                    ? 'border-[#4C3890] bg-[#4C3890] text-white'
                    : 'border-slate-300 bg-white text-slate-700 hover:border-[#4C3890]'
                }`}
              >
                {t(`filters.${pKey}`)}
              </button>
            ))}

            <button
              type="button"
              onClick={() => setShowAdvanced((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-bold text-slate-700 transition hover:bg-slate-100"
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              {t('filters.toggleAdvanced')}
            </button>

            {hasActiveFilters && (
              <button
                type="button"
                data-testid="audit-clear-filters"
                onClick={clearAllFilters}
                className="inline-flex items-center gap-1 rounded-xl border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-bold text-rose-700 transition hover:bg-rose-100"
              >
                <X className="h-3.5 w-3.5" />
                {t('filters.clearAll')}
              </button>
            )}
          </div>
        </div>

        {showAdvanced && (
          <div className="grid grid-cols-1 gap-3 border-t border-slate-100 pt-3 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-5">
            <div>
              <label className="mb-1 block text-[11px] font-bold text-slate-600">{t('filters.dateFrom')}</label>
              <DateInput
                value={dateFrom}
                onChange={(e) => {
                  setDateFrom(e.target.value);
                  setPeriod('custom');
                  setPage(1);
                }}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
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
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
              />
            </div>

            <div>
              <label className="mb-1 block text-[11px] font-bold text-slate-600">
                {side === 'customers' ? t('filters.partyCustomer') : t('filters.partySupplier')}
              </label>
              <select
                data-testid="audit-filter-party"
                value={partyId}
                onChange={(e) => {
                  setPartyId(e.target.value);
                  setPage(1);
                }}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
              >
                <option value="">{t('filters.allParties')}</option>
                {options.parties.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} {p.code ? `(${p.code})` : ''}
                  </option>
                ))}
              </select>
            </div>

            {side === 'customers' && (
              <div>
                <label className="mb-1 block text-[11px] font-bold text-slate-600">{t('filters.salesRep')}</label>
                <select
                  data-testid="audit-filter-rep"
                  value={salesRepId}
                  onChange={(e) => {
                    setSalesRepId(e.target.value);
                    setPage(1);
                  }}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
                >
                  <option value="">{t('filters.allSalesReps')}</option>
                  {options.salesReps.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div>
              <label className="mb-1 block text-[11px] font-bold text-slate-600">{t('filters.actor')}</label>
              <select
                data-testid="audit-filter-actor"
                value={actorUserId}
                onChange={(e) => {
                  setActorUserId(e.target.value);
                  setPage(1);
                }}
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
              >
                <option value="">{t('filters.allActors')}</option>
                {options.actors.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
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
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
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
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
              >
                <option value="">{t('filters.allTypes')}</option>
                {options.activityTypes.map((tp) => (
                  <option key={tp.code} value={tp.code}>
                    {tp.labelAr} ({tp.count})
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
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
              >
                <option value="">{t('filters.allStatuses')}</option>
                {options.statuses.map((st) => (
                  <option key={st.code} value={st.code}>
                    {st.labelAr} ({st.count})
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
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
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
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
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
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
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
                className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-800 focus:border-[#4C3890] focus:outline-none"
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

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm font-bold text-rose-700">
          {error}
        </div>
      )}

      {/* عرض الجوال — بطاقات متجاوبة */}
      <div className="space-y-3 md:hidden" data-testid="audit-mobile-list">
        {loading ? (
          <div className="flex items-center justify-center rounded-2xl border border-slate-200 bg-white py-12 text-slate-500">
            <Loader2 className="h-6 w-6 animate-spin" />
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
              className="space-y-2.5 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-mono text-[11px] font-semibold text-slate-500" dir="ltr">
                  {fmtDateTime(r.eventAt)}
                </span>
                <span className={`rounded-full px-2.5 py-0.5 text-[11px] font-bold ring-1 ${statusBadgeClass(r.status)}`}>
                  {r.statusLabelAr}
                </span>
              </div>

              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5 font-black text-slate-900">
                    <span>{r.partyName}</span>
                    {r.partyDeleted && (
                      <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-black text-rose-700">
                        {t('table.deletedTag')}
                      </span>
                    )}
                  </div>
                  {r.partyCode && <div className="font-mono text-xs text-slate-500">{r.partyCode}</div>}
                </div>
                {canSeeCost && !r.financialRedacted && r.amount !== null && (
                  <div className="shrink-0 rounded-lg bg-indigo-50 px-2.5 py-1 text-left font-mono text-xs font-black text-[#4C3890]" dir="ltr">
                    {moneyText(r.amount)} {r.currencyCode || ''}
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5 text-xs">
                <span className="rounded-lg bg-[#4C3890]/10 px-2 py-0.5 font-bold text-[#4C3890]">
                  {r.activityLabelAr}
                </span>
                {r.referenceNo && (
                  <span className="rounded-lg bg-slate-100 px-2 py-0.5 font-mono text-[11px] text-slate-700">
                    {r.referenceNo}
                  </span>
                )}
              </div>

              <p className="text-xs leading-relaxed text-slate-700">{r.description}</p>

              <div className="flex items-center justify-between border-t border-slate-100 pt-2 text-xs text-slate-500">
                <span>{r.actorName || t('table.systemActor')}</span>
                <button
                  type="button"
                  data-testid="audit-row-eye"
                  onClick={() => setDetailRow(r)}
                  className="inline-flex items-center gap-1 rounded-lg bg-[#4C3890] px-3 py-1.5 text-xs font-bold text-white transition hover:bg-[#3d2d75]"
                >
                  <Eye className="h-3.5 w-3.5" />
                  {t('actions.viewDetails')}
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      {/* عرض الكمبيوتر — جدول تدقيق موحّد */}
      <div className="hidden overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm md:block">
        <div className="overflow-x-auto">
          <table className="w-full text-right text-sm" data-testid="audit-desktop-table">
            <thead className="bg-[#4C3890] text-xs font-bold text-white">
              <tr>
                <th className="whitespace-nowrap px-3.5 py-3">{t('table.dateTime')}</th>
                <th className="px-3.5 py-3">{t('table.party')}</th>
                <th className="whitespace-nowrap px-3 py-3 text-center">{t('table.code')}</th>
                <th className="whitespace-nowrap px-3.5 py-3">{t('table.type')}</th>
                <th className="whitespace-nowrap px-3 py-3 text-center">{t('table.reference')}</th>
                {canSeeCost && (
                  <>
                    <th className="whitespace-nowrap px-3.5 py-3 text-left">{t('table.amount')}</th>
                    <th className="whitespace-nowrap px-3 py-3 text-center">{t('table.currency')}</th>
                  </>
                )}
                <th className="whitespace-nowrap px-3.5 py-3">{t('table.actor')}</th>
                <th className="whitespace-nowrap px-3 py-3 text-center">{t('table.status')}</th>
                <th className="px-3.5 py-3">{t('table.description')}</th>
                <th className="whitespace-nowrap px-3 py-3 text-center">{t('table.detailsAction')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={canSeeCost ? 11 : 9} className="px-4 py-12 text-center text-slate-500">
                    <Loader2 className="mx-auto h-6 w-6 animate-spin" />
                  </td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td colSpan={canSeeCost ? 11 : 9} className="px-4 py-12 text-center text-slate-400">
                    <Filter className="mx-auto mb-2 h-8 w-8 text-slate-300" />
                    {t('table.noResults')}
                  </td>
                </tr>
              ) : (
                rows.map((r) => (
                  <tr key={r.eventKey} className="transition hover:bg-indigo-50/35" data-testid="audit-table-row">
                    <td className="whitespace-nowrap px-3.5 py-3 font-mono text-xs text-slate-600" dir="ltr">
                      {fmtDateTime(r.eventAt)}
                    </td>
                    <td className="px-3.5 py-3">
                      <div className="flex flex-wrap items-center gap-1.5 font-bold text-slate-900">
                        <span>{r.partyName}</span>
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
                    <td className="whitespace-nowrap px-3 py-3 text-center font-mono text-xs text-slate-600">
                      {r.partyCode || '—'}
                    </td>
                    <td className="whitespace-nowrap px-3.5 py-3">
                      <span
                        className={`inline-flex items-center rounded-lg px-2.5 py-1 text-xs font-bold ${
                          r.categoryGroup === 'FINANCIAL'
                            ? 'bg-indigo-50 text-[#4C3890]'
                            : 'bg-slate-100 text-slate-700'
                        }`}
                      >
                        {r.activityLabelAr}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-center font-mono text-xs font-semibold text-slate-700">
                      {r.referenceNo || '—'}
                    </td>
                    {canSeeCost && (
                      <>
                        <td className="whitespace-nowrap px-3.5 py-3 text-left font-mono text-xs font-black text-slate-900" dir="ltr">
                          {r.financialRedacted ? '—' : moneyText(r.amount)}
                        </td>
                        <td className="whitespace-nowrap px-3 py-3 text-center font-mono text-xs font-bold text-slate-600">
                          {r.financialRedacted ? '—' : r.currencyCode || '—'}
                        </td>
                      </>
                    )}
                    <td className="whitespace-nowrap px-3.5 py-3 text-xs">
                      <div className="font-semibold text-slate-800">{r.actorName || t('table.systemActor')}</div>
                      {r.approverName && (
                        <div className="inline-flex items-center gap-0.5 text-[10px] text-emerald-700">
                          <CheckCircle2 className="h-3 w-3" />
                          {r.approverName}
                        </div>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-center">
                      <span
                        className={`inline-flex rounded-full px-2.5 py-0.5 text-[11px] font-bold ring-1 ${statusBadgeClass(r.status)}`}
                      >
                        {r.statusLabelAr}
                      </span>
                    </td>
                    <td className="max-w-xs px-3.5 py-3 text-xs text-slate-700">
                      <div className="line-clamp-2" title={r.description}>
                        {r.description}
                      </div>
                      {r.reason && (
                        <div className="mt-0.5 truncate text-[11px] text-slate-500" title={r.reason}>
                          {t('modal.reason')}: {r.reason}
                        </div>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-3 text-center">
                      <button
                        type="button"
                        data-testid="audit-row-eye"
                        onClick={() => setDetailRow(r)}
                        title={t('actions.viewDetails')}
                        className="inline-flex items-center justify-center rounded-lg border border-indigo-200 bg-indigo-50 p-1.5 text-[#4C3890] transition hover:bg-[#4C3890] hover:text-white"
                      >
                        <Eye className="h-4 w-4" />
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* الترقيم والصفحات */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs font-bold text-slate-600 shadow-2xs">
        <span>{t('actions.pageOf', { page, totalPages, total })}</span>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-slate-700 transition hover:bg-slate-50 disabled:opacity-40"
          >
            {t('actions.prevPage')}
          </button>
          <button
            type="button"
            disabled={page >= totalPages}
            onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-slate-700 transition hover:bg-slate-50 disabled:opacity-40"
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
