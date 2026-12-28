import { halfKey } from '../../lib/workspace/sideHalf';
import { byIdInPane } from '../../lib/workspace/tabContext';
import {CartelaRecovery} from '../../components/cartela/CartelaRecovery';
import { CartelaLifecycle,states } from '../../components/cartela/CartelaLifecycle';
import { commercialItemCode } from '../../lib/importDisplay';
import { exportRowsToExcel } from '../../lib/excelExport';
import { ExportExcelButton } from '../../components/common/ExportExcelButton';
import { fmtDateTime } from '../../lib/dateFormat';
import { CartelaWarehouseFilter } from '../../components/cartela/CartelaWarehouseFilter';
import { CartelaStockReconcileModal, REVIEW_META } from '../../components/cartela/CartelaStockReconcileModal';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  Eye,
  EyeOff,
  FileDown,
  Plus,
  Printer,
  RefreshCw,
  Save,
  ScrollText,
  Sparkles,
  Trash2,
  VolumeX,
  Pencil,
  Copy,
  List,
  Layers,
  Link2,
  Unlink,
} from 'lucide-react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  sanitizeManualCartelaSerialInput,
  validateManualCartelaSerial,
  CARTELA_SERIAL_MANUAL_MAX_LEN,
  CARTELA_SERIAL_AUTO_DIGITS,
} from '../../lib/cartelaSerial';
import {
  cartelaDtoToPayload,
  cartelaListLabel,
  createCartelaFiberType,
  generateCartelaLabel,
  fetchTreeColorSuggestions,
  fetchTreeColorSummary,
  fetchReconcileSummary,
  type ReconcileSummaryRow,
  type ReviewState,
  linkCartelaToTree,
  deleteCartelaFiberType,
  requestCartelaPrint,
  getCartelaLabel,
  getCartelaLinkSuggestions,
  type CartelaLinkSuggestion,
  listCartelaFiberTypes,
  listCartelaLabels,
  parseCompositionLines,
  updateCartelaLabel,
  CARTELA_PERCENT_OPTIONS,
  type CartelaFiberType,
  type CartelaLabelListItem,
  type CartelaLabelPayload,
  previewConvertCartelaToTree,
  convertCartelaToTree,
  type ConvertToTreePreview,
} from '../../lib/api/cartelaApi';
import { getCategoryTree, type ApiCategory } from '../../lib/api/fabricCategoriesApi';
import {
  getFabricItem,
  getFabricItemColors,
  listFabricItems,
  type ApiFabricItem,
  type ApiFabricItemColorOption,
} from '../../lib/api/fabricItemsApi';
import {
  CARTELA_CARE_SYMBOLS,
  compositionSum,
  validateCompositionLines,
  type CartelaCareSymbolId,
  type CartelaCompositionLine,
} from '../../lib/cartela/careSymbols';
import { getCareSymbolSvg } from '../../lib/cartela/careSymbolSvg';
import { generateQrSvg } from '../../lib/printing/qrGenerator';
import { CartelaRegistryTree } from '../../components/cartela/CartelaRegistryTree';
import {
  buildCartelaLabelHtml,
  buildCartelaLabelPreviewHtml,
  buildCartelaLabelsBatchHtml,
  cartelaQrPayload,
  CARTELA_HEIGHT_MM,
  CARTELA_WIDTH_MM,
  CARTELA_MIN_FONT_SIZE_PT,
  CARTELA_MAX_FONT_SIZE_PT,
  type CartelaLabelData,
} from '../../lib/printing/renderCartelaLabel';
import { ElectronPrintAdapter } from '../../lib/printing/electronPrintAdapter';
import { canUseSilentLabelPrinting, getPrintAdapter, isElectronRenderer } from '../../lib/printing/printAdapters';
import { useElectronSettings } from '../../lib/electron/useElectronSettings';
import { useToast } from '../../components/NonBlockingToast';
import { loadLastCartelaDefaults, saveLastCartelaDefaults } from '../../lib/cartela/cartelaDefaults';
import { CartelaTreeColorsModal, TaxonomyManagerModal } from '../../components/cartela/CartelaTreeColorsModal';
import { sortColorEntries } from '../../lib/cartela/colorCodeSort';
import { TAXONOMY_CHANGED_EVENT } from '../../lib/api/fabricCategoriesApi';
import { CartelaColorScanPanel, CartelaColorSwatchesPanel } from '../../components/cartela/CartelaColorPanels';
import {
  loadDefaultCartelaFontSizePt,
  saveDefaultCartelaFontSizePt,
} from '../../lib/cartela/cartelaFontSettings';
import { todayYmd } from '../../lib/businessDate';

/** قسم قابل للطي: مغلق افتراضياً مع ملخص مختصر للإعدادات المستخدمة. */
function Collapsible({ title, summary, testId, children }: { title: string; summary: string; testId?: string; children: React.ReactNode }) {
  return (
    <details className="group rounded-lg border border-slate-200 bg-slate-50" data-testid={testId}>
      <summary className="flex cursor-pointer list-none items-center justify-between gap-2 px-3 py-2 text-sm font-bold text-slate-800">
        <span>{title}</span><span className="text-xs font-normal text-slate-500">{summary} <span className="ms-1 text-indigo-600 group-open:hidden">▾</span><span className="ms-1 hidden text-indigo-600 group-open:inline">▴</span></span>
      </summary>
      <div className="space-y-2 border-t border-slate-200 bg-white p-3">{children}</div>
    </details>
  );
}

function CartelaPreviewFrame({ html }: { html: string }) {
  return (
    <div
      className="w-full overflow-hidden rounded-lg border border-slate-300 bg-white shadow-md"
      style={{ aspectRatio: `${CARTELA_WIDTH_MM} / ${CARTELA_HEIGHT_MM}` }}
    >
      <iframe
        title="cartela-preview"
        srcDoc={html}
        scrolling="no"
        className="block h-full w-full border-0 bg-white"
      />
    </div>
  );
}

type PrintMode = 'dialog' | 'silent' | 'pdf';
type CartelaTab = 'form' | 'registry';

const emptyCompositionLine = (): CartelaCompositionLine => ({
  percent: 0,
  fiberTypeId: null,
  fiberName: '',
});

const emptyPayload = (): CartelaLabelPayload => ({
  ...BASE_EMPTY_PAYLOAD(),
  ...loadLastCartelaDefaults(),
});

const BASE_EMPTY_PAYLOAD = (): CartelaLabelPayload => ({
  title: '',
  artCode: '',
  designNo: '',
  colour: '',
  widthValue: '',
  widthUnit: 'cm',
  widthToleranceEnabled: true,
  widthTolerancePercent: 3,
  weightValue: '',
  weightUnit: 'gr/m²',
  weightToleranceEnabled: true,
  weightTolerancePercent: 5,
  compositionLines: [emptyCompositionLine()],
  careSymbols: [],
  serialNo: '',
  showLogo: true,
  fontSizePt: loadDefaultCartelaFontSizePt(),
});

function activeCompositionLines(lines: CartelaCompositionLine[]): CartelaCompositionLine[] {
  return lines.filter((line) => line.percent > 0 && line.fiberName.trim());
}

/**
 * generate = توليد كارتيلة (النموذج)؛ library = مكتبة الكارتيلات (السجل: بحث ومعاينة وطباعة فردية وجماعية).
 * الفصل ملاحظة بشير: السجل خرج من صفحة التوليد إلى قائمة مستقلة.
 */
const LIB_STATE_KEY = halfKey('cartela.library.state.v1');
type LibState = { search?: string; fabricFilter?: string; codeFilter?: string; whFilter?: string[]; registryView?: 'tree' | 'table'; scrollTop?: number };
const readLibState = (): LibState => { try { return JSON.parse(sessionStorage.getItem(LIB_STATE_KEY) ?? '{}') as LibState; } catch { return {}; } };
const writeLibState = (patch: LibState) => { try { sessionStorage.setItem(LIB_STATE_KEY, JSON.stringify({ ...readLibState(), ...patch })); } catch { /* ignore */ } };

export const CartelaLabels: React.FC<{ mode?: 'generate' | 'library' }> = ({ mode = 'generate' }) => {
  const { t, i18n } = useTranslation('cartelaLabels');
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { showToast } = useToast();
  const { settings } = useElectronSettings();
  const canSilent = canUseSilentLabelPrinting({
    silentLabelPrintingEnabled: settings?.silentLabelPrintingEnabled,
    defaultLabelPrinterName: settings?.defaultLabelPrinterName,
  });

  const [savedDefaultFontSizePt, setSavedDefaultFontSizePt] = useState(loadDefaultCartelaFontSizePt);
  const [status,setStatus]=useState('active');
  const [allItems, setItems] = useState<CartelaLabelListItem[]>([]);
  // ملاحظة بشير: فلترة المكتبة حسب الخامة وحسب كود الخامة (الدسان) — تسري على الشجرة والجدول معاً.
  // المكتبة: البحث والفلاتر وطريقة العرض وموضع التمرير تُستعاد عند العودة من تعديل كارتيلة
  const savedLib = useMemo<LibState>(() => (mode === 'library' ? readLibState() : {}), [mode]);
  const [fabricFilter, setFabricFilter] = useState(savedLib.fabricFilter ?? '');
  const [codeFilter, setCodeFilter] = useState(savedLib.codeFilter ?? '');
  const fabricOptions = useMemo(
    () => [...new Set(allItems.map((i) => (i.title ?? '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ar')),
    [allItems],
  );
  const [reconcileModal, setReconcileModal] = useState<{ cartelaId: string } | null>(null);
  const [reviewRows, setReviewRows] = useState<Record<string, ReconcileSummaryRow>>({});
  const [reviewFilter, setReviewFilter] = useState<'' | ReviewState>('');
  const codeOptions = useMemo(
    () => [...new Set(allItems.filter((i) => !fabricFilter || (i.title ?? '').trim() === fabricFilter).map((i) => (i.art_code ?? '').trim()).filter(Boolean))].sort(),
    [allItems, fabricFilter],
  );
  const items = useMemo(
    () => allItems.filter((i) => (!fabricFilter || (i.title ?? '').trim() === fabricFilter) && (!codeFilter || (i.art_code ?? '').trim() === codeFilter) && (!reviewFilter || (reviewRows[i.id]?.state ?? 'NOT_REVIEWED') === reviewFilter)),
    [allItems, fabricFilter, codeFilter, reviewFilter, reviewRows],
  );
  // TASK 010 (بشير): الشجرة (خامة ← دسان ← ألوان) هي العرض الافتراضي؛ الجدول المسطح يبقى للتحديد الجماعي.
  const [registryView, setRegistryView] = useState<'tree' | 'table'>(savedLib.registryView ?? 'tree');
  const [listLoading, setListLoading] = useState(true);
  const [search, setSearch] = useState(savedLib.search ?? '');
  const [whFilter, setWhFilter] = useState<string[]>(savedLib.whFilter ?? []);
  useEffect(() => { if (mode === 'library') writeLibState({ search, fabricFilter, codeFilter, whFilter, registryView }); }, [mode, search, fabricFilter, codeFilter, whFilter, registryView]);
  const scrollRestored = useRef(false);
  useEffect(() => {
    if (mode !== 'library' || listLoading || scrollRestored.current || !savedLib.scrollTop) return;
    scrollRestored.current = true;
    window.setTimeout(() => window.scrollTo({ top: savedLib.scrollTop ?? 0 }), 50);
  }, [mode, listLoading, savedLib.scrollTop]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [form, setForm] = useState<CartelaLabelPayload>(emptyPayload());
  const [fiberTypes, setFiberTypes] = useState<CartelaFiberType[]>([]);
  const [newFiberName, setNewFiberName] = useState('');
  const [fiberSaving, setFiberSaving] = useState(false);
  const [qrSvg, setQrSvg] = useState('');
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState<PrintMode | null>(null);
  const [activeTab, setActiveTab] = useState<CartelaTab>(mode === 'library' ? 'registry' : 'form');
  const [registryPrintingId, setRegistryPrintingId] = useState<string | null>(null);
  const [registryPreview, setRegistryPreview] = useState<{ id: string; html: string } | null>(null);
  /** نافذة اقتراح الألوان الفرعية من الشجرة (واحدة لكل المسارات). تخطّيها يغلقها فقط ويبقى الزر الدائم. */
  const [treeModal, setTreeModal] = useState<{ cartelaId: string } | null>(null);
  /** نافذة «مطابقة مع المخزون» وحالات المراجعة بالمكتبة */
  /** كارتيلة رئيسية موجودة بنفس الخامة+الدسان (رفض 409 CARTELA_DUPLICATE من الخادم) */
  const [dupInfo, setDupInfo] = useState<{ id: string; serialNo: string; message: string } | null>(null);
  const reportSaveError = (e: unknown, fallback: string) => {
    const body = (e as { body?: { code?: string; existing?: { id?: string; serialNo?: string } } })?.body;
    if (body?.code === 'CARTELA_DUPLICATE' && body.existing?.id) {
      setDupInfo({ id: body.existing.id, serialNo: body.existing.serialNo ?? '', message: e instanceof Error ? e.message : '' });
      return;
    }
    showToast({ type: 'error', message: e instanceof Error ? e.message : fallback });
  };
  /** نافذة «إدارة التصنيفات والألوان» من شاشة الكارتيلة (شجرة /inventory/categories نفسها) */
  const [taxonomyOpen, setTaxonomyOpen] = useState(false);
  // عدد الألوان الجديدة المتاحة للكارتيلة المحددة (من شجرة التصنيفات الفعالة) — يُحدَّث فوراً عند أي تعديل بالتصنيفات
  const [treeCount, setTreeCount] = useState<{ cartelaId: string; available: number; inStock: number; matched: boolean; linked: boolean } | null>(null);
  const [pendingDismissed, setPendingDismissed] = useState<string | null>(null);
  const [colorsReload, setColorsReload] = useState(0);
  const [treeTick, setTreeTick] = useState(0);
  useEffect(() => {
    const h = () => setTreeTick((n) => n + 1);
    window.addEventListener(TAXONOMY_CHANGED_EVENT, h);
    return () => window.removeEventListener(TAXONOMY_CHANGED_EVENT, h);
  }, []);
  // رابط من التنبيهات: /cartela/library?cartela=<id>&suggest=1 يفتح نافذة اقتراح الألوان لتلك الكارتيلة مباشرة
  useEffect(() => {
    const c = searchParams.get('cartela');
    if (c && searchParams.get('suggest') === '1') setTreeModal({ cartelaId: c });
    if (c && searchParams.get('reconcile') === '1') setReconcileModal({ cartelaId: c });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // أعداد الألوان المتاحة لكل كارتيلة (المكتبة) — تتحدّث بعد أي إضافة أو تعديل بالتصنيفات
  const [suggestCounts, setSuggestCounts] = useState<Record<string, number>>({});
  useEffect(() => {
    let cancelled = false;
    fetchTreeColorSummary()
      .then((rows) => { if (!cancelled) setSuggestCounts(Object.fromEntries(rows.map((r) => [r.cartelaId, r.available]))); })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [treeTick]);
  useEffect(() => {
    let cancelled = false;
    fetchReconcileSummary().then((rows) => { if (!cancelled) setReviewRows(Object.fromEntries(rows.map((r) => [r.cartelaId, r]))); }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [treeTick]);
  useEffect(() => {
    if (!selectedId) { setTreeCount(null); return; }
    let cancelled = false;
    fetchTreeColorSuggestions(selectedId)
      .then((d) => { if (!cancelled) setTreeCount({ cartelaId: selectedId, available: d.candidates.length, inStock: d.candidates.filter((c) => c.source === 'STOCK').length, matched: d.treeMatched, linked: d.linked }); })
      .catch(() => { if (!cancelled) setTreeCount(null); });
    return () => { cancelled = true; };
  }, [selectedId, treeTick]);
  const [selectedCartelaIds, setSelectedCartelaIds] = useState<Set<string>>(new Set());
  const [bulkBusy, setBulkBusy] = useState<PrintMode | null>(null);
  /** إخفاء شعار CLOTEX عند الطباعة من السجل (جماعية/مفردة) — يُحفظ على هذا الجهاز. */
  const [hideLogoOnPrint, setHideLogoOnPrint] = useState<boolean>(() => { try { return localStorage.getItem('clotex.cartela.hideLogoOnPrint') === '1'; } catch { return false; } });
  const toggleHideLogoOnPrint = () => setHideLogoOnPrint((v) => { const n = !v; try { localStorage.setItem('clotex.cartela.hideLogoOnPrint', n ? '1' : '0'); } catch { /* noop */ } return n; });
  /** معاينة الطباعة الجماعية قبل الإرسال (ملاحظة بشير). */
  const [bulkPreview, setBulkPreview] = useState<{ html: string; previews: { id: string; title: string; html: string }[] } | null>(null);

  // ربط الكارتيله الجديدة بخامة حقيقية موجودة بالنظام — بدل نص كود تصميم حر.
  const [cartelaMode, setCartelaMode] = useState<'linked' | 'external'>('linked');
  /** نوع الخارجية عند الإنشاء: يجب اختياره صراحةً (لا افتراضي) */
  const [externalKind, setExternalKind] = useState<'TREE' | 'STANDALONE' | null>(null);
  type TreePick = { level2Id: string; material: string; dsan: string; materialCode: string; dsanCode: string; colours: { name: string; code: string }[] };
  const [treePick, setTreePick] = useState<TreePick | null>(null);
  const [treeQuery, setTreeQuery] = useState('');
  const [treeOptions, setTreeOptions] = useState<TreePick[]>([]);
  useEffect(() => {
    if (externalKind !== 'TREE' || treeOptions.length > 0) return;
    let on = true;
    getCategoryTree('FINISHED').then((tree: ApiCategory[]) => {
      if (!on) return;
      const act = (l?: ApiCategory[]) => (l ?? []).filter((c) => c.is_active !== false);
      const out: TreePick[] = [];
      for (const m of act(tree)) for (const d of act(m.children)) {
        const colours: { name: string; code: string }[] = [];
        for (const c3 of act(d.children)) { const codes = act(c3.children); if (codes.length === 0) colours.push({ name: c3.name || c3.code, code: '' }); for (const c4 of codes) colours.push({ name: c3.name || c3.code, code: c4.code || c4.name }); }
        out.push({ level2Id: d.id, material: m.name || m.code, dsan: d.name || d.code, materialCode: m.code ?? '', dsanCode: d.code ?? '', colours });
      }
      setTreeOptions(out);
    }).catch(() => { if (on) setTreeOptions([]); });
    return () => { on = false; };
  }, [externalKind, treeOptions.length]);
  const treeMatches = useMemo(() => {
    const q = treeQuery.trim().toLowerCase();
    if (!q) return [] as TreePick[];
    const squash = (x: string) => x.replace(/[\s\-_/.]+/g, '');
    const qs = squash(q);
    return treeOptions.filter((o) => {
      const hay = `${o.material} ${o.materialCode} ${o.dsan} ${o.dsanCode} ${o.colours.map((c) => `${c.code} ${c.name}`).join(' ')}`.toLowerCase();
      return hay.includes(q) || (qs.length > 0 && squash(hay).includes(qs));
    }).slice(0, 50);
  }, [treeOptions, treeQuery]);
  const [selectedKind, setSelectedKind] = useState<'TREE' | 'STANDALONE' | null>(null);
  const [convertPv, setConvertPv] = useState<ConvertToTreePreview | null>(null);
  const [convertBusy, setConvertBusy] = useState(false);
  const [itemQuery, setItemQuery] = useState('');
  const [itemSearching, setItemSearching] = useState(false);
  const [itemResults, setItemResults] = useState<ApiFabricItem[]>([]);
  const [selectedFabricItem, setSelectedFabricItem] = useState<ApiFabricItem | null>(null);
  const [itemColorsLoading, setItemColorsLoading] = useState(false);
  const [itemColors, setItemColors] = useState<ApiFabricItemColorOption[]>([]);
  const [selectedColorId, setSelectedColorId] = useState<string>('');
  const [linkedItemLabel, setLinkedItemLabel] = useState<string | null>(null);
  const [missingCompositionNotice, setMissingCompositionNotice] = useState(false);
  /** تنبيه: كارتيلات خارجية لها صنف مطابق في المخزون ولم تُربط به بعد. */
  const [linkSuggestions, setLinkSuggestions] = useState<CartelaLinkSuggestion[]>([]);
  const refreshLinkSuggestions = React.useCallback(() => { void getCartelaLinkSuggestions().then(setLinkSuggestions).catch(() => setLinkSuggestions([])); }, []);
  React.useEffect(() => { refreshLinkSuggestions(); }, [refreshLinkSuggestions, selectedId]);

  const labelData: CartelaLabelData = useMemo(
    () => ({
      artCode: form.artCode,
      designNo: form.designNo,
      colour: form.colour,
      widthValue: form.widthValue,
      widthUnit: form.widthUnit,
      widthToleranceEnabled: form.widthToleranceEnabled,
      widthTolerancePercent: form.widthTolerancePercent,
      weightValue: form.weightValue,
      weightUnit: form.weightUnit,
      weightToleranceEnabled: form.weightToleranceEnabled,
      weightTolerancePercent: form.weightTolerancePercent,
      compositionLines: activeCompositionLines(form.compositionLines),
      careSymbols: form.careSymbols,
      serialNo: form.serialNo,
      showLogo: form.showLogo,
      fontSizePt: form.fontSizePt,
      qrSvg,
    }),
    [form, qrSvg],
  );

  const previewHtml = useMemo(() => buildCartelaLabelPreviewHtml(labelData), [labelData]);

  const compositionTotal = compositionSum(activeCompositionLines(form.compositionLines));
  const compositionError = validateCompositionLines(activeCompositionLines(form.compositionLines));

  // لوحة اختيار الخامة تظهر عند الإنشاء بنمط "مرتبطة بالمخزون"، أو عند تعديل
  // كارتيله خارجية غير مرتبطة بعد (لإمكانية ربطها رجعياً بخامة أضيفت لاحقاً).
  const showLinkPanel = !selectedId && cartelaMode === 'linked';

  const loadFiberTypes = async () => {
    try {
      const rows = await listCartelaFiberTypes();
      setFiberTypes(rows);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('toast.loadFiberTypesFailed') });
    }
  };

  const loadList = async () => {
    setListLoading(true);
    try {
      const rows = await listCartelaLabels(search, whFilter,status);
      setItems(rows);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('toast.loadListFailed') });
    } finally {
      setListLoading(false);
    }
  };

  useEffect(() => {
    void loadList();
    setSelectedCartelaIds(new Set());
    void loadFiberTypes();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  useEffect(() => {
    void loadList();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [whFilter]);

  const searchMountedRef = useRef(false);
  useEffect(() => {
    if (!searchMountedRef.current) {
      searchMountedRef.current = true;
      return;
    }
    const timer = window.setTimeout(() => {
      void loadList();
    }, 250);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  useEffect(() => {
    let cancelled = false;
    void generateQrSvg(cartelaQrPayload(form), { size: 96, margin: 2 }).then((svg) => {
      if (!cancelled) setQrSvg(svg);
    });
    return () => {
      cancelled = true;
    };
  }, [form.artCode, form.designNo, form.serialNo]);

  const patchForm = (patch: Partial<CartelaLabelPayload>) => {
    setForm((current) => ({ ...current, ...patch }));
  };

  const patchCompositionLine = (index: number, patch: Partial<CartelaCompositionLine>) => {
    setForm((current) => ({
      ...current,
      compositionLines: current.compositionLines.map((line, i) => (i === index ? { ...line, ...patch } : line)),
    }));
  };

  const addCompositionLine = () => {
    if (form.compositionLines.length >= 5) return;
    patchForm({ compositionLines: [...form.compositionLines, emptyCompositionLine()] });
  };

  const removeCompositionLine = (index: number) => {
    if (form.compositionLines.length <= 1) {
      patchForm({ compositionLines: [emptyCompositionLine()] });
      return;
    }
    patchForm({ compositionLines: form.compositionLines.filter((_, i) => i !== index) });
  };

  const toggleCareSymbol = (id: CartelaCareSymbolId) => {
    setForm((current) => ({
      ...current,
      careSymbols: current.careSymbols.includes(id)
        ? current.careSymbols.filter((sym) => sym !== id)
        : [...current.careSymbols, id],
    }));
  };

  useEffect(() => {
    const q = itemQuery.trim();
    if (selectedFabricItem || q.length < 2) {
      setItemResults([]);
      return;
    }
    setItemSearching(true);
    const timer = window.setTimeout(() => {
      // الربط مع شجرة التصنيفات لا يشترط مخزوناً (قد تُجهَّز الكارتيلة قبل وصول البضاعة)؛ الخام يُستبعد (الكارتيلة للجاهز)
      listFabricItems({ search: q, status: 'active', pageSize: 30 })
        .then((res) => setItemResults(res.data.filter((i) => (i as { fabric_stage?: string | null }).fabric_stage !== 'RAW')))
        .catch(() => setItemResults([]))
        .finally(() => setItemSearching(false));
    }, 280);
    return () => window.clearTimeout(timer);
  }, [itemQuery, selectedFabricItem]);

  /** يسحب مواصفات الكارتيله من سجل الخامة نفسه. ART CODE من اسم الخامة
   * المسجَّل بالمخزون، وDESIGN NO من كودها الداخلي (design_code/design_no
   * الخاصان بالكارتيلة إن وُجدا بسجل الخامة لهما الأولوية، نادراً ما يُعبّآن) —
   * بطلب المدير بشير مباشرة، كي لا تظهر الحقول فاضية لخامة مسجَّلة باسم وكود
   * واضحين. تبقى الحقول قابلة للتعديل اليدوي بعد التعبئة كبقية نماذج المشروع. */
  const applyFabricItemSpecs = (item: ApiFabricItem) => {
    const lines = parseCompositionLines(item.composition_lines);
    setMissingCompositionNotice(lines.length === 0);
    setForm((current) => ({
      ...current,
      title: item.name || current.title,
      artCode: item.design_code || item.name || '',
      designNo: item.design_no || commercialItemCode(item as { internal_code?: string | null; supplier_code?: string | null }),
      compositionLines: lines.length ? lines : current.compositionLines,
      careSymbols: item.care_symbols?.length ? (item.care_symbols as CartelaCareSymbolId[]) : current.careSymbols,
      widthValue: item.width_value || current.widthValue,
      widthUnit: item.width_unit || current.widthUnit,
      widthToleranceEnabled: item.width_tolerance_enabled ?? current.widthToleranceEnabled,
      // numeric(5,2) بقاعدة البيانات تعود كنص عبر pg (مثل "3.00") — يجب تحويلها
      // لرقم صراحة، وإلا يرفضها مخطط توليد الكارتيله (يشترط number لا string).
      widthTolerancePercent: item.width_tolerance_percent != null
        ? Number(item.width_tolerance_percent)
        : current.widthTolerancePercent,
      weightValue: item.weight_value || current.weightValue,
      weightUnit: item.weight_unit || current.weightUnit,
      weightToleranceEnabled: item.weight_tolerance_enabled ?? current.weightToleranceEnabled,
      weightTolerancePercent: item.weight_tolerance_percent != null
        ? Number(item.weight_tolerance_percent)
        : current.weightTolerancePercent,
    }));
  };

  const handlePickFabricItem = async (item: ApiFabricItem) => {
    setItemQuery(item.name);
    setItemResults([]);
    setSelectedColorId('');
    try {
      const full = await getFabricItem(item.id);
      setSelectedFabricItem(full);
      applyFabricItemSpecs(full);
      setItemColorsLoading(true);
      // ألوان الخامة الفعلية — من الأتواب الموجودة بالمستودع، وليس حصراً من
      // فاريانتات مسجّلة مسبقاً (قد يكون اللون موجوداً على أتواب بلا فاريانت).
      const colors = await getFabricItemColors(full.id);
      setItemColors(colors);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('toast.loadOneFailed') });
    } finally {
      setItemColorsLoading(false);
    }
  };

  const handlePickColor = (colorId: string) => {
    setSelectedColorId(colorId);
    const color = itemColors.find((c) => c.color_id === colorId);
    if (color) {
      patchForm({ colour: color.name_ar || color.color_code || form.colour });
    }
  };

  const clearFabricItemSelection = () => {
    setSelectedFabricItem(null);
    setItemColors([]);
    setSelectedColorId('');
    setItemQuery('');
    setItemResults([]);
    setMissingCompositionNotice(false);
  };

  const handleAddFiberType = async () => {
    const name = newFiberName.trim();
    if (!name) {
      showToast({ type: 'warning', message: t('toast.fiberNameRequired') });
      return;
    }
    setFiberSaving(true);
    try {
      await createCartelaFiberType(name);
      setNewFiberName('');
      await loadFiberTypes();
      showToast({ type: 'success', message: t('toast.fiberAdded') });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('toast.addFiberFailed') });
    } finally {
      setFiberSaving(false);
    }
  };

  const handleDeleteFiberType = async (id: string) => {
    if (!window.confirm(t('confirm.deleteFiberType'))) return;
    try {
      await deleteCartelaFiberType(id);
      await loadFiberTypes();
      showToast({ type: 'success', message: t('toast.deleted') });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('toast.deleteFailed') });
    }
  };

  const buildSavePayload = (): CartelaLabelPayload => ({
    ...form,
    compositionLines: activeCompositionLines(form.compositionLines),
  });

  const validateBeforeSave = (): string | null => {
    const serialError = validateManualCartelaSerial(form.serialNo);
    if (serialError) return serialError;
    const active = activeCompositionLines(form.compositionLines);
    return validateCompositionLines(active);
  };

  const payloadToLabelData = (payload: CartelaLabelPayload, qr: string): CartelaLabelData => ({
    artCode: payload.artCode,
    designNo: payload.designNo,
    colour: payload.colour,
    widthValue: payload.widthValue,
    widthUnit: payload.widthUnit,
    widthToleranceEnabled: payload.widthToleranceEnabled,
    widthTolerancePercent: payload.widthTolerancePercent,
    weightValue: payload.weightValue,
    weightUnit: payload.weightUnit,
    weightToleranceEnabled: payload.weightToleranceEnabled,
    weightTolerancePercent: payload.weightTolerancePercent,
    compositionLines: payload.compositionLines,
    careSymbols: payload.careSymbols,
    serialNo: payload.serialNo,
    showLogo: payload.showLogo,
    fontSizePt: payload.fontSizePt,
    qrSvg: qr,
  });

  /** آخر حالة محفوظة/محمَّلة للنموذج — لتنبيه التعديلات غير المحفوظة عند «إنشاء كارتيلة جديدة» */
  const lastSavedJson = React.useRef<string>(JSON.stringify(form));
  const applyLoadedForm = (p: CartelaLabelPayload) => { setForm(p); lastSavedJson.current = JSON.stringify(p); };

  /** إنشاء كارتيلة جديدة فارغة: يُحتفظ بالإعدادات الافتراضية المحفوظة فقط (لا خامة/دسان/ألوان/تسلسلي/باركودات) */
  const startNewBlank = () => {
    if (JSON.stringify(form) !== lastSavedJson.current && !window.confirm('توجد تعديلات غير محفوظة في هذه الكارتيلة. إنشاء كارتيلة جديدة سيتجاهلها. متابعة؟')) return;
    startNew();
  };

  const startNew = () => {
    setSelectedId(null);
    applyLoadedForm(emptyPayload());
    setActiveTab('form');
    setCartelaMode('linked');
    clearFabricItemSelection();
    setLinkedItemLabel(null);
  };

  const printHtml = async (html: string, mode: PrintMode, fileStem: string) => {
    if (mode === 'pdf') {
      if (!isElectronRenderer()) {
        showToast({ type: 'warning', message: t('toast.pdfWindowsOnly') });
        return;
      }
      const adapter = new ElectronPrintAdapter();
      const result = await adapter.exportToPdf(html, {
        pageSize: 'ROLL_LABEL',
        widthMm: CARTELA_WIDTH_MM,
        heightMm: CARTELA_HEIGHT_MM,
        defaultFileName: `${fileStem}.pdf`,
      });
      showToast({
        type: result.ok ? 'success' : 'error',
        message: result.ok ? t('toast.pdfExported') : result.error || t('toast.pdfExportFailed'),
      });
      return;
    }

    const adapter = getPrintAdapter();
    const result = await adapter.print(html, {
      pageSize: 'label',
      widthMm: CARTELA_WIDTH_MM,
      heightMm: CARTELA_HEIGHT_MM,
      copies: 1,
      silent: mode === 'silent',
      printerName: mode === 'silent' ? settings?.defaultLabelPrinterName || undefined : undefined,
    });
    showToast({
      type: result.ok ? 'success' : 'error',
      message: result.ok
        ? (fileStem.startsWith('cartela-batch-') ? t('toast.batchPrintSent') : t('toast.printSent'))
        : result.error || t('toast.printFailed'),
    });
  };

  const printPayload = async (payload: CartelaLabelPayload, mode: PrintMode) => {
    const active = payload.compositionLines;
    const validationError = validateCompositionLines(active);
    if (active.length > 0 && validationError) {
      showToast({ type: 'warning', message: validationError });
      return;
    }
    const qr = await generateQrSvg(cartelaQrPayload(payload), { size: 96, margin: 2 });
    const html = buildCartelaLabelHtml(payloadToLabelData(payload, qr));
    await printHtml(html, mode, `cartela-${payload.serialNo || 'label'}`);
  };

  const scrollToColorsPanel = () => {
    setTimeout(() => {
      byIdInPane('cartela-colors-panel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 250);
  };

  const loadOne = async (id: string, switchToForm = true) => {
    try {
      const row = await getCartelaLabel(id);
      setSelectedId(id);
      setSelectedKind(row.external_kind ?? null);
      applyLoadedForm(cartelaDtoToPayload(row));
      saveLastCartelaDefaults(cartelaDtoToPayload(row));
      clearFabricItemSelection();
      if (row.fabric_item_id) {
        try {
          const item = await getFabricItem(row.fabric_item_id);
          setLinkedItemLabel(`${item.name} (${commercialItemCode(item)})`);
        } catch {
          setLinkedItemLabel(null);
        }
      } else {
        setLinkedItemLabel(null);
      }
      if (switchToForm) setActiveTab('form');
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('toast.loadOneFailed') });
    }
  };

  const handleGenerate = async () => {
    if (selectedId) {
      showToast({ type: 'warning', message: t('toast.useNewForGenerate') });
      return;
    }
    if (cartelaMode === 'linked' && !selectedFabricItem) {
      showToast({ type: 'warning', message: t('form.linkItemRequired') });
      return;
    }
    if (cartelaMode === 'external' && !externalKind) {
      showToast({ type: 'warning', message: 'اختر نوع الكارتيلة الخارجية: مرتبطة بشجرة التصنيفات أو مستقلة' });
      return;
    }
    if (cartelaMode === 'external' && externalKind === 'TREE' && !treePick) {
      showToast({ type: 'warning', message: 'ابحث عن الخامة أو الدسان واختره من شجرة التصنيفات' });
      return;
    }
    if (cartelaMode === 'linked' && activeCompositionLines(form.compositionLines).length === 0) {
      showToast({ type: 'warning', message: t('form.compositionRequiredForLinked') });
      return;
    }
    const validationError = validateBeforeSave();
    if (validationError) {
      showToast({ type: 'warning', message: validationError });
      return;
    }

    setSaving(true);
    try {
      const row = await generateCartelaLabel({
        ...buildSavePayload(),
        serialNo: form.serialNo.trim(),
        fabricItemId: selectedFabricItem?.id ?? null,
        fabricColorId: selectedColorId || null,
        externalKind: cartelaMode === 'external' ? externalKind : null,
        treeLevel2Id: cartelaMode === 'external' && externalKind === 'TREE' ? treePick?.level2Id ?? null : null,
      });
      setSelectedId(row.id);
      setSelectedKind(row.external_kind ?? null);
      applyLoadedForm(cartelaDtoToPayload(row));
      setLinkedItemLabel(selectedFabricItem ? `${selectedFabricItem.name} (${commercialItemCode(selectedFabricItem)})` : null);
      await loadList();
      showToast({
        type: 'success',
        message: t('toast.generated', {
          suffix: row.serial_no ? t('toast.generatedSerialSuffix', { serial: row.serial_no }) : '',
        }),
      });
      scrollToColorsPanel();
      if (row.fabric_item_id) {
        try {
          const sug = await fetchTreeColorSuggestions(row.id);
          if (sug.candidates.length > 0) setTreeModal({ cartelaId: row.id });
        } catch {
          /* الاقتراح اختياري؛ فشل جلبه لا يُفشل الإنشاء (الزر الدائم متاح) */
        }
      }
    } catch (e) {
      reportSaveError(e, t('toast.generateFailed'));
    } finally {
      setSaving(false);
    }
  };

  /** من تنبيه الربط: يربط الكارتيلة الخارجية بصنفها ثم يعرض اقتراح الألوان الفرعية نفسه الذي يظهر بعد التوليد أول مرة. */
  const linkAndReviewColors = async (sug: CartelaLinkSuggestion) => {
    try {
      let linked;
      if (sug.item_id) {
        const row = await getCartelaLabel(sug.cartela_id);
        linked = await updateCartelaLabel(sug.cartela_id, { ...cartelaDtoToPayload(row), fabricItemId: sug.item_id, fabricColorId: null });
      } else {
        // لا صنف مخزون بعد: ربط بالتصنيف المطابق تماماً (الخامة + الدسان) بعد تحقق الخادم — بلا مخزون وهمي
        await linkCartelaToTree(sug.cartela_id);
        linked = await getCartelaLabel(sug.cartela_id);
      }
      await loadOne(linked.id);
      await loadList();
      setLinkSuggestions((cur) => cur.filter((x) => x.cartela_id !== sug.cartela_id));
      setTreeModal({ cartelaId: linked.id });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('toast.generateFailed') });
    }
  };


  const handleSaveUpdate = async () => {
    if (!selectedId) {
      showToast({ type: 'warning', message: t('toast.noSavedForEdit') });
      return;
    }
    const validationError = validateBeforeSave();
    if (validationError) {
      showToast({ type: 'warning', message: validationError });
      return;
    }

    setSaving(true);
    try {
      const row = await updateCartelaLabel(selectedId, {
        ...buildSavePayload(),
        fabricItemId: selectedFabricItem?.id ?? null,
        fabricColorId: selectedColorId || null,
      });
      applyLoadedForm(cartelaDtoToPayload(row));
      saveLastCartelaDefaults(cartelaDtoToPayload(row));
      if (row.fabric_item_id && !linkedItemLabel) {
        setLinkedItemLabel(selectedFabricItem ? `${selectedFabricItem.name} (${commercialItemCode(selectedFabricItem)})` : null);
        clearFabricItemSelection();
      }
      await loadList();
      showToast({ type: 'success', message: t('toast.updateSaved') });
      scrollToColorsPanel();
    } catch (e) {
      reportSaveError(e, t('toast.updateSaveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const handleSaveAsNew = async () => {
    const validationError = validateBeforeSave();
    if (validationError) {
      showToast({ type: 'warning', message: validationError });
      return;
    }

    setSaving(true);
    try {
      const row = await generateCartelaLabel({ ...buildSavePayload(), serialNo: '' });
      setSelectedId(row.id);
      applyLoadedForm(cartelaDtoToPayload(row));
      saveLastCartelaDefaults(cartelaDtoToPayload(row));
      await loadList();
      showToast({
        type: 'success',
        message: t('toast.savedAsNew', {
          suffix: row.serial_no ? t('toast.savedAsNewSuffix', { serial: row.serial_no }) : '',
        }),
      });
    } catch (e) {
      reportSaveError(e, t('toast.saveAsNewFailed'));
    } finally {
      setSaving(false);
    }
  };

  const runPrint = async (mode: PrintMode) => {
    setBusy(mode);
    try {
      if(!selectedId) throw new Error('احفظ الكارتيلة أولاً لإصدار رقم دائم');
      await requestCartelaPrint(selectedId);
      await printPayload(buildSavePayload(), mode);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('toast.printError') });
    } finally {
      setBusy(null);
    }
  };

  /** معاينة ستيكر الكارتيلة (80×50) قبل الطباعة من الشجرة. */
  const handleRegistryPreview = async (id: string) => {
    try {
      const data = await prepareCartelaLabelData(id);
      setRegistryPreview({ id, html: buildCartelaLabelPreviewHtml(data) });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('toast.printFailedGeneric') });
    }
  };

  const handleRegistryPrint = async (id: string) => {
    setRegistryPrintingId(id);
    try {
      const row = await getCartelaLabel(id);
      const payload = cartelaDtoToPayload(row);
      await requestCartelaPrint(id);
      await printPayload(
        { ...payload, compositionLines: activeCompositionLines(payload.compositionLines) },
        'dialog',
      );
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('toast.printFailedGeneric') });
    } finally {
      setRegistryPrintingId(null);
    }
  };

  const toggleCartelaSelection = (id: string) => {
    setSelectedCartelaIds((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllVisibleCartelas = () => {
    if (!items.length) return;
    setSelectedCartelaIds((current) => {
      const allSelected = items.every((item) => current.has(item.id));
      if (allSelected) return new Set();
      return new Set(items.map((item) => item.id));
    });
  };

  const prepareCartelaLabelData = async (id: string): Promise<CartelaLabelData> => {
    const row = await getCartelaLabel(id);
    const payload = cartelaDtoToPayload(row);
    const active = activeCompositionLines(payload.compositionLines);
    const validationError = validateCompositionLines(active);
    if (active.length > 0 && validationError) {
      throw new Error(`${cartelaListLabel(row)}: ${validationError}`);
    }
    const qr = await generateQrSvg(cartelaQrPayload(payload), { size: 96, margin: 2 });
    return payloadToLabelData({ ...payload, compositionLines: active, showLogo: payload.showLogo && !hideLogoOnPrint }, qr);
  };

  const handleBulkPrint = async (mode: PrintMode) => {
    if (selectedCartelaIds.size === 0) {
      showToast({ type: 'warning', message: t('toast.selectAtLeastOne') });
      return;
    }

    const orderedIds = items.filter((item) => selectedCartelaIds.has(item.id)).map((item) => item.id);
    setBulkBusy(mode);
    try {
      const labelDataList: CartelaLabelData[] = [];
      for (const id of orderedIds) {
        labelDataList.push(await prepareCartelaLabelData(id));
      }
      const html = buildCartelaLabelsBatchHtml(labelDataList);
      await Promise.all(orderedIds.map(id=>requestCartelaPrint(id)));
      await printHtml(html, mode, `cartela-batch-${todayYmd()}`);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('toast.batchPrintFailed') });
    } finally {
      setBulkBusy(null);
    }
  };

  /** من المكتبة: التعديل يفتح صفحة التوليد بالكارتيلة المختارة. */
  const openForEdit = (id: string) => {
    if (mode === 'library') {
      writeLibState({ scrollTop: window.scrollY });
      navigate(`/cartela?id=${id}`);
    }
    else void loadOne(id);
  };

  useEffect(() => {
    const id = searchParams.get('id');
    if (mode === 'generate' && id) void loadOne(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** يبني معاينة كل اللصاقات المحددة (بالترتيب) ثم يعرضها قبل الطباعة الجماعية. */
  const handleBulkPreview = async () => {
    if (selectedCartelaIds.size === 0) {
      showToast({ type: 'warning', message: t('toast.selectAtLeastOne') });
      return;
    }
    const picked = items.filter((item) => selectedCartelaIds.has(item.id));
    setBulkBusy('dialog');
    try {
      const data: CartelaLabelData[] = [];
      for (const item of picked) data.push(await prepareCartelaLabelData(item.id));
      setBulkPreview({
        html: buildCartelaLabelsBatchHtml(data),
        previews: data.map((d, i) => ({ id: picked[i].id, title: cartelaListLabel(picked[i]), html: buildCartelaLabelPreviewHtml(d) })),
      });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('toast.batchPrintFailed') });
    } finally {
      setBulkBusy(null);
    }
  };

  const inputCls =
    'w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500';

  return (
    <div className="max-w-[1800px] mx-auto space-y-3 pb-28" dir="rtl">
      {linkSuggestions.length > 0 && (
        <details className="rounded-xl border border-amber-300 bg-amber-50 px-3 py-2" role="alert" data-testid="link-suggestions-strip">
          <summary className="cursor-pointer text-sm font-black text-amber-900">تنبيه: {linkSuggestions.length} كارتيلة خارجية لها صنف مطابق بألوانه في شجرة التصنيف/المخزون ولم تُربط به — اربطها لتُقترح عليك ألوانها كألوان فرعية</summary>
          <ul className="mt-2 space-y-1.5 text-sm">
            {linkSuggestions.slice(0, 8).map((s) => (
              <li key={`${s.cartela_id}-${s.item_id || 'tree'}`} className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-white/70 px-3 py-1.5">
                <span><b>{s.art_code}</b>{s.design_no ? ` · ${s.design_no}` : ''} ⟷ {s.item_id ? <>صنف المخزون <b>{s.item_name}</b>{s.internal_code ? ` (${s.internal_code})` : ''}</> : <>التصنيف <b>{s.item_name}</b> ({s.internal_code})</>} · تم العثور على {s.tree_colors_count ?? s.colors_count ?? 0} لون مطابق — {s.tree_colors_in_stock ?? s.colors_in_stock ?? 0} بالمخزون و{(s.tree_colors_count ?? s.colors_count ?? 0) - (s.tree_colors_in_stock ?? s.colors_in_stock ?? 0)} من شجرة التصنيفات</span>
                <button
                  type="button"
                  onClick={() => { void linkAndReviewColors(s); }}
                  className="rounded-lg bg-amber-600 px-3 py-1 text-xs font-black text-white hover:bg-amber-700"
                >ربط واقتراح الألوان</button>
              </li>
            ))}
          </ul>
          {linkSuggestions.length > 8 && <p className="mt-1 text-xs text-amber-800">و{linkSuggestions.length - 8} أخرى…</p>}
        </details>
      )}
      <div className="flex flex-col lg:flex-row lg:items-end lg:justify-between gap-4">
        <div className="flex items-center gap-4">
          <button
            type="button"
            onClick={() => navigate(-1)}
            className="p-2 bg-white border border-slate-200 rounded-lg text-slate-600 hover:bg-slate-50 transition"
          >
            <ArrowRight className="w-5 h-5" />
          </button>
          <div>
            <h2 className="text-2xl font-bold text-slate-900 flex items-center gap-2">
              <ScrollText className="w-6 h-6 text-indigo-600" />
              {t(mode === 'library' ? 'header.libraryTitle' : 'header.title')}
            </h2>
          </div>
        </div>
      </div>

      {activeTab === "registry" && <CartelaRecovery/>}
      <CartelaColorScanPanel
        onOpenCartela={(id) => {
          void loadOne(id);
          setActiveTab('form');
        }}
      />

      {activeTab === 'registry' && (
        <section className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
          {items.some(x=>x.lifecycle!=='active')&&<div className="max-h-48 overflow-auto bg-amber-50 text-sm">{items.filter(x=>x.lifecycle!=='active').map(x=><div key={x.id} className="flex flex-wrap gap-3 border-b p-2">
            <button className="font-bold text-indigo-800" onClick={()=>void loadOne(x.id)}>{x.serial_no} · {states[x.lifecycle]}</button><span>{x.lifecycle_reason}</span>
            {x.replacement_id&&<button className="underline" onClick={()=>void loadOne(x.replacement_id!)}>المعتمدة {x.replacement_serial}</button>}</div>)}</div>}
          <div className="p-2.5 border-b border-slate-100 flex flex-col lg:flex-row lg:items-center justify-between gap-2" data-testid="library-toolbar">
            <h3 className="font-bold text-slate-900">{t('registry.title')} <span className="text-xs font-normal text-slate-500">({items.length})</span></h3>
            <div className="flex flex-wrap gap-2">
              <select aria-label="حالة الكارتيلة" className="rounded-lg border border-indigo-200 p-2 text-sm" value={status} onChange={e=>setStatus(e.target.value)}>
                {Object.entries(states).map(([k,v])=><option key={k} value={k}>{v}</option>)}<option value="all">كل الحالات</option>
              </select>
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && void loadList()}
                placeholder={t('registry.searchPlaceholder')}
                className={`${inputCls} max-w-xs`}
              />
              <select
                value={fabricFilter}
                onChange={(e) => { setFabricFilter(e.target.value); setCodeFilter(''); }}
                className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs"
                aria-label="تصفية حسب الخامة"
              >
                <option value="">كل الخامات</option>
                {fabricOptions.map((f) => <option key={f} value={f}>{f}</option>)}
              </select>
              <select
                value={codeFilter}
                onChange={(e) => setCodeFilter(e.target.value)}
                className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs"
                aria-label="تصفية حسب كود الخامة"
                dir="ltr"
              >
                <option value="">كل أكواد الخامة</option>
                {codeOptions.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
              <button
                type="button"
                data-testid="registry-view-toggle"
                onClick={() => setRegistryView((v) => (v === 'tree' ? 'table' : 'tree'))}
                className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50"
              >
                {registryView === 'tree' ? t('tree.switchToTable') : t('tree.switchToTree')}
              </button>
              <button
                type="button"
                onClick={() => void loadList()}
                className="rounded-lg border border-slate-200 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50"
              >
                {t('registry.refresh')}
              </button>
              <button
                type="button"
                onClick={() => (mode === 'library' ? navigate('/cartela') : startNew())}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-2 text-xs font-bold text-white hover:bg-indigo-700"
              >
                <Plus className="w-3.5 h-3.5" />
                {t('registry.newCartela')}
              </button>
            </div>
          </div>
          {Object.values(suggestCounts).some((n) => n > 0) && (
            <div className="mx-2.5 my-1.5 flex flex-wrap items-center gap-2 rounded-lg bg-amber-50 px-3 py-1 text-xs font-bold text-amber-900" role="status" data-testid="library-new-colors-banner">
              {Object.values(suggestCounts).filter((n) => n > 0).length + linkSuggestions.length} حالة تحتاج مراجعة: {Object.values(suggestCounts).filter((n) => n > 0).length} كارتيلة فيها ألوان جديدة متاحة للإضافة{linkSuggestions.length > 0 ? ` · ${linkSuggestions.length} كارتيلة خارجية قابلة للربط` : ''} — «اقتراح وإضافة الألوان» بجانب كل كارتيلة.
            </div>
          )}
          <CartelaWarehouseFilter selected={whFilter} onChange={setWhFilter} />
          <div className="mx-2.5 my-1.5 flex flex-wrap items-center gap-2 text-xs" data-testid="review-filter">
            <span className="font-bold text-slate-600">حالة تدقيق المخزون:</span>
            <select value={reviewFilter} onChange={(e) => setReviewFilter(e.target.value as '' | ReviewState)} className="rounded border border-slate-300 px-2 py-1">
              <option value="">الكل</option>
              {(Object.keys(REVIEW_META) as ReviewState[]).map((s) => <option key={s} value={s}>{REVIEW_META[s].label} ({Object.values(reviewRows).filter((r) => r.state === s).length})</option>)}
            </select>
            <span className="text-slate-500">اختلافات متبقية بالمكتبة: {Object.values(reviewRows).reduce((a, r) => a + r.remaining, 0)}</span>
          </div>
          {registryView === 'tree' ? (
            listLoading ? (
              <div className="p-6 text-center text-slate-500">{t('registry.loading')}</div>
            ) : items.length === 0 ? (
              <div className="p-6 text-center text-slate-500">{t('registry.emptyState')}</div>
            ) : (
              <CartelaRegistryTree
                items={items}
                searchActive={search.trim().length > 0 || fabricFilter !== '' || codeFilter !== '' || whFilter.length > 0}
                printingId={registryPrintingId}
                onEdit={(id) => openForEdit(id)}
                onPrintCartela={(id) => void handleRegistryPrint(id)}
                onPreviewCartela={(id) => void handleRegistryPreview(id)}
                suggestCounts={suggestCounts}
                onSuggestColors={(id) => setTreeModal({ cartelaId: id })}
                onReconcile={(id) => setReconcileModal({ cartelaId: id })}
                reviewMap={Object.fromEntries(Object.values(reviewRows).map((r) => [r.cartelaId, { label: REVIEW_META[r.state].label, cls: REVIEW_META[r.state].cls, remaining: r.remaining }]))}
              />
            )
          ) : (
            <>
          <div className="px-4 py-3 border-b border-indigo-100 bg-indigo-50/70 flex flex-wrap items-center justify-between gap-3">
            <div className="text-sm text-slate-700">
              <span className="font-bold text-indigo-700">{selectedCartelaIds.size}</span>
              <span>{t('registry.selectedOfMiddle')}</span>
              <span className="font-bold">{items.length}</span>
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={toggleAllVisibleCartelas}
                disabled={!items.length || Boolean(bulkBusy)}
                className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                {items.length > 0 && items.every((item) => selectedCartelaIds.has(item.id))
                  ? t('registry.deselectAll')
                  : t('registry.selectAll')}
              </button>
              <button
                type="button"
                data-testid="hide-logo-print-toggle"
                aria-pressed={hideLogoOnPrint}
                onClick={toggleHideLogoOnPrint}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-4 py-2 text-xs font-bold ${hideLogoOnPrint ? 'border-amber-300 bg-amber-50 text-amber-800' : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'}`}
              >
                {hideLogoOnPrint ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                {hideLogoOnPrint ? t('toggle.showLogo') : t('toggle.hideLogo')}
              </button>
              <button
                type="button"
                onClick={() => void handleBulkPreview()}
                disabled={selectedCartelaIds.size === 0 || Boolean(bulkBusy)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-white px-4 py-2 text-xs font-bold text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
              >
                {t('registry.bulkPreview')}
              </button>
              <button
                type="button"
                onClick={() => void handleBulkPrint('dialog')}
                disabled={selectedCartelaIds.size === 0 || Boolean(bulkBusy)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {bulkBusy === 'dialog' ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <Layers className="w-3.5 h-3.5" />}
                {t('registry.bulkPrint')}
              </button>
              {canSilent && (
                <button
                  type="button"
                  onClick={() => void handleBulkPrint('silent')}
                  disabled={selectedCartelaIds.size === 0 || Boolean(bulkBusy)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  {bulkBusy === 'silent' ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <VolumeX className="w-3.5 h-3.5" />}
                  {t('registry.bulkPrintSilent')}
                </button>
              )}
              <ExportExcelButton disabled={items.length === 0} onExport={() => exportRowsToExcel([['الرقم التسلسلي', 'الخامة', 'كود الدسان', 'الاسم', 'اللون', 'عدد الألوان', 'مرتبطة', 'رولات متاحة'], ...items.filter((i) => selectedCartelaIds.size === 0 || selectedCartelaIds.has(i.id)).map((i) => [i.serial_no, i.art_code, i.design_no, i.title, i.colour, i.color_count ?? 0, i.linked ? 'نعم' : 'لا', i.stock_rolls ?? ''])], 'الكارتيلات', 'الكارتيلات')} className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-600 bg-white px-4 py-2 text-xs font-bold text-emerald-700 hover:bg-emerald-50 disabled:opacity-50" />
              {isElectronRenderer() && (
                <button
                  type="button"
                  onClick={() => void handleBulkPrint('pdf')}
                  disabled={selectedCartelaIds.size === 0 || Boolean(bulkBusy)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  {bulkBusy === 'pdf' ? <RefreshCw className="w-3.5 h-3.5 animate-spin" /> : <FileDown className="w-3.5 h-3.5" />}
                  {t('registry.bulkPrintPdf')}
                </button>
              )}
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-slate-50 text-slate-600">
                <tr>
                  <th className="p-3 w-10 text-center font-bold">
                    <input
                      type="checkbox"
                      checked={items.length > 0 && items.every((item) => selectedCartelaIds.has(item.id))}
                      onChange={toggleAllVisibleCartelas}
                      className="accent-indigo-600"
                      aria-label={t('registry.selectAllAria')}
                    />
                  </th>
                  <th className="p-3 text-right font-bold">{t('registry.colSerial')}</th>
                  <th className="p-3 text-right font-bold">ART CODE</th>
                  <th className="p-3 text-right font-bold">DESIGN NO</th>
                  <th className="p-2 text-right font-bold">COLOUR</th>
                  <th className="p-2 text-right font-bold">الربط بالتصنيف</th>
                  <th className="p-2 text-right font-bold">المخزون</th>
                  <th className="p-2 text-right font-bold">{t('registry.colColors')}</th>
                  <th className="p-2 text-right font-bold">ألوان جديدة</th>
                  <th className="p-2 text-right font-bold">تدقيق المخزون</th>
                  <th className="p-2 text-right font-bold">{t('registry.colUpdatedAt')}</th>
                  <th className="p-3 text-right font-bold w-80">{t('registry.colActions')}</th>
                </tr>
              </thead>
              <tbody>
                {listLoading && (
                  <tr>
                    <td colSpan={11} className="p-6 text-center text-slate-500">
                      {t('registry.loading')}
                    </td>
                  </tr>
                )}
                {!listLoading && items.length === 0 && (
                  <tr>
                    <td colSpan={11} className="p-6 text-center text-slate-500">
                      {t('registry.emptyState')}
                    </td>
                  </tr>
                )}
                {items.map((item) => (
                  <tr
                    key={item.id}
                    className={`border-t border-slate-100 hover:bg-slate-50/80 ${
                      selectedCartelaIds.has(item.id) ? 'bg-indigo-50/40' : ''
                    }`}
                  >
                    <td className="p-3 text-center">
                      <input
                        type="checkbox"
                        checked={selectedCartelaIds.has(item.id)}
                        onChange={() => toggleCartelaSelection(item.id)}
                        className="accent-indigo-600"
                        aria-label={t('registry.selectRowAria', { name: item.serial_no || item.art_code })}
                      />
                    </td>
                    <td className="p-3 font-mono font-bold text-slate-900" dir="ltr">
                      {item.serial_no || '—'}
                    </td>
                    <td className="p-3 text-slate-800">{item.art_code || '—'}</td>
                    <td className="p-3 text-slate-800">{item.design_no || '—'}</td>
                    <td className="p-2 text-slate-600">{item.colour || '—'}</td>
                    <td className="p-2" data-testid="cartela-link-status"><span className={`rounded-full px-2 py-0.5 text-xs font-bold ${item.linked ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-600'}`}>{item.linked ? 'مرتبطة' : 'خارجية'}</span></td>
                    <td className="p-2" data-testid="cartela-stock-status"><span className={`rounded-full px-2 py-0.5 text-xs font-bold ${item.has_stock ? 'bg-sky-100 text-sky-800' : 'bg-slate-100 text-slate-500'}`}>{item.has_stock ? 'متوفر' : 'بلا مخزون'}</span></td>
                    <td className="p-2">
                      <span
                        className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-bold ${
                          (item.color_count ?? 0) > 0
                            ? 'bg-violet-100 text-violet-800'
                            : 'bg-slate-100 text-slate-500'
                        }`}
                      >
                        {t('registry.colorCount', { count: item.color_count ?? 0 })}
                      </span>
                      {item.stock_rolls !== undefined && (
                        <div className="mt-1 text-[11px] font-bold text-emerald-700" data-testid="cartela-stock">
                          متاح: {item.stock_rolls} توب{Number(item.stock_meters) > 0 ? ` · ${Number(item.stock_meters).toLocaleString('en')} م` : ''}{Number(item.stock_kg) > 0 ? ` · ${Number(item.stock_kg).toLocaleString('en')} كجم` : ''}
                        </div>
                      )}
                    </td>
                    <td className="p-2" data-testid="cartela-new-colors"><span className={`rounded-full px-2 py-0.5 text-xs font-bold ${(suggestCounts[item.id] ?? 0) > 0 ? 'bg-amber-300 text-slate-900' : 'bg-slate-100 text-slate-500'}`}>{suggestCounts[item.id] ?? 0}</span></td>
                    <td className="p-2 text-xs" data-testid="cartela-review-status">
                      {(() => { const rv = reviewRows[item.id]; const st = rv?.state ?? 'NOT_REVIEWED'; return (<><span className={`rounded-full px-2 py-0.5 font-bold ${REVIEW_META[st].cls}`}>{REVIEW_META[st].label}{rv?.remaining ? ` · ${rv.remaining}` : ''}</span>{rv?.reviewedBy && <div className="mt-0.5 text-[11px] text-slate-500">{rv.reviewedBy}{rv.reviewedAt ? ' — ' + new Date(rv.reviewedAt).toLocaleDateString('en-GB') : ''}</div>}</>); })()}
                    </td>
                    <td className="p-2 text-slate-500 text-xs">
                      {fmtDateTime(new Date(item.updated_at))}
                    </td>
                    <td className="p-3 lg:pe-36">
                      <div className="flex flex-wrap gap-1.5">
                        <button type="button" onClick={() => setReconcileModal({ cartelaId: item.id })} className="inline-flex items-center gap-1 rounded-lg border border-emerald-300 bg-emerald-50 px-2.5 py-1.5 text-xs font-bold text-emerald-800 hover:bg-emerald-100">مطابقة مع المخزون</button>
                        <button
                          type="button"
                          onClick={() => setTreeModal({ cartelaId: item.id })}
                          className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-bold text-indigo-800 hover:bg-indigo-100"
                        >
                          اقتراح وإضافة الألوان <span className={`rounded-full px-1.5 text-[11px] ${(suggestCounts[item.id] ?? 0) > 0 ? 'bg-amber-300 text-slate-900' : 'bg-white text-slate-500'}`}>{suggestCounts[item.id] ?? 0}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => openForEdit(item.id)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-white"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                          {t('registry.edit')}
                        </button>
                        <button
                          type="button"
                          disabled={registryPrintingId === item.id}
                          onClick={() => void handleRegistryPrint(item.id)}
                          className="inline-flex items-center gap-1 rounded-lg bg-slate-900 px-2.5 py-1.5 text-xs font-bold text-white hover:bg-black disabled:opacity-50"
                        >
                          {registryPrintingId === item.id ? (
                            <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <Printer className="w-3.5 h-3.5" />
                          )}
                          {t('print')}
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
            </>
          )}
        </section>
      )}

      {activeTab === 'form' && (
      <>
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_minmax(340px,460px)] gap-4 items-start">
        <section className="bg-white rounded-xl border border-slate-200 shadow-sm p-4 space-y-3" data-testid="cartela-form-section">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <h3 className="font-bold text-slate-900">
              {selectedId ? t('form.editTitle') : t('form.newTitle')}
            </h3>
            {selectedId && (
              <span className="text-xs font-bold text-indigo-700 bg-indigo-50 border border-indigo-100 px-2 py-1 rounded-full">
                {t('form.savedBadge')}
              </span>
            )}
          </div>

          {selectedId && <CartelaLifecycle key={selectedId} id={selectedId} open={id=>void loadOne(id)} refresh={()=>{void loadOne(selectedId);void loadList();setColorsReload((n)=>n+1);setTreeTick((n)=>n+1);}}/>}
          {selectedId && linkedItemLabel && (
            <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-bold text-emerald-800">
              <Link2 className="w-3.5 h-3.5" />
              {t('form.linkedItemBadge', { item: linkedItemLabel })}
            </div>
          )}

          {!selectedId && (
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setCartelaMode('linked')}
                className={`flex-1 rounded-lg border px-3 py-2 text-xs font-bold transition ${
                  cartelaMode === 'linked'
                    ? 'bg-emerald-600 text-white border-emerald-600'
                    : 'bg-white text-slate-700 border-slate-200'
                }`}
              >
                {t('form.modeLinked')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setCartelaMode('external');
                  clearFabricItemSelection();
                }}
                className={`flex-1 rounded-lg border px-3 py-2 text-xs font-bold transition ${
                  cartelaMode === 'external'
                    ? 'bg-slate-800 text-white border-slate-800'
                    : 'bg-white text-slate-700 border-slate-200'
                }`}
              >
                {t('form.modeExternal')}
              </button>
            </div>
          )}

          {!selectedId && cartelaMode === 'external' && (
            <div className="space-y-2 rounded-xl border border-slate-200 bg-slate-50 p-3" data-testid="external-kind-choice">
              <div className="flex gap-2">
                <button type="button" data-testid="external-kind-tree" onClick={() => setExternalKind('TREE')} className={`flex-1 rounded-lg border px-3 py-2 text-xs font-bold ${externalKind === 'TREE' ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white text-slate-700 border-slate-200'}`}>خارجية مرتبطة بشجرة التصنيفات</button>
                <button type="button" data-testid="external-kind-standalone" onClick={() => setExternalKind('STANDALONE')} className={`flex-1 rounded-lg border px-3 py-2 text-xs font-bold ${externalKind === 'STANDALONE' ? 'bg-slate-800 text-white border-slate-800' : 'bg-white text-slate-700 border-slate-200'}`}>خارجية مستقلة</button>
              </div>
              {externalKind === 'TREE' && (
                <div className="space-y-2">
                  <p className="text-xs text-slate-600">اختر الخامة والدسان من الشجرة: تُجلب ألوانها وأكوادها بلا حاجة لمخزون، وأي تعديل بالشجرة ينعكس عليها، وعند وصول المخزون لاحقاً تظهر الكميات دون إعادة إنشاء الكارتيلة.</p>
                  {!treePick ? (
                    <div className="relative">
                      <input data-testid="tree-search" value={treeQuery} onChange={(e) => setTreeQuery(e.target.value)} placeholder="اكتب اسم الخامة أو كودها أو كود الدسان أو كود اللون للبحث في شجرة التصنيفات" className={inputCls} />
                      {treeMatches.length > 0 && (
                        <div className="mt-1.5 max-h-56 overflow-y-auto divide-y divide-indigo-100 rounded-lg border border-indigo-200 bg-white shadow-sm">
                          {treeMatches.map((o) => (
                            <button key={o.level2Id} type="button" data-testid="tree-option" onClick={() => { setTreePick(o); setTreeQuery(''); patchForm({ artCode: o.material, designNo: o.dsan }); }} className="w-full text-right px-3 py-2 text-sm hover:bg-indigo-50 transition">
                              <div className="font-bold text-slate-900">{o.material}{o.materialCode && o.materialCode !== o.material ? <span className="ms-2 font-mono text-xs font-normal text-slate-400" dir="ltr">({o.materialCode})</span> : null}</div>
                              <div className="text-xs text-slate-500" dir="ltr">{o.dsan}{o.dsanCode && o.dsanCode !== o.dsan ? ` (${o.dsanCode})` : ''} <span className="ms-2 rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800">جاهز</span> <span className="ms-2">{o.colours.length} لون</span></div>
                            </button>
                          ))}
                        </div>
                      )}
                      {treeQuery.trim() && treeMatches.length === 0 && <p className="mt-1 text-xs text-slate-500">لا نتائج بالشجرة.</p>}
                    </div>
                  ) : (
                    <div className="rounded-lg border border-indigo-300 bg-white p-3 space-y-2" data-testid="tree-picked">
                      <div className="flex items-center justify-between gap-2">
                        <div><div className="font-bold text-slate-900">{treePick.material}</div><div className="text-xs text-slate-500" dir="ltr">{treePick.dsan}</div></div>
                        <button type="button" onClick={() => { setTreePick(null); patchForm({ artCode: '', designNo: '' }); }} className="inline-flex items-center gap-1 text-xs font-bold text-rose-600 hover:text-rose-700"><Unlink className="w-3.5 h-3.5" />إلغاء الاختيار</button>
                      </div>
                      <div className="text-xs font-bold text-slate-600">ألوان الشجرة التي ستُجلب بعد التوليد ({treePick.colours.length}):</div>
                      <div className="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto">
                        {treePick.colours.map((c, i) => <span key={i} className="rounded-full bg-indigo-50 border border-indigo-200 px-2 py-0.5 text-xs">{c.code ? `${c.code} — ` : ''}{c.name}</span>)}
                        {treePick.colours.length === 0 && <span className="text-xs text-slate-500">لا ألوان بعد — يمكن إضافتها للشجرة من الكارتيلة.</span>}
                      </div>
                    </div>
                  )}
                </div>
              )}
              {externalKind === 'STANDALONE' && (
                <p className="text-xs text-slate-600">إدخال يدوي كامل للخامة والدسان والألوان والأكواد؛ مستقلة تماماً عن الشجرة والمخزون ولا تتأثر بأي تعديل تصنيف ولا تُربط تلقائياً. يمكن تحويلها لاحقاً بقرار صريح.</p>
              )}
              {externalKind === null && <p className="text-xs text-amber-700">اختر نوع الكارتيلة الخارجية للمتابعة.</p>}
            </div>
          )}
          {selectedId && !linkedItemLabel && (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-200 bg-slate-50 p-2.5 text-xs" data-testid="external-kind-badge">
              <span className="font-bold text-slate-700">{selectedKind === 'STANDALONE' ? 'كارتيلة خارجية مستقلة' : selectedKind === 'TREE' ? 'كارتيلة خارجية مرتبطة بالشجرة' : 'كارتيلة خارجية (غير مرتبطة)'}</span>
              {selectedKind !== 'TREE' && (
                <button type="button" data-testid="convert-to-tree-btn" className="rounded-lg bg-indigo-600 px-3 py-1.5 font-bold text-white hover:bg-indigo-700" onClick={async () => { try { setConvertPv(await previewConvertCartelaToTree(selectedId)); } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر جلب معاينة التحويل' }); } }}>تحويل إلى مرتبطة بالشجرة</button>
              )}
            </div>
          )}

          {showLinkPanel && (
            <div className="space-y-2 rounded-xl border border-emerald-200 bg-emerald-50/60 p-3">
              <div className="flex items-center justify-between gap-2">
                <h4 className="font-bold text-emerald-900 text-sm flex items-center gap-1.5">
                  <Link2 className="w-4 h-4" />
                  {selectedId ? t('form.linkItemTitleExisting') : t('form.linkItemTitle')}
                </h4>
                {selectedFabricItem && (
                  <button
                    type="button"
                    onClick={clearFabricItemSelection}
                    className="inline-flex items-center gap-1 text-xs font-bold text-rose-600 hover:text-rose-700"
                  >
                    <Unlink className="w-3.5 h-3.5" />
                    {t('form.linkItemClear')}
                  </button>
                )}
              </div>
              {!selectedFabricItem && (
                <div className="relative">
                  <input
                    value={itemQuery}
                    onChange={(e) => setItemQuery(e.target.value)}
                    placeholder={t('form.linkItemSearchPlaceholder')}
                    className={inputCls}
                  />
                  {itemSearching && (
                    <RefreshCw className="w-4 h-4 animate-spin text-emerald-600 absolute left-3 top-1/2 -translate-y-1/2" />
                  )}
                  {itemResults.length > 0 && (
                    <div className="mt-1.5 max-h-56 overflow-y-auto divide-y divide-emerald-100 rounded-lg border border-emerald-200 bg-white shadow-sm">
                      {itemResults.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => void handlePickFabricItem(item)}
                          className="w-full text-right px-3 py-2 text-sm hover:bg-emerald-50 transition"
                        >
                          <div className="font-bold text-slate-900">{item.name}</div>
                          <div className="text-xs text-slate-500" dir="ltr">
                            {commercialItemCode(item as { internal_code?: string | null; supplier_code?: string | null })}
                            {(item as { fabric_stage?: string | null }).fabric_stage === 'RAW' && <span className="ms-2 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">خام</span>}
                            {(item as { fabric_stage?: string | null }).fabric_stage === 'FINISHED' && <span className="ms-2 rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-bold text-emerald-800">جاهز</span>}
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
              {selectedFabricItem && (
                <div className="rounded-lg border border-emerald-300 bg-white p-3 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <div className="font-bold text-slate-900">{selectedFabricItem.name}</div>
                      <div className="text-xs text-slate-500" dir="ltr">
                        {t('form.linkItemCodeLabel')}: {commercialItemCode(selectedFabricItem as { internal_code?: string | null; supplier_code?: string | null })}
                      </div>
                    </div>
                    {itemColorsLoading && <RefreshCw className="w-4 h-4 animate-spin text-emerald-600" />}
                  </div>
                  {!itemColorsLoading && itemColors.length > 0 ? (
                    <label className="space-y-1 block">
                      <span className="text-xs font-bold text-slate-600">{t('form.linkVariantLabel')}</span>
                      <select
                        value={selectedColorId}
                        onChange={(e) => handlePickColor(e.target.value)}
                        className={inputCls}
                      >
                        <option value="">{t('form.linkVariantPlaceholder')}</option>
                        {sortColorEntries(itemColors, (c) => c.color_code, (c) => c.name_ar || c.color_code, 'CODE_ASC', (c) => c.color_id).map((c) => (
                          <option key={c.color_id} value={c.color_id}>
                            {c.color_code ? `${c.color_code} — ` : ''}{c.name_ar || c.color_code}
                            {' — '}
                            {Number(c.roll_count) > 0
                              ? `${c.roll_count} توب — ${Number(c.total_meters).toFixed(2)} م`
                              : 'من شجرة التصنيفات'}
                          </option>
                        ))}
                      </select>
                    </label>
                  ) : !itemColorsLoading ? (
                    <p className="text-xs text-slate-500">{t('form.linkItemNoVariants')}</p>
                  ) : null}
                </div>
              )}
              {selectedFabricItem && missingCompositionNotice && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                  <span>{t('form.compositionMissingNotice')}</span>
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-4" data-testid="cartela-identity-grid">
            <label className="space-y-1 block md:col-span-2">
              <span className="text-sm font-bold text-slate-700">{t('form.titleLabel')}</span>
              <input value={form.title} onChange={(e) => patchForm({ title: e.target.value })} className={inputCls} />
            </label>
            <label className="space-y-1 block">
              <span className="text-sm font-bold text-slate-700">{t('form.artCodeLabel')}</span>
              <input readOnly={!!selectedId} value={form.artCode} onChange={(e) => patchForm({ artCode: e.target.value })} className={inputCls} />
            </label>
            <label className="space-y-1 block">
              <span className="text-sm font-bold text-slate-700">{t('form.designNoLabel')}</span>
              <input readOnly={!!selectedId} value={form.designNo} onChange={(e) => patchForm({ designNo: e.target.value })} className={inputCls} />
            </label>
            <label className="space-y-1 block md:col-span-2 xl:col-span-4">
              <span className="text-sm font-bold text-slate-700">{t('form.colourLabel')}</span>
              <input value={form.colour} onChange={(e) => patchForm({ colour: e.target.value })} className={inputCls} />
            </label>
          </div>

          <div className="grid grid-cols-1 gap-2 lg:grid-cols-3">
            <Collapsible testId="section-font" title="قياس الخط" summary={`${form.fontSizePt.toFixed(1)} pt`}>
          <div className="space-y-2 p-0 border-0 bg-transparent">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm font-bold text-slate-700">{t('form.fontSizeLabel')}</span>
              <span className="rounded-full bg-white border border-slate-200 px-2.5 py-0.5 text-xs font-bold text-indigo-700" dir="ltr">
                {form.fontSizePt.toFixed(1)} pt
              </span>
            </div>
            <input
              type="range"
              min={CARTELA_MIN_FONT_SIZE_PT}
              max={CARTELA_MAX_FONT_SIZE_PT}
              step={0.1}
              value={form.fontSizePt}
              onChange={(e) => {
                const n = Number(e.target.value);
                if (!Number.isFinite(n)) return;
                patchForm({
                  fontSizePt: Math.min(
                    CARTELA_MAX_FONT_SIZE_PT,
                    Math.max(CARTELA_MIN_FONT_SIZE_PT, Math.round(n * 10) / 10),
                  ),
                });
              }}
              className="w-full h-3 accent-indigo-600 touch-manipulation cursor-pointer"
              aria-label={t('form.fontSizeAria')}
            />
            <div className="flex justify-between text-[11px] font-bold text-slate-500" dir="ltr">
              <span>{CARTELA_MIN_FONT_SIZE_PT}</span>
              <span>{t('form.savedFontSize', { value: savedDefaultFontSizePt.toFixed(1) })}</span>
              <span>{CARTELA_MAX_FONT_SIZE_PT}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                const saved = saveDefaultCartelaFontSizePt(form.fontSizePt);
                setSavedDefaultFontSizePt(saved);
                showToast({
                  type: 'success',
                  message: t('toast.fontSizeSaved', { value: saved.toFixed(1) }),
                });
              }}
              className="inline-flex items-center justify-center gap-2 rounded-lg border border-indigo-200 bg-white px-3 py-2 text-xs font-bold text-indigo-700 hover:bg-indigo-50"
            >
              <Save size={14} />
              {t('form.saveFontSizeDefault')}
            </button>
          </div>

            </Collapsible>
            <Collapsible testId="section-print" title="إعدادات الطباعة المتقدمة" summary={form.showLogo ? 'الشعار ظاهر' : 'الشعار مخفي'}>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => patchForm({ showLogo: !form.showLogo })}
            className={`flex items-center gap-2 px-4 py-2 rounded-lg border text-sm font-bold transition ${
              form.showLogo
                ? 'bg-slate-900 text-white border-slate-900'
                : 'bg-white text-slate-700 border-slate-200'
            }`}
          >
            {form.showLogo ? <Eye className="w-4 h-4" /> : <EyeOff className="w-4 h-4" />}
            {form.showLogo ? t('toggle.hideLogo') : t('toggle.showLogo')}
          </button>
        </div>
            </Collapsible>
          </div>

          <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-2" data-testid="comp-section">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <h4 className="font-bold text-slate-900 text-sm">{t('form.compTitle')}</h4>
              <span
                className={`text-xs font-bold px-2 py-1 rounded-full ${
                  activeCompositionLines(form.compositionLines).length === 0
                    ? 'bg-slate-200 text-slate-600'
                    : compositionTotal === 100
                      ? 'bg-emerald-100 text-emerald-700'
                      : 'bg-rose-100 text-rose-700'
                }`}
              >
                {t('form.compTotal', { value: compositionTotal })}
              </span>
            </div>

            <details className="rounded-lg border border-slate-200 bg-white p-2" data-testid="fiber-manager">
              <summary className="cursor-pointer text-xs font-bold text-slate-600">{t('form.fiberListLabel')} ({fiberTypes.length})</summary>
              <div className="mt-2 space-y-2">
              <div className="flex flex-wrap gap-1.5">
                {fiberTypes.map((fiber) => (
                  <span
                    key={fiber.id}
                    className="inline-flex items-center gap-1 rounded-full border border-slate-200 bg-slate-50 px-2 py-1 text-xs font-bold text-slate-800"
                  >
                    {fiber.name_en}
                    <button
                      type="button"
                      onClick={() => void handleDeleteFiberType(fiber.id)}
                      className="text-rose-500 hover:text-rose-700"
                      title={t('form.deleteFiberTooltip')}
                    >
                      ×
                    </button>
                  </span>
                ))}
                {fiberTypes.length === 0 && <span className="text-xs text-slate-500">{t('form.fiberListEmpty')}</span>}
              </div>
              <div className="flex gap-2">
                <input
                  value={newFiberName}
                  onChange={(e) => setNewFiberName(e.target.value)}
                  className={inputCls}
                  placeholder="COTTON"
                  dir="ltr"
                />
                <button
                  type="button"
                  disabled={fiberSaving}
                  onClick={() => void handleAddFiberType()}
                  className="shrink-0 rounded-lg bg-slate-800 px-3 py-2 text-xs font-bold text-white hover:bg-black disabled:opacity-50"
                >
                  {t('form.addFiberButton')}
                </button>
              </div>
              </div>
            </details>

            <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
              {form.compositionLines.map((line, index) => (
                <div key={index} className="grid grid-cols-1 sm:grid-cols-[88px_1fr_auto] gap-2 items-center">
                  <select
                    value={line.percent || ''}
                    onChange={(e) => patchCompositionLine(index, { percent: Number(e.target.value) || 0 })}
                    className={inputCls}
                  >
                    <option value="">%</option>
                    {CARTELA_PERCENT_OPTIONS.map((pct) => (
                      <option key={pct} value={pct}>
                        {pct}%
                      </option>
                    ))}
                  </select>
                  <select
                    value={line.fiberTypeId ?? ''}
                    onChange={(e) => {
                      const fiber = fiberTypes.find((f) => f.id === e.target.value);
                      patchCompositionLine(index, {
                        fiberTypeId: fiber?.id ?? null,
                        fiberName: fiber?.name_en ?? '',
                      });
                    }}
                    className={inputCls}
                  >
                    <option value="">{t('form.fiberTypePlaceholder')}</option>
                    {fiberTypes.map((fiber) => (
                      <option key={fiber.id} value={fiber.id}>
                        {fiber.name_en}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => removeCompositionLine(index)}
                    className="rounded-lg border border-rose-200 px-3 py-2 text-xs font-bold text-rose-600 hover:bg-rose-50"
                  >
                    {t('form.removeLine')}
                  </button>
                </div>
              ))}
            </div>

            {form.compositionLines.length < 5 && (
              <button
                type="button"
                onClick={addCompositionLine}
                className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-bold text-indigo-700 hover:bg-indigo-100"
              >
                <Plus className="w-3.5 h-3.5" />
                {t('form.addLine', { count: form.compositionLines.length })}
              </button>
            )}
            {compositionError && activeCompositionLines(form.compositionLines).length > 0 && (
              <p className="text-xs font-bold text-rose-600">{compositionError}</p>
            )}
          </div>

          <Collapsible testId="section-care" title={t('form.careSymbolsTitle')} summary={form.careSymbols.length ? `${form.careSymbols.length} رمز محدد` : 'لا رموز'}>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {CARTELA_CARE_SYMBOLS.map((sym) => (
                <label
                  key={sym.id}
                  className="flex items-center gap-2 rounded-lg border border-slate-200 px-3 py-2 text-sm cursor-pointer hover:bg-slate-50"
                >
                  <input
                    type="checkbox"
                    checked={form.careSymbols.includes(sym.id)}
                    onChange={() => toggleCareSymbol(sym.id)}
                    className="accent-indigo-600"
                  />
                  <span
                    className="w-9 h-9 shrink-0 flex items-center justify-center [&_svg]:w-full [&_svg]:h-full"
                    dangerouslySetInnerHTML={{ __html: getCareSymbolSvg(sym.id) }}
                    aria-hidden
                  />
                  <span className="font-bold text-slate-800">{sym.labelAr}</span>
                  <span className="text-xs text-slate-500" dir="ltr">
                    ({sym.labelEn})
                  </span>
                </label>
              ))}
            </div>
          </Collapsible>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-3" data-testid="specs-grid">
            <div className="space-y-2">
              <span className="text-sm font-bold text-slate-700">{t('form.widthLabel')}</span>
              <div className="flex gap-2">
                <input
                  value={form.widthValue}
                  onChange={(e) => patchForm({ widthValue: e.target.value })}
                  className={inputCls}
                  placeholder="150"
                />
                <input
                  value={form.widthUnit}
                  onChange={(e) => patchForm({ widthUnit: e.target.value })}
                  className="w-20 rounded-lg border border-slate-200 px-2 py-2 text-sm"
                />
              </div>
              <label className="flex items-center gap-2 text-xs font-bold text-slate-600">
                <input
                  type="checkbox"
                  checked={form.widthToleranceEnabled}
                  onChange={(e) => patchForm({ widthToleranceEnabled: e.target.checked })}
                  className="accent-indigo-600"
                />
                ±
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={form.widthTolerancePercent}
                  disabled={!form.widthToleranceEnabled}
                  onChange={(e) => patchForm({ widthTolerancePercent: Number(e.target.value) || 0 })}
                  className="w-16 rounded border border-slate-200 px-2 py-1"
                />
                {t('form.onLabelSuffix')}
              </label>
            </div>

            <div className="space-y-2">
              <span className="text-sm font-bold text-slate-700">{t('form.weightLabel')}</span>
              <div className="flex gap-2">
                <input
                  value={form.weightValue}
                  onChange={(e) => patchForm({ weightValue: e.target.value })}
                  className={inputCls}
                  placeholder="200"
                />
                <input
                  value={form.weightUnit}
                  onChange={(e) => patchForm({ weightUnit: e.target.value })}
                  className="w-24 rounded-lg border border-slate-200 px-2 py-2 text-sm"
                />
              </div>
              <label className="flex items-center gap-2 text-xs font-bold text-slate-600">
                <input
                  type="checkbox"
                  checked={form.weightToleranceEnabled}
                  onChange={(e) => patchForm({ weightToleranceEnabled: e.target.checked })}
                  className="accent-indigo-600"
                />
                ±
                <input
                  type="number"
                  min={0}
                  max={100}
                  value={form.weightTolerancePercent}
                  disabled={!form.weightToleranceEnabled}
                  onChange={(e) => patchForm({ weightTolerancePercent: Number(e.target.value) || 0 })}
                  className="w-16 rounded border border-slate-200 px-2 py-1"
                />
                {t('form.onLabelSuffix')}
              </label>
            </div>
          <label className="space-y-1 block">
            <span className="text-sm font-bold text-slate-700">{t('form.serialLabel')}</span>
            <input
              readOnly={!!selectedId}
              value={form.serialNo}
              onChange={(e) => patchForm({ serialNo: sanitizeManualCartelaSerialInput(e.target.value) })}
              className={inputCls}
              placeholder="0001"
              maxLength={CARTELA_SERIAL_MANUAL_MAX_LEN}
              inputMode="numeric"
              dir="ltr"
            />
            <span className="text-xs text-slate-500">
              {t('form.serialHint', { max: CARTELA_SERIAL_MANUAL_MAX_LEN })}
            </span>
            {form.serialNo.trim().length > CARTELA_SERIAL_AUTO_DIGITS && (
              <span className="text-xs text-amber-700 block mt-1">
                {t('form.serialManualWarning')}
              </span>
            )}
          </label>

          </div>

          <div className="sticky bottom-0 z-10 -mx-4 -mb-4 flex flex-wrap items-center gap-2 rounded-b-xl border-t border-slate-200 bg-white/95 px-4 py-2.5 backdrop-blur" data-testid="cartela-action-bar">
            {!selectedId ? (
              <button
                type="button"
                onClick={() => void handleGenerate()}
                disabled={saving}
                className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-3.5 py-2 text-sm font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {saving ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
                {t('form.generateButton')}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  onClick={() => void handleSaveUpdate()}
                  disabled={saving}
                  className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-3.5 py-2 text-sm font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                >
                  {saving ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Save className="w-4 h-4" />}
                  {t('form.saveUpdateButton')}
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveAsNew()}
                  disabled={saving}
                  className="inline-flex items-center gap-2 rounded-xl border border-indigo-200 bg-indigo-50 px-3.5 py-2 text-sm font-bold text-indigo-800 hover:bg-indigo-100 disabled:opacity-50"
                >
                  {saving ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Copy className="w-4 h-4" />}
                  {t('form.saveAsNewButton')}
                </button>
              </>
            )}
            {selectedId && (
              <button type="button" onClick={() => setReconcileModal({ cartelaId: selectedId })} className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-3.5 py-2 text-sm font-bold text-white hover:bg-emerald-700" data-testid="reconcile-btn">
                مطابقة مع المخزون
                {reviewRows[selectedId] && <span className="rounded-full bg-white/25 px-2 py-0.5 text-[11px]">{REVIEW_META[reviewRows[selectedId].state].label}</span>}
              </button>
            )}
            {selectedId && (linkedItemLabel || selectedKind === 'TREE' || selectedKind === null) && (
              <button type="button" onClick={() => setTreeModal({ cartelaId: selectedId })} className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-3.5 py-2 text-sm font-bold text-white hover:bg-indigo-700" data-testid="suggest-colors-btn">
                اقتراح الألوان الفرعية
                <span className={`rounded-full px-2 py-0.5 text-[11px] ${treeCount && treeCount.cartelaId === selectedId && treeCount.available > 0 ? 'bg-amber-300 text-slate-900' : 'bg-white/25'}`} data-testid="suggest-colors-count">
                  {treeCount && treeCount.cartelaId === selectedId ? treeCount.available : '…'}
                </span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setTaxonomyOpen(true)}
              className="inline-flex items-center gap-2 rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50"
              data-testid="form-manage-taxonomy"
            >
              إدارة التصنيفات والألوان
            </button>
            {selectedId && (
              <button
                type="button"
                onClick={startNewBlank}
                className="inline-flex items-center gap-2 rounded-xl border border-emerald-300 bg-emerald-50 px-3.5 py-2 text-sm font-bold text-emerald-800 hover:bg-emerald-100"
                data-testid="new-blank-cartela"
              >
                <Plus className="w-4 h-4" />
                إنشاء كارتيلة جديدة
              </button>
            )}
            <button
              type="button"
              onClick={() => void runPrint('dialog')}
              disabled={Boolean(busy)}
              className="inline-flex items-center gap-2 rounded-xl bg-slate-900 px-3.5 py-2 text-sm font-bold text-white hover:bg-black disabled:opacity-50"
            >
              {busy === 'dialog' ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Printer className="w-4 h-4" />}
              {t('print')}
            </button>
            {canSilent && (
              <button
                type="button"
                onClick={() => void runPrint('silent')}
                disabled={Boolean(busy)}
                className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-3.5 py-2 text-sm font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {busy === 'silent' ? <RefreshCw className="w-4 h-4 animate-spin" /> : <VolumeX className="w-4 h-4" />}
                {t('form.printSilentButton')}
              </button>
            )}
            {isElectronRenderer() && (
              <button
                type="button"
                onClick={() => void runPrint('pdf')}
                disabled={Boolean(busy)}
                className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                {busy === 'pdf' ? <RefreshCw className="w-4 h-4 animate-spin" /> : <FileDown className="w-4 h-4" />}
                PDF
              </button>
            )}

          </div>
        </section>

        <aside data-testid="cartela-preview" className="bg-slate-100 rounded-xl border border-slate-200 p-4 lg:sticky lg:top-60">
          <div className="mb-3 flex items-center justify-between gap-2 text-sm">
            <span className="font-bold text-slate-800">{t('preview.title')}</span>
            <span className="font-mono text-xs text-slate-500" dir="ltr">
              {CARTELA_WIDTH_MM}×{CARTELA_HEIGHT_MM} mm
            </span>
          </div>
          <p className="text-[11px] text-slate-500 mb-3">
            {t('preview.subtitle')}
          </p>
          <div className="w-full">
            <CartelaPreviewFrame html={previewHtml} />
          </div>
        </aside>
      </div>

      {selectedId && treeCount && treeCount.cartelaId === selectedId && treeCount.available > 0 && pendingDismissed !== selectedId && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-1.5 text-sm" data-testid="cartela-colors-toolbar">
          {treeCount && treeCount.cartelaId === selectedId && treeCount.available > 0 && pendingDismissed !== selectedId && (
            <span className="flex items-center gap-2 rounded-lg bg-amber-50 px-2 py-1 text-xs font-bold text-amber-900" role="status">
              {treeCount.available} لون جديد متاح للإضافة ({treeCount.inStock} بالمخزون و{treeCount.available - treeCount.inStock} من الشجرة)
              <button type="button" className="rounded border border-amber-300 px-2 py-0.5" onClick={() => setPendingDismissed(selectedId)}>إخفاء</button>
            </span>
          )}
        </div>
      )}
      {selectedId && (
        <CartelaColorSwatchesPanel key={`${selectedId}-${colorsReload}`} cartelaId={selectedId} serialNo={form.serialNo} />
      )}
      </>
      )}

      {convertPv && selectedId && (
        <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-black/40 p-4" data-testid="convert-modal">
          <div className="max-h-[85vh] w-full max-w-2xl overflow-auto rounded-2xl bg-white p-5 space-y-3" dir="rtl">
            <h3 className="text-lg font-bold">تحويل الكارتيلة إلى مرتبطة بشجرة التصنيفات</h3>
            <p className="text-sm text-slate-600">الخامة: <b>{convertPv.material}</b> — الدسان: <b>{convertPv.dsan}</b>. الرقم التسلسلي والباركودات والصور والمواصفات وأكواد/أسماء/ترتيب ألوان الكارتيلة لن تتغير.</p>
            {!convertPv.treeMatched ? (
              <p className="rounded-lg bg-rose-50 p-3 text-sm text-rose-800">{convertPv.ambiguousMatches.length ? 'يوجد أكثر من تصنيف محتمل لهذه الخامة والدسان — لا يمكن التحويل قبل توحيد التسمية.' : 'لا يوجد تطابق مؤكد (الخامة + الدسان) في الشجرة.'}</p>
            ) : (
              <>
                <p className="text-sm">مطابق تماماً: <b>{convertPv.summary.matched}</b> — الاسم مختلف: <b>{convertPv.summary.nameDiffers}</b> — غير موجود بالشجرة: <b>{convertPv.summary.notInTree}</b> — ألوان بالشجرة ليست على الكارتيلة: <b>{convertPv.summary.treeOnly}</b></p>
                <table className="w-full text-sm"><thead><tr className="text-slate-500"><th className="text-start">الكود</th><th className="text-start">اسم الكارتيلة</th><th className="text-start">اسم الشجرة</th><th className="text-start">الحالة</th></tr></thead><tbody>
                  {convertPv.colours.map((c) => (<tr key={c.cartelaColorId} className="border-t"><td>{c.colorCode}</td><td>{c.name}</td><td>{c.treeName ?? '—'}</td><td>{c.status === 'MATCHED' ? 'مطابق (يُربط)' : c.status === 'NAME_DIFFERS' ? 'الاسم مختلف (يبقى كما هو)' : 'غير موجود بالشجرة (يبقى كما هو)'}</td></tr>))}
                </tbody></table>
              </>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" className="rounded-lg border px-4 py-2 text-sm font-bold" onClick={() => setConvertPv(null)}>إلغاء</button>
              {convertPv.treeMatched && (
                <button type="button" disabled={convertBusy} data-testid="convert-confirm" className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-bold text-white disabled:opacity-50" onClick={async () => { setConvertBusy(true); try { const r = await convertCartelaToTree(selectedId); setConvertPv(null); showToast({ type: 'success', message: `تم التحويل وربط ${r.linkedColours} لوناً مطابقاً` }); await loadOne(selectedId); await loadList(); } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'فشل التحويل' }); } finally { setConvertBusy(false); } }}>تأكيد التحويل</button>
              )}
            </div>
          </div>
        </div>
      )}
      {dupInfo && (
        <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" data-testid="cartela-dup-dialog">
          <div className="w-full max-w-md rounded-xl bg-white p-4 shadow-xl">
            <h3 className="mb-2 text-base font-bold text-rose-700">كارتيلة مكررة</h3>
            <p className="mb-4 text-sm text-slate-700">{dupInfo.message}</p>
            <div className="flex justify-end gap-2">
              <button type="button" className="rounded-lg border border-slate-300 px-4 py-2 text-sm font-bold text-slate-700" onClick={() => setDupInfo(null)}>إغلاق</button>
              <button type="button" className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-bold text-white" data-testid="cartela-dup-open" onClick={() => { const id = dupInfo.id; setDupInfo(null); void loadOne(id); setTreeModal({ cartelaId: id }); }}>فتح الكارتيلة الأصلية وإضافة الألوان إليها</button>
            </div>
          </div>
        </div>
      )}
      {reconcileModal && (
        <CartelaStockReconcileModal cartelaId={reconcileModal.cartelaId} onClose={() => { setReconcileModal(null); setTreeTick((n) => n + 1); }} onChanged={() => { void loadList(); setTreeTick((n) => n + 1); setColorsReload((n) => n + 1); }} />
      )}
      {treeModal && (
        <CartelaTreeColorsModal
          cartelaId={treeModal.cartelaId}
          onClose={() => { setTreeModal(null); setTreeTick((n) => n + 1); }}
          onChanged={() => { void loadList(); setTreeTick((n) => n + 1); setColorsReload((n) => n + 1); }}
        />
      )}
      {taxonomyOpen && <TaxonomyManagerModal focusCategoryId={null} onClose={() => { setTaxonomyOpen(false); setTreeTick((n) => n + 1); setColorsReload((n) => n + 1); }} />}

      {bulkPreview && (
        <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true">
          <div className="flex max-h-[92vh] w-full max-w-3xl flex-col rounded-xl bg-white p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <h3 className="text-base font-bold text-slate-900">{t('registry.bulkPreviewTitle', { count: bulkPreview.previews.length })}</h3>
              <span className="font-mono text-xs text-slate-500" dir="ltr">{CARTELA_WIDTH_MM}×{CARTELA_HEIGHT_MM} mm</span>
            </div>
            <div className="grid flex-1 grid-cols-1 gap-3 overflow-auto sm:grid-cols-2">
              {bulkPreview.previews.map((p) => (
                <div key={p.id} className="space-y-1">
                  <div className="truncate text-xs font-bold text-slate-600">{p.title}</div>
                  <CartelaPreviewFrame html={p.html} />
                </div>
              ))}
            </div>
            <div className="mt-3 flex justify-end gap-2">
              <button type="button" onClick={() => setBulkPreview(null)} className="rounded-lg border border-slate-200 px-3 py-2 text-sm">
                {t('tree.previewClose')}
              </button>
              <button
                type="button"
                onClick={() => {
                  const html = bulkPreview.html;
                  setBulkPreview(null);
                  void Promise.all(bulkPreview.previews.map(p=>requestCartelaPrint(p.id))).then(()=>printHtml(html,'dialog',`cartela-batch-${todayYmd()}`)).catch(e=>showToast({type:'error',message:e.message}));
                }}
                className="rounded-lg bg-indigo-600 px-3 py-2 text-sm font-bold text-white"
              >
                {t('registry.bulkPrint')}
              </button>
            </div>
          </div>
        </div>
      )}

      {registryPreview && (
        <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-md rounded-xl bg-white p-4 space-y-3">
            <div className="flex items-center justify-between gap-2 text-sm">
              <span className="font-bold text-slate-800">{t('preview.title')}</span>
              <span className="font-mono text-xs text-slate-500" dir="ltr">
                {CARTELA_WIDTH_MM}×{CARTELA_HEIGHT_MM} mm
              </span>
            </div>
            <CartelaPreviewFrame html={registryPreview.html} />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRegistryPreview(null)}
                className="rounded-lg border border-slate-200 px-3 py-2 text-sm"
              >
                {t('tree.previewClose')}
              </button>
              <button
                type="button"
                onClick={() => {
                  const id = registryPreview.id;
                  setRegistryPreview(null);
                  void handleRegistryPrint(id);
                }}
                className="rounded-lg bg-slate-900 px-3 py-2 text-sm font-bold text-white"
              >
                {t('tree.printCartelaSticker')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
