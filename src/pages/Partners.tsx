import { SmartPartySearch } from '../components/SmartPartySearch';
import { GlAccountPicker } from '../components/accounts/GlAccountPicker';
import { useLiveRefresh } from '../lib/liveSync';
import { exportRowsToXlsx } from '../lib/accountsExport';
import { ExportExcelButton } from '../components/common/ExportExcelButton';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Handshake, Plus, Search, Printer, FileDown, Check, Ban, Wallet } from 'lucide-react';
import { useToast } from '../components/NonBlockingToast';
import { DateInput } from '../components/common/DateInput';
import { UnknownOutcomeBanner } from '../components/common/UnknownOutcomeBanner';
import { useIdempotentAttempt } from '../hooks/useIdempotentAttempt';
import i18n from '../i18n/config';
import { ApiRequestError } from '../lib/api/client';
import { listCashboxes, type CashboxDto } from '../lib/api/cashboxesApi';
import { confirmVoucherForAttempt, createVoucher } from '../lib/api/vouchersApi';
import {
  approvePartnerTxn, cancelPartnerTxn, createPartnerAccount, createPartnerTxn, getPartnerStatement, getPartnersSummary,
  listPartnerAccounts, listPartnerTxns, updatePartnerAccount,
  type PartnerAccount, type PartnerKind, type PartnerStatement, type PartnerSummary, type PartnerTxn, type PartnerTxnType,
} from '../lib/api/partnerAccountsApi';
import { exportPrintHtmlToPdf, openDocumentPrintWindow } from '../lib/printing/documentPrint';
import { renderPartnerStatementA4Html } from '../lib/printing/renderPartnerStatementA4';
import { useScreenState } from '../lib/navState';
import { todayYmd } from '../lib/businessDate';

const KIND_AR: Record<PartnerKind, string> = { PARTNER: 'شريك', MANAGEMENT: 'إدارة', FINANCER: 'ممول / مقرض' };
const CLASS_AR: Record<string, string> = { EQUITY_CURRENT: 'جاري حقوق ملكية', MANAGEMENT_CURRENT: 'جاري الإدارة', LOAN: 'تمويل / قرض' };
const TXN_AR: Record<PartnerTxnType, string> = {
  OPENING: 'رصيد افتتاحي', COMPANY_EXPENSE_BY_PARTNER: 'مصروف شركة دفعه الشريك من ماله', TRANSFER: 'تحويل بين حسابين (بدون خزينة)',
  PROFIT_ALLOCATION: 'تخصيص أرباح (بقرار معتمد)', ADJUSTMENT: 'تسوية / تعديل',
};
const STATUS_AR = { DRAFT: 'مسودة', POSTED: 'معتمدة', CANCELLED: 'ملغاة' } as const;
const CURRENCIES = ['USD', 'SYP', 'TRY', 'EGP'];
// عمليات نقدية تمر عبر السندات والخزائن الحالية
const CASH_OPS = [
  { key: 'DEPOSIT', label: 'إيداع / تمويل من الشريك (سند قبض)', type: 'RECEIPT' as const },
  { key: 'WITHDRAW', label: 'سحب شخصي / مصروف شخصي تدفعه الشركة / تسديد مستحقات (سند دفع)', type: 'PAYMENT' as const },
  { key: 'COLLECT', label: 'تحصيل مبلغ مستحق على الحساب (سند قبض)', type: 'RECEIPT' as const },
];
const today = () => todayYmd();
const fmt = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dmy = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)}`;
const errMsg = (e: unknown) => (e instanceof ApiRequestError || e instanceof Error ? e.message : 'تعذّر تنفيذ العملية');
const inputCls = 'w-full p-2.5 bg-slate-50 border border-slate-200 rounded-lg';

function Balances({ b }: { b: Record<string, number> }) {
  const e = Object.entries(b).filter(([, v]) => Math.abs(v) >= 0.005);
  if (!e.length) return <span className="text-slate-400">0.00</span>;
  return (
    <div className="space-y-0.5">
      {e.map(([c, v]) => (
        <div key={c} className={`font-mono text-sm ${v > 0 ? 'text-emerald-700' : 'text-rose-700'}`} dir="ltr">
          {fmt(Math.abs(v))} {c} <span className="text-xs">{v > 0 ? '(له)' : '(عليه)'}</span>
        </div>
      ))}
    </div>
  );
}

type Tab = 'accounts' | 'ops' | 'statement';

export const Partners = () => {
  const { showToast } = useToast();
  const [tab, setTab] = useScreenState<Tab>('tab', 'accounts');
  const [accounts, setAccounts] = useState<PartnerAccount[]>([]);
  const [summary, setSummary] = useState<PartnerSummary | null>(null);
  const [kindFilter, setKindFilter] = useState('');
  const [search, setSearch] = useState('');
  const [showInactive, setShowInactive] = useState(false);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [a, s] = await Promise.all([
        listPartnerAccounts({ kind: kindFilter || undefined, search: search.trim() || undefined, active: showInactive ? 'all' : 'true' }),
        getPartnersSummary(kindFilter || undefined),
      ]);
      setAccounts(a.data);
      setSummary(s.data);
    } catch (e) {
      showToast({ type: 'error', message: errMsg(e) });
    } finally {
      setLoading(false);
    }
  }, [kindFilter, search, showInactive, showToast]);
  useLiveRefresh(['accounts', 'treasury'], () => void load());
  useEffect(() => { void load(); }, [load]);

  // ───── إنشاء حساب ─────
  const [showNew, setShowNew] = useState(false);
  const [nf, setNf] = useState({ name: '', kind: 'PARTNER' as PartnerKind, loan: false, phone: '', pct: '', notes: '' });
  const [open, setOpen] = useState({ amount: '', currency: 'USD', direction: 'CREDIT' as 'CREDIT' | 'DEBIT', date: today() });
  const [saving, setSaving] = useState(false);
  const openingTxnRequestIdRef = useRef<string | null>(null);

  const saveAccount = async () => {
    if (saving) return;
    setSaving(true);
    try {
      const r = await createPartnerAccount({
        name: nf.name, kind: nf.kind, classification: nf.kind === 'PARTNER' ? (nf.loan ? 'LOAN' : 'EQUITY_CURRENT') : undefined,
        phone: nf.phone || null, ownershipPercent: nf.kind === 'PARTNER' && nf.pct ? Number(nf.pct) : null, notes: nf.notes || null,
      });
      const amt = Number(open.amount) || 0;
      if (amt > 0) {
        openingTxnRequestIdRef.current ??= typeof crypto?.randomUUID === 'function' ? crypto.randomUUID() : undefined as unknown as string;
        const t = await createPartnerTxn({
          clientRequestId: openingTxnRequestIdRef.current || null,
          txnType: 'OPENING',
          partnerId: r.data.id,
          direction: open.direction,
          amount: amt,
          currencyCode: open.currency,
          txnDate: open.date,
          description: 'رصيد افتتاحي',
        });
        await approvePartnerTxn(t.data.id);
      }
      openingTxnRequestIdRef.current = null;
      showToast({ type: 'success', message: `تم إنشاء الحساب ${r.data.code}` });
      setShowNew(false);
      setNf({ name: '', kind: 'PARTNER', loan: false, phone: '', pct: '', notes: '' });
      setOpen({ amount: '', currency: 'USD', direction: 'CREDIT', date: today() });
      await load();
    } catch (e) {
      showToast({ type: 'error', message: errMsg(e) });
    } finally {
      setSaving(false);
    }
  };

  const toggleActive = async (p: PartnerAccount) => {
    try { await updatePartnerAccount(p.id, { isActive: !p.isActive }); await load(); } catch (e) { showToast({ type: 'error', message: errMsg(e) }); }
  };

  // ───── العمليات ─────
  const [txns, setTxns] = useState<PartnerTxn[]>([]);
  const [cashboxes, setCashboxes] = useState<CashboxDto[]>([]);
  const loadTxns = useCallback(async () => {
    try { setTxns((await listPartnerTxns({})).data); } catch (e) { showToast({ type: 'error', message: errMsg(e) }); }
  }, [showToast]);
  useEffect(() => {
    if (tab !== 'ops') return;
    void loadTxns();
    void listCashboxes({ active: true }).then((r) => setCashboxes(r.data.filter((c) => c.account_kind !== 'CHECKS'))).catch(() => setCashboxes([]));
  }, [tab, loadTxns]);

  const [opKind, setOpKind] = useState<string>('DEPOSIT');
  const [of, setOf] = useState({ partnerId: '', counterId: '', counterGlAccountId: '', cashboxId: '', amount: '', currency: 'USD', date: today(), description: '', ref: '', decision: '', direction: 'CREDIT' as 'CREDIT' | 'DEBIT' });
  const activeAccounts = useMemo(() => accounts.filter((a) => a.isActive), [accounts]);
  const cashOp = CASH_OPS.find((c) => c.key === opKind);
  const box = cashboxes.find((c) => c.id === of.cashboxId);
  const opSig = useMemo(
    () =>
      JSON.stringify({
        opKind,
        partnerId: of.partnerId,
        counterId: of.counterId,
        counterGlAccountId: of.counterGlAccountId,
        cashboxId: of.cashboxId,
        amount: of.amount,
        currency: of.currency,
        date: of.date,
        description: of.description.trim(),
        ref: of.ref.trim(),
        decision: of.decision.trim(),
        direction: of.direction,
      }),
    [opKind, of],
  );
  const opAttempt = useIdempotentAttempt(opSig);

  const submitOp = async () => {
    const amount = Number(of.amount);
    if (!of.partnerId) {
      showToast({ type: 'error', message: 'اختر الحساب' });
      return;
    }
    if (!(amount > 0)) {
      showToast({ type: 'error', message: 'المبلغ يجب أن يكون أكبر من صفر' });
      return;
    }
    if (cashOp && !box) {
      showToast({ type: 'error', message: 'اختر الخزينة' });
      return;
    }
    if (!cashOp && (opKind as PartnerTxnType) === 'COMPANY_EXPENSE_BY_PARTNER' && !of.counterGlAccountId) {
      showToast({ type: 'error', message: 'اختر حساب المصروف المقابل' });
      return;
    }

    const snap = opAttempt.beginSubmit(opSig);
    if (!snap) return;
    setSaving(true);
    try {
      if (cashOp) {
        const ccy = String(box!.currency_code).toUpperCase();
        const acct = accounts.find((a) => a.id === of.partnerId);
        let savedRow;
        if (snap.createdDocId) {
          opAttempt.recordConfirmDispatched();
          savedRow = await confirmVoucherForAttempt(snap.createdDocId, {
            confirmAlreadySentInThisAttempt: snap.confirmDispatched,
          });
        } else {
          const res = await createVoucher({
            clientRequestId: snap.clientRequestId,
            voucherType: cashOp.type,
            voucherDate: of.date,
            cashboxId: box!.id,
            partyType: 'PARTNER',
            partyId: of.partnerId,
            partyName: acct?.name ?? '',
            amount,
            currencyCode: ccy,
            exchangeRateToUsd: 1,
            convertToUsd: ccy === 'USD',
            amountUsd: ccy === 'USD' ? amount : 0,
            purpose: 'OTHER',
            description: of.description || cashOp.label,
          });
          opAttempt.recordCreatedDoc(res.data.id, res.data.voucher_no);
          opAttempt.recordConfirmDispatched();
          savedRow = await confirmVoucherForAttempt(res.data.id, {
            confirmAlreadySentInThisAttempt: snap.confirmDispatched,
            knownStatus: res.data.status,
          });
        }
        opAttempt.finishSuccess('');
        showToast({ type: 'success', message: `تم اعتماد السند ${savedRow.voucher_no}` });
      } else {
        const type = opKind as PartnerTxnType;
        const t = await createPartnerTxn({
          clientRequestId: snap.clientRequestId,
          txnType: type,
          partnerId: of.partnerId,
          counterPartnerId: type === 'TRANSFER' || (type === 'ADJUSTMENT' && !of.counterGlAccountId) ? of.counterId || null : null,
          counterGlAccountId: type === 'COMPANY_EXPENSE_BY_PARTNER' || (type === 'ADJUSTMENT' && of.counterGlAccountId) ? of.counterGlAccountId || null : null,
          direction: type === 'ADJUSTMENT' || type === 'OPENING' ? of.direction : undefined,
          amount,
          currencyCode: of.currency,
          txnDate: of.date,
          description: of.description || null,
          referenceNo: of.ref || null,
          decisionRef: type === 'PROFIT_ALLOCATION' ? of.decision || null : null,
        });
        opAttempt.finishSuccess('');
        showToast({ type: 'success', message: `تم حفظ الحركة ${t.data.txnNo} كمسودة — اعتمدها من القائمة` });
      }
      setOf((f) => ({ ...f, amount: '', description: '', ref: '', decision: '', counterGlAccountId: '' }));
      await Promise.all([load(), loadTxns()]);
    } catch (e) {
      const { unknownOutcome } = opAttempt.finishError(e);
      showToast({
        type: unknownOutcome ? 'warning' : 'error',
        message: unknownOutcome ? i18n.t('unknownOutcome.message', { ns: 'common' }) : errMsg(e),
      });
    } finally {
      setSaving(false);
    }
  };

  const approve = async (t: PartnerTxn) => {
    try { await approvePartnerTxn(t.id); await Promise.all([load(), loadTxns()]); } catch (e) { showToast({ type: 'error', message: errMsg(e) }); }
  };
  const cancel = async (t: PartnerTxn) => {
    const reason = window.prompt('سبب الإلغاء (مطلوب):');
    if (!reason?.trim()) return;
    try { await cancelPartnerTxn(t.id, reason.trim()); await Promise.all([load(), loadTxns()]); } catch (e) { showToast({ type: 'error', message: errMsg(e) }); }
  };

  // ───── كشف الحساب ─────
  const [stId, setStId] = useState('');
  const [stFrom, setStFrom] = useState('');
  const [stTo, setStTo] = useState('');
  const [stCcy, setStCcy] = useState('');
  const [st, setSt] = useState<PartnerStatement | null>(null);
  const openStatement = (id: string) => { setStId(id); setTab('statement'); };
  const stFilter = { from: stFrom || undefined, to: stTo || undefined, currency: stCcy || undefined };
  useEffect(() => {
    if (tab !== 'statement' || !stId) return;
    void getPartnerStatement(stId, { from: stFrom || undefined, to: stTo || undefined, currency: stCcy || undefined })
      .then((r) => setSt(r.data)).catch((e) => showToast({ type: 'error', message: errMsg(e) }));
  }, [tab, stId, stFrom, stTo, stCcy, showToast]);

  const printStatement = async () => {
    try {
      const r = await getPartnerStatement(stId, stFilter, '/print');
      openDocumentPrintWindow(renderPartnerStatementA4Html(r.data), `كشف حساب ${r.data.partner.name}`);
    } catch (e) { showToast({ type: 'error', message: errMsg(e) }); }
  };
  const excelStatement = async () => {
    try {
      const r = await getPartnerStatement(stId, stFilter, '/export');
      const d = r.data;
      const meta: Array<[string, string | number | null]> = [
        ['الجهة / الشريك', `${d.partner.name} (${d.partner.code})`],
        ['التصنيف', KIND_AR[d.partner.kind]],
        ['الفترة', `${d.from || 'البداية'} ← ${d.to || today()}`],
        ['العملات', d.currencies.join(', ') || 'الكل'],
        ...d.currencies.flatMap((c): Array<[string, string | number | null]> => [
          [`رصيد افتتاحي (${c})`, d.opening[c] ?? 0],
          [`رصيد ختامي (${c})`, d.totals[c]?.closing ?? 0],
        ]),
      ];
      exportRowsToXlsx(
        `partner-statement-${d.partner.code}`,
        'كشف الحساب',
        ['التاريخ', 'رقم القيد', 'المرجع', 'البيان', 'العملة', 'مدين (عليه)', 'دائن (له)', 'الرصيد'],
        d.rows.map((row) => [row.date, row.entryNo, row.reference, row.description, row.currency, row.debit, row.credit, row.balance]),
        meta,
      );
    } catch (e) { showToast({ type: 'error', message: errMsg(e) }); }
  };
  const pdfStatement = async () => {
    try {
      const r = await getPartnerStatement(stId, stFilter, '/export');
      await exportPrintHtmlToPdf(renderPartnerStatementA4Html(r.data), `partner-statement-${r.data.partner.code}`);
    } catch (e) { showToast({ type: 'error', message: errMsg(e) }); }
  };

  const tabBtn = (k: Tab, label: string) => (
    <button onClick={() => setTab(k)} className={`px-4 py-2 rounded-lg text-sm font-medium ${tab === k ? 'bg-rose-600 text-white' : 'bg-white border border-slate-200 text-slate-700'}`}>{label}</button>
  );

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex justify-between items-end">
        <div>
          <h2 className="text-2xl font-bold text-slate-900 flex items-center gap-2"><Handshake className="w-6 h-6 text-rose-600" />الشركاء والتمويل</h2>
          <p className="text-slate-500 mt-1">حسابات جارية مستقلة للشركاء والإدارة والممولين — الأرصدة من قيود اليومية المرحَّلة فقط، لكل عملة على حدة.</p>
        </div>
        <button onClick={() => setShowNew(true)} className="bg-rose-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-rose-700 font-medium">
          <Plus className="w-4 h-4" /><span>حساب جديد</span>
        </button>
      </div>

      {summary && Object.keys(summary.byCurrency).length > 0 && (
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {Object.entries(summary.byCurrency).map(([ccy, c]) => (
            <div key={ccy} className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm space-y-1">
              <div className="font-bold text-slate-800 flex items-center gap-2"><Wallet className="w-4 h-4" />{ccy}</div>
              <div className="text-sm text-emerald-700" dir="ltr">مستحق لهم: {fmt(c.toPartners)}</div>
              <div className="text-sm text-rose-700" dir="ltr">مستحق عليهم: {fmt(c.byPartners)}</div>
              <div className="text-sm font-bold" dir="ltr">الصافي: {fmt(c.net)}</div>
              <div className="text-xs text-slate-500 pt-1">
                {Object.entries(c.byClassification).map(([k, v]) => (
                  <div key={k}>{CLASS_AR[k] ?? k}: له {fmt(v.toPartners)} / عليه {fmt(v.byPartners)}</div>
                ))}
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="flex gap-2">{tabBtn('accounts', 'الحسابات')}{tabBtn('ops', 'العمليات')}{tabBtn('statement', 'كشف حساب')}</div>

      {tab === 'accounts' && (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm">
          <div className="p-4 flex flex-wrap gap-3 border-b">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-4 h-4 absolute top-3 right-3 text-slate-400" />
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="بحث بالاسم أو الرمز" className={`${inputCls} pr-9`} />
            </div>
            <select value={kindFilter} onChange={(e) => setKindFilter(e.target.value)} className="p-2.5 bg-slate-50 border border-slate-200 rounded-lg">
              <option value="">كل الأنواع</option>
              {(Object.keys(KIND_AR) as PartnerKind[]).map((k) => <option key={k} value={k}>{KIND_AR[k]}</option>)}
            </select>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />عرض غير النشطة</label>
          </div>
          <div className="cx-table-wrap"><table className="w-full text-sm">
            <thead className="bg-slate-50 text-slate-600"><tr>
              <th className="p-3 text-right">الرمز</th><th className="p-3 text-right">الاسم</th><th className="p-3 text-right">النوع</th><th className="p-3 text-right">الطبيعة المحاسبية</th>
              <th className="p-3 text-right">الرصيد (لكل عملة)</th><th className="p-3" />
            </tr></thead>
            <tbody>
              {accounts.map((p) => (
                <tr key={p.id} className={`border-t ${p.isActive ? '' : 'opacity-50'}`}>
                  <td className="p-3 font-mono">{p.code}</td>
                  <td className="p-3 font-medium">{p.name}{p.ownershipPercent != null ? <span className="text-xs text-slate-500"> ({p.ownershipPercent}%)</span> : null}</td>
                  <td className="p-3">{KIND_AR[p.kind]}</td>
                  <td className="p-3">{CLASS_AR[p.classification]}</td>
                  <td className="p-3"><Balances b={p.balances} /></td>
                  <td className="p-3 flex gap-3 text-sm">
                    <button className="text-rose-700 underline" onClick={() => openStatement(p.id)}>كشف حساب</button>
                    <button className="text-slate-600 underline" onClick={() => void toggleActive(p)}>{p.isActive ? 'تعطيل' : 'تفعيل'}</button>
                  </td>
                </tr>
              ))}
              {!accounts.length && <tr><td colSpan={6} className="p-8 text-center text-slate-400">{loading ? 'جارٍ التحميل…' : 'لا توجد حسابات'}</td></tr>}
            </tbody>
          </table></div>
        </div>
      )}

      {tab === 'ops' && (
        <div className="space-y-6">
          <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5 space-y-4">
            <h3 className="font-bold">عملية جديدة</h3>
            <UnknownOutcomeBanner
              visible={opAttempt.unknownOutcome}
              verifying={saving || opAttempt.submitting}
              onVerify={() => void submitOp()}
              testId="partner-op-unknown-outcome"
            />
            <fieldset disabled={saving || opAttempt.fieldsLocked} className="space-y-4 border-0 p-0 m-0 min-w-0">
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div><label className="text-sm">نوع العملية</label>
                <select value={opKind} onChange={(e) => setOpKind(e.target.value)} className={inputCls}>
                  {CASH_OPS.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
                  {(['COMPANY_EXPENSE_BY_PARTNER', 'TRANSFER', 'PROFIT_ALLOCATION', 'ADJUSTMENT', 'OPENING'] as PartnerTxnType[]).map((k) => <option key={k} value={k}>{TXN_AR[k]}</option>)}
                </select></div>
              <div><label className="text-sm">الحساب</label>
                <SmartPartySearch options={activeAccounts.map((a) => ({ id: a.id, name: `${a.name} (${KIND_AR[a.kind]})` }))} selectedId={of.partnerId} onSelect={(id: string) => { setOf({ ...of, partnerId: id }); }} placeholder="— اختر —" /></div>
              {opKind === 'TRANSFER' && (
                <div><label className="text-sm">إلى الحساب</label>
                  <select value={of.counterId} onChange={(e) => setOf({ ...of, counterId: e.target.value })} className={inputCls}>
                    <option value="">— اختر —</option>
                    {activeAccounts.filter((a) => a.id !== of.partnerId).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </select></div>
              )}
              {(opKind === 'COMPANY_EXPENSE_BY_PARTNER' || opKind === 'ADJUSTMENT') && (
                <div>
                  <label className="text-sm">{opKind === 'COMPANY_EXPENSE_BY_PARTNER' ? 'حساب المصروف المقابل (مطلوب)' : 'الحساب المحاسبي المقابل (اختياري للتسوية)'}</label>
                  <div className="mt-1">
                    <GlAccountPicker
                      value={of.counterGlAccountId}
                      onChange={(id) => setOf({ ...of, counterGlAccountId: id })}
                    />
                  </div>
                </div>
              )}
              {cashOp ? (
                <div><label className="text-sm">الخزينة / الحساب البنكي (تحدد العملة)</label>
                  <select value={of.cashboxId} onChange={(e) => setOf({ ...of, cashboxId: e.target.value })} className={inputCls}>
                    <option value="">— اختر —</option>
                    {cashboxes.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.currency_code})</option>)}
                  </select></div>
              ) : (
                <div><label className="text-sm">العملة</label>
                  <select value={of.currency} onChange={(e) => setOf({ ...of, currency: e.target.value })} className={inputCls}>
                    {CURRENCIES.map((c) => <option key={c}>{c}</option>)}
                  </select></div>
              )}
              {(opKind === 'ADJUSTMENT' || opKind === 'OPENING') && (
                <div><label className="text-sm">طبيعة الرصيد</label>
                  <select value={of.direction} onChange={(e) => setOf({ ...of, direction: e.target.value as 'CREDIT' | 'DEBIT' })} className={inputCls}>
                    <option value="CREDIT">دائن (للحساب على الشركة)</option><option value="DEBIT">مدين (على الحساب للشركة)</option>
                  </select></div>
              )}
              <div><label className="text-sm">المبلغ</label><input type="number" min="0" step="0.01" value={of.amount} onChange={(e) => setOf({ ...of, amount: e.target.value })} className={inputCls} /></div>
              <div><label className="text-sm">التاريخ</label><DateInput value={of.date} onChange={(e) => setOf({ ...of, date: e.target.value })} className={inputCls} /></div>
              {opKind === 'PROFIT_ALLOCATION' && (
                <div><label className="text-sm">مرجع القرار المعتمد (مطلوب)</label><input value={of.decision} onChange={(e) => setOf({ ...of, decision: e.target.value })} className={inputCls} placeholder="رقم/تاريخ قرار توزيع الأرباح" /></div>
              )}
              {!cashOp && <div><label className="text-sm">رقم مرجعي</label><input value={of.ref} onChange={(e) => setOf({ ...of, ref: e.target.value })} className={inputCls} /></div>}
              <div className="md:col-span-2"><label className="text-sm">البيان</label><input value={of.description} onChange={(e) => setOf({ ...of, description: e.target.value })} className={inputCls} /></div>
            </div>
            <p className="text-xs text-slate-500">{cashOp ? 'تُسجَّل كسند قبض/دفع معتمد عبر الخزائن والسندات الحالية (يظهر أيضاً في سجل السندات).' : 'تُحفظ كمسودة ثم تُعتمد لتُرحَّل إلى دفتر الأستاذ.'}</p>
            <button disabled={saving || opAttempt.fieldsLocked} onClick={() => void submitOp()} className="bg-rose-600 text-white px-5 py-2 rounded-lg disabled:opacity-50">{cashOp ? 'حفظ واعتماد السند' : 'حفظ كمسودة'}</button>
            </fieldset>
          </div>

          <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-slate-600"><tr>
                <th className="p-3 text-right">الرقم</th><th className="p-3 text-right">التاريخ</th><th className="p-3 text-right">النوع</th><th className="p-3 text-right">الحساب</th>
                <th className="p-3 text-right">المبلغ</th><th className="p-3 text-right">الحالة</th><th className="p-3" />
              </tr></thead>
              <tbody>
                {txns.map((t) => (
                  <tr key={t.id} className="border-t">
                    <td className="p-3 font-mono">{t.txnNo}</td>
                    <td className="p-3">{dmy(t.txnDate)}</td>
                    <td className="p-3">{TXN_AR[t.txnType]}</td>
                    <td className="p-3">{t.partnerName}{t.counterPartnerName ? ` ← ${t.counterPartnerName}` : ''}</td>
                    <td className="p-3 font-mono" dir="ltr">{fmt(t.amount)} {t.currencyCode}</td>
                    <td className="p-3">{STATUS_AR[t.status]}{t.cancelReason ? <span className="text-xs text-slate-500"> ({t.cancelReason})</span> : null}</td>
                    <td className="p-3 flex gap-2">
                      {t.status === 'DRAFT' && <button title="اعتماد" onClick={() => void approve(t)} className="text-emerald-700"><Check className="w-4 h-4" /></button>}
                      {t.status !== 'CANCELLED' && <button title="إلغاء" onClick={() => void cancel(t)} className="text-rose-700"><Ban className="w-4 h-4" /></button>}
                    </td>
                  </tr>
                ))}
                {!txns.length && <tr><td colSpan={7} className="p-6 text-center text-slate-400">لا توجد حركات (السندات النقدية تظهر في سجل السندات وكشف الحساب)</td></tr>}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'statement' && (
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5 space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
            <SmartPartySearch options={accounts} selectedId={stId} onSelect={(id: string) => { setStId(id); }} placeholder="— اختر الحساب —" />
            <DateInput value={stFrom} onChange={(e) => setStFrom(e.target.value)} className={inputCls} />
            <DateInput value={stTo} onChange={(e) => setStTo(e.target.value)} className={inputCls} />
            <select value={stCcy} onChange={(e) => setStCcy(e.target.value)} className={inputCls}>
              <option value="">كل العملات</option>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}
            </select>
          </div>
          {st && stId && (
            <>
              <div className="flex gap-2">
                <button onClick={() => void printStatement()} className="px-3 py-2 border rounded-lg flex items-center gap-2 text-sm"><Printer className="w-4 h-4" />طباعة</button>
                <button onClick={() => void pdfStatement()} className="px-3 py-2 border rounded-lg flex items-center gap-2 text-sm"><FileDown className="w-4 h-4" />PDF</button>
                <ExportExcelButton onExport={() => excelStatement()} className="px-3 py-2 border border-emerald-600 text-emerald-700 rounded-lg flex items-center gap-2 text-sm" />
              </div>
              {st.currencies.map((ccy) => (
                <div key={ccy} className="space-y-2">
                  <h4 className="font-bold">{ccy}</h4>
                  <table className="w-full text-sm">
                    <thead className="bg-slate-50"><tr><th className="p-2 text-right">التاريخ</th><th className="p-2 text-right">البيان</th><th className="p-2 text-right">المرجع</th><th className="p-2">مدين</th><th className="p-2">دائن</th><th className="p-2">الرصيد</th></tr></thead>
                    <tbody>
                      <tr className="bg-violet-50 font-bold"><td className="p-2" colSpan={5}>رصيد افتتاحي</td><td className="p-2 font-mono text-center">{fmt(st.opening[ccy] ?? 0)}</td></tr>
                      {st.rows.filter((r) => r.currency === ccy).map((r, i) => (
                        <tr key={i} className="border-t">
                          <td className="p-2">{dmy(r.date)}</td><td className="p-2">{r.description}</td><td className="p-2 font-mono">{r.reference || r.entryNo}</td>
                          <td className="p-2 font-mono text-center">{r.debit ? fmt(r.debit) : ''}</td><td className="p-2 font-mono text-center">{r.credit ? fmt(r.credit) : ''}</td><td className="p-2 font-mono text-center font-bold">{fmt(r.balance)}</td>
                        </tr>
                      ))}
                      <tr className="bg-slate-100 font-bold"><td className="p-2" colSpan={3}>الإجمالي</td><td className="p-2 font-mono text-center">{fmt(st.totals[ccy]?.debit ?? 0)}</td><td className="p-2 font-mono text-center">{fmt(st.totals[ccy]?.credit ?? 0)}</td><td className="p-2 font-mono text-center">{fmt(st.totals[ccy]?.closing ?? 0)}</td></tr>
                    </tbody>
                  </table>
                </div>
              ))}
              {!st.currencies.length && <p className="text-slate-400 text-center">لا توجد حركات</p>}
            </>
          )}
        </div>
      )}

      {showNew && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-xl p-6 w-full max-w-lg space-y-3 max-h-[90vh] overflow-y-auto">
            <h3 className="font-bold text-lg">حساب جاري جديد</h3>
            <div><label className="text-sm">الاسم</label><input value={nf.name} onChange={(e) => setNf({ ...nf, name: e.target.value })} className={inputCls} /></div>
            <div><label className="text-sm">النوع</label>
              <select value={nf.kind} onChange={(e) => setNf({ ...nf, kind: e.target.value as PartnerKind })} className={inputCls}>
                {(Object.keys(KIND_AR) as PartnerKind[]).map((k) => <option key={k} value={k}>{KIND_AR[k]}</option>)}
              </select></div>
            {nf.kind === 'PARTNER' && (
              <>
                <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={nf.loan} onChange={(e) => setNf({ ...nf, loan: e.target.checked })} />تمويل هذا الشريك بصفة قرض (التزام) وليس جاري حقوق ملكية</label>
                <div><label className="text-sm">نسبة الملكية % (اختياري)</label><input type="number" value={nf.pct} onChange={(e) => setNf({ ...nf, pct: e.target.value })} className={inputCls} /></div>
              </>
            )}
            <div><label className="text-sm">الهاتف</label><input value={nf.phone} onChange={(e) => setNf({ ...nf, phone: e.target.value })} className={inputCls} /></div>
            <div><label className="text-sm">ملاحظات</label><input value={nf.notes} onChange={(e) => setNf({ ...nf, notes: e.target.value })} className={inputCls} /></div>
            <div className="border-t pt-3 space-y-2">
              <div className="text-sm font-medium">رصيد افتتاحي (اختياري)</div>
              <div className="grid grid-cols-2 gap-2">
                <input type="number" min="0" step="0.01" placeholder="المبلغ" value={open.amount} onChange={(e) => setOpen({ ...open, amount: e.target.value })} className={inputCls} />
                <select value={open.currency} onChange={(e) => setOpen({ ...open, currency: e.target.value })} className={inputCls}>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}</select>
                <select value={open.direction} onChange={(e) => setOpen({ ...open, direction: e.target.value as 'CREDIT' | 'DEBIT' })} className={inputCls}>
                  <option value="CREDIT">دائن (للحساب على الشركة)</option><option value="DEBIT">مدين (على الحساب للشركة)</option>
                </select>
                <DateInput value={open.date} onChange={(e) => setOpen({ ...open, date: e.target.value })} className={inputCls} />
              </div>
            </div>
            <div className="flex gap-2 justify-end pt-2">
              <button onClick={() => setShowNew(false)} className="px-4 py-2 border rounded-lg">إلغاء</button>
              <button disabled={saving || nf.name.trim().length < 2} onClick={() => void saveAccount()} className="px-4 py-2 bg-rose-600 text-white rounded-lg disabled:opacity-50">حفظ</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
