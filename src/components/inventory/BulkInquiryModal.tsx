import { useMemo, useRef, useState } from 'react';
import { Camera, ChevronDown, ChevronLeft, FileDown, Loader2, Printer, ScanBarcode, Search, Trash2, X } from 'lucide-react';
import { bulkLookupRolls, listFabricRolls, type FabricRollDto } from '../../lib/api/fabricRollsApi';
import { lookupCartelaScan } from '../../lib/api/cartelaColorApi';
import { parseBarcodeList, rollQty, rollUnitOf, ROLL_STATUS_REASON } from '../../lib/bulkBarcode';
import { ApiRequestError } from '../../lib/api/client';
import { BarcodeScannerModal, primeScannerAudio } from '../common/BarcodeScanner';
import { exportRowsToExcel } from '../../lib/excelExport';
import { exportPrintHtmlToPdf, openDocumentPrintWindow } from '../../lib/printing/documentPrint';
import { BRAND } from '../../branding';
import { todayYmd } from '../../lib/businessDate';

/**
 * استعلام جماعي عن الأتواب: قراءة فقط. لا حجز ولا بيع ولا نقل ولا أي حركة مخزون أو قيد محاسبي.
 * التجميع: الخامة ← الدسان (كود الخامة) ← اللون ← تفاصيل الأتواب.
 */
interface Props { open: boolean; onClose: () => void }

const nf = (v: number) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const statusLabel = (st: string) => (st === 'AVAILABLE' ? 'متاح' : ROLL_STATUS_REASON[st] ?? st);
const colourOf = (r: FabricRollDto) => (r.color_name_ar ?? r.color_name_tr ?? '').trim() || '—';

interface Agg { rolls: number; meters: number; kg: number }
const add = (a: Agg, r: FabricRollDto) => {
  a.rolls += 1;
  const q = rollQty(r);
  if (rollUnitOf(r) === 'kg') a.kg += q; else a.meters += q;
  return a;
};
const wkg = (r: FabricRollDto) => Number(r.actual_weight_kg ?? r.calculated_weight_kg ?? 0) || 0;

export function BulkInquiryModal({ open, onClose }: Props) {
  const [text, setText] = useState('');
  const [rolls, setRolls] = useState<FabricRollDto[]>([]);
  const [missing, setMissing] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [camOpen, setCamOpen] = useState(false);
  const [openKeys, setOpenKeys] = useState<Set<string>>(new Set());
  const queue = useRef<Promise<void>>(Promise.resolve());
  const rollsRef = useRef<FabricRollDto[]>([]);
  rollsRef.current = rolls;

  const tree = useMemo(() => {
    const mats = new Map<string, { name: string; dsans: Map<string, { code: string; cols: Map<string, { name: string; code: string; rolls: FabricRollDto[]; agg: Agg }>; agg: Agg }>; agg: Agg }>();
    for (const r of rolls) {
      const mName = (r.item_name ?? '').trim() || '—';
      const dCode = (r.internal_code ?? '').trim() || '—';
      const m = mats.get(mName) ?? { name: mName, dsans: new Map(), agg: { rolls: 0, meters: 0, kg: 0 } };
      const d = m.dsans.get(dCode) ?? { code: dCode, cols: new Map(), agg: { rolls: 0, meters: 0, kg: 0 } };
      const cKey = `${colourOf(r)}|${r.color_code ?? ''}`;
      const c = d.cols.get(cKey) ?? { name: colourOf(r), code: (r.color_code ?? '').trim(), rolls: [], agg: { rolls: 0, meters: 0, kg: 0 } };
      c.rolls.push(r); add(c.agg, r); add(d.agg, r); add(m.agg, r);
      d.cols.set(cKey, c); m.dsans.set(dCode, d); mats.set(mName, m);
    }
    return [...mats.values()].sort((a, b) => a.name.localeCompare(b.name, 'ar'));
  }, [rolls]);
  const grand = useMemo(() => rolls.reduce<Agg>((a, r) => add(a, r), { rolls: 0, meters: 0, kg: 0 }), [rolls]);

  if (!open) return null;

  /** باركود توب، أو ملصق كارتيلة/لون كارتيلة: يُضاف كل متاح من خامتها (ولونها إن كان الملصق للون). */
  const lookup = async (codes: string[]) => {
    const found = await bulkLookupRolls(codes);
    const have = new Set(rollsRef.current.map((r) => r.barcode));
    const added: FabricRollDto[] = [];
    for (const r of found) if (!have.has(r.barcode)) { have.add(r.barcode); added.push(r); }
    let dup = found.length - added.length;
    const foundSet = new Set(found.map((r) => r.barcode));
    const notFound: string[] = [];
    const cartelaNotes: string[] = [];
    let cartelaRejected = 0;
    for (const c of codes.filter((x) => !foundSet.has(x))) {
      let hit: Awaited<ReturnType<typeof lookupCartelaScan>> | null = null;
      try { hit = await lookupCartelaScan(c); } catch (error) {
        if (error instanceof Error && 'statusCode' in error && error.statusCode === 409) {
          cartelaRejected++;cartelaNotes.push(c+' · '+error.message);continue;
        }
        hit = null;
      }
      if (!hit) { notFound.push(c); continue; }
      if(hit.original_serial)cartelaNotes.push(hit.original_serial+' مستبدلة · المعتمدة '+hit.serial_no);
      if (hit.color_archived) {
        cartelaRejected++;
        cartelaNotes.push(`${c} · ${hit.color_archive_reason || 'باركود لون مؤرشف — غير قابل للاستخدام التشغيلي'} · الكارتيلة ${hit.serial_no}`);
        continue;
      }
      if(hit.lifecycle==='paused'||hit.lifecycle==='cancelled'){cartelaRejected++;cartelaNotes.push(hit.serial_no+' · '+(hit.lifecycle==='paused'?'موقوفة':'ملغاة')+' · '+hit.lifecycle_reason);continue;}
      const label = hit.match_type === 'color' && hit.color ? `كارتيلة ${hit.serial_no} · لون ${hit.color.color_code}` : `كارتيلة ${hit.serial_no}`;
      if (!hit.fabric_item_id) { cartelaRejected += 1; cartelaNotes.push(`${label}: غير مرتبطة بخامة مخزنية`); continue; }
      const colorId = hit.match_type === 'color' ? hit.color?.fabric_color_id ?? undefined : undefined;
      const res = await listFabricRolls({ itemId: hit.fabric_item_id, variantId: hit.fabric_variant_id || undefined, colorId, onlyAvailable: true, pageSize: 500 });
      const fresh = res.data.filter((r) => !have.has(r.barcode));
      dup += res.data.length - fresh.length;
      for (const r of fresh) { have.add(r.barcode); added.push(r); }
      if (!res.data.length) { cartelaRejected += 1; cartelaNotes.push(`${label}: لا مخزون متاح${colorId ? ' من هذا اللون' : ''}`); }
      else cartelaNotes.push(`${label}: ${fresh.length} توب`);
    }
    setRolls((prev) => [...prev, ...added]);
    setMissing((prev) => [...new Set([...prev, ...notFound])]);
    return { added: added.length, dup, notFound, cartelaNotes, cartelaRejected, addedMeters: added.reduce((a, r) => a + (rollUnitOf(r) === 'm' ? rollQty(r) : 0), 0) };
  };

  const onSearch = async () => {
    const list = parseBarcodeList(text);
    if (!list.unique.length) { setMessage('أدخل باركودات أولاً.'); return; }
    setBusy(true); setMessage('');
    try {
      const r = await lookup(list.unique);
      setText('');
      setMessage(`أُضيف ${r.added} توب${r.dup ? ` — ${r.dup} موجود مسبقاً` : ''}${r.notFound.length ? ` — ${r.notFound.length} غير موجود` : ''}${r.cartelaNotes.length ? ` — ${r.cartelaNotes.join('، ')}` : ''}.`);
    } catch (e) {
      setMessage(e instanceof ApiRequestError ? e.message : 'تعذّر الاستعلام.');
    } finally { setBusy(false); }
  };

  const onCamera = (code: string): Promise<{ ok: boolean; message?: string; meters?: number }> => {
    const job = queue.current.then(async (): Promise<{ ok: boolean; message?: string; meters?: number }> => {
      const c = code.trim();
      if (!c) return { ok: false, message: 'باركود فارغ' };
      if (rollsRef.current.some((r) => r.barcode === c)) { setMessage(`⚠ مكرر: ${c}`); return { ok: false, message: 'مكرر — موجود في النتائج' }; }
      try {
        const r = await lookup([c]);
        if (r.notFound.length) { setMessage(`⚠ غير موجود: ${c}`); return { ok: false, message: 'غير موجود في النظام' }; }
        if (r.cartelaRejected) { setMessage(`⚠ ${r.cartelaNotes.join('، ')}`); return { ok: false, message: r.cartelaNotes.join('، ') }; }
        if (r.added === 0) { setMessage(`⚠ مكرر: ${c}`); return { ok: false, message: 'مكرر — موجود في النتائج' }; }
        setMessage(`✔ ${r.cartelaNotes.length ? r.cartelaNotes.join('، ') : c}`);
        return { ok: true, meters: r.addedMeters };
      } catch { setMessage('تعذّر الاستعلام.'); return { ok: false, message: 'تعذّر الاستعلام' }; }
    });
    queue.current = job.then(() => undefined, () => undefined);
    return job;
  };

  const removeRoll = (barcode: string) => setRolls((p) => p.filter((r) => r.barcode !== barcode));
  const clearAll = () => { setRolls([]); setMissing([]); setMessage(''); setText(''); };
  const toggle = (k: string) => setOpenKeys((p) => { const n = new Set(p); if (n.has(k)) n.delete(k); else n.add(k); return n; });

  const summaryRows = (): Array<Array<string | number>> => {
    const out: Array<Array<string | number>> = [['الخامة', 'كود الخامة (الدسان)', 'اللون', 'كود اللون', 'عدد الأتواب', 'الأمتار', 'الوزن (كغ)']];
    for (const m of tree) for (const d of m.dsans.values()) for (const c of d.cols.values())
      out.push([m.name, d.code, c.name, c.code, c.agg.rolls, Math.round(c.agg.meters * 100) / 100, Math.round(c.agg.kg * 100) / 100]);
    out.push(['الإجمالي العام', '', '', '', grand.rolls, Math.round(grand.meters * 100) / 100, Math.round(grand.kg * 100) / 100]);
    return out;
  };
  const detailRows = (): Array<Array<string | number>> => {
    const out: Array<Array<string | number>> = [['الخامة', 'كود الخامة (الدسان)', 'اللون', 'كود اللون', 'الباركود', 'الأمتار', 'الوزن (كغ)', 'المستودع', 'الحالة']];
    for (const m of tree) for (const d of m.dsans.values()) for (const c of d.cols.values()) for (const r of c.rolls)
      out.push([m.name, d.code, c.name, c.code, r.barcode, Math.round(Number(r.length_m || 0) * 100) / 100, Math.round(wkg(r) * 100) / 100, r.warehouse_name ?? '', statusLabel(r.status)]);
    return out;
  };

  const buildHtml = (detailed: boolean) => {
    const rowsHtml = (rows: Array<Array<string | number>>) => rows.map((r, i) => `<tr>${r.map((c) => (i === 0 ? `<th>${esc(c)}</th>` : `<td>${esc(c)}</td>`)).join('')}</tr>`).join('');
    return `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><style>
@page{size:A4 landscape;margin:8mm}body{font-family:Tahoma,Arial,sans-serif;font-size:11px;color:#0f172a}
.brand img{height:38px}h1{font-size:16px;margin:6px 0}table{width:100%;border-collapse:collapse;margin-top:6px}
th,td{border:1px solid #cbd5e1;padding:3px 5px;text-align:right}th{background:#f1f5f9}.note{color:#64748b;margin-top:6px}
</style></head><body><div class="brand"><img src="${BRAND.logoInline}" alt=""/></div>
<h1>استعلام جماعي عن الأتواب — ${detailed ? 'تفصيلي' : 'ملخص'}</h1>
<table>${rowsHtml(detailed ? detailRows() : summaryRows())}</table>
${missing.length ? `<p class="note">باركودات غير موجودة: ${esc(missing.join('، '))}</p>` : ''}
<p class="note">استعلام فقط — لا يغيّر المخزون ولا القيود.</p></body></html>`;
  };

  const stamp = () => todayYmd();

  return (
    <div className="fixed inset-0 z-[1300] flex items-center justify-center bg-slate-950/55 p-3" dir="rtl" role="dialog" aria-modal="true" data-testid="bulk-inquiry">
      <div className="flex max-h-[94vh] w-full max-w-6xl flex-col rounded-2xl bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b px-4 py-3">
          <h3 className="flex items-center gap-2 text-lg font-black text-slate-900"><ScanBarcode className="h-5 w-5 text-emerald-600" />استعلام جماعي عن الأتواب</h3>
          <button type="button" onClick={onClose} className="rounded-lg border px-2 py-1 hover:bg-slate-50" aria-label="إغلاق"><X className="h-4 w-4" /></button>
        </div>
        <div className="space-y-3 overflow-y-auto p-4">
          <textarea
            dir="ltr" value={text} onChange={(e) => setText(e.target.value)}
            placeholder="الصق عدة باركودات أو ملصقات كارتيلات (سطر لكل واحد) أو فرّغ قارئ Zebra هنا، أو استعمل الكاميرا"
            className="h-24 w-full rounded-xl border border-slate-300 p-3 font-mono text-sm outline-none focus:border-emerald-400"
          />
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <button type="button" disabled={busy} onClick={() => void onSearch()} className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-4 py-1.5 font-bold text-white disabled:opacity-50">
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />}استعلام
            </button>
            <button type="button" onClick={() => { primeScannerAudio(); setCamOpen(true); }} data-testid="bulk-inquiry-camera" className="inline-flex items-center gap-1 rounded-lg border border-emerald-300 bg-emerald-50 px-3 py-1.5 font-bold text-emerald-800"><Camera className="h-4 w-4" />مسح بالكاميرا</button>
            <button type="button" onClick={clearAll} className="inline-flex items-center gap-1 rounded-lg border px-3 py-1.5 font-bold hover:bg-slate-50"><Trash2 className="h-4 w-4" />مسح الكل</button>
            {rolls.length > 0 && (<>
              <button type="button" onClick={() => exportRowsToExcel(summaryRows(), `استعلام-ملخص-${stamp()}`, 'ملخص')} className="inline-flex items-center gap-1 rounded-lg border px-3 py-1.5 font-bold hover:bg-slate-50"><FileDown className="h-4 w-4" />Excel ملخص</button>
              <button type="button" onClick={() => exportRowsToExcel(detailRows(), `استعلام-تفصيلي-${stamp()}`, 'تفصيلي')} className="inline-flex items-center gap-1 rounded-lg border px-3 py-1.5 font-bold hover:bg-slate-50"><FileDown className="h-4 w-4" />Excel تفصيلي</button>
              <button type="button" onClick={() => openDocumentPrintWindow(buildHtml(true), 'استعلام جماعي')} className="inline-flex items-center gap-1 rounded-lg border px-3 py-1.5 font-bold hover:bg-slate-50"><Printer className="h-4 w-4" />طباعة</button>
              <button type="button" onClick={() => void exportPrintHtmlToPdf(buildHtml(true), `bulk-inquiry-${stamp()}`, { orientation: 'landscape', containerWidth: '297mm', pageMarginMm: 8 })} className="inline-flex items-center gap-1 rounded-lg border px-3 py-1.5 font-bold hover:bg-slate-50"><FileDown className="h-4 w-4" />PDF</button>
            </>)}
          </div>
          {message && <p className="rounded-lg bg-slate-50 px-3 py-2 text-sm font-bold text-slate-700" data-testid="bulk-inquiry-msg">{message}</p>}
          {missing.length > 0 && <p className="rounded-lg bg-rose-50 px-3 py-2 text-sm font-bold text-rose-800">غير موجود ({missing.length}): <span dir="ltr" className="font-mono">{missing.join('  ')}</span></p>}

          {tree.map((m) => (
            <div key={m.name} className="rounded-xl border">
              <div className="flex items-center justify-between bg-slate-100 px-3 py-2 text-sm font-black">
                <span>{m.name}</span><span className="font-mono text-xs">{m.agg.rolls} توب · {nf(m.agg.meters)} م · {nf(m.agg.kg)} كغ</span>
              </div>
              {[...m.dsans.values()].map((d) => (
                <div key={d.code} className="border-t">
                  <div className="flex items-center justify-between bg-slate-50 px-4 py-1.5 text-sm font-bold">
                    <span>دسان <span className="font-mono">{d.code}</span></span><span className="font-mono text-xs">{d.agg.rolls} توب · {nf(d.agg.meters)} م · {nf(d.agg.kg)} كغ</span>
                  </div>
                  {[...d.cols.entries()].map(([ck, c]) => {
                    const k = `${m.name}|${d.code}|${ck}`;
                    const isOpen = openKeys.has(k);
                    return (
                      <div key={ck} className="border-t">
                        <button type="button" onClick={() => toggle(k)} className="flex w-full items-center justify-between px-6 py-1.5 text-sm hover:bg-slate-50">
                          <span className="flex items-center gap-1">{isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}{c.name}{c.code ? ` (${c.code})` : ''}</span>
                          <span className="font-mono text-xs">{c.agg.rolls} توب · {nf(c.agg.meters)} م · {nf(c.agg.kg)} كغ</span>
                        </button>
                        {isOpen && (
                          <table className="min-w-full text-xs">
                            <thead className="bg-slate-50 text-slate-600"><tr>{['الباركود', 'الأمتار', 'الوزن', 'المستودع', 'الحالة', ''].map((h) => <th key={h} className="px-2 py-1 text-right">{h}</th>)}</tr></thead>
                            <tbody>{c.rolls.map((r) => (
                              <tr key={r.barcode} className="border-t">
                                <td className="px-2 py-1 font-mono" dir="ltr">{r.barcode}</td>
                                <td className="px-2 py-1 font-mono">{nf(Number(r.length_m || 0))}</td>
                                <td className="px-2 py-1 font-mono">{nf(wkg(r))}</td>
                                <td className="px-2 py-1">{r.warehouse_name ?? ''}</td>
                                <td className="px-2 py-1"><span className={`rounded px-2 py-0.5 font-bold ${r.status === 'AVAILABLE' ? 'bg-emerald-100 text-emerald-800' : r.status === 'RESERVED' ? 'bg-amber-100 text-amber-800' : 'bg-slate-200 text-slate-700'}`}>{statusLabel(r.status)}</span></td>
                                <td className="px-2 py-1"><button type="button" onClick={() => removeRoll(r.barcode)} className="rounded border bg-white px-1.5 py-0.5 hover:bg-slate-100" aria-label="إزالة"><X className="h-3 w-3" /></button></td>
                              </tr>))}</tbody>
                          </table>
                        )}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
          ))}
          {rolls.length > 0 && (
            <div className="rounded-xl bg-slate-900 px-4 py-2 text-sm font-black text-white" data-testid="bulk-inquiry-total">
              الإجمالي العام: {grand.rolls} توب · {nf(grand.meters)} م · {nf(grand.kg)} كغ
            </div>
          )}
        </div>
        <div className="border-t bg-slate-50 px-4 py-2 text-xs text-slate-500">استعلام فقط: لا حجز ولا بيع ولا نقل ولا أي حركة مخزون أو قيد محاسبي.</div>
      </div>
      <BarcodeScannerModal open={camOpen} onClose={() => setCamOpen(false)} onDetect={onCamera} mode="batch" title="استعلام جماعي بالكاميرا" />
    </div>
  );
}
