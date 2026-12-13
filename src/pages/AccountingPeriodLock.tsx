import { useEffect, useState } from 'react';
import { Lock } from 'lucide-react';
import { apiFetch } from '../lib/api/client';
import { DateInput } from '../components/common/DateInput';

type Lock = { lockedThrough: string | null; reason: string | null; updatedAt: string | null };

/** إقفال الفترات المحاسبية: لا إنشاء ولا تعديل لحركات (إدخال/استلام/مرتجعات) بتاريخ ≤ تاريخ الإقفال. */
export const AccountingPeriodLock = () => {
  const [lock, setLock] = useState<Lock | null>(null);
  const [date, setDate] = useState(''); const [reason, setReason] = useState('');
  const [msg, setMsg] = useState(''); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const load = () => apiFetch<{ ok: boolean; data: Lock }>('/api/accounting-period-lock').then((r) => { setLock(r.data); setDate(r.data.lockedThrough ?? ''); }).catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر التحميل'));
  useEffect(() => { void load(); }, []);
  const save = async (lockedThrough: string | null) => {
    setErr(''); setMsg(''); setBusy(true);
    try {
      await apiFetch('/api/accounting-period-lock', { method: 'PUT', body: JSON.stringify({ lockedThrough, reason: reason.trim() }) });
      setMsg(lockedThrough ? `أُقفلت الفترة حتى ${lockedThrough}` : 'فُتحت كل الفترات'); setReason(''); await load();
    } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر الحفظ'); } finally { setBusy(false); }
  };
  return (
    <div className="mx-auto max-w-xl space-y-3" dir="rtl">
      <h1 className="flex items-center gap-2 text-2xl font-bold"><Lock className="h-6 w-6 text-indigo-600" /> إقفال الفترات المحاسبية</h1>
      <p className="text-sm text-slate-600">بعد الإقفال لا يُسمح بإنشاء أو تعديل حركات بتاريخ يساوي تاريخ الإقفال أو يسبقه. كل تغيير يُسجَّل بالسجل مع السبب.</p>
      <div className="rounded-xl border bg-white p-4 text-sm">
        الحالي: <b>{lock?.lockedThrough ? `مقفلة حتى ${lock.lockedThrough}` : 'لا توجد فترة مقفلة'}</b>
        {lock?.reason && <div className="text-xs text-slate-500">السبب: {lock.reason}</div>}
      </div>
      {err && <div role="alert" className="rounded bg-rose-50 p-2 text-sm font-bold text-rose-700">{err}</div>}
      {msg && <div className="rounded bg-emerald-50 p-2 text-sm font-bold text-emerald-700">{msg}</div>}
      <label className="block space-y-1 text-sm font-bold">إقفال حتى تاريخ<DateInput className="w-full rounded-lg border px-3 py-2 font-normal" value={date} onChange={(e) => setDate(e.target.value)} /></label>
      <textarea className="w-full rounded border p-2 text-sm" rows={2} placeholder="السبب (مطلوب)" value={reason} onChange={(e) => setReason(e.target.value)} />
      <div className="flex gap-2">
        <button type="button" disabled={busy || !date || reason.trim().length < 3} onClick={() => void save(date)} className="rounded-lg bg-indigo-700 px-4 py-2 text-sm font-bold text-white disabled:opacity-40">حفظ الإقفال</button>
        <button type="button" disabled={busy || !lock?.lockedThrough || reason.trim().length < 3} onClick={() => void save(null)} className="rounded-lg border px-4 py-2 text-sm font-bold disabled:opacity-40">فتح كل الفترات</button>
      </div>
    </div>
  );
};
