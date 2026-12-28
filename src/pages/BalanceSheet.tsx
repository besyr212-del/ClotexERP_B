import React, { useCallback, useEffect, useState } from 'react';
import { useLiveRefresh } from '../lib/liveSync';
import { ExportExcelButton } from '../components/common/ExportExcelButton';
import { exportHtmlToExcel } from '../lib/excelExport';
import { Scale, Printer, FileDown } from 'lucide-react';
import { useToast } from '../components/NonBlockingToast';
import { DateInput } from '../components/common/DateInput';
import { usePermissions } from '../hooks/usePermissions';
import { ApiRequestError } from '../lib/api/client';
import { getBalanceSheet, type BalanceSheetData, type BalanceSheetSection } from '../lib/api/balanceSheetApi';
import { exportPrintHtmlToPdf, openDocumentPrintWindow } from '../lib/printing/documentPrint';
import { renderBalanceSheetA4Html } from '../lib/printing/renderBalanceSheetA4';
import { todayYmd } from '../lib/businessDate';

const CURRENCIES = ['USD', 'SYP', 'TRY', 'EGP'];
const today = () => todayYmd();
const fmt = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const errMsg = (e: unknown) => (e instanceof ApiRequestError || e instanceof Error ? e.message : 'تعذّر تحميل الميزانية');
const inputCls = 'p-2.5 bg-slate-50 border border-slate-200 rounded-lg';

function Section({ title, s }: { title: string; s: BalanceSheetSection }) {
  return (
    <>
      <tr className="bg-violet-50 font-bold"><td className="p-2" colSpan={3}>{title}</td></tr>
      {s.lines.map((l, i) => (
        <tr key={i} className="border-t">
          <td className="p-2 font-mono text-center w-24">{l.code}</td>
          <td className="p-2">{l.name}{l.note ? <span className="text-xs text-slate-500"> — {l.note}</span> : null}</td>
          <td className="p-2 font-mono text-left w-44" dir="ltr">{fmt(l.amount)}</td>
        </tr>
      ))}
      {!s.lines.length && <tr><td colSpan={3} className="p-2 text-slate-400 text-center">لا أرصدة</td></tr>}
      <tr className="bg-slate-100 font-bold"><td className="p-2" colSpan={2}>إجمالي {title}</td><td className="p-2 font-mono text-left" dir="ltr">{fmt(s.total)}</td></tr>
    </>
  );
}

export const BalanceSheet = () => {
  const { showToast } = useToast();
  const { user } = usePermissions();
  const [asOf, setAsOf] = useState(today());
  const [currency, setCurrency] = useState('');
  const [data, setData] = useState<BalanceSheetData | null>(null);
  const [loading, setLoading] = useState(false);
  const filter = { asOf: asOf || undefined, currency: currency || undefined };
  const branch = (user as { companyName?: string } | null)?.companyName;

  const load = useCallback(async () => {
    setLoading(true);
    try { setData((await getBalanceSheet({ asOf: asOf || undefined, currency: currency || undefined })).data); }
    catch (e) { showToast({ type: 'error', message: errMsg(e) }); }
    finally { setLoading(false); }
  }, [asOf, currency, showToast]);
  useLiveRefresh(['accounts'], () => void load(), 30000);
  useEffect(() => { void load(); }, [load]);

  const doPrint = async () => {
    try {
      const r = await getBalanceSheet(filter, '/print');
      openDocumentPrintWindow(renderBalanceSheetA4Html(r.data, branch), 'الميزانية العمومية');
    } catch (e) { showToast({ type: 'error', message: errMsg(e) }); }
  };
  const doPdf = async () => {
    try {
      const r = await getBalanceSheet(filter, '/export');
      await exportPrintHtmlToPdf(renderBalanceSheetA4Html(r.data, branch), `balance-sheet-${r.data.asOf}`);
    } catch (e) { showToast({ type: 'error', message: errMsg(e) }); }
  };

  return (
    <div className="max-w-5xl mx-auto space-y-6">
      <div>
        <h2 className="text-2xl font-bold text-slate-900 flex items-center gap-2"><Scale className="w-6 h-6 text-rose-600" />الميزانية العمومية</h2>
        <p className="text-slate-500 mt-1">
          الأصول والالتزامات وحقوق الملكية من القيود المرحَّلة فقط{branch ? ` — فرع: ${branch}` : ''}. كل عملة في قسم مستقل بلا تحويل بين العملات؛ وللتبديل بين الفروع استخدم تبديل الشركة المعتاد.
        </p>
      </div>
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-4 flex flex-wrap gap-3 items-end">
        <div><label className="block text-sm mb-1">كما في تاريخ</label><DateInput value={asOf} onChange={(e) => setAsOf(e.target.value)} className={inputCls} /></div>
        <div><label className="block text-sm mb-1">العملة</label>
          <select value={currency} onChange={(e) => setCurrency(e.target.value)} className={inputCls}>
            <option value="">كل العملات</option>{CURRENCIES.map((c) => <option key={c}>{c}</option>)}
          </select></div>
        <button onClick={() => void doPrint()} className="px-3 py-2.5 border rounded-lg flex items-center gap-2 text-sm"><Printer className="w-4 h-4" />طباعة</button>
        <button onClick={() => void doPdf()} className="px-3 py-2.5 border rounded-lg flex items-center gap-2 text-sm"><FileDown className="w-4 h-4" />PDF</button>
        <ExportExcelButton className="px-3 py-2.5 border rounded-lg flex items-center gap-2 text-sm" onExport={async () => { const r = await getBalanceSheet(filter, '/export'); exportHtmlToExcel(renderBalanceSheetA4Html(r.data, branch), `balance-sheet-${r.data.asOf}`, 'الميزانية العمومية'); }} onError={(m) => showToast({ type: 'error', message: m })} />
      </div>
      {loading && <p className="text-slate-400 text-center">جارٍ التحميل…</p>}
      {data?.currencies.map((c) => (
        <div key={c.currency} className="bg-white rounded-xl border border-slate-200 shadow-sm p-4 space-y-2">
          <h3 className="font-bold text-lg">{c.currency}</h3>
          <table className="w-full text-sm">
            <tbody>
              <Section title="الأصول" s={c.assets} />
              <Section title="الالتزامات" s={c.liabilities} />
              <Section title="حقوق الملكية" s={c.equity} />
              <tr className="bg-slate-100 font-bold"><td className="p-2" colSpan={2}>إجمالي الالتزامات وحقوق الملكية</td><td className="p-2 font-mono text-left" dir="ltr">{fmt(c.liabilities.total + c.equity.total)}</td></tr>
            </tbody>
          </table>
          <p className={`text-sm ${c.balanced ? 'text-emerald-700' : 'text-rose-700 font-bold'}`}>
            {c.balanced ? 'الميزانية متوازنة.' : `تنبيه: فرق غير متوازن ${fmt(c.difference)} — راجع القيود.`}
          </p>
        </div>
      ))}
      {data && !data.currencies.length && !loading && <p className="text-slate-400 text-center">لا توجد أرصدة حتى هذا التاريخ.</p>}
    </div>
  );
};
