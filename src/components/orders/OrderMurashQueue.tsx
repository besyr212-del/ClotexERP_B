import React, { useCallback, useEffect, useState } from 'react';
import { tx } from '../../lib/orders/orderI18n';
import { useToast } from '../NonBlockingToast';
import { usePromptDialog } from '../common/PromptDialog';
import { PRIORITY_LABELS, fetchMurashOrders, murashOrderAction, type MurashOrderRow, type TrackingPriority } from '../../lib/api/orderTrackingApi';

const STATE_LABELS: Record<string, string> = { AWAITING_REVIEW: 'بانتظار مراجعة المرش', IN_FOLLOWUP: 'قيد المتابعة', ON_HOLD: 'معلّقة', CLOSED_AGREED: 'مغلقة باتفاق' };

/** طابور المرش: الطلبيات الجديدة بانتظار المراجعة والمعلّقة، مع إجراءات الحالة. الحالة العامة للطلبية (status) لا تتغير هنا إلا عند الإغلاق باتفاق. */
export const OrderMurashQueue: React.FC<{ canEdit: boolean; onOpenOrder?: (id: string) => void; onChanged: () => void }> = ({ canEdit, onOpenOrder, onChanged }) => {
  const { showToast } = useToast();
  const { ask, dialog } = usePromptDialog();
  const [rows, setRows] = useState<MurashOrderRow[]>([]);
  const load = useCallback(() => { void fetchMurashOrders().then((r) => setRows(r.filter((x) => x.murash_state === 'AWAITING_REVIEW' || x.murash_state === 'ON_HOLD'))).catch(() => setRows([])); }, []);
  useEffect(() => { load(); }, [load]);
  const act = async (id: string, body: Parameters<typeof murashOrderAction>[1]) => {
    try { await murashOrderAction(id, body); showToast({ type: 'success', message: tx('تم') }); load(); onChanged(); }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذر التنفيذ' }); }
  };
  if (!rows.length) return null;
  return (
    <div className="rounded-xl border border-indigo-200 bg-indigo-50 p-3" dir="rtl" data-testid="murash-queue">
      {dialog}
      <div className="mb-1 font-bold text-indigo-900">{tx('طلبيات تحتاج إجراء المرش (')}{rows.length})</div>
      <table className="w-full text-xs"><tbody>{rows.map((r) => (
        <tr key={r.id} className="border-t border-indigo-100">
          <td className="py-1"><button type="button" className="text-indigo-700 underline" onClick={() => onOpenOrder?.(r.id)}>{r.order_no}</button> · {r.customer_name}</td>
          <td>{STATE_LABELS[r.murash_state ?? '']}{r.murash_reason ? ` — ${r.murash_reason}` : ''}</td>
          <td>{PRIORITY_LABELS[r.order_priority as TrackingPriority]} · {r.delivery_mode === 'FULL_ONLY' ? tx('تسليم كامل فقط') : tx('تسليم جزئي مقبول')}</td>
          <td className="space-x-2 space-x-reverse whitespace-nowrap">{canEdit && (<>
            {r.murash_state === 'AWAITING_REVIEW' && <button type="button" data-testid={`accept-${r.order_no}`} className="text-emerald-700 underline" onClick={() => void act(r.id, { action: 'accept' })}>{tx('قبول المراجعة')}</button>}
            {r.murash_state === 'ON_HOLD' && <button type="button" className="text-emerald-700 underline" onClick={() => void act(r.id, { action: 'resume' })}>{tx('استئناف')}</button>}
            <button type="button" className="underline" onClick={async () => { const v = await ask(tx('نمط التسليم: اكتب 1 للجزئي، 2 للكامل فقط')); if (v === '1' || v === '2') void act(r.id, { action: 'meta', deliveryMode: v === '1' ? 'PARTIAL_OK' : 'FULL_ONLY' }); }}>{tx('نمط التسليم')}</button>
            <button type="button" className="underline" onClick={async () => { const v = await ask(tx('سماحية الكمية للطلبية % (فارغ = حسب العميل)')); if (v === null) return; void act(r.id, { action: 'meta', tolerancePct: v.trim() === '' ? null : Number(v) }); }}>{tx('السماحية')}</button>
            <button type="button" className="text-amber-700 underline" onClick={async () => { const why = await ask(tx('سبب التعليق')); if (why?.trim()) void act(r.id, { action: 'hold', reason: why.trim() }); }}>{tx('تعليق')}</button>
            <button type="button" className="text-rose-700 underline" onClick={async () => { const why = await ask(tx('إغلاق باتفاق: سيُلغى المتبقي غير المسلّم. اكتب السبب')); if (why?.trim() && window.confirm(tx('تأكيد إغلاق الطلبية باتفاق؟'))) void act(r.id, { action: 'close_agreed', reason: why.trim() }); }}>{tx('إغلاق باتفاق')}</button>
          </>)}</td></tr>))}</tbody></table>
    </div>
  );
};
