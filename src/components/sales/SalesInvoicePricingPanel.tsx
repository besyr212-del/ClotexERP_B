import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { getPurchasePricingView, savePurchaseDraftPricing } from '../../lib/api/purchaseInvoicesApi';
import { getSalesPricingView, saveSalesDraftPricing, type SalesPricingView, type SalesPricingViewLine } from '../../lib/api/salesInvoicesApi';
import { listCashboxes } from '../../lib/api/cashboxesApi';
import { ApiRequestError } from '../../lib/api/client';
import { useToast } from '../NonBlockingToast';

interface Group { key: string; material: string; materialCode: string; dsan: string; dsanCode: string; color: string; colorCode: string; unit: string; lines: SalesPricingViewLine[]; qty: number; kg: number; itemId: string | null }

const LAST_LEVEL: Record<1 | 2 | 3, string> = { 1: 'نفس الخامة والدسان واللون', 2: 'نفس الخامة والدسان (لون مختلف)', 3: 'نفس الخامة فقط (دسان/لون مختلف)' };
const num = (v: string) => { const n = Number(v.replace(',', '.')); return Number.isFinite(n) && n >= 0 ? n : 0; };
const fmt = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });

export const pricingStatusOf = (lines: { unitPrice: number }[]) => {
  const priced = lines.filter((l) => l.unitPrice > 0).length;
  if (!lines.length || priced === 0) return { label: 'بانتظار التسعير', cls: 'bg-orange-100 text-orange-800' };
  if (priced < lines.length) return { label: 'مسعّرة جزئياً', cls: 'bg-amber-100 text-amber-800' };
  return { label: 'مسعّرة بالكامل', cls: 'bg-emerald-100 text-emerald-800' };
};

/** تسعير مسودة فاتورة (بيع أو شراء) داخل الصفحة: تجميع حسب الخامة/الدسان/اللون، سعر لكل مجموعة أو موحّد للخامة. */
export const SalesInvoicePricingPanel: React.FC<{
  invoiceId: string;
  /** نوع المستند: بيع (افتراضي) أو شراء — نفس الواجهة، منطق التسعير الخاص بكل نوع. */
  kind?: 'sales' | 'purchase';
  canConfirm: boolean;
  onChanged: () => void;
  onConfirm: (id: string, cashboxId?: string | null) => Promise<void>;
}> = ({ invoiceId, kind = 'sales', canConfirm, onChanged, onConfirm }) => {
  const isPurchase = kind === 'purchase';
  const { showToast } = useToast();
  const [view, setView] = useState<SalesPricingView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [uniform, setUniform] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  // نوع البيع: آجل افتراضياً (حتى للمسودات السابقة)؛ النقدي فقط إن كان للمسودة دفعة مسجّلة أصلاً
  const [saleType, setSaleType] = useState<'credit' | 'cash'>('credit');
  const [cashboxId, setCashboxId] = useState('');
  const [cashboxes, setCashboxes] = useState<{ id: string; name: string; code: string }[]>([]);
  const [dtOpen, setDtOpen] = useState(false);
  const [openLast, setOpenLast] = useState<Record<string, boolean>>({});
  const [disc, setDisc] = useState<{ mode: 'FIXED' | 'PERCENT'; value: string }>({ mode: 'FIXED', value: '' });
  const [tax, setTax] = useState<{ mode: 'FIXED' | 'PERCENT'; value: string }>({ mode: 'FIXED', value: '' });

  const load = useCallback(async () => {
    try {
      const v = isPurchase ? await getPurchasePricingView(invoiceId) : await getSalesPricingView(invoiceId);
      setView(v);
      const init: Record<string, string> = {};
      for (const g of groupLines(v.lines)) {
        const first = g.lines.find((l) => l.unitPrice > 0);
        if (first) init[g.key] = String(first.unitPrice);
      }
      setPrices(init);
      setSaleType(v.paidAmount > 0 ? 'cash' : 'credit');
      setDisc({ mode: 'FIXED', value: v.discountTotal > 0 ? String(v.discountTotal) : '' });
      setTax({ mode: 'FIXED', value: v.taxTotal > 0 ? String(v.taxTotal) : '' });
      setErr(null);
    } catch (e) { setErr(e instanceof Error ? e.message : 'تعذر تحميل بنود الفاتورة'); }
  }, [invoiceId, isPurchase]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (isPurchase || saleType !== 'cash' || cashboxes.length) return;
    void listCashboxes({ active: true }).then((r) => setCashboxes((r.data ?? []).map((c) => ({ id: c.id, name: c.name, code: c.code })))).catch(() => setCashboxes([]));
  }, [saleType, cashboxes.length, isPurchase]);

  const groups = useMemo(() => (view ? groupLines(view.lines) : []), [view]);
  const materials = useMemo(() => {
    const m = new Map<string, Group[]>();
    for (const g of groups) m.set(g.material, [...(m.get(g.material) ?? []), g]);
    return [...m.entries()];
  }, [groups]);

  const groupTotal = (g: Group) => g.lines.reduce((s, l) => s + l.quantity * num(prices[g.key] ?? ''), 0);
  const grand = groups.reduce((s, g) => s + groupTotal(g), 0);
  // نفس معادلة الخادم: الحسم من المجموع الفرعي، والضريبة على الصافي بعد الحسم
  const discAmount = (() => { const v = num(disc.value); const raw = disc.mode === 'PERCENT' ? grand * (Math.min(v, 100) / 100) : v; return Math.round(Math.max(0, Math.min(raw, grand)) * 100) / 100; })();
  const taxAmount = (() => { const v = num(tax.value); const net = Math.max(0, grand - discAmount); return Math.round((tax.mode === 'PERCENT' ? net * (v / 100) : v) * 100) / 100; })();
  const netTotal = Math.round((grand - discAmount + taxAmount) * 100) / 100;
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
    if (!isPurchase && saleType === 'cash' && andConfirm && !cashboxId) {
      showToast({ type: 'warning', message: 'البيع النقدي يتطلب اختيار الصندوق' });
      return;
    }
    const edits = groups.flatMap((g) => {
      const p = num(prices[g.key] ?? '');
      return p > 0 ? g.lines.map((l) => ({ lineId: l.id, unitPrice: p })) : [];
    });
    setBusy(true);
    try {
      const common = { lines: edits, discount: { mode: disc.mode, value: num(disc.value) }, tax: { mode: tax.mode, value: num(tax.value) } };
      if (isPurchase) await savePurchaseDraftPricing(invoiceId, { ...common, note: 'تسعير من قائمة المشتريات' });
      else await saveSalesDraftPricing(invoiceId, { ...common, saleType, note: 'تسعير من قائمة المبيعات' });
      showToast({ type: 'success', message: 'تم حفظ التسعير' });
      if (andConfirm) await onConfirm(invoiceId, !isPurchase && saleType === 'cash' ? cashboxId : null);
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
        <span className="text-slate-600">{isPurchase ? 'المورد' : 'العميل'}: <b>{view.customerName}</b></span>
        <span className="text-slate-600">العملة: <b>{view.currency}</b> (لا تحويل تلقائي)</span>
        <span className="text-slate-600">{view.lines.length} توب</span>
        {!isPurchase && <label className="flex items-center gap-1 text-slate-600">نوع البيع
          <select value={saleType} onChange={(e) => setSaleType(e.target.value as 'credit' | 'cash')} className="border rounded px-2 py-1 text-xs font-bold">
            <option value="credit">آجل</option><option value="cash">نقدي</option>
          </select>
        </label>}
        {!isPurchase && saleType === 'cash' && (
          <select value={cashboxId} onChange={(e) => setCashboxId(e.target.value)} className="border rounded px-2 py-1 text-xs" aria-label="الصندوق">
            <option value="">اختر الصندوق…</option>
            {cashboxes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        )}
        <Link to={`/invoices/${isPurchase ? 'purchases' : 'sales'}/${invoiceId}/edit`} className="ms-auto text-xs text-amber-800 bg-amber-50 px-2 py-1 rounded-lg hover:bg-amber-100">تعديل الأتواب/بيانات الفاتورة</Link>
      </div>

      {materials.map(([material, gs]) => (
        <div key={material} className="border border-slate-200 rounded-xl overflow-hidden">
          <div className="flex flex-wrap items-center gap-2 bg-slate-50 px-3 py-2">
            <b className="text-slate-800">{material}</b>
            {gs[0]?.materialCode && <span className="text-xs font-mono text-slate-500">({gs[0].materialCode})</span>}
            <span className="text-xs text-slate-500">{gs.reduce((s, g) => s + g.lines.length, 0)} توب</span>
            <span className="ms-auto flex items-center gap-1 text-xs">
              <span className="text-slate-600">سعر موحّد لكل الألوان</span>
              <input inputMode="decimal" value={uniform[material] ?? ''} onChange={(e) => setUniform((u) => ({ ...u, [material]: e.target.value }))}
                className="w-24 border rounded px-2 py-1 text-center" />
              <button type="button" onClick={() => applyUniform(material, gs)} className="px-2 py-1 rounded bg-indigo-600 text-white font-bold hover:bg-indigo-700">تطبيق</button>
            </span>
          </div>
          <table className="w-full text-sm text-right">
            <thead className="text-slate-500 text-xs border-b max-md:hidden">
              <tr><th className="px-3 py-1.5">الدسان / كوده</th><th className="px-3 py-1.5">اللون / كوده</th><th className="px-3 py-1.5">الأتواب</th><th className="px-3 py-1.5">الأمتار</th><th className="px-3 py-1.5">الكيلو</th>
                <th className="px-3 py-1.5">السعر / {isPurchase ? 'آخر سعر للمورد' : 'آخر سعر للعميل'} / {gs[0]?.unit === 'kg' ? 'كغ' : 'متر'}</th><th className="px-3 py-1.5">الإجمالي</th></tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {gs.map((g) => {
                const last = view.lastPriceByLine[g.lines[0].id];
                return (
                  <tr key={g.key} className="max-md:flex max-md:flex-wrap max-md:items-center max-md:py-1.5 max-md:[&>td]:py-0.5">
                    <td className="px-3 py-1.5">{g.dsan || (g.dsanCode ? '' : '—')}{g.dsanCode && <span className="ms-1 text-xs font-mono text-slate-500">{g.dsanCode}</span>}</td>
                    <td className="px-3 py-1.5 font-semibold">{g.color || '—'}{g.colorCode && <span className="ms-1 text-xs font-mono font-normal text-slate-500">{g.colorCode}</span>}</td>
                    <td className="px-3 py-1.5">{g.lines.length}<span className="md:hidden"> توب</span></td>
                    <td className={`px-3 py-1.5 ${g.unit === 'kg' ? 'max-md:hidden' : ''}`}>{g.unit === 'kg' ? '—' : fmt(g.qty)}<span className="md:hidden"> م</span></td>
                    <td className={`px-3 py-1.5 ${g.kg > 0 ? '' : 'max-md:hidden'}`}>{g.kg > 0 ? fmt(g.kg) : '—'}<span className="md:hidden"> كغ</span></td>
                    <td className="px-3 py-1.5 max-md:basis-full">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <input inputMode="decimal" value={prices[g.key] ?? ''} onChange={(e) => setPrices((p) => ({ ...p, [g.key]: e.target.value }))}
                          className="w-24 border rounded px-2 py-1 text-center" />
                        {last ? (
                          <>
                            <button type="button" onClick={() => setPrices((p) => ({ ...p, [g.key]: String(last.price) }))}
                              title={LAST_LEVEL[last.level] + ' — اضغط لتطبيق السعر'}
                              className={`rounded-full border px-2 py-0.5 text-xs font-bold ${last.level === 1 ? 'border-indigo-300 bg-indigo-50 text-indigo-800' : 'border-amber-300 bg-amber-50 text-amber-800'}`}>
                              آخر سعر {fmt(last.price)}{last.level > 1 ? ' *' : ''}
                            </button>
                            <button type="button" onClick={() => setOpenLast((o) => ({ ...o, [g.key]: !o[g.key] }))} aria-expanded={!!openLast[g.key]}
                              aria-label="تفاصيل آخر سعر" className="text-slate-500 hover:text-slate-800 text-xs px-1">{openLast[g.key] ? '▴' : '▾'}</button>
                          </>
                        ) : <span className="text-xs text-slate-400">لا سعر سابق</span>}
                      </div>
                      {last && openLast[g.key] && (
                        <div className="mt-1 rounded-lg border border-slate-200 bg-slate-50 p-2 text-xs text-slate-700 space-y-0.5">
                          <div>{LAST_LEVEL[last.level]}</div>
                          <div>التاريخ: <b>{last.date}</b> · الفاتورة: <b className="font-mono">{last.invoiceNo}</b></div>
                          <div>الخامة: <b>{last.materialName || '—'}</b> · الدسان: <b>{last.dsanName || '—'}</b>{last.dsanCode && <span className="font-mono"> ({last.dsanCode})</span>}</div>
                          <div>اللون: <b>{last.colorName || '—'}</b>{last.colorCode && <span className="font-mono"> ({last.colorCode})</span>}</div>
                          <div>الوحدة: {last.unit === 'kg' ? 'كغ' : 'متر'} · العملة: {view.currency}</div>
                        </div>
                      )}
                    </td>
                    <td className="px-3 py-1.5 font-bold">{fmt(groupTotal(g))}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ))}

      <div>
        <button type="button" onClick={() => setDtOpen((o) => !o)} aria-expanded={dtOpen} className="text-xs font-bold text-indigo-700 hover:underline">
          {dtOpen ? '▾' : '◂'} الحسم والضريبة{(discAmount > 0 || taxAmount > 0) && <span className="ms-1 text-slate-500 font-normal">(حسم {fmt(discAmount)} · ضريبة {fmt(taxAmount)})</span>}
        </button>
        {dtOpen && (
          <div className="mt-2 grid gap-2 sm:grid-cols-2 rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm">
            {([['الحسم الممنوح', disc, setDisc], ['الضريبة', tax, setTax]] as const).map(([label, st, set]) => (
              <div key={label} className="flex items-center gap-2">
                <span className="w-24 text-slate-700 font-bold">{label}</span>
                <select value={st.mode} onChange={(e) => set({ ...st, mode: e.target.value as 'FIXED' | 'PERCENT' })} className="border rounded px-2 py-1 text-xs">
                  <option value="FIXED">مبلغ ثابت</option><option value="PERCENT">نسبة %</option>
                </select>
                <input inputMode="decimal" value={st.value} onChange={(e) => set({ ...st, value: e.target.value })} className="w-24 border rounded px-2 py-1 text-center" />
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <span className="text-slate-700">المجموع: {fmt(grand)}</span>
        {discAmount > 0 && <span className="text-slate-700">− حسم {fmt(discAmount)}</span>}
        {taxAmount > 0 && <span className="text-slate-700">+ ضريبة {fmt(taxAmount)}</span>}
        <span className="font-bold text-slate-800">الصافي: {fmt(netTotal)} {view.currency}</span>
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
    const codes = l.chainCodes ?? [];
    const dsan = chain.length >= 3 ? chain[1] : '';
    // بلا تصنيفات: الصنف نفسه هو الدسان وكوده (internal_code) هو كود الدسان
    const dsanCode = chain.length >= 3 ? (codes[1] ?? '') : (l.itemCode ?? '');
    const color = l.colorName || (chain.length >= 3 ? chain[2] : '') || '';
    const colorCode = l.colorCode || (chain.length >= 3 ? (codes[2] ?? '') : '') || '';
    const materialCode = chain.length >= 1 ? (codes[0] ?? '') : '';
    const key = `${material}|${dsan}|${color}|${colorCode}|${l.unit}|${l.itemId ?? ''}`;
    const g = m.get(key) ?? { key, material, materialCode, dsan, dsanCode, color, colorCode, unit: l.unit, lines: [], qty: 0, kg: 0, itemId: l.itemId };
    g.lines.push(l);
    g.qty += l.quantity;
    g.kg += l.weightKg ?? (l.unit === 'kg' ? l.quantity : 0);
    m.set(key, g);
  }
  return [...m.values()];
}
