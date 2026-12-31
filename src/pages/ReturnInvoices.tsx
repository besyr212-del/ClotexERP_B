import { useCallback, useEffect, useRef, useState } from 'react';
import { Ban, CheckCircle2, Eye, Loader2, Pencil, Plus, Search, SlidersHorizontal, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { RowActionsMenu, type RowActionItem } from '../components/common/RowActionsMenu';
import { ReturnDrawer } from '../components/invoices/ReturnDrawer';
import { entryFieldClass, entryLabelClass, SalesLineSheet } from '../components/invoices/SalesEntryLayout';
import { formatNumber } from '../components/invoices/StatementView';
import { useToast } from '../components/NonBlockingToast';
import { fetchMe, type AuthUser } from '../lib/api/authApi';
import { ApiRequestError } from '../lib/api/client';
import { cancelReturn, confirmReturn, deleteReturn, listReturns, type ReturnInvoice, type ReturnListCounts, type ReturnStatus, type ReturnType } from '../lib/api/returnsApi';
import { arDocumentStatus } from '../lib/i18n/arTerminology';
import { clampPageToTotal } from '../lib/invoiceListHelpers';
import { labelReturnType, originalInvoiceLabel } from '../lib/invoices/returnDocument';
import { useLiveRefresh } from '../lib/liveSync';
import { useScreenPage, useScreenState } from '../lib/navState';
import { canPriceUser } from '../lib/priceAccess';

const PAGE_SIZE = 20;
const TABS = [
  { status: '', count: 'all', label: 'view.tabAll' },
  { status: 'DRAFT', count: 'drafts', label: 'view.tabDrafts' },
  { status: 'CONFIRMED', count: 'confirmed', label: 'view.tabConfirmed' },
  { status: 'CANCELLED', count: 'cancelled', label: 'view.tabCancelled' },
] as const satisfies readonly { status: '' | ReturnStatus; count: keyof ReturnListCounts; label: string }[];

const STATUS_CLS: Record<ReturnStatus, string> = {
  DRAFT: 'bg-amber-50 text-amber-800',
  CONFIRMED: 'bg-emerald-50 text-emerald-800',
  CANCELLED: 'bg-[#F4F3F8] text-[#68657A]',
};

export const ReturnInvoices = () => {
  const { t } = useTranslation('returns');
  const { showToast } = useToast();
  const navigate = useNavigate();
  const [urlParams, setUrlParams] = useSearchParams();
  const [me, setMe] = useState<AuthUser | null>(null);
  useEffect(() => { void fetchMe().then(setMe).catch(() => setMe(null)); }, []);
  // مبالغ المرتجعات مالية: لا تظهر لمن لا يملك التسعير/الاعتماد (محاسب أو مدير).
  const showMoney = canPriceUser(me, 'sales.returns');

  const [rows, setRows] = useState<ReturnInvoice[]>([]);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<ReturnListCounts | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState(false);

  const [search, setSearch] = useScreenState<string>('returns_search', () => urlParams.get('search') ?? '');
  const [status, setStatus] = useScreenState<'' | ReturnStatus>('returns_status', '');
  const [type, setType] = useScreenState<'' | ReturnType>('returns_type', '');
  const [dateFrom, setDateFrom] = useScreenState<string>('returns_from', '');
  const [dateTo, setDateTo] = useScreenState<string>('returns_to', '');
  const [page, setPage] = useScreenPage('returns_page', 1);
  const [filtersOpen, setFiltersOpen] = useScreenState<boolean>('returns_filters', false);
  const activeFilters = [type, dateFrom, dateTo].filter(Boolean).length;

  /** المرتجع المفتوح يبقى في الرابط، فتفتحه روابط الكشوف والقيود مباشرة. */
  const openId = urlParams.get('open');
  const openReturn = (id: string | null) => setUrlParams((prev) => {
    const next = new URLSearchParams(prev);
    if (id) next.set('open', id); else next.delete('open');
    return next;
  }, { replace: true });

  const [cancelTarget, setCancelTarget] = useState<ReturnInvoice | null>(null);
  const [cancelReason, setCancelReason] = useState('');

  // آخر طلب فقط يُعرض: ردّ أقدم وصل متأخراً لا يكتب فوق النتيجة الحالية.
  const requestSeq = useRef(0);
  const load = useCallback(async (silent = false) => {
    const seq = ++requestSeq.current;
    if (!silent) setLoading(true);
    try {
      const res = await listReturns({
        search: search.trim() || undefined, type: type || undefined, status: status || undefined,
        dateFrom: dateFrom || undefined, dateTo: dateTo || undefined, page, pageSize: PAGE_SIZE,
      });
      if (seq !== requestSeq.current) return;
      setRows(res.data);
      setTotal(res.total);
      if (res.counts) setCounts(res.counts);
      setLoadError('');
      const clamped = clampPageToTotal(page, res.total, PAGE_SIZE);
      if (clamped !== page) setPage(clamped);
    } catch (e) {
      if (seq !== requestSeq.current || silent) return;
      setLoadError(e instanceof ApiRequestError ? e.message : t('errors.loadFailed'));
      setRows([]);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [search, type, status, dateFrom, dateTo, page, setPage, t]);
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 250);
    return () => window.clearTimeout(timer);
  }, [load]);
  useLiveRefresh(['sales', 'purchases', 'inventory', 'accounts'], useCallback(() => load(true), [load]));

  /** ينفّذ إجراءً على مرتجع ويعرض نتيجته. true عند النجاح. */
  const run = async (action: () => Promise<unknown>, done: string, failure: string) => {
    if (busy) return false;
    setBusy(true);
    try {
      await action();
      showToast({ type: 'success', message: done });
      return true;
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : failure });
      return false;
    } finally {
      setBusy(false);
      void load(true);
    }
  };

  const confirmDraft = async (id: string) => {
    if (await run(() => confirmReturn(id), t('toast.confirmedSuccess'), t('errors.confirmFailed'))) openReturn(null);
  };
  const deleteDraft = async (id: string) => {
    if (window.confirm(t('view.deleteConfirm'))) await run(() => deleteReturn(id), t('view.deleted'), t('view.deleteFailed'));
  };
  /** تعديل مرتجع مؤكد: يُلغى (فيُعكس المخزون والقيد) ثم تُفتح مسودة جديدة بنفس البيانات لتصحيحها وتأكيدها. */
  const revise = async (id: string) => {
    if (!window.confirm(t('revise.confirm'))) return;
    if (await run(() => cancelReturn(id, t('revise.reason')), t('revise.cancelledForEdit'), t('errors.cancelFailed'))) navigate(`/invoices/returns/new?copy=${id}`);
  };
  const submitCancel = async () => {
    if (!cancelTarget) return;
    if (await run(() => cancelReturn(cancelTarget.id, cancelReason.trim() || null), t('toast.cancelledSuccess'), t('errors.cancelFailed'))) setCancelTarget(null);
  };

  const partyOf = (r: ReturnInvoice) => r.customer_name || r.supplier_name || '—';
  const actionsOf = (r: ReturnInvoice): RowActionItem[] => [
    { key: 'open', label: t('table.detailsTitle'), icon: Eye, onClick: () => openReturn(r.id) },
    ...(r.status === 'DRAFT' ? [
      { key: 'edit', label: t('revise.button'), icon: Pencil, to: `/invoices/returns/${r.id}/edit` },
      { key: 'confirm', label: t('view.confirm'), icon: CheckCircle2, disabled: busy, onClick: () => void confirmDraft(r.id) },
      { key: 'delete', label: t('view.delete'), icon: Trash2, danger: true, disabled: busy, onClick: () => void deleteDraft(r.id) },
    ] : []),
    ...(r.status === 'CONFIRMED' ? [
      // النسخة المعدّلة مستند جديد: من لا يرى الأسعار ينسخها بلا مبالغها
      ...(showMoney && !r.money_hidden ? [{ key: 'revise', label: t('revise.button'), icon: Pencil, disabled: busy, onClick: () => void revise(r.id) }] : []),
      { key: 'cancel', label: t('view.cancelReturn'), icon: Ban, danger: true, onClick: () => { setCancelReason(''); setCancelTarget(r); } },
    ] : []),
  ];
  const menuOf = (r: ReturnInvoice) => <RowActionsMenu items={actionsOf(r)} ariaLabel={`${t('table.colActions')} ${r.return_no}`} testId="return-row-menu" />;
  const badgeOf = (r: ReturnInvoice) => <span className={`inline-block whitespace-nowrap rounded-md px-2 py-0.5 text-xs font-bold ${STATUS_CLS[r.status]}`}>{arDocumentStatus(r.status)}</span>;
  const amountOf = (r: ReturnInvoice) => <bdi dir="ltr" className="whitespace-nowrap font-extrabold tabular-nums text-[#242333]">{formatNumber(Number(r.total_amount) || 0)} <span className="text-xs font-semibold text-[#68657A]">{r.currency_code}</span></bdi>;

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const pagerButton = 'min-h-11 rounded-[9px] border border-[#E5E3EB] bg-white px-4 font-bold text-[#242333] hover:bg-[#F8F8FA] disabled:opacity-40';

  return (
    <div className="mx-auto max-w-7xl space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-2xl font-bold text-[#242333]">{t('page.title')}</h2>
        {me && me.role !== 'viewer' && (
          <Link to="/invoices/returns/new" data-testid="return-new" className="inline-flex min-h-11 items-center gap-2 rounded-[9px] bg-[#54349A] px-4 text-sm font-bold text-white transition hover:bg-[#462A84]">
            <Plus className="h-4 w-4" /> {t('page.newReturn')}
          </Link>
        )}
      </div>

      <section className="rounded-xl border border-[#E5E3EB] bg-white">
        <div className="flex gap-2 p-3.5 pb-2.5">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#68657A]" />
            <input type="search" aria-label={t('filters.searchPlaceholder')} placeholder={t('filters.searchPlaceholder')} value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} className={`${entryFieldClass()} ps-9`} />
          </div>
          <button type="button" aria-expanded={filtersOpen} onClick={() => setFiltersOpen((open) => !open)} className={`inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-[9px] border px-3.5 text-sm font-bold ${activeFilters ? 'border-[#D9CEF0] bg-[#F1EDFA] text-[#54349A]' : 'border-[#E5E3EB] bg-white text-[#242333] hover:bg-[#F8F8FA]'}`}>
            <SlidersHorizontal className="h-4 w-4" /> {t('view.filter')}{activeFilters > 0 && ` (${activeFilters})`}
          </button>
        </div>
        {filtersOpen && (
          <div className="grid grid-cols-2 items-end gap-2.5 px-3.5 pb-2.5 md:grid-cols-4">
            <label className="min-w-0"><span className={entryLabelClass}>{t('view.from')}</span><input type="date" value={dateFrom} max={dateTo || undefined} onChange={(e) => { setDateFrom(e.target.value); setPage(1); }} className={entryFieldClass()} /></label>
            <label className="min-w-0"><span className={entryLabelClass}>{t('view.to')}</span><input type="date" value={dateTo} min={dateFrom || undefined} onChange={(e) => { setDateTo(e.target.value); setPage(1); }} className={entryFieldClass()} /></label>
            <label className="min-w-0">
              <span className={entryLabelClass}>{t('table.colType')}</span>
              <select value={type} onChange={(e) => { setType(e.target.value as '' | ReturnType); setPage(1); }} className={entryFieldClass()}>
                <option value="">{t('filters.allTypes')}</option>
                <option value="SALES_RETURN">{t('labels.salesReturn')}</option>
                <option value="PURCHASE_RETURN">{t('labels.purchaseReturn')}</option>
              </select>
            </label>
            {activeFilters > 0 && <button type="button" onClick={() => { setType(''); setDateFrom(''); setDateTo(''); setPage(1); }} className="min-h-11 rounded-[9px] text-sm font-bold text-[#54349A] hover:bg-[#F8F8FA]">{t('view.clear')}</button>}
          </div>
        )}
        <div role="group" aria-label={t('table.colStatus')} data-testid="return-tabs" className="flex gap-1 overflow-x-auto border-b border-[#E5E3EB] px-2">
          {TABS.map((tab) => {
            const active = status === tab.status;
            return (
              <button key={tab.count} type="button" aria-pressed={active} data-testid={`return-tab-${tab.count}`} onClick={() => { setStatus(tab.status); setPage(1); }} className={`-mb-px inline-flex min-h-11 shrink-0 items-center gap-1.5 border-b-2 px-2.5 text-sm font-bold ${active ? 'border-[#54349A] text-[#54349A]' : 'border-transparent text-[#68657A] hover:text-[#242333]'}`}>
                {t(tab.label)}
                {counts && <span className={`min-w-6 rounded-full px-1.5 text-center text-xs leading-5 tabular-nums ${active ? 'bg-[#54349A] text-white' : 'bg-[#F4F3F8] text-[#4C495E]'}`}>{counts[tab.count]}</span>}
              </button>
            );
          })}
        </div>

        {loadError ? (
          <div className="flex items-center justify-between gap-3 bg-rose-50 px-3.5 py-2 text-sm font-bold text-rose-700">
            <span className="min-w-0 break-words">{loadError}</span>
            <button type="button" onClick={() => void load()} className="min-h-11 shrink-0 underline underline-offset-4">{t('view.retry')}</button>
          </div>
        ) : rows.length === 0 ? (
          <p className="flex items-center justify-center gap-2 px-4 py-12 text-sm font-semibold text-[#68657A]">{loading ? <><Loader2 className="h-4 w-4 animate-spin" /> {t('table.loading')}</> : t('table.noReturns')}</p>
        ) : (
          <div aria-busy={loading} className={loading ? 'opacity-60 transition-opacity' : ''}>
            <ul className="divide-y divide-[#E5E3EB] md:hidden">
              {rows.map((r) => (
                <li key={r.id} className="relative flex items-start gap-1 px-3.5 py-3">
                  <button type="button" data-testid="return-card" aria-label={`${t('table.detailsTitle')} ${r.return_no}`} onClick={() => openReturn(r.id)} className="absolute inset-0" />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="break-words font-bold leading-snug text-[#242333]"><bdi>{partyOf(r)}</bdi></div>
                    <div className="break-words text-sm text-[#68657A]"><bdi dir="ltr" className="font-bold text-[#54349A]">{r.return_no}</bdi> · <bdi dir="ltr">{r.return_date.slice(0, 10)}</bdi></div>
                    <div className="text-sm text-[#68657A]">{labelReturnType(r.return_type)} · <bdi dir="ltr">{originalInvoiceLabel(r)}</bdi></div>
                    {badgeOf(r)}
                  </div>
                  {showMoney && !r.money_hidden && <div className="shrink-0 text-lg leading-snug">{amountOf(r)}</div>}
                  <div className="relative -me-1.5 shrink-0">{menuOf(r)}</div>
                </li>
              ))}
            </ul>
            <div className="hidden overflow-x-auto md:block">
              <table className="w-full text-start text-sm" data-testid="return-table">
                <thead>
                  <tr className="bg-[#F8F8FA] text-[13px] text-[#68657A] [&>th]:px-3.5 [&>th]:py-2.5 [&>th]:text-start [&>th]:font-bold">
                    <th>{t('table.colReturnNo')}</th>
                    <th>{t('table.colCustomerSupplier')}</th>
                    <th>{t('table.colType')}</th>
                    <th>{t('table.colOriginalInvoice')}</th>
                    {showMoney && <th>{t('table.colTotal')}</th>}
                    <th>{t('table.colStatus')}</th>
                    <th><span className="sr-only">{t('table.colActions')}</span></th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id} data-testid="return-row" data-nav-noopen="" onClick={() => openReturn(r.id)} className="cursor-pointer border-t border-[#E5E3EB] hover:bg-[#F8F8FA] [&>td]:px-3.5 [&>td]:py-2">
                      <td className="whitespace-nowrap">
                        <button type="button" aria-label={`${t('table.detailsTitle')} ${r.return_no}`} className="block font-bold text-[#54349A] hover:underline"><bdi dir="ltr">{r.return_no}</bdi></button>
                        <bdi dir="ltr" className="text-xs text-[#68657A]">{r.return_date.slice(0, 10)}</bdi>
                      </td>
                      <td className="min-w-[160px] break-words font-bold text-[#242333]"><bdi>{partyOf(r)}</bdi></td>
                      <td className="whitespace-nowrap">{labelReturnType(r.return_type)}</td>
                      <td className="whitespace-nowrap font-semibold"><bdi dir="ltr">{originalInvoiceLabel(r)}</bdi></td>
                      {showMoney && <td className="text-base">{r.money_hidden ? '—' : amountOf(r)}</td>}
                      <td>{badgeOf(r)}</td>
                      <td onClick={(e) => e.stopPropagation()} className="cursor-default text-end">{menuOf(r)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
        {totalPages > 1 && (
          <div className="flex items-center justify-between gap-2 border-t border-[#E5E3EB] px-3.5 py-2 text-sm">
            <button type="button" disabled={page <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))} className={pagerButton}>{t('pagination.prev')}</button>
            <span className="font-semibold tabular-nums text-[#68657A]"><bdi dir="ltr">{page} / {totalPages}</bdi> · {total}</span>
            <button type="button" disabled={page >= totalPages || loading} onClick={() => setPage((p) => p + 1)} className={pagerButton}>{t('pagination.next')}</button>
          </div>
        )}
      </section>

      {openId && <ReturnDrawer key={openId} returnId={openId} showMoney={showMoney} busy={busy} onClose={() => openReturn(null)} onConfirm={(id) => void confirmDraft(id)} onRevise={(id) => void revise(id)} />}

      {cancelTarget && (
        <SalesLineSheet title={`${t('cancelModal.title')} ${cancelTarget.return_no}`} testId="return-cancel-sheet" doneLabel={t('cancelModal.confirmCancel')} doneDisabled={busy} onDone={() => void submitCancel()} onClose={() => setCancelTarget(null)}>
          <p className="mb-3 text-sm text-[#242333]">{t('cancelModal.warning')}</p>
          <label className="block"><span className={entryLabelClass}>{t('cancelModal.reasonLabel')}</span><textarea data-autofocus rows={3} value={cancelReason} onChange={(e) => setCancelReason(e.target.value)} className={entryFieldClass()} /></label>
        </SalesLineSheet>
      )}
    </div>
  );
};
