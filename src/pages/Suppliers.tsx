import { Link } from 'react-router-dom';
import { useLiveRefresh } from '../lib/liveSync';
import { listUnlinkedSuppliers } from '../lib/api/externalMfgApi';
import React, { useCallback, useEffect, useState } from 'react';
import { useScreenPage } from '../lib/navState';
/** يبقى آخر نص بحث حياً عبر الملاحة (عند الرجوع من كشف حساب مورد) بدون إعادة كتابته. */
let lastSuppliersSearchTerm = '';
import { useTranslation } from 'react-i18next';
import { Check, FileText, FileUp, Loader2, MessageCircle, Pencil, Plus, RefreshCw, Search, Trash2, X } from 'lucide-react';
import { PartyLocations } from '../components/parties/PartyLocations';
import { SupplierFileModal } from '../components/suppliers/SupplierFileModal';
import { WhatsAppButton } from '../components/customers/WhatsAppButton';
import { getPartyMetaSummary, type PartyMetaSummaryRow } from '../lib/api/partyMetaApi';
import { fetchMe, type AuthUser } from '../lib/api/authApi';
import { getPartyBalances, type PartyBalanceRow, type PartyBalancesResult } from '../lib/api/partyBalancesApi';
import { canEditDirectUser, canSeeFinanceUser } from '../lib/priceAccess';
import { canAccessRoute } from '../lib/permissionNav';
import { History } from 'lucide-react';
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

const emptyForm = (): SupplierPayload => ({
  name: '', code: '', phone: '', email: '', address: '', country: '', notes: '',
  isProcessingParty: false,
  telegramChatId: '', telegramEnabled: false, telegramLabel: '',
});

export const Suppliers = () => {
  const { t } = useTranslation('suppliers');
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
  const pageSize = sortMode === 'name' ? 20 : 500;

  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<ApiSupplier | null>(null);
  const [form, setForm] = useState<SupplierPayload>(emptyForm());
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true); setError(null);
    try {
      const res = await listSuppliers({
        search: search || undefined,
        status: statusFilter === 'all' ? undefined : statusFilter,
        page, pageSize,
      });
      setSuppliers(res.data);
      setTotal(res.total);
    } catch (e) {
      setError(e instanceof Error ? e.message : t('errors.loadFailed'));
    } finally { setLoading(false); }
  }, [search, statusFilter, page, t]);

  useEffect(() => { load(); }, [load]);
  useLiveRefresh(['suppliers', 'accounts', 'treasury', 'purchases', 'external'], load);

  const openAdd = () => { setEditTarget(null); setForm(emptyForm()); setSaveError(null); setIsModalOpen(true); };
  const openEdit = (s: ApiSupplier) => {
    setEditTarget(s);
    setForm({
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
    } catch { /* no-op */ }
  };

  const handleDeactivate = async (supplier: ApiSupplier) => {
    if (!supplier.is_active) return;
    if (!window.confirm(t('confirm.deactivateSupplier', { name: supplier.name }))) return;
    await handleToggle(supplier.id);
  };

  const totalPages = sortMode === 'name' ? Math.ceil(total / pageSize) : 1;
  // الرصيد الأساسي للترتيب: عملة أكبر قيمة مطلقة، موجب = علينا (دائن للمورد)
  const sortKey = (id: string) => { const c = (balances[id]?.currencies ?? []).slice().sort((a, b) => Math.abs(b.balance) - Math.abs(a.balance))[0]; return !c ? 0 : c.side === 'WE_OWE' ? Math.abs(c.balance) : c.side === 'OWES_US' ? -Math.abs(c.balance) : 0; };
  const sortedAll = sortMode === 'name' ? suppliers : suppliers.slice().sort((a, b) => sortMode === 'balDesc' ? sortKey(b.id) - sortKey(a.id) : sortKey(a.id) - sortKey(b.id));
  const catOptions = Array.from(new Map(Object.values(meta).flatMap((m) => m.categories ?? []).map((c) => [c.id, c.name])).entries());
  const displayed = catFilter ? sortedAll.filter((x) => (meta[x.id]?.categories ?? []).some((c) => c.id === catFilter)) : sortedAll;
  const toggleSel = (id: string) => setSelected((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allSelected = displayed.length > 0 && displayed.every((x) => selected.has(x.id));
  const balanceText = (id: string) => (balances[id]?.currencies ?? []).filter((c) => c.side !== 'ZERO').map((c) => `${Math.abs(c.balance).toLocaleString(undefined, { minimumFractionDigits: 2 })} ${c.currency} ${c.side === 'WE_OWE' ? 'علينا' : 'لنا'}`);
  const exportSelected = async () => {
    const rows = displayed.filter((x) => selected.size === 0 || selected.has(x.id)).map((x) => ({
      'الكود': x.code, 'الاسم': x.name, 'الهاتف': x.phone, 'الدولة': x.country, 'الحالة': x.is_active ? 'نشط' : 'غير نشط',
      'التصنيفات': (meta[x.id]?.categories ?? []).map((c) => c.name).join('، '), 'عدد المواقع': meta[x.id]?.locationCount ?? 0,
      ...(canFin ? { 'الرصيد': balanceText(x.id).join(' | ') } : {}),
    }));
    const XLSX = await import('xlsx');
    const ws = XLSX.utils.json_to_sheet(rows); const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, 'الموردون');
    XLSX.writeFile(wb, `suppliers-${todayYmd()}.xlsx`);
  };

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <CustomerOpeningImportModal open={isOpeningImportOpen} partyKind="SUPPLIER" onClose={() => setIsOpeningImportOpen(false)} onImported={() => { void load(); }} />
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-2xl font-bold text-slate-900">{t('page.title')}</h2>
          <p className="text-slate-500 mt-1">{t('page.subtitle')}</p>
        </div>
        <div className="flex items-center gap-2">
          <button onClick={load} className="p-2 text-slate-500 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg transition" title={t('toolbar.refresh')}>
            <RefreshCw className="w-4 h-4" />
          </button>
          <button onClick={() => setIsOpeningImportOpen(true)} data-testid="suppliers-opening-import"
            className="bg-sky-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-sky-700 transition">
            <FileUp className="w-4 h-4" /><span>استيراد موردين (Excel)</span>
          </button>
          <button onClick={openAdd} className="bg-indigo-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-700 transition">
            <Plus className="w-4 h-4" /><span>{t('toolbar.addSupplier')}</span>
          </button>
        </div>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex flex-wrap items-center gap-3">
          <div className="relative flex-1 min-w-[200px] max-w-md">
            <Search className="w-4 h-4 text-slate-400 absolute right-3 top-2.5" />
            <input type="text" placeholder={t('table.searchPlaceholder')} value={search}
              onChange={e => { setSearch(e.target.value); lastSuppliersSearchTerm = e.target.value; setPage(1); }}
              className="w-full pr-9 pl-4 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500" />
          </div>
          <select value={statusFilter} onChange={e => { setStatusFilter(e.target.value as typeof statusFilter); setPage(1); }}
            className="px-3 py-2 border border-slate-200 rounded-lg text-sm bg-white focus:outline-none focus:ring-2 focus:ring-indigo-500">
            <option value="all">{t('table.statusAll')}</option>
            <option value="active">{t('table.statusActive')}</option>
            <option value="inactive">{t('table.statusInactive')}</option>
          </select>
          {canFin && (
            <select value={sortMode} onChange={(e) => { setSortMode(e.target.value as typeof sortMode); setPage(1); }} data-testid="suppliers-sort" className="px-3 py-2 border border-slate-200 rounded-lg text-sm bg-white">
              <option value="name">الترتيب: الاسم</option>
              <option value="balDesc">الرصيد: الأكبر أولاً</option>
              <option value="balAsc">الرصيد: الأصغر أولاً</option>
            </select>
          )}
          {catOptions.length > 0 && (
            <select value={catFilter} onChange={(e) => setCatFilter(e.target.value)} data-testid="suppliers-cat-filter" className="px-3 py-2 border border-slate-200 rounded-lg text-sm bg-white">
              <option value="">كل التصنيفات</option>
              {catOptions.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
            </select>
          )}
          {canEditParty && <button type="button" onClick={() => setCatsOpen(true)} data-testid="suppliers-manage-cats" className="px-3 py-2 border border-slate-200 rounded-lg text-sm bg-white hover:bg-slate-50">إدارة التصنيفات</button>}
          {selected.size > 0 && <span className="text-xs text-slate-600">محدد: {selected.size}</span>}
          <button type="button" onClick={() => void exportSelected()} data-testid="suppliers-export" className="px-3 py-2 border border-slate-200 rounded-lg text-sm bg-white hover:bg-slate-50">تصدير Excel{selected.size > 0 ? ' (المحدد)' : ' (الكل)'}</button>
        </div>
        {canFin && balTotals.length > 0 && (
          <div className="px-4 py-2 border-b border-slate-100 bg-slate-50 flex flex-wrap gap-x-6 gap-y-1 text-xs" data-testid="suppliers-totals">
            {balTotals.map((tt) => (<span key={tt.currency}><b>{tt.currency}</b>: علينا <b className="text-rose-700">{tt.weOwe.toLocaleString(undefined, { minimumFractionDigits: 2 })}</b> · لنا <b className="text-emerald-700">{tt.owedToUs.toLocaleString(undefined, { minimumFractionDigits: 2 })}</b></span>))}
          </div>
        )}

        {error && (
          <div className="m-4 p-3 bg-rose-50 border border-rose-200 rounded-lg text-rose-700 text-sm">{error}</div>
        )}

        <div className="md:hidden divide-y divide-slate-100" data-testid="suppliers-mobile-cards">
          {!loading && displayed.map((s) => (
            <div key={s.id} className="p-3 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <input type="checkbox" checked={selected.has(s.id)} onChange={() => toggleSel(s.id)} aria-label={`تحديد ${s.name}`} className="mt-1" />
                <div className="min-w-0 flex-1"><div className="font-bold text-slate-900 break-words">{s.name}</div><div className="font-mono text-[11px] text-slate-500">{s.code}</div></div>
                <button onClick={() => handleToggle(s.id)} className={`shrink-0 px-2.5 py-1 rounded-full text-xs font-bold ${s.is_active ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-500'}`}>{s.is_active ? t('table.statusActive') : t('table.statusInactive')}</button>
              </div>
              {s.phone && <div className="text-xs text-slate-600" dir="ltr">{s.phone}</div>}
              {canFin && balanceText(s.id).length > 0 && <div className="text-xs font-bold text-slate-800">{balanceText(s.id).join(' | ')}</div>}
              {(meta[s.id]?.categories ?? []).length > 0 && <div className="flex flex-wrap gap-1">{meta[s.id].categories.map((c) => <span key={c.id} className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] text-slate-700">{c.name}</span>)}</div>}
              <div className="flex items-center gap-1.5">
                <PartyLocations kind="suppliers" partyId={s.id} initialCount={meta[s.id]?.locationCount ?? 0} canEdit={canEditParty} onChanged={loadMeta} />
                <WhatsAppButton phone={s.phone} compact />
                {canFin && <Link to={`/suppliers/statement?supplierId=${s.id}`} className="p-1.5 text-indigo-600 bg-indigo-50 rounded-lg" title="كشف الحساب"><FileText className="w-4 h-4" /></Link>}
                {canAccessRoute(me, '/suppliers/log') && <Link to={`/suppliers/log?partyId=${s.id}`} data-testid="supplier-audit-log-btn" className="inline-flex items-center gap-1 px-2 py-1.5 text-xs font-bold text-[#4C3890] bg-purple-50 rounded-lg"><History className="w-3.5 h-3.5" /> سجل العمليات</Link>}
                <button onClick={() => setFileTarget(s)} data-testid="supplier-file-open" className="px-2 py-1.5 text-xs font-bold text-indigo-700 bg-indigo-50 rounded-lg">الملف</button>
                <button onClick={() => openEdit(s)} className="p-1.5 text-slate-500 bg-slate-100 rounded-lg" title={t('table.editActionTitle')}><Pencil className="w-4 h-4" /></button>
              </div>
            </div>
          ))}
        </div>

        <div className="overflow-x-auto hidden md:block">
          <table className="w-full text-right text-sm">
            <thead className="bg-slate-50 text-slate-600 font-medium border-b border-slate-200">
              <tr>
                <th className="px-3 py-3 w-8"><input type="checkbox" checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set(displayed.map((x) => x.id)))} aria-label="تحديد الكل" /></th>
                <th className="px-4 py-3">{t('table.colCode')}</th>
                <th className="px-4 py-3">{t('table.colName')}</th>
                <th className="px-4 py-3">{t('table.colPhone')}</th>
                <th className="px-4 py-3">{t('table.colCountry')}</th>
                <th className="px-4 py-3">التصنيفات</th>
                <th className="px-4 py-3">المواقع</th>
                {canFin && <th className="px-4 py-3">الرصيد</th>}
                <th className="px-4 py-3">{t('table.colStatus')}</th>
                <th className="px-4 py-3">{t('table.colActions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr><td colSpan={10} className="px-4 py-8 text-center text-slate-500">
                  <Loader2 className="w-5 h-5 animate-spin mx-auto" />
                </td></tr>
              ) : displayed.length === 0 ? (
                <tr><td colSpan={10} className="px-4 py-8 text-center text-slate-400">{t('table.noSuppliers')}</td></tr>
                            ) : displayed.map(s => (
                <tr key={s.id} className="hover:bg-slate-50/50">
                  <td className="px-3 py-3"><input type="checkbox" checked={selected.has(s.id)} onChange={() => toggleSel(s.id)} aria-label={`تحديد ${s.name}`} /></td>
                  <td className="px-4 py-3 font-mono text-xs text-slate-500">{s.code}</td>
                  <td className="px-4 py-3 font-semibold text-slate-900">{s.name}</td>
                  <td className="px-4 py-3 text-slate-600" dir="ltr">{s.phone || '—'}</td>
                  <td className="px-4 py-3 text-slate-600">{s.country || '—'}</td>
                  <td className="px-4 py-3"><div className="flex flex-wrap gap-1">{(meta[s.id]?.categories ?? []).length ? meta[s.id].categories.map((c) => <span key={c.id} className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] text-slate-700">{c.name}</span>) : <span className="text-slate-300 text-xs">—</span>}</div></td>
                  <td className="px-4 py-3"><PartyLocations kind="suppliers" partyId={s.id} initialCount={meta[s.id]?.locationCount ?? 0} canEdit={canEditParty} onChanged={loadMeta} /></td>
                  {canFin && <td className="px-4 py-3 text-xs font-semibold text-slate-800">{balanceText(s.id).length ? balanceText(s.id).map((x) => <div key={x}>{x}</div>) : <span className="text-slate-300">—</span>}</td>}
                  <td className="px-4 py-3">
                    <button onClick={() => handleToggle(s.id)}
                      className={`px-2.5 py-1 rounded-full text-xs font-bold transition ${s.is_active ? 'bg-emerald-100 text-emerald-700 hover:bg-emerald-200' : 'bg-slate-100 text-slate-500 hover:bg-slate-200'}`}>
                      {s.is_active ? t('table.statusActive') : t('table.statusInactive')}
                    </button>
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-1">
                      <WhatsAppButton phone={s.phone} compact />
                      {canFin && <Link to={`/suppliers/statement?supplierId=${s.id}`} title="كشف الحساب" className="p-1.5 text-indigo-600 hover:bg-indigo-50 rounded-lg"><FileText className="w-4 h-4" /></Link>}
                      {s.is_processing_party && <Link to={`/suppliers/${s.id}/external`} className="rounded-lg bg-indigo-50 px-2 py-1 text-xs font-bold text-indigo-700 hover:bg-indigo-100">المصنعية</Link>}
                      {s.is_processing_party && unlinked.has(s.id) && <span className="rounded-lg bg-amber-100 px-2 py-1 text-[10px] font-bold text-amber-800" title="لم تُربط به خدمات مصنعية بعد">بلا خدمات</span>}
                      <button onClick={() => setFileTarget(s)} data-testid="supplier-file-open" className="px-2 py-1 text-xs font-bold text-indigo-700 bg-indigo-50 rounded-lg hover:bg-indigo-100">الملف</button>
                      {canAccessRoute(me, '/suppliers/log') && <Link to={`/suppliers/log?partyId=${s.id}`} data-testid="supplier-audit-log-btn" title="سجل العمليات" className="inline-flex items-center gap-1 px-2 py-1 text-xs font-bold text-[#4C3890] bg-purple-50 rounded-lg hover:bg-purple-100"><History className="w-3.5 h-3.5" /> سجل العمليات</Link>}
                      <button onClick={() => openEdit(s)} title={t('table.editActionTitle')} className="p-1.5 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 rounded-lg transition">
                        <Pencil className="w-4 h-4" />
                      </button>
                      <button onClick={() => void handleDeactivate(s)} disabled={!s.is_active} title={t('table.disableSupplierTitle')} className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg transition disabled:opacity-30">
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {totalPages > 1 && (
          <div className="p-4 border-t border-slate-100 flex items-center justify-between text-sm text-slate-600">
            <span>{t('pagination.totalSuppliers', { count: total })}</span>
            <div className="flex gap-1">
              <button onClick={() => setPage(p => Math.max(1, p - 1))} disabled={page === 1}
                className="px-3 py-1.5 rounded-lg border border-slate-200 disabled:opacity-40 hover:bg-slate-50">{t('pagination.prev')}</button>
              <span className="px-3 py-1.5">{page} / {totalPages}</span>
              <button onClick={() => setPage(p => Math.min(totalPages, p + 1))} disabled={page === totalPages}
                className="px-3 py-1.5 rounded-lg border border-slate-200 disabled:opacity-40 hover:bg-slate-50">{t('pagination.next')}</button>
            </div>
          </div>
        )}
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
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('modal.countryLabel')}</label>
                  <input type="text" value={form.country || ''} onChange={e => setForm(f => ({ ...f, country: e.target.value }))} onKeyDown={focusNextFormControl}
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" />
                </div>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">{t('modal.emailLabel')}</label>
                <input type="email" value={form.email || ''} onChange={e => setForm(f => ({ ...f, email: e.target.value }))} onKeyDown={focusNextFormControl}
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm focus:ring-2 focus:ring-indigo-500 focus:outline-none" dir="ltr" />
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
              <div className="border border-emerald-100 bg-emerald-50/40 rounded-xl p-3">
                <label className="flex items-center justify-between gap-3 text-sm font-bold text-slate-700">
                  <span>{t('modal.isProcessingPartyLabel')}</span>
                  <input
                    type="checkbox"
                    checked={Boolean(form.isProcessingParty)}
                    onChange={e => setForm(f => ({ ...f, isProcessingParty: e.target.checked }))}
                    className="w-4 h-4 accent-emerald-600"
                  />
                </label>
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
                <button type="submit" disabled={saving} className="px-4 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 text-sm flex items-center gap-2 disabled:opacity-60">
                  {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Check className="w-4 h-4" />}
                  {editTarget ? t('modal.saveEdit') : t('modal.saveAdd')}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
      <CustomerCategoriesModal kind="supplier" open={catsOpen} onClose={() => setCatsOpen(false)} onChanged={() => { loadMeta(); }} />
      <SupplierFileModal supplier={fileTarget} canSeeFinance={canFin} canEdit={canEditParty} branchName={me?.companyName ?? ''} initialLocationCount={fileTarget ? (meta[fileTarget.id]?.locationCount ?? 0) : 0} onClose={() => setFileTarget(null)} onSaved={loadMeta} />
    </div>
  );
};
