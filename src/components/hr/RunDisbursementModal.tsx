import React, { useEffect, useMemo, useState } from 'react';
import { FileSpreadsheet, Loader2, Printer, X } from 'lucide-react';
import { getRunDisbursement, markPayrollRunPaid, type DisbursementDto, type PayrollRunDto } from '../../lib/api/payrollApi';
import { listCashboxes, type CashboxDto } from '../../lib/api/cashboxesApi';
import { payrollBoxes, payrollRateNeeded } from '../../lib/hr/payrollBoxes';
import { openDocumentPrintWindow } from '../../lib/printing/documentPrint';
import { useDefaultCurrency } from '../../hooks/useDefaultCurrency';
import { useToast } from '../NonBlockingToast';

const money = (n: number) => n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const inputCls = 'w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500';

const CSS = `body{font-family:Tahoma,Arial,sans-serif;font-size:12px;color:#111;margin:18px}h1{font-size:18px;margin:0 0 4px}.sub{color:#555;margin-bottom:10px}
table{width:100%;border-collapse:collapse;margin:8px 0}th,td{border:1px solid #cbd5e1;padding:4px 7px;text-align:right}th{background:#f1f5f9}.tot td{font-weight:700;background:#f8fafc}
h2{font-size:14px;margin:14px 0 4px}.sig{display:flex;justify-content:space-between;margin-top:40px}.sig div{width:30%;border-top:1px solid #444;text-align:center;padding-top:4px}@page{size:A4;margin:12mm}`;

function head(d: DisbursementDto, title: string) {
  return `<h1>${esc(title)} — مسير ${esc(d.run.payroll_no)}</h1><div class="sub">الشهر ${d.run.period_month}/${d.run.period_year} — العملة ${esc(d.run.currency_code)}${d.run.department ? ` — ${esc(d.run.department)}` : ''}</div>`;
}

export function cashSheetHtml(d: DisbursementDto): string {
  const rows = d.lines.filter((l) => l.cash > 0);
  return `<!DOCTYPE html><html dir="rtl" lang="ar"><head><meta charset="UTF-8"><title>كشف النقدية</title><style>${CSS}</style></head><body>${head(d, 'كشف الرواتب النقدية')}
  <table><thead><tr><th>#</th><th>الكود</th><th>الاسم</th><th>الرقم الوطني</th><th>المبلغ النقدي</th><th>التوقيع</th></tr></thead><tbody>
  ${rows.map((l, i) => `<tr><td>${i + 1}</td><td>${esc(l.employeeCode)}</td><td>${esc(l.fullName)}</td><td>${esc(l.nationalId ?? '')}</td><td>${money(l.cash)}</td><td></td></tr>`).join('')}
  <tr class="tot"><td colspan="4">إجمالي النقد المطلوب تسليمه</td><td>${money(d.totals.cash)} ${esc(d.run.currency_code)}</td><td></td></tr></tbody></table>
  <div class="sig"><div>المحاسب</div><div>المراجع</div><div>المالك</div></div></body></html>`;
}

export function transferSheetHtml(d: DisbursementDto): string {
  const rows = d.lines.filter((l) => l.bank > 0);
  return `<!DOCTYPE html><html dir="rtl" lang="ar"><head><meta charset="UTF-8"><title>كشف التحويلات البنكية</title><style>${CSS}</style></head><body>${head(d, 'كشف التحويلات البنكية')}
  <table><thead><tr><th>#</th><th>الكود</th><th>الاسم</th><th>الرقم الوطني</th><th>البنك</th><th>رقم الحساب</th><th>مبلغ التحويل</th></tr></thead><tbody>
  ${rows.map((l, i) => `<tr><td>${i + 1}</td><td>${esc(l.employeeCode)}</td><td>${esc(l.fullName)}</td><td>${esc(l.nationalId ?? '')}</td><td>${esc(l.bankName ?? '—')}</td><td dir="ltr">${esc(l.bankAccountNo ?? '—')}</td><td>${money(l.bank)}</td></tr>`).join('')}
  <tr class="tot"><td colspan="6">إجمالي التحويلات</td><td>${money(d.totals.bank)} ${esc(d.run.currency_code)}</td></tr></tbody></table>
  <h2>إجمالي التحويلات بحسب البنك</h2>
  <table><thead><tr><th>البنك</th><th>عدد التحويلات</th><th>الإجمالي</th></tr></thead><tbody>
  ${d.byBank.map((b) => `<tr><td>${esc(b.bankName)}</td><td>${b.count}</td><td>${money(b.total)}</td></tr>`).join('')}</tbody></table>
  <div class="sig"><div>المحاسب</div><div>المراجع</div><div>المالك</div></div></body></html>`;
}

/** كشف الصرف النهائي للمسير: النقد والتحويلات، طباعة/تصدير، وتنفيذ الصرف من صندوق نقدي وحساب بنكي. */
export const RunDisbursementModal: React.FC<{ run: PayrollRunDto; canDisburse: boolean; onClose: () => void; onPaid: () => void }> = ({ run, canDisburse, onClose, onPaid }) => {
  const { showToast } = useToast();
  const branchCurrency = useDefaultCurrency();
  const [d, setD] = useState<DisbursementDto | null>(null);
  const [boxes, setBoxes] = useState<CashboxDto[]>([]);
  const [cashboxId, setCashboxId] = useState('');
  const [bankCashboxId, setBankCashboxId] = useState('');
  const [rate, setRate] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    void getRunDisbursement(run.id).then((r) => setD(r.data)).catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر تحميل الكشف'));
    void listCashboxes({ active: true }).then((r) => setBoxes(r.data)).catch(() => setBoxes([]));
  }, [run.id]);

  const { cash: cashBoxes, bank: bankBoxes } = useMemo(() => payrollBoxes(boxes), [boxes]);
  const needCash = (d?.totals.cash ?? 0) > 0;
  const needBank = (d?.totals.bank ?? 0) > 0;
  const rateNeeded = payrollRateNeeded(run.currency_code, [needCash ? boxes.find((b) => b.id === cashboxId) : null, needBank ? boxes.find((b) => b.id === bankCashboxId) : null], branchCurrency.defaultCurrency);
  const pay = async () => {
    setBusy(true);
    setErr(null);
    try {
      await markPayrollRunPaid(run.id, {
        cashboxId: needCash ? cashboxId : null, bankCashboxId: needBank ? bankCashboxId : null,
        ...(rateNeeded && Number(rate) > 0 ? { exchangeRateToUsd: Number(rate) } : {}),
      });
      showToast({ type: 'success', message: 'تم صرف المسير' });
      onPaid();
    } catch (e) {
      setErr(e instanceof Error ? e.message : 'تعذّر الصرف');
    } finally {
      setBusy(false);
    }
  };

  const exportExcel = async () => {
    if (!d) return;
    const XLSX = await import('xlsx');
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['الكود', 'الاسم', 'الرقم الوطني', 'المبلغ النقدي'], ...d.lines.filter((l) => l.cash > 0).map((l) => [l.employeeCode, l.fullName, l.nationalId ?? '', l.cash]), ['', '', 'الإجمالي', d.totals.cash]]), 'النقدية');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['الكود', 'الاسم', 'الرقم الوطني', 'البنك', 'رقم الحساب', 'مبلغ التحويل'], ...d.lines.filter((l) => l.bank > 0).map((l) => [l.employeeCode, l.fullName, l.nationalId ?? '', l.bankName ?? '', l.bankAccountNo ?? '', l.bank]), ['', '', '', '', 'الإجمالي', d.totals.bank]]), 'التحويلات');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([['البنك', 'عدد التحويلات', 'الإجمالي'], ...d.byBank.map((b) => [b.bankName, b.count, b.total])]), 'حسب البنك');
    XLSX.writeFile(wb, `disbursement-${d.run.payroll_no}.xlsx`);
  };
  const printSheet = (html: string, title: string) => { if (!openDocumentPrintWindow(html, title)) showToast({ type: 'warning', message: 'اسمح بالنوافذ المنبثقة للطباعة' }); };

  return (
    <div className="fixed inset-0 z-[1300] flex items-center justify-center bg-slate-950/55 p-4">
      <div className="max-h-[92vh] w-full max-w-4xl overflow-y-auto rounded-xl bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <h3 className="text-base font-black text-slate-900">كشف الصرف — {run.payroll_no} ({run.period_month}/{run.period_year})</h3>
          <button type="button" onClick={onClose} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100"><X className="h-5 w-5" /></button>
        </div>
        <div className="space-y-4 p-5 text-sm">
          {err && <div className="rounded-lg bg-rose-50 p-3 font-bold text-rose-700">{err}</div>}
          {!d && !err && <Loader2 className="h-5 w-5 animate-spin" />}
          {d && (
            <>
              <div className="grid grid-cols-3 gap-3">
                <div className="rounded-lg border p-3"><div className="text-xs text-slate-500">إجمالي الصافي</div><div className="text-lg font-black">{money(d.totals.net)} {d.run.currency_code}</div></div>
                <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3"><div className="text-xs text-slate-500">النقد المطلوب تسليمه</div><div className="text-lg font-black text-emerald-800">{money(d.totals.cash)}</div></div>
                <div className="rounded-lg border border-indigo-200 bg-indigo-50 p-3"><div className="text-xs text-slate-500">التحويلات البنكية</div><div className="text-lg font-black text-indigo-800">{money(d.totals.bank)}</div></div>
              </div>
              {d.warnings.length > 0 && <div className="rounded-lg bg-amber-50 p-3 text-xs font-bold text-amber-800">{d.warnings.join(' — ')}</div>}
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50"><tr><th className="p-2 text-start">الكود</th><th className="p-2 text-start">الاسم</th><th className="p-2 text-start">الرقم الوطني</th><th className="p-2 text-end">الصافي</th><th className="p-2 text-end">نقداً</th><th className="p-2 text-end">تحويل</th><th className="p-2 text-start">البنك / الحساب</th></tr></thead>
                  <tbody>{d.lines.map((l) => (
                    <tr key={l.employeeCode} className="border-t border-slate-100">
                      <td className="p-2 font-mono">{l.employeeCode}</td><td className="p-2 font-bold">{l.fullName}</td><td className="p-2">{l.nationalId ?? '—'}</td>
                      <td className="p-2 text-end">{money(l.net)}</td><td className="p-2 text-end">{money(l.cash)}</td><td className="p-2 text-end">{money(l.bank)}</td>
                      <td className="p-2">{l.bank > 0 ? `${l.bankName ?? '—'} / ${l.bankAccountNo ?? '—'}` : ''}</td>
                    </tr>))}</tbody>
                </table>
              </div>
              {d.byBank.length > 0 && (
                <div className="rounded-lg border p-3 text-xs">
                  <b>إجمالي التحويلات بحسب البنك:</b> {d.byBank.map((b) => `${b.bankName}: ${money(b.total)} (${b.count})`).join(' — ')}
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                <button type="button" onClick={() => printSheet(cashSheetHtml(d), 'كشف النقدية')} className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-2 text-xs font-bold hover:bg-slate-50"><Printer className="h-4 w-4" />طباعة كشف النقدية</button>
                <button type="button" onClick={() => printSheet(transferSheetHtml(d), 'كشف التحويلات')} className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-2 text-xs font-bold hover:bg-slate-50"><Printer className="h-4 w-4" />طباعة كشف التحويلات</button>
                <button type="button" onClick={() => void exportExcel()} className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-2 text-xs font-bold hover:bg-slate-50"><FileSpreadsheet className="h-4 w-4" />تصدير Excel</button>
              </div>
              {run.status === 'CONFIRMED' && canDisburse && (
                <div className="space-y-3 rounded-lg border border-indigo-200 bg-indigo-50/40 p-4">
                  <h4 className="font-black text-slate-900">تنفيذ الصرف</h4>
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                    {needCash && (
                      <label className="block text-xs font-bold text-slate-600">الصندوق النقدي (للمبلغ النقدي)
                        <select value={cashboxId} onChange={(e) => setCashboxId(e.target.value)} className={`${inputCls} mt-1`}>
                          <option value="">— اختر —</option>
                          {cashBoxes.map((b) => <option key={b.id} value={b.id}>{b.name} ({b.currency_code})</option>)}
                        </select>
                      </label>
                    )}
                    {needBank && (
                      <label className="block text-xs font-bold text-slate-600">الحساب البنكي (للتحويلات)
                        <select value={bankCashboxId} onChange={(e) => setBankCashboxId(e.target.value)} className={`${inputCls} mt-1`}>
                          <option value="">— اختر —</option>
                          {bankBoxes.map((b) => <option key={b.id} value={b.id}>{b.name} ({b.currency_code})</option>)}
                        </select>
                      </label>
                    )}
                    {rateNeeded && (
                      <label className="block text-xs font-bold text-slate-600">سعر صرف {run.currency_code} مقابل الدولار (للقيد)
                        <input type="number" min="0" value={rate} onChange={(e) => setRate(e.target.value)} className={`${inputCls} mt-1`} dir="ltr" />
                      </label>
                    )}
                  </div>
                  <button type="button" disabled={busy || (needCash && !cashboxId) || (needBank && !bankCashboxId)} onClick={() => void pay()}
                    className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 font-bold text-white hover:bg-indigo-700 disabled:opacity-60">
                    {busy && <Loader2 className="h-4 w-4 animate-spin" />}اعتماد الصرف
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
