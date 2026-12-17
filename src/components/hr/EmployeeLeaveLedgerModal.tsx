import React, { useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { addEmployeeLeaveBalance, editEmployeeLeaveBalance, getEmployeeLeaveLedger, type EmployeeLeaveLedger } from '../../lib/api/payrollApi';
import { usePermissions } from '../../hooks/usePermissions';

const MONTHS = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر'];
const CODE_AR: Record<string, string> = { ANNUAL: 'سنوية', CASUAL: 'عارضة', PERMITTED_ABSENCE: 'غياب بإذن', SICK: 'مرضية', MARRIAGE: 'زواج', COMP_LEAVE: 'بدل', MISSION_LEAVE: 'مأمورية' };
const ACTION_AR: Record<string, string> = { IMPORT: 'استيراد', APPROVE: 'اعتماد', EDIT: 'تعديل', ROLLBACK: 'تراجع', CARRY_FORWARD: 'ترحيل', MANUAL_ADD: 'إضافة يدوية' };

type FormState = { carried: string; entA: string; entC: string; through: string; reason: string; monthly: Array<{ a: string; c: string }> };
const emptyForm = (year: number): FormState => ({ carried: '0', entA: '0', entC: '0', through: '', reason: '', monthly: Array.from({ length: 12 }, () => ({ a: '', c: '' })) });

/** نموذج إضافة/تعديل رصيد: المرحَّل + الاستحقاق + المستخدم سابقاً حسب الشهر + تاريخ التغطية (يحدده المستخدم) + السبب. */
const BalanceForm: React.FC<{ year: number; initial: FormState; mode: 'add' | 'edit'; onSubmit: (f: FormState) => Promise<void>; onCancel?: () => void }> = ({ year, initial, mode, onSubmit, onCancel }) => {
  const [f, setF] = useState<FormState>(initial);
  const [busy, setBusy] = useState(false);
  const num = (v: string) => (v.trim() === '' ? 0 : Number(v));
  const usedA = f.monthly.reduce((n, m) => n + num(m.a), 0), usedC = f.monthly.reduce((n, m) => n + num(m.c), 0);
  const remaining = num(f.carried) + num(f.entA) + num(f.entC) - usedA - usedC;
  const ok = f.reason.trim().length >= 3 && /^\d{4}-\d{2}-\d{2}$/.test(f.through);
  const inp = 'block w-24 rounded border px-1.5 py-1';
  return (
    <div className="space-y-3 rounded-lg border border-indigo-200 bg-indigo-50/40 p-3 text-xs">
      <div className="flex flex-wrap items-end gap-2">
        <label>رصيد مرحَّل من {year - 1}<input type="number" step="0.5" value={f.carried} onChange={(e) => setF({ ...f, carried: e.target.value })} className={inp} dir="ltr" /></label>
        <label>استحقاق سنوي {year}<input type="number" step="0.5" min="0" value={f.entA} onChange={(e) => setF({ ...f, entA: e.target.value })} className={inp} dir="ltr" /></label>
        <label>استحقاق عارضة<input type="number" step="0.5" min="0" value={f.entC} onChange={(e) => setF({ ...f, entC: e.target.value })} className={inp} dir="ltr" /></label>
        <label>الحركات المدخلة تغطّي حتى<input type="date" value={f.through} onChange={(e) => setF({ ...f, through: e.target.value })} className="block rounded border px-1.5 py-1" dir="ltr" /></label>
      </div>
      <div>
        <div className="mb-1 font-bold text-slate-700">المستخدم سابقاً حسب الشهر (أيام)</div>
        <div className="grid grid-cols-3 gap-x-4 gap-y-1 sm:grid-cols-4">
          {MONTHS.map((m, i) => (
            <div key={m} className="flex items-center gap-1"><span className="w-14 text-slate-500">{m}</span>
              <input type="number" min="0" step="0.5" placeholder="س" title="سنوية" value={f.monthly[i]!.a} onChange={(e) => setF({ ...f, monthly: f.monthly.map((x, j) => (j === i ? { ...x, a: e.target.value } : x)) })} className="w-12 rounded border px-1 py-0.5" dir="ltr" />
              <input type="number" min="0" step="0.5" placeholder="ع" title="عارضة" value={f.monthly[i]!.c} onChange={(e) => setF({ ...f, monthly: f.monthly.map((x, j) => (j === i ? { ...x, c: e.target.value } : x)) })} className="w-12 rounded border px-1 py-0.5" dir="ltr" /></div>
          ))}
        </div>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="grow">السبب / المصدر (إلزامي)<input value={f.reason} onChange={(e) => setF({ ...f, reason: e.target.value })} className="block w-full rounded border px-1.5 py-1" /></label>
        <span className={`font-black ${remaining < 0 ? 'text-rose-600' : 'text-emerald-700'}`}>المتبقي: {remaining}</span>
        <button type="button" disabled={!ok || busy} onClick={() => { setBusy(true); void onSubmit(f).finally(() => setBusy(false)); }} className="rounded bg-emerald-600 px-3 py-1.5 font-bold text-white disabled:opacity-50">{mode === 'add' ? 'حفظ الرصيد' : 'حفظ التعديل'}</button>
        {onCancel && <button type="button" onClick={onCancel} className="rounded border px-2 py-1.5">إلغاء</button>}
      </div>
      {mode === 'edit' && <p className="text-slate-500">تعديل الأشهر يستبدل الحركات الشهرية المخزَّنة بالقيم المعروضة.</p>}
    </div>
  );
};

const toBody = (f: FormState) => ({
  carriedAnnual: Number(f.carried) || 0, entitlementAnnual: Number(f.entA) || 0, entitlementCasual: Number(f.entC) || 0, historyThrough: f.through, reason: f.reason.trim(),
  monthlyUsed: Object.fromEntries(f.monthly.map((m, i) => [String(i + 1), { a: Number(m.a) || 0, c: Number(m.c) || 0 }])),
});

/** محتوى «رصيد وسجل الإجازات» للموظف — يُستخدم داخل نافذة أو كتبويب ببروفايل الموظف. */
export const EmployeeLeaveLedgerPanel: React.FC<{ employeeId: string; year: number; onChanged?: () => void }> = ({ employeeId, year, onChanged }) => {
  const { has } = usePermissions();
  const [data, setData] = useState<EmployeeLeaveLedger | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [mode, setMode] = useState<'view' | 'add' | 'edit'>('view');

  useEffect(() => {
    setError(null);
    getEmployeeLeaveLedger(employeeId, year).then((r) => setData(r.data)).catch((e) => setError(e instanceof Error ? e.message : 'تعذّر التحميل'));
  }, [employeeId, year, tick]);

  const s = data?.summary;
  const done = () => { setMode('view'); setTick((n) => n + 1); onChanged?.(); };
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : 'تعذّر الحفظ');
  const editInitial = (): FormState => ({ carried: String(s!.carriedAnnual), entA: String(s!.entitlementAnnual), entC: String(s!.entitlementCasual), through: s!.historyThrough?.slice(0, 10) ?? '', reason: '',
    monthly: Array.from({ length: 12 }, (_, i) => { const x = s!.monthlyUsed[String(i + 1)]; return { a: x?.a ? String(x.a) : '', c: x?.c ? String(x.c) : '' }; }) });

  return (
    <div className="space-y-4 text-sm">
      {!data && !error && <Loader2 className="h-4 w-4 animate-spin text-slate-400" />}
      {error && <p className="text-rose-600">{error}</p>}
      {s && (<>
        {!s.status && <div className="flex items-center gap-3 rounded bg-amber-50 p-2 text-xs font-bold text-amber-800"><span>لم يُدخَل رصيد لهذا الموظف في {year} (تُستخدم الحسبة النظامية).</span>
          {has('leave_balances.create') && mode !== 'add' && <button type="button" onClick={() => setMode('add')} className="rounded bg-indigo-600 px-3 py-1 text-white">إضافة رصيد</button>}</div>}
        {s.status === 'PENDING' && <p className="rounded bg-amber-50 p-2 text-xs font-bold text-amber-800">رصيد بانتظار الاعتماد — لا يؤثر بالحسبة بعد.</p>}
        {mode === 'add' && <BalanceForm year={year} mode="add" initial={emptyForm(year)} onCancel={() => setMode('view')} onSubmit={(f) => addEmployeeLeaveBalance(employeeId, year, toBody(f)).then(done).catch(fail)} />}
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {[['رصيد مرحَّل', s.carriedAnnual], ['استحقاق سنوي', s.entitlementAnnual], ['استحقاق عارضة', s.entitlementCasual], ['تسويات', s.adjustments], ['إجمالي الاستحقاق', s.totalEntitlement], ['مستخدم سنوي', s.usedAnnual], ['مستخدم عارضة', s.usedCasual], ['المتبقي', s.remaining]].map(([k, v]) => (
            <div key={String(k)} className={`rounded-lg border p-2 ${k === 'المتبقي' ? (Number(v) < 0 ? 'border-rose-300 bg-rose-50' : 'border-emerald-300 bg-emerald-50') : 'border-slate-200'}`}>
              <div className="text-[11px] text-slate-500">{k}</div><div className="text-lg font-black">{v}</div></div>))}
        </div>
        {s.approvalDate && <p className="text-xs text-slate-500">اعتُمد الرصيد بتاريخ {s.approvalDate.slice(0, 10)} — الحركات المستوردة تغطّي حتى {s.historyThrough?.slice(0, 10)}.</p>}
        {s.status && (
          <div>
            <h4 className="mb-1 font-black">الإجازات المستوردة / المدخلة (شهر وسنة فقط)</h4>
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
        {has('leave_balances.edit') && s.status && (mode === 'edit'
          ? <BalanceForm year={year} mode="edit" initial={editInitial()} onCancel={() => setMode('view')} onSubmit={(f) => editEmployeeLeaveBalance(employeeId, year, toBody(f)).then(done).catch(fail)} />
          : <button type="button" onClick={() => setMode('edit')} className="rounded border border-indigo-200 bg-indigo-50 px-3 py-1 text-xs font-bold text-indigo-700">تعديل الرصيد</button>)}
        <div>
          <h4 className="mb-1 font-black">سجل التغييرات</h4>
          <table className="w-full text-xs"><thead className="bg-slate-50"><tr><th className="p-1.5 text-right">العملية</th><th className="p-1.5 text-right">قبل</th><th className="p-1.5 text-right">بعد</th><th className="p-1.5 text-right">المستخدم</th><th className="p-1.5 text-right">التاريخ</th><th className="p-1.5 text-right">السبب</th></tr></thead>
            <tbody>{data!.audit.map((a, i) => <tr key={i} className="border-t"><td className="p-1.5">{ACTION_AR[a.action] ?? a.action}</td><td className="p-1.5">{a.previous_balance ?? '—'}</td><td className="p-1.5">{a.new_balance ?? '—'}</td><td className="p-1.5">{a.by_user ?? '—'}</td><td className="p-1.5" dir="ltr">{a.created_at.slice(0, 16).replace('T', ' ')}</td><td className="p-1.5">{a.reason ?? '—'}</td></tr>)}</tbody></table>
        </div>
      </>)}
    </div>
  );
};

export const EmployeeLeaveLedgerModal: React.FC<{ employeeId: string; employeeName: string; year: number; onClose: () => void; onChanged?: () => void }> = ({ employeeId, employeeName, year, onClose, onChanged }) => (
  <div className="fixed inset-0 z-[1400] flex items-center justify-center bg-slate-950/55 p-4" dir="rtl">
    <div className="max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-xl bg-white shadow-2xl">
      <div className="flex items-center justify-between border-b px-5 py-4">
        <h3 className="text-base font-black text-slate-900">رصيد وسجل الإجازات — {employeeName} ({year})</h3>
        <button type="button" onClick={onClose} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100">✕</button>
      </div>
      <div className="p-5"><EmployeeLeaveLedgerPanel employeeId={employeeId} year={year} onChanged={onChanged} /></div>
    </div>
  </div>
);
