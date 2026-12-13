import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { getSalesPricingView, type SalesPricingView, type SalesPricingViewLine } from '../../lib/api/salesInvoicesApi';
import { applyInvoicePrices } from '../../lib/api/invoicePriceEditApi';
import { ApiRequestError } from '../../lib/api/client';
import { useToast } from '../NonBlockingToast';

interface Group { key: string; material: string; dsan: string; color: string; unit: string; lines: SalesPricingViewLine[]; qty: number; kg: number; itemId: string | null }

const num = (v: string) => { const n = Number(v.replace(',', '.')); return Number.isFinite(n) && n >= 0 ? n : 0; };
const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });

export const pricingStatusOf = (lines: { unitPrice: number }[]) => {
  const priced = lines.filter((l) => l.unitPrice > 0).length;
  if (!lines.length || priced === 0) return { label: 'بانتظار التسعير', cls: 'bg-orange-100 text-orange-800' };
  if (priced < lines.length) return { label: 'مسعّرة جزئياً', cls: 'bg-amber-100 text-amber-800' };
  return { label: 'مسعّرة بالكامل', cls: 'bg-emerald-100 text-emerald-800' };
};

/** تسعير مسودة فاتورة بيع داخل الصفحة: تجميع حسب الخامة/الدسان/اللون، سعر لكل مجموعة أو موحّد للخامة. */
export const SalesInvoicePricingPanel: React.FC<{
  invoiceId: string;
  canConfirm: boolean;
  onChanged: () => void;
  onConfirm: (id: string) => Promise<void>;
}> = ({ invoiceId, canConfirm, onChanged, onConfirm }) => {
  const { showToast } = useToast();
  const [view, setView] = useState<SalesPricingView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [uniform, setUniform] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const v = await getSalesPricingView(invoiceId);
      setView(v);
      const init: Record<string, string> = {};
      for (const g of groupLines(v.lines)) {
        const first = g.lines.find((l) => l.unitPrice > 0);
        if (first) init[g.key] = String(first.unitPrice);
      }
      setPrices(init);
      setErr(null);
    } catch (e) { setErr(e instanceof Error ? e.message : 'تعذر تحميل بنود الفاتورة'); }
  }, [invoiceId]);
  useEffect(() => { void load(); }, [load]);

  const groups = useMemo(() => (view ? groupLines(view.lines) : []), [view]);
  const materials = useMemo(() => {
    const m = new Map<string, Group[]>();
    for (const g of groups) m.set(g.material, [...(m.get(g.material) ?? []), g]);
    return [...m.entries()];
  }, [groups]);

  const groupTotal = (g: Group) => g.lines.reduce((s, l) => s + l.quantity * num(prices[g.key] ?? ''), 0);
  const grand = groups.reduce((s, g) => s + groupTotal(g), 0);
  const unpricedGroups = groups.filter((g) => num(prices[g.key] ?? '') <= 0).length;

  const applyUniform = (material: string, gs: Group[]) => {
    const v = uniform[material] ?? '';
    setPrices((p) => { const n = { ...p }; for (const g of gs) n[g.key] = v; return n; });
  };

  const save = async (andConfirm: boolean) => {
    if (!view) return;
    if (andConfirm && unpricedGroups > 0) {
      showToast({ type: 'warning', message: `يوجد ${unpricedGroups} مجموعة بلا سعر — سعّرها أولاً` });
      return;
    }
    const edits = groups.flatMap((g) => {
      const p = num(prices[g.key] ?? '');
      return p > 0 ? g.lines.filter((l) => Math.abs(l.unitPrice - p) > 1e-6).map((l) => ({ lineId: l.id, unitPrice: p })) : [];
    });
    setBusy(true);
    try {
      if (edits.length) await applyInvoicePrices('SALES', invoiceId, edits, 'تسعير من قائمة المبيعات');
      else if (!andConfirm) { showToast({ type: 'info', message: 'لا توجد أسعار جديدة للحفظ' }); return; }
      showToast({ type: 'success', message: 'تم حفظ التسعير' });
      if (andConfirm) await onConfirm(invoiceId);
      await load();
      onChanged();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof ApiRequestError ? e.message : 'تعذر حفظ التسعير' });
    } finally { setBusy(false); }
  };

  if (err) return <div className="p-4 text-sm text-rose-700">{err}</div>;
  if (!view) return <div className="p-4 text-sm text-slate-500">جارٍ التحميل…</div>;
  const st = pricingStatusOf(view.lines);

  return (
    <div className="p-4 bg-white border-t border-orange-200 space-y-3" dir="rtl">
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span className={`px-2 py-0.5 rounded text-xs font-bold ${st.cls}`}>{st.label}</span>
        <span className="text-slate-600">العميل: <b>{view.customerName}</b></span>
        <span className="text-slate-600">العملة: <b>{view.currency}</b> (لا تحويل تلقائي)</span>
        <span className="text-slate-600">{view.lines.length} توب</span>
        <Link to={`/invoices/sales/${invoiceId}/edit`} className="ms-auto text-xs text-amber-800 bg-amber-50 px-2 py-1 rounded-lg hover:bg-amber-100">تعديل الأتواب/بيانات الفاتورة</Link>
      </div>

      {materials.map(([material, gs]) => (
        <div key={material} className="border border-slate-200 rounded-xl overflow-hidden">
          <div className="flex flex-wrap items-center gap-2 bg-slate-50 px-3 py-2">
            <b className="text-slate-800">{material}</b>
            <span className="text-xs text-slate-500">{gs.reduce((s, g) => s + g.lines.length, 0)} توب</span>
            <span className="ms-auto flex items-center gap-1 text-xs">
              <span className="text-slate-600">سعر موحّد لكل الألوان</span>
              <input inputMode="decimal" value={uniform[material] ?? ''} onChange={(e) => setUniform((u) => ({ ...u, [material]: e.target.value }))}
                className="w-24 border rounded px-2 py-1 text-center" />
              <button type="button" onClick={() => applyUniform(material, gs)} className="px-2 py-1 rounded bg-indigo-600 text-white font-bold hover:bg-indigo-700">تطبيق</button>
            </span>
          </div>
          <table className="w-full text-sm text-right">
            <thead className="text-slate-500 text-xs border-b">
              <tr><th className="px-3 py-1.5">الدسان</th><th className="px-3 py-1.5">اللون</th><th className="px-3 py-1.5">الأتواب</th><th className="px-3 py-1.5">الأمتار</th><th className="px-3 py-1.5">الكيلو</th>
                <th className="px-3 py-1.5">آخر سعر للعميل</th><th className="px-3 py-1.5">السعر / {gs[0]?.unit === 'kg' ? 'كغ' : 'متر'}</th><th className="px-3 py-1.5">الإجمالي</th></tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {gs.map((g) => {
                const last = g.itemId ? view.lastPrices[g.itemId] : undefined;
                return (
                  <tr key={g.key}>
                    <td className="px-3 py-1.5">{g.dsan || '—'}</td>
                    <td className="px-3 py-1.5 font-semibold">{g.color || '—'}</td>
                    <td className="px-3 py-1.5">{g.lines.length}</td>
                    <td className="px-3 py-1.5">{g.unit === 'kg' ? '—' : fmt(g.qty)}</td>
                    <td className="px-3 py-1.5">{g.kg > 0 ? fmt(g.kg) : '—'}</td>
                    <td className="px-3 py-1.5 text-xs">
                      {last ? (
                        <button type="button" title={`بتاريخ ${last.date}`} onClick={() => setPrices((p) => ({ ...p, [g.key]: String(last.price) }))}
                          className="text-indigo-700 underline">{fmt(last.price)} {view.currency}</button>
                      ) : <span className="text-slate-400">—</span>}
                    </td>
                    <td className="px-3 py-1.5">
                      <input inputMode="decimal" value={prices[g.key] ?? ''} onChange={(e) => setPrices((p) => ({ ...p, [g.key]: e.target.value }))}
                        className="w-24 border rounded px-2 py-1 text-center" />
                    </td>
                    <td className="px-3 py-1.5 font-bold">{fmt(groupTotal(g))}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ))}

      <div className="flex flex-wrap items-center gap-2">
        <span className="font-bold text-slate-800">الإجمالي: {fmt(grand)} {view.currency}</span>
        {unpricedGroups > 0 && <span className="text-xs text-orange-700">{unpricedGroups} مجموعة بلا سعر</span>}
        <span className="ms-auto flex gap-2">
          <button type="button" disabled={busy} onClick={() => void save(false)} className="px-3 py-1.5 rounded-lg bg-slate-700 text-white text-sm font-bold disabled:opacity-50">حفظ التسعير</button>
          {canConfirm && (
            <button type="button" disabled={busy} onClick={() => void save(true)} className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-sm font-bold disabled:opacity-50">حفظ واعتماد الفاتورة</button>
          )}
        </span>
      </div>
    </div>
  );
};

function groupLines(lines: SalesPricingViewLine[]): Group[] {
  const m = new Map<string, Group>();
  for (const l of lines) {
    const chain = l.chain ?? [];
    const material = chain[0] || l.itemName || 'بدون خامة';
    const dsan = chain.length >= 3 ? chain[1] : '';
    const color = l.colorName || (chain.length >= 3 ? chain[2] : '') || '';
    const key = `${material}|${dsan}|${color}|${l.unit}|${l.itemId ?? ''}`;
    const g = m.get(key) ?? { key, material, dsan, color, unit: l.unit, lines: [], qty: 0, kg: 0, itemId: l.itemId };
    g.lines.push(l);
    g.qty += l.quantity;
    g.kg += l.weightKg ?? (l.unit === 'kg' ? l.quantity : 0);
    m.set(key, g);
  }
  return [...m.values()];
}
