import { DateInput } from '../components/common/DateInput';
import { useLiveRefresh } from '../lib/liveSync';
import { exportHtmlToExcel } from '../lib/excelExport';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useScreenPage } from '../lib/navState';
/** يبقى آخر نص بحث حياً عبر الملاحة (عند الرجوع من كشف حساب عميل) بدون إعادة كتابته. */
const COLUMNS_KEY = 'clotex.customers.columns';
const ALL_COLUMNS = ['phone', 'address', 'category', 'locations', 'rep', 'previous', 'orders', 'payments'];
/** العنوان والمواقع والمندوب موجودة في ملف العميل، فتبدأ مخفية. */
const DEFAULT_COLUMNS = ['phone', 'category', 'previous', 'orders', 'payments'];

let lastCustomersSearchTerm = '';
import { useTranslation } from 'react-i18next';
import i18n from '../i18n/config';
import { arAccountingCreditSide, arAccountingDebitSide } from '../lib/i18n/arTerminology';
import { Download, FileText, FileUp, History, Loader2, Pencil, Plus, Printer, RefreshCw, Search, Send, Tags, Trash2, X, FileSpreadsheet, Power } from 'lucide-react';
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
import { RowActionsMenu, type RowActionItem } from '../components/parties/RowActionsMenu';
import { SalesLineSheet, entryFieldClass, entryLabelClass } from '../components/invoices/SalesEntryLayout';
import { ColumnCustomizerPopover } from '../components/parties/ColumnCustomizerPopover';
import { readStoredColumns, storeColumns } from '../lib/storedColumns';
import { ICON_BUTTON, PRIMARY, SECONDARY, TABLE_HEAD, TABLE_ROW } from '../components/inventory/screenUi';

const CHIP = 'min-h-9 rounded-full border px-3.5 text-[13px] font-bold transition';
const CHIP_ON = 'border-[#54349A] bg-[#54349A] text-white';
const CHIP_OFF = 'border-[#E5E3EB] bg-white text-[#242333] hover:border-[#54349A]';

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
  const [telegramFromDate, setTelegramFromDate] = useState(() => `${todayYmd().slice(0, 7)}-01`);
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

  const formRef = useRef<HTMLFormElement>(null);
  /** النموذج كما فُتح، للسؤال قبل إغلاق تعديلات لم تُحفظ. */
  const openedForm = useRef('');
  const startForm = (value: CustomerPayload) => { openedForm.current = JSON.stringify(value); setForm(value); };
  const openAdd = () => { setEditTarget(null); startForm(emptyForm()); setSaveError(null); setIsModalOpen(true); };
  const openEdit = (c: ApiCustomer) => {
    setEditAllowed(false);
    setEditTarget(c);
    startForm({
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
    } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : t('errors.saveFailed') }); }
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

  const optionalColumns: Array<{ key: string; label: string }> = [
    { key: 'phone', label: t('list.phone') }, { key: 'address', label: t('list.address') }, { key: 'category', label: t('list.category') },
    { key: 'locations', label: t('list.locations') }, { key: 'rep', label: t('list.rep') },
    ...(canFin ? [{ key: 'previous', label: t('list.previous') }, { key: 'orders', label: t('list.orders') }, { key: 'payments', label: t('list.payments') }] : []),
  ];
  const [columnKeys, setColumnKeys] = useState(() => readStoredColumns(COLUMNS_KEY, ALL_COLUMNS, DEFAULT_COLUMNS));
  const visibleColumns = new Set(columnKeys);
  const chooseColumns = (keys: string[] | null) => { storeColumns(COLUMNS_KEY, keys); setColumnKeys(keys ?? DEFAULT_COLUMNS); };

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
    ) : <span className="text-xs text-[#68657A]">{t('list.unclassified')}</span>;

  /** قيمة مالية لكل عملة على حدة (سطر لكل عملة، بلا جمع بين العملات). */
  const financeCol = (c: ApiCustomer, field: keyof Omit<CustomerCurrencyFinance, 'currency'>) =>
    c.finance?.length ? (
      <div className="space-y-0.5">
        {c.finance.map((x) => (
          <div key={x.currency} className="whitespace-nowrap"><span dir="ltr">{formatMoney(x[field])} <span className="text-[11px] text-[#68657A]">{x.currency}</span></span></div>
        ))}
      </div>
    ) : <span className="text-slate-300">—</span>;

  const rowActions = (c: ApiCustomer) => {
    const items: RowActionItem[] = [
      { key: 'file', label: t('list.file'), icon: <FileText className="h-4 w-4" />, onClick: () => setFileTarget(c), testId: 'customer-file-open' },
      { key: 'edit', label: t('list.edit'), icon: <Pencil className="h-4 w-4" />, onClick: () => openEdit(c) },
      ...(canAccessRoute(me, '/customers/log') ? [{ key: 'log', label: t('list.log'), icon: <History className="h-4 w-4" />, onClick: () => navigate(`/customers/log?partyId=${encodeURIComponent(c.id)}`), testId: 'customer-audit-log-btn' }] : []),
      ...(editDirect ? [
        { key: 'toggle', label: c.is_active ? t('table.disableAccountTitle') : t('table.enableAccountTitle'), icon: <Power className="h-4 w-4" />, onClick: () => void handleToggle(c.id) },
        { key: 'delete', label: t('table.delete'), title: t('table.deleteActionTitle'), icon: <Trash2 className="h-4 w-4" />, tone: 'danger' as const, onClick: () => void openDeleteModal(c) },
      ] : []),
    ];
    return (
      <div className="flex items-center gap-1.5">
        {showFinance && <button
          type="button"
          onClick={() => navigate(`/customers/statement?customerId=${encodeURIComponent(c.id)}`)}
          title={t('table.statementActionTitle')}
          className="min-h-9 whitespace-nowrap rounded-lg border border-[#E5E3EB] bg-white px-3 text-[13px] font-bold text-[#54349A] hover:bg-[#F1EDFA]"
        >
          {t('list.statement')}
        </button>}
        <RowActionsMenu items={items} buttonTestId="customer-actions" />
      </div>
    );
  };

  const exportDuesExcel = async () => {
    try { await exportHtmlToExcel(renderCustomersReminderHtml(), `${t('fileName.customerDuesPrefix')}_${reminderDate}`, t('list.duesSheet')); }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : t('list.excelFailed') }); }
  };

  const printFilters = {
    search: search || undefined,
    status: statusFilter === 'all' ? undefined : statusFilter,
    salesRepId: repFilter || undefined,
    categoryIds: catFilter.length ? catFilter : undefined,
    debtor: debtorOnly && canFin ? true : undefined,
  };
  const printFilterLabels: string[] = [
    ...(search ? [`${t('list.filterSearch')}: ${search}`] : []),
    ...(statusFilter !== 'all' ? [statusFilter === 'active' ? t('table.statusActive') : t('table.statusInactive')] : []),
    ...(repFilter ? [`${t('list.rep')}: ${repFilter === 'none' ? t('list.noRep') : salesReps.find((r) => r.id === repFilter)?.full_name ?? ''}`] : []),
    ...(catFilter.length ? [`${t('list.category')}: ${catFilter.map((id) => (id === 'none' ? t('list.unclassified') : catsData?.categories.find((x) => x.id === id)?.name ?? '')).join('، ')}`] : []),
    ...(debtorOnly && canFin ? [t('list.debtor')] : []),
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
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold text-[#242333]">{t('page.title')}</h2>
          <p className="mt-1 text-sm text-[#68657A]">{t('page.subtitle')}</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          {canFin && <label className="w-40">
            <span className={entryLabelClass}>{t('list.duesDate')}</span>
            <DateInput value={reminderDate} onChange={(e) => setReminderDate(e.target.value)} className={entryFieldClass()} title={t('toolbar.reminderDateTitle')} />
          </label>}
          <RowActionsMenu label={t('list.more')} buttonTestId="customers-more" items={[
            { key: 'register', label: t('list.register'), icon: <Printer className="h-4 w-4" />, onClick: () => setPrintOpen(true), testId: 'register-print-open' },
            ...(canFin ? [
              { key: 'pdf', label: t('list.duesPdf'), icon: <Download className="h-4 w-4" />, onClick: () => void handleExportCustomersPdf() },
              { key: 'excel', label: t('list.duesExcel'), icon: <FileSpreadsheet className="h-4 w-4" />, onClick: () => void exportDuesExcel() },
              { key: 'a4', label: t('list.duesPrint'), icon: <Printer className="h-4 w-4" />, onClick: handlePrintCustomersA4 },
            ] : []),
            { key: 'telegram', label: t('toolbar.sendTelegramStatements'), icon: <Send className="h-4 w-4" />, onClick: toggleTelegramSelectionMode },
            { key: 'import', label: t('toolbar.importStatement'), icon: <FileUp className="h-4 w-4" />, onClick: () => setIsImportModalOpen(true) },
            { key: 'opening', label: t('list.importOpening'), icon: <FileUp className="h-4 w-4" />, onClick: () => setIsOpeningImportOpen(true), testId: 'customers-opening-import' },
          ]} />
          <button type="button" onClick={load} aria-label={t('list.refresh')} title={t('list.refresh')} className={ICON_BUTTON}><RefreshCw className="h-4 w-4" /></button>
          <button type="button" onClick={openAdd} className={`${PRIMARY} order-first w-full sm:order-none sm:w-auto`}><Plus className="h-4 w-4" />{t('toolbar.addCustomer')}</button>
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
          showToast({ type: 'success', message: t('list.classified', { changed: r.changed, matched: r.matched }) });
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
                <Search className="absolute start-3 top-2.5 h-4 w-4 text-slate-400" />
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
            aria-pressed={catFilter.length === 0}
            className={`${CHIP} ${catFilter.length === 0 ? CHIP_ON : CHIP_OFF}`}
          >
            {t('list.all')} <span className="ms-1 opacity-80">{catsData?.total ?? '…'}</span>
          </button>
          {(catsData?.categories ?? []).filter((c) => c.isActive || catFilter.includes(c.id)).map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => toggleCatFilter(c.id)}
              data-testid={`chip-${c.id}`}
              aria-pressed={catFilter.includes(c.id)}
            className={`${CHIP} ${catFilter.includes(c.id) ? CHIP_ON : CHIP_OFF}`}
            >
              <bdi>{c.name}</bdi> <span className="ms-1 opacity-80">{c.count}</span>
            </button>
          ))}
          <button
            type="button"
            onClick={() => toggleCatFilter('none')}
            data-testid="chip-none"
            aria-pressed={catFilter.includes('none')}
            className={`${CHIP} ${catFilter.includes('none') ? CHIP_ON : CHIP_OFF}`}
          >
            {t('list.unclassified')} <span className="ms-1 opacity-80">{catsData?.unclassified ?? '…'}</span>
          </button>
          {editDirect && (
            <button type="button" onClick={() => setCatsModalOpen(true)} data-testid="manage-categories"
              className="inline-flex min-h-9 items-center gap-1.5 px-2 text-[13px] font-bold text-[#54349A]">
              <Tags className="h-3.5 w-3.5" /> {t('list.manageCategories')}
            </button>
          )}
        </div>

        <div className="overflow-hidden rounded-xl border border-[#E5E3EB] bg-white">
          <div className="flex flex-wrap items-center gap-2.5 border-b border-[#E5E3EB] p-3.5">
            <div className="relative min-w-[200px] max-w-md flex-1">
              <Search className="absolute start-3 top-3.5 h-4 w-4 text-[#68657A]" />
              <input type="text" placeholder={t('table.searchPlaceholder')} value={search} data-testid="customers-search"
                onChange={e => { setSearch(e.target.value); lastCustomersSearchTerm = e.target.value; setPage(1); }}
                className={`${entryFieldClass()} ps-9`} />
            </div>
            <select value={statusFilter} onChange={e => { setStatusFilter(e.target.value as typeof statusFilter); setPage(1); }}
              className={`${entryFieldClass()} !w-auto`}>
              <option value="all">{t('table.statusAll')}</option>
              <option value="active">{t('table.statusActive')}</option>
              <option value="inactive">{t('table.statusInactive')}</option>
            </select>
            <select value={repFilter} onChange={e => { setRepFilter(e.target.value); setPage(1); }} aria-label={t('list.rep')}
              className={`${entryFieldClass()} !w-auto`}>
              <option value="">{t('list.allReps')}</option>
              <option value="none">{t('list.noRep')}</option>
              {salesReps.map((r) => <option key={r.id} value={r.id}>{r.full_name}</option>)}
            </select>
            {canFin && (
              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-[9px] border border-[#E5E3EB] px-3 text-[13px] font-bold text-[#242333]" data-testid="debtor-filter">
                <input type="checkbox" checked={debtorOnly} onChange={(e) => { setDebtorOnly(e.target.checked); setPage(1); }} className="h-4 w-4 accent-[#54349A]" />
                {t('list.debtor')}
              </label>
            )}
            <span className="ms-auto text-[13px] font-bold text-[#68657A]" data-testid="customers-total">{t('list.count', { count: total })}</span>
            <span className="inline-flex">
              <ColumnCustomizerPopover columns={optionalColumns} visibleKeys={columnKeys} onChange={chooseColumns} onReset={() => chooseColumns(null)} testId="customers-columns" />
            </span>
          </div>

          {canFin && financeTotals && financeTotals.length > 0 && (
            <div className="flex flex-wrap gap-x-6 gap-y-2 border-b border-[#E5E3EB] bg-[#F8F8FA] px-3.5 py-2.5 text-[13px]" data-testid="finance-totals">
              {financeTotals.map((x) => (
                <span key={x.currency} className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
                  <b className="text-[#54349A]">{x.currency}</b>
                  <span className="text-[#68657A]">{t('list.orders')} <b dir="ltr" className="text-[#242333]">{formatMoney(x.ordersValue)}</b></span>
                  <span className="text-[#68657A]">{t('list.payments')} <b dir="ltr" className="text-[#242333]">{formatMoney(x.payments)}</b></span>
                  <span className="text-[#68657A]">{t('list.remaining')} <b dir="ltr" className="text-[17px] text-[#242333]">{formatMoney(x.remaining)}</b></span>
                </span>
              ))}
            </div>
          )}

          {selectedIds.size > 0 && (
            <div className="flex flex-wrap items-center gap-2 border-b border-[#E5E3EB] bg-[#F1EDFA] px-3.5 py-2 text-[13px]" data-testid="selection-bar">
              <b className="me-2 text-[#54349A]">{t('list.selected', { count: selectedIds.size })}</b>
              {editDirect && <button type="button" onClick={() => setBulkOpen(true)} data-testid="bulk-classify" className={SECONDARY}>{t('list.classify')}</button>}
              <button type="button" onClick={() => setPrintOpen(true)} className={SECONDARY}>{t('list.printSelected')}</button>
              <button type="button" onClick={() => setSelectedIds(new Set())} className="min-h-11 px-3 font-bold text-[#68657A]">{t('list.clearSelection')}</button>
            </div>
          )}

          {error && <div className="m-4 rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">{error}</div>}

          {/* سطح المكتب: جدول */}
          <div className="hidden overflow-x-auto md:block">
            <table className="w-full text-start text-sm max-2xl:[&_:is(td,th)]:px-2!" data-testid="customers-table">
              <thead>
                <tr className={TABLE_HEAD}>
                  <th className="w-9">
                    <input type="checkbox" aria-label={t('list.selectPage')} checked={customers.length > 0 && customers.every((c) => selectedIds.has(c.id))}
                      onChange={(e) => setSelectedIds((p) => { const n = new Set(p); customers.forEach((c) => (e.target.checked ? n.add(c.id) : n.delete(c.id))); return n; })} className="h-4 w-4 accent-[#54349A]" />
                  </th>
                  {telegramSelectionMode && <th>{t('table.colSelect')}</th>}
                  <th>{t('table.colCode')}</th>
                  <th>{t('table.colName')}</th>
                  {visibleColumns.has('phone') && <th>{t('list.phone')}</th>}
                  {visibleColumns.has('address') && <th>{t('list.address')}</th>}
                  {visibleColumns.has('category') && <th>{t('list.category')}</th>}
                  {visibleColumns.has('locations') && <th>{t('list.locations')}</th>}
                  {visibleColumns.has('rep') && <th>{t('list.rep')}</th>}
                  {canFin && visibleColumns.has('previous') && <th>{t('list.previous')}</th>}
                  {canFin && visibleColumns.has('orders') && <th>{t('list.orders')}</th>}
                  {canFin && visibleColumns.has('payments') && <th>{t('list.payments')}</th>}
                  {canFin && <th>{t('list.remaining')}</th>}
                  <th>{t('table.colActions')}</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr><td colSpan={14} className="px-4 py-8 text-center"><Loader2 className="mx-auto h-5 w-5 animate-spin text-slate-400" /></td></tr>
                ) : customers.length === 0 ? (
                  <tr><td colSpan={14} className="px-4 py-8 text-center text-slate-400">{t('table.noCustomers')}</td></tr>
                ) : customers.map((c) => (
                  <tr key={c.id} data-testid="customer-row" className={`${TABLE_ROW} hover:bg-[#F8F8FA] ${selectedIds.has(c.id) ? 'bg-[#F1EDFA]' : ''} ${c.is_active ? '' : 'opacity-60'}`}>
                    <td><input type="checkbox" checked={selectedIds.has(c.id)} onChange={() => toggleSelected(c.id)} aria-label={t('list.select', { name: c.name })} className="h-4 w-4 accent-[#54349A]" /></td>
                    {telegramSelectionMode && (
                      <td>
                        <input type="checkbox" disabled={!hasTelegramLink(c)} checked={telegramSelectedIds.has(c.id)} onChange={() => toggleTelegramCustomer(c.id)}
                          title={hasTelegramLink(c) ? t('table.selectForExportTitle') : t('table.notLinkedTitle')} className="h-4 w-4 accent-emerald-600 disabled:opacity-30" />
                      </td>
                    )}
                    <td className="font-mono text-[13px] text-[#68657A]">{c.code}</td>
                    <td>
                      <button type="button" onClick={() => setFileTarget(c)} className="text-start font-bold text-[#242333] hover:text-[#54349A] hover:underline"><bdi>{c.name}</bdi></button>
                      {c.notes && <div className="max-w-[200px] truncate text-xs text-[#68657A]" title={c.notes}>{c.notes}</div>}
                    </td>
                    {visibleColumns.has('phone') && <td>
                      <div className="flex items-center gap-1.5"><span dir="ltr" className="text-[13px]">{c.phone || '—'}</span><WhatsAppButton phone={c.phone} compact /></div>
                    </td>}
                    {visibleColumns.has('address') && <td className="max-w-[180px] text-[13px] text-[#68657A]"><span className="line-clamp-2" title={c.address}>{c.address || '—'}</span></td>}
                    {visibleColumns.has('category') && <td>{categoryBadges(c)}</td>}
                    {visibleColumns.has('locations') && <td><PartyLocations kind="customers" partyId={c.id} initialCount={partyMeta[c.id]?.locationCount ?? 0} canEdit={editDirect} onChanged={loadPartyMeta} /></td>}
                    {visibleColumns.has('rep') && <td className="text-[13px] text-[#68657A]">{c.sales_rep_name || '—'}</td>}
                    {canFin && visibleColumns.has('previous') && <td className="text-[13px]">{financeCol(c, 'previousBalance')}</td>}
                    {canFin && visibleColumns.has('orders') && <td className="text-[13px]">{financeCol(c, 'ordersValue')}</td>}
                    {canFin && visibleColumns.has('payments') && <td className="text-[13px]">{financeCol(c, 'payments')}</td>}
                    {canFin && <td className="text-[15px] font-bold">{financeCol(c, 'remaining')}</td>}
                    <td>{rowActions(c)}</td>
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
                  <input type="checkbox" checked={selectedIds.has(c.id)} onChange={() => toggleSelected(c.id)} aria-label={t('list.select', { name: c.name })} className="mt-1 h-5 w-5 accent-[#54349A]" />
                  {telegramSelectionMode && (
                    <input type="checkbox" disabled={!hasTelegramLink(c)} checked={telegramSelectedIds.has(c.id)} onChange={() => toggleTelegramCustomer(c.id)} className="mt-1 h-4 w-4 accent-emerald-600 disabled:opacity-30" />
                  )}
                  <div className="min-w-0 flex-1">
                    <button type="button" onClick={() => setFileTarget(c)} className="block text-start text-[17px] font-bold text-[#242333]"><bdi>{c.name}</bdi></button>
                    <div className="font-mono text-xs text-[#68657A]">{c.code}</div>
                  </div>
                  <WhatsAppButton phone={c.phone} compact />
                </div>
                <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[13px] text-[#242333] empty:hidden">
                  {visibleColumns.has('phone') && <div><span className="text-[#68657A]">{t('list.phone')}: </span><span dir="ltr">{c.phone || '—'}</span></div>}
                  {visibleColumns.has('rep') && <div><span className="text-[#68657A]">{t('list.rep')}: </span>{c.sales_rep_name || '—'}</div>}
                  {visibleColumns.has('address') && <div className="col-span-2"><span className="text-[#68657A]">{t('list.address')}: </span>{c.address || '—'}</div>}
                </div>
                {visibleColumns.has('category') && <div>{categoryBadges(c)}</div>}
                {visibleColumns.has('locations') && <div><PartyLocations kind="customers" partyId={c.id} initialCount={partyMeta[c.id]?.locationCount ?? 0} canEdit={editDirect} onChanged={loadPartyMeta} /></div>}
                {canFin && (
                  <div className="grid grid-cols-2 gap-2 rounded-lg bg-[#F8F8FA] p-3 text-[13px]">
                    {visibleColumns.has('previous') && <div><div className="text-[#68657A]">{t('list.previous')}</div><div className="font-bold">{financeCol(c, 'previousBalance')}</div></div>}
                    {visibleColumns.has('orders') && <div><div className="text-[#68657A]">{t('list.orders')}</div><div className="font-bold">{financeCol(c, 'ordersValue')}</div></div>}
                    {visibleColumns.has('payments') && <div><div className="text-[#68657A]">{t('list.payments')}</div><div className="font-bold">{financeCol(c, 'payments')}</div></div>}
                    <div><div className="text-[#68657A]">{t('list.remaining')}</div><div className="text-[17px] font-bold">{financeCol(c, 'remaining')}</div></div>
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
                  className={SECONDARY}>{t('pagination.prev')}</button>
                <span dir="ltr" className="self-center px-3">{page} / {totalPages}</span>
                <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page === totalPages}
                  className={SECONDARY}>{t('pagination.next')}</button>
              </div>
            </div>
          )}
        </div>
      </div>

      {isModalOpen && (
        <SalesLineSheet
          title={editTarget ? t('modal.editTitle') : t('modal.addTitle')}
          testId="customer-form"
          onClose={() => { if (!saving && (JSON.stringify(form) === openedForm.current || window.confirm(t('list.discard')))) closeModal(); }}
          onDone={() => formRef.current?.requestSubmit()}
          doneLabel={editTarget ? t('modal.saveEdit') : t('modal.saveAdd')}
          doneDisabled={saving || (Boolean(editTarget) && !editDirect && !editAllowed)}
        >
          <form ref={formRef} onSubmit={handleSave} className="space-y-4">
            {saveError && <p className="text-sm text-rose-600 bg-rose-50 p-2 rounded-lg">{saveError}</p>}
            {editTarget && <EditRequestBar entityType="CUSTOMER" entityId={editTarget.id} direct={editDirect} onAllowed={setEditAllowed} />}
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className={entryLabelClass}>{t('modal.nameLabel')}</label>
                <input required type="text" value={form.name} onChange={e => setForm(f => ({ ...f, name: e.target.value }))} onKeyDown={focusNextFormControl}
                  className={entryFieldClass()} />
              </div>
              <div>
                <label className={entryLabelClass}>{t('modal.codeLabel')}</label>
                <input type="text" value={form.code || ''} onChange={e => setForm(f => ({ ...f, code: e.target.value }))} onKeyDown={focusNextFormControl}
                  placeholder={t('modal.codePlaceholder')}
                  className={entryFieldClass()} dir="ltr" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <label className={entryLabelClass}>{t('modal.phoneLabel')}</label>
                <input type="text" value={form.phone || ''} onChange={e => setForm(f => ({ ...f, phone: e.target.value }))} onKeyDown={focusNextFormControl}
                  className={entryFieldClass()} dir="ltr" />
              </div>
              <div>
                <label className={entryLabelClass}>{t('modal.emailLabel')}</label>
                <input type="email" value={form.email || ''} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} onKeyDown={focusNextFormControl}
                  className={entryFieldClass()} dir="ltr" />
              </div>
            </div>
            <div>
              <label className={entryLabelClass}>{t('modal.addressLabel')}</label>
              <input type="text" value={form.address || ''} onChange={e => setForm(f => ({ ...f, address: e.target.value }))} onKeyDown={focusNextFormControl}
                className={entryFieldClass()} />
            </div>
            <div>
              <label className={entryLabelClass}>{t('modal.notesLabel')}</label>
              <textarea rows={2} value={form.notes || ''} onChange={e => setForm(f => ({ ...f, notes: e.target.value }))}
                className={`${entryFieldClass()} min-h-20 py-2`} />
            </div>
            {editTarget && <CustomerOrderToleranceField customerId={editTarget.id} />}
            <div data-testid="form-categories">
              <label className={entryLabelClass}>{t('list.categoriesField')}</label>
              <div className="flex flex-wrap gap-2">
                {(catsData?.categories ?? []).filter((c) => c.isActive || (form.categoryIds ?? []).includes(c.id)).map((c) => {
                  const on = (form.categoryIds ?? []).includes(c.id);
                  return (
                    <label key={c.id} className={`inline-flex cursor-pointer items-center ${CHIP} ${on ? CHIP_ON : CHIP_OFF}`}>
                      <input type="checkbox" className="sr-only" checked={on}
                        onChange={() => setForm((f) => ({ ...f, categoryIds: on ? (f.categoryIds ?? []).filter((x) => x !== c.id) : [...(f.categoryIds ?? []), c.id] }))} />
                      {c.name}
                    </label>
                  );
                })}
                {(form.categoryIds ?? []).length === 0 && <span className="self-center text-[13px] text-[#68657A]">{t('list.unclassified')}</span>}
              </div>
            </div>
            <div className="space-y-3 rounded-xl border border-[#E5E3EB] p-3.5">
              <label className="flex items-center justify-between gap-3 text-sm font-bold text-slate-700">
                <span>{t('modal.telegramEnableLabel')}</span>
                <input
                  type="checkbox"
                  checked={Boolean(form.telegramEnabled)}
                  onChange={e => setForm(f => ({ ...f, telegramEnabled: e.target.checked }))}
                  className="w-4 h-4 accent-[#54349A]"
                />
              </label>
              <div>
                <label className={entryLabelClass}>{t('list.repField')}</label>
                <select
                  value={form.salesRepId ?? ''}
                  onChange={e => setForm(f => ({ ...f, salesRepId: e.target.value || null }))}
                  className={entryFieldClass()}
                >
                  <option value="">{t('list.noRep')}</option>
                  {salesReps.map((r) => <option key={r.id} value={r.id}>{r.full_name}</option>)}
                  {form.salesRepId && !salesReps.some((r) => r.id === form.salesRepId) && (
                    <option value={form.salesRepId}>{editTarget?.sales_rep_name ?? t('list.currentRep')}</option>
                  )}
                </select>
                <button type="button" className="mt-1 text-xs min-h-9 font-bold text-[#54349A]"
                  onClick={async () => {
                    const name = window.prompt(t('list.newRepPrompt'));
                    if (!name || !name.trim()) return;
                    try {
                      const created = await createSalesRep(name.trim());
                      setSalesReps((prev) => [...prev, created]);
                      setForm((f) => ({ ...f, salesRepId: created.id }));
                    } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : t('list.newRepFailed') }); }
                  }}>+ {t('list.newRep')}</button>
                <p className="mt-1 text-xs text-[#68657A]">{t('list.repHint')}</p>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={entryLabelClass}>Telegram Chat ID</label>
                  <input
                    type="text"
                    value={form.telegramChatId || ''}
                    onChange={e => setForm(f => ({ ...f, telegramChatId: e.target.value }))}
                    onKeyDown={focusNextFormControl}
                    className={entryFieldClass()}
                    dir="ltr"
                  />
                </div>
                <div>
                  <label className={entryLabelClass}>{t('modal.telegramNameLabel')}</label>
                  <input
                    type="text"
                    value={form.telegramLabel || ''}
                    onChange={e => setForm(f => ({ ...f, telegramLabel: e.target.value }))}
                    onKeyDown={focusNextFormControl}
                    className={entryFieldClass()}
                  />
                </div>
              </div>
            </div>
          </form>
        </SalesLineSheet>
      )}

      {deleteTarget && (
        <div className="fixed inset-0 z-[230] flex items-center justify-center bg-slate-900/50 p-4">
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
                  <Loader2 className="w-6 h-6 animate-spin inline me-2" />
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
                  <ul className="text-sm text-slate-700 space-y-1.5 list-disc ps-5">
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
