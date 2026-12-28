import { DateInput } from '../../components/common/DateInput';
import { useLiveRefresh } from '../../lib/liveSync';
import { exportHtmlToExcel } from '../../lib/excelExport';
import { fetchMe, type AuthUser } from '../../lib/api/authApi';
import { canPriceUser, canSeeFinanceUser } from '../../lib/priceAccess';
import { applyOperationalView, buildServiceDetailGroups, summarizeServiceInvoices } from '../../lib/supplierStatementServiceDetail';
import { InvoicePriceEditModal } from '../../components/statements/InvoicePriceEditModal';
import { ServiceInvoiceEditModal } from '../../components/statements/ServiceInvoiceEditModal';
import React, { useMemo, useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from '../../store/useStore';
import { ArrowUpCircle, CreditCard, Download, Factory, FileSpreadsheet, FileText, History, Loader2, Users, X } from 'lucide-react';
import { format } from 'date-fns';
import { exportPrintHtmlToPdf } from '../../lib/printing/documentPrint';
import {
  renderSupplierAccountStatementPdfHtml,
  renderSupplierStatementPdfHtml,
} from '../../lib/pdfExport';
import { buildSupplierStatementFileName } from '../../lib/printing/documentFileNames';
import { AmountsHiddenNote, BalanceWithSide, MovementAmount, MovementCards, MovementQuantity, ReturnedPaymentNote, StatementHeader, movementDetail } from '../../components/statements/StatementParts';
import { ServiceInvoiceActions, ServiceInvoiceDetails } from '../../components/statements/ServiceInvoiceDetails';
import { StatementDocumentDrawer, canOpenStatementSource, type StatementSource } from '../../components/statements/StatementDocumentDrawer';
import { lastPaymentOf } from '../../lib/statements/lastPayment';
import { splitTypeLabel } from '../../lib/statements/rowLabel';
import { BatchStatementExportModal } from '../../components/statements/BatchStatementExportModal';
import { StatementPeriodControl } from '../../components/statements/StatementPeriodControl';
import { StatementShareModal } from '../../components/statements/StatementShareModal';
import { A4PreviewModal } from '../../components/printing/A4PreviewModal';
import { BRAND } from '../../branding';
import i18n from '../../i18n/config';
import { DUES_REPORT_TABLE_HEAD_CSS, sanitizePartyNotesForExport } from '../../lib/printing/sanitizeExportNotes';
import {
  buildInvoiceDetailsMaps,
  flattenAccountStatementDisplayRows,
  isStatementPurchaseInvoiceRow,
  loadSupplierPurchaseInvoices,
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
import { useSearchParams } from 'react-router-dom';
import { SmartPartySearch } from '../../components/SmartPartySearch';
import { todayYmd } from '../../lib/businessDate';

interface SupplierFabricItem {
  id: string;
  date: string;
  fabricName: string;
  fabricCode: string;
  rollsCount: number;
  quantity: number;
  isKg: boolean;
  unit: string;
  unitPrice: number;
  total: number;
  payments: number;
  remaining: number;
  invoiceRef: string;
}

const SupplierStatementInner = () => {
  const { t } = useTranslation('supplierStatement');
  const { t: ts } = useTranslation('statements');
  const { t: tCustomerStmt } = useTranslation('customerStatement');
  const { showToast } = useToast();
  const { suppliers, invoices } = useStore();
  const [searchParams, setSearchParams] = useSearchParams();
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

  const [openSource, setOpenSource] = useState<StatementSource | null>(null);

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
        const list = await loadSupplierPurchaseInvoices(selectedSupplierId, fromDate, toDate);
        if (cancelled) return;
        setDbPurchaseInvoicesFromApi(list);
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
  /** أكثر من عملة وبلا تحويل: ملخص كل عملة لحالها في شريطها، ولا بطاقات محوّلة. */
  const separateCurrencies = displayChoice === 'NONE' && (statementByCurrency?.byCurrency.length ?? 0) > 1;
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
            isKg: item.unitType === 'kg',
            unit: item.unitType === 'kg' ? ts('move.kg') : item.unitType === 'meter' ? i18n.t('batchExport.unitMeter', { ns: 'terminology' }) : i18n.t('batchExport.unitYard', { ns: 'terminology' }),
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
        totalQuantity: acc.totalQuantity + (item.isKg ? 0 : item.quantity),
        totalKg: acc.totalKg + (item.isKg ? item.quantity : 0),
        totalRolls: acc.totalRolls + item.rollsCount,
        totalAmount: acc.totalAmount + item.total,
        totalPayments: acc.totalPayments + item.payments,
        totalRemaining: acc.totalRemaining + item.remaining,
        itemCount: acc.itemCount + 1
      }),
      { totalQuantity: 0, totalKg: 0, totalRolls: 0, totalAmount: 0, totalPayments: 0, totalRemaining: 0, itemCount: 0 }
    );
  }, [visibleItems]);

  // ملخص الكشف المالي من كشف الحساب (نفس منطق كشف العميل): مدين/دائن/آخر دفعة/الرصيد النهائي
  const accountFinancialSummary = useMemo(() => {
    if (!accountStatement) return null;
    const closing = accountStatement.totals.closingBalance;
    const payments = lastPaymentOf('supplier', accountStatement.rows);
    return {
      debit: accountStatement.totals.debit,
      credit: accountStatement.totals.credit,
      closingBalance: Math.abs(closing),
      closingIsCreditToSupplier: closing >= 0,
      currency: accountStatement.rows[0]?.currency || 'USD',
      lastPayment: payments.last,
      returnedPayment: payments.returned,
    };
  }, [accountStatement]);

  const showSummaryCards = !hideFinancialColumns && accountFinancialSummary !== null && !separateCurrencies;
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

  type DisplayRow = (typeof accountStatementDisplayRows)[number];
  const serviceInvoiceOf = (row: DisplayRow) => (row.type === 'SUPPLIER_JOURNAL' ? invoiceByEntryNo.get(row.documentNo) : undefined);
  const serviceActions = (row: DisplayRow) => {
    const invoice = serviceInvoiceOf(row);
    if (!invoice) return null;
    const toggle = () => setExpandedEntryNos((prev) => {
      const next = new Set(prev);
      if (!next.delete(row.documentNo)) next.add(row.documentNo);
      return next;
    });
    return <ServiceInvoiceActions invoice={invoice} open={expandedEntryNos.has(row.documentNo)} hidden={hideFinancialColumns} onToggle={toggle} onEdit={() => setSvcEditInvoiceId(invoice.invoiceId)} />;
  };
  /** مرة واحدة لكل فاتورة، ولو توزعت على أكثر من سطر. */
  const priceEditButton = (row: DisplayRow, index: number) => (
    canEditPrices && !hideFinancialColumns && row.sourceType === 'PURCHASE_INVOICE' && row.sourceId && (index === 0 || accountStatementDisplayRows[index - 1]?.sourceId !== row.sourceId)
      ? <button type="button" onClick={() => setPriceEditInvoiceId(row.sourceId!)} data-testid="statement-edit-prices" className="min-h-9 whitespace-nowrap rounded-lg bg-amber-50 px-2.5 text-xs font-bold text-amber-800 hover:bg-amber-100">{ts('move.editPrices')}</button>
      : null
  );

  const buildAccountHtml = () => renderSupplierAccountStatementPdfHtml({
    supplierCompany: accountStatement!.supplier!.name, supplierName: null, supplierPhone: accountStatement!.supplier!.phone ?? null,
    fromDate, toDate, openingBalance: accountStatement!.openingBalance, rows: accountStatement!.rows, totals: accountStatement!.totals, currencyStripsHtml,
    purchaseInvoices: dbPurchaseInvoicesFromApi, serviceInvoices: periodServiceInvoices, viewMode: statementViewMode, currency: stmtCur, hideAmounts: hideFinancialColumns,
  });

  const handleExportExcel = () => {
    if (!accountStatement?.supplier) { showToast({ type: 'warning', message: t('toast.loadDataOrChooseSupplier') }); return; }
    exportHtmlToExcel(buildAccountHtml(), buildSupplierStatementFileName(accountStatement.supplier.name, fromDate, toDate) + (statementViewMode === 'detail' ? `_${ts('file.detail')}` : ''), 'كشف');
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
  )}${statementViewMode === 'detail' ? `_${ts('file.detail')}` : ''}.pdf`;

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
            const lastPayment = lastPaymentOf('supplier', statement.rows).last;
            return {
              code: supplier.code,
              name: supplier.name,
              total: debit + credit,
              credit,
              debit,
              remaining: credit - debit,
              balance: credit - debit,
              currency: String(statement.rows[0]?.currency || 'USD'),
              lastPaymentDate: lastPayment?.date ?? null,
              lastPaymentAmount: lastPayment?.amount ?? 0,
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

  const resetPaymentOutModal = () => {
    setPaymentOutOpen(false);
    setPayOutAmount('');
    setPayOutNote('');
    setPayOutDate(todayYmd());
    const def = cashboxes.find((b) => b.is_default) ?? cashboxes[0];
    setPayCashboxId(def?.id ?? '');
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
      {openSource && <StatementDocumentDrawer source={openSource} amountsHidden={hideFinancialColumns} onClose={() => setOpenSource(null)} />}
      <StatementHeader
        kind="supplier"
        title={t('page.title')}
        partyName={selectedSupplier?.company}
        ready={Boolean(selectedSupplierId && (accountStatement?.supplier || selectedSupplier))}
        hidden={hideFinancialColumns}
        onToggleAmounts={() => setHideFinancialColumns((value) => !value)}
        onPrint={() => setPrintPreviewOpen(true)}
        onExcel={handleExportExcel}
        onShare={() => setShareOpen(true)}
        primary={{ label: t('toolbar.paymentVoucher'), icon: <ArrowUpCircle className="h-4 w-4" />, testId: 'supplier-statement-pay', onClick: () => setPaymentOutOpen(true) }}
        more={[
          { key: 'external', label: ts('more.external'), icon: Factory, disabled: !selectedSupplierId, to: `/suppliers/${selectedSupplierId}/external`, testId: 'supplier-more-external' },
          { key: 'log', label: ts('more.supplierLog'), icon: History, disabled: !selectedSupplierId, to: `/suppliers/log?partyId=${selectedSupplierId}`, testId: 'supplier-more-log' },
          { key: 'batch', label: t('toolbar.batchExport'), icon: Download, onClick: () => setBatchExportOpen(true), testId: 'supplier-more-batch' },
          { key: 'dues-pdf', label: ts('more.supplierDuesPdf'), icon: supplierDuesExporting ? Loader2 : Users, disabled: supplierDuesExporting, onClick: () => void handleExportSupplierDuesPDF(), testId: 'supplier-more-dues-pdf' },
          { key: 'dues-excel', label: ts('more.supplierDuesExcel'), icon: supplierDuesExporting ? Loader2 : FileSpreadsheet, disabled: supplierDuesExporting, onClick: () => void handleExportSupplierDuesPDF('excel'), testId: 'supplier-more-dues-excel' },
        ]}
      />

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
                setSearchParams(id ? { supplierId: id } : {}, { replace: true });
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

        {hideFinancialColumns && <AmountsHiddenNote onShow={() => setHideFinancialColumns(false)} />}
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
                <div className="px-6 pt-4 flex flex-wrap items-center gap-2 text-xs text-slate-600">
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
                  rowsByCurrency={separateCurrencies ? statementByCurrency?.byCurrency : undefined}
                  tableCurrency={stmtCur}
                />
              </>
            )}

            {(visibleItems.length > 0 || (showSummaryCards)) && (
              <div className="p-6 border-b border-slate-200 bg-gradient-to-r from-slate-50 to-rose-50">
                <h4 className="text-lg font-bold text-slate-900 mb-4">{t('summary.title')}</h4>
                <div className={`grid grid-cols-1 sm:grid-cols-2 gap-4 ${showSummaryCards ? 'lg:grid-cols-6' : 'lg:grid-cols-2'}`}>
                  {showSummaryCards && (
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
                        <ReturnedPaymentNote payment={accountFinancialSummary.returnedPayment} />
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
                        <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">{ts('sum.meters')}</p>
                        <p className="text-2xl font-bold text-blue-600">{totals.totalQuantity.toLocaleString()}</p>
                        <p className="text-[11px] text-slate-400 mt-1">{t('summary.quantityFromPurchasesSuffix')}</p>
                      </div>
                      {totals.totalKg > 0 && (
                        <div className="bg-white rounded-lg p-4 border border-slate-200 shadow-sm hover:shadow-md transition" data-testid="supplier-sum-kg">
                          <p className="text-xs font-semibold text-slate-500 uppercase tracking-wide mb-2">{ts('sum.kg')}</p>
                          <p className="text-2xl font-bold text-amber-600">{totals.totalKg.toLocaleString(undefined, { maximumFractionDigits: 3 })}</p>
                          <p className="text-[11px] text-slate-400 mt-1">{ts('sum.kgHint')}</p>
                        </div>
                      )}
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
                        <p className="text-xs font-semibold text-slate-500 mb-2">{ts('svc.rolls')}</p>
                        <p className="text-2xl font-bold text-violet-600">{serviceSummary.rolls.toLocaleString()}</p>
                        <p className="text-[11px] text-slate-400 mt-1">{ts('svc.rollsHint', { count: serviceSummary.invoiceCount })}</p>
                      </div>
                      <div className="bg-white rounded-lg p-4 border border-slate-200 shadow-sm" data-testid="svc-sum-meters">
                        <p className="text-xs font-semibold text-slate-500 mb-2">{ts('svc.meters')}</p>
                        <p className="text-2xl font-bold text-blue-600">{serviceSummary.meters.toLocaleString()}</p>
                        <p className="text-[11px] text-slate-400 mt-1">{ts('move.meter')}</p>
                      </div>
                      {!hideFinancialColumns && (
                        <div className="bg-white rounded-lg p-4 border border-slate-200 shadow-sm" data-testid="svc-sum-total">
                          <p className="text-xs font-semibold text-slate-500 mb-2">{ts('svc.total')}</p>
                          <p className="text-2xl font-bold text-emerald-600">{serviceSummary.net.toLocaleString(undefined, { minimumFractionDigits: 2 })}</p>
                          <p className="text-[11px] text-slate-400 mt-1">{serviceSummary.currency}{serviceSummary.discount > 0 || serviceSummary.tax > 0 ? ts('svc.net') : ''}</p>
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
          <table className="w-full text-start text-sm max-2xl:[&_:is(td,th)]:px-2.5">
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
                    <td className="whitespace-nowrap px-4 py-4 font-medium text-slate-600">{item.date}</td>
                    <td className="px-4 py-4 text-slate-500 font-medium">{item.invoiceRef}</td>
                    <td className="px-4 py-4 font-bold text-slate-800">{item.fabricName}</td>
                    <td className="px-4 py-4 text-slate-600 font-mono">{item.fabricCode}</td>
                    <td className="px-4 py-4 text-center font-bold text-violet-700">{item.rollsCount.toLocaleString()}</td>
                    <td className="px-4 py-4 text-start font-semibold text-slate-700">{item.quantity.toLocaleString()}</td>
                    <td className="px-4 py-4 text-center text-slate-600">{item.unit}</td>
                    {!hideFinancialColumns && <td className="px-4 py-4 text-start font-semibold text-slate-700">{item.unitPrice.toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>}
                    {!hideFinancialColumns && <td className="px-4 py-4 text-start font-semibold text-blue-600">{item.total.toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>}
                    {!hideFinancialColumns && <td className="px-4 py-4 text-start font-semibold text-emerald-600">{item.payments.toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>}
                    {!hideFinancialColumns && <td className="px-4 py-4 text-start font-semibold text-rose-600">{item.remaining.toLocaleString(undefined, { minimumFractionDigits: 2 })}</td>}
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
              <button type="button" data-testid="stmt-view-current" onClick={() => setStatementViewMode('current')} className={`px-3 py-1.5 ${statementViewMode === 'current' ? 'bg-indigo-600 text-white' : 'bg-white text-slate-600'}`}>{ts('svc.viewCurrent')}</button>
              <button type="button" data-testid="stmt-view-detail" onClick={() => setStatementViewMode('detail')} className={`px-3 py-1.5 ${statementViewMode === 'detail' ? 'bg-indigo-600 text-white' : 'bg-white text-slate-600'}`}>{ts('svc.viewDetail')}</button>
            </div>
          </div>
          {statementViewMode === 'detail' && (
            <div className="bg-white" data-testid="stmt-detail-panel">
              <div className="px-4 py-3 bg-slate-50 border-b border-slate-200">
                <h4 className="text-sm font-bold text-slate-800">{ts('svc.detailTitle')}</h4>
                <p className="text-[11px] text-slate-500 mt-1">{ts('svc.detailHint')}</p>
              </div>
              {!detailGroups.length ? (
                <div className="p-6 text-center text-slate-500 text-sm">{ts('svc.none')}</div>
              ) : (
                <div className="overflow-x-auto"><table className="w-full text-start text-xs">
                  <thead className="bg-slate-100 text-slate-700"><tr>
                    {(['fabric', 'design', 'color', 'realRolls', 'realMeters', 'service', 'charged'] as const).map((key) => <th key={key} className="px-3 py-2 text-start">{ts(`svc.${key}`)}</th>)}
                    {!hideFinancialColumns && <th className="px-3 py-2 text-start">{ts('svc.sum')}</th>}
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
                        {!hideFinancialColumns && <td className="px-3 py-2 font-mono">{sv.total.toLocaleString(undefined, { minimumFractionDigits: 2 })} {sv.currency}</td>}
                      </tr>
                    )))}
                  </tbody>
                </table></div>
              )}
            </div>
          )}
          {statementViewMode === 'current' && (
            <>
              <MovementCards
                kind="supplier"
                rows={accountStatementDisplayRows}
                currency={stmtCur}
                hidden={hideFinancialColumns}
                emptyLabel={t('statementTable.noMovements')}
                canOpen={(row) => canOpenStatementSource(row, hideFinancialColumns)}
                onOpen={setOpenSource}
                extra={(row, index) => {
                  const invoice = serviceInvoiceOf(row);
                  return (
                    <>
                      {serviceActions(row)}
                      {invoice && expandedEntryNos.has(row.documentNo) && <ServiceInvoiceDetails invoice={invoice} hidden={hideFinancialColumns} />}
                      {priceEditButton(row, index)}
                    </>
                  );
                }}
              />
              <div className="hidden overflow-x-auto md:block">
                <table className="w-full text-start text-sm">
                  <thead className="bg-slate-700 text-slate-100 font-medium">
                    <tr className="[&>th]:px-4 [&>th]:py-3 [&>th]:text-start">
                      <th>{t('statementTable.colDate')}</th>
                      <th>{t('statementTable.colType')}</th>
                      <th>{t('statementTable.colNumber')}</th>
                      <th>{t('statementTable.colStatement')}</th>
                      {hideFinancialColumns ? <th>{t('itemsTable.colQuantity')}</th> : (
                        <>
                          <th>{t('statementTable.colAmountCurrency')}</th>
                          <th>{ts('move.debit', { currency: stmtCur })}</th>
                          <th>{ts('move.credit', { currency: stmtCur })}</th>
                          <th>{ts('move.balance', { currency: stmtCur })}</th>
                          {canEditPrices && <th>{ts('move.prices')}</th>}
                        </>
                      )}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {!accountStatementDisplayRows.length && (
                      <tr><td colSpan={9} className="bg-white px-4 py-8 text-center text-slate-500">{t('statementTable.noMovements')}</td></tr>
                    )}
                    {accountStatementDisplayRows.map((row, idx) => {
                      const tintClass = statementRowTintClass(row.type);
                      const invoice = serviceInvoiceOf(row);
                      const label = splitTypeLabel(row.typeLabel, hideFinancialColumns).type;
                      const detail = movementDetail(row, hideFinancialColumns) || label;
                      return (
                        <React.Fragment key={`stmt-row-${idx}-${row.documentNo}-${row.date}`}>
                          <tr className={`[&>td]:px-4 [&>td]:py-3 ${tintClass ? `${tintClass} hover:brightness-95` : 'bg-white hover:bg-slate-50'}`}>
                            <td className="whitespace-nowrap">{row.date}</td>
                            <td>{label}</td>
                            <td className="font-mono text-xs">
                              {canOpenStatementSource(row, hideFinancialColumns) ? (
                                <button type="button" onClick={() => setOpenSource(row)} className="text-indigo-700 hover:underline" title={t('statementTable.openDocumentTitle')}>{row.documentNo}</button>
                              ) : row.documentNo}
                              {serviceActions(row)}
                            </td>
                            <td className="max-w-md whitespace-normal text-xs" title={detail}>{detail}</td>
                            {hideFinancialColumns ? <td><MovementQuantity row={row} /></td> : (
                              <>
                                <td className="tabular-nums"><MovementAmount row={row} currency={stmtCur} /></td>
                                <td className="tabular-nums text-blue-800">{row.debit > 0 ? formatMoney2(row.debit) : '—'}</td>
                                <td className="tabular-nums text-emerald-800">{row.credit > 0 ? formatMoney2(row.credit) : '—'}</td>
                                <td className="font-semibold tabular-nums"><BalanceWithSide kind="supplier" value={row.balance} /></td>
                                {canEditPrices && <td>{priceEditButton(row, idx)}</td>}
                              </>
                            )}
                          </tr>
                          {invoice && expandedEntryNos.has(row.documentNo) && (
                            <tr className="bg-indigo-50/40"><td colSpan={9} className="px-4 py-3"><ServiceInvoiceDetails invoice={invoice} hidden={hideFinancialColumns} /></td></tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </>
          )}

          {accountStatement && !hideFinancialColumns && (
            <div className="flex flex-wrap gap-x-5 gap-y-1 border-t border-slate-200 bg-white px-4 py-3 text-sm text-slate-600" data-testid="statement-totals">
              <span>{ts('move.opening')}: <BalanceWithSide kind="supplier" value={accountStatement.openingBalance} /></span>
              <span>{ts('move.debit', { currency: stmtCur })}: <bdi dir="ltr">{formatMoney2(accountStatement.totals.debit)}</bdi></span>
              <span>{ts('move.credit', { currency: stmtCur })}: <bdi dir="ltr">{formatMoney2(accountStatement.totals.credit)}</bdi></span>
              <span className="font-bold text-slate-900">{ts('move.closing')}: <BalanceWithSide kind="supplier" value={accountStatement.totals.closingBalance} /> {stmtCur}</span>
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
          hideAmounts={hideFinancialColumns}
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
  const { t: ts } = useTranslation('statements');
  const [me, setMe] = React.useState<AuthUser | null | undefined>(undefined);
  React.useEffect(() => { void fetchMe().then(setMe).catch(() => setMe(null)); }, []);
  if (me === undefined) return null;
  if (!canSeeFinanceUser(me, 'suppliers')) {
    return <div className="mx-auto max-w-xl rounded-xl border border-amber-200 bg-amber-50 p-6 text-center font-bold text-amber-900">{ts('denied')}</div>;
  }
  return <SupplierStatementInner />;
};
