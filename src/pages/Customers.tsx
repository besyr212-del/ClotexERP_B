import { DateInput } from '../components/common/DateInput';
import { useLiveRefresh } from '../lib/liveSync';
import { ExportExcelButton } from '../components/common/ExportExcelButton';
import { exportHtmlToExcel } from '../lib/excelExport';
import React, { useCallback, useEffect, useState } from 'react';
import { useScreenPage } from '../lib/navState';
/** يبقى آخر نص بحث حياً عبر الملاحة (عند الرجوع من كشف حساب عميل) بدون إعادة كتابته. */
let lastCustomersSearchTerm = '';
import { useTranslation } from 'react-i18next';
import i18n from '../i18n/config';
import { arAccountingCreditSide, arAccountingDebitSide } from '../lib/i18n/arTerminology';
import { Calendar, Check, Download, FileText, FileUp, Loader2, Pencil, Plus, Printer, RefreshCw, Search, Send, Tags, Trash2, X } from 'lucide-react';
import {
  type ApiCustomer,
  type CustomerPayload,
  type CustomerPurgePreviewDto,
  createCustomer,
  deleteCustomerAccount,
  listCustomers,
  listCustomerCategories,
  type CustomerCategoriesResult,
  type CustomerCurrencyFinance,
  listSalesReps,
  createSalesRep,
  type SalesRepCandidate,
  previewCustomerPurge,
  toggleCustomerStatus,
  updateCustomer,
} from '../lib/api/customersApi';
import { ApiRequestError } from '../lib/api/client';
import { useToast } from '../components/NonBlockingToast';
import { focusNextFormControl } from '../lib/forms/enterNavigation';
import { useNavigate } from 'react-router-dom';
import { History } from 'lucide-react';
import { canAccessRoute } from '../lib/permissionNav';
import { getCustomerStatement } from '../lib/api/partyStatementsApi';
import { fetchMe, type AuthUser } from '../lib/api/authApi';
import { PartyLocations } from '../components/parties/PartyLocations';
import { getPartyMetaSummary, type PartyMetaSummaryRow } from '../lib/api/partyMetaApi';
import { canEditDirectUser, canSeeCustomerFinanceUser, canSeeFinanceUser } from '../lib/priceAccess';
import { EditRequestBar } from '../components/EditRequestBar';
import { exportPrintHtmlToPdf } from '../lib/printing/documentPrint';
import { buildTelegramCustomerAccountStatementHtml } from '../lib/printing/telegramDocumentHtml';
import { DUES_REPORT_TABLE_HEAD_CSS, sanitizePartyNotesForExport } from '../lib/printing/sanitizeExportNotes';
import { loadCustomerSaleInvoiceDetails } from '../lib/customerStatementInvoiceDetails';
import { BRAND } from '../branding';
import { CustomerStatementImportModal } from '../components/customers/CustomerStatementImportModal';
import { CustomerOpeningImportModal } from '../components/customers/CustomerOpeningImportModal';
import { A4PreviewModal } from '../components/printing/A4PreviewModal';
import { sendTelegramAccountStatementPdf } from '../lib/telegramStatement';
import { todayYmd } from '../lib/businessDate';
import { WhatsAppButton } from '../components/customers/WhatsAppButton';
import { CustomerCategoriesModal } from '../components/customers/CustomerCategoriesModal';
import { CustomerBulkClassifyModal } from '../components/customers/CustomerBulkClassifyModal';
import { CustomerRegisterPrintModal } from '../components/customers/CustomerRegisterPrintModal';
import { CustomerOrderToleranceField } from '../components/customers/CustomerOrderToleranceField';
import { CustomerFileModal } from '../components/customers/CustomerFileModal';

const emptyForm = (): CustomerPayload => ({
  name: '', code: '', phone: '', email: '', address: '', notes: '',
  telegramChatId: '', telegramEnabled: false, telegramLabel: '', categoryIds: [],
});

export const Customers = () => {
  const { t } = useTranslation('customers');
  const navigate = useNavigate();
  const { showToast } = useToast();
  const [customers, setCustomers] = useState<ApiCustomer[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState(new URLSearchParams(window.location.search).get('search') ?? lastCustomersSearchTerm);
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [salesReps, setSalesReps] = useState<SalesRepCandidate[]>([]);
  const [repFilter, setRepFilter] = useState('');
  const [catFilter, setCatFilter] = useState<string[]>([]);
  const [debtorOnly, setDebtorOnly] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [catsData, setCatsData] = useState<CustomerCategoriesResult | null>(null);
  const [catsModalOpen, setCatsModalOpen] = useState(false);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [printOpen, setPrintOpen] = useState(false);
  const [fileTarget, setFileTarget] = useState<ApiCustomer | null>(null);
  const [financeTotals, setFinanceTotals] = useState<Array<CustomerCurrencyFinance & { customers: number }> | undefined>(undefined);
  const loadCats = useCallback(() => { void listCustomerCategories().then(setCatsData).catch(() => setCatsData(null)); }, []);
  useEffect(() => { loadCats(); }, [loadCats]);
  useEffect(() => { void listSalesReps().then(setSalesReps).catch(() => setSalesReps([])); }, []);
  const [page, setPage] = useScreenPage('page', 1);
  const pageSize = 20;
  const [reminderDate, setReminderDate] = useState<string>(() => todayYmd());

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [isImportModalOpen, setIsImportModalOpen] = useState(false);
  const [isOpeningImportOpen, setIsOpeningImportOpen] = useState(false);
  const [isA4PreviewOpen, setIsA4PreviewOpen] = useState(false);
  const [isTelegramExportOpen, setIsTelegramExportOpen] = useState(false);
  const [telegramSelectionMode, setTelegramSelectionMode] = useState(false);
  const [editTarget, setEditTarget] = useState<ApiCustomer | null>(null);
  // الحساب بلا صلاحية مالية لا يرى كشف الحساب ولا الأرصدة؛ وبلا تعديل مباشر يحتاج إذن المسؤول للتعديل.
  const [me, setMe] = useState<AuthUser | null>(null);
  useEffect(() => { void fetchMe().then(setMe).catch(() => setMe(null)); }, []);
  const [partyMeta, setPartyMeta] = useState<Record<string, PartyMetaSummaryRow>>({});
  const loadPartyMeta = useCallback(() => { void getPartyMetaSummary('customers').then(setPartyMeta).catch(() => setPartyMeta({})); }, []);
  useEffect(() => { loadPartyMeta(); }, [loadPartyMeta]);
  const showFinance = canSeeFinanceUser(me, 'customers');
  // «عرض المعلومات المالية للعملاء»: صلاحية مستقلة (الخادم لا يرسل المالية لغير المخوَّل أصلاً)
  const canFin = canSeeCustomerFinanceUser(me);
  const editDirect = canEditDirectUser(me, 'customers');
  const [editAllowed, setEditAllowed] = useState(false);
  const [form, setForm] = useState<CustomerPayload>(emptyForm());
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [telegramSelectedIds, setTelegramSelectedIds] = useState<Set<string>>(new Set());
  const [telegramCustomers, setTelegramCustomers] = useState<ApiCustomer[]>([]);
  const [telegramSearch, setTelegramSearch] = useState('');
  const [telegramFromDate, setTelegramFromDate] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1).toISOString().slice(0, 10);
  });
  const [telegramToDate, setTelegramToDate] = useState(() => todayYmd());
  const [telegramBusy, setTelegramBusy] = useState(false);
  const [telegramStatus, setTelegramStatus] = useState('');

  const [deleteTarget, setDeleteTarget] = useState<ApiCustomer | null>(null);
  const [deletePreview, setDeletePreview] = useState<CustomerPurgePreviewDto | null>(null);
  const [deletePreviewLoading, setDeletePreviewLoading] = useState(false);
  const [deleteConfirmName, setDeleteConfirmName] = useState('');
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const res = await listCustomers({
        search: search || undefined,
        status: statusFilter === 'all' ? undefined : statusFilter,
        salesRepId: repFilter || undefined,
        categoryIds: catFilter.length ? catFilter : undefined,
        debtor: debtorOnly && canFin,
        finance: canFin,
        page, pageSize,
      });
      setCustomers(res.data);
      setTotal(res.total);
      setFinanceTotals(res.financeTotals);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('errors.loadFailed'));
    } finally { setLoading(false); }
  }, [search, statusFilter, repFilter, catFilter, debtorOnly, canFin, page]);

  useEffect(() => { load(); }, [load]);
  useLiveRefresh(['customers', 'accounts', 'treasury', 'sales'], load);

  const openAdd = () => { setEditTarget(null); setForm(emptyForm()); setSaveError(null); setIsModalOpen(true); };
  const openEdit = (c: ApiCustomer) => {
    setEditAllowed(false);
    setEditTarget(c);
    setForm({
      name: c.name,
      code: c.code,
      phone: c.phone || '',
      email: c.email || '',
      address: c.address || '',
      notes: c.notes || '',
      telegramChatId: c.telegram_chat_id || '',
      telegramEnabled: c.telegram_enabled,
      telegramLabel: c.telegram_label || '',
      salesRepId: c.sales_rep_id ?? null,
      categoryIds: (c.categories ?? []).map((x) => x.id),
    });
    setSaveError(null);
    setIsModalOpen(true);
  };
  const closeModal = () => { setIsModalOpen(false); setEditTarget(null); setEditAllowed(false); };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true); setSaveError(null);
    try {
      if (editTarget) { await updateCustomer(editTarget.id, form); }
      else { await createCustomer(form); }
      closeModal(); load(); loadCats();
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : t('errors.saveFailed'));
    } finally { setSaving(false); }
  };

  const handleToggle = async (id: string) => {
    try {
      const res = await toggleCustomerStatus(id);
      setCustomers(c => c.map(x => x.id === id ? { ...x, is_active: res.is_active } : x));
    } catch { /* no-op */ }
  };

  const openDeleteModal = async (customer: ApiCustomer) => {
    setDeleteTarget(customer);
    setDeletePreview(null);
    setDeleteConfirmName('');
    setDeleteError(null);
    setDeletePreviewLoading(true);
    try {
      const preview = await previewCustomerPurge(customer.id);
      setDeletePreview(preview);
    } catch (e) {
      setDeleteError(e instanceof ApiRequestError ? e.message : t('errors.deletePreviewFailed'));
    } finally {
      setDeletePreviewLoading(false);
    }
  };

  const closeDeleteModal = () => {
    if (deleteBusy) return;
    setDeleteTarget(null);
    setDeletePreview(null);
    setDeleteConfirmName('');
    setDeleteError(null);
  };

  const handleDeleteCustomer = async () => {
    if (!deleteTarget || !deletePreview) return;
    if (deleteConfirmName.trim() !== deleteTarget.name.trim()) {
      setDeleteError(t('errors.confirmNameRequired'));
      return;
    }
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await deleteCustomerAccount(deleteTarget.id);
      showToast({ type: 'success', message: t('toast.deleteSuccess', { name: deleteTarget.name }) });
      closeDeleteModal();
      void load();
    } catch (e) {
      setDeleteError(e instanceof ApiRequestError ? e.message : t('errors.deleteFailed'));
    } finally {
      setDeleteBusy(false);
    }
  };

  const totalPages = Math.ceil(total / pageSize);
  const formatMoney = (value: number) => value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const escapeHtml = (value: unknown) =>
    String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');

  const renderCustomersReminderHtml = () => {
    const rows = customers
      .flatMap((customer) => {
        const lines = canFin && customer.finance?.length ? customer.finance : [{ currency: '—', previousBalance: 0, ordersValue: 0, payments: 0, remaining: 0 }];
        return lines.map((x) => {
          const debit = x.previousBalance + x.ordersValue;
          return `
          <tr>
            <td>${escapeHtml(customer.code)}</td>
            <td class="customer-name">${escapeHtml(customer.name)}</td>
            <td>${formatMoney(debit)}</td>
            <td>${formatMoney(x.payments)}</td>
            <td>${formatMoney(debit)}</td>
            <td>${formatMoney(x.remaining)}</td>
            <td>${escapeHtml(x.currency)}</td>
            <td>${escapeHtml(sanitizePartyNotesForExport(customer.notes))}</td>
          </tr>
        `;
        });
      })
      .join('');

    return `
      <!doctype html>
      <html lang="${i18n.language === 'ar' ? 'ar' : 'tr'}" dir="rtl">
        <head>
          <meta charset="utf-8" />
          <title>${t('duesReport.customerTitle', { ns: 'terminology' })}</title>
          <style>
            @page { size: A4; margin: 10mm; }
            body { font-family: Arial, Tahoma, sans-serif; color: #0f172a; font-size: 14px; }
            .head { display:flex; justify-content:space-between; align-items:center; border-bottom:2px solid #1e293b; padding-bottom:8px; margin-bottom:10px; }
            .brand { font-weight:900; font-size:18px; color:#1e293b; }
            .title { text-align:center; margin: 8px 0; font-weight:900; font-size:20px; }
            .meta { display:flex; justify-content:space-between; margin-bottom:8px; color:#334155; font-size:12px; }
            table { width:100%; border-collapse:collapse; }
            th, td { border:1px solid #cbd5e1; padding:6px; text-align:right; font-size:14px; font-weight:700; }
            .customer-name { font-size:20px; font-weight:700; }
            ${DUES_REPORT_TABLE_HEAD_CSS}
            tbody tr:nth-child(even) { background:#f8fafc; }
          </style>
        </head>
        <body>
          <div class="head">
            <div class="brand">${escapeHtml(BRAND.name)}</div>
            <div>${escapeHtml(BRAND.descriptionAr)}</div>
          </div>
          <div class="title">${t('duesReport.customerTitle', { ns: 'terminology' })}</div>
          <div class="meta">
            <div>${t('duesReport.reminderDate', { ns: 'terminology' })} ${escapeHtml(reminderDate)}</div>
            <div>${t('duesReport.customerCount', { ns: 'terminology' })} ${customers.length}</div>
          </div>
          <table>
            <thead>
              <tr>
                <th>${t('duesReport.colCode', { ns: 'terminology' })}</th>
                <th class="customer-name">${t('duesReport.colCustomerName', { ns: 'terminology' })}</th>
                <th>${t('duesReport.colTotal', { ns: 'terminology' })}</th>
                <th>${t('duesReport.colCredit', { ns: 'terminology' })}</th>
                <th>${t('duesReport.colDebit', { ns: 'terminology' })}</th>
                <th>${t('duesReport.colRemaining', { ns: 'terminology' })}</th>
                <th>${t('duesReport.colCurrency', { ns: 'terminology' })}</th>
                <th>${t('duesReport.colNote', { ns: 'terminology' })}</th>
              </tr>
            </thead>
            <tbody>
              ${rows || `<tr><td colspan="8" style="text-align:center;">${t('duesReport.noData', { ns: 'terminology' })}</td></tr>`}
            </tbody>
          </table>
        </body>
      </html>
    `;
  };

  const handleExportCustomersPdf = async () => {
    const html = renderCustomersReminderHtml();
    await exportPrintHtmlToPdf(html, `${t('fileName.customerDuesPrefix')}_${reminderDate}`, { orientation: 'portrait' });
  };

  const handlePrintCustomersA4 = () => {
    setIsA4PreviewOpen(true);
  };

  const openTelegramExportLegacy = async () => {
    setTelegramSelectionMode(true);
    setTelegramStatus('');
    try {
      const res = await listCustomers({ status: 'active', page: 1, pageSize: 1000 });
      void res;
      const enabled = res.data.filter((c) => c.telegram_enabled || c.telegram_chat_id).map((c) => c.id);
      setTelegramSelectedIds(new Set(enabled));
    } catch (e) {
      setTelegramStatus(e instanceof Error ? e.message : t('telegram.loadCustomersFailed'));
    }
  };

  const toggleTelegramCustomer = (id: string) => {
    setTelegramSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const hasTelegramLink = (customer: ApiCustomer) =>
    Boolean(customer.telegram_enabled && String(customer.telegram_chat_id || '').trim());

  const safePdfName = (value: string) =>
    value.replace(/[\\/:*?"<>|]+/g, '_').replace(/\s+/g, '_').slice(0, 120) || 'customer';

  const joinPdfPath = (folderPath: string, fileName: string) =>
    `${folderPath.replace(/[\\/]+$/, '')}\\${fileName.replace(/\.pdf$/i, '')}.pdf`;

  const toggleTelegramSelectionMode = () => {
    setTelegramSelectionMode((current) => {
      const next = !current;
      if (!next) {
        setTelegramSelectedIds(new Set());
        setTelegramStatus('');
      } else {
        setTelegramStatus(t('telegram.hintSelect'));
      }
      return next;
    });
  };

  const sendSelectedCustomerStatements = async () => {
    const selected = customers.filter((c) => telegramSelectedIds.has(c.id) && hasTelegramLink(c));
    if (!selected.length) {
      setTelegramStatus(t('telegram.selectAtLeastOne'));
      return;
    }
    if (!window.fabricApp?.pickPdfFolder || !window.fabricApp?.printToPdf) {
      setTelegramStatus(t('telegram.needsElectron'));
      return;
    }
    const folderPath = await window.fabricApp.pickPdfFolder();
    if (!folderPath) {
      setTelegramStatus(t('telegram.folderCancelled'));
      return;
    }
    setTelegramBusy(true);
    setTelegramStatus(t('telegram.preparingStart'));
    try {
      let exported = 0;
      let sent = 0;
      for (let i = 0; i < selected.length; i += 1) {
        const customer = selected[i];
        setTelegramStatus(t('telegram.preparingProgress', { index: i + 1, total: selected.length, name: customer.name }));
        const res = await getCustomerStatement(customer.id, {
          fromDate: telegramFromDate,
          toDate: telegramToDate,
        });
        const statement = res.data;
        const party = statement.customer;
        const partyName = party?.name || customer.name;
        const invoiceDetails = await loadCustomerSaleInvoiceDetails(
          customer.id,
          telegramFromDate,
          telegramToDate,
        );
        const pdfHtml = buildTelegramCustomerAccountStatementHtml({
          customerName: partyName,
          customerPhone: party?.phone ?? customer.phone ?? null,
          customerAddress: party?.address ?? customer.address ?? null,
          fromDate: telegramFromDate,
          toDate: telegramToDate,
          openingBalance: statement.openingBalance,
          rows: statement.rows,
          totals: statement.totals,
          invoiceDetailsBySourceId: invoiceDetails.invoiceDetailsBySourceId,
          invoiceDetailsByDocumentNo: invoiceDetails.invoiceDetailsByDocumentNo,
          saleInvoices: invoiceDetails.invoices,
        });
        const closing = statement.totals.closingBalance;
        const fileName = `${t('fileName.accountStatementPrefix')}_${safePdfName(partyName)}_${telegramFromDate}_${telegramToDate}.pdf`;
        const pdfResult = await window.fabricApp.printToPdf(pdfHtml, {
          pageSize: 'A4',
          defaultFileName: fileName,
          outputPath: joinPdfPath(folderPath, fileName),
          margins: { top: 6, right: 6, bottom: 6, left: 6 },
        });
        if (!pdfResult.ok) {
          throw new Error(pdfResult.error || t('telegram.pdfSaveFailed', { name: partyName }));
        }
        exported += 1;
        await sendTelegramAccountStatementPdf({
          partyType: 'customer',
          partyId: customer.id,
          partyName,
          fromDate: telegramFromDate,
          toDate: telegramToDate,
          openingBalance: statement.openingBalance,
          debitTotal: statement.totals.debit,
          creditTotal: statement.totals.credit,
          closingLabel: closing >= 0 ? arAccountingDebitSide() : arAccountingCreditSide(),
          closingAmount: Math.abs(closing),
          currency: statement.rows[0]?.currency ?? 'USD',
          rowsCount: statement.rows.length,
          pdfHtml,
          fileName: `${t('fileName.accountStatementPrefix')}_${partyName.replace(/[\\/:*?"<>|]+/g, '_')}_${telegramFromDate}_${telegramToDate}.pdf`,
        });
        sent += 1;
      }
      setTelegramStatus(t('telegram.sentSuccess'));
    } catch (e) {
      setTelegramStatus(e instanceof Error ? e.message : t('telegram.sendFailed'));
    } finally {
      setTelegramBusy(false);
    }
  };

  const filteredTelegramCustomers = telegramCustomers.filter((customer) => {
    const q = telegramSearch.trim().toLowerCase();
    if (!q) return true;
    return [customer.name, customer.code, customer.phone, customer.telegram_label, customer.telegram_chat_id]
      .filter(Boolean)
      .some((value) => String(value).toLowerCase().includes(q));
  });

  const toggleCatFilter = (id: string) => {
    setCatFilter((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
    setPage(1);
  };
  const toggleSelected = (id: string) =>
    setSelectedIds((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const categoryBadges = (c: ApiCustomer) =>
    (c.categories ?? []).length ? (
      <div className="flex flex-wrap gap-1">
        {(c.categories ?? []).map((x) => (
          <span key={x.id} className="rounded-full bg-indigo-50 px-2 py-0.5 text-[11px] font-bold text-indigo-700">{x.name}</span>
        ))}
      </div>
    ) : <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-bold text-slate-500">غير مصنف</span>;

  /** قيمة مالية لكل عملة على حدة (سطر لكل عملة، بلا جمع بين العملات). */
  const financeCol = (c: ApiCustomer, field: keyof Omit<CustomerCurrencyFinance, 'currency'>) =>
    c.finance?.length ? (
      <div dir="ltr" className="space-y-0.5 text-right">
        {c.finance.map((x) => (
          <div key={x.currency} className="whitespace-nowrap"><span className="mr-1 text-[10px] font-bold text-slate-400">{x.currency}</span>{formatMoney(x[field])}</div>
        ))}
      </div>
    ) : <span className="text-slate-300">—</span>;

  const rowActions = (c: ApiCustomer) => (
    <div className="flex flex-wrap items-center gap-1">
      <button onClick={() => setFileTarget(c)} data-testid="customer-file-open" title="ملف العميل"
        className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2 py-1 text-xs font-bold text-slate-700 transition hover:bg-slate-200">
        <FileText className="h-3.5 w-3.5" /> الملف
      </button>
      {canAccessRoute(me, '/customers/log') && <button
        onClick={() => navigate(`/customers/log?partyId=${encodeURIComponent(c.id)}`)}
        data-testid="customer-audit-log-btn"
        title="سجل العمليات"
        className="inline-flex items-center gap-1 rounded-lg bg-purple-50 px-2 py-1 text-xs font-bold text-[#4C3890] transition hover:bg-purple-100"
      >
        <History className="h-3.5 w-3.5" /> سجل العمليات
      </button>}
      {showFinance && <button
        onClick={() => navigate(`/customers/statement?customerId=${encodeURIComponent(c.id)}`)}
        title={t('table.statementActionTitle')}
        className="px-2 py-1 text-xs font-bold text-indigo-700 bg-indigo-50 hover:bg-indigo-100 rounded-lg transition"
      >
        {t('table.statementAction')}
      </button>}
      <button onClick={() => openEdit(c)} title={t('table.editActionTitle')} className="p-1.5 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg transition">
        <Pencil className="w-4 h-4" />
      </button>
      {editDirect && <button
        onClick={() => void handleToggle(c.id)}
        title={c.is_active ? t('table.disableAccountTitle') : t('table.enableAccountTitle')}
        className={`px-2 py-1 text-xs font-bold rounded-lg transition ${
          c.is_active ? 'text-amber-700 bg-amber-50 hover:bg-amber-100' : 'text-emerald-700 bg-emerald-50 hover:bg-emerald-100'
        }`}
      >
        {c.is_active ? t('table.disable') : t('table.enable')}
      </button>}
      {editDirect && <button
        type="button"
        onClick={() => void openDeleteModal(c)}
        title={t('table.deleteActionTitle')}
        className="px-2 py-1 text-xs font-bold rounded-lg transition text-rose-700 bg-rose-50 hover:bg-rose-100 inline-flex items-center gap-1"
      >
        <Trash2 className="w-3.5 h-3.5" />
        {t('table.delete')}
      </button>}
    </div>
  );

  const printFilters = {
    search: search || undefined,
    status: statusFilter === 'all' ? undefined : statusFilter,
    salesRepId: repFilter || undefined,
    categoryIds: catFilter.length ? catFilter : undefined,
    debtor: debtorOnly && canFin ? true : undefined,
  };
  const printFilterLabels: string[] = [
    ...(search ? [`بحث: ${search}`] : []),
    ...(statusFilter !== 'all' ? [statusFilter === 'active' ? 'نشط' : 'موقوف'] : []),
    ...(repFilter ? [`المندوب: ${repFilter === 'none' ? 'بلا مندوب' : salesReps.find((r) => r.id === repFilter)?.full_name ?? ''}`] : []),
    ...(catFilter.length ? [`التصنيف: ${catFilter.map((id) => (id === 'none' ? 'غير مصنف' : catsData?.categories.find((x) => x.id === id)?.name ?? '')).join('، ')}`] : []),
    ...(debtorOnly && canFin ? ['عليهم رصيد'] : []),
  ];

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <A4PreviewModal
        open={isA4PreviewOpen}
        title={t('page.title')}
        html={renderCustomersReminderHtml()}
        pageSize="A4"
        defaultFileName={`${t('fileName.customerDuesPrefix')}_${reminderDate}.pdf`}
        onClose={() => setIsA4PreviewOpen(false)}
        onPrinted={() => setIsA4PreviewOpen(false)}
        onExported={() => setIsA4PreviewOpen(false)}
      />
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-bold text-slate-900">{t('page.title')}</h2>
          <p className="text-slate-500 mt-1">{t('page.subtitle')}</p>
        </div>
        <div className="flex items-center gap-2 flex-wrap">
          {canFin && <div className="relative">
            <Calendar className="w-4 h-4 text-slate-400 absolute right-3 top-2.5" />
            <DateInput
              value={reminderDate}
              onChange={(e) => setReminderDate(e.target.value)}
              className="pr-9 pl-3 py-2 border border-slate-200 rounded-lg text-sm bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
              title={t('toolbar.reminderDateTitle')}
            />
          </div>}
          {canFin && <button
            onClick={() => void handleExportCustomersPdf()}
            className="bg-white border border-slate-200 text-slate-700 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-slate-50 transition"
          >
            <Download className="w-4 h-4" />
            <span>{t('toolbar.exportPdf')}</span>
          </button>}
          {canFin && <ExportExcelButton className="bg-white border border-emerald-600 text-emerald-700 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-emerald-50 transition" onExport={() => exportHtmlToExcel(renderCustomersReminderHtml(), `${t('fileName.customerDuesPrefix')}_${reminderDate}`, 'الذمم')} />}
          {canFin && <button
            onClick={handlePrintCustomersA4}
            className="bg-white border border-slate-200 text-slate-700 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-slate-50 transition"
          >
            <Printer className="w-4 h-4" />
            <span>{t('toolbar.printA4')}</span>
          </button>}
          <button
            onClick={() => setPrintOpen(true)}
            data-testid="register-print-open"
            className="bg-[#4C3890] text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-[#3d2d75] transition"
          >
            <Printer className="w-4 h-4" />
            <span>طباعة / تصدير السجل</span>
          </button>
          <button
            onClick={toggleTelegramSelectionMode}
            className={`text-white px-4 py-2 rounded-lg flex items-center gap-2 transition ${
              telegramSelectedIds.size > 0 ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-rose-600 hover:bg-rose-700'
            }`}
          >
            <Send className="w-4 h-4" />
            <span>{t('toolbar.sendTelegramStatements')}</span>
            {telegramSelectedIds.size > 0 && <span className="rounded-full bg-white/20 px-2 py-0.5 text-xs">{telegramSelectedIds.size}</span>}
          </button>
          <button
            onClick={() => setIsImportModalOpen(true)}
            className="bg-emerald-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-emerald-700 transition"
          >
            <FileUp className="w-4 h-4" />
            <span>{t('toolbar.importStatement')}</span>
          </button>
          <button
            onClick={() => setIsOpeningImportOpen(true)}
            data-testid="customers-opening-import"
            className="bg-sky-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-sky-700 transition"
          >
            <FileUp className="w-4 h-4" />
            <span>استيراد أرصدة افتتاحية (Excel)</span>
          </button>
          <button onClick={load} className="p-2 text-slate-500 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg transition">
            <RefreshCw className="w-4 h-4" />
          </button>
          <button onClick={openAdd} className="bg-indigo-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-700 transition">
            <Plus className="w-4 h-4" /><span>{t('toolbar.addCustomer')}</span>
          </button>
        </div>
      </div>

      {telegramSelectionMode && (
        <div className="rounded-2xl border border-sky-200 bg-sky-50/70 p-4 shadow-sm">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-base font-black text-slate-900">{t('telegramBar.title')}</h3>
              <p className="mt-1 text-sm text-slate-600">
                {t('telegramBar.description')}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <DateInput
                value={telegramFromDate}
                onChange={(e) => setTelegramFromDate(e.target.value)}
                className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-sky-500"
                title={t('telegramBar.fromDateTitle')}
              />
              <DateInput
                value={telegramToDate}
                onChange={(e) => setTelegramToDate(e.target.value)}
                className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-sky-500"
                title={t('telegramBar.toDateTitle')}
              />
              <button
                type="button"
                disabled={telegramBusy || telegramSelectedIds.size === 0}
                onClick={() => void sendSelectedCustomerStatements()}
                className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2 text-sm font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {telegramBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                {t('telegramBar.exportSend', { count: telegramSelectedIds.size })}
              </button>
              <button
                type="button"
                onClick={() => setTelegramSelectedIds(new Set())}
                className="rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50"
              >
                {t('telegramBar.cancelSelection')}
              </button>
            </div>
          </div>
          {telegramStatus && <p className="mt-3 text-sm font-bold text-sky-900">{telegramStatus}</p>}
        </div>
      )}

      <CustomerCategoriesModal open={catsModalOpen} onClose={() => setCatsModalOpen(false)} onChanged={() => { loadCats(); void load(); }} />
      <CustomerBulkClassifyModal
        open={bulkOpen}
        categories={catsData?.categories ?? []}
        selectedIds={[...selectedIds]}
        filteredTotal={total}
        filters={{ search: search || undefined, status: statusFilter === 'all' ? undefined : statusFilter, salesRepId: repFilter || undefined, categoryIds: catFilter.length ? catFilter : undefined }}
        onClose={() => setBulkOpen(false)}
        onDone={(r) => {
          setBulkOpen(false);
          showToast({ type: 'success', message: `تم تصنيف ${r.changed} عميل (من ${r.matched})` });
          loadCats(); void load();
        }}
      />
      <CustomerRegisterPrintModal
        open={printOpen}
        onClose={() => setPrintOpen(false)}
        userId={me?.id ?? null}
        canSeeFinance={canFin}
        allTotal={catsData?.total ?? total}
        filteredTotal={total}
        selectedIds={[...selectedIds]}
        filters={printFilters}
        filterLabels={printFilterLabels}
      />
      <CustomerFileModal
        customer={fileTarget}
        categories={catsData?.categories ?? []}
        canSeeFinance={canFin}
        canEdit={editDirect}
        branchName={me?.companyName ?? ''}
        onClose={() => setFileTarget(null)}
        onSaved={() => { setFileTarget(null); loadCats(); void load(); }}
      />

      <CustomerOpeningImportModal open={isOpeningImportOpen} onClose={() => setIsOpeningImportOpen(false)} onImported={() => { void load(); }} />

      <CustomerStatementImportModal
        open={isImportModalOpen}
        onClose={() => setIsImportModalOpen(false)}
        onImported={() => {
          void load();
        }}
      />

      {isTelegramExportOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/55 p-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-4xl overflow-hidden rounded-2xl bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
              <div>
                <h3 className="text-lg font-black text-slate-900">{t('telegramModal.title')}</h3>
                <p className="mt-1 text-sm text-slate-500">{t('telegramModal.description')}</p>
              </div>
              <button onClick={() => setIsTelegramExportOpen(false)} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-700">
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="grid gap-4 border-b border-slate-100 bg-slate-50 px-6 py-4 md:grid-cols-[1fr_160px_160px]">
              <div className="relative">
                <Search className="absolute right-3 top-2.5 h-4 w-4 text-slate-400" />
                <input
                  value={telegramSearch}
                  onChange={(e) => setTelegramSearch(e.target.value)}
                  placeholder={t('telegramModal.searchPlaceholder')}
                  className="w-full rounded-xl border border-slate-200 bg-white py-2 pr-9 pl-3 text-sm focus:outline-none focus:ring-2 focus:ring-sky-500"
                />
              </div>
              <DateInput
                value={telegramFromDate}
                onChange={(e) => setTelegramFromDate(e.target.value)}
                className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-sky-500"
                title={t('telegramBar.fromDateTitle')}
              />
              <DateInput
                value={telegramToDate}
                onChange={(e) => setTelegramToDate(e.target.value)}
                className="rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-sky-500"
                title={t('telegramBar.toDateTitle')}
              />
            </div>

            <div className="max-h-[430px] overflow-auto px-6 py-4">
              <div className="mb-3 flex items-center justify-between text-sm">
                <span className="font-bold text-slate-700">{t('telegramModal.selectedCount', { count: telegramSelectedIds.size })}</span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => setTelegramSelectedIds(new Set(filteredTelegramCustomers.map((c) => c.id)))}
                    className="rounded-lg border border-slate-200 px-3 py-1.5 font-bold text-slate-700 hover:bg-slate-50"
                  >
                    {t('telegramModal.selectVisible')}
                  </button>
                  <button
                    type="button"
                    onClick={() => setTelegramSelectedIds(new Set())}
                    className="rounded-lg border border-slate-200 px-3 py-1.5 font-bold text-slate-700 hover:bg-slate-50"
                  >
                    {t('telegramModal.cancelSelection')}
                  </button>
                </div>
              </div>

              <div className="space-y-2">
                {filteredTelegramCustomers.map((customer) => {
                  const enabled = Boolean(customer.telegram_enabled || customer.telegram_chat_id);
                  return (
                    <label key={customer.id} className="flex cursor-pointer items-center justify-between gap-4 rounded-xl border border-slate-200 p-3 hover:bg-slate-50">
                      <span className="flex items-center gap-3">
                        <input
                          type="checkbox"
                          checked={telegramSelectedIds.has(customer.id)}
                          onChange={() => toggleTelegramCustomer(customer.id)}
                          className="h-4 w-4 accent-sky-600"
                        />
                        <span>
                          <span className="block font-black text-slate-900">{customer.name}</span>
                          <span className="text-xs text-slate-500">{customer.code} | {customer.phone || t('telegramModal.noPhone')}</span>
                        </span>
                      </span>
                      <span className={`rounded-full px-3 py-1 text-xs font-bold ${enabled ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'}`}>
                        {enabled ? t('telegramModal.linked') : t('telegramModal.willGoToAdminOnly')}
                      </span>
                    </label>
                  );
                })}
                {!filteredTelegramCustomers.length && (
                  <div className="rounded-xl border border-dashed border-slate-200 p-8 text-center text-slate-500">{t('telegramModal.noResults')}</div>
                )}
              </div>
            </div>

            <div className="flex items-center justify-between gap-3 border-t border-slate-200 px-6 py-4">
              <p className="min-h-5 text-sm font-bold text-sky-800">{telegramStatus}</p>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => setIsTelegramExportOpen(false)}
                  className="rounded-xl bg-slate-100 px-4 py-2 font-bold text-slate-700 hover:bg-slate-200"
                >
                  {t('telegramModal.close')}
                </button>
                <button
                  type="button"
                  disabled={telegramBusy || telegramSelectedIds.size === 0}
                  onClick={() => void sendSelectedCustomerStatements()}
                  className="inline-flex items-center gap-2 rounded-xl bg-sky-600 px-5 py-2 font-bold text-white hover:bg-sky-700 disabled:opacity-60"
                >
                  {telegramBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
                  {t('telegramModal.sendPdf')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <div className="space-y-3" data-testid="customers-register">
        {/* تصنيفات العملاء: مولَّدة تلقائياً من التعريف مع أعداد العملاء (تُجمَع معاً بـ«أي منها» دون تكرار عميل) */}
        <div className="flex flex-wrap items-center gap-2" data-testid="category-chips">
          <button
            type="button"
            onClick={() => { setCatFilter([]); setPage(1); }}
            data-testid="chip-all"
            className={`rounded-full border px-3.5 py-1.5 text-xs font-black transition ${catFilter.length === 0 ? 'border-[#4C3890] bg-[#4C3890] text-white' : 'border-slate-300 bg-white text-slate-700 hover:border-[#4C3890]'}`}
          >
            الكل <span className="mr-1 opacity-80">{catsData?.total ?? '…'}</span>
          </button>
          {(catsData?.categories ?? []).filter((c) => c.isActive || catFilter.includes(c.id)).map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => toggleCatFilter(c.id)}
              data-testid={`chip-${c.id}`}
              className={`rounded-full border px-3.5 py-1.5 text-xs font-black transition ${catFilter.includes(c.id) ? 'border-[#4C3890] bg-[#4C3890] text-white' : 'border-slate-300 bg-white text-slate-700 hover:border-[#4C3890]'}`}
            >
              {c.name} <span className="mr-1 opacity-80">{c.count}</span>
            </button>
          ))}
          <button
            type="button"
            onClick={() => toggleCatFilter('none')}
            data-testid="chip-none"
            className={`rounded-full border px-3.5 py-1.5 text-xs font-black transition ${catFilter.includes('none') ? 'border-slate-700 bg-slate-700 text-white' : 'border-dashed border-slate-400 bg-white text-slate-600 hover:border-slate-700'}`}
          >
            غير مصنف <span className="mr-1 opacity-80">{catsData?.unclassified ?? '…'}</span>
          </button>
          {editDirect && (
            <button type="button" onClick={() => setCatsModalOpen(true)} data-testid="manage-categories"
              className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-3 py-1.5 text-xs font-bold text-slate-600 hover:bg-slate-100">
              <Tags className="h-3.5 w-3.5" /> إدارة التصنيفات
            </button>
          )}
        </div>

        <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
          <div className="flex flex-wrap items-center gap-3 border-b border-slate-200 bg-slate-50/60 p-3 sm:p-4">
            <div className="relative min-w-[200px] max-w-md flex-1">
              <Search className="absolute right-3 top-2.5 h-4 w-4 text-slate-400" />
              <input type="text" placeholder={t('table.searchPlaceholder')} value={search} data-testid="customers-search"
                onChange={e => { setSearch(e.target.value); lastCustomersSearchTerm = e.target.value; setPage(1); }}
                className="w-full rounded-lg border border-slate-200 bg-white py-2 pl-4 pr-9 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500" />
            </div>
            <select value={statusFilter} onChange={e => { setStatusFilter(e.target.value as typeof statusFilter); setPage(1); }}
              className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500">
              <option value="all">{t('table.statusAll')}</option>
              <option value="active">{t('table.statusActive')}</option>
              <option value="inactive">{t('table.statusInactive')}</option>
            </select>
            <select value={repFilter} onChange={e => { setRepFilter(e.target.value); setPage(1); }} aria-label="مندوب المبيعات"
              className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500">
              <option value="">كل المندوبين</option>
              <option value="none">بلا مندوب</option>
              {salesReps.map((r) => <option key={r.id} value={r.id}>{r.full_name}</option>)}
            </select>
            {canFin && (
              <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50/60 px-3 py-2 text-xs font-bold text-rose-700" data-testid="debtor-filter">
                <input type="checkbox" checked={debtorOnly} onChange={(e) => { setDebtorOnly(e.target.checked); setPage(1); }} className="accent-rose-600" />
                عليهم رصيد (مدينون)
              </label>
            )}
            <span className="mr-auto text-xs font-bold text-slate-500" data-testid="customers-total">{total} عميل</span>
          </div>

          {canFin && financeTotals && financeTotals.length > 0 && (
            <div className="flex flex-wrap gap-2 border-b border-slate-100 bg-amber-50/40 px-4 py-2 text-[11px]" data-testid="finance-totals">
              <span className="font-black text-amber-800">إجماليات النتيجة:</span>
              {financeTotals.map((x) => (
                <span key={x.currency} className="rounded-md bg-white px-2 py-0.5 font-bold text-slate-700 shadow-sm" dir="ltr">
                  {x.currency} — الطلبات {formatMoney(x.ordersValue)} • المدفوعات {formatMoney(x.payments)} • المتبقي <b className="text-rose-700">{formatMoney(x.remaining)}</b>
                </span>
              ))}
            </div>
          )}

          {selectedIds.size > 0 && (
            <div className="flex flex-wrap items-center gap-2 border-b border-indigo-100 bg-indigo-50 px-4 py-2 text-xs" data-testid="selection-bar">
              <span className="font-black text-indigo-900">{selectedIds.size} عميل محدّد</span>
              {editDirect && <button onClick={() => setBulkOpen(true)} data-testid="bulk-classify" className="rounded-lg bg-indigo-600 px-3 py-1.5 font-bold text-white hover:bg-indigo-700">تصنيف المحدّدين</button>}
              <button onClick={() => setPrintOpen(true)} className="rounded-lg border border-indigo-300 bg-white px-3 py-1.5 font-bold text-indigo-700 hover:bg-indigo-50">طباعة المحدّدين</button>
              <button onClick={() => setSelectedIds(new Set())} className="rounded-lg px-3 py-1.5 font-bold text-slate-600 hover:bg-white">مسح التحديد</button>
            </div>
          )}

          {error && <div className="m-4 rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">{error}</div>}

          {/* سطح المكتب: جدول */}
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full text-right text-sm" data-testid="customers-table">
              <thead className="bg-[#4C3890] text-xs font-bold text-white">
                <tr>
                  <th className="w-9 px-3 py-3">
                    <input type="checkbox" aria-label="تحديد الصفحة" checked={customers.length > 0 && customers.every((c) => selectedIds.has(c.id))}
                      onChange={(e) => setSelectedIds((p) => { const n = new Set(p); customers.forEach((c) => (e.target.checked ? n.add(c.id) : n.delete(c.id))); return n; })} className="accent-amber-400" />
                  </th>
                  {telegramSelectionMode && <th className="px-3 py-3">{t('table.colSelect')}</th>}
                  <th className="px-3 py-3">{t('table.colCode')}</th>
                  <th className="px-3 py-3">{t('table.colName')}</th>
                  <th className="px-3 py-3">الهاتف</th>
                  <th className="px-3 py-3">العنوان</th>
                  <th className="px-3 py-3">التصنيف</th>
                  <th className="px-3 py-3">المواقع</th>
                  <th className="px-3 py-3">المندوب</th>
                  {canFin && <th className="px-3 py-3">الرصيد السابق</th>}
                  {canFin && <th className="px-3 py-3">قيمة الطلبات</th>}
                  {canFin && <th className="px-3 py-3">المدفوعات</th>}
                  {canFin && <th className="px-3 py-3">المتبقي</th>}
                  <th className="px-3 py-3">{t('table.colActions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {loading ? (
                  <tr><td colSpan={14} className="px-4 py-8 text-center"><Loader2 className="mx-auto h-5 w-5 animate-spin text-slate-400" /></td></tr>
                ) : customers.length === 0 ? (
                  <tr><td colSpan={14} className="px-4 py-8 text-center text-slate-400">{t('table.noCustomers')}</td></tr>
                ) : customers.map((c) => (
                  <tr key={c.id} data-testid="customer-row" className={`hover:bg-indigo-50/30 ${selectedIds.has(c.id) ? 'bg-indigo-50/50' : ''} ${c.is_active ? '' : 'opacity-60'}`}>
                    <td className="px-3 py-3"><input type="checkbox" checked={selectedIds.has(c.id)} onChange={() => toggleSelected(c.id)} aria-label={`تحديد ${c.name}`} className="accent-indigo-600" /></td>
                    {telegramSelectionMode && (
                      <td className="px-3 py-3">
                        <input type="checkbox" disabled={!hasTelegramLink(c)} checked={telegramSelectedIds.has(c.id)} onChange={() => toggleTelegramCustomer(c.id)}
                          title={hasTelegramLink(c) ? t('table.selectForExportTitle') : t('table.notLinkedTitle')} className="h-4 w-4 accent-emerald-600 disabled:opacity-30" />
                      </td>
                    )}
                    <td className="px-3 py-3 font-mono text-xs text-slate-500">{c.code}</td>
                    <td className="px-3 py-3">
                      <button type="button" onClick={() => setFileTarget(c)} className="text-right font-bold text-slate-900 hover:text-indigo-700 hover:underline">{c.name}</button>
                      {c.notes && <div className="max-w-[200px] truncate text-[11px] text-slate-400" title={c.notes}>{c.notes}</div>}
                    </td>
                    <td className="px-3 py-3">
                      <div className="flex items-center gap-1.5"><span dir="ltr" className="text-xs text-slate-700">{c.phone || '—'}</span><WhatsAppButton phone={c.phone} compact /></div>
                    </td>
                    <td className="max-w-[180px] px-3 py-3 text-xs text-slate-600"><span className="line-clamp-2" title={c.address}>{c.address || '—'}</span></td>
                    <td className="px-3 py-3">{categoryBadges(c)}</td>
                    <td className="px-3 py-3"><PartyLocations kind="customers" partyId={c.id} initialCount={partyMeta[c.id]?.locationCount ?? 0} canEdit={editDirect} onChanged={loadPartyMeta} /></td>
                    <td className="px-3 py-3 text-xs text-slate-600">{c.sales_rep_name || '—'}</td>
                    {canFin && <td className="px-3 py-3 text-xs font-semibold text-slate-700">{financeCol(c, 'previousBalance')}</td>}
                    {canFin && <td className="px-3 py-3 text-xs font-semibold text-slate-700">{financeCol(c, 'ordersValue')}</td>}
                    {canFin && <td className="px-3 py-3 text-xs font-semibold text-emerald-700">{financeCol(c, 'payments')}</td>}
                    {canFin && <td className="px-3 py-3 text-xs font-black text-rose-700">{financeCol(c, 'remaining')}</td>}
                    <td className="px-3 py-3">{rowActions(c)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* الجوال: بطاقات */}
          <div className="divide-y divide-slate-100 md:hidden" data-testid="customers-cards">
            {loading ? (
              <div className="py-8 text-center"><Loader2 className="mx-auto h-5 w-5 animate-spin text-slate-400" /></div>
            ) : customers.length === 0 ? (
              <div className="py-8 text-center text-slate-400">{t('table.noCustomers')}</div>
            ) : customers.map((c) => (
              <div key={c.id} data-testid="customer-card" className={`space-y-2 p-4 ${c.is_active ? '' : 'opacity-60'}`}>
                <div className="flex items-start gap-2">
                  <input type="checkbox" checked={selectedIds.has(c.id)} onChange={() => toggleSelected(c.id)} aria-label={`تحديد ${c.name}`} className="mt-1 accent-indigo-600" />
                  {telegramSelectionMode && (
                    <input type="checkbox" disabled={!hasTelegramLink(c)} checked={telegramSelectedIds.has(c.id)} onChange={() => toggleTelegramCustomer(c.id)} className="mt-1 h-4 w-4 accent-emerald-600 disabled:opacity-30" />
                  )}
                  <div className="min-w-0 flex-1">
                    <button type="button" onClick={() => setFileTarget(c)} className="block text-right text-base font-black text-slate-900">{c.name}</button>
                    <div className="font-mono text-[11px] text-slate-500">{c.code}</div>
                  </div>
                  <WhatsAppButton phone={c.phone} compact />
                </div>
                <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs text-slate-600">
                  <div><span className="text-slate-400">الهاتف: </span><span dir="ltr">{c.phone || '—'}</span></div>
                  <div><span className="text-slate-400">المندوب: </span>{c.sales_rep_name || '—'}</div>
                  <div className="col-span-2"><span className="text-slate-400">العنوان: </span>{c.address || '—'}</div>
                </div>
                <div>{categoryBadges(c)}</div>
                <div><PartyLocations kind="customers" partyId={c.id} initialCount={partyMeta[c.id]?.locationCount ?? 0} canEdit={editDirect} onChanged={loadPartyMeta} /></div>
                {canFin && (
                  <div className="grid grid-cols-2 gap-2 rounded-lg bg-slate-50 p-2 text-[11px]">
                    <div><div className="text-slate-400">الرصيد السابق</div><div className="font-bold">{financeCol(c, 'previousBalance')}</div></div>
                    <div><div className="text-slate-400">قيمة الطلبات</div><div className="font-bold">{financeCol(c, 'ordersValue')}</div></div>
                    <div><div className="text-slate-400">المدفوعات</div><div className="font-bold text-emerald-700">{financeCol(c, 'payments')}</div></div>
                    <div><div className="text-slate-400">المتبقي</div><div className="font-black text-rose-700">{financeCol(c, 'remaining')}</div></div>
                  </div>
                )}
                {rowActions(c)}
              </div>
            ))}
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-between border-t border-slate-100 p-4 text-sm text-slate-600">
              <span>{t('pagination.totalCustomers', { count: total })}</span>
              <div className="flex gap-1">
                <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page === 1}
                  className="rounded-lg border border-slate-200 px-3 py-1.5 hover:bg-slate-50 disabled:opacity-40">{t('pagination.prev')}</button>
                <span className="px-3 py-1.5">{page} / {totalPages}</span>
                <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page === totalPages}
                  className="rounded-lg border border-slate-200 px-3 py-1.5 hover:bg-slate-50 disabled:opacity-40">{t('pagination.next')}</button>
              </div>
            </div>
          )}
        </div>
      </div>

      {isModalOpen && (
        <div className="fixed inset-0 bg-slate-900/50 flex items-center justify-center p-4 z-50">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-lg overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 flex justify-between items-center">
              <h3 className="font-bold text-lg">{editTarget ? t('modal.editTitle') : t('modal.addTitle')}</h3>
              <button onClick={closeModal} className="text-slate-400 hover:text-slate-600"><X className="w-5 h-5" /></button>
            </div>
            <form onSubmit={handleSave} className="p-6 space-y-4">
              {saveError && <p className="text-sm text-rose-600 bg-rose-50 p-2 rounded-lg">{saveError}</p>}
              {editTarget && <EditRequestBar entityType="CUSTOMER" entityId={editTarget.id} direct={editDirect} onAllowed={setEditAllowed} />}
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('modal.nameLabel')}</label>
                  <input required type="text" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} onKeyDown={focusNextFormControl}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('modal.codeLabel')}</label>
                  <input type="text" value={form.code || ''} onChange={e => setForm(f => ({ ...f, code: e.target.value }))} onKeyDown={focusNextFormControl}
                    placeholder={t('modal.codePlaceholder')}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" dir="ltr" />
                </div>
              </div>
              <div className="grid grid-cols-2 gap-4">
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('modal.phoneLabel')}</label>
                  <input type="text" value={form.phone || ''} onChange={e => setForm(f => ({ ...f, phone: e.target.value }))} onKeyDown={focusNextFormControl}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" dir="ltr" />
                </div>
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('modal.emailLabel')}</label>
                  <input type="email" value={form.email || ''} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} onKeyDown={focusNextFormControl}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" dir="ltr" />
                </div>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">{t('modal.addressLabel')}</label>
                <input type="text" value={form.address || ''} onChange={e => setForm(f => ({ ...f, address: e.target.value }))} onKeyDown={focusNextFormControl}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">{t('modal.notesLabel')}</label>
                <textarea rows={2} value={form.notes || ''} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none resize-none" />
              </div>
              {editTarget && <CustomerOrderToleranceField customerId={editTarget.id} />}
              <div data-testid="form-categories">
                <label className="block text-sm font-medium text-slate-700 mb-1">التصنيف (واحد أو أكثر — اختياري)</label>
                <div className="flex flex-wrap gap-2">
                  {(catsData?.categories ?? []).filter((c) => c.isActive || (form.categoryIds ?? []).includes(c.id)).map((c) => {
                    const on = (form.categoryIds ?? []).includes(c.id);
                    return (
                      <label key={c.id} className={`cursor-pointer rounded-full border px-3 py-1 text-xs font-bold ${on ? 'border-indigo-600 bg-indigo-600 text-white' : 'border-slate-300 bg-white text-slate-700'}`}>
                        <input type="checkbox" className="hidden" checked={on}
                          onChange={() => setForm((f) => ({ ...f, categoryIds: on ? (f.categoryIds ?? []).filter((x) => x !== c.id) : [...(f.categoryIds ?? []), c.id] }))} />
                        {c.name}
                      </label>
                    );
                  })}
                  {(form.categoryIds ?? []).length === 0 && <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-bold text-slate-500">غير مصنف</span>}
                </div>
              </div>
              <div className="border border-sky-100 bg-sky-50/40 rounded-xl p-3 space-y-3">
                <label className="flex items-center justify-between gap-3 text-sm font-bold text-slate-700">
                  <span>{t('modal.telegramEnableLabel')}</span>
                  <input
                    type="checkbox"
                    checked={Boolean(form.telegramEnabled)}
                    onChange={e => setForm(f => ({ ...f, telegramEnabled: e.target.checked }))}
                    className="w-4 h-4 accent-sky-600"
                  />
                </label>
                <div>
                  <label className="block text-xs font-bold text-slate-600 mb-1">مندوب المبيعات (اختياري)</label>
                  <select
                    value={form.salesRepId ?? ''}
                    onChange={e => setForm(f => ({ ...f, salesRepId: e.target.value || null }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm bg-white focus:ring-2 focus:ring-sky-500 focus:outline-none"
                  >
                    <option value="">— بلا مندوب —</option>
                    {salesReps.map((r) => <option key={r.id} value={r.id}>{r.full_name}</option>)}
                    {form.salesRepId && !salesReps.some((r) => r.id === form.salesRepId) && (
                      <option value={form.salesRepId}>{editTarget?.sales_rep_name ?? 'المندوب الحالي (غير نشط)'}</option>
                    )}
                  </select>
                  <button type="button" className="mt-1 text-xs font-semibold text-sky-700 hover:underline"
                    onClick={async () => {
                      const name = window.prompt('اسم المندوب الجديد');
                      if (!name || !name.trim()) return;
                      try {
                        const created = await createSalesRep(name.trim());
                        setSalesReps((prev) => [...prev, created]);
                        setForm((f) => ({ ...f, salesRepId: created.id }));
                      } catch (e) { window.alert(e instanceof Error ? e.message : 'تعذّر إضافة المندوب'); }
                    }}>+ مندوب جديد</button>
                  <p className="mt-1 text-[11px] text-slate-500">تُنسب مبيعات الزبون تلقائياً لهذا المندوب. عند تغييره تبقى المبيعات السابقة للمندوب السابق.</p>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-bold text-slate-600 mb-1">Telegram Chat ID</label>
                    <input
                      type="text"
                      value={form.telegramChatId || ''}
                      onChange={e => setForm(f => ({ ...f, telegramChatId: e.target.value }))}
                      onKeyDown={focusNextFormControl}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-sky-500 focus:outline-none"
                      dir="ltr"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-600 mb-1">{t('modal.telegramNameLabel')}</label>
                    <input
                      type="text"
                      value={form.telegramLabel || ''}
                      onChange={e => setForm(f => ({ ...f, telegramLabel: e.target.value }))}
                      onKeyDown={focusNextFormControl}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-sky-500 focus:outline-none"
                    />
                  </div>
                </div>
              </div>
              <div className="pt-2 flex justify-end gap-3">
                <button type="button" onClick={closeModal} className="px-4 py-2 border border-slate-300 text-slate-700 rounded-lg hover:bg-slate-50 text-sm">{t('modal.cancel')}</button>
                <button type="submit" disabled={saving || (Boolean(editTarget) && !editDirect && !editAllowed)} className="px-4 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 text-sm flex items-center gap-2 disabled:opacity-60">
                  {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                  {editTarget ? t('modal.saveEdit') : t('modal.saveAdd')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {deleteTarget && (
        <div className="fixed inset-0 z-[230] flex items-center justify-center bg-slate-900/50 p-4" dir="rtl">
          <div className="bg-white rounded-xl shadow-xl w-full max-w-lg overflow-hidden border border-rose-200">
            <div className="px-6 py-4 border-b border-rose-100 bg-rose-50 flex justify-between items-start gap-3">
              <div>
                <h3 className="font-bold text-lg text-rose-900">{t('deleteModal.title')}</h3>
                <p className="text-sm text-rose-800 mt-1">
                  {deleteTarget.name} — <span className="font-mono">{deleteTarget.code}</span>
                </p>
              </div>
              <button type="button" onClick={closeDeleteModal} disabled={deleteBusy} className="text-slate-400 hover:text-slate-600">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-6 space-y-4">
              {deletePreviewLoading ? (
                <div className="py-8 text-center text-slate-500">
                  <Loader2 className="w-6 h-6 animate-spin inline ml-2" />
                  {t('deleteModal.analyzing')}
                </div>
              ) : deletePreview ? (
                <>
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm space-y-1">
                    <p>
                      {t('deleteModal.confirmedInvoices')} <strong>{deletePreview.counts.salesInvoicesConfirmed}</strong> — {t('deleteModal.draft')}{' '}
                      <strong>{deletePreview.counts.salesInvoicesDraft}</strong> — {t('deleteModal.voided')}{' '}
                      <strong>{deletePreview.counts.salesInvoicesVoided}</strong>
                    </p>
                    <p>
                      {t('deleteModal.activeVouchers')} <strong>{deletePreview.counts.vouchersActive}</strong> — {t('deleteModal.returns')}{' '}
                      <strong>{deletePreview.counts.returnInvoicesActive}</strong> — {t('deleteModal.orders')}{' '}
                      <strong>{deletePreview.counts.customerOrders}</strong>
                    </p>
                    <p>
                      {t('deleteModal.currentBalance')} <strong>{deletePreview.closingBalance.toLocaleString(undefined, { maximumFractionDigits: 2 })}</strong>
                    </p>
                  </div>
                  <ul className="text-sm text-slate-700 space-y-1.5 list-disc pr-5">
                    {deletePreview.warnings.map((w) => (
                      <li key={w}>{w}</li>
                    ))}
                  </ul>
                  <label className="block space-y-1.5">
                    <span className="text-xs font-bold text-slate-700">
                      {t('deleteModal.confirmTypeName')} <span className="text-rose-700">{deleteTarget.name}</span>
                    </span>
                    <input
                      type="text"
                      value={deleteConfirmName}
                      onChange={(e) => setDeleteConfirmName(e.target.value)}
                      disabled={deleteBusy}
                      className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-rose-400 focus:outline-none"
                    />
                  </label>
                </>
              ) : null}
              {deleteError && (
                <div className="text-sm text-rose-800 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">{deleteError}</div>
              )}
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={closeDeleteModal}
                  disabled={deleteBusy}
                  className="px-4 py-2 border border-slate-300 rounded-lg text-sm hover:bg-slate-50"
                >
                  {t('deleteModal.cancel')}
                </button>
                <button
                  type="button"
                  disabled={deleteBusy || deletePreviewLoading || !deletePreview || deleteConfirmName.trim() !== deleteTarget.name.trim()}
                  onClick={() => void handleDeleteCustomer()}
                  className="px-4 py-2 bg-rose-600 text-white rounded-lg text-sm font-semibold hover:bg-rose-700 disabled:opacity-50 inline-flex items-center gap-2"
                >
                  {deleteBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Trash2 className="w-4 h-4" />}
                  {t('deleteModal.deleteFinal')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
