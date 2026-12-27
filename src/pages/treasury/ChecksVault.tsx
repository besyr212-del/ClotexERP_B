import { DateInput } from '../../components/common/DateInput';
import { useLiveRefresh } from '../../lib/liveSync';
import React, { useCallback, useEffect, useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchMe } from '../../lib/api/authApi';
import { canMatrix } from '../../lib/api/checkImagesApi';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Plus, Search, Loader2, AlertTriangle, Banknote, CheckCircle2, Undo2, Printer, ArrowUp, ArrowDown, X, LayoutGrid, Table2 } from 'lucide-react';
import {
  listChecks,
  createCheck,
  updateCheckBeneficiary,
  depositCheck,
  markCheckCleared,
  returnCheck,
  type CheckDto,
  type CheckStatus,
  type CheckSortBy,
} from '../../lib/api/checksApi';
import { listCashboxes, type CashboxDto } from '../../lib/api/cashboxesApi';
import { listCustomers, type ApiCustomer } from '../../lib/api/customersApi';
import { listSuppliers, type ApiSupplier } from '../../lib/api/suppliersApi';
import { ApiRequestError } from '../../lib/api/client';
import { useToast } from '../../components/NonBlockingToast';
import { CheckImage, CheckImageInput } from '../../components/treasury/CheckEntryFields';
import { CheckImagesPanel } from '../../components/treasury/CheckImagesPanel';
import { ChecksPortfolioCards, CheckTimeline } from '../../components/treasury/ChecksPortfolioPanel';
import { ChecksPrintDialog } from '../../components/treasury/ChecksPrintDialog';
import { useDefaultCurrency, savePreferredCurrency } from '../../hooks/useDefaultCurrency';
import { todayYmd, toYmd, daysUntil } from '../../lib/businessDate';
import { CheckActionModal, type CheckActionResult } from '../../components/treasury/CheckActionModal';
import { EndorseModal, ReplaceModal, CheckAccountingSettingsModal } from '../../components/treasury/CheckExtraModals';
import { SmartPartySearch } from '../../components/SmartPartySearch';
import { useScreenState } from '../../lib/navState';

const todayStr = () => todayYmd();

const STATUS_BADGE: Record<CheckStatus, string> = {
  RECEIVED: 'bg-slate-100 text-slate-700',
  DEPOSITED: 'bg-blue-100 text-blue-700',
  CLEARED: 'bg-emerald-100 text-emerald-700',
  RETURNED: 'bg-rose-100 text-rose-700',
  PAID_OUT: 'bg-violet-100 text-violet-700',
  CANCELLED: 'bg-slate-200 text-slate-500',
};

type PartyKind = 'CUSTOMER' | 'SUPPLIER' | 'OTHER';

export const ChecksVault: React.FC = () => {
  const { t, i18n } = useTranslation('checksVault');
  const navigate = useNavigate();
  const { showToast } = useToast();

  const [rows, setRows] = useState<CheckDto[]>([]);
  const radioId = useId();
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [cashboxes, setCashboxes] = useState<CashboxDto[]>([]);
  const [customers, setCustomers] = useState<ApiCustomer[]>([]);
  const [suppliers, setSuppliers] = useState<ApiSupplier[]>([]);

  const [status, setStatus] = useState<CheckStatus | ''>('');
  /** فلتر نوع الشيك: الكل / عادية / افتتاحية. */
  const [kind, setKind] = useState<'' | 'NORMAL' | 'OPENING'>('');
  const [urlParams] = useSearchParams();
  const [search, setSearch] = useState(urlParams.get('search') ?? '');
  const [sortBy, setSortBy] = useState<CheckSortBy>('dueDate');

  const [addOpen, setAddOpen] = useState(false);
  const [viewMode, setViewMode] = useScreenState<'table' | 'gallery'>('viewMode', 'table');
  const [viewing, setViewing] = useState<CheckDto | null>(null);
  const [formImage, setFormImage] = useState<string | null>(null);
  const [makeDefaultCurrency, setMakeDefaultCurrency] = useState(false);
  const { defaultCurrency } = useDefaultCurrency();
  const [saving, setSaving] = useState(false);
  const [depositingId, setDepositingId] = useState<string | null>(null);
  const [depositBankId, setDepositBankId] = useState('');
  const [selectedChecks, setSelectedChecks] = useState<CheckDto[]>([]);
  const [printOpen, setPrintOpen] = useState(false);
  const [editingBen, setEditingBen] = useState<string | null>(null);
  const [savingBen, setSavingBen] = useState(false);
  const [meRole, setMeRole] = useState('');
  const [meUser, setMeUser] = useState<Awaited<ReturnType<typeof fetchMe>> | null>(null);
  useEffect(() => { void fetchMe().then((u) => { setMeRole(u.role); setMeUser(u); }).catch(() => undefined); }, []);
  // CHEQUE_POLICY_V2: صلاحيات مستقلة لكل إجراء (الخادم يفرضها أيضاً)
  const canDeposit = canMatrix(meUser as never, 'treasury.checks', 'deposit');
  const canCollect = canMatrix(meUser as never, 'treasury.checks', 'collect');
  const canRecordReturn = canMatrix(meUser as never, 'treasury.checks', 'recordReturn');
  const canEndorse = canMatrix(meUser as never, 'treasury.checks', 'endorse');
  const canReplace = canMatrix(meUser as never, 'treasury.checks', 'replace');
  const canSettings = canMatrix(meUser as never, 'treasury.checks', 'settings');
  const [extra, setExtra] = useState<{ kind: 'endorse' | 'replace'; check: CheckDto } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const checksBoxId = cashboxes.find((c) => c.account_kind === 'CHECKS')?.id ?? null;
  const canEditBeneficiary = meRole === 'admin' || meRole === 'accountant';
  const saveBeneficiary = async () => {
    if (!viewing || editingBen === null) return;
    setSavingBen(true);
    try {
      const r = await updateCheckBeneficiary(viewing.id, editingBen.trim() || null);
      setViewing({ ...viewing, beneficiary_name: r.beneficiary_name });
      setEditingBen(null);
      void load();
    } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر الحفظ' }); } finally { setSavingBen(false); }
  };

  const [form, setForm] = useState({
    checkNo: '', bankName: '', accountHolderName: '', beneficiaryName: '',
    partyKind: 'CUSTOMER' as PartyKind, partyId: '', partyName: '',
    amount: '', currencyCode: 'USD', receivedDate: todayStr(), dueDate: '',
    checkKind: 'NORMAL' as 'NORMAL' | 'OPENING', openingPreDeducted: '' as '' | 'YES' | 'NO',
  });

  // العملة الافتراضية للفرع (أو المفضّلة للمستخدم) عند فتح النموذج.
  useEffect(() => {
    setForm((f) => (f.amount || f.checkNo ? f : { ...f, currencyCode: defaultCurrency }));
  }, [defaultCurrency]);

  // الإيداع البنكي: حسابات بنكية فقط (بدون الصناديق النقدية).
  const bankCashboxes = useMemo(() => cashboxes.filter((c) => c.account_kind === 'BANK'), [cashboxes]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await listChecks({
        status: status || undefined,
        kind: kind || undefined,
        search: search || undefined,
        sortBy,
        pageSize: 100,
      });
      setRows(res.rows);
      setTotal(res.total);
      // وصول من إشعار الجرس: يُفتح الشيك المعني مباشرة.
      const wanted = urlParams.get('check');
      if (wanted) {
        const hit = res.rows.find((r) => r.id === wanted);
        if (hit) setViewing(hit);
      }
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('loadFailed') });
    } finally {
      setLoading(false);
    }
  }, [status, kind, search, sortBy]);

  useEffect(() => { void load(); }, [load]);
  // تحديث حيّ صامت: يحدّث الصفوف فقط (لا يُعيد فتح الشيك المطلوب من الرابط ولا يمسح التحميل)
  useLiveRefresh(['treasury', 'accounts', 'customers', 'suppliers'], () => { void listChecks({ status: status || undefined, kind: kind || undefined, search: search || undefined, sortBy, pageSize: 100 }).then((res) => { setRows(res.rows); setTotal(res.total); }).catch(() => undefined); });

  useEffect(() => {
    void (async () => {
      try {
        const [c, cust, sup] = await Promise.all([
          listCashboxes({ active: true }),
          listCustomers({ pageSize: 500 }),
          listSuppliers({ pageSize: 500 }),
        ]);
        setCashboxes(c.data);
        setCustomers(cust.data);
        setSuppliers(sup.data);
      } catch {
        // صامت — الشاشة تعمل بلا هذه القوائم المساعدة إن فشل التحميل
      }
    })();
  }, []);

  const isOpen = (c: CheckDto) => c.status === 'RECEIVED' || c.status === 'PAID_OUT';
  const daysLeft = (c: CheckDto) => (isOpen(c) ? daysUntil(c.due_date) : null);
  const isOverdue = (c: CheckDto) => { const d = daysLeft(c); return d !== null && d < 0; };
  const isDueSoon = (c: CheckDto) => { const d = daysLeft(c); return d !== null && d >= 0 && d <= 7; };
  const countdownText = (c: CheckDto) => {
    const d = daysLeft(c);
    if (d === null) return '';
    if (d === 0) return t('countdown.today');
    return d > 0 ? t('countdown.in', { count: d }) : t('countdown.overdue', { count: -d });
  };

  const resetForm = () => setForm({
    checkNo: '', bankName: '', accountHolderName: '', beneficiaryName: '',
    partyKind: 'CUSTOMER', partyId: '', partyName: '',
    amount: '', currencyCode: defaultCurrency, receivedDate: todayStr(), dueDate: '',
    checkKind: 'NORMAL', openingPreDeducted: '',
  });

  const submitAdd = async () => {
    if (!form.checkNo.trim() || !form.bankName.trim() || !form.dueDate || !(Number(form.amount) > 0)) {
      showToast({ type: 'warning', message: t('form.incompleteWarning') });
      return;
    }
    if (form.checkKind === 'OPENING') {
      if (form.partyKind !== 'CUSTOMER' || !form.partyId) { showToast({ type: 'warning', message: 'الشيك الافتتاحي يتطلب اختيار العميل' }); return; }
      if (!form.openingPreDeducted) { showToast({ type: 'warning', message: 'حدّد هل قيمة الشيك مخصومة مسبقاً من رصيد العميل المستورد' }); return; }
    }
    setSaving(true);
    try {
      const partyName = form.partyKind === 'CUSTOMER'
        ? customers.find((c) => c.id === form.partyId)?.name || form.partyName.trim()
        : form.partyKind === 'SUPPLIER'
          ? suppliers.find((s) => s.id === form.partyId)?.name || form.partyName.trim()
          : form.partyName.trim();
      await createCheck({
        checkNo: form.checkNo.trim(),
        bankName: form.bankName.trim(),
        accountHolderName: form.accountHolderName.trim() || null,
        beneficiaryName: form.beneficiaryName.trim() || null,
        partyType: form.partyKind,
        partyId: form.partyKind === 'OTHER' ? null : form.partyId || null,
        partyName: partyName || null,
        amount: Number(form.amount),
        currencyCode: form.currencyCode,
        receivedDate: form.receivedDate,
        dueDate: form.dueDate,
        imageData: formImage,
        checkKind: form.checkKind,
        openingPreDeducted: form.checkKind === 'OPENING' ? form.openingPreDeducted === 'YES' : null,
      });
      if (makeDefaultCurrency) savePreferredCurrency(form.currencyCode);
      showToast({ type: 'success', message: t('form.addSuccess') });
      setAddOpen(false);
      setFormImage(null);
      setMakeDefaultCurrency(false);
      resetForm();
      await load();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('form.addFailed') });
    } finally {
      setSaving(false);
    }
  };

  const confirmDeposit = async (checkId: string) => {
    if (!depositBankId) {
      showToast({ type: 'warning', message: t('deposit.selectBankWarning') });
      return;
    }
    try {
      await depositCheck(checkId, depositBankId);
      showToast({ type: 'success', message: t('deposit.success') });
      setDepositingId(null);
      setDepositBankId('');
      await load();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('deposit.failed') });
    }
  };

  const [actionModal, setActionModal] = useState<{ kind: 'return' | 'clear'; check: CheckDto; afterClear?: boolean } | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const submitAction = async (r: CheckActionResult) => {
    if (!actionModal) return;
    setActionBusy(true);
    try {
      if (r.kind === 'return') {
        await returnCheck(actionModal.check.id, r.note, r.fee);
        showToast({ type: 'success', message: t('return.success') });
      } else {
        await markCheckCleared(actionModal.check.id, { collectDate: r.collectDate, note: r.note, collectionFee: r.collectionFee });
        showToast({ type: 'success', message: t('clear.success') });
      }
      setActionModal(null);
      await load();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('return.failed') });
    } finally {
      setActionBusy(false);
    }
  };

  const clear = async (checkId: string) => {
    const chk = rows.find((x) => x.id === checkId);
    if (chk) { setActionModal({ kind: 'clear', check: chk }); return; }
    try {
      await markCheckCleared(checkId);
      showToast({ type: 'success', message: t('clear.success') });
      await load();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('clear.failed') });
    }
  };

  const doReturn = async (checkId: string, afterClear = false) => {
    const chk = rows.find((x) => x.id === checkId);
    if (chk) { setActionModal({ kind: 'return', check: chk, afterClear }); return; }
    if (!window.confirm(afterClear ? t('returnAfterClear.confirmPrompt') : t('return.confirmPrompt'))) return;
    try {
      await returnCheck(checkId);
      showToast({ type: 'success', message: t('return.success') });
      await load();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : t('return.failed') });
    }
  };

  const isSelected = (id: string) => selectedChecks.some((c) => c.id === id);
  const toggleSelect = (check: CheckDto) => {
    setSelectedChecks((prev) => (prev.some((c) => c.id === check.id) ? prev.filter((c) => c.id !== check.id) : [...prev, check]));
  };
  const removeSelected = (id: string) => setSelectedChecks((prev) => prev.filter((c) => c.id !== id));
  const moveSelected = (id: string, dir: -1 | 1) => {
    setSelectedChecks((prev) => {
      const idx = prev.findIndex((c) => c.id === id);
      const target = idx + dir;
      if (idx < 0 || target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      [next[idx], next[target]] = [next[target], next[idx]];
      return next;
    });
  };
  const printSelected = () => {
    if (selectedChecks.length === 0) return;
    setPrintOpen(true);
  };

  return (
    <div className="max-w-7xl mx-auto space-y-6" dir="rtl">
      <div className="flex justify-between items-end flex-wrap gap-2">
        <div>
          <h2 className="text-2xl font-bold text-slate-900">{t('pageTitle')}</h2>
          <p className="text-slate-500 mt-1">{t('pageSubtitle')}</p>
        </div>
        <div className="inline-flex overflow-hidden rounded-lg border border-slate-200 bg-white text-sm">
          <button type="button" onClick={() => setViewMode('table')} className={`inline-flex items-center gap-1.5 px-3 py-2 ${viewMode === 'table' ? 'bg-slate-900 text-white' : 'text-slate-600'}`}>
            <Table2 className="w-4 h-4" />{t('view.table')}
          </button>
          <button type="button" onClick={() => setViewMode('gallery')} className={`inline-flex items-center gap-1.5 px-3 py-2 ${viewMode === 'gallery' ? 'bg-slate-900 text-white' : 'text-slate-600'}`}>
            <LayoutGrid className="w-4 h-4" />{t('view.gallery')}
          </button>
        </div>
        {canSettings && (
          <button type="button" onClick={() => setSettingsOpen(true)} className="border border-slate-300 bg-white text-slate-700 px-3 py-2 rounded-lg text-sm" data-testid="check-settings-btn">إعدادات حسابات الشيكات</button>
        )}
        <button
          type="button"
          onClick={() => navigate('/bonds/collection?method=check')}
          className="bg-indigo-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-700"
        >
          <Plus className="w-4 h-4" />
          {t('receiveButton')}
        </button>
        <button
          type="button"
          onClick={() => setAddOpen(true)}
          className="border border-slate-300 bg-white text-slate-700 px-3 py-2 rounded-lg text-sm hover:bg-slate-50"
        >
          {t('addWithoutVoucher')}
        </button>
      </div>

      <ChecksPortfolioCards refreshKey={rows} />

      <div className="bg-white rounded-xl border border-slate-200 p-4 flex flex-wrap gap-3 items-end">
        <div className="flex-1 min-w-[180px] space-y-1">
          <label className="text-xs font-bold text-slate-600">{t('filters.status')}</label>
          <select value={status} onChange={(e) => setStatus(e.target.value as CheckStatus | '')} className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm">
            <option value="">{t('filters.statusAll')}</option>
            <option value="RECEIVED">{t('status.RECEIVED')}</option>
            <option value="DEPOSITED">{t('status.DEPOSITED')}</option>
            <option value="CLEARED">{t('status.CLEARED')}</option>
            <option value="RETURNED">{t('status.RETURNED')}</option>
            <option value="PAID_OUT">{t('status.PAID_OUT')}</option>
          </select>
        </div>
        <div className="flex-1 min-w-[160px] space-y-1">
          <label className="text-xs font-bold text-slate-600">نوع الشيك</label>
          <select data-testid="checks-kind-filter" value={kind} onChange={(e) => setKind(e.target.value as '' | 'NORMAL' | 'OPENING')} className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm">
            <option value="">الكل</option>
            <option value="NORMAL">شيكات عادية</option>
            <option value="OPENING">شيكات افتتاحية</option>
          </select>
        </div>
        <div className="flex-1 min-w-[180px] space-y-1">
          <label className="text-xs font-bold text-slate-600">{t('filters.sortBy')}</label>
          <select value={sortBy} onChange={(e) => setSortBy(e.target.value as CheckSortBy)} className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm">
            <option value="dueDate">{t('sort.dueDate')}</option>
            <option value="amountDesc">{t('sort.amountDesc')}</option>
            <option value="amountAsc">{t('sort.amountAsc')}</option>
            <option value="receivedDesc">{t('sort.receivedDesc')}</option>
            <option value="receivedAsc">{t('sort.receivedAsc')}</option>
          </select>
        </div>
        <div className="flex-1 min-w-[220px] space-y-1">
          <label className="text-xs font-bold text-slate-600">{t('filters.search')}</label>
          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute right-3 top-2.5" />
            <input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('filters.searchPlaceholder')}
              className="w-full rounded-lg border border-slate-200 pr-9 pl-3 py-2 text-sm"
            />
          </div>
        </div>
      </div>

      {selectedChecks.length > 0 && (
        <div className="bg-indigo-50 border border-indigo-100 rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between">
            <h4 className="font-bold text-indigo-900">{t('print.selectedTitle', { count: selectedChecks.length })}</h4>
            <div className="flex items-center gap-2">
              <button type="button" onClick={() => setSelectedChecks([])} className="text-xs text-slate-500 hover:text-slate-700">
                {t('print.clearSelection')}
              </button>
              <button
                type="button"
                onClick={printSelected}
                className="bg-indigo-600 text-white px-3 py-1.5 rounded-lg flex items-center gap-1.5 text-sm hover:bg-indigo-700"
              >
                <Printer className="w-4 h-4" /> {t('print.button')}
              </button>
            </div>
          </div>
          <div className="space-y-1.5">
            {selectedChecks.map((c, idx) => (
              <div key={c.id} className="flex items-center gap-2 bg-white rounded-lg border border-indigo-100 px-3 py-1.5 text-sm">
                <span className="font-mono text-slate-400 w-5">{idx + 1}</span>
                <span className="font-mono font-bold text-slate-700 flex-1">{c.check_no} · {c.bank_name} · {Number(c.amount).toLocaleString()} {c.currency_code}</span>
                <button type="button" disabled={idx === 0} onClick={() => moveSelected(c.id, -1)} className="p-1 text-slate-400 hover:text-slate-700 disabled:opacity-30">
                  <ArrowUp className="w-3.5 h-3.5" />
                </button>
                <button type="button" disabled={idx === selectedChecks.length - 1} onClick={() => moveSelected(c.id, 1)} className="p-1 text-slate-400 hover:text-slate-700 disabled:opacity-30">
                  <ArrowDown className="w-3.5 h-3.5" />
                </button>
                <button type="button" onClick={() => removeSelected(c.id)} className="p-1 text-rose-400 hover:text-rose-600">
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {viewMode === 'gallery' && (
        <div className="space-y-3">
          {loading && <div className="p-6 text-center text-slate-500"><Loader2 className="w-5 h-5 animate-spin inline ml-2" />{t('loading')}</div>}
          {!loading && rows.length === 0 && <div className="p-6 text-center text-slate-500">{t('emptyState')}</div>}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            {rows.map((c) => (
              <div key={c.id} className="overflow-hidden rounded-xl border border-slate-200 bg-white shadow-sm">
                <button type="button" onClick={() => setViewing(c)} className="block w-full">
                  {c.has_image ? (
                    <CheckImage checkId={c.id} className="h-36 w-full object-cover" />
                  ) : (
                    <div className="flex h-36 w-full items-center justify-center bg-slate-50 text-xs text-slate-400">{t('gallery.noImage')}</div>
                  )}
                </button>
                <div className="space-y-1 p-3 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono font-bold text-slate-800" dir="ltr">{c.check_no}</span>{c.check_kind === 'OPENING' && <span className="ms-2 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800">افتتاحي</span>}
                    <span className={`rounded px-2 py-0.5 text-[11px] font-bold ${STATUS_BADGE[c.status]}`}>{t(`status.${c.status}`)}</span>
                  </div>
                  <div className="text-slate-600">{c.bank_name}{c.party_name ? ` · ${c.party_name}` : ''}</div>
                  {c.voucher_id && <Link to={`/bonds/records/${c.voucher_id}`} className="block text-xs font-bold text-indigo-700 hover:underline">{t('col.voucher')}: {c.voucher_no}</Link>}
                  <div className="font-mono font-bold text-slate-900">{Number(c.amount).toLocaleString(undefined, { minimumFractionDigits: 2 })} {c.currency_code}</div>
                  <div className="flex items-center justify-between text-xs">
                    <span className={isOverdue(c) ? 'font-bold text-rose-700' : isDueSoon(c) ? 'font-bold text-amber-700' : 'text-slate-500'}>{t('gallery.due')}: {toYmd(c.due_date)}{daysLeft(c) !== null ? ` · ${countdownText(c)}` : ''}</span>
                    <label className="inline-flex items-center gap-1 text-slate-500"><input type="checkbox" checked={isSelected(c.id)} onChange={() => toggleSelect(c)} />{t('print.button')}</label>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {viewing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => setViewing(null)}>
          <div className="max-h-[92vh] w-full max-w-2xl overflow-auto rounded-xl bg-white p-4 space-y-3" onClick={(e) => e.stopPropagation()}>
            <CheckImagesPanel checkId={viewing.id} onChanged={() => void load()} />
            <div className="grid grid-cols-2 gap-2 text-sm">
              <div><span className="text-slate-500">{t('col.checkNo')}: </span><b className="font-mono" dir="ltr">{viewing.check_no}</b>{viewing.check_kind === 'OPENING' && <span className="ms-2 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800">افتتاحي — {viewing.opening_pre_deducted ? 'مخصوم مسبقاً من رصيد العميل' : 'غير مخصوم من رصيد العميل'}</span>}</div>
              <div><span className="text-slate-500">{t('col.bank')}: </span><b>{viewing.bank_name}</b></div>
              <div><span className="text-slate-500">{t('col.party')}: </span><b>{viewing.party_name || viewing.account_holder_name || '—'}</b></div>
              <div className="col-span-2"><span className="text-slate-500">{t('form.beneficiaryName')}: </span>{editingBen === null ? (<><b>{viewing.beneficiary_name || '—'}</b>{canEditBeneficiary && <button type="button" className="ms-2 text-xs font-bold text-indigo-700 hover:underline" onClick={() => setEditingBen(viewing.beneficiary_name ?? '')}>{t('form.editBeneficiary')}</button>}</>) : (<span className="inline-flex items-center gap-2"><input value={editingBen} maxLength={120} onChange={(e) => setEditingBen(e.target.value)} className="rounded-lg border px-2 py-1 text-sm" aria-label={t('form.beneficiaryName')} /><button type="button" disabled={savingBen} className="rounded-lg bg-indigo-700 px-3 py-1 text-xs font-bold text-white disabled:opacity-40" onClick={() => void saveBeneficiary()}>{t('form.saveBeneficiary')}</button><button type="button" className="rounded-lg border px-3 py-1 text-xs" onClick={() => setEditingBen(null)}>{t('gallery.close')}</button></span>)}</div>
              <div><span className="text-slate-500">{t('col.amount')}: </span><b className="font-mono">{Number(viewing.amount).toLocaleString(undefined, { minimumFractionDigits: 2 })} {viewing.currency_code}</b></div>
              <div><span className="text-slate-500">{t('gallery.received')}: </span><b>{toYmd(viewing.received_date)}</b></div>
              <div><span className="text-slate-500">{t('gallery.due')}: </span><b>{toYmd(viewing.due_date)}{daysLeft(viewing) !== null ? ` · ${countdownText(viewing)}` : ''}</b></div>
              {viewing.voucher_id && <div className="col-span-2"><span className="text-slate-500">{t('col.voucher')}: </span><Link to={`/bonds/records/${viewing.voucher_id}`} className="font-bold text-indigo-700 hover:underline">{viewing.voucher_no}</Link></div>}
              {viewing.endorsed_to_name && <div className="col-span-2"><span className="text-slate-500">تظهير: </span><b>{viewing.endorsed_to_name}</b>{viewing.endorsed_voucher_no ? ` — سند دفع ${viewing.endorsed_voucher_no}` : ''}{viewing.endorsed_date ? ` — ${toYmd(viewing.endorsed_date)}` : ''}</div>}
            </div>
            <CheckTimeline checkId={viewing.id} />
            <div className="flex justify-end"><button type="button" onClick={() => setViewing(null)} className="rounded-lg border px-4 py-2 text-sm">{t('gallery.close')}</button></div>
          </div>
        </div>
      )}

      <div className={`bg-white rounded-xl border border-slate-200 overflow-hidden ${viewMode === 'gallery' ? 'hidden' : ''}`}>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-slate-600">
              <tr>
                <th className="p-3 w-8"></th>
                <th className="p-3 text-right font-bold">{t('col.checkNo')}</th>
                <th className="p-3 text-right font-bold">{t('col.bank')}</th>
                <th className="p-3 text-right font-bold">{t('col.party')}</th>
                <th className="p-3 text-right font-bold">{t('form.beneficiaryName')}</th>
                <th className="p-3 text-right font-bold">{t('col.amount')}</th>
                <th className="p-3 text-right font-bold">{t('col.receivedDate')}</th>
                <th className="p-3 text-right font-bold">{t('col.dueDate')}</th>
                <th className="p-3 text-right font-bold">{t('col.status')}</th>
                <th className="p-3 text-right font-bold">{t('col.voucher')}</th>
                <th className="p-3 text-right font-bold">{t('col.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {loading && (
                <tr><td colSpan={10} className="p-6 text-center text-slate-500"><Loader2 className="w-5 h-5 animate-spin inline ml-2" />{t('loading')}</td></tr>
              )}
              {!loading && rows.length === 0 && (
                <tr><td colSpan={10} className="p-6 text-center text-slate-500">{t('emptyState')}</td></tr>
              )}
              {rows.map((c) => (
                <tr key={c.id} className="border-t border-slate-100 hover:bg-slate-50">
                  <td className="p-3">
                    <input type="checkbox" checked={isSelected(c.id)} onChange={() => toggleSelect(c)} />
                  </td>
                  <td className="p-3 font-mono font-bold text-slate-700">{c.check_no}{c.check_kind === 'OPENING' && <span className="ms-2 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-800">افتتاحي</span>}</td>
                  <td className="p-3 text-slate-700">{c.bank_name}</td>
                  <td className="p-3 text-slate-700">{c.party_name || c.account_holder_name || '—'}</td>
                  <td className="p-3 text-slate-700">{c.beneficiary_name || '—'}</td>
                  <td className="p-3 font-mono text-slate-800">{Number(c.amount).toLocaleString(undefined, { minimumFractionDigits: 2 })} {c.currency_code}</td>
                  <td className="p-3 text-slate-600 text-xs">{toYmd(c.received_date)}</td>
                  <td className="p-3 text-xs">
                    <span className={isOverdue(c) ? 'text-rose-700 font-bold' : isDueSoon(c) ? 'text-amber-700 font-bold' : 'text-slate-600'}>
                      {toYmd(c.due_date)}
                      {isOverdue(c) && <AlertTriangle className="w-3.5 h-3.5 inline mr-1" />}
                    </span>
                    {daysLeft(c) !== null && (
                      <div className={`mt-0.5 text-[11px] font-bold ${isOverdue(c) ? 'text-rose-700' : isDueSoon(c) ? 'text-amber-700' : 'text-slate-500'}`}>{countdownText(c)}</div>
                    )}
                  </td>
                  <td className="p-3">
                    <span className={`inline-block rounded px-2 py-0.5 text-xs font-bold ${STATUS_BADGE[c.status]}`}>
                      {t(`status.${c.status}`)}
                      {isOverdue(c) && <span className="mr-1">· {t('status.overdueTag')}</span>}
                      {isDueSoon(c) && !isOverdue(c) && <span className="mr-1">· {t('status.dueSoonTag')}</span>}
                    </span>
                  </td>
                  <td className="p-3 text-xs">
                    {c.voucher_id ? (
                      <Link to={`/bonds/records/${c.voucher_id}`} className="font-mono font-bold text-indigo-700 hover:underline" dir="ltr">{c.voucher_no}</Link>
                    ) : (
                      <span className="text-slate-400">{t('noVoucher')}</span>
                    )}
                  </td>
                  <td className="p-3">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <button type="button" onClick={() => setViewing(c)} className="text-xs bg-slate-50 text-slate-700 px-2 py-1 rounded border border-slate-200" data-testid="check-details-btn">التفاصيل والسجل</button>
                      {c.status === 'RECEIVED' && canEndorse && c.party_type === 'CUSTOMER' && (
                        <button type="button" onClick={() => setExtra({ kind: 'endorse', check: c })} className="text-xs bg-violet-50 text-violet-700 px-2 py-1 rounded border border-violet-100" data-testid="endorse-btn">تظهير لمورد</button>
                      )}
                      {c.status === 'RETURNED' && canReplace && (
                        <button type="button" onClick={() => setExtra({ kind: 'replace', check: c })} className="text-xs bg-slate-100 text-slate-700 px-2 py-1 rounded border border-slate-200" data-testid="replace-btn">معالجة المرتجع</button>
                      )}
                      {c.status === 'RECEIVED' && canDeposit && (
                        depositingId === c.id ? (
                          <div className="flex items-center gap-1">
                            <select
                              value={depositBankId}
                              onChange={(e) => setDepositBankId(e.target.value)}
                              className="text-xs rounded border border-slate-200 px-1.5 py-1"
                            >
                              <option value="">{t('deposit.chooseBank')}</option>
                              {bankCashboxes.filter((b) => b.currency_code === c.currency_code).map((b) => (
                                <option key={b.id} value={b.id}>{b.name} ({b.account_kind === 'CASH' ? 'صندوق نقدي' : 'بنك'})</option>
                              ))}
                            </select>
                            <button type="button" onClick={() => void confirmDeposit(c.id)} className="text-xs bg-blue-50 text-blue-700 px-2 py-1 rounded border border-blue-100">
                              {t('deposit.confirmButton')}
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => { setDepositingId(c.id); setDepositBankId(bankCashboxes.find((b) => b.currency_code === c.currency_code)?.id || ''); }}
                            className="text-xs bg-blue-50 text-blue-700 px-2 py-1 rounded border border-blue-100 flex items-center gap-1"
                          >
                            <Banknote className="w-3.5 h-3.5" /> {t('deposit.button')}
                          </button>
                        )
                      )}
                      {c.status === 'DEPOSITED' && canCollect && (
                        <button type="button" onClick={() => void clear(c.id)} className="text-xs bg-emerald-50 text-emerald-700 px-2 py-1 rounded border border-emerald-100 flex items-center gap-1">
                          <CheckCircle2 className="w-3.5 h-3.5" /> {t('clear.button')}
                        </button>
                      )}
                      {c.status === 'PAID_OUT' && canCollect && (
                        <button type="button" onClick={() => void clear(c.id)} className="text-xs bg-emerald-50 text-emerald-700 px-2 py-1 rounded border border-emerald-100 flex items-center gap-1">
                          <CheckCircle2 className="w-3.5 h-3.5" /> {t('closePaid.button')}
                        </button>
                      )}
                      {c.status === 'CLEARED' && canRecordReturn && c.party_type === 'CUSTOMER' && c.check_kind !== 'OPENING' && (
                        <button type="button" onClick={() => void doReturn(c.id, true)} className="text-xs bg-rose-50 text-rose-700 px-2 py-1 rounded border border-rose-100 flex items-center gap-1" data-testid="return-after-clear">
                          <Undo2 className="w-3.5 h-3.5" /> {t('returnAfterClear.button')}
                        </button>
                      )}
                      {(c.status === 'RECEIVED' || c.status === 'DEPOSITED' || c.status === 'PAID_OUT') && canRecordReturn && (
                        <button type="button" onClick={() => void doReturn(c.id)} className="text-xs bg-rose-50 text-rose-700 px-2 py-1 rounded border border-rose-100 flex items-center gap-1">
                          <Undo2 className="w-3.5 h-3.5" /> {c.status === 'PAID_OUT' ? t('closeReturn.button') : t('return.button')}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="px-4 py-3 border-t border-slate-200 text-sm text-slate-600">
          {t('totalCount', { count: total })}
        </div>
      </div>

      {addOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-xl shadow-xl max-w-lg w-full p-6 space-y-3 border border-slate-200 max-h-[90vh] overflow-y-auto">
            <h3 className="text-lg font-bold">{t('form.title')}</h3>
            <div className="space-y-2 rounded-lg border border-amber-200 bg-amber-50/60 p-3">
              <label className="text-sm font-bold text-slate-700">نوع الشيك
                <select data-testid="check-kind-select" value={form.checkKind} onChange={(e) => setForm((f) => ({ ...f, checkKind: e.target.value as 'NORMAL' | 'OPENING', openingPreDeducted: '', partyKind: e.target.value === 'OPENING' ? 'CUSTOMER' : f.partyKind }))} className="mt-1 w-full rounded-lg border bg-white px-3 py-2">
                  <option value="NORMAL">شيك عادي</option>
                  <option value="OPENING">شيك افتتاحي (مستلم بالنظام السابق)</option>
                </select>
              </label>
              {form.checkKind === 'OPENING' && (
                <fieldset className="space-y-1 text-sm" data-testid="opening-prededucted">
                  <legend className="font-bold text-slate-700">المعالجة المحاسبية (إلزامي) *</legend>
                  <label className="flex items-start gap-2"><input type="radio" name={`${radioId}-opd`} checked={form.openingPreDeducted === 'YES'} onChange={() => setForm((f) => ({ ...f, openingPreDeducted: 'YES' }))} /> قيمة الشيك مخصومة مسبقاً من رصيد العميل المستورد</label>
                  <label className="flex items-start gap-2"><input type="radio" name={`${radioId}-opd`} checked={form.openingPreDeducted === 'NO'} onChange={() => setForm((f) => ({ ...f, openingPreDeducted: 'NO' }))} /> قيمة الشيك غير مخصومة من رصيد العميل المستورد</label>
                  <p className="text-xs text-slate-600">تسجيل الشيك الافتتاحي لا يؤثر بحد ذاته على رصيد العميل أو الصندوق أو البنك؛ الأثر عند التحصيل أو الارتجاع فقط.</p>
                </fieldset>
              )}
            </div>
            <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 space-y-1">
              <p>{t('form.noVoucherWarning')}</p>
              <button type="button" onClick={() => navigate('/bonds/collection?method=check')} className="font-bold text-indigo-700 underline">
                {t('receiveButton')}
              </button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-sm text-slate-700">{t('form.checkNo')}</label>
                <input value={form.checkNo} onChange={(e) => setForm((f) => ({ ...f, checkNo: e.target.value }))} className="w-full border rounded-lg px-3 py-2" />
              </div>
              <div className="space-y-1">
                <label className="text-sm text-slate-700">{t('form.bankName')}</label>
                <input value={form.bankName} onChange={(e) => setForm((f) => ({ ...f, bankName: e.target.value }))} className="w-full border rounded-lg px-3 py-2" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-sm text-slate-700">{t('form.accountHolderName')}</label>
                <input value={form.accountHolderName} onChange={(e) => setForm((f) => ({ ...f, accountHolderName: e.target.value }))} className="w-full border rounded-lg px-3 py-2" />
              </div>
              <div className="space-y-1">
                <label className="text-sm text-slate-700">{t('form.beneficiaryName')}</label>
                <input value={form.beneficiaryName} maxLength={120} onChange={(e) => setForm((f) => ({ ...f, beneficiaryName: e.target.value }))} className="w-full border rounded-lg px-3 py-2" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-sm text-slate-700">{t('form.partyKind')}</label>
                <select
                  value={form.partyKind}
                  onChange={(e) => setForm((f) => ({ ...f, partyKind: e.target.value as PartyKind, partyId: '', partyName: '' }))}
                  className="w-full border rounded-lg px-3 py-2 bg-white"
                >
                  <option value="CUSTOMER">{t('form.partyKindCustomer')}</option>
                  <option value="SUPPLIER">{t('form.partyKindSupplier')}</option>
                  <option value="OTHER">{t('form.partyKindOther')}</option>
                </select>
              </div>
              <div className="space-y-1">
                <label className="text-sm text-slate-700">{t('form.party')}</label>
                {form.partyKind === 'OTHER' ? (
                  <input value={form.partyName} onChange={(e) => setForm((f) => ({ ...f, partyName: e.target.value }))} className="w-full border rounded-lg px-3 py-2" />
                ) : (
                  <SmartPartySearch options={(form.partyKind === 'CUSTOMER' ? customers : suppliers) as Array<{ id: string; name: string; code?: string | null; phone?: string | null }>} selectedId={form.partyId} onSelect={(id: string) => setForm((f) => ({ ...f, partyId: id }))} placeholder={t('form.noSelection')} />
                )}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-sm text-slate-700">{t('form.amount')}</label>
                <input type="number" value={form.amount} onChange={(e) => setForm((f) => ({ ...f, amount: e.target.value }))} className="w-full border rounded-lg px-3 py-2" />
              </div>
              <div className="space-y-1">
                <label className="text-sm text-slate-700">{t('form.currency')}</label>
                <select value={form.currencyCode} onChange={(e) => setForm((f) => ({ ...f, currencyCode: e.target.value }))} className="w-full border rounded-lg px-3 py-2 bg-white">
                  {['USD', 'EGP', 'TRY', 'SYP'].map((c) => <option key={c} value={c}>{t(`currency.${c}`)}</option>)}
                </select>
                <label className="mt-1 flex items-center gap-1.5 text-[11px] text-slate-500">
                  <input type="checkbox" checked={makeDefaultCurrency} onChange={(e) => setMakeDefaultCurrency(e.target.checked)} />
                  {t('form.defaultCurrency')}
                </label>
              </div>
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <label className="text-sm text-slate-700">{t('form.receivedDate')}</label>
                <DateInput value={form.receivedDate} onChange={(e) => setForm((f) => ({ ...f, receivedDate: e.target.value }))} className="w-full min-w-0 max-w-full border rounded-lg px-3 py-2" />
              </div>
              <div className="space-y-1">
                <label className="text-sm text-slate-700">{t('form.dueDate')}</label>
                <DateInput value={form.dueDate} onChange={(e) => setForm((f) => ({ ...f, dueDate: e.target.value }))} className="w-full min-w-0 max-w-full border rounded-lg px-3 py-2" />
              </div>
            </div>
            <CheckImageInput value={formImage} onChange={setFormImage} />
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => { setAddOpen(false); setFormImage(null); resetForm(); }} className="px-4 py-2 border rounded-lg">{t('cancel')}</button>
              <button type="button" disabled={saving} onClick={() => void submitAdd()} className="px-4 py-2 bg-indigo-600 text-white rounded-lg disabled:opacity-50">
                {saving ? t('saving') : t('save')}
              </button>
            </div>
          </div>
        </div>
      )}

      {printOpen && (
        <ChecksPrintDialog
          checks={selectedChecks}
          onRemove={removeSelected}
          onClose={() => setPrintOpen(false)}
        />
      )}
      {extra?.kind === 'endorse' && (
        <EndorseModal check={extra.check} suppliers={suppliers} checksBoxId={checksBoxId} onClose={() => setExtra(null)} onError={(m) => showToast({ type: 'error', message: m })} onDone={() => { setExtra(null); showToast({ type: 'success', message: 'تم تظهير الشيك' }); void load(); }} />
      )}
      {extra?.kind === 'replace' && (
        <ReplaceModal check={extra.check} onClose={() => setExtra(null)} onError={(m) => showToast({ type: 'error', message: m })} onDone={() => { setExtra(null); showToast({ type: 'success', message: 'سُجّلت المعالجة' }); void load(); }} />
      )}
      {settingsOpen && (
        <CheckAccountingSettingsModal onClose={() => setSettingsOpen(false)} onError={(m) => showToast({ type: 'error', message: m })} onDone={() => { setSettingsOpen(false); showToast({ type: 'success', message: 'حُفظت الإعدادات' }); }} />
      )}
      {actionModal && (
        <CheckActionModal kind={actionModal.kind} check={actionModal.check} cashboxes={cashboxes} busy={actionBusy} onCancel={() => setActionModal(null)} onSubmit={(r) => void submitAction(r)} />
      )}
    </div>
  );
};

export default ChecksVault;
