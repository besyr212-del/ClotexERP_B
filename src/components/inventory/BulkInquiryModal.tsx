import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Camera, ChevronDown, ChevronLeft, FileDown, Loader2, Printer, ScanBarcode, Search, Trash2, X } from 'lucide-react';
import { bulkLookupRolls, listFabricRolls, type FabricRollDto } from '../../lib/api/fabricRollsApi';
import { lookupCartelaScan } from '../../lib/api/cartelaColorApi';
import { parseBarcodeList, rollQty, rollUnitOf } from '../../lib/bulkBarcode';
import { ApiRequestError } from '../../lib/api/client';
import { BarcodeScannerModal, primeScannerAudio } from '../common/BarcodeScanner';
import { exportRowsToExcel } from '../../lib/excelExport';
import { exportPrintHtmlToPdf, openDocumentPrintWindow } from '../../lib/printing/documentPrint';
import { BRAND } from '../../branding';
import { todayYmd } from '../../lib/businessDate';
import { RowActionsMenu } from '../common/RowActionsMenu';
import { ICON_BUTTON, PRIMARY, SECONDARY } from './screenUi';

/**
 * استعلام جماعي عن الأتواب: قراءة فقط. لا حجز ولا بيع ولا نقل ولا أي حركة مخزون أو قيد محاسبي.
 * التجميع: الخامة ← الدسان (كود الخامة) ← اللون ← تفاصيل الأتواب.
 */
interface Props { open: boolean; onClose: () => void }

const nf = (v: number) => v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const colourOf = (r: FabricRollDto) => (r.color_name_ar ?? r.color_name_tr ?? '').trim() || '—';
/** توب الكيلو يحفظ كيلوه في length_m، فلا يُعرض أمتاراً. */
const metresOf = (r: FabricRollDto) => (rollUnitOf(r) === 'm' ? rollQty(r) : 0);
const r2 = (v: number) => Math.round(v * 100) / 100;

interface Agg { rolls: number; meters: number; kg: number }
const add = (a: Agg, r: FabricRollDto) => {
  a.rolls += 1;
  const q = rollQty(r);
  if (rollUnitOf(r) === 'kg') a.kg += q; else a.meters += q;
  return a;
};
const wkg = (r: FabricRollDto) => Number(r.actual_weight_kg ?? r.calculated_weight_kg ?? 0) || 0;

export function BulkInquiryModal({ open, onClose }: Props) {
  const { t, i18n } = useTranslation('materialInquiry');
  const lang = i18n.language.startsWith('tr') ? 'tr' : 'ar';
  const statusLabel = (st: string) => t(`status.${st}`, { defaultValue: st });
  const aggText = (a: Agg) => [t('rolls', { count: a.rolls }), a.meters || !a.kg ? `${nf(a.meters)} ${t('unit.meter')}` : '', a.kg ? `${nf(a.kg)} ${t('unit.kg')}` : ''].filter(Boolean).join(' · ');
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
      if(hit.original_serial)cartelaNotes.push(t('bulkForm.replaced', { old: hit.original_serial, serial: hit.serial_no }));
      if (hit.color_archived) {
        cartelaRejected++;
        cartelaNotes.push(`${c} · ${hit.color_archive_reason || t('cartela.archivedColor')} · ${t('cartela.serial')} ${hit.serial_no}`);
        continue;
      }
      if(hit.lifecycle==='paused'||hit.lifecycle==='cancelled'){cartelaRejected++;cartelaNotes.push(hit.serial_no+' · '+t(hit.lifecycle==='paused'?'cartela.paused':'cartela.cancelled')+' · '+hit.lifecycle_reason);continue;}
      const label = `${t('cartela.serial')} ${hit.serial_no}${hit.match_type === 'color' && hit.color ? ` · ${t('scope.color')} ${hit.color.color_code}` : ''}`;
      if (!hit.fabric_item_id) { cartelaRejected += 1; cartelaNotes.push(`${label}: ${t('bulkForm.notLinked')}`); continue; }
      const colorId = hit.match_type === 'color' ? hit.color?.fabric_color_id ?? undefined : undefined;
      const res = await listFabricRolls({ itemId: hit.fabric_item_id, variantId: hit.fabric_variant_id || undefined, colorId, onlyAvailable: true, pageSize: 500 });
      const fresh = res.data.filter((r) => !have.has(r.barcode));
      dup += res.data.length - fresh.length;
      for (const r of fresh) { have.add(r.barcode); added.push(r); }
      if (!res.data.length) { cartelaRejected += 1; cartelaNotes.push(`${label}: ${t(colorId ? 'color.soldOutHint' : 'bulkForm.noStock')}`); }
      else cartelaNotes.push(`${label}: ${t('rolls', { count: fresh.length })}`);
    }
    setRolls((prev) => [...prev, ...added]);
    setMissing((prev) => [...new Set([...prev, ...notFound])]);
    return { added: added.length, dup, notFound, cartelaNotes, cartelaRejected, addedMeters: added.reduce((a, r) => a + (rollUnitOf(r) === 'm' ? rollQty(r) : 0), 0) };
  };

  const onSearch = async () => {
    const list = parseBarcodeList(text);
    if (!list.unique.length) { setMessage(t('bulkForm.enterFirst')); return; }
    setBusy(true); setMessage('');
    try {
      const r = await lookup(list.unique);
      setText('');
      setMessage([t('bulkForm.added', { count: r.added }), r.dup ? t('bulkForm.dupCount', { count: r.dup }) : '', r.notFound.length ? t('bulkForm.missingCount', { count: r.notFound.length }) : '', ...r.cartelaNotes].filter(Boolean).join(' · '));
    } catch (e) {
      setMessage(e instanceof ApiRequestError ? e.message : t('bulkForm.failed'));
    } finally { setBusy(false); }
  };

  const onCamera = (code: string): Promise<{ ok: boolean; message?: string; meters?: number }> => {
    const job = queue.current.then(async (): Promise<{ ok: boolean; message?: string; meters?: number }> => {
      const c = code.trim();
      if (!c) return { ok: false, message: t('bulkForm.emptyCode') };
      if (rollsRef.current.some((r) => r.barcode === c)) { setMessage(`${t('bulkForm.duplicate')}: ${c}`); return { ok: false, message: t('bulkForm.duplicate') }; }
      try {
        const r = await lookup([c]);
        if (r.notFound.length) { setMessage(`${t('bulkForm.missing')}: ${c}`); return { ok: false, message: t('bulkForm.missing') }; }
        if (r.cartelaRejected) { const note = r.cartelaNotes.join(' · '); setMessage(note); return { ok: false, message: note }; }
        if (r.added === 0) { setMessage(`${t('bulkForm.duplicate')}: ${c}`); return { ok: false, message: t('bulkForm.duplicate') }; }
        setMessage(r.cartelaNotes.length ? r.cartelaNotes.join(' · ') : c);
        return { ok: true, meters: r.addedMeters };
      } catch { setMessage(t('bulkForm.failed')); return { ok: false, message: t('bulkForm.failed') }; }
    });
    queue.current = job.then(() => undefined, () => undefined);
    return job;
  };

  const removeRoll = (barcode: string) => setRolls((p) => p.filter((r) => r.barcode !== barcode));
  const clearAll = () => { setRolls([]); setMissing([]); setMessage(''); setText(''); };
  const toggle = (k: string) => setOpenKeys((p) => { const n = new Set(p); if (n.has(k)) n.delete(k); else n.add(k); return n; });

  const headCols = [t('bulkForm.colItem'), t('bulkForm.colCode'), t('bulkForm.colColor'), t('bulkForm.colColorCode')];
  const summaryRows = (): Array<Array<string | number>> => {
    const out: Array<Array<string | number>> = [[...headCols, t('bulkForm.colRolls'), t('bulkForm.colMeters'), t('bulkForm.colKg')]];
    for (const m of tree) for (const d of m.dsans.values()) for (const c of d.cols.values())
      out.push([m.name, d.code, c.name, c.code, c.agg.rolls, r2(c.agg.meters), r2(c.agg.kg)]);
    out.push([t('bulkForm.grand'), '', '', '', grand.rolls, r2(grand.meters), r2(grand.kg)]);
    return out;
  };
  const detailRows = (): Array<Array<string | number>> => {
    const out: Array<Array<string | number>> = [[...headCols, t('bulkForm.colBarcode'), t('bulkForm.colMeters'), t('bulkForm.colWeight'), t('bulkForm.colWarehouse'), t('bulkForm.colStatus')]];
    for (const m of tree) for (const d of m.dsans.values()) for (const c of d.cols.values()) for (const r of c.rolls)
      out.push([m.name, d.code, c.name, c.code, r.barcode, r2(metresOf(r)) || '', r2(wkg(r)) || '', r.warehouse_name ?? '', statusLabel(r.status)]);
    return out;
  };

  const buildHtml = () => {
    const rowsHtml = (rows: Array<Array<string | number>>) => rows.map((r, i) => `<tr>${r.map((c) => (i === 0 ? `<th>${esc(c)}</th>` : `<td>${esc(c)}</td>`)).join('')}</tr>`).join('');
    return `<!doctype html><html dir="${lang === 'tr' ? 'ltr' : 'rtl'}" lang="${lang}"><head><meta charset="utf-8"><style>
@page{size:A4 landscape;margin:8mm}body{font-family:Tahoma,Arial,sans-serif;font-size:11px;color:#0f172a}
.brand img{height:38px}h1{font-size:16px;margin:6px 0}table{width:100%;border-collapse:collapse;margin-top:6px}
th,td{border:1px solid #cbd5e1;padding:3px 5px;text-align:start}th{background:#f1f5f9}.note{color:#64748b;margin-top:6px}
</style></head><body><div class="brand"><img src="${BRAND.logoInline}" alt=""/></div>
<h1>${esc(t('bulkForm.title'))}</h1>
<table>${rowsHtml(detailRows())}</table>
<p><b>${esc(t('bulkForm.grand'))}: ${esc(aggText(grand))}</b></p>
${missing.length ? `<p class="note">${esc(t('bulkForm.missing'))}: ${esc(missing.join(', '))}</p>` : ''}
</body></html>`;
  };

  const stamp = () => todayYmd();

  return (
    <div className="fixed inset-0 z-[1300] flex items-end justify-center bg-[#242333]/40 sm:items-center sm:p-4" role="dialog" aria-modal="true" aria-label={t('bulkForm.title')} data-testid="bulk-inquiry"
      onKeyDown={(e) => { if (e.key === 'Escape' && !camOpen && !e.defaultPrevented) { e.preventDefault(); e.stopPropagation(); onClose(); } }}>
      <div className="flex max-h-[94dvh] w-full max-w-3xl flex-col rounded-t-2xl bg-white sm:rounded-2xl">
        <div className="flex items-center justify-between gap-3 border-b border-[#E5E3EB] px-4 py-3">
          <h2 className="text-lg font-bold text-[#242333]">{t('bulkForm.title')}</h2>
          <button type="button" onClick={onClose} className={ICON_BUTTON} aria-label={t('bulkForm.close')}><X className="h-5 w-5" /></button>
        </div>
        <div className="space-y-3 overflow-y-auto p-4">
          <textarea
            autoFocus dir="ltr" value={text} onChange={(e) => setText(e.target.value)} aria-label={t('bulkForm.placeholder')} placeholder={t('bulkForm.placeholder')}
            className="h-20 w-full rounded-lg border border-[#E5E3EB] p-3 font-mono text-sm outline-none focus:border-[#54349A] focus:ring-2 focus:ring-[#54349A]/15"
          />
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" disabled={busy} onClick={() => void onSearch()} data-testid="bulk-inquiry-search" className={PRIMARY}>
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Search className="h-4 w-4" />} {t('button.open')}
            </button>
            <button type="button" onClick={() => { primeScannerAudio(); setCamOpen(true); }} data-testid="bulk-inquiry-camera" className={SECONDARY}><Camera className="h-4 w-4" /> {t('bulkForm.camera')}</button>
            {rolls.length > 0 && (
              <RowActionsMenu ariaLabel={t('bulkForm.actions')} items={[
                { key: 'print', label: t('bulkForm.print'), icon: Printer, onClick: () => openDocumentPrintWindow(buildHtml(), t('bulkForm.title')) },
                { key: 'pdf', label: 'PDF', icon: FileDown, onClick: () => void exportPrintHtmlToPdf(buildHtml(), `bulk-inquiry-${stamp()}`, { orientation: 'landscape', containerWidth: '297mm', pageMarginMm: 8 }) },
                { key: 'xlsx', label: t('bulkForm.excelSummary'), icon: FileDown, onClick: () => exportRowsToExcel(summaryRows(), `bulk-inquiry-summary-${stamp()}`, t('bulkForm.summary')) },
                { key: 'xlsx-detail', label: t('bulkForm.excelDetail'), icon: FileDown, onClick: () => exportRowsToExcel(detailRows(), `bulk-inquiry-${stamp()}`, t('bulkForm.detail')) },
                { key: 'clear', label: t('bulkForm.clear'), icon: Trash2, onClick: clearAll },
              ]} />
            )}
          </div>
          {message && <p role="status" className="text-sm font-bold text-[#242333]" data-testid="bulk-inquiry-msg">{message}</p>}
          {missing.length > 0 && <p className="text-sm font-bold text-rose-700">{t('bulkForm.missing')} ({missing.length}): <bdi dir="ltr" className="font-mono">{missing.join('  ')}</bdi></p>}

          {tree.flatMap((m) => [...m.dsans.values()].map((d) => (
            <section key={`${m.name}|${d.code}`} className="rounded-xl border border-[#E5E3EB]">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 px-3.5 py-2.5">
                <h3 className="font-bold text-[#242333]"><bdi>{m.name} {d.code}</bdi></h3>
                <span className="text-sm font-bold tabular-nums text-[#54349A]">{aggText(d.agg)}</span>
              </div>
              {[...d.cols.entries()].map(([ck, c]) => {
                const k = `${m.name}|${d.code}|${ck}`;
                const isOpen = openKeys.has(k);
                return (
                  <div key={ck} className="border-t border-[#E5E3EB]">
                    <button type="button" aria-expanded={isOpen} onClick={() => toggle(k)} data-testid="bulk-inquiry-color" className="flex min-h-11 w-full flex-wrap items-center justify-between gap-x-3 px-3.5 py-2 text-sm hover:bg-[#F8F8FA]">
                      <span className="flex items-center gap-1.5 text-[#242333]">{isOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4 ltr:rotate-180" />}<bdi>{c.name}</bdi> <bdi dir="ltr" className="text-[#68657A]">{c.code}</bdi></span>
                      <span className="font-bold tabular-nums">{aggText(c.agg)}</span>
                    </button>
                    {isOpen && (
                      <ul className="border-t border-[#E5E3EB] bg-[#F8F8FA] px-3.5">
                        {c.rolls.map((r) => (
                          <li key={r.barcode} className="flex items-center gap-3 border-b border-[#E5E3EB] py-1.5 text-sm last:border-0">
                            <div className="min-w-0 flex-1">
                              <bdi dir="ltr" className="font-bold">{r.barcode}</bdi>
                              <p className="text-xs text-[#68657A]"><bdi>{r.warehouse_name ?? ''}</bdi> · {statusLabel(r.status)}</p>
                            </div>
                            <span className="font-bold tabular-nums">{nf(rollQty(r))} {t(rollUnitOf(r) === 'kg' ? 'unit.kg' : 'unit.meter')}</span>
                            <button type="button" onClick={() => removeRoll(r.barcode)} className={ICON_BUTTON} aria-label={`${t('bulkForm.remove')} ${r.barcode}`}><X className="h-4 w-4" /></button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}
            </section>
          )))}
        </div>
        {rolls.length > 0 && (
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 border-t border-[#E5E3EB] px-4 py-3 font-bold text-[#242333]" data-testid="bulk-inquiry-total">
            <span>{t('bulkForm.grand')}</span><span className="text-lg tabular-nums text-[#54349A]">{aggText(grand)}</span>
          </div>
        )}
      </div>
      <BarcodeScannerModal open={camOpen} onClose={() => setCamOpen(false)} onDetect={onCamera} mode="batch" title={t('bulkForm.title')} />
    </div>
  );
}
