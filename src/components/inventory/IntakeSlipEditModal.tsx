import { useEffect, useState } from 'react';
import { editIntakeDispatchSlip, getIntakeDispatchSlip, type ApiIntakeDispatchSlip, type ApiIntakeDispatchSlipLine } from '../../lib/api/intakeDispatchSlipsApi';
import { listSuppliers, type ApiSupplier } from '../../lib/api/suppliersApi';
import { SmartPartySearch } from '../SmartPartySearch';
import { DateInput } from '../common/DateInput';

/** تعديل إرسالية قبل الترحيل: المورد (مع بحث) وأطوال/أوزان الأتواب. بعد الترحيل أو الإلغاء لا تعديل (الإلغاء وعكس الأثر فقط). */
export const IntakeSlipEditModal = ({ slip, onClose, onSaved }: { slip: ApiIntakeDispatchSlip; onClose: () => void; onSaved: () => void }) => {
  const [lines, setLines] = useState<ApiIntakeDispatchSlipLine[]>([]); const [vals, setVals] = useState<Record<string, string>>({});
  const [suppliers, setSuppliers] = useState<ApiSupplier[]>([]); const [sid, setSid] = useState(slip.supplier_id ?? ''); const [movementDate, setMovementDate] = useState((slip.movement_date ?? slip.created_at).slice(0, 10));
  const [reason, setReason] = useState(''); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  useEffect(() => {
    void getIntakeDispatchSlip(slip.id).then((r) => setLines(r.lines)).catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر التحميل'));
    void listSuppliers({ status: 'active', pageSize: 500 }).then((r) => setSuppliers(r.data)).catch(() => undefined);
  }, [slip.id]);
  const byW = (l: ApiIntakeDispatchSlipLine) => l.entry_basis === 'WEIGHT';
  const cur = (l: ApiIntakeDispatchSlipLine) => (byW(l) ? Number(l.weight_kg) : Number(l.length_m));
  const changed = lines.filter((l) => vals[l.id] !== undefined && vals[l.id] !== '' && Math.abs(Number(vals[l.id]) - cur(l)) > 0.0004);
  const supplierChanged = (sid || null) !== (slip.supplier_id ?? null);
  const dateChanged = movementDate !== (slip.movement_date ?? slip.created_at).slice(0, 10);
  const save = async () => {
    setErr(''); setBusy(true);
    try {
      await editIntakeDispatchSlip(slip.id, {
        ...(supplierChanged ? { supplierId: sid || null } : {}),
        ...(dateChanged ? { movementDate } : {}),
        rolls: changed.map((l) => (byW(l) ? { lineId: l.id, weightKg: Number(vals[l.id]) } : { lineId: l.id, lengthM: Number(vals[l.id]) })),
        reason: reason.trim(),
      });
      onSaved();
    } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر الحفظ'); } finally { setBusy(false); }
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" dir="rtl">
      <div className="max-h-[90vh] w-full max-w-3xl space-y-3 overflow-auto rounded-2xl bg-white p-5 shadow-xl">
        <h3 className="text-lg font-black">تعديل الإرسالية {slip.slip_no} <span className="text-xs font-normal text-slate-500">(قبل الترحيل فقط)</span></h3>
        {err && <div role="alert" className="rounded-lg bg-rose-50 p-2 text-sm font-bold text-rose-700">{err}</div>}
        <div className="space-y-1">
          <span className="text-xs font-bold text-slate-600">المورد / الجهة</span>
          <SmartPartySearch options={suppliers} selectedId={sid} onSelect={(id) => { if (id || slip.slip_type !== 'PURCHASE') setSid(id); }} placeholder="ابحث باسم المورد أو كوده أو هاتفه" />
        </div>
        <label className="block space-y-1">
          <span className="text-xs font-bold text-slate-600">تاريخ الحركة <span className="font-normal text-slate-400">(تاريخ التسجيل الفعلي يبقى كما هو)</span></span>
          <DateInput className="w-full rounded-lg border px-3 py-2 text-sm" value={movementDate} max={new Date().toISOString().slice(0, 10)} onChange={(e) => setMovementDate(e.target.value)} />
        </label>
        <table className="w-full text-xs"><thead><tr className="text-right text-slate-500"><th>الباركود</th><th>الخامة</th><th>اللون</th><th>الحالي</th><th>الجديد</th></tr></thead>
          <tbody>{lines.map((l) => <tr key={l.id} className="border-t">
            <td className="py-1 font-mono font-bold">{l.barcode}</td><td>{l.item_name}</td><td>{l.color_name_ar ?? '—'}</td>
            <td className="font-mono">{cur(l)} {byW(l) ? 'كغ' : 'م'}</td>
            <td><input type="number" min="0" step="0.01" className="w-28 rounded border p-1" aria-label={`قيمة جديدة ${l.barcode}`} value={vals[l.id] ?? ''} onChange={(e) => setVals({ ...vals, [l.id]: e.target.value })} placeholder={byW(l) ? 'الوزن' : 'الطول'} /></td>
          </tr>)}</tbody></table>
        <textarea className="w-full rounded border p-2 text-sm" rows={2} placeholder="سبب التعديل (مطلوب، يُسجَّل بحركة مخزون لكل توب)" value={reason} onChange={(e) => setReason(e.target.value)} />
        <p className="text-[11px] text-slate-500">الأسطر المسعّرة تُعاد حساب إجمالياتها تلقائياً بالسعر نفسه. بعد الترحيل لفاتورة شراء أو الاعتماد لا يُسمح بالتعديل.</p>
        <div className="flex gap-2">
          <button type="button" disabled={busy || reason.trim().length < 3 || (!changed.length && !supplierChanged && !dateChanged)} className="rounded-lg bg-indigo-700 px-4 py-2 text-sm font-bold text-white disabled:opacity-40" onClick={() => void save()}>حفظ التعديل</button>
          <button type="button" className="rounded-lg border px-4 py-2 text-sm" onClick={onClose}>إغلاق</button>
        </div>
      </div>
    </div>
  );
};
