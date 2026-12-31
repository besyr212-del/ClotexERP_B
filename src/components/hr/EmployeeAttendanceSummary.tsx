import React, { useEffect, useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import { FileSpreadsheet, FileText, Loader2, Printer, Search } from 'lucide-react';
import { listPayrollEmployees, type PayrollEmployeeDto } from '../../lib/api/payrollApi';
import { getEmployeePeriodSummary, type EmployeePeriodSummaryDto } from '../../lib/api/attendanceApi';
import { exportPrintHtmlToPdf, openDocumentPrintWindow } from '../../lib/printing/documentPrint';
import { useToast } from '../NonBlockingToast';
import { DateInput } from '../common/DateInput';
import { todayYmd } from '../../lib/businessDate';

const inputCls = 'w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500';
const money = (n: number) => n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const STATUS_LABEL: Record<string, string> = {
  UNAUTH_ABSENCE: 'غ — غياب بدون إذن', ANNUAL: 'س — سنوية', CASUAL: 'ع — عارضة', SICK: 'م — مرضية', MARRIAGE: 'ز — زواج', PERMITTED_ABSENCE: 'ج — غياب بإذن',
  BAN: 'حظر', COMP_LEAVE: 'إجازة بدل', MISSION_LEAVE: 'إجازة مأمورية', OFFICIAL_HOLIDAY: 'إجازة رسمية', REST: 'راحة', MISSION: 'مأمورية',
};
const monthStart = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-01`; };
const today = () => todayYmd();

function cardsOf(d: EmployeePeriodSummaryDto): Array<[string, string]> {
  const c = d.cards;
  const ccy = d.currency ? ` ${d.currency}` : '';
  return [
    ['أيام الحضور', String(c.daysPresent)], ['إجمالي الساعات', String(c.totalHours)], ['ساعات الإضافي', String(c.overtimeHours)],
    ['قيمة الإضافي', `${money(c.overtimeAmount)}${ccy}`], ['التأخير (د)', String(c.lateMinutes)], ['الإذن (د)', String(c.permissionMinutes)],
    ['إجازات مستخدمة', String(c.leaveUsed)], ['إجازات متبقية', c.leaveRemaining == null ? '—' : String(c.leaveRemaining)],
    ['غياب بدون إذن (أيام)', String(c.unauthorizedAbsenceDays)], ['خصم أجر أيام الغياب', `${money(c.absenceWageDeduction)}${ccy}`],
    ['الجزاءات', `${money(c.penaltyDeduction)}${ccy}`], ['خصم نصف الأجر', `${money(c.halfPayDeduction)}${ccy}`],
  ];
}

function buildHtml(d: EmployeePeriodSummaryDto): string {
  const ccy = d.currency ? ` (${d.currency})` : '';
  const cards = cardsOf(d).map(([k, v]) => `<div class="c"><div class="k">${esc(k)}</div><div class="v">${esc(v)}</div></div>`).join('');
  const daily = d.daily.map((r) => `<tr><td>${r.date}</td><td>${r.checkIn ?? ''}</td><td>${r.checkOut ?? ''}</td><td>${r.hours}</td><td>${r.late}</td><td>${r.permission}</td><td>${r.overtimeHours || ''}</td><td>${esc(r.status ? STATUS_LABEL[r.status] ?? r.status : '')}</td><td>${esc(r.note ?? '')}</td></tr>`).join('');
  const months = d.months.map((m) => `<tr><td>${m.year}-${String(m.month).padStart(2, '0')}</td><td>${m.daysPresent}</td><td>${m.unauthorizedDays}</td><td>${money(m.absenceWage)}</td><td>${money(m.penalty)}</td><td>${money(m.overtimeAmount)}</td></tr>`).join('');
  return `<!DOCTYPE html><html dir="rtl" lang="ar"><head><meta charset="UTF-8"><title>كشف حضور ${esc(d.employee.name)}</title><style>
    body{font-family:Tahoma,Arial,sans-serif;font-size:12px;color:#111;margin:18px}h1{font-size:18px;margin:0 0 4px}.sub{color:#555;margin-bottom:10px}
    .g{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin:10px 0}.c{border:1px solid #cbd5e1;border-radius:6px;padding:6px}.k{color:#64748b;font-size:11px}.v{font-weight:700;font-size:14px}
    table{width:100%;border-collapse:collapse;margin:8px 0}th,td{border:1px solid #cbd5e1;padding:3px 6px;text-align:right}th{background:#f1f5f9}h2{font-size:14px;margin:14px 0 4px}
    @page{size:A4;margin:12mm}</style></head><body>
    <h1>كشف الحضور والانصراف — ${esc(d.employee.name)}</h1>
    <div class="sub">الكود: ${esc(d.employee.code)} — القسم: ${esc(d.employee.department ?? '—')} — الرقم الوطني: ${esc(d.employee.nationalId ?? '—')} — العمر: ${d.employee.age ?? '—'} — الفترة: ${d.from} إلى ${d.to}${d.currency ? ` — العملة: ${esc(d.currency)}` : ''}</div>
    <div class="g">${cards}</div>
    <h2>التفصيل الشهري (الغياب والجزاء بترتيب الشهر كاملاً)</h2>
    <table><thead><tr><th>الشهر</th><th>أيام الحضور</th><th>غياب بدون إذن</th><th>خصم أجر الغياب${ccy}</th><th>الجزاء${ccy}</th><th>قيمة الإضافي${ccy}</th></tr></thead><tbody>${months}</tbody></table>
    <h2>السجل اليومي</h2>
    <table><thead><tr><th>التاريخ</th><th>حضور</th><th>انصراف</th><th>ساعات</th><th>تأخير</th><th>إذن</th><th>إضافي</th><th>الحالة</th><th>ملاحظة</th></tr></thead><tbody>${daily}</tbody></table>
    </body></html>`;
}

/** ملخص حضور موظف لفترة: بحث بالاسم أو الكود، بطاقات، تصدير Excel وPDF وطباعة. */
export const EmployeeAttendanceSummary: React.FC = () => {
  const { showToast } = useToast();
  const [employees, setEmployees] = useState<PayrollEmployeeDto[]>([]);
  const [q, setQ] = useState('');
  const [employeeId, setEmployeeId] = useState('');
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [data, setData] = useState<EmployeePeriodSummaryDto | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => { void listPayrollEmployees({}).then((r) => setEmployees(r.data)).catch(() => setEmployees([])); }, []);
  const matches = useMemo(() => {
    const s = q.trim().toLowerCase();
    return s ? employees.filter((e) => e.full_name.toLowerCase().includes(s) || e.employee_code.toLowerCase().includes(s)) : employees;
  }, [employees, q]);

  const load = async () => {
    if (!employeeId) { showToast({ type: 'warning', message: 'اختر موظفاً' }); return; }
    setLoading(true);
    try { setData((await getEmployeePeriodSummary(employeeId, from, to)).data); }
    catch (e) { setData(null); showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تحميل الملخص' }); }
    finally { setLoading(false); }
  };

  const exportExcel = () => {
    if (!data) return;
    const ccy = data.currency ? ` (${data.currency})` : '';
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
      ['الموظف', data.employee.name], ['الكود', data.employee.code], ['العملة', data.currency ?? ''], ['الفترة', `${data.from} → ${data.to}`], [], ...cardsOf(data),
    ]), 'الملخص');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
      ['الشهر', 'أيام الحضور', 'غياب بدون إذن', `خصم أجر الغياب${ccy}`, `الجزاء${ccy}`, `قيمة الإضافي${ccy}`],
      ...data.months.map((m) => [`${m.year}-${String(m.month).padStart(2, '0')}`, m.daysPresent, m.unauthorizedDays, m.absenceWage, m.penalty, m.overtimeAmount]),
    ]), 'الأشهر');
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([
      ['التاريخ', 'حضور', 'انصراف', 'ساعات', 'تأخير', 'إذن', 'إضافي', 'الحالة', 'ملاحظة'],
      ...data.daily.map((r) => [r.date, r.checkIn ?? '', r.checkOut ?? '', r.hours, r.late, r.permission, r.overtimeHours, r.status ? STATUS_LABEL[r.status] ?? r.status : '', r.note ?? '']),
    ]), 'اليومي');
    XLSX.writeFile(wb, `attendance-${data.employee.code}-${data.from}_${data.to}.xlsx`);
  };
  const exportPdf = async () => {
    if (!data) return;
    try { await exportPrintHtmlToPdf(buildHtml(data), `attendance-${data.employee.code}-${data.from}`); }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تصدير PDF' }); }
  };
  const print = () => { if (data && !openDocumentPrintWindow(buildHtml(data), `كشف حضور ${data.employee.name}`)) showToast({ type: 'warning', message: 'اسمح بالنوافذ المنبثقة للطباعة' }); };

  return (
    <section className="space-y-4 rounded-xl border border-slate-200 bg-white p-5 shadow-sm">
      <div>
        <h3 className="font-bold text-slate-900">ملخص حضور موظف لفترة</h3>
        <p className="mt-1 text-xs text-slate-500">ابحث بالاسم أو كود الموظف، اختر الفترة، ثم اعرض البطاقات أو صدّر/اطبع الكشف. الجزاء المتدرّج يُحسب بترتيب الغياب داخل الشهر الميلادي كاملاً.</p>
      </div>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-[repeat(auto-fill,minmax(max(9rem,18.5%),1fr))]">
        <label className="relative block text-xs font-bold text-slate-600 md:col-span-2">بحث (اسم أو كود)
          <Search className="pointer-events-none absolute end-3 top-8 h-4 w-4 text-slate-400" />
          <input value={q} onChange={(e) => setQ(e.target.value)} className={`${inputCls} mt-1`} placeholder="اكتب جزءاً من الاسم أو الكود" />
        </label>
        <label className="block text-xs font-bold text-slate-600">الموظف
          <select value={employeeId} onChange={(e) => setEmployeeId(e.target.value)} className={`${inputCls} mt-1 bg-white`}>
            <option value="">— اختر ({matches.length}) —</option>
            {matches.slice(0, 300).map((e) => <option key={e.id} value={e.id}>{e.full_name} ({e.employee_code})</option>)}
          </select>
        </label>
        <label className="block text-xs font-bold text-slate-600">من<DateInput value={from} onChange={(e) => setFrom(e.target.value)} className={`${inputCls} mt-1`} /></label>
        <label className="block text-xs font-bold text-slate-600">إلى<DateInput value={to} onChange={(e) => setTo(e.target.value)} className={`${inputCls} mt-1`} /></label>
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={() => void load()} disabled={loading} className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-bold text-white hover:bg-indigo-700 disabled:opacity-60">
          {loading && <Loader2 className="h-4 w-4 animate-spin" />}عرض الملخص
        </button>
        {data && (
          <>
            <button type="button" onClick={exportExcel} className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50"><FileSpreadsheet className="h-4 w-4" />Excel</button>
            <button type="button" onClick={() => void exportPdf()} className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50"><FileText className="h-4 w-4" />PDF</button>
            <button type="button" onClick={print} className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-3 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50"><Printer className="h-4 w-4" />طباعة كشف الحضور</button>
          </>
        )}
      </div>
      {data && (
        <>
          <div className="text-sm font-bold text-slate-800">{data.employee.name} — {data.employee.code}{data.employee.age != null ? ` — ${data.employee.age} سنة` : ''}</div>
          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            {cardsOf(data).map(([k, v]) => (
              <div key={k} className="rounded-lg border border-slate-200 bg-slate-50 p-3">
                <div className="text-xs text-slate-500">{k}</div>
                <div className="text-lg font-black text-slate-900">{v}</div>
              </div>
            ))}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-xs"><tr><th className="p-2 text-start">الشهر</th><th className="p-2">أيام الحضور</th><th className="p-2">غياب بدون إذن</th><th className="p-2">خصم أجر الغياب</th><th className="p-2">الجزاء</th><th className="p-2">قيمة الإضافي</th></tr></thead>
              <tbody>{data.months.map((m) => (
                <tr key={`${m.year}-${m.month}`} className="border-t"><td className="p-2">{m.year}-{String(m.month).padStart(2, '0')}</td><td className="p-2 text-center">{m.daysPresent}</td><td className="p-2 text-center">{m.unauthorizedDays}</td><td className="p-2 text-center">{money(m.absenceWage)}</td><td className="p-2 text-center">{money(m.penalty)}</td><td className="p-2 text-center">{money(m.overtimeAmount)}</td></tr>
              ))}</tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
};
