import { statementQuantity } from '../../lib/invoiceKgLine';
import { exportHtmlToExcel } from '../../lib/excelExport';
import { RowActionsMenu, type RowActionItem } from '../../components/common/RowActionsMenu';
import { StatementInvoiceDrawer, StatementInvoicePicker } from '../../components/invoices/StatementInvoicePicker';
import { formatMoney, StatementAmountsHidden, StatementFinancialCard, StatementMaterials, StatementRolls } from '../../components/invoices/StatementView';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import i18n from '../../i18n/config';
import { useTranslation } from 'react-i18next';
import { useStore } from '../../store/useStore';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { ArrowRight, Ban, ChevronDown, Eye, EyeOff, FileSpreadsheet, FileText, ListFilter, MessageCircle, Pencil, Printer, Send, Trash2 } from 'lucide-react';
import { calculateFabricInvoiceSummary, type FabricInvoiceSummaryLine } from '../../lib/fabricInvoiceSummary';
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
} from '../../lib/i18n/arTerminology';
import { ApiRequestError } from '../../lib/api/client';
import { fetchMe, type AuthUser } from '../../lib/api/authApi';
import { canPriceUser } from '../../lib/priceAccess';
import { confirmLeave, useUnsavedChanges } from '../../lib/smartBack';
import { listCashboxes } from '../../lib/api/cashboxesApi';
import { sendTelegramInvoiceFromSavedInvoice } from '../../lib/telegramInvoice';

const SECONDARY_BTN = 'inline-flex min-h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] border border-[#E5E3EB] bg-white px-3.5 text-sm font-bold text-[#242333] transition hover:bg-[#F8F8FA]';

const CARD = 'rounded-xl border border-[#E5E3EB] bg-white p-3.5';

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
  useUnsavedChanges(changedNotes.length > 0, t('notes.unsaved'));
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
    if (invoiceId !== currentId && !confirmLeave()) return;
    setNoteDraft({});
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
        return materialName === group.materialName && designCode === group.designCode && (item.unitType === 'kg') === (group.unit === 'kg') && Number(item.unitPrice || 0) === group.pricePerMeter;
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

  const shareItems: RowActionItem[] = invoice ? [
    { key: 'print', label: t('actions.print'), icon: Printer, onClick: () => setPreviewOpen(true), testId: 'statement-print' },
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

  const statusBadge = documentStatus === 'DRAFT' ? ['view.draft', 'bg-amber-100 text-amber-900'] : documentStatus === 'CONFIRMED' ? ['statusBar.confirmedBadge', 'bg-emerald-100 text-emerald-900'] : ['view.voided', 'bg-slate-200 text-slate-700'];
  const amountsToggle: RowActionItem[] = canSeeAmounts
    ? [{ key: 'amounts', label: t(amountsHidden ? 'actions.showAmounts' : 'actions.hideAmounts'), icon: amountsHidden ? Eye : EyeOff, onClick: () => setAmountsHidden((value) => !value), testId: 'statement-amounts' }]
    : [];
  const moreItems: RowActionItem[] = [
    ...amountsToggle,
    ...(documentStatus === 'DRAFT'
      ? [{ key: 'delete', label: t('statusBar.deleteDraft'), icon: Trash2, danger: true, disabled: invoiceActionBusy, onClick: () => void handleStatementDeleteDraft() }]
      : documentStatus === 'CONFIRMED'
        ? [{ key: 'void', label: t('statusBar.voidInvoice'), icon: Ban, danger: true, disabled: invoiceActionBusy, onClick: () => void handleStatementVoid() }]
        : []),
  ];
  const canEdit = (documentStatus === 'DRAFT' || (documentStatus === 'CONFIRMED' && invoice?.type === 'sale')) && Boolean(draftEditPath);

  return (
    <div className="mx-auto w-full max-w-7xl space-y-3.5">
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
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => navigate(-1)} aria-label={t('notFound.back')} className="shrink-0 rounded-[9px] border border-[#E5E3EB] bg-white p-2.5 text-[#68657A] transition hover:bg-[#F8F8FA]">
          <ArrowRight className="h-5 w-5 ltr:rotate-180" />
        </button>
        <div className="min-w-0 flex-1">
          <h2 className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xl font-bold leading-tight text-[#242333] sm:text-2xl">
            <span>{t(invoice ? (invoice.type === 'purchase' ? 'view.titlePurchase' : 'view.titleSale') : 'view.title')}</span>
            {invoice && <bdi dir="ltr" className="whitespace-nowrap text-[#54349A]">{displayStoredInvoiceNo(invoice.invoiceNumber)}</bdi>}
            {invoice && <span data-testid="statement-status" className={`rounded-md px-2.5 py-0.5 text-sm font-bold ${statusBadge[1]}`}>{t(statusBadge[0])}</span>}
          </h2>
          {invoice && (
            <p className="mt-0.5 break-words text-sm text-[#68657A]">
              <bdi className="text-base font-bold text-[#242333]">{partyName}</bdi> · <bdi dir="ltr">{invoice.date}</bdi>{invoice.warehouse && <> · <bdi>{invoice.warehouse}</bdi></>}
            </p>
          )}
        </div>
        {invoice && (
          <div className="flex w-full items-center gap-2 lg:w-auto">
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
            {canEdit && <Link to={draftEditPath!} aria-label={t(documentStatus === 'DRAFT' ? 'statusBar.editDraft' : 'statusBar.editInvoice')} className={`${SECONDARY_BTN} flex-1 lg:flex-none`}><Pencil className="h-4 w-4" /> {t('view.edit')}</Link>}
            <button type="button" data-testid="statement-pick" onClick={() => setPickerOpen(true)} aria-label={t('picker.open')} title={t('picker.open')} className={`${SECONDARY_BTN} ${canEdit ? '' : 'flex-1 lg:flex-none'}`}>
              <ListFilter className="h-4 w-4" /> <span className={canEdit ? 'hidden sm:inline' : ''}>{t('picker.open')}</span>
            </button>
            {moreItems.length > 0 && <RowActionsMenu testId="statement-more" ariaLabel={t('statusBar.actionsLabel')} items={moreItems} />}
          </div>
        )}
      </div>

      {pickerOpen && (
        <StatementInvoiceDrawer onClose={() => setPickerOpen(false)}>
          {picker}
        </StatementInvoiceDrawer>
      )}
      {!invoice && <section className={CARD}>{picker}</section>}

      {invoice && financialTotals ? (
        <>
          {documentStatus === 'DRAFT' && (
            <section data-testid="statement-draft" className="flex flex-wrap items-center gap-2 rounded-xl border border-amber-300 bg-amber-50 p-3">
              <span className="min-w-0 flex-1 basis-48 text-sm font-bold text-amber-900">{t('view.draftHint')}</span>
              {Number(invoice.paidAmount ?? 0) > 1e-4 && (
                <select
                  value={confirmCashboxId}
                  aria-label={t('statusBar.chooseCashboxOption')}
                  onChange={(e) => setConfirmCashboxId(e.target.value)}
                  className="min-h-11 min-w-0 flex-1 rounded-[9px] border border-[#E5E3EB] bg-white px-3 text-sm text-[#242333] focus:border-[#54349A] focus:outline-none sm:flex-none"
                >
                  <option value="">{t('statusBar.chooseCashboxOption')}</option>
                  {cashboxOptions.map((box) => <option key={box.id} value={box.id}>{box.name} ({box.code})</option>)}
                </select>
              )}
              <button
                type="button"
                disabled={invoiceActionBusy}
                onClick={() => void handleStatementConfirmDraft()}
                className="min-h-11 flex-1 whitespace-nowrap rounded-[9px] bg-[#54349A] px-4 text-sm font-bold text-white transition hover:bg-[#462A84] disabled:opacity-50 sm:flex-none"
              >
                {t('statusBar.confirmInvoice')}
              </button>
            </section>
          )}

          <div className="flex flex-col gap-3.5 lg:grid lg:grid-cols-[minmax(0,1fr)_360px] lg:items-start">
            {/* على الموبايل يسبق الملخص الأتواب كي لا يُدفن تحت قائمة طويلة */}
            <div className="min-w-0 space-y-3.5 lg:order-2">
              {!hideFinancialColumns && (
                <StatementFinancialCard
                  invoice={invoice}
                  currency={currency}
                  paymentCode={paymentCode}
                  amounts={{ ...financialTotals, totalUsd: totalAmountUsd, paidUsd: paidAmountUsd, remainingUsd: remainingAmountUsd, exchangeRateToUsd }}
                />
              )}
              {amountsHidden && canSeeAmounts && <StatementAmountsHidden onShow={() => setAmountsHidden(false)} />}
              <StatementMaterials summary={summary} currency={currency} showAmounts={!hideFinancialColumns} />
            </div>
            <div className="min-w-0 space-y-3.5">
              {invoice.notes?.trim() && (
                <p data-testid="statement-invoice-notes" className={`${CARD} whitespace-pre-line break-words text-sm text-[#242333]`}><span className="font-bold text-[#68657A]">{t('view.invoiceNotes')}:</span> {invoice.notes.trim()}</p>
              )}
              <StatementRolls
                groups={rowsByGroup}
                currency={currency}
                showAmounts={!hideFinancialColumns}
                noteOf={(line) => (line.lineId ? noteDraft[line.lineId] : undefined) ?? line.note ?? ''}
                onNote={notesEditable ? (line, value) => setNoteDraft((draft) => ({ ...draft, [line.lineId as string]: value })) : undefined}
              />
              {changedNotes.length > 0 && (
                <div data-testid="statement-notes-bar" className="sticky bottom-3 z-30 flex items-center gap-3 rounded-xl border border-[#D9CEF0] bg-[#F1EDFA] p-3 shadow-lg">
                  <span className="min-w-0 flex-1 text-sm font-bold text-[#54349A]">{t('notes.hint')}</span>
                  <button type="button" disabled={savingNotes} onClick={() => void handleSaveLineNotes()} className="min-h-11 shrink-0 rounded-[9px] bg-[#54349A] px-4 text-sm font-bold text-white disabled:opacity-50">
                    {savingNotes ? t('notes.saving') : t('notes.save', { n: changedNotes.length })}
                  </button>
                </div>
              )}
            </div>
          </div>
        </>
      ) : null}
    </div>
  );
};
