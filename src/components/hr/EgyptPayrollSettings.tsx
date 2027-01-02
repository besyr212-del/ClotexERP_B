import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import { useEgyptRules } from '../../hooks/useEgyptRules';
import { saveEgyptRules, savePayday, saveTrialPeriod } from '../../lib/api/egyptPayrollApi';
import { todayYmd } from '../../lib/businessDate';
import { useToast } from '../NonBlockingToast';

const inputCls = 'mt-1 w-full min-h-10 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-normal disabled:bg-slate-50';
const labelCls = 'block text-xs font-bold text-slate-600';
const btnCls = 'inline-flex min-h-10 items-center gap-2 rounded-lg bg-indigo-600 px-4 text-sm font-bold text-white hover:bg-indigo-700 disabled:opacity-60';

/** C-101 وC-105 وC-106: قواعد الحساب لفرع مصر. كل قاعدة تبدأ من أول شهر يختاره المالك، والأشهر قبله لا تتغير. */
export const EgyptPayrollSettings: React.FC<{ canEdit: boolean; onChanged?: () => void }> = ({ canEdit, onChanged }) => {
  const { rules, reload } = useEgyptRules();
  const { showToast } = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [from, setFrom] = useState(todayYmd().slice(0, 7));
  const [late, setLate] = useState(false);
  const [grace, setGrace] = useState('15');
  const [freePermission, setFreePermission] = useState('240');
  const [step, setStep] = useState('');
  const [payday, setPayday] = useState('');
  const [trialFrom, setTrialFrom] = useState('');
  const [trialTo, setTrialTo] = useState('');

  useEffect(() => {
    if (!rules) return;
    const last = rules.versions[rules.versions.length - 1];
    setLate(last?.lateEnabled ?? false);
    setGrace(String(last?.lateGraceMinutes ?? 15));
    setFreePermission(last ? String(last.freePermissionMinutes ?? '') : '240');
    setStep(last?.roundingStep ? String(last.roundingStep) : '');
    setPayday(rules.paydayDay ? String(rules.paydayDay) : '');
    setTrialFrom(rules.trialFrom?.slice(0, 7) ?? '');
    setTrialTo(rules.trialTo?.slice(0, 7) ?? '');
  }, [rules]);

  if (!rules) return null;
  const run = async (key: string, job: () => Promise<unknown>) => {
    setBusy(key);
    try { await job(); await reload(); onChanged?.(); showToast({ type: 'success', message: 'تم الحفظ' }); }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر الحفظ' }); }
    finally { setBusy(null); }
  };
  const spin = (key: string) => busy === key && <Loader2 className="h-4 w-4 animate-spin" />;
  const graceOk = /^\d+$/.test(grace) && Number(grace) <= 120;
  const freeOk = freePermission === '' || (/^\d+$/.test(freePermission) && Number(freePermission) <= 6000);
  const stepOk = step === '' || Number(step) > 0;

  return (
    <div className="rounded-xl border border-slate-200 bg-white text-sm shadow-sm" data-testid="egypt-payroll-settings">
      <button type="button" aria-expanded={open} onClick={() => setOpen((v) => !v)} className="flex w-full items-center justify-between gap-3 p-4 text-start text-sm font-bold text-slate-900">
        <span>قواعد حساب الرواتب والفترة التجريبية</span><span className="text-slate-400">{open ? '▲' : '▼'}</span>
      </button>
      {open && (
        <div className="space-y-5 border-t border-slate-200 p-4">
          <section className="space-y-3">
            <h4 className="font-black text-slate-900">التأخير والتقريب</h4>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <label className={labelCls}>تبدأ من شهر<input type="month" dir="ltr" value={from} disabled={!canEdit} onChange={(e) => setFrom(e.target.value)} className={inputCls} /></label>
              <label className={labelCls}>سماح التأخير (دقيقة)<input type="number" min={0} max={120} dir="ltr" value={grace} disabled={!canEdit || !late} onChange={(e) => setGrace(e.target.value)} className={inputCls} /></label>
              <label className={labelCls}>إذن بلا خصم في الشهر (دقيقة)<input type="number" min={0} max={6000} dir="ltr" value={freePermission} disabled={!canEdit || !late} onChange={(e) => setFreePermission(e.target.value)} data-testid="egypt-free-permission" className={inputCls} /></label>
              <label className={labelCls}>تقريب الصافي لأقل
                <select value={step} disabled={!canEdit} onChange={(e) => setStep(e.target.value)} className={inputCls}>
                  <option value="">بلا تقريب</option>
                  {[...new Set(['1', '5', '10', '50', '100', ...(step ? [step] : [])])].map((v) => <option key={v} value={v}>{v} جنيه</option>)}
                </select>
              </label>
            </div>
            <label className="flex items-center gap-2 text-xs font-bold text-slate-700">
              <input type="checkbox" checked={late} disabled={!canEdit} onChange={(e) => setLate(e.target.checked)} className="h-4 w-4 accent-indigo-600" />
              احسب التأخير من الوردية واخصمه من الراتب
            </label>
            <p className="text-xs text-slate-500">التأخير حتى السماح لا يُخصم، وإن زاد عنه يُخصم كله. الإذن (تأخير أو انصراف) يُخصم منه ما زاد عن الدقائق المكتوبة في الشهر كله، و240 دقيقة تعني 4 ساعات. الأشهر قبل شهر البداية تبقى كما هي.</p>
            {rules.versions.length > 0 && (
              <ul className="space-y-1 text-xs text-slate-600">
                {rules.versions.map((v) => (
                  <li key={v.effectiveFrom}><b dir="ltr">{v.effectiveFrom.slice(0, 7)}</b>: {v.lateEnabled ? `التأخير يُخصم بعد ${v.lateGraceMinutes} دقيقة، والإذن بلا خصم ${v.freePermissionMinutes ?? 0} دقيقة في الشهر` : 'بلا خصم تأخير'}، {v.roundingStep ? `تقريب لأقل ${v.roundingStep}` : 'بلا تقريب'}</li>
                ))}
              </ul>
            )}
            {canEdit && <button type="button" disabled={busy !== null || !from || !graceOk || !freeOk || !stepOk} className={btnCls} onClick={() => void run('rules', () => saveEgyptRules({ effectiveFrom: `${from}-01`, lateEnabled: late, lateGraceMinutes: Number(grace), roundingStep: step ? Number(step) : null, freePermissionMinutes: freePermission === '' ? null : Number(freePermission) }))}>{spin('rules')}حفظ القاعدة</button>}
          </section>

          <section className="space-y-3 border-t border-slate-100 pt-4">
            <h4 className="font-black text-slate-900">يوم صرف الرواتب</h4>
            <div className="flex flex-wrap items-end gap-3">
              <label className={`${labelCls} w-40`}>اليوم من الشهر (1 إلى 28)<input type="number" min={1} max={28} dir="ltr" value={payday} disabled={!canEdit} onChange={(e) => setPayday(e.target.value)} className={inputCls} /></label>
              {canEdit && <button type="button" disabled={busy !== null || (payday !== '' && !(Number.isInteger(Number(payday)) && Number(payday) >= 1 && Number(payday) <= 28))} className={btnCls} onClick={() => void run('payday', () => savePayday(payday ? Number(payday) : null))}>{spin('payday')}حفظ</button>}
            </div>
            <p className="text-xs text-slate-500">تذكير فقط في صفحة الموارد البشرية. لا يُصرف شيء وحده.</p>
          </section>

          <section className="space-y-3 border-t border-slate-100 pt-4">
            <h4 className="font-black text-slate-900">الفترة التجريبية</h4>
            <p className="text-xs text-slate-500">في أشهرها تُدفع الرواتب من الإكسل، وكلوتكس يحسب للمقارنة فقط: لا تأكيد ولا دفع ولا صرف سلف.</p>
            <div className="flex flex-wrap items-end gap-3">
              <label className={`${labelCls} w-44`}>من شهر<input type="month" dir="ltr" value={trialFrom} disabled={!canEdit} onChange={(e) => setTrialFrom(e.target.value)} className={inputCls} /></label>
              <label className={`${labelCls} w-44`}>إلى شهر<input type="month" dir="ltr" value={trialTo} disabled={!canEdit} onChange={(e) => setTrialTo(e.target.value)} className={inputCls} /></label>
              {canEdit && <button type="button" disabled={busy !== null || Boolean(trialFrom) !== Boolean(trialTo)} className={btnCls} onClick={() => void run('trial', () => saveTrialPeriod(trialFrom ? `${trialFrom}-01` : null, trialTo ? `${trialTo}-01` : null))}>{spin('trial')}حفظ</button>}
              {rules.trialFrom && <Link to="/hr/payroll-trial" className="inline-flex min-h-10 items-center rounded-lg border border-indigo-200 bg-indigo-50 px-4 text-sm font-bold text-indigo-700">مقارنة الإكسل وكلوتكس</Link>}
            </div>
          </section>
        </div>
      )}
    </div>
  );
};
