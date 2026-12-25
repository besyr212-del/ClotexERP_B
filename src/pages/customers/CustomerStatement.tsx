import { DateInput } from '../../components/common/DateInput';
import { useLiveRefresh } from '../../lib/liveSync';
import { exportHtmlToExcel } from '../../lib/excelExport';
import { fmtDate } from '../../lib/dateFormat';
import { fetchMe, type AuthUser } from '../../lib/api/authApi';
import { canPriceUser, canSeeFinanceUser } from '../../lib/priceAccess';
import { InvoicePriceEditModal } from '../../components/statements/InvoicePriceEditModal';
import React, { useState, useMemo, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import i18n from '../../i18n/config';
import { useStore } from '../../store/useStore';
import { ArrowUpCircle, FileText, Printer, Download, Calendar, MessageCircle, X, CreditCard, Banknote, Filter, Loader2, Percent } from 'lucide-react';
import { format } from 'date-fns';
import { exportPrintHtmlToPdf } from '../../lib/printing/documentPrint';
import { exportToPDF, renderCustomerStatementPdfHtml } from '../../lib/pdfExport';
import { buildTelegramCustomerAccountStatementHtml } from '../../lib/printing/telegramDocumentHtml';
import { sanitizePartyNotesForExport } from '../../lib/printing/sanitizeExportNotes';
import { renderCustomerDuesReportHtml } from '../../lib/printing/renderCustomerDuesReport';
import { buildCustomerDuesRows, failedDuesRow, isNonZeroDuesRow, type DuesRow } from '../../lib/customers/customerDuesReport';
import { buildCustomerStatementFileName } from '../../lib/printing/documentFileNames';
import { sendTelegramAccountStatementPdf, sendTelegramStatementPdf } from '../../lib/telegramStatement';
import { BatchStatementExportModal } from '../../components/statements/BatchStatementExportModal';
import { StatementPeriodControl } from '../../components/statements/StatementPeriodControl';
import { StatementShareModal } from '../../components/statements/StatementShareModal';
import { CustomerLegacyImportModal } from '../../components/customers/CustomerLegacyImportModal';
import { A4PreviewModal } from '../../components/printing/A4PreviewModal';
import { BRAND } from '../../branding';
import { arAccountingCreditSide, arAccountingDebitSide } from '../../lib/i18n/arTerminology';
import { listVouchers, createVoucher, confirmVoucher, type VoucherRow } from '../../lib/api/vouchersApi';
import { listCashboxes, type CashboxDto } from '../../lib/api/cashboxesApi';
import {
  getCustomerStatement,
  getCustomerStatementByCurrency,
  getPartyStatementRange,
  type PartyStatementRange,
  type PartyStatementData,
  type PartyStatementByCurrencyData,
} from '../../lib/api/partyStatementsApi';
import { useNavigate, useSearchParams } from 'react-router-dom';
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
import { createCustomerDiscount } from '../../lib/api/customerDiscountsApi';
import { listExchangeRates, type ExchangeRateDto } from '../../lib/api/exchangeRatesApi';
import { ExchangeRatePopupButton } from '../../components/treasury/ExchangeRatePopupButton';
import { CurrencyStripsPanel } from '../../components/statements/CurrencyStripsPanel';
import { buildCurrencyStrips } from '../../lib/statements/currencySummary';
import { formatMoney2, roundMoney2 } from '../../lib/statements/moneyRound';
import { buildPendingChecksSummary, renderPendingChecksSummaryHtml } from '../../lib/statements/pendingChecksSummary';
import { buildCurrencyStripsHtmlForStatement } from '../../lib/printing/currencyStripsForStatement';
import { listSalesByItemColorForCustomer, type CustomerItemColorSalesRow } from '../../lib/api/reportsApi';
import { ApiRequestError } from '../../lib/api/client';
import type { Customer, Invoice } from '../../types';
import { useToast } from '../../components/NonBlockingToast';
import { SmartPartySearch } from '../../components/SmartPartySearch';

function getPresetLabel(key: StatementPreset): string {
  return i18n.t(`customerStatement:presets.${key}`);
}

function displayDebitCredit(value: 'مدين' | 'دائن'): string {
  return value === 'مدين' ? i18n.t('customerStatement:labels.debit') : i18n.t('customerStatement:labels.credit');
}

const CustomerStatementInner = () => {
  const { t } = useTranslation('customerStatement');
  const tLegacy = (key: string, options?: Record<string, unknown>) => i18n.t(key, { ns: 'customerLegacyStatement', ...options });
  const { showToast } = useToast();
  const { customers, invoices, inventory, transactions } = useStore();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [apiCustomers, setApiCustomers] = useState<ApiCustomer[]>([]);
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>('');
  const [statementViewMode, setStatementViewMode] = useState<'current' | 'detail'>('current');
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
  const [discountCurrency, setDiscountCurrency] = useState('USD');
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
  const nativeFetchCurrency = displayChoice === 'NONE' ? nativeCurrency : null;
  const displayCurrency =
    displayChoice === 'NONE'
      ? nativeCurrency || String(statementByCurrency?.byCurrency?.[0]?.currency ?? '').trim().toUpperCase() || 'USD'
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
        const list = res.data ?? [];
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

  const openAccountStatementSource = (row: { sourceType?: string; sourceId?: string; documentNo: string }) => {
    if (row.sourceType === 'SALES_INVOICE' || row.sourceType === 'PURCHASE_INVOICE') {
      navigate(`/invoices/statement/${row.sourceId}`);
      return;
    }
    if (row.sourceType === 'VOUCHER') {
      navigate(`/bonds/records/${row.sourceId}`);
      return;
    }
    if (row.sourceType === 'RETURN_INVOICE') {
      navigate('/invoices/returns');
      showToast({ type: 'warning', message: t('toast.openedReturnsPage', { documentNo: row.documentNo }) });
    }
  };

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

  const accountStatementDisplayRows = useMemo(() => {
    if (!displayAccountStatement?.rows?.length) return [];
    return flattenAccountStatementDisplayRows({
      rows: displayAccountStatement.rows,
      openingBalance: displayAccountStatement.openingBalance,
      saleInvoices: dbSaleInvoicesFromApi,
      invoiceDetailsBySourceId,
      invoiceDetailsByDocumentNo,
    });
  }, [displayAccountStatement, dbSaleInvoicesFromApi, invoiceDetailsBySourceId, invoiceDetailsByDocumentNo]);

  const accountFinancialSummary = useMemo(() => {
    if (!displayAccountStatement) return null;
    const closing = displayAccountStatement.totals.closingBalance;
    const closingType: 'مدين' | 'دائن' = closing >= 0 ? 'مدين' : 'دائن';

    let lastPayment: { date: string; amount: number; documentNo: string } | null = null;
    for (let i = displayAccountStatement.rows.length - 1; i >= 0; i -= 1) {
      const row = displayAccountStatement.rows[i] as (typeof displayAccountStatement.rows)[number] & { isReturnedCheckReceipt?: boolean };
      if (row.credit > 0 && row.type === 'RECEIPT_VOUCHER' && !row.isReturnedCheckReceipt) {
        lastPayment = { date: row.date, amount: row.credit, documentNo: row.documentNo };
        break;
      }
    }

    return {
      debit: displayAccountStatement.totals.debit,
      credit: displayAccountStatement.totals.credit,
      closingBalance: Math.abs(closing),
      closingType,
      lastPayment,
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
        showToast({ type: 'info', message: `تعذّر ${failedIdx.length} كشف مؤقتاً (الخادم مشغول) — إعادة محاولة الكشوف الفاشلة فقط (${round}/2)…` });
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

  // Handle PDF Export
  const handleExportPDF = async () => {
    try {
      if (displayAccountStatement?.customer) {
        const pdfHtml = buildTelegramCustomerAccountStatementHtml({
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
          invoiceDetailsBySourceId: invoiceDetailsBySourceId,
          invoiceDetailsByDocumentNo,
          saleInvoices: dbSaleInvoicesFromApi,
        });
        await exportPrintHtmlToPdf(
          pdfHtml,
          buildCustomerStatementFileName(displayAccountStatement.customer.name, fromDate, toDate),
        );
        return;
      }

      if (!selectedCustomer || fabricItems.length === 0) {
        showToast({ type: 'warning', message: t('toast.loadDataFirst') });
        return;
      }
      await exportToPDF({
        customerName: selectedCustomer.name,
        customerPhone: selectedCustomer.phone,
        customerAddress: selectedCustomer.address,
        fromDate,
        toDate,
        fabricItems,
        totals,
        balance: {
          amount: balance.amount,
          type: balance.type
        },
        hideFinancialColumns
      });
    } catch {
      showToast({ type: 'error', message: t('toast.pdfGenericError') });
    }
  };

  const sortedAccountStatementRows = useMemo(() => {
    if (!displayAccountStatement?.rows?.length) return [];
    return flattenAccountStatementDisplayRows({
      rows: displayAccountStatement.rows,
      openingBalance: displayAccountStatement.openingBalance,
      saleInvoices: dbSaleInvoicesFromApi,
      invoiceDetailsBySourceId,
      invoiceDetailsByDocumentNo,
    });
  }, [displayAccountStatement, dbSaleInvoicesFromApi, invoiceDetailsBySourceId, invoiceDetailsByDocumentNo]);

  const statementPrintHtml = useMemo(() => {
    console.log('[CustomerStatement] recomputing statementPrintHtml, dbSaleInvoicesFromApi:', dbSaleInvoicesFromApi.length, 'accountStatement rows:', displayAccountStatement?.rows?.length ?? 0);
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
        invoiceDetailsBySourceId,
        invoiceDetailsByDocumentNo,
        saleInvoices: dbSaleInvoicesFromApi,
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

  const buildStatementPrintHtml = () => statementPrintHtml;

  const statementPrintFileName = `${buildCustomerStatementFileName(
    selectedCustomer?.name || accountStatement?.customer?.name || 'عميل',
    fromDate,
    toDate,
  )}.pdf`;

  const handleShareWhatsApp = () => {
    if (!selectedCustomer || fabricItems.length === 0) {
      showToast({ type: 'warning', message: t('toast.loadStatementDataFirst') });
      return;
    }

    const loc = i18n.language === 'ar' ? 'ar' : 'tr';
    const message = [
      t('whatsapp.customerStatementHeader', { ns: 'terminology', name: selectedCustomer.name }),
      t('whatsapp.periodRange', { ns: 'terminology', from: fromDate, to: toDate }),
      t('whatsapp.itemsLineCount', { ns: 'terminology', count: totals.itemCount }),
      t('whatsapp.totalRolls', { ns: 'terminology', count: totals.totalRolls.toLocaleString(loc) }),
      t('whatsapp.totalMeters', { ns: 'terminology', meters: totals.totalQuantity.toLocaleString(loc) }),
      t('whatsapp.totalRollsAgain', { ns: 'terminology', count: totals.totalRolls.toLocaleString(loc) }),
      accountFinancialSummary
        ? t('whatsapp.totalDebitCredit', { ns: 'terminology', debit: accountFinancialSummary.debit.toLocaleString(loc), credit: accountFinancialSummary.credit.toLocaleString(loc) })
        : null,
      accountFinancialSummary
        ? t('whatsapp.finalBalanceWithType', { ns: 'terminology', type: displayDebitCredit(accountFinancialSummary.closingType), amount: accountFinancialSummary.closingBalance.toLocaleString(loc) })
        : t('whatsapp.balanceWithType', { ns: 'terminology', type: displayDebitCredit(balance.type), amount: balance.amount.toLocaleString(loc) }),
      accountFinancialSummary?.lastPayment
        ? t('whatsapp.lastPaymentOn', { ns: 'terminology', amount: accountFinancialSummary.lastPayment.amount.toLocaleString(loc), date: accountFinancialSummary.lastPayment.date })
        : null,
      t('whatsapp.generatedByBrand', { ns: 'terminology', brand: BRAND.name, tagline: BRAND.tagline, descriptionAr: BRAND.descriptionAr }),
    ].filter(Boolean).join('\n');

    window.open(`https://wa.me/?text=${encodeURIComponent(message)}`, '_blank', 'noopener,noreferrer');
  };

  const handleSendTelegram = async () => {
    try {
      if (displayAccountStatement?.customer) {
        const closing = displayAccountStatement.totals.closingBalance;
        const closingLabel = closing >= 0 ? arAccountingDebitSide() : arAccountingCreditSide();
        const pdfHtml = statementPrintHtml || buildTelegramCustomerAccountStatementHtml({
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
          invoiceDetailsBySourceId: invoiceDetailsBySourceId,
          invoiceDetailsByDocumentNo,
          saleInvoices: dbSaleInvoicesFromApi,
        });
        await sendTelegramAccountStatementPdf({
          partyType: 'customer',
          partyId: displayAccountStatement.customer.id,
          partyName: displayAccountStatement.customer.name,
          fromDate,
          toDate,
          openingBalance: displayAccountStatement.openingBalance,
          debitTotal: displayAccountStatement.totals.debit,
          creditTotal: displayAccountStatement.totals.credit,
          closingLabel,
          closingAmount: Math.abs(closing),
          currency: displayCurrency,
          rowsCount: displayAccountStatement.rows.length,
          pdfHtml,
          fileName: `customer-account-statement-${displayAccountStatement.customer.id}-${fromDate}-${toDate}.pdf`,
        });
        showToast({ type: 'success', message: t('toast.telegramSent') });
        return;
      }

      if (!selectedCustomer || fabricItems.length === 0) {
        showToast({ type: 'warning', message: t('toast.loadStatementDataFirst') });
        return;
      }

      const pdfHtml = renderCustomerStatementPdfHtml({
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
      await sendTelegramStatementPdf({
        partyType: 'customer',
        partyId: selectedCustomer.id,
        partyName: selectedCustomer.name,
        fromDate,
        toDate,
        itemCount: totals.itemCount,
        totalAmount: totals.totalAmount,
        totalPayments: totals.totalPayments,
        balanceLabel: balance.type,
        balanceAmount: balance.amount,
        pdfHtml,
        fileName: `customer-statement-${selectedCustomer.id}-${fromDate}-${toDate}.pdf`,
      });
      showToast({ type: 'success', message: t('toast.telegramSent') });
    } catch (error) {
      showToast({ type: 'error', message: error instanceof Error ? error.message : t('toast.telegramSendFailed') });
    }
  };

  const closePaymentModal = () => {
    setPaymentModalOpen(false);
    setPayAmount('');
    setPayNote('');
    setPayDate(new Date().toISOString().split('T')[0]);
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
    const cur = cashboxes.find((x) => x.id === payCashboxId)?.currency_code ?? 'USD';
    const descParts = [payNote.trim(), t('voucherDescription.statementSuffix')].filter(Boolean);
    try {
      const created = await createVoucher({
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
      await confirmVoucher(created.data.id);
      showToast({
        type: 'success',
        message:
          paymentMode === 'payment'
            ? t('toast.paymentVoucherRecorded')
            : t('toast.receiptVoucherRecorded'),
      });
      setVoucherRefreshTick((n) => n + 1);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('toast.voucherCreateFailed') });
      return;
    }
    closePaymentModal();
  };

  const closeDiscountModal = () => {
    setDiscountModalOpen(false);
    setDiscountAmount('');
    setDiscountDescription('');
    setDiscountNotes('');
    setDiscountDate(format(new Date(), 'yyyy-MM-dd'));
    setDiscountCurrency('USD');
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
    const currencyCode = discountCurrency.trim().toUpperCase() || 'USD';
    // الحسم بعملة غير الدولار يبقى بعملته بلا تحويل ولا معادل دولار.
    const rate = 1;
    const description = discountDescription.trim() || t('discount.defaultDescription', { name: selectedCustomer?.name ?? t('voucherDescription.customerFallback') });
    setDiscountBusy(true);
    try {
      const created = await createCustomerDiscount({
        customerId: selectedCustomerId,
        discountDate,
        amount,
        currencyCode,
        exchangeRateToUsd: rate,
        convertToUsd: currencyCode === 'USD',
        description,
        notes: discountNotes.trim() || null,
      });
      showToast({
        type: 'success',
        message: t('toast.discountRecorded', { discountNo: created.discount_no }),
      });
      setVoucherRefreshTick((n) => n + 1);
      closeDiscountModal();
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof ApiRequestError ? e.message : t('toast.discountRecordFailed'),
      });
    } finally {
      setDiscountBusy(false);
    }
  };

  const customerClosingBalance = accountStatement?.totals.closingBalance ?? null;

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
         <div className="flex justify-between items-end">
         <div>
           <h2 className="text-2xl font-bold text-slate-900">{t('page.title')}</h2>
           <p className="text-slate-500 mt-1">{t('page.subtitle')}</p>
         </div>
         <div className="flex gap-2">
           <button type="button" disabled={!selectedCustomerId} className="border border-violet-300 bg-white text-violet-700 px-4 py-2 rounded-lg hover:bg-violet-50 transition font-medium disabled:opacity-50" onClick={() => navigate(`/cartela/custody?customerId=${selectedCustomerId}`)}>
             <span>{t('toolbar.cartelaStatement', { defaultValue: 'كشف الكارتيلات' })}</span>
           </button>
           <button className="bg-indigo-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-700 transition shadow-sm font-medium" onClick={() => setPrintPreviewOpen(true)}>
             <Printer className="w-4 h-4" />
             <span>{t('toolbar.printPdf')}</span>
           </button>
           <button
             type="button"
             disabled={!statementPrintHtml}
             className="bg-white border border-emerald-600 text-emerald-700 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-emerald-50 transition shadow-sm font-medium disabled:opacity-40"
             onClick={() => exportHtmlToExcel(statementPrintHtml, buildCustomerStatementFileName(displayAccountStatement?.customer?.name || selectedCustomer?.name || 'عميل', fromDate, toDate), 'كشف')}
             data-testid="customer-statement-excel"
           >
             <Download className="w-4 h-4" />
             <span>Excel</span>
           </button>
           <button
             type="button"
             disabled={customerDuesExporting}
             className="bg-white border border-slate-200 text-slate-800 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-slate-50 transition shadow-sm font-medium disabled:opacity-60"
             onClick={() => setCustomerDuesExportChoiceOpen(true)}
           >
             {customerDuesExporting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
             <span>{t('toolbar.exportDuesPdf')}</span>
           </button>
           <button
             type="button"
             className="bg-white border border-indigo-200 text-indigo-700 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-50 transition shadow-sm font-medium"
             onClick={() => setBatchExportOpen(true)}
           >
             <Download className="w-4 h-4" />
             <span>{t('toolbar.batchExport')}</span>
           </button>
           <button
             type="button"
             onClick={() => setHideFinancialColumns((value) => !value)}
             className={`border px-4 py-2 rounded-lg flex items-center gap-2 transition shadow-sm font-medium ${
               hideFinancialColumns
                 ? 'bg-amber-50 text-amber-700 border-amber-200 hover:bg-amber-100'
                 : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
             }`}
           >
             <span>{hideFinancialColumns ? t('toolbar.showAmounts') : t('toolbar.hideAmounts')}</span>
           </button>
           <button
             type="button"
             disabled={!selectedCustomerId}
             className="bg-emerald-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-emerald-700 transition shadow-sm font-medium disabled:opacity-40"
             onClick={() => {
               if (selectedCustomerId && /^[0-9a-f-]{36}$/i.test(selectedCustomerId)) setShareOpen(true);
               else handleShareWhatsApp();
             }}
             data-testid="customer-statement-share"
           >
             <MessageCircle className="w-4 h-4" />
             <span>{t('toolbar.shareWhatsApp')}</span>
           </button>
           <button
             type="button"
             disabled={!selectedCustomerId}
             className="bg-sky-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-sky-700 transition shadow-sm font-medium disabled:opacity-40"
             onClick={() => {
               if (selectedCustomerId && /^[0-9a-f-]{36}$/i.test(selectedCustomerId)) setShareOpen(true);
               else void handleSendTelegram();
             }}
             data-testid="customer-statement-telegram"
           >
             <MessageCircle className="w-4 h-4" />
             <span>{t('toolbar.sendTelegram')}</span>
           </button>
           <button
             type="button"
             onClick={() => {
               setPaymentMode('receipt');
               setPaymentModalOpen(true);
             }}
             className="bg-gradient-to-r from-emerald-500/20 to-emerald-500/0 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-emerald-500/30 transition shadow-sm font-medium border border-emerald-500/50 text-emerald-600"
           >
             <Banknote className="w-4 h-4" />
             <span>{t('toolbar.receivePayment')}</span>
           </button>
           <button
             type="button"
             onClick={() => {
               setPaymentMode('payment');
               setPaymentModalOpen(true);
             }}
             className="bg-gradient-to-r from-rose-500/20 to-rose-500/0 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-rose-500/30 transition shadow-sm font-medium border border-rose-500/50 text-rose-600"
           >
             <ArrowUpCircle className="w-4 h-4" />
             <span>{t('toolbar.paymentVoucher')}</span>
           </button>
           <button
             type="button"
             onClick={() => setDiscountModalOpen(true)}
             disabled={!selectedCustomerId}
             className="bg-gradient-to-r from-violet-500/20 to-violet-500/0 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-violet-500/30 transition shadow-sm font-medium border border-violet-500/50 text-violet-700 disabled:opacity-40"
           >
             <Percent className="w-4 h-4" />
             <span>{t('toolbar.customerDiscount')}</span>
           </button>
           <button
             type="button"
             onClick={() => {
               // الزر لا يُعطَّل بصمت: بلا عميل محدد نُنبّه المستخدم لاختيار العميل أولاً
               if (!selectedCustomerId) {
                 showToast({ type: 'warning', message: 'اختر العميل أولاً من القائمة أعلاه ثم اضغط استيراد كشف الحساب من Excel' });
                 return;
               }
               setLegacyImportModalOpen(true);
             }}
             aria-disabled={!selectedCustomerId}
             title={selectedCustomerId ? undefined : 'اختر العميل أولاً'}
             className={`bg-white border border-slate-300 text-slate-700 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-slate-50 transition shadow-sm font-medium ${selectedCustomerId ? '' : 'opacity-60'}`}
           >
             <FileText className="w-4 h-4" />
             <span>{tLegacy('toolbar.importLegacyStatement')}</span>
           </button>
         </div>
       </div>

<div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
         <div className="p-4 border-b border-slate-200 bg-slate-50">
           <div className="flex flex-wrap lg:flex-nowrap items-end gap-3">
             <div className="space-y-1 w-full lg:w-auto lg:flex-1 min-w-[220px]">
               <label className="block text-xs font-bold text-slate-600">{t('filters.chooseCustomerLabel')}</label>
               <SmartPartySearch
                 options={customerOptions}
                 selectedId={selectedCustomerId}
                 placeholder={t('filters.customerSearchPlaceholder')}
                 emptyLabel={t('filters.customerEmptyLabel')}
                 onSelect={(id) => {
                   setPreset('manual');
                   setDateAutoRange(true);
                   setSelectedCustomerId(id);
                 }}
               />
             </div>
             <div className="space-y-1 w-full lg:w-auto lg:flex-1 min-w-[220px]">
               <label className="flex items-center gap-1 text-xs font-bold text-slate-600">
                 <Filter className="w-4 h-4 text-indigo-500" />
                 {t('filters.filterByLabel')}
               </label>
               <select
                 value={preset}
                 onChange={(e) => setPreset(e.target.value as StatementPreset)}
                 className="w-full px-3 py-2 bg-white border border-indigo-100 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 shadow-sm text-slate-800 font-medium text-sm"
                 title={t('filters.filterBySelectTitle')}
               >
                 {(['manual', 'highest_debt', 'most_payments', 'top_buyer_fabric'] as StatementPreset[]).map((key) => (
                   <option key={key} value={key}>
                     {getPresetLabel(key)}
                   </option>
                 ))}
               </select>
             </div>
             {preset === 'top_buyer_fabric' && (
               <div className="space-y-1 w-full lg:w-auto lg:flex-1 min-w-[220px]">
                 <label className="block text-xs font-bold text-slate-600">{t('filters.fabricTypeLabel')}</label>
                 <select
                   value={fabricPresetKey}
                   onChange={(e) => setFabricPresetKey(e.target.value)}
                   className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 shadow-sm text-sm"
                 >
                   <option value="">{t('filters.chooseFabricOption')}</option>
                   {fabricOptions.map((name) => (
                     <option key={name} value={name}>
                       {name}
                     </option>
                   ))}
                 </select>
               </div>
             )}
             <div className="w-full lg:w-auto min-w-[280px]">
               <StatementPeriodControl
                 compact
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
           </div>

           {presetBanner && (
             <div className="mt-2 rounded-md border border-indigo-100 bg-indigo-50/80 px-3 py-1.5 text-xs text-indigo-900">
               {presetBanner}
             </div>
           )}
         </div>

        {selectedCustomer && (
          <>
            <div className="p-6 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
               <div className="flex items-center gap-4">
                 <div className="w-16 h-16 bg-indigo-100 rounded-full flex items-center justify-center text-indigo-600">
                   <FileText className="w-8 h-8" />
                 </div>
                 <div>
                   <h3 className="text-xl font-bold text-slate-900">{selectedCustomer.name}</h3>
                   <p className="text-slate-500">{t('customerCard.phoneAddressLabel', { phone: selectedCustomer.phone, address: selectedCustomer.address })}</p>
                 </div>
               </div>

               {accountStatement && !hideFinancialColumns && (
                 <div className="flex items-center gap-2 text-xs text-slate-600">
                   <span className="font-bold whitespace-nowrap">{t('statementTable.displayCurrencyLabel')}</span>
                   <select
                     value={displayChoice}
                     onChange={(e) => setDisplayChoice(e.target.value)}
                     className="border border-slate-300 rounded-lg px-2 py-1.5 bg-white"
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
                 </div>
               )}

               {!hideFinancialColumns && (
                <div className="w-full lg:w-auto">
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
            </div>

            {/* TASK 010 (بشير): شريط لكل عملة بقيمتها الأصلية + معادلة التحويل لعملة العرض،
                دون أي إجمالي موحَّد. يحلّ محل بطاقات "رصيد لكل عملة" السابقة. */}
            {!hideFinancialColumns && (
              <CurrencyStripsPanel
                strips={currencyStrips}
                loading={statementByCurrencyLoading}
                error={statementByCurrencyError}
              />
            )}

            {!hideFinancialColumns && !stripsPanelShown && pendingChecksSummary && (
              <div className="p-6 border-b border-slate-200 bg-white" data-testid="pending-checks-summary">
                <div className="rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
                  <div className="font-bold mb-1">الشيكات قيد التحصيل — مخصومة من الرصيد وما زالت غير محصّلة فعلياً</div>
                  <div className="flex flex-wrap gap-x-6 gap-y-1">
                    <span>الرصيد الحالي: <b className="font-mono">{Math.abs(pendingChecksSummary.currentBalance).toLocaleString(undefined, { minimumFractionDigits: 2 })} {pendingChecksSummary.currency}</b> <span className="text-[11px]">({pendingChecksSummary.currentBalance >= 0 ? arAccountingDebitSide() : arAccountingCreditSide()})</span></span>
                    <span>إجمالي الشيكات قيد التحصيل: <b className="font-mono">{pendingChecksSummary.pendingTotal.toLocaleString(undefined, { minimumFractionDigits: 2 })} {pendingChecksSummary.currency}</b></span>
                    <span>إجمالي التعرض المالي: <b className="font-mono">{Math.abs(pendingChecksSummary.expectedBalance).toLocaleString(undefined, { minimumFractionDigits: 2 })} {pendingChecksSummary.currency}</b> <span className="text-[11px]">({pendingChecksSummary.expectedBalance >= 0 ? arAccountingDebitSide() : arAccountingCreditSide()})</span></span>
                  </div>
                  <div className="overflow-x-auto mt-2">
                    <table className="w-full text-xs"><thead><tr className="text-right text-amber-800"><th className="p-1">رقم الشيك</th><th>البنك</th><th>الاستحقاق</th><th>السند</th><th>الحالة</th><th>القيمة</th></tr></thead>
                      <tbody>{pendingChecksSummary.checks.map((c) => (<tr key={c.checkNo + c.voucherNo} className="border-t border-amber-200"><td className="p-1 font-mono">{c.checkNo}</td><td>{c.bankName}</td><td>{c.dueDate}</td><td>{c.voucherNo}</td><td>{c.statusLabel}</td><td className="font-mono">{c.amount.toLocaleString(undefined, { minimumFractionDigits: 2 })} {pendingChecksSummary.currency}</td></tr>))}</tbody></table>
                  </div>
                </div>
              </div>
            )}

            <div className="p-6 border-b border-slate-200 bg-gradient-to-r from-slate-50 to-blue-50">
                <h4 className="text-lg font-bold text-slate-900 mb-4">{t('summary.title')}</h4>

                <div
                  className={`grid grid-cols-1 sm:grid-cols-2 gap-4 ${
                    !hideFinancialColumns && accountFinancialSummary ? 'lg:grid-cols-6' : 'lg:grid-cols-2'
                  }`}
                >
                  {!hideFinancialColumns && accountFinancialSummary && (
                    <>
                      <div className="bg-white rounded-lg p-4 border border-slate-200 shadow-sm hover:shadow-md transition">
                        <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">{t('summary.totalDebit')}</p>
                        <p className="text-2xl font-bold text-blue-700">
                          {accountFinancialSummary.debit.toLocaleString(undefined, { minimumFractionDigits: 2 })}
                        </p>
                        <p className="text-[11px] text-slate-400 mt-1">{t('summary.invoicesDuesSuffix', { currency: statementCurrency })}</p>
                      </div>

                      <div className="bg-white rounded-lg p-4 border border-slate-200 shadow-sm hover:shadow-md transition">
                        <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">{t('summary.totalCredit')}</p>
                        <p className="text-2xl font-bold text-emerald-600">
                          {accountFinancialSummary.credit.toLocaleString(undefined, { minimumFractionDigits: 2 })}
                        </p>
                        <p className="text-[11px] text-slate-400 mt-1">{t('summary.receiptsReturnsDiscountsSuffix', { currency: statementCurrency })}</p>
                      </div>

                      <div className="bg-white rounded-lg p-4 border border-slate-200 shadow-sm hover:shadow-md transition">
                        <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">{t('summary.lastPayment')}</p>
                        {accountFinancialSummary.lastPayment ? (
                          <>
                            <p className="text-2xl font-bold text-violet-600">
                              {accountFinancialSummary.lastPayment.amount.toLocaleString(undefined, { minimumFractionDigits: 2 })}
                            </p>
                            <p className="text-[11px] text-slate-500 mt-1">
                              {accountFinancialSummary.lastPayment.date} — {accountFinancialSummary.lastPayment.documentNo}
                            </p>
                          </>
                        ) : (
                          <>
                            <p className="text-2xl font-bold text-slate-300">—</p>
                            <p className="text-[11px] text-slate-400 mt-1">{t('summary.noReceiptsInPeriod')}</p>
                          </>
                        )}
                      </div>

                      <div
                        className={`rounded-lg p-4 border-2 shadow-sm hover:shadow-md transition ${
                          accountFinancialSummary.closingType === 'مدين'
                            ? 'border-indigo-300 bg-indigo-50'
                            : 'border-emerald-300 bg-emerald-50'
                        }`}
                      >
                        <p
                          className={`text-xs font-semibold uppercase tracking-wide mb-2 ${
                            accountFinancialSummary.closingType === 'مدين' ? 'text-indigo-600' : 'text-emerald-600'
                          }`}
                        >
                          {t('summary.finalBalance', { type: displayDebitCredit(accountFinancialSummary.closingType) })}
                        </p>
                        <p
                          className={`text-2xl font-bold ${
                            accountFinancialSummary.closingType === 'مدين' ? 'text-indigo-600' : 'text-emerald-600'
                          }`}
                        >
                          {accountFinancialSummary.closingBalance.toLocaleString(undefined, { minimumFractionDigits: 2 })}
                        </p>
                        <p className="text-[11px] text-slate-400 mt-1">{t('summary.fromServerStatementSuffix', { currency: statementCurrency })}</p>
                      </div>
                    </>
                  )}

                  <div className="bg-white rounded-lg p-4 border border-slate-200 shadow-sm hover:shadow-md transition">
                    <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">{t('summary.totalMeters')}</p>
                    <p className="text-2xl font-bold text-blue-600">{totals.totalQuantity.toLocaleString()}</p>
                    <p className="text-[11px] text-slate-400 mt-1">{t('summary.metersFromSalesSuffix')}</p>
                  </div>

                  {totals.totalKg > 0 && (
                    <div className="bg-white rounded-lg p-4 border border-slate-200 shadow-sm hover:shadow-md transition">
                      <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">إجمالي الكيلوغرامات</p>
                      <p className="text-2xl font-bold text-amber-600">{totals.totalKg.toLocaleString(undefined, { maximumFractionDigits: 3 })}</p>
                      <p className="text-[11px] text-slate-400 mt-1">أسطر الكيلو (منفصلة عن الأمتار)</p>
                    </div>
                  )}

                  <div className="bg-white rounded-lg p-4 border border-slate-200 shadow-sm hover:shadow-md transition">
                    <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">{t('summary.totalRolls')}</p>
                    <p className="text-2xl font-bold text-violet-600">{totals.totalRolls.toLocaleString()}</p>
                    <p className="text-[11px] text-slate-400 mt-1">{t('summary.rollsFromSalesSuffix')}</p>
                  </div>
                </div>
            </div>
          </>
        )}

        <div className="border-t border-slate-200 bg-white px-4 py-3 flex items-center justify-end gap-2">
          <div className="flex rounded-lg border border-slate-200 overflow-hidden text-sm font-bold">
            <button
              type="button"
              onClick={() => setStatementViewMode('current')}
              className={`px-3 py-1.5 ${statementViewMode === 'current' ? 'bg-indigo-600 text-white' : 'bg-white text-slate-600'}`}
            >
              {t('detailView.currentViewLabel')}
            </button>
            <button
              type="button"
              onClick={() => setStatementViewMode('detail')}
              className={`px-3 py-1.5 ${statementViewMode === 'detail' ? 'bg-indigo-600 text-white' : 'bg-white text-slate-600'}`}
            >
              {t('detailView.detailViewLabel')}
            </button>
          </div>
        </div>

        {statementViewMode === 'detail' ? (
          <div className="border-t border-slate-200 bg-white">
            <div className="px-4 py-3 bg-slate-50 border-b border-slate-200">
              <h4 className="text-sm font-bold text-slate-800">{t('detailView.title')}</h4>
              <p className="text-[11px] text-slate-500 mt-1">{t('detailView.subtitle')}</p>
            </div>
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
                        className="w-full flex items-center justify-between px-4 py-2.5 hover:bg-slate-50 text-right"
                      >
                        <span className="font-bold text-slate-900 flex items-center gap-2">
                          <span className="text-slate-400">{isExpanded ? '▾' : '◂'}</span>
                          {colorRows[0].material_name}
                          <span className="text-xs text-slate-400 font-mono">{colorRows[0].material_code}</span>
                        </span>
                        <span className="text-xs text-slate-600 font-mono flex gap-3">
                          <span>{t('detailView.colRolls')}: {materialTotals.rollCount}</span>
                          <span>{t('detailView.colMeters')}: {materialTotals.meters.toLocaleString(undefined, { minimumFractionDigits: 2 })} م</span>
                          {materialTotals.kg > 0 && <span>كغ: {materialTotals.kg.toLocaleString(undefined, { minimumFractionDigits: 2 })}</span>}
                          <span className="font-bold text-slate-900">{materialTotals.amount.toLocaleString(undefined, { minimumFractionDigits: 2 })} {itemDetailCurrencyLabel}</span>
                        </span>
                      </button>
                      {isExpanded && (
                        <div className="bg-slate-50 px-4 pb-2">
                          <table className="w-full text-xs">
                            <thead className="text-slate-500">
                              <tr>
                                <th className="py-1.5 text-right font-bold">{t('detailView.colColor')}</th>
                                <th className="py-1.5 text-right font-bold">{t('detailView.colRolls')}</th>
                                <th className="py-1.5 text-right font-bold">{t('detailView.colMeters')} (م)</th>
                                <th className="py-1.5 text-right font-bold">كغ</th>
                                <th className="py-1.5 text-right font-bold">{t('detailView.colAmount')}</th>
                                <th className="py-1.5 text-right font-bold">{t('detailView.colReturned')}</th>
                                <th className="py-1.5 text-right font-bold">{t('detailView.colInvoices')}</th>
                              </tr>
                            </thead>
                            <tbody>
                              {colorRows.map((row) => (
                                <tr key={`${row.color_name}-${row.color_code}`} className="border-t border-slate-200">
                                  <td className="py-1.5 pr-2">{row.color_name} {row.color_code ? <span className="text-slate-400 font-mono">({row.color_code})</span> : null}</td>
                                  <td className="py-1.5 font-mono">{row.roll_count}</td>
                                  <td className="py-1.5 font-mono">{Number(row.net_meters_after_returns).toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>
                                  <td className="py-1.5 font-mono">{Number(row.kg_sold ?? 0) > 0 ? Number(row.net_kg_after_returns ?? row.kg_sold).toLocaleString(undefined, { minimumFractionDigits: 2 }) : '—'}</td>
                                  <td className="py-1.5 font-mono font-bold">{Number(row.net_amount_after_returns).toLocaleString(undefined, { minimumFractionDigits: 2 })} {itemDetailCurrencyLabel}</td>
                                  <td className="py-1.5 font-mono text-rose-600">
                                    {Number(row.returned_kg ?? 0) > 0 ? `${Number(row.returned_kg).toLocaleString(undefined, { minimumFractionDigits: 2 })} كغ (${Number(row.returned_amount).toLocaleString(undefined, { minimumFractionDigits: 2 })} ${itemDetailCurrencyLabel})` : Number(row.returned_meters) > 0 ? `${Number(row.returned_meters).toLocaleString(undefined, { minimumFractionDigits: 2 })} م (${Number(row.returned_amount).toLocaleString(undefined, { minimumFractionDigits: 2 })} ${itemDetailCurrencyLabel})` : '—'}
                                  </td>
                                  <td className="py-1.5">
                                    <div className="flex flex-wrap gap-1.5">
                                      {row.invoice_refs.map((ref) => (
                                        <button
                                          key={ref.sourceId}
                                          type="button"
                                          onClick={() => openAccountStatementSource({ sourceType: 'SALES_INVOICE', sourceId: ref.sourceId, documentNo: ref.documentNo })}
                                          className="text-indigo-700 hover:underline font-mono"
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
          </div>
        ) : (
        <div className="border-t border-slate-200 bg-white">
          <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
            <div>
              <h4 className="text-sm font-bold text-slate-800">{t('statementTable.title')}</h4>
              <p className="text-[11px] text-slate-500 mt-1">{t('statementTable.subtitle')}</p>
            </div>
            {accountStatementLoading && <span className="text-xs text-slate-400">{t('statementTable.loading')}</span>}
          </div>

          {accountStatementError && (
            <div className="px-4 py-3 text-sm text-rose-700 bg-rose-50 border-b border-rose-200">{accountStatementError}</div>
          )}

          <div className="overflow-x-auto">
            <table className="w-full text-right text-sm">
              <thead className="bg-slate-700 text-slate-100 font-medium">
                <tr>
                  <th className="px-4 py-3">{t('statementTable.colDate')}</th>
                  <th className="px-4 py-3">{t('statementTable.colType')}</th>
                  <th className="px-4 py-3">{t('statementTable.colNumber')}</th>
                  <th className="px-4 py-3">{t('statementTable.colStatement')}</th>
                  <th className="px-4 py-3">{t('statementTable.colAmountCurrency')}</th>
                  <th className="px-4 py-3">{t('statementTable.colDebit', { currency: statementCurrency })}</th>
                  <th className="px-4 py-3">{t('statementTable.colCredit', { currency: statementCurrency })}</th>
                  <th className="px-4 py-3">{t('statementTable.colBalance', { currency: statementCurrency })}</th>
                  {canEditPrices && <th className="px-4 py-3">{i18n.language === 'tr' ? 'Fiyatlar' : 'الأسعار'}</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {!accountStatementDisplayRows.length ? (
                  <tr>
                    <td colSpan={9} className="px-4 py-8 text-center text-slate-500 bg-white">
                      {t('statementTable.noMovements')}
                    </td>
                  </tr>
                ) : (
                  accountStatementDisplayRows.map((row, idx) => {
                    const tintClass = statementRowTintClass(row.type);
                    const cellBase = 'px-4 py-3 text-black';
                    return (
                    <tr
                      key={`stmt-row-${idx}-${row.documentNo}-${row.date}`}
                      className={tintClass ? `${tintClass} hover:brightness-95` : 'bg-white hover:bg-slate-50'}
                    >
                      <td className={cellBase}>{row.date}</td>
                      <td className={cellBase}>{row.typeLabel}</td>
                      <td className={`${cellBase} font-mono text-xs`}>
                        {row.sourceType && row.sourceId ? (
                          <button type="button" onClick={() => openAccountStatementSource({ sourceType: row.sourceType, sourceId: row.sourceId, documentNo: row.documentNo })} className="text-indigo-700 hover:underline" title={t('statementTable.openDocumentTitle')}>
                            {row.documentNo}
                          </button>
                        ) : row.documentNo}
                      </td>
                      <td className={`${cellBase} max-w-xl truncate`} title={row.detailText || row.fabric?.fabricName || row.typeLabel}>
                        {row.fabric?.fabricName || row.detailText || row.typeLabel}
                      </td>
                      <td className={`${cellBase} font-mono`}>
                        {row.fabric
                          ? (
                              <>
                                {/* إجمالي الفاتورة وسعر المتر بعملة الفاتورة الأصلية، لا بعملة عرض الكشف */}
                                {formatMoney2(row.fabric.totalAmount)} {row.currency || statementCurrency}
                                <span className="block text-xs text-slate-600">
                                  {row.fabric.quantityLabel
                                    ? row.fabric.quantityLabel
                                    : <>{row.fabric.totalQuantity.toLocaleString('ar')} {row.fabric.unit === 'kg' ? 'كغ' : t('statementTable.meterAbbr')} × {formatMoney2(row.fabric.unitPrice)} {row.currency || statementCurrency}{row.fabric.unit === 'kg' ? ' / كغ' : ''}</>}
                                </span>
                              </>
                            )
                          : row.debit > 0
                            ? (
                                <>
                                  {t('statementTable.debitCell', { amount: formatMoney2(row.debit), currency: statementCurrency })}
                                  {row.currency && row.currency.toUpperCase() !== statementCurrency.toUpperCase() && Number(row.debitOriginal) > 0 && (
                                    <span className="block text-[11px] text-slate-500" dir="ltr">
                                      {`الأصلي: ${formatMoney2(Number(row.debitOriginal))} ${row.currency.toUpperCase()}`}
                                    </span>
                                  )}
                                </>
                              )
                            : row.credit > 0
                              ? (
                                  <>
                                    {t('statementTable.creditCell', { amount: formatMoney2(row.credit), currency: statementCurrency })}
                                    {row.currency && row.currency.toUpperCase() !== statementCurrency.toUpperCase() && Number(row.creditOriginal) > 0 && (
                                      <span className="block text-[11px] text-slate-500" dir="ltr">
                                        {`الأصلي: ${formatMoney2(Number(row.creditOriginal))} ${row.currency.toUpperCase()}`}
                                      </span>
                                    )}
                                  </>
                                )
                              : `— ${statementCurrency}`}
                      </td>
                      <td className={`${cellBase} font-mono text-blue-800`}>
                        {row.debit > 0 ? formatMoney2(row.debit) : '—'}
                      </td>
                      <td className={`${cellBase} font-mono text-emerald-800`}>
                        {row.credit > 0 ? formatMoney2(row.credit) : '—'}
                      </td>
                      <td className={`${cellBase} font-mono font-semibold`}>
                        {formatMoney2(row.balance)}
                      </td>
                      {canEditPrices && (
                        <td className={cellBase}>
                          {row.sourceType === 'SALES_INVOICE' && row.sourceId && (idx === 0 || accountStatementDisplayRows[idx - 1]?.sourceId !== row.sourceId) && (
                            <button type="button" onClick={() => setPriceEditInvoiceId(row.sourceId)} data-testid="statement-edit-prices"
                              className="rounded-lg bg-amber-50 px-2.5 py-1 text-xs font-bold text-amber-800 hover:bg-amber-100">{i18n.language === 'tr' ? 'Fiyatları Düzenle' : 'تعديل الأسعار'}</button>
                          )}
                        </td>
                      )}
                    </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {displayAccountStatement && (
            <div className="px-4 py-3 border-t border-slate-200 bg-white text-xs text-slate-600 flex flex-wrap gap-4">
              <span>{t('statementTable.openingBalance', { currency: statementCurrency, amount: displayAccountStatement.openingBalance.toLocaleString(undefined, { minimumFractionDigits: 2 }) })}</span>
              <span>{t('statementTable.totalDebit', { currency: statementCurrency, amount: displayAccountStatement.totals.debit.toLocaleString(undefined, { minimumFractionDigits: 2 }) })}</span>
              <span>{t('statementTable.totalCredit', { currency: statementCurrency, amount: displayAccountStatement.totals.credit.toLocaleString(undefined, { minimumFractionDigits: 2 }) })}</span>
              <span>{t('statementTable.finalBalance', { currency: statementCurrency, amount: displayAccountStatement.totals.closingBalance.toLocaleString(undefined, { minimumFractionDigits: 2 }) })}</span>
            </div>
          )}
        </div>
        )}

        <div className="overflow-x-auto">
          <table className="w-full text-right text-sm">
            <thead className="bg-slate-800 text-slate-100 font-medium">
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
                    <td className="px-4 py-4 font-medium text-slate-600">{item.date}</td>
                    <td className="px-4 py-4 text-slate-500 font-medium">{item.invoiceRef}</td>
                    <td className="px-4 py-4 font-bold text-slate-800">{item.fabricName}</td>
                    <td className="px-4 py-4 text-slate-600 font-mono">{item.fabricCode}</td>
                    <td className="px-4 py-4 text-center font-bold text-violet-700">{item.rollsCount.toLocaleString()}</td>
                    <td className="px-4 py-4 text-right font-semibold text-slate-700">{item.quantity.toLocaleString()}</td>
                    <td className="px-4 py-4 text-center text-slate-600">{item.unit}</td>
                    {!hideFinancialColumns && <td className="px-4 py-4 text-right font-semibold text-slate-700">{item.unitPrice.toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>}
                    {!hideFinancialColumns && <td className="px-4 py-4 text-right font-semibold text-blue-600">{item.total.toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>}
                    {!hideFinancialColumns && <td className="px-4 py-4 text-right font-semibold text-emerald-600">{item.payments.toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>}
                    {!hideFinancialColumns && <td className="px-4 py-4 text-right font-semibold text-rose-600">{item.remaining.toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {selectedCustomer && partyVouchers.length > 0 && (
          <div className="border-t border-slate-200 bg-white">
            <div className="px-4 py-3 bg-slate-50 border-b border-slate-200">
              <h4 className="text-sm font-bold text-slate-800">{t('vouchersTable.title')}</h4>
              <p className="text-[11px] text-slate-500 mt-1">{t('vouchersTable.subtitle')}</p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full text-right text-sm">
                <thead className="bg-slate-700 text-slate-100 font-medium">
                  <tr>
                    <th className="px-4 py-3">{t('vouchersTable.colDate')}</th>
                    <th className="px-4 py-3">{t('vouchersTable.colVoucher')}</th>
                    <th className="px-4 py-3">{t('vouchersTable.colType')}</th>
                    <th className="px-4 py-3">{t('vouchersTable.colCashbox')}</th>
                    <th className="px-4 py-3">{t('vouchersTable.colAmount')}</th>
                    <th className="px-4 py-3">{t('vouchersTable.colStatement')}</th>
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
                      <td className="px-4 py-3 font-mono">
                        {Number(v.amount).toLocaleString(undefined, { minimumFractionDigits: 2 })} {v.currency_code}
                      </td>
                      <td className="px-4 py-3 text-slate-600 max-w-xs truncate" title={v.description ?? ''}>
                        {v.description ?? '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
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
              className="absolute left-4 top-4 rounded-lg p-1.5 text-slate-500 hover:bg-white/80 hover:text-slate-800 transition"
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

              <div className="flex flex-wrap gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => void submitReceivePayment()}
                  className={`flex-1 min-w-[140px] rounded-xl px-4 py-3 font-semibold text-white shadow-lg transition ${
                    isPaymentMode
                      ? 'bg-rose-600 shadow-rose-700/25 hover:bg-rose-700'
                      : 'bg-emerald-600 shadow-emerald-700/25 hover:bg-emerald-700'
                  }`}
                >
                  {t('paymentModal.saveAndRecord')}
                </button>
                <button
                  type="button"
                  onClick={closePaymentModal}
                  className="rounded-xl border border-slate-200 bg-white px-4 py-3 font-medium text-slate-700 hover:bg-slate-50"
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
              disabled={discountBusy}
              className="absolute left-4 top-4 rounded-lg p-1.5 text-slate-500 hover:bg-white/80 hover:text-slate-800 transition"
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
              <div className="rounded-xl bg-white/70 p-4 border border-violet-200/60 shadow-inner">
                <p className="text-xs font-semibold text-slate-500 mb-1">{t('discountModal.customerLabel')}</p>
                <p className="text-lg font-bold text-slate-900">{selectedCustomer?.name ?? '—'}</p>
                {customerClosingBalance != null && (
                  <p className="text-sm text-slate-600 mt-2">
                    {t('discountModal.currentBalance')}{' '}
                    <span className="font-bold text-indigo-700">
                      {customerClosingBalance.toLocaleString(undefined, { minimumFractionDigits: 2 })} USD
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
                    value={discountCurrency}
                    onChange={(e) => setDiscountCurrency(e.target.value)}
                    className="w-full rounded-lg border border-violet-200 bg-white/90 px-3 py-2.5 shadow-sm focus:outline-none focus:ring-2 focus:border-violet-400 focus:ring-violet-400/40"
                  >
                    <option value="USD">{t('discountModal.usdOption')}</option>
                    <option value="SYP">{t('discountModal.sypOption')}</option>
                    <option value="TRY">{t('discountModal.tryOption')}</option>
                    <option value="SAR">{t('discountModal.sarOption')}</option>
                  </select>
                </div>
                {discountCurrency !== 'USD' ? (
                  <div className="space-y-2">
                    <label className="block text-sm font-medium text-slate-700">{t('discountModal.exchangeRateLabel')}</label>
                    <input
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

              <div className="flex flex-wrap gap-3 pt-2">
                <button
                  type="button"
                  disabled={discountBusy}
                  onClick={() => void submitCustomerDiscount()}
                  className="flex-1 min-w-[140px] rounded-xl px-4 py-3 font-semibold text-white shadow-lg transition bg-violet-600 shadow-violet-700/25 hover:bg-violet-700 disabled:opacity-60"
                >
                  {discountBusy ? t('discountModal.saving') : t('discountModal.saveAndPost')}
                </button>
                <button
                  type="button"
                  onClick={closeDiscountModal}
                  disabled={discountBusy}
                  className="rounded-xl border border-slate-200 bg-white px-4 py-3 font-medium text-slate-700 hover:bg-slate-50"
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
                className="flex w-full items-center justify-between rounded-xl border border-slate-200 bg-white px-4 py-3 text-right hover:bg-slate-50 disabled:opacity-60"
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
                className="flex w-full items-center justify-between rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-3 text-right hover:bg-indigo-100 disabled:opacity-60"
              >
                <Download className="h-5 w-5 shrink-0 text-indigo-600" />
                <div>
                  <div className="font-bold text-indigo-900">{t('duesExportModal.duesOnlyExport')}</div>
                  <div className="text-sm text-indigo-700">{t('duesExportModal.duesOnlyExportDesc')}</div>
                </div>
              </button>
              <div className="grid grid-cols-2 gap-2 border-t pt-3">
                <button type="button" disabled={customerDuesExporting} onClick={() => void handleExportCustomerDuesPDF('all', 'excel')} className="rounded-xl border border-emerald-600 bg-white px-3 py-2 text-sm font-bold text-emerald-700 hover:bg-emerald-50 disabled:opacity-60" data-testid="dues-excel-all">تصدير Excel — كامل</button>
                <button type="button" disabled={customerDuesExporting} onClick={() => void handleExportCustomerDuesPDF('non-zero', 'excel')} className="rounded-xl border border-emerald-600 bg-white px-3 py-2 text-sm font-bold text-emerald-700 hover:bg-emerald-50 disabled:opacity-60" data-testid="dues-excel-nonzero">تصدير Excel — الذمم فقط</button>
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
export const CustomerStatement = () => {
  const [me, setMe] = React.useState<AuthUser | null | undefined>(undefined);
  React.useEffect(() => { void fetchMe().then(setMe).catch(() => setMe(null)); }, []);
  if (me === undefined) return null;
  if (!canSeeFinanceUser(me, 'customers')) {
    return <div className="mx-auto max-w-xl rounded-xl border border-amber-200 bg-amber-50 p-6 text-center font-bold text-amber-900" dir="rtl">كشف الحساب والأمور المالية ليست ضمن صلاحيات حسابك.</div>;
  }
  return <CustomerStatementInner />;
};
