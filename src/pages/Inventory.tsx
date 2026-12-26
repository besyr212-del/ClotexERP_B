import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { StageBadge } from '../components/common/StageBadge';
import { useLiveRefresh } from '../lib/liveSync';
import { fmtDateTime } from '../lib/dateFormat';
import {
  Plus, QrCode, Search, RefreshCw, Filter, ChevronDown,
  Eye, Pencil, MoveRight, ToggleLeft, Printer,
  Package, Ruler, Weight, FileSpreadsheet, Trash2,
  ArrowUp, ArrowDown, Barcode, X, Loader2, FileText, Layers, Check, History, RotateCcw, PowerOff,
  AlertTriangle, HelpCircle,
} from 'lucide-react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import {
  getFabricRollMovements,
  listFabricRolls,
  listRollLots,
  type InventoryMovementDto,
  type RollLotOption,
  updateFabricRoll,
  updateFabricRollStatus,
  type FabricRollDto,
  type FabricRollListFilters,
  type RollStatus,
  type BulkRollStatusAction,
} from '../lib/api/fabricRollsApi';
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
import { restoreAccidentalInteractionLocks, useToast } from '../components/NonBlockingToast';
import {
  displayImportedColorCode,
  displayImportedColorName,
  displayInventoryMaterialCode,
} from '../lib/importDisplay';
import { rollColorSwatch } from '../lib/colorDisplay';
import { getRollLengthMeters, isRollInDraftSalesInvoice, summarizeRollAvailability } from '../lib/inventory/rollAvailability';
import { RollsReportModal } from '../components/inventory/RollsReportModal';
import { listPatterns, SEASON_LABELS, type FabricPattern } from '../lib/api/seasonApi';
import { RepairVoidedPurchaseRollsButton } from '../components/purchases/RepairVoidedPurchaseRollsButton';
import { SoldMaterialsReportModal } from '../components/inventory/SoldMaterialsReportModal';
import { RollTaxonomySearchResults } from '../components/inventory/RollTaxonomySearchResults';
import { RollBulkStatusAuditModal, RollBulkStatusModal } from '../components/inventory/RollBulkStatusModal';
import { NumberExplainModal, rollMovementTypeLabelAr } from '../components/common/NumberExplainModal';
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
const INVENTORY_VIEW_KEY = 'clotex.inventory.view.v1';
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

interface MaterialCodeOption {
  code: string;
  materialName: string;
  rollCount: number;
  totalMeters: number;
}

interface MaterialCodePickerModalProps {
  open: boolean;
  search: string;
  options: MaterialCodeOption[];
  selectedCode: string;
  onClose: () => void;
  onSelect: (code: string, materialName: string) => void;
  selectedName?: string;
}

const MaterialCodePickerModal = ({
  open,
  search,
  options,
  selectedCode,
  selectedName = '',
  onClose,
  onSelect,
}: MaterialCodePickerModalProps) => {
  const { t } = useTranslation('inventory');
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end justify-center bg-slate-950/45 p-0 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="material-code-picker-title"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onTouchStart={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="w-full max-w-lg overflow-hidden rounded-t-3xl bg-white shadow-2xl ring-1 ring-slate-900/5 sm:rounded-2xl"
        dir="rtl"
        onMouseDown={(event) => event.stopPropagation()}
        onTouchStart={(event) => event.stopPropagation()}
      >
        <div className="flex items-start justify-between gap-3 border-b border-slate-100 px-4 py-4 sm:px-5">
          <div className="min-w-0">
            <div className="mb-1 flex items-center gap-2">
              <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-indigo-50 text-indigo-600">
                <Layers className="h-4 w-4" />
              </span>
              <h3 id="material-code-picker-title" className="truncate text-base font-black text-slate-900 sm:text-lg">
                {t('modal.materialPicker.title')}
              </h3>
            </div>
            <p className="text-xs leading-5 text-slate-500">
              {t('modal.materialPicker.subtitle', { count: options.length.toLocaleString(), search })}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-xl p-2 text-slate-400 transition hover:bg-slate-100 hover:text-slate-700"
            aria-label={t('modal.materialPicker.closeAria')}
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="max-h-[58vh] space-y-2 overflow-y-auto p-3 sm:p-4">
          {options.map((option) => {
            const isSelected = selectedCode === option.code && selectedName === option.materialName;
            return (
              <button
                key={`${option.materialName}\u0001${option.code}`}
                type="button"
                onClick={() => onSelect(option.code, option.materialName)}
                className={`flex w-full items-center justify-between gap-3 rounded-2xl border px-3 py-3 text-right transition active:scale-[0.99] sm:px-4 ${
                  isSelected
                    ? 'border-indigo-300 bg-indigo-50/80 ring-2 ring-indigo-100'
                    : 'border-slate-200 bg-white hover:border-indigo-200 hover:bg-slate-50'
                }`}
              >
                <span className="min-w-0">
                  <span className="block truncate text-sm font-black text-slate-900" dir="ltr">{option.materialName}</span>
                  <span className="mt-1 block truncate font-mono text-xs font-bold text-indigo-700" dir="ltr">{option.code || t('modal.materialPicker.noCode', { defaultValue: 'بدون كود تجاري' })}</span>
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  <span className="text-left text-[11px] leading-5 text-slate-500">
                    <span className="block font-bold text-slate-700">{t('modal.materialPicker.rollCountUnit', { count: option.rollCount.toLocaleString() })}</span>
                    <span className="block">{t('modal.materialPicker.metersUnit', { value: option.totalMeters.toFixed(2) })}</span>
                  </span>
                  <span className={`flex h-8 w-8 items-center justify-center rounded-full ${isSelected ? 'bg-indigo-600 text-white' : 'bg-slate-100 text-transparent'}`}>
                    <Check className="h-4 w-4" />
                  </span>
                </span>
              </button>
            );
          })}
        </div>

        <div className="border-t border-slate-100 bg-slate-50/70 px-4 py-3 text-center text-[11px] text-slate-500 sm:px-5">
          {t('modal.materialPicker.footerNote')}
        </div>
      </div>
    </div>
  );
};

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
  const STATUS_LABELS = useStatusLabels();
  const SCOPE_LABELS = useScopeLabels();
  const navigate = useNavigate();

  const [rolls, setRolls] = useState<FabricRollDto[]>([]);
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
  const [total, setTotal] = useState(0);
  const PAGE_SIZE = 2000;

  const [loading, setLoading] = useState(false);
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
   const [materialCodeOptions, setMaterialCodeOptions] = useState<MaterialCodeOption[]>([]);
   const [materialCodePickerOpen, setMaterialCodePickerOpen] = useState(false);
   const searchInputRef = useRef((searchParams.get('search') ?? savedView.search ?? '').trim());
   const rollsRequestIdRef = useRef(0);
   const suppressPickerOnceRef = useRef(false);
   const [inventoryScope, setInventoryScope] = useState<InventoryScope>(savedView.inventoryScope ?? 'available');
   const [filterWarehouseId, setFilterWarehouseId] = useState(savedView.filterWarehouseId ?? '');
  const [classFilter, setClassFilter] = useState<ClassFilter>(savedView.classFilter ?? EMPTY_CLASS_FILTER);
  const [stageView, setStageView] = useState<'' | 'RAW' | 'FINISHED'>('');
   const [sortBy, setSortBy] = useState<InventorySortableField>(savedView.sortBy ?? 'created_at');
   const [sortDir, setSortDir] = useState<'asc' | 'desc'>(savedView.sortDir ?? 'desc');
   const [materialSort, setMaterialSort] = useState<InventoryMaterialSort>(savedView.materialSort ?? { field: 'item_name', dir: 'asc' });
   const [warehouses, setWarehouses] = useState<ApiWarehouse[]>([]);
  const [showFilters, setShowFilters] = useState(false);
  const [statusModal, setStatusModal] = useState<FabricRollDto | null>(null);
   const [editModal, setEditModal] = useState<FabricRollDto | null>(null);
   const [deactivateModal, setDeactivateModal] = useState<FabricRollDto | null>(null);
   const [deactivateSaving, setDeactivateSaving] = useState(false);
   const [deactivateError, setDeactivateError] = useState('');
   const [bulkDeleteMode, setBulkDeleteMode] = useState(false);
   const [selectedRollIds, setSelectedRollIds] = useState<Set<string>>(new Set());
   const [bulkDeactivateOpen, setBulkDeactivateOpen] = useState(false);
   const [bulkDeactivateSaving, setBulkDeactivateSaving] = useState(false);
   const [bulkDeactivateError, setBulkDeactivateError] = useState('');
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
   const [rollsReportOpen, setRollsReportOpen] = useState(false);
   const [patternOptions, setPatternOptions] = useState<FabricPattern[]>([]);
   useEffect(() => {
     saveInventoryView({ search, filterColorId, selectedMaterialCode, selectedMaterialName, inventoryScope, filterWarehouseId, classFilter, sortBy, sortDir, materialSort, filterLot });
   }, [search, filterColorId, selectedMaterialCode, selectedMaterialName, inventoryScope, filterWarehouseId, classFilter, sortBy, sortDir, materialSort, filterLot]);
   useEffect(() => { void listPatterns(true).then(setPatternOptions).catch(() => setPatternOptions([])); }, []);

  // إحصائيات الصفحة الحالية فقط (مع توضيح نطاق العرض في التسميات)
  const stats = {
    count: total,
    // الأتواب المُدخلة بالوزن لا تدخل مجموع الأمتار (طولها مشتق وليس فعلياً)
    meters: rolls.filter((r) => r.entry_basis !== 'WEIGHT').reduce((s, r) => s + parseFloat(r.length_m || '0'), 0),
    kg: rolls.reduce((s, r) => s + parseFloat(r.actual_weight_kg ?? r.calculated_weight_kg ?? '0'), 0),
  };
  const availabilitySummary = useMemo(() => summarizeRollAvailability(rolls), [rolls]);
  const draftSaleRollCount = useMemo(
    () => rolls.filter((roll) => isRollInDraftSalesInvoice(roll)).length,
    [rolls],
  );
  const warehouseFilterLabel = useMemo(() => {
    if (!filterWarehouseId) return t('main.defaultWarehouseLabel');
    return warehouses.find((w) => w.id === filterWarehouseId)?.name?.trim() || t('main.dash');
  }, [filterWarehouseId, warehouses]);
   const { user: permUser } = usePermissions();
   const canSeeCost = canSeeInventoryCostUser(permUser);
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
         if (!cancelled) setExplainMovementsError((e as { message?: string }).message ?? 'تعذّر تحميل حركات التوب');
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
   const canBulkStatus = Boolean(
     permUser && (
       permUser.role === 'admin'
       || (permUser.permMode === 'CUSTOM'
         ? (permUser.permMatrix ?? []).includes('p:inventory.rolls.edit')
         : permUser.permissions.includes('inventory.manage') || (permUser.permMatrix ?? []).includes('p:inventory.rolls.edit'))
     ),
   );
   const [bulkAuditOpen, setBulkAuditOpen] = useState(false);
   const bulkAction: BulkRollStatusAction = inventoryScope === 'inactive' ? 'REACTIVATE' : 'DEACTIVATE';
   const deletableRolls = bulkAction === 'REACTIVATE'
     ? rolls.filter((roll) => roll.status === 'INACTIVE')
     : rolls.filter((roll) => roll.status !== 'INACTIVE');
   const selectedRolls = bulkAction === 'REACTIVATE'
     ? rolls.filter((roll) => selectedRollIds.has(roll.id) && roll.status === 'INACTIVE')
     : rolls.filter((roll) => selectedRollIds.has(roll.id) && roll.status !== 'INACTIVE');
   const allVisibleSelected = deletableRolls.length > 0 && deletableRolls.every((roll) => selectedRollIds.has(roll.id));
   const selectedTotals = useMemo(() => {
     let meters = 0;
     let kg = 0;
     for (const r of selectedRolls) {
       if (r.entry_basis === 'WEIGHT') {
         kg += parseFloat(r.length_m || r.actual_weight_kg || r.calculated_weight_kg || '0') || 0;
       } else {
         meters += parseFloat(r.length_m || '0') || 0;
         kg += parseFloat(r.actual_weight_kg ?? r.calculated_weight_kg ?? '0') || 0;
       }
     }
     return { meters, kg };
   }, [selectedRolls]);
   useEffect(() => {
     setSelectedRollIds(new Set());
   }, [inventoryScope]);

  const fetchWarehouses = useCallback(async () => {
    try {
      const whs = await listWarehouses({ status: 'active' });
      setWarehouses(whs);
    } catch {
      // non-critical
    }
   }, []);

   const fetchRolls = useCallback(async () => {
      const requestId = ++rollsRequestIdRef.current;
      const requestedSearch = debouncedSearch.trim();
      setLoading(true);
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
        if (requestId === rollsRequestIdRef.current) {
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
            if (requestId !== rollsRequestIdRef.current) return;
            const pn = restPages[nextIdx++];
            const res = await listFabricRolls(buildFilters(pn));
            pagesData[pn - 1] = res.data;
          }
        };
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, restPages.length) }, worker));
        const allRows: FabricRollDto[] = pagesData.flat();

        const materialSearch = requestedSearch.toLocaleLowerCase();
        const optionsByCode = new Map<string, { materialName: string; code: string; rollCount: number; totalMeters: number }>();
        if (materialSearch) {
          for (const roll of allRows) {
            const materialName = String(roll.item_name ?? '').trim();
            if (!materialName || !materialName.toLocaleLowerCase().includes(materialSearch)) continue;
            const code = displayInventoryMaterialCode(roll).trim();
            // سطر مستقل لكل (اسم خامة + كود دسان): لا دمج عدة خامات بسطر واحد
            const key = `${materialName.toLocaleLowerCase()}\u0001${code.toLocaleLowerCase()}`;
            const current = optionsByCode.get(key) ?? { materialName, code, rollCount: 0, totalMeters: 0 };
            current.rollCount += 1;
            current.totalMeters += Number.parseFloat(roll.length_m || '0') || 0;
            optionsByCode.set(key, current);
          }
        }
        const nextMaterialCodeOptions = [...optionsByCode.values()]
          .sort((a, b) => a.materialName.localeCompare(b.materialName, undefined, { sensitivity: 'base' })
            || a.code.localeCompare(b.code, undefined, { numeric: true, sensitivity: 'base' }));
        setMaterialCodeOptions(nextMaterialCodeOptions);
        const suppressPicker = suppressPickerOnceRef.current;
        suppressPickerOnceRef.current = false;
        if (nextMaterialCodeOptions.length === 0) {
          setMaterialCodePickerOpen(false);
        } else if (!suppressPicker && requestedSearch && !selectedMaterialCode && !selectedMaterialName) {
          setMaterialCodePickerOpen(true);
        }

        const sortedRows = sortInventoryRolls(allRows, sortBy, sortDir, materialSort);

       const uniqueRows = uniqueById(sortedRows);
       const visibleRows =
         inventoryScope === 'available'
           ? uniqueRows.filter(
               (r) =>
                 (r.status === 'AVAILABLE' || r.status === 'RESERVED') &&
                 getRollLengthMeters(r) > 1e-6,
             )
           : uniqueRows;
        const codeScopedRows = (selectedMaterialCode || selectedMaterialName)
          ? visibleRows.filter(
              (roll) => displayInventoryMaterialCode(roll).trim().toLocaleLowerCase() === selectedMaterialCode.toLocaleLowerCase()
                && (!selectedMaterialName || String(roll.item_name ?? '').trim().toLocaleLowerCase() === selectedMaterialName.toLocaleLowerCase()),
            )
          : visibleRows;
        if (requestId !== rollsRequestIdRef.current || requestedSearch !== searchInputRef.current) return;
        setRolls(codeScopedRows);
        setTotal(Math.min(expectedTotal || codeScopedRows.length, codeScopedRows.length));
      } catch (e: unknown) {
        if (requestId !== rollsRequestIdRef.current) return;
        setError((e as { message?: string }).message ?? t('main.loadFailed'));
      } finally {
        if (requestId === rollsRequestIdRef.current) setLoading(false);
      }
   }, [debouncedSearch, inventoryScope, filterWarehouseId, filterColorId, filterLot, classFilter, stageView, canSeeCost, filterMissingCost, sortBy, sortDir, materialSort, selectedMaterialCode, selectedMaterialName]);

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
  }, [fetchRolls]);
  useLiveRefresh(['inventory', 'reservations', 'sales'], handleLiveInventoryRefresh);

  useEffect(() => {
    setSelectedRollIds((prev) => {
      if (prev.size === 0) return prev;
      const visibleIds = new Set(rolls.map((roll) => roll.id));
      const next = new Set([...prev].filter((id) => visibleIds.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [rolls]);

  // كشف الجرد: يطبع كامل النتائج المفلترة (rolls تحوي كل الصفحات) بالفلاتر الظاهرة على الشاشة
  const rollsReportFilters = useMemo(() => {
    const patternName = !classFilter.patternId
      ? ''
      : classFilter.patternId === 'none'
        ? 'غير مصنف'
        : patternOptions.find((p) => p.id === classFilter.patternId)?.name ?? '';
    const colorName = filterColorId
      ? String(rolls.find((r) => r.color_id === filterColorId)?.color_name_ar || rolls.find((r) => r.color_id === filterColorId)?.color_name_tr || '').trim()
      : '';
    return {
      warehouses: filterWarehouseId ? warehouseFilterLabel : 'كل المستودعات',
      season: classFilter.season ? SEASON_LABELS[classFilter.season] : 'الكل',
      patterns: patternName || 'الكل',
      lot: filterLot || undefined,
      scope: SCOPE_LABELS[inventoryScope],
      search: debouncedSearch || undefined,
      color: colorName || undefined,
      materialCode: selectedMaterialCode || undefined,
    };
  }, [classFilter, patternOptions, filterWarehouseId, warehouseFilterLabel, filterLot, SCOPE_LABELS, inventoryScope, debouncedSearch, filterColorId, selectedMaterialCode, rolls]);

  const handlePrintVisibleRollsA4 = () => {
    if (loading || rolls.length === 0) return;
    setRollsReportOpen(true);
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
      await fetchRolls();
    } catch (e: unknown) {
      setDeactivateError((e as { message?: string }).message ?? t('main.deactivateFailed'));
    } finally {
      setDeactivateSaving(false);
      window.setTimeout(restoreAccidentalInteractionLocks, 0);
    }
  };

  const startBulkDeleteMode = () => {
    setBulkDeleteMode(true);
    setSelectedRollIds(new Set());
    setBulkDeactivateError('');
  };

  const cancelBulkDeleteMode = () => {
    if (bulkDeactivateSaving) return;
    setBulkDeleteMode(false);
    setSelectedRollIds(new Set());
    setBulkDeactivateOpen(false);
    setBulkDeactivateError('');
    window.setTimeout(restoreAccidentalInteractionLocks, 0);
  };

  const toggleRollSelection = (rollId: string) => {
    setSelectedRollIds((prev) => {
      const next = new Set(prev);
      if (next.has(rollId)) next.delete(rollId);
      else next.add(rollId);
      return next;
    });
  };

  const toggleAllVisibleRolls = () => {
    setSelectedRollIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        deletableRolls.forEach((roll) => next.delete(roll.id));
      } else {
        deletableRolls.forEach((roll) => next.add(roll.id));
      }
      return next;
    });
  };

  const confirmBulkDeactivateRolls = async () => {
    if (selectedRolls.length === 0) return;
    setBulkDeactivateSaving(true);
    setBulkDeactivateError('');
    const failures: string[] = [];
    try {
      for (const roll of selectedRolls) {
        try {
          await updateFabricRollStatus(roll.id, 'INACTIVE', t('main.bulkDeactivateNote'));
        } catch (e: unknown) {
          failures.push(roll.barcode || roll.roll_no || roll.id);
        }
      }
      if (failures.length > 0) {
        setBulkDeactivateError(t('main.bulkDeactivateFailed', { count: failures.length.toLocaleString('en-US'), firstBarcode: failures[0] }));
      } else {
        setBulkDeactivateOpen(false);
        setBulkDeleteMode(false);
        setSelectedRollIds(new Set());
      }
      await fetchRolls();
    } finally {
      setBulkDeactivateSaving(false);
      window.setTimeout(restoreAccidentalInteractionLocks, 0);
    }
  };

return (
    <div className="w-full space-y-4" dir="rtl">
      {importFollowUp && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
          <div className="text-sm text-emerald-950">
            <p className="font-black">{t('main.importBanner.title')}</p>
            <p className="mt-1 font-medium">
              {t('main.importBanner.stats', { rolls: importFollowUp.createdRolls.toLocaleString('en-US'), items: importFollowUp.createdItems.toLocaleString('en-US'), colors: importFollowUp.createdColors.toLocaleString('en-US') })}
            </p>
            <p className="mt-1 text-emerald-800">
              {t('main.importBanner.explanation')}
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
              className="bg-emerald-600 text-white px-4 py-2 rounded-lg hover:bg-emerald-700 transition font-medium"
            >
              {t('main.importBanner.continueSteps')}
            </button>
            <button
              type="button"
              onClick={() => setImportFollowUp(null)}
              className="bg-white border border-emerald-200 text-emerald-800 px-4 py-2 rounded-lg hover:bg-emerald-100 transition font-medium"
            >
              {t('main.importBanner.hide')}
            </button>
          </div>
        </div>
      )}

      {/* Header */}
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h2 className="text-2xl font-bold text-slate-900">{t('main.pageTitle')}</h2>
          <p className="text-slate-500 mt-1">
            {t('main.defaultViewPrefix')}<span className="font-bold text-slate-700">{t('main.defaultViewBold')}</span>{t('main.defaultViewSuffix')}
            {filterWarehouseId ? (
              <>
                {' '}
                {t('main.warehouseSuffix', { name: warehouseFilterLabel })}
              </>
            ) : null}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {/*
            أزرار مخفية حسب طلب المالك — الكود محفوظ للاستخدام لاحقاً:
            إصلاح مخزون فواتير ملغاة | توليد باركود جماعي | استيراد من ملف Excel
          */}
          {false && <RepairVoidedPurchaseRollsButton onRepaired={() => void fetchRolls()} />}
          <button
            type="button"
            onClick={() => setSoldMaterialsReportOpen(true)}
            className="bg-indigo-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-700 transition font-bold text-sm shadow-sm"
          >
            <FileText className="w-4 h-4" />
            {t('main.soldReportButton')}
          </button>
          {false && (
            <Link
              to="/inventory/labels"
              className="bg-white border border-slate-200 text-slate-700 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-slate-50 transition font-medium text-sm"
            >
              <QrCode className="w-4 h-4" />
              {t('main.printLabelsButton')}
            </Link>
          )}
          {canBulkStatus && (
            <>
              <button
                type="button"
                onClick={bulkDeleteMode ? cancelBulkDeleteMode : startBulkDeleteMode}
                data-testid="btn-toggle-bulk-mode"
                className={`px-3.5 py-2 rounded-lg flex items-center gap-2 transition font-bold text-sm shadow-sm ${
                  bulkDeleteMode
                    ? 'bg-white border border-slate-300 text-slate-700 hover:bg-slate-50'
                    : bulkAction === 'REACTIVATE'
                      ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                      : 'bg-rose-600 text-white hover:bg-rose-700'
                }`}
              >
                {bulkDeleteMode ? (
                  <X className="w-4 h-4" />
                ) : bulkAction === 'REACTIVATE' ? (
                  <RotateCcw className="w-4 h-4" />
                ) : (
                  <PowerOff className="w-4 h-4" />
                )}
                {bulkDeleteMode
                  ? 'إغلاق التحديد'
                  : bulkAction === 'REACTIVATE'
                    ? 'إعادة تفعيل جماعية'
                    : 'تعطيل الأتواب المحددة'}
              </button>
              <button
                type="button"
                onClick={() => setBulkAuditOpen(true)}
                data-testid="btn-open-bulk-audit"
                className="bg-white border border-slate-200 text-slate-700 px-3 py-2 rounded-lg flex items-center gap-1.5 hover:bg-slate-50 transition font-bold text-sm"
                title="سجل التعطيل وإعادة التفعيل الجماعية"
              >
                <History className="w-4 h-4" />
                سجل التعطيل
              </button>
            </>
          )}
          {/*
            "إضافة ثوب جديد" مُخفي حسب طلب المالك (مكرر مع تدفق الاستيراد).
            المسار /inventory/rolls/new + صفحة CreateRoll مُحتفظ بهما كما هما.
          */}
          {false && (
            <Link
              to="/inventory/rolls/new"
              className="bg-indigo-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-700 transition font-bold text-sm"
            >
              <Plus className="w-4 h-4" />
              {t('main.addNewRollButton')}
                </Link>
              )}
              {false && (
                <button
                  type="button"
                  onClick={() => setShowBulkBarcodeModal(true)}
                  className="bg-emerald-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-emerald-700 transition font-bold text-sm shadow-sm"
                >
                  <Barcode className="w-4 h-4" />
                  {t('main.bulkBarcodeButton')}
                </button>
              )}
              <button
                type="button"
                onClick={() => setExcelImportOpen(true)}
                className="bg-emerald-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-emerald-700 transition font-bold text-sm shadow-sm"
              >
                <FileSpreadsheet className="w-4 h-4" />
                {t('main.importExcelButton')}
              </button>
        </div>
      </div>

      <SoldMaterialsReportModal open={soldMaterialsReportOpen} onClose={() => setSoldMaterialsReportOpen(false)} />
      {rollsReportOpen && <RollsReportModal rolls={rolls} filters={rollsReportFilters} onClose={() => setRollsReportOpen(false)} />}

      {/* Stats */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <StatCard
          icon={<Package className="w-5 h-5" />}
          label={t('main.statRollCount', { scope: SCOPE_LABELS[inventoryScope] })}
          value={total.toLocaleString()}
          onExplain={() => setExplainTarget({ kind: 'rolls' })}
          explainTestId="explain-stat-rolls"
        />
        <StatCard
          icon={<Ruler className="w-5 h-5" />}
          label={t('main.statTotalMeters', { scope: SCOPE_LABELS[inventoryScope] })}
          value={stats.meters.toFixed(2)}
          onExplain={() => setExplainTarget({ kind: 'meters' })}
          explainTestId="explain-stat-meters"
        />
        <StatCard
          icon={<Weight className="w-5 h-5" />}
          label={t('main.statTotalKg', { scope: SCOPE_LABELS[inventoryScope] })}
          value={stats.kg.toFixed(2)}
          onExplain={() => setExplainTarget({ kind: 'kg' })}
          explainTestId="explain-stat-kg"
        />
      </div>

      {availabilitySummary.rolls.physical > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-violet-200 bg-violet-50/70 px-4 py-2 text-sm" data-testid="availability-strip" dir="rtl">
          <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
            <span className="font-bold text-violet-900">التوفر ({SCOPE_LABELS[inventoryScope]}):</span>
            <span className="tabular-nums">الفعلي <b>{availabilitySummary.rolls.physical.toLocaleString()}</b> توب · {availabilitySummary.meters.physical.toFixed(2)} م{availabilitySummary.kg.physical > 0 ? ` · ${availabilitySummary.kg.physical.toFixed(2)} كجم` : ''}</span>
            <span className="text-violet-800 tabular-nums">المحجوز <b>{availabilitySummary.rolls.reserved.toLocaleString()}</b> · {availabilitySummary.meters.reserved.toFixed(2)} م{availabilitySummary.kg.reserved > 0 ? ` · ${availabilitySummary.kg.reserved.toFixed(2)} كجم` : ''}</span>
            <span className="text-emerald-800 tabular-nums">المتاح <b>{availabilitySummary.rolls.available.toLocaleString()}</b> · {availabilitySummary.meters.available.toFixed(2)} م{availabilitySummary.kg.available > 0 ? ` · ${availabilitySummary.kg.available.toFixed(2)} كجم` : ''}</span>
          </div>
          <button
            type="button"
            data-testid="explain-availability-btn"
            onClick={() => setExplainTarget({ kind: 'availability' })}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-violet-300 bg-white px-2.5 py-1 text-xs font-bold text-[#54349A] transition hover:bg-[#F4F1FA]"
          >
            <HelpCircle className="h-3.5 w-3.5" />
            تفسير الرقم
          </button>
        </div>
      )}

      {draftSaleRollCount > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/80 px-4 py-2.5 text-sm text-amber-950">
          <FileText className="h-4 w-4 shrink-0 text-amber-700" />
          <span>
            <strong>{draftSaleRollCount.toLocaleString()}</strong> {t('main.draftSaleNoticePrefix')}<strong>{t('main.reservedWord')}</strong>{t('main.draftSaleNoticeMiddle')}<strong>{t('main.draftWord')}</strong>{t('main.draftSaleNoticeSuffix')}
          </span>
        </div>
      )}

      {/* Search + filters - مضمن في الشريط العلوي */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm p-3">
        <div className="flex flex-wrap gap-2 items-end">
          <div className="flex-1 min-w-[200px]">
            <div className="relative">
              <Search className="absolute right-3 top-2.5 w-4 h-4 text-slate-400" />
              <input
                type="text"
                value={search}
                onChange={(e) => {
                  const value = e.target.value;
                  searchInputRef.current = value.trim();
                  rollsRequestIdRef.current += 1;
                  setLoading(false);
                  setSelectedMaterialCode(''); setSelectedMaterialName('');
                  setMaterialCodePickerOpen(false);
                  setFilterColorId('');
                  setSearch(value);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') setDebouncedSearch(search.trim());
                }}
                placeholder={t('main.searchPlaceholder')}
                className="w-full pr-9 pl-3 py-1.5 bg-slate-50 border border-slate-200 rounded-lg focus:outline-none focus:ring-1 focus:ring-indigo-500 text-sm"
              />
            </div>
            {(selectedMaterialCode || selectedMaterialName) && (
              <div className="mt-1.5 flex items-center justify-between gap-2 text-xs">
                <span className="truncate text-slate-500">
                  {t('main.selectedCodePrefix')}<strong className="font-mono text-indigo-700">{selectedMaterialName ? `${selectedMaterialName} · ` : ''}{selectedMaterialCode || t('modal.materialPicker.noCode', { defaultValue: 'بدون كود تجاري' })}</strong>
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedMaterialCode(''); setSelectedMaterialName('');
                    setMaterialCodePickerOpen(true);
                  }}
                  className="shrink-0 font-bold text-indigo-600 hover:text-indigo-800"
                >
                  {t('main.changeCodeButton')}
                </button>
              </div>
            )}
            {filterColorId && (
              <div className="mt-1.5 flex items-center justify-between gap-2 text-xs">
                <span className="truncate text-emerald-700 font-bold">
                  {t('main.colorAuditActive')}
                </span>
                <button
                  type="button"
                  onClick={() => setFilterColorId('')}
                  className="shrink-0 font-bold text-emerald-600 hover:text-emerald-800"
                >
                  {t('main.changeCodeButton')}
                </button>
              </div>
            )}
          </div>
          <div className="flex flex-col gap-1 min-w-[200px]">
            <label className="text-xs font-bold text-slate-600 flex items-center gap-1">
              <Layers className="w-3.5 h-3.5" />
              {t('main.warehouseLabel')}
            </label>
            <select
              value={filterWarehouseId}
              onChange={(e) => setFilterWarehouseId(e.target.value)}
              className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg focus:ring-1 focus:ring-indigo-500 text-sm min-w-[200px]"
            >
              <option value="">{t('main.allWarehousesOption')}</option>
              {warehouses.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                  {w.code ? ` (${w.code})` : ''}
                </option>
              ))}
            </select>
          </div>
          <div className="flex flex-col gap-1 min-w-[160px]" data-testid="lot-filter">
            <label className="text-xs font-bold text-slate-600">اللوط</label>
            <select
              value={filterLot}
              onChange={(e) => setFilterLot(e.target.value)}
              disabled={lotOptions.length === 0}
              data-testid="lot-filter-select"
              className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg focus:ring-1 focus:ring-indigo-500 text-sm min-w-[160px] disabled:opacity-50"
              dir="ltr"
            >
              <option value="">{lotOptions.length ? 'كل اللوطات' : 'لا لوطات'}</option>
              {lotOptions.map((o) => (
                <option key={o.lot} value={o.lot}>{o.lot} ({o.rolls})</option>
              ))}
            </select>
          </div>
          <ClassificationFilter value={classFilter} onChange={setClassFilter} compact />
          <div className="flex items-center gap-2">
            <span className="text-sm text-slate-600">المرحلة</span>
            <select aria-label="فلتر المرحلة" value={stageView} onChange={(e) => setStageView(e.target.value as '' | 'RAW' | 'FINISHED')} className="px-2.5 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-sm">
              <option value="">الكل</option>
              <option value="RAW">الخام</option>
              <option value="FINISHED">الجاهز</option>
            </select>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-sm text-slate-600">{t('main.sortLabel')}</span>
            <div className="flex items-center gap-1 bg-slate-50 border border-slate-200 rounded-lg p-1">
              <button
                onClick={() => { setSortBy('created_at'); setSortDir('desc'); }}
                className={`px-2.5 py-1 rounded text-xs font-bold transition ${
                  sortBy === 'created_at' && sortDir === 'desc'
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                {t('main.sortNewest')}
              </button>
              <button
                onClick={() => { setSortBy('created_at'); setSortDir('asc'); }}
                className={`px-2.5 py-1 rounded text-xs font-bold transition ${
                  sortBy === 'created_at' && sortDir === 'asc'
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                {t('main.sortOldest')}
              </button>
              <div className="w-px h-4 bg-slate-300 mx-1" />
              <button
                onClick={() => { setSortBy('item_name'); setSortDir('asc'); setMaterialSort({ field: 'item_name', dir: 'asc' }); }}
                className={`px-2.5 py-1 rounded text-xs font-bold transition ${
                  sortBy === 'item_name' && sortDir === 'asc'
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                {t('main.sortNameAsc')}
              </button>
              <button
                onClick={() => { setSortBy('item_name'); setSortDir('desc'); setMaterialSort({ field: 'item_name', dir: 'desc' }); }}
                className={`px-2.5 py-1 rounded text-xs font-bold transition ${
                  sortBy === 'item_name' && sortDir === 'desc'
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                {t('main.sortNameDesc')}
              </button>
              <div className="w-px h-4 bg-slate-300 mx-1" />
              <button
                onClick={() => { setSortBy('internal_code'); setSortDir('asc'); setMaterialSort({ field: 'internal_code', dir: 'asc' }); }}
                className={`px-2.5 py-1 rounded text-xs font-bold transition ${
                  sortBy === 'internal_code' && sortDir === 'asc'
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                {t('main.sortCodeAsc')}
              </button>
              <button
                onClick={() => { setSortBy('barcode'); setSortDir('asc'); }}
                className={`px-2.5 py-1 rounded text-xs font-bold transition ${
                  sortBy === 'barcode' && sortDir === 'asc'
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                {t('main.sortBarcodeAsc')}
              </button>
            </div>
          </div>
          {canSeeCost && (
            <button
              type="button"
              data-testid="missing-cost-filter-btn"
              onClick={() => setFilterMissingCost((prev) => !prev)}
              aria-pressed={filterMissingCost}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm font-bold transition ${
                filterMissingCost
                  ? 'border-amber-400 bg-amber-100 text-amber-950 shadow-xs'
                  : 'border-amber-200 bg-amber-50/70 text-amber-900 hover:bg-amber-100/80'
              }`}
            >
              <AlertTriangle className="h-3.5 w-3.5 text-amber-700" />
              <span>بلا تكلفة</span>
              {serverMissingCostCount !== null && (
                <span className={`rounded-full px-1.5 py-0.5 text-[11px] font-black tabular-nums ${
                  filterMissingCost ? 'bg-amber-200 text-amber-950' : 'bg-white text-amber-800 border border-amber-200'
                }`}>
                  {serverMissingCostCount.toLocaleString()}
                </span>
              )}
            </button>
          )}
          <button
            onClick={() => setShowFilters(f => !f)}
            className="flex items-center gap-1 px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-100 transition text-sm font-medium"
          >
            <Filter className="w-3 h-3" />
            {t('main.filtersButton')}
            <ChevronDown className={`w-3 h-3 transition-transform ${showFilters ? 'rotate-180' : ''}`} />
          </button>
          <button
            type="button"
            onClick={handlePrintVisibleRollsA4}
            disabled={loading || rolls.length === 0}
            title={
              rolls.length === 0
                ? t('main.printNoRowsTooltip')
                : t('main.printVisibleRowsTooltip')
            }
            className="flex items-center gap-1 px-3 py-1.5 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 transition text-sm font-bold disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Printer className="w-3.5 h-3.5" />
            {t('main.printA4Button')}
          </button>
          <button
            onClick={() => fetchRolls()}
            disabled={loading}
            className="flex items-center gap-1 px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-100 transition text-sm font-medium disabled:opacity-50"
          >
            <RefreshCw className={`w-3 h-3 ${loading ? 'animate-spin' : ''}`} />
            {t('main.refreshButton')}
          </button>
        </div>

        {showFilters && (
          <div className="flex flex-wrap gap-2 pt-2 border-t border-slate-100 mt-2">
            <label className="text-xs font-bold text-slate-600 whitespace-nowrap">{t('main.scopeLabel')}</label>
            <select
              value={inventoryScope}
              onChange={e => setInventoryScope(e.target.value as InventoryScope)}
              className="px-2 py-1 bg-slate-50 border border-slate-200 rounded-lg focus:ring-1 focus:ring-indigo-500 text-sm min-w-[180px]"
            >
              <option value="available">{SCOPE_LABELS.available}</option>
              <option value="sold">{SCOPE_LABELS.sold}</option>
              <option value="inactive">{SCOPE_LABELS.inactive}</option>
              <option value="all">{SCOPE_LABELS.all}</option>
            </select>
          </div>
        )}
</div>

      {/* Error */}
      {error && (
        <div className="bg-rose-50 border border-rose-200 text-rose-700 rounded-xl p-4 font-bold text-sm">
          {error}
        </div>
      )}

      {bulkDeleteMode && canBulkStatus && (
        <div
          className={`rounded-xl border p-3 flex flex-col gap-3 md:flex-row md:items-center md:justify-between ${
            bulkAction === 'REACTIVATE'
              ? 'bg-emerald-50 border-emerald-200'
              : 'bg-rose-50 border-rose-200'
          }`}
          data-testid="bulk-selection-toolbar"
        >
          <div className={`text-sm ${bulkAction === 'REACTIVATE' ? 'text-emerald-950' : 'text-rose-950'}`}>
            <p className="font-black">
              {bulkAction === 'REACTIVATE' ? 'وضع إعادة التفعيل الجماعية مفعّل' : 'وضع التعطيل الجماعي مفعّل'}
            </p>
            <p className={`mt-0.5 text-xs sm:text-sm ${bulkAction === 'REACTIVATE' ? 'text-emerald-800' : 'text-rose-800'}`}>
              المحدد: <b>{selectedRolls.length}</b> من <b>{deletableRolls.length}</b> توب
              {selectedTotals.meters > 0 ? ` · ${selectedTotals.meters.toFixed(2)} م` : ''}
              {selectedTotals.kg > 0 ? ` · ${selectedTotals.kg.toFixed(2)} كجم` : ''}
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={toggleAllVisibleRolls}
              disabled={deletableRolls.length === 0}
              data-testid="btn-select-all-results"
              className="px-3.5 py-2 bg-white border border-slate-300 text-slate-800 rounded-lg hover:bg-slate-50 transition text-xs sm:text-sm font-bold disabled:opacity-50"
            >
              {allVisibleSelected
                ? 'إلغاء تحديد جميع النتائج'
                : `تحديد جميع نتائج البحث (${deletableRolls.length})`}
            </button>
            <button
              type="button"
              onClick={() => setBulkDeactivateOpen(true)}
              disabled={selectedRolls.length === 0}
              data-testid="btn-open-bulk-status-modal"
              className={`px-3.5 py-2 text-white rounded-lg transition text-xs sm:text-sm font-bold disabled:opacity-50 ${
                bulkAction === 'REACTIVATE'
                  ? 'bg-emerald-600 hover:bg-emerald-700'
                  : 'bg-rose-600 hover:bg-rose-700'
              }`}
            >
              {bulkAction === 'REACTIVATE'
                ? `إعادة تفعيل الأتواب المحددة (${selectedRolls.length})`
                : `تعطيل الأتواب المحددة (${selectedRolls.length})`}
            </button>
            <button
              type="button"
              onClick={cancelBulkDeleteMode}
              className="px-3.5 py-2 bg-white border border-slate-200 text-slate-700 rounded-lg hover:bg-slate-50 transition text-xs sm:text-sm font-bold"
            >
              إلغاء
            </button>
          </div>
        </div>
      )}

      {/* N-0232: نتائج البحث الموحّد في شجرة التصنيفات والمخزون وسجل الحركات (لا تظهر في العرض الافتراضي بلا بحث، ولا تؤثر على الإجماليات أو الطباعة أو التصدير) */}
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

      {/* Table */}
      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200">
                {bulkDeleteMode && (
                  <th className="text-center py-3 px-3 font-bold text-slate-600 whitespace-nowrap w-12">
                    <input
                      type="checkbox"
                      checked={allVisibleSelected}
                      onChange={toggleAllVisibleRolls}
                      disabled={deletableRolls.length === 0}
                      className="w-4 h-4 rounded border-slate-300 text-rose-600 focus:ring-rose-500"
                      aria-label={t('main.selectAllAria')}
                    />
                  </th>
                )}
                <th className="text-right py-3 px-4 font-bold text-slate-600 whitespace-nowrap min-w-[220px]">
                  <button
                    onClick={() => handleSort('item_name')}
                    className="flex items-center gap-1 hover:text-indigo-600 transition-colors cursor-pointer"
                  >
                    {t('main.colMaterialName')}
                    {sortBy === 'item_name' && (
                      sortDir === 'asc' ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />
                    )}
                  </button>
                </th>
                <th className="text-right py-3 px-4 font-bold text-slate-600 whitespace-nowrap">
                  <button
                    onClick={() => handleSort('internal_code')}
                    className="flex items-center gap-1 hover:text-indigo-600 transition-colors cursor-pointer"
                  >
                    {t('main.colMaterialCode')}
                    {sortBy === 'internal_code' && (
                      sortDir === 'asc' ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />
                    )}
                  </button>
                </th>
                <th className="text-right py-3 px-4 font-bold text-slate-600">{t('main.colColorCode')}</th>
                <th className="text-right py-3 px-4 font-bold text-slate-600">
                  <button
                    onClick={() => handleSort('color_name_ar')}
                    className="flex items-center gap-1 hover:text-indigo-600 transition-colors cursor-pointer"
                  >
                    {t('main.colColor')}
                    {sortBy === 'color_name_ar' && (
                      sortDir === 'asc' ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />
                    )}
                  </button>
                </th>
                <th className="text-right py-3 px-4 font-bold text-slate-600 whitespace-nowrap">{t('main.colLength')}</th>
                <th className="text-right py-3 px-4 font-bold text-slate-600 whitespace-nowrap">{t('main.colWeightKg')}</th>
                <th className="text-right py-3 px-4 font-bold text-slate-600 whitespace-nowrap">{t('main.colRollSeq', { defaultValue: 'رقم التوب' })}</th>
                <th className="text-right py-3 px-4 font-bold text-slate-600 whitespace-nowrap">
                  <button
                    onClick={() => handleSort('barcode')}
                    className="flex items-center gap-1 hover:text-indigo-600 transition-colors cursor-pointer"
                  >
                    {t('main.colBarcode')}
                    {sortBy === 'barcode' && (
                      sortDir === 'asc' ? <ArrowUp className="w-3 h-3" /> : <ArrowDown className="w-3 h-3" />
                    )}
                  </button>
                </th>
                <th className="text-right py-3 px-4 font-bold text-slate-600 whitespace-nowrap">{t('main.colLot', { defaultValue: 'اللوط' })}</th>
                <th className="text-right py-3 px-4 font-bold text-slate-600">{t('main.colWarehouse')}</th>
                <th className="text-right py-3 px-4 font-bold text-slate-600">{t('main.colActions')}</th>
              </tr>
            </thead>
            <tbody>
              {loading && (
                <tr>
                  <td colSpan={bulkDeleteMode ? 11 : 10} className="py-12 text-center text-slate-400">
                    <RefreshCw className="w-6 h-6 animate-spin mx-auto mb-2" />
                    {t('main.loading')}
                  </td>
                </tr>
              )}
               {!loading && rolls.length === 0 && debouncedSearch && (
                 <tr>
                   <td colSpan={bulkDeleteMode ? 11 : 10} className="py-8 text-center text-xs text-slate-500">
                     لا توجد أتواب ظاهرة في الجدول وفق الفلاتر الحالية — راجع بطاقات حالة شجرة التصنيفات أعلاه.
                   </td>
                 </tr>
               )}
               {!loading && rolls.length === 0 && !debouncedSearch && (
                 <tr>
                   <td colSpan={bulkDeleteMode ? 11 : 10} className="py-16 text-center">
                     <Package className="w-10 h-10 text-slate-300 mx-auto mb-3" />
                     <p className="text-slate-400 font-bold">{t('main.emptyTitle')}</p>
                     <p className="text-slate-400 text-xs mt-1">
                       {search || filterWarehouseId || inventoryScope !== 'available'
                         ? t('main.emptyHintFiltered')
                         : t('main.emptyHintDefault')}
                     </p>
                      {!search && !filterWarehouseId && inventoryScope === 'available' && (
                        <button
                          type="button"
                          onClick={() => setExcelImportOpen(true)}
                          className="mt-4 inline-flex items-center gap-2 bg-emerald-600 text-white px-4 py-2 rounded-lg hover:bg-emerald-700 transition text-sm font-bold"
                        >
                          <FileSpreadsheet className="w-4 h-4" />
                          {t('main.importExcelButton')}
                        </button>
                      )}
                  </td>
                </tr>
              )}
              {!loading && rolls.length > 0 && rolls.slice(0, renderLimit).map((roll, rollIdx) => {
                const weight = roll.actual_weight_kg ?? roll.calculated_weight_kg ?? '0';
                const isSelected = selectedRollIds.has(roll.id);
                const canSelect = bulkAction === 'REACTIVATE' ? roll.status === 'INACTIVE' : roll.status !== 'INACTIVE';
                const inDraftSale = isRollInDraftSalesInvoice(roll);
                const colorName = displayImportedColorName(roll.color_name_ar || roll.color_name_tr);
                const colorSwatch = rollColorSwatch(roll);
                const colorCodeDisplay = displayImportedColorCode(roll.color_code);
                const itemCodeDisplay = displayInventoryMaterialCode(roll);
                return (
                  <tr
                    key={roll.id}
                    className={`border-b transition ${
                      isSelected
                        ? bulkAction === 'REACTIVATE'
                          ? 'border-slate-100 bg-emerald-50/70'
                          : 'border-slate-100 bg-rose-50/60'
                        : inDraftSale
                          ? 'border-amber-200/80 bg-amber-50/90 ring-1 ring-inset ring-amber-200/70 hover:bg-amber-50'
                          : roll.status === 'SOLD' || parseFloat(roll.length_m || '0') <= 0
                            ? 'border-slate-100 bg-slate-50/80 hover:bg-slate-50/60'
                            : 'border-slate-100 hover:bg-slate-50/60'
                    }`}
                  >
                    {bulkDeleteMode && (
                      <td className="py-2.5 px-3 text-center">
                        <input
                          type="checkbox"
                          checked={isSelected}
                          disabled={!canSelect}
                          onChange={() => toggleRollSelection(roll.id)}
                          className="w-4 h-4 rounded border-slate-300 text-rose-600 focus:ring-rose-500 disabled:opacity-40"
                          aria-label={t('main.selectRollAria', { barcode: roll.barcode })}
                        />
                      </td>
                    )}
                    <td className="py-2.5 px-4 text-slate-900 font-medium">{roll.item_name ?? '—'}</td>
                    <td className="py-2.5 px-4 font-mono text-xs text-slate-600 whitespace-nowrap">
                      {itemCodeDisplay || '—'}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-xs text-slate-600">
                      {colorCodeDisplay}
                    </td>
                    <td className="py-2.5 px-4 text-slate-700">
                      <div className="flex items-center gap-2">
                        {colorSwatch && (
                          <span
                            className="inline-block w-3 h-3 rounded-full border border-slate-200 shrink-0"
                            style={{ backgroundColor: colorSwatch }}
                          />
                        )}
                        <span>{colorName}</span>
                      </div>
                    </td>
                    <td className="py-2.5 px-4 text-slate-700 whitespace-nowrap">
                      {roll.entry_basis === 'WEIGHT' ? '—' : <>{parseFloat(roll.length_m || '0').toFixed(2)}{t('main.metersUnitSuffix')}</>}
                    </td>
                    <td className="py-2.5 px-4 text-slate-700 whitespace-nowrap">
                      {parseFloat(weight).toFixed(2)}{t('main.kgUnitSuffix')}
                      {roll.entry_basis === 'WEIGHT' && roll.original_weight_kg && Math.abs(parseFloat(roll.original_weight_kg) - parseFloat(weight)) > 0.0005 && <div className="text-[10px] text-slate-400">الأصلي {parseFloat(roll.original_weight_kg).toFixed(2)}{t('main.kgUnitSuffix')}</div>}
                    </td>
                    <td className="py-2.5 px-4 text-center font-mono text-xs text-slate-500">{rollIdx + 1}</td>
                    <td className="py-2.5 px-4 whitespace-nowrap">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs text-slate-800">{roll.barcode}</span><StageBadge stage={roll.item_fabric_stage} />
                        {inDraftSale && (
                          roll.draft_sales_invoice_id ? (
                            <Link
                              to={`/invoices/sales/${roll.draft_sales_invoice_id}/edit`}
                              className="inline-flex items-center gap-1 rounded border border-amber-300 bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-900 hover:bg-amber-200"
                              title={
                                roll.draft_sales_invoice_no
                                  ? t('main.draftSaleTooltipWithInvoice', { invoiceNo: roll.draft_sales_invoice_no })
                                  : t('main.draftSaleTooltipOpen')
                              }
                            >
                              <FileText className="h-3 w-3" />
                              {t('main.draftBadge')}
                            </Link>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded border border-amber-300 bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-900">
                              <FileText className="h-3 w-3" />
                              {t('main.draftBadge')}
                            </span>
                          )
                        )}
                        <span
                          className={`text-[10px] px-1.5 py-0.5 rounded font-bold ${
                            inDraftSale
                              ? 'bg-amber-200/80 text-amber-900'
                              : roll.status === 'AVAILABLE' ? 'bg-emerald-50 text-emerald-700' :
                            roll.status === 'RESERVED' ? 'bg-amber-50 text-amber-700' :
                            roll.status === 'SOLD' ? 'bg-indigo-50 text-indigo-700' :
                            roll.status === 'DAMAGED' ? 'bg-rose-50 text-rose-700' :
                            roll.status === 'TRANSFERRED' ? 'bg-sky-50 text-sky-700' :
                            'bg-slate-100 text-slate-600'
                          }`}
                        >
                          {inDraftSale ? t('main.draftSaleStatusBadge') : STATUS_LABELS[roll.status]}
                        </span>
                        {roll.reservation_no && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded font-bold bg-violet-100 text-violet-800" title={`حجز ${roll.reservation_no}${roll.reservation_customer_name ? ' — ' + roll.reservation_customer_name : ''}${roll.reservation_order_no ? ' — أوردر ' + roll.reservation_order_no : ''}`}>
                            {roll.reservation_no}{roll.reservation_customer_name ? ` · ${roll.reservation_customer_name}` : ''}
                          </span>
                        )}
                        {canSeeCost && isRollMissingCost(roll) && (
                          <span
                            data-testid="missing-cost-badge"
                            className="inline-flex items-center gap-1 rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[10px] font-bold text-amber-900"
                            title="لم تُسجّل تكلفة وحدة موجبة لهذا التوب (unit_cost فارغة أو صفر)"
                          >
                            <AlertTriangle className="h-3 w-3 text-amber-700" />
                            بلا تكلفة
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-2.5 px-4 font-mono text-xs text-slate-600 whitespace-nowrap">{roll.lot_no || '—'}</td>
                    <td className="py-2.5 px-4 text-slate-700">{roll.warehouse_name ?? '—'}</td>
                    <td className="py-2.5 px-4">
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          title={t('main.viewDetailsTooltip')}
                          onClick={() => navigate(`/inventory/rolls/${roll.id}`)}
                          className="p-1.5 rounded-lg text-slate-500 hover:text-indigo-600 hover:bg-indigo-50 transition"
                        >
                          <Eye className="w-4 h-4" />
                        </button>
                        <button
                          type="button"
                          data-testid={`explain-roll-${roll.barcode}`}
                          title="تفسير الرقم والحركات"
                          aria-label={`تفسير أرقام التوب ${roll.barcode}`}
                          onClick={() => setExplainTarget({ kind: 'roll', roll })}
                          className="p-1.5 rounded-lg text-slate-500 hover:text-[#54349A] hover:bg-[#F4F1FA] transition"
                        >
                          <HelpCircle className="w-4 h-4" />
                        </button>
                        {permUser?.role !== 'viewer' && (
                          <>
                            <button
                              type="button"
                              title={t('main.editTooltip')}
                              onClick={() => setEditModal(roll)}
                              className="p-1.5 rounded-lg text-slate-500 hover:text-indigo-600 hover:bg-indigo-50 transition"
                            >
                              <Pencil className="w-4 h-4" />
                            </button>
                            <button
                              type="button"
                              title={t('main.moveTooltip')}
                              onClick={() => navigate(`/inventory/rolls/${roll.id}/move`)}
                              className="p-1.5 rounded-lg text-slate-500 hover:text-indigo-600 hover:bg-indigo-50 transition"
                            >
                              <MoveRight className="w-4 h-4" />
                            </button>
                            <button
                              type="button"
                              title={t('main.statusChangeTooltip')}
                              onClick={() => setStatusModal(roll)}
                              className="p-1.5 rounded-lg text-slate-500 hover:text-amber-600 hover:bg-amber-50 transition"
                            >
                              <ToggleLeft className="w-4 h-4" />
                            </button>
                          </>
                        )}
                        <button
                          type="button"
                          title={t('main.printLabelTooltip')}
                          onClick={() => navigate(`/inventory/labels?rollId=${roll.id}`)}
                          className="p-1.5 rounded-lg text-slate-500 hover:text-indigo-600 hover:bg-indigo-50 transition"
                        >
                          <Printer className="w-4 h-4" />
                        </button>
                        {permUser?.role !== 'viewer' && roll.status !== 'INACTIVE' && (
                          <button
                            type="button"
                            title={t('main.deactivateTooltip')}
                            onClick={() => handleDeactivateRoll(roll)}
                            className="p-1.5 rounded-lg text-slate-500 hover:text-rose-600 hover:bg-rose-50 transition"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {!loading && rolls.length > renderLimit && (
                <tr>
                  <td colSpan={bulkDeleteMode ? 11 : 10} className="py-3 text-center">
                    <button
                      ref={setLoadMoreEl}
                      type="button"
                      onClick={() => setRenderLimit((n) => n + RENDER_CHUNK)}
                      className="text-xs font-bold text-indigo-600 hover:text-indigo-800"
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

      {editModal && (
        <EditRollModal
          roll={editModal}
          onClose={() => {
            setEditModal(null);
            window.setTimeout(restoreAccidentalInteractionLocks, 0);
          }}
          onSaved={() => {
            setEditModal(null);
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

      <RollBulkStatusModal
        open={bulkDeactivateOpen}
        action={bulkAction}
        rollIds={selectedRolls.map((r) => r.id)}
        onClose={() => {
          setBulkDeactivateOpen(false);
          window.setTimeout(restoreAccidentalInteractionLocks, 0);
        }}
        onExcludeBlocked={(eligibleIds) => {
          setSelectedRollIds(new Set(eligibleIds));
        }}
        onCompleted={async (res) => {
          setBulkDeactivateOpen(false);
          setBulkDeleteMode(false);
          setSelectedRollIds(new Set());
          showToast({
            type: 'success',
            message: res.action === 'DEACTIVATE'
              ? `تم تعطيل ${res.updatedCount} توب بنجاح (المرجع: ${res.referenceNo})`
              : `تمت إعادة تفعيل ${res.updatedCount} توب بنجاح (المرجع: ${res.referenceNo})`,
          });
          suppressPickerOnceRef.current = true;
          await fetchRolls();
          setTaxonomyRefreshTick((n) => n + 1);
          window.setTimeout(restoreAccidentalInteractionLocks, 0);
        }}
      />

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

      <MaterialCodePickerModal
        open={materialCodePickerOpen && materialCodeOptions.length > 0}
        search={search.trim()}
        options={materialCodeOptions}
        selectedCode={selectedMaterialCode}
        selectedName={selectedMaterialName}
        onClose={() => setMaterialCodePickerOpen(false)}
        onSelect={(code, materialName) => {
          setSelectedMaterialCode(code);
          setSelectedMaterialName(materialName);
          setMaterialCodePickerOpen(false);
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
              title="تفسير عدد الأتواب"
              valueLabel={t('main.statRollCount', { scope: SCOPE_LABELS[inventoryScope] })}
              formattedValue={total.toLocaleString('en-US')}
              unitLabel="توب"
              scopeLabel={scopeLabel}
              sourceLabel="ناتج مباشرةً من استعلام الأتواب المفلتر في جدول fabric_rolls وفق المستودع والمرحلة ونطاق العرض الحالي."
              formula="العدد = عدد الأتواب المطابقة للفلاتر النشطة (بعد استبعاد المكرّر حسب معرّف التوب)"
              breakdown={[
                { label: 'أتواب فعلية (متاح + محجوز بطول موجب)', value: `${availabilitySummary.rolls.physical.toLocaleString('en-US')} توب` },
                { label: 'أتواب محجوزة', value: `${availabilitySummary.rolls.reserved.toLocaleString('en-US')} توب`, emphasis: 'accent' },
                { label: 'أتواب متاحة للبيع', value: `${availabilitySummary.rolls.available.toLocaleString('en-US')} توب`, emphasis: 'positive' },
                ...(draftSaleRollCount > 0 ? [{ label: 'ضمن مسودات بيع غير مؤكدة', value: `${draftSaleRollCount.toLocaleString('en-US')} توب`, emphasis: 'warning' as const }] : []),
                ...(serverMissingCostCount !== null ? [{ label: 'أتواب بلا تكلفة (unit_cost فارغة أو ≤ 0)', value: `${serverMissingCostCount.toLocaleString('en-US')} توب`, sensitive: true, emphasis: 'warning' as const }] : []),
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
              title="تفسير إجمالي الأمتار"
              valueLabel={t('main.statTotalMeters', { scope: SCOPE_LABELS[inventoryScope] })}
              formattedValue={stats.meters.toFixed(2)}
              unitLabel="م"
              scopeLabel={scopeLabel}
              sourceLabel="مجموع طول الأتواب المترية الظاهرة حالياً. تُستبعد الأتواب المُدخلة بالوزن (entry_basis = WEIGHT) لأن طولها مشتق وليس قياساً فعلياً."
              formula="إجمالي الأمتار = Σ length_m للأتواب حيث entry_basis ≠ WEIGHT"
              breakdown={[
                { label: 'الأمتار الفعلية (متاح + محجوز)', value: `${availabilitySummary.meters.physical.toFixed(2)} م` },
                { label: 'الأمتار المحجوزة', value: `${availabilitySummary.meters.reserved.toFixed(2)} م`, emphasis: 'accent' },
                { label: 'الأمتار المتاحة للبيع', value: `${availabilitySummary.meters.available.toFixed(2)} م`, emphasis: 'positive' },
                ...(weightRollCount > 0 ? [{ label: 'أتواب وزنية مستبعدة من الأمتار', value: `${weightRollCount.toLocaleString('en-US')} توب`, note: 'تُتابع بالكيلوغرام فقط' }] : []),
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
              title="تفسير إجمالي الكيلوغرامات"
              valueLabel={t('main.statTotalKg', { scope: SCOPE_LABELS[inventoryScope] })}
              formattedValue={stats.kg.toFixed(2)}
              unitLabel="كغ"
              scopeLabel={scopeLabel}
              sourceLabel="يعتمد كل توب على الوزن الفعلي الموزون (actual_weight_kg) عند توفره، وإلا الوزن المحسوب (calculated_weight_kg)."
              formula="إجمالي كغ = Σ COALESCE(actual_weight_kg, calculated_weight_kg, 0)"
              breakdown={[
                { label: 'الوزن الفعلي (أتواب وزنية)', value: `${availabilitySummary.kg.physical.toFixed(2)} كغ` },
                { label: 'أتواب لها وزن فعلي مسجّل', value: `${actualCount.toLocaleString('en-US')} توب`, emphasis: 'positive' },
                { label: 'أتواب تعتمد على الوزن المحسوب', value: `${calcOnlyCount.toLocaleString('en-US')} توب` },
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
              title="تفسير ملخص التوفر والرصيد"
              valueLabel={`المتاح للبيع (${SCOPE_LABELS[inventoryScope]})`}
              formattedValue={`${availabilitySummary.rolls.available.toLocaleString('en-US')} توب · ${availabilitySummary.meters.available.toFixed(2)} م`}
              unitLabel={availabilitySummary.kg.available > 0 ? `· ${availabilitySummary.kg.available.toFixed(2)} كغ` : undefined}
              scopeLabel={scopeLabel}
              sourceLabel="محسوب عبر summarizeRollAvailability المطابق لخدمة inventoryAvailabilityService بالخادم، مع استبعاد الحالات غير الصالحة للبيع وأتواب الطول الصفري."
              formula="المتاح = الفعلي (AVAILABLE + RESERVED) − المحجوز (RESERVED)"
              breakdown={[
                {
                  label: 'الرصيد الفعلي',
                  value: `${availabilitySummary.rolls.physical.toLocaleString('en-US')} توب · ${availabilitySummary.meters.physical.toFixed(2)} م${availabilitySummary.kg.physical > 0 ? ` · ${availabilitySummary.kg.physical.toFixed(2)} كغ` : ''}`,
                  note: 'الأتواب بحالة AVAILABLE أو RESERVED وبكمية موجبة',
                },
                {
                  label: 'المحجوز',
                  value: `${availabilitySummary.rolls.reserved.toLocaleString('en-US')} توب · ${availabilitySummary.meters.reserved.toFixed(2)} م${availabilitySummary.kg.reserved > 0 ? ` · ${availabilitySummary.kg.reserved.toFixed(2)} كغ` : ''}`,
                  emphasis: 'accent',
                  note: 'مخصّص لطلبات/حجوزات نشطة',
                },
                {
                  label: 'المتاح للبيع',
                  value: `${availabilitySummary.rolls.available.toLocaleString('en-US')} توب · ${availabilitySummary.meters.available.toFixed(2)} م${availabilitySummary.kg.available > 0 ? ` · ${availabilitySummary.kg.available.toFixed(2)} كغ` : ''}`,
                  emphasis: 'positive',
                  note: 'الأتواب بحالة AVAILABLE فقط',
                },
                ...(draftSaleRollCount > 0 ? [{ label: 'أتواب مرتبطة بمسودات بيع', value: `${draftSaleRollCount.toLocaleString('en-US')} توب`, emphasis: 'warning' as const, note: 'لا تُخصم نهائياً قبل اعتماد الفاتورة' }] : []),
                ...(serverMissingCostCount !== null ? [{ label: 'أتواب بلا تكلفة ضمن النطاق', value: `${serverMissingCostCount.toLocaleString('en-US')} توب`, sensitive: true, emphasis: 'warning' as const }] : []),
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
          ? 'الأساس: بالوزن (كغ) — الطول المشتق لا يدخل في إجمالي الأمتار'
          : widthNum && gsmNum
            ? `الوزن النظري = (${lenNum.toFixed(2)} م × ${widthNum} سم × ${gsmNum} GSM) ÷ 100,000`
            : 'الأساس: بالمتر (م) — الرصيد محفوظ في length_m ويتحدث مع كل حركة قص أو بيع';
        return (
          <NumberExplainModal
            open
            onClose={() => setExplainTarget(null)}
            title={`تفسير التوب ${r.barcode}`}
            subtitle={`${r.item_name ?? 'خامة'}${r.color_name_ar ? ` · ${r.color_name_ar}` : ''}`}
            valueLabel={isWeight ? 'الوزن الحالي' : 'الطول الحالي'}
            formattedValue={isWeight ? wtNum.toFixed(2) : lenNum.toFixed(2)}
            unitLabel={isWeight ? 'كغ' : 'م'}
            scopeLabel={r.warehouse_name ?? STATUS_LABELS[r.status]}
            sourceLabel={`سجل التوب المباشر في fabric_rolls (${STATUS_LABELS[r.status]})${r.reservation_no ? ` · محجوز برقم \u2066${r.reservation_no}\u2069` : ''}${r.lot_no ? ` · لوط \u2066${r.lot_no}\u2069` : ''}.`}
            formula={formulaText}
            breakdown={[
              { label: 'الحالة الحالية', value: STATUS_LABELS[r.status], emphasis: r.status === 'AVAILABLE' ? 'positive' : r.status === 'RESERVED' ? 'accent' : 'default' },
              { label: 'الطول / الوزن', value: isWeight ? `— / ${wtNum.toFixed(2)} كغ` : `${lenNum.toFixed(2)} م / ${wtNum.toFixed(2)} كغ` },
              ...(isWeight && r.original_weight_kg ? [{ label: 'الوزن الأصلي عند الإدخال', value: `${(parseFloat(r.original_weight_kg) || 0).toFixed(2)} كغ` }] : []),
              ...(r.reservation_no ? [{ label: 'رقم الحجز', value: r.reservation_no, emphasis: 'accent' as const, note: r.reservation_customer_name ?? undefined }] : []),
              {
                label: 'تكلفة الوحدة',
                value: hasValidCost ? `${unitCostNum.toFixed(4)} ${costCurrency}`.trim() : 'بلا تكلفة مسجّلة',
                sensitive: true,
                emphasis: hasValidCost ? 'default' : 'warning',
                note: hasValidCost ? `لكل ${isWeight ? 'كغ' : 'متر'}` : 'تُراجع من التسعير أو فاتورة الشراء',
              },
              {
                label: 'القيمة التقديرية للتوب',
                value: estValue !== null ? `${estValue.toFixed(2)} ${costCurrency}`.trim() : 'غير مقيّم',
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
              if (!isWeight && Math.abs(ld) > 1e-6) deltaParts.push(`\u2066${ld > 0 ? '+' : ''}${ld.toFixed(2)}\u2069 م`);
              if (Math.abs(wd) > 1e-6) deltaParts.push(`\u2066${wd > 0 ? '+' : ''}${wd.toFixed(2)}\u2069 كغ`);
              if (deltaParts.length === 0 && mv.old_status !== mv.new_status && mv.new_status) {
                deltaParts.push(STATUS_LABELS[mv.new_status as keyof typeof STATUS_LABELS] ?? mv.new_status);
              }
              return {
                id: mv.id,
                date: mv.created_at,
                typeLabel: rollMovementTypeLabelAr(mv.movement_type),
                deltaLabel: deltaParts.join(' · ') || '—',
                refNo: mv.reference_no,
                note: mv.notes,
              };
            })}
            canSeeCost={canSeeCost}
            actionLink={{ to: `/inventory/rolls/${r.id}`, label: 'فتح صفحة التوب الكاملة' }}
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
