import React, { useEffect, useState } from 'react';
import { tx } from '../../lib/orders/orderI18n';
import { useToast } from '../NonBlockingToast';
import { SOURCE_METHOD_LABELS, fetchSourcingPlan, saveSourcingPlan, type SourceMethod, type SourcePlanItem } from '../../lib/api/orderTrackingApi';

const METHODS = Object.keys(SOURCE_METHOD_LABELS) as SourceMethod[];
const cls = 'w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm';
const f3 = (n: number) => (Math.round(n * 1000) / 1000).toLocaleString('en-US');

/** خطة تأمين البند: توزيع الكمية على (جاهز / خام / تصنيع / شراء). خطة مستهدفة فقط — لا حجز ولا حركة مخزنية. */
export const SourcingPlanPanel: React.FC<{ lineId: string; canEdit: boolean; onSaved: (stock: number, manufacture: number) => void }> = ({ lineId, canEdit, onSaved }) => {
  const { showToast } = useToast();
  const [qty, setQty] = useState<Record<SourceMethod, string>>({ READY_STOCK: '', RAW_STOCK: '', MANUFACTURE: '', EXTERNAL_PURCHASE: '' });
  const [date, setDate] = useState<Record<SourceMethod, string>>({ READY_STOCK: '', RAW_STOCK: '', MANUFACTURE: '', EXTERNAL_PURCHASE: '' });
  const [form, setForm] = useState<'RAW' | 'READY'>('RAW');
  const [max, setMax] = useState(0); const [busy, setBusy] = useState(false);
  useEffect(() => {
    void fetchSourcingPlan(lineId).then((p) => {
      setMax(Math.max(0, p.orderedM - p.cancelledM));
      const q = { READY_STOCK: '', RAW_STOCK: '', MANUFACTURE: '', EXTERNAL_PURCHASE: '' } as Record<SourceMethod, string>; const d = { ...q };
      for (const it of p.planned.items) { q[it.method] = String(it.qty); d[it.method] = it.expectedDate ?? ''; if (it.method === 'EXTERNAL_PURCHASE' && it.arrivalForm) setForm(it.arrivalForm); }
      setQty(q); setDate(d);
    }).catch(() => undefined);
  }, [lineId]);
  const sum = METHODS.reduce((a, m) => a + (Number(qty[m]) || 0), 0);
  const over = sum > max + 0.0005;
  const save = async () => {
    const items: SourcePlanItem[] = METHODS.filter((m) => Number(qty[m]) > 0).map((m) => ({ method: m, qty: Number(qty[m]), expectedDate: date[m] || null, arrivalForm: m === 'EXTERNAL_PURCHASE' ? form : null }));
    setBusy(true);
    try {
      await saveSourcingPlan(lineId, items);
      const stock = Number(qty.READY_STOCK) || 0;
      onSaved(stock, sum - stock);
      showToast({ type: 'success', message: tx('حُفظت خطة التأمين') });
    } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : tx('تعذر الحفظ') }); } finally { setBusy(false); }
  };
  return (
    <div className="space-y-2 rounded-xl border border-indigo-200 bg-indigo-50/40 p-3" data-testid="sourcing-plan">
      <div className="font-bold text-slate-800">{tx('خطة التأمين (مستهدفة وليست جاهزة)')}</div>
      <div className="space-y-1.5">{METHODS.map((m) => (
        <div key={m} className="grid grid-cols-[1fr_90px_130px] items-center gap-2 text-xs">
          <span>{tx(SOURCE_METHOD_LABELS[m])}{m === 'EXTERNAL_PURCHASE' && <select className="ms-2 rounded border text-xs" value={form} onChange={(e) => setForm(e.target.value as 'RAW' | 'READY')}><option value="RAW">{tx('يصل خاماً')}</option><option value="READY">{tx('يصل جاهزاً')}</option></select>}</span>
          <input className={cls} type="number" min="0" disabled={!canEdit} value={qty[m]} onChange={(e) => setQty({ ...qty, [m]: e.target.value })} />
          <input className={cls} type="date" disabled={!canEdit || m === 'READY_STOCK'} value={date[m]} onChange={(e) => setDate({ ...date, [m]: e.target.value })} title={tx('الموعد المتوقع')} />
        </div>))}</div>
      <div className={`text-xs ${over ? 'text-rose-700' : 'text-slate-500'}`}>{tx('المجموع')} {f3(sum)} {tx('من')} {f3(max)} — {tx('غير مخطط')} {f3(Math.max(0, max - sum))}</div>
      {canEdit && <button type="button" data-testid="sourcing-save" disabled={busy || over} onClick={() => void save()} className="rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50">{tx('حفظ خطة التأمين')}</button>}
    </div>
  );
};
