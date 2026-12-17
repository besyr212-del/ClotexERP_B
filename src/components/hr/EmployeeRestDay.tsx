import React, { useEffect, useState } from 'react';
import { getWeeklyRest, setWeeklyRest } from '../../lib/api/payrollApi';
import { usePermissions } from '../../hooks/usePermissions';

const DAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت'];

/** يوم الراحة الأسبوعية للموظف: افتراضي الفرع، أو يوم آخر، أو بلا راحة ثابتة. لا يعدّل أي حضور أو مسير سابق. */
export const EmployeeRestDay: React.FC<{ employeeId: string }> = ({ employeeId }) => {
  const { has } = usePermissions();
  const [def, setDef] = useState<number | null>(null);
  const [value, setValue] = useState<string>('default');
  const [msg, setMsg] = useState<string | null>(null);
  useEffect(() => {
    void getWeeklyRest().then((r) => { setDef(r.data.defaultDay); const o = r.data.overrides.find((x) => x.id === employeeId); setValue(o ? String(o.weekly_rest_day) : 'default'); }).catch(() => undefined);
  }, [employeeId]);
  const save = async (v: string) => {
    setValue(v); setMsg(null);
    try { await setWeeklyRest({ employeeId, employeeDay: v === 'default' ? null : Number(v) }); setMsg('تم الحفظ — يسري على الأيام القادمة وعلى العرض فقط، ولا يُعدّل أي سجل أو مسير سابق'); }
    catch (e) { setMsg(e instanceof Error ? e.message : 'تعذّر الحفظ'); }
  };
  return (
    <div className="space-y-1 rounded-lg border border-slate-200 p-3 text-sm">
      <h4 className="font-black">يوم الراحة الأسبوعية</h4>
      <select value={value} disabled={!has('leave_balances.edit')} onChange={(e) => void save(e.target.value)} className="rounded border px-2 py-1.5">
        <option value="default">افتراضي الفرع ({def == null ? 'بلا راحة ثابتة' : DAYS[def]})</option>
        <option value="-1">بلا راحة أسبوعية ثابتة</option>
        {DAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}
      </select>
      {msg && <p className="text-xs text-slate-500">{msg}</p>}
    </div>
  );
};
