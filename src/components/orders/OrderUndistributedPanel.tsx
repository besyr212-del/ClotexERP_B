import React, { useState } from 'react';
import type { CustomerOrder } from '../../types';
import { useToast } from '../NonBlockingToast';
import { distributeUndistributedApi } from '../../lib/api/customerOrdersApi';

const inputCls = 'rounded-lg border border-slate-300 px-2 py-1 text-sm';
const n3 = (n: number) => (Math.round(n * 1000) / 1000).toLocaleString('en-US');

/** «كمية غير موزعة على الألوان»: صف ظاهر في الطلبية يُوزَّع لاحقاً على ألوان فعلية. الإجمالي ثابت ولا حجز ولا تسليم قبل التوزيع. */
export const OrderUndistributedPanel: React.FC<{ order: CustomerOrder; onChanged?: () => void }> = ({ order, onChanged }) => {
  const { showToast } = useToast();
  const lines = (order.items ?? []).filter((l) => l.isUndistributed);
  const [open, setOpen] = useState<string | null>(null);
  const [rows, setRows] = useState<Array<{ colorName: string; colorCode: string; qty: string }>>([{ colorName: '', colorCode: '', qty: '' }]);
  const [busy, setBusy] = useState(false);
  if (!lines.length) return null;
  const line = lines.find((l) => l.id === open) ?? null;
  const sum = rows.reduce((a, r) => a + (Number(r.qty) || 0), 0);
  const remain = line ? Number(line.length) - sum : 0;
  const submit = async () => {
    if (!line || busy) return; setBusy(true);
    try {
      await distributeUndistributedApi(order.id, line.id, rows.filter((r) => r.colorName.trim() && Number(r.qty) > 0).map((r) => ({ colorName: r.colorName.trim(), colorCode: r.colorCode.trim() || undefined, qty: Number(r.qty) })));
      showToast({ type: 'success', message: 'تم توزيع الكمية على الألوان' });
      setOpen(null); setRows([{ colorName: '', colorCode: '', qty: '' }]); onChanged?.();
    } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذر التوزيع' }); } finally { setBusy(false); }
  };
  return (
    <div className="mx-4 mb-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm" data-testid="undistributed-panel">
      {lines.map((l) => (
        <div key={l.id} className="flex flex-wrap items-center justify-between gap-2">
          <span>كمية غير موزعة على الألوان — {l.materialName}: <b data-testid="undistributed-qty">{n3(Number(l.length))}</b> {l.unitType === 'kg' ? 'كجم' : 'متر'}
            <span className="ms-2 text-xs text-amber-700">(لا حجز ولا تسليم قبل التوزيع على لون فعلي)</span></span>
          <button type="button" data-testid="undistributed-distribute" className="rounded-lg bg-amber-600 px-3 py-1 text-white" onClick={() => setOpen(l.id)}>توزيع على الألوان</button>
        </div>
      ))}
      {line && (
        <div className="fixed inset-0 z-[70] flex items-start justify-center overflow-y-auto bg-black/40 p-4" onMouseDown={(e) => { if (e.target === e.currentTarget) setOpen(null); }}>
          <div className="w-full max-w-lg rounded-2xl bg-white p-4 shadow-xl" role="dialog">
            <h3 className="mb-2 font-bold">توزيع {n3(Number(line.length))} على الألوان</h3>
            {rows.map((r, i) => (
              <div key={i} className="mb-1 grid grid-cols-[1fr_5rem_6rem] gap-1">
                <input placeholder="اللون" className={inputCls} value={r.colorName} onChange={(e) => setRows(rows.map((x, k) => (k === i ? { ...x, colorName: e.target.value } : x)))} />
                <input placeholder="الكود" className={inputCls} value={r.colorCode} onChange={(e) => setRows(rows.map((x, k) => (k === i ? { ...x, colorCode: e.target.value } : x)))} />
                <input placeholder="الكمية" type="number" min="0" className={inputCls} value={r.qty} onChange={(e) => setRows(rows.map((x, k) => (k === i ? { ...x, qty: e.target.value } : x)))} />
              </div>
            ))}
            <button type="button" className="mb-2 text-xs text-indigo-600" onClick={() => setRows([...rows, { colorName: '', colorCode: '', qty: '' }])}>+ لون</button>
            <div className={`rounded-lg p-2 ${remain < 0 ? 'bg-rose-50 text-rose-700' : 'bg-slate-50'}`}>يتبقى غير موزع بعد هذا التوزيع: <b>{n3(Math.max(0, remain))}</b>{remain < 0 && ' — تجاوز الكمية المتاحة'}</div>
            <div className="mt-3 flex justify-end gap-2"><button type="button" className="rounded-lg border px-3 py-1.5" onClick={() => setOpen(null)}>إلغاء</button>
              <button type="button" data-testid="undistributed-confirm" disabled={busy || sum <= 0 || remain < 0} className="rounded-lg bg-indigo-600 px-4 py-1.5 text-white disabled:opacity-50" onClick={() => void submit()}>توزيع</button></div>
          </div>
        </div>
      )}
    </div>
  );
};
