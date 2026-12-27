import { useEffect, useState } from 'react';
import { editIntakeDispatchSlip, getIntakeDispatchSlip, type ApiIntakeDispatchSlip, type ApiIntakeDispatchSlipLine } from '../../lib/api/intakeDispatchSlipsApi';
import { listSuppliers, type ApiSupplier } from '../../lib/api/suppliersApi';
import { SmartPartySearch } from '../SmartPartySearch';
import { DateInput } from '../common/DateInput';
import { EditRequestBar } from '../EditRequestBar';
import { usePermissions } from '../../hooks/usePermissions';
import { listWarehouses, type ApiWarehouse } from '../../lib/api/warehousesApi';
import { listFabricItems, type ApiFabricItem } from '../../lib/api/fabricItemsApi';
import { listFabricColors, type ApiFabricColor } from '../../lib/api/fabricColorsApi';
import { SlipAddRollsEntry, type SlipNewRoll } from './SlipAddRollsEntry';
import { PrintRollsBar } from './PrintRollsBar';
import { todayYmd } from '../../lib/businessDate';
import { OverReceiptConfirmModal } from '../purchases/OverReceiptConfirmModal';
import type { OverReceiptConfirmation, OverReceiptDetails } from '../../lib/externalOverReceiptPolicy';

/** تعديل إرسالية قبل الترحيل: المورد (مع بحث) وأطوال/أوزان الأتواب. بعد الترحيل أو الإلغاء لا تعديل (الإلغاء وعكس الأثر فقط). */
export const IntakeSlipEditModal = ({ slip, onClose, onSaved }: { slip: ApiIntakeDispatchSlip; onClose: () => void; onSaved: () => void }) => {
  const [lines, setLines] = useState<ApiIntakeDispatchSlipLine[]>([]); const [vals, setVals] = useState<Record<string, string>>({});
  const [suppliers, setSuppliers] = useState<ApiSupplier[]>([]); const [sid, setSid] = useState(slip.supplier_id ?? ''); const [movementDate, setMovementDate] = useState((slip.movement_date ?? slip.created_at).slice(0, 10));
  const [dateError, setDateError] = useState('');
  const [reason, setReason] = useState(''); const [err, setErr] = useState(''); const [busy, setBusy] = useState(false);
  const [overReceiptPrompt, setOverReceiptPrompt] = useState<{ details: OverReceiptDetails; errorMessage?: string } | null>(null);
  useEffect(() => {
    void getIntakeDispatchSlip(slip.id).then((r) => setLines(r.lines)).catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر التحميل'));
    void listSuppliers({ status: 'active', pageSize: 500 }).then((r) => setSuppliers(r.data)).catch(() => undefined);
    void listWarehouses({ status: 'active' }).then(setWarehouses).catch(() => undefined);
    void listFabricItems({ status: 'active', pageSize: 2000 }).then((r) => setItems(r.data)).catch(() => undefined);
    void listFabricColors({ status: 'active', pageSize: 2000 }).then((r) => setColors(r.data)).catch(() => undefined);
  }, [slip.id]);
  const [warehouses, setWarehouses] = useState<ApiWarehouse[]>([]); const [items, setItems] = useState<ApiFabricItem[]>([]); const [colors, setColors] = useState<ApiFabricColor[]>([]);
  const [whId, setWhId] = useState(slip.warehouse_id ?? '');
  const [itemSel, setItemSel] = useState<Record<string, string>>({}); const [colorSel, setColorSel] = useState<Record<string, string>>({});
  const [removeIds, setRemoveIds] = useState<Set<string>>(new Set());
  const [newRolls, setNewRolls] = useState<SlipNewRoll[]>([]);
  const [addOpen, setAddOpen] = useState(false);
  const [printIds, setPrintIds] = useState<string[] | null>(null);
  const posted = Boolean(slip.purchase_invoice_id);
  const { user, has } = usePermissions();
  // بعد الترحيل: تاريخ وبيانات أتواب فقط، بصلاحية الاعتماد أو بإذن تعديل معتمد من المسؤول
  const canDirectPosted = has('inventory.rolls.approve');
  const [postedAllowed, setPostedAllowed] = useState(false);
  const extBatch = slip.slip_type === 'EXTERNAL' && !!slip.return_batch_id && !posted;
  const limited = (slip.slip_type === 'EXTERNAL' && !extBatch) || posted;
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
  const itemChanged = (l: ApiIntakeDispatchSlipLine) => itemSel[l.id] !== undefined && itemSel[l.id] !== '' && itemSel[l.id] !== (l.item_id ?? '');
  const colorChanged = (l: ApiIntakeDispatchSlipLine) => colorSel[l.id] !== undefined && colorSel[l.id] !== (l.color_id ?? '');
  const changedIds = new Set<string>([...lengthChanged.map((l) => l.id), ...lines.filter((l) => Object.keys(attrPayload(l)).length > 0 || itemChanged(l) || colorChanged(l)).map((l) => l.id)].filter((id) => !removeIds.has(id)));
  const changed = lines.filter((l) => changedIds.has(l.id));
  const supplierChanged = (sid || null) !== (slip.supplier_id ?? null);
  const dateChanged = movementDate !== (slip.movement_date ?? slip.created_at).slice(0, 10);
  const whChanged = !!whId && whId !== (slip.warehouse_id ?? '');
  const validNew = newRolls;
  const anyChange = changed.length > 0 || supplierChanged || dateChanged || whChanged || removeIds.size > 0 || validNew.length > 0;
  const save = async (excessConfirm?: OverReceiptConfirmation) => {
    if (dateError || (movementDate && movementDate > todayYmd())) {
      setErr(dateError || 'لا يمكن اختيار تاريخ مستقبلي');
      return;
    }
    setErr(''); setBusy(true);
    try {
      const res = await editIntakeDispatchSlip(slip.id, {
        ...(supplierChanged ? { supplierId: sid || null } : {}),
        ...(dateChanged ? { movementDate } : {}),
        ...(whChanged ? { warehouseId: whId } : {}),
        ...(removeIds.size ? { removeLineIds: [...removeIds] } : {}),
                ...(validNew.length ? { addRolls: validNew.map((n) => ({ itemId: n.itemId, colorId: n.colorId || null, variantId: n.variantId, ...(n.basis === 'WEIGHT' ? { weightKg: n.qty } : { lengthM: n.qty }), ...(n.widthCm ? { widthCm: n.widthCm } : {}), ...(n.gsm ? { gsm: n.gsm } : {}), ...(n.lotNo ? { lotNo: n.lotNo } : {}), ...(n.notes ? { notes: n.notes } : {}) })) } : {}),
        rolls: changed.map((l) => ({ lineId: l.id, ...attrPayload(l), ...(itemChanged(l) ? { itemId: itemSel[l.id] } : {}), ...(colorChanged(l) ? { colorId: colorSel[l.id] || null } : {}), ...(lengthChanged.includes(l) ? (byW(l) ? { weightKg: Number(vals[l.id]) } : { lengthM: Number(vals[l.id]) }) : {}) })),
        reason: reason.trim(),
        ...(excessConfirm ? { excess: excessConfirm } : {}),
      });
      setOverReceiptPrompt(null);
      const added = res.changes.map((c) => /^إضافة (\S+)$/.exec(c)?.[1]).filter((x): x is string => !!x);
      if (added.length) {
        // الأتواب المضافة تُطبع ستيكراتها بعد الحفظ مباشرة (يبقى النموذج مفتوحاً حتى الإغلاق)
        const fresh = await getIntakeDispatchSlip(slip.id).catch(() => null);
        const ids = (fresh?.lines ?? []).filter((l) => added.includes(l.barcode)).map((l) => l.fabric_roll_id);
        if (ids.length) { setPrintIds(ids); setNewRolls([]); return; }
      }
      onSaved();
    } catch (e) {
      const errObj = e as { message?: string; body?: { code?: string; overReceipt?: OverReceiptDetails } };
      const body = errObj.body;
      if ((body?.code === 'OVER_RECEIPT' || body?.code === 'OVER_RECEIPT_MISMATCH' || body?.code === 'FORBIDDEN') && body.overReceipt) {
        setOverReceiptPrompt({
          details: body.overReceipt,
          errorMessage: body.code === 'OVER_RECEIPT' ? undefined : errObj.message,
        });
      } else {
        setOverReceiptPrompt(null);
        setErr(e instanceof Error ? e.message : 'تعذّر الحفظ');
      }
    } finally { setBusy(false); }
  };
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" dir="rtl">
      <div className="max-h-[90vh] w-full max-w-3xl space-y-3 overflow-auto rounded-2xl bg-white p-5 shadow-xl">
        <h3 className="text-lg font-black">تعديل الإرسالية {slip.slip_no} <span className="text-xs font-normal text-slate-500">(قبل الترحيل فقط)</span></h3>
        {posted && <EditRequestBar entityType="INTAKE_SLIP" entityId={slip.id} direct={canDirectPosted} onAllowed={setPostedAllowed} />}
        {err && <div role="alert" className="rounded-lg bg-rose-50 p-2 text-sm font-bold text-rose-700">{err}</div>}
        {limited && <p className="rounded bg-slate-50 p-2 text-[11px] text-slate-600">هذا النوع يسمح بتعديل تاريخ الحركة وخصائص الأتواب (العرض، GSM، اللوط) فقط؛ المورد والكميات لها مساراتها.</p>}
        {!limited && !extBatch && slip.slip_type !== 'ITEM_CREATION' && <div className="space-y-1">
          <span className="text-xs font-bold text-slate-600">المورد / الجهة</span>
          <SmartPartySearch options={suppliers} selectedId={sid} onSelect={(id) => { if (id || slip.slip_type !== 'PURCHASE') setSid(id); }} placeholder="ابحث باسم المورد أو كوده أو هاتفه" />
        </div>}
        {!limited && !extBatch && <label className="block space-y-1">
          <span className="text-xs font-bold text-slate-600">المستودع <span className="font-normal text-slate-400">(يُنقل كل أتواب الإرسالية، بحركة تدقيق لكل توب)</span></span>
          <select className="w-full rounded-lg border px-3 py-2 text-sm" value={whId} onChange={(e) => setWhId(e.target.value)}>
            {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        </label>}
        <label className="block space-y-1">
          <span className="text-xs font-bold text-slate-600">تاريخ الحركة <span className="font-normal text-slate-400">(تاريخ التسجيل الفعلي يبقى كما هو)</span></span>
          <DateInput
            className="w-full rounded-lg border px-3 py-2 text-sm"
            value={movementDate}
            max={todayYmd()}
            onChange={(e) => setMovementDate(e.target.value)}
            onValidityChange={(info) => {
              if (info.reason === 'above_max') setDateError('لا يمكن اختيار تاريخ مستقبلي');
              else if (info.invalid) setDateError('تاريخ غير صالح');
              else setDateError('');
            }}
          />
          {dateError && (
            <p className="text-xs font-bold text-rose-600" role="alert" data-testid="slip-date-error">
              {dateError}
            </p>
          )}
        </label>
        <table className="w-full text-xs"><thead><tr className="text-right text-slate-500"><th>الباركود</th><th>الخامة</th><th>اللون</th><th>الحالي</th><th>الجديد</th><th>العرض (سم)</th><th>GSM</th><th>اللوط</th>{!limited && <th>إزالة</th>}</tr></thead>
          <tbody>{lines.map((l) => <tr key={l.id} className={`border-t ${removeIds.has(l.id) ? 'bg-rose-50 opacity-60 line-through' : ''}`}>
            <td className="py-1 font-mono font-bold">{l.barcode}</td>
            <td>{limited || extBatch ? l.item_name : <select className="w-36 rounded border p-1" aria-label={`خامة ${l.barcode}`} value={itemSel[l.id] ?? l.item_id ?? ''} onChange={(e) => setItemSel({ ...itemSel, [l.id]: e.target.value })}>{!items.some((i) => i.id === (l.item_id ?? '')) && <option value={l.item_id ?? ''}>{l.item_name}</option>}{items.map((i) => <option key={i.id} value={i.id}>{i.name}</option>)}</select>}</td>
            <td>{limited || extBatch ? (l.color_name_ar ?? '—') : <select className="w-28 rounded border p-1" aria-label={`لون ${l.barcode}`} value={colorSel[l.id] ?? l.color_id ?? ''} onChange={(e) => setColorSel({ ...colorSel, [l.id]: e.target.value })}><option value="">بلا لون</option>{colors.map((c) => <option key={c.id} value={c.id}>{c.name_ar} {c.color_code}</option>)}</select>}</td>
            <td className="font-mono">{cur(l)} {byW(l) ? 'كغ' : 'م'}</td>
            <td><input type="number" min="0" step="0.01" disabled={limited} className="w-28 rounded border p-1 disabled:opacity-40" aria-label={`قيمة جديدة ${l.barcode}`} value={vals[l.id] ?? ''} onChange={(e) => setVals({ ...vals, [l.id]: e.target.value })} placeholder={byW(l) ? 'الوزن' : 'الطول'} /></td>
            <td><input type="number" min="0" step="0.1" className="w-20 rounded border p-1" aria-label={`عرض ${l.barcode}`} value={attrs[l.id]?.w ?? l.width_cm ?? ''} onChange={(e) => setAttr(l.id, 'w', e.target.value)} /></td>
            <td><input type="number" min="0" step="1" className="w-20 rounded border p-1" aria-label={`GSM ${l.barcode}`} value={attrs[l.id]?.g ?? l.gsm ?? ''} onChange={(e) => setAttr(l.id, 'g', e.target.value)} /></td>
            <td><input className="w-24 rounded border p-1" aria-label={`لوط ${l.barcode}`} value={attrs[l.id]?.lot ?? l.lot_no ?? ''} onChange={(e) => setAttr(l.id, 'lot', e.target.value)} /></td>
            {!limited && <td><input type="checkbox" aria-label={`إزالة ${l.barcode}`} checked={removeIds.has(l.id)} onChange={(e) => setRemoveIds((p) => { const n = new Set(p); if (e.target.checked) n.add(l.id); else n.delete(l.id); return n; })} /></td>}
          </tr>)}</tbody></table>
        {!limited && <div className="space-y-2 rounded-lg border border-dashed p-2">
          <div className="flex items-center justify-between"><b className="text-xs text-slate-700">إضافة أتواب جديدة إلى هذه الإرسالية (باركود جديد لكل توب، وتُحفظ في نفس رقم الإرسالية)</b>
            <button type="button" className="rounded border px-2 py-1 text-xs font-bold" onClick={() => setAddOpen((v) => !v)}>{addOpen ? 'إخفاء' : '+ توب'}</button></div>
          {(addOpen || newRolls.length > 0) && <SlipAddRollsEntry stage={warehouses.find((w) => w.id === whId)?.fabric_stage === 'RAW' ? 'RAW' : 'FINISHED'} warehouseId={whId || null} rolls={newRolls} onChange={setNewRolls} />}
        </div>}
        {printIds && <div className="space-y-2 rounded-lg bg-emerald-50 p-2"><p className="text-sm font-bold text-emerald-800">تم الحفظ في نفس رقم الإرسالية {slip.slip_no}.</p><PrintRollsBar rollIds={printIds} title="الأتواب المضافة" /><button type="button" className="rounded-lg border px-4 py-2 text-sm" onClick={onSaved}>إغلاق</button></div>}
        <textarea className="w-full rounded border p-2 text-sm" rows={2} placeholder="سبب التعديل (مطلوب، يُسجَّل بحركة مخزون لكل توب)" value={reason} onChange={(e) => setReason(e.target.value)} />
        <p className="text-[11px] text-slate-500">الأسطر المسعّرة تُعاد حساب إجمالياتها تلقائياً بالسعر نفسه. بعد الترحيل لفاتورة شراء أو الاعتماد لا يُسمح بالتعديل.</p>
        <div className="flex gap-2">
          <button type="button" disabled={busy || !!printIds || Boolean(dateError) || reason.trim().length < 3 || !anyChange || (posted && !canDirectPosted && !postedAllowed)} className="rounded-lg bg-indigo-700 px-4 py-2 text-sm font-bold text-white disabled:opacity-40" onClick={() => void save()}>حفظ التعديل</button>
          <button type="button" className="rounded-lg border px-4 py-2 text-sm" onClick={onClose}>إغلاق</button>
        </div>
      </div>
      {overReceiptPrompt && (
        <OverReceiptConfirmModal
          details={overReceiptPrompt.details}
          userRole={user?.role}
          busy={busy}
          errorMessage={overReceiptPrompt.errorMessage}
          onConfirm={(confirmation) => void save(confirmation)}
          onCancel={() => setOverReceiptPrompt(null)}
        />
      )}
    </div>
  );
};
