import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import type { ShiftTypeDto } from '../../lib/api/attendanceApi';
import type { PayrollEmployeeDto } from '../../lib/api/payrollApi';
import {
  addEgyptShifts, assignShift, changeShiftSchedule, confirmSinglePunch, getAttendanceDecisions, getShiftSchedules, setDayShift, type DecisionDay, type ShiftSchedule,
} from '../../lib/api/egyptPayrollApi';
import { todayYmd } from '../../lib/businessDate';
import { DateInput } from '../common/DateInput';
import { useToast } from '../NonBlockingToast';

const inputCls = 'mt-1 w-full min-h-10 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-normal';
const labelCls = 'block text-xs font-bold text-slate-600';
const btnCls = 'inline-flex min-h-10 items-center justify-center gap-2 rounded-lg bg-indigo-600 px-4 text-sm font-bold text-white hover:bg-indigo-700 disabled:opacity-60';
const lightBtn = 'inline-flex min-h-9 items-center justify-center gap-2 rounded-lg border border-slate-200 bg-white px-3 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-60';

function useAction() {
  const { showToast } = useToast();
  const [busy, setBusy] = useState(false);
  const run = async (job: () => Promise<string>, after: () => Promise<unknown> | void) => {
    setBusy(true);
    try { const message = await job(); await after(); showToast({ type: 'success', message }); return true; }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر الحفظ' }); return false; }
    finally { setBusy(false); }
  };
  return { busy, run };
}

/** C-099: ورديات مصر الجاهزة، تغيير الدوام من تاريخ، وتعيين وردية لمجموعة. لا يظهر لبقية الفروع. */
export const EgyptShiftTools: React.FC<{ shifts: ShiftTypeDto[]; employees: PayrollEmployeeDto[]; onChanged: () => Promise<unknown> | void }> = ({ shifts, employees, onChanged }) => {
  const { busy, run } = useAction();
  const [data, setData] = useState<{ egypt: boolean; schedules: ShiftSchedule[] } | null>(null);
  const [sch, setSch] = useState({ id: '', from: todayYmd(), start: '', end: '' });
  const [asg, setAsg] = useState({ id: '', from: todayYmd(), to: todayYmd() });
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [q, setQ] = useState('');
  const [department, setDepartment] = useState('');

  const load = useCallback(async () => { try { setData((await getShiftSchedules()).data); } catch { setData(null); } }, []);
  useEffect(() => { void load(); }, [load]);
  const active = useMemo(() => employees.filter((e) => e.is_active !== false), [employees]);
  const departments = useMemo(() => [...new Set(active.map((e) => e.department).filter((d): d is string => Boolean(d)))].sort(), [active]);
  const shown = active.filter((e) => (!department || e.department === department) && (!q.trim() || `${e.full_name} ${e.employee_code}`.includes(q.trim())));

  if (!data?.egypt) return null;
  const refresh = async () => { await load(); await onChanged(); };
  const shiftOptions = <><option value="">اختر الوردية</option>{shifts.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</>;

  return (
    <div className="space-y-4 border-t border-slate-200 pt-4" data-testid="egypt-shift-tools">
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" disabled={busy} className={btnCls} onClick={() => void run(async () => { const r = await addEgyptShifts(); return r.data.added.length ? `أُضيفت: ${r.data.added.join('، ')}` : 'ورديات مصر موجودة مسبقاً'; }, refresh)}>
          {busy && <Loader2 className="h-4 w-4 animate-spin" />}إضافة ورديات مصر
        </button>
        <span className="text-xs text-slate-500">الأولى والثانية والليل والإدارة. الموجود منها لا يتغير.</span>
      </div>

      <section className="space-y-2">
        <h4 className="text-sm font-black text-slate-900">تغيير دوام وردية من تاريخ</h4>
        <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-5">
          <label className={labelCls}>الوردية<select value={sch.id} className={inputCls} onChange={(e) => { const s = shifts.find((x) => x.id === e.target.value); setSch({ ...sch, id: e.target.value, start: s?.start_time.slice(0, 5) ?? '', end: s?.end_time.slice(0, 5) ?? '' }); }}>{shiftOptions}</select></label>
          <label className={labelCls}>من تاريخ<DateInput value={sch.from} onChange={(e) => setSch({ ...sch, from: e.target.value })} className={inputCls} /></label>
          <label className={labelCls}>البداية<input type="time" value={sch.start} onChange={(e) => setSch({ ...sch, start: e.target.value })} className={inputCls} /></label>
          <label className={labelCls}>النهاية<input type="time" value={sch.end} onChange={(e) => setSch({ ...sch, end: e.target.value })} className={inputCls} /></label>
          <button type="button" disabled={busy || !sch.id || !sch.from || !sch.start || !sch.end} className={btnCls} onClick={() => void run(async () => { await changeShiftSchedule(sch.id, { effectiveFrom: sch.from, startTime: sch.start, endTime: sch.end }); return 'تغيّر الدوام من هذا التاريخ، والأيام قبله كما هي'; }, refresh)}>حفظ</button>
        </div>
        {data.schedules.length > 0 && (
          <ul className="space-y-1 text-xs text-slate-600">
            {data.schedules.map((s) => <li key={`${s.shift_type_id}-${s.effective_from}`}>{shifts.find((x) => x.id === s.shift_type_id)?.name ?? '—'}: من <b dir="ltr">{s.effective_from}</b> الدوام <b dir="ltr">{s.start_time.slice(0, 5)} - {s.end_time.slice(0, 5)}</b></li>)}
          </ul>
        )}
      </section>

      <section className="space-y-2">
        <h4 className="text-sm font-black text-slate-900">تعيين وردية لمجموعة</h4>
        <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-3">
          <label className={labelCls}>الوردية<select value={asg.id} onChange={(e) => setAsg({ ...asg, id: e.target.value })} className={inputCls}>{shiftOptions}</select></label>
          <label className={labelCls}>من<DateInput value={asg.from} onChange={(e) => setAsg({ ...asg, from: e.target.value })} className={inputCls} /></label>
          <label className={labelCls}>إلى<DateInput value={asg.to} onChange={(e) => setAsg({ ...asg, to: e.target.value })} className={inputCls} /></label>
          <label className={labelCls}>القسم<select value={department} onChange={(e) => setDepartment(e.target.value)} className={inputCls}><option value="">كل الأقسام</option>{departments.map((d) => <option key={d} value={d}>{d}</option>)}</select></label>
          <label className={labelCls}>بحث<input value={q} onChange={(e) => setQ(e.target.value)} placeholder="الاسم أو الكود" className={inputCls} /></label>
          <button type="button" className={lightBtn} onClick={() => setPicked((p) => { const all = shown.length > 0 && shown.every((e) => p.has(e.id)); const n = new Set(p); for (const e of shown) { if (all) n.delete(e.id); else n.add(e.id); } return n; })}>تحديد الظاهرين أو إلغاؤهم ({shown.length})</button>
        </div>
        <ul className="grid max-h-56 grid-cols-1 gap-1 overflow-y-auto rounded-lg border border-slate-200 p-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
          {shown.map((e) => (
            <li key={e.id}><label className="flex min-h-9 items-center gap-2"><input type="checkbox" checked={picked.has(e.id)} onChange={() => setPicked((p) => { const n = new Set(p); if (!n.delete(e.id)) n.add(e.id); return n; })} className="h-4 w-4 accent-indigo-600" />{e.full_name} <span className="text-xs text-slate-400" dir="ltr">{e.employee_code}</span></label></li>
          ))}
        </ul>
        <button type="button" disabled={busy || !asg.id || !asg.from || !asg.to || picked.size === 0} className={btnCls} onClick={() => void run(async () => { const r = await assignShift({ employeeIds: [...picked], shiftTypeId: asg.id, from: asg.from, to: asg.to }); setPicked(new Set()); return `عُيّنت الوردية لـ ${r.data.assigned} موظف`; }, refresh)}>تعيين للمحددين ({picked.size})</button>
      </section>
    </div>
  );
};

/** C-100 وC-101: «أيام بدها قرار»: وردية غير واضحة، أو بصمة واحدة لموظف له بدل انتقال لليوم. */
export const AttendanceDecisionsPanel: React.FC<{ shifts: ShiftTypeDto[]; refreshKey: number; onChanged: () => void }> = ({ shifts, refreshKey, onChanged }) => {
  const { busy, run } = useAction();
  const [period, setPeriod] = useState(todayYmd().slice(0, 7));
  const [data, setData] = useState<{ active: boolean; shifts: DecisionDay[]; singlePunches: DecisionDay[] } | null>(null);
  const [choice, setChoice] = useState<Record<string, string>>({});
  const load = useCallback(async () => {
    const [y, m] = period.split('-').map(Number);
    if (!y || !m) return;
    try { setData((await getAttendanceDecisions(y, m)).data); } catch { setData(null); }
  }, [period]);
  useEffect(() => { void load(); }, [load, refreshKey]);
  const [egypt, setEgypt] = useState(false);
  useEffect(() => { void getShiftSchedules().then((r) => setEgypt(r.data.egypt)).catch(() => setEgypt(false)); }, []);
  if (!egypt || !data) return null;
  const done = async () => { await load(); onChanged(); };
  const suggested = data.shifts.filter((d) => d.suggested_shift_type_id);
  const times = (d: DecisionDay) => <span dir="ltr" className="font-mono text-xs">{d.check_in ?? '—'} / {d.check_out ?? '—'}</span>;
  // تأكيد المقترح دفعة واحدة: كل وردية مقترحة بطلب.
  const confirmAll = () => run(async () => {
    for (const shiftId of new Set(suggested.map((d) => d.suggested_shift_type_id!))) await setDayShift(suggested.filter((d) => d.suggested_shift_type_id === shiftId).map((d) => d.id), shiftId);
    return `تأكدت ورديات ${suggested.length} يوم`;
  }, done);

  return (
    <section className="space-y-3 rounded-xl border border-amber-200 bg-white p-4 shadow-sm" data-testid="attendance-decisions">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-black text-slate-900">أيام بدها قرار {data.active && <span className="rounded-full bg-amber-100 px-2 text-xs text-amber-900">{data.shifts.length + data.singlePunches.length}</span>}</h3>
        <input type="month" aria-label="الشهر" dir="ltr" value={period} onChange={(e) => setPeriod(e.target.value)} className="min-h-10 rounded-lg border border-slate-200 px-3 text-sm" />
      </div>
      {!data.active ? <p className="text-sm text-slate-500">لا قاعدة حساب سارية لهذا الشهر.</p>
        : data.shifts.length + data.singlePunches.length === 0 ? <p className="text-sm text-slate-500">لا يوجد شيء يحتاج قراراً في هذا الشهر.</p> : (
          <>
            {data.shifts.length > 0 && (
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs font-bold text-slate-600">الدخول بعيد عن وردية الموظف. لا يُخصم تأخير هذا اليوم حتى تحدد ورديته.</p>
                  {suggested.length > 1 && <button type="button" disabled={busy} className={lightBtn} onClick={() => void confirmAll()}>تأكيد كل المقترح ({suggested.length})</button>}
                </div>
                <ul className="max-h-72 divide-y divide-slate-100 overflow-y-auto rounded-lg border border-slate-200 text-sm">
                  {data.shifts.map((d) => {
                    const value = choice[d.id] ?? d.suggested_shift_type_id ?? '';
                    return (
                      <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                        <span><b>{d.full_name}</b> <span dir="ltr" className="text-xs text-slate-500">{d.date}</span> {times(d)}<span className="block text-xs text-slate-500">الأساسية: {d.base_shift ?? 'غير محددة'}{d.suggested_shift ? `، المقترحة: ${d.suggested_shift}` : ''}</span></span>
                        <span className="flex items-center gap-2">
                          <select aria-label={`وردية ${d.full_name}`} value={value} onChange={(e) => setChoice((c) => ({ ...c, [d.id]: e.target.value }))} className="min-h-9 rounded-lg border border-slate-200 bg-white px-2 text-xs"><option value="">اختر</option>{shifts.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>
                          <button type="button" disabled={busy || !value} className={lightBtn} onClick={() => void run(async () => { await setDayShift([d.id], value); return 'تأكدت الوردية'; }, done)}>تأكيد</button>
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
            {data.singlePunches.length > 0 && (
              <div className="space-y-2">
                <p className="text-xs font-bold text-slate-600">بصمة واحدة فقط. بدل الانتقال لا يُحسب حتى تؤكد أنه حضر.</p>
                <ul className="max-h-60 divide-y divide-slate-100 overflow-y-auto rounded-lg border border-slate-200 text-sm">
                  {data.singlePunches.map((d) => (
                    <li key={d.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
                      <span><b>{d.full_name}</b> <span dir="ltr" className="text-xs text-slate-500">{d.date}</span> {times(d)}</span>
                      <button type="button" disabled={busy} className={lightBtn} onClick={() => void run(async () => { await confirmSinglePunch([d.id], true); return 'تأكد حضور اليوم'; }, done)}>حضر هذا اليوم</button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
    </section>
  );
};
