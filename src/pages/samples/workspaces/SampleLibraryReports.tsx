import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { tx } from '../../../lib/orders/orderI18n';
import { fmtDate } from '../../../lib/dateFormat';
import { useToast } from '../../../components/NonBlockingToast';
import { usePermissions } from '../../../hooks/usePermissions';
import { STATUS_LABELS } from '../../../lib/api/samplesApi';
import { downloadProfitabilityXlsx, getLibrary, getProfitability, reuseSpecApi, type LibraryRow, type ProfitReport } from '../../../lib/api/sampleWorkApi';
import { openDocumentPrintWindow } from '../../../lib/printing/documentPrint';

const inputCls = 'rounded-lg border border-slate-300 px-2 py-1.5 text-sm';
const msg = (e: unknown) => (e instanceof Error ? e.message : 'تعذر التنفيذ');
const f2 = (n: number | null | undefined) => (n === null || n === undefined || !Number.isFinite(Number(n)) ? '—' : (Math.round(Number(n) * 100) / 100).toLocaleString('en-US', { maximumFractionDigits: 2 }));
const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** مكتبة العينات: بحث متقدم + إعادة استخدام الدراسة الفنية لعينة أخرى (نسخ المواصفات فقط، المصدر لا يتغير). */
export const SampleLibrary: React.FC = () => {
  const { showToast } = useToast(); const { has } = usePermissions(); const navigate = useNavigate();
  const [rows, setRows] = useState<LibraryRow[]>([]);
  const [q, setQ] = useState(''); const [status, setStatus] = useState(''); const [from, setFrom] = useState(''); const [to, setTo] = useState('');
  const [reuse, setReuse] = useState<LibraryRow | null>(null); const [target, setTarget] = useState(''); const [busy, setBusy] = useState(false);
  const canReuse = has('samples.tech_approve');
  const load = useCallback(() => { void getLibrary({ q, status, from, to }).then(setRows).catch((e) => showToast({ type: 'error', message: msg(e) })); }, [q, status, from, to, showToast]);
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [load]);
  const doReuse = async () => {
    if (!reuse || !target.trim()) return;
    const tgt = rows.find((r) => r.sample_no.toUpperCase() === target.trim().toUpperCase());
    if (!tgt) { showToast({ type: 'warning', message: tx('رقم العينة الهدف غير موجود ضمن نتائج البحث الحالية') }); return; }
    setBusy(true);
    try { const r = await reuseSpecApi(tgt.id, reuse.id); showToast({ type: 'success', message: `${tx('نُسخت المواصفات من')} ${r.copiedFrom} ${tx('إلى')} ${tgt.sample_no}` }); setReuse(null); setTarget(''); }
    catch (e) { showToast({ type: 'error', message: msg(e) }); } finally { setBusy(false); }
  };
  return (
    <div className="space-y-3" data-testid="sample-library">
      <div className="flex flex-wrap items-end gap-2">
        <input className={`${inputCls} w-64`} placeholder={tx('بحث: رقم العينة، الخامة، الكود، العميل، المواصفات')} value={q} onChange={(e) => setQ(e.target.value)} />
        <select className={inputCls} value={status} onChange={(e) => setStatus(e.target.value)}><option value="">{tx('كل الحالات')}</option>{Object.entries(STATUS_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        <label className="text-xs">{tx('من')}<input type="date" className={`${inputCls} ms-1`} value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label className="text-xs">{tx('إلى')}<input type="date" className={`${inputCls} ms-1`} value={to} onChange={(e) => setTo(e.target.value)} /></label>
      </div>
      <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="text-slate-500"><th className="text-start">{tx('العينة')}</th><th>{tx('الخامة')}</th><th>{tx('العميل')}</th><th>{tx('الحالة')}</th><th>{tx('الألوان')}</th><th>{tx('السعر المعتمد')}</th><th>{tx('التاريخ')}</th><th /></tr></thead>
        <tbody>{rows.map((r) => (
          <tr key={r.id} className="border-t text-center">
            <td className="py-1 text-start font-mono"><button type="button" className="text-indigo-700 underline" onClick={() => navigate(`/samples?id=${r.id}`)}>{r.sample_no}</button></td>
            <td>{r.material_name}{r.custom_code ? ` (${r.custom_code})` : ''}</td><td>{r.customer_name}</td><td>{STATUS_LABELS[r.status] ?? r.status}</td><td>{r.colors_count ?? 0}</td>
            <td>{r.approved_price == null ? '—' : `${f2(r.approved_price)} ${r.approved_currency ?? ''}`}</td><td>{fmtDate(r.created_at)}</td>
            <td>{canReuse && <button type="button" className="rounded border px-2 py-1 text-xs" onClick={() => setReuse(r)}>{tx('إعادة استخدام الدراسة الفنية')}</button>}</td>
          </tr>))}
          {!rows.length && <tr><td colSpan={8} className="py-8 text-center text-slate-400">{tx('لا نتائج')}</td></tr>}</tbody></table></div>
      {reuse && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"><div className="w-full max-w-md space-y-3 rounded-2xl bg-white p-4 shadow-xl" role="dialog">
        <h3 className="font-bold">{tx('إعادة استخدام دراسة')} {reuse.sample_no}</h3>
        <p className="text-xs text-slate-600">{tx('تُنسخ المواصفات الفنية فقط إلى أحدث إصدار مفتوح للعينة الهدف. العينة المصدر لا تتغير، ولا تُنسخ التكلفة ولا الأسعار.')}</p>
        <input className={`${inputCls} w-full`} placeholder={tx('رقم العينة الهدف (من النتائج الظاهرة)')} value={target} onChange={(e) => setTarget(e.target.value)} />
        <div className="flex justify-end gap-2"><button type="button" className="rounded-lg border px-3 py-1.5" onClick={() => { setReuse(null); setTarget(''); }}>{tx('إلغاء')}</button>
          <button type="button" disabled={busy || !target.trim()} className="rounded-lg bg-indigo-600 px-4 py-1.5 text-white disabled:opacity-50" onClick={() => void doReuse()}>{tx('نسخ')}</button></div>
      </div></div>}
    </div>
  );
};

/** تقارير العينات: ربحية معتمدة (لمن يملك صلاحية الهامش) مع تصدير Excel وPDF (طباعة). */
export const SampleReports: React.FC = () => {
  const { showToast } = useToast(); const { has } = usePermissions();
  const [from, setFrom] = useState(''); const [to, setTo] = useState('');
  const [rep, setRep] = useState<ProfitReport | null>(null);
  const canMargin = has('samples.margin');
  const load = useCallback(() => { if (canMargin) void getProfitability({ from, to }).then(setRep).catch((e) => showToast({ type: 'error', message: msg(e) })); }, [canMargin, from, to, showToast]);
  useEffect(load, [load]);
  if (!canMargin) return <div className="p-6 text-slate-500">{tx('تقارير الربحية تتطلب صلاحية عرض الهامش')}</div>;
  const printPdf = () => {
    if (!rep) return;
    const rowsHtml = rep.rows.map((r) => `<tr><td>${esc(r.sample_no)}</td><td>${esc(r.material_name)}</td><td>${esc(r.customer_name)}</td><td>${f2(r.cost_amount)} ${esc(r.cost_currency)}</td><td>${f2(r.sell_price)} ${esc(r.sell_currency)}</td><td>${f2(r.profit_amount)}</td><td>${f2(r.effective_margin_pct)}%</td></tr>`).join('');
    const totHtml = rep.totals.map((t) => `<tr><td>${esc(t.currency)}</td><td>${t.samples}</td><td>${f2(t.sell)}</td><td>${f2(t.profit)}</td><td>${f2(t.marginPct)}%</td></tr>`).join('');
    openDocumentPrintWindow(`<html dir="rtl"><head><meta charset="utf-8"><style>body{font-family:Tahoma,Arial;font-size:12px}table{width:100%;border-collapse:collapse;margin-bottom:16px}td,th{border:1px solid #999;padding:4px;text-align:center}</style></head><body><h2>تقرير ربحية العينات</h2><p>${esc(from || '—')} → ${esc(to || '—')}</p><table><tr><th>العينة</th><th>الخامة</th><th>العميل</th><th>التكلفة</th><th>سعر البيع</th><th>الربح</th><th>الهامش</th></tr>${rowsHtml}</table><h3>الإجماليات حسب العملة</h3><table><tr><th>العملة</th><th>العينات</th><th>البيع</th><th>الربح</th><th>الهامش</th></tr>${totHtml}</table></body></html>`, 'ربحية العينات');
  };
  return (
    <div className="space-y-3" data-testid="sample-reports">
      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs">{tx('من')}<input type="date" className={`${inputCls} ms-1`} value={from} onChange={(e) => setFrom(e.target.value)} /></label>
        <label className="text-xs">{tx('إلى')}<input type="date" className={`${inputCls} ms-1`} value={to} onChange={(e) => setTo(e.target.value)} /></label>
        <button type="button" className="rounded-lg border px-3 py-1.5 text-sm" onClick={() => void downloadProfitabilityXlsx({ from, to }).catch((e) => showToast({ type: 'error', message: msg(e) }))}>{tx('تصدير Excel')}</button>
        <button type="button" className="rounded-lg border px-3 py-1.5 text-sm" onClick={printPdf}>{tx('طباعة / PDF')}</button>
      </div>
      {rep && <>
        <div className="grid gap-2 sm:grid-cols-3">{rep.totals.map((t) => (
          <div key={t.currency} className="rounded-xl border bg-white p-3"><div className="text-xs text-slate-500">{tx('عملة')} {t.currency} — {t.samples} {tx('عينة')}</div>
            <div className="text-sm">{tx('البيع')}: <b>{f2(t.sell)}</b></div><div className="text-sm">{tx('الربح')}: <b>{f2(t.profit)}</b> ({f2(t.marginPct)}%)</div></div>))}</div>
        <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="text-slate-500"><th className="text-start">{tx('العينة')}</th><th>{tx('الخامة')}</th><th>{tx('العميل')}</th><th>{tx('التكلفة')}</th><th>{tx('سعر البيع')}</th><th>{tx('الربح')}</th><th>{tx('الهامش')}</th></tr></thead>
          <tbody>{rep.rows.map((r) => <tr key={r.sample_id} className="border-t text-center"><td className="py-1 text-start font-mono">{r.sample_no}</td><td>{r.material_name}</td><td>{r.customer_name}</td><td>{f2(r.cost_amount)} {r.cost_currency}</td><td>{f2(r.sell_price)} {r.sell_currency}</td><td>{f2(r.profit_amount)}</td><td>{f2(r.effective_margin_pct)}%</td></tr>)}
            {!rep.rows.length && <tr><td colSpan={7} className="py-8 text-center text-slate-400">{tx('لا عينات مسعّرة معتمدة')}</td></tr>}</tbody></table></div></>}
    </div>
  );
};
