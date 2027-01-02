import { byIdInPane } from '../lib/workspace/tabContext';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLiveRefresh } from '../lib/liveSync';
import { PricingStateBadge, PricingStateFilter, type PurchasePricingFilter } from '../components/common/PricingState';
import { SalesInvoicePricingPanel } from '../components/sales/SalesInvoicePricingPanel';
import { useStore } from '../store/useStore';
import { CheckCircle2, FileUp, Plus, Search, Filter, X, AlertTriangle, History, ArrowUpRight, Pencil, Trash2, Ban, Send } from 'lucide-react';
import { format } from 'date-fns';
import { ar, tr } from 'date-fns/locale';
import { Link, useSearchParams } from 'react-router-dom';
import {
  ImportedPurchaseRoll,
  PurchaseInvoiceImportPreview,
  importedRollToInventoryItem,
  importedRollToInvoiceItem,
  parsePurchaseInvoiceExcelFile,
  normalizePurchaseBarcode,
  buildPurchaseRollBarcodeIndex,
} from '../lib/purchaseInvoiceExcelImport';
import {
  listPurchaseInvoices,
  getPurchaseInvoice,
  confirmPurchaseInvoice,
  deletePurchaseInvoice,
  purgeVoidedPurchaseInvoice,
  voidPurchaseInvoice,
} from '../lib/api/purchaseInvoicesApi';
import { RepairVoidedPurchaseRollsButton } from '../components/purchases/RepairVoidedPurchaseRollsButton';
import { displayStoredInvoiceNo, mapPurchaseListRowToInvoice, type ListedPurchaseInvoice } from '../lib/invoiceDbMappers';
import { arInvoicePaymentStatusTable, arDocumentStatus } from '../lib/i18n/arTerminology';
import { useToast } from '../components/NonBlockingToast';
import { ApiRequestError } from '../lib/api/client';
import { sendTelegramPurchaseInvoiceById } from '../lib/telegramSendById';
import { useTranslation } from 'react-i18next';
import { fetchMe, type AuthUser } from '../lib/api/authApi';
import { getReceivingSummary, type LineStatus } from '../lib/api/purchaseReceivingApi';
import { canPriceUser, canSeeFinanceUser } from '../lib/priceAccess';
import { RowActionsMenu, type RowActionItem } from '../components/common/RowActionsMenu';
import { useScreenPage, useScreenState } from '../lib/navState';
import { clampPageToTotal, shouldOpenDeepLinkInvoice } from '../lib/invoiceListHelpers';
import { todayYmd } from '../lib/businessDate';

const SCAN_DEBOUNCE_MS = 300;
/** Minimum normalized length to auto-fire after debounce (warehouse scanners). */
const MIN_BARCODE_AUTO_LEN = 4;
const PURCHASES_PAGE_SIZE = 50;

type ScanFeedback = { tone: 'success' | 'warn' | 'error'; text: string } | null;
type DocFilter = '' | 'DRAFT' | 'CONFIRMED' | 'VOIDED' | 'ALL';

export const Purchases = () => {
  const { t, i18n } = useTranslation('invoices');
  const dateLocale = i18n.language.startsWith('tr') ? tr : ar;
  const { showToast } = useToast();
  const [me, setMe] = useState<AuthUser | null>(null);
  useEffect(() => { void fetchMe().then(setMe).catch(() => setMe(null)); }, []);
  // من لا يملك التسعير لا يرى الأعمدة المالية (إجمالي/مدفوع/متبقي/حالة الدفع).
  const showMoney = canPriceUser(me, 'purchases.invoices');
  const [pricingOpenId, setPricingOpenId] = useState<string | null>(null);
  const { suppliers, importConfirmedPurchaseInvoice } = useStore();
  const [purchaseInvoices, setPurchaseInvoices] = useState<ListedPurchaseInvoice[]>([]);
  const [total, setTotal] = useState(0);
  const [counts, setCounts] = useState<{ needsPricing: number }>({ needsPricing: 0 });
  const [piLoading, setPiLoading] = useState(true);
  const [piError, setPiError] = useState<string | null>(null);
  const [urlParams] = useSearchParams();
  const urlPricing = urlParams.get('pricing');
  const deepInvoice = urlParams.get('invoice');

  const [search, setSearch] = useScreenState<string>('purchases_search', '');
  const [documentStatus, setDocumentStatus] = useScreenState<DocFilter>('purchases_doc', '');
  const [pricingFilter, setPricingFilter] = useScreenState<PurchasePricingFilter>(
    'purchases_pricing',
    () => (
      urlPricing === 'WAITING'
      || urlPricing === 'PARTIAL'
      || urlPricing === 'FULL'
      || urlPricing === 'APPROVED'
      || urlPricing === 'NEEDS_PRICING'
        ? urlPricing
        : ''
    ),
  );
  const [page, setPage] = useScreenPage('purchases_page', 1);
  const [deepInvoiceHeader, setDeepInvoiceHeader] = useState<ListedPurchaseInvoice | null>(null);
  const [dismissedDeepInvoice, setDismissedDeepInvoice] = useState<string | null>(null);

  const dismissDeepInvoice = useCallback(() => {
    if (deepInvoice) setDismissedDeepInvoice(deepInvoice);
    setDeepInvoiceHeader(null);
    setPricingOpenId(null);
  }, [deepInvoice]);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const scanInputRef = useRef<HTMLInputElement | null>(null);
  const scanDebounceRef = useRef<number | null>(null);
  const importPreviewRef = useRef<PurchaseInvoiceImportPreview | null>(null);
  const [importPreview, setImportPreview] = useState<PurchaseInvoiceImportPreview | null>(null);
  const [scanValue, setScanValue] = useState('');
  const [scanFeedback, setScanFeedback] = useState<ScanFeedback>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [telegramBusyId, setTelegramBusyId] = useState<string | null>(null);
  /** حالة استلام المخزن لكل فاتورة (من إيصالات الاستلام) — يُترك فارغاً بصمت إن لم تتوفر الصلاحية. */
  const [receivingMap, setReceivingMap] = useState<Record<string, { overall: LineStatus; receiptNos: string[] }>>({});

  const totalPages = Math.max(1, Math.ceil(total / PURCHASES_PAGE_SIZE));
  const rangeStart = total === 0 ? 0 : (page - 1) * PURCHASES_PAGE_SIZE + 1;
  const rangeEnd = total === 0 ? 0 : Math.min(total, (page - 1) * PURCHASES_PAGE_SIZE + purchaseInvoices.length);

  const applyPurchaseListResponse = useCallback((res: Awaited<ReturnType<typeof listPurchaseInvoices>>) => {
    const mapped = res.rows.map((row) => mapPurchaseListRowToInvoice(row as Record<string, unknown>));
    setPurchaseInvoices(mapped);
    setTotal(res.total);
    if (res.counts) setCounts(res.counts);
    const ids = mapped.filter((i) => String(i.documentStatus ?? '').toUpperCase() === 'CONFIRMED').map((i) => String(i.id)).slice(0, 300);
    if (ids.length) void getReceivingSummary(ids).then(setReceivingMap).catch(() => setReceivingMap({}));
    else setReceivingMap({});
  }, []);

  const refreshPurchaseList = useCallback(async () => {
    setPiLoading(true);
    setPiError(null);
    try {
      const res = await listPurchaseInvoices({
        search: search.trim() || undefined,
        page,
        pageSize: PURCHASES_PAGE_SIZE,
        documentStatus: documentStatus || undefined,
        pricingState: pricingFilter || undefined,
      });
      applyPurchaseListResponse(res);
      const clamped = clampPageToTotal(page, res.total, PURCHASES_PAGE_SIZE);
      if (clamped !== page) setPage(clamped);
    } catch (e) {
      setPiError(e instanceof Error ? e.message : t('list.purchaseLoadFailed'));
      setPurchaseInvoices([]);
    } finally {
      setPiLoading(false);
    }
  }, [search, documentStatus, pricingFilter, page, setPage, applyPurchaseListResponse, t]);

  // تحديث حيّ صامت: يبقى على نفس الصفحة ولا يمسح ما يُكتب في لوحة التسعير،
  // وإذا نقص العدد وصارت الصفحة الحالية بعد الأخيرة ينتقل للأخيرة بدل قائمة فارغة.
  const silentRefreshPurchaseList = useCallback(async () => {
    try {
      const res = await listPurchaseInvoices({
        search: search.trim() || undefined,
        page,
        pageSize: PURCHASES_PAGE_SIZE,
        documentStatus: documentStatus || undefined,
        pricingState: pricingFilter || undefined,
      });
      applyPurchaseListResponse(res);
      const clamped = clampPageToTotal(page, res.total, PURCHASES_PAGE_SIZE);
      if (clamped !== page) setPage(clamped);
    } catch { /* يبقى ما هو معروض */ }
  }, [search, documentStatus, pricingFilter, page, setPage, applyPurchaseListResponse]);

  // الفتح المباشر: ?invoice=<id> يفتح الفاتورة حتى لو لم تكن في الصفحة الأولى،
  // وبعد الإغلاق أو الاعتماد لا يُعاد فتحها لنفس الرابط عند تغيير الصفحة أو التحديث الحي.
  useEffect(() => {
    if (!shouldOpenDeepLinkInvoice(deepInvoice, dismissedDeepInvoice)) {
      setDeepInvoiceHeader(null);
      return;
    }
    const targetId = deepInvoice!;
    const inPage = purchaseInvoices.find((i) => i.id === targetId);
    if (inPage) {
      setDeepInvoiceHeader(null);
      setPricingOpenId(targetId);
      window.setTimeout(() => byIdInPane(`purchase-row-${targetId}`)?.scrollIntoView({ block: 'center' }), 50);
      return;
    }
    if (piLoading) return;
    let cancelled = false;
    void getPurchaseInvoice(targetId)
      .then((res) => {
        if (cancelled) return;
        const mapped = mapPurchaseListRowToInvoice(res.data.header as Record<string, unknown>);
        setDeepInvoiceHeader(mapped);
        setPricingOpenId(targetId);
      })
      .catch(() => {
        if (!cancelled) setDeepInvoiceHeader(null);
      });
    return () => { cancelled = true; };
  }, [deepInvoice, dismissedDeepInvoice, purchaseInvoices, piLoading]);

  const payStatus = (inv: ListedPurchaseInvoice) => inv.paymentStatus ?? inv.status;

  const handleConfirmPurchase = async (id: string) => {
    if (!window.confirm(t('list.confirmPostInvoice'))) return;
    try {
      await confirmPurchaseInvoice(id, {});
      showToast({ type: 'success', message: t('list.confirmedSuccessPurchase') });
      void refreshPurchaseList();
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof ApiRequestError ? e.message : t('list.confirmFailedPurchase'),
      });
    }
  };

  const handleDeletePurchaseDraft = async (id: string) => {
    if (!window.confirm(t('list.confirmDeleteDraft'))) return;
    try {
      await deletePurchaseInvoice(id);
      showToast({ type: 'success', message: t('list.draftDeleted') });
      void refreshPurchaseList();
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof ApiRequestError ? e.message : t('list.deleteDraftFailed'),
      });
    }
  };

  const handlePurgeVoided = async (id: string, invoiceNo: string) => {
    if (
      !window.confirm(
        t('list.purgeConfirm', { invoiceNo }),
      )
    ) {
      return;
    }
    try {
      const res = await purgeVoidedPurchaseInvoice(id);
      showToast({
        type: 'success',
        message: t('list.purgeSuccess', { no: res.data.invoiceNo }),
      });
      void refreshPurchaseList();
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof ApiRequestError ? e.message : t('list.purgeFailed'),
      });
    }
  };

  const handleVoidPurchase = async (id: string) => {
    if (
      !window.confirm(
        t('list.confirmVoidPurchase'),
      )
    ) {
      return;
    }
    try {
      await voidPurchaseInvoice(id);
      showToast({ type: 'success', message: t('list.voided') });
      void refreshPurchaseList();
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
      await sendTelegramPurchaseInvoiceById(invoiceId, partyName);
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

  useEffect(() => {
    const timer = window.setTimeout(() => void refreshPurchaseList(), 320);
    return () => window.clearTimeout(timer);
  }, [refreshPurchaseList]);
  useLiveRefresh(['purchases', 'suppliers', 'inventory', 'pricing'], silentRefreshPurchaseList);

  const confirmedCount = importPreview?.rolls.filter((roll) => roll.confirmed).length || 0;
  const totalImportedCount = importPreview?.rolls.length || 0;
  const remainingCount = totalImportedCount - confirmedCount;
  const confirmedMeters = useMemo(
    () => importPreview?.rolls.filter((roll) => roll.confirmed).reduce((sum, roll) => sum + roll.meters, 0) || 0,
    [importPreview],
  );

  useEffect(() => {
    importPreviewRef.current = importPreview;
  }, [importPreview]);

  const refocusScanInput = useCallback(() => {
    requestAnimationFrame(() => {
      scanInputRef.current?.focus();
      requestAnimationFrame(() => scanInputRef.current?.focus());
    });
  }, []);

  useEffect(() => {
    if (!importPreview) return;
    const timer = window.setTimeout(() => refocusScanInput(), 120);
    return () => window.clearTimeout(timer);
  }, [importPreview, refocusScanInput]);

  useEffect(
    () => () => {
      if (scanDebounceRef.current) window.clearTimeout(scanDebounceRef.current);
    },
    [],
  );

  const clearScanDebounce = useCallback(() => {
    if (scanDebounceRef.current) {
      window.clearTimeout(scanDebounceRef.current);
      scanDebounceRef.current = null;
    }
  }, []);

  const handleImportFile = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    setIsImporting(true);
    setScanFeedback(null);
    try {
      const preview = await parsePurchaseInvoiceExcelFile(file);
      setImportPreview(preview);
      setTimeout(() => scanInputRef.current?.focus(), 80);
    } catch (error) {
      console.error('Purchase invoice Excel import failed', error);
      showToast({ type: 'error', message: t('import.readFailed') });
    } finally {
      setIsImporting(false);
    }
  };

  const confirmBarcode = useCallback(
    (raw: string) => {
      clearScanDebounce();
      const barcode = normalizePurchaseBarcode(raw);
      if (!barcode) return;

      const prev = importPreviewRef.current;
      if (!prev) return;

      const idx = buildPurchaseRollBarcodeIndex(prev.rolls);
      const target = idx.get(barcode);
      if (!target) {
        setScanFeedback({
          tone: 'error',
          text: t('import.noBarcodeMatch'),
        });
        setScanValue('');
        refocusScanInput();
        return;
      }

      if (target.confirmed) {
        setScanFeedback({ tone: 'warn', text: t('import.alreadyConfirmed') });
        setScanValue('');
        refocusScanInput();
        return;
      }

      const next: PurchaseInvoiceImportPreview = {
        ...prev,
        rolls: prev.rolls.map((roll) => (roll.id === target.id ? { ...roll, confirmed: true } : roll)),
      };
      importPreviewRef.current = next;
      setImportPreview(next);
      setScanFeedback({
        tone: 'success',
        text: t('import.confirmedRoll', { barcode: target.barcode }),
      });
      setScanValue('');
      refocusScanInput();
    },
    [refocusScanInput, clearScanDebounce],
  );

  const scheduleAutoConfirm = useCallback(
    (value: string) => {
      clearScanDebounce();
      const normalized = normalizePurchaseBarcode(value);
      if (normalized.length < MIN_BARCODE_AUTO_LEN) return;
      scanDebounceRef.current = window.setTimeout(() => {
        scanDebounceRef.current = null;
        confirmBarcode(value);
      }, SCAN_DEBOUNCE_MS);
    },
    [clearScanDebounce, confirmBarcode],
  );

  const handleScanChange = (value: string) => {
    setScanValue(value);
    if (normalizePurchaseBarcode(value).length === 0) {
      clearScanDebounce();
      return;
    }
    scheduleAutoConfirm(value);
  };

  const handleScanKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === 'Tab') {
      e.preventDefault();
      clearScanDebounce();
      confirmBarcode(e.currentTarget.value);
    }
  };

  const handleCommitAllWithoutVerification = () => {
    if (!importPreview) return;
    if (!importPreview.rolls.length) {
      showToast({ type: 'warning', message: t('import.noRollsToImport') });
      return;
    }

    const ok = window.confirm(
      t('import.confirmImportAllNoVerify', { count: importPreview.rolls.length }),
    );
    if (!ok) return;

    const date = todayYmd();
    const supplierId = suppliers[0]?.id || '';
    const internalIds = importPreview.rolls.map((_, index) => `TXR-${new Date().getFullYear()}-${String(Date.now() + index).slice(-6)}`);
    const fabrics = importPreview.rolls.map((roll, index) =>
      importedRollToInventoryItem(roll, { warehouseId: 'main', internalRollId: internalIds[index] }),
    );
    const items = importPreview.rolls.map((roll, index) => ({
      ...importedRollToInvoiceItem(roll, internalIds[index]),
      note: 'Imported purchase invoice roll without barcode verification by owner request',
    }));

    clearScanDebounce();

    importConfirmedPurchaseInvoice(
      {
        date,
        partyId: supplierId,
        invoiceNumber: `IMP-${importPreview.fileName.replace(/\.[^.]+$/, '')}`,
        currency: 'USD',
        warehouse: 'main',
        notes: `Imported from ${importPreview.fileName}. Imported ${importPreview.rolls.length}/${importPreview.rolls.length} rolls without barcode verification by owner request.`,
        totalAmount: 0,
        paidAmount: 0,
        remainingAmount: 0,
        status: 'unpaid',
        items,
      },
      fabrics,
    );

    setImportPreview(null);
    setScanValue('');
    setScanFeedback(null);
  };

  const handleCommitImport = () => {
    if (!importPreview) return;
    const confirmedRolls = importPreview.rolls.filter((roll) => roll.confirmed);
    if (!confirmedRolls.length) {
      showToast({ type: 'warning', message: t('import.noConfirmedYet') });
      return;
    }

    if (confirmedRolls.length < importPreview.rolls.length) {
      const ok = window.confirm(t('import.confirmPartial', { confirmed: confirmedRolls.length, total: importPreview.rolls.length, remaining: importPreview.rolls.length - confirmedRolls.length }));
      if (!ok) return;
    }

    const date = todayYmd();
    const supplierId = suppliers[0]?.id || '';
    const internalIds = confirmedRolls.map((_, index) => `TXR-${new Date().getFullYear()}-${String(Date.now() + index).slice(-6)}`);
    const fabrics = confirmedRolls.map((roll, index) =>
      importedRollToInventoryItem(roll, { warehouseId: 'main', internalRollId: internalIds[index] }),
    );
    const items = confirmedRolls.map((roll, index) => importedRollToInvoiceItem(roll, internalIds[index]));

    clearScanDebounce();

    importConfirmedPurchaseInvoice(
      {
        date,
        partyId: supplierId,
        invoiceNumber: `IMP-${importPreview.fileName.replace(/\.[^.]+$/, '')}`,
        currency: 'USD',
        warehouse: 'main',
        notes: `Imported from ${importPreview.fileName}. Confirmed ${confirmedRolls.length}/${importPreview.rolls.length} rolls by barcode scan.`,
        totalAmount: 0,
        paidAmount: 0,
        remainingAmount: 0,
        status: 'unpaid',
        items,
      },
      fabrics,
    );

    setImportPreview(null);
    setScanValue('');
    setScanFeedback(null);
  };

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h2 className="text-2xl font-bold text-slate-900">{t('list.purchasesTitle')}</h2>
          <p className="text-slate-500 mt-1">{t('list.purchasesSubtitle')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {false && <RepairVoidedPurchaseRollsButton />}
          <Link
            to="/purchases/import-batches"
            className="bg-white border border-slate-200 text-slate-700 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-slate-50 transition font-medium text-sm"
          >
            <History className="w-4 h-4" />
            <span>{t('import.historyLink')}</span>
          </Link>
          {me?.role !== 'viewer' && (
            <>
              <Link
                to="/purchases/import-excel"
                className="bg-emerald-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-emerald-700 transition font-medium text-sm"
              >
                <FileUp className="w-4 h-4" />
                <span>{t('import.excelLink')}</span>
              </Link>
              <Link
                to="/purchases/new-invoice"
                className="bg-indigo-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-700 transition font-medium text-sm"
              >
                <Plus className="w-4 h-4" />
                <span>{t('list.newPurchaseInvoice')}</span>
              </Link>
            </>
          )}
        </div>
      </div>

      {showMoney && (
        <div className="flex flex-wrap gap-2" data-testid="purchase-pricing-counters">
          <button
            type="button"
            onClick={() => {
              setPricingFilter((cur) => (cur === 'NEEDS_PRICING' ? '' : 'NEEDS_PRICING'));
              setPage(1);
            }}
            className={`rounded-lg border px-3 py-1.5 text-sm font-bold ${
              pricingFilter === 'NEEDS_PRICING'
                ? 'bg-orange-500 text-white border-orange-500'
                : 'bg-orange-50 text-orange-800 border-orange-200'
            }`}
          >
            {t('list.needsPricingCountLabel')} <span data-testid="purchase-count-needs-pricing">{counts.needsPricing}</span>
          </button>
        </div>
      )}

      {deepInvoiceHeader && !purchaseInvoices.some((i) => i.id === deepInvoiceHeader.id) && (
        <div className="bg-white rounded-xl border-2 border-indigo-200 shadow-sm overflow-hidden" data-testid="deep-link-purchase-card">
          <div className="px-4 py-3 bg-indigo-50/70 border-b border-indigo-100 flex flex-wrap items-center justify-between gap-2 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono font-bold text-indigo-800">
                {displayStoredInvoiceNo(deepInvoiceHeader.invoiceNumber)}
              </span>
              <span className="text-slate-700 font-semibold">{deepInvoiceHeader.partyLabel || '-'}</span>
              <PricingStateBadge state={deepInvoiceHeader.pricingState} />
            </div>
            <div className="flex items-center gap-2">
              <Link
                to={`/invoices/statement/${deepInvoiceHeader.id}`}
                className="rounded-lg border border-indigo-200 bg-white px-2.5 py-1 text-xs font-semibold text-indigo-700 hover:bg-indigo-50"
              >
                {t('list.invoiceStatement')}
              </Link>
              <button
                type="button"
                onClick={dismissDeepInvoice}
                className="text-xs font-semibold text-slate-600 hover:text-slate-900 px-2 py-1"
              >
                {t('list.closeDeepLink')}
              </button>
            </div>
          </div>
          {deepInvoiceHeader.documentStatus === 'DRAFT' && showMoney && pricingOpenId === deepInvoiceHeader.id && (
            <SalesInvoicePricingPanel
              kind="purchase"
              invoiceId={deepInvoiceHeader.id}
              canConfirm
              onChanged={() => void refreshPurchaseList()}
              onConfirm={async (id) => {
                await confirmPurchaseInvoice(id, {});
                showToast({ type: 'success', message: t('list.confirmedSuccessPurchase') });
                dismissDeepInvoice();
                void refreshPurchaseList();
              }}
            />
          )}
        </div>
      )}

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex flex-wrap gap-3 items-center justify-between bg-slate-50">
          <div className="relative flex-1 min-w-0 sm:min-w-[220px] max-w-md w-full">
            <Search className="w-5 h-5 text-slate-400 absolute right-3 top-2.5" />
            <input 
              type="text" 
              placeholder={t('list.searchPurchasesPlaceholder')} 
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
              className="text-sm font-medium text-slate-800 bg-transparent border-none outline-none cursor-pointer max-w-[160px]"
            >
              <option value="">{t('list.docStatusNoVoided')}</option>
              <option value="ALL">{t('list.docStatusAllIncludingVoided')}</option>
              <option value="DRAFT">{t('terminology:documentStatus.draft')}</option>
              <option value="CONFIRMED">{t('terminology:documentStatus.confirmed')}</option>
              <option value="VOIDED">{t('list.docStatusVoidedOnly')}</option>
            </select>
            <PricingStateFilter
              value={pricingFilter}
              onChange={(v) => { setPricingFilter(v); setPage(1); }}
              showPricing={showMoney}
            />
          </div>
        </div>
        <div className="cx-table-wrap">
          {piError && (
            <div className="px-6 py-3 text-sm text-rose-700 bg-rose-50 border-b border-rose-100">{piError}</div>
          )}
          {piLoading && !piError ? (
            <div className="px-6 py-12 text-center text-slate-500">{t('list.loading')}</div>
          ) : (
          <table className="w-full text-right text-sm">
            <thead className="bg-[#F4F3F8] text-[#4C495E] font-semibold border-b border-[#E5E3EB]">
              <tr>
                <th className="px-5 py-3.5">{t('list.colInvoiceNo')}</th>
                <th className="px-5 py-3.5">{t('list.colDate')}</th>
                <th className="px-5 py-3.5">{t('list.colSupplier')}</th>
                {showMoney && <th className="px-5 py-3.5">{t('list.colTotal')}</th>}
                {showMoney && <th className="px-5 py-3.5">{t('list.colPaid')}</th>}
                {showMoney && <th className="px-5 py-3.5">{t('list.colRemaining')}</th>}
                <th className="px-5 py-3.5">{t('list.colDocumentStatus')}</th>
                <th className="px-4 py-3.5 whitespace-nowrap">{t('list.colReceiving')}</th>
                {showMoney && <th className="px-4 py-3.5 whitespace-nowrap">{t('list.colPaymentStatus')}</th>}
                <th className="px-5 py-3.5 text-end">{t('list.colActions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#EFEDF4]">
              {purchaseInvoices.map((invoice) => {
                const supplier = suppliers.find((s) => s.id === invoice.partyId);
                const partyName = invoice.partyLabel || supplier?.name || supplier?.company || '-';
                const doc = invoice.documentStatus ?? '';
                const ps = payStatus(invoice);
                const canSupFinance = canSeeFinanceUser(me, 'suppliers');
                const partyLink = invoice.partyId
                  ? (canSupFinance ? `/suppliers/statement?supplierId=${encodeURIComponent(invoice.partyId)}` : '/suppliers')
                  : null;

                const secondaryActions: RowActionItem[] = [];
                if (doc === 'DRAFT') {
                  secondaryActions.push({
                    key: 'edit',
                    label: t('list.purchaseDraftContinue'),
                    icon: Pencil,
                    to: `/invoices/purchases/${invoice.id}/edit`,
                  });
                  secondaryActions.push({
                    key: 'confirm',
                    label: t('list.confirmAction'),
                    icon: CheckCircle2,
                    onClick: () => void handleConfirmPurchase(invoice.id),
                  });
                  secondaryActions.push({
                    key: 'delete',
                    label: t('list.deleteDraft'),
                    icon: Trash2,
                    danger: true,
                    onClick: () => void handleDeletePurchaseDraft(invoice.id),
                  });
                } else if (doc === 'VOIDED') {
                  secondaryActions.push({
                    key: 'purge',
                    label: t('list.purgeFinal'),
                    icon: Trash2,
                    danger: true,
                    onClick: () => void handlePurgeVoided(invoice.id, displayStoredInvoiceNo(invoice.invoiceNumber)),
                  });
                } else if (doc === 'CONFIRMED') {
                  secondaryActions.push({
                    key: 'edit',
                    label: t('list.edit'),
                    icon: Pencil,
                    to: `/invoices/purchases/${invoice.id}/edit`,
                  });
                  secondaryActions.push({
                    key: 'telegram',
                    label: telegramBusyId === invoice.id ? t('list.sendingTelegram') : t('list.telegram'),
                    icon: Send,
                    disabled: telegramBusyId === invoice.id,
                    onClick: () => void handleSendTelegram(invoice.id, partyName),
                  });
                  secondaryActions.push({
                    key: 'void',
                    label: t('list.void'),
                    icon: Ban,
                    danger: true,
                    onClick: () => void handleVoidPurchase(invoice.id),
                  });
                }

                return (
                  <React.Fragment key={invoice.id}>
                  <tr id={`purchase-row-${invoice.id}`} className={`transition-colors bg-white hover:bg-[#F8F8FA] ${invoice.needsPricing ? 'border-s-2 border-s-amber-300' : ''}`}>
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
                      {format(new Date(invoice.date), 'PP', { locale: dateLocale })}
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
                      <PricingStateBadge state={invoice.pricingState} />
                    </td>
                    <td className="px-4 py-3.5">
                      {(() => {
                        const rv = receivingMap[String(invoice.id)];
                        if (!rv) return <span className="text-[#9B97AC]">—</span>;
                        const tone = rv.overall === 'COMPLETE' ? 'bg-emerald-50 text-emerald-800 border border-emerald-200' : rv.overall === 'PARTIAL' ? 'bg-amber-50 text-amber-800 border border-amber-200' : rv.overall === 'OVER' ? 'bg-[#F4F1FA] text-[#54349A] border border-[#D9CEF0]' : 'bg-[#F4F3F8] text-[#4C495E] border border-[#E5E3EB]';
                        return (
                          <Link to="/purchases/receiving" className="block" title={rv.receiptNos.join(' · ')}>
                            <span className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-semibold ${tone}`}>{t(`list.receiving.${rv.overall}`)}</span>
                            {rv.receiptNos.length > 0 && <span className="mt-1 block font-mono text-[10px] text-[#68657A] cx-tabular" dir="ltr">{rv.receiptNos.join(' · ')}</span>}
                          </Link>
                        );
                      })()}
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
                            {pricingOpenId === invoice.id ? t('list.closePricing') : t('list.pricingAction')}
                          </button>
                        ) : (
                          <Link
                            to={`/invoices/statement/${invoice.id}`}
                            className="rounded-[8px] border border-[#E5E3EB] bg-white px-2.5 py-1.5 text-xs font-semibold text-[#54349A] transition hover:bg-[#F4F1FA] whitespace-nowrap"
                          >
                            {doc === 'DRAFT' ? t('list.purchaseDraftContinue') : t('list.invoiceStatement')}
                          </Link>
                        )}
                        <RowActionsMenu
                          items={secondaryActions}
                          ariaLabel={t('list.rowActionsAria', { no: displayStoredInvoiceNo(invoice.invoiceNumber) })}
                          testId={`purchases-row-menu-${invoice.id}`}
                        />
                      </div>
                    </td>
                  </tr>
                  {pricingOpenId === invoice.id && doc === 'DRAFT' && showMoney && (
                    <tr>
                      <td colSpan={10} className="p-0">
                        <SalesInvoicePricingPanel
                          kind="purchase"
                          invoiceId={invoice.id}
                          canConfirm
                          onChanged={() => void refreshPurchaseList()}
                          onConfirm={async (id) => {
                            await confirmPurchaseInvoice(id, {});
                            showToast({ type: 'success', message: t('list.confirmedSuccessPurchase') });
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
              {purchaseInvoices.length === 0 && !piLoading && (
                 <tr>
                 <td colSpan={showMoney ? 10 : 6} className="px-6 py-12 text-center text-slate-500">{t('list.emptyPurchases')}</td>
               </tr>
              )}
            </tbody>
          </table>
          )}
        </div>
        <div
          className="px-4 sm:px-6 py-3 border-t border-slate-200 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2 text-sm text-slate-600"
          data-testid="purchases-pagination"
        >
          <span className="font-medium">
            {total === 0 ? t('list.showingZero') : t('list.showingRange', { start: rangeStart, end: rangeEnd, total })}
          </span>
          {totalPages > 1 && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={page <= 1 || piLoading}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 font-bold hover:bg-slate-100 disabled:opacity-40"
              >
                {t('list.prevPage')}
              </button>
              <span className="px-2.5 py-1 rounded-lg bg-indigo-50 text-indigo-700 font-bold font-mono text-xs">
                {page} / {totalPages}
              </span>
              <button
                type="button"
                disabled={page >= totalPages || piLoading}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-700 font-bold hover:bg-slate-100 disabled:opacity-40"
              >
                {t('list.nextPage')}
              </button>
            </div>
          )}
        </div>
      </div>

      {importPreview && (
        <div className="fixed inset-0 z-[220] bg-slate-950/60 backdrop-blur-sm p-4 flex items-center justify-center" dir="rtl">
          <div className="bg-white w-full max-w-6xl max-h-[92vh] rounded-2xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col">
            <div className="px-5 py-4 border-b border-slate-200 bg-slate-50 flex items-start justify-between gap-4">
              <div>
                <h3 className="text-xl font-black text-slate-900">{t('import.modalTitle')}</h3>
                <p className="text-sm text-slate-500 mt-1">{importPreview.fileName} {t('import.sheetLabel', { sheet: importPreview.sheetName })}</p>
              </div>
              <button
                type="button"
                onClick={() => {
                  clearScanDebounce();
                  setImportPreview(null);
                }}
                className="p-2 rounded-lg hover:bg-white text-slate-500"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 space-y-4 overflow-y-auto">
              <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                <ImportStat title={t('import.statTotalRolls')} value={totalImportedCount} color="slate" />
                <ImportStat title={t('import.statConfirmed')} value={confirmedCount} color="emerald" />
                <ImportStat title={t('import.statUnconfirmed')} value={remainingCount} color={remainingCount ? 'rose' : 'emerald'} />
                <ImportStat title={t('import.statConfirmedMeters')} value={confirmedMeters.toFixed(2)} color="indigo" />
              </div>

              <div className="rounded-xl border border-slate-200 bg-white p-4">
                <label className="block text-sm font-bold text-slate-700 mb-2">{t('import.searchLabel')}</label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <div className="relative flex-1">
                    <Search className="w-5 h-5 absolute right-3 top-2.5 text-slate-400" />
                    <input
                      ref={scanInputRef}
                      value={scanValue}
                      onChange={(e) => handleScanChange(e.target.value)}
                      onKeyDown={handleScanKeyDown}
                      placeholder={t('import.scanPlaceholder')}
                      autoComplete="off"
                      spellCheck={false}
                      className="w-full pr-10 pl-4 py-2 border border-slate-300 rounded-lg font-mono focus:outline-none focus:ring-2 focus:ring-emerald-500"
                      dir="ltr"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => confirmBarcode(scanValue)}
                    className="px-5 py-2 rounded-lg bg-emerald-600 text-white font-bold hover:bg-emerald-700"
                  >
                    {t('import.confirmButton')}
                  </button>
                </div>
                {scanFeedback && (
                  <div
                    className={`mt-2 text-sm font-bold rounded-lg px-3 py-2 ${
                      scanFeedback.tone === 'success'
                        ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
                        : scanFeedback.tone === 'warn'
                          ? 'bg-amber-50 text-amber-900 border border-amber-200'
                          : 'bg-rose-50 text-rose-800 border border-rose-200'
                    }`}
                  >
                    {scanFeedback.text}
                  </div>
                )}
              </div>

              {importPreview.warnings.length > 0 && (
                <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800 space-y-1">
                  {importPreview.warnings.map((warning) => (
                    <div key={warning} className="flex items-center gap-2">
                      <AlertTriangle className="w-4 h-4" />
                      <span>{warning}</span>
                    </div>
                  ))}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
                {importPreview.rolls.map((roll) => (
                  <div key={roll.id}>
                    <ImportedRollCard roll={roll} />
                  </div>
                ))}
              </div>
            </div>

            <div className="px-5 py-4 border-t border-slate-200 bg-white flex flex-wrap items-center justify-between gap-3">
              <div className="text-sm font-bold text-slate-700">
                {t('import.footerSummary', { confirmed: confirmedCount, total: totalImportedCount, remaining: remainingCount })}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    clearScanDebounce();
                    setImportPreview(null);
                  }}
                  className="px-4 py-2 rounded-lg border border-slate-200 text-slate-700 hover:bg-slate-50 font-bold"
                >
                  {t('import.cancelImport')}
                </button>
                <button
                  type="button"
                  onClick={handleCommitAllWithoutVerification}
                  className="px-5 py-2 rounded-lg bg-amber-500 text-white hover:bg-amber-600 font-bold"
                >
                  {t('import.commitAllNoVerify')}
                </button>
                <button onClick={handleCommitImport} className="px-5 py-2 rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 font-bold">
                  {t('import.commitConfirmed')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

function ImportStat({ title, value, color }: { title: string; value: string | number; color: 'slate' | 'emerald' | 'rose' | 'indigo' }) {
  const classes = {
    slate: 'bg-slate-50 border-slate-200 text-slate-800',
    emerald: 'bg-emerald-50 border-emerald-200 text-emerald-800',
    rose: 'bg-rose-50 border-rose-200 text-rose-800',
    indigo: 'bg-indigo-50 border-indigo-200 text-indigo-800',
  };

  return (
    <div className={`rounded-xl border p-4 ${classes[color]}`}>
      <div className="text-xs font-bold opacity-75">{title}</div>
      <div className="text-2xl font-black mt-1">{value}</div>
    </div>
  );
}

function ImportedRollCard({ roll }: { roll: ImportedPurchaseRoll }) {
  const { t } = useTranslation('invoices');
  return (
    <div className={`rounded-xl border p-4 transition ${roll.confirmed ? 'bg-emerald-50 border-emerald-300 ring-1 ring-emerald-200' : 'bg-white border-slate-200'}`}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="font-black text-slate-900">{roll.materialName}</div>
          <div className="text-sm text-slate-500 mt-1">{roll.designCode || '-'} · {roll.colorName || '-'}</div>
        </div>
        {roll.confirmed && <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />}
      </div>
      <div className={`mt-3 rounded-lg border px-3 py-2 font-mono text-sm font-bold ${roll.confirmed ? 'bg-emerald-100 border-emerald-300 text-emerald-800' : 'bg-slate-50 border-slate-200 text-slate-700'}`} dir="ltr">
        {roll.barcode}
      </div>
      <div className="mt-3 text-sm font-bold text-slate-700">{roll.meters.toFixed(2)} {t('import.metersUnit')}</div>
      <div className={`mt-2 text-xs font-black ${roll.confirmed ? 'text-emerald-700' : 'text-rose-600'}`}>
        {roll.confirmed ? t('import.receivedConfirmed') : t('import.awaitingScan')}
      </div>
    </div>
  );
}
