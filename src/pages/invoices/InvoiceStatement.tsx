import { statementQuantity } from '../../lib/invoiceKgLine';
import { exportHtmlToExcel } from '../../lib/excelExport';
import { ExportExcelButton } from '../../components/common/ExportExcelButton';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import i18n from '../../i18n/config';
import { useTranslation } from 'react-i18next';
import { useStore } from '../../store/useStore';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { Printer, Share2, FileText, ArrowRight } from 'lucide-react';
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
import { listCashboxes } from '../../lib/api/cashboxesApi';
import { TelegramSendButton } from '../../components/telegram/TelegramSendButton';
import { sendTelegramInvoiceFromSavedInvoice } from '../../lib/telegramInvoice';

const formatNumber = (value: number) => value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const formatMoney = (value: number, currency: string) => `${formatNumber(value)} ${currency || 'USD'}`;
const formatRate = (value: number) => value.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 6 });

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
  const [searchId, setSearchId] = useState(id || lastInvoiceStatementSearchTerm);
  const [hideFinancialColumns, setHideFinancialColumns] = useState(false);
  const [apiInvoice, setApiInvoice] = useState<Invoice | null>(null);
  const [apiLoading, setApiLoading] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [exportingPdf, setExportingPdf] = useState(false);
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

  useEffect(() => {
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
  }, [mapStatementRow]);

  useEffect(() => {
    const rawTerm = String(searchId || '').trim();
    const serverSearch = rawTerm && !uuidRe.test(rawTerm) ? rawTerm : '';
    if (!serverSearch) {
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
  }, [searchId, mapStatementRow]);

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

  const handleSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    const term = searchId.trim();
    if (!term) {
      if (id) navigate('/invoices/statement');
      return;
    }
    if (uuidRe.test(term)) {
      navigate(`/invoices/statement/${term}`);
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
    if (target) {
      navigate(`/invoices/statement/${target.id}`);
    } else if (id) {
      navigate('/invoices/statement');
    }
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
    const text = i18n.t('whatsapp.invoiceShareText', {
      ns: 'terminology',
      invoiceNo: displayStoredInvoiceNo(invoice.invoiceNumber),
      date: invoice.date,
      total: formatMoney(invoice.totalAmount, currency),
    });
    window.open(`https://wa.me/?text=${text}`, '_blank');
  };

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
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 print:hidden border-b border-slate-200 pb-4">
        <div className="flex items-center gap-4">
          <button onClick={() => navigate(-1)} className="p-2 bg-white border border-slate-200 rounded-lg text-slate-600 hover:bg-slate-50 transition">
            <ArrowRight className="w-5 h-5" />
          </button>
          <div>
            <h2 className="text-2xl font-bold text-slate-900">{t('page.title')}</h2>
            <p className="text-slate-500 mt-1">{t('page.subtitle')}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <form onSubmit={handleSearch} className="flex bg-white border border-slate-200 rounded-lg shadow-sm overflow-hidden text-sm">
            <input type="text" placeholder={t('search.placeholder')} value={searchId} onChange={(e) => { setSearchId(e.target.value); lastInvoiceStatementSearchTerm = e.target.value; }} className="px-3 py-2 w-48 outline-none" />
            <button type="submit" className="bg-slate-100 hover:bg-slate-200 px-3 text-slate-700 font-medium border-r border-slate-200 transition">{t('search.submit')}</button>
          </form>

          <button onClick={handleShareWhatsApp} disabled={!invoice} className="bg-emerald-50 text-emerald-700 border border-emerald-200 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-emerald-100 transition shadow-sm font-medium disabled:opacity-50">
            <Share2 className="w-4 h-4" />
            <span className="hidden sm:inline">{t('actions.share')}</span>
          </button>
          {documentStatus === 'CONFIRMED' || documentStatus === 'DRAFT' ? (
            <TelegramSendButton
              size="toolbar"
              label={documentStatus === 'DRAFT' ? t('actions.sendTelegramDraft') : t('actions.sendTelegram')}
              busy={telegramBusy}
              disabled={!invoice}
              onClick={handleSendTelegram}
            />
          ) : null}
          <button
            type="button"
            onClick={() => setHideFinancialColumns((value) => !value)}
            className={`border px-4 py-2 rounded-lg flex items-center gap-2 transition shadow-sm font-medium ${
              hideFinancialColumns
                ? 'bg-amber-50 text-amber-700 border-amber-200 hover:bg-amber-100'
                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
            }`}
          >
            <span className="hidden sm:inline">{hideFinancialColumns ? t('actions.showAmounts') : t('actions.hideAmounts')}</span>
          </button>
          <button
            type="button"
            onClick={() => void handleExportPdf()}
            disabled={!invoice || exportingPdf}
            className="bg-white text-slate-700 border border-slate-200 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-slate-50 transition shadow-sm font-medium disabled:opacity-50"
          >
            <FileText className="w-4 h-4" />
            <span className="hidden sm:inline">{exportingPdf ? t('actions.exporting') : 'PDF'}</span>
          </button>
          <ExportExcelButton disabled={!invoice} onExport={() => exportHtmlToExcel(buildA4Html(), pdfFileStem(defaultPdfFileName), 'كشف')} className="bg-white text-emerald-700 border border-emerald-600 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-emerald-50 transition shadow-sm font-medium disabled:opacity-50" />
          <button onClick={handlePrint} disabled={!invoice} className="bg-indigo-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-700 transition shadow-sm font-medium disabled:opacity-50">
            <Printer className="w-4 h-4" />
            <span className="hidden sm:inline">{printing ? t('actions.printing') : t('actions.print')}</span>
          </button>
        </div>
      </div>

      <section className="print:hidden">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="font-bold text-slate-900">{t('allInvoices.title')}</h3>
            <span className="text-xs text-slate-500 bg-slate-100 px-2 py-0.5 rounded-full" data-testid="invoice-statement-limit-hint">
              آخر 500، استخدم البحث للأقدم
            </span>
          </div>
          <span className="text-xs text-slate-500">{t('allInvoices.resultCount', { count: filteredInvoices.length })}</span>
        </div>
        <div className="overflow-x-auto">
        <table className="w-full text-sm bg-transparent">
          <thead className="text-slate-600 border-b border-slate-200">
            <tr>
              <th className="px-2 py-2 text-right">{t('allInvoices.colType')}</th>
              <th className="px-2 py-2 text-right">{t('allInvoices.colInvoiceNo')}</th>
              <th className="px-2 py-2 text-right">{t('allInvoices.colDate')}</th>
              <th className="px-2 py-2 text-right">{t('allInvoices.colParty')}</th>
              <th className="px-2 py-2 text-right">{t('allInvoices.colTotal')}</th>
              <th className="px-2 py-2 text-right">{t('allInvoices.colAction')}</th>
            </tr>
          </thead>
          <tbody>
            {allInvoicesLoading || (serverSearchLoading && filteredInvoices.length === 0) ? (
              <tr>
                <td colSpan={6} className="px-2 py-6 text-center text-slate-400">{t('allInvoices.loading')}</td>
              </tr>
            ) : filteredInvoices.length === 0 ? (
              <tr>
                <td colSpan={6} className="px-2 py-6 text-center text-slate-400">{t('allInvoices.noResults')}</td>
              </tr>
            ) : (
              filteredInvoices.map((row) => (
                <tr key={row.id} className="border-b border-slate-100">
                  <td className="px-2 py-2">
                    <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-bold ${row.invoiceType === 'sale' ? 'bg-emerald-50 text-emerald-700' : 'bg-indigo-50 text-indigo-700'}`}>
                      {row.invoiceType === 'sale' ? t('allInvoices.typeSale') : t('allInvoices.typePurchase')}
                    </span>
                  </td>
                  <td className="px-2 py-2 font-mono">{row.invoiceNo || '—'}</td>
                  <td className="px-2 py-2">{row.invoiceDate || '—'}</td>
                  <td className="px-2 py-2">{row.partyName || '—'}</td>
                  <td className="px-2 py-2 font-mono">{formatMoney(row.totalAmount || 0, row.currencyCode || 'USD')}</td>
                  <td className="px-2 py-2">
                    <button
                      onClick={() => navigate(`/invoices/statement/${row.id}`)}
                      className="px-2.5 py-1 rounded-lg bg-indigo-50 text-indigo-700 hover:bg-indigo-100 text-xs font-bold"
                    >
                      {t('allInvoices.viewStatement')}
                    </button>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        </div>
      </section>

      {invoice ? (
        <>
          <div
            className="print:hidden rounded-xl border border-slate-200 bg-amber-50/40 px-4 py-3 flex flex-wrap items-center gap-3 justify-between mb-4 shadow-sm"
            dir="rtl"
          >
            <div className="flex flex-wrap items-center gap-2 text-sm text-slate-800">
              <span className="font-bold text-slate-600">{t('statusBar.actionsLabel')}</span>
              {documentStatus === 'DRAFT' ? (
                <span className="text-xs text-amber-900 bg-amber-100 px-2 py-0.5 rounded font-bold">{t('statusBar.draftBadge')}</span>
              ) : null}
              {documentStatus === 'CONFIRMED' ? (
                <span className="text-xs text-emerald-900 bg-emerald-100 px-2 py-0.5 rounded font-bold">{t('statusBar.confirmedBadge')}</span>
              ) : null}
              {documentStatus === 'VOIDED' ? (
                <span className="text-xs text-slate-700 bg-slate-200 px-2 py-0.5 rounded font-bold">{t('statusBar.voidedBadge')}</span>
              ) : null}
            </div>
            <div className="flex flex-wrap gap-2 justify-end">
              {(documentStatus === 'DRAFT' || (documentStatus === 'CONFIRMED' && invoice.type === 'sale')) && draftEditPath ? (
                <Link
                  to={draftEditPath}
                  className="text-amber-900 font-bold bg-amber-100 px-3 py-2 rounded-lg hover:bg-amber-200 transition text-sm"
                >
                  {documentStatus === 'DRAFT' ? t('statusBar.editDraft') : t('statusBar.editInvoice')}
                </Link>
              ) : null}
              {documentStatus === 'DRAFT' && Number(invoice.paidAmount ?? 0) > 1e-4 ? (
                <select
                  value={confirmCashboxId}
                  onChange={(e) => setConfirmCashboxId(e.target.value)}
                  className="bg-white border border-slate-200 rounded-lg px-3 py-2 text-sm text-slate-900 focus:outline-none focus:border-indigo-500"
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
                <>
                  <button
                    type="button"
                    disabled={invoiceActionBusy}
                    onClick={() => void handleStatementConfirmDraft()}
                    className="text-white font-bold bg-indigo-600 px-3 py-2 rounded-lg hover:bg-indigo-700 transition text-sm disabled:opacity-50"
                  >
                    {t('statusBar.confirmInvoice')}
                  </button>
                  <button
                    type="button"
                    disabled={invoiceActionBusy}
                    onClick={() => void handleStatementDeleteDraft()}
                    className="text-rose-900 font-bold bg-rose-100 px-3 py-2 rounded-lg hover:bg-rose-200 transition text-sm disabled:opacity-50"
                  >
                    {t('statusBar.deleteDraft')}
                  </button>
                </>
              ) : null}
              {documentStatus === 'CONFIRMED' ? (
                <button
                  type="button"
                  disabled={invoiceActionBusy}
                  onClick={() => void handleStatementVoid()}
                  className="text-slate-900 font-bold bg-slate-200 px-3 py-2 rounded-lg hover:bg-slate-300 transition text-sm disabled:opacity-50"
                >
                  {t('statusBar.voidInvoice')}
                </button>
              ) : null}
            </div>
          </div>

          <div className="bg-white p-8 rounded-xl border border-slate-200 shadow-sm print:border-none print:shadow-none print:p-0 print:text-[11px]" dir="rtl">
          <header className="flex justify-between items-start border-b-2 border-slate-900 pb-5 mb-5">
            <div className="flex items-start gap-4">
              <div className="w-14 h-14 rounded-lg bg-slate-900 text-white flex items-center justify-center font-black text-xl">ERP</div>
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
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-2 pb-2">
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
          <section className="mb-6">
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
                          {item.lineId && notesEditable ? (
                            <input
                              type="text" maxLength={300} dir="auto" aria-label={`ملاحظة ${item.barcode ?? ''}`} placeholder="مثل: موديل القص"
                              value={noteDraft[item.lineId] ?? item.note ?? ''}
                              onChange={(e) => setNoteDraft((d) => ({ ...d, [item.lineId as string]: e.target.value }))}
                              className="w-full rounded border border-slate-200 px-1.5 py-1 text-xs"
                            />
                          ) : (item.note || '')}
                        </td>
                      </tr>
                      );
                    })}
                    <tr className="bg-indigo-50 text-indigo-950 font-black">
                      <td colSpan={hideFinancialColumns ? 5 : 6} className="p-2 border border-indigo-100 text-right">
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
                      <td className="p-2 border border-indigo-100 text-right font-mono">{t('groupHeader.rollsCount', { count: group.rollCount })}</td>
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
            <section>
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
      ) : (
        <div className="bg-white p-12 text-center rounded-xl border border-slate-200">
          <FileText className="w-16 h-16 text-slate-300 mx-auto mb-4" />
          <h3 className="text-xl font-bold text-slate-700 mb-2">{t('emptyState.title')}</h3>
          <p className="text-slate-500">{t('emptyState.subtitle')}</p>
        </div>
      )}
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
