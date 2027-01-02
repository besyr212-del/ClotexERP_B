import React, { useCallback, useEffect, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useEgyptRules } from '../../hooks/useEgyptRules';
import { usePermissions } from '../../hooks/usePermissions';
import { listDatedAmounts, setDatedAmount, type DatedAmountKind, type DatedAmountRow } from '../../lib/api/egyptPayrollApi';
import { todayYmd } from '../../lib/businessDate';
import { DateInput } from '../common/DateInput';

const LABEL: Record<DatedAmountKind, string> = { DAILY_TRANSPORT: 'بدل الانتقال لليوم', SOCIAL_INSURANCE: 'التأمينات الاجتماعية (شهرياً)', INCOME_TAX: 'ضريبة الدخل (شهرياً)' };
const inputCls = 'mt-1 w-full min-h-10 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-normal';

/** C-101: بدل انتقال لكل يوم حضور، بتاريخ سريان. القيمة القديمة تبقى للأيام قبل التاريخ. لفرع مصر فقط. */
export const EmployeeDatedAmounts: React.FC<{ employeeId: string; currency: string }> = ({ employeeId, currency }) => {
  const { rules } = useEgyptRules();
  const { has } = usePermissions();
  const [rows, setRows] = useState<DatedAmountRow[]>([]);
  const [from, setFrom] = useState(todayYmd());
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const load = useCallback(async () => { try { setRows((await listDatedAmounts(employeeId)).data); } catch { setRows([]); } }, [employeeId]);
  useEffect(() => { if (rules) void load(); }, [rules, load]);
  if (!rules) return null;
  const save = async () => {
    setBusy(true); setMsg(null);
    try {
      await setDatedAmount(employeeId, { kind: 'DAILY_TRANSPORT', effectiveFrom: from, amount: Number(amount) });
      setAmount(''); await load(); setMsg({ ok: true, text: 'تم الحفظ' });
    } catch (e) { setMsg({ ok: false, text: e instanceof Error ? e.message : 'تعذّر الحفظ' }); } finally { setBusy(false); }
  };
  return (
    <div className="mt-3 space-y-3 rounded-lg border border-slate-200 p-3" data-testid="employee-dated-amounts">
      <div>
        <h4 className="text-sm font-black text-slate-800">{LABEL.DAILY_TRANSPORT}</h4>
        <p className="text-xs text-slate-500">يُضاف فوق الأجر عن كل يوم حضور. لا يجتمع مع بدل الانتقال الشهري. اكتب 0 لإيقافه من تاريخ.</p>
      </div>
      {has('payroll.manage') && (
        <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-3">
          <label className="block text-xs font-bold text-slate-600">من تاريخ<DateInput value={from} onChange={(e) => setFrom(e.target.value)} className={inputCls} /></label>
          <label className="block text-xs font-bold text-slate-600">لليوم الواحد ({currency})<input type="number" min={0} step="0.01" dir="ltr" value={amount} onChange={(e) => setAmount(e.target.value)} className={inputCls} /></label>
          <button type="button" disabled={busy || !from || amount === '' || !(Number(amount) >= 0)} onClick={() => void save()} className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border border-indigo-200 bg-indigo-50 px-4 text-sm font-bold text-indigo-700 disabled:opacity-60">{busy && <Loader2 className="h-4 w-4 animate-spin" />}حفظ بدل الانتقال</button>
        </div>
      )}
      {msg && <p role={msg.ok ? 'status' : 'alert'} className={`text-xs font-bold ${msg.ok ? 'text-emerald-700' : 'text-rose-700'}`}>{msg.text}</p>}
      {rows.length > 0 && (
        <ul className="space-y-1 text-xs text-slate-600">
          {rows.map((r, i) => <li key={`${r.kind}-${r.effective_from}-${i}`}>{LABEL[r.kind]}: من <b dir="ltr">{r.effective_from}</b> <b>{r.amount > 0 ? `${r.amount.toLocaleString()} ${currency}` : 'متوقف'}</b>{r.created_by ? `، سجّله ${r.created_by}` : ''}</li>)}
        </ul>
      )}
    </div>
  );
};
