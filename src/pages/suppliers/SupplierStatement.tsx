import { DateInput } from '../../components/common/DateInput';
import { useLiveRefresh } from '../../lib/liveSync';
import { exportHtmlToExcel } from '../../lib/excelExport';
import { fetchMe, type AuthUser } from '../../lib/api/authApi';
import { canPriceUser, canSeeFinanceUser } from '../../lib/priceAccess';
import { applyOperationalView, buildServiceDetailGroups, serviceSummaryWhatsAppLines, summarizeServiceInvoices } from '../../lib/supplierStatementServiceDetail';
import { InvoicePriceEditModal } from '../../components/statements/InvoicePriceEditModal';
import { ServiceInvoiceEditModal } from '../../components/statements/ServiceInvoiceEditModal';
import React, { useMemo, useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from '../../store/useStore';
import { ArrowUpCircle, Calendar, CreditCard, Download, FileText, Loader2, MessageCircle, Printer, X } from 'lucide-react';
import { format } from 'date-fns';
import { exportPrintHtmlToPdf } from '../../lib/printing/documentPrint';
import {
  exportSupplierStatementToPDF,
  renderSupplierAccountStatementPdfHtml,
  renderSupplierStatementPdfHtml,
} from '../../lib/pdfExport';
import { buildSupplierStatementFileName } from '../../lib/printing/documentFileNames';
import { BatchStatementExportModal } from '../../components/statements/BatchStatementExportModal';
import { StatementPeriodControl } from '../../components/statements/StatementPeriodControl';
import { StatementShareModal } from '../../components/statements/StatementShareModal';
import { A4PreviewModal } from '../../components/printing/A4PreviewModal';
import { BRAND } from '../../branding';
import i18n from '../../i18n/config';
import { DUES_REPORT_TABLE_HEAD_CSS, sanitizePartyNotesForExport } from '../../lib/printing/sanitizeExportNotes';
import { sendTelegramAccountStatementPdf, sendTelegramStatementPdf } from '../../lib/telegramStatement';
import { listPurchaseInvoices, getPurchaseInvoice } from '../../lib/api/purchaseInvoicesApi';
import { mapPurchaseInvoiceDetailToInvoice } from '../../lib/invoiceDbMappers';
import {
  buildInvoiceDetailsMaps,
  flattenAccountStatementDisplayRows,
  isStatementPurchaseInvoiceRow,
  statementRowTintClass,
} from '../../lib/customerStatementInvoiceDetails';
import { listSuppliers, type ApiSupplier } from '../../lib/api/suppliersApi';
import type { Invoice, Supplier } from '../../types';
import { useToast } from '../../components/NonBlockingToast';
import { listCashboxes, type CashboxDto } from '../../lib/api/cashboxesApi';
import { createVoucher, confirmVoucher } from '../../lib/api/vouchersApi';
import {
  getSupplierStatement,
  getSupplierStatementByCurrency,
  getPartyStatementRange,
  type PartyStatementRange,
  type PartyStatementData,
  type PartyStatementByCurrencyData,
} from '../../lib/api/partyStatementsApi';
import { listExchangeRates, type ExchangeRateDto } from '../../lib/api/exchangeRatesApi';
import { ExchangeRatePopupButton } from '../../components/treasury/ExchangeRatePopupButton';
import { CurrencyStripsPanel } from '../../components/statements/CurrencyStripsPanel';
import { buildCurrencyStrips } from '../../lib/statements/currencySummary';
import { formatMoney2 } from '../../lib/statements/moneyRound';
import { getSupplierServiceInvoiceDetails, type ServiceInvoiceDetail } from '../../lib/api/partyStatementsApi';
import { buildCurrencyStripsHtmlForStatement } from '../../lib/printing/currencyStripsForStatement';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { SmartPartySearch } from '../../components/SmartPartySearch';

interface SupplierFabricItem {
  id: string;
  date: string;
  fabricName: string;
  fabricCode: string;
  rollsCount: number;
  quantity: number;
  unit: string;
  unitPrice: number;
  total: number;
  payments: number;
  remaining: number;
  invoiceRef: string;
}

const SupplierStatementInner = () => {
  const { t } = useTranslation('supplierStatement');
  const { t: tCustomerStmt } = useTranslation('customerStatement');
  const { showToast } = useToast();
  const { suppliers, invoices } = useStore();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [dbPurchaseInvoicesFromApi, setDbPurchaseInvoicesFromApi] = useState<Invoice[]>([]);
  const [apiSuppliers, setApiSuppliers] = useState<ApiSupplier[]>([]);
  const [selectedSupplierId, setSelectedSupplierId] = useState<string>('');
  const [fromDate, setFromDate] = useState<string>(() => format(new Date(new Date().getFullYear(), new Date().getMonth(), 1), 'yyyy-MM-dd'));
  const [toDate, setToDate] = useState<string>(() => format(new Date(), 'yyyy-MM-dd'));
  const [dateAutoRange, setDateAutoRange] = useState(true);
  const [statementRange, setStatementRange] = useState<PartyStatementRange | null>(null);
  const [statementRangeLoading, setStatementRangeLoading] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [hideFinancialColumns, setHideFinancialColumns] = useState(false);
  const [batchExportOpen, setBatchExportOpen] = useState(false);
  const [printPreviewOpen, setPrintPreviewOpen] = useState(false);
  const [supplierDuesExporting, setSupplierDuesExporting] = useState(false);

  const [paymentOutOpen, setPaymentOutOpen] = useState(false);
  const [payOutAmount, setPayOutAmount] = useState('');
  const [payOutDate, setPayOutDate] = useState(() => format(new Date(), 'yyyy-MM-dd'));
  const [payOutNote, setPayOutNote] = useState('');
  const [cashboxes, setCashboxes] = useState<CashboxDto[]>([]);
  const [payCashboxId, setPayCashboxId] = useState('');
  const [statementRefreshTick, setStatementRefreshTick] = useState(0);
  // تحديث حيّ لكشف الحساب (حدّ أدنى 20ث بين تحديثين: كشف ثقيل) مع بقاء التواريخ والمورد المختار
  useLiveRefresh(['suppliers', 'accounts', 'treasury', 'purchases', 'external'], () => setStatementRefreshTick((n) => n + 1), 20000);
  const [rawAccountStatement, setAccountStatement] = useState<PartyStatementData | null>(null);
  // تعديل أسعار الفواتير من الكشف (يتطلب صلاحية التسعير؛ الخادم يتحقق أيضاً)
  const [priceMe, setPriceMe] = useState<AuthUser | null>(null);
  useEffect(() => { void fetchMe().then(setPriceMe).catch(() => setPriceMe(null)); }, []);
  const canEditPrices = canPriceUser(priceMe, 'purchases.invoices');
  const [priceEditInvoiceId, setPriceEditInvoiceId] = useState<string | null>(null);
  const [svcEditInvoiceId, setSvcEditInvoiceId] = useState<string | null>(null);

  const [accountStatementLoading, setAccountStatementLoading] = useState(false);
  const [accountStatementError, setAccountStatementError] = useState<string | null>(null);
  // TASK 010 (بشير): ملخص الأرصدة بعملاتها — 'NONE' = شريط مستقل لكل عملة بلا تحويل.
  const [exchangeRates, setExchangeRates] = useState<ExchangeRateDto[]>([]);
  const [displayChoice, setDisplayChoice] = useState<string>('NONE');
  const [statementByCurrency, setStatementByCurrency] = useState<PartyStatementByCurrencyData | null>(null);
  const [statementByCurrencyLoading, setStatementByCurrencyLoading] = useState(false);
  // مورد بعملة واحدة غير الدولار (مثل الجنيه): يُعرض كشفه بعملته الأصلية كما سُجّل، بلا تحويل للدولار.
  const nativeCurrency = useMemo(() => {
    const list = statementByCurrency?.byCurrency ?? [];
    if (list.length !== 1) return null;
    const code = String(list[0].currency ?? '').trim().toUpperCase();
    return code && code !== 'USD' ? code : null;
  }, [statementByCurrency]);
  const nativeFetchCurrency = displayChoice === 'NONE' ? nativeCurrency : null;
  const [statementViewMode, setStatementViewMode] = useState<'current' | 'detail'>('current');
  const [serviceInvoices, setServiceInvoices] = useState<ServiceInvoiceDetail[]>([]);
  const [expandedEntryNos, setExpandedEntryNos] = useState<Set<string>>(new Set());
  const [statementByCurrencyError, setStatementByCurrencyError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const allRows: ApiSupplier[] = [];
        let page = 1;
        const pageSize = 100;
        for (;;) {
          const res = await listSuppliers({ status: 'active', page, pageSize });
          if (cancelled) return;
          allRows.push(...res.data);
          if (res.data.length < pageSize || allRows.length >= res.total) break;
          page += 1;
        }
        if (!cancelled) setApiSuppliers(allRows);
      } catch {
        if (!cancelled) setApiSuppliers([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  type SupplierWithCreatedAt = Supplier & { created_at?: string };
  const supplierOptions = useMemo<SupplierWithCreatedAt[]>(() => {
    const apiMapped: SupplierWithCreatedAt[] = apiSuppliers.map((s) => ({
      id: s.id,
      name: s.name,
      phone: s.phone,
      company: s.name,
      balance: 0,
      created_at: s.created_at,
    }));
    if (!apiMapped.length) return suppliers as SupplierWithCreatedAt[];
    const seen = new Set<string>();
    const merged = [...apiMapped, ...(suppliers as SupplierWithCreatedAt[])].filter((s) => {
      if (seen.has(s.id)) return false;
      seen.add(s.id);
      return true;
    });
    return merged;
  }, [apiSuppliers, suppliers]);

  useEffect(() => {
    if (selectedSupplierId && supplierOptions.some((s) => s.id === selectedSupplierId)) return;
    if (selectedSupplierId === '') return;
    setSelectedSupplierId(supplierOptions[0]?.id || '');
  }, [supplierOptions, selectedSupplierId]);

  useEffect(() => {
    const requestedSupplierId = searchParams.get('supplierId');
    if (!requestedSupplierId) return;
    if (!supplierOptions.some((s) => s.id === requestedSupplierId)) return;
    setSelectedSupplierId(requestedSupplierId);
  }, [searchParams, supplierOptions]);

  useEffect(() => {
    if (!selectedSupplierId || !/^[0-9a-f-]{36}$/i.test(selectedSupplierId)) {
      setStatementRange(null);
      return;
    }
    if (!dateAutoRange) return;
    let cancelled = false;
    setStatementRangeLoading(true);
    void getPartyStatementRange('supplier', selectedSupplierId)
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
  }, [dateAutoRange, selectedSupplierId, statementRefreshTick]);

  const selectedSupplier = supplierOptions.find((supplier) => supplier.id === selectedSupplierId);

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
      } catch {
        if (!cancelled) setCashboxes([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!selectedSupplierId || !isUuid(selectedSupplierId)) {
      setDbPurchaseInvoicesFromApi([]);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const list = await listPurchaseInvoices({
          supplierId: selectedSupplierId,
          dateFrom: fromDate,
          dateTo: toDate,
          pageSize: 500,
          documentStatus: 'CONFIRMED',
        });
        const details = await Promise.all(
          list.rows.map((row) => getPurchaseInvoice(String((row as Record<string, unknown>).id))),
        );
        if (cancelled) return;
        setDbPurchaseInvoicesFromApi(details.map((d) => mapPurchaseInvoiceDetailToInvoice(d.data)));
      } catch {
        if (!cancelled) setDbPurchaseInvoicesFromApi([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedSupplierId, fromDate, toDate, statementRefreshTick]);

  useEffect(() => {
    if (!selectedSupplierId || !isUuid(selectedSupplierId)) {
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
        const res = await getSupplierStatement(selectedSupplierId, { ...(dateAutoRange ? { period: 'full' as const } : { fromDate, toDate }), ...(nativeFetchCurrency ? { currency: nativeFetchCurrency } : {}) });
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
  }, [selectedSupplierId, fromDate, toDate, dateAutoRange, statementRefreshTick, nativeFetchCurrency]);

  useEffect(() => {
    if (!selectedSupplierId || !isUuid(selectedSupplierId)) { setServiceInvoices([]); return; }
    let cancelled = false;
    void (async () => {
      try {
        const res = await getSupplierServiceInvoiceDetails(selectedSupplierId, { fromDate: undefined, toDate });
        if (!cancelled) setServiceInvoices(res.data ?? []);
      } catch {
        if (!cancelled) setServiceInvoices([]);
      }
    })();
    return () => { cancelled = true; };
  }, [selectedSupplierId, toDate, statementRefreshTick]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const rates = await listExchangeRates();
        if (!cancelled) setExchangeRates(rates.data ?? []);
      } catch {
        if (!cancelled) setExchangeRates([]);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!selectedSupplierId || !isUuid(selectedSupplierId)) {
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
        const res = await getSupplierStatementByCurrency(selectedSupplierId, dateAutoRange ? { period: 'full' } : { fromDate, toDate });
        if (!cancelled) setStatementByCurrency(res.data);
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
  }, [selectedSupplierId, fromDate, toDate, dateAutoRange, statementRefreshTick]);

  // العرض الحالي يدمج قيود التسوية بسطر الفاتورة؛ كل المخرجات (شاشة/طباعة/PDF/Excel/مشاركة) تقرأ من هذا الكشف نفسه
  const accountStatement = useMemo(
    () => (rawAccountStatement && statementViewMode === 'current' ? applyOperationalView(rawAccountStatement, serviceInvoices) : rawAccountStatement),
    [rawAccountStatement, serviceInvoices, statementViewMode],
  );
  const stmtCur = nativeFetchCurrency ?? 'USD';
  const invoiceByEntryNo = useMemo(() => {
    const mp = new Map<string, ServiceInvoiceDetail>();
    for (const iv of serviceInvoices) if (iv.entryNo) mp.set(iv.entryNo, iv);
    return mp;
  }, [serviceInvoices]);

  // فواتير المصنعية ضمن الفترة + تفصيلها: منطق مشترك مع الطباعة/PDF/Excel/المشاركة (supplierStatementServiceDetail).
  const periodServiceInvoices = useMemo(
    () => serviceInvoices.filter((iv) => iv.supplierInvoiceDate >= fromDate && iv.supplierInvoiceDate <= toDate),
    [serviceInvoices, fromDate, toDate],
  );
  const detailGroups = useMemo(() => buildServiceDetailGroups(periodServiceInvoices), [periodServiceInvoices]);
  const serviceSummary = useMemo(() => summarizeServiceInvoices(periodServiceInvoices), [periodServiceInvoices]);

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
  const currencyStripsHtml = useMemo(
    () => buildCurrencyStripsHtmlForStatement(currencyStrips, true),
    [currencyStrips],
  );

  const legacyLocalPurchaseInvoices = useMemo(
    () =>
      invoices.filter((i) => {
        if (i.type !== 'purchase') return false;
        return !isUuid(i.id);
      }),
    [invoices],
  );

  const combinedPurchaseInvoices = useMemo(
    () => [...dbPurchaseInvoicesFromApi, ...legacyLocalPurchaseInvoices],
    [dbPurchaseInvoicesFromApi, legacyLocalPurchaseInvoices],
  );

  const { invoiceDetailsBySourceId, invoiceDetailsByDocumentNo } = useMemo(
    () => buildInvoiceDetailsMaps(dbPurchaseInvoicesFromApi),
    [dbPurchaseInvoicesFromApi],
  );

  const accountStatementDisplayRows = useMemo(() => {
    if (!accountStatement?.rows?.length) return [];
    return flattenAccountStatementDisplayRows({
      rows: accountStatement.rows,
      openingBalance: accountStatement.openingBalance,
      saleInvoices: dbPurchaseInvoicesFromApi,
      invoiceDetailsBySourceId,
      invoiceDetailsByDocumentNo,
      isInvoiceRow: isStatementPurchaseInvoiceRow,
      defaultTypeLabel: 'فاتورة شراء',
      creditPositive: true,
    });
  }, [accountStatement, dbPurchaseInvoicesFromApi, invoiceDetailsBySourceId, invoiceDetailsByDocumentNo]);

  const actualFabricItems = useMemo<SupplierFabricItem[]>(() => {
    if (!selectedSupplierId) return [];

    return combinedPurchaseInvoices
      .filter((invoice) =>
        invoice.type === 'purchase' &&
        invoice.partyId === selectedSupplierId &&
        invoice.date >= fromDate &&
        invoice.date <= toDate
      )
      .flatMap((invoice) => {
        const invoiceTotal = invoice.totalAmount || invoice.items.reduce((sum, item) => sum + item.total, 0);

        return invoice.items.map((item, index) => {
          const paymentShare = invoiceTotal > 0 ? invoice.paidAmount * (item.total / invoiceTotal) : 0;
          const rollsCount =
            typeof item.rollsCount === 'number' && !Number.isNaN(item.rollsCount) && item.rollsCount >= 0
              ? Math.round(item.rollsCount)
              : 1;

          return {
            id: `${invoice.id}-${index}`,
            date: invoice.date,
            fabricName: item.fabricName || item.materialName || item.designName || item.fabricId,
            fabricCode: item.designCode || item.colorCode || item.fabricId,
            rollsCount,
            quantity: item.quantity,
            unit: item.unitType === 'meter' ? i18n.t('batchExport.unitMeter', { ns: 'terminology' }) : i18n.t('batchExport.unitYard', { ns: 'terminology' }),
            unitPrice: item.unitPrice,
            total: item.total,
            payments: paymentShare,
            remaining: item.total - paymentShare,
            invoiceRef: invoice.invoiceNumber || invoice.id
          };
        });
      })
      .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());
  }, [selectedSupplierId, fromDate, toDate, combinedPurchaseInvoices]);

  const visibleItems = actualFabricItems;

  const totals = useMemo(() => {
    return visibleItems.reduce(
      (acc, item) => ({
        totalQuantity: acc.totalQuantity + item.quantity,
        totalRolls: acc.totalRolls + item.rollsCount,
        totalAmount: acc.totalAmount + item.total,
        totalPayments: acc.totalPayments + item.payments,
        totalRemaining: acc.totalRemaining + item.remaining,
        itemCount: acc.itemCount + 1
      }),
      { totalQuantity: 0, totalRolls: 0, totalAmount: 0, totalPayments: 0, totalRemaining: 0, itemCount: 0 }
    );
  }, [visibleItems]);

  // ملخص الكشف المالي من كشف الحساب (نفس منطق كشف العميل): مدين/دائن/آخر دفعة/الرصيد النهائي
  const accountFinancialSummary = useMemo(() => {
    if (!accountStatement) return null;
    const closing = accountStatement.totals.closingBalance;
    let lastPayment: { date: string; amount: number; documentNo: string } | null = null;
    for (let i = accountStatement.rows.length - 1; i >= 0; i -= 1) {
      const row = accountStatement.rows[i];
      if (row.debit > 0 && row.type === 'PAYMENT_VOUCHER') {
        lastPayment = { date: row.date, amount: row.debit, documentNo: row.documentNo };
        break;
      }
    }
    return {
      debit: accountStatement.totals.debit,
      credit: accountStatement.totals.credit,
      closingBalance: Math.abs(closing),
      closingIsCreditToSupplier: closing >= 0,
      currency: accountStatement.rows[0]?.currency || 'USD',
      lastPayment,
    };
  }, [accountStatement]);

  const balance = totals.totalRemaining >= 0
    ? { amount: totals.totalRemaining, type: 'دائن للمورد' as const, color: 'rose' }
    : { amount: Math.abs(totals.totalRemaining), type: 'مدين لنا' as const, color: 'emerald' };
  // الرصيد النهائي بعملة التعامل الأصلية من كشف الحساب نفسه (لا تحويل للدولار ولا صفر مضلل)
  const headerBalances = useMemo(() => {
    const list = statementByCurrency?.byCurrency ?? [];
    return list.map((c) => ({
      currency: c.currency,
      amount: Math.abs(c.totals.closingBalance),
      isCredit: c.totals.closingBalance >= 0,
    }));
  }, [statementByCurrency]);

  const displaySupplierBalanceType = (value: 'دائن للمورد' | 'مدين لنا'): string =>
    value === 'دائن للمورد' ? t('labels.creditToSupplier') : t('labels.debitToUs');

  const buildAccountHtml = () => renderSupplierAccountStatementPdfHtml({
    supplierCompany: accountStatement!.supplier!.name, supplierName: null, supplierPhone: accountStatement!.supplier!.phone ?? null,
    fromDate, toDate, openingBalance: accountStatement!.openingBalance, rows: accountStatement!.rows, totals: accountStatement!.totals, currencyStripsHtml,
    serviceInvoices: periodServiceInvoices, viewMode: statementViewMode, currency: stmtCur,
  });

  const handleExportExcel = () => {
    if (!accountStatement?.supplier) { showToast({ type: 'warning', message: t('toast.loadDataOrChooseSupplier') }); return; }
    exportHtmlToExcel(buildAccountHtml(), buildSupplierStatementFileName(accountStatement.supplier.name, fromDate, toDate) + (statementViewMode === 'detail' ? '_تفصيلي' : ''), 'كشف');
  };

  const handleExportPDF = async () => {
    try {
      if (accountStatement?.supplier) {
        const pdfHtml = buildAccountHtml();
        await exportPrintHtmlToPdf(
          pdfHtml,
          buildSupplierStatementFileName(accountStatement.supplier.name, fromDate, toDate) + (statementViewMode === 'detail' ? '_تفصيلي' : ''),
        );
        return;
      }

      if (!selectedSupplier || visibleItems.length === 0) {
        showToast({ type: 'warning', message: t('toast.loadDataOrChooseSupplier') });
        return;
      }
      await exportSupplierStatementToPDF({
        supplierName: selectedSupplier.name,
        supplierCompany: selectedSupplier.company,
        supplierPhone: selectedSupplier.phone,
        fromDate,
        toDate,
        fabricItems: visibleItems,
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

  const buildStatementPrintHtml = () => {
    if (accountStatement?.supplier) return buildAccountHtml();
    if (!selectedSupplier) return '';
    return renderSupplierStatementPdfHtml({
      supplierName: selectedSupplier.name,
      supplierCompany: selectedSupplier.company,
      supplierPhone: selectedSupplier.phone,
      fromDate,
      toDate,
      fabricItems: visibleItems,
      totals,
      balance: { amount: balance.amount, type: balance.type },
      hideFinancialColumns,
    });
  };

  const statementPrintFileName = `${buildSupplierStatementFileName(
    selectedSupplier?.company || selectedSupplier?.name || accountStatement?.supplier?.name || t('labels.supplierFallback'),
    fromDate,
    toDate,
  )}${statementViewMode === 'detail' ? '_تفصيلي' : ''}.pdf`;

  const formatDuesMoney = (value: number) =>
    Number(value || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const escapeDuesHtml = (value: unknown) =>
    String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');

  const renderSupplierDuesPdfHtml = (
    rows: Array<{
      code: string;
      name: string;
      total: number;
      credit: number;
      debit: number;
      remaining: number;
      balance: number;
      currency: string;
      lastPaymentDate?: string | null;
      lastPaymentAmount?: number;
      notes?: string | null;
    }>,
  ) => {
    const totalsByCurrency = rows.reduce<Record<string, { debit: number; credit: number; remaining: number; balance: number; count: number }>>(
      (acc, row) => {
        const currency = row.currency || 'USD';
        const cur = acc[currency] ?? { debit: 0, credit: 0, remaining: 0, balance: 0, count: 0 };
        cur.debit += row.debit;
        cur.credit += row.credit;
        cur.remaining += row.remaining;
        cur.balance += row.balance;
        cur.count += 1;
        acc[currency] = cur;
        return acc;
      },
      {},
    );
    const totalsRows = Object.entries(totalsByCurrency);

    return `
    <!doctype html>
    <html lang="${i18n.language === 'ar' ? 'ar' : 'tr'}" dir="rtl">
      <head>
        <meta charset="utf-8" />
        <title>${t('duesReport.supplierTitle', { ns: 'terminology' })}</title>
        <style>
          @page { size: A4; margin: 10mm; }
          body { font-family: Arial, Tahoma, sans-serif; color: #0f172a; font-size: 12px; }
          .head { text-align:center; border-bottom:2px solid #1e293b; padding-bottom:8px; margin-bottom:10px; }
          .logo { height:109px; width:auto; object-fit:contain; display:block; margin:0 auto 4px; }
          .brand { font-weight:900; font-size:18px; color:#1e293b; }
          .title { text-align:center; margin: 22px 0 20px; font-weight:900; font-size:20px; }
          .meta { display:flex; justify-content:space-between; margin-bottom:8px; color:#334155; font-size:11px; }
          .summary { margin: 0 0 12px; border:1px solid #94a3b8; }
          .summary th { background:#e2e8f0; color:#0f172a; }
          .summary td, .summary th { padding:8px 6px; font-weight:800; }
          table { width:100%; border-collapse:collapse; }
          th, td { border:1px solid #cbd5e1; padding:7px 6px; text-align:right; }
          ${DUES_REPORT_TABLE_HEAD_CSS}
          tbody tr:nth-child(even) { background:#f8fafc; }
          .num { direction:ltr; text-align:right; white-space:nowrap; }
          .note { color:#334155; }
        </style>
      </head>
      <body>
        <div class="head">
          <img class="logo" src="${BRAND.logoInline}" alt="${escapeDuesHtml(BRAND.name)}" />
          <div class="brand">${escapeDuesHtml(BRAND.name)}</div>
          <div>${escapeDuesHtml(BRAND.descriptionAr)}</div>
        </div>
        <div class="title">${t('duesReport.supplierTitle', { ns: 'terminology' })}</div>
        <div class="meta">
          <div>${t('duesReport.supplierCount', { ns: 'terminology' })} ${rows.length}</div>
          <div>${t('duesReport.reminderDate', { ns: 'terminology' })} ${escapeDuesHtml(toDate)}</div>
        </div>
        <table class="summary">
          <thead>
            <tr>
              <th>${t('duesReport.colCurrency', { ns: 'terminology' })}</th>
              <th>${t('duesReport.colSupplierCount', { ns: 'terminology' })}</th>
              <th>${t('duesReport.colTotalDebit', { ns: 'terminology' })}</th>
              <th>${t('duesReport.colTotalCredit', { ns: 'terminology' })}</th>
              <th>${t('duesReport.colTotalRemaining', { ns: 'terminology' })}</th>
              <th>${t('duesReport.colNetBalance', { ns: 'terminology' })}</th>
            </tr>
          </thead>
          <tbody>
            ${
              totalsRows
                .map(([currency, total]) => `
                  <tr>
                    <td>${escapeDuesHtml(currency)}</td>
                    <td class="num">${total.count}</td>
                    <td class="num">${formatDuesMoney(total.debit)}</td>
                    <td class="num">${formatDuesMoney(total.credit)}</td>
                    <td class="num">${formatDuesMoney(total.remaining)}</td>
                    <td class="num">${formatDuesMoney(Math.abs(total.balance))} ${total.balance >= 0 ? t('accountStatement.creditToSupplier', { ns: 'terminology' }) : t('accountStatement.debitToUs', { ns: 'terminology' })}</td>
                  </tr>
                `)
                .join('') || `<tr><td colspan="6" style="text-align:center;">${t('duesReport.noTotals', { ns: 'terminology' })}</td></tr>`
            }
          </tbody>
        </table>
        <table>
          <thead>
            <tr>
              <th>${t('duesReport.colCode', { ns: 'terminology' })}</th>
              <th>${t('duesReport.colSupplierName', { ns: 'terminology' })}</th>
              <th>${t('duesReport.colTotal', { ns: 'terminology' })}</th>
              <th>${t('duesReport.colCredit', { ns: 'terminology' })}</th>
              <th>${t('duesReport.colDebit', { ns: 'terminology' })}</th>
              <th>${t('duesReport.colRemaining', { ns: 'terminology' })}</th>
              <th>${t('duesReport.colCurrency', { ns: 'terminology' })}</th>
              <th>${t('duesReport.colLastPayment', { ns: 'terminology' })}</th>
              <th>${t('duesReport.colLastPaymentDate', { ns: 'terminology' })}</th>
              <th>${t('duesReport.colNote', { ns: 'terminology' })}</th>
            </tr>
          </thead>
          <tbody>
            ${
              rows
                .map(
                  (row) => `
                    <tr>
                      <td>${escapeDuesHtml(row.code)}</td>
                      <td>${escapeDuesHtml(row.name)}</td>
                      <td class="num">${formatDuesMoney(row.total)}</td>
                      <td class="num">${formatDuesMoney(row.credit)}</td>
                      <td class="num">${formatDuesMoney(row.debit)}</td>
                      <td class="num">${formatDuesMoney(row.remaining)}</td>
                      <td>${escapeDuesHtml(row.currency)}</td>
                      <td class="num">${row.lastPaymentAmount && row.lastPaymentAmount > 0 ? formatDuesMoney(row.lastPaymentAmount) : '—'}</td>
                      <td class="num">${row.lastPaymentDate ? escapeDuesHtml(row.lastPaymentDate) : '—'}</td>
                      <td class="note">${escapeDuesHtml(sanitizePartyNotesForExport(row.notes))}</td>
                    </tr>
                  `,
                )
                .join('') || `<tr><td colspan="10" style="text-align:center;">${t('duesReport.noData', { ns: 'terminology' })}</td></tr>`
            }
          </tbody>
        </table>
      </body>
    </html>
  `;
  };

  const handleExportSupplierDuesPDF = async (format: 'pdf' | 'excel' = 'pdf') => {
    setSupplierDuesExporting(true);
    try {
      const res = await listSuppliers({ status: 'active', page: 1, pageSize: 1000 });
      const rows = await Promise.all(
        res.data.map(async (supplier) => {
          try {
            const statementRes = await getSupplierStatement(supplier.id, { toDate });
            const statement = statementRes.data;
            const debit = Number(statement.totals.debit || 0);
            const credit = Number(statement.totals.credit || 0);
            // آخر دفعة للمورد = آخر سند دفع (مدين بكشفه)
            let lastPaymentDate: string | null = null;
            let lastPaymentAmount = 0;
            for (let i = statement.rows.length - 1; i >= 0; i -= 1) {
              const r = statement.rows[i];
              if (r.type === 'PAYMENT_VOUCHER' && r.debit > 0) { lastPaymentDate = r.date; lastPaymentAmount = r.debit; break; }
            }
            return {
              code: supplier.code,
              name: supplier.name,
              total: debit + credit,
              credit,
              debit,
              remaining: credit - debit,
              balance: credit - debit,
              currency: String(statement.rows[0]?.currency || 'USD'),
              lastPaymentDate,
              lastPaymentAmount,
              notes: supplier.notes,
            };
          } catch {
            return {
              code: supplier.code,
              name: supplier.name,
              total: 0,
              credit: 0,
              debit: 0,
              remaining: 0,
              balance: 0,
              currency: 'USD',
              notes: supplier.notes,
            };
          }
        }),
      );
      if (format === 'excel') exportHtmlToExcel(renderSupplierDuesPdfHtml(rows), `${t('fileName.supplierDuesPrefix')}_${toDate}`, 'الذمم');
      else await exportPrintHtmlToPdf(renderSupplierDuesPdfHtml(rows), `${t('fileName.supplierDuesPrefix')}_${toDate}`, { orientation: 'portrait' });
      showToast({ type: 'success', message: t('toast.duesExportedSuccess') });
    } catch (error) {
      showToast({ type: 'error', message: error instanceof Error ? error.message : t('toast.duesExportFailed') });
    } finally {
      setSupplierDuesExporting(false);
    }
  };

  const handleShareWhatsApp = () => {
    const hasAccount = Boolean(accountStatement?.supplier);
    if (!selectedSupplier || (visibleItems.length === 0 && !hasAccount)) {
      showToast({ type: 'warning', message: t('toast.loadStatementDataFirst') });
      return;
    }

    const loc = i18n.language === 'ar' ? 'ar' : 'tr';
    const money = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const stmt = accountStatement;
    const closing = stmt?.totals.closingBalance ?? 0;
    const message = [
      t('whatsapp.supplierStatementHeader', { ns: 'terminology', company: selectedSupplier.company }),
      ...(sameNameAs(selectedSupplier.name, selectedSupplier.company) ? [] : [t('whatsapp.supplierRepresentative', { ns: 'terminology', name: selectedSupplier.name })]),
      t('whatsapp.periodRange', { ns: 'terminology', from: fromDate, to: toDate }),
      `العرض: ${statementViewMode === 'detail' ? 'تفصيلي' : 'الحالي'}`,
      // الأرقام المالية من كشف الحساب نفسه (بعملته الأصلية) — لا من جدول المشتريات وحده
      ...(stmt ? [
        `الرصيد الافتتاحي: ${money(stmt.openingBalance)} ${stmtCur}`,
        `إجمالي المدين: ${money(stmt.totals.debit)} ${stmtCur}`,
        `إجمالي الدائن: ${money(stmt.totals.credit)} ${stmtCur}`,
        `الرصيد النهائي (${displaySupplierBalanceType(closing >= 0 ? 'دائن للمورد' : 'مدين لنا')}): ${money(Math.abs(closing))} ${stmtCur}`,
      ] : []),
      ...(visibleItems.length > 0 ? [
        t('whatsapp.itemsLineCount', { ns: 'terminology', count: totals.itemCount }),
        t('whatsapp.totalRolls', { ns: 'terminology', count: totals.totalRolls.toLocaleString(loc) }),
        t('whatsapp.totalQuantitiesLengths', { ns: 'terminology', amount: totals.totalQuantity.toLocaleString(loc) }),
        t('whatsapp.totalPurchases', { ns: 'terminology', amount: totals.totalAmount.toLocaleString(loc) }),
        t('whatsapp.totalSettlement', { ns: 'terminology', amount: totals.totalPayments.toLocaleString(loc) }),
      ] : []),
      ...serviceSummaryWhatsAppLines(serviceSummary, statementViewMode, detailGroups),
      t('whatsapp.generatedByBrand', { ns: 'terminology', brand: BRAND.name, tagline: BRAND.tagline, descriptionAr: BRAND.descriptionAr }),
    ].join('\n');

    window.open(`https://wa.me/?text=${encodeURIComponent(message)}`, '_blank', 'noopener,noreferrer');
  };

  const resetPaymentOutModal = () => {
    setPaymentOutOpen(false);
    setPayOutAmount('');
    setPayOutNote('');
    setPayOutDate(new Date().toISOString().split('T')[0]);
    const def = cashboxes.find((b) => b.is_default) ?? cashboxes[0];
    setPayCashboxId(def?.id ?? '');
  };

  const handleSendTelegram = async () => {
    try {
      if (accountStatement?.supplier) {
        const closing = accountStatement.totals.closingBalance;
        const closingLabel = closing >= 0 ? displaySupplierBalanceType('دائن للمورد') : displaySupplierBalanceType('مدين لنا');
        const pdfHtml = buildAccountHtml();
        await sendTelegramAccountStatementPdf({
          partyType: 'supplier',
          partyId: accountStatement.supplier.id,
          partyName: accountStatement.supplier.name,
          fromDate,
          toDate,
          openingBalance: accountStatement.openingBalance,
          debitTotal: accountStatement.totals.debit,
          creditTotal: accountStatement.totals.credit,
          closingLabel,
          closingAmount: Math.abs(closing),
          currency: accountStatement.rows[0]?.currency ?? 'USD',
          rowsCount: accountStatement.rows.length,
          pdfHtml,
          fileName: `supplier-account-statement-${accountStatement.supplier.id}-${fromDate}-${toDate}${statementViewMode === 'detail' ? '-detailed' : ''}.pdf`,
        });
        showToast({ type: 'success', message: t('toast.telegramSent') });
        return;
      }

      if (!selectedSupplier || visibleItems.length === 0) {
        showToast({ type: 'warning', message: t('toast.loadStatementDataFirst') });
        return;
      }
      const pdfHtml = renderSupplierStatementPdfHtml({
        supplierName: selectedSupplier.name,
        supplierCompany: selectedSupplier.company,
        supplierPhone: selectedSupplier.phone,
        fromDate,
        toDate,
        fabricItems: visibleItems,
        totals,
        balance: { amount: balance.amount, type: balance.type },
        hideFinancialColumns,
      });
      await sendTelegramStatementPdf({
        partyType: 'supplier',
        partyId: selectedSupplier.id,
        partyName: selectedSupplier.company || selectedSupplier.name,
        fromDate,
        toDate,
        itemCount: totals.itemCount,
        totalAmount: totals.totalAmount,
        totalPayments: totals.totalPayments,
        balanceLabel: balance.type,
        balanceAmount: balance.amount,
        pdfHtml,
        fileName: `supplier-statement-${selectedSupplier.id}-${fromDate}-${toDate}.pdf`,
      });
      showToast({ type: 'success', message: t('toast.telegramSent') });
    } catch (error) {
      showToast({ type: 'error', message: error instanceof Error ? error.message : t('toast.telegramSendFailed') });
    }
  };

  const submitSupplierPaymentOut = async () => {
    if (!selectedSupplierId) {
      showToast({ type: 'warning', message: t('toast.chooseSupplierFirst') });
      return;
    }
    const amount = Number(String(payOutAmount).replace(/,/g, ''));
    if (!amount || Number.isNaN(amount) || amount <= 0) {
      showToast({ type: 'warning', message: t('toast.invalidAmount') });
      return;
    }
    if (!isUuid(selectedSupplierId)) {
      showToast({ type: 'warning', message: t('toast.voucherNeedsRegisteredSupplier') });
      return;
    }
    if (!payCashboxId || !isUuid(payCashboxId)) {
      showToast({ type: 'warning', message: t('toast.chooseCashboxForVoucher') });
      return;
    }
    const cur = cashboxes.find((x) => x.id === payCashboxId)?.currency_code ?? 'USD';
    const descParts = [payOutNote.trim(), t('voucherDescription.statementSuffix')].filter(Boolean);
    try {
      const created = await createVoucher({
        voucherType: 'PAYMENT',
        voucherDate: payOutDate,
        cashboxId: payCashboxId,
        partyType: 'SUPPLIER',
        partyId: selectedSupplierId,
        partyName: selectedSupplier?.company || selectedSupplier?.name || t('labels.supplierFallback'),
        amount,
        currencyCode: cur,
        description: descParts.length ? descParts.join(' — ') : null,
      });
      await confirmVoucher(created.data.id);
      showToast({ type: 'success', message: t('toast.paymentVoucherRecorded') });
      setStatementRefreshTick((n) => n + 1);
      resetPaymentOutModal();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('toast.voucherCreateFailed') });
    }
  };

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <ServiceInvoiceEditModal
        open={Boolean(svcEditInvoiceId)}
        invoiceId={svcEditInvoiceId}
        onClose={() => setSvcEditInvoiceId(null)}
        onSaved={(msg) => { setSvcEditInvoiceId(null); setStatementRefreshTick((n) => n + 1); window.alert(msg); }}
      />
      <InvoicePriceEditModal
        open={Boolean(priceEditInvoiceId)}
        kind="PURCHASE"
        invoiceId={priceEditInvoiceId}
        onClose={() => setPriceEditInvoiceId(null)}
        onSaved={() => { setPriceEditInvoiceId(null); setStatementRefreshTick((n) => n + 1); }}
      />
      <A4PreviewModal
        open={printPreviewOpen}
        title={t('print.a4Title')}
        html={buildStatementPrintHtml()}
        pageSize="A4"
        defaultFileName={statementPrintFileName}
        onClose={() => setPrintPreviewOpen(false)}
        onPrinted={() => setPrintPreviewOpen(false)}
        onExported={() => setPrintPreviewOpen(false)}
      />
         <div className="flex flex-col lg:flex-row lg:justify-between lg:items-end gap-4">
         <div>
           <h2 className="text-2xl font-bold text-slate-900">{t('page.title')}</h2>
           <p className="text-slate-500 mt-1">{t('page.subtitle')}</p>
         </div>
         <div className="flex flex-wrap gap-2">
           <button className="bg-indigo-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-700 transition shadow-sm font-medium" onClick={() => setPrintPreviewOpen(true)}>
             <Printer className="w-4 h-4" />
             <span>{t('toolbar.printPdf')}</span>
           </button>
           <button
             type="button"
             disabled={supplierDuesExporting}
             className="bg-white border border-slate-200 text-slate-800 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-slate-50 transition shadow-sm font-medium disabled:opacity-60"
             onClick={() => void handleExportSupplierDuesPDF()}
           >
             {supplierDuesExporting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Download className="w-4 h-4" />}
             <span>{t('toolbar.exportDuesPdf')}</span>
           </button>
           <button type="button" disabled={supplierDuesExporting} onClick={() => void handleExportSupplierDuesPDF('excel')} className="bg-white border border-emerald-600 text-emerald-700 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-emerald-50 transition shadow-sm font-medium disabled:opacity-60">تصدير ذمم Excel</button>
           <button
             type="button"
             className="bg-white border border-rose-200 text-rose-700 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-rose-50 transition shadow-sm font-medium"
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
             disabled={!selectedSupplierId}
             className="bg-emerald-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-emerald-700 transition shadow-sm font-medium disabled:opacity-40"
             onClick={() => {
               if (selectedSupplierId && /^[0-9a-f-]{36}$/i.test(selectedSupplierId)) setShareOpen(true);
               else handleShareWhatsApp();
             }}
             data-testid="supplier-statement-share"
           >
             <MessageCircle className="w-4 h-4" />
             <span>{t('toolbar.shareWhatsApp')}</span>
           </button>
           <button
             type="button"
             disabled={!selectedSupplierId}
             className="bg-sky-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-sky-700 transition shadow-sm font-medium disabled:opacity-40"
             onClick={() => {
               if (selectedSupplierId && /^[0-9a-f-]{36}$/i.test(selectedSupplierId)) setShareOpen(true);
               else void handleSendTelegram();
             }}
             data-testid="supplier-statement-telegram"
           >
             <MessageCircle className="w-4 h-4" />
             <span>{t('toolbar.sendTelegram')}</span>
           </button>
           <button
             type="button"
             onClick={() => setPaymentOutOpen(true)}
             className="bg-gradient-to-r from-rose-500/20 to-rose-500/0 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-rose-500/30 transition shadow-sm font-medium border border-rose-500/50 text-rose-600"
           >
             <ArrowUpCircle className="w-4 h-4 shrink-0" />
             <span>{t('toolbar.paymentVoucher')}</span>
           </button>
         </div>
       </div>

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-4 border-b border-slate-200 bg-slate-50 flex flex-wrap lg:flex-nowrap items-end gap-3">
          <div className="space-y-1 w-full lg:w-auto lg:flex-1 min-w-[220px]">
            <label className="block text-xs font-bold text-slate-600">{t('filters.chooseSupplierLabel')}</label>
            <SmartPartySearch
              options={supplierOptions}
              selectedId={selectedSupplierId}
              placeholder={t('filters.supplierSearchPlaceholder')}
              emptyLabel={t('filters.supplierEmptyLabel')}
              onSelect={(id) => {
                setDateAutoRange(true);
                setSelectedSupplierId(id);
              }}
            />
          </div>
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
              testIdPrefix="supplier-period"
            />
          </div>
        </div>

        {selectedSupplier && (
          <>
            <div className="p-6 border-b border-slate-200 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
              <div className="flex items-center gap-4">
                <div className="w-16 h-16 bg-rose-100 rounded-full flex items-center justify-center text-rose-600">
                  <FileText className="w-8 h-8" />
                </div>
                <div>
                  <h3 className="text-xl font-bold text-slate-900">{selectedSupplier.company}</h3>
                  {sameNameAs(selectedSupplier.name, selectedSupplier.company)
                    ? (selectedSupplier.phone ? <p className="text-slate-500">{selectedSupplier.phone}</p> : null)
                    : <p className="text-slate-500">{t('supplierCard.repAndPhone', { name: selectedSupplier.name, phone: selectedSupplier.phone })}</p>}
                </div>
              </div>

              {!hideFinancialColumns && <div className="text-left">
                <p className="text-sm text-slate-500 mb-1">{t('supplierCard.finalPurchaseBalance')}</p>
                {headerBalances.length > 0 ? headerBalances.map((hb) => (
                  <p key={hb.currency} className={`text-3xl font-bold ${hb.isCredit ? 'text-rose-600' : 'text-emerald-600'}`}>
                    {hb.amount.toLocaleString(undefined, { minimumFractionDigits: 2 })}
                    <span className="text-sm font-normal text-slate-500 mx-1">{hb.currency}</span>
                    <span className={`text-xs ${hb.isCredit ? 'text-rose-600' : 'text-emerald-600'}`}>({displaySupplierBalanceType(hb.isCredit ? 'دائن للمورد' : 'مدين لنا')})</span>
                  </p>
                )) : (
                <p className={`text-3xl font-bold ${balance.color === 'rose' ? 'text-rose-600' : 'text-emerald-600'}`}>
                  {balance.amount.toLocaleString(undefined, { minimumFractionDigits: 2 })}
                  <span className="text-sm font-normal text-slate-500 mx-1">{accountStatement?.rows[0]?.currency ?? ''}</span>
                  <span className={`text-xs ${balance.color === 'rose' ? 'text-rose-600' : 'text-emerald-600'}`}>({displaySupplierBalanceType(balance.type)})</span>
                </p>
                )}
              </div>}
            </div>

            {!hideFinancialColumns && (
              <>
                <div className="px-6 pt-4 flex items-center gap-2 text-xs text-slate-600">
                  <span className="font-bold whitespace-nowrap">{tCustomerStmt('statementTable.displayCurrencyLabel')}</span>
                  <select
                    value={displayChoice}
                    onChange={(e) => setDisplayChoice(e.target.value)}
                    className="border border-slate-300 rounded-lg px-2 py-1.5 bg-white"
                  >
                    <option value="NONE">{tCustomerStmt('statementTable.noConversionOption')}</option>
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
                <CurrencyStripsPanel
                  strips={currencyStrips}
                  loading={statementByCurrencyLoading}
                  error={statementByCurrencyError}
                  isSupplier
                />
              </>
            )}

            {(visibleItems.length > 0 || (!hideFinancialColumns && accountFinancialSummary)) && (
              <div className="p-6 border-b border-slate-200 bg-gradient-to-r from-slate-50 to-rose-50">
                <h4 className="text-lg font-bold text-slate-900 mb-4">{t('summary.title')}</h4>
                <div className={`grid grid-cols-1 sm:grid-cols-2 gap-4 ${!hideFinancialColumns && accountFinancialSummary ? 'lg:grid-cols-6' : 'lg:grid-cols-2'}`}>
                  {!hideFinancialColumns && accountFinancialSummary && (
                    <>
                      <div className="bg-white rounded-lg p-4 border border-slate-200 shadow-sm hover:shadow-md transition">
                        <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">{t('summary.totalDebit')}</p>
                        <p className="text-2xl font-bold text-blue-700">{accountFinancialSummary.debit.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
                        <p className="text-[11px] text-slate-400 mt-1">{t('summary.paymentsReturnsSuffix', { currency: stmtCur })}</p>
                      </div>
                      <div className="bg-white rounded-lg p-4 border border-slate-200 shadow-sm hover:shadow-md transition">
                        <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">{t('summary.totalCredit')}</p>
                        <p className="text-2xl font-bold text-emerald-600">{accountFinancialSummary.credit.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
                        <p className="text-[11px] text-slate-400 mt-1">{t('summary.purchasesDuesSuffix', { currency: stmtCur })}</p>
                      </div>
                      <div className="bg-white rounded-lg p-4 border border-slate-200 shadow-sm hover:shadow-md transition">
                        <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">{t('summary.lastPayment')}</p>
                        {accountFinancialSummary.lastPayment ? (
                          <>
                            <p className="text-2xl font-bold text-violet-600">{accountFinancialSummary.lastPayment.amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</p>
                            <p className="text-[11px] text-slate-500 mt-1">{accountFinancialSummary.lastPayment.date} — {accountFinancialSummary.lastPayment.documentNo}</p>
                          </>
                        ) : (
                          <>
                            <p className="text-2xl font-bold text-slate-300">—</p>
                            <p className="text-[11px] text-slate-400 mt-1">{t('summary.noPaymentsInPeriod')}</p>
                          </>
                        )}
                      </div>
                      <div className={`rounded-lg p-4 border-2 shadow-sm hover:shadow-md transition ${accountFinancialSummary.closingIsCreditToSupplier ? 'border-rose-300 bg-rose-50' : 'border-emerald-300 bg-emerald-50'}`}>
                        <p className={`text-xs font-semibold uppercase tracking-wide mb-2 ${accountFinancialSummary.closingIsCreditToSupplier ? 'text-rose-600' : 'text-emerald-600'}`}>
                          {t('summary.finalBalance', { type: displaySupplierBalanceType(accountFinancialSummary.closingIsCreditToSupplier ? 'دائن للمورد' : 'مدين لنا') })}
                        </p>
                        <p className={`text-2xl font-bold ${accountFinancialSummary.closingIsCreditToSupplier ? 'text-rose-600' : 'text-emerald-600'}`}>
                          {accountFinancialSummary.closingBalance.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                        </p>
                        <p className="text-[11px] text-slate-400 mt-1">{t('summary.fromServerStatementSuffix', { currency: stmtCur })}</p>
                      </div>
                    </>
                  )}
                  {visibleItems.length > 0 && (
                    <>
                      <div className="bg-white rounded-lg p-4 border border-slate-200 shadow-sm hover:shadow-md transition">
                        <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">{t('summary.totalQuantity')}</p>
                        <p className="text-2xl font-bold text-blue-600">{totals.totalQuantity.toLocaleString()}</p>
                        <p className="text-[11px] text-slate-400 mt-1">{t('summary.quantityFromPurchasesSuffix')}</p>
                      </div>
                      <div className="bg-white rounded-lg p-4 border border-slate-200 shadow-sm hover:shadow-md transition">
                        <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">{t('summary.totalRolls')}</p>
                        <p className="text-2xl font-bold text-violet-600">{totals.totalRolls.toLocaleString()}</p>
                        <p className="text-[11px] text-slate-400 mt-1">{t('summary.rollsFromPurchasesSuffix')}</p>
                      </div>
                    </>
                  )}
                  {serviceSummary.invoiceCount > 0 && (
                    <>
                      <div className="bg-white rounded-lg p-4 border border-slate-200 shadow-sm" data-testid="svc-sum-rolls">
                        <p className="text-xs font-semibold text-slate-500 mb-2">أتواب المصنعيات (فعلي)</p>
                        <p className="text-2xl font-bold text-violet-600">{serviceSummary.rolls.toLocaleString()}</p>
                        <p className="text-[11px] text-slate-400 mt-1">{serviceSummary.invoiceCount} فاتورة — بلا تكرار بتعدد الخدمات</p>
                      </div>
                      <div className="bg-white rounded-lg p-4 border border-slate-200 shadow-sm" data-testid="svc-sum-meters">
                        <p className="text-xs font-semibold text-slate-500 mb-2">أمتار المصنعيات (فعلي)</p>
                        <p className="text-2xl font-bold text-blue-600">{serviceSummary.meters.toLocaleString()}</p>
                        <p className="text-[11px] text-slate-400 mt-1">م</p>
                      </div>
                      {!hideFinancialColumns && (
                        <div className="bg-white rounded-lg p-4 border border-slate-200 shadow-sm" data-testid="svc-sum-total">
                          <p className="text-xs font-semibold text-slate-500 mb-2">إجمالي المصنعيات</p>
                          <p className="text-2xl font-bold text-emerald-600">{serviceSummary.net.toLocaleString(undefined, { minimumFractionDigits: 2 })}</p>
                          <p className="text-[11px] text-slate-400 mt-1">{serviceSummary.currency}{serviceSummary.discount > 0 || serviceSummary.tax > 0 ? ' — صافي بعد الحسم/الضريبة' : ''}</p>
                        </div>
                      )}
                    </>
                  )}
                </div>
              </div>
            )}
          </>
        )}

        {/* جدول مشتريات الخامات: يُخفى كلياً عند عدم وجود مشتريات (كشف مصنعيات فقط) */}
        {visibleItems.length > 0 && <div className="overflow-x-auto">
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
              {visibleItems.length === 0 ? (
                <tr>
                  <td colSpan={hideFinancialColumns ? 7 : 11} className="px-4 py-8 text-center text-slate-500 bg-white">
                    {t('itemsTable.noPurchases')}
                  </td>
                </tr>
              ) : (
                visibleItems.map((item) => (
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
        </div>}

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

          <div className="px-4 py-2 border-b border-slate-200 bg-white flex items-center justify-end">
            <div className="flex rounded-lg border border-slate-200 overflow-hidden text-sm font-bold">
              <button type="button" data-testid="stmt-view-current" onClick={() => setStatementViewMode('current')} className={`px-3 py-1.5 ${statementViewMode === 'current' ? 'bg-indigo-600 text-white' : 'bg-white text-slate-600'}`}>العرض الحالي</button>
              <button type="button" data-testid="stmt-view-detail" onClick={() => setStatementViewMode('detail')} className={`px-3 py-1.5 ${statementViewMode === 'detail' ? 'bg-indigo-600 text-white' : 'bg-white text-slate-600'}`}>العرض التفصيلي</button>
            </div>
          </div>
          {statementViewMode === 'detail' && (
            <div className="bg-white" data-testid="stmt-detail-panel">
              <div className="px-4 py-3 bg-slate-50 border-b border-slate-200">
                <h4 className="text-sm font-bold text-slate-800">تفصيل المصنعيات حسب الخامة والدسان واللون والخدمة</h4>
                <p className="text-[11px] text-slate-500 mt-1">الأتواب والأمتار الفعلية تُحسب مرة واحدة لكل خامة ولون ولا تتضاعف بتعدد الخدمات.</p>
              </div>
              {!detailGroups.length ? (
                <div className="p-6 text-center text-slate-500 text-sm">لا توجد فواتير مصنعية مرحّلة ضمن الفترة.</div>
              ) : (
                <div className="overflow-x-auto"><table className="w-full text-right text-xs">
                  <thead className="bg-slate-100 text-slate-700"><tr>
                    <th className="px-3 py-2">الخامة</th><th className="px-3 py-2">الدسان</th><th className="px-3 py-2">اللون</th><th className="px-3 py-2">الأتواب (فعلي)</th><th className="px-3 py-2">الأمتار (فعلي)</th>
                    <th className="px-3 py-2">الخدمة</th><th className="px-3 py-2">الكمية المحتسبة</th><th className="px-3 py-2">الإجمالي</th>
                  </tr></thead>
                  <tbody className="divide-y divide-slate-100">
                    {detailGroups.map((g) => g.services.map((sv, i) => (
                      <tr key={g.key + sv.service} className="bg-white">
                        {i === 0 && <>
                          <td rowSpan={g.services.length} className="px-3 py-2 align-top font-bold">{g.fabric}</td>
                          <td rowSpan={g.services.length} className="px-3 py-2 align-top font-mono">{g.design || '—'}</td>
                          <td rowSpan={g.services.length} className="px-3 py-2 align-top">{g.colors || '—'}</td>
                          <td rowSpan={g.services.length} className="px-3 py-2 align-top font-mono">{g.rolls}</td>
                          <td rowSpan={g.services.length} className="px-3 py-2 align-top font-mono">{g.meters.toLocaleString()}</td>
                        </>}
                        <td className="px-3 py-2 font-bold">{sv.service}</td>
                        <td className="px-3 py-2 font-mono">{sv.qty.toLocaleString()} {sv.unit}</td>
                        <td className="px-3 py-2 font-mono">{sv.total.toLocaleString(undefined, { minimumFractionDigits: 2 })} {sv.currency}</td>
                      </tr>
                    )))}
                  </tbody>
                </table></div>
              )}
            </div>
          )}
          {statementViewMode === 'current' && (
            <div className="md:hidden divide-y divide-slate-100 bg-white" data-testid="stmt-mobile-cards">
              {!accountStatementDisplayRows.length ? (
                <div className="px-4 py-8 text-center text-slate-500 text-sm">{t('statementTable.noMovements')}</div>
              ) : accountStatementDisplayRows.map((row, idx) => {
                const svcInv = row.type === 'SUPPLIER_JOURNAL' ? invoiceByEntryNo.get(row.documentNo) : undefined;
                const open = expandedEntryNos.has(row.documentNo);
                return (
                  <div key={`stmt-card-${idx}-${row.documentNo}`} className="p-3 space-y-1.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-bold text-slate-800">{row.typeLabel}</span>
                      <span className="text-slate-500">{row.date}</span>
                    </div>
                    <div className="text-xs font-mono break-all">
                      {row.sourceType && row.sourceId ? (
                        <button type="button" className="text-indigo-700 underline text-right" onClick={() => openAccountStatementSource({ sourceType: row.sourceType, sourceId: row.sourceId, documentNo: row.documentNo })}>{row.documentNo}</button>
                      ) : row.documentNo}
                    </div>
                    {(row.fabric?.fabricName || row.detailText) && <div className="text-xs text-slate-600 break-words">{row.fabric?.fabricName || row.detailText}</div>}
                    <div className="grid grid-cols-3 gap-2 text-center text-xs">
                      <div className="rounded bg-blue-50 p-1.5"><div className="text-[10px] text-slate-500">مدين ({stmtCur})</div><div className="font-mono text-blue-700">{row.debit > 0 ? formatMoney2(row.debit) : '—'}</div></div>
                      <div className="rounded bg-emerald-50 p-1.5"><div className="text-[10px] text-slate-500">دائن ({stmtCur})</div><div className="font-mono text-emerald-700">{row.credit > 0 ? formatMoney2(row.credit) : '—'}</div></div>
                      <div className="rounded bg-slate-100 p-1.5"><div className="text-[10px] text-slate-500">الرصيد ({stmtCur})</div><div className="font-mono text-slate-900">{formatMoney2(row.balance)}</div></div>
                    </div>
                    {svcInv && (
                      <div>
                        <button type="button" data-testid="statement-edit-svc-m" onClick={() => setSvcEditInvoiceId(svcInv.invoiceId)}
                          className="ml-1 rounded bg-amber-50 px-2 py-1 text-[11px] font-bold text-amber-800">تعديل</button>
                        {(svcInv.revisionNo ?? 0) > 0 && <span data-testid="statement-svc-revised-m" className="ml-1 rounded bg-amber-100 px-1.5 py-1 text-[10px] font-bold text-amber-800">معدّلة × {svcInv.revisionNo}</span>}
                        <button type="button" data-testid="statement-expand-svc-m" className="rounded bg-indigo-50 px-2 py-1 text-[11px] font-bold text-indigo-700"
                          onClick={() => setExpandedEntryNos((prev) => { const n = new Set(prev); if (n.has(row.documentNo)) n.delete(row.documentNo); else n.add(row.documentNo); return n; })}>
                          {open ? 'إخفاء التفاصيل' : 'تفاصيل الفاتورة'}
                        </button>
                        {open && (
                          <div className="mt-2 space-y-2">
                            <div className="text-[11px] text-slate-600">فاتورة {svcInv.invoiceNo} · مرجع المورد {svcInv.supplierInvoiceNo} · الصافي <b>{svcInv.total.toLocaleString(undefined, { minimumFractionDigits: 2 })} {svcInv.currency}</b>{(svcInv.revisionNo ?? 0) > 0 && (<span data-testid="statement-svc-revised" className="mr-2 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">معدّلة × {svcInv.revisionNo} — القيمة الحالية بعد التسويات {svcInv.total.toLocaleString(undefined, { minimumFractionDigits: 2 })} (التسويات: {(svcInv.adjustments ?? []).map((x) => `${x.entryNo ?? ''} ${x.amount > 0 ? '+' : ''}${x.amount.toLocaleString(undefined, { minimumFractionDigits: 2 })}`).join('، ')})</span>)}</div>
                            {svcInv.lines.map((l) => (
                              <div key={l.lineId} className="rounded border border-slate-200 bg-slate-50 p-2 text-[11px] space-y-0.5">
                                <div className="font-bold">{l.service} — {l.fabricName ?? '—'}</div>
                                <div className="text-slate-600">{l.jobNo}{l.dyePaperNo ? ` · ${l.dyePaperNo}` : ''} · {l.designCode || l.internalCode || '—'} · {l.colors || '—'}</div>
                                <div className="font-mono">{l.rolls} توب · {l.qty.toLocaleString()} × {l.unitPrice.toLocaleString(undefined, { minimumFractionDigits: 2 })} = <b>{l.total.toLocaleString(undefined, { minimumFractionDigits: 2 })} {l.currency ?? ''}</b></div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
          {statementViewMode === 'current' && <div className="overflow-x-auto hidden md:block">
            <table className="w-full text-right text-sm">
              <thead className="bg-slate-700 text-slate-100 font-medium">
                <tr>
                  <th className="px-4 py-3">{t('statementTable.colDate')}</th>
                  <th className="px-4 py-3">{t('statementTable.colType')}</th>
                  <th className="px-4 py-3">{t('statementTable.colNumber')}</th>
                  <th className="px-4 py-3">{t('statementTable.colStatement')}</th>
                  <th className="px-4 py-3">{t('statementTable.colAmountCurrency')}</th>
                  <th className="px-4 py-3">{`مدين (${stmtCur})`}</th>
                  <th className="px-4 py-3">{`دائن (${stmtCur})`}</th>
                  <th className="px-4 py-3">{`الرصيد (${stmtCur})`}</th>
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
                    const svcInv = row.type === 'SUPPLIER_JOURNAL' ? invoiceByEntryNo.get(row.documentNo) : undefined;
                    return (
                    <React.Fragment key={`stmt-frag-${idx}-${row.documentNo}-${row.date}`}>
                    <tr
                      key={`stmt-row-${idx}-${row.documentNo}-${row.date}`}
                      className={tintClass ? `${tintClass} hover:brightness-95` : 'bg-white hover:bg-slate-50'}
                    >
                      <td className="px-4 py-3 text-slate-600">{row.date}</td>
                      <td className="px-4 py-3 text-slate-700">{row.typeLabel}</td>
                      <td className="px-4 py-3 font-mono text-xs">
                        {row.sourceType && row.sourceId ? (
                          <button
                            type="button"
                            onClick={() => openAccountStatementSource({ sourceType: row.sourceType, sourceId: row.sourceId, documentNo: row.documentNo })}
                            className="text-indigo-700 hover:underline"
                            title={t('statementTable.openDocumentTitle')}
                          >
                            {row.documentNo}
                          </button>
                        ) : (
                          row.documentNo
                        )}
                        {svcInv && (
                          <button type="button" data-testid="statement-expand-svc" className="mr-2 rounded bg-indigo-50 px-2 py-0.5 text-[11px] font-bold text-indigo-700 hover:bg-indigo-100"
                            onClick={() => setExpandedEntryNos((prev) => { const n = new Set(prev); if (n.has(row.documentNo)) n.delete(row.documentNo); else n.add(row.documentNo); return n; })}>
                            {expandedEntryNos.has(row.documentNo) ? 'إخفاء التفاصيل' : 'تفاصيل الفاتورة'}
                          </button>
                        )}
                        {svcInv && (
                          <button type="button" data-testid="statement-edit-svc" onClick={() => setSvcEditInvoiceId(svcInv.invoiceId)}
                            className="mr-1 rounded bg-amber-50 px-2 py-0.5 text-[11px] font-bold text-amber-800 hover:bg-amber-100">تعديل</button>
                        )}
                      </td>
                      <td
                        className={`px-4 py-3 text-slate-700 max-w-xl ${row.detailText && !row.isCustomerDiscount ? 'whitespace-normal text-xs' : 'truncate'}`}
                        title={row.fabric?.fabricName || row.detailText || row.typeLabel}
                      >
                        {row.fabric?.fabricName || row.detailText || row.typeLabel}
                      </td>
                      <td className="px-4 py-3 font-mono text-slate-700">
                        {row.fabric ? (
                          <>
                            {formatMoney2(row.fabric.totalAmount)} {row.currency || stmtCur}
                            <span className="block text-xs text-slate-500">
                              {row.fabric.rollsCount} {t('itemsTable.colRollsCount')} ·{' '}
                              {row.fabric.totalQuantity.toLocaleString('ar')} {t('statementTable.meterAbbr')} ×{' '}
                              {formatMoney2(row.fabric.unitPrice)} {row.currency || stmtCur}
                            </span>
                          </>
                        ) : row.debit > 0 ? (
                          <>
                            {t('statementTable.debitCell', { amount: formatMoney2(row.debit), currency: stmtCur })}
                            {row.currency && row.currency.toUpperCase() !== stmtCur.toUpperCase() && Number(row.debitOriginal) > 0 && (
                              <span className="block text-[11px] text-slate-500" dir="ltr">
                                {`الأصلي: ${formatMoney2(Number(row.debitOriginal))} ${row.currency.toUpperCase()}`}
                              </span>
                            )}
                          </>
                        ) : row.credit > 0 ? (
                          <>
                            {t('statementTable.creditCell', { amount: formatMoney2(row.credit), currency: stmtCur })}
                            {row.currency && row.currency.toUpperCase() !== stmtCur.toUpperCase() && Number(row.creditOriginal) > 0 && (
                              <span className="block text-[11px] text-slate-500" dir="ltr">
                                {`الأصلي: ${formatMoney2(Number(row.creditOriginal))} ${row.currency.toUpperCase()}`}
                              </span>
                            )}
                          </>
                        ) : (
                          `— ${stmtCur}`
                        )}
                      </td>
                      <td className="px-4 py-3 font-mono text-blue-700">
                        {row.debit > 0 ? formatMoney2(row.debit) : '—'}
                      </td>
                      <td className="px-4 py-3 font-mono text-emerald-700">
                        {row.credit > 0 ? formatMoney2(row.credit) : '—'}
                      </td>
                      <td className="px-4 py-3 font-mono text-slate-900">
                        {formatMoney2(row.balance)}
                      </td>
                      {canEditPrices && (
                        <td className="px-4 py-3">
                          {row.sourceType === 'PURCHASE_INVOICE' && row.sourceId && (idx === 0 || accountStatementDisplayRows[idx - 1]?.sourceId !== row.sourceId) && (
                            <button type="button" onClick={() => setPriceEditInvoiceId(row.sourceId)} data-testid="statement-edit-prices"
                              className="rounded-lg bg-amber-50 px-2.5 py-1 text-xs font-bold text-amber-800 hover:bg-amber-100">{i18n.language === 'tr' ? 'Fiyatları Düzenle' : 'تعديل الأسعار'}</button>
                          )}
                        </td>
                      )}
                    
                    </tr>
                    {svcInv && expandedEntryNos.has(row.documentNo) && (
                      <tr className="bg-indigo-50/40"><td colSpan={9} className="px-4 py-3">
                        <div className="text-xs text-slate-600 mb-2 flex flex-wrap gap-x-4 gap-y-1">
                          <span>فاتورة المصنعية: <b>{svcInv.invoiceNo}</b></span><span>مرجع المورد/ورقة المصبغة: <b>{svcInv.supplierInvoiceNo}</b></span>
                          <span>التاريخ: {svcInv.supplierInvoiceDate}</span>
                          <span>الإجمالي: {svcInv.subtotal.toLocaleString(undefined, { minimumFractionDigits: 2 })} {svcInv.currency}</span>
                          {svcInv.discountAmount > 0 && <span>الحسم: {svcInv.discountAmount.toLocaleString(undefined, { minimumFractionDigits: 2 })}</span>}
                          {svcInv.taxAmount > 0 && <span>الضريبة: {svcInv.taxAmount.toLocaleString(undefined, { minimumFractionDigits: 2 })}</span>}
                          <span>صافي المستحق: <b>{svcInv.total.toLocaleString(undefined, { minimumFractionDigits: 2 })} {svcInv.currency}</b></span>
                        </div>
                        <div className="overflow-x-auto"><table className="w-full text-right text-xs bg-white border border-slate-200">
                          <thead className="bg-slate-100 text-slate-700"><tr>
                            <th className="px-2 py-1.5">الاستلام/المصنعية</th><th className="px-2 py-1.5">الخامة</th><th className="px-2 py-1.5">الدسان</th><th className="px-2 py-1.5">اللون</th>
                            <th className="px-2 py-1.5">الخدمة</th><th className="px-2 py-1.5">الأتواب</th><th className="px-2 py-1.5">الكمية</th><th className="px-2 py-1.5">السعر</th><th className="px-2 py-1.5">الإجمالي</th>
                          </tr></thead>
                          <tbody className="divide-y divide-slate-100">
                            {svcInv.lines.map((l) => (
                              <tr key={l.lineId}>
                                <td className="px-2 py-1.5 font-mono">{l.jobNo}{l.dyePaperNo ? ` · ${l.dyePaperNo}` : ''}</td>
                                <td className="px-2 py-1.5">{l.fabricName ?? '—'}</td>
                                <td className="px-2 py-1.5 font-mono">{l.designCode || l.internalCode || '—'}</td>
                                <td className="px-2 py-1.5">{l.colors || '—'}{l.colorCodes ? ` (${l.colorCodes})` : ''}</td>
                                <td className="px-2 py-1.5 font-bold">{l.service}</td>
                                <td className="px-2 py-1.5">{l.rolls}</td>
                                <td className="px-2 py-1.5 font-mono">{l.qty.toLocaleString()} {l.pricingUnit === 'METER' ? 'م' : l.pricingUnit === 'KG' ? 'كغ' : l.pricingUnit === 'ROLL' ? 'توب' : ''}</td>
                                <td className="px-2 py-1.5 font-mono">{l.unitPrice.toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>
                                <td className="px-2 py-1.5 font-mono">{l.total.toLocaleString(undefined, { minimumFractionDigits: 2 })} {l.currency ?? ''}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table></div>
                      </td></tr>
                    )}
                    </React.Fragment>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>}

          {accountStatement && (
            <div className="px-4 py-3 border-t border-slate-200 bg-white text-xs text-slate-600 flex flex-wrap gap-4">
              <span>{t('statementTable.openingBalance', { amount: accountStatement.openingBalance.toLocaleString(undefined, { minimumFractionDigits: 2 }) }).replace('(USD)', `(${stmtCur})`)}</span>
              <span>{t('statementTable.totalDebit', { amount: accountStatement.totals.debit.toLocaleString(undefined, { minimumFractionDigits: 2 }) }).replace('(USD)', `(${stmtCur})`)}</span>
              <span>{t('statementTable.totalCredit', { amount: accountStatement.totals.credit.toLocaleString(undefined, { minimumFractionDigits: 2 }) }).replace('(USD)', `(${stmtCur})`)}</span>
              <span>{t('statementTable.finalBalance', { amount: accountStatement.totals.closingBalance.toLocaleString(undefined, { minimumFractionDigits: 2 }) }).replace('(USD)', `(${stmtCur})`)}</span>
            </div>
          )}
        </div>
      </div>

      {paymentOutOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-[2px]" role="dialog" aria-modal="true">
          <div className="relative w-full max-w-lg rounded-2xl border border-rose-400/50 bg-gradient-to-br from-rose-500/20 via-white to-rose-400/[0.07] shadow-2xl shadow-rose-900/10 ring-1 ring-rose-500/20">
            <button
              type="button"
              onClick={resetPaymentOutModal}
              className="absolute left-4 top-4 rounded-lg p-1.5 text-slate-500 hover:bg-white/80 hover:text-slate-800 transition"
              aria-label={t('common.close')}
            >
              <X className="w-5 h-5" />
            </button>
            <div className="border-b border-rose-500/20 px-6 pb-4 pt-6 pr-14">
              <h3 className="text-xl font-bold text-rose-900 flex items-center gap-2">
                <FileText className="w-6 h-6 text-rose-600" />
                {t('paymentModal.title')}
              </h3>
              <p className="text-sm text-rose-800/80 mt-1">{t('paymentModal.description')}</p>
            </div>
            <div className="space-y-5 p-6">
              <div className="rounded-xl bg-white/70 p-4 border border-rose-200/60 shadow-inner">
                <p className="text-xs font-semibold text-slate-500 mb-1">{t('paymentModal.supplierLabel')}</p>
                <p className="text-lg font-bold text-slate-900">{selectedSupplier?.company ?? '—'}</p>
                <p className="text-sm text-slate-600">{selectedSupplier?.name}</p>
              </div>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <label className="block text-sm font-medium text-slate-700">{t('paymentModal.amountPaidLabel')}</label>
                  <input
                    type="number"
                    min={0}
                    step="0.01"
                    value={payOutAmount}
                    onChange={(e) => setPayOutAmount(e.target.value)}
                    placeholder="0.00"
                    className="w-full rounded-lg border border-rose-200 bg-white/90 px-3 py-2.5 text-lg font-bold text-rose-700 shadow-sm focus:border-rose-400 focus:outline-none focus:ring-2 focus:ring-rose-400/40"
                  />
                </div>
                <div className="space-y-2">
                  <label className="block text-sm font-medium text-slate-700">{t('paymentModal.entryDateLabel')}</label>
                  <DateInput
                    value={payOutDate}
                    onChange={(e) => setPayOutDate(e.target.value)}
                    className="w-full rounded-lg border border-rose-200 bg-white/90 px-3 py-2.5 shadow-sm focus:border-rose-400 focus:outline-none focus:ring-2 focus:ring-rose-400/40"
                  />
                </div>
              </div>
              <div className="space-y-2">
                <label className="block text-sm font-medium text-slate-700">{t('paymentModal.cashboxFromLabel')}</label>
                <div className="relative">
                  <CreditCard className="pointer-events-none absolute right-3 top-2.5 h-5 w-5 text-rose-500/70" />
                  <select
                    value={payCashboxId}
                    onChange={(e) => setPayCashboxId(e.target.value)}
                    className="w-full rounded-lg border border-rose-200 bg-white/90 py-2.5 pr-10 pl-3 shadow-sm focus:border-rose-400 focus:outline-none focus:ring-2 focus:ring-rose-400/40"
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
                  value={payOutNote}
                  onChange={(e) => setPayOutNote(e.target.value)}
                  placeholder={t('paymentModal.statementPlaceholder')}
                  className="w-full rounded-lg border border-rose-200 bg-white/90 px-3 py-2.5 shadow-sm focus:border-rose-400 focus:outline-none focus:ring-2 focus:ring-rose-400/40"
                />
              </div>
              <div className="flex flex-wrap gap-3 pt-2">
                <button
                  type="button"
                  onClick={() => void submitSupplierPaymentOut()}
                  className="flex-1 min-w-[140px] rounded-xl bg-rose-600 px-4 py-3 font-semibold text-white shadow-lg shadow-rose-700/25 transition hover:bg-rose-700"
                >
                  {t('paymentModal.saveAndRecord')}
                </button>
                <button
                  type="button"
                  onClick={resetPaymentOutModal}
                  className="rounded-xl border border-slate-200 bg-white px-4 py-3 font-medium text-slate-700 hover:bg-slate-50"
                >
                  {t('common.cancel')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      {shareOpen && selectedSupplierId && (
        <StatementShareModal
          kind="supplier"
          partyId={selectedSupplierId}
          partyCode={accountStatement?.supplier?.code ?? null}
          partyName={accountStatement?.supplier?.name || selectedSupplier?.company || selectedSupplier?.name}
          partyPhone={accountStatement?.supplier?.phone || selectedSupplier?.phone}
          telegramEnabled={accountStatement?.supplier?.telegram_enabled}
          initialMode={dateAutoRange ? 'full' : 'custom'}
          initialFrom={fromDate}
          initialTo={toDate}
          initialCurrency={nativeFetchCurrency ?? (displayChoice !== 'NONE' ? displayChoice : undefined)}
          viewMode={statementViewMode}
          onClose={() => setShareOpen(false)}
        />
      )}
      {batchExportOpen && (
        <BatchStatementExportModal
          type="supplier"
          suppliers={supplierOptions}
          invoices={combinedPurchaseInvoices}
          initialPartyId={selectedSupplierId || undefined}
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
/** المورد المُستورد/المنشأ بالنظام اسمه هو نفسه «الشركة» — لا نعرضه مرتين (بالقائمة ولا بترويسة الكشف ولا بالواتساب). */
const sameNameAs = (a?: string | null, b?: string | null) => String(a ?? '').trim().toLowerCase() === String(b ?? '').trim().toLowerCase();

export const SupplierStatement = () => {
  const [me, setMe] = React.useState<AuthUser | null | undefined>(undefined);
  React.useEffect(() => { void fetchMe().then(setMe).catch(() => setMe(null)); }, []);
  if (me === undefined) return null;
  if (!canSeeFinanceUser(me, 'suppliers')) {
    return <div className="mx-auto max-w-xl rounded-xl border border-amber-200 bg-amber-50 p-6 text-center font-bold text-amber-900" dir="rtl">كشف الحساب والأمور المالية ليست ضمن صلاحيات حسابك.</div>;
  }
  return <SupplierStatementInner />;
};
