import React, { useEffect, useState } from 'react';
import { tx } from '../../lib/orders/orderI18n';
import { useToast } from '../NonBlockingToast';
import { usePromptDialog } from '../common/PromptDialog';
import { PRIORITY_LABELS, closeReservationRequest, fetchOrderArrivals, fetchReservationRequests, type ArrivalGroup, type ReservationRequestRow, type TrackingPriority } from '../../lib/api/orderTrackingApi';

const fmt = (n: number) => (Math.round(n * 100) / 100).toLocaleString('en-US');

/** بضاعة جاهزة غير محجوزة مطابقة (بالأكواد) لبنود مفتوحة. التوزيع المقترح للمعلومة فقط — الحجز يتم من شاشة الحجوزات. */
export const OrderArrivalsPanel: React.FC<{ onOpenOrder: (id: string) => void }> = ({ onOpenOrder }) => {
  const { showToast } = useToast();
  const { ask, dialog } = usePromptDialog();
  const [groups, setGroups] = useState<ArrivalGroup[] | null>(null);
  const [days, setDays] = useState(7);
  const [reqs, setReqs] = useState<ReservationRequestRow[]>([]);
  const loadReqs = React.useCallback(() => { void fetchReservationRequests().then(setReqs).catch(() => undefined); }, []);
  useEffect(() => { loadReqs(); }, [loadReqs]);
  useEffect(() => {
    let stale = false;
    setGroups(null);
    void fetchOrderArrivals(days).then((g) => { if (!stale) setGroups(g); }).catch((e) => showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذر التحميل' }));
    return () => { stale = true; };
  }, [days, showToast]);
  return (
    <div className="space-y-3" dir="rtl" data-testid="order-arrivals">
      {dialog}
      <div className="flex items-center gap-2 text-sm">
        <span>{tx('اعتبر «جديداً» ما دخل خلال')}</span>
        <select value={days} onChange={(e) => setDays(Number(e.target.value))} className="rounded-lg border px-2 py-1">{[3, 7, 14, 30].map((d) => <option key={d} value={d}>{d} {tx('أيام')}</option>)}</select>
        <span className="text-xs text-slate-500">{tx('المطابقة بكود الدسان وكود اللون، لا بالاسم وحده. لا يتم أي حجز تلقائي.')}</span>
      </div>
      {reqs.length > 0 && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-3" data-testid="reservation-requests">
          <div className="mb-1 font-bold text-amber-900">{tx('طلبات حجز بانتظار المخزن (')}{reqs.length})</div>
          <table className="w-full text-xs"><tbody>{reqs.map((r) => (
            <tr key={r.id} className="border-t border-amber-200"><td className="py-1">{r.material_name} {r.color_name} <span className="text-slate-500">{r.roll_no || r.dsam_number}</span></td>
              <td><button type="button" className="text-indigo-700 underline" onClick={() => onOpenOrder(r.order_id)}>{tx('طلبية')} {r.order_no}</button> · {r.customer_name}</td>
              <td className="font-bold">{r.qty}</td><td className="text-slate-500">{r.requested_by_name}</td>
              <td className="space-x-2 space-x-reverse whitespace-nowrap">
                <a className="text-emerald-700 underline" href={`/inventory/reservations?order=${r.order_id}`}>{tx('حجز الأتواب')}</a>
                <button type="button" className="text-slate-700 underline" onClick={async () => { try { await closeReservationRequest(r.id, 'DONE'); loadReqs(); } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : tx('تعذر') }); } }}>{tx('تم الحجز')}</button>
                <button type="button" className="text-rose-700 underline" onClick={async () => { const why = await ask(tx('سبب الرفض')); if (!why?.trim()) return; try { await closeReservationRequest(r.id, 'REJECT', why.trim()); loadReqs(); } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : tx('تعذر') }); } }}>{tx('رفض')}</button>
              </td></tr>))}</tbody></table>
        </div>)}
      {!groups && <div className="text-sm text-slate-500">{tx('جارٍ التحميل…')}</div>}
      {groups?.length === 0 && <div className="rounded-xl border bg-white p-8 text-center text-slate-400">{tx('لا توجد بضاعة جاهزة مطابقة لبنود تحتاج تأميناً')}</div>}
      {groups?.map((g) => (
        <div key={g.key} className="rounded-xl border border-slate-200 bg-white p-3">
          <div className="mb-2 flex flex-wrap items-center gap-3">
            <b>{g.materialName}</b><span className="text-slate-500">{g.designCode || '—'}</span><span>{g.colorName} {g.colorCode && <span className="text-xs text-slate-400">({g.colorCode})</span>}</span>
            <span className="mr-auto text-sm">{tx('متاح')} <b>{fmt(g.availableQty)}</b> ({g.availableRolls} {tx('توب) · جديد')} <b className={g.newRolls ? 'text-emerald-700' : ''}>{fmt(g.newQty)}</b> ({g.newRolls}{tx(') · مطلوب تأمينه')} <b>{fmt(g.needQty)}</b></span>
          </div>
          <table className="w-full text-xs"><thead className="text-slate-500"><tr><th className="text-right">{tx('الطلبية')}</th><th className="text-right">{tx('العميل')}</th><th className="text-right">{tx('الأولوية')}</th><th className="text-right">{tx('موعد التسليم')}</th><th className="text-right">{tx('المتبقي للتأمين')}</th><th className="text-right">{tx('المقترح')}</th></tr></thead>
            <tbody>{g.lines.map((l) => (
              <tr key={l.lineId} className="border-t"><td><button type="button" className="text-indigo-700 underline" onClick={() => onOpenOrder(l.orderId)}>{l.orderNo}</button></td><td>{l.customerName}</td>
                <td>{PRIORITY_LABELS[l.priority as TrackingPriority] ?? l.priority}</td><td>{l.agreedDeliveryDate ?? '—'}</td><td>{fmt(l.remainingSupply)}</td><td className="font-bold">{fmt(l.suggested)}</td></tr>))}</tbody></table>
        </div>))}
    </div>
  );
};
