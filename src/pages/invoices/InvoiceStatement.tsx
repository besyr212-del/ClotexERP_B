import { statementQuantity } from '../../lib/invoiceKgLine';
import { exportHtmlToExcel } from '../../lib/excelExport';
import { RowActionsMenu, type RowActionItem } from '../../components/common/RowActionsMenu';
import { StatementInvoiceDrawer, StatementInvoicePicker } from '../../components/invoices/StatementInvoicePicker';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import i18n from '../../i18n/config';
import { useTranslation } from 'react-i18next';
import { useStore } from '../../store/useStore';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { ArrowRight, Ban, ChevronDown, Eye, EyeOff, FileSpreadsheet, FileText, ListFilter, MessageCircle, Printer, Send, Trash2 } from 'lucide-react';
import { QRCodeSVG } from 'qrcode.react';
import { calculateFabricInvoiceSummary, FabricInvoiceSummaryLine, isLineReturned } from '../../lib/fabricInvoiceSummary';
import {
  getSalesInvoice,
  saveInvoiceLineNotes,
  listSalesInvoices,
  confirmSalesInvoice,
  deleteSalesInvoice,
  voidSalesInvoice,
} from '../../lib/api/salesInvoicesApi';
import {
  getPurchaseInvoice,
  listPurchaseInvoices,
  confirmPurchaseInvoice,
  deletePurchaseInvoice,
  voidPurchaseInvoice,
} from '../../lib/api/purchaseInvoicesApi';
import { mapSalesInvoiceDetailToInvoice, mapPurchaseInvoiceDetailToInvoice, displayStoredInvoiceNo } from '../../lib/invoiceDbMappers';
import { filterAndMergeStatementInvoices, resolveStatementSearchNavigation } from '../../lib/invoiceListHelpers';
import type { Invoice } from '../../types';
import { useToast } from '../../components/NonBlockingToast';
import { renderInvoiceStatementA4Html } from '../../lib/printing/renderInvoiceStatementA4';
import { ELECTRON_A4_EMBEDDED_MARGINS } from '../../lib/pdfExport';
import { exportPrintHtmlToPdf } from '../../lib/printing/documentPrint';
import { buildInvoiceStatementFileName, pdfFileStem } from '../../lib/printing/documentFileNames';
import { A4PreviewModal } from '../../components/printing/A4PreviewModal';
import {
  AR_INVOICE_STATEMENT,
  arCashPartyFallbackLabel,
  arDocumentStatus,
  arInvoicePaymentStatusCode,
  arSaleTermsFromInvoice,
} from '../../lib/i18n/arTerminology';
import { ApiRequestError } from '../../lib/api/client';
import { fetchMe, type AuthUser } from '../../lib/api/authApi';
import { canPriceUser } from '../../lib/priceAccess';
import { listCashboxes } from '../../lib/api/cashboxesApi';
import { sendTelegramInvoiceFromSavedInvoice } from '../../lib/telegramInvoice';

const formatNumber = (value: number) => value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const formatMoney = (value: number, currency: string) => `${formatNumber(value)} ${currency || 'USD'}`;
const formatRate = (value: number) => value.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 6 });

const SECONDARY_BTN = 'inline-flex min-h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] border border-[#E5E3EB] bg-white px-3.5 text-sm font-bold text-[#242333] transition hover:bg-[#F8F8FA]';

const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * يبقى آخر نص بحث كتبه المستخدم حياً عبر الملاحة (حتى لو أُعيد تركيب المكوّن
 * عند الرجوع من كشف فاتورة محددة إلى القائمة) — بدون الحاجة لإعادة كتابته.
 */
let lastInvoiceStatementSearchTerm = '';

type InvoiceListEntry = {
  id: string;
  invoiceNo: string;
  invoiceDate: string;
  partyName: string;
  totalAmount: number;
  currencyCode: string;
  invoiceType: 'sale' | 'purchase';
};

export const InvoiceStatement = () => {
  const { t } = useTranslation('invoiceStatement');
  const { id } = useParams();
  const navigate = useNavigate();
  const { invoices, customers, suppliers } = useStore();
  const { showToast } = useToast();
  const [searchId, setSearchId] = useState(lastInvoiceStatementSearchTerm);
  const [amountsHidden, setAmountsHidden] = useState(false);
  const [me, setMe] = useState<AuthUser | null>(null);
  useEffect(() => { void fetchMe().then(setMe).catch(() => setMe(null)); }, []);
  const [apiInvoice, setApiInvoice] = useState<Invoice | null>(null);
  const [apiLoading, setApiLoading] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [allInvoices, setAllInvoices] = useState<InvoiceListEntry[]>([]);
  const [serverSearchInvoices, setServerSearchInvoices] = useState<InvoiceListEntry[]>([]);
  const [allInvoicesLoading, setAllInvoicesLoading] = useState(false);
  const [serverSearchLoading, setServerSearchLoading] = useState(false);
  const [invoiceActionBusy, setInvoiceActionBusy] = useState(false);
  const [confirmCashboxId, setConfirmCashboxId] = useState('');
  const [cashboxOptions, setCashboxOptions] = useState<{ id: string; name: string; code: string }[]>([]);
  const [telegramBusy, setTelegramBusy] = useState(false);

  const lastServerSearchTermRef = useRef('');
  const currentId = id || '';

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

  const refetchInvoiceDetail = useCallback(
    async (inv: Invoice) => {
      if (!uuidRe.test(inv.id)) return;
      setApiLoading(true);
      try {
        if (inv.type === 'sale') {
          const s = await getSalesInvoice(inv.id);
          setApiInvoice(mapSalesInvoiceDetailToInvoice(s.data));
        } else {
          const p = await getPurchaseInvoice(inv.id);
          setApiInvoice(mapPurchaseInvoiceDetailToInvoice(p.data));
        }
      } catch {
        showToast({ type: 'error', message: t('toast.refreshFailed') });
      } finally {
        setApiLoading(false);
      }
    },
    [showToast],
  );

  const mapStatementRow = useCallback((row: Record<string, unknown>, type: 'sale' | 'purchase'): InvoiceListEntry | null => {
    const rowId = String(row.id ?? '').trim();
    if (!rowId) return null;
    return {
      id: rowId,
      invoiceNo: displayStoredInvoiceNo(row.invoice_no ?? row.invoiceNo),
      invoiceDate: String(row.invoice_date ?? row.invoiceDate ?? row.created_at ?? '').trim(),
      partyName: String(
        row.customer_name ?? row.supplier_name ?? row.party_name ?? row.partyName ?? row.customerName ?? row.supplierName ?? '—',
      ).trim() || '—',
      totalAmount: Number(row.total_amount ?? row.totalAmount ?? 0),
      currencyCode: String(row.currency_code ?? row.currencyCode ?? 'USD'),
      invoiceType: type,
    };
  }, []);

  /** القائمة تُحمَّل عند الحاجة إليها فقط، لا مع كل كشف يُفتح. */
  const listNeeded = !currentId || pickerOpen;
  useEffect(() => {
    if (!listNeeded) return undefined;
    let cancelled = false;
    setAllInvoicesLoading(true);
    void (async () => {
      try {
        const [salesList, purchaseList] = await Promise.all([
          listSalesInvoices({ page: 1, pageSize: 500 }),
          listPurchaseInvoices({ page: 1, pageSize: 500 }),
        ]);
        if (cancelled) return;

        const rows: InvoiceListEntry[] = [
          ...salesList.rows.map((row) => mapStatementRow(row, 'sale')).filter((x): x is InvoiceListEntry => x !== null),
          ...purchaseList.rows.map((row) => mapStatementRow(row, 'purchase')).filter((x): x is InvoiceListEntry => x !== null),
        ];

        rows.sort((a, b) => {
          const ad = Date.parse(a.invoiceDate || '');
          const bd = Date.parse(b.invoiceDate || '');
          if (Number.isFinite(ad) && Number.isFinite(bd) && ad !== bd) return bd - ad;
          return b.invoiceNo.localeCompare(a.invoiceNo);
        });

        setAllInvoices(rows);
      } catch {
        if (!cancelled) setAllInvoices([]);
      } finally {
        if (!cancelled) setAllInvoicesLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [mapStatementRow, listNeeded]);

  useEffect(() => {
    const rawTerm = String(searchId || '').trim();
    const serverSearch = rawTerm && !uuidRe.test(rawTerm) ? rawTerm : '';
    if (!serverSearch || !listNeeded) {
      lastServerSearchTermRef.current = '';
      setServerSearchInvoices([]);
      setServerSearchLoading(false);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      setServerSearchLoading(true);
      void (async () => {
        try {
          const [salesList, purchaseList] = await Promise.all([
            listSalesInvoices({ search: serverSearch, page: 1, pageSize: 100 }),
            listPurchaseInvoices({ search: serverSearch, page: 1, pageSize: 100 }),
          ]);
          if (cancelled) return;
          const rows: InvoiceListEntry[] = [
            ...salesList.rows.map((row) => mapStatementRow(row, 'sale')).filter((x): x is InvoiceListEntry => x !== null),
            ...purchaseList.rows.map((row) => mapStatementRow(row, 'purchase')).filter((x): x is InvoiceListEntry => x !== null),
          ];
          lastServerSearchTermRef.current = serverSearch;
          setServerSearchInvoices(rows);
        } catch {
          if (!cancelled) setServerSearchInvoices([]);
        } finally {
          if (!cancelled) setServerSearchLoading(false);
        }
      })();
    }, 260);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [searchId, mapStatementRow, listNeeded]);

  const filteredInvoices = useMemo(() => {
    const rawTerm = String(searchId || '').trim();
    const effectiveTerm = rawTerm && !uuidRe.test(rawTerm) ? rawTerm : '';
    return filterAndMergeStatementInvoices(allInvoices, serverSearchInvoices, effectiveTerm);
  }, [allInvoices, serverSearchInvoices, searchId]);

  useEffect(() => {
    if (!currentId) {
      setApiInvoice(null);
      return;
    }
    let cancelled = false;
    setApiLoading(true);
    void (async () => {
      try {
        const loadByUuid = async (invoiceId: string) => {
          try {
            const s = await getSalesInvoice(invoiceId);
            if (cancelled) return true;
            setApiInvoice(mapSalesInvoiceDetailToInvoice(s.data));
            return true;
          } catch {
            try {
              const p = await getPurchaseInvoice(invoiceId);
              if (cancelled) return true;
              setApiInvoice(mapPurchaseInvoiceDetailToInvoice(p.data));
              return true;
            } catch {
              return false;
            }
          }
        };

        if (uuidRe.test(currentId)) {
          const ok = await loadByUuid(currentId);
          if (!ok && !cancelled) setApiInvoice(null);
          return;
        }

        const term = currentId.trim();
        const [salesList, purchaseList] = await Promise.all([
          listSalesInvoices({ search: term, page: 1, pageSize: 50 }),
          listPurchaseInvoices({ search: term, page: 1, pageSize: 50 }),
        ]);
        if (cancelled) return;

        const matchByTerm = (row: Record<string, unknown>) =>
          String(row.invoice_no ?? row.invoiceNo ?? '').trim().toLowerCase() === term.toLowerCase();
        const matchedRow =
          salesList.rows.find(matchByTerm) ??
          purchaseList.rows.find(matchByTerm) ??
          salesList.rows[0] ??
          purchaseList.rows[0];
        const matchedId = String(matchedRow?.id ?? '').trim();
        if (!matchedId || !uuidRe.test(matchedId)) {
          if (!cancelled) setApiInvoice(null);
          return;
        }

        const ok = await loadByUuid(matchedId);
        if (!ok && !cancelled) setApiInvoice(null);
      } catch {
        if (!cancelled) setApiInvoice(null);
      } finally {
        if (!cancelled) setApiLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [currentId]);

  const invoice = apiInvoice ?? invoices.find((item) => item.id === currentId) ?? (!id && searchId === '' ? invoices[0] : null);
  // ملاحظات الأسطر: تعديل يدوي لفاتورة محفوظة بقاعدة البيانات (غير ملغاة)
  const [noteDraft, setNoteDraft] = useState<Record<string, string>>({});
  const [savingNotes, setSavingNotes] = useState(false);
  const notesEditable = Boolean(invoice && uuidRe.test(invoice.id) && apiInvoice);
  const changedNotes = (invoice?.items ?? []).filter((it) => it.lineId && noteDraft[it.lineId] !== undefined && noteDraft[it.lineId].trim() !== (it.note ?? '').trim());
  const handleSaveLineNotes = async () => {
    if (!invoice || !changedNotes.length) return;
    setSavingNotes(true);
    try {
      await saveInvoiceLineNotes(invoice.type === 'sale' ? 'sale' : 'purchase', invoice.id, changedNotes.map((it) => ({ lineId: it.lineId as string, note: noteDraft[it.lineId as string].trim() })));
      setApiInvoice((prev) => (prev ? { ...prev, items: prev.items.map((it) => (it.lineId && noteDraft[it.lineId] !== undefined ? { ...it, note: noteDraft[it.lineId].trim() } : it)) } : prev));
      setNoteDraft({});
      showToast({ type: 'success', message: 'تم حفظ الملاحظات' });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر حفظ الملاحظات' });
    } finally {
      setSavingNotes(false);
    }
  };

  const documentStatus = invoice?.documentStatus;
  const paymentCode = invoice ? invoice.paymentStatus ?? invoice.status : 'unpaid';
  const draftEditPath =
    invoice?.id && uuidRe.test(invoice.id)
      ? invoice.type === 'sale'
        ? `/invoices/sales/${invoice.id}/edit`
        : `/invoices/purchases/${invoice.id}/edit`
      : null;

  const handleStatementConfirmDraft = async () => {
    if (!invoice) return;
    if (!window.confirm(t('confirm.confirmDraft'))) return;

    let paidAmount = Number(invoice.paidAmount ?? 0) || 0;
    if (uuidRe.test(invoice.id)) {
      try {
        const detail =
          invoice.type === 'sale' ? await getSalesInvoice(invoice.id) : await getPurchaseInvoice(invoice.id);
        paidAmount = Number(detail.data.header.paid_amount ?? 0) || 0;
        if (invoice.type === 'sale') {
          for (const ln of detail.data.lines) {
            const qty = Number(ln.quantity ?? 0);
            const unitPrice = Number(ln.unit_price ?? 0);
            if (qty > 1e-6 && unitPrice <= 0) {
              showToast({
                type: 'warning',
                message: t('toast.missingUnitPrice'),
              });
              return;
            }
          }
        }
      } catch {
        showToast({ type: 'error', message: t('toast.readDraftFailed') });
        return;
      }
    }
    if (paidAmount > 1e-4 && !confirmCashboxId) {
      showToast({
        type: 'warning',
        message: t('toast.chooseCashbox'),
      });
      return;
    }

    setInvoiceActionBusy(true);
    try {
      const confirmBody = paidAmount > 1e-4 ? { cashboxId: confirmCashboxId } : {};
      if (invoice.type === 'sale') {
        await confirmSalesInvoice(invoice.id, confirmBody);
      } else {
        await confirmPurchaseInvoice(invoice.id, confirmBody);
      }
      showToast({ type: 'success', message: t('toast.confirmSuccess') });
      await refetchInvoiceDetail(invoice);
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof ApiRequestError ? e.message : t('toast.confirmFailed'),
      });
    } finally {
      setInvoiceActionBusy(false);
    }
  };

  const handleStatementDeleteDraft = async () => {
    if (!invoice) return;
    if (!window.confirm(t('confirm.deleteDraft'))) return;
    setInvoiceActionBusy(true);
    try {
      if (invoice.type === 'sale') {
        await deleteSalesInvoice(invoice.id);
      } else {
        await deletePurchaseInvoice(invoice.id);
      }
      showToast({ type: 'success', message: t('toast.deleteSuccess') });
      navigate(invoice.type === 'sale' ? '/invoices/sales' : '/invoices/purchases');
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof ApiRequestError ? e.message : t('toast.deleteFailed'),
      });
    } finally {
      setInvoiceActionBusy(false);
    }
  };

  const handleStatementVoid = async () => {
    if (!invoice) return;
    if (
      !window.confirm(
        t('confirm.voidInvoice'),
      )
    ) {
      return;
    }
    setInvoiceActionBusy(true);
    try {
      if (invoice.type === 'sale') {
        await voidSalesInvoice(invoice.id);
      } else {
        await voidPurchaseInvoice(invoice.id);
      }
      showToast({ type: 'success', message: t('toast.voidSuccess') });
      await refetchInvoiceDetail(invoice);
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof ApiRequestError ? e.message : t('toast.voidFailed'),
      });
    } finally {
      setInvoiceActionBusy(false);
    }
  };

  const openStatement = (invoiceId: string) => {
    setPickerOpen(false);
    navigate(`/invoices/statement/${invoiceId}`);
  };

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const term = searchId.trim();
    if (!term) return;
    if (uuidRe.test(term)) {
      openStatement(term);
      return;
    }
    let merged = filteredInvoices;
    if (lastServerSearchTermRef.current !== term) {
      setServerSearchLoading(true);
      try {
        const [salesList, purchaseList] = await Promise.all([
          listSalesInvoices({ search: term, page: 1, pageSize: 100 }),
          listPurchaseInvoices({ search: term, page: 1, pageSize: 100 }),
        ]);
        const rows: InvoiceListEntry[] = [
          ...salesList.rows.map((row) => mapStatementRow(row, 'sale')).filter((x): x is InvoiceListEntry => x !== null),
          ...purchaseList.rows.map((row) => mapStatementRow(row, 'purchase')).filter((x): x is InvoiceListEntry => x !== null),
        ];
        lastServerSearchTermRef.current = term;
        setServerSearchInvoices(rows);
        merged = filterAndMergeStatementInvoices(allInvoices, rows, term);
      } catch {
        // نكتفي بالنتائج المفلترة محلياً
      } finally {
        setServerSearchLoading(false);
      }
    }
    const target = resolveStatementSearchNavigation(merged, term);
    if (target) openStatement(target.id);
  };

  const party = invoice
    ? invoice.type === 'sale'
      ? customers.find((customer) => customer.id === invoice.partyId)
      : suppliers.find((supplier) => supplier.id === invoice.partyId)
    : null;
  const partyName =
    invoice?.partyDisplayName?.trim() ||
    party?.name ||
    (party as { company?: string })?.company ||
    (invoice?.partyId?.trim() ? '—' : arCashPartyFallbackLabel());
  const currency = invoice?.currency || 'USD';

  const handleSendTelegram = async () => {
    if (!invoice) return;
    const isDraft = invoice.documentStatus === 'DRAFT';
    setTelegramBusy(true);
    try {
      await sendTelegramInvoiceFromSavedInvoice(invoice, partyName);
      showToast({
        type: 'success',
        message: isDraft
          ? t('toast.telegramDraftSent')
          : t('toast.telegramSent'),
      });
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof Error ? e.message : t('toast.telegramFailed'),
      });
    } finally {
      setTelegramBusy(false);
    }
  };

  /** من لا يملك التسعير يصله المبلغ صفراً من الخادم، فلا يُعرض ولا يُطبع ولا يُشارك على أنه قيمة الفاتورة. */
  const canSeeAmountsOf = (type?: string) => canPriceUser(me, type === 'purchase' ? 'purchases.invoices' : 'sales.invoices');
  const canSeeAmounts = canSeeAmountsOf(invoice?.type);
  const hideFinancialColumns = amountsHidden || !canSeeAmounts;

  const exchangeRateToUsd = invoice ? (currency === 'USD' ? 1 : invoice.exchangeRateToUsd ?? 0) : 0;
  const totalAmountUsd =
    invoice && !hideFinancialColumns
      ? currency === 'USD'
        ? invoice.totalAmount
        : invoice.totalAmountUsd ?? (exchangeRateToUsd > 0 ? invoice.totalAmount / exchangeRateToUsd : undefined)
      : undefined;
  const paidAmountUsd =
    invoice && !hideFinancialColumns
      ? currency === 'USD'
        ? invoice.paidAmount ?? 0
        : invoice.paidAmountUsd ?? (exchangeRateToUsd > 0 ? (invoice.paidAmount ?? 0) / exchangeRateToUsd : undefined)
      : undefined;
  const remainingAmountUsd =
    invoice && !hideFinancialColumns
      ? currency === 'USD'
        ? invoice.remainingAmount ?? 0
        : invoice.remainingAmountUsd ??
          (exchangeRateToUsd > 0 ? (invoice.remainingAmount ?? 0) / exchangeRateToUsd : undefined)
      : undefined;

  const summaryLines = useMemo<FabricInvoiceSummaryLine[]>(
    () =>
      invoice?.items.map((item) => ({
        materialName: item.materialName ?? item.fabricName,
        fabricName: item.fabricName,
        designCode: item.designCode,
        colorCode: item.colorCode,
        colorName: item.colorName,
        rollNo: item.rollNo ?? item.rollNumber,
        rollNumber: item.rollNumber,
        barcode: item.barcode,
        unit: item.unitType === 'kg' ? 'kg' : 'meter',
        // سطر الكيلو: الكمية = الوزن (الملخص يعدّها كيلوغرامات لا أمتاراً)
        lengthMeters: item.unitType === 'kg' ? item.quantity : statementQuantity(item).meters,
        weightKg: statementQuantity(item).kg,
        pricePerMeter: item.unitPrice,
        lineTotal: item.total,
        returnedQuantity: item.returnedQuantity,
      })) ?? [],
    [invoice],
  );

  const summary = useMemo(() => calculateFabricInvoiceSummary(summaryLines), [summaryLines]);

  const financialTotals = useMemo(() => {
    if (!invoice) return null;
    const grossFromLines = roundMoney(
      invoice.items.reduce((sum, item) => {
        const gross = item.lineDiscount != null && item.lineDiscount > 0
          ? item.total + item.lineDiscount
          : item.quantity * item.unitPrice;
        return sum + gross;
      }, 0),
    );
    const subtotal = invoice.subtotal != null && invoice.subtotal > 0 ? invoice.subtotal : grossFromLines;
    const discount = Math.max(0, invoice.discountTotal ?? 0);
    const tax = Math.max(0, invoice.taxTotal ?? 0);
    const total = invoice.totalAmount;
    return { subtotal, discount, tax, total, grossFromLines };
  }, [invoice]);

  function roundMoney(value: number): number {
    return Math.round((value + Number.EPSILON) * 100) / 100;
  }

  const rowsByGroup = useMemo(() => {
    if (!invoice) return [];
    return summary.groups.map((group) => ({
      group,
      rows: invoice.items.filter((item) => {
        const materialName = (item.materialName || item.fabricName || 'غير محدد').trim() || 'غير محدد';
        const designCode = (item.designCode || 'غير محدد').trim() || 'غير محدد';
        return materialName === group.materialName && designCode === group.designCode && Number(item.unitPrice || 0) === group.pricePerMeter;
      }),
    }));
  }, [invoice, summary.groups]);

  const isDraftStatement = documentStatus === 'DRAFT';

  const buildA4Html = () => {
    if (!invoice) return '';
    return renderInvoiceStatementA4Html({
      invoice,
      partyName,
      partyPhone: invoice.partyPhone || party?.phone,
      partyAddress: invoice.partyAddress || party?.address,
      hideFinancialColumns,
      title: AR_INVOICE_STATEMENT.printTitle,
      subtitle: AR_INVOICE_STATEMENT.printSubtitle,
      isDraft: isDraftStatement,
    });
  };

  const defaultPdfFileName = invoice
    ? `${buildInvoiceStatementFileName(
      partyName || (invoice.type === 'purchase' ? t('fileName.supplierFallback') : t('fileName.customerFallback')),
      displayStoredInvoiceNo(invoice.invoiceNumber).replace(/[<>:"/\\|?*]/g, '_').trim(),
    )}.pdf`
    : `${t('fileName.statementFallback')}.pdf`;

  const handlePrint = async () => {
    if (!invoice) return;
    setPreviewOpen(true);
    return;
    if (window.fabricApp?.isElectron) {
      setPrinting(true);
      try {
        const html = renderInvoiceStatementA4Html({
          invoice,
          partyName,
          partyPhone: invoice.partyPhone || party?.phone,
          partyAddress: invoice.partyAddress || party?.address,
          hideFinancialColumns,
          title: AR_INVOICE_STATEMENT.printTitle,
          subtitle: AR_INVOICE_STATEMENT.printSubtitle,
          isDraft: isDraftStatement,
        });
        const settings = await window.fabricApp.getSettings();
        const result = await window.fabricApp.printHtml(html, {
          pageSize: 'A4',
          silent: Boolean(settings.silentA4PrintingEnabled),
          printerName: settings.defaultA4PrinterName ?? undefined,
          printBackground: true,
        });
        if (result.ok) {
          showToast({ type: 'success', message: t('toast.printSentSuccess') });
        } else {
          showToast({ type: 'error', message: result.error || t('toast.printFailed') });
        }
      } catch (err) {
        showToast({ type: 'error', message: err instanceof Error ? err.message : t('toast.printFailed') });
      } finally {
        setPrinting(false);
      }
      return;
    }
    window.print();
  };

  const handleExportPdf = async () => {
    if (!invoice) return;
    setExportingPdf(true);
    try {
      const defaultFileName = pdfFileStem(defaultPdfFileName);
      const html = buildA4Html();

      const useElectronPdf =
        window.fabricApp?.isElectron === true && typeof window.fabricApp.printToPdf === 'function';

      if (useElectronPdf) {
        const result = await window.fabricApp!.printToPdf(html, {
          pageSize: 'A4',
          defaultFileName,
          margins: { ...ELECTRON_A4_EMBEDDED_MARGINS },
        });
        if (result.ok) {
          showToast({ type: 'success', message: t('toast.pdfSaved', { filePath: result.filePath }) });
        } else {
          showToast({ type: 'error', message: result.error || t('toast.pdfSaveCancelled') });
        }
        return;
      }

      await exportPrintHtmlToPdf(html, defaultFileName);
      showToast({ type: 'success', message: t('toast.pdfExportSuccess') });
    } catch (err) {
      showToast({ type: 'error', message: err instanceof Error ? err.message : t('toast.pdfExportFailed') });
    } finally {
      setExportingPdf(false);
    }
  };

  const handleShareWhatsApp = () => {
    if (!invoice) return;
    const text = i18n.t(hideFinancialColumns ? 'whatsapp.invoiceShareTextNoAmount' : 'whatsapp.invoiceShareText', {
      ns: 'terminology',
      invoiceNo: displayStoredInvoiceNo(invoice.invoiceNumber),
      date: invoice.date,
      total: formatMoney(invoice.totalAmount, currency),
    });
    window.open(`https://wa.me/?text=${text}`, '_blank');
  };

  const quantityText = (meters: number, kg: number, unit: 'meter' | 'kg') => (
    <><bdi dir="ltr" className="tabular-nums">{formatNumber(unit === 'kg' ? kg : meters)}</bdi> {t(unit === 'kg' ? 'unit.kg' : 'unit.meter')}</>
  );
  const noteField = (item: Invoice['items'][number], className: string) => (item.lineId && notesEditable ? (
    <input
      type="text" maxLength={300} dir="auto" aria-label={`ملاحظة ${item.barcode ?? ''}`} placeholder="مثل: موديل القص"
      value={noteDraft[item.lineId] ?? item.note ?? ''}
      onChange={(e) => setNoteDraft((d) => ({ ...d, [item.lineId as string]: e.target.value }))}
      className={`w-full rounded border border-slate-200 px-1.5 py-1 ${className}`}
    />
  ) : (item.note || ''));

  const { totals } = summary;
  const soldReturned = (sold: string, returned: string) => t('figures.soldReturned', { sold, returned });
  const figures = [
    { label: t('figures.rolls'), value: String(totals.netRollCount), hint: totals.returnedRollCount > 0 ? soldReturned(String(totals.rollCount), String(totals.returnedRollCount)) : '' },
    { label: t('figures.meters'), value: formatNumber(totals.netMeters), hint: totals.returnedMeters > 0 ? soldReturned(formatNumber(totals.totalMeters), formatNumber(totals.returnedMeters)) : '' },
    { label: t('figures.kilos'), value: formatNumber(totals.netKg ?? totals.totalKg), hint: (totals.returnedKg ?? 0) > 0 ? soldReturned(formatNumber(totals.totalKg), formatNumber(totals.returnedKg ?? 0)) : '' },
    ...(invoice && !hideFinancialColumns ? [
      { label: t('settlement.invoiceTotal'), value: formatMoney(invoice.totalAmount, currency), hint: '' },
      { label: t('settlement.remaining'), value: formatMoney(invoice.remainingAmount ?? 0, currency), hint: '' },
    ] : []),
  ];

  const shareItems: RowActionItem[] = invoice ? [
    { key: 'print', label: t('actions.print'), icon: Printer, onClick: () => void handlePrint(), testId: 'statement-print' },
    { key: 'pdf', label: t('actions.savePdf'), icon: FileText, disabled: exportingPdf, onClick: () => void handleExportPdf(), testId: 'statement-pdf' },
    { key: 'excel', label: t('actions.exportExcel'), icon: FileSpreadsheet, onClick: () => exportHtmlToExcel(buildA4Html(), pdfFileStem(defaultPdfFileName), 'كشف'), testId: 'export-excel' },
    { key: 'whatsapp', label: t('actions.whatsapp'), icon: MessageCircle, onClick: handleShareWhatsApp, testId: 'statement-whatsapp' },
    ...(documentStatus === 'CONFIRMED' || documentStatus === 'DRAFT'
      ? [{ key: 'telegram', label: documentStatus === 'DRAFT' ? t('actions.sendTelegramDraft') : t('actions.sendTelegram'), icon: Send, disabled: telegramBusy, onClick: () => void handleSendTelegram(), testId: 'statement-telegram' }]
      : []),
  ] : [];
  const picker = (
    <StatementInvoicePicker
      showAmount={canSeeAmountsOf}
      rows={filteredInvoices}
      loading={allInvoicesLoading || (serverSearchLoading && filteredInvoices.length === 0)}
      search={searchId}
      onSearch={(value) => { setSearchId(value); lastInvoiceStatementSearchTerm = value; }}
      onSubmit={(e) => void handleSearch(e)}
      onPick={openStatement}
      currentId={currentId}
    />
  );

  if (apiLoading && id) {
    return (
      <div className="max-w-7xl mx-auto p-6 text-center text-slate-600">{t('loading.invoice')}</div>
    );
  }

  if (!invoice && id && !apiLoading) {
    return (
      <div className="max-w-7xl mx-auto p-6 text-center">
        <h2 className="text-2xl font-bold text-slate-800">{t('notFound.title')}</h2>
        <button onClick={() => navigate(-1)} className="mt-4 text-indigo-600 hover:underline">{t('notFound.back')}</button>
      </div>
    );
  }

  return (
    <div className="max-w-6xl mx-auto space-y-6 print:m-0 print:p-0 print:max-w-none">
      <A4PreviewModal
        open={previewOpen}
        title={t('preview.title')}
        html={buildA4Html()}
        pageSize="A4"
        fixedPageLayout
        defaultFileName={defaultPdfFileName}
        onClose={() => setPreviewOpen(false)}
        onPrinted={() => setPreviewOpen(false)}
        onExported={() => setPreviewOpen(false)}
      />
      <div className="flex flex-wrap items-center gap-3 print:hidden">
        <button type="button" onClick={() => navigate(-1)} aria-label={t('notFound.back')} className="shrink-0 rounded-[9px] border border-[#E5E3EB] bg-white p-2.5 text-[#68657A] transition hover:bg-[#F8F8FA]">
          <ArrowRight className="h-5 w-5 ltr:rotate-180" />
        </button>
        <div className="min-w-0 flex-1">
          <h2 className="break-words text-xl font-bold leading-tight text-[#242333] sm:text-2xl">
            {t('page.title')} {invoice && <bdi dir="ltr" className="whitespace-nowrap text-[#54349A]">{displayStoredInvoiceNo(invoice.invoiceNumber)}</bdi>}
          </h2>
          {invoice && <p className="mt-0.5 break-words text-sm text-[#68657A]"><bdi>{partyName}</bdi> · <bdi dir="ltr">{invoice.date}</bdi></p>}
        </div>
        {invoice && (
          <div className="flex w-full flex-wrap gap-2 sm:w-auto">
            <button type="button" data-testid="statement-pick" onClick={() => setPickerOpen(true)} className={`${SECONDARY_BTN} flex-1 sm:flex-none`}>
              <ListFilter className="h-4 w-4" /> {t('picker.open')}
            </button>
            {canSeeAmounts && (
              <button
                type="button"
                data-testid="statement-amounts"
                aria-pressed={hideFinancialColumns}
                onClick={() => setAmountsHidden((value) => !value)}
                className={hideFinancialColumns ? `${SECONDARY_BTN} flex-1 border-amber-300 bg-amber-50 text-amber-800 sm:flex-none` : `${SECONDARY_BTN} flex-1 sm:flex-none`}
              >
                {hideFinancialColumns ? <Eye className="h-4 w-4" /> : <EyeOff className="h-4 w-4" />}
                {hideFinancialColumns ? t('actions.showAmounts') : t('actions.hideAmounts')}
              </button>
            )}
            <RowActionsMenu
              testId="statement-share-menu"
              ariaLabel={t('actions.shareMenu')}
              label={<>{exportingPdf ? t('actions.exporting') : telegramBusy ? t('actions.sending') : t('actions.shareMenu')} <ChevronDown className="h-4 w-4" /></>}
              header={(
                <>
                  <span className="block font-bold text-[#242333]"><bdi dir="ltr">{displayStoredInvoiceNo(invoice.invoiceNumber)}</bdi> · <bdi>{partyName}</bdi></span>
                  <span className={hideFinancialColumns ? 'font-bold text-amber-800' : ''}>{t(hideFinancialColumns ? 'share.withoutAmounts' : 'share.withAmounts')}</span>
                </>
              )}
              items={shareItems}
            />
          </div>
        )}
      </div>

      {pickerOpen && (
        <StatementInvoiceDrawer onClose={() => setPickerOpen(false)}>
          {picker}
        </StatementInvoiceDrawer>
      )}
      {!invoice && <section className="rounded-xl border border-[#E5E3EB] bg-white p-3.5 print:hidden">{picker}</section>}

      {invoice ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#E5E3EB] bg-white p-3.5 print:hidden" data-testid="statement-status">
            <span className={`rounded-md px-2.5 py-1 text-sm font-bold ${documentStatus === 'DRAFT' ? 'bg-amber-100 text-amber-900' : documentStatus === 'CONFIRMED' ? 'bg-emerald-100 text-emerald-900' : 'bg-slate-200 text-slate-700'}`}>
              {documentStatus === 'DRAFT' ? t('statusBar.draftBadge') : documentStatus === 'CONFIRMED' ? t('statusBar.confirmedBadge') : t('statusBar.voidedBadge')}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {(documentStatus === 'DRAFT' || (documentStatus === 'CONFIRMED' && invoice.type === 'sale')) && draftEditPath ? (
                <Link to={draftEditPath} className={SECONDARY_BTN}>{documentStatus === 'DRAFT' ? t('statusBar.editDraft') : t('statusBar.editInvoice')}</Link>
              ) : null}
              {documentStatus === 'DRAFT' && Number(invoice.paidAmount ?? 0) > 1e-4 ? (
                <select
                  value={confirmCashboxId}
                  aria-label={t('statusBar.chooseCashboxOption')}
                  onChange={(e) => setConfirmCashboxId(e.target.value)}
                  className="min-h-11 rounded-[9px] border border-[#E5E3EB] bg-white px-3 text-sm text-[#242333] focus:border-[#54349A] focus:outline-none"
                >
                  <option value="">{t('statusBar.chooseCashboxOption')}</option>
                  {cashboxOptions.map((box) => (
                    <option key={box.id} value={box.id}>
                      {box.name} ({box.code})
                    </option>
                  ))}
                </select>
              ) : null}
              {documentStatus === 'DRAFT' ? (
                <button
                  type="button"
                  disabled={invoiceActionBusy}
                  onClick={() => void handleStatementConfirmDraft()}
                  className="min-h-11 rounded-[9px] bg-[#54349A] px-4 text-sm font-bold text-white transition hover:bg-[#462A84] disabled:opacity-50"
                >
                  {t('statusBar.confirmInvoice')}
                </button>
              ) : null}
              {documentStatus === 'DRAFT' || documentStatus === 'CONFIRMED' ? (
                <RowActionsMenu
                  testId="statement-more"
                  ariaLabel={t('statusBar.actionsLabel')}
                  items={[documentStatus === 'DRAFT'
                    ? { key: 'delete', label: t('statusBar.deleteDraft'), icon: Trash2, danger: true, disabled: invoiceActionBusy, onClick: () => void handleStatementDeleteDraft() }
                    : { key: 'void', label: t('statusBar.voidInvoice'), icon: Ban, danger: true, disabled: invoiceActionBusy, onClick: () => void handleStatementVoid() }]}
                />
              ) : null}
            </div>
          </div>

          <dl className="grid grid-cols-2 gap-2 print:hidden sm:grid-cols-3 lg:grid-cols-5" data-testid="statement-figures">
            {figures.map((f) => (
              <div key={f.label} className="rounded-xl border border-[#E5E3EB] bg-white px-3 py-2">
                <dt className="text-xs font-bold text-[#68657A]">{f.label}</dt>
                <dd className="text-xl font-extrabold text-[#242333]"><bdi dir="ltr" className="tabular-nums">{f.value}</bdi></dd>
                {f.hint && <dd className="text-xs font-bold text-rose-700">{f.hint}</dd>}
              </div>
            ))}
          </dl>

          <div className="bg-white p-3.5 sm:p-8 rounded-xl border border-slate-200 shadow-sm print:border-none print:shadow-none print:p-0 print:text-[11px]" dir="rtl">
          <header className="flex justify-between items-start gap-3 border-b-2 border-slate-900 pb-5 mb-5">
            <div className="flex items-start gap-4">
              <div className="hidden w-14 h-14 rounded-lg sm:flex bg-slate-900 text-white items-center justify-center font-black text-xl">ERP</div>
              <div>
                <h1 className="text-2xl font-black text-slate-950">{AR_INVOICE_STATEMENT.printTitle}</h1>
                <p className="text-sm text-slate-600">{AR_INVOICE_STATEMENT.printSubtitle}</p>
              </div>
            </div>
            <div className="text-right space-y-1">
              <QRCodeSVG value={hideFinancialColumns ? `INV:${invoice.id}` : `INV:${invoice.id}|AMT:${invoice.totalAmount}`} size={68} level="M" />
              <p className="text-xs font-mono text-slate-500">{displayStoredInvoiceNo(invoice.invoiceNumber)}</p>
            </div>
          </header>

          <section className="mb-4 text-sm">
            <div className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-2 pb-2">
              <InfoBox label={AR_INVOICE_STATEMENT.customerSupplier} value={partyName} />
              <InfoBox label={AR_INVOICE_STATEMENT.serialInvoiceNo} value={displayStoredInvoiceNo(invoice.invoiceNumber)} />
              <InfoBox label={AR_INVOICE_STATEMENT.date} value={invoice.date} />
              <InfoBox label={AR_INVOICE_STATEMENT.currency} value={currency} />
              <InfoBox label={AR_INVOICE_STATEMENT.warehouse} value={invoice.warehouse || '-'} />
              <InfoBox label={t('info.documentStatus')} value={arDocumentStatus(documentStatus)} />
              {!hideFinancialColumns && (
                <>
                  <InfoBox
                    label={t('info.exchangeRateToUsd')}
                    value={currency === 'USD' ? '1' : exchangeRateToUsd > 0 ? formatRate(exchangeRateToUsd) : '—'}
                  />
                  <InfoBox label={t('info.paymentStatus')} value={arInvoicePaymentStatusCode(paymentCode)} />
                  <InfoBox label={AR_INVOICE_STATEMENT.saleTerms} value={arSaleTermsFromInvoice(invoice)} />
                </>
              )}
            </div>
            {invoice.notes?.trim() ? (
              <div className="mt-2 border border-slate-200 bg-slate-50 rounded-lg px-3 py-2 text-xs text-slate-700">
                <span className="font-bold text-slate-600">{AR_INVOICE_STATEMENT.notes}:</span> {invoice.notes.trim()}
              </div>
            ) : null}
          </section>

          {notesEditable && (
            <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
              <span className="text-slate-500">ملاحظات الأسطر (مثل رقم موديل القص) تظهر في الفاتورة المطبوعة وتُحفظ حتى بعد الاعتماد.</span>
              <button type="button" disabled={savingNotes || !changedNotes.length} onClick={() => void handleSaveLineNotes()}
                className="rounded-lg bg-indigo-700 px-3 py-1.5 font-bold text-white disabled:opacity-40">{savingNotes ? 'جارٍ الحفظ…' : `حفظ الملاحظات${changedNotes.length ? ` (${changedNotes.length})` : ''}`}</button>
            </div>
          )}
          <section className="space-y-3 print:hidden sm:hidden" data-testid="statement-cards">
            {rowsByGroup.map(({ group, rows }) => (
              <div key={`${group.materialName}-${group.designCode}-${group.unit}-${group.pricePerMeter}`} className="overflow-hidden rounded-lg border border-[#E5E3EB]">
                <div className="bg-[#F1EDFA] px-3 py-2">
                  <div className="break-words font-extrabold text-[#242333]"><bdi>{group.materialName} <bdi dir="ltr">{group.designCode}</bdi></bdi></div>
                  <div className="flex flex-wrap justify-between gap-x-3 text-sm font-bold text-[#54349A]">
                    <span>{t('groupHeader.rollsCount', { count: group.netRollCount })} · {quantityText(group.netMeters, group.netKg ?? group.totalKg, group.unit)}</span>
                    {!hideFinancialColumns && <bdi dir="ltr">{formatMoney(group.totalAmount, currency)}</bdi>}
                  </div>
                </div>
                <ul className="divide-y divide-[#E5E3EB]">
                  {rows.map((item, index) => {
                    const quantity = statementQuantity(item);
                    return (
                      <li key={item.lineId ?? `${item.barcode}-${index}`} className={`px-3 py-2 ${isLineReturned(item.returnedQuantity) ? 'bg-rose-50 text-rose-700' : ''}`}>
                        <div className="flex justify-between gap-3">
                          <span className="min-w-0 break-words font-bold"><bdi>{item.colorName || '—'} <bdi dir="ltr">{item.colorCode}</bdi></bdi>{isLineReturned(item.returnedQuantity) && ` (${t('returnBadge.returned')})`}</span>
                          <span className="shrink-0 whitespace-nowrap font-extrabold">{quantityText(quantity.meters, quantity.kg, item.unitType === 'kg' ? 'kg' : 'meter')}</span>
                        </div>
                        <div className="flex justify-between gap-3 text-sm text-[#68657A]">
                          <bdi dir="ltr">{item.barcode || '—'}</bdi>
                          {!hideFinancialColumns && <bdi dir="ltr" className="font-bold">{formatMoney(item.total, currency)}</bdi>}
                        </div>
                        {noteField(item, 'mt-1.5 min-h-11 text-base')}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
            {invoice.items.length === 0 && <p className="py-6 text-center text-slate-500">{AR_INVOICE_STATEMENT.noInvoiceLines}</p>}
          </section>
          <section className="mb-6 hidden overflow-x-auto print:block sm:block">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-slate-900 text-white">
                  <th className="p-2 border border-slate-700">{AR_INVOICE_STATEMENT.fabricMaterial}</th>
                  <th className="p-2 border border-slate-700">{AR_INVOICE_STATEMENT.design}</th>
                  <th className="p-2 border border-slate-700">{AR_INVOICE_STATEMENT.rollNo}</th>
                  <th className="p-2 border border-slate-700">{AR_INVOICE_STATEMENT.barcode}</th>
                  <th className="p-2 border border-slate-700">{AR_INVOICE_STATEMENT.colorCode}</th>
                  <th className="p-2 border border-slate-700">{AR_INVOICE_STATEMENT.colorName}</th>
                  <th className="p-2 border border-slate-700 text-right">{AR_INVOICE_STATEMENT.meters}</th>
                  <th className="p-2 border border-slate-700 text-right">{AR_INVOICE_STATEMENT.kg}</th>
                  {!hideFinancialColumns && <th className="p-2 border border-slate-700 text-right">{AR_INVOICE_STATEMENT.pricePerM}</th>}
                  {!hideFinancialColumns && <th className="p-2 border border-slate-700 text-right">{AR_INVOICE_STATEMENT.total}</th>}
                  <th className="p-2 border border-slate-700 min-w-[160px]">ملاحظات</th>
                </tr>
              </thead>
              <tbody>
                {rowsByGroup.map(({ group, rows }) => (
                  <React.Fragment key={`${group.materialName}-${group.designCode}-${group.unit}-${group.pricePerMeter}`}>
                    <tr className="bg-slate-100">
                      <td colSpan={hideFinancialColumns ? 9 : 11} className="p-2 border border-slate-300 font-black">
                        {group.materialName} | {group.designCode} | {t('groupHeader.colorsCount', { count: group.colorCount })}
                      </td>
                    </tr>
                    {rows.map((item, index) => {
                      const returned = isLineReturned(item.returnedQuantity);
                      return (
                      <tr key={`${item.rollNumber || item.barcode || index}`} className={returned ? 'bg-rose-50 text-rose-700' : 'odd:bg-white even:bg-slate-50'}>
                        <td className="p-2 border border-slate-200 font-medium">
                          {item.materialName || item.fabricName || 'غير محدد'}
                          {returned && <span className="ml-1 text-[10px] font-black">({t('returnBadge.returned')})</span>}
                        </td>
                        <td className="p-2 border border-slate-200 font-mono">{item.designCode || 'غير محدد'}</td>
                        <td className="p-2 border border-slate-200 font-mono">{item.rollNo || item.rollNumber || '-'}</td>
                        <td className="p-2 border border-slate-200 font-mono">{item.barcode || '-'}</td>
                        <td className="p-2 border border-slate-200 font-mono">{item.colorCode || '-'}</td>
                        <td className="p-2 border border-slate-200">{item.colorName || '-'}</td>
                        <td className="p-2 border border-slate-200 text-right font-mono">{formatNumber(statementQuantity(item).meters)}</td>
                        <td className="p-2 border border-slate-200 text-right font-mono">{formatNumber(statementQuantity(item).kg)}</td>
                        {!hideFinancialColumns && <td className="p-2 border border-slate-200 text-right font-mono">{formatMoney(item.unitPrice, currency)}</td>}
                        {!hideFinancialColumns && <td className="p-2 border border-slate-200 text-right font-bold font-mono">{formatMoney(item.total, currency)}</td>}
                        <td className="p-1 border border-slate-200">
                          {noteField(item, 'text-xs')}
                        </td>
                      </tr>
                      );
                    })}
                    <tr className="bg-indigo-50 text-indigo-950 font-black">
                      <td colSpan={6} className="p-2 border border-indigo-100 text-right">
                        <div>{AR_INVOICE_STATEMENT.subtotalRow}</div>
                        <div className="font-normal text-[11px] mt-0.5">
                          {t('returnBadge.soldReturnedNet', { sold: group.rollCount, returned: group.returnedRollCount, net: group.netRollCount })}
                        </div>
                      </td>
                      <td className="p-2 border border-indigo-100 text-right font-mono">
                        {formatNumber(group.netMeters)}
                        {group.returnedMeters > 0 && (
                          <div className="font-normal text-[10px] text-rose-600">
                            {t('returnBadge.grossMinusReturned', { gross: formatNumber(group.totalMeters), returned: formatNumber(group.returnedMeters) })}
                          </div>
                        )}
                      </td>
                      <td className="p-2 border border-indigo-100 text-right font-mono">
                        {formatNumber(group.netKg ?? group.totalKg)}
                        {(group.returnedKg ?? 0) > 0 && (
                          <div className="font-normal text-[10px] text-rose-600">
                            {t('returnBadge.grossMinusReturned', { gross: formatNumber(group.totalKg), returned: formatNumber(group.returnedKg ?? 0) })}
                          </div>
                        )}
                      </td>
                      {!hideFinancialColumns && <td className="p-2 border border-indigo-100 text-right font-mono">{t('groupHeader.rollsCount', { count: group.rollCount })}</td>}
                      {!hideFinancialColumns && <td className="p-2 border border-indigo-100 text-right font-mono">{formatMoney(group.totalAmount, currency)}</td>}
                      <td className="p-2 border border-indigo-100" />
                    </tr>
                  </React.Fragment>
                ))}
                {invoice.items.length === 0 && (
                  <tr>
                    <td colSpan={hideFinancialColumns ? 9 : 11} className="p-6 text-center text-slate-500 bg-slate-50">{AR_INVOICE_STATEMENT.noInvoiceLines}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </section>

          <footer className="space-y-5">
            <section className="hidden overflow-x-auto print:block sm:block">
              <h3 className="text-lg font-black text-slate-950 mb-2">{AR_INVOICE_STATEMENT.invoicePackingSummary}</h3>
              <table className="w-full text-right border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-100 text-slate-700">
                    <th className="p-2 border border-slate-200">{t('packingSummary.colMaterial')}</th>
                    <th className="p-2 border border-slate-200">{t('packingSummary.colDesignCode')}</th>
                    <th className="p-2 border border-slate-200 text-right">{t('packingSummary.colColorsCount')}</th>
                    <th className="p-2 border border-slate-200 text-right">{t('packingSummary.colRollsCount')}</th>
                    <th className="p-2 border border-slate-200 text-right">{t('packingSummary.colTotalMeters')}</th>
                    {!hideFinancialColumns && <th className="p-2 border border-slate-200 text-right">{summary.totals.soldKg > 0 ? 'السعر (للوحدة)' : t('packingSummary.colPricePerMeter')}</th>}
                    {!hideFinancialColumns && <th className="p-2 border border-slate-200 text-right">{t('packingSummary.colTotal', { currency })}</th>}
                    <th className="p-2 border border-slate-200 text-right">{t('packingSummary.colTotalWeight')}</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.groups.map((group) => (
                    <tr key={`${group.materialName}-${group.designCode}-${group.pricePerMeter}`}>
                      <td className="p-2 border border-slate-200 font-bold">{group.materialName}</td>
                      <td className="p-2 border border-slate-200 font-mono">{group.designCode}</td>
                      <td className="p-2 border border-slate-200 text-right">{group.colorCount}</td>
                      <td className="p-2 border border-slate-200 text-right">
                        {group.netRollCount}
                        {group.returnedRollCount > 0 && (
                          <div className="font-normal text-[10px] text-rose-600">
                            {t('returnBadge.soldReturnedNet', { sold: group.rollCount, returned: group.returnedRollCount, net: group.netRollCount })}
                          </div>
                        )}
                      </td>
                      <td className="p-2 border border-slate-200 text-right font-mono">
                        {formatNumber(group.netMeters)}
                        {group.returnedMeters > 0 && (
                          <div className="font-normal text-[10px] text-rose-600">
                            {t('returnBadge.grossMinusReturned', { gross: formatNumber(group.totalMeters), returned: formatNumber(group.returnedMeters) })}
                          </div>
                        )}
                      </td>
                      {!hideFinancialColumns && <td className="p-2 border border-slate-200 text-right font-mono">{formatMoney(group.pricePerMeter, currency)}{summary.totals.soldKg > 0 && <span className="text-[10px] text-slate-500" data-testid="price-unit"> / {group.unit === 'kg' ? 'كغ' : 'م'}</span>}</td>}
                      {!hideFinancialColumns && <td className="p-2 border border-slate-200 text-right font-bold font-mono">{formatMoney(group.totalAmount, currency)}</td>}
                      <td className="p-2 border border-slate-200 text-right font-mono">
                        {formatNumber(group.netKg ?? group.totalKg)}
                        {(group.returnedKg ?? 0) > 0 && (
                          <div className="font-normal text-[10px] text-rose-600">
                            {t('returnBadge.grossMinusReturned', { gross: formatNumber(group.totalKg), returned: formatNumber(group.returnedKg ?? 0) })}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                  <tr className="bg-slate-900 text-white font-black">
                    <td className="p-2 border border-slate-700" colSpan={3}>{AR_INVOICE_STATEMENT.grandTotals}</td>
                    <td className="p-2 border border-slate-700 text-right">
                      {summary.totals.netRollCount}
                      {summary.totals.returnedRollCount > 0 && (
                        <div className="font-normal text-[10px] text-rose-300">
                          {t('returnBadge.soldReturnedNet', { sold: summary.totals.rollCount, returned: summary.totals.returnedRollCount, net: summary.totals.netRollCount })}
                        </div>
                      )}
                    </td>
                    <td className="p-2 border border-slate-700 text-right font-mono">
                      {formatNumber(summary.totals.netMeters)}
                      {summary.totals.returnedMeters > 0 && (
                        <div className="font-normal text-[10px] text-rose-300">
                          {t('returnBadge.grossMinusReturned', { gross: formatNumber(summary.totals.totalMeters), returned: formatNumber(summary.totals.returnedMeters) })}
                        </div>
                      )}
                    </td>
                    {!hideFinancialColumns && <td className="p-2 border border-slate-700 text-right">{t('packingSummary.groupsCount', { count: summary.totals.groupCount })}</td>}
                    {!hideFinancialColumns && (
                      <td className="p-2 border border-slate-700 text-right font-mono">
                        {formatMoney(financialTotals?.subtotal ?? summary.totals.totalAmount, currency)}
                      </td>
                    )}
                    <td className="p-2 border border-slate-700 text-right font-mono">
                      {formatNumber(summary.totals.netKg ?? summary.totals.totalKg)}
                      {(summary.totals.returnedKg ?? 0) > 0 && (
                        <div className="font-normal text-[10px] text-rose-300">
                          {t('returnBadge.grossMinusReturned', { gross: formatNumber(summary.totals.totalKg), returned: formatNumber(summary.totals.returnedKg ?? 0) })}
                        </div>
                      )}
                    </td>
                  </tr>
                </tbody>
              </table>
            </section>

            {!hideFinancialColumns && financialTotals && (
              <section className="rounded-lg border border-slate-200 bg-white p-4" dir="rtl">
                <h3 className="text-lg font-black text-slate-950 mb-3">{t('amountsSummary.title')}</h3>
                <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm max-w-xl">
                  {financialTotals.discount > 0 && (
                    <div className="flex justify-between gap-4 border-b border-slate-100 pb-2">
                      <dt className="text-slate-600">{t('amountsSummary.subtotalBeforeDiscount')}</dt>
                      <dd className="font-mono font-bold">{formatMoney(financialTotals.subtotal, currency)}</dd>
                    </div>
                  )}
                  {financialTotals.discount > 0 && (
                    <div className="flex justify-between gap-4 border-b border-slate-100 pb-2">
                      <dt className="text-slate-600">{t('amountsSummary.discount')}</dt>
                      <dd className="font-mono font-bold text-rose-700">−{formatMoney(financialTotals.discount, currency)}</dd>
                    </div>
                  )}
                  {financialTotals.tax > 0 && (
                    <div className="flex justify-between gap-4 border-b border-slate-100 pb-2">
                      <dt className="text-slate-600">{t('amountsSummary.tax')}</dt>
                      <dd className="font-mono font-bold">{formatMoney(financialTotals.tax, currency)}</dd>
                    </div>
                  )}
                  <div className="flex justify-between gap-4 border-b border-slate-200 pb-2">
                    <dt className="font-black text-slate-900">{t('amountsSummary.finalTotal')}</dt>
                    <dd className="font-mono font-black text-slate-900">{formatMoney(financialTotals.total, currency)}</dd>
                  </div>
                </dl>
              </section>
            )}

            {!hideFinancialColumns && (
              <section className="rounded-lg border border-slate-200 bg-slate-50 p-4" dir="rtl">
                <h3 className="text-lg font-black text-slate-950 mb-3">{t('settlement.title')}</h3>
                <dl className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-sm">
                  <div>
                    <dt className="text-[10px] font-bold text-slate-500 uppercase tracking-wide">{t('settlement.invoiceTotal')}</dt>
                    <dd className="mt-1 font-mono font-black text-slate-900">{formatMoney(invoice.totalAmount, currency)}</dd>
                  </div>
                  <div>
                    <dt className="text-[10px] font-bold text-slate-500 uppercase tracking-wide">{t('settlement.paid')}</dt>
                    <dd className="mt-1 font-mono font-black text-emerald-800">{formatMoney(invoice.paidAmount ?? 0, currency)}</dd>
                  </div>
                  <div>
                    <dt className="text-[10px] font-bold text-slate-500 uppercase tracking-wide">{t('settlement.remaining')}</dt>
                    <dd className="mt-1 font-mono font-black text-amber-900">{formatMoney(invoice.remainingAmount ?? 0, currency)}</dd>
                  </div>
                  {currency !== 'USD' && (
                    <>
                      <div>
                        <dt className="text-[10px] font-bold text-slate-500 uppercase tracking-wide">{t('settlement.invoiceTotalUsd')}</dt>
                        <dd className="mt-1 font-mono font-black text-slate-900">
                          {totalAmountUsd != null ? formatMoney(totalAmountUsd, 'USD') : '—'}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[10px] font-bold text-slate-500 uppercase tracking-wide">{t('settlement.paidUsd')}</dt>
                        <dd className="mt-1 font-mono font-black text-emerald-800">
                          {paidAmountUsd != null ? formatMoney(paidAmountUsd, 'USD') : '—'}
                        </dd>
                      </div>
                      <div>
                        <dt className="text-[10px] font-bold text-slate-500 uppercase tracking-wide">{t('settlement.remainingUsd')}</dt>
                        <dd className="mt-1 font-mono font-black text-amber-900">
                          {remainingAmountUsd != null ? formatMoney(remainingAmountUsd, 'USD') : '—'}
                        </dd>
                      </div>
                    </>
                  )}
                </dl>
              </section>
            )}

            <section className="grid grid-cols-3 gap-4 pt-6">
              <SignatureBox label={AR_INVOICE_STATEMENT.preparedBy} />
              <SignatureBox label={AR_INVOICE_STATEMENT.deliveredBy} />
              <SignatureBox label={AR_INVOICE_STATEMENT.receivedBy} />
            </section>
          </footer>
        </div>
        </>
      ) : null}
    </div>
  );
};

const InfoBox = ({ label, value }: { label: string; value: string }) => (
  <div className="border border-slate-200 bg-slate-50 px-3 py-2 rounded-lg min-w-0">
    <div className="text-[10px] font-bold text-slate-500 tracking-wide">{label}</div>
    <div className="mt-0.5 font-bold text-slate-900 text-xs break-words">{value}</div>
  </div>
);

const SignatureBox = ({ label }: { label: string }) => (
  <div className="border-t-2 border-slate-900 pt-2 min-h-16">
    <div className="text-xs font-black text-slate-700">{label}</div>
  </div>
);
