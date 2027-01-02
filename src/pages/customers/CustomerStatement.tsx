import { DateInput } from '../../components/common/DateInput';
import { useLiveRefresh } from '../../lib/liveSync';
import { useBranchPricingCurrency, useCurrencyWithBranchDefault } from '../../hooks/useDefaultCurrency';
import { isNativeEgpRateIgnored } from '../../lib/nativeLedgerUi';
import { exportHtmlToExcel } from '../../lib/excelExport';
import { fmtDate } from '../../lib/dateFormat';
import { fetchMe, type AuthUser } from '../../lib/api/authApi';
import { useStatementVoucherLinks } from '../../components/vouchers/InvoiceVoucherLink';
import { canDeleteUser, canPriceUser, canSeeFinanceUser } from '../../lib/priceAccess';
import { InvoicePriceEditModal } from '../../components/statements/InvoicePriceEditModal';
import React, { useLayoutEffect, useState, useMemo, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import i18n from '../../i18n/config';
import { useStore } from '../../store/useStore';
import { ArrowUpCircle, FileText, Download, History, Layers, Users, X, CreditCard, Banknote, Filter, Loader2, Percent } from 'lucide-react';
import { format } from 'date-fns';
import { exportPrintHtmlToPdf } from '../../lib/printing/documentPrint';
import { renderCustomerStatementPdfHtml } from '../../lib/pdfExport';
import { buildTelegramCustomerAccountStatementHtml } from '../../lib/printing/telegramDocumentHtml';
import { sanitizePartyNotesForExport } from '../../lib/printing/sanitizeExportNotes';
import { renderCustomerDuesReportHtml } from '../../lib/printing/renderCustomerDuesReport';
import { buildCustomerDuesRows, failedDuesRow, isNonZeroDuesRow, type DuesRow } from '../../lib/customers/customerDuesReport';
import { buildCustomerStatementFileName } from '../../lib/printing/documentFileNames';
import { AmountsHiddenNote, BalanceWithSide, MovementAmount, MovementCards, MovementQuantity, StatementHeader, movementDetail } from '../../components/statements/StatementParts';
import { StatementDocumentDrawer, canOpenStatementSource, type StatementSource } from '../../components/statements/StatementDocumentDrawer';
import { lastPaymentOf } from '../../lib/statements/lastPayment';
import { splitTypeLabel, statementTypeLabel } from '../../lib/statements/rowLabel';
import { BatchStatementExportModal } from '../../components/statements/BatchStatementExportModal';
import { StatementMovements, type MovementTable } from '../../components/statements/StatementMovements';
import { StickyTable } from '../../components/common/StickyTable';
import { StatementPeriodControl } from '../../components/statements/StatementPeriodControl';
import { StatementShareModal } from '../../components/statements/StatementShareModal';
import { CustomerLegacyImportModal } from '../../components/customers/CustomerLegacyImportModal';
import { A4PreviewModal } from '../../components/printing/A4PreviewModal';
import { BRAND } from '../../branding';
import { arAccountingCreditSide, arAccountingDebitSide } from '../../lib/i18n/arTerminology';
import { listVouchers, createVoucher, confirmVoucherForAttempt, type VoucherRow } from '../../lib/api/vouchersApi';
import { listCashboxes, type CashboxDto } from '../../lib/api/cashboxesApi';
import {
  getCustomerStatement,
  getCustomerStatementByCurrency,
  getPartyStatementRange,
  type PartyStatementRange,
  type PartyStatementData,
  type PartyStatementByCurrencyData,
} from '../../lib/api/partyStatementsApi';
import { useSearchParams } from 'react-router-dom';
import {
  type StatementPreset,
  resolveCustomerForPreset,
  buildFabricRowsFromSaleInvoices,
  collectFabricTypeOptions,
} from '../../lib/customerStatementFilters';
import {
  buildInvoiceDetailsMaps,
  flattenAccountStatementDisplayRows,
  loadCustomerSaleInvoiceDetails,
  statementRowTintClass,
} from '../../lib/customerStatementInvoiceDetails';
import { listCustomers, type ApiCustomer } from '../../lib/api/customersApi';
import { ReasonDialog } from '../../components/hr/ReasonDialog';
import { cancelCustomerDiscount, createCustomerDiscount } from '../../lib/api/customerDiscountsApi';
import { listExchangeRates, type ExchangeRateDto } from '../../lib/api/exchangeRatesApi';
import { ExchangeRatePopupButton } from '../../components/treasury/ExchangeRatePopupButton';
import { QuantitiesLine, StatementSection, StatementSummary, useOpenSections } from '../../components/statements/StatementSummary';
import { buildCurrencyStrips } from '../../lib/statements/currencySummary';
import { formatMoney2, roundMoney2 } from '../../lib/statements/moneyRound';
import { buildPendingChecksSummary, renderPendingChecksSummaryHtml } from '../../lib/statements/pendingChecksSummary';
import { buildCurrencyStripsHtmlForStatement } from '../../lib/printing/currencyStripsForStatement';
import { listSalesByItemColorForCustomer, type CustomerItemColorSalesRow } from '../../lib/api/reportsApi';
import { ApiRequestError } from '../../lib/api/client';
import type { Customer, Invoice } from '../../types';
import { useToast } from '../../components/NonBlockingToast';
import { SmartPartySearch } from '../../components/SmartPartySearch';
import { todayYmd } from '../../lib/businessDate';
import { useIdempotentAttempt } from '../../hooks/useIdempotentAttempt';
import { UnknownOutcomeBanner } from '../../components/common/UnknownOutcomeBanner';

function getPresetLabel(key: StatementPreset): string {
  return i18n.t(`customerStatement:presets.${key}`);
}

function displayDebitCredit(value: 'مدين' | 'دائن'): string {
  return value === 'مدين' ? i18n.t('customerStatement:labels.debit') : i18n.t('customerStatement:labels.credit');
}

const CustomerStatementInner = () => {
  const { t } = useTranslation('customerStatement');
  const { t: ts } = useTranslation('statements');
  const tLegacy = (key: string, options?: Record<string, unknown>) => i18n.t(key, { ns: 'customerLegacyStatement', ...options });
  const { showToast } = useToast();
  const { customers, invoices, inventory, transactions } = useStore();
  const [searchParams, setSearchParams] = useSearchParams();
  const [apiCustomers, setApiCustomers] = useState<ApiCustomer[]>([]);
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>('');
  const voucherPath = useStatementVoucherLinks('customer', selectedCustomerId);
  const [statementViewMode, setStatementViewMode] = useState<'current' | 'detail'>('current');
  const [openSections, toggleSection] = useOpenSections();
  const [itemColorRows, setItemColorRows] = useState<CustomerItemColorSalesRow[]>([]);
  const [itemColorLoading, setItemColorLoading] = useState(false);
  const [expandedMaterials, setExpandedMaterials] = useState<Set<string>>(new Set());
  const [preset, setPreset] = useState<StatementPreset>('manual');
  const [fabricPresetKey, setFabricPresetKey] = useState('');
  const [fromDate, setFromDate] = useState<string>(() => format(new Date(new Date().getFullYear(), new Date().getMonth(), 1), 'yyyy-MM-dd'));
  const [toDate, setToDate] = useState<string>(() => format(new Date(), 'yyyy-MM-dd'));
  const [dateAutoRange, setDateAutoRange] = useState(true);
  const [statementRange, setStatementRange] = useState<PartyStatementRange | null>(null);
  const [statementRangeLoading, setStatementRangeLoading] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [hideFinancialColumns, setHideFinancialColumns] = useState(false);
  const [batchExportOpen, setBatchExportOpen] = useState(false);
  const [customerDuesExporting, setCustomerDuesExporting] = useState(false);
  const [customerDuesExportChoiceOpen, setCustomerDuesExportChoiceOpen] = useState(false);
  const [printPreviewOpen, setPrintPreviewOpen] = useState(false);

  const [paymentModalOpen, setPaymentModalOpen] = useState(false);
  const [paymentMode, setPaymentMode] = useState<'receipt' | 'payment'>('receipt');
  const [payAmount, setPayAmount] = useState('');
  const [payDate, setPayDate] = useState(() => format(new Date(), 'yyyy-MM-dd'));
  const [payCashboxId, setPayCashboxId] = useState('');
  const [cashboxes, setCashboxes] = useState<CashboxDto[]>([]);
  const [partyVouchers, setPartyVouchers] = useState<VoucherRow[]>([]);
  const [vouchersLoading, setVouchersLoading] = useState(false);
  const [voucherRefreshTick, setVoucherRefreshTick] = useState(0);
  // تحديث حيّ لكشف الحساب (حدّ أدنى 20ث: كشف ثقيل) مع بقاء العميل والتواريخ المختارة
  useLiveRefresh(['customers', 'accounts', 'treasury', 'sales'], () => setVoucherRefreshTick((n) => n + 1), 20000);
  // تعديل أسعار الفواتير من الكشف (يتطلب صلاحية التسعير؛ الخادم يتحقق أيضاً)
  const [priceMe, setPriceMe] = useState<AuthUser | null>(null);
  useEffect(() => { void fetchMe().then(setPriceMe).catch(() => setPriceMe(null)); }, []);
  const canEditPrices = canPriceUser(priceMe, 'sales.invoices');
  const [priceEditInvoiceId, setPriceEditInvoiceId] = useState<string | null>(null);

  const [payNote, setPayNote] = useState('');
  const [discountModalOpen, setDiscountModalOpen] = useState(false);
  const [legacyImportModalOpen, setLegacyImportModalOpen] = useState(false);
  const [discountAmount, setDiscountAmount] = useState('');
  const [discountDate, setDiscountDate] = useState(() => format(new Date(), 'yyyy-MM-dd'));
  const [discountCurrency, setDiscountCurrency] = useCurrencyWithBranchDefault<string>(['USD', 'EGP', 'SYP', 'TRY', 'SAR'] as const);
  const [discountExchangeRate, setDiscountExchangeRate] = useState('1');
  const [discountDescription, setDiscountDescription] = useState('');
  const [discountNotes, setDiscountNotes] = useState('');
  const [discountBusy, setDiscountBusy] = useState(false);
  const [exchangeRates, setExchangeRates] = useState<ExchangeRateDto[]>([]);
  const [dbSaleInvoicesFromApi, setDbSaleInvoicesFromApi] = useState<Invoice[]>([]);
  const [accountStatement, setAccountStatement] = useState<PartyStatementData | null>(null);
  const [accountStatementLoading, setAccountStatementLoading] = useState(false);
  const [accountStatementError, setAccountStatementError] = useState<string | null>(null);
  // سياسة العملات (بشير) — البند 2: رصيد مستقل لكل عملة فعلية، مستقل تماماً
  // عن accountStatement الموحّد بالدولار أعلاه (TASK 004) — لا يُعدِّله ولا
  // يعتمد عليه، فلا خطر على سلوكه الحالي.
  const [statementByCurrency, setStatementByCurrency] = useState<PartyStatementByCurrencyData | null>(null);
  const [statementByCurrencyLoading, setStatementByCurrencyLoading] = useState(false);
  const [statementByCurrencyError, setStatementByCurrencyError] = useState<string | null>(null);
  // TASK 004: عملة عرض الكشف — accountStatement.totals/openingBalance/rows قادمة
  // من الخادم بالدولار دائماً (partyStatementService.ts::buildStatement). هذا
  // الاختيار يحوّلها للعرض فقط عبر سعر الصرف المركزي (exchangeRates)، دون أي
  // تأثير على الفواتير أو القيود الأصلية.
  // TASK 010 (بشير): 'NONE' = بلا عملة عرض مختلفة (شريط مستقل لكل عملة بالملخص)؛
  // جدول الكشف نفسه يبقى بسلوك TASK 004 (دولار) كما كان دون تغيير.
  const [displayChoice, setDisplayChoice] = useState<string>('NONE');
  // عميل بعملة واحدة غير الدولار (مثل استيراد كشفه بالجنيه): يُعرض كشفه بعملته الأصلية كما أُدخل، بلا تحويل للدولار ولا سعر صرف.
  // عند اختيار عملة عرض صريحة يعود السلوك السابق (قيم الخادم بالدولار ثم تحويل للعرض).
  const nativeCurrency = useMemo(() => {
    const list = statementByCurrency?.byCurrency ?? [];
    if (list.length !== 1) return null;
    const code = String(list[0].currency ?? '').trim().toUpperCase();
    return code && code !== 'USD' ? code : null;
  }, [statementByCurrency]);
  /** لا جدول ولا طباعة قبل معرفة عملات الطرف: الجدول يتبعها. */
  const currenciesPending = statementByCurrencyLoading && !statementByCurrency;
  const nativeFetchCurrency = displayChoice === 'NONE' ? nativeCurrency : null;
  /** أكثر من عملة وبلا تحويل: ملخص كل عملة لحالها في شريطها، والجدول الموحّد بعملة الفرع لا بأول عملة أبجدياً. */
  const separateCurrencies = displayChoice === 'NONE' && (statementByCurrency?.byCurrency.length ?? 0) > 1;
  const branchPricing = useBranchPricingCurrency();
  const displayCurrency =
    displayChoice === 'NONE'
      ? nativeCurrency || (separateCurrencies && statementByCurrency!.byCurrency.some((e) => e.currency.toUpperCase() === branchPricing.currency) ? branchPricing.currency : 'USD')
      : displayChoice.trim() || nativeCurrency || 'USD';

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const allRows: ApiCustomer[] = [];
        let page = 1;
        const pageSize = 100;
        for (;;) {
          const res = await listCustomers({ status: 'active', page, pageSize });
          if (cancelled) return;
          allRows.push(...res.data);
          if (res.data.length < pageSize || allRows.length >= res.total) break;
          page += 1;
        }
        if (!cancelled) setApiCustomers(allRows);
      } catch {
        if (!cancelled) setApiCustomers([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  type CustomerWithCreatedAt = Customer & { created_at?: string };
  const customerOptions = useMemo<CustomerWithCreatedAt[]>(() => {
    const apiMapped: CustomerWithCreatedAt[] = apiCustomers.map((c) => ({
      id: c.id,
      name: c.name,
      phone: c.phone,
      address: c.address,
      balance: 0,
      created_at: c.created_at,
    }));
    if (!apiMapped.length) return customers as CustomerWithCreatedAt[];
    const seen = new Set<string>();
    const merged = [...apiMapped, ...(customers as CustomerWithCreatedAt[])].filter((c) => {
      if (seen.has(c.id)) return false;
      seen.add(c.id);
      return true;
    });
    return merged;
  }, [apiCustomers, customers]);

  useEffect(() => {
    if (selectedCustomerId && customerOptions.some((c) => c.id === selectedCustomerId)) return;
    /** لا تُجبر أول عميل عند التفريغ — وإلا يمنع SmartPartySearch تغيير الاختيار أثناء الكتابة */
    if (selectedCustomerId === '') return;
    setSelectedCustomerId(customerOptions[0]?.id || '');
  }, [customerOptions, selectedCustomerId]);

  useEffect(() => {
    const requestedCustomerId = searchParams.get('customerId');
    if (!requestedCustomerId) return;
    if (!customerOptions.some((c) => c.id === requestedCustomerId)) return;
    setSelectedCustomerId(requestedCustomerId);
  }, [searchParams, customerOptions]);

  useEffect(() => {
    if (!selectedCustomerId || !/^[0-9a-f-]{36}$/i.test(selectedCustomerId)) {
      setStatementRange(null);
      return;
    }
    if (!dateAutoRange) return;
    let cancelled = false;
    setStatementRangeLoading(true);
    void getPartyStatementRange('customer', selectedCustomerId)
      .then((res) => {
        if (cancelled) return;
        setStatementRange(res.data);
        setFromDate(res.data.fullFrom);
        setToDate(res.data.fullTo);
      })
      .catch(() => {
        if (cancelled) return;
        setStatementRange(null);
      })
      .finally(() => {
        if (!cancelled) setStatementRangeLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [dateAutoRange, selectedCustomerId, voucherRefreshTick]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await listCashboxes({ active: true });
        if (cancelled) return;
        const list = (res.data ?? []).filter((b) => b.account_kind !== 'CHECKS');
        setCashboxes(list);
        setPayCashboxId((prev) => {
          if (prev && list.some((b) => b.id === prev)) return prev;
          const def = list.find((b) => b.is_default) ?? list[0];
          return def?.id ?? '';
        });
        const rates = await listExchangeRates();
        if (!cancelled) setExchangeRates(rates.data ?? []);
      } catch {
        if (!cancelled) {
          setCashboxes([]);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const code = discountCurrency.trim().toUpperCase();
    if (code === 'USD') {
      setDiscountExchangeRate('1');
      return;
    }
    const row = exchangeRates.find((r) => r.currency_code === code);
    if (row) setDiscountExchangeRate(String(row.exchange_rate_to_usd ?? '1'));
  }, [discountCurrency, exchangeRates]);

  const isUuid = (value: string) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);

  const [cancelDiscount, setCancelDiscount] = useState<{ id: string; no: string; amount: string } | null>(null);
  const [openSource, setOpenSource] = useState<StatementSource | null>(null);

  useEffect(() => {
    if (!selectedCustomerId) return;
    if (!isUuid(selectedCustomerId)) {
      setPartyVouchers([]);
      setVouchersLoading(false);
      return;
    }
    let cancelled = false;
    setVouchersLoading(true);
    void (async () => {
      try {
        const acc: VoucherRow[] = [];
        let page = 1;
        for (;;) {
          const r = await listVouchers({
            partyType: 'CUSTOMER',
            partyId: selectedCustomerId,
            dateFrom: fromDate,
            dateTo: toDate,
            status: 'CONFIRMED',
            page,
            pageSize: 100,
          });
          acc.push(...r.data);
          if (r.data.length < 100 || acc.length >= r.total) break;
          page++;
        }
        if (!cancelled) setPartyVouchers(acc);
      } catch {
        if (!cancelled) setPartyVouchers([]);
      } finally {
        if (!cancelled) setVouchersLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedCustomerId, fromDate, toDate, voucherRefreshTick]);

  useEffect(() => {
    if (!selectedCustomerId || !isUuid(selectedCustomerId)) {
      setDbSaleInvoicesFromApi([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const result = await loadCustomerSaleInvoiceDetails(selectedCustomerId, fromDate, toDate);
        if (cancelled) return;
        console.log('[CustomerStatement] loaded', result.invoices.length, 'invoices with details');
        setDbSaleInvoicesFromApi(result.invoices);
      } catch (e) {
        if (!cancelled) {
          console.error('[CustomerStatement] FAILED to load sale invoice details:', e);
          setDbSaleInvoicesFromApi([]);
          showToast({ type: 'warning', message: t('toast.loadInvoiceDetailsFailed') });
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedCustomerId, fromDate, toDate, voucherRefreshTick]);

  // العرض التفصيلي (صنف/لون) — يُحمَّل فقط عند تفعيله فعلياً، بنفس فترة الكشف
  // الحالية، لا يؤثر على حساب الرصيد أو العرض المالي الحالي إطلاقاً.
  useEffect(() => {
    if (statementViewMode !== 'detail' || !selectedCustomerId || !isUuid(selectedCustomerId)) {
      return;
    }
    let cancelled = false;
    void (async () => {
      setItemColorLoading(true);
      try {
        const rows = await listSalesByItemColorForCustomer({ customerId: selectedCustomerId, dateFrom: fromDate, dateTo: toDate });
        if (!cancelled) setItemColorRows(rows);
      } catch (e) {
        if (!cancelled) {
          setItemColorRows([]);
          showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('detailView.loadFailed') });
        }
      } finally {
        if (!cancelled) setItemColorLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [statementViewMode, selectedCustomerId, fromDate, toDate]);

  // طرف أو فترة جديدة: لا يبقى كشف السابق على الشاشة أو في الطباعة لحظة واحدة ريثما يصل الجديد
  useLayoutEffect(() => {
    setAccountStatement(null);
    setStatementByCurrency(null);
  }, [selectedCustomerId, fromDate, toDate, dateAutoRange]);
  useLayoutEffect(() => {
    setPartyVouchers([]);
    setItemColorRows([]);
  }, [selectedCustomerId]);
  // تبدّلت عملة الجلب: مبالغ الكشف السابق ليست بها
  useLayoutEffect(() => { setAccountStatement(null); }, [nativeFetchCurrency]);

  useEffect(() => {
    if (!selectedCustomerId || !isUuid(selectedCustomerId)) {
      setAccountStatement(null);
      setAccountStatementError(null);
      setAccountStatementLoading(false);
      return;
    }
    let cancelled = false;
    setAccountStatementLoading(true);
    setAccountStatementError(null);
    void (async () => {
      try {
        const res = await getCustomerStatement(selectedCustomerId, { ...(dateAutoRange ? { period: 'full' as const } : { fromDate, toDate }), ...(nativeFetchCurrency ? { currency: nativeFetchCurrency } : {}) });
        if (cancelled) return;
        setAccountStatement(res.data);
      } catch (e) {
        if (cancelled) return;
        setAccountStatement(null);
        setAccountStatementError(e instanceof Error ? e.message : t('toast.loadStatementFailed'));
      } finally {
        if (!cancelled) setAccountStatementLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedCustomerId, fromDate, toDate, dateAutoRange, voucherRefreshTick, nativeFetchCurrency]);

  // سياسة العملات (بشير) — البند 2: جلب مستقل تماماً عن accountStatement
  // أعلاه (TASK 004) — نفس محفّزات التحميل (العميل/الفترة/تحديث السندات)
  // لكن مصدر بيانات وحالة منفصلين، فلا يتأثر أي منهما بفشل أو نجاح الآخر.
  useEffect(() => {
    if (!selectedCustomerId || !isUuid(selectedCustomerId)) {
      setStatementByCurrency(null);
      setStatementByCurrencyError(null);
      setStatementByCurrencyLoading(false);
      return;
    }
    let cancelled = false;
    setStatementByCurrencyLoading(true);
    setStatementByCurrencyError(null);
    void (async () => {
      try {
        const res = await getCustomerStatementByCurrency(selectedCustomerId, dateAutoRange ? { period: 'full' } : { fromDate, toDate });
        if (cancelled) return;
        setStatementByCurrency(res.data);
      } catch (e) {
        if (cancelled) return;
        setStatementByCurrency(null);
        setStatementByCurrencyError(e instanceof Error ? e.message : t('toast.loadStatementFailed'));
      } finally {
        if (!cancelled) setStatementByCurrencyLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedCustomerId, fromDate, toDate, dateAutoRange, voucherRefreshTick]);

  const legacyLocalSaleInvoices = useMemo(
    () =>
      invoices.filter((i) => {
        if (i.type !== 'sale') return false;
        return !isUuid(i.id);
      }),
    [invoices],
  );

  const combinedSaleInvoices = useMemo(
    () => [...dbSaleInvoicesFromApi, ...legacyLocalSaleInvoices],
    [dbSaleInvoicesFromApi, legacyLocalSaleInvoices],
  );

  const voucherSummary = useMemo(() => {
    let receipts = 0;
    let payments = 0;
    for (const v of partyVouchers) {
      const a = Number(v.amount);
      if (v.voucher_type === 'RECEIPT') receipts += a;
      else if (v.voucher_type === 'PAYMENT') payments += a;
    }
    return { receipts, payments, net: receipts - payments };
  }, [partyVouchers]);

  const selectedCustomer = customerOptions.find((c) => c.id === selectedCustomerId);
  const isPaymentMode = paymentMode === 'payment';

  // TASK 004: عملة العرض المختارة فعلياً (لا نخمّنها من أول صف بالكشف — كانت
  // هذه تحديداً سبب خطأ تسمية رصيد بالدولار كـ"EGP" بالمحيط الموثَّق). القيمة
  // الافتراضية USD مطابقة لحقيقة ما يُخزَّن ويُحسَب بالخادم دائماً.
  const statementCurrency = displayCurrency;
  // عرض تفاصيل الأصناف/الألوان (تقرير منفصل تماماً عن accountStatement، لا
  // نعرف تحويله بثقة ضمن نطاق TASK 004 — يبقى بسلوكه القديم كما هو دون تغيير،
  // تفادياً لتوسيع الإصلاح خارج الخطأ المُشخَّص فعلياً.
  const itemDetailCurrencyLabel =
    accountStatement?.rows?.[0]?.currency || partyVouchers[0]?.currency_code || 'USD';
  const displayRate = useMemo(() => {
    if (displayCurrency === 'USD' || nativeFetchCurrency) return 1;
    const row = exchangeRates.find((r) => r.currency_code === displayCurrency);
    const rate = row ? Number(row.exchange_rate_to_usd) : NaN;
    return Number.isFinite(rate) && rate > 0 ? rate : 1;
  }, [displayCurrency, exchangeRates, nativeFetchCurrency]);

  // نسخة معروضة فقط من كشف الحساب: نفس البيانات تماماً، لكن totals/
  // openingBalance/rows[].debit|credit|balance مُحوَّلة بسعر الصرف المركزي
  // لعملة العرض المختارة — accountStatement الأصلي (ومن ثمّ أي قيد محاسبي
  // حقيقي) لا يتغيّر إطلاقاً.
  const displayAccountStatement = useMemo<PartyStatementData | null>(() => {
    if (!accountStatement) return null;
    if (displayRate === 1) return accountStatement;
    const openingBalance = roundMoney2(accountStatement.openingBalance * displayRate);
    let running = openingBalance;
    let totalDebit = 0;
    let totalCredit = 0;
    const rows = accountStatement.rows.map((row) => {
      const debit = roundMoney2(row.debit * displayRate);
      const credit = roundMoney2(row.credit * displayRate);
      totalDebit = roundMoney2(totalDebit + debit);
      totalCredit = roundMoney2(totalCredit + credit);
      running = roundMoney2(running + debit - credit);
      return {
        ...row,
        debit,
        credit,
        balance: running,
      };
    });
    const pendingChecksTotal = roundMoney2((accountStatement.totals.pendingChecksTotal ?? 0) * displayRate);
    return {
      ...accountStatement,
      openingBalance,
      totals: {
        debit: totalDebit,
        credit: totalCredit,
        closingBalance: running,
        pendingChecksTotal,
        expectedBalance: roundMoney2(running + pendingChecksTotal),
      },
      pendingChecks: (accountStatement.pendingChecks ?? []).map((c) => ({
        ...c,
        amount: roundMoney2(c.amount * displayRate),
        amountUsd: roundMoney2(c.amountUsd * displayRate),
      })),
      rows,
    };
  }, [accountStatement, displayRate]);

  /** «بدون تحويل» مع أكثر من عملة: حركات كل عملة لحالها، في الشاشة والطباعة وExcel. */
  const splitByCurrency = separateCurrencies && !hideFinancialColumns ? statementByCurrency!.byCurrency : undefined;

  const currencyStrips = useMemo(() => {
    const rates: Record<string, number> = {};
    for (const r of exchangeRates) {
      const n = Number(r.exchange_rate_to_usd);
      if (r.is_active && Number.isFinite(n) && n > 0) rates[r.currency_code] = n;
    }
    return buildCurrencyStrips(
      statementByCurrency?.byCurrency ?? [],
      displayChoice === 'NONE' ? null : displayChoice,
      rates,
    );
  }, [statementByCurrency, displayChoice, exchangeRates]);
  // ملخص الشيكات قيد التحصيل: يظهر دائماً للعميل عند وجود شيكات؛ وإن ظهر شريط العملات المتعددة فهو يحمله فلا نكرره بالشاشة.
  const stripsPanelShown = currencyStrips.length >= 2 || currencyStrips.some((s) => s.conversion || s.missingRate);
  const pendingChecksSummary = useMemo(() => buildPendingChecksSummary(displayAccountStatement, statementCurrency), [displayAccountStatement, statementCurrency]);
  const currencyStripsHtml = useMemo(
    () => buildCurrencyStripsHtmlForStatement(currencyStrips) + (stripsPanelShown ? '' : renderPendingChecksSummaryHtml(pendingChecksSummary, { debit: arAccountingDebitSide(), credit: arAccountingCreditSide() })),
    [currencyStrips, stripsPanelShown, pendingChecksSummary],
  );

  const paymentFormCurrency =
    cashboxes.find((x) => x.id === payCashboxId)?.currency_code ||
    'USD';

  const fabricOptions = useMemo(
    () => collectFabricTypeOptions(combinedSaleInvoices, inventory.map((i) => i.name)),
    [combinedSaleInvoices, inventory],
  );

  const resolvedPresetCustomerId = useMemo(
    () =>
      resolveCustomerForPreset(preset, fabricPresetKey, customerOptions, combinedSaleInvoices, transactions, fromDate, toDate),
    [preset, fabricPresetKey, customerOptions, combinedSaleInvoices, transactions, fromDate, toDate],
  );

  useEffect(() => {
    if (preset === 'manual') return;
    if (resolvedPresetCustomerId) setSelectedCustomerId(resolvedPresetCustomerId);
  }, [preset, resolvedPresetCustomerId]);

  const invoiceFabricRows = useMemo(
    () =>
      selectedCustomerId
        ? buildFabricRowsFromSaleInvoices(combinedSaleInvoices, selectedCustomerId, fromDate, toDate)
        : [],
    [combinedSaleInvoices, selectedCustomerId, fromDate, toDate],
  );

  const fabricItems = invoiceFabricRows;
  const { invoiceDetailsBySourceId, invoiceDetailsByDocumentNo } = useMemo(
    () => buildInvoiceDetailsMaps(dbSaleInvoicesFromApi),
    [dbSaleInvoicesFromApi],
  );

  /** جدول الحركات: موحّد بعملة العرض، أو جدول لكل عملة مع «بدون تحويل». ومع إخفاء المبالغ جدول واحد لأن الفصل بالأرصدة لا معنى له. */
  const movementTables = useMemo<MovementTable[]>(() => {
    const table = (currency: string, st: Pick<PartyStatementData, 'openingBalance' | 'rows' | 'totals'>): MovementTable => ({
      currency,
      openingBalance: st.openingBalance,
      totals: st.totals,
      rows: flattenAccountStatementDisplayRows({
        rows: st.rows,
        openingBalance: st.openingBalance,
        saleInvoices: dbSaleInvoicesFromApi,
        invoiceDetailsBySourceId,
        invoiceDetailsByDocumentNo,
      }),
    });
    if (currenciesPending) return [];
    if (splitByCurrency) return splitByCurrency.map((entry) => table(entry.currency, entry));
    return displayAccountStatement ? [table(statementCurrency, displayAccountStatement)] : [];
  }, [currenciesPending, splitByCurrency, displayAccountStatement, statementCurrency, dbSaleInvoicesFromApi, invoiceDetailsBySourceId, invoiceDetailsByDocumentNo]);

  const accountFinancialSummary = useMemo(() => {
    if (!displayAccountStatement) return null;
    const closing = displayAccountStatement.totals.closingBalance;
    const closingType: 'مدين' | 'دائن' = closing >= 0 ? 'مدين' : 'دائن';

    const payments = lastPaymentOf('customer', displayAccountStatement.rows);

    return {
      debit: displayAccountStatement.totals.debit,
      credit: displayAccountStatement.totals.credit,
      closing,
      closingBalance: Math.abs(closing),
      closingType,
      lastPayment: payments.last,
      returnedPayment: payments.returned,
    };
  }, [displayAccountStatement]);

  const presetBanner = useMemo(() => {
    if (preset === 'manual') return null;
    const name = selectedCustomer?.name ?? '';
    if (preset === 'highest_debt') {
      return t('banner.highestDebt', { name });
    }
    if (preset === 'most_payments') {
      return t('banner.mostPayments', { name });
    }
    if (preset === 'top_buyer_fabric') {
      if (!fabricPresetKey.trim()) return t('banner.topBuyerFabricPrompt');
      return t('banner.topBuyerFabricResult', { fabric: fabricPresetKey, name });
    }
    return null;
  }, [preset, selectedCustomer?.name, fabricPresetKey]);

  // Calculate totals
  const totals = useMemo(() => {
    return fabricItems.reduce(
      (acc, item) => ({
        // الأمتار لا تشمل أسطر الكيلو (تُجمع منفصلة)
        totalQuantity: acc.totalQuantity + (item.unit === 'كغ' ? 0 : item.quantity),
        totalKg: acc.totalKg + (item.unit === 'كغ' ? item.quantity : 0),
        totalRolls: acc.totalRolls + item.rollsCount,
        totalAmount: acc.totalAmount + item.total,
        totalPayments: acc.totalPayments + item.payments,
        totalRemaining: acc.totalRemaining + item.remaining,
        itemCount: acc.itemCount + 1
      }),
      { totalQuantity: 0, totalKg: 0, totalRolls: 0, totalAmount: 0, totalPayments: 0, totalRemaining: 0, itemCount: 0 }
    );
  }, [fabricItems]);

  // Determine debit/credit
  const balance = totals.totalRemaining >= 0 
    ? { amount: totals.totalRemaining, type: 'مدين' as const, color: 'indigo' }
    : { amount: Math.abs(totals.totalRemaining), type: 'دائن' as const, color: 'emerald' };

  const balanceAfterVouchersNet = accountFinancialSummary
    ? accountFinancialSummary.closingType === 'مدين'
      ? accountFinancialSummary.closingBalance
      : -accountFinancialSummary.closingBalance
    : totals.totalRemaining - voucherSummary.net;
  const balanceCombined =
    balanceAfterVouchersNet >= 0
      ? { amount: balanceAfterVouchersNet, type: 'مدين' as const, color: 'indigo' as const }
      : { amount: Math.abs(balanceAfterVouchersNet), type: 'دائن' as const, color: 'emerald' as const };

  const renderCustomerDuesPdfHtml = (rows: DuesRow[]) =>
    renderCustomerDuesReportHtml({
      rows,
      reportDate: toDate,
      lang: i18n.language === 'ar' ? 'ar' : 'tr',
      noteSanitizer: sanitizePartyNotesForExport,
      brand: { name: BRAND.name, logoSrc: BRAND.logoInline },
      labels: {
        title: t('duesReport.customerTitle', { ns: 'terminology' }),
        customerCount: t('duesReport.customerCount', { ns: 'terminology' }),
        lineCount: t('duesReport.lineCount', { ns: 'terminology' }),
        reportDate: t('duesReport.reminderDate', { ns: 'terminology' }),
        colCode: t('duesReport.colCode', { ns: 'terminology' }),
        colName: t('duesReport.colCustomerName', { ns: 'terminology' }),
        colCurrency: t('duesReport.colCurrency', { ns: 'terminology' }),
        colDebit: t('duesReport.colDebit', { ns: 'terminology' }),
        colCredit: t('duesReport.colCredit', { ns: 'terminology' }),
        colBalance: t('duesReport.colBalance', { ns: 'terminology' }),
        colLastPayment: t('duesReport.colLastPayment', { ns: 'terminology' }),
        colLastPaymentDate: t('duesReport.colLastPaymentDate', { ns: 'terminology' }),
        colNote: t('duesReport.colNote', { ns: 'terminology' }),
        sumCurrency: t('duesReport.colCurrency', { ns: 'terminology' }),
        sumCustomerCount: t('duesReport.colPartyCount', { ns: 'terminology' }),
        sumDebitBalances: t('duesReport.sumDebitBalances', { ns: 'terminology' }),
        sumCreditBalances: t('duesReport.sumCreditBalances', { ns: 'terminology' }),
        sumNet: t('duesReport.sumNet', { ns: 'terminology' }),
        debitSide: arAccountingDebitSide(),
        creditSide: arAccountingCreditSide(),
        noData: t('duesReport.noData', { ns: 'terminology' }),
        noTotals: t('duesReport.noTotals', { ns: 'terminology' }),
        fetchFailed: t('duesReport.fetchFailed', { ns: 'terminology' }),
        page: t('duesReport.page', { ns: 'terminology' }),
        of: t('duesReport.of', { ns: 'terminology' }),
      },
    });

  const handleExportCustomerDuesPDF = async (mode: 'all' | 'non-zero', format: 'pdf' | 'excel' = 'pdf') => {
    setCustomerDuesExportChoiceOpen(false);
    setCustomerDuesExporting(true);
    try {
      const res = await listCustomers({ status: 'active', page: 1, pageSize: 1000 });
      const customers = res.data;
      const perCustomer: DuesRow[][] = new Array(customers.length);
      let failedCount = 0;
      const failedIdx: number[] = [];
      // على دفعات صغيرة حتى لا نُغرق الخادم بمئات الطلبات المتزامنة
      const BATCH = 3;
      for (let i = 0; i < customers.length; i += BATCH) {
        await Promise.all(
          customers.slice(i, i + BATCH).map(async (customer, j) => {
            try {
              const statementRes = await getCustomerStatement(customer.id, { toDate });
              perCustomer[i + j] = buildCustomerDuesRows(customer, statementRes.data.rows);
            } catch {
              failedCount += 1; failedIdx.push(i + j);
              perCustomer[i + j] = [failedDuesRow(customer)];
            }
          }),
        );
      }
      // إعادة محاولة الكشوف الفاشلة فقط (خادم مشغول/انقطاع): جولتان بعد انتظار، ولا يُعاد ما نجح
      for (let round = 1; round <= 2 && failedIdx.length; round += 1) {
        showToast({ type: 'info', message: ts('dues.retry', { count: failedIdx.length, round }) });
        await new Promise((r) => window.setTimeout(r, 4000 * round));
        const stillFailed: number[] = [];
        for (let k = 0; k < failedIdx.length; k += 2) {
          await Promise.all(failedIdx.slice(k, k + 2).map(async (idx) => {
            try { const sr = await getCustomerStatement(customers[idx].id, { toDate }); perCustomer[idx] = buildCustomerDuesRows(customers[idx], sr.data.rows); failedCount -= 1; }
            catch { stillFailed.push(idx); }
          }));
        }
        failedIdx.length = 0; failedIdx.push(...stillFailed);
      }
      const rows = perCustomer.flat();
      const exportRows = mode === 'non-zero' ? rows.filter(isNonZeroDuesRow) : rows;
      if (!exportRows.length) {
        showToast({ type: 'warning', message: t('toast.noDuesToExport') });
        return;
      }
      const fileSuffix = mode === 'non-zero' ? t('fileName.duesOnlySuffix') : t('fileName.comprehensiveSuffix');
      if (format === 'excel') exportHtmlToExcel(renderCustomerDuesPdfHtml(exportRows), `${t('fileName.customerDuesPrefix')}_${fileSuffix}_${toDate}`, 'الذمم');
      else await exportPrintHtmlToPdf(
        renderCustomerDuesPdfHtml(exportRows),
        `${t('fileName.customerDuesPrefix')}_${fileSuffix}_${toDate}`,
        { orientation: 'portrait' },
      );
      showToast(
        failedCount > 0
          ? { type: 'warning', message: t('toast.duesExportedWithFailures', { count: failedCount }) }
          : {
              type: 'success',
              message:
                mode === 'non-zero'
                  ? t('toast.duesExportedNonZero', { count: exportRows.length })
                  : t('toast.duesExportedAll'),
            },
      );
    } catch (error) {
      showToast({ type: 'error', message: error instanceof Error ? error.message : t('toast.duesExportFailed') });
    } finally {
      setCustomerDuesExporting(false);
    }
  };

  const statementPrintHtml = useMemo(() => {
    if (displayAccountStatement?.customer) {
      return buildTelegramCustomerAccountStatementHtml({
        customerName: displayAccountStatement.customer.name,
        customerPhone: displayAccountStatement.customer.phone ?? null,
        customerAddress: displayAccountStatement.customer.address ?? null,
        fromDate,
        toDate,
        openingBalance: displayAccountStatement.openingBalance,
        rows: displayAccountStatement.rows,
        totals: displayAccountStatement.totals,
        currency: displayCurrency,
        currencyStripsHtml,
        byCurrency: splitByCurrency,
        invoiceDetailsBySourceId,
        invoiceDetailsByDocumentNo,
        saleInvoices: dbSaleInvoicesFromApi,
        hideAmounts: hideFinancialColumns,
      });
    }
    if (!selectedCustomer) return '';
    return renderCustomerStatementPdfHtml({
      customerName: selectedCustomer.name,
      customerPhone: selectedCustomer.phone,
      customerAddress: selectedCustomer.address,
      fromDate,
      toDate,
      fabricItems,
      totals,
      balance: { amount: balance.amount, type: balance.type },
      hideFinancialColumns,
    });
  }, [
    displayAccountStatement,
    displayCurrency,
    currencyStripsHtml,
    splitByCurrency,
    selectedCustomer,
    fromDate,
    toDate,
    invoiceDetailsBySourceId,
    invoiceDetailsByDocumentNo,
    dbSaleInvoicesFromApi,
    fabricItems,
    totals,
    balance,
    hideFinancialColumns,
  ]);

  const statementPrintFileName = `${buildCustomerStatementFileName(
    selectedCustomer?.name || accountStatement?.customer?.name || 'عميل',
    fromDate,
    toDate,
  )}.pdf`;

  const paySig = useMemo(
    () =>
      JSON.stringify({
        selectedCustomerId,
        paymentMode,
        payAmount: String(payAmount).replace(/,/g, '').trim(),
        payDate,
        payCashboxId,
        payNote: payNote.trim(),
      }),
    [selectedCustomerId, paymentMode, payAmount, payDate, payCashboxId, payNote],
  );
  const payAttempt = useIdempotentAttempt(paySig);

  const closePaymentModal = () => {
    if (payAttempt.submitting) return;
    if (payAttempt.closeBlocked()) {
      showToast({ type: 'warning', message: i18n.t('unknownOutcome.closeBlocked', { ns: 'common' }) });
      return;
    }
    payAttempt.resetAttempt('');
    setPaymentModalOpen(false);
    setPayAmount('');
    setPayNote('');
    setPayDate(todayYmd());
    const def = cashboxes.find((b) => b.is_default) ?? cashboxes[0];
    setPayCashboxId(def?.id ?? '');
  };

  const submitReceivePayment = async () => {
    if (!selectedCustomerId) {
      showToast({ type: 'warning', message: t('toast.chooseCustomerFirst') });
      return;
    }
    const amount = Number(String(payAmount).replace(/,/g, ''));
    if (!amount || Number.isNaN(amount) || amount <= 0) {
      showToast({ type: 'warning', message: t('toast.invalidAmount') });
      return;
    }
    const uuidRe =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (!uuidRe.test(selectedCustomerId)) {
      showToast({ type: 'warning', message: t('toast.voucherNeedsRegisteredCustomer') });
      return;
    }
    if (!payCashboxId) {
      showToast({ type: 'warning', message: t('toast.chooseCashboxForVoucher') });
      return;
    }
    if (!uuidRe.test(payCashboxId)) {
      showToast({ type: 'error', message: t('toast.invalidCashboxId') });
      return;
    }
    const snap = payAttempt.beginSubmit(paySig);
    if (!snap) return;
    const cur = cashboxes.find((x) => x.id === payCashboxId)?.currency_code ?? 'USD';
    const descParts = [payNote.trim(), t('voucherDescription.statementSuffix')].filter(Boolean);
    try {
      let savedRow: VoucherRow;
      if (snap.createdDocId) {
        payAttempt.recordConfirmDispatched();
        savedRow = await confirmVoucherForAttempt(snap.createdDocId, {
          confirmAlreadySentInThisAttempt: snap.confirmDispatched,
        });
      } else {
        const created = await createVoucher({
          clientRequestId: snap.clientRequestId,
          voucherType: paymentMode === 'payment' ? 'PAYMENT' : 'RECEIPT',
          voucherDate: payDate,
          cashboxId: payCashboxId,
          partyType: 'CUSTOMER',
          partyId: selectedCustomerId,
          partyName: selectedCustomer?.name ?? t('voucherDescription.customerFallback'),
          amount,
          currencyCode: cur,
          description: descParts.length ? descParts.join(' — ') : null,
        });
        payAttempt.recordCreatedDoc(created.data.id, created.data.voucher_no);
        payAttempt.recordConfirmDispatched();
        savedRow = await confirmVoucherForAttempt(created.data.id, {
          confirmAlreadySentInThisAttempt: snap.confirmDispatched,
          knownStatus: created.data.status,
        });
      }
      payAttempt.finishSuccess('');
      const baseMsg =
        paymentMode === 'payment'
          ? t('toast.paymentVoucherRecorded')
          : t('toast.receiptVoucherRecorded');
      showToast({
        type: 'success',
        message: `${baseMsg} (${savedRow.voucher_no})`,
      });
      setVoucherRefreshTick((n) => n + 1);
    } catch (e) {
      const { unknownOutcome } = payAttempt.finishError(e);
      showToast({
        type: unknownOutcome ? 'warning' : 'error',
        message: unknownOutcome
          ? i18n.t('unknownOutcome.message', { ns: 'common' })
          : e instanceof Error
            ? e.message
            : t('toast.voucherCreateFailed'),
      });
      return;
    }
    closePaymentModal();
  };

  const discountSig = useMemo(
    () =>
      JSON.stringify({
        selectedCustomerId,
        discountAmount: String(discountAmount).replace(/,/g, '').trim(),
        discountDate,
        discountCurrency: discountCurrency.trim().toUpperCase() || 'USD',
        discountDescription: discountDescription.trim(),
        discountNotes: discountNotes.trim(),
      }),
    [selectedCustomerId, discountAmount, discountDate, discountCurrency, discountDescription, discountNotes],
  );
  const discountAttempt = useIdempotentAttempt(discountSig);

  const closeDiscountModal = () => {
    if (discountBusy || discountAttempt.submitting) return;
    if (discountAttempt.closeBlocked()) {
      showToast({ type: 'warning', message: i18n.t('unknownOutcome.closeBlocked', { ns: 'common' }) });
      return;
    }
    discountAttempt.resetAttempt('');
    setDiscountModalOpen(false);
    setDiscountAmount('');
    setDiscountDescription('');
    setDiscountNotes('');
    setDiscountDate(format(new Date(), 'yyyy-MM-dd'));
    setDiscountCurrency(branchPricing.currency);
    setDiscountExchangeRate('1');
  };

  const submitCustomerDiscount = async () => {
    if (!selectedCustomerId) {
      showToast({ type: 'warning', message: t('toast.chooseCustomerFirst') });
      return;
    }
    const uuidRe =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (!uuidRe.test(selectedCustomerId)) {
      showToast({ type: 'warning', message: t('toast.discountNeedsRegisteredCustomer') });
      return;
    }
    const amount = Number(String(discountAmount).replace(/,/g, ''));
    if (!amount || Number.isNaN(amount) || amount <= 0) {
      showToast({ type: 'warning', message: t('toast.invalidDiscountAmount') });
      return;
    }
    const snap = discountAttempt.beginSubmit(discountSig);
    if (!snap) return;
    const currencyCode = discountCurrency.trim().toUpperCase() || branchPricing.currency;
    // الحسم بعملة غير الدولار يبقى بعملته بلا تحويل ولا معادل دولار.
    const rate = 1;
    const description = discountDescription.trim() || t('discount.defaultDescription', { name: selectedCustomer?.name ?? t('voucherDescription.customerFallback') });
    setDiscountBusy(true);
    try {
      const created = await createCustomerDiscount({
        clientRequestId: snap.clientRequestId,
        customerId: selectedCustomerId,
        discountDate,
        amount,
        currencyCode,
        exchangeRateToUsd: rate,
        convertToUsd: currencyCode === 'USD',
        description,
        notes: discountNotes.trim() || null,
      });
      discountAttempt.finishSuccess('');
      showToast({
        type: 'success',
        message: t('toast.discountRecorded', { discountNo: created.discount_no }),
      });
      setVoucherRefreshTick((n) => n + 1);
      setDiscountModalOpen(false);
      setDiscountAmount('');
      setDiscountDescription('');
      setDiscountNotes('');
      setDiscountDate(format(new Date(), 'yyyy-MM-dd'));
      setDiscountCurrency(branchPricing.currency);
      setDiscountExchangeRate('1');
    } catch (e) {
      const { unknownOutcome } = discountAttempt.finishError(e);
      showToast({
        type: unknownOutcome ? 'warning' : 'error',
        message: unknownOutcome
          ? i18n.t('unknownOutcome.message', { ns: 'common' })
          : e instanceof ApiRequestError
            ? e.message
            : t('toast.discountRecordFailed'),
      });
    } finally {
      setDiscountBusy(false);
    }
  };

  const customerClosingBalance = accountStatement?.totals.closingBalance ?? null;
  const accountStatementCurrency = nativeFetchCurrency ?? 'USD';
  const qty = (value: unknown) => Number(value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });


  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <InvoicePriceEditModal
        open={Boolean(priceEditInvoiceId)}
        kind="SALES"
        invoiceId={priceEditInvoiceId}
        onClose={() => setPriceEditInvoiceId(null)}
        onSaved={() => { setPriceEditInvoiceId(null); setVoucherRefreshTick((n) => n + 1); }}
      />
      <A4PreviewModal
        open={printPreviewOpen}
        title={t('print.a4Title')}
        html={statementPrintHtml}
        pageSize="A4"
        orientation="portrait"
        defaultFileName={statementPrintFileName}
        onClose={() => setPrintPreviewOpen(false)}
        onPrinted={() => setPrintPreviewOpen(false)}
        onExported={() => setPrintPreviewOpen(false)}
      />
      {cancelDiscount && (
        <ReasonDialog danger title={t('discountCancel.title')} confirmLabel={t('discountCancel.confirm')} onClose={() => setCancelDiscount(null)}
          onConfirm={async (reason) => {
            await cancelCustomerDiscount(cancelDiscount.id, reason);
            showToast({ type: 'success', message: t('discountCancel.done', { discountNo: cancelDiscount.no }) });
            setCancelDiscount(null);
            setVoucherRefreshTick((n) => n + 1);
          }}>
          <p className="text-slate-600">{t('discountCancel.effect', { discountNo: cancelDiscount.no, amount: cancelDiscount.amount })}</p>
        </ReasonDialog>
      )}
      {openSource && <StatementDocumentDrawer source={openSource} amountsHidden={hideFinancialColumns} onClose={() => setOpenSource(null)} />}
      <StatementHeader
        kind="customer"
        title={t('page.title')}
        partyName={selectedCustomer?.name}
        partyDetail={[selectedCustomer?.phone, selectedCustomer?.address].filter(Boolean).join(' · ')}
        ready={!accountStatementLoading && !statementByCurrencyLoading && Boolean(selectedCustomerId && statementPrintHtml)}
        hidden={hideFinancialColumns}
        onToggleAmounts={() => setHideFinancialColumns((value) => !value)}
        onPrint={() => setPrintPreviewOpen(true)}
        onExcel={() => exportHtmlToExcel(statementPrintHtml, buildCustomerStatementFileName(displayAccountStatement?.customer?.name || selectedCustomer?.name || 'عميل', fromDate, toDate), 'كشف')}
        onShare={() => setShareOpen(true)}
        primary={{ label: t('toolbar.receivePayment'), icon: <Banknote className="h-4 w-4" />, testId: 'customer-statement-receive', onClick: () => { setPaymentMode('receipt'); setPaymentModalOpen(true); } }}
        more={[
          { key: 'pay', label: t('toolbar.paymentVoucher'), icon: ArrowUpCircle, onClick: () => { setPaymentMode('payment'); setPaymentModalOpen(true); }, testId: 'customer-more-pay' },
          { key: 'discount', label: t('toolbar.customerDiscount'), icon: Percent, disabled: !selectedCustomerId, onClick: () => { if (!discountModalOpen) setDiscountCurrency(branchPricing.currency); setDiscountModalOpen(true); }, testId: 'customer-more-discount' },
          { key: 'cartela', label: ts('more.cartela'), icon: Layers, disabled: !selectedCustomerId, to: `/cartela/custody?customerId=${selectedCustomerId}`, testId: 'customer-more-cartela' },
          { key: 'log', label: ts('more.customerLog'), icon: History, disabled: !selectedCustomerId, to: `/customers/log?partyId=${selectedCustomerId}`, testId: 'customer-more-log' },
          { key: 'dues', label: ts('more.customerDues'), icon: customerDuesExporting ? Loader2 : Users, disabled: customerDuesExporting, onClick: () => setCustomerDuesExportChoiceOpen(true), testId: 'customer-more-dues' },
          { key: 'batch', label: t('toolbar.batchExport'), icon: Download, onClick: () => setBatchExportOpen(true), testId: 'customer-more-batch' },
          { key: 'import', label: tLegacy('toolbar.importLegacyStatement'), icon: FileText, disabled: !selectedCustomerId, onClick: () => setLegacyImportModalOpen(true), testId: 'customer-more-import' },
        ]}
      />

      <div className="rounded-xl border [&>:first-child]:rounded-t-xl [&>:last-child]:rounded-b-xl border-[#E5E3EB] bg-white">
         <div className="border-b border-[#E5E3EB] bg-[#F8F8FA] px-3.5 py-2.5">
           <div className="flex flex-wrap items-center gap-2">
             <div className="w-full sm:w-72">
               <SmartPartySearch
                 options={customerOptions}
                 selectedId={selectedCustomerId}
                 placeholder={t('filters.customerSearchPlaceholder')}
                 hideStatus
                 onSelect={(id) => {
                   setPreset('manual');
                   setDateAutoRange(true);
                   setSelectedCustomerId(id);
                   setSearchParams(id ? { customerId: id } : {}, { replace: true });
                 }}
               />
             </div>
               <select
                 value={preset}
                 onChange={(e) => setPreset(e.target.value as StatementPreset)}
                 className={FILTER_FIELD}
                 aria-label={t('filters.filterByLabel')}
                 title={t('filters.filterBySelectTitle')}
               >
                 {(['manual', 'highest_debt', 'most_payments', 'top_buyer_fabric'] as StatementPreset[]).map((key) => (
                   <option key={key} value={key}>
                     {getPresetLabel(key)}
                   </option>
                 ))}
               </select>
             {preset === 'top_buyer_fabric' && (
                 <select
                   value={fabricPresetKey}
                   onChange={(e) => setFabricPresetKey(e.target.value)}
                   className={FILTER_FIELD}
                   aria-label={t('filters.fabricTypeLabel')}
                 >
                   <option value="">{t('filters.chooseFabricOption')}</option>
                   {fabricOptions.map((name) => (
                     <option key={name} value={name}>
                       {name}
                     </option>
                   ))}
                 </select>
             )}
               <StatementPeriodControl
                 inline
                 mode={dateAutoRange ? 'full' : 'custom'}
                 fromDate={fromDate}
                 toDate={toDate}
                 fullFrom={statementRange?.fullFrom}
                 fullTo={statementRange?.fullTo}
                 loading={statementRangeLoading}
                 onModeChange={(m) => {
                   if (m === 'full') {
                     setDateAutoRange(true);
                     if (statementRange) {
                       setFromDate(statementRange.fullFrom);
                       setToDate(statementRange.fullTo);
                     }
                   } else {
                     setDateAutoRange(false);
                   }
                 }}
                 onRangeChange={(f, tVal) => {
                   setDateAutoRange(false);
                   setFromDate(f);
                   setToDate(tVal);
                 }}
                 testIdPrefix="customer-period"
               />
           </div>

           {presetBanner && (
             <div className="mt-2 rounded-md border border-indigo-100 bg-indigo-50/80 px-3 py-1.5 text-xs text-indigo-900">
               {presetBanner}
             </div>
           )}
         </div>

        {hideFinancialColumns && <AmountsHiddenNote onShow={() => setHideFinancialColumns(false)} />}
        {selectedCustomer && (
          <>
            {!hideFinancialColumns && (
              <StatementSummary
                kind="customer"
                strips={currencyStrips}
                entries={statementByCurrency?.byCurrency ?? []}
                loading={statementByCurrencyLoading}
                error={statementByCurrencyError}
                fallback={currenciesPending ? null : accountFinancialSummary && { currency: statementCurrency, ...accountFinancialSummary }}
                converted={accountFinancialSummary && currencyStrips.some((s) => s.conversion) ? { currency: statementCurrency, closing: accountFinancialSummary.closing } : null}
              />
            )}
            {/* أرقام محلية تقديرية: لا تظهر إلا حين لا يتوفر كشف الخادم */}
            {!hideFinancialColumns && !accountFinancialSummary && !accountStatementLoading && (
              <div className="border-b border-[#E5E3EB] p-3.5">
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                    <div className="border border-slate-200 bg-slate-50 px-3 py-2 rounded-lg">
                      <div className="text-[10px] font-bold text-slate-500 whitespace-nowrap">{t('balanceCards.invoiceBalanceLocal')}</div>
                      <div className={`mt-0.5 text-xs font-bold whitespace-nowrap ${balance.color === 'indigo' ? 'text-indigo-700' : 'text-emerald-700'}`}>
                        {balance.amount.toLocaleString(undefined, { minimumFractionDigits: 2 })}{' '}
                        <span className="text-[10px] font-normal text-slate-500">{statementCurrency}</span>{' '}
                        <span className="text-[10px] font-normal text-slate-500">({displayDebitCredit(balance.type)})</span>
                      </div>
                    </div>

                    <div className="border border-slate-200 bg-slate-50 px-3 py-2 rounded-lg">
                      <div className="text-[10px] font-bold text-slate-500 whitespace-nowrap">{t('balanceCards.vouchersServerPeriod')}</div>
                      <div className="mt-0.5 text-xs font-bold text-slate-800 whitespace-nowrap">
                        {t('balanceCards.receiptsPaymentsNet', { receipts: voucherSummary.receipts.toLocaleString(undefined, { minimumFractionDigits: 2 }), payments: voucherSummary.payments.toLocaleString(undefined, { minimumFractionDigits: 2 }), net: voucherSummary.net.toLocaleString(undefined, { minimumFractionDigits: 2 }) })}


                      </div>
                    </div>

                    <div className="border border-slate-200 bg-slate-50 px-3 py-2 rounded-lg">
                      <div className="text-[10px] font-bold text-slate-500 whitespace-nowrap">{t('balanceCards.balanceAfterVouchers')}</div>
                      <div className={`mt-0.5 text-xs font-bold whitespace-nowrap ${balanceCombined.color === 'indigo' ? 'text-indigo-700' : 'text-emerald-700'}`}>
                        {balanceCombined.amount.toLocaleString(undefined, { minimumFractionDigits: 2 })}{' '}
                        <span className="text-[10px] font-normal text-slate-500">({displayDebitCredit(balanceCombined.type)})</span>
                      </div>
                    </div>
                  </div>
                {vouchersLoading && <div className="mt-1 text-[11px] text-slate-400">{t('balanceCards.loadingVouchers')}</div>}
              </div>
            )}
          </>
        )}

        <StatementMovements
          kind="customer"
          tables={movementTables}
          hidden={hideFinancialColumns}
          loading={accountStatementLoading || currenciesPending}
          error={accountStatementError}
          emptyLabel={t('statementTable.noMovements')}
          controls={accountStatement && !hideFinancialColumns && (
              <>
               <span className="font-bold whitespace-nowrap">{t('statementTable.displayCurrencyLabel')}</span>
               <select
                 value={displayChoice}
                 onChange={(e) => setDisplayChoice(e.target.value)}
                 className="min-h-9 rounded-lg border border-[#E5E3EB] bg-white px-2 font-bold text-[#242333]"
               >
                 <option value="NONE">{t('statementTable.noConversionOption')}</option>
                 <option value="USD">USD</option>
                 {exchangeRates
                   .filter((r) => r.currency_code !== 'USD' && r.is_active)
                   .map((r) => (
                     <option key={r.currency_code} value={r.currency_code}>
                       {r.currency_code}
                     </option>
                   ))}
               </select>
               <ExchangeRatePopupButton
                 onRatesChange={setExchangeRates}
                 buttonClassName="inline-flex items-center gap-1 bg-white border border-slate-300 text-slate-700 px-2 py-1.5 rounded-lg hover:bg-slate-50 text-xs font-medium"
               />
              </>
          )}
          onOpen={setOpenSource}
          onEditPrices={canEditPrices ? setPriceEditInvoiceId : undefined}
          voucherPath={voucherPath}
          rowActions={(row) => (row.type === 'CUSTOMER_DISCOUNT' && row.sourceId && !hideFinancialColumns && canDeleteUser(priceMe, 'customers') ? (
            <button type="button" data-testid="customer-discount-cancel" onClick={() => setCancelDiscount({ id: row.sourceId!, no: row.documentNo, amount: `${qty(row.creditOriginal ?? row.credit)} ${row.currency}` })} className="ms-2 inline-flex min-h-9 items-center rounded-lg bg-rose-50 px-2.5 font-sans text-xs font-bold text-rose-700 hover:bg-rose-100">
              {t('discountCancel.button')}
            </button>
          ) : null)}
        />

        {selectedCustomer && fabricItems.length > 0 && (
          <StatementSection title={ts('section.fabrics')} testId="section-fabrics" open={openSections.has('fabrics')} onToggle={() => toggleSection('fabrics')} summary={<QuantitiesLine rolls={totals.totalRolls} meters={totals.totalQuantity} kg={totals.totalKg} />}>
        <StickyTable>
          <table className="w-full text-start text-sm max-2xl:[&_:is(td,th)]:px-2.5">
            <thead className="bg-[#F8F8FA] text-[13px] text-[#68657A]">
              <tr>
                <th className="px-4 py-4 whitespace-nowrap">{t('itemsTable.colDate')}</th>
                <th className="px-4 py-4 whitespace-nowrap">{t('itemsTable.colReference')}</th>
                <th className="px-4 py-4 whitespace-nowrap">{t('itemsTable.colFabricName')}</th>
                <th className="px-4 py-4 whitespace-nowrap">{t('itemsTable.colFabricCode')}</th>
                <th className="px-4 py-4 whitespace-nowrap">{t('itemsTable.colRollsCount')}</th>
                <th className="px-4 py-4 whitespace-nowrap">{t('itemsTable.colQuantity')}</th>
                <th className="px-4 py-4 whitespace-nowrap">{t('itemsTable.colUnit')}</th>
                {!hideFinancialColumns && <th className="px-4 py-4 whitespace-nowrap">{t('itemsTable.colUnitPrice')}</th>}
                {!hideFinancialColumns && <th className="px-4 py-4 whitespace-nowrap">{t('itemsTable.colTotal')}</th>}
                {!hideFinancialColumns && <th className="px-4 py-4 whitespace-nowrap">{t('itemsTable.colPayments')}</th>}
                {!hideFinancialColumns && <th className="px-4 py-4 whitespace-nowrap">{t('itemsTable.colRemaining')}</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {fabricItems.length === 0 ? (
                <tr>
                  <td colSpan={hideFinancialColumns ? 7 : 11} className="px-4 py-8 text-center text-slate-500 bg-white">
                    {t('itemsTable.noLines')}
                  </td>
                </tr>
              ) : (
                fabricItems.map(item => (
                  <tr key={item.id} className="hover:bg-slate-50 transition-colors bg-white">
                    <td className="whitespace-nowrap px-4 py-4 font-medium text-slate-600">{item.date}</td>
                    <td className="px-4 py-4 text-slate-500 font-medium">{item.invoiceRef}</td>
                    <td className="px-4 py-4 font-bold text-slate-800">{item.fabricName}</td>
                    <td className="px-4 py-4 text-slate-600 font-mono">{item.fabricCode}</td>
                    <td className="px-4 py-4 text-center font-bold text-violet-700">{item.rollsCount.toLocaleString()}</td>
                    <td className="px-4 py-4 text-start font-semibold text-slate-700">{item.quantity.toLocaleString()}</td>
                    <td className="px-4 py-4 text-center text-slate-600">{statementTypeLabel(item.unit)}</td>
                    {!hideFinancialColumns && <td className="px-4 py-4 text-start font-semibold text-slate-700">{item.moneyHidden ? '—' : item.unitPrice.toLocaleString('en-US', { minimumFractionDigits: 2 })}</td>}
                    {!hideFinancialColumns && <td className="px-4 py-4 text-start font-semibold text-blue-600">{item.moneyHidden ? '—' : formatMoney2(item.total)}</td>}
                    {!hideFinancialColumns && <td className="px-4 py-4 text-start font-semibold text-emerald-600">{item.moneyHidden ? '—' : formatMoney2(item.payments)}</td>}
                    {!hideFinancialColumns && <td className="px-4 py-4 text-start font-semibold text-rose-600">{item.moneyHidden ? '—' : formatMoney2(item.remaining)}</td>}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </StickyTable>
          </StatementSection>
        )}

        {selectedCustomer && (
          <StatementSection title={ts('section.byColor')} testId="section-by-color" open={statementViewMode === 'detail'} onToggle={() => setStatementViewMode((mode) => (mode === 'detail' ? 'current' : 'detail'))} summary={ts('section.byColorHint')}>
            {itemColorLoading ? (
              <div className="p-6 text-center text-slate-500 text-sm">{t('detailView.loading')}</div>
            ) : itemColorRows.length === 0 ? (
              <div className="p-6 text-center text-slate-500 text-sm">{t('detailView.empty')}</div>
            ) : (
              <div className="divide-y divide-slate-100">
                {Array.from(
                  itemColorRows.reduce((map, row) => {
                    const key = `${row.material_name}::${row.material_code}`;
                    if (!map.has(key)) map.set(key, []);
                    map.get(key)!.push(row);
                    return map;
                  }, new Map<string, CustomerItemColorSalesRow[]>()),
                ).map(([materialKey, colorRows]) => {
                  const isExpanded = expandedMaterials.has(materialKey);
                  const materialTotals = colorRows.reduce(
                    (acc, r) => ({
                      rollCount: acc.rollCount + r.roll_count,
                      meters: acc.meters + Number(r.net_meters_after_returns),
                      kg: acc.kg + Number(r.net_kg_after_returns ?? r.kg_sold ?? 0),
                      amount: acc.amount + Number(r.net_amount_after_returns),
                    }),
                    { rollCount: 0, meters: 0, kg: 0, amount: 0 },
                  );
                  return (
                    <div key={materialKey}>
                      <button
                        type="button"
                        onClick={() => setExpandedMaterials((prev) => {
                          const next = new Set(prev);
                          if (next.has(materialKey)) next.delete(materialKey); else next.add(materialKey);
                          return next;
                        })}
                        className="w-full flex items-center justify-between px-4 py-2.5 hover:bg-slate-50 text-start"
                      >
                        <span className="font-bold text-slate-900 flex items-center gap-2">
                          <span className="text-slate-400">{isExpanded ? '▾' : '◂'}</span>
                          {colorRows[0].material_name}
                          <span className="text-xs text-slate-400 font-mono">{colorRows[0].material_code}</span>
                        </span>
                        <span className="text-xs text-slate-600 font-mono flex gap-3">
                          <span>{t('detailView.colRolls')}: {materialTotals.rollCount}</span>
                          <span>{t('detailView.colMeters')}: {materialTotals.meters.toLocaleString(undefined, { minimumFractionDigits: 2 })} {ts('move.meter')}</span>
                          {materialTotals.kg > 0 && <span>{ts('move.kg')}: {materialTotals.kg.toLocaleString(undefined, { minimumFractionDigits: 2 })}</span>}
                          {!hideFinancialColumns && <span className="font-bold text-slate-900">{materialTotals.amount.toLocaleString(undefined, { minimumFractionDigits: 2 })} {itemDetailCurrencyLabel}</span>}
                        </span>
                      </button>
                      {isExpanded && (
                        <div className="bg-slate-50 px-4 pb-2">
                          <table className="w-full text-xs">
                            <thead className="text-slate-500">
                              <tr>
                                <th className="py-1.5 text-start font-bold">{t('detailView.colColor')}</th>
                                <th className="py-1.5 text-start font-bold">{t('detailView.colRolls')}</th>
                                <th className="py-1.5 text-start font-bold">{t('detailView.colMeters')} ({ts('move.meter')})</th>
                                <th className="py-1.5 text-start font-bold">{ts('move.kg')}</th>
                                {!hideFinancialColumns && <th className="py-1.5 text-start font-bold">{t('detailView.colAmount')}</th>}
                                <th className="py-1.5 text-start font-bold">{t('detailView.colReturned')}</th>
                                <th className="py-1.5 text-start font-bold">{t('detailView.colInvoices')}</th>
                              </tr>
                            </thead>
                            <tbody>
                              {colorRows.map((row) => (
                                <tr key={`${row.color_name}-${row.color_code}`} className="border-t border-slate-200">
                                  <td className="py-1.5 pr-2">{row.color_name} {row.color_code ? <span className="text-slate-400 font-mono">({row.color_code})</span> : null}</td>
                                  <td className="py-1.5 font-mono">{row.roll_count}</td>
                                  <td className="py-1.5 font-mono">{Number(row.net_meters_after_returns).toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>
                                  <td className="py-1.5 font-mono">{Number(row.kg_sold ?? 0) > 0 ? Number(row.net_kg_after_returns ?? row.kg_sold).toLocaleString(undefined, { minimumFractionDigits: 2 }) : '—'}</td>
                                  {!hideFinancialColumns && <td className="py-1.5 font-mono font-bold">{Number(row.net_amount_after_returns).toLocaleString(undefined, { minimumFractionDigits: 2 })} {itemDetailCurrencyLabel}</td>}
                                  <td className="py-1.5 font-mono text-rose-600">
                                    {Number(row.returned_kg ?? 0) > 0 ? `${qty(row.returned_kg)} ${ts('move.kg')}` : Number(row.returned_meters) > 0 ? `${qty(row.returned_meters)} ${ts('move.meter')}` : '—'}
                                    {!hideFinancialColumns && Number(row.returned_amount) > 0 && ` (${qty(row.returned_amount)} ${itemDetailCurrencyLabel})`}
                                  </td>
                                  <td className="py-1.5">
                                    <div className="flex flex-wrap gap-1.5">
                                      {row.invoice_refs.map((ref) => (
                                        <button
                                          key={ref.sourceId}
                                          type="button"
                                          onClick={() => setOpenSource({ sourceType: 'SALES_INVOICE', sourceId: ref.sourceId, documentNo: ref.documentNo })}
                                          className="text-[#54349A] hover:underline font-mono"
                                        >
                                          {ref.documentNo}
                                        </button>
                                      ))}
                                    </div>
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </StatementSection>
        )}

        {selectedCustomer && partyVouchers.length > 0 && (
          <StatementSection title={ts('section.vouchers')} testId="section-vouchers" open={openSections.has('vouchers')} onToggle={() => toggleSection('vouchers')} summary={partyVouchers.length}>
            <StickyTable>
              <table className="w-full text-start text-sm">
                <thead className="bg-[#F8F8FA] text-[13px] text-[#68657A]">
                  <tr>
                    <th className="px-4 py-3">{t('vouchersTable.colDate')}</th>
                    <th className="px-4 py-3">{t('vouchersTable.colVoucher')}</th>
                    <th className="px-4 py-3">{t('vouchersTable.colType')}</th>
                    <th className="px-4 py-3">{t('vouchersTable.colCashbox')}</th>
                    {!hideFinancialColumns && <th className="px-4 py-3">{t('vouchersTable.colAmount')}</th>}
                    {!hideFinancialColumns && <th className="px-4 py-3">{t('vouchersTable.colStatement')}</th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {partyVouchers.map((v) => (
                    <tr key={v.id} className="bg-white hover:bg-slate-50">
                      <td className="px-4 py-3 text-slate-600">{fmtDate(v.voucher_date)}</td>
                      <td className="px-4 py-3 font-mono text-xs">{v.voucher_no}</td>
                      <td className="px-4 py-3">
                        {v.voucher_type === 'RECEIPT' ? (
                          <span className="text-emerald-700 font-semibold">{t('vouchersTable.receiptBadge')}</span>
                        ) : (
                          <span className="text-rose-700 font-semibold">{t('vouchersTable.paymentBadge')}</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-slate-600 text-xs">{v.cashbox_name ?? '—'}</td>
                      {!hideFinancialColumns && (
                        <>
                          <td className="px-4 py-3 font-mono">
                            {Number(v.amount).toLocaleString(undefined, { minimumFractionDigits: 2 })} {v.currency_code}
                          </td>
                          <td className="px-4 py-3 text-slate-600 max-w-xs truncate" title={v.description ?? ''}>
                            {v.description ?? '—'}
                          </td>
                        </>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </StickyTable>
          </StatementSection>
        )}


      </div>

      {paymentModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-[2px]" role="dialog" aria-modal="true">
          <div
            className={`relative w-full max-w-lg rounded-2xl border bg-gradient-to-br via-white shadow-2xl ring-1 ${
              isPaymentMode
                ? 'border-rose-400/50 from-rose-500/20 to-rose-400/[0.07] shadow-rose-900/10 ring-rose-500/20'
                : 'border-emerald-400/50 from-emerald-500/20 to-emerald-400/[0.07] shadow-emerald-900/10 ring-emerald-500/20'
            }`}
          >
            <button
              type="button"
              onClick={closePaymentModal}
              disabled={payAttempt.submitting}
              className="absolute left-4 top-4 rounded-lg p-1.5 text-slate-500 hover:bg-white/80 hover:text-slate-800 transition disabled:opacity-40"
              aria-label={t('common.close')}
            >
              <X className="w-5 h-5" />
            </button>

            <div className={`border-b px-6 pb-4 pt-6 pr-14 ${isPaymentMode ? 'border-rose-500/20' : 'border-emerald-500/20'}`}>
              <h3 className={`text-xl font-bold flex items-center gap-2 ${isPaymentMode ? 'text-rose-900' : 'text-emerald-900'}`}>
                <FileText className={`w-6 h-6 ${isPaymentMode ? 'text-rose-600' : 'text-emerald-600'}`} />
                {isPaymentMode ? t('paymentModal.titlePayment') : t('paymentModal.titleReceipt')}
              </h3>
              <p className={`text-sm mt-1 ${isPaymentMode ? 'text-rose-800/80' : 'text-emerald-800/80'}`}>
                {isPaymentMode ? t('paymentModal.descPayment') : t('paymentModal.descReceipt')}
              </p>
            </div>

            <div className="space-y-5 p-6">
              <UnknownOutcomeBanner
                visible={payAttempt.unknownOutcome}
                verifying={payAttempt.submitting}
                onVerify={() => void submitReceivePayment()}
                testId="customer-pay-unknown-outcome"
              />
              <fieldset disabled={payAttempt.fieldsLocked} className="space-y-5 border-0 p-0 m-0 min-w-0">
              <div className="rounded-xl bg-white/70 p-4 border border-emerald-200/60 shadow-inner">
                <p className="text-xs font-semibold text-slate-500 mb-1">{t('paymentModal.customerLabel')}</p>
                <p className="text-lg font-bold text-slate-900">{selectedCustomer?.name ?? '—'}</p>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <label className="block text-sm font-medium text-slate-700">{isPaymentMode ? t('paymentModal.amountPaidLabel', { currency: paymentFormCurrency }) : t('paymentModal.amountReceivedLabel', { currency: paymentFormCurrency })}</label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={payAmount}
                    onChange={(e) => setPayAmount(e.target.value)}
                    placeholder="0.00"
                    className={`w-full rounded-lg border bg-white/90 px-3 py-2.5 text-lg font-bold shadow-sm focus:outline-none focus:ring-2 ${
                      isPaymentMode
                        ? 'border-rose-200 text-rose-700 focus:border-rose-400 focus:ring-rose-400/40'
                        : 'border-emerald-200 text-emerald-700 focus:border-emerald-400 focus:ring-emerald-400/40'
                    }`}
                  />
                </div>
                <div className="space-y-2">
                  <label className="block text-sm font-medium text-slate-700">{t('paymentModal.entryDateLabel')}</label>
                  <DateInput
                    value={payDate}
                    onChange={(e) => setPayDate(e.target.value)}
                    className={`w-full rounded-lg border bg-white/90 px-3 py-2.5 shadow-sm focus:outline-none focus:ring-2 ${
                      isPaymentMode
                        ? 'border-rose-200 focus:border-rose-400 focus:ring-rose-400/40'
                        : 'border-emerald-200 focus:border-emerald-400 focus:ring-emerald-400/40'
                    }`}
                  />
                </div>
              </div>

              <div className="space-y-2">
                <label className="block text-sm font-medium text-slate-700">{isPaymentMode ? t('paymentModal.cashboxFromLabel') : t('paymentModal.cashboxToLabel')}</label>
                <div className="relative">
                  <CreditCard className={`pointer-events-none absolute right-3 top-2.5 h-5 w-5 ${isPaymentMode ? 'text-rose-500/70' : 'text-emerald-500/70'}`} />
                  <select
                    value={payCashboxId}
                    onChange={(e) => setPayCashboxId(e.target.value)}
                    className={`w-full rounded-lg border bg-white/90 py-2.5 pr-10 pl-3 shadow-sm focus:outline-none focus:ring-2 ${
                      isPaymentMode
                        ? 'border-rose-200 focus:border-rose-400 focus:ring-rose-400/40'
                        : 'border-emerald-200 focus:border-emerald-400 focus:ring-emerald-400/40'
                    }`}
                  >
                    <option value="">{t('paymentModal.chooseCashbox')}</option>
                    {cashboxes.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name} ({b.code}) — {b.currency_code}
                      </option>
                    ))}
                  </select>
                  {cashboxes.length === 0 && (
                    <p className="text-xs text-amber-700 mt-1">{t('paymentModal.noCashboxesWarning')}</p>
                  )}
                </div>
              </div>

              <div className="space-y-2">
                <label className="block text-sm font-medium text-slate-700">{t('paymentModal.statementLabel')}</label>
                <input
                  type="text"
                  value={payNote}
                  onChange={(e) => setPayNote(e.target.value)}
                  placeholder={isPaymentMode ? t('paymentModal.placeholderPayment') : t('paymentModal.placeholderReceipt')}
                  className={`w-full rounded-lg border bg-white/90 px-3 py-2.5 shadow-sm focus:outline-none focus:ring-2 ${
                    isPaymentMode
                      ? 'border-rose-200 focus:border-rose-400 focus:ring-rose-400/40'
                      : 'border-emerald-200 focus:border-emerald-400 focus:ring-emerald-400/40'
                  }`}
                />
              </div>
              </fieldset>

              <div className="flex flex-wrap gap-3 pt-2">
                <button
                  type="button"
                  disabled={payAttempt.fieldsLocked}
                  onClick={() => void submitReceivePayment()}
                  className={`flex-1 min-w-[140px] rounded-xl px-4 py-3 font-semibold text-white shadow-lg transition disabled:opacity-60 ${
                    isPaymentMode
                      ? 'bg-rose-600 shadow-rose-700/25 hover:bg-rose-700'
                      : 'bg-emerald-600 shadow-emerald-700/25 hover:bg-emerald-700'
                  }`}
                >
                  {t('paymentModal.saveAndRecord')}
                </button>
                <button
                  type="button"
                  disabled={payAttempt.submitting}
                  onClick={closePaymentModal}
                  className="rounded-xl border border-slate-200 bg-white px-4 py-3 font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  {t('common.cancel')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {legacyImportModalOpen && selectedCustomerId && (
        <CustomerLegacyImportModal
          open={legacyImportModalOpen}
          customerId={selectedCustomerId}
          onClose={() => setLegacyImportModalOpen(false)}
          onImported={() => {
            setVoucherRefreshTick((v) => v + 1);
          }}
        />
      )}

      {discountModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-[2px]" role="dialog" aria-modal="true">
          <div className="relative w-full max-w-lg rounded-2xl border border-violet-400/50 bg-gradient-to-br from-violet-500/20 via-white to-violet-400/[0.07] shadow-2xl ring-1 ring-violet-500/20">
            <button
              type="button"
              onClick={closeDiscountModal}
              disabled={discountBusy || discountAttempt.submitting}
              className="absolute left-4 top-4 rounded-lg p-1.5 text-slate-500 hover:bg-white/80 hover:text-slate-800 transition disabled:opacity-40"
              aria-label={t('common.close')}
            >
              <X className="w-5 h-5" />
            </button>

            <div className="border-b border-violet-500/20 px-6 pb-4 pt-6 pr-14">
              <h3 className="text-xl font-bold text-violet-900 flex items-center gap-2">
                <Percent className="w-6 h-6 text-violet-600" />
                {t('discountModal.title')}
              </h3>
              <p className="text-sm mt-1 text-violet-800/80">
                {t('discountModal.description')}
              </p>
            </div>

            <div className="space-y-5 p-6">
              <UnknownOutcomeBanner
                visible={discountAttempt.unknownOutcome}
                verifying={discountBusy || discountAttempt.submitting}
                onVerify={() => void submitCustomerDiscount()}
                testId="customer-discount-unknown-outcome"
              />
              <fieldset disabled={discountBusy || discountAttempt.fieldsLocked} className="space-y-5 border-0 p-0 m-0 min-w-0">
              <div className="rounded-xl bg-white/70 p-4 border border-violet-200/60 shadow-inner">
                <p className="text-xs font-semibold text-slate-500 mb-1">{t('discountModal.customerLabel')}</p>
                <p className="text-lg font-bold text-slate-900">{selectedCustomer?.name ?? '—'}</p>
                {customerClosingBalance != null && !hideFinancialColumns && (
                  <p className="text-sm text-slate-600 mt-2">
                    {t('discountModal.currentBalance')}{' '}
                    <span className="font-bold text-indigo-700">
                      <BalanceWithSide kind="customer" value={customerClosingBalance} /> {accountStatementCurrency}
                    </span>
                  </p>
                )}
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <label className="block text-sm font-medium text-slate-700">{t('discountModal.amountLabel')}</label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={discountAmount}
                    onChange={(e) => setDiscountAmount(e.target.value)}
                    placeholder="0.00"
                    className="w-full rounded-lg border border-violet-200 bg-white/90 px-3 py-2.5 text-lg font-bold text-violet-700 shadow-sm focus:outline-none focus:ring-2 focus:border-violet-400 focus:ring-violet-400/40"
                  />
                </div>
                <div className="space-y-2">
                  <label className="block text-sm font-medium text-slate-700">{t('discountModal.dateLabel')}</label>
                  <DateInput
                    value={discountDate}
                    onChange={(e) => setDiscountDate(e.target.value)}
                    className="w-full rounded-lg border border-violet-200 bg-white/90 px-3 py-2.5 shadow-sm focus:outline-none focus:ring-2 focus:border-violet-400 focus:ring-violet-400/40"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <label className="block text-sm font-medium text-slate-700">{t('discountModal.currencyLabel')}</label>
                  <select
                    data-testid="customer-discount-currency"
                    value={discountCurrency}
                    onChange={(e) => setDiscountCurrency(e.target.value)}
                    className="w-full rounded-lg border border-violet-200 bg-white/90 px-3 py-2.5 shadow-sm focus:outline-none focus:ring-2 focus:border-violet-400 focus:ring-violet-400/40"
                  >
                    <option value="USD">{t('discountModal.usdOption')}</option>
                    <option value="EGP">{t('discountModal.egpOption')}</option>
                    <option value="SYP">{t('discountModal.sypOption')}</option>
                    <option value="TRY">{t('discountModal.tryOption')}</option>
                    <option value="SAR">{t('discountModal.sarOption')}</option>
                  </select>
                </div>
                {isNativeEgpRateIgnored(branchPricing.currency, discountCurrency) ? (
                  <div className="flex items-end">
                    <p
                      data-testid="customer-discount-native-egp-notice"
                      className="w-full rounded-lg border border-violet-200/70 bg-violet-50/60 px-3 py-2.5 text-xs text-slate-600"
                    >
                      {t('discountModal.nativeEgpNotice')}
                    </p>
                  </div>
                ) : discountCurrency !== 'USD' ? (
                  <div className="space-y-2">
                    <label className="block text-sm font-medium text-slate-700">{t('discountModal.exchangeRateLabel')}</label>
                    <input
                      data-testid="customer-discount-exchange-rate"
                      type="number"
                      min={0}
                      step="0.000001"
                      value={discountExchangeRate}
                      onChange={(e) => setDiscountExchangeRate(e.target.value)}
                      className="w-full rounded-lg border border-violet-200 bg-white/90 px-3 py-2.5 shadow-sm font-mono text-left focus:outline-none focus:ring-2 focus:border-violet-400 focus:ring-violet-400/40"
                      dir="ltr"
                    />
                  </div>
                ) : null}
              </div>

              <div className="space-y-2">
                <label className="block text-sm font-medium text-slate-700">{t('discountModal.reasonLabel')}</label>
                <input
                  type="text"
                  value={discountDescription}
                  onChange={(e) => setDiscountDescription(e.target.value)}
                  placeholder={t('discountModal.reasonPlaceholder')}
                  className="w-full rounded-lg border border-violet-200 bg-white/90 px-3 py-2.5 shadow-sm focus:outline-none focus:ring-2 focus:border-violet-400 focus:ring-violet-400/40"
                />
              </div>

              <div className="space-y-2">
                <label className="block text-sm font-medium text-slate-700">{t('discountModal.notesLabel')}</label>
                <input
                  type="text"
                  value={discountNotes}
                  onChange={(e) => setDiscountNotes(e.target.value)}
                  className="w-full rounded-lg border border-violet-200 bg-white/90 px-3 py-2.5 shadow-sm focus:outline-none focus:ring-2 focus:border-violet-400 focus:ring-violet-400/40"
                />
              </div>
              </fieldset>

              <div className="flex flex-wrap gap-3 pt-2">
                <button
                  type="button"
                  disabled={discountBusy || discountAttempt.fieldsLocked}
                  onClick={() => void submitCustomerDiscount()}
                  className="flex-1 min-w-[140px] rounded-xl px-4 py-3 font-semibold text-white shadow-lg transition bg-violet-600 shadow-violet-700/25 hover:bg-violet-700 disabled:opacity-60"
                >
                  {discountBusy ? t('discountModal.saving') : t('discountModal.saveAndPost')}
                </button>
                <button
                  type="button"
                  onClick={closeDiscountModal}
                  disabled={discountBusy || discountAttempt.submitting}
                  className="rounded-xl border border-slate-200 bg-white px-4 py-3 font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  {t('common.cancel')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {customerDuesExportChoiceOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-md overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
              <h3 className="text-lg font-bold text-slate-900">{t('duesExportModal.title')}</h3>
              <button
                type="button"
                onClick={() => setCustomerDuesExportChoiceOpen(false)}
                disabled={customerDuesExporting}
                className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 disabled:opacity-50"
                aria-label={t('common.close')}
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="space-y-3 p-6">
              <p className="text-sm text-slate-600">{t('duesExportModal.chooseType')}</p>
              <button
                type="button"
                disabled={customerDuesExporting}
                onClick={() => void handleExportCustomerDuesPDF('all')}
                className="flex w-full items-center justify-between rounded-xl border border-slate-200 bg-white px-4 py-3 text-start hover:bg-slate-50 disabled:opacity-60"
              >
                <Download className="h-5 w-5 shrink-0 text-slate-500" />
                <div>
                  <div className="font-bold text-slate-900">{t('duesExportModal.fullExport')}</div>
                  <div className="text-sm text-slate-500">{t('duesExportModal.fullExportDesc')}</div>
                </div>
              </button>
              <button
                type="button"
                disabled={customerDuesExporting}
                onClick={() => void handleExportCustomerDuesPDF('non-zero')}
                className="flex w-full items-center justify-between rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-3 text-start hover:bg-indigo-100 disabled:opacity-60"
              >
                <Download className="h-5 w-5 shrink-0 text-indigo-600" />
                <div>
                  <div className="font-bold text-indigo-900">{t('duesExportModal.duesOnlyExport')}</div>
                  <div className="text-sm text-indigo-700">{t('duesExportModal.duesOnlyExportDesc')}</div>
                </div>
              </button>
              <div className="grid grid-cols-2 gap-2 border-t pt-3">
                <button type="button" disabled={customerDuesExporting} onClick={() => void handleExportCustomerDuesPDF('all', 'excel')} className="rounded-xl border border-emerald-600 bg-white px-3 py-2 text-sm font-bold text-emerald-700 hover:bg-emerald-50 disabled:opacity-60" data-testid="dues-excel-all">{ts('dues.excelAll')}</button>
                <button type="button" disabled={customerDuesExporting} onClick={() => void handleExportCustomerDuesPDF('non-zero', 'excel')} className="rounded-xl border border-emerald-600 bg-white px-3 py-2 text-sm font-bold text-emerald-700 hover:bg-emerald-50 disabled:opacity-60" data-testid="dues-excel-nonzero">{ts('dues.excelOpen')}</button>
              </div>
            </div>
          </div>
        </div>
      )}

      {shareOpen && selectedCustomerId && (
        <StatementShareModal
          kind="customer"
          partyId={selectedCustomerId}
          partyCode={displayAccountStatement?.customer?.code ?? null}
          partyName={displayAccountStatement?.customer?.name || selectedCustomer?.name}
          partyPhone={displayAccountStatement?.customer?.phone || selectedCustomer?.phone}
          telegramEnabled={displayAccountStatement?.customer?.telegram_enabled}
          initialMode={dateAutoRange ? 'full' : 'custom'}
          initialFrom={fromDate}
          initialTo={toDate}
          initialCurrency={nativeFetchCurrency ?? (displayChoice !== 'NONE' ? displayChoice : undefined)}
          hideAmounts={hideFinancialColumns}
          onClose={() => setShareOpen(false)}
        />
      )}

      {batchExportOpen && (
        <BatchStatementExportModal
          type="customer"
          customers={customerOptions}
          invoices={combinedSaleInvoices}
          initialPartyId={selectedCustomerId || undefined}
          defaultFromDate={fromDate}
          defaultToDate={toDate}
          hideFinancialColumns={hideFinancialColumns}
          onClose={() => setBatchExportOpen(false)}
        />
      )}
    </div>
  );
};

/** كشف الحساب مالي: لا يُعرض لمن لا يملك «الأمور المالية» (الخادم يرفض أيضاً). */
const FILTER_FIELD = 'min-h-10 rounded-lg border border-[#E5E3EB] bg-white px-2.5 text-sm text-[#242333] focus:border-[#54349A] focus:outline-none max-sm:w-full';

export const CustomerStatement = () => {
  const { t: ts } = useTranslation('statements');
  const [me, setMe] = React.useState<AuthUser | null | undefined>(undefined);
  React.useEffect(() => { void fetchMe().then(setMe).catch(() => setMe(null)); }, []);
  if (me === undefined) return null;
  if (!canSeeFinanceUser(me, 'customers')) {
    return <div className="mx-auto max-w-xl rounded-xl border border-amber-200 bg-amber-50 p-6 text-center font-bold text-amber-900">{ts('denied')}</div>;
  }
  return <CustomerStatementInner />;
};
