import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { DateInput } from '../common/DateInput';
import { fmtDate, fmtDateTime } from '../../lib/dateFormat';
import { isTr, tx } from '../../lib/orders/orderI18n';
import * as XLSX from 'xlsx';
import { useNavigate } from 'react-router-dom';
import { Download, Printer, Eye, History, Pencil, Search, X } from 'lucide-react';
import { useToast } from '../NonBlockingToast';
import { usePromptDialog } from '../common/PromptDialog';
import { OrderRawLinkDialog } from './OrderRawLinkDialog';
import { OrderMurashQueue } from './OrderMurashQueue';
import { SourcingPlanPanel } from './SourcingPlanPanel';
import { LineRequestsPanel } from './LineRequestsPanel';
import { FinishingSummaryPanel } from './FinishingSummaryPanel';
import { createShareLink, fetchShareLinks, revokeShareLink, type ShareLinkRow, cancelLineQty, confirmLineDelivery, fetchLineDeliveries, voidLineDelivery, fetchLineExternalJobs, type LineDelivery, type LineExternalJob, type ShareFields } from '../../lib/api/orderTrackingApi';
import { usePermissions } from '../../hooks/usePermissions';
import { getStoredToken } from '../../lib/api/client';
import { ORDER_DOC_LABELS, mailtoUrl, orderDocHtml, orderStatusText, whatsappUrl, type OrderDocKind } from '../../lib/orders/orderDocs';
import { requestTrialSample } from '../../lib/api/samplesApi';
import {
  SOURCE_METHOD_LABELS, PRIORITY_LABELS, STAGE_LABELS, TRACKING_PRIORITIES, TRACKING_STAGES, fetchOrderLineTrackingLog, fetchOrderTracking,
  updateOrderLineTracking, closeLineRemainder, createReservationRequest, type TrackingFilters, type TrackingPriority, type TrackingRow, type TrackingStage,
} from '../../lib/api/orderTrackingApi';

type ExportCol = { key: string; label: string; get: (r: TrackingRow) => string | number };
const EXPORT_COLS: ExportCol[] = [
  { key: 'order', label: 'الطلبية', get: (r) => r.orderNo }, { key: 'date', label: 'التاريخ', get: (r) => fmtDate(r.orderDate) }, { key: 'customer', label: 'العميل', get: (r) => r.customerName },
  { key: 'sales', label: 'المبيعات', get: (r) => r.salesName ?? '' }, { key: 'material', label: 'الخامة', get: (r) => r.materialName }, { key: 'design', label: 'الدسان', get: (r) => r.designCode },
  { key: 'color', label: 'اللون', get: (r) => r.colorName }, { key: 'colorCode', label: 'كود اللون', get: (r) => r.colorCode }, { key: 'sample', label: 'مرجع العينة', get: (r) => r.sampleRef ?? '' },
  { key: 'ordered', label: 'المطلوب', get: (r) => r.ordered }, { key: 'stock', label: 'من المخزون', get: (r) => r.stockQty }, { key: 'manu', label: 'للتصنيع', get: (r) => r.manufactureQty },
  { key: 'reserved', label: 'المحجوز', get: (r) => r.reserved }, { key: 'delivered', label: 'المسلّم', get: (r) => r.delivered }, { key: 'remDel', label: 'المتبقي للتسليم', get: (r) => r.remainingDelivery },
  { key: 'remSup', label: 'المتبقي للتأمين', get: (r) => r.remainingSupply }, { key: 'stage', label: 'المرحلة', get: (r) => STAGE_LABELS[r.stage] }, { key: 'priority', label: 'الأولوية', get: (r) => PRIORITY_LABELS[r.priority] },
  { key: 'agreed', label: 'موعد التسليم', get: (r) => fmtDate(r.agreedDeliveryDate) }, { key: 'expected', label: 'الجاهزية المتوقعة', get: (r) => fmtDate(r.expectedReadyDate) },
  { key: 'actual', label: 'الجاهزية الفعلية', get: (r) => fmtDate(r.actualReadyDate) },
  { key: 'follow', label: 'المسؤول', get: (r) => r.followUpName ?? '' }, { key: 'note', label: 'ملاحظات', get: (r) => r.note ?? '' },
];
type TableCol = { key: string; label: string; td: (r: TrackingRow) => React.ReactNode };
const TABLE_COLS: TableCol[] = [
  { key: 'order', label: 'الطلبية', td: (r) => (<td className="whitespace-nowrap px-2 py-1.5 font-medium">{r.orderNo}<div className="text-[10px] text-slate-400">{tx('بند')} {r.lineNo} · {fmtDate(r.orderDate)}</div></td>) },
  { key: 'customer', label: 'العميل', td: (r) => (<td className="px-2 py-1.5">{r.customerName}</td>) },
  { key: 'material', label: 'الخامة', td: (r) => (<td className="px-2 py-1.5">{r.materialName}{r.sampleRef && <div className="text-[10px] text-indigo-600">{tx('عينة')} {r.sampleRef}</div>}{r.awaitingSample && <div className="text-[10px] font-bold text-amber-700">{tx('بانتظار اعتماد عينة')} {r.awaitingSample.sampleNo}</div>}</td>) },
  { key: 'design', label: 'الدسان', td: (r) => (<td className="px-2 py-1.5">{r.designCode || '—'}</td>) },
  { key: 'color', label: 'اللون', td: (r) => (<td className="px-2 py-1.5">{r.colorName || '—'}{r.colorCode ? <span className="mr-1 text-xs text-slate-400">({r.colorCode})</span> : null}</td>) },
  { key: 'ordered', label: 'المطلوب', td: (r) => (<td className="px-2 py-1.5 font-semibold">{fmt(r.ordered)} {unitLabel(r.unit)}</td>) },
  { key: 'sourcing', label: 'طريقة التوريد', td: (r) => (<td className="px-2 py-1.5 text-xs">{r.sourcingMethods?.length ? r.sourcingMethods.map((m) => tx(SOURCE_METHOD_LABELS[m as keyof typeof SOURCE_METHOD_LABELS] ?? m)).join(' + ') : <span className="text-slate-400">{tx('لم تُحدد')}</span>}</td>) },
  { key: 'stock', label: 'من المخزون', td: (r) => (<td className="px-2 py-1.5">{fmt(r.stockQty)}</td>) },
  { key: 'manu', label: 'للتصنيع', td: (r) => (<td className="px-2 py-1.5">{fmt(r.manufactureQty)}</td>) },
  { key: 'unassigned', label: 'غير موزّع', td: (r) => (<td className={`px-2 py-1.5 ${r.unassigned > 0.0005 ? 'text-amber-700 font-semibold' : 'text-slate-400'}`}>{fmt(r.unassigned)}</td>) },
  { key: 'reserved', label: 'المحجوز', td: (r) => (<td className={`px-2 py-1.5 ${r.outOfTolerance ? 'font-bold text-rose-700' : ''}`} title={r.outOfTolerance ? 'خارج السماحية — يحتاج اعتماداً' : r.reservedDiff > 0 ? 'زيادة ضمن السماحية' : ''}>{fmt(r.reserved)}{r.rawLinked > 0.0005 && <div className="text-[10px] text-slate-500">خام مربوط {fmt(r.rawLinked)}</div>}{r.reservedDiff > 0.0005 && <span className="mr-1 text-[10px]">(+{fmt(r.reservedDiff)})</span>}</td>) },
  { key: 'delivered', label: 'المسلّم*', td: (r) => (<td className="px-2 py-1.5">{fmt(r.delivered)}</td>) },
  { key: 'confirmed', label: 'مؤكد التسليم', td: (r) => (<td className="px-2 py-1.5">{fmt(r.deliveredConfirmed)}{r.deliveredNotInvoiced > 0.0005 && <div className="text-[10px] font-bold text-amber-700" title={tx('مسلّم فعلياً ولم يُفوتر بعد')}>{tx('بلا فاتورة')} {fmt(r.deliveredNotInvoiced)}</div>}</td>) },
  { key: 'remDel', label: 'المتبقي للتسليم', td: (r) => (<td className="px-2 py-1.5">{fmt(r.remainingDelivery)}</td>) },
  { key: 'remSup', label: 'المتبقي للتأمين', td: (r) => (<td className="px-2 py-1.5">{fmt(r.remainingSupply)}</td>) },
  { key: 'stage', label: 'المرحلة', td: (r) => (<td className="whitespace-nowrap px-2 py-1.5">{STAGE_LABELS[r.stage]}{r.stage !== 'NONE' && <span className="mr-1 text-[10px] text-slate-400">{r.stageConfirmed ? '(مؤكدة)' : '(يدوية)'}</span>}</td>) },
  { key: 'priority', label: 'الأولوية', td: (r) => (<td className={`px-2 py-1.5 ${r.priority === 'URGENT' ? 'font-bold text-rose-700' : ''}`}>{PRIORITY_LABELS[r.priority]}</td>) },
  { key: 'agreed', label: 'موعد التسليم', td: (r) => (<td className="whitespace-nowrap px-2 py-1.5">{r.agreedDeliveryDate ? fmtDate(r.agreedDeliveryDate) : '—'}{r.overdue && <span className="mr-1 text-rose-700">{tx('متأخرة')}</span>}</td>) },
  { key: 'expected', label: 'الجاهزية المتوقعة', td: (r) => (<td className="whitespace-nowrap px-2 py-1.5">{r.expectedReadyDate ? fmtDate(r.expectedReadyDate) : '—'}{r.atRisk && <span className="mr-1 text-amber-700">{tx('قد تتأخر')}</span>}</td>) },
  { key: 'actual', label: 'الجاهزية الفعلية', td: (r) => (<td className="whitespace-nowrap px-2 py-1.5">{r.actualReadyDate ? fmtDate(r.actualReadyDate) : '—'}</td>) },
  { key: 'follow', label: 'المسؤول', td: (r) => (<td className="px-2 py-1.5">{r.followUpName ?? '—'}</td>) },
];
const decodeUid = (): string => { try { const t = getStoredToken(); return t ? String(JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub ?? 'anon') : 'anon'; } catch { return 'anon'; } };
const TABLE_KEY = () => `clotex.orderTracking.tableCols.v1.${decodeUid()}`;
/** ترتيب/إخفاء أعمدة الجدول لكل مستخدم (محفوظ في هذا المتصفح باسم المستخدم). */
const loadTableCols = (): Array<{ key: string; on: boolean }> => {
  const base = TABLE_COLS.map((c) => ({ key: c.key, on: true }));
  try {
    const v = JSON.parse(localStorage.getItem(TABLE_KEY()) ?? 'null');
    if (Array.isArray(v)) {
      const seen = new Set<string>(); const out: Array<{ key: string; on: boolean }> = [];
      for (const x of v) if (x && TABLE_COLS.some((c) => c.key === x.key) && !seen.has(x.key)) { seen.add(x.key); out.push({ key: x.key, on: x.on !== false }); }
      for (const b of base) if (!seen.has(b.key)) out.push(b);
      return out;
    }
  } catch { /* noop */ }
  return base;
};
const EXPORT_KEY = 'clotex.orderTracking.exportCols.v1';
const loadCols = (): string[] => { try { const v = JSON.parse(localStorage.getItem(EXPORT_KEY) ?? 'null'); if (Array.isArray(v)) return v; } catch { /* noop */ } return EXPORT_COLS.map((c) => c.key); };

const fmt = (n: number) => (Math.round(n * 100) / 100).toLocaleString('en-US');
const unitLabel = (u: string) => (u === 'kg' ? tx('كغ') : tx('م'));
const FIELD_LABELS: Record<string, string> = {
  stage: 'المرحلة', priority: 'الأولوية', stock_qty: 'من المخزون', manufacture_qty: 'للتصنيع',
  agreed_delivery_date: 'موعد التسليم', tolerance_pct: 'السماحية %', closed_remainder: 'إغلاق المتبقي (الملغى)', expected_ready_date: 'الجاهزية المتوقعة',
};
const prettyValue = (field: string, v: string | null) => {
  if (v == null) return '—';
  if (field === 'stage') return STAGE_LABELS[v as TrackingStage] ?? v;
  if (field === 'priority') return PRIORITY_LABELS[v as TrackingPriority] ?? v;
  return v;
};

interface KpiDef { key: string; label: string; filter: Partial<TrackingFilters>; tone: string }
const KPIS: KpiDef[] = [
  { key: 'all', label: 'كل البنود المفتوحة', filter: {}, tone: 'text-slate-800' },
  { key: 'manufacture', label: 'تحتاج تصنيعاً', filter: { needsManufacture: true }, tone: 'text-indigo-700' },
  { key: 'awaiting', label: 'بانتظار الحجز', filter: { awaitingReservation: true }, tone: 'text-amber-700' },
  { key: 'partly', label: 'جاهزة جزئياً', filter: { partlyReady: true }, tone: 'text-emerald-700' },
  { key: 'overdue', label: 'متأخرة', filter: { overdue: true }, tone: 'text-rose-700' },
];

export const OrderTrackingBoard: React.FC<{ canEdit: boolean; onOpenOrder?: (orderId: string) => void; initialKpi?: string }> = ({ canEdit, onOpenOrder, initialKpi = 'all' }) => {
  const { showToast } = useToast();
  const { ask, dialog } = usePromptDialog();
  const navigate = useNavigate();
  const [rows, setRows] = useState<TrackingRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [q, setQ] = useState(() => new URLSearchParams(window.location.search).get('q') ?? '');
  const [stage, setStage] = useState('');
  const [priority, setPriority] = useState('');
  const [kpi, setKpi] = useState(initialKpi);
  const [counts, setCounts] = useState<Record<string, number>>({});
  const [editing, setEditing] = useState<TrackingRow | null>(null);
  const [logFor, setLogFor] = useState<TrackingRow | null>(null);
  const [exportOpen, setExportOpen] = useState(false);
  const [rawFor, setRawFor] = useState<TrackingRow | null>(null);
  const [shareFor, setShareFor] = useState<TrackingRow | null>(null);
  const [cols, setCols] = useState<string[]>(loadCols);
  const [allCols, setAllCols] = useState(loadTableCols);
  const [colsOpen, setColsOpen] = useState(false);
  const tableCols = useMemo(() => allCols.filter((c) => c.on), [allCols]);
  const saveAllCols = (next: Array<{ key: string; on: boolean }>) => { setAllCols(next); try { localStorage.setItem(TABLE_KEY(), JSON.stringify(next)); } catch { /* noop */ } };
  const [selected, setSelected] = useState<Set<string>>(new Set());

  const filters = useMemo<TrackingFilters>(() => ({
    q: q.trim() || undefined, stage: stage || undefined, priority: priority || undefined,
    ...(KPIS.find((k) => k.key === kpi)?.filter ?? {}), limit: 500,
  }), [q, stage, priority, kpi]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = await fetchOrderTracking(filters);
      setRows(d.rows); setTotal(d.total);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : tx('تعذر تحميل المتابعة') });
    } finally { setLoading(false); }
  }, [filters, showToast]);
  useEffect(() => { void load(); }, [load]);

  // أعداد المؤشرات (كل مؤشر استعلام خفيف limit=1 يعيد الإجمالي)
  useEffect(() => {
    let stale = false;
    void Promise.all(KPIS.map((k) => fetchOrderTracking({ ...k.filter, limit: 1 }).then((d) => [k.key, d.total] as const).catch(() => [k.key, 0] as const)))
      .then((e) => { if (!stale) setCounts(Object.fromEntries(e)); });
    return () => { stale = true; };
  }, [rows.length, loading]);

  return (
    <div className="space-y-3" dir="rtl" data-testid="order-tracking-board">
      {dialog}
      <OrderMurashQueue canEdit={canEdit} onOpenOrder={onOpenOrder} onChanged={() => void load()} />
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
        {KPIS.map((k) => (
          <button key={k.key} type="button" onClick={() => setKpi(k.key)} data-testid={`kpi-${k.key}`}
            className={`rounded-xl border px-3 py-2 text-right transition ${kpi === k.key ? 'border-indigo-500 bg-indigo-50' : 'border-slate-200 bg-white hover:bg-slate-50'}`}>
            <div className="text-xs text-slate-500">{tx(k.label)}</div>
            <div className={`text-xl font-bold ${k.tone}`}>{counts[k.key] ?? '…'}</div>
          </button>
        ))}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="relative w-full sm:w-auto">
          <Search className="pointer-events-none absolute right-2 top-2.5 h-4 w-4 text-slate-400" />
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={tx('عميل، طلبية، خامة، كود، لون، باركود…')}
            className="w-full sm:w-72 rounded-lg border border-slate-300 py-2 pr-8 pl-2 text-sm" />
        </div>
        <select value={stage} onChange={(e) => setStage(e.target.value)} className="rounded-lg border border-slate-300 px-2 py-2 text-sm">
          <option value="">{tx('كل المراحل')}</option>
          {TRACKING_STAGES.map((s) => <option key={s} value={s}>{STAGE_LABELS[s]}</option>)}
        </select>
        <select value={priority} onChange={(e) => setPriority(e.target.value)} className="rounded-lg border border-slate-300 px-2 py-2 text-sm">
          <option value="">{tx('كل الأولويات')}</option>
          {TRACKING_PRIORITIES.map((s) => <option key={s} value={s}>{PRIORITY_LABELS[s]}</option>)}
        </select>
        <span className="text-xs text-slate-500">{loading ? tx('جارٍ التحميل…') : `${total} ${tx('بند')}`}</span>
        <button type="button" data-testid="cols-btn" onClick={() => setColsOpen((v) => !v)} className="mr-auto flex items-center gap-1 rounded-lg border px-3 py-2 text-sm">{tx('الأعمدة')}</button>
        <button type="button" data-testid="export-btn" onClick={() => setExportOpen(true)} className="flex items-center gap-1 rounded-lg border px-3 py-2 text-sm"><Download className="h-4 w-4" />{tx('تصدير / طباعة')}</button>
      </div>

      {colsOpen && (
        <div data-testid="cols-panel" className="rounded-xl border border-slate-200 bg-white p-3 text-sm">
          <div className="mb-2 flex items-center justify-between"><b>{tx('أعمدة الجدول (يُحفظ لحسابك)')}</b>
            <button type="button" className="text-xs text-indigo-700" onClick={() => saveAllCols(TABLE_COLS.map((c) => ({ key: c.key, on: true })))}>{tx('استعادة الافتراضي')}</button></div>
          <div className="grid grid-cols-2 gap-1 md:grid-cols-3">
            {allCols.map((c, i) => (
              <div key={c.key} className="flex items-center gap-1 rounded border border-slate-100 px-2 py-1">
                <input type="checkbox" checked={c.on} onChange={(e) => saveAllCols(allCols.map((x) => (x.key === c.key ? { ...x, on: e.target.checked } : x)))} />
                <span className="flex-1">{tx(TABLE_COLS.find((t) => t.key === c.key)!.label)}</span>
                <button type="button" disabled={i === 0} className="px-1 disabled:opacity-30" onClick={() => { const n = [...allCols]; [n[i - 1], n[i]] = [n[i], n[i - 1]]; saveAllCols(n); }}>▲</button>
                <button type="button" disabled={i === allCols.length - 1} className="px-1 disabled:opacity-30" onClick={() => { const n = [...allCols]; [n[i + 1], n[i]] = [n[i], n[i + 1]]; saveAllCols(n); }}>▼</button>
              </div>
            ))}
          </div>
        </div>
      )}
      <div data-testid="tracking-cards" className="space-y-2 md:hidden">
        {rows.map((r) => (
          <div key={r.lineId} className={`rounded-xl border p-3 text-sm ${r.overdue ? 'border-rose-300 bg-rose-50/60' : r.atRisk ? 'border-amber-300 bg-amber-50/60' : 'border-slate-200 bg-white'}`}>
            <div className="flex items-start justify-between gap-2">
              <div><div className="font-bold">{r.orderNo} <span className="text-xs font-normal text-slate-400">{tx('بند')} {r.lineNo}</span></div><div className="text-slate-600">{r.customerName}</div></div>
              <div className="text-xs text-slate-500">{tx(STAGE_LABELS[r.stage])}</div>
            </div>
            <div className="mt-1">{r.materialName}{r.designCode ? ` / ${r.designCode}` : ''}{r.colorName ? ` / ${r.colorName}` : ''}</div>
            <div className="mt-2 grid grid-cols-3 gap-1 text-center text-xs">
              <div className="rounded bg-slate-50 p-1">{tx('المطلوب')}<div className="font-bold">{fmt(r.ordered)} {unitLabel(r.unit)}</div></div>
              <div className="rounded bg-slate-50 p-1">{tx('المسلّم*')}<div className="font-bold">{fmt(r.delivered)}</div></div>
              <div className="rounded bg-slate-50 p-1">{tx('المتبقي للتسليم')}<div className="font-bold">{fmt(r.remainingDelivery)}</div></div>
            </div>
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600">
              <span>{tx('موعد التسليم')}: {r.agreedDeliveryDate ? fmtDate(r.agreedDeliveryDate) : '—'}{r.overdue && <b className="mr-1 text-rose-700">{tx('متأخرة')}</b>}</span>
              <span className="flex gap-1">
                <button type="button" className="rounded border px-2 py-1" onClick={() => onOpenOrder?.(r.orderId)}><Eye className="h-4 w-4" /></button>
                <button type="button" className="rounded border px-2 py-1" onClick={() => setLogFor(r)}><History className="h-4 w-4" /></button>
                {canEdit && <button type="button" className="rounded border px-2 py-1" onClick={() => setEditing(r)}><Pencil className="h-4 w-4" /></button>}
              </span>
            </div>
          </div>
        ))}
        {!rows.length && !loading && <div className="rounded-xl border p-6 text-center text-slate-400">{tx('لا توجد بنود مطابقة')}</div>}
      </div>

      <div className="hidden overflow-auto rounded-xl border border-slate-200 bg-white md:block">
        <table className="min-w-[1500px] w-full text-sm">
          <thead className="sticky top-0 bg-slate-50 text-xs text-slate-600">
            <tr>
              {tableCols.map((c) => <th key={c.key} className="whitespace-nowrap px-2 py-2 text-right font-semibold">{tx(TABLE_COLS.find((t) => t.key === c.key)!.label)}</th>)}
              <th className="px-2 py-2" />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.lineId} className={`border-t border-slate-100 ${r.overdue ? 'bg-rose-50/60' : r.atRisk ? 'bg-amber-50/60' : ''}`}>
                {tableCols.map((c) => <React.Fragment key={c.key}>{TABLE_COLS.find((t) => t.key === c.key)!.td(r)}</React.Fragment>)}
                <td className="whitespace-nowrap px-2 py-1.5">
                  <button type="button" title={tx('فتح الطلبية')} onClick={() => onOpenOrder?.(r.orderId)} className="p-1 text-slate-500 hover:text-indigo-700"><Eye className="h-4 w-4" /></button>
                  <button type="button" title={tx('سجل التعديلات')} onClick={() => setLogFor(r)} className="p-1 text-slate-500 hover:text-indigo-700"><History className="h-4 w-4" /></button>
                  {canEdit && r.remainingSupply > 0.0005 && !r.awaitingSample && <button type="button" title={tx('طلب حجز للمخزن')} data-testid={`reserve-req-${r.lineId}`} className="p-1 text-xs text-slate-500 hover:text-indigo-700" onClick={async () => {
                    const v = await ask(`${tx('الكمية المطلوب حجزها (المتبقي للتأمين')} ${fmt(r.remainingSupply)})`, String(Math.round(r.remainingSupply * 100) / 100));
                    const qn = Number(v); if (!v || !(qn > 0)) return;
                    try { await createReservationRequest(r.lineId, qn); showToast({ type: 'success', message: tx('أُرسل طلب الحجز لمسؤول المخزون') }); }
                    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : tx('تعذر الإرسال') }); }
                  }}>📦</button>}
                  {canEdit && <button type="button" title={tx('ربط أتواب خام للمتابعة (اختياري)')} data-testid={`raw-${r.lineId}`} className="p-1 text-xs text-slate-500 hover:text-indigo-700" onClick={() => setRawFor(r)}>🧵</button>}
                  {canEdit && !r.awaitingSample && <button type="button" title={tx('طلب عينة تجريبية قبل التصنيع')} data-testid={`trial-${r.lineId}`} className="p-1 text-xs text-slate-500 hover:text-indigo-700" onClick={async () => {
                    if (!window.confirm(tx('إنشاء ملف عينة تجريبية لهذا البند؟ ستنتظر الكمية اعتماد العينة قبل متابعة التصنيع.'))) return;
                    try { const m = await requestTrialSample(r.lineId); showToast({ type: 'success', message: `${tx('أُنشئت العينة')} ${m.sampleNo}` }); void load(); }
                    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : tx('تعذر الإنشاء') }); }
                  }}>🧪</button>}
                  {canEdit && <button type="button" title={tx('إنشاء مسودة فاتورة مبيعات لهذه الطلبية')} data-testid={`draft-inv-${r.lineId}`} className="p-1 text-xs text-slate-500 hover:text-indigo-700" onClick={() => { navigate(`/invoices/sales/new?fromOrder=${encodeURIComponent(r.orderNo)}`); }}>🧾</button>}
                  {canEdit && <button type="button" title={tx('رابط مشاركة حالة الطلبية')} data-testid={`share-link-${r.lineId}`} className="p-1 text-xs text-slate-500 hover:text-indigo-700" onClick={() => setShareFor(r)}>🔗</button>}
                  {canEdit && <button type="button" title={tx('تعديل المتابعة')} data-testid={`edit-${r.lineId}`} onClick={() => setEditing(r)} className="p-1 text-slate-500 hover:text-indigo-700"><Pencil className="h-4 w-4" /></button>}
                </td>
              </tr>
            ))}
            {!rows.length && !loading && <tr><td colSpan={tableCols.length + 1} className="px-3 py-8 text-center text-slate-400">{tx('لا توجد بنود مطابقة')}</td></tr>}
          </tbody>
        </table>
      </div>
      <p className="text-[11px] text-slate-500">
        * المسلّم يُحتسب حالياً من الفواتير المعتمدة المرتبطة بالبند (لا يوجد إثبات تسليم مستقل بعد). المرحلة «يدوية» ما لم تُؤكَّد من حركة فعلية. التوزيع (مخزون/تصنيع) اقتراح إداري ولا يحجز شيئاً.
      </p>

      {exportOpen && (
        <Shell title={tx('تصدير / طباعة')} onClose={() => setExportOpen(false)}>
          <div className="space-y-3 text-sm">
            <div>{tx('الأعمدة (تُحفظ لكل مستخدم):')}</div>
            <div className="grid grid-cols-3 gap-1">{EXPORT_COLS.filter((c) => c.key !== 'price').map((c) => (
              <label key={c.key} className="flex items-center gap-1"><input type="checkbox" checked={cols.includes(c.key)} onChange={(e) => {
                const next = e.target.checked ? EXPORT_COLS.map((x) => x.key).filter((k) => k === c.key || cols.includes(k)) : cols.filter((k) => k !== c.key);
                setCols(next); try { localStorage.setItem(EXPORT_KEY, JSON.stringify(next)); } catch { /* noop */ }
              }} />{tx(c.label)}</label>))}</div>
            <div className="text-xs text-slate-500">النطاق: {selected.size ? `${selected.size} ${tx('صف محدد')}` : `${tx('كل النتائج المفلترة')} (${rows.length})`} — الأسعار والتكاليف غير مضمنة.</div>
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" className="rounded-lg border px-3 py-2" onClick={() => setSelected(selected.size ? new Set() : new Set(rows.map((r) => r.lineId)))}>{selected.size ? tx('إلغاء التحديد') : tx('تحديد الكل')}</button>
              <button type="button" data-testid="export-xlsx" className="rounded-lg bg-emerald-600 px-3 py-2 text-white" onClick={() => {
                const use = EXPORT_COLS.filter((c) => cols.includes(c.key)); const data = (selected.size ? rows.filter((r) => selected.has(r.lineId)) : rows);
                const ws = XLSX.utils.aoa_to_sheet([use.map((c) => tx(c.label)), ...data.map((r) => use.map((c) => c.get(r)))]);
                const wb = XLSX.utils.book_new(); XLSX.utils.book_append_sheet(wb, ws, tx('متابعة')); XLSX.writeFile(wb, `order-tracking-${new Date().toISOString().slice(0, 10)}.xlsx`);
              }}>Excel</button>
              <button type="button" className="flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-2 text-white" onClick={() => {
                const use = EXPORT_COLS.filter((c) => cols.includes(c.key)); const data = (selected.size ? rows.filter((r) => selected.has(r.lineId)) : rows);
                const w = window.open('', '_blank'); if (!w) return;
                const esc = (v: string | number) => String(v).replace(/[&<>]/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[m] as string));
                w.document.write(`<html dir="${isTr() ? 'ltr' : 'rtl'}"><head><title>${tx('متابعة الطلبيات')}</title><style>@page{size:landscape}body{font-family:Tahoma,sans-serif;font-size:11px}table{border-collapse:collapse;width:100%}td,th{border:1px solid #999;padding:3px}th{background:#eee}</style></head><body><h3>متابعة الطلبيات — ${fmtDate(new Date())}</h3><table><tr>${use.map((c) => `<th>${esc(tx(c.label))}</th>`).join('')}</tr>${data.map((r) => `<tr>${use.map((c) => `<td>${esc(c.get(r))}</td>`).join('')}</tr>`).join('')}</table></body></html>`);
                w.document.close(); w.focus(); w.print();
              }}><Printer className="h-4 w-4" />{tx('طباعة')}</button>
              {(Object.keys(ORDER_DOC_LABELS) as OrderDocKind[]).map((k) => (
                <button key={k} type="button" data-testid={`doc-${k}`} className="rounded-lg border border-indigo-300 px-3 py-2 text-indigo-700" onClick={() => {
                  const data = selected.size ? rows.filter((r) => selected.has(r.lineId)) : rows; if (!data.length) return;
                  const w = window.open('', '_blank'); if (!w) return; w.document.write(orderDocHtml(k, data)); w.document.close(); w.focus(); w.print();
                }}>{tx(ORDER_DOC_LABELS[k])}</button>))}
              <button type="button" data-testid="share-copy" className="rounded-lg border px-3 py-2" onClick={async () => {
                const data = selected.size ? rows.filter((r) => selected.has(r.lineId)) : rows;
                try { await navigator.clipboard.writeText(orderStatusText(data)); showToast({ type: 'success', message: tx('نُسخ نص الحالة') }); } catch { showToast({ type: 'error', message: tx('تعذر النسخ') }); }
              }}>{tx('نسخ نص الحالة')}</button>
              <button type="button" data-testid="share-wa" className="rounded-lg border border-emerald-400 px-3 py-2 text-emerald-700" onClick={() => window.open(whatsappUrl(orderStatusText(selected.size ? rows.filter((r) => selected.has(r.lineId)) : rows)), '_blank', 'noopener')}>{tx('واتساب')}</button>
              <button type="button" data-testid="share-mail" className="rounded-lg border px-3 py-2" onClick={() => { window.location.href = mailtoUrl(orderStatusText(selected.size ? rows.filter((r) => selected.has(r.lineId)) : rows)); }}>{tx('بريد')}</button>
            </div>
          </div>
        </Shell>)}
      {rawFor && <OrderRawLinkDialog row={rawFor} onClose={() => { setRawFor(null); void load(); }} />}
      {editing && <EditDialog row={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); void load(); }} onRefresh={() => void load()} />}
      {shareFor && <ShareLinkDialog row={shareFor} onClose={() => setShareFor(null)} />}
      {logFor && <LogDialog row={logFor} onClose={() => setLogFor(null)} />}
    </div>
  );
};

const Shell: React.FC<{ title: string; onClose: () => void; children: React.ReactNode }> = ({ title, onClose, children }) => (
  <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" dir="rtl">
    <div className="max-h-[90vh] w-full max-w-lg overflow-auto rounded-2xl bg-white p-5 shadow-xl">
      <div className="mb-3 flex items-center justify-between"><h3 className="text-lg font-bold">{title}</h3>
        <button type="button" onClick={onClose}><X className="h-5 w-5" /></button></div>
      {children}
    </div>
  </div>
);

const EditDialog: React.FC<{ row: TrackingRow; onClose: () => void; onSaved: () => void; onRefresh?: () => void }> = ({ row, onClose, onSaved, onRefresh }) => {
  const { showToast } = useToast();
  const { ask, dialog } = usePromptDialog();
  const [stock, setStock] = useState(String(row.stockQty));
  const [manu, setManu] = useState(String(row.manufactureQty));
  const [stage, setStage] = useState<TrackingStage>(row.stage);
  const [priority, setPriority] = useState<TrackingPriority>(row.priority);
  const [agreed, setAgreed] = useState(row.agreedDeliveryDate ?? '');
  const [expected, setExpected] = useState(row.expectedReadyDate ?? '');
  const [reason, setReason] = useState('');
  const [tol, setTol] = useState(row.toleranceOwn ? String(row.tolerancePct) : '');
  const [note, setNote] = useState(row.note ?? '');
  const [busy, setBusy] = useState(false);
  const [ext, setExt] = useState<{ rows: LineExternalJob[]; sentM: number; receivedM: number } | null>(null);
  useEffect(() => { let live = true; fetchLineExternalJobs(row.lineId).then((d) => { if (live) setExt(d); }).catch(() => undefined); return () => { live = false; }; }, [row.lineId]);
  const sum = (Number(stock) || 0) + (Number(manu) || 0);
  const max = row.ordered - row.cancelledQty;
  const needsReason = (!!row.agreedDeliveryDate && agreed !== row.agreedDeliveryDate) || (!!row.expectedReadyDate && expected !== row.expectedReadyDate);
  const save = async () => {
    setBusy(true);
    try {
      await updateOrderLineTracking(row.lineId, {
        stockQty: Number(stock) || 0, manufactureQty: Number(manu) || 0, stage, priority,
        agreedDeliveryDate: agreed || null, expectedReadyDate: expected || null, note: note.trim() || null, reason: reason.trim() || undefined,
        tolerancePct: tol === '' ? null : Number(tol),
      });
      showToast({ type: 'success', message: tx('تم حفظ المتابعة') });
      onSaved();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : tx('تعذر الحفظ') });
    } finally { setBusy(false); }
  };
  const fieldCls = 'w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm';
  return (
    <Shell title={`${tx('متابعة')}: ${row.materialName} ${row.colorName} — ${tx('طلبية')} ${row.orderNo}`} onClose={onClose}>
      <div className="space-y-3 text-sm">
        {dialog}
        <div className="rounded-lg bg-slate-50 p-2 text-xs text-slate-600">{tx('المطلوب')} {fmt(row.ordered)} {unitLabel(row.unit)} {tx('· المحجوز')} {fmt(row.reserved)} {tx('· المسلّم')} {fmt(row.delivered)}</div>
        <div className="grid grid-cols-2 gap-2">
          <label>{tx('من المخزون')}<input className={fieldCls} type="number" min="0" value={stock} onChange={(e) => setStock(e.target.value)} /></label>
          <label>{tx('للتصنيع')}<input className={fieldCls} type="number" min="0" value={manu} onChange={(e) => setManu(e.target.value)} /></label>
        </div>
        <div className={`text-xs ${sum > max + 0.0005 ? 'text-rose-700' : 'text-slate-500'}`}>المجموع {fmt(sum)} من {fmt(max)} — غير الموزّع {fmt(Math.max(0, max - sum))}</div>
        <SourcingPlanPanel lineId={row.lineId} canEdit onSaved={(st, mf) => { setStock(String(st)); setManu(String(mf)); }} />
        <LineRequestsPanel lineId={row.lineId} maxQty={max} />
        <FinishingSummaryPanel lineId={row.lineId} />
        <div className="grid grid-cols-2 gap-2">
          <label>{tx('المرحلة (يدوية)')}<select className={fieldCls} value={stage} onChange={(e) => setStage(e.target.value as TrackingStage)}>
            {TRACKING_STAGES.map((s) => <option key={s} value={s}>{STAGE_LABELS[s]}</option>)}</select></label>
          <label>{tx('الأولوية')}<select className={fieldCls} value={priority} onChange={(e) => setPriority(e.target.value as TrackingPriority)}>
            {TRACKING_PRIORITIES.map((s) => <option key={s} value={s}>{PRIORITY_LABELS[s]}</option>)}</select></label>
          <label>{tx('موعد التسليم')}<DateInput className={fieldCls} value={agreed} onChange={(e) => setAgreed(e.target.value)} /></label>
          <label>{tx('الجاهزية المتوقعة')}<DateInput className={fieldCls} value={expected} onChange={(e) => setExpected(e.target.value)} /></label>
        </div>
        {needsReason && <label className="block">{tx('سبب تعديل الموعد (إلزامي)')}<input className={fieldCls} value={reason} onChange={(e) => setReason(e.target.value)} /></label>}
        <div className="flex items-end gap-2">
          <label className="w-40">{tx('السماحية % (فارغ = حسب العميل/الطلبية:')} {fmt(row.tolerancePct)})<input className={fieldCls} type="number" min="0" max="50" step="0.5" value={tol} onChange={(e) => setTol(e.target.value)} /></label>
          {row.remainingDelivery > 0.0005 && row.remainingDelivery <= row.ordered * row.tolerancePct / 100 + 0.0005 && (
            <button type="button" data-testid="close-remainder-btn" className="rounded-lg border border-amber-400 px-3 py-1.5 text-amber-800" onClick={async () => {
              const why = await ask(`${tx('إغلاق المتبقي')} ${fmt(row.remainingDelivery)} ${tx('ضمن السماحية — اكتب السبب')}`);
              if (!why?.trim()) return;
              try { await closeLineRemainder(row.lineId, why.trim()); showToast({ type: 'success', message: tx('تم إغلاق المتبقي') }); onSaved(); }
              catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : tx('تعذر الإغلاق') }); }
            }}>{tx('إغلاق المتبقي بسبب')}</button>
          )}
          {(['cancel', 'restore'] as const).map((k) => (k === 'restore' && row.cancelledQty <= 0 ? null : (
            <button key={k} type="button" data-testid={`${k}-qty-btn`} className="rounded-lg border border-rose-300 px-3 py-1.5 text-rose-700" onClick={async () => {
              const n = Number(await ask(k === 'cancel' ? tx('الكمية المراد إلغاؤها') : `${tx('الكمية المراد استعادتها (الملغى')} ${fmt(row.cancelledQty)})`));
              if (!(n > 0)) return;
              const why = await ask(tx('السبب (إلزامي)'));
              if (!why?.trim()) return;
              try { await cancelLineQty(row.lineId, n, why.trim(), k === 'restore'); showToast({ type: 'success', message: k === 'cancel' ? tx('تم إلغاء الكمية') : tx('تمت الاستعادة') }); onSaved(); }
              catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : tx('تعذر التنفيذ') }); }
            }}>{k === 'cancel' ? tx('إلغاء جزء من الكمية') : tx('استعادة كمية ملغاة')}</button>
          )))}
        </div>
        <DeliverySection row={row} onChanged={() => onRefresh?.()} />
        {ext && ext.rows.length > 0 && (
          <div data-testid="line-external-jobs" className="rounded-lg border border-slate-200 bg-slate-50 p-2 text-xs">
            <div className="mb-1 font-bold text-slate-700">{tx('التصنيع الخارجي المرتبط (للاطلاع فقط) — مرسل')} {fmt(ext.sentM)} {tx('م · مستلم')} {fmt(ext.receivedM)} {tx('م')}</div>
            {ext.rows.map((x) => <div key={`${x.jobId}-${x.sentBarcode}`} className="flex flex-wrap gap-x-3"><span>{x.jobNo}</span><span>{x.supplierName ?? '—'}</span><span>{fmtDate(x.sentDate)}</span><span>{x.lineStatus === 'SENT' ? tx('مرسل') : x.lineStatus === 'RECEIVED' ? tx('مستلم') : tx('ملغى')}</span><span>{x.sentBarcode ?? ''}</span><span>{fmt(x.sentM ?? 0)} م{x.receivedM != null ? ` ← ${fmt(x.receivedM)} ${tx('م')}` : ''}</span></div>)}
          </div>)}
        <label className="block">{tx('ملاحظة')}<input className={fieldCls} value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="rounded-lg border px-4 py-2">{tx('إلغاء')}</button>
          <button type="button" disabled={busy || sum > max + 0.0005 || (needsReason && !reason.trim())} onClick={() => void save()}
            className="rounded-lg bg-indigo-600 px-4 py-2 font-medium text-white disabled:opacity-50">{tx('حفظ')}</button>
        </div>
      </div>
    </Shell>
  );
};

const DeliverySection: React.FC<{ row: TrackingRow; onChanged: () => void }> = ({ row, onChanged }) => {
  const { showToast } = useToast();
  const { ask, dialog } = usePromptDialog();
  const [list, setList] = useState<LineDelivery[]>([]);
  const [qty, setQty] = useState('');
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const reload = useCallback(() => { fetchLineDeliveries(row.lineId).then(setList).catch(() => undefined); }, [row.lineId]);
  useEffect(() => { reload(); }, [reload]);
  const confirmed = list.filter((d) => !d.voided).reduce((a, d) => a + d.qty, 0);
  const available = Math.max(0, Math.round((row.delivered - confirmed) * 1000) / 1000);
  const add = async () => {
    const n = Number(qty); if (!(n > 0)) return;
    setBusy(true);
    try { await confirmLineDelivery(row.lineId, n, date, note); setQty(''); setNote(''); reload(); showToast({ type: 'success', message: tx('سُجّل إثبات التسليم') }); onChanged(); }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذر التسجيل' }); } finally { setBusy(false); }
  };
  return (
    <div data-testid="delivery-section" className="rounded-lg border border-slate-200 p-2 text-xs">
      {dialog}
      <div className="mb-1 font-bold text-slate-700">{tx('تأكيد التسليم (للكميات المفوترة والمعتمدة فقط) — مؤكد')} {fmt(confirmed)} {tx('· مفوتر معتمد')} {fmt(row.delivered)} <span className="mr-2 text-emerald-700">{tx('المتاح للتسليم')} {fmt(available)}</span></div>
      <div className="flex flex-wrap items-end gap-2">
        <label>{tx('الكمية (')}{unitLabel(row.unit)})<input className="block w-24 rounded border px-2 py-1" type="number" min="0" step="0.01" value={qty} onChange={(e) => setQty(e.target.value)} /></label>
        <label>{tx('التاريخ')}<DateInput className="block rounded border px-2 py-1" value={date} onChange={(e) => setDate(e.target.value)} /></label>
        <label className="flex-1">{tx('ملاحظة')}<input className="block w-full rounded border px-2 py-1" value={note} onChange={(e) => setNote(e.target.value)} /></label>
        <button type="button" data-testid="confirm-delivery-btn" disabled={busy || !(Number(qty) > 0) || Number(qty) > available + 0.0005} onClick={() => void add()} className="rounded-lg bg-emerald-600 px-3 py-1.5 text-white disabled:opacity-50">{tx('تسجيل تسليم')}</button>
      </div>
      {list.map((d) => (
        <div key={d.id} className={`mt-1 flex flex-wrap items-center gap-3 ${d.voided ? 'text-slate-400 line-through' : ''}`}>
          <span>{fmtDate(d.deliveredOn)}</span><span>{fmt(d.qty)} {unitLabel(row.unit)}</span><span>{d.by ?? ''}</span><span>{d.note ?? ''}</span>
          {d.voided ? <span>{tx('ملغى:')} {d.voidReason}</span> : (
            <button type="button" className="text-rose-700" onClick={async () => {
              const why = await ask(tx('سبب إلغاء الإثبات')); if (!why?.trim()) return;
              try { await voidLineDelivery(d.id, why.trim()); reload(); onChanged(); } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : tx('تعذر الإلغاء') }); }
            }}>{tx('إلغاء')}</button>)}
        </div>))}
      <p className="mt-1 text-[11px] text-slate-500">{tx('لا يجوز تأكيد تسليم قبل اعتماد الفاتورة (يُمنع من الخادم). جهّز الكمية واحجزها ثم أنشئ مسودة فاتورة (🧾) واعتمدها، وبعدها أكّد التسليم. التأكيد لا يحرّك مخزوناً ولا قيوداً.')}</p>
    </div>
  );
};

const ShareLinkDialog: React.FC<{ row: TrackingRow; onClose: () => void }> = ({ row, onClose }) => {
  const { showToast } = useToast();
  const [links, setLinks] = useState<ShareLinkRow[]>([]);
  const [days, setDays] = useState('14');
  const [fresh, setFresh] = useState('');
  const perms = usePermissions();
  const canPrices = perms.has('orders.price'), canCustomer = perms.has('customers.view');
  const [fields, setFields] = useState<ShareFields>({ customerName: false, orderNo: true, items: true, quantities: true, status: true, expectedDate: true, prices: false });
  const FIELD_LABELS: Array<[keyof ShareFields, string, boolean]> = [
    ['customerName', 'اسم العميل', canCustomer], ['orderNo', 'رقم الطلبية', true], ['items', 'الخامات والألوان', true],
    ['quantities', 'الكميات (المطلوبة والجاهزة والمتبقية)', true], ['status', 'حالة الطلبية', true], ['expectedDate', 'موعد التسليم المتوقع', true], ['prices', 'أسعار البيع والإجماليات', canPrices],
  ];
  const reload = useCallback(() => { fetchShareLinks(row.orderId).then(setLinks).catch(() => undefined); }, [row.orderId]);
  useEffect(() => { reload(); }, [reload]);
  const base = /^https?:/.test(window.location.origin) ? window.location.origin : 'https://clotexerp.org';
  return (
    <Shell title={`${tx('رابط مشاركة — طلبية')} ${row.orderNo}`} onClose={onClose}>
      <div className="space-y-3 text-sm">
        <p className="text-xs text-slate-500">{tx('رابط للقراءة فقط بلا تسجيل دخول: يعرض بنود الطلبية والكميات والمراحل والمواعيد وفق الحقول التي تختارها أدناه. أسعار التكلفة والهوامش والملاحظات الداخلية ومعلومات العملاء الآخرين لا تظهر أبداً. يمكنك إلغاؤه في أي وقت.')}</p>
        <fieldset className="grid grid-cols-1 gap-1 rounded-lg border border-slate-200 p-2 sm:grid-cols-2" data-testid="share-fields">
          <legend className="px-1 text-xs font-bold text-slate-600">{tx('المعلومات الظاهرة للعميل')}</legend>
          {FIELD_LABELS.map(([k, label, allowed]) => (
            <label key={k} className={`flex items-center gap-2 text-xs ${allowed ? '' : 'text-slate-400'}`}>
              <input type="checkbox" disabled={!allowed} checked={allowed && fields[k]} onChange={(e) => setFields((p) => ({ ...p, [k]: e.target.checked }))} />{tx(label)}{!allowed && <span>({tx('بلا صلاحية')})</span>}
            </label>))}
        </fieldset>
        <div className="flex items-end gap-2">
          <label>{tx('مدة الصلاحية (أيام، حتى 30)')}<input className="block w-24 rounded border px-2 py-1" type="number" min="1" max="30" value={days} onChange={(e) => setDays(e.target.value)} /></label>
          <button type="button" data-testid="create-share-link" className="rounded-lg bg-indigo-600 px-3 py-2 text-white" onClick={async () => {
            try { const r = await createShareLink(row.orderId, Number(days) || 14, fields); const url = `${base}/share/order/${r.token}`; setFresh(url); try { await navigator.clipboard.writeText(url); } catch { /* noop */ } reload(); showToast({ type: 'success', message: tx('أُنشئ الرابط ونُسخ') }); }
            catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : tx('تعذر الإنشاء') }); }
          }}>{tx('إنشاء رابط جديد')}</button>
        </div>
        {fresh && <div className="rounded-lg border border-emerald-300 bg-emerald-50 p-2 text-xs break-all" dir="ltr">{fresh}<div className="mt-1 text-[11px] text-slate-600" dir="rtl">{tx('يظهر هذا الرابط مرة واحدة فقط — انسخه الآن.')}</div></div>}
        {links.map((l) => (
          <div key={l.id} className={`flex flex-wrap items-center gap-3 text-xs ${l.revoked || l.expired ? 'text-slate-400' : ''}`}>
            <span>{fmtDate(l.createdAt)}</span><span>{tx('حتى')} {fmtDate(l.expiresAt)}</span><span>{tx('مشاهدات')} {l.viewCount}</span>
            <span>{l.revoked ? tx('ملغى') : l.expired ? tx('منتهٍ') : tx('فعّال')}</span>
            {!l.revoked && !l.expired && <button type="button" className="text-rose-700" onClick={async () => { try { await revokeShareLink(l.id); reload(); } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : tx('تعذر الإلغاء') }); } }}>{tx('إلغاء')}</button>}
          </div>))}
      </div>
    </Shell>
  );
};

const LogDialog: React.FC<{ row: TrackingRow; onClose: () => void }> = ({ row, onClose }) => {
  const [log, setLog] = useState<Awaited<ReturnType<typeof fetchOrderLineTrackingLog>> | null>(null);
  useEffect(() => { void fetchOrderLineTrackingLog(row.lineId).then(setLog).catch(() => setLog([])); }, [row.lineId]);
  return (
    <Shell title={`${tx('سجل')}: ${row.materialName} ${row.colorName}`} onClose={onClose}>
      {!log ? <div className="text-sm text-slate-500">{tx('جارٍ التحميل…')}</div> : !log.length ? <div className="text-sm text-slate-500">{tx('لا توجد تعديلات مسجّلة')}</div> : (
        <ul className="space-y-2 text-sm">
          {log.map((e, i) => (
            <li key={i} className="rounded-lg border border-slate-200 p-2">
              <div className="font-medium">{tx(FIELD_LABELS[e.field] ?? e.field)}: {prettyValue(e.field, e.old_value)} ← {prettyValue(e.field, e.new_value)}</div>
              <div className="text-xs text-slate-500">{fmtDateTime(new Date(e.created_at))} · {e.user_name ?? '—'}{e.reason ? ` · ${tx('السبب')}: ${e.reason}` : ''}</div>
            </li>
          ))}
        </ul>
      )}
    </Shell>
  );
};
