import React, { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { editEmployeeLeaveBalance, getEmployeeLeaveLedger, type EmployeeLeaveLedger } from '../../lib/api/payrollApi';
import { usePermissions } from '../../hooks/usePermissions';

const MONTHS = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
const CODE_AR: Record<string, string> = { ANNUAL: 'سنوية', CASUAL: 'عارضة', PERMITTED_ABSENCE: 'غياب بإذن', SICK: 'مرضية', MARRIAGE: 'زواج', COMP_LEAVE: 'بدل', MISSION_LEAVE: 'مأمورية' };
const ACTION_AR: Record<string, string> = { IMPORT: 'استيراد', APPROVE: 'اعتماد', EDIT: 'تعديل', ROLLBACK: 'تراجع', CARRY_FORWARD: 'ترحيل' };

/** تبويب «رصيد وسجل الإجازات» للموظف: الرصيد، الحركات المستوردة (شهر/سنة فقط)، الإجازات الجديدة، وسجل التغييرات. */
export const EmployeeLeaveLedgerModal: React.FC<{ employeeId: string; employeeName: string; year: number; onClose: () => void; onChanged?: () => void }> = ({ employeeId, employeeName, year, onClose, onChanged }) => {
  const { has } = usePermissions();
  const [data, setData] = useState<EmployeeLeaveLedger | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [edit, setEdit] = useState<{ c: string; a: string; k: string; reason: string } | null>(null);

  useEffect(() => {
    setError(null);
    getEmployeeLeaveLedger(employeeId, year).then((r) => setData(r.data)).catch((e) => setError(e instanceof Error ? e.message : 'تعذّر التحميل'));
  }, [employeeId, year, tick]);

  const s = data?.summary;
  return (
    <div className="fixed inset-0 z-[1400] flex items-center justify-center bg-slate-950/55 p-4" dir="rtl">
      <div className="max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-xl bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b px-5 py-4">
          <h3 className="text-base font-black text-slate-900">رصيد وسجل الإجازات — {employeeName} ({year})</h3>
          <button type="button" onClick={onClose} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100">✕</button>
        </div>
        <div className="space-y-4 p-5 text-sm">
          {!data && !error && <Loader2 className="h-4 w-4 animate-spin text-slate-400" />}
          {error && <p className="text-rose-600">{error}</p>}
          {s && (<>
            {!s.imported && <p className="rounded bg-amber-50 p-2 text-xs font-bold text-amber-800">{s.status === 'PENDING' ? 'رصيد مستورد بانتظار الاعتماد — لا يؤثر بالحسبة بعد.' : 'لا يوجد رصيد مستورد معتمد لهذه السنة (تُستخدم الحسبة النظامية).'}</p>}
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {[['رصيد مرحَّل', s.carriedAnnual], ['استحقاق سنوي', s.entitlementAnnual], ['استحقاق عارضة', s.entitlementCasual], ['تسويات', s.adjustments], ['إجمالي الاستحقاق', s.totalEntitlement], ['مستخدم سنوي', s.usedAnnual], ['مستخدم عارضة', s.usedCasual], ['المتبقي', s.remaining]].map(([k, v]) => (
                <div key={String(k)} className={`rounded-lg border p-2 ${k === 'المتبقي' ? (Number(v) < 0 ? 'border-rose-300 bg-rose-50' : 'border-emerald-300 bg-emerald-50') : 'border-slate-200'}`}>
                  <div className="text-[11px] text-slate-500">{k}</div><div className="text-lg font-black">{v}</div></div>))}
            </div>
            {s.approvalDate && <p className="text-xs text-slate-500">اعتُمد الرصيد بتاريخ {s.approvalDate.slice(0, 10)} — الحركات المستوردة تغطّي حتى {s.historyThrough?.slice(0, 10)}.</p>}
            {s.status && (
              <div>
                <h4 className="mb-1 font-black">الإجازات المستوردة (شهر وسنة فقط)</h4>
                <table className="w-full text-xs"><thead className="bg-slate-50"><tr><th className="p-1.5 text-right">الشهر</th><th className="p-1.5 text-right">سنوية</th><th className="p-1.5 text-right">عارضة</th></tr></thead>
                  <tbody>{MONTHS.map((m, i) => { const x = s.monthlyUsed[String(i + 1)]; if (!x || (!x.a && !x.c)) return null; return <tr key={m} className="border-t"><td className="p-1.5">{m} {year}</td><td className="p-1.5">{x.a}</td><td className="p-1.5">{x.c}</td></tr>; })}</tbody></table>
              </div>
            )}
            <div>
              <h4 className="mb-1 font-black">إجازات جديدة مسجَّلة بالنظام</h4>
              <table className="w-full text-xs"><thead className="bg-slate-50"><tr><th className="p-1.5 text-right">التاريخ</th><th className="p-1.5 text-right">النوع</th><th className="p-1.5 text-right">السبب</th><th className="p-1.5 text-right">اعتمدها</th><th className="p-1.5 text-right">أدخلها</th></tr></thead>
                <tbody>{data!.newLeaves.map((l) => <tr key={l.date} className="border-t"><td className="p-1.5" dir="ltr">{l.date}</td><td className="p-1.5">{CODE_AR[l.code] ?? l.code}</td><td className="p-1.5">{l.reason ?? '—'}</td><td className="p-1.5">{l.approved_by ? `${l.approved_by} (${l.approved_on ?? ''})` : '—'}</td><td className="p-1.5">{l.entered_by ?? '—'}</td></tr>)}
                  {data!.newLeaves.length === 0 && <tr><td colSpan={5} className="p-2 text-center text-slate-400">لا إجازات جديدة</td></tr>}</tbody></table>
            </div>
            {has('leave_balances.edit') && s.status && (
              <div className="rounded-lg border border-slate-200 p-3">
                {!edit ? <button type="button" onClick={() => setEdit({ c: String(s.carriedAnnual), a: String(s.entitlementAnnual), k: String(s.entitlementCasual), reason: '' })} className="rounded border border-indigo-200 bg-indigo-50 px-3 py-1 text-xs font-bold text-indigo-700">تعديل الرصيد</button> : (
                  <div className="flex flex-wrap items-end gap-2 text-xs">
                    {([['مرحَّل', 'c'], ['استحقاق سنوي', 'a'], ['استحقاق عارضة', 'k']] as const).map(([label, key]) => <label key={key}>{label}<input type="number" value={edit[key]} onChange={(e) => setEdit({ ...edit, [key]: e.target.value })} className="block w-24 rounded border px-1.5 py-1" dir="ltr" /></label>)}
                    <label className="grow">السبب (إلزامي)<input value={edit.reason} onChange={(e) => setEdit({ ...edit, reason: e.target.value })} className="block w-full rounded border px-1.5 py-1" /></label>
                    <button type="button" disabled={edit.reason.trim().length < 3} onClick={() => void editEmployeeLeaveBalance(employeeId, year, { carriedAnnual: Number(edit.c), entitlementAnnual: Number(edit.a), entitlementCasual: Number(edit.k), reason: edit.reason.trim() }).then(() => { setEdit(null); setTick((n) => n + 1); onChanged?.(); }).catch((e) => setError(e instanceof Error ? e.message : 'تعذّر الحفظ'))} className="rounded bg-emerald-600 px-3 py-1 font-bold text-white disabled:opacity-50">حفظ</button>
                    <button type="button" onClick={() => setEdit(null)} className="rounded border px-2 py-1">إلغاء</button>
                  </div>)}
              </div>
            )}
            <div>
              <h4 className="mb-1 font-black">سجل التغييرات</h4>
              <table className="w-full text-xs"><thead className="bg-slate-50"><tr><th className="p-1.5 text-right">العملية</th><th className="p-1.5 text-right">قبل</th><th className="p-1.5 text-right">بعد</th><th className="p-1.5 text-right">المستخدم</th><th className="p-1.5 text-right">التاريخ</th><th className="p-1.5 text-right">السبب</th></tr></thead>
                <tbody>{data!.audit.map((a, i) => <tr key={i} className="border-t"><td className="p-1.5">{ACTION_AR[a.action] ?? a.action}</td><td className="p-1.5">{a.previous_balance ?? '—'}</td><td className="p-1.5">{a.new_balance ?? '—'}</td><td className="p-1.5">{a.by_user ?? '—'}</td><td className="p-1.5" dir="ltr">{a.created_at.slice(0, 16).replace('T', ' ')}</td><td className="p-1.5">{a.reason ?? '—'}</td></tr>)}</tbody></table>
            </div>
          </>)}
        </div>
      </div>
    </div>
  );
};
