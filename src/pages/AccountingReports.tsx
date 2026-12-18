import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, FileSpreadsheet, Printer } from 'lucide-react';
import { useToast } from '../components/NonBlockingToast';
import { AccountStatementModal, StatementView } from '../components/accounts/StatementView';
import { SearchPicker, type PickerItem } from '../components/accounts/SearchPicker';
import { fetchAccountStructure, type AccountNode } from '../lib/api/accountsApi';
import {
  fetchGeneralLedger, fetchGroupBalances, fetchIncomeStatement, fetchTrialBalance,
  type IncomeCurrency, type IncomeStatement, type TbLine, type TbTotal,
} from '../lib/api/accountingReportsApi';
import { exportRowsToXlsx, fmtMoney, printTable } from '../lib/accountsExport';
import type { AccountStatement } from '../lib/api/accountsApi';
import { useScreenState } from '../lib/navState';

const errMsg = (e: unknown) => (e instanceof Error ? e.message : 'حدث خطأ');
type Tab = 'tb' | 'pl' | 'gl' | 'others';

function Filters({ f, setF, onRun, extra }: { f: { fromDate: string; toDate: string; currency: string }; setF: (v: { fromDate: string; toDate: string; currency: string }) => void; onRun: () => void; extra?: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-end gap-2 bg-white border rounded-xl p-3">
      <label className="text-xs text-slate-500">من تاريخ<input type="date" value={f.fromDate} onChange={(e) => setF({ ...f, fromDate: e.target.value })} className="block p-2 border rounded-lg text-sm text-slate-900" data-testid="rep-from" /></label>
      <label className="text-xs text-slate-500">إلى تاريخ<input type="date" value={f.toDate} onChange={(e) => setF({ ...f, toDate: e.target.value })} className="block p-2 border rounded-lg text-sm text-slate-900" data-testid="rep-to" /></label>
      <label className="text-xs text-slate-500">العملة (اتركها فارغة لكل العملات منفصلة)<input value={f.currency} onChange={(e) => setF({ ...f, currency: e.target.value.toUpperCase() })} className="block p-2 border rounded-lg text-sm text-slate-900 w-28" placeholder="الكل" /></label>
      {extra}
      <button type="button" onClick={onRun} className="px-4 py-2 bg-indigo-600 text-white rounded-lg text-sm" data-testid="rep-run">عرض التقرير</button>
    </div>
  );
}

export function AccountingReports() {
  const { showToast } = useToast();
  const toast = useCallback((message: string, type: 'success' | 'error' | 'info' = 'error') => showToast({ message, type }), [showToast]);
  const [tab, setTab] = useScreenState<Tab>('tab', 'tb');
  const [f, setF] = useState({ fromDate: '', toDate: '', currency: '' });
  const [accounts, setAccounts] = useState<AccountNode[]>([]);
  useEffect(() => { fetchAccountStructure().then(setAccounts).catch(() => undefined); }, []);

  return (
    <div className="p-4 space-y-3" dir="rtl">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-xl font-bold">التقارير المحاسبية</h1>
        {([['tb', 'ميزان المراجعة'], ['pl', 'قائمة الأرباح والخسائر'], ['gl', 'دفتر الأستاذ العام'], ['others', 'المدينون والدائنون الآخرون']] as Array<[Tab, string]>).map(([k, l]) => (
          <button key={k} type="button" onClick={() => setTab(k)} className={`px-3 py-1.5 rounded-lg text-sm border ${tab === k ? 'bg-indigo-600 text-white' : 'bg-white'}`} data-testid={`rep-tab-${k}`}>{l}</button>
        ))}
        <Link to="/balance-sheet" className="px-3 py-1.5 rounded-lg text-sm border bg-white">الميزانية العمومية ←</Link>
      </div>
      <p className="text-xs text-slate-500">كل التقارير تخص الفرع الحالي فقط، وتُعرض كل عملة على حدة دون جمعها مع غيرها.</p>
      {tab === 'tb' && <TrialBalanceTab f={f} setF={setF} toast={toast} />}
      {tab === 'pl' && <IncomeTab f={f} setF={setF} toast={toast} />}
      {tab === 'gl' && <LedgerTab f={f} setF={setF} toast={toast} accounts={accounts} />}
      {tab === 'others' && <OthersTab accounts={accounts} toast={toast} />}
    </div>
  );
}

type TabProps = { f: { fromDate: string; toDate: string; currency: string }; setF: (v: { fromDate: string; toDate: string; currency: string }) => void; toast: (m: string, t?: 'success' | 'error' | 'info') => void };

function TrialBalanceTab({ f, setF, toast }: TabProps) {
  const [mode, setMode] = useScreenState<'detail' | 'tree'>('mode', 'detail');
  const [data, setData] = useState<{ rows: TbLine[]; totals: TbTotal[] } | null>(null);
  const run = useCallback(() => { fetchTrialBalance({ ...f, mode }).then(setData).catch((e) => toast(errMsg(e))); }, [f, mode, toast]);
  useEffect(() => { run(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [mode]);
  const head = ['رقم الحساب', 'اسم الحساب', 'العملة', 'افتتاحي مدين', 'افتتاحي دائن', 'حركة مدينة', 'حركة دائنة', 'ختامي مدين', 'ختامي دائن'];
  const body = () => (data?.rows ?? []).map((r) => [r.code, `${'— '.repeat(r.level)}${r.name}`, r.currency, r.openingDebit, r.openingCredit, r.periodDebit, r.periodCredit, r.closingDebit, r.closingCredit] as Array<string | number | null>);
  const totalsRows = () => (data?.totals ?? []).map((t) => ['', 'الإجمالي', t.currency, t.openingDebit, t.openingCredit, t.periodDebit, t.periodCredit, t.closingDebit, t.closingCredit] as Array<string | number | null>);
  const sub = `ميزان المراجعة ${f.fromDate || 'من البداية'} → ${f.toDate || 'اليوم'}${f.currency ? ` — ${f.currency}` : ''}`;
  return (
    <div className="space-y-3">
      <Filters f={f} setF={setF} onRun={run} extra={
        <label className="text-xs text-slate-500">العرض<select value={mode} onChange={(e) => setMode(e.target.value as 'detail' | 'tree')} className="block p-2 border rounded-lg text-sm text-slate-900" data-testid="tb-mode">
          <option value="detail">تفصيلي (حسابات الحركة)</option><option value="tree">تجميعي (بالمجموعات)</option></select></label>} />
      <div className="flex gap-2">
        <button type="button" disabled={!data} onClick={() => printTable('ميزان المراجعة', sub, head, [...body(), ...totalsRows()])} className="px-3 py-1.5 bg-slate-100 border rounded-lg text-sm flex items-center gap-1"><Printer size={14} />طباعة / PDF</button>
        <button type="button" disabled={!data} onClick={() => exportRowsToXlsx('trial-balance', 'ميزان المراجعة', head, [...body(), ...totalsRows()])} className="px-3 py-1.5 bg-slate-100 border rounded-lg text-sm flex items-center gap-1"><FileSpreadsheet size={14} />Excel</button>
      </div>
      {data && (
        <>
          <div className="flex flex-wrap gap-3" data-testid="tb-totals">
            {data.totals.map((t) => (
              <div key={t.currency} className={`border rounded-xl p-3 text-sm bg-white ${t.balanced ? 'border-emerald-300' : 'border-rose-400'}`} dir="ltr">
                <div className="font-bold">{t.currency} {t.balanced ? '✓ متوازن' : '⚠ غير متوازن'}</div>
                <div>إجمالي الحركة: مدين {fmtMoney(t.periodDebit)} / دائن {fmtMoney(t.periodCredit)}</div>
                <div>الرصيد الختامي: مدين {fmtMoney(t.closingDebit)} / دائن {fmtMoney(t.closingCredit)}</div>
              </div>
            ))}
          </div>
          <div className="bg-white border rounded-xl overflow-auto max-h-[65vh]">
            <table className="w-full text-xs" data-testid="tb-table">
              <thead className="sticky top-0"><tr className="bg-slate-100">{head.map((h) => <th key={h} className="p-1.5 text-right">{h}</th>)}</tr></thead>
              <tbody>
                {data.rows.map((r) => (
                  <tr key={`${r.accountId}|${r.currency}`} className={`border-t ${r.isPosting ? '' : 'bg-slate-50 font-bold'}`}>
                    <td className="p-1.5 font-mono">{r.code}</td><td className="p-1.5" style={{ paddingInlineStart: 6 + r.level * 12 }}>{r.name}</td><td className="p-1.5">{r.currency}</td>
                    {[r.openingDebit, r.openingCredit, r.periodDebit, r.periodCredit, r.closingDebit, r.closingCredit].map((v, i) => <td key={i} className="p-1.5 tabular-nums" dir="ltr">{v ? fmtMoney(v) : ''}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
            {data.rows.length === 0 && <p className="p-3 text-sm text-slate-500">لا حركات في الفترة.</p>}
          </div>
        </>
      )}
    </div>
  );
}

function IncomeSection({ title, lines, sign = 1 }: { title: string; lines: Array<{ code: string; name: string; amount: number }>; sign?: number }) {
  if (!lines.length) return null;
  return (<>
    <tr className="bg-slate-50"><td colSpan={2} className="p-1.5 font-bold">{title}</td></tr>
    {lines.map((l) => <tr key={l.code + l.name} className="border-t"><td className="p-1.5 ps-5">{l.code} {l.name}</td><td className="p-1.5 tabular-nums" dir="ltr">{fmtMoney(sign * l.amount)}</td></tr>)}
  </>);
}
const TotalRow = ({ label, value, strong }: { label: string; value: number; strong?: boolean }) => (
  <tr className={`border-t-2 ${strong ? 'bg-indigo-50 font-bold' : 'font-semibold bg-slate-50'}`}><td className="p-1.5">{label}</td><td className={`p-1.5 tabular-nums ${value < 0 ? 'text-rose-700' : ''}`} dir="ltr">{fmtMoney(value)}</td></tr>
);

function IncomeTab({ f, setF, toast }: TabProps) {
  const [data, setData] = useState<IncomeStatement | null>(null);
  const run = useCallback(() => { fetchIncomeStatement(f).then(setData).catch((e) => toast(errMsg(e))); }, [f, toast]);
  useEffect(() => { run(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, []);
  const rowsOf = (c: IncomeCurrency): Array<[string, number | null]> => [
    ['إجمالي المبيعات', c.sales.reduce((a, x) => a + x.amount, 0)], ['(−) مرتجعات المبيعات والحسومات', c.salesDeductions.reduce((a, x) => a + x.amount, 0)], ['صافي المبيعات', c.netSales],
    ['(−) تكلفة البضاعة المباعة والمصنعيات', c.totalCostOfSales], ['مجمل الربح', c.grossProfit], ['(−) المصاريف التشغيلية', c.totalOperatingExpenses], ['نتيجة التشغيل', c.operatingResult],
    ['(+) إيرادات أخرى', c.otherIncome.reduce((a, x) => a + x.amount, 0)], ['(−) مصاريف أخرى', c.otherExpenses.reduce((a, x) => a + x.amount, 0)], ['صافي الربح / الخسارة (غير نهائي)', c.netResult],
  ];
  const doPrint = () => { if (!data) return; printTable('قائمة الأرباح والخسائر (غير نهائية)', `${f.fromDate || 'من البداية'} → ${f.toDate || 'اليوم'}`, ['البند', 'المبلغ', 'العملة'], data.currencies.flatMap((c) => rowsOf(c).map(([l, v]) => [l, v, c.currency])), `${data.statusLabel}\n${data.warnings.join(' | ')}`); };
  const doXlsx = () => { if (!data) return; exportRowsToXlsx('income-statement', 'الأرباح والخسائر', ['البند', 'المبلغ', 'العملة'], data.currencies.flatMap((c) => rowsOf(c).map(([l, v]) => [l, v, c.currency]))); };
  return (
    <div className="space-y-3">
      <Filters f={f} setF={setF} onRun={run} />
      {data && (
        <>
          <div className="border-2 border-amber-400 bg-amber-50 rounded-xl p-3 text-sm space-y-1" data-testid="pl-status">
            <div className="flex items-center gap-2 font-bold text-amber-900"><AlertTriangle size={18} />{data.statusLabel}</div>
            {data.warnings.map((w) => <div key={w} className="text-amber-900">• {w}</div>)}
            <details><summary className="cursor-pointer text-xs text-amber-800">عمليات غير مرتبطة محاسبياً قد تؤثر على صافي الربح ({data.knownGaps.length})</summary>
              {data.knownGaps.map((g) => <div key={g} className="text-xs text-amber-900 ps-3">• {g}</div>)}</details>
            <div className="text-xs text-slate-600">فواتير المبيعات في الفترة: {data.coverage.salesInvoices} — بلا قيد: {data.coverage.withoutJournal} — بلا تكلفة بضاعة: {data.coverage.withoutCogs}</div>
          </div>
          <div className="flex gap-2">
            <button type="button" onClick={doPrint} className="px-3 py-1.5 bg-slate-100 border rounded-lg text-sm flex items-center gap-1"><Printer size={14} />طباعة / PDF</button>
            <button type="button" onClick={doXlsx} className="px-3 py-1.5 bg-slate-100 border rounded-lg text-sm flex items-center gap-1"><FileSpreadsheet size={14} />Excel</button>
          </div>
          <div className="grid gap-3 lg:grid-cols-2">
            {data.currencies.map((c) => (
              <div key={c.currency} className="bg-white border rounded-xl p-3" data-testid={`pl-${c.currency}`}>
                <h3 className="font-bold mb-2">{c.currency}</h3>
                <table className="w-full text-sm"><tbody>
                  <IncomeSection title="المبيعات" lines={c.sales} />
                  <IncomeSection title="مرتجعات المبيعات والحسومات (تخصم)" lines={c.salesDeductions} />
                  <TotalRow label="صافي المبيعات" value={c.netSales} />
                  <IncomeSection title="تكلفة البضاعة والمصنعيات الخارجية" lines={c.costOfSales} />
                  <TotalRow label="مجمل الربح" value={c.grossProfit} />
                  <IncomeSection title="المصاريف التشغيلية" lines={c.operatingExpenses} />
                  <TotalRow label="نتيجة التشغيل" value={c.operatingResult} />
                  <IncomeSection title="إيرادات أخرى" lines={c.otherIncome} />
                  <IncomeSection title="مصاريف أخرى" lines={c.otherExpenses} />
                  <TotalRow label="صافي الربح / الخسارة (غير نهائي)" value={c.netResult} strong />
                </tbody></table>
              </div>
            ))}
            {data.currencies.length === 0 && <p className="text-sm text-slate-500">لا حركات إيراد أو مصروف في الفترة.</p>}
          </div>
        </>
      )}
    </div>
  );
}

function LedgerTab({ f, setF, toast, accounts }: TabProps & { accounts: AccountNode[] }) {
  const [accountId, setAccountId] = useState('');
  const [res, setRes] = useState<{ truncated: boolean; note?: string; accounts: AccountStatement[] } | null>(null);
  const items = useMemo<PickerItem[]>(() => accounts.filter((a) => a.isPosting).map((a) => ({ id: a.id, title: `${a.code} — ${a.name}` })), [accounts]);
  const run = useCallback(() => { fetchGeneralLedger({ ...f, accountId: accountId || undefined }).then(setRes).catch((e) => toast(errMsg(e))); }, [f, accountId, toast]);
  const printAll = () => { if (!res) return; printTable('دفتر الأستاذ العام', `${f.fromDate || 'من البداية'} → ${f.toDate || 'اليوم'}`, ['الحساب', 'التاريخ', 'النوع', 'المستند', 'البيان', 'مدين', 'دائن', 'الرصيد', 'العملة'], res.accounts.flatMap((a) => a.rows.map((r) => [`${a.account.code} ${a.account.name}`, r.date?.slice(0, 10), r.typeLabel, r.documentNo || r.entryNo, r.description, r.debit, r.credit, r.balance, r.currency] as Array<string | number | null>))); };
  const xlsxAll = () => { if (!res) return; exportRowsToXlsx('general-ledger', 'دفتر الأستاذ', ['الحساب', 'التاريخ', 'النوع', 'المستند', 'البيان', 'مدين', 'دائن', 'الرصيد', 'العملة'], res.accounts.flatMap((a) => a.rows.map((r) => [`${a.account.code} ${a.account.name}`, r.date?.slice(0, 10), r.typeLabel, r.documentNo || r.entryNo, r.description, r.debit, r.credit, r.balance, r.currency] as Array<string | number | null>))); };
  return (
    <div className="space-y-3">
      <Filters f={f} setF={setF} onRun={run} extra={<div className="min-w-72"><div className="text-xs text-slate-500 mb-1">الحساب (اختياري — الكل افتراضياً)</div><SearchPicker items={items} value={accountId} onChange={(id) => setAccountId(id)} placeholder="ابحث عن حساب" testId="gl-account" /></div>} />
      {res && (
        <>
          <div className="flex gap-2"><button type="button" onClick={printAll} className="px-3 py-1.5 bg-slate-100 border rounded-lg text-sm flex items-center gap-1"><Printer size={14} />طباعة / PDF</button>
            <button type="button" onClick={xlsxAll} className="px-3 py-1.5 bg-slate-100 border rounded-lg text-sm flex items-center gap-1"><FileSpreadsheet size={14} />Excel</button></div>
          {res.truncated && <p className="text-sm text-amber-800">{res.note}</p>}
          {res.accounts.map((a) => (
            <div key={a.account.id} className="bg-white border rounded-xl p-3 space-y-2" data-testid="gl-account-block">
              <h3 className="font-bold">{a.account.code} — {a.account.name}</h3>
              <StatementView stmt={a} maxH="max-h-[40vh]" />
            </div>
          ))}
          {!res.truncated && res.accounts.length === 0 && <p className="text-sm text-slate-500">لا حركات.</p>}
        </>
      )}
    </div>
  );
}

function OthersTab({ accounts, toast }: { accounts: AccountNode[]; toast: (m: string, t?: 'success' | 'error' | 'info') => void }) {
  const [which, setWhich] = useState<'1160' | '2310'>('1160');
  const [data, setData] = useState<Awaited<ReturnType<typeof fetchGroupBalances>> | null>(null);
  const [stmt, setStmt] = useState<{ id: string; name: string } | null>(null);
  const group = accounts.find((a) => a.code === which);
  useEffect(() => { if (group) fetchGroupBalances(group.id).then(setData).catch((e) => toast(errMsg(e))); }, [group, toast]);
  const sideOf = (nature: 'D' | 'C', b: number) => ((b >= 0) === (nature === 'D') ? 'مدين' : 'دائن');
  const title = which === '1160' ? 'المدينون الآخرون' : 'الدائنون الآخرون';
  const OTH_HEAD = ['الحساب', 'العملة', 'الرصيد', 'الجانب'];
  const othRows = (data?.accounts ?? []).flatMap((a) => Object.entries(a.byCurrency).filter(([, v]) => Math.abs(v.balance) > 0.004).map(([c, v]) => [`${a.code} — ${a.name}`, c, Math.abs(v.balance), sideOf(which === '1160' ? 'D' : 'C', v.balance)] as Array<string | number | null>));
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => setWhich('1160')} className={`px-3 py-1.5 rounded-lg text-sm border ${which === '1160' ? 'bg-indigo-600 text-white' : 'bg-white'}`}>المدينون الآخرون</button>
        <button type="button" onClick={() => setWhich('2310')} className={`px-3 py-1.5 rounded-lg text-sm border ${which === '2310' ? 'bg-indigo-600 text-white' : 'bg-white'}`}>الدائنون الآخرون</button>
        <Link to="/chart-of-accounts" className="px-3 py-1.5 rounded-lg text-sm border bg-white">إضافة حساب من الشجرة ←</Link>
        <button type="button" disabled={!data} onClick={() => printTable(title, 'الأرصدة الحالية لكل عملة (دون جمع العملات)', OTH_HEAD, othRows)} className="px-3 py-1.5 rounded-lg text-sm border bg-white" data-testid="others-print">طباعة / PDF</button>
        <button type="button" disabled={!data} onClick={() => exportRowsToXlsx(which === '1160' ? 'other-debtors' : 'other-creditors', title, OTH_HEAD, othRows)} className="px-3 py-1.5 rounded-lg text-sm border bg-white" data-testid="others-xlsx">Excel</button>
      </div>
      {!group && <p className="text-sm text-amber-800">المجموعة غير موجودة بعد: استخدم «تجهيز الحسابات التشغيلية» من شجرة الحسابات.</p>}
      {data && (
        <div className="bg-white border rounded-xl overflow-auto" data-testid="others-table">
          <table className="w-full text-sm"><thead><tr className="bg-slate-100"><th className="p-2 text-right">الحساب</th><th className="p-2 text-right">الرصيد لكل عملة</th><th className="p-2 text-right"></th></tr></thead>
            <tbody>{data.accounts.map((a) => (
              <tr key={a.id} className="border-t"><td className="p-2">{a.code} — {a.name}{!a.isActive && <span className="text-xs text-rose-600"> (موقوف)</span>}</td>
                <td className="p-2 tabular-nums" dir="ltr">{Object.entries(a.byCurrency).filter(([, v]) => Math.abs(v.balance) > 0.004).map(([c, v]) => <div key={c}>{fmtMoney(Math.abs(v.balance))} {c} {sideOf(which === '1160' ? 'D' : 'C', v.balance)}</div>)}</td>
                <td className="p-2"><button type="button" className="text-xs text-indigo-700" onClick={() => setStmt({ id: a.id, name: `${a.code} ${a.name}` })}>كشف الحساب</button></td></tr>
            ))}</tbody></table>
          {data.accounts.length === 0 && <p className="p-3 text-sm text-slate-500">لا حسابات تحت هذه المجموعة.</p>}
        </div>
      )}
      <p className="text-xs text-slate-500">تُسدَّد الأرصدة وتُسوَّى بسندات القبض والصرف على «حساب محاسبي» (وتظهر في كشف كل حساب).</p>
      {stmt && <AccountStatementModal accountId={stmt.id} title={stmt.name} onClose={() => setStmt(null)} />}
    </div>
  );
}
