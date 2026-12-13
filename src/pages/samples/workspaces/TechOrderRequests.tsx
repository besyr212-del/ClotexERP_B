import React, { useCallback, useEffect, useState } from 'react';
import { tx } from '../../../lib/orders/orderI18n';
import { useToast } from '../../../components/NonBlockingToast';
import { REQUEST_STATE_AR, fetchTechOrderRequests, setTechOrderRequestSpec, type LineRequest } from '../../../lib/api/orderTrackingApi';

/** طلبات التصنيع/التجهيز الواردة من الطلبيات: المكتب الفني يحدد المواصفات فتصبح «المواصفات جاهزة». بلا أي بيانات مالية. */
export const TechOrderRequests: React.FC<{ canAct: boolean }> = ({ canAct }) => {
  const { showToast } = useToast();
  const [list, setList] = useState<LineRequest[]>([]); const [open, setOpen] = useState<string | null>(null); const [text, setText] = useState(''); const [busy, setBusy] = useState(false);
  const load = useCallback(() => { void fetchTechOrderRequests().then(setList).catch(() => undefined); }, []);
  useEffect(load, [load]);
  const save = async (id: string) => {
    if (!text.trim() || busy) return; setBusy(true);
    try { await setTechOrderRequestSpec(id, text.trim()); showToast({ type: 'success', message: tx('سُجّلت المواصفات وأُشعر مقدّم الطلب') }); setOpen(null); setText(''); load(); }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : tx('تعذر الحفظ') }); } finally { setBusy(false); }
  };
  if (!list.length) return null;
  return (
    <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50/40 p-3" data-testid="tech-order-requests">
      <div className="font-bold">{tx('طلبات واردة من الطلبيات')} ({list.length})</div>
      {list.map((r) => (
        <div key={r.id} className="rounded border bg-white p-2 text-sm">
          <div className="flex flex-wrap items-center gap-2"><b>{r.orderNo}</b><span>{r.customerName}</span><span>{r.materialName} {r.colorName}</span><span>{r.qtyM} {tx('م')}</span>
            <span className="rounded bg-slate-100 px-1.5 text-xs">{r.kind === 'MANUFACTURE' ? tx('تصنيع') : tx('تجهيز')} — {tx(REQUEST_STATE_AR[r.state])}</span>
            {canAct && r.state === 'PENDING_TECH' && <button type="button" className="rounded bg-indigo-600 px-2 py-1 text-xs text-white" onClick={() => { setOpen(r.id); setText(''); }}>{tx('تحديد المواصفات')}</button>}</div>
          {r.note && <div className="text-xs text-slate-600">{tx('ملاحظة الطلب')}: {r.note}</div>}
          {open === r.id && <div className="mt-2 flex gap-2"><textarea rows={2} className="flex-1 rounded-lg border px-2 py-1 text-sm" placeholder={tx('المواصفات الفنية المطلوبة (نوع الخامة، الوزن، العرض، الخيوط…)')} value={text} onChange={(e) => setText(e.target.value)} />
            <button type="button" disabled={busy || !text.trim()} onClick={() => void save(r.id)} className="rounded-lg bg-indigo-600 px-3 text-xs font-bold text-white disabled:opacity-50">{tx('حفظ')}</button></div>}
        </div>))}
    </div>
  );
};
