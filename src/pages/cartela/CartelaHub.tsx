import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  Barcode,
  Check,
  ClipboardList,
  Eye,
  EyeOff,
  FileSpreadsheet,
  LayoutGrid,
  Layers,
  Link2,
  Loader2,
  Package,
  Palette,
  Plus,
  Printer,
  Search,
  ShieldCheck,
  Table2,
  Unlink,
  X,
} from 'lucide-react';
import { ClotexModal } from '../../components/common/ClotexModal';
import { useToast } from '../../components/NonBlockingToast';
import { CartelaWarehouseFilter } from '../../components/cartela/CartelaWarehouseFilter';
import { CartelaStockReconcileModal } from '../../components/cartela/CartelaStockReconcileModal';
import { CartelaTreeColorsModal } from '../../components/cartela/CartelaTreeColorsModal';
import { states } from '../../components/cartela/CartelaLifecycle';
import { CartelaAuditHubTab } from '../../components/cartela/hub/CartelaAuditHubTab';
import { CartelaCreateEditModal } from '../../components/cartela/hub/CartelaCreateEditModal';
import { CartelaCustodyHubTab } from '../../components/cartela/hub/CartelaCustodyHubTab';
import { CartelaDetailDrawer, type DrawerTabKey } from '../../components/cartela/hub/CartelaDetailDrawer';
import { CartelaQuickInquiryPanel } from '../../components/cartela/hub/CartelaQuickInquiryPanel';
import {
  cartelaRowToLabelData,
  getSharedCartelaQrSvg,
  LazyStickerPreviewCard,
  useSharedCartelaQrSvg,
} from '../../components/cartela/hub/LazyStickerPreviewCard';
import { usePermissions } from '../../hooks/usePermissions';
import {
  cartelaPrimaryIdentity,
  getCartelaLabel,
  listCartelaLabels,
  requestCartelaPrint,
  type CartelaLabelDto,
  type CartelaLabelListItem,
} from '../../lib/api/cartelaApi';
import { todayYmd } from '../../lib/businessDate';
import { useElectronSettings } from '../../lib/electron/useElectronSettings';
import { exportRowsToExcel } from '../../lib/excelExport';
import { useLiveRefresh } from '../../lib/liveSync';
import { canUseSilentLabelPrinting, getPrintAdapter } from '../../lib/printing/printAdapters';
import {
  buildCartelaLabelHtml,
  buildCartelaLabelPreviewHtml,
  buildCartelaLabelsBatchHtml,
  CARTELA_HEIGHT_MM,
  CARTELA_WIDTH_MM,
} from '../../lib/printing/renderCartelaLabel';
import { useUiPreferences } from '../../theme/uiPreferencesStore';
import { CartelaColorsIndex } from './CartelaColorsIndex';
import { CartelaStock } from './CartelaStock';

export type CartelaHubTabKey = 'library' | 'colors' | 'stock' | 'custody' | 'audit';
type LibraryChipFilter = 'ALL' | 'LINKED' | 'IN_STOCK' | 'EXHAUSTED' | 'EXTERNAL';

const PAGE_CHUNK = 48;

const fmtQty = (raw: string | number | undefined | null): string => {
  const n = Number(raw ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  return n.toLocaleString('en-US', { maximumFractionDigits: 2 });
};

export interface CartelaHubProps {
  initialTab?: CartelaHubTabKey;
  initialCustodyMode?: 'registry' | 'deliver' | 'return';
}

export const CartelaHub: React.FC<CartelaHubProps> = ({
  initialTab = 'library',
  initialCustodyMode = 'registry',
}) => {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const { showToast } = useToast();
  const { user } = usePermissions();
  const { settings } = useElectronSettings();
  const qrSvg = useSharedCartelaQrSvg();

  // دور المستخدم: حجب أزرار الإنشاء والإدارة عن دور القراءة فقط (viewer)
  const canManage = Boolean(user && user.role !== 'viewer');
  const canSilent = canUseSilentLabelPrinting({
    silentLabelPrintingEnabled: settings?.silentLabelPrintingEnabled,
    defaultLabelPrinterName: settings?.defaultLabelPrinterName,
  });

  // تفضيل العرض محفوظ لكل مستخدم وفرع، ومرتبط بإعدادات المظهر والتنقل
  const viewMode = useUiPreferences((s) => s.cartelaViewMode);
  const setViewMode = useUiPreferences((s) => s.setCartelaViewMode);

  const [activeTab, setActiveTab] = useState<CartelaHubTabKey>(initialTab);
  const [custodyMode, setCustodyMode] = useState<'registry' | 'deliver' | 'return'>(initialCustodyMode);
  const [quickInquiryMode, setQuickInquiryMode] = useState<boolean>(
    () => searchParams.get('inquiry') === '1',
  );

  // حالة المكتبة
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [warehouseIds, setWarehouseIds] = useState<string[]>([]);
  const [lifecycleStatus, setLifecycleStatus] = useState<string>('active');
  const [chipFilter, setChipFilter] = useState<LibraryChipFilter>('ALL');
  const [items, setItems] = useState<CartelaLabelListItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [visibleLimit, setVisibleLimit] = useState(PAGE_CHUNK);
  const loadMoreRef = useRef<HTMLDivElement>(null);

  // التحديد الجماعي والطباعة
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [hideLogoOnPrint, setHideLogoOnPrint] = useState<boolean>(() => {
    try {
      return localStorage.getItem('clotex.cartela.hideLogoOnPrint') === '1';
    } catch {
      return false;
    }
  });
  const [batchPreview, setBatchPreview] = useState<{
    ids: string[];
    batchHtml: string;
    cards: Array<{ id: string; serialNo: string; headline: string; previewHtml: string }>;
  } | null>(null);
  const [printingBatch, setPrintingBatch] = useState(false);

  // الدرج الجانبي ونوافذ الإنشاء/التعديل/المطابقة
  const [drawerState, setDrawerState] = useState<{ id: string; tab: DrawerTabKey } | null>(null);
  const [createEditModal, setCreateEditModal] = useState<{ open: boolean; editId: string | null }>({
    open: false,
    editId: null,
  });
  const [directTreeColorsId, setDirectTreeColorsId] = useState<string | null>(null);
  const [directReconcileId, setDirectReconcileId] = useState<string | null>(null);

  // مزامنة التبويب مع المسارات المحفوظة (/cartela/library, /cartela/colors, /cartela/stock, /cartela/delivery, /cartela/custody)
  useEffect(() => {
    setActiveTab(initialTab);
    setCustodyMode(initialCustodyMode);
  }, [initialTab, initialCustodyMode, location.pathname]);

  // دعم الروابط العميقة (?new=1, ?cartela=<id>&suggest=1, ?cartela=<id>&reconcile=1)
  useEffect(() => {
    const cId = searchParams.get('cartela');
    const isNew = searchParams.get('new') === '1';
    const isSuggest = searchParams.get('suggest') === '1';
    const isReconcile = searchParams.get('reconcile') === '1';
    if (isNew && canManage) {
      setCreateEditModal({ open: true, editId: null });
    }
    if (cId) {
      if (isSuggest) setDirectTreeColorsId(cId);
      else if (isReconcile) setDirectReconcileId(cId);
      else setDrawerState({ id: cId, tab: 'specs' });
    }
    if (isNew || cId) {
      const next = new URLSearchParams(searchParams);
      next.delete('new');
      next.delete('cartela');
      next.delete('suggest');
      next.delete('reconcile');
      setSearchParams(next, { replace: true });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(search.trim());
      setVisibleLimit(PAGE_CHUNK);
    }, 220);
    return () => window.clearTimeout(timer);
  }, [search]);

  const loadLibrary = useCallback(async () => {
    setLoading(true);
    try {
      const rows = await listCartelaLabels(debouncedSearch, warehouseIds, lifecycleStatus);
      setItems(rows);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تحميل مكتبة الكارتيلات' });
    } finally {
      setLoading(false);
    }
  }, [debouncedSearch, warehouseIds, lifecycleStatus, showToast]);

  useEffect(() => {
    void loadLibrary();
  }, [loadLibrary]);

  useLiveRefresh(['inventory'], () => void loadLibrary());

  const filteredItems = useMemo(() => {
    return items.filter((item) => {
      const isLinked = Boolean(item.linked || item.fabric_item_id);
      if (chipFilter === 'LINKED') return isLinked;
      if (chipFilter === 'IN_STOCK') return isLinked && Boolean(item.has_stock && Number(item.stock_rolls ?? 0) > 0);
      if (chipFilter === 'EXHAUSTED') return isLinked && (!item.has_stock || Number(item.stock_rolls ?? 0) === 0);
      if (chipFilter === 'EXTERNAL') return !isLinked;
      return true;
    });
  }, [items, chipFilter]);

  const visibleItems = useMemo(
    () => filteredItems.slice(0, visibleLimit),
    [filteredItems, visibleLimit],
  );

  // تحميل تدريجي تلقائي عند الوصول لأسفل الشبكة
  useEffect(() => {
    const node = loadMoreRef.current;
    if (!node || visibleLimit >= filteredItems.length || typeof IntersectionObserver === 'undefined') return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setVisibleLimit((cur) => Math.min(filteredItems.length, cur + PAGE_CHUNK));
        }
      },
      { rootMargin: '320px 0px' },
    );
    obs.observe(node);
    return () => obs.disconnect();
  }, [visibleLimit, filteredItems.length]);

  const toggleHideLogo = () => {
    setHideLogoOnPrint((cur) => {
      const next = !cur;
      try {
        localStorage.setItem('clotex.cartela.hideLogoOnPrint', next ? '1' : '0');
      } catch {
        /* ignore */
      }
      return next;
    });
  };

  const toggleSelectOne = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handlePrintSingle = useCallback(
    async (target: CartelaLabelListItem | CartelaLabelDto) => {
      try {
        const qr = qrSvg || (await getSharedCartelaQrSvg());
        const full =
          'composition' in target && target.width_value !== undefined
            ? target
            : target.width_value !== undefined
            ? target
            : await getCartelaLabel(target.id);
        const html = buildCartelaLabelHtml(cartelaRowToLabelData(full, qr, hideLogoOnPrint));
        const adapter = getPrintAdapter();
        const res = await adapter.print(html, {
          pageSize: 'label',
          widthMm: CARTELA_WIDTH_MM,
          heightMm: CARTELA_HEIGHT_MM,
          copies: 1,
          silent: canSilent,
          printerName: canSilent ? settings?.defaultLabelPrinterName || undefined : undefined,
        });
        if (res.ok) {
          void requestCartelaPrint(target.id, 'طباعة ستيكر كارتيلة 80×50').catch(() => undefined);
          showToast({ type: 'success', message: `تم إرسال ستيكر الكارتيلة #${target.serial_no} للطباعة` });
        } else {
          showToast({ type: 'error', message: res.error || 'تعذّرت الطباعة' });
        }
      } catch (e) {
        showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّرت طباعة الستيكر' });
      }
    },
    [qrSvg, hideLogoOnPrint, canSilent, settings?.defaultLabelPrinterName, showToast],
  );

  const handleOpenBatchPreview = async () => {
    const ids = [...selectedIds];
    if (!ids.length) return;
    try {
      const qr = qrSvg || (await getSharedCartelaQrSvg());
      const byId = new Map(items.map((i) => [i.id, i]));
      const chosen = ids.map((id) => byId.get(id)).filter((x): x is CartelaLabelListItem => Boolean(x));
      if (!chosen.length) return;
      const labelDatas = chosen.map((row) => cartelaRowToLabelData(row, qr, hideLogoOnPrint));
      const batchHtml = buildCartelaLabelsBatchHtml(labelDatas);
      const cards = chosen.map((row, idx) => ({
        id: row.id,
        serialNo: row.serial_no,
        headline: cartelaPrimaryIdentity(row).headline,
        previewHtml: buildCartelaLabelPreviewHtml(labelDatas[idx]),
      }));
      setBatchPreview({ ids: chosen.map((c) => c.id), batchHtml, cards });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تجهيز الطباعة الجماعية' });
    }
  };

  const handleConfirmBatchPrint = async () => {
    if (!batchPreview) return;
    setPrintingBatch(true);
    try {
      const adapter = getPrintAdapter();
      const res = await adapter.print(batchPreview.batchHtml, {
        pageSize: 'label',
        widthMm: CARTELA_WIDTH_MM,
        heightMm: CARTELA_HEIGHT_MM,
        copies: 1,
        silent: canSilent,
        printerName: canSilent ? settings?.defaultLabelPrinterName || undefined : undefined,
      });
      if (res.ok) {
        for (const id of batchPreview.ids) {
          void requestCartelaPrint(id, 'طباعة جماعية 80×50 من مركز الكارتيلات').catch(() => undefined);
        }
        showToast({ type: 'success', message: `تم إرسال ${batchPreview.ids.length} ستيكر للطباعة` });
        setBatchPreview(null);
        setSelectedIds(new Set());
      } else {
        showToast({ type: 'error', message: res.error || 'تعذّرت الطباعة الجماعية' });
      }
    } finally {
      setPrintingBatch(false);
    }
  };

  const handleExportExcel = () => {
    const source =
      selectedIds.size > 0 ? filteredItems.filter((i) => selectedIds.has(i.id)) : filteredItems;
    if (!source.length) {
      showToast({ type: 'warning', message: 'لا توجد كارتيلات لتصديرها' });
      return;
    }
    const header = [
      'SERIAL',
      'ART CODE (اسم الخامة)',
      'DESIGN NO (كود الدسان)',
      'حالة الارتباط',
      'العرض',
      'الوزن GSM',
      'عدد الألوان',
      'ألوان متوفرة',
      'أتواب متاحة',
      'الطول المتاح (م)',
      'الوزن المتاح (كغ)',
      'نسخ KC متاحة',
      'نسخ KC مسلّمة',
    ];
    const dataRows = source.map((r) => [
      r.serial_no,
      r.art_code || '',
      r.design_no || '',
      r.linked || r.fabric_item_id ? 'مرتبطة بالمخزون' : r.external_kind === 'TREE' ? 'مرتبطة بالشجرة' : 'خارجية مستقلة',
      r.width_value ? `${r.width_value} ${r.width_unit ?? 'cm'}` : '',
      r.weight_value ? `${r.weight_value} ${r.weight_unit ?? 'gr/m²'}` : '',
      Number(r.color_count ?? 0),
      Number(r.colors_in_stock ?? 0),
      r.linked ? Number(r.stock_rolls ?? 0) : '',
      r.linked ? Number(r.stock_meters ?? 0) : '',
      r.linked ? Number(r.stock_kg ?? 0) : '',
      r.copies_tracked && r.copies_available != null ? r.copies_available : '',
      Number(r.copies_held ?? 0),
    ]);
    exportRowsToExcel([header, ...dataRows], `cartela-hub-${todayYmd()}`, 'الكارتيلات');
  };

  const handleSwitchTab = (next: CartelaHubTabKey) => {
    setActiveTab(next);
    const routeMap: Record<CartelaHubTabKey, string> = {
      library: '/cartela/library',
      colors: '/cartela/colors',
      stock: '/cartela/stock',
      custody: '/cartela/custody',
      audit: '/cartela/library',
    };
    if (next !== 'audit' && location.pathname !== routeMap[next] && !(next === 'library' && location.pathname === '/cartela')) {
      navigate(routeMap[next], { replace: true });
    }
  };

  const chipCounts = useMemo(() => {
    let linked = 0;
    let inStock = 0;
    let exhausted = 0;
    let external = 0;
    for (const i of items) {
      const isL = Boolean(i.linked || i.fabric_item_id);
      if (isL) {
        linked += 1;
        if (i.has_stock && Number(i.stock_rolls ?? 0) > 0) inStock += 1;
        else exhausted += 1;
      } else {
        external += 1;
      }
    }
    return { all: items.length, linked, inStock, exhausted, external };
  }, [items]);

  const navTabs: Array<{
    key: CartelaHubTabKey;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
  }> = [
    { key: 'library', label: 'المكتبة', icon: Layers },
    { key: 'colors', label: 'الألوان', icon: Palette },
    { key: 'stock', label: 'مخزون النسخ', icon: Package },
    { key: 'custody', label: 'التسليم والعهد', icon: ClipboardList },
    { key: 'audit', label: 'التدقيق والمطابقة', icon: ShieldCheck },
  ];

  return (
    <div className="min-h-full space-y-4 bg-[#F8F8FA] pb-20 text-[#242333]" dir="rtl" data-testid="cartela-hub-page">
      {/* الترويسة الموحّدة الهادئة لمركز الكارتيلات + زر أساسي واحد فقط */}
      <header className="rounded-2xl border border-[#E5E3EB] bg-white px-4 py-3.5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-lg font-black text-[#242333]">الكارتيلات</h1>
              <span className="rounded-full bg-[#F8F8FA] px-2.5 py-0.5 text-xs font-bold text-slate-600">
                {items.length} كارتيلة
              </span>
            </div>
            <p className="mt-0.5 text-xs text-slate-500">
              {quickInquiryMode
                ? 'وضع المسح والاستعلام السريع للمبيعات والمستودع — تم إخفاء الأدوات الإدارية للتركيز.'
                : 'الهوية الرسمية: ART CODE ← DESIGN NO ← SERIAL · ستيكر 80×50 · عهد النسخ المادية (KC)'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setQuickInquiryMode((v) => !v)}
              data-testid="cartela-toggle-quick-inquiry-btn"
              className={`inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-black transition ${
                quickInquiryMode
                  ? 'border-[#54349A] bg-[#54349A]/10 text-[#54349A]'
                  : 'border-[#E5E3EB] bg-[#F8F8FA] text-[#242333] hover:border-[#54349A]/40 hover:bg-white'
              }`}
            >
              <Barcode className="h-4 w-4 text-[#54349A]" />
              {quickInquiryMode ? 'إنهاء وضع المسح السريع' : 'وضع المسح والاستعلام السريع'}
            </button>

            {/* الزر الأساسي الأرجواني الوحيد — يختفي أثناء وضع الاستعلام السريع وعن دور المشاهدة فقط */}
            {!quickInquiryMode && canManage && (
              <button
                type="button"
                onClick={() => setCreateEditModal({ open: true, editId: null })}
                data-testid="cartela-new-primary-btn"
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#54349A] px-4 py-2 text-xs font-black text-white shadow-xs transition hover:bg-[#462a82]"
              >
                <Plus className="h-4 w-4" /> + كارتيلة جديدة
              </button>
            )}
          </div>
        </div>

        {/* التبويبات الخمسة الموحّدة — تختفي أثناء وضع المسح السريع لإخفاء الأدوات الإدارية */}
        {!quickInquiryMode && (
          <nav
            aria-label="تبويبات مركز الكارتيلات"
            className="mt-3 flex gap-1 overflow-x-auto border-t border-[#E5E3EB]/80 pt-2.5"
          >
            {navTabs.map((t) => {
              const Icon = t.icon;
              const active = activeTab === t.key;
              return (
                <button
                  key={t.key}
                  type="button"
                  data-testid={`cartela-hub-tab-${t.key}`}
                  onClick={() => handleSwitchTab(t.key)}
                  className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-black transition ${
                    active
                      ? 'bg-[#54349A] text-white shadow-xs'
                      : 'text-slate-600 hover:bg-[#F8F8FA] hover:text-[#242333]'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {t.label}
                </button>
              );
            })}
          </nav>
        )}
      </header>

      {/* وضع المسح والاستعلام السريع (يُخفي الأدوات الإدارية ويعرض بطاقة التوفر الفوري فقط) */}
      {quickInquiryMode ? (
        <CartelaQuickInquiryPanel
          warehouseIds={warehouseIds}
          canCreateReservationOrOrder={canManage}
          onOpenCartelaDrawer={(id) => setDrawerState({ id, tab: 'specs' })}
        />
      ) : activeTab === 'library' ? (
        <section className="space-y-3" data-testid="cartela-hub-library-section">
          {/* شريط البحث الموحّد + تبديل العرض (كروت الستيكر / جدول كثيف) + فلاتر الحالة */}
          <div className="overflow-hidden rounded-2xl border border-[#E5E3EB] bg-white shadow-xs">
            <div className="flex flex-col gap-2.5 p-3.5 lg:flex-row lg:items-center lg:justify-between">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
                <input
                  type="text"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="بحث موحّد: ART CODE (اسم الخامة)، DESIGN NO (الدسان)، SERIAL (0014)، أو باركود لون..."
                  data-testid="cartela-library-search-input"
                  className="w-full rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] py-2.5 pr-9 pl-8 text-xs font-bold text-[#242333] focus:border-[#54349A] focus:bg-white focus:outline-none"
                />
                {search && (
                  <button
                    type="button"
                    aria-label="مسح البحث"
                    onClick={() => setSearch('')}
                    className="absolute left-2.5 top-1/2 -translate-y-1/2 rounded p-1 text-slate-400 hover:text-slate-700"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={lifecycleStatus}
                  onChange={(e) => setLifecycleStatus(e.target.value)}
                  aria-label="حالة الكارتيلة"
                  data-testid="cartela-lifecycle-filter"
                  className="rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-2.5 py-2 text-xs font-bold text-[#242333]"
                >
                  <option value="active">الفعّالة فقط</option>
                  <option value="all">كل الحالات</option>
                  <option value="paused">الموقوفة</option>
                  <option value="replaced">المستبدلة</option>
                  <option value="cancelled">الملغاة</option>
                </select>

                <button
                  type="button"
                  onClick={toggleHideLogo}
                  title="إظهار أو إخفاء شعار CLOTEX في معاينة وطباعة الستيكر"
                  className="inline-flex items-center gap-1 rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-2.5 py-2 text-xs font-bold text-slate-700 hover:bg-white"
                >
                  {hideLogoOnPrint ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  {hideLogoOnPrint ? 'بلا شعار' : 'مع الشعار'}
                </button>

                <button
                  type="button"
                  onClick={handleExportExcel}
                  data-testid="cartela-export-excel-btn"
                  className="inline-flex items-center gap-1 rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-2.5 py-2 text-xs font-bold text-slate-700 hover:bg-white"
                >
                  <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-700" /> Excel
                </button>

                {/* مبدّل العرض المتصل بتفضيلات المستخدم والفرع */}
                <div
                  className="flex items-center rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] p-0.5 text-xs"
                  data-testid="cartela-view-mode-toggle"
                >
                  <button
                    type="button"
                    data-testid="cartela-view-cards-btn"
                    onClick={() => setViewMode('cards')}
                    className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 font-black transition ${
                      viewMode === 'cards'
                        ? 'bg-[#54349A] text-white shadow-xs'
                        : 'text-slate-600 hover:text-[#242333]'
                    }`}
                  >
                    <LayoutGrid className="h-3.5 w-3.5" /> كروت الستيكر
                  </button>
                  <button
                    type="button"
                    data-testid="cartela-view-table-btn"
                    onClick={() => setViewMode('table')}
                    className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 font-black transition ${
                      viewMode === 'table'
                        ? 'bg-[#54349A] text-white shadow-xs'
                        : 'text-slate-600 hover:text-[#242333]'
                    }`}
                  >
                    <Table2 className="h-3.5 w-3.5" /> جدول كثيف
                  </button>
                </div>
              </div>
            </div>

            {/* شرائح الفلترة السريعة */}
            <div className="flex flex-wrap items-center gap-1.5 border-t border-slate-100 px-3.5 py-2 text-xs">
              {(
                [
                  ['ALL', `الكل (${chipCounts.all})`],
                  ['LINKED', `مرتبطة بالمخزون (${chipCounts.linked})`],
                  ['IN_STOCK', `متوفر قماشها (${chipCounts.inStock})`],
                  ['EXHAUSTED', `نافد قماشها 0 (${chipCounts.exhausted})`],
                  ['EXTERNAL', `خارجية غير مرتبطة (${chipCounts.external})`],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  data-testid={`cartela-chip-${key}`}
                  onClick={() => {
                    setChipFilter(key);
                    setVisibleLimit(PAGE_CHUNK);
                  }}
                  className={`rounded-full px-3 py-1 font-bold transition ${
                    chipFilter === key
                      ? 'bg-[#242333] text-white'
                      : 'bg-[#F8F8FA] text-slate-600 hover:bg-slate-200/70'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <CartelaWarehouseFilter selected={warehouseIds} onChange={setWarehouseIds} />
          </div>

          {/* محتوى المكتبة: كروت الستيكر الكسولة أو الجدول الكثيف */}
          {loading ? (
            <div className="flex items-center justify-center gap-2 rounded-2xl border border-[#E5E3EB] bg-white py-16 text-sm font-bold text-slate-500">
              <Loader2 className="h-5 w-5 animate-spin text-[#54349A]" /> جاري تحميل الكارتيلات...
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="rounded-2xl border border-[#E5E3EB] bg-white py-16 text-center">
              <p className="text-sm font-black text-[#242333]">لا توجد كارتيلات مطابقة للبحث أو الفلتر الحالي</p>
              <p className="mt-1 text-xs text-slate-500">جرّب مسح شروط البحث أو إنشاء كارتيلة جديدة.</p>
            </div>
          ) : viewMode === 'cards' ? (
            <div className="space-y-4">
              <div
                className="grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4"
                data-testid="cartela-sticker-cards-grid"
              >
                {visibleItems.map((item) => (
                  <LazyStickerPreviewCard
                    key={item.id}
                    item={item}
                    qrSvg={qrSvg}
                    selected={selectedIds.has(item.id)}
                    hideLogo={hideLogoOnPrint}
                    activeDrawerId={drawerState?.id ?? null}
                    onToggleSelect={toggleSelectOne}
                    onOpen={(it) => setDrawerState({ id: it.id, tab: 'specs' })}
                    onQuickPrint={(it) => void handlePrintSingle(it)}
                  />
                ))}
              </div>

              {visibleLimit < filteredItems.length && (
                <div ref={loadMoreRef} className="flex justify-center py-3">
                  <button
                    type="button"
                    onClick={() => setVisibleLimit((cur) => Math.min(filteredItems.length, cur + PAGE_CHUNK))}
                    className="rounded-xl border border-[#E5E3EB] bg-white px-5 py-2 text-xs font-black text-[#54349A] shadow-xs hover:border-[#54349A]"
                  >
                    عرض المزيد ({visibleItems.length} من {filteredItems.length})
                  </button>
                </div>
              )}
            </div>
          ) : (
            /* وضع الجدول الكثيف (بدون عمود الاسم المختصر نهائياً) */
            <div className="overflow-hidden rounded-2xl border border-[#E5E3EB] bg-white shadow-xs" data-testid="cartela-dense-table">
              <div className="overflow-x-auto">
                <table className="w-full min-w-[780px] text-right text-xs">
                  <thead className="border-b border-[#E5E3EB] bg-[#F8F8FA] text-[11px] font-black text-slate-600">
                    <tr>
                      <th className="w-10 px-3 py-2.5">
                        <input
                          type="checkbox"
                          aria-label="تحديد الكل"
                          checked={visibleItems.length > 0 && visibleItems.every((i) => selectedIds.has(i.id))}
                          onChange={(e) => {
                            if (e.target.checked) {
                              setSelectedIds(new Set(visibleItems.map((i) => i.id)));
                            } else {
                              setSelectedIds(new Set());
                            }
                          }}
                          className="accent-[#54349A]"
                        />
                      </th>
                      <th className="px-3 py-2.5">SERIAL</th>
                      <th className="px-3 py-2.5">ART CODE (اسم الخامة)</th>
                      <th className="px-3 py-2.5">DESIGN NO (الدسان)</th>
                      <th className="px-3 py-2.5">المواصفات</th>
                      <th className="px-3 py-2.5">الارتباط</th>
                      <th className="px-3 py-2.5">الألوان</th>
                      <th className="px-3 py-2.5">أتواب متاحة</th>
                      <th className="px-3 py-2.5">الطول (م)</th>
                      <th className="px-3 py-2.5">الوزن (كغ)</th>
                      <th className="px-3 py-2.5">نسخ KC</th>
                      <th className="px-3 py-2.5">طباعة</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {visibleItems.map((item) => {
                      const isLinked = Boolean(item.linked || item.fabric_item_id);
                      const meters = fmtQty(item.stock_meters);
                      const kg = fmtQty(item.stock_kg);
                      const rolls = Number(item.stock_rolls ?? 0);
                      return (
                        <tr
                          key={item.id}
                          onClick={() => setDrawerState({ id: item.id, tab: 'specs' })}
                          className="cursor-pointer transition hover:bg-[#F8F8FA]"
                        >
                          <td className="px-3 py-2" onClick={(e) => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              checked={selectedIds.has(item.id)}
                              onChange={() => toggleSelectOne(item.id)}
                              aria-label={`تحديد ${item.serial_no}`}
                              className="accent-[#54349A]"
                            />
                          </td>
                          <td dir="ltr" className="px-3 py-2 text-right font-mono font-black text-[#242333]">
                            #{item.serial_no}
                            {item.lifecycle !== 'active' && (
                              <span className="mr-1 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] text-amber-800">
                                {states[item.lifecycle] ?? item.lifecycle}
                              </span>
                            )}
                          </td>
                          <td dir="ltr" className="px-3 py-2 text-right font-black text-[#242333]">
                            {item.art_code || '—'}
                          </td>
                          <td dir="ltr" className="px-3 py-2 text-right font-mono font-bold text-[#54349A]">
                            {item.design_no || '—'}
                          </td>
                          <td dir="ltr" className="px-3 py-2 text-right font-mono text-[11px] text-slate-600">
                            {[
                              item.width_value ? `${item.width_value}${item.width_unit ?? 'cm'}` : '',
                              item.weight_value ? `${item.weight_value}gsm` : '',
                            ]
                              .filter(Boolean)
                              .join(' · ') || '—'}
                          </td>
                          <td className="px-3 py-2">
                            {isLinked ? (
                              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-bold text-emerald-700">
                                <Link2 className="h-3 w-3" /> مرتبطة
                              </span>
                            ) : item.external_kind === 'TREE' ? (
                              <span className="inline-flex items-center gap-1 rounded-full bg-violet-50 px-2 py-0.5 text-[11px] font-bold text-[#54349A]">
                                شجرة
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-bold text-slate-600">
                                <Unlink className="h-3 w-3" /> خارجية
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-2 font-bold text-slate-700">
                            {!isLinked ? (
                              <span className="text-slate-500">{item.color_count ?? 0} لون (خارجية)</span>
                            ) : (
                              `${item.colors_in_stock ?? 0} / ${item.color_count ?? 0}`
                            )}
                          </td>
                          <td className="px-3 py-2">
                            {!isLinked ? (
                              <span className="rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-bold text-slate-500">
                                غير مرتبطة
                              </span>
                            ) : rolls > 0 || meters || kg ? (
                              <span className="font-bold text-emerald-700">{rolls} توب</span>
                            ) : (
                              <span className="rounded-full bg-rose-50 px-2 py-0.5 text-[11px] font-bold text-rose-600">
                                0 — نافد
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-2 font-mono font-bold text-emerald-800">
                            {!isLinked ? (
                              <span className="font-sans text-slate-400">—</span>
                            ) : meters ? (
                              <><bdi dir="ltr">{meters}</bdi> <span className="font-sans">م</span></>
                            ) : (
                              <span className="text-slate-400">0</span>
                            )}
                          </td>
                          <td className="px-3 py-2 font-mono font-bold text-sky-800">
                            {!isLinked ? (
                              <span className="font-sans text-slate-400">—</span>
                            ) : kg ? (
                              <><bdi dir="ltr">{kg}</bdi> <span className="font-sans">كغ</span></>
                            ) : (
                              <span className="text-slate-400">0</span>
                            )}
                          </td>
                          <td className="px-3 py-2 font-bold text-slate-700">
                            {item.copies_tracked && item.copies_available != null ? `${item.copies_available} متاح · ` : ''}
                            مسلّم {item.copies_held ?? 0}
                          </td>
                          <td className="px-3 py-2" onClick={(e) => e.stopPropagation()}>
                            <button
                              type="button"
                              aria-label={`طباعة ${item.serial_no}`}
                              onClick={() => void handlePrintSingle(item)}
                              className="rounded-lg border border-[#E5E3EB] p-1.5 text-slate-600 hover:border-[#54349A] hover:text-[#54349A]"
                            >
                              <Printer className="h-3.5 w-3.5" />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {visibleLimit < filteredItems.length && (
                <div ref={loadMoreRef} className="flex justify-center border-t border-slate-100 py-3">
                  <button
                    type="button"
                    onClick={() => setVisibleLimit((cur) => Math.min(filteredItems.length, cur + PAGE_CHUNK))}
                    className="rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-4 py-1.5 text-xs font-black text-[#54349A]"
                  >
                    عرض المزيد ({visibleItems.length} من {filteredItems.length})
                  </button>
                </div>
              )}
            </div>
          )}
        </section>
      ) : activeTab === 'colors' ? (
        <CartelaColorsIndex
          embedded
          onOpenCartela={(id) => setDrawerState({ id, tab: 'colors' })}
        />
      ) : activeTab === 'stock' ? (
        <CartelaStock
          embedded
          onOpenCartela={(id) => setDrawerState({ id, tab: 'custody' })}
        />
      ) : activeTab === 'custody' ? (
        <CartelaCustodyHubTab
          initialMode={custodyMode}
          canManage={canManage}
          onOpenCartela={(id) => setDrawerState({ id, tab: 'custody' })}
        />
      ) : (
        <CartelaAuditHubTab
          items={items}
          canManage={canManage}
          onOpenDrawer={(id, tab = 'admin') => setDrawerState({ id, tab })}
          onRefreshLibrary={() => void loadLibrary()}
        />
      )}

      {/* شريط التحديد الجماعي العائم — يظهر حصراً عند تحديد عنصر واحد على الأقل */}
      {!quickInquiryMode && activeTab === 'library' && selectedIds.size > 0 && (
        <div
          data-testid="cartela-floating-selection-bar"
          className="fixed inset-x-4 bottom-4 z-[1050] mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-2 rounded-2xl border border-[#54349A]/30 bg-[#242333] px-4 py-3 text-xs text-white shadow-2xl"
        >
          <div className="flex items-center gap-2 font-black">
            <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-[#54349A] text-white">
              <Check className="h-3.5 w-3.5" />
            </span>
            <span>تم تحديد {selectedIds.size} كارتيلة</span>
            <button
              type="button"
              onClick={() => setSelectedIds(new Set(filteredItems.map((i) => i.id)))}
              className="mr-2 text-[11px] font-bold text-violet-300 hover:underline"
            >
              تحديد الكل ({filteredItems.length})
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleExportExcel}
              className="inline-flex items-center gap-1 rounded-xl bg-white/10 px-3 py-1.5 font-bold text-white hover:bg-white/20"
            >
              <FileSpreadsheet className="h-3.5 w-3.5" /> تصدير المحدد
            </button>
            <button
              type="button"
              onClick={() => void handleOpenBatchPreview()}
              data-testid="cartela-batch-print-btn"
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#54349A] px-4 py-1.5 font-black text-white hover:bg-[#6642b8]"
            >
              <Printer className="h-3.5 w-3.5" /> طباعة جماعية 80×50
            </button>
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              className="rounded-xl px-2.5 py-1.5 font-bold text-slate-300 hover:text-white"
            >
              إلغاء
            </button>
          </div>
        </div>
      )}

      {/* درج تفاصيل الكارتيلة الجانبي */}
      {drawerState && (
        <CartelaDetailDrawer
          cartelaId={drawerState.id}
          initialTab={drawerState.tab}
          warehouseIds={warehouseIds}
          canManage={canManage}
          hideLogo={hideLogoOnPrint}
          onClose={() => setDrawerState(null)}
          onEditSpecs={(id) => setCreateEditModal({ open: true, editId: id })}
          onPrintSticker={(row) => void handlePrintSingle(row)}
          onSwitchCartela={(nextId) => setDrawerState({ id: nextId, tab: 'specs' })}
          onDataChanged={() => void loadLibrary()}
        />
      )}

      {/* نافذة إنشاء / تعديل الكارتيلة */}
      {createEditModal.open && (
        <CartelaCreateEditModal
          editId={createEditModal.editId}
          onClose={() => setCreateEditModal({ open: false, editId: null })}
          onOpenExisting={(existingId) => setDrawerState({ id: existingId, tab: 'colors' })}
          onSaved={(saved, opts) => {
            setCreateEditModal({ open: false, editId: null });
            void loadLibrary();
            if (opts?.printNow) {
              void handlePrintSingle(saved);
            }
            if (opts?.openTreeColors) {
              setDirectTreeColorsId(saved.id);
            } else {
              setDrawerState({ id: saved.id, tab: 'specs' });
            }
          }}
        />
      )}

      {/* نافذة معاينة الطباعة الجماعية 80×50 */}
      {batchPreview && (
        <ClotexModal
          title={`معاينة الطباعة الجماعية (${batchPreview.cards.length} ستيكر 80×50 مم)`}
          onClose={() => setBatchPreview(null)}
          maxWidth="max-w-4xl"
          testId="cartela-batch-print-modal"
          footer={
            <>
              <button
                type="button"
                onClick={() => setBatchPreview(null)}
                className="rounded-xl border border-[#E5E3EB] bg-white px-4 py-2 text-xs font-bold text-slate-700"
              >
                إغلاق
              </button>
              <button
                type="button"
                disabled={printingBatch}
                onClick={() => void handleConfirmBatchPrint()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#54349A] px-5 py-2 text-xs font-black text-white disabled:opacity-50"
              >
                {printingBatch ? <Loader2 className="h-4 w-4 animate-spin" /> : <Printer className="h-4 w-4" />}
                تأكيد إرسال {batchPreview.cards.length} للطباعة
              </button>
            </>
          }
        >
          <div className="grid max-h-[65vh] grid-cols-1 gap-3 overflow-y-auto sm:grid-cols-2">
            {batchPreview.cards.map((c) => (
              <div key={c.id} className="rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] p-2.5">
                <div dir="ltr" className="mb-1.5 flex items-center justify-between text-xs font-black text-[#242333]">
                  <span className="truncate">{c.headline}</span>
                  <span className="font-mono text-[#54349A]">#{c.serialNo}</span>
                </div>
                <div
                  className="w-full overflow-hidden rounded-lg border border-slate-300 bg-white"
                  style={{ aspectRatio: `${CARTELA_WIDTH_MM} / ${CARTELA_HEIGHT_MM}` }}
                >
                  <iframe title={`batch-${c.serialNo}`} srcDoc={c.previewHtml} scrolling="no" className="h-full w-full border-0" />
                </div>
              </div>
            ))}
          </div>
        </ClotexModal>
      )}

      {directTreeColorsId && (
        <CartelaTreeColorsModal
          cartelaId={directTreeColorsId}
          onClose={() => setDirectTreeColorsId(null)}
          onChanged={() => void loadLibrary()}
        />
      )}

      {directReconcileId && (
        <CartelaStockReconcileModal
          cartelaId={directReconcileId}
          onClose={() => setDirectReconcileId(null)}
          onChanged={() => void loadLibrary()}
        />
      )}
    </div>
  );
};
