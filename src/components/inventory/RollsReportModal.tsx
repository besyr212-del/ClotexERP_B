import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Download, FileSpreadsheet, Loader2, Maximize2, Minimize2, Printer, X, ZoomIn, ZoomOut } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { BRAND } from '../../branding';
import { downloadPrintPdf } from '../../lib/api/documentPdfApi';
import type { FabricRollDto, FabricRollListFilters } from '../../lib/api/fabricRollsApi';
import { loadAllRolls } from '../../lib/inventory/loadAllRolls';
import { latestOnly, rollsOfMaterial, visibleRolls, type RollStatusFilter } from '../../lib/inventory/rollSearchView';
import { buildRollsReportModel, netAvailable, ROLLS_REPORT_KINDS, type UnitTotals } from '../../lib/inventory/rollsReportModel';
import { openDocumentPrintWindow } from '../../lib/printing/documentPrint';
import { loadRollsReportSettings, saveRollsReportSettings, type RollsReportSettings } from '../../lib/printing/inventoryRollsReportSettings';
import { buildRollsReportFileName, formatReportDateTime, renderInventoryRollsReportHtml, rollsReportTitle } from '../../lib/printing/renderInventoryRollsReport';
import { entryFieldClass, entryLabelClass } from '../invoices/SalesEntryLayout';
import { Qty } from './Qty';
import { ICON_BUTTON, messageOf, PRIMARY, SECONDARY } from './screenUi';

export type RollsReportScope = 'available' | 'physical' | 'selected';

/** فلاتر القائمة لحظة فتح النافذة. تغييرها هنا لا يغيّر القائمة. */
export interface RollsReportListFilters {
  warehouseId: string;
  search: string;
  material: { code: string; name: string } | null;
  color: { id: string; name: string } | null;
  lot: string;
  stage: '' | 'RAW' | 'FINISHED';
  season: '' | 'SUMMER' | 'WINTER' | 'UNCLASSIFIED';
  pattern: { id: string; name: string } | null;
  status: { value: RollStatusFilter; name: string } | null;
  missingCost: boolean;
}

type FilterKey = Exclude<keyof RollsReportListFilters, 'warehouseId'>;
const ZOOM_STEPS = [0.25, 0.33, 0.5, 0.67, 0.8, 1, 1.25, 1.5, 2];
const MM = 96 / 25.4;

/**
 * «كشف الجرد»: المستودع والنطاق ونوع الكشف ثم المعاينة والملفات في نافذة واحدة.
 * الملخص والمعاينة والطباعة وPDF وExcel كلها من نموذج واحد (rollsReportModel)، فتتطابق أرقامها.
 */
export function RollsReportModal({ initial, initialScope, selected, warehouses, onClose }: {
  initial: RollsReportListFilters;
  initialScope: RollsReportScope;
  selected: FabricRollDto[];
  warehouses: Array<{ id: string; name: string }>;
  onClose: () => void;
}) {
  const { t, i18n } = useTranslation('rollsReport');
  const [settings, setSettings] = useState<RollsReportSettings>(loadRollsReportSettings);
  const [filters, setFilters] = useState(initial);
  const [scope, setScope] = useState<RollsReportScope>(initialScope);
  // التحديد يُثبَّت عند الفتح: تحديث القائمة خلف النافذة لا يغيّر الكشف
  const [picked] = useState(selected);
  const [loaded, setLoaded] = useState<{ rows: FabricRollDto[]; at: Date } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const [full, setFull] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [startRequest] = useState(latestOnly);
  const frame = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    document.body.dataset.rollsReportOpen = '1';
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => { delete document.body.dataset.rollsReportOpen; window.removeEventListener('keydown', onKey); };
  }, [onClose]);

  const load = useCallback(async () => {
    const isLatest = startRequest();
    setLoaded(null); setError(''); setMsg('');
    if (scope === 'selected') { setLoaded({ rows: picked, at: new Date() }); return; }
    const query: FabricRollListFilters = {
      warehouseId: filters.warehouseId || undefined,
      search: filters.search || undefined,
      colorId: filters.color?.id,
      lotNo: filters.lot || undefined,
      stage: filters.stage || undefined,
      season: filters.season || undefined,
      patternId: filters.pattern?.id,
      missingCost: filters.missingCost || undefined,
      ...(scope === 'available' ? { onlyAvailable: true } : { inStock: true }),
    };
    try {
      const all = await loadAllRolls(query, isLatest);
      if (!all) return;
      const shown = visibleRolls(all, scope === 'available', filters.status?.value ?? '');
      setLoaded({ rows: filters.material ? rollsOfMaterial(shown, filters.material.code, filters.material.name) : shown, at: new Date() });
    } catch (e) {
      if (isLatest()) setError(messageOf(e, t('loadFailed')));
    }
  }, [scope, filters, picked, startRequest, t]);
  useEffect(() => { void load(); }, [load]);

  const model = useMemo(() => (loaded ? buildRollsReportModel(loaded.rows) : null), [loaded]);
  const chips = useMemo(() => {
    if (scope === 'selected') return [];
    const all: Array<[FilterKey, string, string]> = [
      ['search', t('f.search'), filters.search],
      ['material', t('f.material'), filters.material ? [filters.material.name, filters.material.code].filter(Boolean).join(' · ') : ''],
      ['color', t('f.color'), filters.color?.name ?? ''],
      ['lot', t('f.lot'), filters.lot],
      ['stage', t('f.stage'), filters.stage && t(`stage.${filters.stage}`)],
      ['season', t('f.season'), filters.season && t(`season.${filters.season}`)],
      ['pattern', t('f.pattern'), filters.pattern?.name ?? ''],
      // «المتاح للبيع» يحدد الحالة بنفسه
      ['status', t('f.status'), scope === 'physical' ? filters.status?.name ?? '' : ''],
      ['missingCost', t('f.missingCost'), filters.missingCost ? '✓' : ''],
    ];
    return all.filter(([, , value]) => value);
  }, [scope, filters, t]);
  const chip = (key: FilterKey) => chips.find(([k]) => k === key)?.[2] ?? '';
  const scopeName = scope === 'selected' ? t('scopeDoc.selected') : t(`scope.${scope}`);
  const warehouseName = scope === 'selected' ? '—' : filters.warehouseId ? warehouses.find((w) => w.id === filters.warehouseId)?.name ?? '—' : t('allWarehouses');

  const render = (browserPrint: boolean) => (model && loaded ? renderInventoryRollsReportHtml({
    rolls: loaded.rows, model, kind: settings.kind, orientation: settings.orientation, availableOnly: scope === 'available', browserPrint,
    filters: {
      printedAt: loaded.at, warehouses: warehouseName, season: chip('season'), patterns: chip('pattern'), scope: scopeName,
      lot: chip('lot'), search: chip('search'), color: chip('color'), materialCode: chip('material'),
      extra: chips.filter(([k]) => k === 'stage' || k === 'status' || k === 'missingCost').map(([, name, value]) => [name, value]),
    },
    brand: { name: BRAND.name, logoSrc: BRAND.logoInline, tagline: BRAND.taglineDocs },
  }) : '');
  // نفس نص PDF حرفيا؛ الطباعة من المتصفح تزيد ترقيم الصفحات فقط
  const html = useMemo(() => render(false), [model, settings, i18n.language]); // eslint-disable-line react-hooks/exhaustive-deps
  const preview = useDeferredValue(html);

  const update = (patch: Partial<RollsReportSettings>) => { const next = { ...settings, ...patch }; setSettings(next); saveRollsReportSettings(next); };
  const applyZoom = useCallback(() => {
    const root = frame.current?.contentDocument?.documentElement;
    if (root) root.style.setProperty('zoom', String(zoom));
  }, [zoom]);
  useEffect(applyZoom, [applyZoom, preview]);
  const step = (dir: 1 | -1) => setZoom((cur) => (dir > 0 ? ZOOM_STEPS.find((z) => z > cur + 0.001) : [...ZOOM_STEPS].reverse().find((z) => z < cur - 0.001)) ?? cur);
  const fit = () => setZoom(Math.min(1, (frame.current?.clientWidth ?? 0) / ((settings.orientation === 'landscape' ? 297 : 210) * MM)) || 1);

  const ready = Boolean(model && model.rollsCount > 0 && !busy);
  const fileName = loaded ? buildRollsReportFileName(settings.kind, loaded.at) : '';
  const print = () => setMsg(openDocumentPrintWindow(render(true), rollsReportTitle(settings.kind)) ? '' : t('popupBlocked'));
  const pdf = async () => {
    setBusy(true); setMsg(t('pdfBusy'));
    try { await downloadPrintPdf(html, fileName); setMsg(t('pdfReady')); } catch (e) { setMsg(messageOf(e, t('pdfFailed'))); } finally { setBusy(false); }
  };
  const excel = async () => {
    if (!model || !loaded) return;
    setBusy(true);
    try {
      const { downloadRollsReportExcel } = await import('../../lib/inventory/rollsReportExcel');
      downloadRollsReportExcel(fileName, model, settings.kind, rollsReportTitle(settings.kind), [
        [t('printedAt'), formatReportDateTime(loaded.at)], [t('warehouse'), warehouseName], [t('scope'), scopeName], [t('kind'), t(`kind.${settings.kind}`)],
        ...chips.map(([, name, value]): [string, string] => [name, value]),
      ], i18n.dir() === 'rtl');
      setMsg(t('excelReady'));
    } catch (e) { setMsg(messageOf(e, t('excelFailed'))); } finally { setBusy(false); }
  };

  const amount = (pick: (u: UnitTotals) => number) => {
    if (!model) return null;
    const m = pick(model.grand.m), kg = pick(model.grand.kg);
    if (!m && !kg) return 0;
    return <>{m > 0 && <Qty value={m} unit="m" />}{m > 0 && kg > 0 && ' + '}{kg > 0 && <Qty value={kg} unit="kg" />}</>;
  };
  const seg = (active: boolean) => `min-h-11 flex-1 whitespace-nowrap px-2.5 text-xs font-bold sm:flex-none sm:px-3.5 sm:text-sm ${active ? 'bg-[#54349A] text-white' : 'bg-white text-[#242333] hover:bg-[#F8F8FA]'}`;
  const scopes: RollsReportScope[] = picked.length ? ['available', 'physical', 'selected'] : ['available', 'physical'];

  return createPortal(
    <div className="fixed inset-0 z-[1190] flex items-center justify-center bg-black/40 sm:p-3" role="dialog" aria-modal="true" aria-label={t('title')} dir={i18n.dir()} onClick={onClose} data-testid="rolls-report-modal">
      <div className={`flex h-full w-full flex-col overflow-hidden bg-white ${full ? '' : 'sm:max-h-[96dvh] sm:max-w-6xl sm:rounded-2xl sm:shadow-2xl'}`} onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-1 border-b border-[#E5E3EB] ps-4 pe-1.5">
          <h3 className="min-w-0 flex-1 text-[17px] font-bold text-[#242333]">{t('title')}</h3>
          <button type="button" onClick={() => setFull((v) => !v)} aria-label={t(full ? 'fullOff' : 'fullOn')} title={t(full ? 'fullOff' : 'fullOn')} data-testid="rolls-report-full" className={ICON_BUTTON}>{full ? <Minimize2 className="h-5 w-5" /> : <Maximize2 className="h-5 w-5" />}</button>
          <button type="button" onClick={onClose} aria-label={t('close')} className={ICON_BUTTON}><X className="h-5 w-5" /></button>
        </div>

        <div className={full ? 'hidden' : 'grid gap-2.5 border-b border-[#E5E3EB] px-4 py-2.5 sm:flex sm:flex-wrap sm:items-end'}>
          <div className="grid grid-cols-2 gap-2.5 sm:contents">
            <label className="block min-w-0 sm:w-48"><span className={entryLabelClass}>{t('warehouse')}</span>
              <select data-testid="rolls-report-warehouse" disabled={scope === 'selected'} value={scope === 'selected' ? '' : filters.warehouseId} onChange={(e) => setFilters({ ...filters, warehouseId: e.target.value })} className={`${entryFieldClass()} disabled:opacity-50`}>
                <option value="">{scope === 'selected' ? '—' : t('allWarehouses')}</option>
                {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
              </select>
            </label>
            <label className="block min-w-0 sm:w-52 sm:order-3"><span className={entryLabelClass}>{t('kind')}</span>
              <select data-testid="rolls-report-kind" value={settings.kind} onChange={(e) => update({ kind: e.target.value as RollsReportSettings['kind'] })} className={entryFieldClass()}>
                {ROLLS_REPORT_KINDS.map((k) => <option key={k} value={k}>{t(`kind.${k}`)}</option>)}
              </select>
            </label>
          </div>
          <div className="min-w-0 sm:order-2"><span className={entryLabelClass}>{t('scope')}</span>
            <div className="flex divide-x divide-[#E5E3EB] overflow-hidden rounded-[9px] border border-[#E5E3EB] rtl:divide-x-reverse" role="group" aria-label={t('scope')}>
              {scopes.map((s) => <button key={s} type="button" aria-pressed={scope === s} title={t(`scopeHint.${s}`)} data-testid={`rolls-report-scope-${s}`} onClick={() => setScope(s)} className={seg(scope === s)}>{t(`scope.${s}`, { n: picked.length })}</button>)}
            </div>
          </div>
          {chips.length > 0 && (
            <div className="flex w-full flex-wrap items-center gap-1.5 text-xs font-bold text-[#8A5A00] sm:order-4" data-testid="rolls-report-chips">
              <span>{t('filters')}:</span>
              {chips.map(([key, name, value]) => (
                <span key={key} className="inline-flex min-h-8 max-w-full items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 ps-2.5">
                  <span className="min-w-0 truncate"><bdi>{name}</bdi>{value !== '✓' && <>: <bdi>{value}</bdi></>}</span>
                  <button type="button" aria-label={t('removeFilter', { name })} onClick={() => setFilters({ ...filters, [key]: key === 'missingCost' ? false : ['material', 'color', 'pattern', 'status'].includes(key) ? null : '' })} className="flex h-8 w-8 items-center justify-center hover:text-rose-700"><X className="h-3.5 w-3.5" /></button>
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-0.5 border-b border-[#E5E3EB] bg-[#F8F8FA] px-4 py-2 text-sm font-semibold text-[#68657A] [&_b]:text-[#242333]" data-testid="rolls-report-summary">
          {!model && !error && <span className="inline-flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin text-[#54349A]" />{t('loading')}</span>}
          {error && <span role="alert" className="flex flex-wrap items-center gap-2 text-rose-700">{error}<button type="button" onClick={() => void load()} className="min-h-8 font-bold underline">{t('retry')}</button></span>}
          {model && <>
            <span>{t('rolls')} <b className="tabular-nums">{model.rollsCount.toLocaleString('en-US')}</b></span>
            <b>{amount((u) => u.qty)}</b>
            <span>{t('reserved')} <b>{amount((u) => u.reserved)}</b></span>
            <span>{t('available')} <b>{amount(netAvailable)}</b></span>
          </>}
          {model && model.listMismatch.length > 0 && (
            <span role="status" className="w-full text-xs font-bold text-[#8A5A00]" data-testid="rolls-report-mismatch">
              {t('mismatch', { n: model.listMismatch.length, codes: model.listMismatch.slice(0, 5).map((p) => p.barcode).join('، ') + (model.listMismatch.length > 5 ? '…' : '') })}
            </span>
          )}
        </div>

        <div className="relative min-h-0 flex-1 bg-slate-200">
          {model && <iframe ref={frame} title={t('preview')} srcDoc={preview} sandbox="allow-same-origin" onLoad={applyZoom} data-testid="rolls-report-preview" className="block h-full w-full border-0 bg-white" />}
          {model && (
            <div className="absolute bottom-3 end-3 flex items-center overflow-hidden rounded-xl border border-[#E5E3EB] bg-white shadow-lg" dir="ltr">
              <button type="button" onClick={() => step(-1)} aria-label={t('zoomOut')} className={ICON_BUTTON}><ZoomOut className="h-5 w-5" /></button>
              <button type="button" onClick={fit} aria-label={t('zoomFit')} title={t('zoomFit')} data-testid="rolls-report-zoom" className="h-11 min-w-12 text-xs font-bold tabular-nums text-[#242333]">{Math.round(zoom * 100)}%</button>
              <button type="button" onClick={() => step(1)} aria-label={t('zoomIn')} className={ICON_BUTTON}><ZoomIn className="h-5 w-5" /></button>
            </div>
          )}
        </div>

        {msg && <p role="status" className="border-t border-amber-200 bg-amber-50 px-4 py-2 text-sm font-bold text-amber-900">{msg}</p>}
        <div className="flex items-center gap-2 border-t border-[#E5E3EB] px-3 py-2.5 sm:px-4">
          <button type="button" disabled={!ready} onClick={() => void excel()} data-testid="rolls-report-excel" className={`${PRIMARY} flex-1 sm:flex-none`}><FileSpreadsheet className="h-4 w-4" />Excel</button>
          <button type="button" disabled={!ready} onClick={() => void pdf()} data-testid="rolls-report-pdf" className={`${PRIMARY} flex-1 sm:flex-none`}>{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}PDF</button>
          <button type="button" disabled={!ready} onClick={print} data-testid="rolls-report-print" className={`${SECONDARY} flex-1 sm:flex-none`}><Printer className="h-4 w-4" />{t('print')}</button>
          <button type="button" onClick={() => update({ orientation: settings.orientation === 'landscape' ? 'portrait' : 'landscape' })} aria-label={`${t('paper')}: ${t(`paper.${settings.orientation}`)}`} data-testid="rolls-report-orientation" className={`${SECONDARY} ms-auto !px-2.5`}>
            <span className={`rounded-[2px] border-2 border-current ${settings.orientation === 'landscape' ? 'h-3 w-4' : 'h-4 w-3'}`} />{t(`paper.${settings.orientation}`)}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
