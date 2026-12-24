import { SmartPartySearch } from '../SmartPartySearch';
import { ExportExcelButton } from '../common/ExportExcelButton';
import { exportHtmlToExcel } from '../../lib/excelExport';
import { DateInput } from '../common/DateInput';
import { StatementPeriodControl } from './StatementPeriodControl';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { CheckSquare, Download, Loader2, Plus, RotateCcw, Send, Trash2, X } from 'lucide-react';
import type { Customer, Invoice, Supplier } from '../../types';
import { renderCustomerStatementPdfHtml, renderSupplierStatementPdfHtml, type FabricStatementItem, type StatementTotals } from '../../lib/pdfExport';
import { buildFabricRowsFromSaleInvoices } from '../../lib/customerStatementFilters';
import { sendTelegramStatementPdf } from '../../lib/telegramStatement';
import { sendTelegramDocument } from '../../lib/api/telegramApi';
import { downloadPdfBlob, renderDocumentPdfViaJob } from '../../lib/api/documentPdfApi';
import { useToast } from '../NonBlockingToast';
import {
  getCustomerStatement,
  getPartyStatementRanges,
  getSupplierStatement,
  type PartyStatementRange,
  type StatementPeriodMode,
} from '../../lib/api/partyStatementsApi';
import { type StatementViewMode } from '../../lib/supplierStatementServiceDetail';
import { runInBatches } from '../../lib/runInBatches';
import { loadPartyStatementDocument } from '../../lib/statements/statementDocument';
import {
  buildStatementShareMessage,
  currencyDisplayName,
  formatShareAmount,
  resolveStatementShareStyle,
  type StatementShareStyle,
} from '../../lib/statements/statementShareMessage';
import { fetchMe } from '../../lib/api/authApi';
import i18n from '../../i18n/config';
import { arAccountingDebitSide } from '../../lib/i18n/arTerminology';
import { todayYmd } from '../../lib/businessDate';

const t = (key: string, options?: Record<string, unknown>) => i18n.t(key, { ns: 'terminology', ...options });
const loc = () => (i18n.language === 'ar' ? 'ar' : 'tr');

type PartyType = 'customer' | 'supplier';
const ALL = 'ALL';

interface BatchRow {
  id: string;
  partyId: string;
  mode: StatementPeriodMode;
  fromDate: string;
  toDate: string;
  currency: string;
}

interface BatchStatementExportModalProps {
  type: PartyType;
  customers?: Customer[];
  suppliers?: Supplier[];
  invoices: Invoice[];
  defaultFromDate?: string;
  defaultToDate?: string;
  hideFinancialColumns?: boolean;
  onClose: () => void;
}

const makeRowId = () => `batch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUuid = (id: string) => UUID_RE.test(id);

interface RowApiPreview {
  rowCount: number;
  balance: number;
  currency: string;
  loading: boolean;
  error?: string;
}

const emptyTotals: StatementTotals = {
  itemCount: 0, totalRolls: 0, totalQuantity: 0, totalAmount: 0, totalPayments: 0, totalRemaining: 0,
};

const totalRows = (items: FabricStatementItem[]): StatementTotals =>
  items.reduce(
    (acc, item) => ({
      itemCount: acc.itemCount + 1,
      totalRolls: acc.totalRolls + item.rollsCount,
      totalQuantity: acc.totalQuantity + item.quantity,
      totalAmount: acc.totalAmount + item.total,
      totalPayments: acc.totalPayments + item.payments,
      totalRemaining: acc.totalRemaining + item.remaining,
    }),
    emptyTotals,
  );

const buildSupplierRows = (invoices: Invoice[], supplierId: string, fromDate: string, toDate: string): FabricStatementItem[] =>
  invoices
    .filter((invoice) => invoice.type === 'purchase' && invoice.partyId === supplierId && invoice.date >= fromDate && invoice.date <= toDate)
    .flatMap((invoice) => {
      const invoiceTotal = invoice.totalAmount || invoice.items.reduce((sum, item) => sum + item.total, 0);
      return invoice.items.map((item) => {
        const paymentShare = invoiceTotal > 0 ? invoice.paidAmount * (item.total / invoiceTotal) : 0;
        const rollsCount = typeof item.rollsCount === 'number' && !Number.isNaN(item.rollsCount) && item.rollsCount >= 0 ? Math.round(item.rollsCount) : 1;
        return {
          date: invoice.date,
          fabricName: item.fabricName || item.materialName || item.designName || item.fabricId,
          fabricCode: item.designCode || item.colorCode || item.fabricId,
          rollsCount,
          quantity: item.quantity,
          unit: item.unitType === 'kg' ? 'كغ' : item.unitType === 'meter' ? t('batchExport.unitMeter') : t('batchExport.unitYard'),
          unitPrice: item.unitPrice,
          total: item.total,
          payments: paymentShare,
          remaining: item.total - paymentShare,
          invoiceRef: invoice.invoiceNumber || invoice.id,
        };
      });
    })
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

const makeSafeFileName = (value: string) => value.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, '_').slice(0, 90);

export function BatchStatementExportModal({
  type,
  customers = [],
  suppliers = [],
  invoices,
  defaultFromDate,
  defaultToDate,
  hideFinancialColumns = false,
  onClose,
}: BatchStatementExportModalProps) {
  const { showToast } = useToast();
  const parties = type === 'customer' ? customers : suppliers;
  const fallbackTo = defaultToDate || todayYmd();
  const fallbackFrom = defaultFromDate || fallbackTo;

  const [rows, setRows] = useState<BatchRow[]>([
    { id: makeRowId(), partyId: parties[0]?.id || '', mode: 'full', fromDate: fallbackFrom, toDate: fallbackTo, currency: '' },
  ]);
  const [globalMode, setGlobalMode] = useState<StatementPeriodMode>('full');
  const [globalFrom, setGlobalFrom] = useState(fallbackFrom);
  const [globalTo, setGlobalTo] = useState(fallbackTo);
  const [rangesByParty, setRangesByParty] = useState<Record<string, PartyStatementRange>>({});
  const fetchedRangeIds = useRef<Set<string>>(new Set());
  const [rangesLoading, setRangesLoading] = useState(false);
  const [style, setStyle] = useState<StatementShareStyle>('SY');
  const [branchCurrency, setBranchCurrency] = useState<string>('');
  const [confirmTelegramBatch, setConfirmTelegramBatch] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [failures, setFailures] = useState<string[]>([]);
  const [apiPreviews, setApiPreviews] = useState<Record<string, RowApiPreview>>({});
  const [viewMode, setViewMode] = useState<StatementViewMode>('current');

  useEffect(() => {
    void fetchMe()
      .then((u) => {
        setStyle(resolveStatementShareStyle({ language: u.companyDefaultLanguage, defaultCurrency: u.companyDefaultCurrency }));
        if (u.companyDefaultCurrency) setBranchCurrency(String(u.companyDefaultCurrency).toUpperCase());
      })
      .catch(() => undefined);
  }, []);

  // N-0244: جلب نطاق «كامل الفترة» والعملات الفعلية لكل طرف مختار (بطلبات مجمّعة لا متوازية بلا حد).
  const partyIdsKey = useMemo(() => [...new Set(rows.map((r) => r.partyId).filter(isUuid))].sort().join(','), [rows]);
  useEffect(() => {
    const missing = partyIdsKey ? partyIdsKey.split(',').filter((id) => !fetchedRangeIds.current.has(id)) : [];
    if (!missing.length) return;
    let cancelled = false;
    missing.forEach((id) => fetchedRangeIds.current.add(id));
    setRangesLoading(true);
    void getPartyStatementRanges(type, missing)
      .then((list) => {
        if (cancelled) return;
        const map: Record<string, PartyStatementRange> = {};
        for (const item of list) map[item.partyId] = item;
        setRangesByParty((prev) => ({ ...prev, ...map }));
        setRows((cur) =>
          cur.map((r) => {
            const rg = map[r.partyId];
            if (!rg) return r;
            const ccys = rg.currencies.map((c) => c.toUpperCase());
            const nextCur = r.currency && (r.currency === ALL || ccys.includes(r.currency))
              ? r.currency
              : ccys.length === 1 ? ccys[0] : ccys.length > 1 ? ALL : (branchCurrency || '');
            return {
              ...r,
              fromDate: r.mode === 'full' ? rg.fullFrom : r.fromDate,
              toDate: r.mode === 'full' ? rg.fullTo : r.toDate,
              currency: nextCur,
            };
          }),
        );
      })
      .catch(() => {
        missing.forEach((id) => fetchedRangeIds.current.delete(id));
      })
      .finally(() => {
        if (!cancelled) setRangesLoading(false);
      });
    return () => { cancelled = true; };
  }, [partyIdsKey, type]);

  // معاينة عدد الأسطر والرصيد بدفعات محدودة (3 طلبات متزامنة كحد أقصى) لتجنب استنزاف الخادم.
  const previewKey = useMemo(
    () => rows.filter((r) => isUuid(r.partyId)).map((r) => `${r.id}|${r.partyId}|${r.mode}|${r.fromDate}|${r.toDate}|${r.currency}`).join(';;'),
    [rows],
  );
  useEffect(() => {
    let cancelled = false;
    const apiRows = rows.filter((row) => row.partyId && isUuid(row.partyId));
    if (!apiRows.length) { setApiPreviews({}); return; }
    setApiPreviews((current) => {
      const next = { ...current };
      for (const row of apiRows) next[row.id] = { rowCount: 0, balance: 0, currency: row.currency, loading: true };
      return next;
    });
    const timer = window.setTimeout(() => {
      void runInBatches(
        apiRows, 3,
        async (row) => {
          try {
            const rg = rangesByParty[row.partyId];
            const activeCur = row.currency && row.currency !== ALL
              ? row.currency
              : rg?.currencies.length === 1 ? rg.currencies[0].toUpperCase() : undefined;
            const q = row.mode === 'full'
              ? { period: 'full' as const, ...(activeCur ? { currency: activeCur } : {}) }
              : { fromDate: row.fromDate, toDate: row.toDate, ...(activeCur ? { currency: activeCur } : {}) };
            const statementRes = type === 'customer' ? await getCustomerStatement(row.partyId, q) : await getSupplierStatement(row.partyId, q);
            if (cancelled) return;
            const statement = statementRes.data;
            const curLabel = row.currency === ALL && (rg?.currencies.length ?? 0) > 1
              ? `ALL`
              : activeCur || statement.rows[0]?.currency || branchCurrency || '';
            setApiPreviews((current) => ({
              ...current,
              [row.id]: {
                rowCount: statement.rows.length,
                balance: statement.totals.closingBalance,
                currency: curLabel,
                loading: false,
              },
            }));
          } catch (e) {
            if (cancelled) return;
            setApiPreviews((current) => ({
              ...current,
              [row.id]: { rowCount: 0, balance: 0, currency: row.currency, loading: false, error: e instanceof Error ? e.message : 'تعذر التحميل' },
            }));
          }
        },
        () => cancelled,
      );
    }, 250);
    return () => { cancelled = true; window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [previewKey, type]);

  const title = type === 'customer' ? t('batchExport.titleCustomers') : t('batchExport.titleSuppliers');
  const partyLabel = type === 'customer' ? t('batchExport.partyLabelCustomer') : t('batchExport.partyLabelSupplier');

  const prepared = useMemo(
    () =>
      rows.map((row) => {
        const party = parties.find((item) => item.id === row.partyId);
        const fabricItems = type === 'customer'
          ? buildFabricRowsFromSaleInvoices(invoices, row.partyId, row.fromDate, row.toDate)
          : buildSupplierRows(invoices, row.partyId, row.fromDate, row.toDate);
        const totals = totalRows(fabricItems);
        const range = rangesByParty[row.partyId];
        return { ...row, party, fabricItems, totals, range };
      }),
    [rows, parties, type, invoices, rangesByParty],
  );

  const updateRow = (id: string, patch: Partial<BatchRow>) => {
    setRows((current) => current.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  };

  const resetRowToFull = (id: string) => {
    setRows((current) =>
      current.map((row) => {
        if (row.id !== id) return row;
        const rg = rangesByParty[row.partyId];
        return { ...row, mode: 'full', fromDate: rg?.fullFrom ?? row.fromDate, toDate: rg?.fullTo ?? row.toDate };
      }),
    );
  };

  const applyPeriodToAll = () => {
    if (globalMode === 'full') { resetAllToFull(); return; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(globalFrom) || !/^\d{4}-\d{2}-\d{2}$/.test(globalTo) || globalFrom > globalTo) {
      showToast({ type: 'warning', message: 'تاريخ البداية يجب أن يسبق تاريخ النهاية.' });
      return;
    }
    setRows((cur) => cur.map((r) => ({ ...r, mode: 'custom', fromDate: globalFrom, toDate: globalTo })));
    setStatus(`طُبّقت الفترة من ${globalFrom} إلى ${globalTo} على جميع الصفوف (${rows.length}).`);
  };

  const resetAllToFull = () => {
    setGlobalMode('full');
    setRows((cur) =>
      cur.map((r) => {
        const rg = rangesByParty[r.partyId];
        return { ...r, mode: 'full', fromDate: rg?.fullFrom ?? fallbackFrom, toDate: rg?.fullTo ?? fallbackTo };
      }),
    );
    setStatus('أُعيدت جميع الصفوف إلى كامل الفترة التاريخية لكل طرف.');
  };

  const addRow = () => {
    const pid = parties[0]?.id || '';
    const rg = rangesByParty[pid];
    setRows((current) => [
      ...current,
      { id: makeRowId(), partyId: pid, mode: 'full', fromDate: rg?.fullFrom ?? fallbackFrom, toDate: rg?.fullTo ?? fallbackTo, currency: '' },
    ]);
  };

  const removeRow = (id: string) => {
    setRows((current) => (current.length === 1 ? current : current.filter((row) => row.id !== id)));
  };

  const selectAllParties = () => {
    if (!parties.length) {
      showToast({ type: 'warning', message: type === 'customer' ? t('batchExport.noCustomersToSelect') : t('batchExport.noSuppliersToSelect') });
      return;
    }
    setRows(
      parties.map((party, index) => {
        const rg = rangesByParty[party.id];
        return {
          id: `${makeRowId()}-${index}`,
          partyId: party.id,
          mode: 'full' as const,
          fromDate: rg?.fullFrom ?? fallbackFrom,
          toDate: rg?.fullTo ?? fallbackTo,
          currency: '',
        };
      }),
    );
    setStatus(type === 'customer'
      ? t('batchExport.selectedCustomersCount', { count: parties.length.toLocaleString(loc()) })
      : t('batchExport.selectedSuppliersCount', { count: parties.length.toLocaleString(loc()) }));
  };

  const buildLocalExport = (item: (typeof prepared)[number]) => {
    if (!item.party || item.fabricItems.length === 0) return null;
    const balanceType = type === 'customer' ? arAccountingDebitSide() : t('accountStatement.creditToSupplier');
    const partyName = type === 'customer' ? (item.party as Customer).name : (item.party as Supplier).company;
    const fileName = `كشف_حساب_${makeSafeFileName(partyName)}_${item.fromDate}_${item.toDate}.pdf`;
    const common = {
      fromDate: item.fromDate, toDate: item.toDate, fabricItems: item.fabricItems, totals: item.totals,
      balance: { amount: Math.abs(item.totals.totalRemaining), type: balanceType }, hideFinancialColumns,
    };
    const pdfHtml = type === 'customer'
      ? renderCustomerStatementPdfHtml({ ...common, customerName: (item.party as Customer).name, customerPhone: (item.party as Customer).phone, customerAddress: (item.party as Customer).address })
      : renderSupplierStatementPdfHtml({ ...common, supplierName: (item.party as Supplier).name, supplierCompany: (item.party as Supplier).company, supplierPhone: (item.party as Supplier).phone });
    return { partyName, fileName, pdfHtml, balanceType };
  };

  const isRowExportable = (item: (typeof prepared)[number]) => {
    if (!item.party) return false;
    if (isUuid(item.party.id)) return true;
    return item.fabricItems.length > 0;
  };

  const sideWord = (n: number) => (Math.abs(n) < 0.005 ? 'متوازن' : (type === 'customer' ? n > 0 : n < 0) ? 'مدين' : 'دائن');

  const exportBatch = async (sendTelegram: boolean, excel = false) => {
    const validRows = prepared.filter(isRowExportable);
    if (!validRows.length) { showToast({ type: 'warning', message: t('batchExport.noExportableStatements') }); return; }

    setBusy(true);
    setFailures([]);
    const errs: string[] = [];
    let okCount = 0;

    try {
      for (let index = 0; index < validRows.length; index += 1) {
        const item = validRows[index];
        if (!item.party) continue;
        const labelName = type === 'customer' ? (item.party as Customer).name : (item.party as Supplier).company;
        setStatus(t('batchExport.progressLine', { current: index + 1, total: validRows.length, name: labelName }));

        try {
          if (isUuid(item.party.id)) {
            const rg = item.range ?? (await getPartyStatementRanges(type, [item.party.id]))[0];
            const effectiveFrom = item.mode === 'full' ? (rg?.fullFrom ?? item.fromDate) : item.fromDate;
            const effectiveTo = item.mode === 'full' ? (rg?.fullTo ?? item.toDate) : item.toDate;
            const ccys = (rg?.currencies ?? []).map((c) => c.toUpperCase());
            const targetCurrencies = item.currency === ALL
              ? (ccys.length ? ccys : (branchCurrency ? [branchCurrency] : []))
              : item.currency ? [item.currency.toUpperCase()] : (ccys.length ? ccys : (branchCurrency ? [branchCurrency] : []));
            if (!targetCurrencies.length) {
              errs.push(`${labelName}: تعذر تحديد عملة الكشف لهذا الطرف`);
              continue;
            }

            for (const cur of targetCurrencies) {
              const doc = await loadPartyStatementDocument({
                kind: type,
                partyId: item.party.id,
                fromDate: effectiveFrom,
                toDate: effectiveTo,
                currency: cur,
                viewMode,
                fallbackName: labelName,
              });
              // تخطي عملة لا حركة ولا رصيد ولا شيكات لها (إلا إذا كانت الوحيدة المختارة)
              if (targetCurrencies.length > 1 && doc.rowCount === 0 && Math.abs(doc.summary.opening) < 0.005 && Math.abs(doc.summary.pendingCheques) < 0.005) {
                continue;
              }
              if (excel) {
                exportHtmlToExcel(doc.html, doc.fileName.replace(/\.pdf$/i, ''), 'كشف');
              } else {
                const { jobId, blob } = await renderDocumentPdfViaJob(doc.html, doc.fileName);
                downloadPdfBlob(blob, doc.fileName);
                if (sendTelegram) {
                  const message = buildStatementShareMessage({
                    kind: type, recipient: 'party', partyName: doc.partyName,
                    fromDate: doc.fromDate, toDate: doc.toDate, style, summaries: [doc.summary],
                  });
                  await sendTelegramDocument({
                    documentType: 'STATEMENT',
                    partyType: type,
                    partyId: item.party.id,
                    targetType: type === 'customer' ? 'CUSTOMER' : 'SUPPLIER',
                    targetId: item.party.id,
                    message,
                    renderJobId: jobId,
                    fileName: doc.fileName,
                    caption: doc.fileName.replace(/\.pdf$/i, ''),
                    eventType: 'STATEMENT_SHARE',
                    recipientMode: 'party',
                  });
                }
              }
            }
            okCount += 1;
            continue;
          }

          const exportData = buildLocalExport(item);
          if (!exportData) continue;
          if (excel) exportHtmlToExcel(exportData.pdfHtml, exportData.fileName.replace(/\.pdf$/i, ''), 'كشف');
          else {
            const { blob } = await renderDocumentPdfViaJob(exportData.pdfHtml, exportData.fileName);
            downloadPdfBlob(blob, exportData.fileName);
          }
          if (sendTelegram) {
            await sendTelegramStatementPdf({
              partyType: type, partyId: item.party.id, partyName: exportData.partyName,
              fromDate: item.fromDate, toDate: item.toDate, itemCount: item.totals.itemCount,
              totalAmount: item.totals.totalAmount, totalPayments: item.totals.totalPayments,
              balanceLabel: exportData.balanceType, balanceAmount: Math.abs(item.totals.totalRemaining),
              pdfHtml: exportData.pdfHtml, fileName: exportData.fileName,
            });
          }
          okCount += 1;
        } catch (rowErr) {
          errs.push(`${labelName}: ${rowErr instanceof Error ? rowErr.message : 'فشل التصدير'}`);
        }
      }
      setFailures(errs);
      if (errs.length) {
        setStatus(`اكتمل ${okCount} من ${validRows.length} — تعذر تصدير ${errs.length} طرف.`);
        showToast({ type: 'warning', message: `تعذر تصدير ${errs.length} من ${validRows.length} — راجع القائمة داخل النافذة.` });
      } else {
        setStatus(sendTelegram ? t('batchExport.exportedAndSentTelegram') : t('batchExport.exportedOnly'));
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-2 sm:p-4" role="dialog" aria-modal="true" data-testid="batch-statement-modal">
      <div className="flex max-h-[94vh] w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl" dir="rtl">
        <div className="flex items-center justify-between border-b border-slate-200 px-4 py-3 sm:px-6 sm:py-4">
          <h3 className="text-lg font-bold text-slate-900 sm:text-xl">{title}</h3>
          <button type="button" onClick={onClose} className="rounded-lg p-2 text-slate-500 hover:bg-slate-100" aria-label={t('batchExport.close')}>
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* N-0244: أدوات التحكم الموحدة أعلى النافذة */}
        <div className="space-y-2 border-b border-slate-200 bg-slate-50 px-4 py-3 sm:px-6" data-testid="batch-global-period">
          <div className="flex flex-wrap items-end gap-2">
            <StatementPeriodControl
              compact
              mode={globalMode}
              fromDate={globalFrom}
              toDate={globalTo}
              disabled={busy}
              onModeChange={(m) => { setGlobalMode(m); if (m === 'full') resetAllToFull(); }}
              onRangeChange={(f, tVal) => { setGlobalMode('custom'); setGlobalFrom(f); setGlobalTo(tVal); }}
              testIdPrefix="batch-global"
            />
            {globalMode === 'custom' && (
              <button
                type="button"
                disabled={busy}
                onClick={applyPeriodToAll}
                className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                data-testid="batch-apply-all"
              >
                تطبيق على الجميع
              </button>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={resetAllToFull}
              className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-white px-3 py-1.5 text-xs font-bold text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
              data-testid="batch-reset-all"
            >
              <RotateCcw className="h-3.5 w-3.5" /> العودة إلى كامل الفترة للجميع
            </button>
            {rangesLoading && (
              <span className="inline-flex items-center gap-1 text-xs text-slate-500">
                <Loader2 className="h-3.5 w-3.5 animate-spin" /> جارٍ تحديد الفترات التاريخية…
              </span>
            )}
          </div>
          {type === 'supplier' && (
            <div className="flex items-center gap-2 text-xs" data-testid="batch-view-mode">
              <span className="font-bold text-slate-600">وضع العرض:</span>
              <div className="flex overflow-hidden rounded-lg border border-slate-200 font-bold">
                <button type="button" onClick={() => setViewMode('current')} className={`px-3 py-1 ${viewMode === 'current' ? 'bg-indigo-600 text-white' : 'bg-white text-slate-600'}`}>العرض الحالي</button>
                <button type="button" onClick={() => setViewMode('detail')} className={`px-3 py-1 ${viewMode === 'detail' ? 'bg-indigo-600 text-white' : 'bg-white text-slate-600'}`}>العرض التفصيلي</button>
              </div>
            </div>
          )}
        </div>

        <div className="flex-1 overflow-auto p-3 sm:p-6">
          <table className="w-full min-w-[920px] text-right text-sm">
            <thead className="bg-slate-800 text-white">
              <tr>
                <th className="px-3 py-2.5">#</th>
                <th className="px-3 py-2.5">{partyLabel}</th>
                <th className="px-3 py-2.5">العملة</th>
                <th className="px-3 py-2.5">{t('batchExport.colFromDate')}</th>
                <th className="px-3 py-2.5">{t('batchExport.colToDate')}</th>
                <th className="px-3 py-2.5">{t('batchExport.colStatementLines')}</th>
                <th className="px-3 py-2.5">{t('batchExport.colBalance')}</th>
                <th className="px-3 py-2.5"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {prepared.map((item, index) => {
                const isApi = Boolean(item.party && isUuid(item.party.id));
                const preview = isApi ? apiPreviews[item.id] : { rowCount: item.totals.itemCount, balance: item.totals.totalRemaining, currency: '', loading: false };
                const ccys = (item.range?.currencies ?? []).map((c) => c.toUpperCase());
                return (
                  <tr key={item.id} className="bg-white">
                    <td className="px-3 py-2 font-semibold text-slate-500">{index + 1}</td>
                    <td className="px-3 py-2 min-w-[200px]">
                      <SmartPartySearch
                        options={parties.map((party) => ({ id: party.id, name: type === 'customer' ? (party as Customer).name : `${(party as Supplier).company} - ${(party as Supplier).name}` }))}
                        selectedId={item.partyId}
                        onSelect={(id: string) => {
                          if (!id) return;
                          const rg = rangesByParty[id];
                          updateRow(item.id, { partyId: id, mode: 'full', fromDate: rg?.fullFrom ?? fallbackFrom, toDate: rg?.fullTo ?? fallbackTo, currency: '' });
                        }}
                        placeholder={type === 'customer' ? 'ابحث عن العميل' : 'ابحث عن المورد'}
                      />
                    </td>
                    <td className="px-3 py-2">
                      <select
                        value={item.currency}
                        onChange={(e) => updateRow(item.id, { currency: e.target.value })}
                        disabled={busy || !isApi}
                        className="rounded-lg border border-slate-200 px-2 py-1.5 text-xs font-semibold text-slate-800"
                        data-testid={`batch-row-currency-${index}`}
                      >
                        {ccys.length > 1 && <option value={ALL}>كل العملات ({ccys.length})</option>}
                        {ccys.map((c) => <option key={c} value={c}>{currencyDisplayName(c, style)}</option>)}
                        {!ccys.length && <option value={item.currency || branchCurrency}>{item.currency || branchCurrency || '—'}</option>}
                      </select>
                    </td>
                    <td className="px-3 py-2">
                      <DateInput
                        value={item.fromDate}
                        onChange={(e) => updateRow(item.id, { mode: 'custom', fromDate: e.target.value })}
                        className="w-full rounded-lg border border-slate-200 px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      />
                      {item.mode === 'full' && <span className="mt-0.5 block text-[10px] font-bold text-indigo-600">كامل الفترة</span>}
                    </td>
                    <td className="px-3 py-2">
                      <DateInput
                        value={item.toDate}
                        onChange={(e) => updateRow(item.id, { mode: 'custom', toDate: e.target.value })}
                        className="w-full rounded-lg border border-slate-200 px-2 py-1.5 text-xs focus:outline-none focus:ring-2 focus:ring-indigo-500"
                      />
                      {item.mode === 'custom' && (
                        <button
                          type="button"
                          onClick={() => resetRowToFull(item.id)}
                          className="mt-0.5 inline-flex items-center gap-0.5 text-[10px] font-bold text-indigo-600 hover:underline"
                          data-testid={`batch-row-reset-${index}`}
                        >
                          <RotateCcw className="h-3 w-3" /> كامل الفترة
                        </button>
                      )}
                    </td>
                    <td className="px-3 py-2 font-semibold text-indigo-700">
                      {!preview || preview.loading
                        ? <Loader2 className="inline h-4 w-4 animate-spin text-slate-400" />
                        : preview.error
                          ? <span className="text-xs text-rose-600">{preview.error}</span>
                          : preview.rowCount.toLocaleString(loc())}
                    </td>
                    <td className="px-3 py-2 font-semibold text-slate-800 whitespace-nowrap">
                      {!preview || preview.loading
                        ? <Loader2 className="inline h-4 w-4 animate-spin text-slate-400" />
                        : preview.error ? '—'
                          : (
                            <span>
                              {formatShareAmount(preview.balance)}{' '}
                              <span className="text-xs text-slate-500">
                                {sideWord(preview.balance)}{preview.currency && preview.currency !== ALL ? ` · ${preview.currency}` : ''}
                              </span>
                            </span>
                          )}
                    </td>
                    <td className="px-3 py-2">
                      <button
                        type="button"
                        onClick={() => removeRow(item.id)}
                        disabled={rows.length === 1 || busy}
                        className="rounded-lg border border-rose-100 p-1.5 text-rose-600 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-40"
                        aria-label={t('batchExport.deleteRow')}
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>

          {failures.length > 0 && (
            <div className="mt-3 rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800" data-testid="batch-failures">
              <div className="mb-1 font-bold">الأطراف التي تعذر تصديرها:</div>
              <ul className="list-disc space-y-0.5 ps-5">{failures.map((f, i) => <li key={i}>{f}</li>)}</ul>
            </div>
          )}

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={addRow}
                className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                <Plus className="h-4 w-4" />
                <span>{t('batchExport.addRow')}</span>
              </button>
              <button
                type="button"
                onClick={selectAllParties}
                disabled={busy || parties.length === 0}
                className="inline-flex items-center gap-2 rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-2 text-sm font-bold text-indigo-700 hover:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <CheckSquare className="h-4 w-4" />
                <span>
                  {t('batchExport.selectAll')}
                  {parties.length > 0 ? ` (${parties.length.toLocaleString(loc())})` : ''}
                </span>
              </button>
            </div>
            {status && <p className="text-sm font-medium text-slate-600">{status}</p>}
          </div>
        </div>

        {confirmTelegramBatch && (
          <div className="border-t border-sky-200 bg-sky-50 px-4 py-3 text-xs text-sky-950 sm:px-6" data-testid="batch-telegram-confirm">
            <p className="font-bold">تأكيد المستلمين قبل الإرسال الجماعي عبر تيليغرام ({prepared.filter(isRowExportable).length} طرف):</p>
            <p className="mt-0.5 text-sky-800">سيُرسل كل كشف إلى المحادثة المسجلة للطرف نفسه حصراً (دون إرسال نسخ إدارية إضافية).</p>
            <ul className="mt-2 max-h-28 list-disc space-y-0.5 overflow-y-auto ps-5">
              {prepared.filter(isRowExportable).map((item) => {
                const name = type === 'customer' ? (item.party as Customer).name : (item.party as Supplier).company;
                return (
                  <li key={item.id}>
                    <b>{name}</b> — {item.fromDate} إلى {item.toDate} — {item.currency === ALL ? 'كل العملات (منفصلة)' : (item.currency || branchCurrency || '—')}
                  </li>
                );
              })}
            </ul>
            <div className="mt-2 flex gap-2">
              <button
                type="button"
                onClick={() => { setConfirmTelegramBatch(false); void exportBatch(true); }}
                className="rounded-lg bg-sky-600 px-4 py-1.5 font-bold text-white"
                data-testid="batch-telegram-confirm-yes"
              >
                تأكيد الإرسال الجماعي
              </button>
              <button
                type="button"
                onClick={() => setConfirmTelegramBatch(false)}
                className="rounded-lg border bg-white px-4 py-1.5 font-semibold"
              >
                إلغاء
              </button>
            </div>
          </div>
        )}
        <div className="flex flex-wrap justify-end gap-2 border-t border-slate-200 bg-slate-50 px-4 py-3 sm:px-6 sm:py-4">
          <button
            type="button"
            onClick={() => void exportBatch(false)}
            disabled={busy}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700 hover:bg-white/80 disabled:opacity-60"
            data-testid="batch-export-pdf"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
            <span>{t('batchExport.exportPdf')}</span>
          </button>
          <ExportExcelButton disabled={busy} onExport={() => void exportBatch(false, true)} className="inline-flex items-center gap-2 rounded-lg border border-emerald-600 bg-white px-4 py-2 text-sm font-semibold text-emerald-700 hover:bg-emerald-50 disabled:opacity-60" />
          <button
            type="button"
            onClick={() => setConfirmTelegramBatch(true)}
            disabled={busy || !prepared.some(isRowExportable)}
            className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
            data-testid="batch-export-telegram"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
            <span>{t('batchExport.exportAndSendTelegram')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
