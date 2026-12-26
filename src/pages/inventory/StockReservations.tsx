import { SmartPartySearch } from '../../components/SmartPartySearch';
import { useLiveRefresh } from '../../lib/liveSync';
import { BarcodeScanButton } from '../../components/common/BarcodeScanner';
import { useDateSort } from '../../lib/useDateSort';
import { DateSortToggle } from '../../components/common/DateSortToggle';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { fmtDate } from '../../lib/dateFormat';
import { parseDmy } from '../../lib/dateInputFormat';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Bookmark, Plus, Search, Printer, FileDown, FileSpreadsheet, Eye, Pencil, Send, X, RefreshCw, AlertTriangle } from 'lucide-react';
import { useToast } from '../../components/NonBlockingToast';
import { DateInput } from '../../components/common/DateInput';
import { usePromptDialog } from '../../components/common/PromptDialog';
import { usePermissions } from '../../hooks/usePermissions';
import { ApiRequestError } from '../../lib/api/client';
import { listCustomers, type ApiCustomer } from '../../lib/api/customersApi';
import { listWarehouses, type ApiWarehouse } from '../../lib/api/warehousesApi';
import { bulkLookupRolls, listFabricRolls, type FabricRollDto } from '../../lib/api/fabricRollsApi';
import {
  STATUS_COLOR, STATUS_LABEL, adoptDraftSale, recallReservation, adoptOrderHolds, addReservationNote, assignRollLine, cancelReservation, requestCancellation, getLegacyReservation, changeRolls, createReservation, extendReservation, getReservation, linkOrder, listReservations,
  orderSummary, searchOrders, sendBack, sendToAccounting, startProcessing, updateReservation,
  type OrderSummary, type ReservationDetail, type ReservationFilters, type ReservationRow, type ReservationSummary,
} from '../../lib/api/stockReservationsApi';
import { exportPrintHtmlToPdf, openDocumentPrintWindow } from '../../lib/printing/documentPrint';
import { DeliveryLocationField } from '../../components/parties/DeliveryLocationField';
import { ShareLocationButton } from '../../components/parties/ShareLocationButton';
import { reservationLocationQrs, renderReservationDocsHtml, renderReservationsListHtml, ALL_LIST_COLS, LIST_COLUMNS, type ListColKey, type Orientation } from '../../lib/printing/renderReservationDocs';
import { exportReservationExcel, exportReservationsListExcel } from '../../lib/reservationExport';
import { groupRollRows, rollDisplayRowsFromReservation, ROLL_COLUMNS } from '../../lib/rolls/rollDisplay';
import { rollTotalsSummaryText } from '../../lib/printing/rollTableBlock';
import { displayInventoryMaterialCode } from '../../lib/importDisplay';

const errMsg = (e: unknown) => (e instanceof ApiRequestError || e instanceof Error ? e.message : 'تعذّر تنفيذ العملية');
const n2 = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dtShort = (iso: string | null | undefined) => (iso ? new Date(iso).toLocaleString('en-GB', { hour12: false }).replace(',', '').slice(0, 16) : '—');
const inputCls = 'p-2 bg-slate-50 border border-slate-200 rounded-lg text-sm';
const btn = 'inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-bold border transition';
const FILTERS_KEY = 'clotex.reservations.filters';
const PRINT_KEY = 'clotex.reservations.print';
const STATUSES = Object.keys(STATUS_LABEL) as Array<keyof typeof STATUS_LABEL>;

type Prefs = { orientation: Orientation; docMode: 'DETAILED' | 'SUMMARY'; listCols: ListColKey[] };
const loadPrefs = (): Prefs => { try { return { orientation: 'portrait', docMode: 'DETAILED', listCols: ALL_LIST_COLS, ...(JSON.parse(localStorage.getItem(PRINT_KEY) ?? '{}') as Partial<Prefs>) }; } catch { return { orientation: 'portrait', docMode: 'DETAILED', listCols: ALL_LIST_COLS }; } };

/** يجلب تفاصيل عدة حجوزات (بالتوازي المحدود) لطباعة/تصدير جماعي. */
async function loadDetails(ids: string[]): Promise<ReservationDetail[]> {
  const out: ReservationDetail[] = [];
  for (let i = 0; i < ids.length; i += 5) out.push(...(await Promise.all(ids.slice(i, i + 5).map((id) => getReservation(id)))));
  return out;
}

function StatusBadge({ s, overdue }: { s: ReservationRow['status']; overdue?: boolean }) {
  return <span className={`inline-block px-2 py-0.5 rounded text-[11px] font-bold whitespace-nowrap ${STATUS_COLOR[s]}`}>{STATUS_LABEL[s]}{overdue ? ' ⚠' : ''}</span>;
}

// ───────────────────────── محرر الحجز (إنشاء/تعديل) ─────────────────────────
type PickRoll = { id: string; barcode: string; name: string; code: string; color: string; colorCode: string; lot: string; weight: boolean; amount: number };
const fmtQty = (r: Pick<PickRoll, 'weight' | 'amount'>) => `${r.amount.toFixed(2)} ${r.weight ? 'كجم' : 'م'}`;
const toPick = (r: FabricRollDto): PickRoll => {
  const weight = r.entry_basis === 'WEIGHT';
  return { id: r.id, barcode: r.barcode, name: r.item_name ?? '', code: displayInventoryMaterialCode(r), color: r.color_name_ar ?? '', colorCode: r.color_code ?? '', lot: r.lot_no ?? r.batch_no ?? '',
    weight, amount: Number(weight ? (r.actual_weight_kg ?? r.calculated_weight_kg ?? r.length_m) : r.length_m) || 0 };
};

function Editor({ detail, preset, customers, warehouses, onClose, onSaved }: {
  detail: ReservationDetail | null; preset: { customerId?: string; orderId?: string; rollSearch?: string; itemId?: string; colorCode?: string } | null; customers: ApiCustomer[]; warehouses: ApiWarehouse[];
  onClose: () => void; onSaved: (id: string) => void;
}) {
  const { showToast } = useToast();
  const h = detail?.header;
  const locked = Boolean(h && (h.invoiceId));
  const [customerId, setCustomerId] = useState(h?.customerId ?? preset?.customerId ?? '');
  const [orderId, setOrderId] = useState<string | null>(h?.orderId ?? preset?.orderId ?? null);
  const [orderQ, setOrderQ] = useState('');
  const [orderOptions, setOrderOptions] = useState<Array<{ id: string; orderNo: string; customerName: string }>>([]);
  const [summary, setSummary] = useState<OrderSummary | null>(null);
  const [warehouseId, setWarehouseId] = useState(h?.warehouseId ?? '');
  const [expiresOn, setExpiresOn] = useState(h?.expiresOn ?? '');
  const [externalRef, setExternalRef] = useState(h?.externalRef ?? '');
  const [locationId, setLocationId] = useState<string | null>(h?.deliveryLocationId ?? null);
  const [notes, setNotes] = useState(h?.notes ?? '');
  const [sel, setSel] = useState<Map<string, PickRoll>>(() => new Map((detail?.rolls ?? []).filter((r) => !r.removed && !r.sold).map((r) => [r.rollId, {
    id: r.rollId, barcode: r.barcode, name: r.materialName ?? '', code: r.dsam ?? '', color: r.colorName ?? '', colorCode: r.colorCode ?? '', lot: r.lot ?? '',
    weight: r.entryBasis === 'WEIGHT', amount: Number(r.entryBasis === 'WEIGHT' ? (r.weightKg ?? r.lengthM) : r.lengthM) || 0,
  }])));
  const original = useMemo(() => new Set((detail?.rolls ?? []).filter((r) => !r.removed && !r.sold).map((r) => r.rollId)), [detail]);
  const [rollQ, setRollQ] = useState(() => preset?.colorCode || preset?.rollSearch || '');
  const [presetItemId, setPresetItemId] = useState<string | undefined>(() => preset?.itemId);
  const [found, setFound] = useState<FabricRollDto[]>([]);
  const [allowOver, setAllowOver] = useState(false);
  const [saving, setSaving] = useState(false);
  const scanRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const t = setTimeout(() => { void searchOrders(orderQ, customerId || undefined).then(setOrderOptions).catch(() => setOrderOptions([])); }, 250);
    return () => clearTimeout(t);
  }, [orderQ, customerId]);
  useEffect(() => { if (orderId) void orderSummary(orderId).then(setSummary).catch(() => setSummary(null)); else setSummary(null); }, [orderId]);
  useEffect(() => {
    if (preset?.orderId && !customerId && summary) setCustomerId(summary.order.customer_id);
  }, [preset, summary, customerId]);
  useEffect(() => {
    const t = setTimeout(() => {
      void listFabricRolls({
        search: rollQ || undefined,
        itemId: presetItemId || undefined,
        onlyAvailable: true,
        warehouseId: warehouseId || undefined,
        pageSize: 25,
      }).then((r) => setFound(r.data)).catch(() => setFound([]));
    }, 300);
    return () => clearTimeout(t);
  }, [rollQ, presetItemId, warehouseId]);

  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkText, setBulkText] = useState('');
  const runBulk = async () => {
    const codes = [...new Set(bulkText.split(/[\s,;،]+/).map((x) => x.trim()).filter(Boolean))];
    if (!codes.length) return;
    try {
      const rows = await bulkLookupRolls(codes);
      const byCode = new Map(rows.map((r) => [r.barcode.toLowerCase(), r]));
      const missing: string[] = []; const unavailable: string[] = []; let added = 0;
      setSel((m) => {
        const n = new Map(m);
        for (const c of codes) {
          const r = byCode.get(c.toLowerCase());
          if (!r) { missing.push(c); continue; }
          if (r.status !== 'AVAILABLE' && !original.has(r.id)) { unavailable.push(c); continue; }
          if (!n.has(r.id)) { n.set(r.id, toPick(r)); added++; }
        }
        return n;
      });
      setBulkText('');
      showToast({ type: missing.length || unavailable.length ? 'info' : 'success', message: `أُضيف ${added} توب${missing.length ? ` — غير موجود: ${missing.slice(0, 5).join('، ')}${missing.length > 5 ? '…' : ''}` : ''}${unavailable.length ? ` — غير متاح/محجوز: ${unavailable.slice(0, 5).join('، ')}${unavailable.length > 5 ? '…' : ''}` : ''}` });
    } catch (e) { showToast({ type: 'error', message: errMsg(e) }); }
  };
  const summaryRows = useMemo(() => {
    const m = new Map<string, { name: string; code: string; color: string; colorCode: string; rolls: number; meters: number; kg: number }>();
    for (const r of sel.values()) {
      const k = `${r.name}|${r.code}|${r.color}|${r.colorCode}`;
      const g = m.get(k) ?? { name: r.name, code: r.code, color: r.color, colorCode: r.colorCode, rolls: 0, meters: 0, kg: 0 };
      g.rolls++; if (r.weight) g.kg += r.amount; else g.meters += r.amount; m.set(k, g);
    }
    return [...m.values()];
  }, [sel]);
  const add = (r: FabricRollDto) => setSel((m) => new Map(m).set(r.id, toPick(r)));
  const scan = async (code: string): Promise<{ ok: boolean; message?: string; meters?: number }> => {
    const c = code.trim(); if (!c) return { ok: false, message: 'باركود فارغ' };
    try {
      const r = await listFabricRolls({ barcode: c, pageSize: 5 });
      const roll = r.data.find((x) => x.barcode.toLowerCase() === c.toLowerCase());
      if (!roll) { showToast({ type: 'error', message: `الباركود ${c} غير موجود` }); return { ok: false, message: 'غير موجود' }; }
      if (roll.status !== 'AVAILABLE' && !original.has(roll.id)) { showToast({ type: 'error', message: `التوب ${c} غير متاح (${roll.reservation_no ? 'محجوز ' + roll.reservation_no : roll.status})` }); return { ok: false, message: roll.reservation_no ? 'محجوز' : 'غير متاح' }; }
      add(roll);
      return { ok: true, meters: Number(roll.length_m) || 0 };
    } catch (e) { showToast({ type: 'error', message: errMsg(e) }); return { ok: false, message: 'تعذّر' }; }
  };

  const addedIds = [...sel.keys()].filter((id) => !original.has(id));
  const removedIds = [...original].filter((id) => !sel.has(id));

  const save = async (confirm: boolean) => {
    if (!customerId) { showToast({ type: 'error', message: 'اختر العميل' }); return; }
    setSaving(true);
    try {
      if (!detail) {
        const r = await createReservation({
          customerId, customerOrderId: orderId, externalRef: externalRef || null, warehouseId: warehouseId || null, expiresOn: expiresOn || null,
          notes: notes || null, rollIds: [...sel.keys()], confirm, allowOverOrder: allowOver, deliveryLocationId: locationId,
        });
        showToast({ type: 'success', message: `تم ${confirm ? 'حفظ الحجز' : 'حفظ المسودة'} ${r.reservationNo}${r.overOrder ? ' — تنبيه: تجاوز كمية الأوردر' : ''}` });
        onSaved(r.id);
      } else {
        await updateReservation(detail.header.id, { externalRef: externalRef || null, deliveryLocationId: locationId, notes: notes || null, expiresOn: expiresOn || null, warehouseId: warehouseId || null, ...(customerId !== h!.customerId ? { customerId } : {}), ...(confirm && h!.status === 'DRAFT' ? { confirm: true } : {}) });
        if (orderId !== (h!.orderId ?? null)) await linkOrder(detail.header.id, orderId, allowOver);
        if (addedIds.length || removedIds.length) await changeRolls(detail.header.id, { add: addedIds, remove: removedIds, allowOverOrder: allowOver });
        showToast({ type: 'success', message: 'تم حفظ التعديل' });
        onSaved(detail.header.id);
      }
    } catch (e) {
      const m = errMsg(e);
      showToast({ type: 'error', message: m });
      if (/تتجاوز المطلوب/.test(m)) setAllowOver(false);
    } finally { setSaving(false); }
  };

  const orderBlock = summary && (
    <div className={`rounded-lg border p-2 text-xs ${summary.over.meters || summary.over.kg ? 'border-rose-300 bg-rose-50' : 'border-violet-200 bg-violet-50'}`}>
      <div className="font-bold mb-1">أوردر {summary.order.order_no} — {summary.order.customer_name}</div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-1">
        <span>المطلوب: <b>{n2(summary.ordered.meters)} م{summary.ordered.kg ? ` / ${n2(summary.ordered.kg)} كجم` : ''}</b></span>
        <span>المحجوز: <b>{n2(summary.reserved.meters)} م</b></span>
        <span>المباع: <b>{n2(summary.sold.meters)} م</b></span>
        <span>المتبقي للتجهيز: <b>{n2(summary.remaining.meters)} م</b></span>
      </div>
      <ul className="mt-1 text-slate-600">{summary.lines.map((l) => <li key={l.id}>{l.line_no}. {l.material_name} {l.dsam_number} {l.color_name || l.color_code} — {n2(l.qty)} {l.unit_type === 'kg' ? 'كجم' : l.unit_type === 'yard' ? 'ياردة' : 'م'}</li>)}</ul>
      {(summary.over.meters || summary.over.kg) && <div className="text-rose-700 font-bold mt-1 flex items-center gap-1"><AlertTriangle size={14} /> الكمية المحجوزة تتجاوز المطلوب — التجاوز يحتاج صلاحية اعتماد</div>}
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-start justify-center overflow-auto p-2 sm:p-6" dir="rtl">
      <div className="bg-white rounded-2xl w-full max-w-5xl shadow-2xl">
        <div className="flex items-center justify-between p-3 border-b"><h3 className="font-bold">{detail ? `تعديل الحجز ${h!.reservationNo}` : 'حجز جديد'}</h3><button onClick={onClose} aria-label="إغلاق"><X size={18} /></button></div>
        <div className="p-3 space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <label className="text-xs">العميل
              <SmartPartySearch options={customers} selectedId={customerId} onSelect={(id: string) => { setCustomerId(id); setOrderId(null); }} placeholder={"— اختر —"} disabled={locked || Boolean(orderId && summary)} className="min-w-[180px]" /></label>
            <label className="text-xs">المستودع (اختياري)
              <select className={`${inputCls} w-full`} value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
                <option value="">كل المستودعات</option>{warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
              </select></label>
            <label className="text-xs">ينتهي الحجز في (اختياري)<DateInput className={`${inputCls} w-full`} value={expiresOn} onChange={(e) => setExpiresOn(e.target.value)} /></label>
            <label className="text-xs sm:col-span-2">ربط بأوردر (اختياري — أوردرات العميل نفسه فقط)
              <div className="flex gap-1">
                <input className={`${inputCls} flex-1`} placeholder="بحث برقم الأوردر أو اسم العميل" value={orderQ} onChange={(e) => setOrderQ(e.target.value)} disabled={locked} />
                <select className={`${inputCls} w-48`} value={orderId ?? ''} disabled={locked} onChange={(e) => setOrderId(e.target.value || null)}>
                  <option value="">بلا أوردر</option>
                  {orderId && !orderOptions.some((o) => o.id === orderId) && <option value={orderId}>{summary?.order.order_no ?? h?.orderNo ?? 'الأوردر المحدد'}</option>}
                  {orderOptions.map((o) => <option key={o.id} value={o.id}>{o.orderNo} — {o.customerName}</option>)}
                </select>
              </div></label>
            <label className="text-xs">رقم مرجعي خارجي / طلب العميل<input className={`${inputCls} w-full`} value={externalRef} maxLength={120} onChange={(e) => setExternalRef(e.target.value)} /></label>
          </div>
          <DeliveryLocationField customerId={customerId} value={locationId} onChange={setLocationId} autoPrimary={!detail} snapshot={h ? { name: h.deliveryLocationName ?? null, url: h.deliveryLocationUrl ?? null } : null} testId="res-delivery-location" className="max-w-sm" />
          {orderBlock}
          <label className="text-xs block">ملاحظات<textarea className={`${inputCls} w-full`} rows={2} maxLength={1000} value={notes} onChange={(e) => setNotes(e.target.value)} /></label>

          {preset?.rollSearch || presetItemId ? (
            <div
              data-testid="reservation-prefill-banner"
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-violet-200 bg-violet-50/70 px-3 py-2 text-xs text-violet-900"
            >
              <span>
                <b>تعبئة مسبقة من الكارتيلة:</b>{' '}
                <bdi dir="ltr" className="font-mono font-bold">{preset?.rollSearch || ''}</bdi>
                {preset?.colorCode ? <> · اللون: <bdi dir="ltr" className="font-mono font-bold">{preset.colorCode}</bdi></> : null}
                {' '}— اختر العميل والأتواب المتاحة أدناه ثم احفظ الحجز.
              </span>
              {presetItemId && (
                <button
                  type="button"
                  onClick={() => setPresetItemId(undefined)}
                  className="rounded border border-violet-300 bg-white px-2 py-0.5 text-[11px] font-bold text-violet-700 hover:bg-violet-100"
                >
                  عرض كل الأصناف
                </button>
              )}
            </div>
          ) : null}
          <div className="grid md:grid-cols-2 gap-3">
            <div className="border rounded-lg p-2">
              <div className="flex gap-1 mb-2">
                <BarcodeScanButton mode="batch" onDetect={(code) => scan(code)} className="inline-flex items-center rounded-lg border border-slate-300 bg-white p-2 text-slate-700" />
                <input ref={scanRef} className={`${inputCls} w-40 font-mono`} placeholder="امسح/اكتب الباركود ↵" onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void scan((e.target as HTMLInputElement).value); (e.target as HTMLInputElement).value = ''; } }} />
                <input className={`${inputCls} flex-1`} placeholder="بحث: خامة / لون / لوط / باركود" value={rollQ} onChange={(e) => setRollQ(e.target.value)} />
                <button type="button" className={`${btn} bg-white whitespace-nowrap`} onClick={() => setBulkOpen((o) => !o)}>باركود جماعي</button>
              </div>
              {bulkOpen && (
                <div className="mb-2 space-y-1">
                  <textarea className={`${inputCls} w-full font-mono`} rows={4} dir="ltr" placeholder="الصق عدة باركودات (سطر لكل باركود أو مفصولة بفاصلة/مسافة)" value={bulkText} onChange={(e) => setBulkText(e.target.value)} />
                  <button type="button" disabled={!bulkText.trim()} className={`${btn} bg-violet-700 text-white border-violet-700`} onClick={() => void runBulk()}>إضافة الباركودات</button>
                </div>)}
              <div className="max-h-64 overflow-auto text-xs">
                {found.map((r) => { const p = toPick(r); return (
                  <button key={r.id} type="button" disabled={sel.has(r.id)} onClick={() => add(r)} className="w-full text-start grid grid-cols-[auto_1fr_auto_auto] items-center gap-x-2 p-1.5 border-b hover:bg-violet-50 disabled:opacity-40">
                    <span className="font-mono font-bold">{p.barcode}</span>
                    <span className="min-w-0"><b className="block truncate">{p.name}{p.code ? ` — ${p.code}` : ''}</b><span className="block text-slate-500 truncate">{p.color || '—'}{p.colorCode ? ` (${p.colorCode})` : ''}{p.lot ? ` · لوط ${p.lot}` : ''}</span></span>
                    <span className="font-mono font-bold whitespace-nowrap">{fmtQty(p)}</span><Plus size={14} />
                  </button>); })}
                {!found.length && <p className="text-slate-400 p-2">لا أتواب متاحة مطابقة</p>}
              </div>
            </div>
            <div className="border rounded-lg p-2">
              <div className="text-xs font-bold mb-1">أتواب الحجز ({sel.size}){addedIds.length ? ` — جديد ${addedIds.length}` : ''}{removedIds.length ? ` — يُحرَّر ${removedIds.length}` : ''}</div>
              <div className="max-h-64 overflow-auto text-xs">
                {[...sel.values()].map((r) => (
                  <div key={r.id} className={`grid grid-cols-[auto_1fr_auto_auto] items-center gap-x-2 p-1.5 border-b ${original.has(r.id) ? '' : 'bg-emerald-50'}`}>
                    <span className="font-mono font-bold">{r.barcode}</span>
                    <span className="min-w-0"><b className="block truncate">{r.name}{r.code ? ` — ${r.code}` : ''}</b><span className="block text-slate-500 truncate">{r.color || '—'}{r.colorCode ? ` (${r.colorCode})` : ''}{r.lot ? ` · لوط ${r.lot}` : ''}</span></span>
                    <span className="font-mono font-bold whitespace-nowrap">{fmtQty(r)}</span>
                    <button type="button" aria-label="إزالة" onClick={() => setSel((m) => { const n = new Map(m); n.delete(r.id); return n; })}><X size={14} className="text-rose-600" /></button>
                  </div>))}
                {!sel.size && <p className="text-slate-400 p-2">لم تُضف أتواب بعد</p>}
              </div>
              {sel.size > 0 && (
                <div className="mt-2 border-t pt-2 text-xs" data-testid="selection-summary">
                  <div className="font-bold mb-1">ملخص الأتواب المختارة</div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-1 mb-1.5">
                    <span className="bg-slate-50 rounded p-1">الأتواب: <b>{sel.size}</b></span>
                    <span className="bg-slate-50 rounded p-1">الخامات: <b>{new Set([...sel.values()].map((r) => `${r.name}|${r.code}`)).size}</b></span>
                    <span className="bg-slate-50 rounded p-1">الألوان: <b>{new Set([...sel.values()].map((r) => `${r.name}|${r.code}|${r.color}|${r.colorCode}`)).size}</b></span>
                    <span className="bg-violet-50 rounded p-1">{n2([...sel.values()].filter((r) => !r.weight).reduce((a, r) => a + r.amount, 0))} م{[...sel.values()].some((r) => r.weight) ? ` + ${n2([...sel.values()].filter((r) => r.weight).reduce((a, r) => a + r.amount, 0))} كجم` : ''}</span>
                  </div>
                  <div className="overflow-auto max-h-40">
                    <table className="w-full border"><thead className="bg-slate-100"><tr><th className="p-1">الخامة</th><th>كود</th><th>اللون</th><th>أتواب</th><th>الأمتار</th><th>الكيلو</th></tr></thead>
                      <tbody>{summaryRows.map((g, i) => <tr key={i} className="border-t"><td className="p-1">{g.name}</td><td className="text-center">{g.code}</td><td>{g.color}{g.colorCode ? ` (${g.colorCode})` : ''}</td><td className="text-center">{g.rolls}</td><td className="font-mono text-left" dir="ltr">{n2(g.meters)}</td><td className="font-mono text-left" dir="ltr">{n2(g.kg)}</td></tr>)}</tbody></table>
                  </div>
                </div>)}
            </div>
          </div>
          <label className="text-xs flex items-center gap-2"><input type="checkbox" checked={allowOver} onChange={(e) => setAllowOver(e.target.checked)} /> السماح بتجاوز كمية الأوردر (يحتاج صلاحية اعتماد المحاسبة/المدير)</label>
        </div>
        <div className="flex flex-wrap gap-2 justify-end p-3 border-t">
          <button className={`${btn} bg-slate-100`} onClick={onClose}>إلغاء</button>
          {(!detail || h!.status === 'DRAFT') && <button disabled={saving} className={`${btn} bg-slate-200`} onClick={() => void save(false)}>حفظ كمسودة</button>}
          <button disabled={saving} className={`${btn} bg-violet-700 text-white border-violet-700`} onClick={() => void save(true)}>{detail ? 'حفظ التعديل' : 'حفظ وحجز الأتواب'}</button>
        </div>
      </div>
    </div>
  );
}

// ───────────────────────── المعاينة والإجراءات ─────────────────────────
function Preview({ id, legacyKind, onClose, onChanged, onEdit, prefs, branch }: { id: string; legacyKind?: 'DRAFT_SALE' | 'ORDER'; onClose: () => void; onChanged: () => void; onEdit: (d: ReservationDetail) => void; prefs: Prefs; branch?: string }) {
  const { showToast } = useToast();
  const navigate = useNavigate();
  const [d, setD] = useState<ReservationDetail | null>(null);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [withQr, setWithQr] = useState(false);
  const { ask, dialog: promptDialog } = usePromptDialog();
  const [lines, setLines] = useState<OrderSummary['perLine']>([]);
  const load = useCallback(async () => {
    if (legacyKind) { try { setD(await getLegacyReservation(legacyKind, id)); } catch (e) { showToast({ type: 'error', message: errMsg(e) }); } return; }
    try { setD(await getReservation(id, true)); } catch { try { setD(await getReservation(id)); } catch (e) { showToast({ type: 'error', message: errMsg(e) }); } }
  }, [id, legacyKind, showToast]);
  useEffect(() => { void load(); }, [load]);
  useLiveRefresh(['reservations', 'sales', 'inventory'], () => void load());
  useEffect(() => { const oid = d?.header.orderId; if (!oid || legacyKind) { setLines([]); return; } void orderSummary(oid).then((s) => setLines(s.perLine)).catch(() => setLines([])); }, [d?.header.orderId, d?.rolls.length, legacyKind]);
  if (!d) return <div className="fixed inset-0 z-50 bg-black/30 flex items-center justify-center text-white">جارٍ التحميل…</div>;
  const h = d.header;
  const legacy = !!legacyKind;
  const active = !legacy && !['SOLD', 'CANCELLED'].includes(h.status);
  const warehouseEditable = ['DRAFT', 'RESERVED', 'RETURNED', 'PARTIALLY_SOLD'].includes(h.status);
  const doCancel = async () => {
    const v = await ask(h.status === 'DRAFT' ? 'سبب حذف المسودة' : 'سبب إلغاء الحجز (تُحرَّر الأتواب غير المباعة)', '', false); if (!v?.trim()) return;
    const reason = v.trim(); setBusy(true);
    try {
      try { await cancelReservation(h.id, reason); }
      catch (e) {
        const code = e instanceof ApiRequestError ? e.body?.code : undefined;
        if (code === 'DRAFT_INVOICE_LINKED') { if (!window.confirm(`${(e as Error).message}\n\nستُحذف المسودة وتُحرَّر الأتواب غير المباعة ويُسجَّل السبب ويُبلَّغ المحاسب.`)) return; await cancelReservation(h.id, reason, true); }
        else if (code === 'ACCOUNTING_APPROVAL') { if (!window.confirm(`${(e as Error).message}\n\nإرسال طلب إلغاء للمحاسبة؟`)) return; await requestCancellation(h.id, reason); showToast({ type: 'success', message: 'أُرسل طلب الإلغاء للمحاسبة' }); await load(); onChanged(); return; }
        else throw e;
      }
      showToast({ type: 'success', message: h.status === 'DRAFT' ? 'حُذفت المسودة' : 'أُلغي الحجز' }); await load(); onChanged();
    } catch (e) { showToast({ type: 'error', message: errMsg(e) }); } finally { setBusy(false); }
  };
  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try { await fn(); showToast({ type: 'success', message: ok }); await load(); onChanged(); } catch (e) { showToast({ type: 'error', message: errMsg(e) }); } finally { setBusy(false); }
  };
  const docHtmlFor = async (mode: 'DETAILED' | 'SUMMARY' | 'DISPATCH') => renderReservationDocsHtml([d], mode, prefs.orientation, branch, mode === 'DISPATCH' && withQr ? await reservationLocationQrs([d]) : undefined);
  const printDoc = (mode: 'DETAILED' | 'SUMMARY' | 'DISPATCH') => void docHtmlFor(mode).then((html) => openDocumentPrintWindow(html, mode === 'DISPATCH' ? 'إرسالية حجز بضاعة' : 'مستند حجز')).catch((e) => showToast({ type: 'error', message: errMsg(e) }));
  const pdfDoc = (mode: 'DETAILED' | 'SUMMARY' | 'DISPATCH') => docHtmlFor(mode).then((html) => exportPrintHtmlToPdf(html, `${mode === 'DISPATCH' ? 'إرسالية' : 'حجز'}_${h.reservationNo}`)).catch((e) => showToast({ type: 'error', message: errMsg(e) }));
  const rollById = new Map(d.rolls.map((x) => [x.rollId, x]));
  const viewGroups = groupRollRows(rollDisplayRowsFromReservation(d.rolls));

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-start justify-center overflow-auto p-2 sm:p-6" dir="rtl">
      {promptDialog}
      <div className="bg-white rounded-2xl w-full max-w-5xl shadow-2xl">
        <div className="flex items-center justify-between p-3 border-b">
          <h3 className="font-bold flex items-center gap-2">حجز {h.reservationNo} <StatusBadge s={h.status} /></h3><button onClick={onClose} aria-label="إغلاق"><X size={18} /></button>
        </div>
        <div className="p-3 space-y-3 text-sm">
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-xs">
            <div><span className="text-slate-500">العميل:</span> <b>{h.customerName}</b></div>
            <div><span className="text-slate-500">الأوردر:</span> {h.orderId ? <Link className="text-indigo-700 font-bold" to={`/orders?order=${h.orderId}`}>{h.orderNo}</Link> : '—'}</div>
            <div><span className="text-slate-500">التاريخ:</span> {dtShort(h.createdAt)}</div><div><span className="text-slate-500">الموظف:</span> {h.userName ?? '—'}</div>
            <div><span className="text-slate-500">المستودع:</span> {h.warehouseName ?? '—'}</div><div><span className="text-slate-500">ينتهي:</span> {h.expiresOn ?? '—'}</div>
            <div><span className="text-slate-500">مرجع خارجي:</span> {h.externalRef ?? '—'}</div>
            {!legacy && (
              <div className="col-span-2 md:col-span-4 flex flex-wrap items-end gap-2 rounded-lg border border-emerald-200 bg-emerald-50/50 p-2" data-testid="res-location-box">
                <DeliveryLocationField customerId={h.customerId} value={h.deliveryLocationId ?? null} snapshot={{ name: h.deliveryLocationName ?? null, url: h.deliveryLocationUrl ?? null }}
                  disabled={busy || !active || ['PENDING_PRICING', 'IN_PROCESS'].includes(h.status)} testId="res-detail-location" className="w-64"
                  onChange={(id) => void run(() => updateReservation(h.id, { deliveryLocationId: id }), 'تم تحديث موقع التسليم')} />
                <ShareLocationButton name={h.deliveryLocationName} url={h.deliveryLocationUrl} partyName={h.customerName} docNo={h.reservationNo} docLabel="حجز" />
                {h.deliveryLocationUrl && <label className="inline-flex items-center gap-1 text-xs"><input type="checkbox" data-testid="res-print-qr" checked={withQr} onChange={(e) => setWithQr(e.target.checked)} />QR الموقع على الإرسالية المطبوعة</label>}
              </div>
            )}
            <div><span className="text-slate-500">فاتورة البيع:</span> {h.invoiceId ? <Link className="text-indigo-700 font-bold" to={`/invoices/sales/${h.invoiceId}/edit`}>{h.invoiceNo}</Link> : '—'}</div>
            {d.finance && <div><span className="text-slate-500">إجمالي المسودة:</span> <b>{n2(d.finance.total)} {d.finance.currency}</b></div>}
            {h.sentToAccountingAt && <div className="col-span-2"><span className="text-slate-500">أُرسل للمحاسبة:</span> {dtShort(h.sentToAccountingAt)}{h.sentByName ? ` — ${h.sentByName}` : ''}</div>}
            {h.status === 'CANCELLED' && <div className="col-span-2 md:col-span-4 rounded border border-rose-200 bg-rose-50 p-2 text-rose-800 font-bold" data-testid="cancel-info">مستند ملغى — السبب: {h.cancelReason ?? '—'} · التاريخ: {h.cancelledAt ? dtShort(h.cancelledAt) : '—'} · بواسطة: {h.cancelledByName ?? '—'}</div>}
          </div>
          {legacy && <p className="text-xs bg-amber-50 border border-amber-200 rounded p-2">حجز قديم ({legacyKind === 'DRAFT_SALE' ? 'مسودة بيع حاجزة' : 'حجز سطور أوردر'}) — يُعرض كما هو دون تغيير رقمه أو روابطه. {legacyKind === 'DRAFT_SALE' ? 'للتعديل والإرسال للمحاسبة والإلغاء حوّله إلى حجز مُدار (نفس المسودة، بلا نسخ).' : 'للتعديل (إضافة/إزالة أتواب) والإرسال للمحاسبة والإلغاء حوّله إلى حجز مُدار — نفس الأتواب ونفس أسطر الأوردر.'}</p>}
          <div className="flex flex-wrap gap-1.5">
            {legacy && legacyKind === 'ORDER' && <button disabled={busy} className={`${btn} bg-violet-600 text-white border-violet-600`} onClick={() => { if (window.confirm('تحويل حجوزات هذا الأوردر إلى حجز مُدار؟ تبقى نفس الأتواب محجوزة ولا تتغير أسطر الأوردر، ثم تقدر تعدّل الأتواب وترسلها للمحاسبة وتلغي من هنا.')) void run(async () => { const r = await adoptOrderHolds(h.id); showToast({ type: 'success', message: `صار الحجز ${r.reservationNo}` }); onClose(); }, 'تم التحويل'); }}>تحويل إلى حجز مُدار</button>}
            {legacy && legacyKind === 'DRAFT_SALE' && <button disabled={busy} className={`${btn} bg-violet-600 text-white border-violet-600`} onClick={() => { if (window.confirm('تحويل هذه المسودة إلى حجز مُدار؟ يبقى رقم المسودة وأتوابها كما هي ولا تُنشأ فاتورة جديدة.')) void run(async () => { const r = await adoptDraftSale(h.id); showToast({ type: 'success', message: `صار الحجز ${r.reservationNo}` }); onClose(); }, 'تم التحويل'); }}>تحويل إلى حجز مُدار</button>}
            {legacy && h.invoiceId && <Link className={`${btn} bg-white`} to={`/invoices/sales/${h.invoiceId}/edit`}>فتح المسودة</Link>}
            {active && h.status === 'DRAFT' && <button disabled={busy} className={`${btn} bg-violet-700 text-white border-violet-700`} onClick={() => void run(() => updateReservation(h.id, { confirm: true }), 'تم تأكيد الحجز — يمكنك الآن إرساله للمحاسبة')}>تأكيد الحجز</button>}
            {active && warehouseEditable && <button className={`${btn} bg-white`} onClick={() => onEdit(d)}><Pencil size={13} /> تعديل / أتواب / ربط أوردر</button>}
            {active && warehouseEditable && h.status !== 'DRAFT' && <button disabled={busy} className={`${btn} bg-amber-500 text-white border-amber-500`} onClick={() => void run(() => sendToAccounting(h.id), 'أُرسل للمحاسبة للتسعير والفوترة')}><Send size={13} /> إرسال للمحاسبة للتسعير والفوترة</button>}
            {active && !['PENDING_PRICING', 'IN_PROCESS'].includes(h.status) && <button disabled={busy} className={`${btn} bg-white`} onClick={() => void (async () => { const v = await ask('تاريخ التمديد الجديد (يوم/شهر/سنة)', fmtDate(h.expiresOn), false); const vi = v ? parseDmy(v) : null; if (v && !vi) window.alert('تاريخ غير صالح'); else if (vi) void run(() => extendReservation(h.id, vi, 'تمديد'), 'تم التمديد'); })()}>تمديد</button>}
            {h.status === 'PENDING_PRICING' && <button disabled={busy} className={`${btn} bg-sky-600 text-white border-sky-600`} onClick={() => void run(async () => { await startProcessing(h.id); if (h.invoiceId) navigate(`/invoices/sales/${h.invoiceId}/edit`); }, 'بدأت المعالجة')}>بدء المعالجة وفتح الفاتورة</button>}
            {h.status === 'IN_PROCESS' && h.invoiceId && <Link className={`${btn} bg-sky-600 text-white border-sky-600`} to={`/invoices/sales/${h.invoiceId}/edit`}>فتح المسودة للتسعير</Link>}
            {['PENDING_PRICING', 'IN_PROCESS'].includes(h.status) && <button disabled={busy} data-testid="recall-btn" className={`${btn} bg-white text-violet-700`} onClick={() => void (async () => { const v = await ask('استرجاع للحجز لتعديل الأتواب (سبب اختياري). إن بدأ المحاسب المعالجة أو حُفظ تسعير يُرسل طلب موافقة له', '', true); if (v === null) return; setBusy(true); try { const r = await recallReservation(h.id, v.trim() || undefined); showToast({ type: 'success', message: r.mode === 'DIRECT' ? 'تم الاسترجاع للحجز — يمكنك التعديل ثم إعادة الإرسال' : 'بدأت المعالجة: أُرسل طلب استرجاع للمحاسب' }); await load(); onChanged(); } catch (e) { showToast({ type: 'error', message: errMsg(e) }); } finally { setBusy(false); } })()}>استرجاع للحجز</button>}
            {['PENDING_PRICING', 'IN_PROCESS'].includes(h.status) && <button disabled={busy} className={`${btn} bg-white text-rose-700`} onClick={() => void (async () => { const v = await ask('سبب الإعادة للمخزن (تبقى الأتواب محجوزة وتبقى مسودة الفاتورة بأسعارها)', '', false); if (v?.trim()) void run(() => sendBack(h.id, v.trim()), 'أُعيد للمخزن'); })()}>إعادة للمخزن</button>}
            {active && <button disabled={busy} className={`${btn} bg-white text-rose-700`} onClick={() => void doCancel()}>{h.status === 'DRAFT' ? 'حذف المسودة' : ['PENDING_PRICING', 'IN_PROCESS'].includes(h.status) ? 'إلغاء / طلب إلغاء' : 'إلغاء الحجز'}</button>}
            <span className="flex-1" />
            <button className={`${btn} bg-white`} onClick={() => printDoc(prefs.docMode)}><Printer size={13} /> مستند</button>
            <button className={`${btn} bg-white`} onClick={() => printDoc('DISPATCH')}><Printer size={13} /> إرسالية</button>
            <button className={`${btn} bg-white`} onClick={() => void pdfDoc(prefs.docMode)}><FileDown size={13} /> PDF</button>
            <button className={`${btn} bg-white`} onClick={() => exportReservationExcel(d)}><FileSpreadsheet size={13} /> Excel</button>
          </div>
          <div className="overflow-auto">
            <table className="w-full text-xs border">
              <thead className="bg-violet-700 text-white"><tr>{ROLL_COLUMNS.map((c) => <th key={c.key} className="p-1.5 text-right">{c.label}</th>)}<th /></tr></thead>
              <tbody>
                {viewGroups.materials.map((mg) => (
                  <React.Fragment key={mg.key}>
                    {mg.colors.map((cg) => (
                      <React.Fragment key={cg.key}>
                        {cg.rows.map((vr) => { const r = rollById.get(vr.rollId)!; return (
                          <tr key={vr.rollId} className="border-t"><td className="p-1">{vr.materialName}</td><td className="text-center font-mono">{vr.dsan}</td><td className="text-center font-mono">{vr.colorCode}</td><td>{vr.colorName}</td>
                            <td className="font-mono text-left" dir="ltr">{vr.meters ? n2(vr.meters) : '—'}</td><td className="font-mono text-left" dir="ltr">{vr.kg ? n2(vr.kg) : '—'}</td>
                            <td className="text-center">{vr.seq}</td><td className="font-mono">{vr.barcode}</td><td className="text-center">{vr.lot || '—'}</td>
                            <td className="text-center text-emerald-700">{r.sold ? 'مباع' : ''}{h.orderId && !legacy && !r.sold && lines.length > 0 && (() => { const sel = lines.find((l) => l.id === r.orderLineId); const full = (l: (typeof lines)[number]) => `${l.lineNo}. ${l.materialName}${l.dsam ? ` — ${l.dsam}` : ''} — ${l.colorName || l.colorCode || 'بدون لون'}${l.colorCode && l.colorName ? ` (${l.colorCode})` : ''} — ${l.ordered} ${l.unit === 'kg' ? 'كغ' : 'م'}`; return <div className="min-w-[12rem] text-start"><select className="border rounded text-xs w-full" value={r.orderLineId ?? ''} onChange={(e) => void run(() => assignRollLine(h.id, r.rollId, e.target.value || null), 'تم ربط التوب بالسطر')}><option value="">— سطر الأوردر —</option>{lines.map((l) => <option key={l.id} value={l.id}>{full(l)}</option>)}</select>{sel && <div className="mt-0.5 text-[10px] leading-tight text-slate-600 whitespace-normal break-words" data-testid="line-full">{full(sel)} · المتبقي {sel.remaining}</div>}</div>; })()}</td></tr>); })}
                        <tr className="bg-slate-100 font-bold"><td colSpan={4} className="p-1">إجمالي اللون — {cg.row.colorName}{cg.row.colorCode ? ` (${cg.row.colorCode})` : ''} ({cg.totals.rolls} توب)</td><td className="font-mono text-left" dir="ltr">{n2(cg.totals.meters)}</td><td className="font-mono text-left" dir="ltr">{n2(cg.totals.kg)}</td><td colSpan={4} /></tr>
                      </React.Fragment>
                    ))}
                    <tr className="bg-violet-50 font-bold"><td colSpan={4} className="p-1">إجمالي الخامة — {mg.materialName}{mg.dsan ? ` (${mg.dsan})` : ''} ({mg.totals.rolls} توب)</td><td className="font-mono text-left" dir="ltr">{n2(mg.totals.meters)}</td><td className="font-mono text-left" dir="ltr">{n2(mg.totals.kg)}</td><td colSpan={4} /></tr>
                  </React.Fragment>
                ))}
                <tr className="bg-violet-100 font-bold"><td colSpan={4} className="p-1.5">الإجمالي العام — {viewGroups.grand.rolls} توب</td><td className="font-mono text-left" dir="ltr">{n2(viewGroups.grand.meters)}</td><td className="font-mono text-left" dir="ltr">{n2(viewGroups.grand.kg)}</td><td colSpan={4} /></tr>
              </tbody>
            </table>
            <p className="mt-1 text-xs font-bold text-slate-700" data-testid="reservation-roll-totals">{rollTotalsSummaryText(viewGroups.grand)}</p>
          </div>
          {lines.length > 0 && (
            <div className="overflow-auto">
              <div className="text-xs font-bold mb-1">أسطر الأوردر (مطلوب / محجوز / مباع / متبقٍ — التوب يُحتسب على سطر واحد)</div>
              <table className="w-full text-xs border"><thead className="bg-slate-100"><tr><th className="p-1">#</th><th>الخامة</th><th>اللون</th><th>الوحدة</th><th>المطلوب</th><th>المحجوز</th><th>أتواب</th><th>المباع</th><th>المتبقي</th></tr></thead>
                <tbody>{lines.map((l) => <tr key={l.id} className="border-t"><td className="p-1 text-center">{l.lineNo}</td><td>{l.materialName} {l.dsam}</td><td>{l.colorName} {l.colorCode}</td><td className="text-center">{l.unit === 'kg' ? 'كجم' : 'م'}</td><td className="font-mono text-left" dir="ltr">{n2(l.ordered)}</td><td className="font-mono text-left" dir="ltr">{n2(l.reserved)}</td><td className="text-center">{l.reservedRolls}</td><td className="font-mono text-left" dir="ltr">{n2(l.sold)}</td><td className={`font-mono text-left ${l.remaining > 0 ? 'text-amber-700' : 'text-emerald-700'}`} dir="ltr">{n2(l.remaining)}</td></tr>)}</tbody></table>
            </div>)}
          {h.notes && <p className="text-xs bg-slate-50 rounded p-2"><b>ملاحظات:</b> {h.notes}</p>}
          <div>
            <div className="text-xs font-bold mb-1">ملاحظات متبادلة (مخزن ↔ محاسبة)</div>
            <div className="space-y-1 max-h-40 overflow-auto">{d.notes.map((n) => <div key={n.id} className="text-xs bg-slate-50 rounded p-1.5"><b>{n.user_name ?? '—'}</b> <span className="text-slate-400">{dtShort(n.created_at)}</span><div>{n.body}</div></div>)}{!d.notes.length && <p className="text-xs text-slate-400">لا ملاحظات</p>}</div>
            {active && <div className="flex gap-1 mt-1"><input className={`${inputCls} flex-1`} placeholder="أضف ملاحظة…" value={note} onChange={(e) => setNote(e.target.value)} /><button disabled={busy || !note.trim()} className={`${btn} bg-white`} onClick={() => void run(async () => { await addReservationNote(h.id, note.trim()).catch(() => addReservationNote(h.id, note.trim(), true)); setNote(''); }, 'أُضيفت الملاحظة')}>إضافة</button></div>}
          </div>
          {d.events && (
            <details><summary className="text-xs font-bold cursor-pointer">سجل العمليات ({d.events.length})</summary>
              <ul className="text-xs mt-1 space-y-0.5 max-h-48 overflow-auto">{d.events.map((e) => <li key={e.id}><span className="text-slate-400">{dtShort(e.created_at)}</span> — <b>{e.user_name ?? 'النظام'}</b> — {EVENT_LABEL[e.event_type] ?? e.event_type} <span className="text-slate-400">{summ(e.details)}</span></li>)}</ul></details>
          )}
        </div>
      </div>
    </div>
  );
}
const EVENT_LABEL: Record<string, string> = {
  CREATED: 'إنشاء الحجز', UPDATED: 'تعديل البيانات', ROLLS_ADDED: 'إضافة أتواب', ROLLS_REMOVED: 'إزالة أتواب', ORDER_LINKED: 'ربط بأوردر', ORDER_RELINKED: 'تغيير الأوردر', ORDER_UNLINKED: 'فك ارتباط الأوردر',
  EXTENDED: 'تمديد', CANCELLED: 'إلغاء', DRAFT_DELETED: 'حذف مسودة', SENT_TO_ACCOUNTING: 'إرسال للمحاسبة', PROCESSING_STARTED: 'بدء المعالجة', RETURNED_TO_WAREHOUSE: 'إعادة للمخزن',
  INVOICE_APPROVED: 'اعتماد فاتورة البيع', INVOICE_DRAFT_DELETED: 'حذف مسودة الفاتورة', NOTE_ADDED: 'ملاحظة',
};
const summ = (d: Record<string, unknown>) => { const bits: string[] = []; if (d.reason) bits.push(String(d.reason)); if (d.invoiceNo) bits.push(`فاتورة ${d.invoiceNo}`); if (Array.isArray(d.rollIds)) bits.push(`${d.rollIds.length} توب`); if (d.after && d.before !== undefined && typeof d.after !== 'object') bits.push(`${d.before ?? '—'} ← ${d.after}`); return bits.join(' · '); };

// ───────────────────────── الصفحة ─────────────────────────
export const StockReservations = () => {
  const { showToast } = useToast();
  const { user } = usePermissions();
  const [params, setParams] = useSearchParams();
  const branch = (user as { companyName?: string } | null)?.companyName;
  const [savedSort, setSavedSort] = useDateSort('stock-reservations');
  // فلاتر من الرابط (اختصارات الوصول السريع): ?status=A,B&overdue=1&pending=1 — تتقدّم على الفلاتر المحفوظة بالجلسة.
  const [filters, setFilters] = useState<ReservationFilters>(() => {
    const fromUrl: ReservationFilters = {};
    const st = params.get('status'); if (st) fromUrl.status = st.split(',').filter(Boolean);
    if (params.get('overdue') === '1') fromUrl.overdue = true;
    if (params.get('pending') === '1') fromUrl.pendingAccounting = true;
    const hasUrl = Object.keys(fromUrl).length > 0;
    try { return { ...(hasUrl ? {} : (JSON.parse(sessionStorage.getItem(FILTERS_KEY) ?? '{}') as ReservationFilters)), ...fromUrl, sort: savedSort }; } catch { return { ...fromUrl, sort: savedSort }; }
  });
  const [items, setItems] = useState<ReservationRow[]>([]);
  const [summary, setSummary] = useState<ReservationSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [previewId, setPreviewId] = useState<string | null>(params.get('open'));
  const [legacyView, setLegacyView] = useState<{ kind: 'DRAFT_SALE' | 'ORDER'; id: string } | null>(null);
  const [editor, setEditor] = useState<{
    detail: ReservationDetail | null;
    preset: { customerId?: string; orderId?: string; rollSearch?: string; itemId?: string; colorCode?: string } | null;
  } | null>(
    params.get('new')
      ? {
          detail: null,
          preset: {
            orderId: params.get('orderId') ?? undefined,
            customerId: params.get('customerId') ?? undefined,
            rollSearch: params.get('search') ?? undefined,
            itemId: params.get('itemId') ?? undefined,
            colorCode: params.get('color') ?? undefined,
          },
        }
      : null,
  );
  const [customers, setCustomers] = useState<ApiCustomer[]>([]);
  const [warehouses, setWarehouses] = useState<ApiWarehouse[]>([]);
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs);
  const [printBusy, setPrintBusy] = useState(false);
  const [searchText, setSearchText] = useState(filters.search ?? '');

  useEffect(() => { void listCustomers({ pageSize: 500 }).then((r) => setCustomers(r.data)).catch(() => undefined); void listWarehouses().then(setWarehouses).catch(() => undefined); }, []);
  useEffect(() => { try { sessionStorage.setItem(FILTERS_KEY, JSON.stringify(filters)); } catch { /* ignore */ } }, [filters]);
  useEffect(() => { try { localStorage.setItem(PRINT_KEY, JSON.stringify(prefs)); } catch { /* ignore */ } }, [prefs]);
  useEffect(() => { const t = setTimeout(() => setFilters((f) => (f.search === (searchText || undefined) ? f : { ...f, search: searchText || undefined })), 350); return () => clearTimeout(t); }, [searchText]);
  useEffect(() => { if (params.get('new') || params.get('open')) setParams({}, { replace: true }); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const load = useCallback(async () => {
    setLoading(true);
    try { const r = await listReservations(filters); setItems(r.items); setSummary(r.summary); setSelected((s) => new Set([...s].filter((id) => r.items.some((i) => i.id === id)))); }
    catch (e) { showToast({ type: 'error', message: errMsg(e) }); } finally { setLoading(false); }
  }, [filters, showToast]);
  useEffect(() => { void load(); }, [load]);
  useLiveRefresh(['reservations', 'sales', 'inventory', 'orders'], () => void load());

  const employees = useMemo(() => { const m = new Map<string, string>(); items.forEach((i) => i.userId && i.userName && m.set(i.userId, i.userName)); return [...m.entries()]; }, [items]);
  const setF = (patch: Partial<ReservationFilters>) => setFilters((f) => ({ ...f, ...patch }));
  const allSel = items.length > 0 && items.every((i) => selected.has(i.id));
  const target = (scope: 'ALL' | 'SELECTED') => (scope === 'SELECTED' ? items.filter((i) => selected.has(i.id)) : items);
  const noteOf = (scope: 'ALL' | 'SELECTED') => (scope === 'SELECTED' ? `الحجوزات المحددة (${selected.size})` : Object.keys(filters).some((k) => k !== 'sort' && (filters as Record<string, unknown>)[k]) ? 'نتائج الفلاتر الحالية' : 'كل الحجوزات');

  const guard = async (fn: () => Promise<void>) => { setPrintBusy(true); try { await fn(); } catch (e) { showToast({ type: 'error', message: errMsg(e) }); } finally { setPrintBusy(false); } };
  const listPrint = (scope: 'ALL' | 'SELECTED') => { const rows = target(scope); if (!rows.length) return showToast({ type: 'info', message: 'لا حجوزات' }); const sm = summary ?? ({} as ReservationSummary); openDocumentPrintWindow(renderReservationsListHtml(rows, { ...sm, customers: new Set(rows.map((r) => r.customerId)).size }, noteOf(scope), prefs.orientation, branch, prefs.listCols), 'قائمة حجوزات البضاعة'); };
  const listPdf = (scope: 'ALL' | 'SELECTED') => guard(async () => { const rows = target(scope); await exportPrintHtmlToPdf(renderReservationsListHtml(rows, { ...(summary as ReservationSummary), customers: new Set(rows.map((r) => r.customerId)).size }, noteOf(scope), prefs.orientation, branch, prefs.listCols), 'قائمة_حجوزات_البضاعة'); });
  const listExcel = (scope: 'ALL' | 'SELECTED') => { const rows = target(scope); if (!rows.length) return showToast({ type: 'info', message: 'لا حجوزات' }); exportReservationsListExcel(rows); };
  const docsPrint = (scope: 'ALL' | 'SELECTED' | 'ACTIVE', mode: 'DETAILED' | 'SUMMARY' | 'DISPATCH') => guard(async () => {
    const rows = (scope === 'ACTIVE' ? items.filter((i) => !['SOLD', 'CANCELLED'].includes(i.status)) : target(scope)).filter((i) => i.kind === 'RESERVATION');
    if (!rows.length) { showToast({ type: 'info', message: 'لا حجوزات (المستندات للحجوزات الجديدة فقط؛ القديمة تُطبع من فاتورتها)' }); return; }
    if (rows.length > 150 && !window.confirm(`سيتم تحميل ${rows.length} حجز للطباعة. متابعة؟`)) return;
    const details = await loadDetails(rows.map((r) => r.id));
    openDocumentPrintWindow(renderReservationDocsHtml(details, mode, prefs.orientation, branch), mode === 'DISPATCH' ? 'إرساليات الحجوزات' : 'مستندات الحجوزات');
  });

  const cards: Array<[string, string | number]> = summary ? [
    ['الحجوزات النشطة', summary.activeCount], ['العملاء', summary.customers], ['الأتواب المحجوزة', summary.rolls], ['الأمتار', n2(summary.meters)], ['الكيلو', n2(summary.kg)],
    ['مرتبطة بأوردر', summary.linkedToOrder], ['غير مرتبطة', summary.notLinked], ['بانتظار التسعير', summary.pendingPricing], ['قيد المعالجة', summary.inProcess], ['متأخرة', summary.overdue],
  ] : [];

  return (
    <div className="p-2 sm:p-4 space-y-3" dir="rtl">
      <div className="flex flex-wrap items-center gap-2">
        <h1 className="text-lg font-bold flex items-center gap-2"><Bookmark size={20} className="text-violet-700" /> إدارة حجوزات البضاعة</h1>
        <button className={`${btn} bg-violet-700 text-white border-violet-700`} onClick={() => setEditor({ detail: null, preset: null })}><Plus size={14} /> حجز جديد</button>
        <button className={`${btn} bg-white`} onClick={() => void load()} disabled={loading}><RefreshCw size={13} className={loading ? 'animate-spin' : ''} /> تحديث</button>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-5 xl:grid-cols-10 gap-2">
        {cards.map(([l, v]) => <div key={l} className="bg-white border rounded-xl px-2 py-1.5 text-center"><div className="text-[11px] text-slate-500">{l}</div><div className="font-bold text-sm font-mono">{v}</div></div>)}
      </div>

      <div className="bg-white border rounded-xl p-2 grid grid-cols-2 md:grid-cols-4 xl:grid-cols-8 gap-2 items-end">
        <label className="col-span-2 text-[11px]">بحث شامل<div className="relative"><Search size={14} className="absolute top-2.5 start-2 text-slate-400" /><input className={`${inputCls} w-full ps-7`} placeholder="رقم حجز/أوردر/عميل/باركود/لوط/دسان/لون/موظف/فاتورة" value={searchText} onChange={(e) => setSearchText(e.target.value)} /></div></label>
        <label className="text-[11px]">العميل<SmartPartySearch options={customers} selectedId={filters.customerId ?? ''} onSelect={(id: string) => { setF({ customerId: id || undefined }); }} placeholder={"الكل"} className="min-w-[180px]" /></label>
        <label className="text-[11px]">المستودع<select className={`${inputCls} w-full`} value={filters.warehouseId ?? ''} onChange={(e) => setF({ warehouseId: e.target.value || undefined })}><option value="">الكل</option>{warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
        <label className="text-[11px]">الموظف<select className={`${inputCls} w-full`} value={filters.userId ?? ''} onChange={(e) => setF({ userId: e.target.value || undefined })}><option value="">الكل</option>{employees.map(([id, n]) => <option key={id} value={id}>{n}</option>)}</select></label>
        <label className="text-[11px]">الحالة<select className={`${inputCls} w-full`} value={filters.status?.[0] ?? ''} onChange={(e) => setF({ status: e.target.value ? [e.target.value] : undefined })}><option value="">الكل</option>{STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}</select></label>
        <label className="text-[11px]">الأوردر<select className={`${inputCls} w-full`} value={filters.orderLinked === undefined ? '' : String(filters.orderLinked)} onChange={(e) => setF({ orderLinked: e.target.value === '' ? undefined : e.target.value === 'true' })}><option value="">الكل</option><option value="true">مرتبطة بأوردر</option><option value="false">غير مرتبطة</option></select></label>
        <label className="text-[11px]">من تاريخ<DateInput className={`${inputCls} w-full`} value={filters.dateFrom ?? ''} onChange={(e) => setF({ dateFrom: e.target.value || undefined })} /></label>
        <label className="text-[11px]">إلى تاريخ<DateInput className={`${inputCls} w-full`} value={filters.dateTo ?? ''} onChange={(e) => setF({ dateTo: e.target.value || undefined })} /></label>
        <label className="text-[11px]">عمر الحجز ≥ (يوم)<input type="number" min={0} className={`${inputCls} w-full`} value={filters.minAgeDays ?? ''} onChange={(e) => setF({ minAgeDays: e.target.value ? Number(e.target.value) : undefined })} /></label>
        <label className="text-[11px] flex items-center gap-1 pb-2"><input type="checkbox" checked={Boolean(filters.overdue)} onChange={(e) => setF({ overdue: e.target.checked || undefined })} /> المتأخرة</label>
        <label className="text-[11px] flex items-center gap-1 pb-2"><input type="checkbox" checked={Boolean(filters.pendingAccounting)} onChange={(e) => setF({ pendingAccounting: e.target.checked || undefined })} /> بانتظار المحاسبة</label>
        <DateSortToggle value={filters.sort === 'asc' ? 'asc' : 'desc'} onChange={(d) => { setSavedSort(d); setF({ sort: d }); }} />
        <button className={`${btn} bg-white`} onClick={() => { setSearchText(''); setFilters({ sort: savedSort }); }}>مسح الفلاتر</button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 bg-violet-50 border border-violet-200 rounded-xl p-2 text-xs">
        <span className="font-bold">{items.length} حجز{selected.size ? ` — محدد ${selected.size}` : ''}</span>
        <span className="flex-1" />
        <select className={inputCls} value={prefs.orientation} onChange={(e) => setPrefs((p) => ({ ...p, orientation: e.target.value as Orientation }))} aria-label="اتجاه الطباعة"><option value="portrait">طباعة عمودية</option><option value="landscape">طباعة أفقية</option></select>
        <details className="relative"><summary className={`${inputCls} cursor-pointer select-none`}>أعمدة القائمة ({prefs.listCols.length}/{ALL_LIST_COLS.length})</summary>
          <div className="absolute z-20 mt-1 bg-white border rounded-lg shadow p-2 grid grid-cols-2 gap-x-3 gap-y-1 w-64 end-0" data-testid="list-cols">
            {LIST_COLUMNS.map((c) => <label key={c.key} className="inline-flex items-center gap-1"><input type="checkbox" checked={prefs.listCols.includes(c.key)} onChange={(e) => setPrefs((p) => ({ ...p, listCols: e.target.checked ? ALL_LIST_COLS.filter((k) => k === c.key || p.listCols.includes(k)) : p.listCols.filter((k) => k !== c.key) }))} />{c.label}</label>)}
            <button type="button" className={`${btn} bg-white col-span-2`} onClick={() => setPrefs((p) => ({ ...p, listCols: ALL_LIST_COLS }))}>كل الأعمدة</button>
          </div></details>
        <select className={inputCls} value={prefs.docMode} onChange={(e) => setPrefs((p) => ({ ...p, docMode: e.target.value as Prefs['docMode'] }))} aria-label="نوع المستند"><option value="DETAILED">مستند تفصيلي</option><option value="SUMMARY">مستند إجمالي</option></select>
        {(['ALL', 'SELECTED'] as const).map((sc) => (
          <span key={sc} className="inline-flex gap-1 items-center border-s ps-1.5">
            <b>{sc === 'ALL' ? 'الكل' : 'المحدد'}:</b>
            <button disabled={printBusy || (sc === 'SELECTED' && !selected.size)} className={`${btn} bg-white`} onClick={() => listPrint(sc)}><Printer size={12} /> قائمة</button>
            <button disabled={printBusy || (sc === 'SELECTED' && !selected.size)} className={`${btn} bg-white`} onClick={() => void listPdf(sc)}><FileDown size={12} /> PDF</button>
            <button disabled={printBusy || (sc === 'SELECTED' && !selected.size)} className={`${btn} bg-white`} onClick={() => listExcel(sc)}><FileSpreadsheet size={12} /> Excel</button>
            <button disabled={printBusy || (sc === 'SELECTED' && !selected.size)} className={`${btn} bg-white`} onClick={() => void docsPrint(sc, prefs.docMode)}>مستندات</button>
            <button disabled={printBusy || (sc === 'SELECTED' && !selected.size)} className={`${btn} bg-white`} onClick={() => void docsPrint(sc, 'DISPATCH')}>إرساليات</button>
          </span>))}
        <button disabled={printBusy} className={`${btn} bg-white`} onClick={() => void docsPrint('ACTIVE', prefs.docMode)}>مستندات كل النشطة</button>
      </div>

      <div className="hidden md:block bg-white border rounded-xl overflow-auto">
        <table className="w-full text-xs">
          <thead className="bg-violet-700 text-white sticky top-0"><tr>
            <th className="p-1.5"><input type="checkbox" checked={allSel} onChange={(e) => setSelected(e.target.checked ? new Set(items.map((i) => i.id)) : new Set())} aria-label="تحديد الكل" /></th>
            {['رقم الحجز', 'العميل', 'الأوردر', 'التاريخ', 'الموظف', 'المستودع', 'خامات', 'أتواب', 'أمتار', 'كيلو', 'العمر', 'ينتهي', 'الحالة', 'فاتورة البيع', 'آخر تحديث', ''].map((h) => <th key={h} className="p-1.5 text-start whitespace-nowrap">{h}</th>)}
          </tr></thead>
          <tbody>
            {items.map((r) => (
              <tr key={`${r.kind}${r.id}`} className={`border-t hover:bg-violet-50 ${r.overdue ? 'bg-rose-50' : ''}`}>
                <td className="p-1.5"><input type="checkbox" checked={selected.has(r.id)} onChange={(e) => setSelected((s) => { const n = new Set(s); if (e.target.checked) n.add(r.id); else n.delete(r.id); return n; })} aria-label="تحديد" /></td>
                <td className="p-1.5 font-mono font-bold">{r.no}{r.kind !== 'RESERVATION' && <span className="text-[10px] text-slate-400 font-sans"> {r.kind === 'DRAFT_SALE' ? '(مسودة بيع)' : '(حجز أوردر)'}</span>}</td>
                <td className="p-1.5">{r.customerName}</td>
                <td className="p-1.5">{r.orderId ? <Link className="text-indigo-700 font-bold" to={`/orders?order=${r.orderId}`}>{r.orderNo}</Link> : '—'}</td>
                <td className="p-1.5 whitespace-nowrap">{dtShort(r.createdAt)}</td><td className="p-1.5">{r.userName ?? '—'}</td><td className="p-1.5">{r.warehouseNames ?? '—'}</td>
                <td className="p-1.5 text-center">{r.materials}</td><td className="p-1.5 text-center">{r.rolls}</td><td className="p-1.5 font-mono">{n2(r.meters)}</td><td className="p-1.5 font-mono">{n2(r.kg)}</td>
                <td className={`p-1.5 text-center ${r.ageDays > 14 ? 'text-rose-700 font-bold' : ''}`}>{r.ageDays}</td><td className="p-1.5 whitespace-nowrap">{r.expiresOn ?? '—'}</td>
                <td className="p-1.5"><StatusBadge s={r.status} overdue={r.overdue} /></td>
                <td className="p-1.5">{r.invoiceId ? <Link className="text-indigo-700 font-bold" to={`/invoices/sales/${r.invoiceId}/edit`}>{r.invoiceNo}</Link> : '—'}</td>
                <td className="p-1.5 whitespace-nowrap">{dtShort(r.updatedAt)}</td>
                <td className="p-1.5 whitespace-nowrap">
                  {r.kind === 'RESERVATION'
                    ? <button className={`${btn} bg-white`} onClick={() => setPreviewId(r.id)}><Eye size={12} /> معاينة</button>
                    : <><button className={`${btn} bg-white`} onClick={() => setLegacyView({ kind: r.kind as 'DRAFT_SALE' | 'ORDER', id: r.id })}><Eye size={12} /> معاينة</button>{r.kind === 'DRAFT_SALE' ? <Link className={`${btn} bg-white`} to={`/invoices/sales/${r.id}/edit`}>المسودة</Link> : <Link className={`${btn} bg-white`} to={`/orders?order=${r.id}`}>الأوردر</Link>}</>}
                </td>
              </tr>))}
            {!items.length && <tr><td colSpan={18} className="p-6 text-center text-slate-400">{loading ? 'جارٍ التحميل…' : 'لا حجوزات مطابقة'}</td></tr>}
          </tbody>
        </table>
      </div>
      <div className="md:hidden space-y-2">
        {items.map((r) => (
          <div key={`${r.kind}${r.id}`} className={`bg-white border rounded-xl p-2 text-xs ${r.overdue ? 'border-rose-300' : ''}`}>
            <div className="flex justify-between items-center"><b className="font-mono">{r.no}</b><StatusBadge s={r.status} overdue={r.overdue} /></div>
            <div className="mt-1">{r.customerName}{r.orderNo ? ` — أوردر ${r.orderNo}` : ''}</div>
            <div className="text-slate-500 mt-0.5">{r.rolls} توب · {n2(r.meters)} م{r.kg ? ` · ${n2(r.kg)} كجم` : ''} · عمر {r.ageDays} يوم</div>
            <div className="mt-1.5 flex gap-1.5"><button className={`${btn} bg-white`} onClick={() => (r.kind === 'RESERVATION' ? setPreviewId(r.id) : setLegacyView({ kind: r.kind as 'DRAFT_SALE' | 'ORDER', id: r.id }))}><Eye size={12} /> معاينة</button></div>
          </div>))}
        {!items.length && <p className="text-center text-slate-400 p-6">{loading ? 'جارٍ التحميل…' : 'لا حجوزات مطابقة'}</p>}
      </div>

      {previewId && !editor && (
        <Preview id={previewId} prefs={prefs} branch={branch} onClose={() => setPreviewId(null)} onChanged={() => void load()} onEdit={(d) => setEditor({ detail: d, preset: null })} />
      )}
      {legacyView && !editor && (
        <Preview id={legacyView.id} legacyKind={legacyView.kind} prefs={prefs} branch={branch} onClose={() => setLegacyView(null)} onChanged={() => void load()} onEdit={() => undefined} />
      )}
      {editor && (
        <Editor detail={editor.detail} preset={editor.preset} customers={customers} warehouses={warehouses} onClose={() => setEditor(null)}
          onSaved={(id) => { setEditor(null); setPreviewId(id); void load(); }} />
      )}
    </div>
  );
};

export default StockReservations;
