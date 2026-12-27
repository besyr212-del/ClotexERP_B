import React, { useCallback, useEffect, useState } from 'react';
import { useLiveRefresh } from '../lib/liveSync';
import { WorkflowStateBadge, WorkflowStateFilter, WorkflowCounters, WORKFLOW_ROW_CLS, type SalesWorkflowState } from '../components/common/PricingState';
import { useStore } from '../store/useStore';
import { Plus, Search, Filter, FileText, Pencil, CheckCircle2, Trash2, Ban, ArrowUpRight, Undo2, BookmarkPlus, Send } from 'lucide-react';
import { format } from 'date-fns';
import { ar } from 'date-fns/locale';
import { Link, useSearchParams } from 'react-router-dom';
import { adoptDraftSale, recallReservation, sendToAccounting } from '../lib/api/stockReservationsApi';
import {
  listSalesInvoices,
  getSalesInvoice,
  confirmSalesInvoice,
  deleteSalesInvoice,
  voidSalesInvoice,
} from '../lib/api/salesInvoicesApi';
import { listCashboxes } from '../lib/api/cashboxesApi';
import { displayStoredInvoiceNo, mapSalesListRowToInvoice, type ListedSaleInvoice } from '../lib/invoiceDbMappers';
import { arInvoicePaymentStatusTable, arDocumentStatus } from '../lib/i18n/arTerminology';
import { useToast } from '../components/NonBlockingToast';
import { ApiRequestError } from '../lib/api/client';
import { sendTelegramSalesInvoiceById } from '../lib/telegramSendById';
import { useTranslation } from 'react-i18next';
import { fetchMe, type AuthUser } from '../lib/api/authApi';
import { canPriceUser, canSeeFinanceUser } from '../lib/priceAccess';
import { SalesInvoicePricingPanel } from '../components/sales/SalesInvoicePricingPanel';
import { RowActionsMenu, type RowActionItem } from '../components/common/RowActionsMenu';
import { useScreenPage, useScreenState } from '../lib/navState';
import { clampPageToTotal, shouldOpenDeepLinkInvoice } from '../lib/invoiceListHelpers';

type DocFilter = '' | 'DRAFT' | 'CONFIRMED' | 'VOIDED';

const SALES_PAGE_SIZE = 50;

export const Sales = () => {
  const { t } = useTranslation('invoices');
  const { showToast } = useToast();
  const [me, setMe] = useState<AuthUser | null>(null);
  useEffect(() => { void fetchMe().then(setMe).catch(() => setMe(null)); }, []);
  // من لا يملك التسعير لا يرى الأعمدة المالية (إجمالي/مدفوع/متبقي/حالة الدفع).
  const showMoney = canPriceUser(me, 'sales.invoices');
  const { customers } = useStore();
  const [salesInvoices, setSalesInvoices] = useState<ListedSaleInvoice[]>([]);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<{ needsPricing: number; delivered: number }>({ needsPricing: 0, delivered: 0 });
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  // فلاتر من الرابط (اختصارات الوصول السريع): ?doc=DRAFT|CONFIRMED|VOIDED و?wf=NEEDS_PRICING|<حالة سير>
  const [urlParams] = useSearchParams();
  const urlDoc = urlParams.get('doc');
  const urlWf = urlParams.get('wf');
  const deepInvoice = urlParams.get('invoice');

  const [search, setSearch] = useScreenState<string>('sales_search', '');
  const [documentStatus, setDocumentStatus] = useScreenState<DocFilter>(
    'sales_doc',
    () => (urlDoc === 'DRAFT' || urlDoc === 'CONFIRMED' || urlDoc === 'VOIDED' ? urlDoc : ''),
  );
  const [pricingFilter, setPricingFilter] = useScreenState<'' | SalesWorkflowState | 'NEEDS_PRICING'>(
    'sales_wf',
    () => (urlWf ? (urlWf as SalesWorkflowState | 'NEEDS_PRICING') : ''),
  );
  const [page, setPage] = useScreenPage('sales_page', 1);

  const [cashboxOptions, setCashboxOptions] = useState<{ id: string; name: string; code: string }[]>([]);
  const [confirmCashboxId, setConfirmCashboxId] = useState('');
  const [confirmTargetId, setConfirmTargetId] = useState<string | null>(null);
  const [confirmBusy, setConfirmBusy] = useState(false);
  const [telegramBusyId, setTelegramBusyId] = useState<string | null>(null);
  const [pricingOpenId, setPricingOpenId] = useState<string | null>(null);
  const [deepInvoiceHeader, setDeepInvoiceHeader] = useState<ListedSaleInvoice | null>(null);
  const [dismissedDeepInvoice, setDismissedDeepInvoice] = useState<string | null>(null);

  const dismissDeepInvoice = useCallback(() => {
    if (deepInvoice) setDismissedDeepInvoice(deepInvoice);
    setDeepInvoiceHeader(null);
    setPricingOpenId(null);
  }, [deepInvoice]);

  const totalPages = Math.max(1, Math.ceil(total / SALES_PAGE_SIZE));
  const rangeStart = total === 0 ? 0 : (page - 1) * SALES_PAGE_SIZE + 1;
  const rangeEnd = total === 0 ? 0 : Math.min(total, (page - 1) * SALES_PAGE_SIZE + salesInvoices.length);

  const refresh = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await listSalesInvoices({
        search: search.trim() || undefined,
        page,
        pageSize: SALES_PAGE_SIZE,
        documentStatus: documentStatus || undefined,
        workflowState: pricingFilter || undefined,
      });
      setSalesInvoices(res.rows.map((row) => mapSalesListRowToInvoice(row as Record<string, unknown>)));
      setTotal(res.total);
      if (res.counts) setCounts(res.counts);
      const clamped = clampPageToTotal(page, res.total, SALES_PAGE_SIZE);
      if (clamped !== page) setPage(clamped);
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : t('list.loadFailed'));
      setSalesInvoices([]);
    } finally {
      setLoading(false);
    }
  }, [search, documentStatus, pricingFilter, page, setPage, t]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void refresh();
    }, 280);
    return () => window.clearTimeout(timer);
  }, [refresh]);

  // تحديث حيّ صامت: يبقى على نفس الصفحة ولا يمسح الشاشة ولا ما يكتبه المحاسب بلوحة التسعير،
  // وإذا نقص العدد وصارت الصفحة الحالية بعد الأخيرة ينتقل للأخيرة بدل قائمة فارغة.
  const silentRefresh = useCallback(async () => {
    try {
      const res = await listSalesInvoices({
        search: search.trim() || undefined,
        page,
        pageSize: SALES_PAGE_SIZE,
        documentStatus: documentStatus || undefined,
        workflowState: pricingFilter || undefined,
      });
      setSalesInvoices(res.rows.map((row) => mapSalesListRowToInvoice(row as Record<string, unknown>)));
      setTotal(res.total);
      if (res.counts) setCounts(res.counts);
      const clamped = clampPageToTotal(page, res.total, SALES_PAGE_SIZE);
      if (clamped !== page) setPage(clamped);
    } catch { /* يبقى ما هو معروض */ }
  }, [search, documentStatus, pricingFilter, page, setPage]);
  useLiveRefresh(['sales', 'pricing', 'reservations', 'inventory'], silentRefresh);

  useEffect(() => {
    void listCashboxes({ active: true })
      .then((res) => {
        setCashboxOptions(
          res.data.map((box) => ({
            id: box.id,
            name: box.name,
            code: box.code,
          })),
        );
      })
      .catch(() => setCashboxOptions([]));
  }, []);

  const runReservationAction = async (fn: () => Promise<string>) => {
    try {
      showToast({ type: 'success', message: await fn() });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تنفيذ العملية' });
    }
    void refresh();
  };

  // الفتح المباشر من إشعار المحاسب: ?invoice=<id> يفتح الفاتورة حتى لو لم تكن في الصفحة الأولى،
  // وبعد الإغلاق أو الاعتماد لا يُعاد فتحها لنفس الرابط عند تغيير الصفحة أو التحديث الحي.
  useEffect(() => {
    if (!shouldOpenDeepLinkInvoice(deepInvoice, dismissedDeepInvoice)) {
      setDeepInvoiceHeader(null);
      return;
    }
    const targetId = deepInvoice!;
    const inPage = salesInvoices.find((i) => i.id === targetId);
    if (inPage) {
      setDeepInvoiceHeader(null);
      setPricingOpenId(targetId);
      window.setTimeout(() => document.getElementById(`inv-row-${targetId}`)?.scrollIntoView({ block: 'center' }), 50);
      return;
    }
    if (loading) return;
    let cancelled = false;
    void getSalesInvoice(targetId)
      .then((res) => {
        if (cancelled) return;
        const mapped = mapSalesListRowToInvoice(res.data.header as Record<string, unknown>);
        setDeepInvoiceHeader(mapped);
        setPricingOpenId(targetId);
      })
      .catch(() => {
        if (!cancelled) setDeepInvoiceHeader(null);
      });
    return () => { cancelled = true; };
  }, [deepInvoice, dismissedDeepInvoice, salesInvoices, loading]);

  const payStatus = (inv: ListedSaleInvoice) => inv.paymentStatus ?? inv.status;

  const runConfirm = async (id: string, cashboxId?: string | null) => {
    await confirmSalesInvoice(id, cashboxId ? { cashboxId } : {});
    showToast({ type: 'success', message: t('list.confirmedSuccessSale') });
    setConfirmTargetId(null);
    setConfirmCashboxId('');
    void refresh();
  };

  const handleConfirm = async (id: string) => {
    if (
      !window.confirm(
        t('list.confirmPostInvoice'),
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
            message: t('list.cashboxNeeded'),
          });
        }
        return;
      }
      await runConfirm(id);
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof ApiRequestError ? e.message : t('list.confirmFailed'),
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
        message: t('list.cashboxNeeded'),
      });
      return;
    }
    setConfirmBusy(true);
    try {
      await runConfirm(confirmTargetId, confirmCashboxId);
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof ApiRequestError ? e.message : t('list.confirmFailed'),
      });
    } finally {
      setConfirmBusy(false);
    }
  };

  const handleDeleteDraft = async (id: string) => {
    if (
      !window.confirm(
        'سيُلغى المسودة وتبقى محفوظة كمستند ملغى بكامل تفاصيلها ورقمها، وتُحرَّر أتوابها. متابعة؟',
      )
    ) {
      return;
    }
    try {
      await deleteSalesInvoice(id);
      showToast({ type: 'success', message: t('list.draftDeleted') });
      void refresh();
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof ApiRequestError ? e.message : t('list.deleteDraftFailed'),
      });
    }
  };

  const handleVoid = async (id: string) => {
    if (
      !window.confirm(
        t('list.confirmVoid'),
      )
    ) {
      return;
    }
    try {
      await voidSalesInvoice(id);
      showToast({ type: 'success', message: t('list.voided') });
      void refresh();
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof ApiRequestError ? e.message : t('list.voidFailed'),
      });
    }
  };

  const handleSendTelegram = async (invoiceId: string, partyName: string) => {
    setTelegramBusyId(invoiceId);
    try {
      await sendTelegramSalesInvoiceById(invoiceId, partyName);
      showToast({ type: 'success', message: t('list.telegramSent') });
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof Error ? e.message : t('list.telegramFailed'),
      });
    } finally {
      setTelegramBusyId(null);
    }
  };

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-bold text-slate-900">{t('list.salesTitle')}</h2>
          <p className="text-slate-500 mt-1">{t('list.salesSubtitle')}</p>
        </div>
        {me?.role !== 'viewer' && (
          <Link
            to="/invoices/sales/new"
            className="bg-indigo-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-700 transition"
          >
            <Plus className="w-4 h-4" />
            <span>{t('list.newSaleInvoice')}</span>
          </Link>
        )}
      </div>

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex flex-wrap gap-3 items-center justify-between bg-slate-50">
          <div className="relative flex-1 min-w-[200px] max-w-md">
            <Search className="w-5 h-5 text-slate-400 absolute right-3 top-2.5" />
            <input
              type="text"
              placeholder={t('list.searchSalesPlaceholder')}
              value={search}
              onChange={(e) => { setSearch(e.target.value); setPage(1); }}
              className="w-full pr-10 pl-4 py-2 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 shadow-sm"
            />
          </div>
          <div className="flex flex-wrap items-center gap-2 bg-white border border-slate-200 px-3 py-2 rounded-lg shadow-sm max-w-full">
            <Filter className="w-4 h-4 text-slate-500 shrink-0" />
            <label className="text-sm font-bold text-slate-700 whitespace-nowrap">{t('list.documentStatusLabel')}</label>
            <select
              value={documentStatus}
              onChange={(e) => { setDocumentStatus(e.target.value as DocFilter); setPage(1); }}
              className="text-sm font-medium text-slate-800 bg-transparent border-none outline-none cursor-pointer"
            >
              <option value="">{t('list.all')}</option>
              <option value="DRAFT">{t('terminology:documentStatus.draft')}</option>
              <option value="CONFIRMED">{t('terminology:documentStatus.confirmed')}</option>
              <option value="VOIDED">{t('terminology:documentStatus.voided')}</option>
            </select>
            <WorkflowStateFilter
              value={pricingFilter}
              onChange={(v) => { setPricingFilter(v); setPage(1); }}
              showPricing={showMoney}
            />
          </div>
        </div>
        <div className="px-4 sm:px-6 py-3">
          <WorkflowCounters
            sent={counts.needsPricing}
            delivered={counts.delivered}
            active={pricingFilter}
            onPick={(v) => { setPricingFilter(v); setPage(1); }}
            showPricing={showMoney}
          />
        </div>
        {deepInvoiceHeader && !salesInvoices.some((i) => i.id === deepInvoiceHeader.id) && (
          <div className="mx-4 sm:mx-6 mb-3 rounded-xl border border-indigo-200 bg-indigo-50/40 overflow-hidden" data-testid="deep-link-invoice-card">
            <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 bg-indigo-50 border-b border-indigo-200 text-sm">
              <div className="flex flex-wrap items-center gap-2 font-bold text-indigo-950">
                <span>فاتورة مفتوحة بالرابط المباشر:</span>
                <Link to={`/invoices/statement/${deepInvoiceHeader.id}`} className="font-mono text-indigo-700 hover:underline">
                  {displayStoredInvoiceNo(deepInvoiceHeader.invoiceNumber)}
                </Link>
                <span className="text-slate-600 font-medium">{deepInvoiceHeader.partyLabel}</span>
              </div>
              <button
                type="button"
                onClick={dismissDeepInvoice}
                className="text-xs font-bold text-slate-600 hover:text-slate-900"
              >
                إغلاق
              </button>
            </div>
            {deepInvoiceHeader.documentStatus === 'DRAFT' && showMoney ? (
              <SalesInvoicePricingPanel
                invoiceId={deepInvoiceHeader.id}
                canConfirm
                onChanged={() => void refresh()}
                onConfirm={async (id, cashboxId) => {
                  await confirmSalesInvoice(id, cashboxId ? { cashboxId } : {});
                  showToast({ type: 'success', message: t('list.confirmedSuccessSale') });
                  dismissDeepInvoice();
                  void refresh();
                }}
              />
            ) : (
              <div className="px-4 py-3 text-sm flex flex-wrap items-center justify-between gap-2">
                <span>الحالة: <strong>{arDocumentStatus(deepInvoiceHeader.documentStatus ?? '')}</strong></span>
                <Link to={`/invoices/statement/${deepInvoiceHeader.id}`} className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-indigo-700">
                  {t('list.invoiceStatement')}
                </Link>
              </div>
            )}
          </div>
        )}
        <div className="overflow-x-auto">
          {loadError && (
            <div className="px-6 py-3 text-sm text-rose-700 bg-rose-50 border-b border-rose-100 flex items-center justify-between gap-3">
              <span>{loadError}</span>
              <button type="button" onClick={() => void refresh()} disabled={loading} className="px-3 py-1.5 rounded-lg bg-white border border-rose-200 text-rose-700 font-bold hover:bg-rose-100 disabled:opacity-50">
                إعادة المحاولة
              </button>
            </div>
          )}
          {loading && !loadError ? (
            <div className="px-6 py-12 text-center text-slate-500">{t('list.loading')}</div>
          ) : (
            <table className="w-full text-right text-sm">
              <thead className="bg-[#F4F3F8] text-[#4C495E] font-semibold border-b border-[#E5E3EB]">
                <tr>
                  <th className="px-5 py-3.5">{t('list.colInvoiceNo')}</th>
                  <th className="px-5 py-3.5">{t('list.colDate')}</th>
                  <th className="px-5 py-3.5">{t('list.colCustomer')}</th>
                  {showMoney && <th className="px-5 py-3.5">{t('list.colTotal')}</th>}
                  {showMoney && <th className="px-5 py-3.5">{t('list.colPaid')}</th>}
                  {showMoney && <th className="px-5 py-3.5">{t('list.colRemaining')}</th>}
                  <th className="px-5 py-3.5">{t('list.colDocumentStatus')}</th>
                  {showMoney && <th className="px-4 py-3.5 whitespace-nowrap">{t('list.colPaymentStatus')}</th>}
                  <th className="px-5 py-3.5 text-end">{t('list.colActions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EFEDF4]">
                {salesInvoices.map((invoice) => {
                  const customer = customers.find((c) => c.id === invoice.partyId);
                  const partyName = invoice.partyLabel || customer?.name || '-';
                  const doc = invoice.documentStatus ?? '';
                  const ps = payStatus(invoice);
                  const canCustFinance = canSeeFinanceUser(me, 'customers');
                  const partyLink = invoice.partyId
                    ? (canCustFinance ? `/customers/statement?customerId=${encodeURIComponent(invoice.partyId)}` : '/customers')
                    : null;

                  const secondaryActions: RowActionItem[] = [];
                  if (doc === 'DRAFT') {
                    secondaryActions.push({ key: 'stmt', label: t('list.draftStatement'), icon: FileText, to: `/invoices/statement/${invoice.id}` });
                    if (invoice.workflowState === 'DRAFT') {
                      secondaryActions.push({
                        key: 'adopt',
                        label: 'تحويل إلى حجز مُدار',
                        icon: BookmarkPlus,
                        testId: 'adopt-btn',
                        onClick: () => void runReservationAction(async () => { const r = await adoptDraftSale(invoice.id, false); return `تم التحويل إلى حجز مُدار ${r.reservationNo}`; }),
                      });
                      secondaryActions.push({
                        key: 'adopt-send',
                        label: 'حجز وإرسال للمحاسبة',
                        icon: Send,
                        testId: 'adopt-send-btn',
                        onClick: () => void runReservationAction(async () => { const r = await adoptDraftSale(invoice.id, true); return `تم الحجز ${r.reservationNo} وأُرسل للمحاسبة`; }),
                      });
                    }
                    if (invoice.reservationId && invoice.workflowState === 'RESERVED') {
                      secondaryActions.push({
                        key: 'send',
                        label: 'إرسال للمحاسبة',
                        icon: Send,
                        testId: 'send-btn',
                        onClick: () => void runReservationAction(async () => { await sendToAccounting(invoice.reservationId!); return 'أُرسل للمحاسبة للتسعير والفوترة'; }),
                      });
                    }
                    if (invoice.reservationId && ['SENT', 'PROCESSING', 'PRICED'].includes(invoice.workflowState ?? '')) {
                      secondaryActions.push({
                        key: 'recall',
                        label: 'استرجاع للحجز',
                        icon: Undo2,
                        testId: 'recall-btn',
                        onClick: () => void runReservationAction(async () => { const r = await recallReservation(invoice.reservationId!); return r.mode === 'DIRECT' ? 'تم الاسترجاع للحجز — أُزيلت من طلبات التسعير' : 'بدأت المعالجة: أُرسل طلب استرجاع للمحاسب'; }),
                      });
                    }
                    secondaryActions.push({
                      key: 'edit',
                      label: t('list.edit'),
                      icon: Pencil,
                      to: `/invoices/sales/${invoice.id}/edit`,
                    });
                    secondaryActions.push({
                      key: 'confirm',
                      label: t('list.confirmAction'),
                      icon: CheckCircle2,
                      disabled: confirmBusy,
                      onClick: () => void handleConfirm(invoice.id),
                    });
                    secondaryActions.push({
                      key: 'delete',
                      label: t('list.deleteDraft'),
                      icon: Trash2,
                      danger: true,
                      onClick: () => void handleDeleteDraft(invoice.id),
                    });
                  } else if (doc === 'CONFIRMED') {
                    secondaryActions.push({
                      key: 'edit',
                      label: t('list.edit'),
                      icon: Pencil,
                      to: `/invoices/sales/${invoice.id}/edit`,
                    });
                    secondaryActions.push({
                      key: 'telegram',
                      label: telegramBusyId === invoice.id ? 'جارٍ الإرسال...' : t('list.telegram'),
                      icon: Send,
                      disabled: telegramBusyId === invoice.id,
                      onClick: () => void handleSendTelegram(invoice.id, partyName),
                    });
                    secondaryActions.push({
                      key: 'void',
                      label: t('list.void'),
                      icon: Ban,
                      danger: true,
                      onClick: () => void handleVoid(invoice.id),
                    });
                  }

                  return (
                    <React.Fragment key={invoice.id}>
                    <tr id={`inv-row-${invoice.id}`} className={`transition-colors ${(invoice.workflowState && WORKFLOW_ROW_CLS[invoice.workflowState]) || 'bg-white hover:bg-[#F8F8FA]'}`}>
                      <td className="px-5 py-3.5 font-mono text-xs font-bold cx-tabular">
                        <Link
                          to={`/invoices/statement/${invoice.id}`}
                          className="inline-flex items-center gap-1 text-[#54349A] hover:underline"
                        >
                          <span>{displayStoredInvoiceNo(invoice.invoiceNumber)}</span>
                          <ArrowUpRight className="h-3 w-3 opacity-60" />
                        </Link>
                      </td>
                      <td className="px-5 py-3.5 text-xs text-[#68657A] font-medium whitespace-nowrap cx-tabular">
                        {format(new Date(invoice.date), 'PP', { locale: ar })}
                      </td>
                      <td className="px-5 py-3.5 font-semibold text-[#242333]">
                        {partyLink ? (
                          <Link to={partyLink} className="hover:text-[#54349A] hover:underline">
                            {partyName}
                          </Link>
                        ) : (
                          partyName
                        )}
                      </td>
                      {showMoney && <td className="px-5 py-3.5 font-bold text-[#242333] whitespace-nowrap cx-tabular" dir="ltr">{invoice.totalAmount.toFixed(2)} <span className="text-[11px] font-medium text-[#68657A]">{invoice.currency || ''}</span></td>}
                      {showMoney && <td className="px-5 py-3.5 font-semibold text-emerald-700 whitespace-nowrap cx-tabular" dir="ltr">{invoice.paidAmount.toFixed(2)} <span className="text-[11px] font-medium text-emerald-600/80">{invoice.currency || ''}</span></td>}
                      {showMoney && <td className="px-5 py-3.5 font-semibold text-rose-700 whitespace-nowrap cx-tabular" dir="ltr">{invoice.remainingAmount.toFixed(2)} <span className="text-[11px] font-medium text-rose-600/80">{invoice.currency || ''}</span></td>}
                      <td className="px-5 py-3.5">
                        <span
                          className={`inline-block rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
                            doc === 'DRAFT'
                              ? 'border-[#D9CEF0] bg-[#F4F1FA] text-[#54349A]'
                              : doc === 'CONFIRMED'
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                                : doc === 'VOIDED'
                                  ? 'border-[#E5E3EB] bg-[#F4F3F8] text-[#68657A]'
                                  : 'border-[#E5E3EB] bg-[#F4F3F8] text-[#4C495E]'
                          }`}
                        >
                          {arDocumentStatus(doc)}
                        </span>
                        <WorkflowStateBadge state={invoice.workflowState} />
                        {invoice.reservationNo && (
                          <div className="mt-1 text-[11px] text-[#68657A]" data-testid="sent-info">
                            <Link className="font-semibold text-[#54349A] hover:underline" to={`/inventory/reservations?open=${invoice.reservationId}`}>حجز {invoice.reservationNo}</Link>
                            {invoice.sentAt && ['SENT', 'PROCESSING', 'PRICED', 'DELIVERED'].includes(invoice.workflowState ?? '') ? ` · أُرسل ${format(new Date(invoice.sentAt), 'dd/MM/yyyy HH:mm')}${invoice.sentByName ? ` · ${invoice.sentByName}` : ''}` : ''}
                          </div>
                        )}
                      </td>
                      {showMoney && <td className="px-4 py-3.5">
                        <span
                          className={`inline-flex items-center justify-center whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-semibold leading-none ${
                            ps === 'paid'
                              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                              : ps === 'partial'
                                ? 'bg-amber-50 text-amber-800 border border-amber-200'
                                : 'bg-rose-50 text-rose-700 border border-rose-200'
                          }`}
                        >
                          {arInvoicePaymentStatusTable(ps)}
                        </span>
                      </td>}
                      <td className="px-5 py-3.5">
                        <div className="flex items-center justify-end gap-1.5">
                          {doc === 'DRAFT' && showMoney ? (
                            <button
                              type="button"
                              onClick={() => {
                                if (pricingOpenId === invoice.id) {
                                  if (deepInvoice === invoice.id) setDismissedDeepInvoice(deepInvoice);
                                  setPricingOpenId(null);
                                } else {
                                  setPricingOpenId(invoice.id);
                                }
                              }}
                              className="rounded-[8px] bg-[#54349A] px-2.5 py-1.5 text-xs font-semibold text-white transition hover:bg-[#462A84] whitespace-nowrap"
                            >
                              {pricingOpenId === invoice.id ? 'إغلاق التسعير' : 'التسعير'}
                            </button>
                          ) : (
                            <Link
                              to={`/invoices/statement/${invoice.id}`}
                              className="rounded-[8px] border border-[#E5E3EB] bg-white px-2.5 py-1.5 text-xs font-semibold text-[#54349A] transition hover:bg-[#F4F1FA] whitespace-nowrap"
                            >
                              {doc === 'DRAFT' ? t('list.draftStatement') : t('list.invoiceStatement')}
                            </Link>
                          )}
                          <RowActionsMenu
                            items={secondaryActions}
                            ariaLabel={`إجراءات الفاتورة ${displayStoredInvoiceNo(invoice.invoiceNumber)}`}
                            testId={`sales-row-menu-${invoice.id}`}
                          />
                        </div>
                      </td>
                    </tr>
                    {pricingOpenId === invoice.id && doc === 'DRAFT' && showMoney && (
                      <tr>
                        <td colSpan={9} className="p-0">
                          <SalesInvoicePricingPanel
                            invoiceId={invoice.id}
                            canConfirm
                            onChanged={() => void refresh()}
                            onConfirm={async (id, cashboxId) => {
                              await confirmSalesInvoice(id, cashboxId ? { cashboxId } : {});
                              showToast({ type: 'success', message: t('list.confirmedSuccessSale') });
                              if (deepInvoice === id) setDismissedDeepInvoice(deepInvoice);
                              setPricingOpenId(null);
                            }}
                          />
                        </td>
                      </tr>
                    )}
                    </React.Fragment>
                  );
                })}
                {salesInvoices.length === 0 && !loading && (
                  <tr>
                    <td colSpan={showMoney ? 9 : 5} className="px-6 py-12 text-center text-slate-500">
                      {t('list.emptySales')}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          )}
        </div>
        <div
          className="px-4 sm:px-6 py-3 border-t border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2 text-sm text-slate-600"
          data-testid="sales-pagination"
        >
          <span className="font-medium">
            {total === 0 ? 'عرض 0 من 0' : `عرض ${rangeStart}–${rangeEnd} من ${total}`}
          </span>
          {totalPages > 1 && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={page <= 1 || loading}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 font-bold hover:bg-slate-100 disabled:opacity-40"
              >
                السابق
              </button>
              <span className="px-2.5 py-1 rounded-lg bg-indigo-50 text-indigo-700 font-bold font-mono text-xs">
                {page} / {totalPages}
              </span>
              <button
                type="button"
                disabled={page >= totalPages || loading}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 font-bold hover:bg-slate-100 disabled:opacity-40"
              >
                التالي
              </button>
            </div>
          )}
        </div>
      </div>

      {confirmTargetId ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4">
          <div className="w-full max-w-md rounded-xl border border-slate-200 bg-white p-6 shadow-xl space-y-4" dir="rtl">
            <h3 className="text-lg font-bold text-slate-900">{t('list.cashboxModalTitle')}</h3>
            <p className="text-sm text-slate-600">
              {t('list.cashboxModalBody')}
            </p>
            <select
              value={confirmCashboxId}
              onChange={(e) => setConfirmCashboxId(e.target.value)}
              className="w-full bg-white border border-slate-200 rounded-lg px-4 py-2 text-slate-900 focus:outline-none focus:border-indigo-500"
            >
              <option value="">{t('payment.cashboxPlaceholder')}</option>
              {cashboxOptions.map((box) => (
                <option key={box.id} value={box.id}>
                  {box.name} ({box.code})
                </option>
              ))}
            </select>
            {cashboxOptions.length === 0 && (
              <p className="text-xs text-amber-700">{t('list.cashboxEmptyShort')}</p>
            )}
            <div className="flex gap-2 justify-end">
              <button
                type="button"
                onClick={() => {
                  setConfirmTargetId(null);
                  setConfirmCashboxId('');
                }}
                className="px-4 py-2 rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50 text-sm font-medium"
              >
                {t('page.cancel')}
              </button>
              <button
                type="button"
                disabled={confirmBusy}
                onClick={() => void handleConfirmWithCashbox()}
                className="px-4 py-2 rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 text-sm font-medium disabled:opacity-50"
              >
                {t('list.confirmInvoiceButton')}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
};
