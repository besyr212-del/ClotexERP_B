import { SmartPartySearch } from '../components/SmartPartySearch';
import { useLiveRefresh } from '../lib/liveSync';
import { displayImportedColorCode, displayImportedColorName, displayItemCode } from '../lib/importDisplay';
import { fmtDate } from '../lib/dateFormat';
import { fmtDateTime } from '../lib/dateFormat';
import { EntryTotals } from '../components/inventory/EntryTotals';
import { DateInput } from '../components/common/DateInput';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useDefaultCurrency } from '../hooks/useDefaultCurrency';
import { todayYmd } from '../lib/businessDate';
import {
  normalizeReturnCurrency,
  resolveBranchDefaultReturnCurrency,
  resolveDraftReturnCurrency,
  resolveLinkedReturnCurrency,
  resolveRateForCurrency,
} from '../lib/returnInvoiceCurrency';
import { useTranslation } from 'react-i18next';
import { fetchMe, type AuthUser } from '../lib/api/authApi';
import { canPriceUser } from '../lib/priceAccess';
import { Search, Filter, Plus, ArrowLeftRight, Loader2, Eye, Pencil, Ban, Trash2, Printer, Share2 } from 'lucide-react';
import {
  listReturns,
  createReturn,
  updateReturn,
  confirmReturn,
  cancelReturn,
  deleteReturn,
  getReturn,
  listEligibleSalesInvoices,
  listEligiblePurchaseInvoices,
  getSourceInvoiceForReturn,
  type ReturnInvoice,
  type ReturnInvoiceDetail,
  type ReturnType,
  type ReturnStatus,
  type SettlementType,
  type SourceInvoiceLineForReturn,
  type ReturnLineInput,
  type CreateReturnPayload,
} from '../lib/api/returnsApi';
import { listCustomers, type ApiCustomer } from '../lib/api/customersApi';
import { listSuppliers, type ApiSupplier } from '../lib/api/suppliersApi';
import { ApiRequestError } from '../lib/api/client';
import { arDocumentStatus } from '../lib/i18n/arTerminology';
import { useToast } from '../components/NonBlockingToast';
import { listExchangeRates, type ExchangeRateDto, type SupportedCurrencyCode } from '../lib/api/exchangeRatesApi';
import { SUPPORTED_CURRENCIES, getCurrencyName, normalizeExchangeRate } from '../lib/currency';
import type { Invoice } from '../types';
import { renderInvoiceStatementA4Html } from '../lib/printing/renderInvoiceStatementA4';
import { A4PreviewModal } from '../components/printing/A4PreviewModal';
import { TelegramSendButton } from '../components/telegram/TelegramSendButton';
import { sendTelegramDocument } from '../lib/api/telegramApi';
import i18n from '../i18n/config';

function labelReturnType(type: string) {
  if (type === 'SALES_RETURN') return i18n.t('returns:labels.salesReturn');
  if (type === 'PURCHASE_RETURN') return i18n.t('returns:labels.purchaseReturn');
  return type;
}

function labelSettlement(s: string) {
  if (s === 'CREDIT_BALANCE') return i18n.t('returns:labels.settlementCreditBalance');
  if (s === 'NO_FINANCIAL_EFFECT') return i18n.t('returns:labels.settlementNoEffect');
  if (s === 'CASH_REFUND') return i18n.t('returns:labels.settlementCashRefund');
  if (s === 'MIXED') return i18n.t('returns:labels.settlementMixed');
  return s;
}

function maxQtyInUnit(line: SourceInvoiceLineForReturn): number {
  const u = line.unit === 'yard' ? 'yard' : 'meter';
  if (u === 'yard') return Math.round((line.available_meters / 0.9144) * 1000) / 1000;
  return Math.round(line.available_meters * 1000) / 1000;
}

function originalInvoiceLabel(r: ReturnInvoice): string {
  return (
    r.original_sales_invoice_no ||
    r.original_purchase_invoice_no ||
    r.original_invoice_no ||
    '—'
  );
}

function returnDocumentTitle(returnType: ReturnType): string {
  return returnType === 'SALES_RETURN'
    ? i18n.t('returns:labels.salesReturnInvoiceTitle')
    : i18n.t('returns:labels.purchaseReturnInvoiceTitle');
}

function mapReturnToPrintableInvoice(detail: ReturnInvoiceDetail): Invoice {
  const status: Invoice['documentStatus'] = detail.status === 'DRAFT'
    ? 'DRAFT'
    : detail.status === 'CANCELLED'
      ? 'VOIDED'
      : 'CONFIRMED';
  const total = Number(detail.total_amount) || 0;
  const subtotal = Number(detail.subtotal) || detail.lines.reduce((sum, line) => sum + (Number(line.line_total) || 0), 0);

  return {
    id: detail.id,
    date: detail.return_date,
    type: detail.return_type === 'SALES_RETURN' ? 'sale' : 'purchase',
    partyId: detail.customer_id || detail.supplier_id || '',
    partyDisplayName: detail.customer_name || detail.supplier_name || undefined,
    invoiceNumber: detail.return_no,
    currency: detail.currency_code || 'USD',
    exchangeRateToUsd: Number(detail.exchange_rate_to_usd) || 1,
    warehouse: '—',
    notes: detail.notes || detail.reason || undefined,
    subtotal,
    discountTotal: Number(detail.discount_total) || 0,
    taxTotal: Number(detail.tax_total) || 0,
    totalAmount: total,
    paidAmount: 0,
    remainingAmount: total,
    items: detail.lines.map((line) => ({
      fabricId: line.fabric_item_id || line.id,
      quantity: Number(line.quantity) || 0,
      unitType: line.unit === 'yard' ? 'yard' : line.unit === 'kg' ? 'kg' : 'meter',
      unitPrice: Number(line.unit_price) || 0,
      total: Number(line.line_total) || 0,
      fabricName: line.item_name || line.description,
      materialName: line.item_name || line.description,
      designCode: displayItemCode(line.item_internal_code, line.item_supplier_code) || undefined,
      colorName: displayImportedColorName(line.color_name) || undefined,
      colorCode: displayImportedColorCode(line.color_code) || undefined,
      barcode: line.roll_barcode || undefined,
      lotNumber: line.roll_lot_no || undefined,
      widthCm: Number(line.roll_width_cm) > 0 ? Number(line.roll_width_cm) : undefined,
      gsm: Number(line.roll_gsm) > 0 ? Number(line.roll_gsm) : undefined,
      weightKg: Number(line.roll_weight_kg) > 0 ? Number(line.roll_weight_kg) : undefined,
      rollNumber: line.roll_barcode || line.fabric_roll_id || undefined,
      note: line.return_reason || line.notes || undefined,
    })),
    status: 'unpaid',
    documentStatus: status,
    paymentStatus: 'unpaid',
  };
}

export const ReturnInvoices = () => {
  const { t } = useTranslation('returns');
  const { showToast } = useToast();
  const [me, setMe] = useState<AuthUser | null>(null);
  useEffect(() => { void fetchMe().then(setMe).catch(() => setMe(null)); }, []);
  // مبالغ المرتجعات مالية: لا تظهر لمن لا يملك التسعير/الاعتماد (محاسب أو مدير).
  const showMoney = canPriceUser(me, 'sales.returns');
  const [rows, setRows] = useState<ReturnInvoice[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [listSearch, setListSearch] = useState(() => new URLSearchParams(window.location.search).get('search') ?? '');
  const [listType, setListType] = useState<'' | ReturnType>('');
  const [listStatus, setListStatus] = useState<'' | ReturnStatus>('');
  const [listDateFrom, setListDateFrom] = useState('');
  const [listDateTo, setListDateTo] = useState('');
  const [listPage, setListPage] = useState(1);

  const [detailOpen, setDetailOpen] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detail, setDetail] = useState<ReturnInvoiceDetail | null>(null);
  const [returnPreviewOpen, setReturnPreviewOpen] = useState(false);
  const [telegramBusy, setTelegramBusy] = useState(false);

  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelId, setCancelId] = useState<string | null>(null);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelSaving, setCancelSaving] = useState(false);

  const [modalOpen, setModalOpen] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [customers, setCustomers] = useState<ApiCustomer[]>([]);
  const [suppliers, setSuppliers] = useState<ApiSupplier[]>([]);
  const [exchangeRates, setExchangeRates] = useState<ExchangeRateDto[]>([]);

  const [formReturnType, setFormReturnType] = useState<ReturnType>('SALES_RETURN');
  const [linkMode, setLinkMode] = useState<'linked' | 'unlinked'>('linked');
  const [externalInvoiceNo, setExternalInvoiceNo] = useState('');
  const [formCustomerId, setFormCustomerId] = useState('');
  const [formSupplierId, setFormSupplierId] = useState('');
  const [originalSalesInvoiceId, setOriginalSalesInvoiceId] = useState('');
  const [originalPurchaseInvoiceId, setOriginalPurchaseInvoiceId] = useState('');
  const [eligibleSalesOpts, setEligibleSalesOpts] = useState<{ id: string; invoice_no: string; invoice_date: string }[]>(
    [],
  );
  const [eligiblePurchaseOpts, setEligiblePurchaseOpts] = useState<{ id: string; invoice_no: string; invoice_date: string }[]>(
    [],
  );
  const [sourceLines, setSourceLines] = useState<SourceInvoiceLineForReturn[]>([]);
  const [sourceHeader, setSourceHeader] = useState<{ subtotal: number; discountTotal: number; taxTotal: number } | null>(null);
  const [quickBarcode, setQuickBarcode] = useState('');
  const [lineReturns, setLineReturns] = useState<Record<string, { qty: string; returnReason: string; rollId: string }>>(
    {},
  );

  const { defaultCurrency: branchDefaultRaw, loaded: branchCurrencyLoaded } = useDefaultCurrency();
  const branchDefaultCurrency = normalizeReturnCurrency(branchDefaultRaw, 'USD');
  const [formCurrencyCode, setFormCurrencyCode] = useState<SupportedCurrencyCode>(branchDefaultCurrency);
  const [formExchangeRateToUsd, setFormExchangeRateToUsd] = useState('1');
  const currencyLockedRef = useRef(false);
  const rateLockedRef = useRef(false);
  const [formDiscount, setFormDiscount] = useState('0');
  const [formTax, setFormTax] = useState('0');
  const [isDiscountDirty, setIsDiscountDirty] = useState(false);
  const [isTaxDirty, setIsTaxDirty] = useState(false);
  const [formReason, setFormReason] = useState('');
  const [formSettlement, setFormSettlement] = useState<SettlementType>('CREDIT_BALANCE');
  const [formNotes, setFormNotes] = useState('');
  const [formReturnDate, setFormReturnDate] = useState(() => todayYmd());

  const [unlinkedLines, setUnlinkedLines] = useState<
    { id: string; description: string; qty: string; unitPrice: string; unit: 'meter' | 'yard'; rollId: string }[]
  >([{ id: crypto.randomUUID(), description: '', qty: '1', unitPrice: '0', unit: 'meter', rollId: '' }]);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listReturns({
        search: listSearch.trim() || undefined,
        type: listType || undefined,
        status: listStatus || undefined,
        dateFrom: listDateFrom || undefined,
        dateTo: listDateTo || undefined,
        page: listPage,
        pageSize: 20,
      });
      setRows(res.data);
      setTotal(res.total);
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.message : t('errors.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, [listSearch, listType, listStatus, listDateFrom, listDateTo, listPage]);
  useLiveRefresh(['sales', 'purchases', 'inventory', 'accounts'], () => void load());

  useEffect(() => {
    void load();
  }, [load]);

  const resetCreateForm = (opts?: { keepEditId?: string | null }) => {
    const branchResolved = resolveBranchDefaultReturnCurrency(branchDefaultCurrency, exchangeRates);
    currencyLockedRef.current = false;
    rateLockedRef.current = false;
    setEditId(opts?.keepEditId ?? null);
    setFormReturnType('SALES_RETURN');
    setLinkMode('linked');
    setExternalInvoiceNo('');
    setFormCustomerId('');
    setFormSupplierId('');
    setOriginalSalesInvoiceId('');
    setOriginalPurchaseInvoiceId('');
    setSourceLines([]);
    setLineReturns({});
    setFormCurrencyCode(branchResolved.currencyCode);
    setFormExchangeRateToUsd(branchResolved.exchangeRateToUsd);
    setFormDiscount('0');
    setFormTax('0');
    setIsDiscountDirty(false);
    setIsTaxDirty(false);
    setFormReason('');
    setFormSettlement('CREDIT_BALANCE');
    setFormNotes('');
    setFormReturnDate(todayYmd());
    setUnlinkedLines([{ id: crypto.randomUUID(), description: '', qty: '1', unitPrice: '0', unit: 'meter', rollId: '' }]);
  };

  useEffect(() => {
    if (!branchCurrencyLoaded || editId || currencyLockedRef.current) return;
    if (linkMode === 'linked' && sourceLines.length > 0) return;
    const branchResolved = resolveBranchDefaultReturnCurrency(branchDefaultCurrency, exchangeRates);
    setFormCurrencyCode(branchResolved.currencyCode);
    if (!rateLockedRef.current) {
      setFormExchangeRateToUsd(branchResolved.exchangeRateToUsd);
    }
  }, [branchCurrencyLoaded, branchDefaultCurrency, editId, linkMode, sourceLines.length, exchangeRates]);

  useEffect(() => {
    if (!modalOpen) return;
    void (async () => {
      try {
        const [c, s, r] = await Promise.allSettled([
          listCustomers({ pageSize: 500 }),
          listSuppliers({ pageSize: 500 }),
          listExchangeRates(),
        ]);
        if (c.status === 'fulfilled') setCustomers(c.value.data);
        if (s.status === 'fulfilled') setSuppliers(s.value.data);
        if (r.status === 'fulfilled') setExchangeRates(r.value.data);
      } catch {
        /* ignore */
      }
    })();
  }, [modalOpen]);

  useEffect(() => {
    if (!modalOpen) return;
    if (linkMode === 'linked' && sourceLines.length > 0) return;
    if (rateLockedRef.current) return;
    if (formCurrencyCode === 'USD') {
      setFormExchangeRateToUsd('1');
      return;
    }
    const nextRate = resolveRateForCurrency(formCurrencyCode, exchangeRates, '');
    if (nextRate) setFormExchangeRateToUsd(nextRate);
  }, [modalOpen, formCurrencyCode, exchangeRates, linkMode, sourceLines.length]);

  const loadEligibleInvoices = useCallback(async () => {
    if (formReturnType === 'SALES_RETURN' && formCustomerId) {
      const res = await listEligibleSalesInvoices({ customerId: formCustomerId, pageSize: 100 });
      setEligibleSalesOpts(res.data.map((x) => ({ id: x.id, invoice_no: x.invoice_no, invoice_date: x.invoice_date })));
    } else if (formReturnType === 'PURCHASE_RETURN' && formSupplierId) {
      const res = await listEligiblePurchaseInvoices({ supplierId: formSupplierId, pageSize: 100 });
      setEligiblePurchaseOpts(
        res.data.map((x) => ({ id: x.id, invoice_no: x.invoice_no, invoice_date: x.invoice_date })),
      );
    }
  }, [formReturnType, formCustomerId, formSupplierId]);

  useEffect(() => {
    if (!modalOpen || linkMode !== 'linked') return;
    void loadEligibleInvoices().catch(() => {});
  }, [modalOpen, linkMode, loadEligibleInvoices]);

  const loadSourceInvoice = async (type: 'sales' | 'purchase', invId: string) => {
    const ex = editId;
    const res = await getSourceInvoiceForReturn(type, invId, ex);
    setSourceLines(res.data.lines);
    const init: Record<string, { qty: string; returnReason: string; rollId: string }> = {};
    for (const ln of res.data.lines) {
      init[ln.id] = {
        qty: '',
        returnReason: '',
        rollId: ln.fabric_roll_id ?? '',
      };
    }
    setLineReturns(init);
    const h = res.data.header as {
      currency_code?: string;
      exchange_rate_to_usd?: number | string;
      subtotal?: number | string;
      discount_total?: number | string;
      tax_total?: number | string;
    };
    setSourceHeader({
      subtotal: Number(h.subtotal ?? 0) || 0,
      discountTotal: Number(h.discount_total ?? 0) || 0,
      taxTotal: Number(h.tax_total ?? 0) || 0,
    });
    const linked = resolveLinkedReturnCurrency(h, branchDefaultCurrency, exchangeRates);
    currencyLockedRef.current = true;
    rateLockedRef.current = true;
    setFormCurrencyCode(linked.currencyCode);
    setFormExchangeRateToUsd(linked.exchangeRateToUsd);
  };

  useEffect(() => {
    if (!modalOpen || linkMode !== 'linked') return;
    if (prefilledRef.current && (originalSalesInvoiceId || originalPurchaseInvoiceId)) {
      prefilledRef.current = false;
      return;
    }
    if (formReturnType === 'SALES_RETURN' && originalSalesInvoiceId) {
      void loadSourceInvoice('sales', originalSalesInvoiceId).catch(() => {
        showToast({ type: 'error', message: t('errors.loadSalesInvoiceFailed') });
      });
    } else if (formReturnType === 'PURCHASE_RETURN' && originalPurchaseInvoiceId) {
      void loadSourceInvoice('purchase', originalPurchaseInvoiceId).catch(() => {
        showToast({ type: 'error', message: t('errors.loadPurchaseInvoiceFailed') });
      });
    } else {
      setSourceLines([]);
      setLineReturns({});
    }
  }, [modalOpen, linkMode, formReturnType, originalSalesInvoiceId, originalPurchaseInvoiceId, editId]);

  const buildPayload = (): CreateReturnPayload => {
    const rate = formCurrencyCode === 'USD' ? 1 : normalizeExchangeRate(formExchangeRateToUsd);
    const discountTotal = Number(formDiscount) || 0;
    const taxTotal = Number(formTax) || 0;

    let lines: ReturnLineInput[] = [];

    if (linkMode === 'linked') {
      if (formReturnType === 'SALES_RETURN') {
        lines = sourceLines
          .map((ln) => {
            const st = lineReturns[ln.id];
            const qty = Number(st?.qty ?? 0);
            if (qty <= 0) return null;
            const maxU = maxQtyInUnit(ln);
            if (qty > maxU + 1e-6) {
              throw new Error(t('errors.lineQtyExceedsAvailable', { lineNo: ln.line_no }));
            }
            const u = ln.unit === 'yard' ? 'yard' : 'meter';
            const up = Number(ln.unit_price) || 0;
            return {
              description: ln.description || t('labels.defaultLineDescription'),
              quantity: qty,
              unitPrice: up,
              unit: u,
              fabricRollId: st?.rollId?.trim() || ln.fabric_roll_id || null,
              fabricItemId: ln.fabric_item_id,
              originalSalesInvoiceLineId: ln.id,
              returnReason: st?.returnReason?.trim() || null,
            } satisfies ReturnLineInput;
          })
          .filter(Boolean) as ReturnLineInput[];
      } else {
        lines = sourceLines
          .map((ln) => {
            const st = lineReturns[ln.id];
            const qty = Number(st?.qty ?? 0);
            if (qty <= 0) return null;
            const maxU = maxQtyInUnit(ln);
            if (qty > maxU + 1e-6) {
              throw new Error(t('errors.lineQtyExceedsAvailable', { lineNo: ln.line_no }));
            }
            const u = ln.unit === 'yard' ? 'yard' : 'meter';
            const up = Number(ln.unit_price) || 0;
            return {
              description: ln.description || t('labels.defaultLineDescription'),
              quantity: qty,
              unitPrice: up,
              unit: u,
              fabricRollId: st?.rollId?.trim() || ln.fabric_roll_id || null,
              fabricItemId: ln.fabric_item_id,
              originalPurchaseInvoiceLineId: ln.id,
              returnReason: st?.returnReason?.trim() || null,
            } satisfies ReturnLineInput;
          })
          .filter(Boolean) as ReturnLineInput[];
      }
      if (!lines.length) throw new Error(t('errors.atLeastOneLineQty'));
    } else {
      lines = unlinkedLines
        .filter((l) => l.description.trim())
        .map((l) => ({
          description: l.description.trim(),
          quantity: Number(l.qty) || 0,
          unitPrice: Number(l.unitPrice) || 0,
          unit: l.unit,
          fabricRollId: l.rollId.trim() || null,
        }));
      if (!lines.length) throw new Error(t('errors.atLeastOneLineDescription'));
    }

    return {
      returnType: formReturnType,
      customerId: formReturnType === 'SALES_RETURN' ? formCustomerId || null : null,
      supplierId: formReturnType === 'PURCHASE_RETURN' ? formSupplierId || null : null,
      originalSalesInvoiceId: linkMode === 'linked' && formReturnType === 'SALES_RETURN' ? originalSalesInvoiceId : null,
      originalPurchaseInvoiceId:
        linkMode === 'linked' && formReturnType === 'PURCHASE_RETURN' ? originalPurchaseInvoiceId : null,
      originalInvoiceNo: linkMode === 'unlinked' ? externalInvoiceNo.trim() || null : null,
      currencyCode: formCurrencyCode,
      exchangeRateToUsd: rate,
      // مرتجع غير مرتبط بفاتورة: يبقى بعملته بلا معادل دولار؛ المرتبط يرث قاعدة فاتورته من الخادم.
      convertToUsd: linkMode === 'linked' ? undefined : formCurrencyCode === 'USD',
      discountTotal: (() => {
        if (linkMode === 'linked' && !isDiscountDirty && sourceHeader && sourceHeader.subtotal > 0 && sourceHeader.discountTotal > 0) {
          const sub = lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0);
          return Math.round(sourceHeader.discountTotal * Math.min(1, sub / sourceHeader.subtotal) * 100) / 100;
        }
        return linkMode === 'linked' && !isDiscountDirty && !(discountTotal > 0) ? undefined : discountTotal;
      })(),
      taxTotal: (() => {
        if (linkMode === 'linked' && !isTaxDirty && sourceHeader && sourceHeader.subtotal > 0 && sourceHeader.taxTotal > 0) {
          const sub = lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0);
          return Math.round(sourceHeader.taxTotal * Math.min(1, sub / sourceHeader.subtotal) * 100) / 100;
        }
        return linkMode === 'linked' && !isTaxDirty && !(taxTotal > 0) ? undefined : taxTotal;
      })(),
      notes: formNotes.trim() || null,
      returnDate: formReturnDate || undefined,
      reason: formReason.trim() || null,
      settlementType: formSettlement,
      lines,
    };
  };

  let draftSubtotal = 0;
  let previewDiscount = Number(formDiscount) || 0;
  let previewTax = Number(formTax) || 0;
  let draftTotal: number | null = null;
  let isAutoProratedDiscount = false;
  let isAutoProratedTax = false;
  try {
    const p = buildPayload();
    draftSubtotal = p.lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0);
    if (linkMode === 'linked' && sourceHeader && sourceHeader.subtotal > 0) {
      const ratio = Math.min(1, draftSubtotal / sourceHeader.subtotal);
      if (!(Number(formDiscount) > 0) && sourceHeader.discountTotal > 0) {
        previewDiscount = Math.round(sourceHeader.discountTotal * ratio * 100) / 100;
        isAutoProratedDiscount = true;
      }
      if (!(Number(formTax) > 0) && sourceHeader.taxTotal > 0) {
        previewTax = Math.round(sourceHeader.taxTotal * ratio * 100) / 100;
        isAutoProratedTax = true;
      }
    }
    draftTotal = Math.round((draftSubtotal - previewDiscount + previewTax) * 100) / 100;
  } catch {
    draftTotal = null;
  }

  const openCreate = () => {
    resetCreateForm();
    setModalOpen(true);
  };

  // مسودة جديدة معبّأة من مرتجع مؤكد أُلغي للتعديل: لا نعيد تحميل بنود المصدر فنفقد الكميات المعبّأة
  const prefilledRef = useRef(false);
  const openEdit = async (id: string, asCopy = false) => {
    resetCreateForm({ keepEditId: asCopy ? null : id });
    prefilledRef.current = true;
    setModalOpen(true);
    try {
      const res = await getReturn(id);
      const r = res.data;
      setFormReturnType(r.return_type);
      setFormCustomerId(r.customer_id ?? '');
      setFormSupplierId(r.supplier_id ?? '');
      setOriginalSalesInvoiceId(r.original_sales_invoice_id ?? '');
      setOriginalPurchaseInvoiceId(r.original_purchase_invoice_id ?? '');
      setLinkMode(r.original_sales_invoice_id || r.original_purchase_invoice_id ? 'linked' : 'unlinked');
      setExternalInvoiceNo(r.original_sales_invoice_id || r.original_purchase_invoice_id ? '' : r.original_invoice_no ?? '');
      const draftCurrency = resolveDraftReturnCurrency(r, branchDefaultCurrency, exchangeRates);
      currencyLockedRef.current = true;
      rateLockedRef.current = true;
      setFormCurrencyCode(draftCurrency.currencyCode);
      setFormExchangeRateToUsd(draftCurrency.exchangeRateToUsd);
      setFormDiscount(String(r.discount_total ?? 0));
      setFormTax(String(r.tax_total ?? 0));
      setFormReason(r.reason ?? '');
      setFormSettlement((r.settlement_type as SettlementType) || 'CREDIT_BALANCE');
      setFormNotes(r.notes ?? '');
      if (r.return_date) setFormReturnDate(String(r.return_date).slice(0, 10));
      if (r.original_sales_invoice_id || r.original_purchase_invoice_id) {
        const type = r.return_type === 'SALES_RETURN' ? 'sales' : 'purchase';
        const invId = r.original_sales_invoice_id || r.original_purchase_invoice_id || '';
        const src = await getSourceInvoiceForReturn(type, invId, id);
        setSourceLines(src.data.lines);
        const init: Record<string, { qty: string; returnReason: string; rollId: string }> = {};
        for (const ln of src.data.lines) {
          const existing = r.lines.find(
            (x) =>
              (x.original_sales_invoice_line_id && x.original_sales_invoice_line_id === ln.id) ||
              (x.original_purchase_invoice_line_id && x.original_purchase_invoice_line_id === ln.id),
          );
          init[ln.id] = {
            qty: existing ? String(existing.quantity) : '',
            returnReason: existing?.return_reason ?? '',
            rollId: existing?.fabric_roll_id ?? ln.fabric_roll_id ?? '',
          };
        }
        setLineReturns(init);
      } else {
        setUnlinkedLines(
          r.lines.map((ln) => ({
            id: ln.id,
            description: ln.description,
            qty: String(ln.quantity),
            unitPrice: String(ln.unit_price),
            unit: ln.unit === 'yard' ? 'yard' : 'meter',
            rollId: ln.fabric_roll_id ?? '',
          })),
        );
      }
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('errors.loadDraftFailed') });
      setModalOpen(false);
    }
  };

  const submitSave = async (alsoConfirm: boolean) => {
    setSaving(true);
    setError(null);
    try {
      const rate = formCurrencyCode === 'USD' ? 1 : normalizeExchangeRate(formExchangeRateToUsd);
      if (false && formCurrencyCode !== 'USD' && rate <= 0) {
        showToast({ type: 'error', message: t('errors.invalidExchangeRate') });
        setSaving(false);
        return;
      }
      const payload = buildPayload();
      if (editId) {
        await updateReturn(editId, payload);
        if (alsoConfirm) {
          await confirmReturn(editId);
          showToast({ type: 'success', message: t('toast.updatedAndConfirmed') });
        } else {
          showToast({ type: 'success', message: t('toast.draftUpdated') });
        }
      } else {
        const cr = await createReturn(payload);
        if (alsoConfirm && cr.data?.id) {
          try {
            await confirmReturn(cr.data.id);
          } catch (confirmErr) {
            await deleteReturn(cr.data.id).catch(() => undefined);
            throw confirmErr;
          }
          showToast({ type: 'success', message: t('toast.savedAndConfirmed') });
        } else {
          showToast({ type: 'success', message: t('toast.draftSaved') });
        }
      }
      setModalOpen(false);
      resetCreateForm();
      await load();
    } catch (e) {
      const msg = e instanceof Error ? e.message : e instanceof ApiRequestError ? e.message : t('errors.saveFailed');
      setError(msg);
      showToast({ type: 'error', message: msg });
    } finally {
      setSaving(false);
    }
  };

  const onDeleteDraft = async (id: string) => {
    if (!window.confirm('هل تريد حذف مسودة المرتجع نهائياً؟')) return;
    try {
      await deleteReturn(id);
      showToast({ type: 'success', message: 'تم حذف مسودة المرتجع' });
      await load();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذر حذف المسودة' });
    }
  };

  const onConfirm = async (id: string) => {
    try {
      await confirmReturn(id);
      showToast({ type: 'success', message: t('toast.confirmedSuccess') });
      await load();
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.message : t('errors.confirmFailed'));
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('errors.confirmFailed') });
    }
  };

  const openDetail = async (id: string) => {
    setReturnPreviewOpen(false);
    setDetailOpen(true);
    setDetailLoading(true);
    setDetail(null);
    try {
      const res = await getReturn(id);
      setDetail(res.data);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('errors.loadFailedGeneric') });
      setDetailOpen(false);
    } finally {
      setDetailLoading(false);
    }
  };

  const buildReturnInvoiceHtml = () => {
    if (!detail) return '';
    const printable = mapReturnToPrintableInvoice(detail);
    const partyName = detail.customer_name || detail.supplier_name || t('labels.returnPartyFallback');
    const reference = originalInvoiceLabel(detail);
    const reason = detail.reason?.trim();
    return renderInvoiceStatementA4Html({
      invoice: printable,
      partyName,
      title: returnDocumentTitle(detail.return_type),
      subtitle: t('labels.printSubtitle', { reference, reasonSuffix: reason ? t('labels.printSubtitleReasonSuffix', { reason }) : '' }),
      invoiceTypeLabel: labelReturnType(detail.return_type),
      partyLabel: detail.return_type === 'SALES_RETURN' ? t('labels.customerName') : t('labels.supplierName'),
      isDraft: detail.status === 'DRAFT',
      draftLabel: t('labels.draftUnconfirmed'),
    });
  };

  const shareReturnWhatsApp = () => {
    if (!detail) return;
    const partyName = detail.customer_name || detail.supplier_name || '—';
    const text = [
      returnDocumentTitle(detail.return_type),
      i18n.t('whatsapp.returnNoLabel', { ns: 'terminology', no: detail.return_no }),
      i18n.t('whatsapp.dateLabel', { ns: 'terminology', date: detail.return_date }),
      i18n.t('whatsapp.partyLabel', { ns: 'terminology', party: partyName }),
      i18n.t('whatsapp.invoiceRefLabel', { ns: 'terminology', ref: originalInvoiceLabel(detail) }),
      i18n.t('whatsapp.totalLabel', { ns: 'terminology', amount: Number(detail.total_amount || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), currency: detail.currency_code || 'USD' }),
      detail.reason ? i18n.t('whatsapp.reasonLabel', { ns: 'terminology', reason: detail.reason }) : '',
    ].filter(Boolean).join('\n');
    window.open(`https://wa.me/?text=${encodeURIComponent(text)}`, '_blank', 'noopener,noreferrer');
  };

  const sendReturnTelegram = async () => {
    if (!detail) return;

    const isSalesReturn = detail.return_type === 'SALES_RETURN';
    const partyId = isSalesReturn ? detail.customer_id : detail.supplier_id;
    const partyName = detail.customer_name || detail.supplier_name || t('labels.returnPartyFallback');
    const title = returnDocumentTitle(detail.return_type);
    const total = Number(detail.total_amount || 0).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

    setTelegramBusy(true);
    try {
      await sendTelegramDocument({
        documentType: 'INVOICE',
        partyType: isSalesReturn ? 'customer' : 'supplier',
        partyId: partyId || null,
        targetType: isSalesReturn ? 'CUSTOMER' : 'SUPPLIER',
        targetId: partyId || null,
        message: [
          title,
          i18n.t('whatsapp.returnNoLabel', { ns: 'terminology', no: detail.return_no }),
          i18n.t('whatsapp.dateLabel', { ns: 'terminology', date: detail.return_date }),
          isSalesReturn
            ? i18n.t('whatsapp.customerLabel', { ns: 'terminology', party: partyName })
            : i18n.t('whatsapp.supplierLabel', { ns: 'terminology', party: partyName }),
          i18n.t('whatsapp.invoiceRefLabel', { ns: 'terminology', ref: originalInvoiceLabel(detail) }),
          i18n.t('whatsapp.totalLabel', { ns: 'terminology', amount: total, currency: detail.currency_code || 'USD' }),
          detail.reason ? i18n.t('whatsapp.reasonLabel', { ns: 'terminology', reason: detail.reason }) : '',
          i18n.t('whatsapp.returnPdfAttached', { ns: 'terminology' }),
        ].filter(Boolean).join('\n'),
        pdfHtml: buildReturnInvoiceHtml(),
        fileName: `${title}_${detail.return_no}`.replace(/[\\/:*?"<>|]+/g, '_') + '.pdf',
        caption: `${title} PDF`,
        eventType: 'RETURN_INVOICE',
      });
      showToast({ type: 'success', message: t('toast.telegramSent') });
    } catch (error) {
      showToast({
        type: 'error',
        message: error instanceof Error ? error.message : t('errors.sendTelegramFailed'),
      });
    } finally {
      setTelegramBusy(false);
    }
  };

  /** تعديل مرتجع مؤكد: يُلغى (فيُعكس المخزون والقيد) ثم تُفتح مسودة جديدة بنفس البيانات لتصحيحها وتأكيدها. */
  const reviseConfirmed = async (id: string) => {
    if (!window.confirm(t('revise.confirm'))) return;
    try {
      await cancelReturn(id, t('revise.reason'));
      showToast({ type: 'success', message: t('revise.cancelledForEdit') });
      await load();
      await openEdit(id, true);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('errors.cancelFailed') });
    }
  };

  const submitCancel = async () => {
    if (!cancelId) return;
    setCancelSaving(true);
    try {
      await cancelReturn(cancelId, cancelReason.trim() || null);
      showToast({ type: 'success', message: t('toast.cancelledSuccess') });
      setCancelOpen(false);
      setCancelId(null);
      setCancelReason('');
      await load();
      if (detail?.id === cancelId) setDetailOpen(false);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('errors.cancelFailed') });
    } finally {
      setCancelSaving(false);
    }
  };

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex justify-between items-end">
        <div>
          <h2 className="text-2xl font-bold text-slate-900">{t('page.title')}</h2>
          <p className="text-slate-500 mt-1">{t('page.subtitle')}</p>
        </div>
        <button
          type="button"
          onClick={() => openCreate()}
          className="bg-rose-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-rose-700 transition shadow-sm font-medium"
        >
          <Plus className="w-4 h-4" />
          <span>{t('page.newReturn')}</span>
        </button>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 text-rose-800 px-4 py-3 text-sm">{error}</div>
      )}

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex flex-wrap gap-3 items-end bg-slate-50">
          <div className="relative flex-1 min-w-[200px] max-w-md">
            <Search className="w-5 h-5 text-slate-400 absolute right-3 top-2.5" />
            <input
              type="text"
              placeholder={t('filters.searchPlaceholder')}
              value={listSearch}
              onChange={(e) => setListSearch(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && void load()}
              className="w-full pr-10 pl-4 py-2 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 shadow-sm"
            />
          </div>
          <select
            value={listType}
            onChange={(e) => {
              setListPage(1);
              setListType(e.target.value as '' | ReturnType);
            }}
            className="border border-slate-200 rounded-lg px-3 py-2 bg-white"
          >
            <option value="">{t('filters.allTypes')}</option>
            <option value="SALES_RETURN">{t('labels.salesReturn')}</option>
            <option value="PURCHASE_RETURN">{t('labels.purchaseReturn')}</option>
          </select>
          <select
            value={listStatus}
            onChange={(e) => {
              setListPage(1);
              setListStatus(e.target.value as '' | ReturnStatus);
            }}
            className="border border-slate-200 rounded-lg px-3 py-2 bg-white"
          >
            <option value="">{t('filters.allStatuses')}</option>
            <option value="DRAFT">{t('filters.statusDraft')}</option>
            <option value="CONFIRMED">{t('filters.statusConfirmed')}</option>
            <option value="CANCELLED">{t('filters.statusCancelled')}</option>
          </select>
          <DateInput
            value={listDateFrom}
            onChange={(e) => {
              setListPage(1);
              setListDateFrom(e.target.value);
            }}
            className="border border-slate-200 rounded-lg px-2 py-2 bg-white text-sm"
          />
          <DateInput
            value={listDateTo}
            onChange={(e) => {
              setListPage(1);
              setListDateTo(e.target.value);
            }}
            className="border border-slate-200 rounded-lg px-2 py-2 bg-white text-sm"
          />
          <button
            type="button"
            onClick={() => void load()}
            className="flex items-center gap-2 bg-indigo-600 text-white px-4 py-2 rounded-lg text-sm font-medium hover:bg-indigo-700"
          >
            <Filter className="w-4 h-4" />
            {t('filters.apply')}
          </button>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-right text-sm">
            <thead className="bg-slate-800 text-slate-100 font-medium">
              <tr>
                <th className="px-4 py-3">{t('table.colReturnNo')}</th>
                <th className="px-4 py-3">{t('table.colDate')}</th>
                <th className="px-4 py-3">{t('table.colType')}</th>
                <th className="px-4 py-3">{t('table.colOriginalInvoice')}</th>
                <th className="px-4 py-3">{t('table.colCustomerSupplier')}</th>
                {showMoney && <th className="px-4 py-3">{t('table.colTotal')}</th>}
                <th className="px-4 py-3">{t('table.colStatus')}</th>
                <th className="px-4 py-3">{t('table.colActions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={showMoney ? 8 : 7} className="px-6 py-12 text-center text-slate-500">
                    <Loader2 className="w-6 h-6 animate-spin inline mr-2" />
                    {t('table.loading')}
                  </td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td colSpan={showMoney ? 8 : 7} className="px-6 py-12 text-center text-slate-500">
                    {t('table.noReturns')}
                  </td>
                </tr>
              ) : (
                rows.map((invoice) => (
                  <tr key={invoice.id} className="hover:bg-slate-50 bg-white">
                    <td className="px-4 py-3 font-mono font-medium text-rose-600">{invoice.return_no}</td>
                    <td className="px-4 py-3 text-slate-600">{fmtDate(invoice.return_date)}</td>
                    <td className="px-4 py-3">{labelReturnType(invoice.return_type)}</td>
                    <td className="px-4 py-3 font-mono text-slate-700">{originalInvoiceLabel(invoice)}</td>
                    <td className="px-4 py-3 font-medium text-slate-800">
                      {invoice.customer_name || invoice.supplier_name || '—'}
                    </td>
                    {showMoney && <td className="px-4 py-3 font-bold text-slate-900">
                      {Number(invoice.total_amount).toLocaleString(undefined, { minimumFractionDigits: 2 })}{' '}
                      {invoice.currency_code}
                    </td>}
                    <td className="px-4 py-3">
                      <span className="px-2 py-1 rounded text-xs font-bold bg-slate-100 text-slate-800">
                        {arDocumentStatus(invoice.status)}
                      </span>
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap flex flex-wrap gap-2 justify-end">
                      <button
                        type="button"
                        data-open-doc
                        onClick={() => void openDetail(invoice.id)}
                        className="text-slate-600 hover:text-indigo-600 inline-flex items-center gap-1"
                        title={t('table.detailsTitle')}
                      >
                        <Eye className="w-4 h-4" />
                      </button>
                      {invoice.status === 'DRAFT' && (
                        <>
                          <button
                            type="button"
                            onClick={() => void openEdit(invoice.id)}
                            className="text-amber-700 hover:underline inline-flex items-center gap-1"
                          >
                            <Pencil className="w-4 h-4" />
                          </button>
                          <button
                            type="button"
                            onClick={() => void onConfirm(invoice.id)}
                            className="text-indigo-600 font-medium hover:underline"
                          >
                            {t('table.confirm')}
                          </button>
                          <button
                            type="button"
                            onClick={() => void onDeleteDraft(invoice.id)}
                            className="text-rose-600 hover:underline inline-flex items-center gap-1"
                            title="حذف المسودة"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </>
                      )}
                      {invoice.status === 'CONFIRMED' && (
                        <button
                          type="button"
                          onClick={() => void reviseConfirmed(invoice.id)}
                          className="text-amber-700 hover:underline inline-flex items-center gap-1"
                          title={t('revise.title')}
                          data-testid="return-revise"
                        >
                          <Pencil className="w-4 h-4" />
                          {t('revise.button')}
                        </button>
                      )}
                      {invoice.status === 'CONFIRMED' && (
                        <button
                          type="button"
                          onClick={() => {
                            setCancelId(invoice.id);
                            setCancelReason('');
                            setCancelOpen(true);
                          }}
                          className="text-rose-700 hover:underline inline-flex items-center gap-1"
                        >
                          <Ban className="w-4 h-4" />
                          {t('table.cancel')}
                        </button>
                      )}
                      <button type="button" disabled className="text-slate-300 cursor-not-allowed" title={t('table.printLaterTitle')}>
                        <Printer className="w-4 h-4" />
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        {total > 20 && (
          <div className="p-3 border-t border-slate-100 flex justify-between items-center text-sm text-slate-600">
            <span>
              {t('pagination.pageOf', { page: listPage, total })}
            </span>
            <div className="flex gap-2">
              <button
                type="button"
                disabled={listPage <= 1}
                className="px-3 py-1 border rounded disabled:opacity-40"
                onClick={() => setListPage((p) => Math.max(1, p - 1))}
              >
                {t('pagination.prev')}
              </button>
              <button
                type="button"
                disabled={listPage * 20 >= total}
                className="px-3 py-1 border rounded disabled:opacity-40"
                onClick={() => setListPage((p) => p + 1)}
              >
                {t('pagination.next')}
              </button>
            </div>
          </div>
        )}
      </div>

      {detailOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 overflow-y-auto">
          <div className="bg-white rounded-xl shadow-xl max-w-3xl w-full p-6 space-y-4 border border-slate-200 my-8">
            <div className="flex justify-between items-center">
              <h3 className="text-lg font-bold text-slate-900">{t('detail.title')}</h3>
              <button type="button" className="text-slate-500 hover:text-slate-800" onClick={() => setDetailOpen(false)}>
                ✕
              </button>
            </div>
            {detailLoading || !detail ? (
              <div className="py-12 text-center text-slate-500">
                <Loader2 className="w-6 h-6 animate-spin inline mr-2" />
                {t('detail.loading')}
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-end gap-2 border-b border-slate-100 pb-3">
                  {detail.status !== 'CANCELLED' && (
                    <TelegramSendButton
                      size="compact"
                      busy={telegramBusy}
                      onClick={sendReturnTelegram}
                      label={t('detail.telegramLabel')}
                    />
                  )}
                  <button type="button" onClick={shareReturnWhatsApp} className="inline-flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-bold text-emerald-700 hover:bg-emerald-100">
                    <Share2 className="h-4 w-4" /> {t('detail.shareWhatsApp')}
                  </button>
                  <button type="button" onClick={() => setReturnPreviewOpen(true)} className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-700">
                    <Printer className="h-4 w-4" /> {t('detail.returnInvoiceButton')}
                  </button>
                </div>
                <dl className="grid grid-cols-2 gap-2 text-sm">
                  <dt className="text-slate-500">{t('detail.number')}</dt>
                  <dd className="font-mono font-semibold">{detail.return_no}</dd>
                  <dt className="text-slate-500">{t('detail.type')}</dt>
                  <dd>{labelReturnType(detail.return_type)}</dd>
                  <dt className="text-slate-500">{t('detail.status')}</dt>
                  <dd>{arDocumentStatus(detail.status)}</dd>
                  <dt className="text-slate-500">{t('detail.originalInvoice')}</dt>
                  <dd className="font-mono">{originalInvoiceLabel(detail)}</dd>
                  <dt className="text-slate-500">{t('detail.settlement')}</dt>
                  <dd>{labelSettlement(detail.settlement_type || 'CREDIT_BALANCE')}</dd>
                  <dt className="text-slate-500">{t('detail.returnReason')}</dt>
                  <dd>{detail.reason || '—'}</dd>
                  <dt className="text-slate-500">posted_at</dt>
                  <dd>{detail.posted_at ? fmtDateTime(new Date(detail.posted_at)) : '—'}</dd>
                  <dt className="text-slate-500">{t('detail.cancel')}</dt>
                  <dd>
                    {detail.cancelled_at
                      ? `${fmtDateTime(new Date(detail.cancelled_at))} — ${detail.cancellation_reason || ''}`
                      : '—'}
                  </dd>
                  <dt className="text-slate-500">{t('detail.glEntry')}</dt>
                  <dd className="font-mono text-xs">
                    {detail.gl_journal
                      ? `${detail.gl_journal.entry_no} (${detail.gl_journal.entry_date})`
                      : t('detail.glNone')}
                  </dd>
                </dl>
                <div className="border rounded-lg overflow-hidden">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-100">
                      <tr>
                        <th className="px-2 py-2 text-right">{t('detail.colItem')}</th>
                        <th className="px-2 py-2 text-right">{t('detail.colMaterial')}</th>
                        <th className="px-2 py-2 text-right">{t('detail.colColor')}</th>
                        <th className="px-2 py-2 text-right">{t('detail.colRoll')}</th>
                        <th className="px-2 py-2">{t('detail.colQty')}</th>
                        <th className="px-2 py-2">{t('detail.colPrice')}</th>
                        <th className="px-2 py-2">{t('detail.colTotal')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {detail.lines.map((ln) => (
                        <tr key={ln.id} className="border-t">
                          <td className="px-2 py-2">{ln.description}</td>
                          <td className="px-2 py-2">
                            <div className="font-bold">{ln.item_name || '—'}</div>
                            <div className="font-mono text-[11px] text-slate-500">{displayItemCode(ln.item_internal_code, ln.item_supplier_code) || '—'}</div>
                          </td>
                          <td className="px-2 py-2">
                            <div className="font-bold">{displayImportedColorName(ln.color_name) || '—'}</div>
                            <div className="font-mono text-[11px] text-slate-500">{displayImportedColorCode(ln.color_code) || '—'}</div>
                          </td>
                          <td className="px-2 py-2 text-[11px]">
                            <div className="font-mono">{ln.roll_barcode || '—'}</div>
                            {ln.roll_lot_no ? <div>{t('detail.lot')}: {ln.roll_lot_no}</div> : null}
                            {Number(ln.roll_width_cm) > 0 ? <div>{t('detail.width')}: {ln.roll_width_cm}</div> : null}
                            {Number(ln.roll_gsm) > 0 ? <div>GSM: {ln.roll_gsm}</div> : null}
                            {Number(ln.roll_weight_kg) > 0 ? <div>{t('detail.weightKg')}: {ln.roll_weight_kg}</div> : null}
                          </td>
                          <td className="px-2 py-2">
                            {ln.quantity} {ln.unit}
                          </td>
                          <td className="px-2 py-2">{ln.unit_price}</td>
                          <td className="px-2 py-2">{ln.line_total}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      <A4PreviewModal
        open={returnPreviewOpen && Boolean(detail)}
        title={detail ? returnDocumentTitle(detail.return_type) : t('labels.genericReturnInvoice')}
        html={buildReturnInvoiceHtml()}
        pageSize="A4"
        fixedPageLayout
        defaultFileName={detail ? `${returnDocumentTitle(detail.return_type)}_${detail.return_no}` : t('labels.genericReturnInvoiceFileName')}
        onClose={() => setReturnPreviewOpen(false)}
      />

      {cancelOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-xl shadow-xl max-w-md w-full p-6 space-y-4 border border-rose-100">
            <h3 className="text-lg font-bold text-rose-800">{t('cancelModal.title')}</h3>
            <p className="text-sm text-slate-700 leading-relaxed">
              {t('cancelModal.warning')}
            </p>
            <label className="block text-sm font-medium text-slate-700">{t('cancelModal.reasonLabel')}</label>
            <textarea
              value={cancelReason}
              onChange={(e) => setCancelReason(e.target.value)}
              className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm min-h-[80px]"
              placeholder={t('cancelModal.reasonPlaceholder')}
            />
            <div className="flex gap-2 justify-end">
              <button type="button" className="px-4 py-2 border rounded-lg" onClick={() => setCancelOpen(false)}>
                {t('cancelModal.back')}
              </button>
              <button
                type="button"
                disabled={cancelSaving}
                onClick={() => void submitCancel()}
                className="px-4 py-2 rounded-lg bg-rose-600 text-white disabled:opacity-50"
              >
                {cancelSaving ? t('cancelModal.confirming') : t('cancelModal.confirmCancel')}
              </button>
            </div>
          </div>
        </div>
      )}

      {modalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-xl shadow-xl max-w-4xl w-full border border-slate-200 max-h-[90vh] flex flex-col">
            <div className="flex justify-between items-center px-6 py-4 border-b border-slate-200 shrink-0">
              <h3 className="text-lg font-bold text-slate-900">{editId ? t('formModal.editTitle') : t('formModal.newTitle')}</h3>
              <button
                type="button"
                className="text-slate-500 hover:text-slate-800"
                onClick={() => setModalOpen(false)}
              >
                ✕
              </button>
            </div>

            <div className="px-6 py-4 space-y-4 overflow-y-auto grow">

            <div className="grid md:grid-cols-2 gap-4">
              <div className="space-y-2">
                <label className="text-sm font-medium text-slate-700">{t('formModal.returnTypeLabel')}</label>
                <select
                  value={formReturnType}
                  onChange={(e) => {
                    setFormReturnType(e.target.value as ReturnType);
                    setOriginalSalesInvoiceId('');
                    setOriginalPurchaseInvoiceId('');
                  }}
                  disabled={!!editId}
                  className="w-full border border-slate-200 rounded-lg px-3 py-2 disabled:bg-slate-100"
                >
                  <option value="SALES_RETURN">{t('labels.salesReturn')}</option>
                  <option value="PURCHASE_RETURN">{t('labels.purchaseReturn')}</option>
                </select>
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium text-slate-700">{t('formModal.linkModeLabel')}</label>
                <select
                  value={linkMode}
                  onChange={(e) => setLinkMode(e.target.value as 'linked' | 'unlinked')}
                  disabled={!!editId}
                  className="w-full border border-slate-200 rounded-lg px-3 py-2 disabled:bg-slate-100"
                >
                  <option value="linked">{t('formModal.linkModeLinked')}</option>
                  <option value="unlinked">{t('formModal.linkModeUnlinked')}</option>
                </select>
                {linkMode === 'linked' && !editId && (
                  <p className="text-xs text-slate-500">{t('formModal.linkModeExternalTip')}</p>
                )}
              </div>
            </div>

            {formReturnType === 'SALES_RETURN' ? (
              <div className="space-y-2">
                <label className="text-sm font-medium text-slate-700">{t('formModal.customerLabel')}</label>
                <SmartPartySearch options={customers} selectedId={formCustomerId} onSelect={(id: string) => {
                    setFormCustomerId(id);
                    setOriginalSalesInvoiceId('');
                  }} placeholder={t('formModal.chooseCustomer')} disabled={!!editId} className="min-w-[180px]" />
              </div>
            ) : (
              <div className="space-y-2">
                <label className="text-sm font-medium text-slate-700">{t('formModal.supplierLabel')}</label>
                <SmartPartySearch options={suppliers} selectedId={formSupplierId} onSelect={(id: string) => {
                    setFormSupplierId(id);
                    setOriginalPurchaseInvoiceId('');
                  }} placeholder={t('formModal.chooseSupplier')} disabled={!!editId} className="min-w-[180px]" />
              </div>
            )}

            {linkMode === 'linked' && formReturnType === 'SALES_RETURN' && (
              <div className="space-y-2">
                <label className="text-sm font-medium text-slate-700">{t('formModal.confirmedSalesInvoiceLabel')}</label>
                <select
                  value={originalSalesInvoiceId}
                  onChange={(e) => setOriginalSalesInvoiceId(e.target.value)}
                  disabled={!!editId}
                  className="w-full border border-slate-200 rounded-lg px-3 py-2 font-mono text-sm disabled:bg-slate-100"
                >
                  <option value="">{t('formModal.chooseInvoice')}</option>
                  {eligibleSalesOpts.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.invoice_no} — {fmtDate(o.invoice_date)}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {linkMode === 'linked' && formReturnType === 'PURCHASE_RETURN' && (
              <div className="space-y-2">
                <label className="text-sm font-medium text-slate-700">{t('formModal.confirmedPurchaseInvoiceLabel')}</label>
                <select
                  value={originalPurchaseInvoiceId}
                  onChange={(e) => setOriginalPurchaseInvoiceId(e.target.value)}
                  disabled={!!editId}
                  className="w-full border border-slate-200 rounded-lg px-3 py-2 font-mono text-sm disabled:bg-slate-100"
                >
                  <option value="">{t('formModal.chooseInvoice')}</option>
                  {eligiblePurchaseOpts.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.invoice_no} — {fmtDate(o.invoice_date)}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {linkMode === 'linked' && sourceLines.length > 0 && (() => {
              const rows = sourceLines.map((ln) => ({ ln, q: Number(lineReturns[ln.id]?.qty ?? 0) })).filter((x) => x.q > 0);
              const meters = rows.reduce((n, x) => n + (x.ln.unit === 'yard' ? x.q * 0.9144 : x.q), 0);
              const kg = rows.reduce((n, x) => n + (Number(x.ln.roll_weight_kg) > 0 && Number(x.ln.quantity) > 0 ? Number(x.ln.roll_weight_kg) * Math.min(1, x.q / Number(x.ln.quantity)) : 0), 0);
              return <EntryTotals rolls={rows.length} meters={meters} kg={kg} label="مجموع المرتجَع" />;
            })()}
            {linkMode === 'linked' && sourceLines.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-3 py-2">
                <label className="text-xs font-medium text-slate-700 whitespace-nowrap">مسح باركود التوب السريع:</label>
                <input
                  type="text"
                  value={quickBarcode}
                  onChange={(e) => setQuickBarcode(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key !== 'Enter') return;
                    e.preventDefault();
                    const code = quickBarcode.trim();
                    if (!code) return;
                    const found = sourceLines.find(
                      (ln) => String((ln as { roll_barcode?: string | null; barcode?: string | null }).roll_barcode ?? (ln as { barcode?: string | null }).barcode ?? '').trim().toLowerCase() === code.toLowerCase(),
                    );
                    if (!found) {
                      showToast({ type: 'error', message: `لم يُعثر على توب بالباركود ${code} ضمن هذه الفاتورة` });
                      return;
                    }
                    const avail = Math.max(0, Number((found as { available_to_return?: number | string }).available_to_return ?? (Number(found.quantity) - Number((found as { returned_quantity?: number | string }).returned_quantity ?? 0))));
                    if (avail <= 0) {
                      showToast({ type: 'error', message: `التوب ${code} مُرجَع بالكامل مسبقاً` });
                      return;
                    }
                    setLineReturns((prev) => ({
                      ...prev,
                      [found.id]: {
                        ...(prev[found.id] ?? { qty: '', returnReason: '', rollId: found.fabric_roll_id ?? '' }),
                        qty: String(avail),
                      },
                    }));
                    setQuickBarcode('');
                    showToast({ type: 'success', message: `تم تحديد التوب ${code} (${avail})` });
                  }}
                  placeholder="امسح أو اكتب باركود التوب واضغط Enter"
                  className="flex-1 min-w-[180px] rounded border border-slate-300 bg-white px-2.5 py-1.5 text-xs font-mono"
                />
              </div>
            )}
            {linkMode === 'linked' && sourceLines.length > 0 && (
              <div className="border rounded-lg overflow-x-auto">
                <table className="w-full text-xs min-w-[640px]">
                  <thead className="bg-slate-100">
                    <tr>
                      <th className="px-2 py-2">#</th>
                      <th className="px-2 py-2">{t('lineTable.colItemRoll')}</th>
                      <th className="px-2 py-2">{t('lineTable.colAvailable')}</th>
                      <th className="px-2 py-2">{t('lineTable.colPreviouslyReturned')}</th>
                      <th className="px-2 py-2">{t('lineTable.colReturnQty')}</th>
                      <th className="px-2 py-2">{t('lineTable.colPrice')}</th>
                      <th className="px-2 py-2">{t('lineTable.colRoll')}</th>
                      <th className="px-2 py-2">{t('lineTable.colLineReason')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sourceLines.map((ln) => {
                      const st = lineReturns[ln.id] ?? { qty: '', returnReason: '', rollId: '' };
                      const maxU = maxQtyInUnit(ln);
                      return (
                        <tr key={ln.id} className="border-t">
                          <td className="px-2 py-2">{ln.line_no}</td>
                          <td className="px-2 py-2">
                            <div className="font-medium">{ln.description}</div>
                            <div className="text-slate-500 text-[10px]">
                              {ln.barcode || displayItemCode(ln.internal_code) || '—'} {ln.color_name_ar ? `· ${ln.color_name_ar}` : ''}
                            </div>
                          </td>
                          <td className="px-2 py-2 whitespace-nowrap">
                            {maxU.toFixed(3)} {ln.unit === 'yard' ? 'yd' : ln.unit === 'kg' ? 'كغ' : t('lineTable.meterAbbr')}
                          </td>
                          <td className="px-2 py-2">{ln.returned_meters.toFixed(3)}{ln.unit === 'kg' ? ' كغ' : ''}</td>
                          <td className="px-2 py-2">
                            <input
                              type="number"
                              className="w-20 border rounded px-1 py-0.5"
                              min={0}
                              max={maxU}
                              step="0.001"
                              value={st.qty}
                              onChange={(e) =>
                                setLineReturns((prev) => ({
                                  ...prev,
                                  [ln.id]: { ...st, qty: e.target.value },
                                }))
                              }
                            />
                          </td>
                          <td className="px-2 py-2">{ln.unit_price}</td>
                          <td className="px-2 py-2">
                            <input
                              className="w-28 border rounded px-1 font-mono text-[10px]"
                              placeholder={t('lineTable.rollPlaceholder')}
                              value={st.rollId}
                              onChange={(e) =>
                                setLineReturns((prev) => ({
                                  ...prev,
                                  [ln.id]: { ...st, rollId: e.target.value },
                                }))
                              }
                            />
                          </td>
                          <td className="px-2 py-2">
                            <input
                              className="w-full border rounded px-1"
                              value={st.returnReason}
                              onChange={(e) =>
                                setLineReturns((prev) => ({
                                  ...prev,
                                  [ln.id]: { ...st, returnReason: e.target.value },
                                }))
                              }
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {linkMode === 'unlinked' && (
              <div className="space-y-2">
                <div className="space-y-1 rounded-lg border border-amber-200 bg-amber-50 p-3">
                  <label className="text-sm font-medium text-slate-700">{t('formModal.externalInvoiceNoLabel')}</label>
                  <input
                    className="w-full border border-slate-200 rounded-lg px-3 py-2 text-sm bg-white"
                    value={externalInvoiceNo}
                    onChange={(e) => setExternalInvoiceNo(e.target.value)}
                    placeholder={t('formModal.externalInvoiceNoPlaceholder')}
                  />
                  <p className="text-xs text-amber-800">{t('formModal.externalInvoiceHint')}</p>
                </div>
                <EntryTotals rolls={unlinkedLines.filter((r) => Number(r.qty) > 0).length}
                  meters={unlinkedLines.reduce((n, r) => n + (Number(r.qty) > 0 ? (r.unit === 'yard' ? Number(r.qty) * 0.9144 : Number(r.qty)) : 0), 0)} kg={0} label="مجموع المرتجَع" />
                {unlinkedLines.map((row, idx) => (
                  <div key={row.id} className="grid grid-cols-12 gap-2 items-end border-b pb-2">
                    <div className="col-span-4">
                      <label className="text-xs text-slate-500">{t('unlinkedTable.descriptionLabel')}</label>
                      <input
                        className="w-full border rounded px-2 py-1 text-sm"
                        value={row.description}
                        onChange={(e) => {
                          const v = e.target.value;
                          setUnlinkedLines((prev) => prev.map((x) => (x.id === row.id ? { ...x, description: v } : x)));
                        }}
                      />
                    </div>
                    <div className="col-span-2">
                      <label className="text-xs text-slate-500">{t('unlinkedTable.qtyLabel')}</label>
                      <input
                        type="number"
                        className="w-full border rounded px-2 py-1 text-sm"
                        value={row.qty}
                        onChange={(e) => {
                          const v = e.target.value;
                          setUnlinkedLines((prev) => prev.map((x) => (x.id === row.id ? { ...x, qty: v } : x)));
                        }}
                      />
                    </div>
                    <div className="col-span-2">
                      <label className="text-xs text-slate-500">{t('unlinkedTable.priceLabel')}</label>
                      <input
                        type="number"
                        className="w-full border rounded px-2 py-1 text-sm"
                        value={row.unitPrice}
                        onChange={(e) => {
                          const v = e.target.value;
                          setUnlinkedLines((prev) => prev.map((x) => (x.id === row.id ? { ...x, unitPrice: v } : x)));
                        }}
                      />
                    </div>
                    <div className="col-span-2">
                      <label className="text-xs text-slate-500">{t('unlinkedTable.unitLabel')}</label>
                      <select
                        className="w-full border rounded px-1 py-1 text-sm"
                        value={row.unit}
                        onChange={(e) => {
                          const v = e.target.value as 'meter' | 'yard';
                          setUnlinkedLines((prev) => prev.map((x) => (x.id === row.id ? { ...x, unit: v } : x)));
                        }}
                      >
                        <option value="meter">{t('unlinkedTable.unitMeter')}</option>
                        <option value="yard">{t('unlinkedTable.unitYard')}</option>
                      </select>
                    </div>
                    <div className="col-span-2">
                      <label className="text-xs text-slate-500">{t('unlinkedTable.rollLabel')}</label>
                      <input
                        className="w-full border rounded px-1 py-1 font-mono text-[10px]"
                        placeholder="باركود أو UUID"
                        value={row.rollId}
                        onChange={(e) => {
                          const v = e.target.value;
                          setUnlinkedLines((prev) => prev.map((x) => (x.id === row.id ? { ...x, rollId: v } : x)));
                        }}
                      />
                    </div>
                    {unlinkedLines.length > 1 && (
                      <button
                        type="button"
                        className="text-rose-600 text-xs col-span-12"
                        onClick={() => setUnlinkedLines((prev) => prev.filter((x) => x.id !== row.id))}
                      >
                        {t('unlinkedTable.deleteLine')}
                      </button>
                    )}
                  </div>
                ))}
                <button
                  type="button"
                  className="text-sm text-indigo-600"
                  onClick={() =>
                    setUnlinkedLines((prev) => [
                      ...prev,
                      { id: crypto.randomUUID(), description: '', qty: '1', unitPrice: '0', unit: 'meter', rollId: '' },
                    ])
                  }
                >
                  + {t('unlinkedTable.addLine')}
                </button>
              </div>
            )}

            <div className="grid md:grid-cols-2 gap-4">
              <div className="space-y-2">
                <label className="text-sm font-medium text-slate-700">{t('formModal.currencyLabel')}</label>
                <select
                  value={formCurrencyCode}
                  onChange={(e) => {
                    currencyLockedRef.current = true;
                    rateLockedRef.current = false;
                    setFormCurrencyCode(e.target.value as SupportedCurrencyCode);
                  }}
                  disabled={linkMode === 'linked' && sourceLines.length > 0}
                  className="w-full border rounded-lg px-3 py-2 disabled:bg-slate-100"
                >
                  {SUPPORTED_CURRENCIES.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.code} — {getCurrencyName(c.code)}
                    </option>
                  ))}
                </select>
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium text-slate-700">{t('formModal.exchangeRateLabel')}</label>
                <input
                  value={formExchangeRateToUsd}
                  onChange={(e) => {
                    rateLockedRef.current = true;
                    setFormExchangeRateToUsd(e.target.value);
                  }}
                  disabled={formCurrencyCode === 'USD' || (linkMode === 'linked' && sourceLines.length > 0)}
                  className="w-full border rounded-lg px-3 py-2 disabled:bg-slate-100"
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium text-slate-700">{t('formModal.discountLabel')}</label>
                <input
                  type="number"
                  value={linkMode === 'linked' && !isDiscountDirty && isAutoProratedDiscount ? String(previewDiscount.toFixed(2)) : formDiscount}
                  onChange={(e) => { setIsDiscountDirty(true); setFormDiscount(e.target.value); }}
                  className="w-full border rounded-lg px-3 py-2"
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-medium text-slate-700">{t('formModal.taxLabel')}</label>
                <input
                  type="number"
                  value={linkMode === 'linked' && !isTaxDirty && isAutoProratedTax ? String(previewTax.toFixed(2)) : formTax}
                  onChange={(e) => { setIsTaxDirty(true); setFormTax(e.target.value); }}
                  className="w-full border rounded-lg px-3 py-2"
                />
              </div>
            </div>

            <div className="space-y-2">
              <label className="text-sm font-medium text-slate-700">{t('formModal.settlementTypeLabel')}</label>
              <select
                value={formSettlement}
                onChange={(e) => setFormSettlement(e.target.value as SettlementType)}
                className="w-full border rounded-lg px-3 py-2"
              >
                <option value="CREDIT_BALANCE">{t('labels.settlementCreditBalance')}</option>
              </select>
              <p className="text-xs text-amber-800 bg-amber-50 border border-amber-100 rounded px-2 py-1.5">
                {t('formModal.settlementNoEffectHint')}
              </p>
            </div>

            <div className="space-y-2">
              <label className="text-sm font-medium text-slate-700">{t('formModal.generalReasonLabel')}</label>
              <textarea
                value={formReason}
                onChange={(e) => setFormReason(e.target.value)}
                className="w-full border rounded-lg px-3 py-2 text-sm min-h-[56px]"
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium text-slate-700">تاريخ الحركة</label>
              <DateInput value={formReturnDate} max={todayYmd()} onChange={(e) => setFormReturnDate(e.target.value)} className="w-full border rounded-lg px-3 py-2 text-sm" />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-medium text-slate-700">{t('formModal.notesLabel')}</label>
              <textarea
                value={formNotes}
                onChange={(e) => setFormNotes(e.target.value)}
                className="w-full border rounded-lg px-3 py-2 text-sm min-h-[40px]"
              />
            </div>

            {draftTotal != null && (
              <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700 space-y-1">
                <div className="flex justify-between">
                  <span>المجموع الفرعي:</span>
                  <span className="font-mono">{draftSubtotal.toFixed(2)} {formCurrencyCode}</span>
                </div>
                {(previewDiscount > 0 || isAutoProratedDiscount) && (
                  <div className="flex justify-between text-amber-800">
                    <span>الخصم{isAutoProratedDiscount ? ' (تناسبي تلقائي)' : ''}:</span>
                    <span className="font-mono">-{previewDiscount.toFixed(2)} {formCurrencyCode}</span>
                  </div>
                )}
                {(previewTax > 0 || isAutoProratedTax) && (
                  <div className="flex justify-between text-blue-800">
                    <span>الضريبة{isAutoProratedTax ? ' (تناسبية تلقائية)' : ''}:</span>
                    <span className="font-mono">+{previewTax.toFixed(2)} {formCurrencyCode}</span>
                  </div>
                )}
                <p className="pt-1 border-t border-slate-200 text-sm font-semibold text-slate-900">
                  {t('formModal.draftTotalApprox', { total: draftTotal.toFixed(2), currency: formCurrencyCode })}
                </p>
              </div>
            )}
            </div>

            <div className="flex flex-wrap gap-2 justify-end px-6 py-4 border-t border-slate-200 shrink-0">
              <button type="button" onClick={() => setModalOpen(false)} className="px-4 py-2 rounded-lg border border-slate-200">
                {t('formModal.cancel')}
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => void submitSave(false)}
                className="px-4 py-2 rounded-lg bg-rose-600 text-white disabled:opacity-50"
              >
                {saving ? t('formModal.saving') : editId ? t('formModal.saveChanges') : t('formModal.saveDraft')}
              </button>
              {!editId && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void submitSave(true)}
                  className="px-4 py-2 rounded-lg bg-indigo-600 text-white disabled:opacity-50"
                >
                  {t('formModal.saveAndConfirm')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      <p className="text-xs text-slate-500 flex items-center gap-2">
        <ArrowLeftRight className="w-4 h-4" />
        {t('footer.hint')}
      </p>
    </div>
  );
};
