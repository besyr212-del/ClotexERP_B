import { SmartPartySearch } from '../SmartPartySearch';
import { ExportExcelButton } from '../common/ExportExcelButton';
import { exportHtmlToExcel } from '../../lib/excelExport';
import { DateInput } from '../common/DateInput';
import React, { useEffect, useMemo, useState } from 'react';
import { CheckSquare, Download, Loader2, Plus, Send, Trash2, X } from 'lucide-react';
import type { Customer, Invoice, Supplier } from '../../types';
import { exportPrintHtmlToPdf } from '../../lib/printing/documentPrint';
import { type FabricStatementItem, renderCustomerStatementPdfHtml, renderSupplierAccountStatementPdfHtml, renderSupplierStatementPdfHtml, type StatementTotals } from '../../lib/pdfExport';
import { buildTelegramCustomerAccountStatementHtml } from '../../lib/printing/telegramDocumentHtml';
import {
  buildCustomerStatementFileName,
  buildSupplierStatementFileName,
} from '../../lib/printing/documentFileNames';
import { buildFabricRowsFromSaleInvoices } from '../../lib/customerStatementFilters';
import { sendTelegramAccountStatementPdf, sendTelegramStatementPdf } from '../../lib/telegramStatement';
import { useToast } from '../NonBlockingToast';
import { getCustomerStatement, getSupplierServiceInvoiceDetails, getSupplierStatement, getSupplierStatementByCurrency } from '../../lib/api/partyStatementsApi';
import { applyOperationalView, type StatementViewMode } from '../../lib/supplierStatementServiceDetail';
import { runInBatches } from '../../lib/runInBatches';
import { loadCustomerSaleInvoiceDetails } from '../../lib/customerStatementInvoiceDetails';
import i18n from '../../i18n/config';
import { arAccountingCreditSide, arAccountingDebitSide } from '../../lib/i18n/arTerminology';
import { todayYmd } from '../../lib/businessDate';

const t = (key: string, options?: Record<string, unknown>) => i18n.t(key, { ns: 'terminology', ...options });
const loc = () => (i18n.language === 'ar' ? 'ar' : 'tr');

type PartyType = 'customer' | 'supplier';

interface BatchRow {
  id: string;
  partyId: string;
  fromDate: string;
  toDate: string;
}

interface BatchStatementExportModalProps {
  type: PartyType;
  customers?: Customer[];
  suppliers?: Supplier[];
  invoices: Invoice[];
  defaultFromDate: string;
  defaultToDate: string;
  hideFinancialColumns?: boolean;
  onClose: () => void;
}

const todayToken = () => todayYmd();

const makeRowId = () => `batch-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const isUuid = (id: string) => UUID_RE.test(id);

interface RowApiPreview {
  rowCount: number;
  balance: number;
  loading: boolean;
}

const emptyTotals: StatementTotals = {
  itemCount: 0,
  totalRolls: 0,
  totalQuantity: 0,
  totalAmount: 0,
  totalPayments: 0,
  totalRemaining: 0,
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

const buildSupplierRows = (
  invoices: Invoice[],
  supplierId: string,
  fromDate: string,
  toDate: string,
): FabricStatementItem[] =>
  invoices
    .filter(
      (invoice) =>
        invoice.type === 'purchase' &&
        invoice.partyId === supplierId &&
        invoice.date >= fromDate &&
        invoice.date <= toDate,
    )
    .flatMap((invoice) => {
      const invoiceTotal = invoice.totalAmount || invoice.items.reduce((sum, item) => sum + item.total, 0);
      return invoice.items.map((item) => {
        const paymentShare = invoiceTotal > 0 ? invoice.paidAmount * (item.total / invoiceTotal) : 0;
        const rollsCount =
          typeof item.rollsCount === 'number' && !Number.isNaN(item.rollsCount) && item.rollsCount >= 0
            ? Math.round(item.rollsCount)
            : 1;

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

const makeSafeFileName = (value: string) =>
  value.replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, '_').slice(0, 90);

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
  const [rows, setRows] = useState<BatchRow[]>([
    {
      id: makeRowId(),
      partyId: parties[0]?.id || '',
      fromDate: defaultFromDate,
      toDate: defaultToDate,
    },
  ]);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [apiPreviews, setApiPreviews] = useState<Record<string, RowApiPreview>>({});
  // وضع العرض لكشوف الموردين (نفس خيار شاشة الكشف): يُطبَّق على PDF وExcel وتيليغرام
  const [viewMode, setViewMode] = useState<StatementViewMode>('current');

  useEffect(() => {
    let cancelled = false;
    const apiRows = rows.filter((row) => row.partyId && isUuid(row.partyId));
    if (!apiRows.length) {
      setApiPreviews({});
      return;
    }

    setApiPreviews((current) => {
      const next = { ...current };
      for (const row of apiRows) {
        next[row.id] = { rowCount: 0, balance: 0, loading: true };
      }
      return next;
    });

    void (async () => {
      // دفعات صغيرة: الكشف الواحد ثقيل (متوسط 18 ث تحت الحمل)، وإطلاق كل الصفوف معاً أنهك مجمّع الاتصالات وأوقف بقية الشاشات
      await runInBatches(
        apiRows, 3,
        async (row) => {
          try {
            const statementRes =
              type === 'customer'
                ? await getCustomerStatement(row.partyId, { fromDate: row.fromDate, toDate: row.toDate })
                : await getSupplierStatement(row.partyId, { fromDate: row.fromDate, toDate: row.toDate });
            if (cancelled) return;
            const statement = statementRes.data;
            setApiPreviews((current) => ({
              ...current,
              [row.id]: {
                rowCount: statement.rows.length,
                balance: Math.abs(statement.totals.closingBalance),
                loading: false,
              },
            }));
          } catch {
            if (cancelled) return;
            setApiPreviews((current) => ({
              ...current,
              [row.id]: { rowCount: 0, balance: 0, loading: false },
            }));
          }
        },
        () => cancelled,
      );
    })();

    return () => {
      cancelled = true;
    };
  }, [rows, type]);

  const title = type === 'customer' ? t('batchExport.titleCustomers') : t('batchExport.titleSuppliers');
  const partyLabel = type === 'customer' ? t('batchExport.partyLabelCustomer') : t('batchExport.partyLabelSupplier');

  const prepared = useMemo(
    () =>
      rows.map((row) => {
        const party = parties.find((item) => item.id === row.partyId);
        const fabricItems =
          type === 'customer'
            ? buildFabricRowsFromSaleInvoices(invoices, row.partyId, row.fromDate, row.toDate)
            : buildSupplierRows(invoices, row.partyId, row.fromDate, row.toDate);
        const totals = totalRows(fabricItems);
        return { ...row, party, fabricItems, totals };
      }),
    [rows, parties, type, invoices],
  );

  const updateRow = (id: string, patch: Partial<BatchRow>) => {
    setRows((current) => current.map((row) => (row.id === id ? { ...row, ...patch } : row)));
  };

  const addRow = () => {
    setRows((current) => [
      ...current,
      {
        id: makeRowId(),
        partyId: parties[0]?.id || '',
        fromDate: defaultFromDate,
        toDate: defaultToDate,
      },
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
      parties.map((party, index) => ({
        id: `${makeRowId()}-${index}`,
        partyId: party.id,
        fromDate: defaultFromDate,
        toDate: defaultToDate,
      })),
    );
    setStatus(
      type === 'customer'
        ? t('batchExport.selectedCustomersCount', { count: parties.length.toLocaleString(loc()) })
        : t('batchExport.selectedSuppliersCount', { count: parties.length.toLocaleString(loc()) }),
    );
  };

  const buildExport = (item: (typeof prepared)[number]) => {
    if (!item.party || item.fabricItems.length === 0) return null;
    const balanceType = type === 'customer' ? arAccountingDebitSide() : t('accountStatement.creditToSupplier');
    const partyName = type === 'customer' ? (item.party as Customer).name : (item.party as Supplier).company;
    const fileName = `كشف_حساب_${makeSafeFileName(partyName)}_${item.fromDate}_${item.toDate}.pdf`;
    const common = {
      fromDate: item.fromDate,
      toDate: item.toDate,
      fabricItems: item.fabricItems,
      totals: item.totals,
      balance: { amount: Math.abs(item.totals.totalRemaining), type: balanceType },
      hideFinancialColumns,
    };

    const pdfHtml =
      type === 'customer'
        ? renderCustomerStatementPdfHtml({
            ...common,
            customerName: (item.party as Customer).name,
            customerPhone: (item.party as Customer).phone,
            customerAddress: (item.party as Customer).address,
          })
        : renderSupplierStatementPdfHtml({
            ...common,
            supplierName: (item.party as Supplier).name,
            supplierCompany: (item.party as Supplier).company,
            supplierPhone: (item.party as Supplier).phone,
          });

    return { partyName, fileName, pdfHtml, balanceType };
  };

  const isRowExportable = (item: (typeof prepared)[number]) => {
    if (!item.party) return false;
    if (isUuid(item.party.id)) return true;
    return item.fabricItems.length > 0;
  };

  const getRowPreview = (item: (typeof prepared)[number]) => {
    if (item.party && isUuid(item.party.id)) {
      const preview = apiPreviews[item.id];
      if (preview) {
        return { rowCount: preview.rowCount, balance: preview.balance, loading: preview.loading };
      }
      return { rowCount: 0, balance: 0, loading: true };
    }
    return {
      rowCount: item.totals.itemCount,
      balance: Math.abs(item.totals.totalRemaining),
      loading: false,
    };
  };

  const exportBatch = async (sendTelegram: boolean, excel = false) => {
    const validRows = prepared.filter(isRowExportable);
    if (!validRows.length) {
      showToast({ type: 'warning', message: t('batchExport.noExportableStatements') });
      return;
    }

    setBusy(true);
    try {
      for (let index = 0; index < validRows.length; index += 1) {
        const item = validRows[index];
        if (!item.party) continue;
        if (isUuid(item.party.id)) {
          setStatus(t('batchExport.progressLine', { current: index + 1, total: validRows.length, name: type === 'customer' ? (item.party as Customer).name : (item.party as Supplier).company }));

          // مورد بعملة واحدة غير الدولار: كشفه بعملته الأصلية (كما شاشة الكشف) لا محوّلاً للدولار
          let nativeCur: string | null = null;
          if (type === 'supplier') {
            try {
              const byCur = (await getSupplierStatementByCurrency(item.party.id, { fromDate: item.fromDate, toDate: item.toDate })).data.byCurrency ?? [];
              if (byCur.length === 1 && String(byCur[0].currency).toUpperCase() !== 'USD') nativeCur = String(byCur[0].currency).toUpperCase();
            } catch { nativeCur = null; }
          }
          const statementRes =
            type === 'customer'
              ? await getCustomerStatement(item.party.id, { fromDate: item.fromDate, toDate: item.toDate })
              : await getSupplierStatement(item.party.id, { fromDate: item.fromDate, toDate: item.toDate, ...(nativeCur ? { currency: nativeCur } : {}) });

          // كل فواتير المورد حتى نهاية الفترة (لقيود التسوية)، ثم تُقيَّد فواتير العرض بالفترة
          const allSvc = type === 'supplier'
            ? ((await getSupplierServiceInvoiceDetails(item.party.id, { toDate: item.toDate }).catch(() => null))?.data ?? [])
            : [];
          const statement = type === 'supplier' && viewMode === 'current' ? applyOperationalView(statementRes.data, allSvc) : statementRes.data;
          const serviceInvoices = allSvc.filter((iv) => iv.supplierInvoiceDate >= item.fromDate && iv.supplierInvoiceDate <= item.toDate);
          const partyName =
            type === 'customer'
              ? statement.customer?.name || (item.party as Customer).name
              : statement.supplier?.name || (item.party as Supplier).company;

          const invoiceDetails =
            type === 'customer'
              ? await loadCustomerSaleInvoiceDetails(item.party.id, item.fromDate, item.toDate)
              : null;

          const fileName = type === 'customer'
            ? `${buildCustomerStatementFileName(partyName, item.fromDate, item.toDate)}.pdf`
            : `${buildSupplierStatementFileName(partyName, item.fromDate, item.toDate)}${viewMode === 'detail' ? '_تفصيلي' : ''}.pdf`;
          const pdfHtml =
            type === 'customer'
              ? buildTelegramCustomerAccountStatementHtml({
                  customerName: partyName,
                  customerPhone: statement.customer?.phone ?? null,
                  customerAddress: statement.customer?.address ?? null,
                  fromDate: item.fromDate,
                  toDate: item.toDate,
                  openingBalance: statement.openingBalance,
                  rows: statement.rows,
                  totals: statement.totals,
                  invoiceDetailsBySourceId: invoiceDetails?.invoiceDetailsBySourceId,
                  invoiceDetailsByDocumentNo: invoiceDetails?.invoiceDetailsByDocumentNo,
                  saleInvoices: invoiceDetails?.invoices,
                })
              : renderSupplierAccountStatementPdfHtml({
                  supplierCompany: partyName,
                  supplierName: null,
                  supplierPhone: statement.supplier?.phone ?? null,
                  fromDate: item.fromDate,
                  toDate: item.toDate,
                  openingBalance: statement.openingBalance,
                  rows: statement.rows,
                  totals: statement.totals,
                  serviceInvoices,
                  viewMode,
                });

          if (excel) exportHtmlToExcel(pdfHtml, fileName.replace(/\.pdf$/i, ''), 'كشف');
          else await exportPrintHtmlToPdf(pdfHtml, fileName.replace(/\.pdf$/i, ''));

          if (sendTelegram) {
            const closing = statement.totals.closingBalance;
            const closingLabel =
              type === 'customer'
                ? (closing >= 0 ? arAccountingDebitSide() : arAccountingCreditSide())
                : (closing >= 0 ? t('accountStatement.creditToSupplier') : t('accountStatement.debitToUs'));
            await sendTelegramAccountStatementPdf({
              partyType: type,
              partyId: item.party.id,
              partyName,
              fromDate: item.fromDate,
              toDate: item.toDate,
              openingBalance: statement.openingBalance,
              debitTotal: statement.totals.debit,
              creditTotal: statement.totals.credit,
              closingLabel,
              closingAmount: Math.abs(closing),
              currency: statement.rows[0]?.currency ?? nativeCur ?? 'USD',
              rowsCount: statement.rows.length,
              pdfHtml,
              fileName,
            });
          }
          continue;
        }

        const exportData = buildExport(item);
        if (!exportData) continue;
        setStatus(t('batchExport.progressLine', { current: index + 1, total: validRows.length, name: exportData.partyName }));
        if (excel) exportHtmlToExcel(exportData.pdfHtml, exportData.fileName.replace(/\.pdf$/i, ''), 'كشف');
        else await exportPrintHtmlToPdf(exportData.pdfHtml, exportData.fileName.replace(/\.pdf$/i, ''), { orientation: 'portrait' });
        if (sendTelegram) {
          await sendTelegramStatementPdf({
            partyType: type,
            partyId: item.party.id,
            partyName: exportData.partyName,
            fromDate: item.fromDate,
            toDate: item.toDate,
            itemCount: item.totals.itemCount,
            totalAmount: item.totals.totalAmount,
            totalPayments: item.totals.totalPayments,
            balanceLabel: exportData.balanceType,
            balanceAmount: Math.abs(item.totals.totalRemaining),
            pdfHtml: exportData.pdfHtml,
            fileName: exportData.fileName,
          });
        }
      }
      setStatus(sendTelegram ? t('batchExport.exportedAndSentTelegram') : t('batchExport.exportedOnly'));
    } catch (error) {
      console.error('Batch statement export failed', error);
      showToast({ type: 'error', message: t('batchExport.batchExportFailed') });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4" role="dialog" aria-modal="true">
      <div className="w-full max-w-6xl overflow-hidden rounded-xl border border-slate-200 bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <h3 className="text-xl font-bold text-slate-900">{title}</h3>
          <button type="button" onClick={onClose} className="rounded-lg p-2 text-slate-500 hover:bg-slate-100" aria-label={t('batchExport.close')}>
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="max-h-[70vh] overflow-auto p-6">
          {type === 'supplier' && (
            <div className="mb-3 flex items-center gap-2 text-sm" data-testid="batch-view-mode">
              <span className="font-bold text-slate-600">وضع العرض:</span>
              <div className="flex overflow-hidden rounded-lg border border-slate-200 font-bold">
                <button type="button" onClick={() => setViewMode('current')} className={`px-3 py-1.5 ${viewMode === 'current' ? 'bg-indigo-600 text-white' : 'bg-white text-slate-600'}`}>العرض الحالي</button>
                <button type="button" onClick={() => setViewMode('detail')} className={`px-3 py-1.5 ${viewMode === 'detail' ? 'bg-indigo-600 text-white' : 'bg-white text-slate-600'}`}>العرض التفصيلي</button>
              </div>
            </div>
          )}
          <table className="w-full min-w-[820px] text-right text-sm">
            <thead className="bg-slate-800 text-white">
              <tr>
                <th className="px-4 py-3">#</th>
                <th className="px-4 py-3">{partyLabel}</th>
                <th className="px-4 py-3">{t('batchExport.colFromDate')}</th>
                <th className="px-4 py-3">{t('batchExport.colToDate')}</th>
                <th className="px-4 py-3">{t('batchExport.colStatementLines')}</th>
                <th className="px-4 py-3">{t('batchExport.colBalance')}</th>
                <th className="px-4 py-3"></th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {prepared.map((item, index) => {
                const preview = getRowPreview(item);
                return (
                <tr key={item.id} className="bg-white">
                  <td className="px-4 py-3 font-semibold text-slate-500">{index + 1}</td>
                  <td className="px-4 py-3">
                    <SmartPartySearch
                      options={parties.map((party) => ({ id: party.id, name: type === 'customer' ? (party as Customer).name : `${(party as Supplier).company} - ${(party as Supplier).name}` }))}
                      selectedId={item.partyId}
                      onSelect={(id: string) => { if (id) updateRow(item.id, { partyId: id }); }}
                      placeholder={type === 'customer' ? 'ابحث عن العميل' : 'ابحث عن المورد'}
                    />
                  </td>
                  <td className="px-4 py-3">
                    <DateInput
                      value={item.fromDate}
                      onChange={(event) => updateRow(item.id, { fromDate: event.target.value })}
                      className="w-full rounded-lg border border-slate-200 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    />
                  </td>
                  <td className="px-4 py-3">
                    <DateInput
                      value={item.toDate}
                      onChange={(event) => updateRow(item.id, { toDate: event.target.value })}
                      className="w-full rounded-lg border border-slate-200 px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    />
                  </td>
                  <td className="px-4 py-3 font-semibold text-indigo-700">
                    {preview.loading ? <Loader2 className="inline h-4 w-4 animate-spin text-slate-400" /> : preview.rowCount.toLocaleString(loc())}
                  </td>
                  <td className="px-4 py-3 font-semibold text-slate-800">
                    {preview.loading ? <Loader2 className="inline h-4 w-4 animate-spin text-slate-400" /> : preview.balance.toLocaleString(loc())}
                  </td>
                  <td className="px-4 py-3">
                    <button
                      type="button"
                      onClick={() => removeRow(item.id)}
                      disabled={rows.length === 1}
                      className="rounded-lg border border-rose-100 p-2 text-rose-600 hover:bg-rose-50 disabled:cursor-not-allowed disabled:opacity-40"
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

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={addRow}
                className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 font-medium text-slate-700 hover:bg-slate-50"
              >
                <Plus className="h-4 w-4" />
                <span>{t('batchExport.addRow')}</span>
              </button>
              <button
                type="button"
                onClick={selectAllParties}
                disabled={busy || parties.length === 0}
                className="inline-flex items-center gap-2 rounded-lg border border-indigo-200 bg-indigo-50 px-4 py-2 font-bold text-indigo-700 hover:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-50"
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

        <div className="flex flex-wrap justify-end gap-3 border-t border-slate-200 bg-slate-50 px-6 py-4">
          <button
            type="button"
            onClick={() => exportBatch(false)}
            disabled={busy}
            className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-4 py-2 font-semibold text-slate-700 hover:bg-white/80 disabled:opacity-60"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
            <span>{t('batchExport.exportPdf')}</span>
          </button>
          <ExportExcelButton disabled={busy} onExport={() => exportBatch(false, true)} className="inline-flex items-center gap-2 rounded-lg border border-emerald-600 bg-white px-4 py-2 font-semibold text-emerald-700 hover:bg-emerald-50 disabled:opacity-60" />
          <button
            type="button"
            onClick={() => exportBatch(true)}
            disabled={busy}
            className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
          >
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
            <span>{t('batchExport.exportAndSendTelegram')}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
