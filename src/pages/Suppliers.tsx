import { Link } from 'react-router-dom';
import { formatMoney2 } from '../lib/statements/moneyRound';
import { useLiveRefresh } from '../lib/liveSync';
import { listUnlinkedSuppliers } from '../lib/api/externalMfgApi';
import React, { useMemo, useCallback, useEffect, useRef, useState } from 'react';
import { useScreenPage } from '../lib/navState';
/** يبقى آخر نص بحث حياً عبر الملاحة (عند الرجوع من كشف حساب مورد) بدون إعادة كتابته. */
let lastSuppliersSearchTerm = '';
const COLUMNS_KEY = 'clotex.suppliers.columns';
const ALL_COLUMNS = ['phone', 'country', 'category', 'locations', 'balance', 'status'];
import { useTranslation } from 'react-i18next';
import { Factory, FileSpreadsheet, FileText, FileUp, History, Loader2, Pencil, Plus, Power, RefreshCw, Search, Tags } from 'lucide-react';
import { PartyLocations } from '../components/parties/PartyLocations';
import { SupplierFileModal } from '../components/suppliers/SupplierFileModal';
import { WhatsAppButton } from '../components/customers/WhatsAppButton';
import { getPartyMetaSummary, type PartyMetaSummaryRow } from '../lib/api/partyMetaApi';
import { fetchMe, type AuthUser } from '../lib/api/authApi';
import { getPartyBalances, type PartyBalanceRow, type PartyBalancesResult } from '../lib/api/partyBalancesApi';
import { canEditDirectUser, canSeeFinanceUser } from '../lib/priceAccess';
import { canAccessRoute } from '../lib/permissionNav';
import { CustomerOpeningImportModal } from '../components/customers/CustomerOpeningImportModal';
import { CustomerCategoriesModal } from '../components/customers/CustomerCategoriesModal';
import {
  type ApiSupplier,
  type SupplierPayload,
  createSupplier,
  listSuppliers,
  toggleSupplierStatus,
  updateSupplier,
} from '../lib/api/suppliersApi';
import { focusNextFormControl } from '../lib/forms/enterNavigation';
import { todayYmd } from '../lib/businessDate';
import { useToast } from '../components/NonBlockingToast';
import { RowActionsMenu, type RowActionItem } from '../components/parties/RowActionsMenu';
import { SalesLineSheet, entryFieldClass, entryLabelClass } from '../components/invoices/SalesEntryLayout';
import { ColumnCustomizerPopover } from '../components/parties/ColumnCustomizerPopover';
import { readStoredColumns, storeColumns } from '../lib/storedColumns';
import { ICON_BUTTON, PRIMARY, SECONDARY, TABLE_HEAD, TABLE_ROW } from '../components/inventory/screenUi';

/** أكبر صفحة يقبلها الخادم. */
const SERVER_PAGE = 100;
const PAGE_SIZE = 20;

const emptyForm = (): SupplierPayload => ({
  name: '', code: '', phone: '', email: '', address: '', country: '', notes: '',
  isProcessingParty: false,
  telegramChatId: '', telegramEnabled: false, telegramLabel: '',
});

const listEverySupplier = async (filters: { search?: string; status?: 'active' | 'inactive' }) => {
  const byId = new Map<string, ApiSupplier>();
  for (let page = 1; ; page += 1) {
    const res = await listSuppliers({ ...filters, page, pageSize: SERVER_PAGE });
    res.data.forEach((x) => byId.set(x.id, x));
    if (page * SERVER_PAGE >= res.total || res.data.length === 0) return { data: [...byId.values()], total: byId.size };
  }
};

export const Suppliers = () => {
  const { t } = useTranslation('suppliers');
  const { showToast } = useToast();
  const [suppliers, setSuppliers] = useState<ApiSupplier[]>([]);
  const [total, setTotal] = useState(0);
  const [unlinked, setUnlinked] = useState<Set<string>>(new Set());
  const [me, setMe] = useState<AuthUser | null>(null);
  useEffect(() => { void fetchMe().then(setMe).catch(() => setMe(null)); }, []);
  const canEditParty = canEditDirectUser(me, 'suppliers');
  const canFin = canSeeFinanceUser(me, 'suppliers');
  const [meta, setMeta] = useState<Record<string, PartyMetaSummaryRow>>({});
  useEffect(() => {
    if (!canFin) { setBalances({}); setBalTotals([]); return; }
    void getPartyBalances('suppliers').then((r) => { setBalances(Object.fromEntries(r.rows.map((x) => [x.id, x]))); setBalTotals(r.totals); }).catch(() => undefined);
  }, [canFin, suppliers]);
  const loadMeta = useCallback(() => { void getPartyMetaSummary('suppliers').then(setMeta).catch(() => setMeta({})); }, []);
  useEffect(() => { loadMeta(); }, [loadMeta]);
  useEffect(() => { void listUnlinkedSuppliers().then((r) => setUnlinked(new Set(r.map((x) => x.id)))).catch(() => undefined); }, []);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState(new URLSearchParams(window.location.search).get('search') ?? lastSuppliersSearchTerm);
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'inactive'>('all');
  const [page, setPage] = useScreenPage('page', 1);
  const [isOpeningImportOpen, setIsOpeningImportOpen] = useState(false);
  const [fileTarget, setFileTarget] = useState<ApiSupplier | null>(null);
  const [sortMode, setSortMode] = useState<'name' | 'balDesc' | 'balAsc'>('name');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [catFilter, setCatFilter] = useState('');
  const [catsOpen, setCatsOpen] = useState(false);
  const [balances, setBalances] = useState<Record<string, PartyBalanceRow>>({});
  const [balTotals, setBalTotals] = useState<PartyBalancesResult['totals']>([]);
  const filtered = Boolean(search.trim() || catFilter) || statusFilter !== 'all';
  /** الترتيب بالرصيد وملخص نتائج التصفية يحتاجان كل الموردين المطابقين، لا صفحة واحدة منهم. */
  const wholeList = sortMode !== 'name' || filtered;

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ApiSupplier | null>(null);
  const [form, setForm] = useState<SupplierPayload>(emptyForm());
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    setLoading(true); setError(null);
    try {
      const filters = { search: search || undefined, status: statusFilter === 'all' ? undefined : statusFilter };
      const res = wholeList ? await listEverySupplier(filters) : await listSuppliers({ ...filters, page, pageSize: PAGE_SIZE });
      if (seq !== loadSeq.current) return;
      setSuppliers(res.data);
      setTotal(res.total);
    } catch (e) {
      if (seq === loadSeq.current) setError(e instanceof Error ? e.message : t('errors.loadFailed'));
    } finally { if (seq === loadSeq.current) setLoading(false); }
  }, [search, statusFilter, page, wholeList, t]);

  useEffect(() => { load(); }, [load]);
  useLiveRefresh(['suppliers', 'accounts', 'treasury', 'purchases', 'external'], load);

  const formRef = useRef<HTMLFormElement>(null);
  /** النموذج كما فُتح، للسؤال قبل إغلاق تعديلات لم تُحفظ. */
  const openedForm = useRef('');
  const startForm = (value: SupplierPayload) => { openedForm.current = JSON.stringify(value); setForm(value); };
  const openAdd = () => { setEditTarget(null); startForm(emptyForm()); setSaveError(null); setIsModalOpen(true); };
  const openEdit = (s: ApiSupplier) => {
    setEditTarget(s);
    startForm({
      name: s.name,
      code: s.code,
      phone: s.phone || '',
      email: s.email || '',
      address: s.address || '',
      country: s.country || '',
      notes: s.notes || '',
      isProcessingParty: s.is_processing_party,
      telegramChatId: s.telegram_chat_id || '',
      telegramEnabled: s.telegram_enabled,
      telegramLabel: s.telegram_label || '',
    });
    setSaveError(null);
    setIsModalOpen(true);
  };
  const closeModal = () => { setIsModalOpen(false); setEditTarget(null); };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true); setSaveError(null);
    try {
      if (editTarget) { await updateSupplier(editTarget.id, form); }
      else { await createSupplier(form); }
      closeModal(); load();
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : t('errors.saveFailed'));
    } finally { setSaving(false); }
  };

  const handleToggle = async (id: string) => {
    try {
      const res = await toggleSupplierStatus(id);
      setSuppliers(s => s.map(x => x.id === id ? { ...x, is_active: res.is_active } : x));
    } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : t('errors.saveFailed') }); }
  };

  const toggleStatus = async (supplier: ApiSupplier) => {
    if (supplier.is_active && !window.confirm(t('confirm.deactivateSupplier', { name: supplier.name }))) return;
    await handleToggle(supplier.id);
  };

  const totalPages = wholeList ? 1 : Math.ceil(total / PAGE_SIZE);
  // الرصيد الأساسي للترتيب: عملة أكبر قيمة مطلقة، موجب = علينا (دائن للمورد)
  const sortKey = (id: string) => { const c = (balances[id]?.currencies ?? []).slice().sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance))[0]; return !c ? 0 : c.side === 'WE_OWE' ? Math.abs(c.balance) : c.side === 'OWES_US' ? -Math.abs(c.balance) : 0; };
  const sortedAll = sortMode === 'name' ? suppliers : suppliers.slice().sort((a, b) => sortMode === 'balDesc' ? sortKey(b.id) - sortKey(a.id) : sortKey(a.id) - sortKey(b.id));
  const catOptions = Array.from(new Map(Object.values(meta).flatMap((m) => m.categories ?? []).map((c) => [c.id, c.name])).entries());
  const inCategory = (x: ApiSupplier) => !catFilter || (meta[x.id]?.categories ?? []).some((c) => c.id === catFilter);
  const displayed = catFilter ? sortedAll.filter(inCategory) : sortedAll;
  /** ملخص الموردين الظاهرين بنتيجة البحث؛ إجمالي الكل يبقى منفصلاً. */
  const shownTotals = useMemo(() => {
    const byCurrency = new Map<string, { currency: string; weOwe: number; owedToUs: number }>();
    for (const supplier of displayed) for (const c of balances[supplier.id]?.currencies ?? []) {
      if (c.side === 'ZERO') continue;
      const sum = byCurrency.get(c.currency) ?? { currency: c.currency, weOwe: 0, owedToUs: 0 };
      sum[c.side === 'WE_OWE' ? 'weOwe' : 'owedToUs'] += Math.abs(c.balance);
      byCurrency.set(c.currency, sum);
    }
    return [...byCurrency.values()].sort((a, b) => a.currency.localeCompare(b.currency));
  }, [displayed, balances]);
  const optionalColumns = [
    { key: 'phone', label: t('table.colPhone') }, { key: 'country', label: t('table.colCountry') }, { key: 'category', label: t('list.categories') },
    { key: 'locations', label: t('list.locations') }, ...(canFin ? [{ key: 'balance', label: t('list.balance') }] : []), { key: 'status', label: t('table.colStatus') },
  ];
  const [columnKeys, setColumnKeys] = useState(() => readStoredColumns(COLUMNS_KEY, ALL_COLUMNS, ALL_COLUMNS));
  const shownKeys = optionalColumns.map((c) => c.key).filter((key) => columnKeys.includes(key));
  const shows = (key: string) => shownKeys.includes(key);
  /** من لا يرى الرصيد لا يفقد اختياره له حين يغيّر عموداً آخر. */
  const chooseColumns = (keys: string[] | null) => {
    const next = keys && !canFin && columnKeys.includes('balance') ? [...keys, 'balance'] : keys;
    storeColumns(COLUMNS_KEY, next); setColumnKeys(next ?? ALL_COLUMNS);
  };
  const toggleSel = (id: string) => setSelected((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allSelected = displayed.length > 0 && displayed.every((x) => selected.has(x.id));
  const balancesOf = (id: string) => (balances[id]?.currencies ?? []).filter((c) => c.side !== 'ZERO').map((c) => ({
    currency: c.currency,
    amount: Math.abs(c.balance).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
    side: t(c.side === 'WE_OWE' ? 'list.weOwe' : 'list.owedToUs'),
  }));
  const exportExcel = async () => {
    try {
      // المحدّدون قد يكونون من صفحات أو نتائج بحث مختلفة، وبلا تحديد يُصدَّر كل ما يطابق التصفية لا الصفحة المعروضة فقط
      const every = selected.size > 0
        ? (await listEverySupplier({})).data.filter((x) => selected.has(x.id))
        : (await listEverySupplier({ search: search || undefined, status: statusFilter === 'all' ? undefined : statusFilter })).data.filter(inCategory);
      const rows = every.map((x) => ({
        [t('table.colCode')]: x.code, [t('table.colName')]: x.name, [t('table.colPhone')]: x.phone, [t('table.colCountry')]: x.country,
        [t('table.colStatus')]: x.is_active ? t('table.statusActive') : t('table.statusInactive'),
        [t('list.categories')]: (meta[x.id]?.categories ?? []).map((c) => c.name).join('، '), [t('list.locationCount')]: meta[x.id]?.locationCount ?? 0,
        ...(canFin ? { [t('list.balance')]: balancesOf(x.id).map((b) => `${b.amount} ${b.currency} ${b.side}`).join(' | ') } : {}),
      }));
      const XLSX = await import('xlsx');
      const ws = XLSX.utils.json_to_sheet(rows); const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, t('list.sheet'));
      XLSX.writeFile(wb, `suppliers-${todayYmd()}.xlsx`);
    } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : t('list.exportFailed') }); }
  };

  const balanceCell = (id: string) => balancesOf(id).length ? balancesOf(id).map((b) => (
    <div key={b.currency} className="whitespace-nowrap"><b dir="ltr" className="text-[15px]">{b.amount} <span className="text-[11px] font-normal text-[#68657A]">{b.currency}</span></b> <span className="text-xs text-[#68657A]">{b.side}</span></div>
  )) : <span className="text-[#68657A]">—</span>;
  const categoryNames = (id: string) => (meta[id]?.categories ?? []).map((c) => c.name).join('، ');
  const statusText = (s: ApiSupplier) => s.is_active ? t('table.statusActive') : t('table.statusInactive');
  const rowActions = (s: ApiSupplier) => {
    const items: RowActionItem[] = [
      { key: 'file', label: t('list.file'), icon: <FileText className="h-4 w-4" />, onClick: () => setFileTarget(s), testId: 'supplier-file-open' },
      { key: 'edit', label: t('list.edit'), icon: <Pencil className="h-4 w-4" />, onClick: () => openEdit(s) },
      ...(s.is_processing_party ? [{ key: 'external', label: t('list.external'), icon: <Factory className="h-4 w-4" />, to: `/suppliers/${s.id}/external` }] : []),
      ...(canAccessRoute(me, '/suppliers/log') ? [{ key: 'log', label: t('list.log'), icon: <History className="h-4 w-4" />, to: `/suppliers/log?partyId=${s.id}`, testId: 'supplier-audit-log-btn' }] : []),
      ...(canEditParty ? [{ key: 'toggle', label: t(s.is_active ? 'list.disable' : 'list.enable'), icon: <Power className="h-4 w-4" />, tone: s.is_active ? 'danger' as const : 'default' as const, onClick: () => void toggleStatus(s) }] : []),
    ];
    return (
      <div className="flex items-center gap-1.5">
        {canFin && <Link to={`/suppliers/statement?supplierId=${s.id}`} className="inline-flex min-h-9 items-center whitespace-nowrap rounded-lg border border-[#E5E3EB] bg-white px-3 text-[13px] font-bold text-[#54349A] hover:bg-[#F1EDFA]">{t('list.statement')}</Link>}
        <RowActionsMenu items={items} buttonTestId="supplier-actions" />
      </div>
    );
  };
  const nameCell = (s: ApiSupplier) => (
    <>
      <button type="button" onClick={() => setFileTarget(s)} className="text-start font-bold text-[#242333] hover:text-[#54349A] hover:underline"><bdi>{s.name}</bdi></button>
      {s.is_processing_party && unlinked.has(s.id) && <div className="text-xs font-bold text-amber-800" title={t('list.noServicesHint')}>{t('list.noServices')}</div>}
    </>
  );

  return (
    <div className="mx-auto max-w-7xl space-y-5">
      <CustomerOpeningImportModal open={isOpeningImportOpen} partyKind="SUPPLIER" onClose={() => setIsOpeningImportOpen(false)} onImported={() => { void load(); }} />
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold text-[#242333]">{t('page.title')}</h2>
          <p className="mt-1 text-sm text-[#68657A]">{t('page.subtitle')}</p>
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
          <button type="button" onClick={openAdd} className={`${PRIMARY} w-full sm:order-last sm:w-auto`}><Plus className="h-4 w-4" />{t('toolbar.addSupplier')}</button>
          <RowActionsMenu label={t('list.more')} buttonTestId="suppliers-more" items={[
            { key: 'export', label: t('list.exportAll'), icon: <FileSpreadsheet className="h-4 w-4" />, onClick: () => { void exportExcel(); }, disabled: selected.size > 0, testId: 'suppliers-export' },
            { key: 'import', label: t('list.importExcel'), icon: <FileUp className="h-4 w-4" />, onClick: () => setIsOpeningImportOpen(true), testId: 'suppliers-opening-import' },
            ...(canEditParty ? [{ key: 'cats', label: t('list.manageCategories'), icon: <Tags className="h-4 w-4" />, onClick: () => setCatsOpen(true), testId: 'suppliers-manage-cats' }] : []),
          ]} />
          <button type="button" onClick={() => void load()} aria-label={t('toolbar.refresh')} title={t('toolbar.refresh')} className={ICON_BUTTON}><RefreshCw className="h-4 w-4" /></button>
        </div>
      </div>

      <div className="overflow-hidden rounded-xl border border-[#E5E3EB] bg-white">
        <div className="flex flex-wrap items-center gap-2.5 border-b border-[#E5E3EB] p-3.5">
          <div className="relative min-w-[200px] max-w-md flex-1">
            <Search className="absolute start-3 top-3.5 h-4 w-4 text-[#68657A]" />
            <input type="text" placeholder={t('table.searchPlaceholder')} value={search} data-testid="suppliers-search"
              onChange={e => { setSearch(e.target.value); lastSuppliersSearchTerm = e.target.value; setPage(1); }}
              className={`${entryFieldClass()} ps-9`} />
          </div>
          <select value={statusFilter} aria-label={t('list.statusLabel')} onChange={e => { setStatusFilter(e.target.value as typeof statusFilter); setPage(1); }} className={`${entryFieldClass()} !w-auto`}>
            <option value="all">{t('table.statusAll')}</option>
            <option value="active">{t('table.statusActive')}</option>
            <option value="inactive">{t('table.statusInactive')}</option>
          </select>
          {canFin && (
            <select value={sortMode} aria-label={t('list.sortLabel')} onChange={(e) => { setSortMode(e.target.value as typeof sortMode); setPage(1); }} data-testid="suppliers-sort" className={`${entryFieldClass()} !w-auto`}>
              <option value="name">{t('list.sortName')}</option>
              <option value="balDesc">{t('list.sortDesc')}</option>
              <option value="balAsc">{t('list.sortAsc')}</option>
            </select>
          )}
          {catOptions.length > 0 && (
            <select value={catFilter} aria-label={t('list.categories')} onChange={(e) => { setCatFilter(e.target.value); setPage(1); }} data-testid="suppliers-cat-filter" className={`${entryFieldClass()} !w-auto`}>
              <option value="">{t('list.allCategories')}</option>
              {catOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          )}
          <span className="ms-auto text-[13px] font-bold text-[#68657A]" data-testid="suppliers-count">{t('list.count', { count: catFilter ? displayed.length : total })}</span>
          <span className="inline-flex"><ColumnCustomizerPopover columns={optionalColumns} visibleKeys={shownKeys} onChange={chooseColumns} onReset={() => chooseColumns(null)} testId="suppliers-columns" /></span>
        </div>
        {canFin && balTotals.length > 0 && (
          <div className="flex flex-wrap gap-x-6 gap-y-2 border-b border-[#E5E3EB] bg-[#F8F8FA] px-3.5 py-2.5 text-[13px]" data-testid="suppliers-totals">
            {filtered && <b className="self-center text-[#242333]">{t('list.shownTotals', { count: displayed.length })}</b>}
            {filtered && !loading && !shownTotals.length && <span className="text-[#68657A]">{t('list.noBalances')}</span>}
            {(filtered ? shownTotals : balTotals).map((tt) => (
              <span key={tt.currency} className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
                <b className="text-[#54349A]">{tt.currency}</b>
                <span className="text-[#68657A]">{t('list.weOwe')} <b dir="ltr" className="text-[17px] text-[#242333]">{tt.weOwe.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b></span>
                <span className="text-[#68657A]">{t('list.owedToUs')} <b dir="ltr" className="text-[17px] text-[#242333]">{tt.owedToUs.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</b></span>
              </span>
            ))}
            {filtered && (
              <span className="basis-full text-xs text-[#68657A]" data-testid="suppliers-grand-total">
                {t('list.grandTotal')}: {balTotals.map((tt) => `${tt.currency} — ${t('list.weOwe')} ${formatMoney2(tt.weOwe)} · ${t('list.owedToUs')} ${formatMoney2(tt.owedToUs)}`).join(' | ')}
              </span>
            )}
          </div>
        )}
        {selected.size > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-b border-[#E5E3EB] bg-[#F1EDFA] px-3.5 py-2 text-[13px]" data-testid="suppliers-selection">
            <b className="me-2 text-[#54349A]">{t('list.selected', { count: selected.size })}</b>
            <button type="button" onClick={() => void exportExcel()} data-testid="suppliers-export-selected" className={SECONDARY}>{t('list.exportSelected')}</button>
            <button type="button" onClick={() => setSelected(new Set())} className="min-h-11 px-3 font-bold text-[#68657A]">{t('list.clearSelection')}</button>
          </div>
        )}

        {error && <div className="m-4 rounded-lg border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">{error}</div>}

        <div className="divide-y divide-[#E5E3EB] md:hidden" data-testid="suppliers-mobile-cards">
          {loading ? <div className="py-8 text-center"><Loader2 className="mx-auto h-5 w-5 animate-spin text-[#68657A]" /></div>
            : displayed.length === 0 ? <div className="py-8 text-center text-[#68657A]">{t('table.noSuppliers')}</div>
            : displayed.map((s) => (
              <div key={s.id} data-testid="supplier-card" className={`space-y-2 p-4 text-[13px] ${s.is_active ? '' : 'opacity-60'}`}>
                <div className="flex items-start gap-2">
                  <input type="checkbox" checked={selected.has(s.id)} onChange={() => toggleSel(s.id)} aria-label={t('list.select', { name: s.name })} className="mt-1 h-5 w-5 accent-[#54349A]" />
                  <div className="min-w-0 flex-1 text-[17px]">{nameCell(s)}<div className="font-mono text-xs text-[#68657A]">{s.code}{!s.is_active && ` · ${statusText(s)}`}</div></div>
                  <WhatsAppButton phone={s.phone} compact />
                </div>
                {((shows('phone') && s.phone) || (shows('country') && s.country)) && <div className="text-[#68657A]">{shows('phone') && <span dir="ltr">{s.phone}</span>}{shows('phone') && shows('country') && s.phone && s.country ? ' · ' : ''}{shows('country') && s.country}</div>}
                {shows('category') && categoryNames(s.id) && <div className="text-[#68657A]"><bdi>{categoryNames(s.id)}</bdi></div>}
                {shows('balance') && balancesOf(s.id).length > 0 && <div className="rounded-lg bg-[#F8F8FA] p-3">{balanceCell(s.id)}</div>}
                <div className="flex flex-wrap items-center gap-1.5">
                  {rowActions(s)}
                  {shows('locations') && <PartyLocations kind="suppliers" partyId={s.id} initialCount={meta[s.id]?.locationCount ?? 0} canEdit={canEditParty} onChanged={loadMeta} />}
                </div>
              </div>
            ))}
        </div>

        <div className="hidden overflow-x-auto md:block">
          <table className="w-full text-start text-sm" data-testid="suppliers-table">
            <thead>
              <tr className={TABLE_HEAD}>
                <th className="w-9"><input type="checkbox" checked={allSelected} onChange={() => setSelected((prev) => { const n = new Set(prev); displayed.forEach((x) => (allSelected ? n.delete(x.id) : n.add(x.id))); return n; })} aria-label={t('list.selectAll')} className="h-4 w-4 accent-[#54349A]" /></th>
                <th>{t('table.colCode')}</th>
                <th>{t('table.colName')}</th>
                {shows('phone') && <th>{t('table.colPhone')}</th>}
                {shows('country') && <th>{t('table.colCountry')}</th>}
                {shows('category') && <th>{t('list.categories')}</th>}
                {shows('locations') && <th>{t('list.locations')}</th>}
                {shows('balance') && <th>{t('list.balance')}</th>}
                {shows('status') && <th>{t('table.colStatus')}</th>}
                <th>{t('table.colActions')}</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={shownKeys.length + 4} className="px-4 py-8 text-center"><Loader2 className="mx-auto h-5 w-5 animate-spin text-[#68657A]" /></td></tr>
              ) : displayed.length === 0 ? (
                <tr><td colSpan={shownKeys.length + 4} className="px-4 py-8 text-center text-[#68657A]">{t('table.noSuppliers')}</td></tr>
              ) : displayed.map((s) => (
                <tr key={s.id} data-testid="supplier-row" className={`${TABLE_ROW} hover:bg-[#F8F8FA] ${selected.has(s.id) ? 'bg-[#F1EDFA]' : ''} ${s.is_active ? '' : 'opacity-60'}`}>
                  <td><input type="checkbox" checked={selected.has(s.id)} onChange={() => toggleSel(s.id)} aria-label={t('list.select', { name: s.name })} className="h-4 w-4 accent-[#54349A]" /></td>
                  <td className="font-mono text-[13px] text-[#68657A]">{s.code}</td>
                  <td>{nameCell(s)}</td>
                  {shows('phone') && <td><div className="flex items-center gap-1.5 text-[13px]"><span dir="ltr">{s.phone || '—'}</span><WhatsAppButton phone={s.phone} compact /></div></td>}
                  {shows('country') && <td className="text-[13px] text-[#68657A]">{s.country || '—'}</td>}
                  {shows('category') && <td className="text-[13px] text-[#68657A]"><bdi>{categoryNames(s.id) || '—'}</bdi></td>}
                  {shows('locations') && <td><PartyLocations kind="suppliers" partyId={s.id} initialCount={meta[s.id]?.locationCount ?? 0} canEdit={canEditParty} onChanged={loadMeta} /></td>}
                  {shows('balance') && <td>{balanceCell(s.id)}</td>}
                  {shows('status') && <td className="text-[13px]">{statusText(s)}</td>}
                  <td>{rowActions(s)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {totalPages > 1 && (
          <div className="flex items-center justify-between border-t border-[#E5E3EB] p-4 text-sm text-[#68657A]">
            <span>{t('pagination.totalSuppliers', { count: total })}</span>
            <div className="flex gap-1">
              <button type="button" onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page === 1} className={SECONDARY}>{t('pagination.prev')}</button>
              <span dir="ltr" className="self-center px-3">{page} / {totalPages}</span>
              <button type="button" onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page === totalPages} className={SECONDARY}>{t('pagination.next')}</button>
            </div>
          </div>
        )}
      </div>

      {isModalOpen && (
        <SalesLineSheet
          title={editTarget ? t('modal.editTitle') : t('modal.addTitle')}
          testId="supplier-form"
          onClose={() => { if (!saving && (JSON.stringify(form) === openedForm.current || window.confirm(t('list.discard')))) closeModal(); }}
          onDone={() => formRef.current?.requestSubmit()}
          doneLabel={editTarget ? t('modal.saveEdit') : t('modal.saveAdd')}
          doneDisabled={saving}
        >
          <form ref={formRef} onSubmit={handleSave} className="space-y-4">
            {saveError && <p className="text-sm text-rose-600 bg-rose-50 p-2 rounded-lg">{saveError}</p>}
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
                <label className={entryLabelClass}>{t('modal.countryLabel')}</label>
                <input type="text" value={form.country || ''} onChange={e => setForm(f => ({ ...f, country: e.target.value }))} onKeyDown={focusNextFormControl}
                  className={entryFieldClass()} />
              </div>
            </div>
            <div>
              <label className={entryLabelClass}>{t('modal.emailLabel')}</label>
              <input type="email" value={form.email || ''} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} onKeyDown={focusNextFormControl}
                className={entryFieldClass()} dir="ltr" />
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
            <div className="rounded-xl border border-[#E5E3EB] p-3.5">
              <label className="flex items-center justify-between gap-3 text-sm font-bold text-[#242333]">
                <span>{t('modal.isProcessingPartyLabel')}</span>
                <input
                  type="checkbox"
                  checked={Boolean(form.isProcessingParty)}
                  onChange={e => setForm(f => ({ ...f, isProcessingParty: e.target.checked }))}
                  className="h-5 w-5 shrink-0 accent-[#54349A]"
                />
              </label>
            </div>
            <div className="space-y-3 rounded-xl border border-[#E5E3EB] p-3.5">
              <label className="flex items-center justify-between gap-3 text-sm font-bold text-[#242333]">
                <span>{t('modal.telegramEnableLabel')}</span>
                <input
                  type="checkbox"
                  checked={Boolean(form.telegramEnabled)}
                  onChange={e => setForm(f => ({ ...f, telegramEnabled: e.target.checked }))}
                  className="h-5 w-5 shrink-0 accent-[#54349A]"
                />
              </label>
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
      <CustomerCategoriesModal kind="supplier" open={catsOpen} onClose={() => setCatsOpen(false)} onChanged={() => { loadMeta(); }} />
      <SupplierFileModal supplier={fileTarget} canSeeFinance={canFin} canEdit={canEditParty} branchName={me?.companyName ?? ''} initialLocationCount={fileTarget ? (meta[fileTarget.id]?.locationCount ?? 0) : 0} onClose={() => setFileTarget(null)} onSaved={loadMeta} />
    </div>
  );
};
