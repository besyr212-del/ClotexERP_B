import { halfKey } from '../lib/workspace/sideHalf';
import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { StageBadge } from '../components/common/StageBadge';
import { useLiveRefresh } from '../lib/liveSync';
import { fmtDateTime } from '../lib/dateFormat';
import {
  Plus, QrCode, RefreshCw, ChevronDown,
  Eye, Printer,
  Package, Ruler, Weight, FileSpreadsheet,
  ArrowUp, ArrowDown, Barcode, X, Loader2, FileText,
  AlertTriangle, HelpCircle, SlidersHorizontal, Scale, MoveRight, History, PowerOff, RotateCcw,
  Copy,
  ShoppingCart,
  Factory,
  Lock,
} from 'lucide-react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  getFabricRollMovements,
  bulkLookupRolls,
  listFabricRolls,
  listRollLots,
  type InventoryMovementDto,
  type RollLotOption,
  updateFabricRoll,
  updateFabricRollStatus,
  type BulkRollStatusAction,
  type FabricRollDto,
  type FabricRollListFilters,
  type RollStatus,
} from '../lib/api/fabricRollsApi';
import { previewRollLabels } from '../lib/api/labelsApi';
import { printRollLabels } from '../lib/printing/printRollLabels';
import { listWarehouses, type ApiWarehouse } from '../lib/api/warehousesApi';
import { listFabricItems, updateFabricItem, type ApiFabricItem } from '../lib/api/fabricItemsApi';
import { listCategories, type ApiCategory } from '../lib/api/fabricCategoriesApi';
import { resolveFabricClassification } from '../lib/api/fabricClassificationApi';
import {
  activeCategories,
  categoryDisplayLabel,
  categoryMatchesValue,
  colorCodeMatchesCategory,
  isColorNameLevelCategory,
  isMaterialCodeLevelCategory,
} from '../lib/fabricCategoryLevels';
import { StockExcelImportModal } from './inventory/StockExcelImportModal';
import { ClassificationFilter, EMPTY_CLASS_FILTER, type ClassFilter } from '../components/inventory/ClassificationFilter';
import { CopyBarcodeButton } from '../components/inventory/CopyBarcodeButton';
import { copyText } from '../lib/copyText';
import { pickedRollsState } from '../lib/pickedRolls';
import { canMatrix } from '../lib/api/checkImagesApi';
import { restoreAccidentalInteractionLocks, useToast } from '../components/NonBlockingToast';
import {
  displayImportedColorCode,
  displayImportedColorName,
  displayInventoryMaterialCode,
} from '../lib/importDisplay';
import { rollColorSwatch } from '../lib/colorDisplay';
import { getRollLengthMeters, isRollInDraftSalesInvoice, summarizeRollAvailability } from '../lib/inventory/rollAvailability';
import { RollsReportModal, type RollsReportListFilters, type RollsReportScope } from '../components/inventory/RollsReportModal';
import { listPatterns, type FabricPattern } from '../lib/api/seasonApi';
import { RepairVoidedPurchaseRollsButton } from '../components/purchases/RepairVoidedPurchaseRollsButton';
import { SoldMaterialsReportModal } from '../components/inventory/SoldMaterialsReportModal';
import { RollTaxonomySearchResults } from '../components/inventory/RollTaxonomySearchResults';
import { RollBulkStatusAuditModal, RollBulkStatusModal } from '../components/inventory/RollBulkStatusModal';
import {
  RollDetailDrawer,
  countReservedRollsUnified,
  getRollDisplayStatusMeta,
  getRollLockedUnitInfo,
} from '../components/inventory/RollDetailDrawer';
import { RollSearchField } from '../components/inventory/RollSearchField';
import { isRollStrictlyAvailableForSale } from '../lib/inventory/rollAvailability';
import { isResultFor, latestOnly, materialOptions, rollsOfMaterial, visibleRolls, type RollSearchResult, type RollStatusFilter } from '../lib/inventory/rollSearchView';
import { NumberExplainModal, rollMovementTypeLabel } from '../components/common/NumberExplainModal';
import { canSeeInventoryCostUser } from '../lib/priceAccess';
import { usePermissions } from '../hooks/usePermissions';
import { useTranslation } from 'react-i18next';

// ─── Status helpers ──────────────────────────────────────────────────────────

function useStatusLabels(): Record<RollStatus, string> {
  const { t } = useTranslation('inventory');
  return {
    AVAILABLE: t('rollStatus.available'),
    RESERVED: t('rollStatus.reserved'),
    SOLD: t('rollStatus.sold'),
    DAMAGED: t('rollStatus.damaged'),
    TRANSFERRED: t('rollStatus.transferred'),
    INACTIVE: t('rollStatus.inactive'),
    AT_EXTERNAL_JOB: t('rollStatus.atExternalJob'),
  };
}

const ALL_STATUSES: RollStatus[] = [
  'AVAILABLE', 'RESERVED', 'SOLD', 'DAMAGED', 'TRANSFERRED', 'INACTIVE', 'AT_EXTERNAL_JOB',
];

const BULK_BTN = 'inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-[#D9CEF0] bg-white px-3 text-xs font-bold text-[#54349A] transition hover:bg-[#EDE9F7] sm:min-h-8';
/** حد حفظ الأتواب في الحجز على الخادم، ويُطبَّق على كل شاشة تستقبل المحدد كي لا يطول المسح. */
const MAX_SEND_SELECTED = 500;
// حد الخادم للدفعة الواحدة
const MAX_BULK_STATUS = 500;

/** عرض المخزون: افتراضيًا «متاح للبيع» فقط؛ «الكل» يُظهر الأرشيف والمباع. */
type InventoryScope = 'available' | 'sold' | 'inactive' | 'all';
type InventorySortableField = 'created_at' | 'item_name' | 'internal_code' | 'barcode' | 'color_name_ar';
type InventoryMaterialSort = { field: 'item_name' | 'internal_code'; dir: 'asc' | 'desc' };

/** حالة عرض المخزون المحفوظة بالجلسة (تبقى عند الذهاب لتفاصيل توب والرجوع) */
interface InventoryViewState {
  search: string; filterColorId: string; selectedMaterialCode: string; selectedMaterialName?: string; inventoryScope: InventoryScope;
  filterWarehouseId: string; classFilter: ClassFilter; sortBy: InventorySortableField; sortDir: 'asc' | 'desc';
  materialSort: InventoryMaterialSort; filterLot: string;
}
const INVENTORY_VIEW_KEY = halfKey('clotex.inventory.view.v1');
function loadInventoryView(): Partial<InventoryViewState> {
  try {
    const raw = sessionStorage.getItem(INVENTORY_VIEW_KEY);
    const v = raw ? (JSON.parse(raw) as Partial<InventoryViewState>) : {};
    return v && typeof v === 'object' ? v : {};
  } catch { return {}; }
}
function saveInventoryView(v: InventoryViewState): void {
  try { sessionStorage.setItem(INVENTORY_VIEW_KEY, JSON.stringify(v)); } catch { /* ignore */ }
}

function useScopeLabels(): Record<InventoryScope, string> {
  const { t } = useTranslation('inventory');
  return {
    available: t('scope.available'),
    sold: t('scope.sold'),
    inactive: t('scope.inactive'),
    all: t('scope.all'),
  };
}

// ─── Status change modal ─────────────────────────────────────────────────────

interface StatusModalProps {
  roll: FabricRollDto;
  onClose: () => void;
  onSave: (rollId: string, status: RollStatus, notes: string) => Promise<void>;
}

const StatusModal = ({ roll, onClose, onSave }: StatusModalProps) => {
  const { t } = useTranslation('inventory');
  const STATUS_LABELS = useStatusLabels();
  const [status, setStatus] = useState<RollStatus>(roll.status);
  const [notes, setNotes] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  const handleSave = async () => {
    if (status === roll.status) { onClose(); return; }
    setSaving(true); setErr('');
    try {
      await onSave(roll.id, status, notes);
      onClose();
    } catch (e: unknown) {
      setErr((e as { message?: string }).message ?? t('modal.status.genericError'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-md" dir="rtl">
        <div className="p-5 border-b border-slate-200">
          <h3 className="font-bold text-slate-900 text-lg">{t('modal.status.title')}</h3>
          <p className="text-sm text-slate-500 mt-1">{t('modal.status.barcodePrefix')}<span className="font-mono">{roll.barcode}</span><StageBadge stage={roll.item_fabric_stage} /></p>
        </div>
        <div className="p-5 space-y-4">
          <div>
            <label className="block text-sm font-bold text-slate-700 mb-1">{t('modal.status.newStatusLabel')}</label>
            <select
              value={status}
              onChange={e => setStatus(e.target.value as RollStatus)}
              className="w-full p-2.5 border border-slate-300 rounded-lg focus:ring-2 focus:ring-indigo-500"
            >
              {ALL_STATUSES.map(s => (
                <option key={s} value={s}>{STATUS_LABELS[s]}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="block text-sm font-bold text-slate-700 mb-1">{t('modal.status.notesLabel')}</label>
            <textarea
              value={notes}
              onChange={e => setNotes(e.target.value)}
              rows={2}
              className="w-full p-2.5 border border-slate-300 rounded-lg focus:ring-2 focus:ring-indigo-500 text-sm"
              placeholder={t('modal.status.notesPlaceholder')}
            />
          </div>
          {err && <p className="text-rose-600 text-sm font-bold">{err}</p>}
        </div>
        <div className="p-5 border-t border-slate-200 flex justify-end gap-3">
          <button onClick={onClose} className="px-4 py-2 border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 transition">{t('modal.status.cancel')}</button>
          <button
            onClick={handleSave}
            disabled={saving}
            className="px-5 py-2 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition font-bold disabled:opacity-50"
          >
            {saving ? t('modal.status.saving') : t('modal.status.save')}
          </button>
        </div>
      </div>
    </div>
  );
};

interface DeactivateRollModalProps {
  roll: FabricRollDto;
  saving: boolean;
  error: string;
  onClose: () => void;
  onConfirm: () => void;
}

const DeactivateRollModal = ({ roll, saving, error, onClose, onConfirm }: DeactivateRollModalProps) => {
  const { t } = useTranslation('inventory');
  return (
  <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" role="dialog" aria-modal="true">
    <div className="bg-white rounded-xl shadow-xl w-full max-w-md" dir="rtl">
      <div className="p-5 border-b border-slate-200">
        <h3 className="font-bold text-slate-900 text-lg">{t('modal.deactivate.title')}</h3>
        <p className="text-sm text-slate-500 mt-1">
          {t('modal.deactivate.barcodePrefix')}<span className="font-mono">{roll.barcode}</span>
        </p>
      </div>
      <div className="p-5 space-y-3">
        <p className="text-sm font-medium text-slate-700">
          {t('modal.deactivate.explanation')}
        </p>
        {error && <p className="text-rose-600 text-sm font-bold">{error}</p>}
      </div>
      <div className="p-5 border-t border-slate-200 flex justify-end gap-3">
        <button
          type="button"
          onClick={onClose}
          disabled={saving}
          className="px-4 py-2 border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 transition disabled:opacity-50"
        >
          {t('modal.deactivate.cancel')}
        </button>
        <button
          type="button"
          onClick={onConfirm}
          disabled={saving}
          className="px-5 py-2 bg-rose-600 text-white rounded-lg hover:bg-rose-700 transition font-bold disabled:opacity-50"
        >
          {saving ? t('modal.deactivate.saving') : t('modal.deactivate.confirm')}
        </button>
      </div>
    </div>
  </div>
  );
};

// ─── Stat card ───────────────────────────────────────────────────────────────

interface BulkDeactivateRollsModalProps {
  count: number;
  saving: boolean;
  error: string;
  onClose: () => void;
  onConfirm: () => void;
}

const BulkDeactivateRollsModal = ({ count, saving, error, onClose, onConfirm }: BulkDeactivateRollsModalProps) => {
  const { t } = useTranslation('inventory');
  return (
  <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4" role="dialog" aria-modal="true">
    <div className="bg-white rounded-xl shadow-xl w-full max-w-md" dir="rtl">
      <div className="p-5 border-b border-slate-200">
        <h3 className="font-bold text-slate-900 text-lg">{t('modal.bulkDeactivate.title')}</h3>
        <p className="text-sm text-slate-500 mt-1">
          {t('modal.bulkDeactivate.countLabel')}<span className="font-bold text-slate-900">{count.toLocaleString('en-US')}</span>
        </p>
      </div>
      <div className="p-5 space-y-3">
        <p className="text-sm font-medium text-slate-700">
          {t('modal.bulkDeactivate.explanation')}
        </p>
        {error && <p className="text-rose-600 text-sm font-bold">{error}</p>}
      </div>
      <div className="p-5 border-t border-slate-200 flex justify-end gap-3">
        <button
          type="button"
          onClick={onClose}
          disabled={saving}
          className="px-4 py-2 border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 transition disabled:opacity-50"
        >
          {t('modal.bulkDeactivate.cancel')}
        </button>
        <button
          type="button"
          onClick={onConfirm}
          disabled={saving || count === 0}
          className="px-5 py-2 bg-rose-600 text-white rounded-lg hover:bg-rose-700 transition font-bold disabled:opacity-50 inline-flex items-center gap-2"
        >
          {saving && <Loader2 className="w-4 h-4 animate-spin" />}
          {saving ? t('modal.bulkDeactivate.saving') : t('modal.bulkDeactivate.confirm')}
        </button>
      </div>
    </div>
  </div>
  );
};

function uniqueById<T extends { id: string }>(rows: T[]): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    unique.push(row);
  }
  return unique;
}

const inventoryCollator = new Intl.Collator(['ar', 'en'], {
  numeric: true,
  sensitivity: 'base',
});

function rollColorName(roll: FabricRollDto): string {
  return roll.color_name_ar ?? roll.color_name_tr ?? '';
}

function rollSortValue(roll: FabricRollDto, key: InventorySortableField): unknown {
  if (key === 'color_name_ar') return rollColorName(roll);
  return roll[key];
}

function compareRollValues(a: unknown, b: unknown, dir: 'asc' | 'desc'): number {
  const direction = dir === 'asc' ? 1 : -1;
  const aText = String(a ?? '').trim();
  const bText = String(b ?? '').trim();
  if (!aText && !bText) return 0;
  if (!aText) return 1;
  if (!bText) return -1;

  const aDate = Date.parse(aText);
  const bDate = Date.parse(bText);
  const maybeDates = /\d{4}-\d{2}-\d{2}|T\d{2}:\d{2}/.test(aText + bText);
  if (maybeDates && Number.isFinite(aDate) && Number.isFinite(bDate)) {
    return (aDate - bDate) * direction;
  }

  return inventoryCollator.compare(aText, bText) * direction;
}

function sortInventoryRolls(
  rows: FabricRollDto[],
  sortBy: InventorySortableField,
  sortDir: 'asc' | 'desc',
  materialSort: InventoryMaterialSort,
): FabricRollDto[] {
  return [...rows].sort((a, b) => {
    if (sortBy === 'color_name_ar') {
      const material = compareRollValues(
        rollSortValue(a, materialSort.field),
        rollSortValue(b, materialSort.field),
        materialSort.dir,
      );
      if (material !== 0) return material;
      const secondaryMaterial = materialSort.field === 'item_name' ? 'internal_code' : 'item_name';
      const secondary = compareRollValues(rollSortValue(a, secondaryMaterial), rollSortValue(b, secondaryMaterial), 'asc');
      if (secondary !== 0) return secondary;
      const color = compareRollValues(rollColorName(a), rollColorName(b), sortDir);
      if (color !== 0) return color;
      const colorCode = compareRollValues(a.color_code, b.color_code, 'asc');
      if (colorCode !== 0) return colorCode;
      return compareRollValues(a.barcode, b.barcode, 'asc');
    }

    const primary = compareRollValues(rollSortValue(a, sortBy), rollSortValue(b, sortBy), sortDir);
    if (primary !== 0) return primary;
    if (sortBy === 'item_name' || sortBy === 'internal_code') {
      const secondaryKey = sortBy === 'item_name' ? 'internal_code' : 'item_name';
      const secondary = compareRollValues(rollSortValue(a, secondaryKey), rollSortValue(b, secondaryKey), 'asc');
      if (secondary !== 0) return secondary;
      const color = compareRollValues(rollColorName(a), rollColorName(b), 'asc');
      if (color !== 0) return color;
    }
    return compareRollValues(a.barcode, b.barcode, 'asc');
  });
}

interface EditRollModalProps {
  roll: FabricRollDto;
  onClose: () => void;
  onSaved: () => void;
}

const EditRollModal = ({ roll, onClose, onSaved }: EditRollModalProps) => {
  const { t } = useTranslation('inventory');
  // الشجرة بمرحلة خامة التوب نفسها فلا يتكرر اسم الخامة (دسان عادي ودسان -RAW)
  const stageFilter = roll.item_fabric_stage ?? '';
  const [l1Options, setL1Options] = useState<ApiCategory[]>([]);
  const [l2Options, setL2Options] = useState<ApiCategory[]>([]);
  const [l3Options, setL3Options] = useState<ApiCategory[]>([]);
  const [l4Options, setL4Options] = useState<ApiCategory[]>([]);
  const [treeLoading, setTreeLoading] = useState(true);
  const [catL1Id, setCatL1Id] = useState('');
  const [catL2Id, setCatL2Id] = useState('');
  const [catL3Id, setCatL3Id] = useState('');
  const [catL4Id, setCatL4Id] = useState('');
  const [lengthM, setLengthM] = useState(roll.length_m);
  const [widthCm, setWidthCm] = useState(roll.width_cm ?? '');
  const [gsm, setGsm] = useState(roll.gsm ?? '');
  const [actualWeightKg, setActualWeightKg] = useState(roll.actual_weight_kg ?? '');
  const [unitCost, setUnitCost] = useState(roll.unit_cost ?? '');
  const [batchNo, setBatchNo] = useState(roll.batch_no ?? '');
  const [lotNo, setLotNo] = useState(roll.lot_no ?? '');
  const [containerNo, setContainerNo] = useState(roll.container_no ?? '');
  const [supplierRollRef, setSupplierRollRef] = useState(roll.supplier_roll_ref ?? '');
  const [notes, setNotes] = useState(roll.notes ?? '');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    let cancelled = false;
    setTreeLoading(true);
    setErr('');
    void (async () => {
      try {
        const roots = activeCategories(await listCategories({ stage: stageFilter || undefined, parentId: null }));
        if (cancelled) return;
        setL1Options(roots);

        const level1 = roots.find((node) => categoryMatchesValue(node, roll.item_name)) ?? null;
        setCatL1Id(level1?.id ?? '');

        if (!level1) {
          setL2Options([]);
          setL3Options([]);
          setL4Options([]);
          return;
        }

        const level2Rows = activeCategories(await listCategories({ stage: stageFilter || undefined, parentId: level1.id }))
          .filter(isMaterialCodeLevelCategory);
        if (cancelled) return;
        setL2Options(level2Rows);

        const level2 = level2Rows.find((node) => (
          categoryMatchesValue(node, roll.internal_code)
          || categoryMatchesValue(node, roll.supplier_code_item)
        )) ?? null;
        setCatL2Id(level2?.id ?? '');

        if (!level2) {
          setL3Options([]);
          setL4Options([]);
          return;
        }

        const level3Rows = activeCategories(await listCategories({ stage: stageFilter || undefined, parentId: level2.id }))
          .filter(isColorNameLevelCategory);
        if (cancelled) return;
        setL3Options(level3Rows);

        const level3 = level3Rows.find((node) => (
          categoryMatchesValue(node, roll.color_name_ar)
          || categoryMatchesValue(node, roll.color_name_tr)
        )) ?? null;
        setCatL3Id(level3?.id ?? '');

        if (!level3) {
          setL4Options([]);
          return;
        }

        const level4Rows = activeCategories(await listCategories({ stage: stageFilter || undefined, parentId: level3.id }));
        if (cancelled) return;
        setL4Options(level4Rows);
        const level4 = level4Rows.find((node) => colorCodeMatchesCategory(node, roll.color_code)) ?? null;
        setCatL4Id(level4?.id ?? '');
      } catch {
        if (!cancelled) setErr(t('modal.editRoll.loadCategoriesFailed'));
      } finally {
        if (!cancelled) setTreeLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [roll]);

  const loadLevel2 = async (parentId: string) => {
    const rows = activeCategories(await listCategories({ stage: stageFilter || undefined, parentId }))
      .filter(isMaterialCodeLevelCategory);
    setL2Options(rows);
    return rows;
  };

  const loadLevel3 = async (parentId: string) => {
    const rows = activeCategories(await listCategories({ stage: stageFilter || undefined, parentId }))
      .filter(isColorNameLevelCategory);
    setL3Options(rows);
    return rows;
  };

  const loadLevel4 = async (parentId: string) => {
    const rows = activeCategories(await listCategories({ stage: stageFilter || undefined, parentId }));
    setL4Options(rows);
    return rows;
  };

  const handleSave = async () => {
    setSaving(true);
    setErr('');
    try {
      if (!catL1Id || !catL2Id) {
        setErr(t('modal.editRoll.requiredFields'));
        setSaving(false);
        return;
      }

      let itemId = roll.item_id;
      let colorId: string | null = roll.color_id;
      let variantId: string | null = roll.variant_id;

      const resolved = await resolveFabricClassification({
        level1CategoryId: catL1Id,
        level2CategoryId: catL2Id,
        level3CategoryId: catL3Id || undefined,
        level4CategoryId: catL4Id || undefined,
        widthCm: widthCm ? Number(widthCm) : null,
        gsm: gsm ? Number(gsm) : null,
      });
      itemId = resolved.itemId;
      colorId = resolved.colorId;
      variantId = resolved.variantId;

      await updateFabricRoll(roll.id, {
        itemId,
        colorId,
        variantId,
        lengthM: Number(lengthM) || 0,
        widthCm: widthCm ? Number(widthCm) : null,
        gsm: gsm ? Number(gsm) : null,
        actualWeightKg: actualWeightKg ? Number(actualWeightKg) : null,
        unitCost: unitCost ? Number(unitCost) : null,
        batchNo: batchNo || null,
        ...((lotNo.trim() !== (roll.lot_no ?? '').trim()) ? { lotNo: lotNo.trim() || null } : {}),
        containerNo: containerNo || null,
        supplierRollRef: supplierRollRef || null,
        notes: notes || null,
      });
      onSaved();
    } catch (e: unknown) {
      setErr((e as { message?: string }).message ?? t('modal.editRoll.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const fieldCls = 'w-full rounded-xl border border-slate-300 bg-white px-3 py-2.5 text-sm shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-4 focus:ring-indigo-500/10';

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-4" dir="rtl">
      <div className="my-6 w-full max-w-5xl overflow-hidden rounded-2xl bg-slate-50 shadow-2xl">
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 bg-white p-6">
          <div>
            <h3 className="text-2xl font-black text-slate-900">{t('modal.editRoll.title')}</h3>
            <p className="mt-1 text-sm text-slate-500">{t('modal.editRoll.barcodePrefix')}<span className="font-mono">{roll.barcode}</span></p>
          </div>
          <button onClick={onClose} className="rounded-xl p-2 text-slate-500 hover:bg-slate-100"><X className="h-5 w-5" /></button>
        </div>
        <div className="max-h-[72vh] space-y-5 overflow-y-auto p-6">
          <section className="rounded-2xl border border-indigo-100 bg-white p-5 shadow-sm">
            <h4 className="mb-4 text-base font-black text-slate-900">{t('modal.editRoll.categorySection')}</h4>
            <div className="grid gap-4 md:grid-cols-4">
              <div>
                <label className="mb-1 block text-sm font-bold text-slate-700">{t('modal.editRoll.materialNameLabel')}</label>
                <select
                  value={catL1Id}
                  disabled={treeLoading}
                  onChange={(e) => {
                    const id = e.target.value;
                    setCatL1Id(id);
                    setCatL2Id('');
                    setCatL3Id('');
                    setCatL4Id('');
                    setL2Options([]);
                    setL3Options([]);
                    setL4Options([]);
                    if (id) void loadLevel2(id);
                  }}
                  className={fieldCls}
                >
                  <option value="">{t('modal.editRoll.chooseMaterial')}</option>
                  {l1Options.map((c) => <option key={c.id} value={c.id}>{categoryDisplayLabel(c, 1)}</option>)}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-sm font-bold text-slate-700">{t('modal.editRoll.materialCodeLabel')}</label>
                <select
                  value={catL2Id}
                  disabled={!catL1Id || treeLoading}
                  onChange={(e) => {
                    const id = e.target.value;
                    setCatL2Id(id);
                    setCatL3Id('');
                    setCatL4Id('');
                    setL3Options([]);
                    setL4Options([]);
                    if (id) void loadLevel3(id);
                  }}
                  className={fieldCls}
                >
                  <option value="">{t('modal.editRoll.chooseMaterialCode')}</option>
                  {l2Options.map((c) => <option key={c.id} value={c.id}>{categoryDisplayLabel(c, 2)}</option>)}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-sm font-bold text-slate-700">{t('modal.editRoll.colorLabel')} <span className="text-slate-400 font-normal">{t('modal.editRoll.optionalHint')}</span></label>
                <select
                  value={catL3Id}
                  disabled={!catL2Id || treeLoading}
                  onChange={(e) => {
                    const id = e.target.value;
                    setCatL3Id(id);
                    setCatL4Id('');
                    setL4Options([]);
                    if (id) void loadLevel4(id);
                  }}
                  className={fieldCls}
                >
                  <option value="">{t('modal.editRoll.noColor')}</option>
                  {l3Options.map((c) => <option key={c.id} value={c.id}>{categoryDisplayLabel(c, 3)}</option>)}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-sm font-bold text-slate-700">{t('modal.editRoll.colorCodeLabel')} <span className="text-slate-400 font-normal">{t('modal.editRoll.optionalHint')}</span></label>
                <select value={catL4Id} disabled={!catL3Id || treeLoading} onChange={(e) => setCatL4Id(e.target.value)} className={fieldCls}>
                  <option value="">{t('modal.editRoll.noColorCode')}</option>
                  {l4Options.map((c) => <option key={c.id} value={c.id}>{categoryDisplayLabel(c, 4)}</option>)}
                </select>
              </div>
            </div>
          </section>
          <section className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
            <h4 className="mb-4 text-base font-black text-slate-900">{t('modal.editRoll.quickDataSection')}</h4>
            <div className="grid gap-4 md:grid-cols-4">
              <div><label className="mb-1 block text-sm font-bold text-slate-700">{t('modal.editRoll.lengthLabel')}</label><input type="number" value={lengthM} onChange={(e) => setLengthM(e.target.value)} step="0.001" className={fieldCls} dir="ltr" autoFocus /></div>
              <div><label className="mb-1 block text-sm font-bold text-slate-700">{t('modal.editRoll.widthLabel')}</label><input type="number" value={widthCm} onChange={(e) => setWidthCm(e.target.value)} step="0.1" className={fieldCls} dir="ltr" /></div>
              <div><label className="mb-1 block text-sm font-bold text-slate-700">GSM</label><input type="number" value={gsm} onChange={(e) => setGsm(e.target.value)} className={fieldCls} dir="ltr" /></div>
              <div><label className="mb-1 block text-sm font-bold text-slate-700">{t('modal.editRoll.weightLabel')}</label><input type="number" value={actualWeightKg} onChange={(e) => setActualWeightKg(e.target.value)} step="0.001" className={fieldCls} dir="ltr" /></div>
              <div><label className="mb-1 block text-sm font-bold text-slate-700">{t('modal.editRoll.costPriceLabel')}</label><input type="number" value={unitCost} onChange={(e) => setUnitCost(e.target.value)} step="0.0001" className={fieldCls} dir="ltr" /></div>
              <label className="block text-sm font-bold text-slate-700">{t('modal.editRoll.lotNoLabel')}<input value={lotNo} maxLength={120} onChange={(e) => setLotNo(e.target.value)} className={`mt-1 ${fieldCls}`} /></label>
              <div><label className="mb-1 block text-sm font-bold text-slate-700">{t('modal.editRoll.batchNoLabel')}</label><input value={batchNo} onChange={(e) => setBatchNo(e.target.value)} className={fieldCls} /></div>
              <div><label className="mb-1 block text-sm font-bold text-slate-700">{t('modal.editRoll.containerNoLabel')}</label><input value={containerNo} onChange={(e) => setContainerNo(e.target.value)} className={fieldCls} /></div>
              <div><label className="mb-1 block text-sm font-bold text-slate-700">{t('modal.editRoll.supplierRefLabel')}</label><input value={supplierRollRef} onChange={(e) => setSupplierRollRef(e.target.value)} className={fieldCls} dir="ltr" /></div>
              <div className="md:col-span-4"><label className="mb-1 block text-sm font-bold text-slate-700">{t('modal.editRoll.notesLabel')}</label><textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} className={`${fieldCls} resize-none`} /></div>
            </div>
          </section>
          {err && <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm font-bold text-rose-700">{err}</div>}
        </div>
        <div className="flex flex-col-reverse gap-3 border-t border-slate-200 bg-white p-5 sm:flex-row sm:justify-end">
          <button onClick={onClose} disabled={saving} className="rounded-xl border border-slate-200 px-5 py-2.5 text-sm font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50">{t('modal.editRoll.cancel')}</button>
          <button onClick={handleSave} disabled={saving || treeLoading} className="inline-flex items-center justify-center gap-2 rounded-xl bg-indigo-600 px-6 py-2.5 text-sm font-black text-white shadow-sm hover:bg-indigo-700 disabled:opacity-50">
            {saving && <Loader2 className="h-4 w-4 animate-spin" />}
            {saving ? t('modal.editRoll.saving') : t('modal.editRoll.save')}
          </button>
        </div>
      </div>
    </div>
  );
};

const StatCard = ({
  icon,
  label,
  value,
  onExplain,
  explainTestId,
}: {
  icon: React.ReactNode;
  label: string;
  value: string;
  onExplain?: () => void;
  explainTestId?: string;
}) => (
  <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-5 flex items-center justify-between gap-3">
    <div className="flex items-center gap-4 min-w-0">
      <div className="w-12 h-12 shrink-0 rounded-xl bg-indigo-50 flex items-center justify-center text-indigo-600">
        {icon}
      </div>
      <div className="min-w-0">
        <p className="text-sm text-slate-500">{label}</p>
        <p className="text-xl font-bold text-slate-900 mt-0.5 tabular-nums">{value}</p>
      </div>
    </div>
    {onExplain && (
      <button
        type="button"
        onClick={onExplain}
        data-testid={explainTestId}
        title="تفسير الرقم"
        aria-label={`تفسير ${label}`}
        className="shrink-0 rounded-lg border border-slate-200 bg-slate-50 p-1.5 text-slate-500 transition hover:border-[#D9CEF0] hover:bg-[#F4F1FA] hover:text-[#54349A]"
      >
        <HelpCircle className="h-4 w-4" />
      </button>
    )}
  </div>
);

// ─── Main Inventory page ─────────────────────────────────────────────────────

export const Inventory = () => {
  const { t } = useTranslation('inventory');
  const { t: tr } = useTranslation('rollsReport');
  const STATUS_LABELS = useStatusLabels();
  const SCOPE_LABELS = useScopeLabels();
  const navigate = useNavigate();

  const PAGE_SIZE = 2000;

  const [fetching, setFetching] = useState(true);
  const [error, setError] = useState('');

   const [searchParams] = useSearchParams();
   // آخر عرض للمخزون (بحث/فلاتر/ترتيب) يُستعاد عند الرجوع من تفاصيل التوب أو التعديل بدل البدء من جديد
   const savedView = useMemo(() => (searchParams.get('search') || searchParams.get('colorId') ? {} : loadInventoryView()), []); // eslint-disable-line react-hooks/exhaustive-deps
   const [filterLot, setFilterLot] = useState(savedView.filterLot ?? '');
   const [lotOptions, setLotOptions] = useState<RollLotOption[]>([]);
   const [search, setSearch] = useState(() => searchParams.get('search') ?? savedView.search ?? '');
   const [debouncedSearch, setDebouncedSearch] = useState(() => (searchParams.get('search') ?? savedView.search ?? '').trim());
   const [filterColorId, setFilterColorId] = useState(() => searchParams.get('colorId') ?? savedView.filterColorId ?? '');
   const [selectedMaterialCode, setSelectedMaterialCode] = useState(savedView.selectedMaterialCode ?? '');
   const [selectedMaterialName, setSelectedMaterialName] = useState(savedView.selectedMaterialName ?? '');
   const searchFieldRef = useRef<HTMLInputElement>(null);
   const [suggestionsOpen, setSuggestionsOpen] = useState(false);
   const [startRequest] = useState(latestOnly);
   const [result, setResult] = useState<RollSearchResult>({ search: debouncedSearch, rows: [] });
   const rolls = useMemo(() => rollsOfMaterial(result.rows, selectedMaterialCode, selectedMaterialName), [result, selectedMaterialCode, selectedMaterialName]);
   const total = rolls.length;
   /** المكتوب ليس ما نُفّذ: صفوف البحث السابق ومجاميعه لا تُعرض ولا تُحدَّد ولا تُطبع. */
   const loading = fetching || !isResultFor(result, search);
   const suggestions = useMemo(() => (loading || error || selectedMaterialCode || selectedMaterialName ? [] : materialOptions(result.rows, result.search)), [loading, error, result, selectedMaterialCode, selectedMaterialName]);
   /** عرض تدريجي: نرسم أول دفعة صفوف فقط ونزيد عند الوصول لآخر الجدول (الإجماليات/التصدير/الاختيار تعمل على كل `rolls`). */
   const RENDER_CHUNK = 300;
   const [renderLimit, setRenderLimit] = useState(RENDER_CHUNK);
   const [loadMoreEl, setLoadMoreEl] = useState<HTMLElement | null>(null);
   useEffect(() => { setRenderLimit(RENDER_CHUNK); }, [rolls]);
   useEffect(() => {
     if (!loadMoreEl) return undefined;
     const io = new IntersectionObserver((entries) => {
       if (entries.some((e) => e.isIntersecting)) setRenderLimit((n) => n + RENDER_CHUNK);
     }, { rootMargin: '600px' });
     io.observe(loadMoreEl);
     return () => io.disconnect();
   }, [loadMoreEl, renderLimit]);
   const [inventoryScope, setInventoryScope] = useState<InventoryScope>(savedView.inventoryScope ?? 'available');
   const [statusSubFilter, setStatusSubFilter] = useState<RollStatusFilter>('');
   const [filterWarehouseId, setFilterWarehouseId] = useState(savedView.filterWarehouseId ?? '');
  const [classFilter, setClassFilter] = useState<ClassFilter>(savedView.classFilter ?? EMPTY_CLASS_FILTER);
  const [stageView, setStageView] = useState<'' | 'RAW' | 'FINISHED'>('');
   const [sortBy, setSortBy] = useState<InventorySortableField>(savedView.sortBy ?? 'created_at');
   const [sortDir, setSortDir] = useState<'asc' | 'desc'>(savedView.sortDir ?? 'desc');
   const [materialSort, setMaterialSort] = useState<InventoryMaterialSort>(savedView.materialSort ?? { field: 'item_name', dir: 'asc' });
   const [warehouses, setWarehouses] = useState<ApiWarehouse[]>([]);
  const [showFilters, setShowFilters] = useState(false);
  const [drawerRoll, setDrawerRoll] = useState<FabricRollDto | null>(null);
  const [statusModal, setStatusModal] = useState<FabricRollDto | null>(null);
   const [editModal, setEditModal] = useState<FabricRollDto | null>(null);
   const [deactivateModal, setDeactivateModal] = useState<FabricRollDto | null>(null);
   const [deactivateSaving, setDeactivateSaving] = useState(false);
   const [deactivateError, setDeactivateError] = useState('');
   /** التوب نفسه لا رقمه فقط: التحديد يبقى مهما تغيّر البحث والفلاتر، ولو خرج التوب من القائمة المعروضة. */
   const [selected, setSelected] = useState<Map<string, FabricRollDto>>(new Map());
   const [bulkPrinting, setBulkPrinting] = useState(false);
   const [excelImportOpen, setExcelImportOpen] = useState(false);
   const [importFollowUp, setImportFollowUp] = useState<{
     batchTag: string;
     createdRolls: number;
     createdItems: number;
     createdColors: number;
     supplierId: string | null;
     warehouseId: string;
   } | null>(null);
   const [showBulkBarcodeModal, setShowBulkBarcodeModal] = useState(false);
   const [soldMaterialsReportOpen, setSoldMaterialsReportOpen] = useState(false);
   const [rollsReport, setRollsReport] = useState<{ scope: RollsReportScope; initial: RollsReportListFilters } | null>(null);
   const closeRollsReport = useCallback(() => setRollsReport(null), []);
   const [patternOptions, setPatternOptions] = useState<FabricPattern[]>([]);
   useEffect(() => {
     saveInventoryView({ search, filterColorId, selectedMaterialCode, selectedMaterialName, inventoryScope, filterWarehouseId, classFilter, sortBy, sortDir, materialSort, filterLot });
   }, [search, filterColorId, selectedMaterialCode, selectedMaterialName, inventoryScope, filterWarehouseId, classFilter, sortBy, sortDir, materialSort, filterLot]);
   useEffect(() => { void listPatterns(true).then(setPatternOptions).catch(() => setPatternOptions([])); }, []);

  // إجماليات الصفحة الحالية مفصولة تماماً حسب وحدة البيع المثبتة لكل خامة (لا خلط بين متر وكيلو)
  const stats = useMemo(() => {
    let meters = 0;
    let meterRolls = 0;
    let kg = 0;
    let kgRolls = 0;
    let totalPhysicalKg = 0;
    for (const r of rolls) {
      const u = getRollLockedUnitInfo(r);
      if (u.unit === 'meter') {
        meters += u.qty ?? 0;
        meterRolls += 1;
      } else if (u.unit === 'kg') {
        kg += u.qty ?? 0;
        kgRolls += 1;
      }
      totalPhysicalKg += u.displayWeightKg ?? 0;
    }
    return { count: total, meters, meterRolls, kg, kgRolls, totalPhysicalKg };
  }, [rolls, total]);
  const availabilitySummary = useMemo(() => summarizeRollAvailability(rolls), [rolls]);
  // عداد «محجوز» الموحّد: يطابق شارة الصف وفلتر الحالة الدقيقة (RESERVED + الحجوزات النشطة غير المعلّقة بفحص)
  const reservedSummary = useMemo(() => countReservedRollsUnified(rolls), [rolls]);
  // عداد «المتاح للبيع» الصارم: يطابق العرض الافتراضي isRollStrictlyAvailableForSale تماماً
  const strictAvailableSummary = useMemo(() => {
    let count = 0;
    let meters = 0;
    let kg = 0;
    let inspectionHoldCount = 0;
    for (const r of rolls) {
      if (r.inspection_hold_ref && String(r.inspection_hold_ref).trim() !== '') {
        inspectionHoldCount += 1;
        continue;
      }
      if (!isRollStrictlyAvailableForSale(r)) continue;
      count += 1;
      const u = getRollLockedUnitInfo(r);
      if (u.unit === 'meter') meters += u.qty ?? 0;
      else if (u.unit === 'kg') kg += u.qty ?? 0;
    }
    return { count, meters, kg, inspectionHoldCount };
  }, [rolls]);
  const draftSaleRollCount = useMemo(
    () => rolls.filter((roll) => isRollInDraftSalesInvoice(roll)).length,
    [rolls],
  );
  const warehouseFilterLabel = useMemo(() => {
    if (!filterWarehouseId) return t('main.defaultWarehouseLabel');
    return warehouses.find((w) => w.id === filterWarehouseId)?.name?.trim() || t('main.dash');
  }, [filterWarehouseId, warehouses, t]);
   const { user: permUser } = usePermissions();
   const canSeeCost = canSeeInventoryCostUser(permUser);
   const canEditRolls = Boolean(permUser && permUser.role !== 'viewer');
   const canBulkStatus = Boolean(
     permUser && (
       permUser.role === 'admin'
       || (permUser.permMode === 'CUSTOM'
         ? (permUser.permMatrix ?? []).includes('p:inventory.rolls.edit')
         : permUser.permissions.includes('inventory.manage') || (permUser.permMatrix ?? []).includes('p:inventory.rolls.edit'))
     ),
   );
   const [bulkAuditOpen, setBulkAuditOpen] = useState(false);
   const [bulkStatusAction, setBulkStatusAction] = useState<BulkRollStatusAction | null>(null);
   const [filterMissingCost, setFilterMissingCost] = useState(() => searchParams.get('missingCost') === 'true');
   const [serverMissingCostCount, setServerMissingCostCount] = useState<number | null>(null);
   type ExplainTarget =
     | { kind: 'rolls' }
     | { kind: 'meters' }
     | { kind: 'kg' }
     | { kind: 'availability' }
     | { kind: 'roll'; roll: FabricRollDto };
   const [explainTarget, setExplainTarget] = useState<ExplainTarget | null>(null);
   const [explainMovements, setExplainMovements] = useState<InventoryMovementDto[]>([]);
   const [explainMovementsLoading, setExplainMovementsLoading] = useState(false);
   const [explainMovementsError, setExplainMovementsError] = useState<string | null>(null);
   useEffect(() => {
     if (!canSeeCost && filterMissingCost) setFilterMissingCost(false);
   }, [canSeeCost, filterMissingCost]);
   useEffect(() => {
     if (!explainTarget || explainTarget.kind !== 'roll') {
       setExplainMovements([]);
       setExplainMovementsLoading(false);
       setExplainMovementsError(null);
       return;
     }
     let cancelled = false;
     setExplainMovementsLoading(true);
     setExplainMovementsError(null);
     setExplainMovements([]);
     void getFabricRollMovements(explainTarget.roll.id)
       .then((rows) => { if (!cancelled) setExplainMovements(rows); })
       .catch((e: unknown) => {
         if (!cancelled) setExplainMovementsError((e as { message?: string }).message ?? t('rolls.movementsFailed'));
       })
       .finally(() => { if (!cancelled) setExplainMovementsLoading(false); });
     return () => { cancelled = true; };
   }, [explainTarget]);
   const isRollMissingCost = useCallback((roll: FabricRollDto): boolean => {
     if (roll.unit_cost == null || String(roll.unit_cost).trim() === '') return true;
     const n = Number(roll.unit_cost);
     return !Number.isFinite(n) || n <= 0;
   }, []);
   const { showToast } = useToast();
   const selectedRolls = useMemo(() => [...selected.values()], [selected]);
   // التحديد يبقى بين نتائج البحث، فقد يجمع أتواباً فعّالة ومعطّلة: كل زر يأخذ ما يخصه فقط
   const selectedByStatusAction = useMemo(() => ({
     DEACTIVATE: selectedRolls.filter((roll) => roll.status !== 'INACTIVE').map((roll) => roll.id),
     REACTIVATE: selectedRolls.filter((roll) => roll.status === 'INACTIVE').map((roll) => roll.id),
   }), [selectedRolls]);
   const bulkStatusRollIds = bulkStatusAction ? selectedByStatusAction[bulkStatusAction] : [];
   const allVisibleSelected = rolls.length > 0 && rolls.every((roll) => selected.has(roll.id));
   const visibleRollIds = useMemo(() => new Set(rolls.map((roll) => roll.id)), [rolls]);
   const hiddenSelectedCount = selectedRolls.filter((roll) => !visibleRollIds.has(roll.id)).length;
   const selectedMaterials = useMemo(() => {
     const groups = new Map<string, { key: string; name: string; code: string; ids: string[] }>();
     for (const roll of selectedRolls) {
       const code = displayInventoryMaterialCode(roll);
       const key = `${roll.item_name ?? ''}|${code}`;
       const group = groups.get(key) ?? { key, name: roll.item_name ?? '—', code, ids: [] };
       group.ids.push(roll.id);
       groups.set(key, group);
     }
     return [...groups.values()];
   }, [selectedRolls]);
   const selectedTotals = useMemo(() => {
     let meters = 0;
     let kg = 0;
     for (const r of selectedRolls) {
       const u = getRollLockedUnitInfo(r);
       if (u.unit === 'kg') kg += u.qty ?? 0;
       else if (u.unit === 'meter') meters += u.qty ?? 0;
     }
     return { meters, kg };
   }, [selectedRolls]);
   const advancedFilterCount = useMemo(() => {
     let n = 0;
     if (filterLot) n += 1;
     if (classFilter.season) n += 1;
     if (classFilter.patternId) n += 1;
     if (statusSubFilter) n += 1;
     if (canSeeCost && filterMissingCost) n += 1;
     if (sortBy !== 'created_at' || sortDir !== 'desc') n += 1;
     return n;
   }, [filterLot, classFilter, statusSubFilter, canSeeCost, filterMissingCost, sortBy, sortDir]);
  const fetchWarehouses = useCallback(async () => {
    try {
      const whs = await listWarehouses({ status: 'active' });
      setWarehouses(whs);
    } catch {
      // non-critical
    }
   }, []);

   const fetchRolls = useCallback(async () => {
      const isLatest = startRequest();
      const requestedSearch = debouncedSearch.trim();
      setFetching(true);
      setError('');
      try {
        const buildFilters = (pageNo: number): FabricRollListFilters => {
          const filters: FabricRollListFilters = {
            search: requestedSearch || undefined,
            warehouseId: filterWarehouseId || undefined,
            colorId: filterColorId || undefined,
            lotNo: filterLot || undefined,
            stage: stageView || undefined,
            season: classFilter.season || undefined,
            patternId: classFilter.patternId || undefined,
            missingCost: canSeeCost && filterMissingCost ? true : undefined,
            page: pageNo,
            pageSize: PAGE_SIZE,
          };
          if (inventoryScope === 'available') {
            filters.onlyAvailable = true;
          } else if (inventoryScope === 'sold') {
            filters.status = 'SOLD';
          } else if (inventoryScope === 'inactive') {
            filters.status = 'INACTIVE';
          }
          return filters;
        };
        // الصفحة الأولى تحدّد الإجمالي وحجم الصفحة الفعلي (الخادم قد يقصّه إلى 200 لغير «المتاح»)،
        // ثم تُجلب بقية الصفحات بالتوازي (4 طلبات كحدّ أقصى) بدل طلب واحد تلو الآخر.
        const first = await listFabricRolls(buildFilters(1));
        if (isLatest()) {
          setServerMissingCostCount(
            canSeeCost && typeof first.missingCostCount === 'number' ? first.missingCostCount : null,
          );
        }
        const expectedTotal = first.total;
        const effectivePageSize = Math.max(1, first.pageSize || first.data.length || 1);
        const pageCount = first.data.length === 0 ? 1 : Math.ceil(expectedTotal / effectivePageSize);
        const pagesData: FabricRollDto[][] = [first.data];
        const restPages: number[] = [];
        for (let pn = 2; pn <= pageCount; pn += 1) restPages.push(pn);
        const CONCURRENCY = 4;
        let nextIdx = 0;
        const worker = async () => {
          while (nextIdx < restPages.length) {
            if (!isLatest()) return;
            const pn = restPages[nextIdx++];
            const res = await listFabricRolls(buildFilters(pn));
            pagesData[pn - 1] = res.data;
          }
        };
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, restPages.length) }, worker));
        const allRows: FabricRollDto[] = pagesData.flat();

        if (!isLatest()) return;
        const rows = uniqueById(sortInventoryRolls(allRows, sortBy, sortDir, materialSort));
        setResult({ search: requestedSearch, rows: visibleRolls(rows, inventoryScope === 'available', statusSubFilter) });
      } catch (e: unknown) {
        if (!isLatest()) return;
        setResult({ search: requestedSearch, rows: [] });
        setError((e as { message?: string }).message ?? t('main.loadFailed'));
      } finally {
        if (isLatest()) setFetching(false);
      }
   }, [debouncedSearch, inventoryScope, statusSubFilter, filterWarehouseId, filterColorId, filterLot, classFilter, stageView, canSeeCost, filterMissingCost, sortBy, sortDir, materialSort, startRequest, t]);

  // خيارات فلتر اللوط: لوطات الخامة/البحث والمستودع الحاليين
  useEffect(() => {
    let cancelled = false;
    void listRollLots({ search: debouncedSearch || undefined, warehouseId: filterWarehouseId || undefined })
      .then((r) => { if (!cancelled) { setLotOptions(r); setFilterLot((cur) => (cur && !r.some((o) => o.lot === cur) ? '' : cur)); } })
      .catch(() => { if (!cancelled) setLotOptions([]); });
    return () => { cancelled = true; };
  }, [debouncedSearch, filterWarehouseId]);

  useEffect(() => {
    fetchWarehouses();
  }, [fetchWarehouses]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(search.trim());
    }, 750);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    fetchRolls();
  }, [fetchRolls]);
  const [taxonomyRefreshTick, setTaxonomyRefreshTick] = useState(0);
  const handleLiveInventoryRefresh = useCallback(() => {
    void fetchRolls();
    setTaxonomyRefreshTick((n) => n + 1);
    // توب محدد خارج القائمة المعروضة لا يحدّثه الجلب: يُزال من التحديد إن بيع أو حُجز في هذه الأثناء
    const available = [...selected.values()].filter((roll) => roll.status === 'AVAILABLE');
    if (available.length === 0) return;
    void bulkLookupRolls(available.map((roll) => roll.barcode)).then((found) => {
      const current = new Map(found.map((roll) => [roll.id, roll]));
      const gone = available.filter((roll) => current.has(roll.id) && current.get(roll.id)!.status !== 'AVAILABLE');
      if (gone.length === 0) return;
      setSelected((prev) => {
        const next = new Map(prev);
        gone.forEach((roll) => next.delete(roll.id));
        return next;
      });
      showToast({ type: 'info', message: t('rolls.goneFromSelection', { list: gone.map((roll) => roll.barcode).join(', ') }) });
    }).catch(() => undefined);
  }, [fetchRolls, selected, showToast, t]);
  useLiveRefresh(['inventory', 'reservations', 'sales'], handleLiveInventoryRefresh);

  // تُحدَّث بيانات المحدد من آخر جلب (كمية أو مستودع تغيّر)، ولا يُزال منه شيء
  useEffect(() => {
    setSelected((prev) => (rolls.some((roll) => prev.has(roll.id) && prev.get(roll.id) !== roll)
      ? new Map([...prev].map(([id, roll]) => [id, rolls.find((r) => r.id === id) ?? roll]))
      : prev));
  }, [rolls]);

  // كشف الجرد يبدأ بفلاتر القائمة كما هي لحظة فتحه، ثم يجلب أتوابه بنفسه
  const openRollsReport = (scope: RollsReportScope) => {
    const patternName = classFilter.patternId === 'none' ? tr('unclassified') : patternOptions.find((p) => p.id === classFilter.patternId)?.name ?? '—';
    const colorRoll = filterColorId ? rolls.find((r) => r.color_id === filterColorId) : undefined;
    const status = inventoryScope === 'sold' ? 'SOLD' : inventoryScope === 'inactive' ? 'INACTIVE' : statusSubFilter;
    setRollsReport({
      scope,
      initial: {
        warehouseId: filterWarehouseId,
        search: debouncedSearch,
        material: selectedMaterialCode || selectedMaterialName ? { code: selectedMaterialCode, name: selectedMaterialName } : null,
        color: filterColorId ? { id: filterColorId, name: displayImportedColorName(colorRoll?.color_name_ar || colorRoll?.color_name_tr) } : null,
        lot: filterLot,
        stage: stageView,
        season: classFilter.season,
        pattern: classFilter.patternId ? { id: classFilter.patternId, name: patternName } : null,
        status: status ? { value: status, name: status === 'INSPECTION' ? tr('status.INSPECTION') : STATUS_LABELS[status] } : null,
        missingCost: canSeeCost && filterMissingCost,
      },
    });
  };

  const handleSort = (field: InventorySortableField) => {
    if (sortBy === field) {
      setSortDir(prev => {
        const next = prev === 'asc' ? 'desc' : 'asc';
        if (field === 'item_name' || field === 'internal_code') {
          setMaterialSort({ field, dir: next });
        }
        return next;
      });
    } else {
      setSortBy(field);
      setSortDir('asc');
      if (field === 'item_name' || field === 'internal_code') {
        setMaterialSort({ field, dir: 'asc' });
      }
    }
  };

  const handleStatusSave = async (rollId: string, status: RollStatus, notes: string) => {
    await updateFabricRollStatus(rollId, status, notes);
    setDrawerRoll(null);
    fetchRolls();
  };

  const handleDeactivateRoll = async (roll: FabricRollDto) => {
    if (roll.status === 'INACTIVE') return;
    setDeactivateError('');
    setDeactivateModal(roll);
  };

  const closeDeactivateModal = () => {
    if (deactivateSaving) return;
    setDeactivateModal(null);
    setDeactivateError('');
    window.setTimeout(restoreAccidentalInteractionLocks, 0);
  };

  const confirmDeactivateRoll = async () => {
    if (!deactivateModal) return;
    setDeactivateSaving(true);
    setDeactivateError('');
    try {
      await updateFabricRollStatus(deactivateModal.id, 'INACTIVE', t('main.deactivateNote'));
      setDeactivateModal(null);
      setDrawerRoll(null);
      await fetchRolls();
    } catch (e: unknown) {
      setDeactivateError((e as { message?: string }).message ?? t('main.deactivateFailed'));
    } finally {
      setDeactivateSaving(false);
      window.setTimeout(restoreAccidentalInteractionLocks, 0);
    }
  };

  const toggleRollSelection = (roll: FabricRollDto) => {
    setSelected((prev) => {
      const next = new Map(prev);
      if (!next.delete(roll.id)) next.set(roll.id, roll);
      return next;
    });
  };

  const unselectRolls = (ids: string[]) => {
    setSelected((prev) => {
      const next = new Map(prev);
      ids.forEach((id) => next.delete(id));
      return next;
    });
  };

  const toggleAllVisibleRolls = () => {
    if (loading) return;
    if (allVisibleSelected) unselectRolls(rolls.map((roll) => roll.id));
    else setSelected((prev) => new Map([...prev, ...rolls.map((roll) => [roll.id, roll] as const)]));
  };

  const clearAllFilters = () => {
    setSearch('');
    setDebouncedSearch('');
    setSelectedMaterialCode('');
    setSelectedMaterialName('');
    setFilterColorId('');
    setFilterWarehouseId('');
    setStageView('');
    setFilterLot('');
    setClassFilter(EMPTY_CLASS_FILTER);
    setStatusSubFilter('');
    setFilterMissingCost(false);
    setSortBy('created_at');
    setSortDir('desc');
  };

  const handleBulkPrintLabels = async () => {
    if (selectedRolls.length === 0 || bulkPrinting) return;
    setBulkPrinting(true);
    try {
      const ids = selectedRolls.map((r) => r.id);
      const pv = await previewRollLabels(ids);
      if (!pv.data.length) {
        showToast({ type: 'error', message: t('rolls.noLabels') });
        return;
      }
      const res = await printRollLabels(pv.data, { log: { source: 'MANUAL' }, template: pv.template });
      if (res.ok) {
        showToast({ type: 'success', message: t('rolls.labelsSent', { n: pv.data.length }) });
      } else {
        showToast({ type: 'error', message: res.error || t('rolls.labelsFailed') });
      }
    } catch (e: unknown) {
      showToast({ type: 'error', message: (e as { message?: string }).message ?? t('rolls.labelsFailed') });
    } finally {
      setBulkPrinting(false);
    }
  };

  /** باركود في كل سطر: يُلصق كما هو في خانة المسح أو في «إدخال بالجملة». */
  const handleBulkCopy = async () => {
    const barcodes = selectedRolls.map((r) => r.barcode).filter(Boolean);
    if (barcodes.length === 0) return;
    const ok = await copyText(barcodes.join('\n'));
    showToast(ok ? { type: 'success', message: t('rolls.copied', { n: barcodes.length }) } : { type: 'error', message: t('rolls.copyFailed') });
  };

  const openWithSelected = (path: string) => {
    if (selectedRolls.length > MAX_SEND_SELECTED) {
      showToast({ type: 'warning', message: t('rolls.tooMany', { max: MAX_SEND_SELECTED, n: selectedRolls.length }) });
      return;
    }
    navigate(path, { state: pickedRollsState(selectedRolls.map((r) => r.barcode).filter(Boolean)) });
  };

  const openBulkStatus = (action: BulkRollStatusAction) => {
    const count = selectedByStatusAction[action].length;
    if (count > MAX_BULK_STATUS) {
      showToast({ type: 'warning', message: t('rolls.tooMany', { max: MAX_BULK_STATUS, n: count }) });
      return;
    }
    setBulkStatusAction(action);
  };

  const handleBulkTransfer = () => {
    if (selectedRolls.length === 0) return;
    const barcodes = selectedRolls.map((r) => r.barcode).filter(Boolean).join(',');
    navigate(`/inventory/transfers/new?barcodes=${encodeURIComponent(barcodes)}`);
  };

  const toggleAllStatusesScope = () => {
    if (inventoryScope === 'available') {
      setInventoryScope('all');
    } else {
      setInventoryScope('available');
      setStatusSubFilter('');
    }
  };

return (
    <div className="w-full space-y-2.5 text-[#242333]">
      {importFollowUp && (
        <div className="flex flex-col gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between">
          <div className="text-xs text-emerald-950">
            <p className="font-black">{t('main.importBanner.title')}</p>
            <p className="mt-0.5 font-medium">
              {t('main.importBanner.stats', { rolls: importFollowUp.createdRolls.toLocaleString('en-US'), items: importFollowUp.createdItems.toLocaleString('en-US'), colors: importFollowUp.createdColors.toLocaleString('en-US') })}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => {
                const q = new URLSearchParams();
                q.set('mode', 'import');
                q.set('batchTag', importFollowUp.batchTag);
                if (importFollowUp.supplierId) q.set('supplierId', importFollowUp.supplierId);
                if (importFollowUp.warehouseId) q.set('warehouseId', importFollowUp.warehouseId);
                navigate(`/inventory/bulk-pricing?${q.toString()}`);
              }}
              className="rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white transition hover:bg-emerald-700"
            >
              {t('main.importBanner.continueSteps')}
            </button>
            <button
              type="button"
              onClick={() => setImportFollowUp(null)}
              className="rounded-lg border border-emerald-200 bg-white px-3 py-1.5 text-xs font-bold text-emerald-800 transition hover:bg-emerald-100"
            >
              {t('main.importBanner.hide')}
            </button>
          </div>
        </div>
      )}

      {/* Compact Aviator Header — Single Primary Button (#54349A) */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <h2 className="text-lg font-black text-[#242333] sm:text-xl">{t('main.pageTitle')}</h2>
          <span
            className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-bold ${
              inventoryScope === 'available'
                ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                : 'border-[#D9CEF0] bg-[#F4F1FA] text-[#54349A]'
            }`}
          >
            {inventoryScope === 'available' ? t('rolls.availableOnly') : SCOPE_LABELS[inventoryScope]}
          </span>
          {filterWarehouseId && (
            <span className="inline-flex items-center rounded-full border border-[#E5E3EB] bg-white px-2 py-0.5 text-[11px] font-bold text-[#5A5670]">
              {warehouseFilterLabel}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {false && <RepairVoidedPurchaseRollsButton onRepaired={() => void fetchRolls()} />}
          <button
            type="button"
            onClick={() => setSoldMaterialsReportOpen(true)}
            aria-label={t('main.soldReportButton')}
            title={t('main.soldReportButton')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E3EB] bg-white px-2.5 py-1.5 text-xs font-bold text-[#242333] transition hover:bg-[#F8F8FA]"
          >
            <FileText className="h-3.5 w-3.5 text-[#5A5670]" />
            <span className="hidden sm:inline">{t('main.soldReportButton')}</span>
          </button>
          <button
            type="button"
            data-testid="open-rolls-report"
            onClick={() => openRollsReport(inventoryScope === 'available' ? 'available' : 'physical')}
            disabled={loading}
            aria-label={tr('title')}
            title={tr('openHint')}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E3EB] bg-white px-2.5 py-1.5 text-xs font-bold text-[#242333] transition hover:bg-[#F8F8FA] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Printer className="h-3.5 w-3.5 text-[#5A5670]" />
            <span>{tr('title')}</span>
          </button>
          {canBulkStatus && (
            <button
              type="button"
              data-testid="btn-open-bulk-audit"
              onClick={() => setBulkAuditOpen(true)}
              aria-label={t('rolls.statusLogAria')}
              title={t('rolls.statusLogHint')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E3EB] bg-white px-2.5 py-1.5 text-xs font-bold text-[#5A5670] transition hover:bg-[#F8F8FA] hover:text-[#242333]"
            >
              <History className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{t('rolls.statusLog')}</span>
            </button>
          )}
          {canEditRolls && (
            <button
              type="button"
              onClick={() => setExcelImportOpen(true)}
              aria-label={t('rolls.importExcel')}
              title={t('rolls.importExcel')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E3EB] bg-white px-2.5 py-1.5 text-xs font-bold text-[#242333] transition hover:bg-[#F8F8FA]"
            >
              <FileSpreadsheet className="h-3.5 w-3.5 text-[#5A5670]" />
              <span className="hidden sm:inline">{t('rolls.importExcel')}</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => fetchRolls()}
            disabled={loading}
            aria-label={t('main.refreshButton')}
            title={t('main.refreshButton')}
            className="inline-flex items-center justify-center rounded-lg border border-[#E5E3EB] bg-white p-1.5 text-[#5A5670] transition hover:bg-[#F8F8FA] hover:text-[#242333] disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          {canEditRolls && (
            <Link
              to="/purchases/intake-operations/new"
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#54349A] px-3 py-1.5 text-xs font-bold text-white shadow-xs transition hover:bg-[#442880]"
            >
              <Plus className="h-3.5 w-3.5" />
              {t('rolls.newMaterial')}
            </Link>
          )}
        </div>
      </div>

      <SoldMaterialsReportModal open={soldMaterialsReportOpen} onClose={() => setSoldMaterialsReportOpen(false)} />
      {rollsReport && <RollsReportModal initial={rollsReport.initial} initialScope={rollsReport.scope} selected={selectedRolls} warehouses={warehouses} onClose={closeRollsReport} />}

      {/* Compact Inline Summary Strip (replaces giant KPI cards + duplicate bar) */}
      <div
        className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 rounded-xl border border-[#E5E3EB] bg-white px-3 py-2 text-xs"
        data-testid="availability-strip"
      >
        {loading || error ? (
          <span data-testid="summary-pending" className="inline-flex min-h-6 items-center gap-2 text-[#7A768F]">
            {loading ? <><Loader2 className="h-3.5 w-3.5 animate-spin text-[#54349A]" />{t('main.loading')}</> : t('main.dash')}
          </span>
        ) : (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
          <div className="inline-flex items-center gap-1.5">
            <Package className="h-3.5 w-3.5 text-[#54349A]" />
            <span className="text-[#7A768F]">{t('rolls.rollsLabel')}</span>
            <b className="font-black text-[#242333] tabular-nums">{total.toLocaleString('en-US')}</b>
            <button
              type="button"
              data-testid="explain-stat-rolls"
              onClick={() => setExplainTarget({ kind: 'rolls' })}
              aria-label={t('rolls.explainRolls')}
              className="rounded p-0.5 text-[#7A768F] transition hover:bg-[#F4F1FA] hover:text-[#54349A]"
            >
              <HelpCircle className="h-3.5 w-3.5" />
            </button>
          </div>
          <span className="hidden h-3.5 w-px bg-[#E5E3EB] sm:inline-block" />
          <div className="inline-flex items-center gap-1.5">
            <Ruler className="h-3.5 w-3.5 text-[#54349A]" />
            <span className="text-[#7A768F]">{t('rolls.metersLabel')}</span>
            <b className="font-black text-[#242333] tabular-nums"><bdi dir="ltr">{stats.meters.toFixed(2)}</bdi>{t('main.metersUnitSuffix')}</b>
            <span className="text-[11px] text-[#7A768F] tabular-nums">({stats.meterRolls})</span>
            <button
              type="button"
              data-testid="explain-stat-meters"
              onClick={() => setExplainTarget({ kind: 'meters' })}
              aria-label={t('rolls.explainMeters')}
              className="rounded p-0.5 text-[#7A768F] transition hover:bg-[#F4F1FA] hover:text-[#54349A]"
            >
              <HelpCircle className="h-3.5 w-3.5" />
            </button>
          </div>
          <span className="hidden h-3.5 w-px bg-[#E5E3EB] sm:inline-block" />
          <div className="inline-flex items-center gap-1.5">
            <Weight className="h-3.5 w-3.5 text-amber-700" />
            <span className="text-[#7A768F]">{t('rolls.kgLabel')}</span>
            <b className="font-black text-[#242333] tabular-nums"><bdi dir="ltr">{stats.kg.toFixed(2)}</bdi>{t('main.kgUnitSuffix')}</b>
            <span className="text-[11px] text-[#7A768F] tabular-nums">({stats.kgRolls})</span>
            <button
              type="button"
              data-testid="explain-stat-kg"
              onClick={() => setExplainTarget({ kind: 'kg' })}
              aria-label={t('rolls.explainKg')}
              className="rounded p-0.5 text-[#7A768F] transition hover:bg-[#F4F1FA] hover:text-[#54349A]"
            >
              <HelpCircle className="h-3.5 w-3.5" />
            </button>
          </div>
          {reservedSummary.total > 0 && (
            <>
              <span className="hidden h-3.5 w-px bg-[#E5E3EB] sm:inline-block" />
              <span
                data-testid="summary-reserved-count"
                title={t('rolls.reservedHint', { a: reservedSummary.byStatus, b: reservedSummary.byActiveReservationOnly })}
                className="rounded-md bg-[#F4F1FA] px-2 py-0.5 text-[11px] font-bold text-[#54349A] tabular-nums"
              >
                {t('rolls.reservedCount')} {reservedSummary.total}
              </span>
            </>
          )}
          {draftSaleRollCount > 0 && (
            <span className="rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-bold text-amber-900 tabular-nums">
              {t('rolls.draftSales')} {draftSaleRollCount}
            </span>
          )}
        </div>
        )}
        <button
          type="button"
          data-testid="explain-availability-btn"
          onClick={() => setExplainTarget({ kind: 'availability' })}
          disabled={loading || Boolean(error)}
          className="inline-flex shrink-0 items-center gap-1 rounded-md border border-[#E5E3EB] bg-[#F8F8FA] px-2 py-1 text-[11px] font-bold text-[#54349A] transition hover:border-[#D9CEF0] hover:bg-[#F4F1FA] disabled:opacity-50"
        >
          <HelpCircle className="h-3 w-3" />
          {t('rolls.explain')}
        </button>
      </div>

      {/* Filter Bar — Search + Warehouse + Stage + Single Toggle All Statuses + Collapsible Advanced */}
      <div className="rounded-xl border border-[#E5E3EB] bg-white p-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <RollSearchField
            inputRef={searchFieldRef}
            value={search}
            options={suggestions}
            open={suggestionsOpen}
            onOpenChange={setSuggestionsOpen}
            onType={(value) => {
              setSelectedMaterialCode('');
              setSelectedMaterialName('');
              setFilterColorId('');
              setSearch(value);
            }}
            onSubmit={() => setDebouncedSearch(search.trim())}
            onClear={() => {
              setSearch('');
              setDebouncedSearch('');
              setSelectedMaterialCode('');
              setSelectedMaterialName('');
              setFilterColorId('');
            }}
            onPick={(option) => {
              setSelectedMaterialCode(option.code);
              setSelectedMaterialName(option.materialName);
              setSuggestionsOpen(false);
            }}
          />

          <select
            aria-label={t('main.warehouseLabel')}
            value={filterWarehouseId}
            onChange={(e) => setFilterWarehouseId(e.target.value)}
            className="h-8 min-w-[140px] rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-2.5 text-xs font-medium text-[#242333] focus:border-[#54349A] focus:bg-white focus:outline-none"
          >
            <option value="">{t('main.allWarehousesOption')}</option>
            {warehouses.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}{w.code ? ` (${w.code})` : ''}
              </option>
            ))}
          </select>

          <select
            aria-label={t('rolls.stageFilter')}
            value={stageView}
            onChange={(e) => setStageView(e.target.value as '' | 'RAW' | 'FINISHED')}
            className="h-8 rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-2.5 text-xs font-medium text-[#242333] focus:border-[#54349A] focus:bg-white focus:outline-none"
          >
            <option value="">{t('rolls.stageAll')}</option>
            <option value="RAW">{t('rolls.stageRaw')}</option>
            <option value="FINISHED">{t('rolls.stageFinished')}</option>
          </select>

          <button
            type="button"
            data-testid="toggle-all-statuses"
            aria-pressed={inventoryScope !== 'available'}
            title={t('rolls.showAllHint')}
            onClick={toggleAllStatusesScope}
            className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-bold transition ${
              inventoryScope !== 'available'
                ? 'border-[#54349A] bg-[#54349A] text-white'
                : 'border-[#E5E3EB] bg-white text-[#242333] hover:bg-[#F8F8FA]'
            }`}
          >
            <span>{t('rolls.showAll')}</span>
          </button>

          <button
            type="button"
            data-testid="toggle-advanced-filters"
            aria-expanded={showFilters}
            onClick={() => setShowFilters((f) => !f)}
            className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-bold transition ${
              showFilters || advancedFilterCount > 0
                ? 'border-[#D9CEF0] bg-[#F4F1FA] text-[#54349A]'
                : 'border-[#E5E3EB] bg-[#F8F8FA] text-[#5A5670] hover:bg-slate-100'
            }`}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            <span>{t('rolls.advanced')}</span>
            {advancedFilterCount > 0 && (
              <span className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[#54349A] px-1 text-[10px] font-black text-white tabular-nums">
                {advancedFilterCount}
              </span>
            )}
            <ChevronDown className={`h-3 w-3 transition-transform ${showFilters ? 'rotate-180' : ''}`} />
          </button>
        </div>

        {(selectedMaterialCode || selectedMaterialName || filterColorId) && (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px]">
            {(selectedMaterialCode || selectedMaterialName) && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-[#D9CEF0] bg-[#F4F1FA] px-2.5 py-0.5 font-bold text-[#54349A]">
                <span>{selectedMaterialName ? `${selectedMaterialName} · ` : ''}{selectedMaterialCode || t('main.noMaterialCode')}</span>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedMaterialCode('');
                    setSelectedMaterialName('');
                    searchFieldRef.current?.focus();
                    setSuggestionsOpen(true);
                  }}
                  className="underline hover:opacity-80"
                >
                  {t('rolls.change')}
                </button>
              </span>
            )}
            {filterColorId && (
              <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 font-bold text-emerald-800">
                <span>{t('main.colorAuditActive')}</span>
                <button type="button" onClick={() => setFilterColorId('')} className="hover:opacity-75">
                  <X className="h-3 w-3" />
                </button>
              </span>
            )}
          </div>
        )}

        {showFilters && (
          <div className="mt-2.5 flex flex-wrap items-end gap-2.5 border-t border-[#ECEAF2] pt-2.5">
            <div className="flex flex-col gap-1" data-testid="lot-filter">
              <label className="text-[11px] font-bold text-[#5A5670]">{t('main.colLot')}</label>
              <select
                value={filterLot}
                onChange={(e) => setFilterLot(e.target.value)}
                disabled={lotOptions.length === 0}
                data-testid="lot-filter-select"
                className="h-8 min-w-[140px] rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-2 text-xs text-[#242333] disabled:opacity-50"
                dir="ltr"
              >
                <option value="">{lotOptions.length ? t('rolls.allLots') : t('rolls.noLots')}</option>
                {lotOptions.map((o) => (
                  <option key={o.lot} value={o.lot}>{o.lot} ({o.rolls})</option>
                ))}
              </select>
            </div>

            <ClassificationFilter value={classFilter} onChange={setClassFilter} compact />

            <div className="flex flex-col gap-1">
              <label className="text-[11px] font-bold text-[#5A5670]">{t('rolls.exactStatus')}</label>
              <select
                value={inventoryScope === 'available' ? 'AVAILABLE' : statusSubFilter}
                onChange={(e) => {
                  const val = e.target.value as '' | 'AVAILABLE' | 'RESERVED' | 'AT_EXTERNAL_JOB' | 'INSPECTION' | 'DAMAGED' | 'SOLD' | 'TRANSFERRED' | 'INACTIVE';
                  if (!val) {
                    setInventoryScope('all');
                    setStatusSubFilter('');
                  } else if (val === 'AVAILABLE' && inventoryScope === 'available') {
                    setStatusSubFilter('');
                  } else {
                    setInventoryScope('all');
                    setStatusSubFilter(val);
                  }
                }}
                className="h-8 min-w-[135px] rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-2 text-xs text-[#242333]"
              >
                <option value="">{t('rolls.allStatuses')}</option>
                <option value="AVAILABLE">{t('rolls.stAvailable')}</option>
                <option value="RESERVED">{t('rolls.stReserved')}</option>
                <option value="AT_EXTERNAL_JOB">{t('rolls.stExternal')}</option>
                <option value="INSPECTION">{t('rolls.stInspection')}</option>
                <option value="DAMAGED">{t('rolls.stDamaged')}</option>
                <option value="SOLD">{t('rolls.stSold')}</option>
                <option value="TRANSFERRED">{t('rolls.stTransferred')}</option>
                <option value="INACTIVE">{t('rolls.stInactive')}</option>
              </select>
            </div>

            <div className="flex flex-col gap-1">
              <label className="text-[11px] font-bold text-[#5A5670]">{t('main.sortLabel')}</label>
              <select
                value={`${sortBy}:${sortDir}`}
                onChange={(e) => {
                  const [f, d] = e.target.value.split(':') as [InventorySortableField, 'asc' | 'desc'];
                  setSortBy(f);
                  setSortDir(d);
                  if (f === 'item_name' || f === 'internal_code') {
                    setMaterialSort({ field: f, dir: d });
                  }
                }}
                className="h-8 min-w-[145px] rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-2 text-xs text-[#242333]"
              >
                <option value="created_at:desc">{t('main.sortNewest')}</option>
                <option value="created_at:asc">{t('main.sortOldest')}</option>
                <option value="item_name:asc">{t('main.sortNameAsc')}</option>
                <option value="item_name:desc">{t('main.sortNameDesc')}</option>
                <option value="internal_code:asc">{t('main.sortCodeAsc')}</option>
                <option value="barcode:asc">{t('main.sortBarcodeAsc')}</option>
              </select>
            </div>

            {canSeeCost && (
              <button
                type="button"
                data-testid="missing-cost-filter-btn"
                onClick={() => setFilterMissingCost((prev) => !prev)}
                aria-pressed={filterMissingCost}
                className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-bold transition ${
                  filterMissingCost
                    ? 'border-amber-400 bg-amber-100 text-amber-950'
                    : 'border-amber-200 bg-amber-50/70 text-amber-900 hover:bg-amber-100/80'
                }`}
              >
                <AlertTriangle className="h-3.5 w-3.5 text-amber-700" />
                <span>{t('rolls.noCost')}</span>
                {serverMissingCostCount !== null && (
                  <span className="rounded-full border border-amber-200 bg-white px-1.5 py-0.5 text-[10px] font-black text-amber-900 tabular-nums">
                    {serverMissingCostCount.toLocaleString('en-US')}
                  </span>
                )}
              </button>
            )}

            <button
              type="button"
              onClick={clearAllFilters}
              className="ms-auto h-8 rounded-lg px-2 text-xs font-bold text-[#5A5670] transition hover:bg-slate-100 hover:text-[#242333]"
            >
              {t('rolls.clearFilters')}
            </button>
          </div>
        )}
      </div>

      {/* Error */}
      {error && !loading && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs font-bold text-rose-700">
          {error}
        </div>
      )}

      {/* Bulk Selection Bar — sell, reserve, print, copy barcodes and transfer */}
      {selectedRolls.length > 0 && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#D9CEF0] bg-[#F4F1FA] px-3.5 py-2"
          data-testid="bulk-selection-toolbar"
        >
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-[#242333]">
            <span className="font-black text-[#54349A]">
              <span className="tabular-nums">{t('rolls.selectedCount', { n: selectedRolls.length })}</span>
            </span>
            {!loading && hiddenSelectedCount > 0 && (
              <span data-testid="selected-hidden-count" className="font-bold text-[#5A5670]">{t('rolls.selectedHidden', { n: hiddenSelectedCount })}</span>
            )}
            {selectedTotals.meters > 0 && (
              <span className="font-bold text-[#5A5670] tabular-nums">
                <bdi dir="ltr">{selectedTotals.meters.toFixed(2)}</bdi>{t('main.metersUnitSuffix')}
              </span>
            )}
            {selectedTotals.kg > 0 && (
              <span className="font-bold text-[#5A5670] tabular-nums">
                <bdi dir="ltr">{selectedTotals.kg.toFixed(2)}</bdi>{t('main.kgUnitSuffix')}
              </span>
            )}
            <button
              type="button"
              onClick={toggleAllVisibleRolls}
              disabled={loading}
              data-testid="btn-select-all-results"
              className="text-[11px] font-bold text-[#54349A] underline hover:opacity-80 disabled:opacity-50"
            >
              {!loading && allVisibleSelected ? t('rolls.unselectShown') : loading ? t('rolls.selectShown') : `${t('rolls.selectShown')} (${rolls.length})`}
            </button>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              data-testid="btn-bulk-print"
              disabled={bulkPrinting}
              onClick={() => void handleBulkPrintLabels()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-[#54349A] px-3 py-1.5 text-xs font-bold text-white transition hover:bg-[#442880] disabled:opacity-50"
            >
              {bulkPrinting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Printer className="h-3.5 w-3.5" />}
              {t('rolls.printLabels')} ({selectedRolls.length})
            </button>
            <button type="button" data-testid="btn-bulk-report" onClick={() => openRollsReport('selected')} className={BULK_BTN}>
              <FileText className="h-3.5 w-3.5" /> {tr('title')} ({selectedRolls.length})
            </button>
            {canEditRolls && canMatrix(permUser, 'sales.invoices', 'create') && (
              <button type="button" data-testid="btn-bulk-sell" onClick={() => openWithSelected('/invoices/sales/new')} className={BULK_BTN}>
                <ShoppingCart className="h-3.5 w-3.5" /> {t('rolls.sell')}
              </button>
            )}
            {canEditRolls && canMatrix(permUser, 'inventory.reservations', 'create') && (
              <button type="button" data-testid="btn-bulk-reserve" onClick={() => openWithSelected('/inventory/reservations/new')} className={BULK_BTN}>
                <Lock className="h-3.5 w-3.5" /> {t('rolls.reserve')}
              </button>
            )}
            {canEditRolls && canMatrix(permUser, 'external.entry', 'create') && (
              <button type="button" data-testid="btn-bulk-send" onClick={() => openWithSelected('/purchases/external-jobs/processing/new')} className={BULK_BTN}>
                <Factory className="h-3.5 w-3.5" /> {t('rolls.send')}
              </button>
            )}
            <button
              type="button"
              data-testid="btn-bulk-copy"
              onClick={() => void handleBulkCopy()}
              className={BULK_BTN}
            >
              <Copy className="h-3.5 w-3.5" />
              {t('rolls.copyBarcodes')} ({selectedRolls.length})
            </button>
            {canEditRolls && (
              <button
                type="button"
                data-testid="btn-bulk-transfer"
                onClick={handleBulkTransfer}
                className={BULK_BTN}
              >
                <MoveRight className="h-3.5 w-3.5" />
                {t('rolls.move')}
              </button>
            )}
            {canBulkStatus && selectedByStatusAction.DEACTIVATE.length > 0 && (
              <button
                type="button"
                data-testid="btn-bulk-deactivate"
                onClick={() => openBulkStatus('DEACTIVATE')}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-rose-200 bg-white px-3 text-xs font-bold text-rose-700 transition hover:bg-rose-50 sm:min-h-8"
              >
                <PowerOff className="h-3.5 w-3.5" />
                {t('rolls.deactivate')} ({selectedByStatusAction.DEACTIVATE.length})
              </button>
            )}
            {canBulkStatus && selectedByStatusAction.REACTIVATE.length > 0 && (
              <button
                type="button"
                data-testid="btn-bulk-reactivate"
                onClick={() => openBulkStatus('REACTIVATE')}
                className="inline-flex min-h-10 items-center gap-1.5 rounded-lg border border-emerald-200 bg-white px-3 text-xs font-bold text-emerald-700 transition hover:bg-emerald-50 sm:min-h-8"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                {t('rolls.reactivate')} ({selectedByStatusAction.REACTIVATE.length})
              </button>
            )}
            <button
              type="button"
              onClick={() => setSelected(new Map())}
              aria-label={t('rolls.clearSelection')}
              className="inline-flex items-center gap-1 rounded-lg border border-[#E5E3EB] bg-white px-2.5 py-1.5 text-xs font-bold text-[#5A5670] transition hover:bg-slate-50"
            >
              <X className="h-3.5 w-3.5" />
              {t('main.cancelButton')}
            </button>
          </div>
          <ul data-testid="selected-materials" className="flex max-h-28 w-full flex-wrap gap-1.5 overflow-y-auto">
            {selectedMaterials.map((group) => (
              <li key={group.key} className="inline-flex min-h-9 max-w-full items-center gap-1.5 rounded-lg border border-[#D9CEF0] bg-white ps-2.5 text-xs font-bold text-[#242333]">
                <span className="min-w-0 truncate"><bdi>{group.name} <bdi dir="ltr">{group.code}</bdi></bdi></span>
                <span className="tabular-nums text-[#54349A]">{group.ids.length}</span>
                <button type="button" aria-label={t('rolls.unselectGroup', { name: `${group.name} ${group.code}` })} onClick={() => unselectRolls(group.ids)} className="inline-flex h-9 w-8 shrink-0 items-center justify-center text-[#68657A] hover:text-rose-700">
                  <X className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* N-0232: نتائج البحث الموحّد في شجرة التصنيفات */}
      <div className={isResultFor({ search: debouncedSearch }, search) && !error ? 'contents' : 'hidden'}>
      <RollTaxonomySearchResults
        search={debouncedSearch}
        warehouseId={filterWarehouseId || undefined}
        stage={stageView}
        scope={inventoryScope}
        colorId={filterColorId || undefined}
        lotNo={filterLot || undefined}
        season={classFilter.season || undefined}
        patternId={classFilter.patternId || undefined}
        visibleRollsCount={rolls.length}
        visibleRollsLoading={loading}
        refreshTick={taxonomyRefreshTick}
      />
      </div>

      {/* Desktop Dense Aviator Table */}
      <div className="hidden overflow-hidden rounded-xl border border-[#E5E3EB] bg-white md:block">
        {/* الخط الأكبر يضيّق المكان المقاس بـrem: حشوة أقل والتفاف بدل التمرير الأفقي */}
        <div className="@container overflow-x-auto">
          <table className="w-full text-[13px] @max-[72rem]:[&_:is(td,th)]:px-2! @max-[60rem]:[&_:is(td,th)]:whitespace-normal @max-[60rem]:[&_:is(td,th)]:px-1.5!">
            <thead className="sticky top-0 z-10 border-b border-[#E5E3EB] bg-[#F4F3F8] text-[11px] font-bold text-[#5A5670]">
              <tr>
                <th className="w-10 px-2.5 py-2 text-center">
                  <input
                    type="checkbox"
                    checked={!loading && allVisibleSelected}
                    onChange={toggleAllVisibleRolls}
                    disabled={loading || rolls.length === 0}
                    className="h-3.5 w-3.5 rounded border-slate-300 text-[#54349A] focus:ring-[#54349A]"
                    aria-label={t('main.selectAllAria')}
                  />
                </th>
                <th className="whitespace-nowrap px-3 py-2 text-start">
                  <button type="button" onClick={() => handleSort('barcode')} className="inline-flex items-center gap-1 hover:text-[#54349A]">
                    <span>{t('main.colBarcode')}</span>
                    {sortBy === 'barcode' && (sortDir === 'asc' ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />)}
                  </button>
                </th>
                <th className="min-w-[190px] whitespace-nowrap px-3 @max-[60rem]:min-w-[7rem] py-2 text-start">
                  <button type="button" onClick={() => handleSort('item_name')} className="inline-flex items-center gap-1 hover:text-[#54349A]">
                    <span>{t('rolls.colMaterial')}</span>
                    {sortBy === 'item_name' && (sortDir === 'asc' ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />)}
                  </button>
                </th>
                <th className="whitespace-nowrap px-3 py-2 text-start">
                  <button type="button" onClick={() => handleSort('color_name_ar')} className="inline-flex items-center gap-1 hover:text-[#54349A]">
                    <span>{t('main.colColor')}</span>
                    {sortBy === 'color_name_ar' && (sortDir === 'asc' ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />)}
                  </button>
                </th>
                <th className="whitespace-nowrap px-3 py-2 text-start">{t('rolls.colQty')}</th>
                <th className="whitespace-nowrap px-3 py-2 text-start">{t('rolls.colWeight')}</th>
                <th className="whitespace-nowrap px-3 py-2 text-start">{t('main.colLot')}</th>
                <th className="whitespace-nowrap px-3 py-2 text-start">{t('main.colWarehouse')}</th>
                <th className="whitespace-nowrap px-3 py-2 text-start">{t('rolls.colStatus')}</th>
                <th className="w-12 px-2 py-2 text-center">{t('rolls.colOpen')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#ECEAF2]">
              {loading && (
                <tr>
                  <td colSpan={10} className="py-12 text-center text-xs text-[#7A768F]">
                    <RefreshCw className="mx-auto mb-2 h-5 w-5 animate-spin text-[#54349A]" />
                    {t('main.loading')}
                  </td>
                </tr>
              )}
              {!loading && !error && rolls.length === 0 && (
                <tr>
                  <td colSpan={10} className="py-12 text-center">
                    <Package className="mx-auto mb-2 h-8 w-8 text-slate-300" />
                    <p className="text-sm font-bold text-[#5A5670]">
                      {debouncedSearch ? t('rolls.noMatch') : t('main.emptyTitle')}
                    </p>
                    <p className="mt-1 text-xs text-[#7A768F]">
                      {inventoryScope === 'available'
                        ? t('rolls.noMatchHint')
                        : t('main.emptyHintFiltered')}
                    </p>
                  </td>
                </tr>
              )}
              {!loading && rolls.length > 0 && rolls.slice(0, renderLimit).map((roll, rollIdx) => {
                const isSelected = selected.has(roll.id);
                const statusMeta = getRollDisplayStatusMeta(roll, STATUS_LABELS);
                const unitInfo = getRollLockedUnitInfo(roll);
                const inDraftSale = isRollInDraftSalesInvoice(roll);
                const colorName = displayImportedColorName(roll.color_name_ar || roll.color_name_tr);
                const colorSwatch = rollColorSwatch(roll);
                const colorCodeDisplay = displayImportedColorCode(roll.color_code);
                const itemCodeDisplay = displayInventoryMaterialCode(roll);
                return (
                  <tr
                    key={roll.id}
                    data-barcode={roll.barcode}
                    onClick={() => setDrawerRoll(roll)}
                    className={`cursor-pointer transition-colors ${
                      isSelected
                        ? 'bg-[#F4F1FA]'
                        : inDraftSale
                          ? 'bg-amber-50/60 hover:bg-amber-50'
                          : 'hover:bg-[#F8F6FC]'
                    }`}
                  >
                    <td className="px-2.5 py-2 text-center" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => toggleRollSelection(roll)}
                        className="h-3.5 w-3.5 rounded border-slate-300 text-[#54349A] focus:ring-[#54349A]"
                        aria-label={t('main.selectRollAria', { barcode: roll.barcode })}
                      />
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">
                      <div className="flex items-center gap-1.5">
                        <span className="font-mono text-xs font-bold text-[#242333]" dir="ltr"><bdi>{roll.barcode}</bdi></span>
                        <CopyBarcodeButton barcode={roll.barcode} className="-my-1 h-7 w-7" />
                        <span className="font-mono text-[10px] text-[#8E8AA3] @max-[60rem]:hidden">#{rollIdx + 1}</span>
                      </div>
                    </td>
                    <td className="px-3 py-2">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-semibold text-[#242333] @max-[60rem]:whitespace-normal">{roll.item_name ?? '—'}</span>
                        <StageBadge stage={roll.item_fabric_stage} />
                      </div>
                      {itemCodeDisplay && (
                        <div className="font-mono text-[11px] text-[#7A768F]"><bdi dir="ltr">{itemCodeDisplay}</bdi></div>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">
                      <div className="flex items-center gap-1.5">
                        {colorSwatch && (
                          <span className="h-2.5 w-2.5 shrink-0 rounded-full border border-slate-300" style={{ backgroundColor: colorSwatch }} />
                        )}
                        <span className="text-xs font-medium text-[#242333]">{colorName || '—'}</span>
                      </div>
                      {colorCodeDisplay && colorCodeDisplay !== '—' && (
                        <div className="font-mono text-[10px] text-[#7A768F]"><bdi dir="ltr">{colorCodeDisplay}</bdi></div>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">
                      <div className="inline-flex items-center gap-1.5 tabular-nums">
                        <span className="font-black text-[#242333]">
                          <bdi dir="ltr">{unitInfo.qtyFormatted}</bdi>{unitInfo.unit === 'kg' ? t('main.kgUnitSuffix') : unitInfo.unit === 'meter' ? t('main.metersUnitSuffix') : ' —'}
                        </span>
                        <span className={`inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px] font-bold @max-[60rem]:hidden ${
                          unitInfo.unit === 'kg'
                            ? 'bg-amber-50 text-amber-800 border border-amber-200'
                            : unitInfo.unit === 'meter'
                              ? 'bg-[#F4F1FA] text-[#54349A] border border-[#D9CEF0]'
                              : 'bg-rose-50 text-rose-700 border border-rose-200'
                        }`}>
                          {unitInfo.unit === 'kg' && <Scale className="h-2.5 w-2.5" />}
                          {t(`rolls.unit.${unitInfo.unit ?? 'none'}`)}
                        </span>
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 tabular-nums">
                      <div className="text-xs font-semibold text-[#242333]">
                        {unitInfo.displayWeightKg !== null ? (
                          <>
                            <bdi dir="ltr">{unitInfo.displayWeightKg.toFixed(2)}</bdi>{t('main.kgUnitSuffix')}
                            {unitInfo.weightIsEstimated && <span className="ms-1 text-[10px] font-bold text-amber-700">{t('rolls.estimated')}</span>}
                          </>
                        ) : '—'}
                      </div>
                      {unitInfo.gsm !== null && (
                        <div className="font-mono text-[10px] text-[#7A768F]"><bdi dir="ltr">GSM {unitInfo.gsm}</bdi></div>
                      )}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2 font-mono text-xs text-[#5A5670]" dir="ltr"><span className="@max-[60rem]:block @max-[60rem]:max-w-[7rem] @max-[60rem]:truncate" title={roll.lot_no ?? undefined}>{roll.lot_no || '—'}</span></td>
                    <td className="whitespace-nowrap px-3 py-2 text-xs text-[#242333]">
                      <div>{roll.warehouse_name ?? '—'}</div>
                      {roll.location_name && <div className="text-[10px] text-[#7A768F]">{roll.location_name}</div>}
                    </td>
                    <td className="whitespace-nowrap px-3 py-2">
                      <div className="flex flex-wrap items-center gap-1">
                        <span className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[10px] font-bold ${statusMeta.className}`}>
                          {statusMeta.key === 'INSPECTION' ? t('rolls.stInspection') : statusMeta.label}
                        </span>
                        {inDraftSale && (
                          <span className="inline-flex items-center rounded border border-amber-300 bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-900">
                            {t('main.draftSaleStatusBadge')}
                          </span>
                        )}
                        {canSeeCost && isRollMissingCost(roll) && (
                          <span
                            data-testid="missing-cost-badge"
                            title={t('rolls.noCostHint')}
                            className="inline-flex items-center gap-0.5 rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] font-bold text-amber-900"
                          >
                            <AlertTriangle className="h-2.5 w-2.5 text-amber-700" />
                            {t('rolls.noCost')}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="px-2 py-2 text-center" onClick={(e) => e.stopPropagation()}>
                      <button
                        type="button"
                        onClick={() => setDrawerRoll(roll)}
                        aria-label={t('rolls.viewRollAria', { barcode: roll.barcode })}
                        title={t('main.viewDetailsTooltip')}
                        className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-transparent text-[#7A768F] transition hover:border-[#D9CEF0] hover:bg-[#F4F1FA] hover:text-[#54349A]"
                      >
                        <Eye className="h-3.5 w-3.5" />
                      </button>
                    </td>
                  </tr>
                );
              })}
              {!loading && rolls.length > renderLimit && (
                <tr>
                  <td colSpan={10} className="py-2.5 text-center">
                    <button
                      ref={setLoadMoreEl}
                      type="button"
                      onClick={() => setRenderLimit((n) => n + RENDER_CHUNK)}
                      className="text-xs font-bold text-[#54349A] hover:underline"
                    >
                      {t('main.showMoreRows', { count: rolls.length - renderLimit })}
                    </button>
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Mobile Compact Cards (390×844 RTL — 0 horizontal overflow) */}
      <div className="space-y-2 md:hidden" data-testid="mobile-rolls-list">
        {loading && (
          <div className="rounded-xl border border-[#E5E3EB] bg-white py-10 text-center text-xs text-[#7A768F]">
            <RefreshCw className="mx-auto mb-2 h-5 w-5 animate-spin text-[#54349A]" />
            {t('main.loading')}
          </div>
        )}
        {!loading && !error && rolls.length === 0 && (
          <div className="rounded-xl border border-[#E5E3EB] bg-white px-4 py-10 text-center">
            <Package className="mx-auto mb-2 h-8 w-8 text-slate-300" />
            <p className="text-sm font-bold text-[#5A5670]">{debouncedSearch ? t('rolls.noMatch') : t('main.emptyTitle')}</p>
            <p className="mt-1 text-xs text-[#7A768F]">
              {inventoryScope === 'available' ? t('rolls.noMatchHint') : t('main.emptyHintFiltered')}
            </p>
          </div>
        )}
        {!loading && rolls.slice(0, renderLimit).map((roll) => {
          const isSelected = selected.has(roll.id);
          const statusMeta = getRollDisplayStatusMeta(roll, STATUS_LABELS);
          const unitInfo = getRollLockedUnitInfo(roll);
          const colorName = displayImportedColorName(roll.color_name_ar || roll.color_name_tr);
          const colorSwatch = rollColorSwatch(roll);
          const itemCodeDisplay = displayInventoryMaterialCode(roll);
          return (
            <div
              key={roll.id}
              data-barcode={roll.barcode}
              onClick={() => setDrawerRoll(roll)}
              className={`rounded-xl border p-3 transition ${
                isSelected ? 'border-[#54349A] bg-[#F4F1FA]' : 'border-[#E5E3EB] bg-white'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={isSelected}
                    onClick={(e) => e.stopPropagation()}
                    onChange={() => toggleRollSelection(roll)}
                    className="h-6 w-6 shrink-0 rounded border-slate-300 text-[#54349A] focus:ring-[#54349A]"
                    aria-label={t('main.selectRollAria', { barcode: roll.barcode })}
                  />
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-xs font-black text-[#242333]" dir="ltr"><bdi>{roll.barcode}</bdi></span>
                      <CopyBarcodeButton barcode={roll.barcode} className="-my-2.5 h-10 w-10" />
                      <StageBadge stage={roll.item_fabric_stage} />
                    </div>
                    <p className="truncate text-xs font-bold text-[#242333]">{roll.item_name ?? '—'}</p>
                    {itemCodeDisplay && <p className="font-mono text-[10px] text-[#7A768F]" dir="ltr">{itemCodeDisplay}</p>}
                  </div>
                </div>
                <span className={`shrink-0 rounded-md border px-2 py-0.5 text-[10px] font-bold ${statusMeta.className}`}>
                  {statusMeta.key === 'INSPECTION' ? t('rolls.stInspection') : statusMeta.label}
                </span>
              </div>

              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[#F0EEF5] pt-2 text-xs">
                <div className="flex items-center gap-1.5">
                  {colorSwatch && <span className="h-2.5 w-2.5 rounded-full border border-slate-300" style={{ backgroundColor: colorSwatch }} />}
                  <span className="font-medium text-[#242333]">{colorName || '—'}</span>
                </div>
                <div className="inline-flex items-center gap-1.5 tabular-nums">
                  <b className="font-black text-[#242333]"><bdi dir="ltr">{unitInfo.qtyFormatted}</bdi>{unitInfo.unit === 'kg' ? t('main.kgUnitSuffix') : unitInfo.unit === 'meter' ? t('main.metersUnitSuffix') : ' —'}</b>
                  <span className="rounded bg-[#F4F1FA] px-1.5 py-0.5 text-[10px] font-bold text-[#54349A]">{t(`rolls.unit.${unitInfo.unit ?? 'none'}`)}</span>
                </div>
              </div>

              <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[#7A768F]">
                <span className="tabular-nums">
                  {t('rolls.weight')} <b className="text-[#242333]">{unitInfo.displayWeightKg !== null ? `${unitInfo.displayWeightKg.toFixed(2)}${t('main.kgUnitSuffix')}` : '—'}</b>
                  {unitInfo.gsm !== null ? ` · GSM ${unitInfo.gsm}` : ''}
                </span>
                <span className="truncate">{roll.warehouse_name ?? '—'}</span>
              </div>
              {canSeeCost && isRollMissingCost(roll) && (
                <div className="mt-1.5">
                  <span data-testid="missing-cost-badge" className="inline-flex items-center gap-1 rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] font-bold text-amber-900">
                    <AlertTriangle className="h-2.5 w-2.5 text-amber-700" />
                    {t('rolls.noCost')}
                  </span>
                </div>
              )}
            </div>
          );
        })}
        {!loading && rolls.length > renderLimit && (
          <button
            type="button"
            onClick={() => setRenderLimit((n) => n + RENDER_CHUNK)}
            className="w-full rounded-xl border border-[#E5E3EB] bg-white py-2.5 text-xs font-bold text-[#54349A]"
          >
            {t('main.showMoreRows', { count: rolls.length - renderLimit })}
          </button>
        )}
      </div>

      {/* Roll Detail Slide-Over Drawer */}
      <RollDetailDrawer
        roll={drawerRoll}
        statusLabels={STATUS_LABELS}
        canSeeCost={canSeeCost}
        canEdit={canEditRolls}
        defaultCurrency={permUser?.companyDefaultCurrency || ''}
        onClose={() => setDrawerRoll(null)}
        onExplain={(r) => setExplainTarget({ kind: 'roll', roll: r })}
        onEdit={(r) => { setDrawerRoll(null); setEditModal(r); }}
        onChangeStatus={(r) => { setDrawerRoll(null); setStatusModal(r); }}
        onMove={(r) => navigate(`/inventory/rolls/${r.id}/move`)}
        onPrintLabel={(r) => navigate(`/inventory/labels?rollId=${r.id}`)}
        onDeactivate={(r) => void handleDeactivateRoll(r)}
      />

      {editModal && (
        <EditRollModal
          roll={editModal}
          onClose={() => {
            setEditModal(null);
            window.setTimeout(restoreAccidentalInteractionLocks, 0);
          }}
          onSaved={() => {
            setEditModal(null);
            setDrawerRoll(null);
            fetchRolls();
            window.setTimeout(restoreAccidentalInteractionLocks, 0);
          }}
        />
      )}

      {/* Status change modal */}
      {statusModal && (
        <StatusModal
          roll={statusModal}
          onClose={() => {
            setStatusModal(null);
            window.setTimeout(restoreAccidentalInteractionLocks, 0);
          }}
          onSave={handleStatusSave}
        />
      )}

      {deactivateModal && (
        <DeactivateRollModal
          roll={deactivateModal}
          saving={deactivateSaving}
          error={deactivateError}
          onClose={closeDeactivateModal}
          onConfirm={confirmDeactivateRoll}
        />
      )}

      {bulkStatusAction && (
        <RollBulkStatusModal
          open
          action={bulkStatusAction}
          rollIds={bulkStatusRollIds}
          onClose={() => {
            setBulkStatusAction(null);
            window.setTimeout(restoreAccidentalInteractionLocks, 0);
          }}
          onExcludeBlocked={(eligibleIds) => {
            const keep = new Set(eligibleIds);
            unselectRolls(bulkStatusRollIds.filter((id) => !keep.has(id)));
          }}
          onCompleted={async (res) => {
            setBulkStatusAction(null);
            unselectRolls(bulkStatusRollIds);
            showToast({
              type: 'success',
              message: res.action === 'DEACTIVATE'
                ? t('rolls.bulkOff', { n: res.updatedCount, ref: res.referenceNo })
                : t('rolls.bulkOn', { n: res.updatedCount, ref: res.referenceNo }),
            });
            await fetchRolls();
            setTaxonomyRefreshTick((n) => n + 1);
            window.setTimeout(restoreAccidentalInteractionLocks, 0);
          }}
        />
      )}

      <RollBulkStatusAuditModal
        open={bulkAuditOpen}
        onClose={() => setBulkAuditOpen(false)}
      />

      {/* Excel import modal */}
      <StockExcelImportModal
        open={excelImportOpen}
        onClose={() => setExcelImportOpen(false)}
        onImported={(result) => {
          setExcelImportOpen(false);
          setImportFollowUp({
            batchTag: result.batchTag,
            createdRolls: result.createdRolls,
            createdItems: result.createdItems,
            createdColors: result.createdColors,
            supplierId: result.supplierId,
            warehouseId: result.warehouseId,
          });
          fetchRolls();
        }}
      />

      {/* Bulk barcode modal */}
      <BulkBarcodeModal
        open={showBulkBarcodeModal}
        onClose={() => setShowBulkBarcodeModal(false)}
        onSuccess={() => fetchRolls()}
      />

      {explainTarget && (() => {
        const scopeLabel = `${SCOPE_LABELS[inventoryScope]} · ${warehouseFilterLabel}`;
        if (explainTarget.kind === 'rolls') {
          return (
            <NumberExplainModal
              open
              onClose={() => setExplainTarget(null)}
              title={t('rolls.explainRolls')}
              valueLabel={t('main.statRollCount', { scope: SCOPE_LABELS[inventoryScope] })}
              formattedValue={total.toLocaleString('en-US')}
              unitLabel={t('explain.roll')}
              scopeLabel={scopeLabel}
              sourceLabel={t('explain.srcRolls')}
              formula={t('explain.fRolls')}
              breakdown={[
                { label: t('explain.physRolls'), value: `${availabilitySummary.rolls.physical.toLocaleString('en-US')} ${t('explain.roll')}` },
                {
                  label: t('explain.resRolls'),
                  value: `${reservedSummary.total.toLocaleString('en-US')} ${t('explain.roll')}`,
                  emphasis: 'accent',
                  note: t('rolls.reservedHint', { a: reservedSummary.byStatus, b: reservedSummary.byActiveReservationOnly }),
                },
                {
                  label: t('explain.availRolls'),
                  value: `${strictAvailableSummary.count.toLocaleString('en-US')} ${t('explain.roll')}`,
                  emphasis: 'positive',
                  note: t('explain.strictNote'),
                },
                ...(strictAvailableSummary.inspectionHoldCount > 0 ? [{ label: t('explain.hold'), value: `${strictAvailableSummary.inspectionHoldCount.toLocaleString('en-US')} ${t('explain.roll')}`, emphasis: 'warning' as const }] : []),
                ...(draftSaleRollCount > 0 ? [{ label: t('explain.inDraft'), value: `${draftSaleRollCount.toLocaleString('en-US')} ${t('explain.roll')}`, emphasis: 'warning' as const }] : []),
                ...(serverMissingCostCount !== null ? [{ label: t('explain.noCost'), value: `${serverMissingCostCount.toLocaleString('en-US')} ${t('explain.roll')}`, sensitive: true, emphasis: 'warning' as const }] : []),
              ]}
              canSeeCost={canSeeCost}
            />
          );
        }
        if (explainTarget.kind === 'meters') {
          const weightRollCount = rolls.filter((r) => r.entry_basis === 'WEIGHT').length;
          return (
            <NumberExplainModal
              open
              onClose={() => setExplainTarget(null)}
              title={t('rolls.explainMeters')}
              valueLabel={t('main.statTotalMeters', { scope: SCOPE_LABELS[inventoryScope] })}
              formattedValue={stats.meters.toFixed(2)}
              unitLabel={t('explain.m')}
              scopeLabel={scopeLabel}
              sourceLabel={t('explain.srcMeters')}
              formula={t('explain.fMeters')}
              breakdown={[
                { label: t('explain.physM'), value: `${availabilitySummary.meters.physical.toFixed(2)}${t('main.metersUnitSuffix')}` },
                { label: t('explain.resM'), value: `${availabilitySummary.meters.reserved.toFixed(2)}${t('main.metersUnitSuffix')}`, emphasis: 'accent' },
                { label: t('explain.availM'), value: `${strictAvailableSummary.meters.toFixed(2)}${t('main.metersUnitSuffix')}`, emphasis: 'positive', note: t('explain.strictNote') },
                ...(weightRollCount > 0 ? [{ label: t('explain.kgOut'), value: `${weightRollCount.toLocaleString('en-US')} ${t('explain.roll')}`, note: t('explain.kgOnly') }] : []),
              ]}
              canSeeCost={canSeeCost}
            />
          );
        }
        if (explainTarget.kind === 'kg') {
          const actualCount = rolls.filter((r) => r.actual_weight_kg != null && String(r.actual_weight_kg).trim() !== '').length;
          const calcOnlyCount = Math.max(0, rolls.length - actualCount);
          return (
            <NumberExplainModal
              open
              onClose={() => setExplainTarget(null)}
              title={t('rolls.explainKg')}
              valueLabel={t('main.statTotalKg', { scope: SCOPE_LABELS[inventoryScope] })}
              formattedValue={stats.kg.toFixed(2)}
              unitLabel={t('explain.kg')}
              scopeLabel={scopeLabel}
              sourceLabel={t('explain.srcKg')}
              formula={t('explain.fKg')}
              breakdown={[
                { label: t('explain.physKg'), value: `${availabilitySummary.kg.physical.toFixed(2)}${t('main.kgUnitSuffix')}` },
                { label: t('explain.weighed'), value: `${actualCount.toLocaleString('en-US')} ${t('explain.roll')}`, emphasis: 'positive' },
                { label: t('explain.calcOnly'), value: `${calcOnlyCount.toLocaleString('en-US')} ${t('explain.roll')}` },
              ]}
              canSeeCost={canSeeCost}
            />
          );
        }
        if (explainTarget.kind === 'availability') {
          return (
            <NumberExplainModal
              open
              onClose={() => setExplainTarget(null)}
              title={t('explain.availTitle')}
              valueLabel={t('explain.availValue', { scope: SCOPE_LABELS[inventoryScope] })}
              formattedValue={`${strictAvailableSummary.count.toLocaleString('en-US')} ${t('explain.roll')} · ${strictAvailableSummary.meters.toFixed(2)}${t('main.metersUnitSuffix')}`}
              unitLabel={strictAvailableSummary.kg > 0 ? `· ${strictAvailableSummary.kg.toFixed(2)}${t('main.kgUnitSuffix')}` : undefined}
              scopeLabel={scopeLabel}
              sourceLabel={t('explain.srcAvail')}
              formula={t('explain.fAvail')}
              breakdown={[
                {
                  label: t('explain.phys'),
                  value: `${availabilitySummary.rolls.physical.toLocaleString('en-US')} ${t('explain.roll')} · ${availabilitySummary.meters.physical.toFixed(2)}${t('main.metersUnitSuffix')}${availabilitySummary.kg.physical > 0 ? ` · ${availabilitySummary.kg.physical.toFixed(2)}${t('main.kgUnitSuffix')}` : ''}`,
                  note: t('explain.physNote'),
                },
                {
                  label: t('explain.res'),
                  value: `${reservedSummary.total.toLocaleString('en-US')} ${t('explain.roll')}`,
                  emphasis: 'accent',
                  note: t('rolls.reservedHint', { a: reservedSummary.byStatus, b: reservedSummary.byActiveReservationOnly }),
                },
                {
                  label: t('rolls.stAvailable'),
                  value: `${strictAvailableSummary.count.toLocaleString('en-US')} ${t('explain.roll')} · ${strictAvailableSummary.meters.toFixed(2)}${t('main.metersUnitSuffix')}${strictAvailableSummary.kg > 0 ? ` · ${strictAvailableSummary.kg.toFixed(2)}${t('main.kgUnitSuffix')}` : ''}`,
                  emphasis: 'positive',
                  note: t('explain.strictNote'),
                },
                ...(strictAvailableSummary.inspectionHoldCount > 0 ? [{ label: t('explain.hold'), value: `${strictAvailableSummary.inspectionHoldCount.toLocaleString('en-US')} ${t('explain.roll')}`, emphasis: 'warning' as const, note: t('explain.holdNote') }] : []),
                ...(draftSaleRollCount > 0 ? [{ label: t('explain.draftLinked'), value: `${draftSaleRollCount.toLocaleString('en-US')} ${t('explain.roll')}`, emphasis: 'warning' as const, note: t('explain.draftNote') }] : []),
                ...(serverMissingCostCount !== null ? [{ label: t('explain.noCostScope'), value: `${serverMissingCostCount.toLocaleString('en-US')} ${t('explain.roll')}`, sensitive: true, emphasis: 'warning' as const }] : []),
              ]}
              canSeeCost={canSeeCost}
            />
          );
        }
        const r = explainTarget.roll;
        const isWeight = r.entry_basis === 'WEIGHT';
        const lenNum = parseFloat(r.length_m || '0') || 0;
        const wtNum = parseFloat(r.actual_weight_kg ?? r.calculated_weight_kg ?? '0') || 0;
        const unitCostNum = r.unit_cost != null && String(r.unit_cost).trim() !== '' ? Number(r.unit_cost) : null;
        const hasValidCost = unitCostNum !== null && Number.isFinite(unitCostNum) && unitCostNum > 0;
        const costCurrency = r.currency_code || permUser?.companyDefaultCurrency || '';
        const estValue = hasValidCost ? (isWeight ? wtNum : lenNum) * unitCostNum : null;
        const widthNum = r.width_cm ? Number(r.width_cm) : null;
        const gsmNum = r.gsm ? Number(r.gsm) : null;
        const formulaText = isWeight
          ? t('explain.basisKg')
          : widthNum && gsmNum
            ? t('explain.theory', { l: lenNum.toFixed(2), w: widthNum, g: gsmNum })
            : t('explain.basisM');
        return (
          <NumberExplainModal
            open
            onClose={() => setExplainTarget(null)}
            title={t('explain.rollTitle', { barcode: r.barcode })}
            subtitle={`${r.item_name ?? '—'}${r.color_name_ar ? ` · ${r.color_name_ar}` : ''}`}
            valueLabel={isWeight ? t('explain.curW') : t('explain.curL')}
            formattedValue={isWeight ? wtNum.toFixed(2) : lenNum.toFixed(2)}
            unitLabel={t(isWeight ? 'explain.kg' : 'explain.m')}
            scopeLabel={r.warehouse_name ?? STATUS_LABELS[r.status]}
            sourceLabel={`${t('explain.srcRoll', { status: STATUS_LABELS[r.status] })}${r.reservation_no ? ` · ${t('rolls.reservedCount')} \u2066${r.reservation_no}\u2069` : ''}${r.lot_no ? ` · ${t('main.colLot')} \u2066${r.lot_no}\u2069` : ''}`}
            formula={formulaText}
            breakdown={[
              { label: t('explain.status'), value: STATUS_LABELS[r.status], emphasis: r.status === 'AVAILABLE' ? 'positive' : r.status === 'RESERVED' ? 'accent' : 'default' },
              { label: t('explain.lenW'), value: isWeight ? `— / ${wtNum.toFixed(2)}${t('main.kgUnitSuffix')}` : `${lenNum.toFixed(2)}${t('main.metersUnitSuffix')} / ${wtNum.toFixed(2)}${t('main.kgUnitSuffix')}` },
              ...(isWeight && r.original_weight_kg ? [{ label: t('explain.origW'), value: `${(parseFloat(r.original_weight_kg) || 0).toFixed(2)}${t('main.kgUnitSuffix')}` }] : []),
              ...(r.reservation_no ? [{ label: t('explain.resNo'), value: r.reservation_no, emphasis: 'accent' as const, note: r.reservation_customer_name ?? undefined }] : []),
              {
                label: t('explain.unitCost'),
                value: hasValidCost ? `${unitCostNum.toFixed(4)} ${costCurrency}`.trim() : t('explain.noUnitCost'),
                sensitive: true,
                emphasis: hasValidCost ? 'default' : 'warning',
                note: hasValidCost ? t(isWeight ? 'explain.perKg' : 'explain.perM') : t('explain.costHint'),
              },
              {
                label: t('explain.value'),
                value: estValue !== null ? `${estValue.toFixed(2)} ${costCurrency}`.trim() : t('explain.noValue'),
                sensitive: true,
                emphasis: estValue !== null ? 'accent' : 'warning',
                note: estValue !== null ? `${(isWeight ? wtNum : lenNum).toFixed(2)} × ${unitCostNum!.toFixed(4)}` : undefined,
              },
            ]}
            showMovementsSection
            loadingMovements={explainMovementsLoading}
            movementsError={explainMovementsError}
            movements={explainMovements.map((mv) => {
              const ld = parseFloat(mv.length_delta_m || '0') || 0;
              const wd = parseFloat(mv.weight_delta_kg || '0') || 0;
              const deltaParts: string[] = [];
              if (!isWeight && Math.abs(ld) > 1e-6) deltaParts.push(`\u2066${ld > 0 ? '+' : ''}${ld.toFixed(2)}\u2069${t('main.metersUnitSuffix')}`);
              if (Math.abs(wd) > 1e-6) deltaParts.push(`\u2066${wd > 0 ? '+' : ''}${wd.toFixed(2)}\u2069${t('main.kgUnitSuffix')}`);
              if (deltaParts.length === 0 && mv.old_status !== mv.new_status && mv.new_status) {
                deltaParts.push(STATUS_LABELS[mv.new_status as keyof typeof STATUS_LABELS] ?? mv.new_status);
              }
              return {
                id: mv.id,
                date: mv.created_at,
                typeLabel: rollMovementTypeLabel(t, mv.movement_type),
                deltaLabel: deltaParts.join(' · ') || '—',
                refNo: mv.reference_no,
                note: mv.notes,
              };
            })}
            canSeeCost={canSeeCost}
            actionLink={{ to: `/inventory/rolls/${r.id}`, label: t('drawer.openPage') }}
          />
        );
      })()}
    </div>
  );
};

// ─────────────────────────────────────────────────────────────────────────────
// Bulk Barcode Modal
// ─────────────────────────────────────────────────────────────────────────────

interface BulkBarcodeModalProps {
  open: boolean;
  onClose: () => void;
  onSuccess: () => void;
}

// `ApiFabricItem` لا يُصرّح بحقل `barcode` في الواجهة الحالية، لكنه موجود في
// قاعدة البيانات وتُرجعه الـ API عند توفره. نستخدم نوعًا موسّعًا محليًا حتى
// يبقى ضبط TypeScript صارمًا دون تعطيل المنطق.
type FabricItemWithBarcode = ApiFabricItem & { barcode?: string | null };

function handleApiError(err: unknown, fallback: string): string {
  if (err && typeof err === 'object' && 'message' in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === 'string' && msg.length > 0) return msg;
  }
  return fallback;
}

function BulkBarcodeModal({ open, onClose, onSuccess }: BulkBarcodeModalProps) {
  const { t } = useTranslation('inventory');
  const [itemsWithoutBarcode, setItemsWithoutBarcode] = useState<FabricItemWithBarcode[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const fetchItems = async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await listFabricItems({ pageSize: 10000, status: 'active' });
        const withoutBarcode = (res.data as FabricItemWithBarcode[]).filter((item) => {
          const bc = item.barcode;
          return !bc || bc.trim() === '';
        });
        setItemsWithoutBarcode(withoutBarcode);
      } catch (err: unknown) {
        setError(handleApiError(err, t('modal.bulkBarcode.loadItemsFailed')));
      } finally {
        setLoading(false);
      }
    };
    fetchItems();
  }, [open]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAll = () => {
    if (selectedIds.size === itemsWithoutBarcode.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(itemsWithoutBarcode.map((it) => it.id)));
    }
  };

  const generateAndSave = async () => {
    if (selectedIds.size === 0) return;
    setGenerating(true);
    setError(null);
    try {
      for (const item of itemsWithoutBarcode.filter((it) => selectedIds.has(it.id))) {
        const newBarcode = `AUTO-${item.id.slice(0, 8)}`;
        // `barcode` ليس مُعلنًا في `FabricItemPayload` حاليًا لكنه مدعوم على الـ backend،
        // لذلك نمرّره عبر cast واحد محدود لتفادي تعطيل الـ TypeScript.
        await updateFabricItem(
          item.id,
          { barcode: newBarcode } as unknown as Parameters<typeof updateFabricItem>[1],
        );
      }
      onSuccess();
      onClose();
    } catch (err: unknown) {
      setError(handleApiError(err, t('modal.bulkBarcode.saveFailed')));
    } finally {
      setGenerating(false);
    }
  };

  if (!open) return null;

  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-xl shadow-xl w-full max-w-3xl" dir="rtl">
        <div className="p-5 border-b border-slate-200 flex justify-between items-center">
          <div>
            <h3 className="font-bold text-lg text-slate-900">{t('modal.bulkBarcode.title')}</h3>
            <p className="text-xs text-slate-500 mt-1">
              {t('modal.bulkBarcode.subtitle', { count: itemsWithoutBarcode.length })}
            </p>
          </div>
          <button onClick={onClose} className="p-2 hover:bg-slate-100 rounded-lg">
            <X className="w-5 h-5 text-slate-400" />
          </button>
        </div>

        <div className="p-5 max-h-[60vh] overflow-y-auto">
          {error && (
            <p className="mb-3 text-sm text-rose-600 bg-rose-50 p-2 rounded-lg">{error}</p>
          )}

          {loading ? (
            <div className="py-8 text-center text-slate-500">
              <Loader2 className="w-5 h-5 animate-spin mx-auto" />
            </div>
          ) : itemsWithoutBarcode.length === 0 ? (
            <p className="py-8 text-center text-slate-500">{t('modal.bulkBarcode.allHaveBarcode')}</p>
          ) : (
            <>
              <div className="mb-3 flex items-center gap-2">
                <button
                  onClick={selectAll}
                  className="text-xs px-3 py-1.5 bg-slate-100 hover:bg-slate-200 rounded-lg"
                >
                  {selectedIds.size === itemsWithoutBarcode.length ? t('modal.bulkBarcode.deselectAll') : t('modal.bulkBarcode.selectAll')}
                </button>
                <span className="text-xs text-slate-500">
                  {t('modal.bulkBarcode.selectionCount', { selected: selectedIds.size, total: itemsWithoutBarcode.length })}
                </span>
              </div>
              <table className="w-full text-sm border border-slate-200 rounded-lg overflow-hidden">
                <thead className="bg-slate-50">
                  <tr>
                    <th className="px-4 py-2 w-12 text-center">✓</th>
                    <th className="px-4 py-2 text-right">{t('modal.bulkBarcode.colInternalCode')}</th>
                    <th className="px-4 py-2 text-right">{t('modal.bulkBarcode.colMaterialName')}</th>
                    <th className="px-4 py-2 text-right">{t('modal.bulkBarcode.colType')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {itemsWithoutBarcode.map((item) => (
                    <tr
                      key={item.id}
                      className={`hover:bg-slate-50 cursor-pointer ${
                        selectedIds.has(item.id) ? 'bg-indigo-50/50' : ''
                      }`}
                      onClick={() => toggleSelect(item.id)}
                    >
                      <td className="px-4 py-2 text-center">
                        <input
                          type="checkbox"
                          checked={selectedIds.has(item.id)}
                          onChange={() => toggleSelect(item.id)}
                          onClick={(e) => e.stopPropagation()}
                        />
                      </td>
                      <td className="px-4 py-2 font-mono text-xs text-slate-600">
                        {item.internal_code}
                      </td>
                      <td className="px-4 py-2 font-bold text-slate-900">{item.name}</td>
                      <td className="px-4 py-2 text-slate-600">{item.fabric_type}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>

        <div className="p-5 border-t border-slate-200 flex justify-between">
          <button
            onClick={onClose}
            className="px-4 py-2 border border-slate-300 text-slate-700 rounded-lg hover:bg-slate-50"
          >
            {t('modal.bulkBarcode.cancel')}
          </button>
          <button
            onClick={generateAndSave}
            disabled={generating || selectedIds.size === 0}
            className="px-5 py-2 bg-emerald-600 text-white rounded-lg hover:bg-emerald-700 disabled:opacity-50 flex items-center gap-2"
          >
            {generating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Barcode className="w-4 h-4" />}
            {t('modal.bulkBarcode.generateAndSave', { count: selectedIds.size })}
          </button>
        </div>
      </div>
    </div>
  );
}
