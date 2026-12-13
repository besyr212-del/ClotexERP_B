import React, { useCallback, useEffect, useState } from 'react';
import { usePromptDialog } from '../common/PromptDialog';
import { tx } from '../../lib/orders/orderI18n';
import { useToast } from '../NonBlockingToast';
import { REQUEST_STATE_AR, createLineRequestApi, fetchLineRequests, setLineRequestState, type LineRequest } from '../../lib/api/orderTrackingApi';

const cls = 'rounded-lg border border-slate-300 px-2 py-1.5 text-sm';
/** طلب تصنيع/تجهيز للمكتب الفني من بند الطلبية — لا يشترط بطاقة مواصفات ولا ينشئ أمر إنتاج أو مخزوناً. */
export const LineRequestsPanel: React.FC<{ lineId: string; maxQty: number }> = ({ lineId, maxQty }) => {
  const { showToast } = useToast();
  const { ask, dialog } = usePromptDialog();
  const [list, setList] = useState<LineRequest[]>([]); const [kind, setKind] = useState<'MANUFACTURE' | 'FINISHING'>('MANUFACTURE');
  const [qty, setQty] = useState(''); const [note, setNote] = useState(''); const [busy, setBusy] = useState(false);
  const load = useCallback(() => { void fetchLineRequests(lineId).then(setList).catch(() => undefined); }, [lineId]);
  useEffect(load, [load]);
  const send = async () => {
    const q = Number(qty); if (!(q > 0)) return; setBusy(true);
    try { const r = await createLineRequestApi(lineId, { kind, qtyM: q, note: note.trim() || null }); showToast({ type: r.duplicate ? 'warning' : 'success', message: r.duplicate ? tx('يوجد طلب مفتوح من هذا النوع') : tx('أُرسل الطلب للمكتب الفني') }); setQty(''); setNote(''); load(); }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : tx('تعذر الإرسال') }); } finally { setBusy(false); }
  };
  const move = async (r: LineRequest, state: 'IN_PROGRESS' | 'DONE' | 'CANCELLED') => {
    let reason: string | undefined;
    if (state === 'CANCELLED') { reason = (await ask(tx('سبب الإلغاء'))) ?? ''; if (!reason.trim()) return; }
    try { await setLineRequestState(r.id, state, reason); load(); } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : tx('تعذر التنفيذ') }); }
  };
  return (
    <div className="space-y-2 rounded-xl border border-amber-200 bg-amber-50/40 p-3 text-sm" data-testid="line-requests">
      <div className="font-bold text-slate-800">{tx('طلبات للمكتب الفني')}</div>
      <div className="flex flex-wrap items-center gap-2">
        <select className={cls} value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}><option value="MANUFACTURE">{tx('طلب تصنيع')}</option><option value="FINISHING">{tx('طلب تجهيز')}</option></select>
        <input className={`${cls} w-28`} type="number" min="0" max={maxQty} placeholder={tx('الكمية (م)')} value={qty} onChange={(e) => setQty(e.target.value)} />
        <input className={`${cls} flex-1`} placeholder={tx('ملاحظات للمكتب الفني')} value={note} onChange={(e) => setNote(e.target.value)} />
        <button type="button" disabled={busy || !(Number(qty) > 0)} onClick={() => void send()} className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50">{tx('إرسال')}</button>
      </div>
      <div className="text-xs text-slate-500">{tx('لا يلزم اختيار بطاقة مواصفات؛ المكتب الفني يحدد المواصفات.')}</div>
      {list.map((r) => (
        <div key={r.id} className="flex flex-wrap items-center gap-2 rounded border bg-white p-2 text-xs">
          <b>{r.kind === 'MANUFACTURE' ? tx('تصنيع') : tx('تجهيز')}</b><span>{r.qtyM} {tx('م')}</span><span className="rounded bg-slate-100 px-1.5">{tx(REQUEST_STATE_AR[r.state])}</span>
          {r.techNote && <span className="text-slate-600">{tx('المواصفات')}: {r.techNote}</span>}
          {r.state === 'SPEC_READY' && <button type="button" className="rounded border px-2 py-0.5" onClick={() => void move(r, 'IN_PROGRESS')}>{tx('بدء التنفيذ')}</button>}
          {r.state === 'IN_PROGRESS' && <button type="button" className="rounded border px-2 py-0.5" onClick={() => void move(r, 'DONE')}>{tx('تم')}</button>}
          {!['DONE', 'CANCELLED'].includes(r.state) && <button type="button" className="rounded border border-rose-300 px-2 py-0.5 text-rose-700" onClick={() => void move(r, 'CANCELLED')}>{tx('إلغاء')}</button>}
        </div>))}
      {dialog}
    </div>
  );
};
