import { useCallback, useEffect, useState } from 'react';
import { FileSpreadsheet, Plus, Printer } from 'lucide-react';
import { useToast } from '../components/NonBlockingToast';
import { GlAccountPicker } from '../components/accounts/GlAccountPicker';
import { listCashboxes, type CashboxDto } from '../lib/api/cashboxesApi';
import {
  addCustodyAttachment, approveSettlement, cancelCustody, cancelSettlement, closeCustody, createCustody, createPerson, createSettlement, custodyDetail, custodyInvoices,
  custodyStatusLabel, custodySummary, disburseCustody, invoiceCheck, listCustodies, personBalances, purposeReport, reopenCustody, returnRemaining, reverseCustodyMovement,
  searchHolders, settlementStatusLabel, type CustodyDetail, type CustodyRow, type CustodySummary, type HolderOption, type InvoiceOption, type PersonBalance,
} from '../lib/api/custodyApi';
import { exportRowsToXlsx, fmtMoney, printTable } from '../lib/accountsExport';

const errMsg = (e: unknown) => (e instanceof Error ? e.message : 'حدث خطأ');
const today = () => new Date().toISOString().slice(0, 10);
type Tab = 'list' | 'persons' | 'reports';

export function Custody() {
  const { showToast } = useToast();
  const toast = (message: string, type: 'success' | 'error' | 'info' = 'success') => showToast({ message, type });
  const [tab, setTab] = useState<Tab>('list');
  const [rows, setRows] = useState<CustodyRow[]>([]);
  const [summary, setSummary] = useState<CustodySummary | null>(null);
  const [filter, setFilter] = useState({ status: '', overdue: false, search: '' });
  const [detail, setDetail] = useState<CustodyDetail | null>(null);
  const [showNew, setShowNew] = useState(false);
  const [persons, setPersons] = useState<PersonBalance[]>([]);
  const [purposes, setPurposes] = useState<Awaited<ReturnType<typeof purposeReport>>>([]);

  const reload = useCallback(async () => {
    try {
      const [l, s] = await Promise.all([listCustodies({ status: filter.status || undefined, overdue: filter.overdue, search: filter.search || undefined }), custodySummary()]);
      setRows(l); setSummary(s);
    } catch (e) { toast(errMsg(e), 'error'); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter]);
  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => {
    if (tab === 'reports') { personBalances().then(setPersons).catch((e) => toast(errMsg(e), 'error')); purposeReport().then(setPurposes).catch(() => undefined); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  const open = async (id: string) => { try { setDetail(await custodyDetail(id)); } catch (e) { toast(errMsg(e), 'error'); } };
  const refresh = async () => { await reload(); if (detail) await open(detail.custody.id as string); };

  const listHead = ['رقم العهدة', 'المستلم', 'الغرض', 'العملة', 'الحالة', 'المصروف', 'المعاد', 'المسوّى', 'الرصيد', 'تاريخ التسوية المتوقع'];
  const listData = () => rows.map((r) => [r.custodyNo, r.holderName, r.purpose, r.currency, r.overdue ? 'متأخرة' : custodyStatusLabel[r.status], r.disbursed, r.returned, r.settled, r.balance, r.expectedSettlementDate?.slice(0, 10) ?? ''] as Array<string | number | null>);

  return (
    <div className="p-4 space-y-4" dir="rtl">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-xl font-bold">العهد والتسويات</h1>
        {(['list', 'persons', 'reports'] as Tab[]).map((t) => (
          <button key={t} type="button" onClick={() => setTab(t)} className={`px-3 py-1.5 rounded-lg text-sm border ${tab === t ? 'bg-indigo-600 text-white' : 'bg-white'}`}>{{ list: 'العهد', persons: 'مستلمو العهد', reports: 'التقارير' }[t]}</button>
        ))}
        <button type="button" onClick={() => setShowNew(true)} className="ms-auto px-3 py-2 bg-indigo-600 text-white rounded-lg flex items-center gap-1" data-testid="custody-new"><Plus size={16} />عهدة جديدة</button>
      </div>

      {summary && (
        <div className="flex flex-wrap gap-3">
          {Object.entries(summary.byCurrency).map(([c, v]) => (
            <div key={c} className="bg-white border rounded-xl p-3 text-sm min-w-48">
              <div className="font-bold">{c}</div>
              <div>مفتوحة: {v.openCount} — {fmtMoney(v.openBalance)}</div>
              <div className="text-rose-700">متأخرة: {v.overdueCount} — {fmtMoney(v.overdueBalance)}</div>
            </div>
          ))}
          <div className="bg-white border rounded-xl p-3 text-sm">مقفلة: {summary.closedCount}</div>
        </div>
      )}

      {tab === 'list' && (
        <div className="bg-white border rounded-xl p-3 space-y-3">
          <div className="flex flex-wrap gap-2 items-center">
            <select value={filter.status} onChange={(e) => setFilter({ ...filter, status: e.target.value })} className="p-2 border rounded-lg">
              <option value="">كل الحالات</option>{Object.entries(custodyStatusLabel).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
            <label className="text-sm flex items-center gap-1"><input type="checkbox" checked={filter.overdue} onChange={(e) => setFilter({ ...filter, overdue: e.target.checked })} />المتأخرة فقط</label>
            <input value={filter.search} onChange={(e) => setFilter({ ...filter, search: e.target.value })} placeholder="بحث بالرقم/المستلم/الغرض" className="p-2 border rounded-lg" />
            <button type="button" onClick={() => printTable('العهد المالية', 'قائمة العهد', listHead, listData())} className="px-3 py-1.5 bg-slate-100 border rounded-lg text-sm flex items-center gap-1"><Printer size={14} />طباعة / PDF</button>
            <button type="button" onClick={() => exportRowsToXlsx('custodies', 'العهد', listHead, listData())} className="px-3 py-1.5 bg-slate-100 border rounded-lg text-sm flex items-center gap-1"><FileSpreadsheet size={14} />Excel</button>
          </div>
          <div className="overflow-auto">
            <table className="w-full text-sm" data-testid="custody-table">
              <thead><tr className="bg-slate-50">{listHead.map((h) => <th key={h} className="p-2 text-right">{h}</th>)}</tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} onClick={() => open(r.id)} className="border-t cursor-pointer hover:bg-slate-50">
                    <td className="p-2">{r.custodyNo}</td><td className="p-2">{r.holderName}</td><td className="p-2">{r.purpose}</td><td className="p-2">{r.currency}</td>
                    <td className="p-2">{r.overdue ? <span className="text-rose-700 font-bold">متأخرة</span> : custodyStatusLabel[r.status]}</td>
                    <td className="p-2 tabular-nums" dir="ltr">{fmtMoney(r.disbursed)}</td><td className="p-2 tabular-nums" dir="ltr">{fmtMoney(r.returned)}</td><td className="p-2 tabular-nums" dir="ltr">{fmtMoney(r.settled)}</td>
                    <td className="p-2 tabular-nums font-bold" dir="ltr">{fmtMoney(r.balance)}</td><td className="p-2">{r.expectedSettlementDate?.slice(0, 10) ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {rows.length === 0 && <p className="p-3 text-slate-500 text-sm">لا توجد عهد.</p>}
          </div>
        </div>
      )}

      {tab === 'persons' && <PersonsTab onError={(m) => toast(m, 'error')} onDone={(m) => toast(m)} />}

      {tab === 'reports' && (
        <div className="space-y-4">
          <div className="bg-white border rounded-xl p-3 overflow-auto">
            <div className="flex items-center gap-2 mb-2"><h3 className="font-bold">أرصدة العهد حسب الشخص والعملة</h3>
              <button type="button" onClick={() => exportRowsToXlsx('custody-by-person', 'حسب الشخص', ['الشخص', 'النوع', 'العملة', 'عهد مفتوحة', 'الرصيد', 'المتأخر', 'تطابق الدفتر'], persons.flatMap((p) => Object.entries(p.byCurrency).map(([c, v]) => [p.holderName, p.holderType === 'EMPLOYEE' ? 'موظف' : 'خارجي', c, v.openCount, v.balance, v.overdueBalance, p.reconciled ? 'نعم' : 'لا'])))} className="px-2 py-1 bg-slate-100 border rounded text-xs">Excel</button>
              <button type="button" onClick={() => printTable('أرصدة العهد حسب الشخص', '', ['الشخص', 'العملة', 'عهد مفتوحة', 'الرصيد', 'المتأخر'], persons.flatMap((p) => Object.entries(p.byCurrency).map(([c, v]) => [p.holderName, c, v.openCount, v.balance, v.overdueBalance])))} className="px-2 py-1 bg-slate-100 border rounded text-xs">طباعة</button></div>
            <table className="w-full text-sm"><thead><tr className="bg-slate-50"><th className="p-2 text-right">الشخص</th><th className="p-2 text-right">العملة</th><th className="p-2 text-right">مفتوحة</th><th className="p-2 text-right">الرصيد</th><th className="p-2 text-right">المتأخر</th><th className="p-2 text-right">الدفتر</th></tr></thead>
              <tbody>{persons.flatMap((p) => Object.entries(p.byCurrency).map(([c, v]) => (
                <tr key={`${p.glAccountId}-${c}`} className="border-t"><td className="p-2">{p.holderName}</td><td className="p-2">{c}</td><td className="p-2">{v.openCount}</td><td className="p-2 tabular-nums" dir="ltr">{fmtMoney(v.balance)}</td><td className="p-2 tabular-nums" dir="ltr">{fmtMoney(v.overdueBalance)}</td><td className="p-2">{p.reconciled ? '✓ متطابق' : '⚠ فرق'}</td></tr>)))}</tbody></table>
          </div>
          <div className="bg-white border rounded-xl p-3 overflow-auto">
            <h3 className="font-bold mb-2">حسب الغرض / القسم</h3>
            <table className="w-full text-sm"><thead><tr className="bg-slate-50"><th className="p-2 text-right">القسم</th><th className="p-2 text-right">الغرض</th><th className="p-2 text-right">العملة</th><th className="p-2 text-right">العدد</th><th className="p-2 text-right">الرصيد</th></tr></thead>
              <tbody>{purposes.map((p) => <tr key={p.key} className="border-t"><td className="p-2">{p.department ?? '—'}</td><td className="p-2">{p.purpose}</td><td className="p-2">{p.currency}</td><td className="p-2">{p.count}</td><td className="p-2 tabular-nums" dir="ltr">{fmtMoney(p.balance)}</td></tr>)}</tbody></table>
          </div>
          <p className="text-xs text-slate-500">المدينون/الدائنون الآخرون وميزان المراجعة لكل فرع: من «شجرة الحسابات» (أرصدة المجموعات وكشف الحساب).</p>
        </div>
      )}

      {showNew && <NewCustodyModal onClose={() => setShowNew(false)} onCreated={async (id) => { setShowNew(false); toast('أُنشئت العهدة (مسودة حتى الصرف)'); await reload(); await open(id); }} onError={(m) => toast(m, 'error')} />}
      {detail && <DetailPanel d={detail} onClose={() => setDetail(null)} onChanged={refresh} toast={toast} />}
    </div>
  );
}

function PersonsTab({ onError, onDone }: { onError: (m: string) => void; onDone: (m: string) => void }) {
  const [q, setQ] = useState('');
  const [res, setRes] = useState<{ employees: HolderOption[]; externals: HolderOption[] }>({ employees: [], externals: [] });
  const [f, setF] = useState({ name: '', phone: '', relationType: '', notes: '' });
  const find = useCallback(() => searchHolders(q).then(setRes).catch((e) => onError(errMsg(e))), [q, onError]);
  useEffect(() => { void find(); }, [find]);
  const add = async () => {
    try { await createPerson({ name: f.name.trim(), phone: f.phone.trim() || null, relationType: f.relationType.trim() || null, notes: f.notes.trim() || null }); onDone('أُضيف الشخص'); setF({ name: '', phone: '', relationType: '', notes: '' }); await find(); } catch (e) { onError(errMsg(e)); }
  };
  return (
    <div className="grid lg:grid-cols-2 gap-4">
      <div className="bg-white border rounded-xl p-3 space-y-2">
        <h3 className="font-bold">سجل الأشخاص الخارجيين</h3>
        <input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="الاسم" className="w-full p-2 border rounded-lg" data-testid="person-name" />
        <input value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} placeholder="الهاتف" className="w-full p-2 border rounded-lg" />
        <input value={f.relationType} onChange={(e) => setF({ ...f, relationType: e.target.value })} placeholder="صلته بالشركة" className="w-full p-2 border rounded-lg" />
        <input value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} placeholder="ملاحظات" className="w-full p-2 border rounded-lg" />
        <button type="button" onClick={add} disabled={!f.name.trim()} className="px-3 py-2 bg-indigo-600 text-white rounded-lg disabled:opacity-50">إضافة</button>
        <p className="text-xs text-slate-500">لا يُنشأ هنا موظف أو عميل أو مورد؛ الموظفون يُقرؤون من سجل الموارد البشرية.</p>
      </div>
      <div className="bg-white border rounded-xl p-3 space-y-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="بحث عن موظف أو شخص خارجي" className="w-full p-2 border rounded-lg" />
        <h4 className="font-bold text-sm">موظفون</h4>{res.employees.map((h) => <div key={h.id} className="text-sm border-t py-1">{h.name} <span className="text-xs text-slate-500">{h.code}</span></div>)}
        <h4 className="font-bold text-sm">أشخاص خارجيون</h4>{res.externals.map((h) => <div key={h.id} className="text-sm border-t py-1">{h.name} <span className="text-xs text-slate-500">{h.code} {h.phone ?? ''}</span></div>)}
      </div>
    </div>
  );
}

function NewCustodyModal({ onClose, onCreated, onError }: { onClose: () => void; onCreated: (id: string) => void; onError: (m: string) => void }) {
  const [q, setQ] = useState('');
  const [res, setRes] = useState<{ employees: HolderOption[]; externals: HolderOption[] }>({ employees: [], externals: [] });
  const [holder, setHolder] = useState<HolderOption | null>(null);
  const [f, setF] = useState({ purpose: '', department: '', currencyCode: 'USD', expectedSettlementDate: '', notes: '', purchasing: false });
  useEffect(() => { const t = setTimeout(() => { searchHolders(q).then(setRes).catch(() => undefined); }, 200); return () => clearTimeout(t); }, [q]);
  const save = async () => {
    if (!holder) return;
    try {
      const r = await createCustody({ holder: { type: holder.holderType, id: holder.id }, purpose: f.purpose.trim(), department: f.department.trim() || null, currencyCode: f.currencyCode, expectedSettlementDate: f.expectedSettlementDate || null, notes: f.notes || null, purchasing: f.purchasing });
      onCreated(r.id);
    } catch (e) { onError(errMsg(e)); }
  };
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50" role="dialog">
      <div className="bg-white rounded-xl p-5 w-full max-w-lg space-y-3 max-h-[90vh] overflow-auto">
        <h3 className="font-bold">عهدة جديدة</h3>
        {holder ? <div className="p-2 bg-indigo-50 rounded-lg flex justify-between text-sm">{holder.name} ({holder.holderType === 'EMPLOYEE' ? 'موظف' : 'خارجي'})<button type="button" onClick={() => setHolder(null)} className="text-rose-600">تغيير</button></div> : (
          <div>
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="ابحث عن المستلم (موظف أو خارجي)" className="w-full p-2 border rounded-lg" data-testid="holder-search" />
            <div className="max-h-40 overflow-auto border rounded-lg mt-1">
              {[...res.employees, ...res.externals].map((h) => <button type="button" key={`${h.holderType}-${h.id}`} onClick={() => setHolder(h)} className="block w-full text-right p-2 hover:bg-slate-50 text-sm">{h.name} <span className="text-xs text-slate-500">{h.holderType === 'EMPLOYEE' ? 'موظف' : 'خارجي'}</span></button>)}
            </div>
          </div>
        )}
        <input value={f.purpose} onChange={(e) => setF({ ...f, purpose: e.target.value })} placeholder="الغرض (إلزامي)" className="w-full p-2 border rounded-lg" data-testid="custody-purpose" />
        <input value={f.department} onChange={(e) => setF({ ...f, department: e.target.value })} placeholder="القسم / الجهة" className="w-full p-2 border rounded-lg" />
        <div className="grid grid-cols-2 gap-2">
          <input value={f.currencyCode} onChange={(e) => setF({ ...f, currencyCode: e.target.value.toUpperCase() })} placeholder="العملة" className="p-2 border rounded-lg" />
          <input type="date" value={f.expectedSettlementDate} onChange={(e) => setF({ ...f, expectedSettlementDate: e.target.value })} className="p-2 border rounded-lg" />
        </div>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.purchasing} onChange={(e) => setF({ ...f, purchasing: e.target.checked })} />عهدة مشتريات</label>
        <textarea value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} placeholder="ملاحظات" className="w-full p-2 border rounded-lg" />
        <div className="flex gap-2 justify-end"><button type="button" onClick={onClose} className="px-3 py-2 bg-slate-100 rounded-lg">إلغاء</button>
          <button type="button" onClick={save} disabled={!holder || f.purpose.trim().length < 2} className="px-3 py-2 bg-indigo-600 text-white rounded-lg disabled:opacity-50" data-testid="custody-save">حفظ</button></div>
      </div>
    </div>
  );
}

type SLine = { kind: 'EXPENSE' | 'SUPPLIER_INVOICE' | 'LINK_ONLY'; amount: string; glAccountId: string; invoice: InvoiceOption | null; documentRef: string; description: string; check?: Record<string, any> };

function DetailPanel({ d, onClose, onChanged, toast }: { d: CustodyDetail; onClose: () => void; onChanged: () => Promise<void>; toast: (m: string, t?: 'success' | 'error' | 'info') => void }) {
  const c = d.custody;
  const id = c.id as string;
  const bal = c.balance;
  const [cashboxes, setCashboxes] = useState<CashboxDto[]>([]);
  const [cash, setCash] = useState({ kind: '' as '' | 'disburse' | 'return', cashboxId: '', amount: '', notes: '' });
  const [sLines, setSLines] = useState<SLine[] | null>(null);
  const [sNotes, setSNotes] = useState('');
  const [invQ, setInvQ] = useState('');
  const [invRes, setInvRes] = useState<InvoiceOption[]>([]);
  const [invFor, setInvFor] = useState<number | null>(null);

  useEffect(() => { listCashboxes({ active: true, currency: c.currency_code as string }).then((r) => setCashboxes(r.data)).catch(() => undefined); }, [c.currency_code]);
  useEffect(() => { if (invFor === null) return; const t = setTimeout(() => { custodyInvoices(id, invQ).then(setInvRes).catch(() => undefined); }, 250); return () => clearTimeout(t); }, [invQ, invFor, id]);

  const run = async (fn: () => Promise<unknown>, ok: string) => { try { await fn(); toast(ok); await onChanged(); } catch (e) { toast(errMsg(e), 'error'); } };
  const reason = (label: string) => { const r = window.prompt(`${label}\nاكتب السبب:`)?.trim() ?? ''; return r.length >= 3 ? r : null; };

  const submitCash = async () => {
    if (!cash.kind) return;
    const body = { cashboxId: cash.cashboxId, amount: Number(cash.amount), date: today(), notes: cash.notes || null };
    await run(() => (cash.kind === 'disburse' ? disburseCustody(id, body) : returnRemaining(id, body)), cash.kind === 'disburse' ? 'تم صرف العهدة (سند دفع)' : 'تمت إعادة المتبقي (سند قبض)');
    setCash({ kind: '', cashboxId: '', amount: '', notes: '' });
  };

  const pickInvoice = async (i: number, inv: InvoiceOption) => {
    try {
      const check = await invoiceCheck(id, inv.id);
      setSLines((p) => p && p.map((l, k) => (k === i ? { ...l, invoice: inv, check, amount: String(check.availableToSettle ?? inv.remaining_amount) } : l)));
      setInvFor(null);
      if (check.message) toast(String(check.message), 'info');
    } catch (e) { toast(errMsg(e), 'error'); }
  };

  const saveSettlement = async () => {
    if (!sLines) return;
    try {
      const r = await createSettlement({
        custodyId: id, date: today(), notes: sNotes || null,
        lines: sLines.map((l) => ({ kind: l.kind, amount: Number(l.amount), glAccountId: l.kind === 'EXPENSE' ? l.glAccountId : null, purchaseInvoiceId: l.kind === 'EXPENSE' ? null : l.invoice?.id ?? null, documentRef: l.documentRef || null, description: l.description || null })),
      });
      toast(`أُنشئت التسوية ${r.settlementNo} (مسودة — تحتاج اعتماداً)`); setSLines(null); await onChanged();
    } catch (e) { toast(errMsg(e), 'error'); }
  };

  const attach = async (file: File | undefined, settlementId: string | null) => {
    if (!file) return;
    const data: string = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1] ?? ''); fr.onerror = rej; fr.readAsDataURL(file); });
    await run(() => addCustodyAttachment(id, { settlementId, fileName: file.name, contentType: file.type || 'application/octet-stream', data }), 'أُرفق الملف');
  };

  const status = c.status as string;
  return (
    <div className="fixed inset-y-0 start-0 w-full max-w-2xl bg-white shadow-2xl z-40 overflow-auto p-4 space-y-4" dir="rtl" data-testid="custody-detail">
      <div className="flex items-start justify-between">
        <div><h2 className="font-bold text-lg">{c.custody_no as string} — {c.holder_name as string}</h2>
          <p className="text-sm text-slate-600">{c.purpose as string} · {custodyStatusLabel[status]} · {c.currency_code as string}</p></div>
        <button type="button" onClick={onClose} className="px-2 py-1 bg-slate-100 rounded-lg">إغلاق</button>
      </div>
      <div className="grid grid-cols-4 gap-2 text-center text-sm">
        {[['مصروف', bal.disbursed], ['معاد', bal.returned], ['مسوّى', bal.settled], ['الرصيد', bal.balance]].map(([l, v]) => <div key={l as string} className="bg-slate-50 rounded-lg p-2"><div className="text-xs text-slate-500">{l}</div><div className="font-bold tabular-nums" dir="ltr">{fmtMoney(v as number)}</div></div>)}
      </div>

      <div className="flex flex-wrap gap-2">
        {(status === 'DRAFT' || status === 'OPEN') && <button type="button" onClick={() => setCash({ ...cash, kind: 'disburse' })} className="px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-sm" data-testid="btn-disburse">{status === 'DRAFT' ? 'صرف العهدة' : 'دفعة إضافية'}</button>}
        {status === 'OPEN' && bal.balance > 0 && <button type="button" onClick={() => setCash({ ...cash, kind: 'return' })} className="px-3 py-1.5 bg-emerald-600 text-white rounded-lg text-sm">إعادة المتبقي</button>}
        {status === 'OPEN' && <button type="button" onClick={() => setSLines([{ kind: 'EXPENSE', amount: '', glAccountId: '', invoice: null, documentRef: '', description: '' }])} className="px-3 py-1.5 bg-amber-500 text-white rounded-lg text-sm" data-testid="btn-settle">تسوية</button>}
        {status === 'OPEN' && <button type="button" onClick={() => run(() => closeCustody(id), 'أُقفلت العهدة')} className="px-3 py-1.5 bg-slate-700 text-white rounded-lg text-sm">إقفال (عند صفر)</button>}
        {status === 'CLOSED' && <button type="button" onClick={() => { const r = reason('إعادة فتح العهدة'); if (r) void run(() => reopenCustody(id, r), 'أُعيد فتحها'); }} className="px-3 py-1.5 bg-slate-100 border rounded-lg text-sm">إعادة فتح</button>}
        {(status === 'DRAFT' || status === 'OPEN') && <button type="button" onClick={() => { const r = reason('إلغاء العهدة'); if (r) void run(() => cancelCustody(id, r), 'أُلغيت'); }} className="px-3 py-1.5 bg-rose-100 border border-rose-200 rounded-lg text-sm">إلغاء</button>}
        <button type="button" onClick={() => window.open(`/api/custody/${id}/print`, '_blank')} className="px-3 py-1.5 bg-slate-100 border rounded-lg text-sm flex items-center gap-1"><Printer size={14} />طباعة</button>
      </div>

      {cash.kind && (
        <div className="border rounded-xl p-3 space-y-2 bg-slate-50">
          <h4 className="font-bold text-sm">{cash.kind === 'disburse' ? 'صرف من صندوق' : 'إعادة إلى صندوق'}</h4>
          <select value={cash.cashboxId} onChange={(e) => setCash({ ...cash, cashboxId: e.target.value })} className="w-full p-2 border rounded-lg" data-testid="cash-box">
            <option value="">اختر الصندوق ({c.currency_code as string})</option>{cashboxes.map((b) => <option key={b.id} value={b.id}>{b.name} — {fmtMoney(b.current_balance)}</option>)}
          </select>
          <input type="number" value={cash.amount} onChange={(e) => setCash({ ...cash, amount: e.target.value })} placeholder="المبلغ" className="w-full p-2 border rounded-lg" data-testid="cash-amount" />
          <input value={cash.notes} onChange={(e) => setCash({ ...cash, notes: e.target.value })} placeholder="ملاحظات" className="w-full p-2 border rounded-lg" />
          <div className="flex gap-2"><button type="button" onClick={submitCash} disabled={!cash.cashboxId || Number(cash.amount) <= 0} className="px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-sm disabled:opacity-50" data-testid="cash-confirm">تأكيد</button>
            <button type="button" onClick={() => setCash({ kind: '', cashboxId: '', amount: '', notes: '' })} className="px-3 py-1.5 bg-slate-100 rounded-lg text-sm">إلغاء</button></div>
        </div>
      )}

      {sLines && (
        <div className="border rounded-xl p-3 space-y-3 bg-amber-50" data-testid="settle-form">
          <h4 className="font-bold text-sm">تسوية جديدة</h4>
          {sLines.map((l, i) => (
            <div key={i} className="border rounded-lg p-2 bg-white space-y-2">
              <select value={l.kind} onChange={(e) => setSLines(sLines.map((x, k) => (k === i ? { ...x, kind: e.target.value as SLine['kind'], invoice: null, check: undefined } : x)))} className="w-full p-2 border rounded-lg">
                <option value="EXPENSE">مصروف / أصل (حساب محاسبي)</option><option value="SUPPLIER_INVOICE">سداد فاتورة مورد مسجّلة</option><option value="LINK_ONLY">ربط بفاتورة سُدّدت سابقاً من نفس العهدة</option>
              </select>
              {l.kind === 'EXPENSE' ? <GlAccountPicker value={l.glAccountId} onChange={(gid) => setSLines(sLines.map((x, k) => (k === i ? { ...x, glAccountId: gid } : x)))} /> : (
                <div>
                  {l.invoice ? <div className="text-sm p-2 bg-slate-50 rounded">{l.invoice.invoice_no} — {l.invoice.supplier_name} (المتبقي {fmtMoney(l.invoice.remaining_amount)})
                    {l.check?.message && <p className="text-xs text-amber-700">{String(l.check.message)}</p>}</div> : (
                    <>
                      <input value={invFor === i ? invQ : ''} onFocus={() => setInvFor(i)} onChange={(e) => { setInvFor(i); setInvQ(e.target.value); }} placeholder="ابحث برقم الفاتورة أو المورد" className="w-full p-2 border rounded-lg" />
                      {invFor === i && invRes.map((v) => <button type="button" key={v.id} onClick={() => void pickInvoice(i, v)} className="block w-full text-right p-2 text-sm hover:bg-slate-50">{v.invoice_no} — {v.supplier_name} — {fmtMoney(v.remaining_amount)}</button>)}
                    </>
                  )}
                </div>
              )}
              <input type="number" value={l.amount} onChange={(e) => setSLines(sLines.map((x, k) => (k === i ? { ...x, amount: e.target.value } : x)))} placeholder="المبلغ" className="w-full p-2 border rounded-lg" />
              <input value={l.description} onChange={(e) => setSLines(sLines.map((x, k) => (k === i ? { ...x, description: e.target.value } : x)))} placeholder="البيان" className="w-full p-2 border rounded-lg" />
              {sLines.length > 1 && <button type="button" onClick={() => setSLines(sLines.filter((_, k) => k !== i))} className="text-xs text-rose-600">حذف السطر</button>}
            </div>
          ))}
          <button type="button" onClick={() => setSLines([...sLines, { kind: 'EXPENSE', amount: '', glAccountId: '', invoice: null, documentRef: '', description: '' }])} className="text-sm text-indigo-700">+ سطر</button>
          <input value={sNotes} onChange={(e) => setSNotes(e.target.value)} placeholder="ملاحظات التسوية" className="w-full p-2 border rounded-lg" />
          <div className="flex gap-2"><button type="button" onClick={saveSettlement} className="px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-sm" data-testid="settle-save">حفظ كمسودة</button>
            <button type="button" onClick={() => setSLines(null)} className="px-3 py-1.5 bg-slate-100 rounded-lg text-sm">إلغاء</button></div>
        </div>
      )}

      <section><h4 className="font-bold text-sm mb-1">الحركات النقدية</h4>
        {d.movements.map((m) => (
          <div key={m.id} className="flex items-center gap-2 text-sm border-t py-1">
            <span>{m.kind === 'DISBURSEMENT' ? 'صرف' : 'إعادة'}</span><span className="tabular-nums" dir="ltr">{fmtMoney(m.amount)}</span><span>{m.movement_date?.slice(0, 10)}</span><span className="text-xs text-slate-500">{m.voucher_no} {m.cashbox_name}</span>
            <span className="ms-auto">{m.status === 'REVERSED' ? 'معكوسة' : <button type="button" onClick={() => { const r = reason('عكس الحركة'); if (r) void run(() => reverseCustodyMovement(id, m.id, r), 'عُكست الحركة'); }} className="text-xs text-rose-600">عكس</button>}</span>
          </div>
        ))}
      </section>

      <section><h4 className="font-bold text-sm mb-1">التسويات</h4>
        {d.settlements.map((s) => (
          <div key={s.id} className="border rounded-lg p-2 mb-2 text-sm space-y-1">
            <div className="flex items-center gap-2"><b>{s.settlement_no}</b><span>{s.settlement_date?.slice(0, 10)}</span><span>{settlementStatusLabel[s.status]}</span><span className="tabular-nums ms-auto" dir="ltr">{fmtMoney(s.total_amount)}</span></div>
            {s.lines.map((l) => <div key={l.id} className="text-xs text-slate-600">• {l.kind === 'EXPENSE' ? `${l.account_code ?? ''} ${l.account_name ?? ''}` : `فاتورة ${l.invoice_no ?? ''} — ${l.supplier_name ?? ''}${l.kind === 'LINK_ONLY' ? ' (ربط فقط)' : ''}`} : {fmtMoney(l.amount)} {l.description ?? ''}</div>)}
            <div className="flex gap-2 items-center">
              {s.status === 'DRAFT' && <button type="button" onClick={() => run(() => approveSettlement(s.id), 'اعتُمدت التسوية')} className="px-2 py-1 bg-emerald-600 text-white rounded text-xs" data-testid={`approve-${s.settlement_no}`}>اعتماد</button>}
              {(s.status === 'DRAFT' || s.status === 'APPROVED') && <button type="button" onClick={() => { const r = reason(s.status === 'DRAFT' ? 'إلغاء المسودة' : 'عكس التسوية (قيد عكسي)'); if (r) void run(() => cancelSettlement(s.id, r), 'تم'); }} className="px-2 py-1 bg-rose-100 rounded text-xs">{s.status === 'DRAFT' ? 'إلغاء' : 'عكس'}</button>}
              <label className="text-xs cursor-pointer text-indigo-700">إرفاق<input type="file" className="hidden" onChange={(e) => void attach(e.target.files?.[0], s.id)} /></label>
            </div>
          </div>
        ))}
      </section>

      <section><h4 className="font-bold text-sm mb-1">المرفقات</h4>
        <label className="text-xs cursor-pointer text-indigo-700">إرفاق ملف للعهدة<input type="file" className="hidden" onChange={(e) => void attach(e.target.files?.[0], null)} /></label>
        {d.attachments.map((a) => <div key={a.id} className="text-xs text-slate-600">{a.file_name}</div>)}
      </section>

      <section><h4 className="font-bold text-sm mb-1">سجل التدقيق</h4>
        {d.audit.map((a, i) => <div key={i} className="text-xs text-slate-600 border-t py-0.5">{a.created_at?.slice(0, 16).replace('T', ' ')} — {a.action}</div>)}
      </section>
    </div>
  );
}
