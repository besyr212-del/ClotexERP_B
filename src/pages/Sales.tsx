import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Ban, BookmarkPlus, CheckCircle2, FileText, Loader2, Pencil, Plus, Search, Send, SlidersHorizontal, Tags, Trash2, Undo2, UserRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useSearchParams } from 'react-router-dom';
import { RowActionsMenu, type RowActionItem } from '../components/common/RowActionsMenu';
import { WORKFLOW_ROW_CLS, WorkflowStateBadge, workflowStateLabel, type SalesWorkflowState } from '../components/common/PricingState';
import { SalesInvoiceDrawer, type SalesDrawerMode } from '../components/invoices/SalesInvoiceDrawer';
import { entryFieldClass, entryLabelClass, SalesLineSheet } from '../components/invoices/SalesEntryLayout';
import { formatNumber } from '../components/invoices/StatementView';
import { useUnitLabels } from '../components/inventory/RollEntry';
import { useToast } from '../components/NonBlockingToast';
import { fetchMe, type AuthUser } from '../lib/api/authApi';
import { canAccessRoute } from '../lib/permissionNav';
import { listCashboxes } from '../lib/api/cashboxesApi';
import { ApiRequestError } from '../lib/api/client';
import {
  confirmSalesInvoice,
  deleteSalesInvoice,
  getSalesInvoice,
  listSalesInvoices,
  voidSalesInvoice,
  type PendingCut,
  type SalesListCounts,
} from '../lib/api/salesInvoicesApi';
import { adoptDraftSale, recallReservation, sendToAccounting } from '../lib/api/stockReservationsApi';
import { arDocumentStatus, arInvoicePaymentStatusTable } from '../lib/i18n/arTerminology';
import { displayStoredInvoiceNo, mapSalesListRowToInvoice, type ListedSaleInvoice } from '../lib/invoiceDbMappers';
import { clampPageToTotal, shouldOpenDeepLinkInvoice } from '../lib/invoiceListHelpers';
import { useLiveRefresh } from '../lib/liveSync';
import { useScreenPage, useScreenState } from '../lib/navState';
import { canPriceUser, canSeeFinanceUser } from '../lib/priceAccess';
import { sendTelegramSalesInvoiceById } from '../lib/telegramSendById';

const PAGE_SIZE = 50;

/** تبويبات القائمة، وكل تبويب يعرف عدده من استجابة الجدول نفسها. */
const TABS = [
  { view: 'ALL', count: 'all' },
  { view: 'NEEDS_PRICING', count: 'needsPricing' },
  { view: 'AWAITING_APPROVAL', count: 'awaitingApproval' },
  { view: 'DRAFTS', count: 'drafts' },
  { view: 'CONFIRMED', count: 'confirmed' },
  { view: 'VOIDED', count: 'voided' },
] as const satisfies readonly { view: string; count: keyof SalesListCounts }[];
const DRAFT_STATES: SalesWorkflowState[] = ['DRAFT', 'RESERVED', 'SENT', 'PROCESSING', 'PRICED', 'DELIVERED'];

/** العرض المختار: تبويب، أو حالة مسودة محددة من الفلترة. واحد دائماً، فلا يتناقض فلتران. */
type View = (typeof TABS)[number]['view'] | `STATE:${SalesWorkflowState}`;

const viewQuery = (view: View): { documentStatus?: string; workflowState?: string } => {
  if (view.startsWith('STATE:')) return { workflowState: view.slice(6) };
  switch (view) {
    case 'DRAFTS': return { documentStatus: 'DRAFT' };
    case 'CONFIRMED':
    case 'VOIDED': return { documentStatus: view };
    case 'NEEDS_PRICING':
    case 'AWAITING_APPROVAL': return { workflowState: view };
    default: return {};
  }
};

/** اختصارات الوصول السريع والرئيسية: ?doc=DRAFT|CONFIRMED|VOIDED و?wf=NEEDS_PRICING|<حالة سير>. */
const viewFromUrl = (params: URLSearchParams): View | null => {
  const wf = params.get('wf');
  if (wf === 'NEEDS_PRICING' || wf === 'AWAITING_APPROVAL') return wf;
  if (wf === 'APPROVED') return 'CONFIRMED';
  if (wf && DRAFT_STATES.includes(wf as SalesWorkflowState)) return `STATE:${wf as SalesWorkflowState}`;
  const doc = params.get('doc');
  return doc === 'DRAFT' ? 'DRAFTS' : doc === 'CONFIRMED' || doc === 'VOIDED' ? doc : null;
};

const Amount = ({ value, currency, className = '' }: { value: number; currency?: string; className?: string }) => (
  <bdi dir="ltr" className={`whitespace-nowrap tabular-nums ${className}`}>{formatNumber(value)} <span className="text-xs font-semibold text-[#68657A]">{currency || 'USD'}</span></bdi>
);

/** قص بلا سعر ضمن «مطلوب تسعيرها»: يفتح شاشة تسعير القص نفسها. */
const PendingCuts = ({ cuts }: { cuts: PendingCut[] }) => {
  const { t } = useTranslation('salesList');
  const units = useUnitLabels();
  return (
    <section data-testid="sales-pending-cuts" className="border-b border-[#E5E3EB]">
      <h3 className="bg-[#F8F8FA] px-3.5 py-2 text-[13px] font-bold text-[#68657A]">{t('cuts.title')} ({cuts.length})</h3>
      <ul className="divide-y divide-[#E5E3EB]">
        {cuts.map((cut) => (
          <li key={cut.id} data-testid="sales-pending-cut" className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-3.5 py-2.5 text-sm">
            <div className="min-w-0 flex-1 basis-40">
              <div className="break-words font-bold text-[#242333]"><bdi>{cut.partyName || '-'}</bdi></div>
              <div className="break-words text-[#68657A]"><bdi dir="ltr" className="font-bold text-[#54349A]">{cut.no}</bdi> · <bdi dir="ltr">{cut.date}</bdi> · <bdi>{cut.materials}</bdi></div>
            </div>
            <div className="shrink-0 text-end font-extrabold text-[#242333]">
              {[[cut.meters, units[0]], [cut.kg, units[1]]].filter(([qty]) => Number(qty) > 0).map(([qty, unit]) => <div key={unit} className="whitespace-nowrap"><bdi dir="ltr" className="tabular-nums">{formatNumber(Number(qty))}</bdi> {unit}</div>)}
              {cut.kind === 'CUT_DISPATCH' && <div className="text-xs font-semibold text-[#68657A]">{t('cuts.pieces', { n: cut.pieces })}</div>}
            </div>
            <Link to={cut.href} className="inline-flex min-h-11 shrink-0 items-center gap-1 whitespace-nowrap rounded-[8px] bg-[#54349A] px-3 text-[13px] font-bold text-white hover:bg-[#462A84] md:min-h-9">
              <Tags className="h-3.5 w-3.5" /> {t('cuts.price')}
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
};

/** شارة واحدة للمستند (المسودة بحالة سيرها)، ومعها حالة الدفع للمؤكدة فقط لأنها بلا معنى قبل التأكيد. */
const StatusBadges = ({ invoice, showMoney }: { invoice: ListedSaleInvoice; showMoney: boolean }) => {
  const doc = invoice.documentStatus ?? '';
  const pay = invoice.paymentStatus ?? invoice.status;
  const badge = 'inline-block whitespace-nowrap rounded-md px-2 py-0.5 text-xs font-bold';
  return (
    <span className="inline-flex flex-wrap items-center gap-1 [&>[data-testid=workflow-state]]:mt-0">
      {doc === 'DRAFT' && invoice.workflowState
        ? <WorkflowStateBadge state={invoice.workflowState} />
        : <span className={`${badge} ${doc === 'CONFIRMED' ? 'bg-emerald-50 text-emerald-800' : 'bg-[#F4F3F8] text-[#68657A]'}`}>{arDocumentStatus(doc)}</span>}
      {showMoney && doc === 'CONFIRMED' && (
        <span className={`${badge} ${pay === 'paid' ? 'bg-emerald-50 text-emerald-700' : pay === 'partial' ? 'bg-amber-50 text-amber-800' : 'bg-rose-50 text-rose-700'}`}>{arInvoicePaymentStatusTable(pay)}</span>
      )}
    </span>
  );
};

export const Sales = () => {
  const { t } = useTranslation('salesList');
  const { t: tInv } = useTranslation('invoices');
  const { showToast } = useToast();
  const location = useLocation();
  const [urlParams] = useSearchParams();
  const [me, setMe] = useState<AuthUser | null>(null);
  useEffect(() => { void fetchMe().then(setMe).catch(() => setMe(null)); }, []);
  // من لا يملك التسعير لا يرى الأعمدة المالية ولا تبويب التسعير.
  const showMoney = canPriceUser(me, 'sales.invoices');
  const canCustomerFinance = canSeeFinanceUser(me, 'customers');

  const [rows, setRows] = useState<ListedSaleInvoice[]>([]);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<SalesListCounts | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [search, setSearch] = useScreenState<string>('sales_search', '');
  const [view, setView] = useScreenState<View>('sales_view', () => viewFromUrl(urlParams) ?? 'ALL');
  const [dateFrom, setDateFrom] = useScreenState<string>('sales_from', '');
  const [dateTo, setDateTo] = useScreenState<string>('sales_to', '');
  const [page, setPage] = useScreenPage('sales_page', 1);
  const [filtersOpen, setFiltersOpen] = useScreenState<boolean>('sales_filters', false);
  const draftState = view.startsWith('STATE:') ? view.slice(6) : '';
  const activeFilters = [dateFrom, dateTo, draftState].filter(Boolean).length;

  const [drawer, setDrawer] = useState<{ id: string; mode: SalesDrawerMode } | null>(null);
  const deepInvoice = urlParams.get('invoice');
  const [seenDeepInvoice, setSeenDeepInvoice] = useScreenState<string>('sales_deep_seen', '');

  const [pendingCuts, setPendingCuts] = useState<PendingCut[]>([]);
  const [cashboxOptions, setCashboxOptions] = useState<{ id: string; name: string; code: string }[]>([]);
  const [confirmCashboxId, setConfirmCashboxId] = useState('');
  const [confirmTargetId, setConfirmTargetId] = useState<string | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [telegramBusyId, setTelegramBusyId] = useState<string | null>(null);

  const pickView = (next: View) => { setView(next); setPage(1); };

  // رابط جديد والشاشة مفتوحة (إشعار أو اختصار) يُطبَّق أيضاً، والرجوع للشاشة لا يعيد فتح فاتورة أُغلقت.
  const appliedKey = useRef(location.key);
  useEffect(() => {
    const newLink = appliedKey.current !== location.key;
    appliedKey.current = location.key;
    if (newLink) {
      const linked = viewFromUrl(urlParams);
      if (linked) { setView(linked); setPage(1); }
    }
    if (deepInvoice && (newLink || shouldOpenDeepLinkInvoice(deepInvoice, seenDeepInvoice))) {
      setDrawer({ id: deepInvoice, mode: 'auto' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key]);

  const closeDrawer = () => {
    if (drawer && drawer.id === deepInvoice) setSeenDeepInvoice(drawer.id);
    setDrawer(null);
  };

  // آخر طلب فقط يُعرض: ردّ أقدم وصل متأخراً لا يكتب فوق نتيجة البحث أو التبويب الحالي.
  const requestSeq = useRef(0);
  const load = useCallback(async (silent = false) => {
    const seq = ++requestSeq.current;
    if (!silent) setLoading(true);
    try {
      const res = await listSalesInvoices({
        search: search.trim() || undefined,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        ...viewQuery(view),
        page,
        pageSize: PAGE_SIZE,
      });
      if (seq !== requestSeq.current) return;
      setRows(res.rows.map(mapSalesListRowToInvoice));
      setTotal(res.total);
      setPendingCuts(res.pendingCuts ?? []);
      if (res.counts) setCounts(res.counts);
      setLoadError(null);
      // إذا نقص العدد وصارت الصفحة بعد الأخيرة ننتقل للأخيرة بدل قائمة فارغة
      const clamped = clampPageToTotal(page, res.total, PAGE_SIZE);
      if (clamped !== page) setPage(clamped);
    } catch (e) {
      if (seq !== requestSeq.current || silent) return;
      setLoadError(e instanceof Error ? e.message : tInv('list.loadFailed'));
      setRows([]);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [search, dateFrom, dateTo, view, page, setPage, tInv]);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 280);
    return () => window.clearTimeout(timer);
  }, [load]);
  useLiveRefresh(['sales', 'pricing', 'reservations', 'inventory'], useCallback(() => load(true), [load]));

  useEffect(() => {
    void listCashboxes({ active: true })
      .then((res) => setCashboxOptions(res.data.map(({ id, name, code }) => ({ id, name, code }))))
      .catch(() => setCashboxOptions([]));
  }, []);

  const runReservationAction = async (fn: () => Promise<string>) => {
    try {
      showToast({ type: 'success', message: await fn() });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('failed') });
    }
    void load();
  };

  const runConfirm = async (id: string, cashboxId?: string | null) => {
    await confirmSalesInvoice(id, cashboxId ? { cashboxId } : {});
    showToast({ type: 'success', message: tInv('list.confirmedSuccessSale') });
    setConfirmTargetId(null);
    setConfirmCashboxId('');
    void load();
  };

  const handleConfirm = async (id: string) => {
    if (
      !window.confirm(
        tInv('list.confirmPostInvoice'),
      )
    ) {
      return;
    }
    setConfirmBusy(true);
    try {
      const detail = await getSalesInvoice(id);
      const paid = Number(detail.data.header.paid_amount ?? 0) || 0;
      if (paid > 1e-4) {
        setConfirmTargetId(id);
        if (confirmCashboxId) {
          await runConfirm(id, confirmCashboxId);
        } else {
          showToast({
            type: 'warning',
            message: tInv('list.cashboxNeeded'),
          });
        }
        return;
      }
      await runConfirm(id);
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof ApiRequestError ? e.message : tInv('list.confirmFailed'),
      });
    } finally {
      setConfirmBusy(false);
    }
  };

  const handleConfirmWithCashbox = async () => {
    if (!confirmTargetId) return;
    if (!confirmCashboxId) {
      showToast({
        type: 'warning',
        message: tInv('list.cashboxNeeded'),
      });
      return;
    }
    setConfirmBusy(true);
    try {
      await runConfirm(confirmTargetId, confirmCashboxId);
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof ApiRequestError ? e.message : tInv('list.confirmFailed'),
      });
    } finally {
      setConfirmBusy(false);
    }
  };

  const handleDeleteDraft = async (id: string) => {
    if (
      !window.confirm(
        t('confirmDeleteDraft'),
      )
    ) {
      return;
    }
    try {
      await deleteSalesInvoice(id);
      showToast({ type: 'success', message: tInv('list.draftDeleted') });
      void load();
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof ApiRequestError ? e.message : tInv('list.deleteDraftFailed'),
      });
    }
  };

  const handleVoid = async (id: string) => {
    if (
      !window.confirm(
        tInv('list.confirmVoid'),
      )
    ) {
      return;
    }
    try {
      await voidSalesInvoice(id);
      showToast({ type: 'success', message: tInv('list.voided') });
      void load();
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof ApiRequestError ? e.message : tInv('list.voidFailed'),
      });
    }
  };

  const handleSendTelegram = async (invoiceId: string, partyName: string) => {
    setTelegramBusyId(invoiceId);
    try {
      await sendTelegramSalesInvoiceById(invoiceId, partyName);
      showToast({ type: 'success', message: tInv('list.telegramSent') });
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof Error ? e.message : tInv('list.telegramFailed'),
      });
    } finally {
      setTelegramBusyId(null);
    }
  };

  const customerPath = (invoice: ListedSaleInvoice) =>
    invoice.partyId && canCustomerFinance ? `/customers/statement?customerId=${encodeURIComponent(invoice.partyId)}` : null;

  const canReturn = me?.role !== 'viewer' && canAccessRoute(me, '/invoices/returns');
  const rowActions = (invoice: ListedSaleInvoice): RowActionItem[] => {
    const doc = invoice.documentStatus ?? '';
    const state = invoice.workflowState ?? '';
    const { id, reservationId } = invoice;
    const items: RowActionItem[] = [
      { key: 'stmt', label: t(doc === 'DRAFT' ? 'action.draftStatement' : 'action.statement'), icon: FileText, to: `/invoices/statement/${id}` },
    ];
    const customer = customerPath(invoice);
    if (customer) items.push({ key: 'customer', label: t('action.customer'), icon: UserRound, to: customer });
    if (doc === 'DRAFT') {
      // بيع مباشر بلا سعر حالته «بانتظار التسعير» بلا حجز: يُحوَّل إلى حجز مثل المسودة العادية
      if (state === 'DRAFT' || (state === 'SENT' && !reservationId)) {
        items.push(
          { key: 'adopt', label: t('action.adopt'), icon: BookmarkPlus, testId: 'adopt-btn', onClick: () => void runReservationAction(async () => t('done.adopt', { no: (await adoptDraftSale(id, false)).reservationNo })) },
          { key: 'adopt-send', label: t('action.adoptSend'), icon: Send, testId: 'adopt-send-btn', onClick: () => void runReservationAction(async () => { const r = await adoptDraftSale(id, true); if (r.warning) showToast({ type: 'warning', message: r.warning }); return t('done.adoptSend', { no: r.reservationNo }); }) },
        );
      }
      if (reservationId && state === 'RESERVED') {
        items.push({ key: 'send', label: t('action.send'), icon: Send, testId: 'send-btn', onClick: () => void runReservationAction(async () => { const r = await sendToAccounting(reservationId); if (r.warning) showToast({ type: 'warning', message: r.warning }); return t('done.send'); }) });
      }
      if (reservationId && ['SENT', 'PROCESSING', 'PRICED'].includes(state)) {
        items.push({ key: 'recall', label: t('action.recall'), icon: Undo2, testId: 'recall-btn', onClick: () => void runReservationAction(async () => t((await recallReservation(reservationId)).mode === 'DIRECT' ? 'done.recall' : 'done.recallAsked')) });
      }
      items.push(
        { key: 'edit', label: t('action.edit'), icon: Pencil, to: `/invoices/sales/${id}/edit` },
        { key: 'confirm', label: t('action.confirm'), icon: CheckCircle2, disabled: confirmBusy, onClick: () => void handleConfirm(id) },
        { key: 'delete', label: t('action.deleteDraft'), icon: Trash2, danger: true, onClick: () => void handleDeleteDraft(id) },
      );
    } else if (doc === 'CONFIRMED') {
      const sending = telegramBusyId === id;
      items.push(
        { key: 'edit', label: t('action.edit'), icon: Pencil, to: `/invoices/sales/${id}/edit` },
        { key: 'telegram', label: t(sending ? 'action.sending' : 'action.telegram'), icon: Send, disabled: sending, onClick: () => void handleSendTelegram(id, invoice.partyLabel || '-') },
        ...(canReturn ? [{ key: 'return', label: t('action.return'), icon: Undo2, testId: 'return-btn', to: `/invoices/returns/new?invoice=${id}` }] : []),
        { key: 'void', label: t('action.void'), icon: Ban, danger: true, onClick: () => void handleVoid(id) },
      );
    }
    return items;
  };

  const invoiceNoOf = (invoice: ListedSaleInvoice) => displayStoredInvoiceNo(invoice.invoiceNumber);
  const menuOf = (invoice: ListedSaleInvoice) => (
    <RowActionsMenu items={rowActions(invoice)} ariaLabel={t('menu', { no: invoiceNoOf(invoice) })} testId={`sales-row-menu-${invoice.id}`} />
  );
  const totalOf = (invoice: ListedSaleInvoice, className = '') =>
    invoice.documentStatus === 'DRAFT' && invoice.totalAmount === 0
      ? <span className="text-sm font-bold text-orange-700">{t('unpriced')}</span>
      : (
        <span className="inline-flex flex-col">
          <Amount value={invoice.totalAmount} currency={invoice.currency} className={`font-extrabold text-[#242333] ${className}`} />
          {(invoice.returnedAmount ?? 0) > 0 && <span className="text-xs font-bold text-rose-700">{t('returned')} <bdi dir="ltr" className="tabular-nums">−{formatNumber(invoice.returnedAmount ?? 0)}</bdi></span>}
        </span>
      );
  const owes = (invoice: ListedSaleInvoice) => invoice.documentStatus === 'CONFIRMED' && invoice.remainingAmount > 0.005;
  const reservationOf = (invoice: ListedSaleInvoice) => invoice.reservationNo && (
    <span className="block text-xs text-[#68657A]" data-testid="sent-info">
      <Link onClick={(e) => e.stopPropagation()} className="font-bold text-[#54349A] hover:underline" to={`/inventory/reservations?open=${invoice.reservationId}`}>{t('reservation', { no: invoice.reservationNo })}</Link>
      {invoice.sentAt && ['SENT', 'PROCESSING', 'PRICED', 'DELIVERED'].includes(invoice.workflowState ?? '') && (
        <> · {t('sentBy', { at: new Date(invoice.sentAt).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }) })}{invoice.sentByName && <> · <bdi>{invoice.sentByName}</bdi></>}</>
      )}
    </span>
  );

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const rangeStart = total === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const pagerButton = 'min-h-11 rounded-[9px] border border-[#E5E3EB] bg-white px-4 font-bold text-[#242333] hover:bg-[#F8F8FA] disabled:opacity-40';

  return (
    <div className="mx-auto max-w-7xl space-y-3.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-2xl font-bold text-[#242333]">{t('title')}</h2>
        {me && me.role !== 'viewer' && (
          <Link to="/invoices/sales/new" className="inline-flex min-h-11 items-center gap-2 rounded-[9px] bg-[#54349A] px-4 text-sm font-bold text-white transition hover:bg-[#462A84]">
            <Plus className="h-4 w-4" /> {t('new')}
          </Link>
        )}
      </div>

      <section className="rounded-xl border border-[#E5E3EB] bg-white">
        <div className="flex gap-2 p-3.5 pb-2.5">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute start-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#68657A]" />
            <input
              type="search"
              data-testid="sales-search"
              aria-label={t('search')}
              placeholder={t('search')}
              value={search}
              onChange={(e) => { setSearch(e.target.value); setPage(1); }}
              className={`${entryFieldClass()} ps-9`}
            />
          </div>
          <button
            type="button"
            data-testid="sales-filter-toggle"
            aria-expanded={filtersOpen}
            onClick={() => setFiltersOpen((open) => !open)}
            className={`inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-[9px] border px-3.5 text-sm font-bold ${activeFilters ? 'border-[#D9CEF0] bg-[#F1EDFA] text-[#54349A]' : 'border-[#E5E3EB] bg-white text-[#242333] hover:bg-[#F8F8FA]'}`}
          >
            <SlidersHorizontal className="h-4 w-4" /> {t('filter.open')}{activeFilters > 0 && ` (${activeFilters})`}
          </button>
        </div>

        {filtersOpen && (
          <div data-testid="sales-filters" className="grid grid-cols-2 items-end gap-2.5 px-3.5 pb-2.5 md:grid-cols-4">
            <label className="min-w-0"><span className={entryLabelClass}>{t('filter.from')}</span><input type="date" value={dateFrom} max={dateTo || undefined} onChange={(e) => { setDateFrom(e.target.value); setPage(1); }} className={entryFieldClass()} /></label>
            <label className="min-w-0"><span className={entryLabelClass}>{t('filter.to')}</span><input type="date" value={dateTo} min={dateFrom || undefined} onChange={(e) => { setDateTo(e.target.value); setPage(1); }} className={entryFieldClass()} /></label>
            <label className="min-w-0">
              <span className={entryLabelClass}>{t('filter.state')}</span>
              <select data-testid="sales-draft-state" value={draftState} onChange={(e) => pickView(e.target.value ? `STATE:${e.target.value as SalesWorkflowState}` : 'ALL')} className={entryFieldClass()}>
                <option value="">{t('filter.anyState')}</option>
                {DRAFT_STATES.map((state) => <option key={state} value={state}>{workflowStateLabel(state)}</option>)}
              </select>
            </label>
            {activeFilters > 0 && <button type="button" onClick={() => { setDateFrom(''); setDateTo(''); if (draftState) setView('ALL'); setPage(1); }} className="min-h-11 rounded-[9px] text-sm font-bold text-[#54349A] hover:bg-[#F8F8FA]">{t('filter.clear')}</button>}
          </div>
        )}

        <div role="group" aria-label={t('tabs')} data-testid="sales-tabs" className="flex gap-1 overflow-x-auto border-b border-[#E5E3EB] px-2">
          {TABS.filter((tab) => showMoney || tab.view !== 'NEEDS_PRICING').map((tab) => {
            const active = view === tab.view;
            return (
              <button
                key={tab.view}
                type="button"
                aria-pressed={active}
                data-testid={`sales-tab-${tab.view}`}
                onClick={() => pickView(tab.view)}
                className={`-mb-px inline-flex min-h-11 shrink-0 items-center gap-1.5 border-b-2 px-2.5 text-sm font-bold ${active ? 'border-[#54349A] text-[#54349A]' : 'border-transparent text-[#68657A] hover:text-[#242333]'}`}
              >
                {t(`tab.${tab.view}`)}
                {counts && <span className={`min-w-6 rounded-full px-1.5 text-center text-xs leading-5 tabular-nums ${active ? 'bg-[#54349A] text-white' : 'bg-[#F4F3F8] text-[#4C495E]'}`}>{counts[tab.count]}</span>}
              </button>
            );
          })}
        </div>

        {counts && counts.delivered > 0 && view !== 'STATE:DELIVERED' && (
          <button type="button" data-testid="sales-delivered-alert" onClick={() => pickView('STATE:DELIVERED')} className="block min-h-11 w-full bg-rose-50 px-3.5 text-start text-sm font-bold text-rose-800 underline-offset-4 hover:underline">
            {t('delivered', { n: counts.delivered })}
          </button>
        )}

        {loadError && (
          <div className="flex items-center justify-between gap-3 bg-rose-50 px-3.5 py-2 text-sm font-bold text-rose-700">
            <span className="min-w-0 break-words">{loadError}</span>
            <button type="button" onClick={() => void load()} disabled={loading} className="min-h-11 shrink-0 underline underline-offset-4 disabled:opacity-50">{t('retry')}</button>
          </div>
        )}

        {view === 'NEEDS_PRICING' && page === 1 && !loadError && pendingCuts.length > 0 && <PendingCuts cuts={pendingCuts} />}

        {rows.length === 0 ? (
          !loadError && !(view === 'NEEDS_PRICING' && pendingCuts.length > 0) && (
            <p className="flex items-center justify-center gap-2 px-4 py-12 text-sm font-semibold text-[#68657A]">
              {loading ? <><Loader2 className="h-4 w-4 animate-spin" /> {t('loading')}</> : t('empty')}
            </p>
          )
        ) : (
          <div aria-busy={loading} className={loading ? 'opacity-60 transition-opacity' : ''}>
            <ul className="divide-y divide-[#E5E3EB] md:hidden" data-testid="sales-cards">
              {rows.map((invoice) => (
                <li key={invoice.id} className="relative flex items-start gap-1 px-3.5 py-3">
                  <button
                    type="button"
                    data-testid="sales-card"
                    aria-label={t('open', { no: invoiceNoOf(invoice) })}
                    onClick={() => setDrawer({ id: invoice.id, mode: 'preview' })}
                    className="absolute inset-0"
                  />
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="break-words font-bold leading-snug text-[#242333]"><bdi>{invoice.partyLabel || '-'}</bdi></div>
                    <div className="text-sm text-[#68657A]"><bdi dir="ltr" className="font-bold text-[#54349A]">{invoiceNoOf(invoice)}</bdi> · <bdi dir="ltr">{invoice.date.slice(0, 10)}</bdi></div>
                    <StatusBadges invoice={invoice} showMoney={showMoney} />
                    <div className="relative w-fit">{reservationOf(invoice)}</div>
                  </div>
                  {showMoney && (
                    <div className="shrink-0 text-end">
                      {totalOf(invoice, 'text-lg leading-snug')}
                      {owes(invoice) && <div className="text-xs font-bold text-rose-700">{t('remaining')} <bdi dir="ltr" className="tabular-nums">{formatNumber(invoice.remainingAmount)}</bdi></div>}
                    </div>
                  )}
                  <div className="relative -me-1.5 shrink-0">{menuOf(invoice)}</div>
                </li>
              ))}
            </ul>

            <div className="hidden overflow-x-auto md:block">
              <table className="w-full text-start text-sm" data-testid="sales-table">
                <thead>
                  <tr className="bg-[#F8F8FA] text-[13px] text-[#68657A] [&>th]:px-3.5 [&>th]:py-2.5 [&>th]:text-start [&>th]:font-bold">
                    <th>{t('col.no')}</th>
                    <th>{t('col.customer')}</th>
                    {showMoney && <th>{t('col.total')}</th>}
                    {showMoney && <th>{t('col.remaining')}</th>}
                    <th>{t('col.status')}</th>
                    <th><span className="sr-only">{t('col.actions')}</span></th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((invoice) => (
                    <tr
                      key={invoice.id}
                      data-testid="sales-row"
                      data-nav-noopen=""
                      onClick={() => setDrawer({ id: invoice.id, mode: 'preview' })}
                      className={`cursor-pointer border-t border-[#E5E3EB] [&>td]:px-3.5 [&>td]:py-2 ${(invoice.workflowState && WORKFLOW_ROW_CLS[invoice.workflowState]) || 'hover:bg-[#F8F8FA]'}`}
                    >
                      <td className="whitespace-nowrap">
                        <button type="button" aria-label={t('open', { no: invoiceNoOf(invoice) })} className="block font-bold text-[#54349A] hover:underline"><bdi dir="ltr">{invoiceNoOf(invoice)}</bdi></button>
                        <bdi dir="ltr" className="text-xs text-[#68657A]">{invoice.date.slice(0, 10)}</bdi>
                      </td>
                      <td className="min-w-[160px] break-words font-bold text-[#242333]"><bdi>{invoice.partyLabel || '-'}</bdi></td>
                      {showMoney && <td className="text-base">{totalOf(invoice)}</td>}
                      {showMoney && <td>{invoice.documentStatus === 'CONFIRMED' ? <Amount value={invoice.remainingAmount} currency={invoice.currency} className={`font-bold ${owes(invoice) ? 'text-rose-700' : 'text-[#68657A]'}`} /> : <span className="text-[#68657A]">—</span>}</td>}
                      <td><StatusBadges invoice={invoice} showMoney={showMoney} />{reservationOf(invoice)}</td>
                      {/* بوابة القائمة تنقل نقراتها عبر شجرة React إلى الصف، فتُوقف هنا */}
                      <td onClick={(e) => e.stopPropagation()} className="cursor-default">
                        <div className="flex items-center justify-end gap-1.5">
                          {invoice.documentStatus === 'DRAFT' && showMoney && (
                            <button type="button" data-testid="sales-row-pricing" onClick={() => setDrawer({ id: invoice.id, mode: 'pricing' })} className="inline-flex min-h-9 items-center gap-1 whitespace-nowrap rounded-[8px] bg-[#54349A] px-3 text-[13px] font-bold text-white hover:bg-[#462A84]">
                              <Tags className="h-3.5 w-3.5" /> {t('action.pricing')}
                            </button>
                          )}
                          {menuOf(invoice)}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {(total > 0 || pendingCuts.length === 0) && <div data-testid="sales-pagination" className="flex flex-wrap items-center justify-between gap-2 border-t border-[#E5E3EB] px-3.5 py-2 text-sm text-[#68657A]">
          <span className="font-semibold tabular-nums">{t('range', { from: rangeStart, to: rangeStart ? rangeStart + rows.length - 1 : 0, total })}</span>
          {totalPages > 1 && (
            <div className="flex items-center gap-2">
              <button type="button" disabled={page <= 1 || loading} onClick={() => setPage((p) => Math.max(1, p - 1))} className={pagerButton}>{t('prev')}</button>
              <bdi dir="ltr" className="font-bold tabular-nums text-[#54349A]">{page} / {totalPages}</bdi>
              <button type="button" disabled={page >= totalPages || loading} onClick={() => setPage((p) => Math.min(totalPages, p + 1))} className={pagerButton}>{t('next')}</button>
            </div>
          )}
        </div>}
      </section>

      {drawer && (
        <SalesInvoiceDrawer
          key={`${drawer.id}-${drawer.mode}`}
          invoiceId={drawer.id}
          initialMode={drawer.mode}
          showMoney={showMoney}
          canEdit={Boolean(me && me.role !== 'viewer')}
          onClose={closeDrawer}
          onChanged={() => void load(true)}
          onConfirm={(id, cashboxId) => runConfirm(id, cashboxId)}
        />
      )}

      {confirmTargetId && (
        <SalesLineSheet
          title={tInv('list.cashboxModalTitle')}
          testId="sales-cashbox-sheet"
          doneLabel={tInv('list.confirmInvoiceButton')}
          doneDisabled={confirmBusy}
          onDone={() => void handleConfirmWithCashbox()}
          onClose={() => { setConfirmTargetId(null); setConfirmCashboxId(''); }}
        >
          <label className="block">
            <span className="mb-2 block text-sm text-[#68657A]">{tInv('list.cashboxModalBody')}</span>
            <select data-autofocus value={confirmCashboxId} onChange={(e) => setConfirmCashboxId(e.target.value)} className={entryFieldClass()}>
              <option value="">{tInv('payment.cashboxPlaceholder')}</option>
              {cashboxOptions.map((box) => <option key={box.id} value={box.id}>{box.name} ({box.code})</option>)}
            </select>
          </label>
          {cashboxOptions.length === 0 && <p className="mt-2 text-xs font-bold text-amber-700">{tInv('list.cashboxEmptyShort')}</p>}
        </SalesLineSheet>
      )}
    </div>
  );
};
