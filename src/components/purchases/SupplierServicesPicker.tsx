import { useEffect, useMemo, useState } from 'react';
import { listSupplierServicesApi, type SupplierServiceLink } from '../../lib/api/externalMfgApi';
import { DateInput } from '../common/DateInput';

export interface PickerRoll {
  id: string;
  barcode: string;
  item_id?: string | null;
  item_name?: string | null;
  length_m?: string | number | null;
  actual_weight_kg?: string | number | null;
  calculated_weight_kg?: string | number | null;
  entry_basis?: string | null;
}
export interface ServiceSel { serviceId: string; basis: 'METER' | 'KG' | 'ROLL' | 'FIXED'; scope: 'JOB' | 'ITEM' | 'ROLLS'; itemId: string; rollIds: string[]; quantity?: string }
export interface PickerValue { services: ServiceSel[]; dueDate: string }

export function autoServiceQuantity(s: Pick<ServiceSel, 'basis' | 'scope' | 'itemId' | 'rollIds'>, rolls: PickerRoll[]): number {
  const scoped = s.scope === 'ROLLS' ? rolls.filter((r) => s.rollIds.includes(r.id)) : s.scope === 'ITEM' ? rolls.filter((r) => r.item_id === s.itemId) : rolls;
  if (s.basis === 'FIXED') return 1;
  if (s.basis === 'ROLL') return Math.max(1, scoped.length);
  if (s.basis === 'KG' && scoped.length > 0) {
    const weights = scoped.map((r) => r.entry_basis === 'WEIGHT' ? Number(r.length_m ?? 0) : Number(r.actual_weight_kg ?? r.calculated_weight_kg ?? 0));
    if (weights.every((w) => w > 0)) return Math.round(weights.reduce((n, w) => n + w, 0) * 1000) / 1000;
  }
  return Math.round(scoped.reduce((n, r) => n + Number(r.length_m ?? 0), 0) * 1000) / 1000;
}

/** يحوّل اختيارات الخدمات لحمولة الخادم: الكمية اليدوية إن أُدخلت، وإلا مجموع الأتواب المشمولة بوحدتها (أو 1 للمبلغ الثابت). */
export function servicesPayload(v: PickerValue, rolls: PickerRoll[]) {
  return v.services.map((s) => {
    const rawQty = String(s.quantity ?? '').trim();
    const manualQty = rawQty !== '' ? Number(rawQty) : NaN;
    const autoQty = autoServiceQuantity(s, rolls);
    const quantity = s.basis === 'FIXED'
      ? 1
      : Number.isFinite(manualQty) && manualQty > 0
        ? Math.round(manualQty * 1000) / 1000
        : Math.max(autoQty, 0.001);
    return { serviceId: s.serviceId, basis: s.basis, quantity,
      scopeType: s.scope, scopeItemId: s.scope === 'ITEM' ? s.itemId || null : undefined, scopeRollIds: s.scope === 'ROLLS' ? s.rollIds : undefined };
  });
}
export const pickerValid = (v: PickerValue) => v.services.every((s) =>
  (s.scope !== 'ITEM' || s.itemId) &&
  (s.scope !== 'ROLLS' || s.rollIds.length) &&
  (s.basis === 'FIXED' || !String(s.quantity ?? '').trim() || Number(s.quantity) > 0),
);

/** خدمات المورد المرتبطة به فقط (بلا أسعار): اختيار خدمة أو عدة خدمات، ونطاقها على مستوى الإرسالية أو الخامة أو أتواب محددة. */
export function SupplierServicesPicker({ supplierId, rolls, value, onChange, onLoaded, defaultBasis = 'METER' }: { supplierId: string; rolls: PickerRoll[]; value: PickerValue; onChange: (v: PickerValue) => void; onLoaded?: (count: number) => void; defaultBasis?: 'METER' | 'KG' }) {
  const [linked, setLinked] = useState<SupplierServiceLink[] | null>(null);
  useEffect(() => {
    setLinked(null);
    if (!supplierId) return;
    let live = true;
    listSupplierServicesApi(supplierId, true).then((all) => { const r = all.filter((x) => x.domain !== 'YARN'); if (live) { setLinked(r); onLoaded?.(r.length); } }).catch(() => { if (live) setLinked([]); });
    return () => { live = false; };
  }, [supplierId]); // eslint-disable-line react-hooks/exhaustive-deps
  const items = useMemo(() => [...new Map(rolls.filter((r) => r.item_id).map((r) => [r.item_id!, r.item_name ?? r.item_id!])).entries()], [rolls]);
  if (!supplierId) return null;
  if (linked === null) return <p className="text-xs text-slate-500">جارٍ تحميل خدمات المورد…</p>;
  if (!linked.length) return <p className="rounded-lg bg-amber-50 p-3 text-xs font-bold text-amber-800">لم تُربط خدمات بهذا المورد بعد (ملف المورد ← خدمات المصنعية)؛ يُستخدم نوع التجهيز العام.</p>;
  const sel = (id: string) => value.services.find((s) => s.serviceId === id);
  const toggle = (id: string) => onChange({ ...value, services: sel(id) ? value.services.filter((s) => s.serviceId !== id) : [...value.services, { serviceId: id, basis: defaultBasis, scope: 'JOB', itemId: '', rollIds: [], quantity: '' }] });
  const patch = (id: string, p: Partial<ServiceSel>) => onChange({ ...value, services: value.services.map((s) => (s.serviceId === id ? { ...s, ...p } : s)) });
  return <div className="space-y-2 rounded-xl border border-indigo-200 bg-indigo-50/50 p-3" dir="rtl">
    <div className="text-sm font-black text-indigo-900">خدمات المصنعية المطلوبة (من خدمات هذا المورد)</div>
    {linked.map((l) => {
      const s = sel(l.service_id);
      const autoQty = s ? autoServiceQuantity(s, rolls) : 0;
      return <div key={l.service_id} className="rounded-lg bg-white p-2 text-sm">
        <label className="flex items-center gap-2 font-bold"><input type="checkbox" checked={!!s} onChange={() => toggle(l.service_id)} /> {l.name}</label>
        {s && <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          <label>وحدة العمل <select className="rounded border p-1" value={s.basis} onChange={(e) => patch(l.service_id, { basis: e.target.value as ServiceSel['basis'] })}><option value="METER">متر</option><option value="KG">كيلو</option><option value="ROLL">توب</option><option value="FIXED">مبلغ ثابت</option></select></label>
          {s.basis !== 'FIXED' && (
            <label>الكمية <input type="number" min="0.001" step="0.001" dir="ltr" data-testid={`picker-service-qty-${l.service_id}`} className="w-24 rounded border p-1 font-mono" placeholder={autoQty > 0 ? String(autoQty) : 'تلقائي'} value={s.quantity ?? ''} onChange={(e) => patch(l.service_id, { quantity: e.target.value })} /></label>
          )}
          <label>النطاق <select className="rounded border p-1" value={s.scope} onChange={(e) => patch(l.service_id, { scope: e.target.value as ServiceSel['scope'] })}><option value="JOB">كل الإرسالية</option><option value="ITEM">خامة محددة</option><option value="ROLLS">أتواب محددة</option></select></label>
          {s.scope === 'ITEM' && <select className="rounded border p-1" value={s.itemId} onChange={(e) => patch(l.service_id, { itemId: e.target.value })}><option value="">— اختر الخامة —</option>{items.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select>}
          {s.scope === 'ROLLS' && <span className="flex max-h-24 flex-wrap gap-2 overflow-auto">{rolls.map((r) => <label key={r.id} className="flex items-center gap-1 rounded bg-slate-100 px-1"><input type="checkbox" checked={s.rollIds.includes(r.id)} onChange={(e) => patch(l.service_id, { rollIds: e.target.checked ? [...s.rollIds, r.id] : s.rollIds.filter((x) => x !== r.id) })} />{r.barcode}</label>)}</span>}
        </div>}
      </div>;
    })}
    <label className="block text-xs font-bold">موعد الاستلام المتوقع (اختياري، لحساب التأخير) <DateInput className="ms-2 rounded border p-1" value={value.dueDate} onChange={(e) => onChange({ ...value, dueDate: e.target.value })} /></label>
    <p className="text-[11px] text-slate-500">لا تظهر الأسعار هنا. تبقى حركة الإرسال والحجز وخصم المخزون كما هي.</p>
  </div>;
}
