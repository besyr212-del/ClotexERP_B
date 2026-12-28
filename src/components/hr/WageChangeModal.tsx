import React, { useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { recordWageChange, type PayrollEmployeeDto } from '../../lib/api/payrollApi';
import { useToast } from '../NonBlockingToast';
import { DateInput } from '../common/DateInput';
import { todayYmd } from '../../lib/businessDate';

const inputCls = 'w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500';

/** تسجيل زيادة سنوية أو تعديل راتب بتاريخ سريان: سجل مستقل يسري من تاريخه فقط ولا يمسّ المسيرات السابقة. */
export const WageChangeModal: React.FC<{ employee: PayrollEmployeeDto; onClose: () => void; onSaved: () => void }> = ({ employee, onClose, onSaved }) => {
  const { showToast } = useToast();
  const components = employee.wage_mode === 'COMPONENTS';
  const [changeType, setChangeType] = useState<'ANNUAL_INCREASE' | 'ADJUSTMENT'>('ANNUAL_INCREASE');
  const [effectiveFrom, setEffectiveFrom] = useState(todayYmd());
  const [newWage, setNewWage] = useState('');
  const [basic, setBasic] = useState(employee.basic_wage ?? '');
  const [regularity, setRegularity] = useState(employee.regularity_incentive ?? '');
  const [quality, setQuality] = useState(employee.quality_incentive ?? '');
  const [transport, setTransport] = useState(employee.transport_allowance ?? '0');
  const [other, setOther] = useState(employee.other_allowances ?? '0');
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setSaving(true);
    try {
      const res = await recordWageChange(employee.id, {
        changeType, effectiveFrom, reason: reason.trim() || null,
        ...(components
          ? { basicWage: Number(basic) || 0, regularityIncentive: Number(regularity) || 0, qualityIncentive: Number(quality) || 0, transportAllowance: Number(transport) || 0, otherAllowances: Number(other) || 0 }
          : { newWage: Number(newWage) }),
      });
      showToast({ type: 'success', message: res.data.appliedNow ? 'سُجّل التغيير وطُبّق على الأجر الحالي' : `سُجّل التغيير ويسري من ${effectiveFrom}` });
      onSaved();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تسجيل التغيير' });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[1300] flex items-center justify-center bg-slate-950/55 p-4">
      <div className="w-full max-w-lg rounded-xl bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
          <h3 className="text-base font-black text-slate-900">تسجيل تغيير أجر — {employee.full_name}</h3>
          <button type="button" onClick={onClose} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100"><X className="h-5 w-5" /></button>
        </div>
        <div className="space-y-3 p-5 text-sm">
          <p className="text-xs text-slate-500">الأجر الشامل الحالي: <b>{Number(employee.base_salary).toLocaleString()} {employee.currency_code}</b>. يسري الأجر الجديد من تاريخه فقط وتبقى المسيرات والفترات السابقة كما هي.</p>
          <div className="grid grid-cols-2 gap-3">
            <label className="block text-xs font-bold text-slate-600">نوع التغيير
              <select value={changeType} onChange={(e) => setChangeType(e.target.value as typeof changeType)} className={`${inputCls} mt-1 bg-white`}>
                <option value="ANNUAL_INCREASE">زيادة سنوية</option>
                <option value="ADJUSTMENT">تعديل راتب</option>
              </select>
            </label>
            <label className="block text-xs font-bold text-slate-600">تاريخ السريان
              <DateInput value={effectiveFrom} onChange={(e) => setEffectiveFrom(e.target.value)} className={`${inputCls} mt-1`} />
            </label>
            {components ? (
              <>
                <label className="block text-xs font-bold text-slate-600">الأجر الأساسي الجديد<input type="number" min="0" value={basic} onChange={(e) => setBasic(e.target.value)} className={`${inputCls} mt-1`} dir="ltr" /></label>
                <label className="block text-xs font-bold text-slate-600">حافز الانتظام<input type="number" min="0" value={regularity} onChange={(e) => setRegularity(e.target.value)} className={`${inputCls} mt-1`} dir="ltr" /></label>
                <label className="block text-xs font-bold text-slate-600">حافز الجودة<input type="number" min="0" value={quality} onChange={(e) => setQuality(e.target.value)} className={`${inputCls} mt-1`} dir="ltr" /></label>
                <label className="block text-xs font-bold text-slate-600">بدل الانتقال<input type="number" min="0" value={transport} onChange={(e) => setTransport(e.target.value)} className={`${inputCls} mt-1`} dir="ltr" /></label>
                <label className="block text-xs font-bold text-slate-600">بدلات أخرى<input type="number" min="0" value={other} onChange={(e) => setOther(e.target.value)} className={`${inputCls} mt-1`} dir="ltr" /></label>
              </>
            ) : (
              <label className="col-span-2 block text-xs font-bold text-slate-600">الأجر الشامل الجديد
                <input type="number" min="0" value={newWage} onChange={(e) => setNewWage(e.target.value)} className={`${inputCls} mt-1`} dir="ltr" />
              </label>
            )}
            <label className="col-span-2 block text-xs font-bold text-slate-600">السبب (اختياري)
              <input value={reason} onChange={(e) => setReason(e.target.value)} className={`${inputCls} mt-1`} />
            </label>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={onClose} className="rounded-lg border border-slate-200 px-4 py-2 font-bold text-slate-600 hover:bg-slate-50">إلغاء</button>
            <button type="button" disabled={saving || (!components && !(Number(newWage) > 0))} onClick={() => void save()}
              className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 font-bold text-white hover:bg-emerald-700 disabled:opacity-60">
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}حفظ التغيير
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
