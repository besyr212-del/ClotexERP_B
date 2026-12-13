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
  const limited = slip.slip_type === 'EXTERNAL' || slip.slip_type === 'ITEM_CREATION';
  const byW = (l: ApiIntakeDispatchSlipLine) => l.entry_basis === 'WEIGHT';
  const cur = (l: ApiIntakeDispatchSlipLine) => (byW(l) ? Number(l.weight_kg) : Number(l.length_m));
  const [attrs, setAttrs] = useState<Record<string, { w?: string; g?: string; lot?: string }>>({});
  const setAttr = (id: string, k: 'w' | 'g' | 'lot', v: string) => setAttrs((p) => ({ ...p, [id]: { ...p[id], [k]: v } }));
  const attrPayload = (l: ApiIntakeDispatchSlipLine) => {
    const a = attrs[l.id]; const o: { widthCm?: number; gsm?: number; lotNo?: string } = {};
    if (a?.w !== undefined && a.w !== '' && Math.abs(Number(a.w) - Number(l.width_cm ?? NaN)) > 0.0004 ) o.widthCm = Number(a.w);
    if (a?.g !== undefined && a.g !== '' && Math.abs(Number(a.g) - Number(l.gsm ?? NaN)) > 0.0004) o.gsm = Number(a.g);
    if (a?.lot !== undefined && a.lot.trim() !== '' && a.lot.trim() !== (l.lot_no ?? '')) o.lotNo = a.lot.trim();
    return o;
  };
  const lengthChanged = lines.filter((l) => vals[l.id] !== undefined && vals[l.id] !== '' && Math.abs(Number(vals[l.id]) - cur(l)) > 0.0004);
  const changedIds = new Set<string>([...lengthChanged.map((l) => l.id), ...lines.filter((l) => Object.keys(attrPayload(l)).length > 0).map((l) => l.id)]);
  const changed = lines.filter((l) => changedIds.has(l.id));
  const supplierChanged = (sid || null) !== (slip.supplier_id ?? null);
  const dateChanged = movementDate !== (slip.movement_date ?? slip.created_at).slice(0, 10);
  const save = async () => {
    setErr(''); setBusy(true);
    try {
      await editIntakeDispatchSlip(slip.id, {
        ...(supplierChanged ? { supplierId: sid || null } : {}),
        ...(dateChanged ? { movementDate } : {}),
        rolls: changed.map((l) => ({ lineId: l.id, ...attrPayload(l), ...(lengthChanged.includes(l) ? (byW(l) ? { weightKg: Number(vals[l.id]) } : { lengthM: Number(vals[l.id]) }) : {}) })),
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
        {limited && <p className="rounded bg-slate-50 p-2 text-[11px] text-slate-600">هذا النوع يسمح بتعديل تاريخ الحركة وخصائص الأتواب (العرض، GSM، اللوط) فقط؛ المورد والكميات لها مساراتها.</p>}
        {!limited && <div className="space-y-1">
          <span className="text-xs font-bold text-slate-600">المورد / الجهة</span>
          <SmartPartySearch options={suppliers} selectedId={sid} onSelect={(id) => { if (id || slip.slip_type !== 'PURCHASE') setSid(id); }} placeholder="ابحث باسم المورد أو كوده أو هاتفه" />
        </div>}
        <label className="block space-y-1">
          <span className="text-xs font-bold text-slate-600">تاريخ الحركة <span className="font-normal text-slate-400">(تاريخ التسجيل الفعلي يبقى كما هو)</span></span>
          <DateInput className="w-full rounded-lg border px-3 py-2 text-sm" value={movementDate} max={new Date().toISOString().slice(0, 10)} onChange={(e) => setMovementDate(e.target.value)} />
        </label>
        <table className="w-full text-xs"><thead><tr className="text-right text-slate-500"><th>الباركود</th><th>الخامة</th><th>اللون</th><th>الحالي</th><th>الجديد</th><th>العرض (سم)</th><th>GSM</th><th>اللوط</th></tr></thead>
          <tbody>{lines.map((l) => <tr key={l.id} className="border-t">
            <td className="py-1 font-mono font-bold">{l.barcode}</td><td>{l.item_name}</td><td>{l.color_name_ar ?? '—'}</td>
            <td className="font-mono">{cur(l)} {byW(l) ? 'كغ' : 'م'}</td>
            <td><input type="number" min="0" step="0.01" disabled={limited} className="w-28 rounded border p-1 disabled:opacity-40" aria-label={`قيمة جديدة ${l.barcode}`} value={vals[l.id] ?? ''} onChange={(e) => setVals({ ...vals, [l.id]: e.target.value })} placeholder={byW(l) ? 'الوزن' : 'الطول'} /></td>
            <td><input type="number" min="0" step="0.1" className="w-20 rounded border p-1" aria-label={`عرض ${l.barcode}`} value={attrs[l.id]?.w ?? l.width_cm ?? ''} onChange={(e) => setAttr(l.id, 'w', e.target.value)} /></td>
            <td><input type="number" min="0" step="1" className="w-20 rounded border p-1" aria-label={`GSM ${l.barcode}`} value={attrs[l.id]?.g ?? l.gsm ?? ''} onChange={(e) => setAttr(l.id, 'g', e.target.value)} /></td>
            <td><input className="w-24 rounded border p-1" aria-label={`لوط ${l.barcode}`} value={attrs[l.id]?.lot ?? l.lot_no ?? ''} onChange={(e) => setAttr(l.id, 'lot', e.target.value)} /></td>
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
