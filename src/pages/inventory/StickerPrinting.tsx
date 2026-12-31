/**
 * StickerPrinting â€” Label printing page (Phase 5 + Phase 7 Electron silent print)
 *
 * Modes:
 *  A. Roll selection â€” search/filter/select rolls then preview+print
 *  B. Import batch   â€” print all rolls from a confirmed import batch
 *  C. Single roll    â€” auto-load from ?rollId=<uuid> query param
 *
 * Phase 7 additions:
 *  - Silent label printing (Electron) â€” no Windows print dialog
 *  - PDF export via Electron native save dialog
 *  - Print job status auto-updated from Electron result (PRINTED/FAILED)
 *  - Inline toast result â€” no confirmation dialog for silent prints
 */

import { fmtDate } from '../../lib/dateFormat';
import React, { useState, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import i18n from '../../i18n/config';
import {
   Printer, Search, Package, CheckSquare, Square, RefreshCw,
   ArrowRight, ArrowUp, ArrowDown, FileSpreadsheet, Eye, Tags, ScanLine, CheckCircle2, XCircle, AlertTriangle, X,
   VolumeX, FileDown, Settings,
} from 'lucide-react';
import { useNavigate, useSearchParams, Link } from 'react-router-dom';
import {
  previewRollLabels, previewBatchLabels,
  createPrintJob, updatePrintJobStatus,
  type RollLabelPreviewDto, type LabelTemplateDto,
} from '../../lib/api/labelsApi';
import {
   bulkLookupRolls,
   listFabricRolls,
   listRollLots,
   type RollLotOption,
   type FabricRollDto,
   type FabricRollListFilters,
 } from '../../lib/api/fabricRollsApi';
 import { listWarehouses, type ApiWarehouse } from '../../lib/api/warehousesApi';
 import { ClassificationFilter, EMPTY_CLASS_FILTER, type ClassFilter } from '../../components/inventory/ClassificationFilter';
 import { BarcodeScanButton } from '../../components/common/BarcodeScanner';
 import { listImportBatches, type PurchaseImportBatchDto } from '../../lib/api/purchaseImportApi';
import { buildPrintDocument, type LabelConfig } from '../../components/labels/LabelCard';
import { displayLabelMaterialCode } from '../../lib/importDisplay';
import { generateQrSvgMap } from '../../lib/printing/qrGenerator';
import { getPrintAdapter, isElectronRenderer, canUseSilentLabelPrinting } from '../../lib/printing/printAdapters';
import { ElectronPrintAdapter } from '../../lib/printing/electronPrintAdapter';
import { useElectronSettings } from '../../lib/electron/useElectronSettings';
import type { PrintResult } from '../../lib/printing/printAdapters';
import { todayYmd } from '../../lib/businessDate';
import { exportRowsToExcel } from '../../lib/excelExport';
import { ExportExcelButton } from '../../components/common/ExportExcelButton';

// â”€â”€â”€ Toast â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

type ToastType = 'success' | 'error' | 'info';
interface Toast { id: number; type: ToastType; message: string }

const ToastNotification: React.FC<{ toast: Toast; onClose: () => void }> = ({ toast, onClose }) => (
  <div
    className={`flex items-center gap-3 px-4 py-3 rounded-xl shadow-lg border text-sm font-bold max-w-sm
      ${toast.type === 'success' ? 'bg-emerald-50 border-emerald-200 text-emerald-800' :
        toast.type === 'error'   ? 'bg-rose-50 border-rose-200 text-rose-800' :
        'bg-blue-50 border-blue-200 text-blue-800'}`}
  >
    {toast.type === 'success' && <CheckCircle2 className="w-4 h-4 flex-shrink-0" />}
    {toast.type === 'error'   && <XCircle className="w-4 h-4 flex-shrink-0" />}
    {toast.type === 'info'    && <AlertTriangle className="w-4 h-4 flex-shrink-0" />}
    <span className="flex-1">{toast.message}</span>
    <button onClick={onClose} className="opacity-60 hover:opacity-100 flex-shrink-0">
      <X className="w-3.5 h-3.5" />
    </button>
  </div>
);

// â”€â”€â”€ Print helpers â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

interface PrintTriggerOptions {
  config?: LabelConfig;
  widthMm?: number;
  heightMm?: number;
  pageSize?: 'label' | 'A4' | 'A4_SHEET_6';
  printerName?: string;
  silent?: boolean;
  copies?: number;
  rollLayout?: 'auto' | 'normal' | 'wide';
}

async function triggerPrint(
  rolls: RollLabelPreviewDto[],
  opts: PrintTriggerOptions,
): Promise<PrintResult> {
  const qrSvgs = await generateQrSvgMap(rolls);
  const widthMm = opts.widthMm ?? 100;
  const heightMm = opts.heightMm ?? 80;
  // التدوير التلقائي للصاقة العريضة كان مقتصراً على طباعة Electron الصامتة
  // فقط (المتصفح كان يُبقي الوضع العادي خشية انقسامها على لصاقتين) — بعد
  // إصلاح سبب الانقسام الفعلي (قصّ الفائض الدقيق بـCSS بدل تركه ظاهراً)
  // أصبح التدوير آمناً لمسار المتصفح أيضاً، وهو الغالب عملياً الآن.
  const rollLayout = opts.rollLayout ?? (widthMm > heightMm ? 'auto' : 'normal');
  const html = buildPrintDocument(rolls, { ...opts, widthMm, heightMm, qrSvgs, rollLayout });
  const adapter = getPrintAdapter();
  return adapter.print(html, {
    pageSize: opts.pageSize,
    widthMm: opts.widthMm,
    heightMm: opts.heightMm,
    printerName: opts.printerName,
    silent: opts.silent ?? false,
    copies: opts.copies,
  });
}

async function triggerPdfExport(
  rolls: RollLabelPreviewDto[],
  opts: PrintTriggerOptions & { defaultFileName?: string },
): Promise<PrintResult & { filePath?: string }> {
  if (!isElectronRenderer()) {
    return { ok: false, usedSilent: false, error: i18n.t('stickerPrinting:error.pdfExportElectronOnly') };
  }
  const qrSvgs = await generateQrSvgMap(rolls);
  const html = buildPrintDocument(rolls, { ...opts, qrSvgs });
  const adapter = new ElectronPrintAdapter();
  // Both A4 modes share the same physical A4 paper â€” the 2أ—3 grid is encoded
  // entirely in the HTML/CSS produced by buildPrintDocument.
  const electronPageSize: 'A4' | 'ROLL_LABEL' =
    opts.pageSize === 'A4' || opts.pageSize === 'A4_SHEET_6' ? 'A4' : 'ROLL_LABEL';
  return adapter.exportToPdf(html, {
    pageSize: electronPageSize,
    widthMm: opts.widthMm,
    heightMm: opts.heightMm,
    defaultFileName: opts.defaultFileName ?? 'labels.pdf',
  });
}

async function exportPdfInBrowserFromHtml(
  rolls: RollLabelPreviewDto[],
  opts: PrintTriggerOptions & { defaultFileName?: string },
): Promise<void> {
  const qrSvgs = await generateQrSvgMap(rolls);
  // Preserve A4_SHEET_6 when explicitly requested (so 2أ—3 sheets are exported
  // as-is); otherwise rasterize on A4 for stability with custom label sizes.
  const htmlPageSize: 'A4' | 'A4_SHEET_6' =
    opts.pageSize === 'A4_SHEET_6' ? 'A4_SHEET_6' : 'A4';
  const html = buildPrintDocument(rolls, {
    ...opts,
    pageSize: htmlPageSize,
    qrSvgs,
  });

  const iframe = document.createElement('iframe');
  iframe.style.position = 'fixed';
  iframe.style.left = '-10000px';
  iframe.style.top = '0';
  iframe.style.width = '1200px';
  iframe.style.height = '1800px';
  // Keep iframe off-screen but visible for rasterization.
  // Setting opacity:0 causes html2canvas to capture transparent output.
  iframe.style.opacity = '1';
  iframe.style.pointerEvents = 'none';
  iframe.setAttribute('aria-hidden', 'true');
  document.body.appendChild(iframe);

  try {
    await new Promise<void>((resolve, reject) => {
      iframe.onload = () => resolve();
      iframe.onerror = () => reject(new Error(i18n.t('stickerPrinting:error.loadPreviewFailed')));
      iframe.srcdoc = html;
    });

    // Give layout/inline SVG enough time to settle before capture.
    await new Promise<void>((resolve) => setTimeout(resolve, 500));

    const html2canvas = (await import('html2canvas')).default;
    const { jsPDF } = await import('jspdf');

    const targetDoc = iframe.contentDocument;
    const targetBody = targetDoc?.body;
    if (!targetDoc || !targetBody) {
      throw new Error(i18n.t('stickerPrinting:error.readPreviewFailed'));
    }
    // For A4_SHEET_6 we capture each 2أ—3 grid sheet as a single A4 page so the
    // exported PDF mirrors the printed sheets exactly. Otherwise we fall back
    // to one-label-per-page (legacy behavior for thermal/single-label flows).
    const useSheetCapture = htmlPageSize === 'A4_SHEET_6';
    const targets = useSheetCapture
      ? Array.from(targetDoc.querySelectorAll<HTMLElement>('.a4-sheet'))
      : Array.from(targetDoc.querySelectorAll<HTMLElement>('.lbl'));

    if (!targets.length) {
      throw new Error(
        useSheetCapture
          ? i18n.t('stickerPrinting:error.noA4PagesFound')
          : i18n.t('stickerPrinting:error.noLabelElementsFound'),
      );
    }

    const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
    const pageW = 210;
    const pageH = 297;
    const margin = 8;
    const innerW = pageW - margin * 2;
    const innerH = pageH - margin * 2;

    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      const canvas = await html2canvas(target, {
        scale: 3,
        backgroundColor: '#ffffff',
        useCORS: true,
        logging: false,
      });

      if (canvas.width <= 0 || canvas.height <= 0) {
        throw new Error(i18n.t('stickerPrinting:error.captureFailed'));
      }

      const img = canvas.toDataURL('image/png');
      const ratio = canvas.width / canvas.height;
      let drawW = innerW;
      let drawH = drawW / ratio;
      if (drawH > innerH) {
        drawH = innerH;
        drawW = drawH * ratio;
      }
      const x = (pageW - drawW) / 2;
      const y = useSheetCapture ? margin : (pageH - drawH) / 2;

      if (i > 0) pdf.addPage('a4', 'portrait');
      pdf.addImage(img, 'PNG', x, y, drawW, drawH, undefined, 'FAST');
    }

    pdf.save(opts.defaultFileName ?? 'labels-preview.pdf');
  } finally {
    iframe.remove();
  }
}


// â”€â”€â”€ Roll row â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

const RollRow = ({
  roll,
  selected,
  onToggle,
}: {
  roll: FabricRollDto;
  selected: boolean;
  onToggle: () => void;
  key?: React.Key;
}) => {
  const { t, i18n } = useTranslation('stickerPrinting');
  const kgAbbr = i18n.language?.startsWith('tr') ? 'kg' : 'كغ';
  const qtyText = (() => {
    if (roll.entry_basis === 'WEIGHT') {
      const raw =
        roll.actual_weight_kg != null && String(roll.actual_weight_kg).trim() !== ''
          ? roll.actual_weight_kg
          : roll.calculated_weight_kg != null && String(roll.calculated_weight_kg).trim() !== ''
            ? roll.calculated_weight_kg
            : roll.length_m;
      const n = raw != null && String(raw).trim() !== '' ? Number.parseFloat(String(raw)) : NaN;
      return Number.isFinite(n) ? `${n.toFixed(2)} ${kgAbbr}` : '—';
    }
    return roll.length_m ? `${parseFloat(roll.length_m).toFixed(2)} ${t('units.meterAbbr')}` : '—';
  })();
  return (
  <tr
    onClick={onToggle}
    className={`border-b border-slate-100 cursor-pointer transition text-sm
      ${selected ? 'bg-indigo-50' : 'hover:bg-slate-50/60'}`}
  >
    <td className="py-2 px-3">
      {selected
        ? <CheckSquare className="w-4 h-4 text-indigo-600" />
        : <Square className="w-4 h-4 text-slate-300" />}
    </td>
    <td className="py-2 px-3 font-mono text-xs text-slate-600">{roll.barcode}</td>
    <td className="py-2 px-3 font-medium text-slate-800">{roll.item_name ?? '—'}</td>
    <td className="py-2 px-3 font-mono text-xs text-slate-600">
      {displayLabelMaterialCode({
        internal_code: roll.internal_code,
        supplier_code_item: roll.supplier_code_item,
      }) || '—'}
    </td>
    <td className="py-2 px-3 text-slate-500">{roll.color_name_ar ?? roll.color_name_tr ?? '—'}</td>
    <td className="py-2 px-3 font-mono text-xs text-slate-600">{roll.color_code || '—'}</td>
    <td className="py-2 px-3 font-mono text-slate-600">{qtyText}</td>
    <td className="py-2 px-3">
      <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-bold border ${
        (roll.label_print_count ?? 0) > 0
          ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
          : 'bg-amber-50 text-amber-700 border-amber-200'
      }`}>
        {(roll.label_print_count ?? 0) > 0 ? t('status.printedCount', { count: roll.label_print_count }) : t('status.notPrinted')}
      </span>
      {roll.last_label_printed_at && (
        <div className="text-[11px] text-slate-400 mt-1">{fmtDate(new Date(roll.last_label_printed_at))}</div>
      )}
    </td>
    <td className="py-2 px-3 font-mono text-xs text-slate-600" dir="ltr" data-testid="sticker-row-lot">{roll.lot_no || '—'}</td>
    <td className="py-2 px-3 text-slate-500">{roll.warehouse_name ?? '—'}</td>
    <td className="py-2 px-3">
      <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-bold border
        ${roll.status === 'AVAILABLE' ? 'bg-emerald-50 text-emerald-700 border-emerald-200' :
          roll.status === 'SOLD' ? 'bg-rose-50 text-rose-600 border-rose-200' :
          'bg-slate-50 text-slate-600 border-slate-200'}`}>
        {roll.status}
      </span>
    </td>
  </tr>
  );
};

// â”€â”€â”€ Browser print confirm dialog â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€
// Only shown for non-silent browser prints (browser cannot confirm physical result)

const PrintConfirmDialog = ({
  rollCount,
  onConfirm,
  onFail,
  onClose,
}: {
  rollCount: number;
  onConfirm: () => void;
  onFail: () => void;
  onClose: () => void;
}) => {
  const { t } = useTranslation('stickerPrinting');
  return (
  <div className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4" dir="rtl">
    <div className="bg-white rounded-2xl shadow-2xl max-w-sm w-full p-6 space-y-4">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 bg-blue-100 rounded-full flex items-center justify-center">
          <Printer className="w-5 h-5 text-blue-600" />
        </div>
        <div>
          <h3 className="font-bold text-slate-900">{t('confirmDialog.title')}</h3>
          <p className="text-sm text-slate-500">{t('confirmDialog.printingCount', { count: rollCount })}</p>
        </div>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <button
          onClick={onConfirm}
          className="flex items-center justify-center gap-2 bg-emerald-600 text-white rounded-xl py-3 font-bold hover:bg-emerald-700 transition"
        >
          <CheckCircle2 className="w-4 h-4" /> {t('confirmDialog.yesConfirm')}
        </button>
        <button
          onClick={onFail}
          className="flex items-center justify-center gap-2 bg-rose-50 text-rose-600 border border-rose-200 rounded-xl py-3 font-bold hover:bg-rose-100 transition"
        >
          <XCircle className="w-4 h-4" /> {t('confirmDialog.failed')}
        </button>
      </div>
      <button onClick={onClose} className="w-full text-center text-sm text-slate-400 hover:text-slate-600 transition">
        {t('confirmDialog.ignore')}
      </button>
    </div>
  </div>
  );
};

// â”€â”€â”€ Main page â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

type Mode = 'selection' | 'batch' | 'single';
type PrintStep = 'select' | 'preview' | 'done';
type LabelPrintSortKey = 'none' | 'fabric' | 'color' | 'fabricCode';

function getLabelPrintSortOptions(): Array<{ value: LabelPrintSortKey; label: string }> {
  return [
    { value: 'color', label: i18n.t('stickerPrinting:sortOptions.color') },
    { value: 'fabricCode', label: i18n.t('stickerPrinting:sortOptions.fabricCode') },
  ];
}

const normalizeSortText = (value: unknown) =>
  String(value ?? '')
    .trim()
    .toLocaleLowerCase('ar');

const getLabelPrintSortValue = (roll: RollLabelPreviewDto, key: LabelPrintSortKey) => {
  if (key === 'fabric') return roll.itemName;
  if (key === 'color') return roll.colorNameAr || roll.colorNameTr || roll.colorCode;
  if (key === 'fabricCode') {
    return displayLabelMaterialCode({ internalCode: roll.internalCode, supplierCode: roll.supplierCode });
  }
  return '';
};

const sortLabelPreviewRolls = (rolls: RollLabelPreviewDto[], key: LabelPrintSortKey) => {
  if (key === 'none') return rolls;
  return [...rolls].sort((a, b) => {
    const byFabric = normalizeSortText(a.itemName).localeCompare(normalizeSortText(b.itemName), 'ar', {
      numeric: true,
      sensitivity: 'base',
    });
    if (byFabric !== 0) return byFabric;

    const primary = normalizeSortText(getLabelPrintSortValue(a, key)).localeCompare(
      normalizeSortText(getLabelPrintSortValue(b, key)),
      'ar',
      { numeric: true, sensitivity: 'base' },
    );
    if (primary !== 0) return primary;

    const byColor = normalizeSortText(a.colorNameAr || a.colorNameTr || a.colorCode).localeCompare(
      normalizeSortText(b.colorNameAr || b.colorNameTr || b.colorCode),
      'ar',
      { numeric: true, sensitivity: 'base' },
    );
    if (byColor !== 0) return byColor;

    return normalizeSortText(a.barcode).localeCompare(normalizeSortText(b.barcode), 'ar', {
      numeric: true,
      sensitivity: 'base',
    });
  });
};

const getFabricRollSortValue = (roll: FabricRollDto, key: LabelPrintSortKey) => {
  if (key === 'fabric') return roll.item_name;
  if (key === 'color') return roll.color_name_ar || roll.color_name_tr || roll.color_code;
  if (key === 'fabricCode') {
    return displayLabelMaterialCode({
      internal_code: roll.internal_code,
      supplier_code_item: roll.supplier_code_item,
    });
  }
  return '';
};

const sortFabricRollRows = (rolls: FabricRollDto[], key: LabelPrintSortKey) => {
  if (key === 'none') return rolls;
  return [...rolls].sort((a, b) => {
    const byFabric = normalizeSortText(a.item_name).localeCompare(normalizeSortText(b.item_name), 'ar', {
      numeric: true,
      sensitivity: 'base',
    });
    if (byFabric !== 0) return byFabric;

    const primary = normalizeSortText(getFabricRollSortValue(a, key)).localeCompare(
      normalizeSortText(getFabricRollSortValue(b, key)),
      'ar',
      { numeric: true, sensitivity: 'base' },
    );
    if (primary !== 0) return primary;

    const byColor = normalizeSortText(a.color_name_ar || a.color_name_tr || a.color_code).localeCompare(
      normalizeSortText(b.color_name_ar || b.color_name_tr || b.color_code),
      'ar',
      { numeric: true, sensitivity: 'base' },
    );
    if (byColor !== 0) return byColor;

    return normalizeSortText(a.barcode).localeCompare(normalizeSortText(b.barcode), 'ar', {
      numeric: true,
      sensitivity: 'base',
    });
  });
};

export const StickerPrinting: React.FC<{ embedded?: boolean }> = ({ embedded = false }) => {
  const { t, i18n } = useTranslation('stickerPrinting');
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  const initialRollId  = searchParams.get('rollId')  ?? '';
  const initialBatchId = searchParams.get('batchId') ?? '';
  const autoSilent     = searchParams.get('silent')  === '1';

  const [mode, setMode] = useState<Mode>(
    initialRollId ? 'single' : initialBatchId ? 'batch' : 'selection',
  );
  const [step, setStep] = useState<PrintStep>('select');

  // Electron settings
  const { settings } = useElectronSettings();
  const canSilent = canUseSilentLabelPrinting({
    silentLabelPrintingEnabled: settings?.silentLabelPrintingEnabled,
    defaultLabelPrinterName: settings?.defaultLabelPrinterName,
  });

  // Toast stack
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastCounter = React.useRef(0);
  const showToast = useCallback((type: ToastType, message: string) => {
    const id = ++toastCounter.current;
    setToasts((prev) => [...prev, { id, type, message }]);
    setTimeout(() => setToasts((prev) => prev.filter((t) => t.id !== id)), 5000);
  }, []);

// Roll selection state
   const [rolls, setRolls] = useState<FabricRollDto[]>([]);
   const [rollsLoading, setRollsLoading] = useState(false);
   const [searchText, setSearchText] = useState('');
   const [warehouseFilter, setWarehouseFilter] = useState('');
   const [labelPrintedFilter, setLabelPrintedFilter] = useState<'' | 'true' | 'false'>('');
   // نفس فلاتر شاشة الأتواب (المخزون): الموسم/النمط، اللوط، اللون
   const [classFilter, setClassFilter] = useState<ClassFilter>(EMPTY_CLASS_FILTER);
   const [lotFilter, setLotFilter] = useState('');
   const [colorFilter, setColorFilter] = useState('');
   const [lotOptions, setLotOptions] = useState<RollLotOption[]>([]);
   const [purchaseScopeFilter, setPurchaseScopeFilter] = useState<'all' | 'purchased' | 'recent'>('all');
   const [recentDaysFilter, setRecentDaysFilter] = useState(30);
   const [warehouses, setWarehouses] = useState<ApiWarehouse[]>([]);
   const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
   const selectedIdsRef = React.useRef<Set<string>>(selectedIds);
   selectedIdsRef.current = selectedIds;
   // مسح الباركود المتتالي (قارئ أو كاميرا) بلا تكرار
   const [scanInput, setScanInput] = useState('');
   const [scanningBarcode, setScanningBarcode] = useState(false);
   const [scannedRolls, setScannedRolls] = useState<FabricRollDto[]>([]);
   const scanInputRef = React.useRef<HTMLInputElement>(null);
   const [sortBy, setSortBy] = useState<'item_name' | 'color_name_ar' | null>(null);
   const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc');
   const [showPrintSortControls, setShowPrintSortControls] = useState(false);
   const [printSortBy, setPrintSortBy] = useState<LabelPrintSortKey>('color');

   // Batch mode state
  const [batches, setBatches] = useState<PurchaseImportBatchDto[]>([]);
  const [selectedBatchId, setSelectedBatchId] = useState(initialBatchId);

  // Preview state
  const [previewRolls, setPreviewRolls] = useState<RollLabelPreviewDto[]>([]);
  const [previewQrSvgs, setPreviewQrSvgs] = useState<Record<string, string>>({});
  const [template, setTemplate] = useState<LabelTemplateDto | null>(null);
  const [pageSize, setPageSize] = useState<'label' | 'A4' | 'A4_SHEET_6'>('label');
  const [showBrandLogo, setShowBrandLogo] = useState(true);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState('');

  // Print job state
  const [printing, setPrinting] = useState(false);
  const [printJobId, setPrintJobId] = useState<string | null>(null);
  const [showConfirmDialog, setShowConfirmDialog] = useState(false);
  const [printSuccess, setPrintSuccess] = useState<boolean | null>(null);
  const [exportingPdf, setExportingPdf] = useState(false);
  const orderedPreviewRolls = React.useMemo(
    () => sortLabelPreviewRolls(previewRolls, showPrintSortControls ? printSortBy : 'none'),
    [previewRolls, showPrintSortControls, printSortBy],
  );
  // عدد نسخ كل لصاقة (1..10، الافتراضي 1) + العميل/الجهة المطبوع في خانة الملاحظة
  const [copiesPerLabel, setCopiesPerLabel] = useState(1);
  const effectiveCopies = Math.max(1, Math.min(10, Math.round(copiesPerLabel) || 1));
  const [destinationText, setDestinationText] = useState('');
  const decoratedRolls = React.useMemo(
    () => (destinationText.trim() ? orderedPreviewRolls.map((r) => ({ ...r, destination: destinationText.trim() })) : orderedPreviewRolls),
    [orderedPreviewRolls, destinationText],
  );
  const printRolls = React.useMemo(
    () => decoratedRolls.flatMap((r) => Array.from({ length: effectiveCopies }, () => r)),
    [decoratedRolls, effectiveCopies],
  );
  const colorOptions = React.useMemo(() => {
    const m = new Map<string, number>();
    for (const r of rolls) { const c = String(r.color_name_ar ?? r.color_name_tr ?? '').trim(); if (c) m.set(c, (m.get(c) ?? 0) + 1); }
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }));
  }, [rolls]);
  const visibleRolls = React.useMemo(
    () => sortFabricRollRows(
      colorFilter ? rolls.filter((r) => String(r.color_name_ar ?? r.color_name_tr ?? '').trim() === colorFilter) : rolls,
      showPrintSortControls ? printSortBy : 'none',
    ),
    [rolls, showPrintSortControls, printSortBy, colorFilter],
  );

// Load warehouses
   useEffect(() => {
     listWarehouses().then(setWarehouses).catch(() => {});
   }, []);

   // Load batches for batch mode
  useEffect(() => {
    if (mode === 'batch') {
      listImportBatches({ pageSize: 100 }).then(r => {
        setBatches(r.data.filter(b => b.status === 'CONFIRMED'));
      }).catch(() => {});
    }
  }, [mode]);

// Load rolls for selection mode â€” ط¬ظ„ط¨ ظƒظ„ ط§ظ„ط£طھظˆط§ط¨ ط§ظ„ظ…طھط§ط­ط© (ط£ظƒط«ط± ظ…ظ† ط­ط¯ ط§ظ„طµظپط­ط© ط¹ظ„ظ‰ ط§ظ„ط®ط§ط¯ظ… ط¹ظ†ط¯ ط§ظ„ط­ط§ط¬ط©)
   const loadRolls = useCallback(async (_page: number, search: string, wh: string) => {
     setRollsLoading(true);
     try {
       const chunkSize = 50000;
       const merged: FabricRollDto[] = [];
       let p = 1;
       let reportedTotal = 0;
       for (;;) {
         const filters: FabricRollListFilters = { page: p, pageSize: chunkSize, onlyAvailable: true };
         if (search) filters.search = search;
         if (wh) filters.warehouseId = wh;
         if (labelPrintedFilter) filters.labelPrinted = labelPrintedFilter;
         if (classFilter.season) filters.season = classFilter.season;
         if (classFilter.patternId) filters.patternId = classFilter.patternId;
         if (lotFilter) filters.lotNo = lotFilter;
         if (purchaseScopeFilter !== 'all') filters.purchaseScope = purchaseScopeFilter;
         if (purchaseScopeFilter === 'recent') filters.recentDays = recentDaysFilter;
         const res = await listFabricRolls(filters);
         if (p === 1) reportedTotal = res.total;
         merged.push(...res.data);
         if (merged.length >= reportedTotal || res.data.length === 0) break;
         if (res.data.length < chunkSize) break;
         p++;
         if (p > 50) break;
       }
       let sorted = [...merged];
       if (sortBy === 'item_name') {
         sorted.sort((a, b) => {
           const aName = (a.item_name || '').toLowerCase();
           const bName = (b.item_name || '').toLowerCase();
           return sortDir === 'asc' ? aName.localeCompare(bName, 'ar') : bName.localeCompare(aName, 'ar');
         });
       } else if (sortBy === 'color_name_ar') {
         sorted.sort((a, b) => {
           const aColor = (a.color_name_ar || a.color_name_tr || '').toLowerCase();
           const bColor = (b.color_name_ar || b.color_name_tr || '').toLowerCase();
           return sortDir === 'asc' ? aColor.localeCompare(bColor, 'ar') : bColor.localeCompare(aColor, 'ar');
         });
       }
       setRolls(sorted);
     } catch { /* ignore */ }
     finally { setRollsLoading(false); }
   }, [labelPrintedFilter, purchaseScopeFilter, recentDaysFilter, sortBy, sortDir, classFilter, lotFilter]);

   // خيارات اللوط للبحث/المستودع الحاليين (الأتواب المتاحة)
   useEffect(() => {
     if (mode !== 'selection') return;
     let cancelled = false;
     void listRollLots({ search: searchText.trim() || undefined, warehouseId: warehouseFilter || undefined, status: 'AVAILABLE' })
       .then((r) => { if (!cancelled) { setLotOptions(r); setLotFilter((cur) => (cur && !r.some((o) => o.lot === cur) ? '' : cur)); } })
       .catch(() => { if (!cancelled) setLotOptions([]); });
     return () => { cancelled = true; };
     // eslint-disable-next-line react-hooks/exhaustive-deps
   }, [mode, warehouseFilter, rolls.length]);

useEffect(() => {
     if (mode === 'selection') loadRolls(1, searchText, warehouseFilter);
   }, [mode, loadRolls]);

   // Reload when sort changes
   useEffect(() => {
     if (mode === 'selection' && sortBy) loadRolls(1, searchText, warehouseFilter);
   }, [sortBy, sortDir]);

  // Auto-load from URL params
  useEffect(() => {
    if (mode === 'single' && initialRollId) handlePreview([initialRollId]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (mode === 'batch' && initialBatchId) setSelectedBatchId(initialBatchId);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSort = (field: 'item_name' | 'color_name_ar') => {
    if (sortBy === field) {
      setSortDir(prev => prev === 'asc' ? 'desc' : 'asc');
    } else {
      setSortBy(field);
      setSortDir('asc');
    }
  };

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    setSelectedIds(new Set());
    loadRolls(1, searchText, warehouseFilter);
  };

  const toggleRoll = (id: string) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
        setScannedRolls((list) => list.filter((r) => r.id !== id));
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const removeScannedRoll = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
    setScannedRolls((prev) => prev.filter((r) => r.id !== id));
  };

  /** مسح باركود متتالي (قارئ أو كاميرا): يبحث ويضيف التوب بلا تكرار. */
  const handleBarcodeScan = useCallback(async (rawCode: string): Promise<{ ok: boolean; message?: string }> => {
    const code = rawCode.trim();
    if (!code) return { ok: false };
    setScanningBarcode(true);
    setPreviewError('');
    try {
      const lower = code.toLowerCase();
      let found: FabricRollDto | null =
        rolls.find((r) => (r.barcode ?? '').trim().toLowerCase() === lower) ??
        scannedRolls.find((r) => (r.barcode ?? '').trim().toLowerCase() === lower) ??
        null;

      if (!found) {
        try {
          const bulk = await bulkLookupRolls([code]);
          found = bulk.find((r) => (r.barcode ?? '').trim().toLowerCase() === lower) ?? bulk[0] ?? null;
        } catch {
          const res = await listFabricRolls({ barcode: code, onlyAvailable: true, pageSize: 10 });
          found = res.data.find((r) => (r.barcode ?? '').trim().toLowerCase() === lower) ?? res.data[0] ?? null;
        }
      }

      if (!found) {
        const msg = `لم يتم العثور على توب بالباركود: ${code}`;
        showToast('error', msg);
        return { ok: false, message: msg };
      }

      if (selectedIdsRef.current.has(found.id)) {
        const msg = `التوب ${found.barcode} مضاف مسبقاً — لم يُكرّر`;
        showToast('info', msg);
        return { ok: false, message: msg };
      }

      const rollFound = found;
      setSelectedIds((prev) => {
        if (prev.has(rollFound.id)) return prev;
        const next = new Set(prev);
        next.add(rollFound.id);
        return next;
      });
      setScannedRolls((prev) => (prev.some((r) => r.id === rollFound.id) ? prev : [rollFound, ...prev]));
      setRolls((prev) => (prev.some((r) => r.id === rollFound.id) ? prev : [rollFound, ...prev]));
      const msg = `تمت إضافة التوب ${rollFound.barcode}${rollFound.item_name ? ` — ${rollFound.item_name}` : ''}`;
      showToast('success', msg);
      return { ok: true, message: msg };
    } catch {
      const msg = `تعذّر البحث عن الباركود: ${code}`;
      showToast('error', msg);
      return { ok: false, message: msg };
    } finally {
      setScanningBarcode(false);
      setScanInput('');
      scanInputRef.current?.focus();
    }
  }, [rolls, scannedRolls, showToast]);

  const toggleAll = () => {
    if (visibleRolls.every(r => selectedIds.has(r.id)) && visibleRolls.length > 0) {
      setSelectedIds(new Set());
      setScannedRolls([]);
    } else {
      setSelectedIds(new Set(visibleRolls.map(r => r.id)));
    }
  };

  const selectVisibleUnprinted = () => {
    setSelectedIds(new Set(visibleRolls.filter((roll) => (roll.label_print_count ?? 0) === 0).map((roll) => roll.id)));
  };

  const handlePreview = async (ids?: string[]) => {
    const rollIds = ids ?? Array.from(selectedIds);
    if (!rollIds.length) { setPreviewError(t('error.selectAtLeastOneRoll')); return; }
    setPreviewing(true); setPreviewError('');
    try {
      const res = await previewRollLabels(rollIds, template?.id);
      if (!res.data.length) {
        setPreviewError(t('error.noAvailableRollsSelection'));
        return;
      }
      if (res.data.length < rollIds.length) {
        showToast(
          'info',
          t('toast.excludedRolls', { count: rollIds.length - res.data.length }),
        );
      }
      setPreviewRolls(res.data);
      setTemplate(res.template);
      setStep('preview');
    } catch (e: unknown) {
      setPreviewError((e as { message?: string }).message ?? t('error.loadDataFailed'));
    } finally {
      setPreviewing(false);
    }
  };

  const handleBatchPreview = async () => {
    if (!selectedBatchId) { setPreviewError(t('error.chooseImportBatch')); return; }
    setPreviewing(true); setPreviewError('');
    try {
      const res = await previewBatchLabels(selectedBatchId, template?.id);
      if (!res.data.length) {
        setPreviewError(t('error.noAvailableRollsBatch'));
        return;
      }
      setPreviewRolls(res.data);
      setTemplate(res.template);
      setStep('preview');
    } catch (e: unknown) {
      setPreviewError((e as { message?: string }).message ?? t('error.loadDataFailed'));
    } finally {
      setPreviewing(false);
    }
  };

  // â”€â”€ Browser print (shows confirmation dialog) â”€â”€
  const handleBrowserPrint = async () => {
    if (!previewRolls.length) return;
    setPrinting(true);
    try {
      const sourceType = mode === 'batch' ? 'IMPORT_BATCH'
        : mode === 'single' ? 'SINGLE_ROLL' : 'ROLL_SELECTION';
      const job = await createPrintJob({
        rollIds: orderedPreviewRolls.map(r => r.rollId),
        templateId: template?.id,
        sourceType,
        sourceId: mode === 'batch' ? selectedBatchId : undefined,
        pageSize,
        copies: effectiveCopies,
        printerName: settings?.defaultLabelPrinterName || 'طباعة المتصفح',
      });
      setPrintJobId(job.jobId);

      const result = await triggerPrint(printRolls, {
        config: effectiveLabelConfig,
        widthMm: template?.width_mm ?? settings?.labelWidthMm ?? 100,
        heightMm: template?.height_mm ?? settings?.labelHeightMm ?? 80,
        pageSize,
      });

      if (!result.ok && result.error) {
        setPreviewError(result.error);
        return;
      }
      setShowConfirmDialog(true);
    } catch (e: unknown) {
      setPreviewError((e as { message?: string }).message ?? t('error.printFailed'));
    } finally {
      setPrinting(false);
    }
  };

  // â”€â”€ Silent / Electron print (auto-updates job status, no confirm dialog) â”€â”€
  const handleSilentPrint = async () => {
    if (!previewRolls.length) return;

    if (!settings?.defaultLabelPrinterName) {
      showToast('error', t('toast.silentPrintNoDefaultPrinter'));
      return;
    }

    setPrinting(true);
    let jobId: string | null = null;

    try {
      const sourceType = mode === 'batch' ? 'IMPORT_BATCH'
        : mode === 'single' ? 'SINGLE_ROLL' : 'ROLL_SELECTION';
      const job = await createPrintJob({
        rollIds: orderedPreviewRolls.map(r => r.rollId),
        templateId: template?.id,
        sourceType,
        sourceId: mode === 'batch' ? selectedBatchId : undefined,
        pageSize,
        copies: effectiveCopies,
        printerName: settings.defaultLabelPrinterName,
      });
      jobId = job.jobId;
      setPrintJobId(job.jobId);

      showToast('info', t('toast.sendingToPrinter', { printer: settings.defaultLabelPrinterName }));

      const result = await triggerPrint(printRolls, {
        config: effectiveLabelConfig,
        widthMm: template?.width_mm ?? settings.labelWidthMm ?? 100,
        heightMm: template?.height_mm ?? settings.labelHeightMm ?? 80,
        pageSize,
        printerName: settings.defaultLabelPrinterName,
        silent: true,
      });

      // Auto-update print job status â€” no confirmation dialog needed
      if (result.ok) {
        await updatePrintJobStatus(jobId, 'PRINTED').catch(() => {});
        setPrintSuccess(true);
        setStep('done');
        showToast('success', t('toast.silentPrintSuccess', { count: orderedPreviewRolls.length }));
      } else {
        await updatePrintJobStatus(jobId, 'FAILED', result.error ?? t('error.electronFailed')).catch(() => {});
        setPrintSuccess(false);
        setStep('done');
        showToast('error', result.error ?? t('error.silentPrintFailed'));
      }
    } catch (e: unknown) {
      const errMsg = (e as { message?: string }).message ?? t('error.silentPrintError');
      if (jobId) await updatePrintJobStatus(jobId, 'FAILED', errMsg).catch(() => {});
      setPrintSuccess(false);
      setStep('done');
      showToast('error', errMsg);
    } finally {
      setPrinting(false);
    }
  };

  const handleExcelExport = () => {
    if (!orderedPreviewRolls.length) return;
    const head = ['الباركود', 'رقم التوب', 'الخامة', 'كود الصنف', 'اللون', 'كود اللون', 'الطول (م)', 'الوزن الفعلي (كغ)', 'الوزن المحسوب (كغ)', 'العرض (سم)', 'الغرام', 'المورد'];
    const body = orderedPreviewRolls.map((r) => [r.barcode, r.rollNo, r.itemName, r.internalCode, r.colorNameAr ?? r.colorNameTr, r.colorCode, r.entryBasis === 'WEIGHT' ? '' : r.lengthM, r.actualWeightKg, r.calculatedWeightKg, r.widthCm, r.gsm, r.supplierName]);
    exportRowsToExcel([head, ...body], mode === 'batch' && selectedBatchId ? `labels-batch-${selectedBatchId.slice(0, 8)}` : `labels-${todayYmd()}`, 'اللصاقات');
  };

  // â”€â”€ PDF export â”€â”€
  const handlePdfExport = async () => {
    if (!previewRolls.length) return;
    setExportingPdf(true);
    try {
      const fileName = mode === 'batch' && selectedBatchId
        ? `labels-batch-${selectedBatchId.slice(0, 8)}.pdf`
        : `labels-${todayYmd()}.pdf`;
      const widthMm = template?.width_mm ?? settings?.labelWidthMm ?? 100;
      const heightMm = template?.height_mm ?? settings?.labelHeightMm ?? 80;

      if (!isElectronRenderer()) {
        await exportPdfInBrowserFromHtml(printRolls, {
          config: effectiveLabelConfig,
          widthMm,
          heightMm,
          pageSize,
          defaultFileName: fileName,
        });
        showToast('success', t('toast.pdfExportedFromPreview'));
        return;
      }

      const result = await triggerPdfExport(printRolls, {
        config: effectiveLabelConfig,
        widthMm,
        heightMm,
        // Root fix: Electron printToPDF with custom ROLL_LABEL size can generate
        // a virtually blank page on some environments/drivers. Export as A4
        // for reliable PDF preview while keeping label content/layout. The 2x3
        // A4 sheet mode is already A4-sized, so preserve its sheet layout.
        pageSize: pageSize === 'A4_SHEET_6' ? 'A4_SHEET_6' : 'A4',
        defaultFileName: fileName,
      });
      if (result.ok) {
        showToast('success', t('toast.pdfExportSuccess'));
      } else {
        showToast('error', result.error ?? t('error.pdfExportFailed'));
      }
    } catch (e: unknown) {
      showToast('error', (e as { message?: string }).message ?? t('error.pdfExportError'));
    } finally {
      setExportingPdf(false);
    }
  };

  const confirmPrintSuccess = async () => {
    if (printJobId) await updatePrintJobStatus(printJobId, 'PRINTED').catch(() => {});
    setShowConfirmDialog(false);
    setPrintSuccess(true);
    setStep('done');
  };

  const confirmPrintFail = async () => {
    if (printJobId) await updatePrintJobStatus(printJobId, 'FAILED', t('status.userReportedFailure')).catch(() => {});
    setShowConfirmDialog(false);
    setPrintSuccess(false);
    setStep('done');
  };

  const inputCls = 'p-2 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 text-sm';
  const effectiveWidthMm = template?.width_mm ?? settings?.labelWidthMm ?? 100;
  const effectiveHeightMm = template?.height_mm ?? settings?.labelHeightMm ?? 80;
  const printerDisplayName = settings?.defaultLabelPrinterName || 'نافذة طباعة المتصفح';
  const pageSizeDisplayLabel =
    pageSize === 'label'
      ? t('pageSize.singleLabel')
      : pageSize === 'A4'
        ? t('pageSize.a4Multi')
        : t('pageSize.a4Sheet6');

  const effectiveLabelConfig: LabelConfig = React.useMemo(
    () => ({
      ...((template?.content_config as LabelConfig | undefined) ?? {}),
      showBrandLogo,
    }),
    [template?.content_config, showBrandLogo],
  );

  // Generate QR SVGs once for the preview rolls so preview HTML matches printed HTML exactly
  useEffect(() => {
    if (step !== 'preview' || !orderedPreviewRolls.length) {
      setPreviewQrSvgs({});
      return;
    }
    let alive = true;
    void generateQrSvgMap(orderedPreviewRolls)
      .then((map) => { if (alive) setPreviewQrSvgs(map); })
      .catch(() => undefined);
    return () => { alive = false; };
  }, [step, orderedPreviewRolls]);

  const previewDocumentHtml = React.useMemo(() => {
    if (step !== 'preview' || !printRolls.length) return '';
    return buildPrintDocument(printRolls, {
      config: effectiveLabelConfig,
      widthMm: effectiveWidthMm,
      heightMm: effectiveHeightMm,
      pageSize,
      qrSvgs: previewQrSvgs,
      rollLayout: 'normal',
    });
  }, [step, printRolls, effectiveLabelConfig, effectiveWidthMm, effectiveHeightMm, pageSize, previewQrSvgs]);

  // Auto-trigger silent print if ?silent=1 and settings loaded
  useEffect(() => {
    if (autoSilent && step === 'preview' && previewRolls.length > 0 && canSilent && !printing) {
      handleSilentPrint();
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoSilent, step, previewRolls.length, canSilent]);

  return (
    <div className={embedded ? 'space-y-4' : 'max-w-7xl mx-auto space-y-5'} dir="rtl" data-testid="sticker-printing-view">
      {/* â”€â”€ Toast container â”€â”€ */}
      <div className="fixed bottom-4 left-4 z-50 space-y-2">
        {toasts.map((t) => (
          <ToastNotification
            key={t.id}
            toast={t}
            onClose={() => setToasts((prev) => prev.filter((x) => x.id !== t.id))}
          />
        ))}
      </div>

      {/* â”€â”€ Header (hidden when embedded in PrintCenter) â”€â”€ */}
      {!embedded && (
        <div className="flex items-center justify-between flex-wrap gap-3">
          <div className="flex items-center gap-4">
            <button onClick={() => navigate(-1)} className="p-2 bg-white border border-slate-200 rounded-lg text-slate-600 hover:bg-slate-50 transition">
              <ArrowRight className="w-5 h-5" />
            </button>
            <div>
              <h2 className="text-2xl font-bold text-slate-900 flex items-center gap-2">
                <Tags className="w-6 h-6 text-indigo-600" /> {t('page.title')}
              </h2>
              <p className="text-slate-500 mt-1 text-sm">{t('page.subtitle')}</p>
            </div>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            {/* Silent print status badge */}
            {isElectronRenderer() && (
              canSilent
                ? (
                  <span className="flex items-center gap-1.5 px-3 py-1 bg-emerald-50 border border-emerald-200 text-emerald-700 rounded-full text-xs font-bold">
                    <VolumeX className="w-3 h-3" /> {t('header.silentPrintBadge', { printer: settings?.defaultLabelPrinterName })}
                  </span>
                ) : (
                  <Link
                    to="/settings?tab=desktop"
                    className="flex items-center gap-1.5 px-3 py-1 bg-slate-100 border border-slate-200 text-slate-600 rounded-full text-xs hover:bg-slate-200 transition"
                  >
                    <Settings className="w-3 h-3" /> {t('header.setupDefaultPrinter')}
                  </Link>
                )
            )}
            <Link to="/inventory/print-jobs" className="flex items-center gap-2 px-4 py-2 bg-white border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 transition text-sm font-medium">
              <Printer className="w-4 h-4" /> {t('common.printLog')}
            </Link>
          </div>
        </div>
      )}

      {/* â”€â”€ Mode tabs (step = select) â”€â”€ */}
      {step === 'select' && (
        <div className="bg-white rounded-xl border border-slate-200 overflow-hidden">
          <div className="flex border-b border-slate-200">
            {([
              ['selection', t('tabs.rollSelection'), ScanLine],
              ['batch',     t('tabs.importBatch'), FileSpreadsheet],
            ] as [Mode, string, React.FC<{className?: string}>][]).map(([m, label, Icon]) => (
              <button
                key={m}
                onClick={() => { setMode(m); setPreviewError(''); setSelectedIds(new Set()); setScannedRolls([]); }}
                className={`flex items-center gap-2 px-5 py-3 text-sm font-bold border-b-2 transition
                  ${mode === m
                    ? 'border-indigo-600 text-indigo-700 bg-indigo-50/30'
                    : 'border-transparent text-slate-500 hover:text-slate-700 hover:bg-slate-50'}`}
              >
                <Icon className="w-4 h-4" /> {label}
              </button>
            ))}
          </div>

          {/* â”€â”€ Selection mode â”€â”€ */}
          {mode === 'selection' && (
            <div className="p-4 space-y-4">
              {/* Consecutive barcode scanning bar (scanner gun or camera, deduplicated) */}
              <div
                className="rounded-xl border border-indigo-200 bg-indigo-50/50 p-3.5 space-y-2.5"
                data-testid="sticker-barcode-scan-bar"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-sm font-bold text-indigo-900">
                    <ScanLine className="w-4 h-4 text-indigo-600" />
                    <span>مسح الباركود المتتالي (قارئ أو كاميرا)</span>
                  </div>
                  {scannedRolls.length > 0 && (
                    <span className="rounded-full bg-indigo-100 px-2.5 py-0.5 text-xs font-bold text-indigo-800">
                      ممسوح: {scannedRolls.length} توب
                    </span>
                  )}
                </div>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void handleBarcodeScan(scanInput);
                  }}
                  className="flex flex-wrap items-center gap-2"
                >
                  <input
                    ref={scanInputRef}
                    type="text"
                    value={scanInput}
                    onChange={(e) => setScanInput(e.target.value)}
                    placeholder="امسح باركود التوب بالقارئ ثم Enter (المسح المكرر لا يضيف التوب مرتين)"
                    className={`${inputCls} flex-1 min-w-[200px] font-mono`}
                    dir="ltr"
                    data-testid="sticker-barcode-scan-input"
                  />
                  <button
                    type="submit"
                    disabled={scanningBarcode || !scanInput.trim()}
                    data-testid="sticker-barcode-scan-add"
                    className="px-4 py-2 rounded-lg bg-indigo-600 text-white text-sm font-bold hover:bg-indigo-700 transition disabled:opacity-50"
                  >
                    {scanningBarcode ? 'جارٍ الإضافة…' : 'إضافة بالباركود'}
                  </button>
                  <BarcodeScanButton
                    mode="batch"
                    title="مسح الباركود بالكاميرا"
                    onDetect={(code) => handleBarcodeScan(code)}
                  />
                </form>
                {scannedRolls.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5 pt-1" data-testid="sticker-scanned-chips">
                    {scannedRolls.map((r) => (
                      <span
                        key={r.id}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-white px-2.5 py-1 text-xs font-bold text-slate-700"
                      >
                        <span className="font-mono text-indigo-700" dir="ltr">{r.barcode}</span>
                        {r.item_name && <span className="text-slate-500">{r.item_name}</span>}
                        <button
                          type="button"
                          onClick={() => removeScannedRoll(r.id)}
                          aria-label={`إزالة ${r.barcode}`}
                          className="text-slate-400 hover:text-rose-600"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}
              </div>

              <form onSubmit={handleSearch} className="flex flex-wrap gap-3">
                <div className="relative flex-1 min-w-[200px]">
                  <Search className="absolute right-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
                  <input
                    type="text"
                    value={searchText}
                    onChange={e => setSearchText(e.target.value)}
                    placeholder={t('selection.searchPlaceholder')}
                    className={`${inputCls} w-full pr-9`}
                  />
                </div>
                <select value={warehouseFilter} onChange={e => setWarehouseFilter(e.target.value)} className={inputCls}>
                  <option value="">{t('selection.allWarehouses')}</option>
                  {warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}
                </select>
                <select value={purchaseScopeFilter} onChange={e => setPurchaseScopeFilter(e.target.value as 'all' | 'purchased' | 'recent')} className={inputCls}>
                  <option value="all">{t('selection.allRolls')}</option>
                  <option value="purchased">{t('selection.purchasedOnly')}</option>
                  <option value="recent">{t('selection.recentPurchases')}</option>
                </select>
                {purchaseScopeFilter === 'recent' && (
                  <input
                    type="number"
                    min={1}
                    max={365}
                    value={recentDaysFilter}
                    onChange={e => setRecentDaysFilter(Math.min(365, Math.max(1, Number(e.target.value) || 30)))}
                    className={`${inputCls} w-24`}
                    title={t('selection.daysCountTitle')}
                  />
                )}
                <select value={labelPrintedFilter} onChange={e => setLabelPrintedFilter(e.target.value as '' | 'true' | 'false')} className={inputCls}>
                   <option value="">{t('selection.allPrintStatuses')}</option>
                   <option value="false">{t('selection.unprintedOnly')}</option>
                   <option value="true">{t('selection.printedBefore')}</option>
                 </select>
                <ClassificationFilter value={classFilter} onChange={(v) => { setClassFilter(v); setSelectedIds(new Set()); }} compact />
                <select value={lotFilter} onChange={e => { setLotFilter(e.target.value); setSelectedIds(new Set()); }} disabled={lotOptions.length === 0}
                  className={`${inputCls} disabled:opacity-50`} dir="ltr" data-testid="sticker-lot-filter" aria-label="اللوط">
                  <option value="">{lotOptions.length ? 'كل اللوطات' : 'لا لوطات'}</option>
                  {lotOptions.map(o => <option key={o.lot} value={o.lot}>{o.lot} ({o.rolls})</option>)}
                </select>
                <select value={colorFilter} onChange={e => { setColorFilter(e.target.value); setSelectedIds(new Set()); }} disabled={colorOptions.length === 0}
                  className={`${inputCls} disabled:opacity-50`} data-testid="sticker-color-filter" aria-label="اللون">
                  <option value="">{colorOptions.length ? 'كل الألوان' : 'لا ألوان'}</option>
                  {colorOptions.map(([c, n]) => <option key={c} value={c}>{c} ({n})</option>)}
                </select>
                <div className="flex items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-2 py-1">
                  <button
                    type="button"
                    onClick={() => setShowPrintSortControls((value) => !value)}
                    className={`px-3 py-2 rounded-lg text-sm font-bold transition ${
                      showPrintSortControls
                        ? 'bg-indigo-600 text-white'
                        : 'bg-white text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    {t('common.printByFabric')}
                  </button>
                  {showPrintSortControls && (
                    <select
                      value={printSortBy}
                      onChange={(event) => setPrintSortBy(event.target.value as LabelPrintSortKey)}
                      className={`${inputCls} py-1.5`}
                      title={t('common.sortWithinFabricTitle')}
                    >
                      {getLabelPrintSortOptions().map((option) => (
                        <option key={option.value} value={option.value}>
                          {t('common.thenBySortLabel', { label: option.label })}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
                  <button type="submit" className="px-4 py-2 bg-indigo-600 text-white rounded-lg text-sm font-bold hover:bg-indigo-700 transition">
                   {t('common.search')}
                 </button>
              </form>

              {/* Actions bar — أعلى الجدول (ثابت عند التمرير مع آلاف الأتواب) */}
              <div className="sticky top-0 z-20 -mx-4 px-4 py-3 bg-white/95 backdrop-blur-sm border-y border-slate-200 shadow-sm">
                <div className="flex items-center justify-between flex-wrap gap-3">
                  <div className="flex items-center gap-2 text-sm text-slate-600">
                    <span className="font-bold text-indigo-700">{selectedIds.size}</span> {t('selection.rollsSelectedCount')}
                    <span className="text-slate-400">|</span>
                    <span>{visibleRolls.length.toLocaleString('ar')} {t('selection.rollsAvailableCount')}</span>
                  </div>
                  <div className="flex min-w-0 max-w-full gap-3 items-center flex-wrap">
                    <button
                      type="button"
                      onClick={toggleAll}
                      disabled={!visibleRolls.length}
                      className="px-3 py-2 rounded-lg border border-slate-200 bg-white text-slate-700 text-sm font-bold hover:bg-slate-50 disabled:opacity-50"
                    >
                      {t('selection.selectAllVisible')}
                    </button>
                    <button
                      type="button"
                      onClick={selectVisibleUnprinted}
                      disabled={!visibleRolls.some((roll) => (roll.label_print_count ?? 0) === 0)}
                      className="px-3 py-2 rounded-lg border border-amber-200 bg-amber-50 text-amber-700 text-sm font-bold hover:bg-amber-100 disabled:opacity-50"
                    >
                      {t('selection.selectUnprinted')}
                    </button>
                    <div className="flex max-w-full items-center gap-2">
                      <span className="shrink-0 text-sm text-slate-600">{t('common.pageSizeLabel')}</span>
                      <select value={pageSize} onChange={e => setPageSize(e.target.value as 'label' | 'A4' | 'A4_SHEET_6')} className={`${inputCls} min-w-0 py-1.5`}>
                        <option value="label">{t('pageSize.singleLabel')}</option>
                        <option value="A4">{t('pageSize.a4MultiFlow')}</option>
                        <option value="A4_SHEET_6">{t('pageSize.a4Sheet6')}</option>
                      </select>
                    </div>
                    {previewError && <p className="text-rose-600 text-sm font-bold">{previewError}</p>}
                    <button
                      onClick={() => handlePreview()}
                      disabled={selectedIds.size === 0 || previewing}
                      className="flex items-center gap-2 bg-indigo-600 text-white px-5 py-2 rounded-xl font-bold hover:bg-indigo-700 transition disabled:opacity-50 text-sm"
                    >
                      {previewing ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Eye className="w-4 h-4" />}
                      {t('selection.previewLabels')}
                    </button>
                  </div>
                </div>
              </div>

              <div className="cx-table-wrap rounded-xl border border-slate-200">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200">
                      <th className="py-2 px-3">
                        <button onClick={toggleAll} className="text-slate-400 hover:text-slate-700">
                          {visibleRolls.every(r => selectedIds.has(r.id)) && visibleRolls.length > 0
                            ? <CheckSquare className="w-4 h-4 text-indigo-600" />
                            : <Square className="w-4 h-4" />}
                        </button>
                      </th>
                      <th className="text-right py-2 px-3 font-bold text-slate-600">{t('table.colBarcode')}</th>
                      <th className="text-right py-2 px-3 font-bold text-slate-600">
                        <button onClick={() => handleSort('item_name')} className="flex items-center gap-1 hover:text-indigo-600">
                          {t('table.colFabric')}
                          {sortBy === 'item_name' && (sortDir === 'asc' ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />)}
                        </button>
                      </th>
                      <th className="text-right py-2 px-3 font-bold text-slate-600">{t('table.colFabricCode')}</th>
                      <th className="text-right py-2 px-3 font-bold text-slate-600">
                        <button onClick={() => handleSort('color_name_ar')} className="flex items-center gap-1 hover:text-indigo-600">
                          {t('table.colColor')}
                          {sortBy === 'color_name_ar' && (sortDir === 'asc' ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />)}
                        </button>
                      </th>
                      <th className="text-right py-2 px-3 font-bold text-slate-600">{t('table.colColorCode')}</th>
                      <th className="text-right py-2 px-3 font-bold text-slate-600">{i18n.language?.startsWith('tr') ? 'Miktar' : 'الكمية'}</th>
                      <th className="text-right py-2 px-3 font-bold text-slate-600">{t('table.colStickerPrint')}</th>
                      <th className="text-right py-2 px-3 font-bold text-slate-600">اللوط</th>
                      <th className="text-right py-2 px-3 font-bold text-slate-600">{t('table.colWarehouse')}</th>
                      <th className="text-right py-2 px-3 font-bold text-slate-600">{t('table.colStatus')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rollsLoading && (
                      <tr><td colSpan={11} className="py-8 text-center text-slate-400"><RefreshCw className="w-5 h-5 animate-spin mx-auto" /></td></tr>
                    )}
                    {!rollsLoading && visibleRolls.length === 0 && (
                      <tr><td colSpan={11} className="py-8 text-center text-slate-400">{t('table.noRolls')}</td></tr>
                    )}
                    {!rollsLoading && visibleRolls.map(r => (
                      <RollRow key={r.id} roll={r} selected={selectedIds.has(r.id)} onToggle={() => toggleRoll(r.id)} />
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* â”€â”€ Batch mode â”€â”€ */}
          {mode === 'batch' && (
            <div className="p-5 space-y-4">
              <div className="space-y-1.5">
                <label className="text-sm font-bold text-slate-700">{t('batch.importBatchLabel')}</label>
                <select value={selectedBatchId} onChange={e => setSelectedBatchId(e.target.value)} className={`${inputCls} w-full md:w-96`}>
                  <option value="">{t('batch.chooseConfirmedBatch')}</option>
                  {batches.map(b => (
                    <option key={b.id} value={b.id}>
                      {t('batch.optionLabel', { fileName: b.file_name, count: b.created_roll_count, date: fmtDate(new Date(b.created_at)) })}
                    </option>
                  ))}
                </select>
                {batches.length === 0 && (
                  <p className="text-sm text-amber-600 flex items-center gap-1">
                    <AlertTriangle className="w-4 h-4" /> {t('batch.noConfirmedBatches')}
                  </p>
                )}
              </div>
              <div className="flex items-center gap-3 flex-wrap">
                <div className="flex items-center gap-2">
                  <span className="text-sm text-slate-600">{t('common.pageSizeLabel')}</span>
                  <select value={pageSize} onChange={e => setPageSize(e.target.value as 'label' | 'A4' | 'A4_SHEET_6')} className={`${inputCls} py-1.5`}>
                    <option value="label">{t('pageSize.singleLabel')}</option>
                    <option value="A4">{t('pageSize.a4MultiFlow')}</option>
                    <option value="A4_SHEET_6">{t('pageSize.a4Sheet6')}</option>
                  </select>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowPrintSortControls((value) => !value)}
                    className={`px-3 py-2 rounded-lg border text-sm font-bold transition ${
                      showPrintSortControls
                        ? 'bg-indigo-50 border-indigo-200 text-indigo-700'
                        : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    {t('common.printByFabric')}
                  </button>
                  {showPrintSortControls && (
                    <select
                      value={printSortBy}
                      onChange={(event) => setPrintSortBy(event.target.value as LabelPrintSortKey)}
                      className={`${inputCls} py-1.5`}
                      title={t('common.sortWithinFabricTitle')}
                    >
                      {getLabelPrintSortOptions().map((option) => (
                        <option key={option.value} value={option.value}>
                          {t('common.thenBySortLabel', { label: option.label })}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
                {previewError && <p className="text-rose-600 text-sm font-bold">{previewError}</p>}
                <button
                  onClick={handleBatchPreview}
                  disabled={!selectedBatchId || previewing}
                  className="flex items-center gap-2 bg-indigo-600 text-white px-5 py-2 rounded-xl font-bold hover:bg-indigo-700 transition disabled:opacity-50 text-sm"
                >
                  {previewing ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Eye className="w-4 h-4" />}
                  {t('batch.previewBatchLabels')}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* â”€â”€ Step 2: Preview â”€â”€ */}
      {step === 'preview' && (
        <div className="space-y-4">
          <div className="bg-white rounded-xl border border-slate-200 p-4 flex items-center justify-between flex-wrap gap-3">
            <div className="flex items-center gap-3">
              <button onClick={() => setStep('select')} className="p-2 border border-slate-200 rounded-lg text-slate-600 hover:bg-slate-50 transition">
                <ArrowRight className="w-4 h-4" />
              </button>
              <div>
                <p className="font-bold text-slate-900">{t('preview.readyCount', { count: orderedPreviewRolls.length })}</p>
                {template && (
                  <p className="text-xs text-slate-500">{t('preview.templateInfo', { name: template.name, width: template.width_mm, height: template.height_mm })}</p>
                )}
              </div>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <div className="flex items-center gap-2 text-sm">
                <span className="text-slate-600">{t('preview.sizeLabel')}</span>
                <select value={pageSize} onChange={e => setPageSize(e.target.value as 'label' | 'A4' | 'A4_SHEET_6')} className={`${inputCls} py-1.5`}>
                  <option value="label">{t('pageSize.singleLabel')}</option>
                  <option value="A4">{t('pageSize.a4Multi')}</option>
                  <option value="A4_SHEET_6">{t('pageSize.a4Sheet6')}</option>
                </select>
              </div>
              <div className="flex items-center gap-2 text-sm">
                <button
                  type="button"
                  onClick={() => setShowPrintSortControls((value) => !value)}
                  className={`px-3 py-2 rounded-xl border font-bold transition ${
                    showPrintSortControls
                      ? 'bg-indigo-50 border-indigo-200 text-indigo-700'
                      : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  {t('common.printByFabric')}
                </button>
                {showPrintSortControls && (
                  <select
                    value={printSortBy}
                    onChange={(event) => setPrintSortBy(event.target.value as LabelPrintSortKey)}
                    className={`${inputCls} py-1.5`}
                    title={t('common.sortWithinFabricTitle')}
                  >
                    {getLabelPrintSortOptions().map((option) => (
                      <option key={option.value} value={option.value}>
                        {t('common.thenBySortLabel', { label: option.label })}
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <label className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm font-bold text-slate-700">
                عدد النسخ لكل لصاقة
                <input
                  type="number"
                  min={1}
                  max={10}
                  value={copiesPerLabel}
                  onChange={(e) => setCopiesPerLabel(Math.max(1, Math.min(10, Number(e.target.value) || 1)))}
                  className="w-16 rounded-lg border border-slate-300 px-2 py-1 text-center font-mono"
                  dir="ltr"
                />
              </label>
              <label className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm font-bold text-slate-700">
                العميل / الجهة
                <input
                  type="text"
                  value={destinationText}
                  maxLength={40}
                  onChange={(e) => setDestinationText(e.target.value)}
                  placeholder="يُطبع في خانة الملاحظة"
                  className="w-44 rounded-lg border border-slate-300 px-2 py-1 font-normal"
                />
              </label>

              <button
                type="button"
                onClick={() => setShowBrandLogo((value) => !value)}
                className={`flex items-center gap-2 px-4 py-2 rounded-xl font-bold border text-sm transition ${
                  showBrandLogo
                    ? 'bg-slate-900 text-white border-slate-900 hover:bg-slate-800'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }`}
              >
                {showBrandLogo ? t('preview.hideLogo') : t('preview.showLogo')}
              </button>

              {/* Silent print button â€” Electron only, requires default printer */}
              {canSilent && (
                <button
                  onClick={handleSilentPrint}
                  disabled={printing}
                  className="flex items-center gap-2 bg-emerald-600 text-white px-5 py-2 rounded-xl font-bold hover:bg-emerald-700 transition disabled:opacity-50 text-sm"
                >
                  {printing
                    ? <RefreshCw className="w-4 h-4 animate-spin" />
                    : <VolumeX className="w-4 h-4" />}
                  {printing ? t('common.printing') : t('preview.silentPrintButton')}
                </button>
              )}

              {/* Silent possible but no printer */}
              {isElectronRenderer() && !canSilent && settings?.silentLabelPrintingEnabled && !settings?.defaultLabelPrinterName && (
                <span className="flex items-center gap-1.5 text-xs text-amber-700 bg-amber-50 border border-amber-200 px-2 py-1 rounded-xl">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  {t('preview.noDefaultPrinterWarning')}
                  <Link to="/settings?tab=desktop" className="underline font-bold">{t('common.settingsLink')}</Link>
                </span>
              )}

              {/* Standard print button */}
              <button
                onClick={handleBrowserPrint}
                disabled={printing}
                className="flex items-center gap-2 bg-indigo-600 text-white px-5 py-2 rounded-xl font-bold hover:bg-indigo-700 transition disabled:opacity-50 text-sm"
              >
                {printing
                  ? <RefreshCw className="w-4 h-4 animate-spin" />
                  : <Printer className="w-4 h-4" />}
                {printing ? t('common.printing') : isElectronRenderer() ? t('preview.printViaWindows') : t('common.printButton')}
              </button>

              <button
                onClick={handlePdfExport}
                disabled={exportingPdf}
                className="flex items-center gap-2 border border-slate-200 text-slate-700 px-4 py-2 rounded-xl font-bold hover:bg-slate-50 transition disabled:opacity-50 text-sm"
              >
                {exportingPdf
                  ? <RefreshCw className="w-4 h-4 animate-spin" />
                  : <FileDown className="w-4 h-4" />}
                {isElectronRenderer() ? t('common.exportPdf') : t('preview.exportPdfPreview')}
              </button>
              <ExportExcelButton onExport={handleExcelExport} disabled={!previewRolls.length} className="flex items-center gap-2 border border-emerald-600 text-emerald-700 px-4 py-2 rounded-xl font-bold hover:bg-emerald-50 transition disabled:opacity-50 text-sm" />
            </div>
          </div>

          {previewError && (
            <div className="bg-rose-50 border border-rose-200 text-rose-700 rounded-xl p-4 font-bold text-sm">{previewError}</div>
          )}

          {/* Labels preview — rendered directly from the exact buildPrintDocument HTML sent to print */}
          <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_300px] gap-4 items-start">
            <div className="bg-slate-100 rounded-xl border border-slate-200 p-3 space-y-2 overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-600 px-1">
                <span className="font-bold text-slate-800">معاينة مستند الطباعة الفعلي</span>
                <span className="font-mono" dir="ltr">
                  {pageSize === 'A4_SHEET_6'
                    ? 'A4 (2×3 = 6)'
                    : pageSize === 'A4'
                      ? 'A4'
                      : `${effectiveWidthMm}mm × ${effectiveHeightMm}mm`}
                </span>
              </div>
              <div className="rounded-lg border border-slate-300 bg-white overflow-auto">
                <iframe
                  title="labels-print-preview"
                  data-testid="labels-preview-iframe"
                  srcDoc={previewDocumentHtml}
                  className="w-full border-0 bg-white block"
                  style={{ minHeight: pageSize === 'label' ? '440px' : '640px', height: pageSize === 'label' ? '520px' : '720px' }}
                />
              </div>
            </div>

            <aside
              className="bg-white rounded-xl border border-slate-200 shadow-sm p-4 space-y-3"
              data-testid="labels-preview-summary"
            >
              <h4 className="text-sm font-black text-slate-900 border-b border-slate-100 pb-2">
                ملخص الطباعة
              </h4>
              <dl className="space-y-2.5 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 font-bold">المقاس</dt>
                  <dd className="font-mono font-bold text-slate-900 text-left" dir="ltr">
                    {effectiveWidthMm} × {effectiveHeightMm} mm
                  </dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 font-bold">القالب / الورق</dt>
                  <dd className="font-bold text-slate-800 text-left">{pageSizeDisplayLabel}</dd>
                </div>
                {template?.name && (
                  <div className="flex items-center justify-between gap-2">
                    <dt className="text-slate-500 font-bold">اسم القالب</dt>
                    <dd className="font-bold text-slate-700 text-left">{template.name}</dd>
                  </div>
                )}
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-slate-500 font-bold">الطابعة</dt>
                  <dd className="font-bold text-slate-900 text-left">{printerDisplayName}</dd>
                </div>
              </dl>

              <div className="rounded-xl border border-indigo-200 bg-indigo-50/70 p-3 space-y-1 text-center">
                <div className="text-[11px] font-bold text-indigo-700">
                  عدد الأتواب × النسخ = إجمالي اللصاقات
                </div>
                <div className="text-base font-black text-indigo-950 font-mono" data-testid="labels-total-formula">
                  {orderedPreviewRolls.length} × {effectiveCopies} = {printRolls.length}
                </div>
                <div className="text-[11px] text-indigo-700">
                  {orderedPreviewRolls.length} توب · {effectiveCopies} نسخة · {printRolls.length} لصاقة
                </div>
              </div>
            </aside>
          </div>
        </div>
      )}

      {/* â”€â”€ Step 3: Done â”€â”€ */}
      {step === 'done' && (
        <div className="bg-white rounded-xl border border-slate-200 p-8 text-center space-y-4">
          <div className={`w-16 h-16 rounded-full flex items-center justify-center mx-auto ${printSuccess ? 'bg-emerald-100' : 'bg-rose-100'}`}>
            {printSuccess
              ? <CheckCircle2 className="w-8 h-8 text-emerald-600" />
              : <XCircle className="w-8 h-8 text-rose-600" />}
          </div>
          <h3 className="text-xl font-bold text-slate-900">
            {printSuccess ? t('done.success') : t('done.failed')}
          </h3>
          <p className="text-slate-500 text-sm">
            {t('done.jobRecorded', { count: orderedPreviewRolls.length })}
          </p>
          <div className="flex justify-center gap-3 flex-wrap">
            <button
              onClick={() => { setStep('select'); setPreviewRolls([]); setSelectedIds(new Set()); setPrintJobId(null); setPrintSuccess(null); }}
              className="flex items-center gap-2 bg-indigo-600 text-white px-5 py-2.5 rounded-xl font-bold hover:bg-indigo-700 transition text-sm"
            >
              <Tags className="w-4 h-4" /> {t('done.newPrint')}
            </button>
            <Link to="/inventory/print-jobs" className="flex items-center gap-2 border border-slate-200 text-slate-700 px-5 py-2.5 rounded-xl font-bold hover:bg-slate-50 transition text-sm">
              <Printer className="w-4 h-4" /> {t('common.printLog')}
            </Link>
            <Link to="/inventory" className="flex items-center gap-2 border border-slate-200 text-slate-700 px-5 py-2.5 rounded-xl font-bold hover:bg-slate-50 transition text-sm">
              <Package className="w-4 h-4" /> {t('done.inventory')}
            </Link>
          </div>
        </div>
      )}

      {/* â”€â”€ Browser print confirm dialog (non-silent only) â”€â”€ */}
      {showConfirmDialog && (
        <PrintConfirmDialog
          rollCount={orderedPreviewRolls.length}
          onConfirm={confirmPrintSuccess}
          onFail={confirmPrintFail}
          onClose={() => setShowConfirmDialog(false)}
        />
      )}
    </div>
  );
};
