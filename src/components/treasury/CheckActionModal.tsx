import { useState } from 'react';
import type { CheckDto } from '../../lib/api/checksApi';
import type { CashboxDto } from '../../lib/api/cashboxesApi';

export type ReturnFeeBearer = 'COMPANY' | 'CUSTOMER' | 'SUPPLIER' | 'NONE';
export type CheckActionResult =
  | { kind: 'return'; note: string | null; fee: { amount: number; bearer: ReturnFeeBearer; reason: string | null; cashboxId: string | null } }
  | { kind: 'clear'; note: string | null; collectDate: string | null; collectionFee: { amount: number; reason: string | null } | null };

const BEARERS: Array<{ v: ReturnFeeBearer; label: string }> = [
  { v: 'NONE', label: 'بلا رسوم' },
  { v: 'COMPANY', label: 'تتحمّلها الشركة' },
  { v: 'CUSTOMER', label: 'يتحمّلها العميل' },
  { v: 'SUPPLIER', label: 'يتحمّلها المورد' },
];

/** نافذة موحّدة: ارتجاع الشيك (مع رسم وجهة متحمّلة) أو تأكيد التحصيل (بعمولة بنكية اختيارية / ملاحظة لدى المورد). */
export function CheckActionModal(props: {
  kind: 'return' | 'clear';
  check: CheckDto;
  cashboxes: CashboxDto[];
  busy?: boolean;
  onCancel: () => void;
  onSubmit: (r: CheckActionResult) => void;
}) {
  const { kind, check, cashboxes } = props;
  const endorsed = check.status === 'PAID_OUT';
  const [note, setNote] = useState('');
  const [amount, setAmount] = useState('');
  const [bearer, setBearer] = useState<ReturnFeeBearer>('NONE');
  const [reason, setReason] = useState('');
  const [cashboxId, setCashboxId] = useState('');
  const [collectDate, setCollectDate] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const amt = Number(amount || 0);
  const payers = cashboxes.filter((c) => c.currency_code === check.currency_code);

  const submit = () => {
    if (kind === 'return') {
      if (amt > 0 && bearer === 'NONE') return setErr('حدّد الجهة المتحمّلة للرسم');
      if (amt > 0 && !reason.trim()) return setErr('سبب الرسم مطلوب');
      if (amt > 0 && !cashboxId) return setErr('اختر الحساب/الصندوق الذي دُفع منه الرسم');
      props.onSubmit({ kind, note: note.trim() || null, fee: { amount: amt, bearer: amt > 0 ? bearer : 'NONE', reason: reason.trim() || null, cashboxId: cashboxId || null } });
    } else {
      props.onSubmit({ kind, note: note.trim() || null, collectDate: collectDate || null, collectionFee: amt > 0 ? { amount: amt, reason: reason.trim() || null } : null });
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-3" dir="rtl" data-testid="check-action-modal">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-md p-4 space-y-3 max-h-[90vh] overflow-y-auto">
        <h3 className="font-bold text-slate-800">
          {kind === 'return' ? 'تسجيل ارتجاع الشيك' : endorsed ? 'تأكيد تحصيل الشيك لدى المورد' : 'تأكيد التحصيل البنكي'} — {check.check_no}
        </h3>
        <p className="text-xs text-slate-500">
          {Number(check.amount).toLocaleString('en-US')} {check.currency_code}
          {check.party_name ? ` — ${check.party_name}` : ''}
          {endorsed && (check as { endorsed_to_name?: string | null }).endorsed_to_name ? ` — مظهّر إلى ${(check as { endorsed_to_name?: string | null }).endorsed_to_name}` : ''}
        </p>
        {kind === 'clear' && endorsed && (
          <label className="block text-sm">تاريخ التحصيل لدى المورد
            <input type="date" value={collectDate} onChange={(e) => setCollectDate(e.target.value)} className="mt-1 w-full border rounded px-2 py-1.5" />
          </label>
        )}
        {kind === 'return' && (
          <label className="block text-sm">سبب الارتجاع / ملاحظة
            <input value={note} onChange={(e) => setNote(e.target.value)} className="mt-1 w-full border rounded px-2 py-1.5" />
          </label>
        )}
        {kind === 'clear' && endorsed && (
          <label className="block text-sm">ملاحظة / إثبات التحصيل
            <input value={note} onChange={(e) => setNote(e.target.value)} className="mt-1 w-full border rounded px-2 py-1.5" />
          </label>
        )}
        {!(kind === 'clear' && endorsed) && (
          <fieldset className="border rounded-lg p-2 space-y-2">
            <legend className="text-xs text-slate-500 px-1">{kind === 'return' ? 'رسم الارتجاع (اختياري)' : 'عمولة التحصيل البنكي (اختياري)'}</legend>
            <label className="block text-sm">القيمة ({check.currency_code})
              <input type="number" min={0} step="0.01" value={amount} onChange={(e) => setAmount(e.target.value)} className="mt-1 w-full border rounded px-2 py-1.5" data-testid="fee-amount" />
            </label>
            {amt > 0 && kind === 'return' && (
              <>
                <label className="block text-sm">الجهة المتحمّلة
                  <select value={bearer} onChange={(e) => setBearer(e.target.value as ReturnFeeBearer)} className="mt-1 w-full border rounded px-2 py-1.5" data-testid="fee-bearer">
                    {BEARERS.map((b) => <option key={b.v} value={b.v} disabled={b.v === 'SUPPLIER' && !endorsed}>{b.label}</option>)}
                  </select>
                </label>
                <label className="block text-sm">دُفع من حساب/صندوق
                  <select value={cashboxId} onChange={(e) => setCashboxId(e.target.value)} className="mt-1 w-full border rounded px-2 py-1.5">
                    <option value="">— اختر —</option>
                    {payers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                  </select>
                </label>
              </>
            )}
            {amt > 0 && (
              <label className="block text-sm">السبب
                <input value={reason} onChange={(e) => setReason(e.target.value)} className="mt-1 w-full border rounded px-2 py-1.5" />
              </label>
            )}
          </fieldset>
        )}
        {err && <div className="text-sm text-rose-600">{err}</div>}
        <div className="flex gap-2 justify-end pt-1">
          <button type="button" onClick={props.onCancel} className="px-3 py-1.5 text-sm rounded border">إلغاء</button>
          <button type="button" disabled={props.busy} onClick={submit} className={`px-3 py-1.5 text-sm rounded text-white ${kind === 'return' ? 'bg-rose-600' : 'bg-emerald-600'}`} data-testid="check-action-submit">
            {kind === 'return' ? 'تأكيد الارتجاع' : 'تأكيد التحصيل'}
          </button>
        </div>
      </div>
    </div>
  );
}
