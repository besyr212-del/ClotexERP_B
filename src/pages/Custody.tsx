import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLiveRefresh } from '../lib/liveSync';
import { Link, useSearchParams } from 'react-router-dom';
import { FileSpreadsheet, History, Paperclip, Plus, Printer } from 'lucide-react';
import { useToast } from '../components/NonBlockingToast';
import { AccountStatementModal } from '../components/accounts/StatementView';
import { AuditTrailModal } from '../components/accounts/AuditTrailModal';
import { GlAccountPicker } from '../components/accounts/GlAccountPicker';
import { ReasonDialog } from '../components/accounts/ReasonDialog';
import { SearchPicker, type PickerItem } from '../components/accounts/SearchPicker';
import { listCashboxes, type CashboxDto } from '../lib/api/cashboxesApi';
import {
  addCustodyAttachment, approveSettlement, cancelCustody, cancelSettlement, closeCustody, createCustody, createPerson, createSettlement, custodyDetail, custodyInvoices,
  custodyStatusLabel, custodySummary, disburseCustody, getCustodyAttachment, invoiceCheck, listCustodies, personBalances, purposeReport, reopenCustody, returnRemaining, reverseCustodyMovement,
  searchHolders, settlementStatusLabel, type CustodyDetail, type CustodyRow, type CustodySummary, type HolderOption, type InvoiceOption, type PersonBalance,
} from '../lib/api/custodyApi';
import { exportRowsToXlsx, fmtMoney, printTable } from '../lib/accountsExport';
import { useScreenState } from '../lib/navState';
import { todayYmd } from '../lib/businessDate';

const errMsg = (e: unknown) => (e instanceof Error ? e.message : 'حدث خطأ');
const today = () => todayYmd();
type Tab = 'list' | 'persons' | 'reports';
type Toast = (m: string, t?: 'success' | 'error' | 'info') => void;

const STATUS_STYLE: Record<string, string> = { DRAFT: 'bg-slate-100 text-slate-700', OPEN: 'bg-emerald-100 text-emerald-800', CLOSED: 'bg-slate-200 text-slate-700', CANCELLED: 'bg-rose-100 text-rose-700' };
const StatusBadge = ({ status, overdue }: { status: string; overdue?: boolean }) => (overdue
  ? <span className="px-2 py-0.5 rounded text-xs bg-rose-100 text-rose-700 font-bold">متأخرة</span>
  : <span className={`px-2 py-0.5 rounded text-xs ${STATUS_STYLE[status] ?? ''}`}>{custodyStatusLabel[status] ?? status}</span>);

export function Custody() {
  const { showToast } = useToast();
  const toast: Toast = (message, type = 'success') => showToast({ message, type });
  const [tab, setTab] = useScreenState<Tab>('tab', 'list');
  const [rows, setRows] = useState<CustodyRow[]>([]);
  const [summary, setSummary] = useState<CustodySummary | null>(null);
  const [filter, setFilter] = useState({ status: '', overdue: false, search: '' });
  const [detail, setDetail] = useState<CustodyDetail | null>(null);
  const [showNew, setShowNew] = useState(false);
  const [persons, setPersons] = useState<PersonBalance[]>([]);
  const [purposes, setPurposes] = useState<Awaited<ReturnType<typeof purposeReport>>>([]);
  const [personStmt, setPersonStmt] = useState<{ id: string; name: string } | null>(null);
  const [expandedPerson, setExpandedPerson] = useState<string | null>(null);

  const reload = useCallback(async () => {
    try {
      const [l, s] = await Promise.all([listCustodies({ status: filter.status || undefined, overdue: filter.overdue, search: filter.search || undefined }), custodySummary()]);
      setRows(l); setSummary(s);
    } catch (e) { toast(errMsg(e), 'error'); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter]);
  useLiveRefresh(['treasury', 'accounts'], () => void reload());
  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => {
    if (tab === 'reports') { personBalances().then(setPersons).catch((e) => toast(errMsg(e), 'error')); purposeReport().then(setPurposes).catch(() => undefined); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);
  useEffect(() => { if (tab === 'persons') personBalances().then(setPersons).catch(() => undefined); }, [tab]);

  const open = async (id: string) => { try { setDetail(await custodyDetail(id)); } catch (e) { toast(errMsg(e), 'error'); } };
  // فتح عهدة بعينها من رابط مستند (مثل تسوية في دفتر الأستاذ): /custody?open=<id>
  const [sp] = useSearchParams(); const openParam = sp.get('open');
  useEffect(() => { if (openParam) void open(openParam); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openParam]);
  const refresh = async () => { await reload(); if (detail) await open(detail.custody.id as string); };

  const listHead = ['رقم العهدة', 'المستلم', 'الغرض', 'العملة', 'الحالة', 'المصروف', 'المعاد', 'المسوّى', 'الرصيد', 'تاريخ التسوية المتوقع'];
  const listData = () => rows.map((r) => [r.custodyNo, r.holderName, r.purpose, r.currency, r.overdue ? 'متأخرة' : custodyStatusLabel[r.status], r.disbursed, r.returned, r.settled, r.balance, r.expectedSettlementDate?.slice(0, 10) ?? ''] as Array<string | number | null>);
  const byHolder = useMemo(() => { const m = new Map<string, CustodyRow[]>(); for (const r of rows) m.set(r.glAccountId, [...(m.get(r.glAccountId) ?? []), r]); return m; }, [rows]);

  return (
    <div className="p-4 space-y-4" dir="rtl">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-xl font-bold">العهد والتسويات</h1>
        {(['list', 'persons', 'reports'] as Tab[]).map((t) => (
          <button key={t} type="button" onClick={() => setTab(t)} className={`px-3 py-1.5 rounded-lg text-sm border ${tab === t ? 'bg-indigo-600 text-white' : 'bg-white'}`}>{{ list: 'العهد', persons: 'الأشخاص وكشوفهم', reports: 'التقارير' }[t]}</button>
        ))}
        <button type="button" onClick={() => setShowNew(true)} className="ms-auto px-3 py-2 bg-indigo-600 text-white rounded-lg flex items-center gap-1" data-testid="custody-new"><Plus size={16} />عهدة جديدة</button>
      </div>

      {summary && (
        <div className="flex flex-wrap gap-3">
          {Object.entries(summary.byCurrency).map(([c, v]) => (
            <div key={c} className="bg-white border rounded-xl p-3 text-sm min-w-48"><div className="font-bold">{c}</div>
              <div>مفتوحة: {v.openCount} — {fmtMoney(v.openBalance)}</div><div className="text-rose-700">متأخرة: {v.overdueCount} — {fmtMoney(v.overdueBalance)}</div></div>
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
                    <td className="p-2">{r.custodyNo}</td><td className="p-2">{r.holderName}</td><td className="p-2">{r.purpose}</td><td className="p-2">{r.currency}</td><td className="p-2"><StatusBadge status={r.status} overdue={r.overdue} /></td>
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

      {tab === 'persons' && (
        <div className="space-y-4">
          <div className="bg-white border rounded-xl p-3 overflow-auto">
            <h3 className="font-bold mb-2">كشف إجمالي لكل شخص بجميع عهده</h3>
            <table className="w-full text-sm" data-testid="persons-table">
              <thead><tr className="bg-slate-50"><th className="p-2 text-right">الشخص</th><th className="p-2 text-right">العملة</th><th className="p-2 text-right">عهد مفتوحة</th><th className="p-2 text-right">الرصيد</th><th className="p-2 text-right">المتأخر</th><th className="p-2 text-right"></th></tr></thead>
              <tbody>{persons.flatMap((p) => Object.entries(p.byCurrency).map(([c, v], i) => (
                <tr key={`${p.glAccountId}-${c}`} className="border-t"><td className="p-2">{i === 0 ? <b>{p.holderName}</b> : ''}</td><td className="p-2">{c}</td><td className="p-2">{v.openCount}</td><td className="p-2 tabular-nums" dir="ltr">{fmtMoney(v.balance)}</td><td className="p-2 tabular-nums" dir="ltr">{fmtMoney(v.overdueBalance)}</td>
                  <td className="p-2">{i === 0 && <><button type="button" className="text-xs text-indigo-700 me-3" onClick={() => setPersonStmt({ id: p.glAccountId, name: p.holderName })}>كشف الحساب</button>
                    <button type="button" className="text-xs text-indigo-700" onClick={() => setExpandedPerson(expandedPerson === p.glAccountId ? null : p.glAccountId)}>عهده</button></>}</td></tr>
              )))}</tbody>
            </table>
            {expandedPerson && (byHolder.get(expandedPerson) ?? []).map((r) => (
              <button type="button" key={r.id} onClick={() => open(r.id)} className="block w-full text-right text-sm border-t py-1.5 hover:bg-slate-50">{r.custodyNo} — {r.purpose} — <StatusBadge status={r.status} overdue={r.overdue} /> — {fmtMoney(r.balance)} {r.currency}</button>
            ))}
          </div>
          <PersonsTab onError={(m) => toast(m, 'error')} onDone={(m) => toast(m)} />
        </div>
      )}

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
        </div>
      )}

      {showNew && <NewCustodyModal onClose={() => setShowNew(false)} onCreated={async (id) => { setShowNew(false); toast('أُنشئت العهدة (مسودة حتى الصرف)'); await reload(); await open(id); }} onError={(m) => toast(m, 'error')} />}
      {detail && <DetailPanel d={detail} onClose={() => setDetail(null)} onChanged={refresh} toast={toast} />}
      {personStmt && <AccountStatementModal accountId={personStmt.id} title={personStmt.name} onClose={() => setPersonStmt(null)} />}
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
  const [holder, setHolder] = useState<HolderOption | null>(null);
  const [f, setF] = useState({ purpose: '', department: '', currencyCode: 'USD', expectedSettlementDate: '', notes: '', purchasing: false });
  const holders = useMemo(() => new Map<string, HolderOption>(), []);
  const query = useCallback(async (q: string): Promise<PickerItem[]> => {
    const r = await searchHolders(q);
    return [...r.employees, ...r.externals].map((h) => { const key = `${h.holderType}:${h.id}`; holders.set(key, h); return { id: key, title: h.name, subtitle: `${h.holderType === 'EMPLOYEE' ? 'موظف' : 'شخص خارجي'} — ${h.code}${h.phone ? ` — ${h.phone}` : ''}` }; });
  }, [holders]);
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
        <SearchPicker value={holder ? `${holder.holderType}:${holder.id}` : ''} onQuery={query} placeholder="ابحث عن المستلم (موظف أو شخص خارجي)" testId="holder-search" onChange={(id) => setHolder(id ? holders.get(id) ?? null : null)} />
        <input value={f.purpose} onChange={(e) => setF({ ...f, purpose: e.target.value })} placeholder="الغرض (إلزامي)" className="w-full p-2.5 border rounded-lg" data-testid="custody-purpose" />
        <input value={f.department} onChange={(e) => setF({ ...f, department: e.target.value })} placeholder="القسم / الجهة" className="w-full p-2.5 border rounded-lg" />
        <div className="grid grid-cols-2 gap-2">
          <input value={f.currencyCode} onChange={(e) => setF({ ...f, currencyCode: e.target.value.toUpperCase() })} placeholder="العملة" className="p-2.5 border rounded-lg" />
          <input type="date" value={f.expectedSettlementDate} onChange={(e) => setF({ ...f, expectedSettlementDate: e.target.value })} className="p-2.5 border rounded-lg" aria-label="تاريخ التسوية المتوقع" />
        </div>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.purchasing} onChange={(e) => setF({ ...f, purchasing: e.target.checked })} />عهدة مشتريات</label>
        <textarea value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} placeholder="ملاحظات" className="w-full p-2.5 border rounded-lg" />
        <div className="flex gap-2 justify-end"><button type="button" onClick={onClose} className="px-3 py-2 bg-slate-100 rounded-lg">إلغاء</button>
          <button type="button" onClick={save} disabled={!holder || f.purpose.trim().length < 2} className="px-3 py-2 bg-indigo-600 text-white rounded-lg disabled:opacity-50" data-testid="custody-save">حفظ</button></div>
      </div>
    </div>
  );
}

type SLine = { kind: 'EXPENSE' | 'SUPPLIER_INVOICE' | 'LINK_ONLY'; amount: string; glAccountId: string; invoice: InvoiceOption | null; documentRef: string; description: string; check?: Record<string, any> };
type Reasoned = { title: string; message?: string; confirm: string; run: (reason: string) => Promise<unknown> };
const KIND_LABEL: Record<SLine['kind'], string> = { EXPENSE: 'مصروف / أصل (حساب محاسبي)', SUPPLIER_INVOICE: 'سداد فاتورة مورد مسجّلة', LINK_ONLY: 'ربط بفاتورة سُدّدت سابقاً من نفس العهدة' };

function DetailPanel({ d, onClose, onChanged, toast }: { d: CustodyDetail; onClose: () => void; onChanged: () => Promise<void>; toast: Toast }) {
  const c = d.custody; const id = c.id as string; const bal = c.balance; const ccy = c.currency_code as string; const status = c.status as string;
  const [cashboxes, setCashboxes] = useState<CashboxDto[]>([]);
  const [cash, setCash] = useState({ kind: '' as '' | 'disburse' | 'return', cashboxId: '', amount: '', notes: '' });
  const [sLines, setSLines] = useState<SLine[] | null>(null);
  const [sNotes, setSNotes] = useState('');
  const [reasoned, setReasoned] = useState<Reasoned | null>(null);
  const [showAudit, setShowAudit] = useState(false);
  const [showStmt, setShowStmt] = useState(false);

  const reloadCashboxes = useCallback(() => {
    void listCashboxes({ active: true, currency: ccy }).then((r) => setCashboxes(r.data)).catch(() => undefined);
  }, [ccy]);
  useEffect(() => { reloadCashboxes(); }, [reloadCashboxes]);
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    try { await fn(); toast(ok); await Promise.all([onChanged(), Promise.resolve(reloadCashboxes())]); } catch (e) { toast(errMsg(e), 'error'); }
  };

  const submitCash = async () => {
    if (!cash.kind) return;
    const body = { cashboxId: cash.cashboxId, amount: Number(cash.amount), date: today(), notes: cash.notes || null };
    await run(() => (cash.kind === 'disburse' ? disburseCustody(id, body) : returnRemaining(id, body)), cash.kind === 'disburse' ? 'تم صرف العهدة (سند صرف)' : 'تمت إعادة المتبقي (سند قبض)');
    setCash({ kind: '', cashboxId: '', amount: '', notes: '' });
  };

  const sTotal = (sLines ?? []).filter((l) => l.kind !== 'LINK_ONLY').reduce((a, l) => a + (Number(l.amount) || 0), 0);
  const expectedExcess = Math.max(0, Math.round((sTotal - Math.max(bal.balance, 0)) * 100) / 100);

  const saveSettlement = async () => {
    if (!sLines) return;
    try {
      const r = await createSettlement({ custodyId: id, date: today(), notes: sNotes || null, lines: sLines.map((l) => ({ kind: l.kind, amount: Number(l.amount), glAccountId: l.kind === 'EXPENSE' ? l.glAccountId : null, purchaseInvoiceId: l.kind === 'EXPENSE' ? null : l.invoice?.id ?? null, documentRef: l.documentRef || null, description: l.description || null })) });
      toast(`أُنشئت التسوية ${r.settlementNo} (مسودة — تحتاج اعتماداً)${r.expectedExcess > 0 ? ` — منها ${fmtMoney(r.expectedExcess)} مستحق للموظف` : ''}`); setSLines(null); await onChanged();
    } catch (e) { toast(errMsg(e), 'error'); }
  };

  const attach = async (file: File | undefined, settlementId: string | null) => {
    if (!file) return;
    const data: string = await new Promise((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1] ?? ''); fr.onerror = rej; fr.readAsDataURL(file); });
    await run(() => addCustodyAttachment(id, { settlementId, fileName: file.name, contentType: file.type || 'application/octet-stream', data }), 'أُرفق الملف');
  };
  const download = async (mid: string) => {
    try {
      const a = await getCustodyAttachment(id, mid); const bytes = Uint8Array.from(atob(a.data), (ch) => ch.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: a.content_type })); const el = document.createElement('a'); el.href = url; el.download = a.file_name; el.click(); URL.revokeObjectURL(url);
    } catch (e) { toast(errMsg(e), 'error'); }
  };

  // كشف العهدة (مستقل لكل عهدة): الصرف مدين، الإعادة/التسويات المعتمدة دائن — ترتيب فعلي بالطابع الزمني أولاً داخل اليوم الواحد
  const ledger = useMemo(() => {
    const rows: Array<{ date: string; ts: string; order: number; type: string; ref: string; debit: number; credit: number; reversed?: boolean }> = [];
    for (const m of d.movements) rows.push({
      date: m.movement_date?.slice(0, 10),
      ts: String((m as { approved_at?: string; confirmed_at?: string; created_at?: string }).approved_at ?? (m as { confirmed_at?: string; created_at?: string }).confirmed_at ?? (m as { created_at?: string }).created_at ?? ''),
      order: m.kind === 'DISBURSEMENT' ? 0 : 1,
      type: m.kind === 'DISBURSEMENT' ? 'صرف' : 'إعادة المتبقي',
      ref: m.voucher_no ?? '',
      debit: m.kind === 'DISBURSEMENT' ? Number(m.amount) : 0,
      credit: m.kind === 'RETURN' ? Number(m.amount) : 0,
      reversed: m.status === 'REVERSED',
    });
    for (const s of d.settlements) if (s.status === 'APPROVED') rows.push({
      date: s.settlement_date?.slice(0, 10),
      ts: String((s as { approved_at?: string; confirmed_at?: string; created_at?: string }).approved_at ?? (s as { confirmed_at?: string; created_at?: string }).confirmed_at ?? (s as { created_at?: string }).created_at ?? ''),
      order: 2,
      type: 'تسوية',
      ref: s.settlement_no,
      debit: 0,
      credit: Number(s.total_amount) - Number(s.excess_amount),
    });
    rows.sort((a, b) => a.date.localeCompare(b.date) || (a.ts && b.ts ? a.ts.localeCompare(b.ts) : 0) || a.order - b.order || a.ref.localeCompare(b.ref));
    let run2 = 0; return rows.map((r) => { if (!r.reversed) run2 += r.debit - r.credit; return { ...r, balance: run2 }; });
  }, [d]);

  const canPrimary = status === 'DRAFT' || status === 'OPEN';
  return (
    <div className="fixed inset-y-0 start-0 w-full max-w-3xl bg-slate-50 shadow-2xl z-40 overflow-auto p-4 space-y-3" dir="rtl" data-testid="custody-detail">
      <div className="flex items-start justify-between gap-2">
        <div><h2 className="font-bold text-lg">{c.custody_no as string} — {c.holder_name as string}</h2>
          <div className="flex flex-wrap items-center gap-2 text-sm text-slate-600 mt-1"><StatusBadge status={status} /> <span>{c.purpose as string}</span><span>· {ccy}</span>{c.department ? <span>· {String(c.department)}</span> : null}</div></div>
        <button type="button" onClick={onClose} className="px-3 py-1.5 bg-white border rounded-lg">إغلاق</button>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-center text-sm">
        {([['مصروف', bal.disbursed], ['معاد', bal.returned], ['مسوّى', bal.settled], ['الرصيد', bal.balance]] as Array<[string, number]>).map(([l, v]) => (
          <div key={l} className={`rounded-lg p-2 border ${l === 'الرصيد' ? 'bg-indigo-50 border-indigo-200' : 'bg-white'}`}><div className="text-xs text-slate-500">{l}</div><div className="font-bold tabular-nums" dir="ltr">{fmtMoney(v)}</div></div>
        ))}
      </div>

      {d.due.excessThisCustody > 0 && (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm space-y-1" data-testid="due-box">
          <div><b>مستحق لصاحب العهدة:</b> مصاريف معتمدة تجاوزت العهدة بمبلغ <b dir="ltr">{fmtMoney(d.due.excessThisCustody)} {ccy}</b> — الرصيد المستحق الحالي <b dir="ltr">{fmtMoney(d.due.holderBalance)} {ccy}</b> ({d.due.code} {d.due.name}).</div>
          {d.due.holderBalance > 0 && d.due.accountId && <Link className="inline-block px-3 py-1.5 bg-amber-600 text-white rounded-lg text-xs" to={`/bonds/payment?glAccount=${d.due.accountId}&amount=${d.due.holderBalance}&currency=${ccy}`}>سداد المستحق بسند صرف</Link>}
        </div>
      )}

      <div className="bg-white border rounded-xl p-3 space-y-2">
        <div className="text-xs text-slate-500">الإجراءات</div>
        <div className="flex flex-wrap gap-2">
          {canPrimary && <button type="button" onClick={() => setCash({ ...cash, kind: 'disburse' })} className="px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-sm" data-testid="btn-disburse">{status === 'DRAFT' ? 'صرف العهدة' : 'دفعة إضافية'}</button>}
          {status === 'OPEN' && <button type="button" onClick={() => setSLines([{ kind: 'EXPENSE', amount: '', glAccountId: '', invoice: null, documentRef: '', description: '' }])} className="px-3 py-1.5 bg-amber-500 text-white rounded-lg text-sm" data-testid="btn-settle">تسوية</button>}
          {status === 'OPEN' && bal.balance > 0 && <button type="button" onClick={() => setCash({ ...cash, kind: 'return' })} className="px-3 py-1.5 bg-emerald-600 text-white rounded-lg text-sm">إعادة المتبقي</button>}
          {status === 'OPEN' && <button type="button" onClick={() => run(() => closeCustody(id), 'أُقفلت العهدة')} className="px-3 py-1.5 bg-slate-700 text-white rounded-lg text-sm">إقفال (عند صفر)</button>}
          {status === 'CLOSED' && <button type="button" onClick={() => setReasoned({ title: 'إعادة فتح العهدة', confirm: 'إعادة فتح', run: (r) => reopenCustody(id, r) })} className="px-3 py-1.5 bg-white border rounded-lg text-sm">إعادة فتح</button>}
          {canPrimary && <button type="button" onClick={() => setReasoned({ title: 'إلغاء العهدة', message: 'تُلغى العهدة التي لم يُصرف منها شيء فقط؛ وإلا اعكس الحركات.', confirm: 'إلغاء العهدة', run: (r) => cancelCustody(id, r) })} className="px-3 py-1.5 bg-rose-50 border border-rose-200 rounded-lg text-sm">إلغاء</button>}
          <span className="ms-auto flex gap-2">
            <button type="button" onClick={() => setShowStmt(true)} className="px-3 py-1.5 bg-white border rounded-lg text-sm">كشف حساب الشخص</button>
            <button type="button" onClick={() => setShowAudit(true)} className="px-3 py-1.5 bg-white border rounded-lg text-sm flex items-center gap-1" data-testid="btn-custody-audit"><History size={14} />سجل العمليات</button>
            <button type="button" onClick={() => window.open(`/api/custody/${id}/print`, '_blank')} className="px-3 py-1.5 bg-white border rounded-lg text-sm flex items-center gap-1"><Printer size={14} />طباعة</button>
          </span>
        </div>
      </div>

      {cash.kind && (
        <div className="border rounded-xl p-3 space-y-2 bg-white">
          <h4 className="font-bold text-sm">{cash.kind === 'disburse' ? 'صرف من صندوق (سند صرف)' : 'إعادة إلى صندوق (سند قبض)'}</h4>
          <select value={cash.cashboxId} onChange={(e) => setCash({ ...cash, cashboxId: e.target.value })} className="w-full p-2 border rounded-lg" data-testid="cash-box">
            <option value="">اختر الصندوق ({ccy})</option>{cashboxes.map((b) => <option key={b.id} value={b.id}>{b.name} — {fmtMoney(b.current_balance)}</option>)}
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
                {(Object.keys(KIND_LABEL) as SLine['kind'][]).map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
              </select>
              {l.kind === 'EXPENSE'
                ? <GlAccountPicker value={l.glAccountId} onChange={(gid) => setSLines(sLines.map((x, k) => (k === i ? { ...x, glAccountId: gid } : x)))} />
                : (
                  <div>
                    <SearchPicker value={l.invoice?.id ?? ''} testId={`inv-search-${i}`} placeholder="ابحث برقم الفاتورة أو المورد"
                      onQuery={async (q) => (await custodyInvoices(id, q)).map((v) => ({ id: v.id, title: `${v.invoice_no} — ${v.supplier_name ?? ''}`, subtitle: `المتبقي ${fmtMoney(v.remaining_amount)} ${v.currency_code}` }))}
                      onChange={async (invId, item) => {
                        if (!invId) { setSLines((p) => p && p.map((x, k) => (k === i ? { ...x, invoice: null, check: undefined } : x))); return; }
                        try {
                          const check = await invoiceCheck(id, invId); const rem = (item?.subtitle ?? '');
                          setSLines((p) => p && p.map((x, k) => (k === i ? { ...x, invoice: { id: invId, invoice_no: item?.title.split(' — ')[0] ?? '', supplier_name: item?.title.split(' — ')[1] ?? '', remaining_amount: rem } as unknown as InvoiceOption, check, amount: String(check.availableToSettle ?? '') } : x)));
                          if (check.message) toast(String(check.message), 'info');
                        } catch (e) { toast(errMsg(e), 'error'); }
                      }} />
                    {l.check?.message && <p className="text-xs text-amber-700 mt-1">{String(l.check.message)}</p>}
                  </div>
                )}
              <input type="number" value={l.amount} onChange={(e) => setSLines(sLines.map((x, k) => (k === i ? { ...x, amount: e.target.value } : x)))} placeholder="المبلغ" className="w-full p-2 border rounded-lg" />
              <input value={l.description} onChange={(e) => setSLines(sLines.map((x, k) => (k === i ? { ...x, description: e.target.value } : x)))} placeholder="البيان" className="w-full p-2 border rounded-lg" />
              {sLines.length > 1 && <button type="button" onClick={() => setSLines(sLines.filter((_, k) => k !== i))} className="text-xs text-rose-600">حذف السطر</button>}
            </div>
          ))}
          <button type="button" onClick={() => setSLines([...sLines, { kind: 'EXPENSE', amount: '', glAccountId: '', invoice: null, documentRef: '', description: '' }])} className="text-sm text-indigo-700">+ سطر</button>
          <div className="text-sm bg-white border rounded-lg p-2" data-testid="settle-total">إجمالي التسوية: <b dir="ltr">{fmtMoney(sTotal)} {ccy}</b> — رصيد العهدة: <b dir="ltr">{fmtMoney(bal.balance)}</b>
            {expectedExcess > 0 && <div className="text-amber-800 mt-1" data-testid="excess-note">المصاريف تتجاوز العهدة بمبلغ <b>{fmtMoney(expectedExcess)}</b>: عند الاعتماد تُقفل العهدة بصفر ويُسجَّل هذا المبلغ التزاماً مستحقاً لصاحب العهدة يُسدَّد لاحقاً بسند صرف حقيقي.</div>}</div>
          <input value={sNotes} onChange={(e) => setSNotes(e.target.value)} placeholder="ملاحظات التسوية" className="w-full p-2 border rounded-lg" />
          <div className="flex gap-2"><button type="button" onClick={saveSettlement} className="px-3 py-1.5 bg-indigo-600 text-white rounded-lg text-sm" data-testid="settle-save">حفظ كمسودة</button>
            <button type="button" onClick={() => setSLines(null)} className="px-3 py-1.5 bg-slate-100 rounded-lg text-sm">إلغاء</button></div>
        </div>
      )}

      <section className="bg-white border rounded-xl p-3"><h4 className="font-bold text-sm mb-2">الحركات النقدية</h4>
        {d.movements.length === 0 && <p className="text-xs text-slate-500">لا حركات.</p>}
        {d.movements.map((m) => (
          <div key={m.id} className="flex flex-wrap items-center gap-2 text-sm border-t py-1.5">
            <span className="font-medium">{m.kind === 'DISBURSEMENT' ? 'صرف' : 'إعادة'}</span><span className="tabular-nums" dir="ltr">{fmtMoney(m.amount)} {ccy}</span><span className="text-slate-500">{m.movement_date?.slice(0, 10)}</span>
            {m.voucher_id ? <Link className="text-indigo-700 underline text-xs" to={`/bonds/records/${m.voucher_id}`}>{m.voucher_no}</Link> : null}<span className="text-xs text-slate-500">{m.cashbox_name}</span>
            <span className="ms-auto">{m.status === 'REVERSED' ? <span className="text-xs text-rose-600">معكوسة{m.reversal_reason ? ` — ${m.reversal_reason}` : ''}</span> : <button type="button" onClick={() => setReasoned({ title: `عكس حركة ${m.kind === 'DISBURSEMENT' ? 'الصرف' : 'الإعادة'} ${fmtMoney(m.amount)}`, message: 'يُلغى السند ويُنشأ قيد وحركة صندوق عكسيان؛ لا يُحذف شيء.', confirm: 'عكس الحركة', run: (r) => reverseCustodyMovement(id, m.id, r) })} className="text-xs text-rose-600">عكس</button>}</span>
          </div>
        ))}
      </section>

      <section className="bg-white border rounded-xl p-3 space-y-2"><h4 className="font-bold text-sm">التسويات</h4>
        {d.settlements.length === 0 && <p className="text-xs text-slate-500">لا تسويات.</p>}
        {d.settlements.map((s) => {
          const files = d.attachments.filter((a) => a.settlement_id === s.id);
          return (
            <div key={s.id} className="border rounded-lg p-2 text-sm space-y-1">
              <div className="flex flex-wrap items-center gap-2"><b>{s.settlement_no}</b><span className="text-slate-500">{s.settlement_date?.slice(0, 10)}</span>
                <span className={`px-2 py-0.5 rounded text-xs ${s.status === 'APPROVED' ? 'bg-emerald-100 text-emerald-800' : s.status === 'DRAFT' ? 'bg-slate-100' : 'bg-rose-100 text-rose-700'}`}>{settlementStatusLabel[s.status]}</span>
                <span className="tabular-nums ms-auto" dir="ltr">{fmtMoney(s.total_amount)} {ccy}</span></div>
              {Number(s.excess_amount) > 0 && <div className="text-xs text-amber-800">منها مستحق للموظف: {fmtMoney(s.excess_amount)} {ccy}</div>}
              {s.lines.map((l) => (
                <div key={l.id} className="text-xs text-slate-700">• {l.kind === 'EXPENSE' ? `${l.account_code ?? ''} ${l.account_name ?? ''}` : (<>فاتورة {l.invoice_id ? <Link className="text-indigo-700 underline" to={`/invoices/purchases/${l.invoice_id}/edit`}>{l.invoice_no}</Link> : l.invoice_no} — {l.supplier_name ?? ''}{l.kind === 'LINK_ONLY' ? ' (ربط فقط)' : ''}</>)} : {fmtMoney(l.amount)} {l.description ?? ''}</div>
              ))}
              {s.reversal_reason && <div className="text-xs text-rose-600">سبب العكس: {s.reversal_reason}</div>}
              {files.length > 0 && <div className="flex flex-wrap gap-2 text-xs">{files.map((a) => <button type="button" key={a.id} onClick={() => void download(a.id)} className="flex items-center gap-1 text-indigo-700 underline"><Paperclip size={12} />{a.file_name}</button>)}</div>}
              <div className="flex gap-2 items-center">
                {s.status === 'DRAFT' && <button type="button" onClick={() => run(() => approveSettlement(s.id), 'اعتُمدت التسوية')} className="px-2 py-1 bg-emerald-600 text-white rounded text-xs" data-testid={`approve-${s.settlement_no}`}>اعتماد</button>}
                {(s.status === 'DRAFT' || s.status === 'APPROVED') && <button type="button" onClick={() => setReasoned({ title: s.status === 'DRAFT' ? `إلغاء مسودة ${s.settlement_no}` : `عكس التسوية ${s.settlement_no}`, message: s.status === 'APPROVED' ? 'يُنشأ قيد عكسي ويُستعاد رصيد الفاتورة؛ لا يُحذف القيد الأصلي.' : undefined, confirm: s.status === 'DRAFT' ? 'إلغاء المسودة' : 'عكس التسوية', run: (r) => cancelSettlement(s.id, r) })} className="px-2 py-1 bg-rose-50 border border-rose-200 rounded text-xs">{s.status === 'DRAFT' ? 'إلغاء' : 'عكس'}</button>}
                {(s.status === 'DRAFT' || s.status === 'APPROVED') && <label className="text-xs cursor-pointer text-indigo-700">+ إرفاق مستند<input type="file" className="hidden" onChange={(e) => void attach(e.target.files?.[0], s.id)} /></label>}
              </div>
            </div>
          );
        })}
      </section>

      <section className="bg-white border rounded-xl p-3"><h4 className="font-bold text-sm mb-2">كشف العهدة</h4>
        <table className="w-full text-xs" data-testid="custody-ledger"><thead><tr className="bg-slate-50"><th className="p-1.5 text-right">التاريخ</th><th className="p-1.5 text-right">البيان</th><th className="p-1.5 text-right">المستند</th><th className="p-1.5 text-right">مدين</th><th className="p-1.5 text-right">دائن</th><th className="p-1.5 text-right">الرصيد</th></tr></thead>
          <tbody>{ledger.map((r, i) => <tr key={i} className={`border-t ${r.reversed ? 'line-through text-slate-400' : ''}`}><td className="p-1.5">{r.date}</td><td className="p-1.5">{r.type}</td><td className="p-1.5">{r.ref}</td><td className="p-1.5 tabular-nums" dir="ltr">{r.debit ? fmtMoney(r.debit) : ''}</td><td className="p-1.5 tabular-nums" dir="ltr">{r.credit ? fmtMoney(r.credit) : ''}</td><td className="p-1.5 tabular-nums" dir="ltr">{fmtMoney(r.balance)}</td></tr>)}</tbody></table>
        <div className="flex flex-wrap gap-2 mt-2 items-center">
          <button type="button" onClick={() => printTable(`كشف العهدة ${c.custody_no}`, `${c.holder_name} — ${c.purpose} — ${ccy}`, ['التاريخ', 'البيان', 'المستند', 'مدين', 'دائن', 'الرصيد'], ledger.map((r) => [r.date, r.type, r.ref, r.debit, r.credit, r.balance]))} className="px-2 py-1 bg-slate-100 border rounded text-xs">طباعة / PDF</button>
          <button type="button" onClick={() => exportRowsToXlsx(
            `custody-${c.custody_no}`,
            'كشف العهدة',
            ['التاريخ', 'البيان', 'المستند', 'مدين', 'دائن', 'الرصيد'],
            ledger.map((r) => [r.date, r.type, r.ref, r.debit, r.credit, r.balance]),
            [
              ['رقم العهدة', String(c.custody_no ?? '')],
              ['صاحب العهدة', String(c.holder_name ?? '')],
              ['الغرض', String(c.purpose ?? '')],
              ['العملة', ccy],
              ['الحالة', status],
              ['إجمالي المصروف', bal.disbursed],
              ['إجمالي المعاد', bal.returned],
              ['إجمالي المسوّى', bal.settled],
              ['الرصيد الحالي', bal.balance],
            ],
          )} className="px-2 py-1 bg-slate-100 border rounded text-xs">Excel</button>
          <label className="text-xs cursor-pointer text-indigo-700 ms-auto">+ إرفاق ملف للعهدة<input type="file" className="hidden" onChange={(e) => void attach(e.target.files?.[0], null)} /></label>
        </div>
        {d.attachments.filter((a) => !a.settlement_id).map((a) => <button type="button" key={a.id} onClick={() => void download(a.id)} className="block text-xs text-indigo-700 underline">{a.file_name}</button>)}
      </section>

      {reasoned && <ReasonDialog title={reasoned.title} message={reasoned.message} confirmLabel={reasoned.confirm} onClose={() => setReasoned(null)} onConfirm={async (r) => { const job = reasoned; setReasoned(null); await run(() => job.run(r), 'تم'); }} />}
      {showAudit && <AuditTrailModal title={c.custody_no as string} path={`/api/custody/${id}/audit`} onClose={() => setShowAudit(false)} />}
      {showStmt && <AccountStatementModal accountId={c.gl_account_id as string} title={`${c.holder_name as string} — حساب العهدة`} onClose={() => setShowStmt(false)} />}
    </div>
  );
}
