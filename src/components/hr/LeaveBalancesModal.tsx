import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';
import { adjustLeaveBalance, getLeaveBalances, type LeaveBalanceRow } from '../../lib/api/payrollApi';
import { usePermissions } from '../../hooks/usePermissions';
import * as XLSX from 'xlsx';
import { LeaveImportModal } from './LeaveImportModal';
import { EmployeeLeaveLedgerModal } from './EmployeeLeaveLedgerModal';

type Props = { onClose: () => void };

/**
 * TASK 011: أرصدة الإجازات السنوية المحسوبة بقواعد HR (قراءة فقط).
 * لا تُحفظ ولا تُغيّر أي بيانات؛ تُحسب من تاريخ التعيين وقت الطلب.
 */
export const LeaveBalancesModal: React.FC<Props> = ({ onClose }) => {
  const { t } = useTranslation('salaries');
  const [year, setYear] = useState(() => new Date().getFullYear());
  const [rows, setRows] = useState<LeaveBalanceRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const { has } = usePermissions();
  const canAdjust = has('payroll.manage');
  const [reloadTick, setReloadTick] = useState(0);
  const [adjFor, setAdjFor] = useState<string | null>(null);
  const [adjDays, setAdjDays] = useState('');
  const [adjReason, setAdjReason] = useState('');
  const [adjBusy, setAdjBusy] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [ledgerFor, setLedgerFor] = useState<LeaveBalanceRow | null>(null);
  const [search, setSearch] = useState('');
  const [dept, setDept] = useState('');
  const [sortDir, setSortDir] = useState<'desc' | 'asc'>('desc');
  const [showOnly, setShowOnly] = useState<'all' | 'zero' | 'negative' | 'none' | 'has'>('all');

  const saveAdjust = async (employeeId: string) => {
    setAdjBusy(true);
    try {
      await adjustLeaveBalance({ employeeId, year, days: Number(adjDays), reason: adjReason.trim() || null });
      setAdjFor(null);
      setAdjDays('');
      setAdjReason('');
      setReloadTick((n) => n + 1);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذّرت التسوية');
    } finally {
      setAdjBusy(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    getLeaveBalances(year)
      .then((res) => {
        if (!cancelled) setRows(res.data.rows);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : t('leaveBalances.loadFailed'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [year, t, reloadTick]);

  const missing = rows.filter((r) => r.missingHireDate).length;
  const depts = [...new Set(rows.map((r) => r.department).filter((d): d is string => !!d))].sort();
  const q = search.trim().toLowerCase();
  const view = rows
    .filter((r) => (!dept || r.department === dept) && (!q || r.fullName.toLowerCase().includes(q) || r.employeeCode.toLowerCase().includes(q))
      && (showOnly === 'all' || (showOnly === 'none' ? !r.balanceStatus : showOnly === 'has' ? !!r.balanceStatus : showOnly === 'zero' ? r.remainingDays === 0 : (r.remainingDays ?? 0) < 0)))
    .sort((a, b) => ((a.remainingDays ?? -1e9) - (b.remainingDays ?? -1e9)) * (sortDir === 'desc' ? -1 : 1));
  const sum = (f: (r: LeaveBalanceRow) => number) => view.reduce((n, r) => n + f(r), 0);
  const esc = (v: unknown) => String(v ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c] as string));
  const printView = () => {
    const w = window.open('', '_blank', 'width=1000,height=800'); if (!w) return;
    const body = view.map((r) => `<tr><td>${esc(r.employeeCode)}</td><td>${esc(r.fullName)}</td><td>${esc(r.department)}</td><td>${r.days ?? ''}</td><td>${r.usedDays}</td><td${(r.remainingDays ?? 0) < 0 ? ' class="neg"' : ''}>${r.remainingDays ?? ''}</td></tr>`).join('');
    w.document.write(`<html dir="rtl"><head><meta charset="utf-8"><title>أرصدة الإجازات ${year}</title><style>body{font-family:Tahoma,Arial;font-size:12px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #999;padding:4px 6px;text-align:right}th{background:#eee}.neg{color:#c00;font-weight:bold}tfoot td{font-weight:bold;background:#f5f5f5}</style></head><body><h3>أرصدة الإجازات — ${year}</h3><table><thead><tr><th>الكود</th><th>الاسم</th><th>القسم</th><th>الاستحقاق</th><th>المستخدم</th><th>المتبقي</th></tr></thead><tbody>${body}</tbody><tfoot><tr><td colspan="3">الإجمالي (${view.length} موظف)</td><td>${sum((r) => r.days ?? 0)}</td><td>${sum((r) => r.usedDays)}</td><td>${sum((r) => r.remainingDays ?? 0)}</td></tr></tfoot></table></body></html>`);
    w.document.close(); w.focus(); w.print();
  };
  const exportXlsx = () => {
    const data = view.map((r) => ({ 'الكود': r.employeeCode, 'الاسم': r.fullName, 'القسم': r.department ?? '', 'الاستحقاق': r.days ?? '', 'المستخدم': r.usedDays, 'المتبقي': r.remainingDays ?? '' }));
    const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(data), 'أرصدة الإجازات'); XLSX.writeFile(wb, `leave-balances-${year}.xlsx`);
  };

  return (
    <div className="fixed inset-0 z-[1300] flex items-center justify-center bg-slate-950/55 p-4" dir="rtl">
      <div className="max-h-[90vh] w-full max-w-6xl overflow-y-auto rounded-xl bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <h3 className="text-base font-black text-slate-900">{t('leaveBalances.title')}</h3>
          <button type="button" onClick={onClose} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100">✕</button>
        </div>
        <div className="space-y-3 p-5">
          <div className="flex items-center gap-2 text-sm">
            <label className="font-bold text-slate-600">{t('leaveBalances.year')}</label>
            <input
              type="number"
              min={2000}
              max={2100}
              value={year}
              onChange={(e) => setYear(Number(e.target.value) || year)}
              className="w-24 rounded-lg border border-slate-300 px-2 py-1.5"
              dir="ltr"
            />
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="بحث بالاسم أو الكود" className="w-48 rounded-lg border border-slate-300 px-2 py-1.5" />
            <select value={dept} onChange={(e) => setDept(e.target.value)} className="rounded-lg border border-slate-300 px-2 py-1.5"><option value="">كل الأقسام</option>{depts.map((d) => <option key={d} value={d}>{d}</option>)}</select>
            <select value={showOnly} onChange={(e) => setShowOnly(e.target.value as 'all' | 'zero' | 'negative' | 'none' | 'has')} className="rounded-lg border border-slate-300 px-2 py-1.5"><option value="all">كل الأرصدة</option><option value="zero">الأرصدة الصفرية</option><option value="negative">الأرصدة السالبة</option><option value="has">لديهم رصيد مُدخل</option><option value="none">لم تُدخل أرصدتهم ({rows.filter((r) => !r.balanceStatus).length})</option></select>
            <button type="button" onClick={() => setSortDir((d) => (d === 'desc' ? 'asc' : 'desc'))} className="rounded-lg border px-2 py-1.5 text-xs font-bold">{sortDir === 'desc' ? 'الأكبر ← الأصغر' : 'الأصغر ← الأكبر'}</button>
            <button type="button" onClick={exportXlsx} className="rounded-lg border px-2 py-1.5 text-xs font-bold">Excel</button>
            <button type="button" onClick={printView} className="rounded-lg border px-2 py-1.5 text-xs font-bold">طباعة / PDF</button>
            {has('leave_balances.create') && <button type="button" onClick={() => setImportOpen(true)} className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white">استيراد أرصدة الإجازات</button>}
          </div>
          <p className="text-xs text-slate-500">{t('leaveBalances.hint')}</p>
          {missing > 0 && <p className="text-xs font-bold text-amber-700">{t('leaveBalances.missingHire', { count: missing })}</p>}
          {loading && <Loader2 className="h-4 w-4 animate-spin text-slate-400" />}
          {error && <p className="text-sm text-rose-600">{error}</p>}
          {!loading && !error && (
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-slate-600">
                <tr>
                  <th className="p-2 text-right">{t('leaveBalances.colEmployee')}</th>
                  <th className="p-2 text-right">{t('leaveBalances.colHire')}</th>
                  <th className="p-2 text-right">{t('leaveBalances.colDays')}</th>
                  <th className="p-2 text-right">{t('leaveBalances.colUsed')}</th>
                  <th className="p-2 text-right">{t('leaveBalances.colRemaining')}</th>
                  <th className="p-2 text-right">{t('leaveBalances.colUsable')}</th>
                  {canAdjust && <th className="p-2 text-right">تسوية</th>}
                </tr>
              </thead>
              <tbody>
                {view.map((r) => (
                  <tr key={r.employeeId} className="border-t border-slate-100">
                    <td className="p-2">
                      <span className="font-mono text-xs text-slate-500">{r.employeeCode}</span>{' '}
                      <button type="button" onClick={() => setLedgerFor(r)} className="font-bold text-indigo-800 hover:underline">{r.fullName}</button>{r.importedBalance && <span className="mr-1 rounded bg-indigo-50 px-1 text-[10px] text-indigo-600">مستورد</span>}{r.balanceStatus === 'PENDING' && <span className="mr-1 rounded bg-amber-50 px-1 text-[10px] text-amber-700">بانتظار الاعتماد</span>}{!r.balanceStatus && <span className="mr-1 rounded bg-slate-100 px-1 text-[10px] text-slate-500">لم يُدخل رصيده</span>}{!r.balanceStatus && has('leave_balances.create') && <button type="button" onClick={() => setLedgerFor(r)} className="mr-1 rounded border border-indigo-200 px-1 text-[10px] font-bold text-indigo-700">إضافة رصيد</button>}
                    </td>
                    <td className="p-2" dir="ltr">{r.hireDate ?? '—'}</td>
                    <td className="p-2 font-bold text-indigo-700">{r.days ?? '—'}</td>
                    <td className="p-2">{r.usedDays}</td>
                    <td className={`p-2 font-bold ${r.remainingDays !== null && r.remainingDays < 0 ? 'text-rose-600' : 'text-emerald-700'}`}>{r.remainingDays ?? '—'}</td>
                    <td className="p-2" dir="ltr">{r.usableFrom ?? '—'}</td>
                    {canAdjust && (
                      <td className="p-2">
                        {adjFor === r.employeeId ? (
                          <div className="flex flex-wrap items-center gap-1">
                            <input type="number" step="0.5" value={adjDays} onChange={(e) => setAdjDays(e.target.value)} placeholder="± أيام" className="w-20 rounded border border-slate-300 px-1.5 py-1 text-xs" dir="ltr" />
                            <input value={adjReason} onChange={(e) => setAdjReason(e.target.value)} placeholder="السبب" className="w-28 rounded border border-slate-300 px-1.5 py-1 text-xs" />
                            <button type="button" disabled={adjBusy || !Number(adjDays)} onClick={() => void saveAdjust(r.employeeId)} className="rounded bg-emerald-600 px-2 py-1 text-xs font-bold text-white disabled:opacity-50">حفظ</button>
                            <button type="button" onClick={() => setAdjFor(null)} className="rounded border px-2 py-1 text-xs">×</button>
                          </div>
                        ) : (
                          <button type="button" onClick={() => setAdjFor(r.employeeId)} className="rounded border border-indigo-200 bg-indigo-50 px-2 py-1 text-xs font-bold text-indigo-700">
                            تعديل الرصيد{r.adjustmentDays ? ` (${r.adjustmentDays > 0 ? '+' : ''}${r.adjustmentDays})` : ''}
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
              <tfoot className="border-t-2 bg-slate-50 font-black"><tr><td className="p-2">الإجمالي ({view.length} موظف)</td><td /><td className="p-2">{sum((r) => r.days ?? 0)}</td><td className="p-2">{sum((r) => r.usedDays)}</td><td className="p-2">{sum((r) => r.remainingDays ?? 0)}</td><td /></tr></tfoot>
            </table>
          )}
          {importOpen && <LeaveImportModal onClose={() => setImportOpen(false)} onChanged={() => setReloadTick((n) => n + 1)} />}
          {ledgerFor && <EmployeeLeaveLedgerModal employeeId={ledgerFor.employeeId} employeeName={ledgerFor.fullName} year={year} onClose={() => setLedgerFor(null)} onChanged={() => setReloadTick((n) => n + 1)} />}
        </div>
      </div>
    </div>
  );
};
