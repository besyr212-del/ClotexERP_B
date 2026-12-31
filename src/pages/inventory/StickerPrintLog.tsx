import React, { useCallback, useEffect, useMemo, useState } from 'react';
import * as XLSX from 'xlsx';
import { Download, FileText, RefreshCw, Search } from 'lucide-react';
import { exportPrintLog, listPrintLog, SOURCE_LABEL, STATUS_LABEL, type PrintLogFilters, type StickerPrintEvent } from '../../lib/api/stickerPrintLogApi';
import { listWarehouses, type ApiWarehouse } from '../../lib/api/warehousesApi';
import { downloadPrintPdf } from '../../lib/api/documentPdfApi';
import { useToast } from '../../components/NonBlockingToast';
import { todayYmd } from '../../lib/businessDate';

const dt = (iso: string | null) => (iso ? new Date(iso).toLocaleString('ar-EG', { dateStyle: 'short', timeStyle: 'medium' }) : '—');
const num = (n: number | undefined | null) => (n == null ? '—' : String(Math.round(n * 100) / 100));
const STATUS_CLS: Record<string, string> = { REQUESTED: 'bg-slate-100 text-slate-700', SENT: 'bg-sky-100 text-sky-800', FAILED: 'bg-rose-100 text-rose-700', CONFIRMED: 'bg-emerald-100 text-emerald-800' };

const toRow = (e: StickerPrintEvent) => ({
  'التاريخ والوقت': dt(e.requested_at), 'الباركود': e.barcode, 'الخامة': e.snapshot.item_name ?? '', 'الدسان': e.snapshot.internal_code ?? '', 'اللون': e.snapshot.color_name ?? '', 'كود اللون': e.snapshot.color_code ?? '',
  'الطول (م) وقت الطباعة': e.snapshot.length_m ?? '', 'الوزن (كغ) وقت الطباعة': e.snapshot.weight_kg ?? '', 'اللوط': e.snapshot.lot_no ?? '', 'المستودع': e.warehouse_name ?? '', 'الموظف': e.printed_by ?? '',
  'رقم المستند': e.context_no ?? '', 'المصدر': SOURCE_LABEL[e.source] ?? e.source, 'عدد النسخ': e.copies, 'النوع': e.is_reprint ? 'إعادة طباعة' : 'طباعة أولى',
  'الحالة': STATUS_LABEL[e.status] ?? e.status, 'قبل الحفظ النهائي': e.snapshot.unsaved ? 'نعم' : '', 'ملاحظة/خطأ': e.error ?? '',
});

/** سجل طباعة الستيكرات: يعرض الطلب والنتيجة المُبلَّغة. «أُرسلت للطابعة» لا تعني خروج الورق فعلياً. */
export const StickerPrintLog: React.FC<{ embedded?: boolean }> = ({ embedded = false }) => {
  const { showToast } = useToast();
  const [f, setF] = useState<PrintLogFilters>({ page: 1, pageSize: 50 });
  const [rows, setRows] = useState<StickerPrintEvent[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [warehouses, setWarehouses] = useState<ApiWarehouse[]>([]);
  const [busy, setBusy] = useState('');
  const set = (p: Partial<PrintLogFilters>) => setF((x) => ({ ...x, ...p, page: p.page ?? 1 }));

  const load = useCallback(async () => {
    setLoading(true);
    try { const r = await listPrintLog(f); setRows(r.data); setTotal(r.total); }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تحميل السجل' }); }
    finally { setLoading(false); }
  }, [f, showToast]);
  useEffect(() => { const t = window.setTimeout(() => void load(), 250); return () => window.clearTimeout(t); }, [load]);
  useEffect(() => { void listWarehouses().then(setWarehouses).catch(() => setWarehouses([])); }, []);

  const pages = Math.max(1, Math.ceil(total / (f.pageSize ?? 50)));
  const doExport = async (kind: 'xlsx' | 'pdf') => {
    setBusy(kind);
    try {
      const all = (await exportPrintLog(f)).data.map(toRow);
      if (!all.length) { showToast({ type: 'info', message: 'لا بيانات للتصدير بهذه الفلاتر' }); return; }
      const stamp = todayYmd();
      if (kind === 'xlsx') {
        const wb = XLSX.utils.book_new(); wb.Workbook = { Views: [{ RTL: true }] };
        XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(all), 'سجل الطباعة'); XLSX.writeFile(wb, `سجل_طباعة_الستيكرات_${stamp}.xlsx`);
      } else {
        const cols = Object.keys(all[0]);
        const esc = (v: unknown) => String(v ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c] as string));
        const html = `<html dir="rtl"><head><meta charset="utf-8"><style>body{font-family:Tahoma,Arial;font-size:9px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #999;padding:2px 3px;text-align:right}th{background:#eee}</style></head><body><h3>سجل طباعة الستيكرات — ${stamp}</h3><p>عدد السجلات: ${all.length}. ملاحظة: «أُرسلت للطابعة» لا تعني خروج الورق فعلياً.</p><table><thead><tr>${cols.map((c) => `<th>${esc(c)}</th>`).join('')}</tr></thead><tbody>${all.map((r) => `<tr>${cols.map((c) => `<td>${esc((r as Record<string, unknown>)[c])}</td>`).join('')}</tr>`).join('')}</tbody></table></body></html>`;
        await downloadPrintPdf(html, `سجل_طباعة_الستيكرات_${stamp}.pdf`);
      }
    } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر التصدير (قد لا تملك صلاحية التصدير)' }); }
    finally { setBusy(''); }
  };

  const inp = 'border border-slate-300 rounded-lg px-2 py-1.5 text-sm bg-white';
  const sources = useMemo(() => Object.entries(SOURCE_LABEL), []);
  return (
    <div className="space-y-4" dir="rtl" data-testid="sticker-print-log-view">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className={`${embedded ? 'text-lg' : 'text-xl'} font-black text-slate-900`}>سجل طباعة الستيكرات</h1>
          <p className="text-xs text-slate-500">كل عمليات طباعة الستيكرات من كل الشاشات. «أُرسلت للطابعة» تعني فتح نافذة الطباعة أو إرسالها للمحوّل ولا تُثبت خروج الورق.</p>
        </div>
        <div className="flex gap-2">
          <button type="button" onClick={() => void load()} className="flex items-center gap-1 rounded-lg border bg-white px-3 py-1.5 text-sm"><RefreshCw className="h-4 w-4" />تحديث</button>
          <button type="button" data-testid="export-xlsx" disabled={!!busy} onClick={() => void doExport('xlsx')} className="flex items-center gap-1 rounded-lg bg-emerald-700 px-3 py-1.5 text-sm text-white disabled:opacity-50"><Download className="h-4 w-4" />Excel</button>
          <button type="button" data-testid="export-pdf" disabled={!!busy} onClick={() => void doExport('pdf')} className="flex items-center gap-1 rounded-lg bg-slate-800 px-3 py-1.5 text-sm text-white disabled:opacity-50"><FileText className="h-4 w-4" />PDF</button>
        </div>
      </div>
      <div className="cx-filter-grid rounded-xl border bg-white p-3">
        <label className="text-xs font-bold text-slate-600">الباركود<div className="relative"><Search className="absolute right-2 top-2 h-4 w-4 text-slate-400" /><input data-testid="f-barcode" className={`${inp} w-full pr-8`} value={f.barcode ?? ''} onChange={(e) => set({ barcode: e.target.value })} /></div></label>
        <label className="cx-field-name text-xs font-bold text-slate-600">الخامة / الدسان<input className={`${inp} w-full`} value={f.material ?? ''} onChange={(e) => set({ material: e.target.value })} /></label>
        <label className="text-xs font-bold text-slate-600">الموظف<input className={`${inp} w-full`} value={f.user ?? ''} onChange={(e) => set({ user: e.target.value })} /></label>
        <label className="text-xs font-bold text-slate-600">المستودع<select className={`${inp} w-full`} value={f.warehouseId ?? ''} onChange={(e) => set({ warehouseId: e.target.value })}><option value="">الكل</option>{warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
        <label className="text-xs font-bold text-slate-600">المصدر<select className={`${inp} w-full`} value={f.source ?? ''} onChange={(e) => set({ source: e.target.value })}><option value="">الكل</option>{sources.map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
        <label className="text-xs font-bold text-slate-600">الحالة<select className={`${inp} w-full`} value={f.status ?? ''} onChange={(e) => set({ status: e.target.value })}><option value="">الكل</option>{Object.entries(STATUS_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
        <label className="text-xs font-bold text-slate-600">النوع<select className={`${inp} w-full`} value={f.reprint ?? ''} onChange={(e) => set({ reprint: e.target.value as '' | '0' | '1' })}><option value="">الكل</option><option value="0">طباعة أولى</option><option value="1">إعادة طباعة</option></select></label>
        <label className="cx-field-date text-xs font-bold text-slate-600">من تاريخ<input type="date" className={`${inp} w-full`} value={f.from ?? ''} onChange={(e) => set({ from: e.target.value })} /></label>
        <label className="cx-field-date text-xs font-bold text-slate-600">إلى تاريخ<input type="date" className={`${inp} w-full`} value={f.to ?? ''} onChange={(e) => set({ to: e.target.value })} /></label>
      </div>
      <div className="cx-table-wrap rounded-xl border bg-white">
        <table className="w-full text-xs" data-testid="print-log-table">
          <thead className="bg-slate-100 text-slate-600"><tr>{['التاريخ والوقت', 'الباركود', 'الخامة', 'الدسان', 'اللون', 'كود اللون', 'الطول', 'الوزن', 'المستودع', 'الموظف', 'المستند', 'المصدر', 'نسخ', 'النوع', 'الحالة'].map((h) => <th key={h} className="whitespace-nowrap px-2 py-2 text-right">{h}</th>)}</tr></thead>
          <tbody>
            {rows.map((e) => (
              <tr key={e.id} className="border-t">
                <td className="whitespace-nowrap px-2 py-1.5">{dt(e.requested_at)}</td>
                <td className="px-2 py-1.5 font-mono" dir="ltr">{e.barcode}{e.snapshot.unsaved ? <span title="طُبع قبل الحفظ النهائي" className="ms-1 rounded bg-amber-100 px-1 text-[10px] text-amber-800">قبل الحفظ</span> : null}</td>
                <td className="px-2 py-1.5">{e.snapshot.item_name ?? '—'}</td><td className="px-2 py-1.5">{e.snapshot.internal_code ?? '—'}</td>
                <td className="px-2 py-1.5">{e.snapshot.color_name ?? '—'}</td><td className="px-2 py-1.5">{e.snapshot.color_code ?? '—'}</td>
                <td className="px-2 py-1.5">{num(e.snapshot.length_m)}</td><td className="px-2 py-1.5">{num(e.snapshot.weight_kg)}</td>
                <td className="px-2 py-1.5">{e.warehouse_name ?? '—'}</td><td className="px-2 py-1.5">{e.printed_by ?? '—'}</td>
                <td className="px-2 py-1.5 font-mono">{e.context_no ?? '—'}</td><td className="px-2 py-1.5">{SOURCE_LABEL[e.source] ?? e.source}</td>
                <td className="px-2 py-1.5 text-center">{e.copies}</td>
                <td className="px-2 py-1.5">{e.is_reprint ? <span className="rounded bg-amber-100 px-1.5 text-amber-800">إعادة</span> : 'أولى'}</td>
                <td className="px-2 py-1.5"><span title={e.error ?? ''} className={`rounded px-1.5 py-0.5 ${STATUS_CLS[e.status] ?? ''}`}>{STATUS_LABEL[e.status] ?? e.status}</span></td>
              </tr>
            ))}
            {!rows.length && <tr><td colSpan={15} className="py-8 text-center text-slate-400">{loading ? 'جارٍ التحميل…' : 'لا سجلات بهذه الفلاتر'}</td></tr>}
          </tbody>
        </table>
      </div>
      <div className="flex items-center justify-between text-sm">
        <span>إجمالي {total} سجل</span>
        <span className="flex items-center gap-2">
          <button type="button" disabled={(f.page ?? 1) <= 1} onClick={() => setF((x) => ({ ...x, page: (x.page ?? 1) - 1 }))} className="rounded border px-3 py-1 disabled:opacity-40">السابق</button>
          <span>{f.page ?? 1} / {pages}</span>
          <button type="button" disabled={(f.page ?? 1) >= pages} onClick={() => setF((x) => ({ ...x, page: (x.page ?? 1) + 1 }))} className="rounded border px-3 py-1 disabled:opacity-40">التالي</button>
        </span>
      </div>
    </div>
  );
};

/** تبويب «سجل الطباعة» داخل تفاصيل التوب: كل مرات طباعة ستيكره. */
export const RollPrintHistory: React.FC<{ rollId: string }> = ({ rollId }) => {
  const [rows, setRows] = useState<StickerPrintEvent[] | null>(null);
  const [err, setErr] = useState('');
  useEffect(() => { void listPrintLog({ rollId, pageSize: 100 }).then((r) => setRows(r.data)).catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر التحميل')); }, [rollId]);
  if (err) return <p className="py-6 text-center text-sm text-slate-400">{err}</p>;
  if (!rows) return <p className="py-6 text-center text-sm text-slate-400">جارٍ التحميل…</p>;
  if (!rows.length) return <p className="py-6 text-center text-sm text-slate-400">لا توجد عمليات طباعة مسجَّلة لهذا التوب (قد تسبق تفعيل السجل).</p>;
  return (
    <div className="overflow-x-auto"><table className="w-full text-sm" data-testid="roll-print-history"><thead><tr className="bg-slate-50 text-slate-600">{['التاريخ والوقت', 'الموظف', 'المصدر', 'المستند', 'نسخ', 'النوع', 'الحالة', 'الطول وقتها'].map((h) => <th key={h} className="px-3 py-2 text-right">{h}</th>)}</tr></thead>
      <tbody>{rows.map((e) => (<tr key={e.id} className="border-t"><td className="px-3 py-2">{dt(e.requested_at)}</td><td className="px-3 py-2">{e.printed_by ?? '—'}</td><td className="px-3 py-2">{SOURCE_LABEL[e.source] ?? e.source}</td><td className="px-3 py-2 font-mono">{e.context_no ?? '—'}</td><td className="px-3 py-2">{e.copies}</td><td className="px-3 py-2">{e.is_reprint ? 'إعادة' : 'أولى'}</td><td className="px-3 py-2">{STATUS_LABEL[e.status] ?? e.status}</td><td className="px-3 py-2">{num(e.snapshot.length_m)}</td></tr>))}</tbody></table></div>
  );
};
