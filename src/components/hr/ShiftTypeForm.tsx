import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Loader2, X } from 'lucide-react';
import { createShiftType, type ShiftTypeDto } from '../../lib/api/attendanceApi';

const inputCls = 'mt-1 w-full min-h-10 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-indigo-500';
const labelCls = 'block text-xs font-bold text-slate-600';

/** «08:00 إلى 17:00، استراحة 60 دقيقة» — الاستراحة للعرض فقط ولا تدخل في أي حساب. */
export function useShiftHours() {
  const { t } = useTranslation('hrAttendance');
  return (s: ShiftTypeDto) => {
    const hours = t('shiftTypes.hours', { from: s.start_time.slice(0, 5), to: s.end_time.slice(0, 5) });
    return s.break_minutes > 0 ? t('shiftTypes.hoursWithBreak', { hours, minutes: s.break_minutes }) : hours;
  };
}

/** نموذج وردية جديدة: نفسه في شاشة الحضور وفي ملف الموظف. */
export const ShiftTypeForm: React.FC<{ onCreated: (shift: ShiftTypeDto) => void }> = ({ onCreated }) => {
  const { t } = useTranslation('hrAttendance');
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [startTime, setStartTime] = useState('08:00');
  const [endTime, setEndTime] = useState('17:00');
  const [breakMinutes, setBreakMinutes] = useState('0');
  const [crossesMidnight, setCrossesMidnight] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const minutes = breakMinutes.trim() === '' ? 0 : Number(breakMinutes);
  const breakOk = Number.isInteger(minutes) && minutes >= 0 && minutes <= 480;
  const ready = Boolean(code.trim() && name.trim() && startTime && endTime && breakOk);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      const res = await createShiftType({ code: code.trim(), name: name.trim(), startTime, endTime, crossesMidnight, breakMinutes: minutes });
      setCode('');
      setName('');
      onCreated(res.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : t('errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-3" data-testid="shift-form">
      {error && <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">{error}</div>}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className={labelCls}>{t('shiftTypes.code')}<input value={code} onChange={(e) => setCode(e.target.value)} className={inputCls} /></label>
        <label className={labelCls}>{t('shiftTypes.name')}<input value={name} onChange={(e) => setName(e.target.value)} className={inputCls} /></label>
        <label className={labelCls}>{t('shiftTypes.start')}<input type="time" value={startTime} onChange={(e) => setStartTime(e.target.value)} className={inputCls} /></label>
        <label className={labelCls}>{t('shiftTypes.end')}<input type="time" value={endTime} onChange={(e) => setEndTime(e.target.value)} className={inputCls} /></label>
        <label className={labelCls}>{t('shiftTypes.break')}
          <input type="number" inputMode="numeric" min={0} max={480} step={1} value={breakMinutes} onChange={(e) => setBreakMinutes(e.target.value)} aria-invalid={!breakOk} className={inputCls} />
          <span className={`mt-1 block font-normal ${breakOk ? 'text-slate-400' : 'text-rose-700'}`}>{t('shiftTypes.breakHint')}</span>
        </label>
        <label className="flex items-center gap-2 text-xs font-bold text-slate-600">
          <input type="checkbox" checked={crossesMidnight} onChange={(e) => setCrossesMidnight(e.target.checked)} className="h-4 w-4 accent-indigo-600" />
          {t('shiftTypes.crossesMidnight')}
        </label>
      </div>
      <button type="button" onClick={() => void save()} disabled={!ready || saving} className="inline-flex min-h-10 items-center gap-2 rounded-lg bg-indigo-600 px-4 text-sm font-bold text-white hover:bg-indigo-700 disabled:opacity-60">
        {saving && <Loader2 className="h-4 w-4 animate-spin" />}{t('shiftTypes.add')}
      </button>
    </div>
  );
};

export const ShiftTypeDialog: React.FC<{ onCreated: (shift: ShiftTypeDto) => void; onClose: () => void }> = ({ onCreated, onClose }) => {
  const { t } = useTranslation('hrAttendance');
  return createPortal(
    <div className="fixed inset-0 z-[1300] flex items-end justify-center bg-slate-950/55 sm:items-center sm:p-4" onKeyDown={(e) => { if (e.key === 'Escape') onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={t('shiftTypes.new')} className="max-h-[92vh] w-full max-w-lg space-y-3 overflow-y-auto rounded-t-xl bg-white p-4 text-start shadow-2xl sm:rounded-xl">
        <div className="flex items-center justify-between">
          <h3 className="font-black text-slate-900">{t('shiftTypes.new')}</h3>
          <button type="button" onClick={onClose} aria-label={t('shiftTypes.close')} className="inline-flex h-10 w-10 items-center justify-center rounded-lg text-slate-500 hover:bg-slate-100"><X className="h-5 w-5" /></button>
        </div>
        <ShiftTypeForm onCreated={onCreated} />
      </div>
    </div>,
    document.body,
  );
};
