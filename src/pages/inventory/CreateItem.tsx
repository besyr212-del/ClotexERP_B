import { SmartPartySearch } from '../../components/SmartPartySearch';
import {
  CartelaSpecsNoticeBanner,
  useCartelaSpecsAutoFill,
} from '../../components/cartela/hub/CartelaSpecsNoticeBanner';
import { StageBadge } from '../../components/common/StageBadge';
import { useDefaultCurrency } from '../../hooks/useDefaultCurrency';
import { previewRollLabels } from '../../lib/api/labelsApi';
import { printRollLabels } from '../../lib/printing/printRollLabels';
import { EntryTotals } from '../../components/inventory/EntryTotals';
import { createItemCreationSlip } from '../../lib/api/intakeDispatchSlipsApi';
import { fetchMe, type AuthUser } from '../../lib/api/authApi';
import { canPriceUser } from '../../lib/priceAccess';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Save, FileText, ArrowRight, ArrowUp, ArrowDown, Plus, ScanLine, ImagePlus, Upload, X, Printer, ClipboardList, Lock, AlertTriangle, ChevronDown, ChevronUp } from 'lucide-react';
import { useStore } from '../../store/useStore';
import { Link, Navigate, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { canAccessRoute } from '../../lib/permissionNav';
import { getIntakeOperation, getIntakeOperationReview, finalizeIntakeOperation, type ApiIntakeOperation, type IntakeReviewOperation } from '../../lib/api/intakeOperationsApi';
import { listCustomers, type ApiCustomer } from '../../lib/api/customersApi';
import { createDraftSaleFromRolls } from '../../lib/api/salesInvoicesApi';
import { autoPrintLabel } from '../../lib/printing/autoPrintLabel';
import { PrintRollsBar } from '../../components/inventory/PrintRollsBar';
import { useElectronSettings } from '../../lib/electron/useElectronSettings';
import type { AdHocLabelInput } from '../../components/labels/LabelCard';
import { ApiRequestError, getApiBaseUrl, getStoredToken } from '../../lib/api/client';
import { createFabricItem, listFabricItems, updateFabricItem } from '../../lib/api/fabricItemsApi';
import { normalizeItemUnit } from '../../lib/saleUnit';
import { listPatterns, SEASON_LABELS, SEASON_ORDER, type FabricPattern, type FabricSeason } from '../../lib/api/seasonApi';
import {
  createItemEditFailureMessage,
  resolveFabricItemForCreateItemEdit,
} from '../../lib/inventory/createItemEditIdentity';
import {
  buildCanonicalSerialMap,
  buildCreateItemDraftOrderKey,
  insertRollAfterId,
  moveRollById,
  restoreCreateItemDraftSnapshot,
  serializeCreateItemDraftSnapshot,
  summarizeDraftRolls,
} from '../../lib/inventory/createItemRollOrder';
import {
  createFabricRoll,
  createFabricRollsBatch,
  getNextRollBarcode,
  listFabricRolls,
  type FabricRollCreatePayload,
  type FabricRollDto,
} from '../../lib/api/fabricRollsApi';
import { createFabricColor, listFabricColors, type ApiFabricColor } from '../../lib/api/fabricColorsApi';
import { listWarehouses, listLocations, type ApiWarehouse } from '../../lib/api/warehousesApi';
import { getCategoryTree, type ApiCategory } from '../../lib/api/fabricCategoriesApi';
import { resolveFabricClassification, resolveFabricClassificationBatch, withStageConfirm } from '../../lib/api/fabricClassificationApi';
import { buildRollQrPayload } from '../../lib/labels/buildRollQrPayload';
import { getManufacturing, manufacturingAction, type ManufacturingResponse } from '../../lib/api/externalManufacturingApi';
import { createLegacyReceiptApi, listSupplierServicesApi, type SupplierServiceLink } from '../../lib/api/externalMfgApi';
import { listSuppliers, type ApiSupplier } from '../../lib/api/suppliersApi';
import { getCategoryCode, getCategoryLabel } from '../../lib/fabricCategoryValues';
import {ManufacturingRawReceiptAdapter} from '../../components/manufacturing/ProductionQualityPanel';
import { OverReceiptConfirmModal } from '../../components/purchases/OverReceiptConfirmModal';
import type { OverReceiptConfirmation, OverReceiptDetails } from '../../lib/externalOverReceiptPolicy';

const INVENTORY_SHOW_ITEM_IMAGE_KEY = 'inventory_show_item_image_upload';
const INVENTORY_LOW_STOCK_THRESHOLD_KEY = 'inventory_low_stock_threshold';
const INVENTORY_AUTO_PRINT_KEY = 'inventory_create_item_auto_print';
const RETAIN_ENTRY_FIELDS_KEY = 'inventory_create_item_retain_fields';
const EMPTY_FIELD_MARKER = '0';

function emptyAsZero(value: string): string {
  return value.trim() || EMPTY_FIELD_MARKER;
}

function findCategoryById(tree: ApiCategory[], id: string): ApiCategory | null {
  for (const n of tree) {
    if (n.id === id) return n;
    if (n.children?.length) {
      const inner = findCategoryById(n.children, id);
      if (inner) return inner;
    }
  }
  return null;
}

function normalizeText(value: string): string {
  return value.trim().toLowerCase();
}

function getCategoryValue(category: ApiCategory | null, fallback = ''): string {
  return getCategoryLabel(category, fallback);
}

function isPlaceholderColorCode(value: string): boolean {
  const trimmed = value.trim().toLowerCase();
  return !trimmed || trimmed === '#000000' || trimmed === '#000' || trimmed === '000000';
}

function resolveColorFields(params: {
  selectedColor: ApiCategory | null;
  selectedColorCode: ApiCategory | null;
  manualColorName: string;
  manualColorCode: string;
}): { colorName: string; colorCode: string } {
  const colorName = getCategoryLabel(params.selectedColor, params.manualColorName.trim());
  let colorCode = '';
  if (params.selectedColorCode) {
    colorCode = getCategoryCode(params.selectedColorCode, '');
  } else if (params.selectedColor) {
    colorCode = getCategoryCode(params.selectedColor, '');
  } else if (!isPlaceholderColorCode(params.manualColorCode)) {
    colorCode = params.manualColorCode.trim();
  } else if (colorName) {
    colorCode = colorName;
  }
  return { colorName, colorCode };
}

function findMatchingFabricColor(
  colors: ApiFabricColor[],
  colorCode: string,
  colorName: string,
): ApiFabricColor | undefined {
  const code = colorCode.trim();
  const name = colorName.trim();
  if (!code && !name) return undefined;

  const exact = colors.find(
    (color) => sameText(color.color_code, code) && sameText(color.name_ar, name),
  );
  if (exact) return exact;

  if (name && code && !isPlaceholderColorCode(code)) return undefined;
  if (name) return colors.find((color) => sameText(color.name_ar, name));
  if (code && !isPlaceholderColorCode(code)) {
    return colors.find((color) => sameText(color.color_code, code));
  }
  return undefined;
}

async function ensureFabricColorId(colorName: string, colorCode: string): Promise<string | null> {
  if (!colorName && !colorCode) return null;
  const resolvedColorCode = colorCode || colorName;
  const resolvedColorName = colorName || colorCode;
  const searchTerm = resolvedColorName || resolvedColorCode;
  const listed = (await listFabricColors({ search: searchTerm, pageSize: 100 })).data;
  let apiColor = findMatchingFabricColor(listed, resolvedColorCode, resolvedColorName);
  if (!apiColor) {
    apiColor = await createFabricColor({
      name_ar: resolvedColorName,
      color_code: resolvedColorCode,
      notes: 'تم إنشاؤه تلقائياً من شاشة إنشاء مادة جديدة.',
    });
  }
  return apiColor.id;
}

function sameText(a: string | null | undefined, b: string): boolean {
  return normalizeText(a ?? '') === normalizeText(b);
}

function normalizeSevenDigitBarcode(value: string): string {
  return value.replace(/\D/g, '').slice(0, 7);
}

/** سطر توب محفوظ محلياً بالقائمة، لم يُرسَل للخادم بعد — قابل للتعديل/الحذف قبل "حفظ كل الأتواب". */
type DraftRoll = {
  localId: string;
  catL1Id: string;
  catL2Id: string;
  catL3Id: string;
  catL4Id: string;
  name: string;
  barcode: string;
  lotNumber: string;
  lengthType: 'meter' | 'yard';
  length: number;
  rollWidth: number;
  widthUnit: 'inch' | 'cm';
  weightMultiplier: number;
  weight: number;
  /** أُدخل بالوزن: الطول مشتق وليس فعلياً. */
  byWeight?: boolean;
  costPrice: number;
  sellingPrice: number;
  imageUrl: string;
  warehouseId: string;
  /** عملية إدخال خامة بإجراء "مخزون" فقط — هذا التوب محدَّد للبيع فوراً
   * (فاتورة بيع واحدة لعميل واحد عند الحفظ النهائي)، وليس لإرسالية المخزون. */
  forSale: boolean;
  /** استلام مصنعية خارجية فقط. */
  receipt?: { itemId: string; colorName: string; colorCode: string; defective: boolean; defectReason: 'DYE_HOUSE' | 'INTERNAL_KNITTING' | 'OTHER'; responsibleParty: string; notes: string };
};

let draftRollIdCounter = 0;
function nextDraftRollId(): string {
  draftRollIdCounter += 1;
  return `draft-${Date.now()}-${draftRollIdCounter}`;
}

export const CreateItem = () => {
  const [query] = useSearchParams();
  const { id } = useParams();
  const jobId = query.get('externalJobId');
  const batchId = query.get('productionBatchId');
  const intakeOpId = query.get('intakeOperationId');
  if (batchId) return <ManufacturingRawReceiptAdapter key={batchId} batchId={batchId} />;
  if (jobId) return <CreateItemForm key={jobId} receiptJobId={jobId} />;
  if (!intakeOpId && !id) return <Navigate to="/purchases/intake-operations/new" replace />;
  return <CreateItemForm />;
};

/** «استلام مصنعية من البرنامج القديم»: نفس شاشة استلام المصنعية الخارجية، بلا إرسالية سابقة ولا خصم (المورد والخدمات تُحدَّد بالخطوة الأولى). */
export const CreateItemLegacyReceipt = () => <CreateItemForm key="legacy-receipt" legacy />;

const CreateItemForm = ({ receiptJobId, legacy = false }: { receiptJobId?: string; legacy?: boolean }) => {
  const { defaultCurrency: branchCurrency } = useDefaultCurrency();
  const { t } = useTranslation('createItem');
  const { t: tj } = useTranslation('externalJobs');
  const isLegacy = legacy;
  const isReceipt = Boolean(receiptJobId) || isLegacy;
  const { addFabric, updateFabric, inventory, warehouses } = useStore();
  const navigate = useNavigate();
  const { id } = useParams();
  const [searchParams] = useSearchParams();
  const intakeOperationId = searchParams.get('intakeOperationId') || '';
  const editingItem = id ? inventory.find(item => item.id === id) : null;
  const isEditMode = Boolean(editingItem);

  const { settings } = useElectronSettings();
  const [apiWarehouses, setApiWarehouses] = useState<ApiWarehouse[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [lastSavedPrintInput, setLastSavedPrintInput] = useState<AdHocLabelInput | null>(null);
  const [intakeOperation, setIntakeOperation] = useState<ApiIntakeOperation | null>(null);
  const [intakeMeta, setIntakeMeta] = useState<IntakeReviewOperation | null>(null);
  const isDesktopInit = typeof window === 'undefined' ? true : window.innerWidth >= 768;
  const [pinnedHeaderExpanded, setPinnedHeaderExpanded] = useState<boolean>(isDesktopInit);
  const [extraOptionsOpen, setExtraOptionsOpen] = useState<boolean>(false);
  const [serverItemUnitLock, setServerItemUnitLock] = useState<{ basis: 'weight' | 'length'; label: string } | null>(null);
  /** هل تدعم هذه الشاشة «بيع جماعي»؟ كل شاشات الإدخال عدا المرتجع والإرسال للمصنعية */
  const saleCapable = intakeOperationId ? (!!intakeOperation && ['STOCK', 'PURCHASE'].includes(intakeOperation.action_type)) : true;
  const [finalizing, setFinalizing] = useState(false);
  const [saleCustomers, setSaleCustomers] = useState<ApiCustomer[]>([]);
  const [saleCustomerId, setSaleCustomerId] = useState('');

  const localActiveWarehouses = warehouses.filter(w => w.status === 'active');
  const activeWarehouses = apiWarehouses.length > 0
    ? apiWarehouses.filter(w => w.is_active).map(w => ({
        id: w.id,
        name: w.name,
        location: w.address || w.code,
      }))
    : localActiveWarehouses;

  const [categoryApiTree, setCategoryApiTree] = useState<ApiCategory[]>([]);
  const [treeLoading, setTreeLoading] = useState(true);
  const [treeLoadErr, setTreeLoadErr] = useState('');
  const [catL1Id, setCatL1Id] = useState('');
  const [catL2Id, setCatL2Id] = useState('');
  const [catL3Id, setCatL3Id] = useState('');
  const [catL4Id, setCatL4Id] = useState('');

  const level2Options = useMemo(() => {
    if (!catL1Id) return [];
    const n = findCategoryById(categoryApiTree, catL1Id);
    return n?.children?.filter((c) => c.is_active !== false) ?? [];
  }, [categoryApiTree, catL1Id]);

  const level3Options = useMemo(() => {
    if (!catL2Id) return [];
    const n = findCategoryById(categoryApiTree, catL2Id);
    return n?.children?.filter((c) => c.is_active !== false) ?? [];
  }, [categoryApiTree, catL2Id]);

  const level4Options = useMemo(() => {
    if (!catL3Id) return [];
    const n = findCategoryById(categoryApiTree, catL3Id);
    return n?.children?.filter((c) => c.is_active !== false) ?? [];
  }, [categoryApiTree, catL3Id]);

  const [name, setName] = useState('');
  const [warehouseId, setWarehouseId] = useState(isReceipt ? '' : activeWarehouses[0]?.id || '');
  // نوع القماش عند الإدخال: فارغ = تلقائي حسب نوع المستودع، أو اختيار يدوي (خام/جاهز)
  const [entryStage, setEntryStage] = useState<'' | 'RAW' | 'FINISHED'>('');
  // شجرة التصنيف المعروضة: النوع المختار يدوياً، وإلا نوع المستودع (فارغ = كل التصنيفات)
  const treeStage: '' | 'RAW' | 'FINISHED' = entryStage || (apiWarehouses.find((w) => w.id === warehouseId)?.fabric_stage ?? '');
  const [barcode, setBarcode] = useState('');
  const [lotNumber, setLotNumber] = useState('');
  const retainedLotRef = useRef('');

  const materialNameSuggestions = useMemo(() => {
    const q = normalizeText(name);
    const roots = categoryApiTree.filter((c) => c.is_active !== false);
    if (!q) return roots.slice(0, 8);
    return roots
      .filter((c) => normalizeText(c.name).includes(q) || normalizeText(c.code).includes(q))
      .slice(0, 8);
  }, [categoryApiTree, name]);

  // باركود تسلسلي حقيقي (يبدأ من 0000001) من الخادم — معاينة فقط، لا حجز؛
  // التوليد الفعلي النهائي يحصل بنفس المنطق عند الحفظ الحقيقي بالخادم. يبقى
  // قابلاً للكتابة/المسح اليدوي بعد ذلك كما كان دائماً.
  //
  // أتواب وضع الإنشاء تبقى بمسودة محلية فقط (بلا أي سجل فعلي بقاعدة البيانات)
  // حتى الضغط على "حفظ كل الأتواب" — فلو استعلمنا الخادم عن "التالي" بعد كل
  // توب مضاف للمسودة، يعيد نفس الرقم مراراً لأن لا شيء أُنشئ فعلياً بعد (هذا
  // كان سبب ظهور نفس الباركود لكل الأتواب المُدخلة). الحل: نستعلم الخادم مرة
  // واحدة فقط (أول توب)، وبعدها نزيد الرقم محلياً +1 بكل توليد تالٍ — يبقى
  // التحقق النهائي من التفرّد عند الحفظ الحقيقي بالخادم كضمان أخير بأي حال.
  // رقم أول باركود حرّ من الخادم (آخر باركود محفوظ + 1). التوليد المحلي = أول رقم حرّ ≥ هذا الرقم غير مستعمل بأي توب
  // بالمسودة الحالية، فلا تُترك فجوات عند حذف توب أو تعديل باركود يدوياً، ويُعاد استعمال الرقم المحذوف.
  const serverNextBarcodeRef = useRef<number | null>(null);
  const draftRollsRef = useRef<DraftRoll[]>([]);
  /** باركودات ولّدها النظام (لا أدخلها المستخدم يدوياً): وحدها تُعاد ترقيمها تلقائياً عند التعارض. */
  const autoBarcodesRef = useRef<Set<string>>(new Set());
  const generateBarcode = async () => {
    try {
      // كل توب يأخذ رقمه من الخادم فيُحجز في قاعدة البيانات فوراً وبشكل دائم (لا عدّ محلي ولا انتهاء صلاحية).
      const generated = await getNextRollBarcode(draftIdRef.current);
      autoBarcodesRef.current.add(generated);
      setBarcode(generated);
    } catch {
      // احتياطي صامت — الخانة تبقى كما هي؛ التوليد التسلسلي الحقيقي بالخادم يعمل عند الحفظ لو تُركت فارغة.
    }
  };

  // تُستدعى حالياً فقط بعد حفظ كل توب (resetEntryFieldsForNextRoll) — ما يترك
  // التوب الأول بلا باركود مولَّد (فارغ حتى يكتب/يمسح المستخدم شيئاً يدوياً).
  // توليد أولي عند فتح الشاشة بوضع الإنشاء يغطي التوب الأول أيضاً، بلا أي
  // تأثير على إمكانية الكتابة/المسح اليدوي لاحقاً.
  useEffect(() => {
    if (!isEditMode) void generateBarcode();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Legacy edit-mode fields (local catalog) */
  const [fabricCode, setFabricCode] = useState('');
  const [colorName, setColorName] = useState('');
  const [colorCode, setColorCode] = useState('#000000');
  
  const [lengthType, setLengthType] = useState<'meter' | 'yard'>('meter');
  const [length, setLength] = useState<number | ''>('');
  const [weight, setWeight] = useState<number | ''>('');
  const [weightMultiplier, setWeightMultiplier] = useState<number | ''>(150);
  /** طريقة إدخال الكمية: بالطول (الافتراضي) أو بالوزن بالكيلو (الطول يُحسب من الوزن والعرض والوزن النوعي gsm). */
  const [qtyBasis, setQtyBasis] = useState<'length' | 'weight'>('length');
  
  const [widthUnit, setWidthUnit] = useState<'inch' | 'cm'>('cm');
  const [rollWidth, setRollWidth] = useState<number | ''>(150);
  const userTouchedWidthRef = useRef(false);
  const userTouchedGsmRef = useRef(false);

  const selectedDesignCodeForSpecs = useMemo(() => {
    const nm = name.trim();
    if (!nm || !catL2Id) return '';
    return getCategoryCode(findCategoryById(categoryApiTree, catL2Id), nm);
  }, [name, catL2Id, categoryApiTree]);

  const {
    matchResult: cartelaSpecsMatch,
    activeReference: cartelaActiveRef,
    pickCandidate: pickCartelaSpecsCandidate,
  } = useCartelaSpecsAutoFill({
    enabled: !isEditMode && !isReceipt,
    artCode: name.trim(),
    designNo: selectedDesignCodeForSpecs,
    onUniqueAutoFill: (match) => {
      if (!userTouchedWidthRef.current && match.widthCm && match.widthCm > 0) {
        setRollWidth(
          widthUnit === 'inch' ? Number((match.widthCm / 2.54).toFixed(2)) : match.widthCm,
        );
      }
      if (!userTouchedGsmRef.current && match.gsm && match.gsm > 0) {
        setWeightMultiplier(match.gsm);
      }
    },
  });
  
  // أسعار التكلفة والبيع: للمحاسب/المدير أو من مُنح «عرض التكلفة»؛ غيرهم يُنشئون المادة بلا أسعار ويسعّرها المحاسب لاحقاً (التسعير الجماعي).
  const [priceUser, setPriceUser] = useState<AuthUser | null>(null);
  useEffect(() => { void fetchMe().then(setPriceUser).catch(() => setPriceUser(null)); }, []);
  const showPrices = canPriceUser(priceUser, 'inventory.items') || (priceUser?.permMode === 'CUSTOM' && (priceUser.permMatrix ?? []).some((c) => c === 'p:inventory.items.costView' || c === 'p:inventory.rolls.costView'));
  const [costPrice, setCostPrice] = useState<number | ''>('');
  const [sellingPrice, setSellingPrice] = useState<number | ''>('');
  
  const [successMessage, setSuccessMessage] = useState('');
  const successTimerRef = useRef<number | undefined>(undefined);
  /** يمحو رسالة النجاح الحالية فقط: مؤقّت إضافة توب سابق كان يمحو رسالة حفظ الاستلام التي تليه. */
  const clearSuccessLater = (ms: number) => {
    window.clearTimeout(successTimerRef.current);
    successTimerRef.current = window.setTimeout(() => setSuccessMessage(''), ms);
  };
  const [savedReceipt, setSavedReceipt] = useState<{ jobId: string; slip: { id: string; slip_no: string } | null } | null>(null);
  /** كل الأتواب التي حُفظت في هذه الجلسة — لزر طباعة ستيكراتها دفعة واحدة بعد الانتهاء. */
  const [sessionRollIds, setSessionRollIds] = useState<string[]>([]);
  // خيار طباعة الستيكرات تلقائياً بعد حفظ الاستلام (يُحفظ باختيار المستخدم)
  const [autoStickers, setAutoStickers] = useState<boolean>(() => { try { return localStorage.getItem('clotex.autoStickers') === '1'; } catch { return false; } });
  const toggleAutoStickers = (v: boolean) => { setAutoStickers(v); try { localStorage.setItem('clotex.autoStickers', v ? '1' : '0'); } catch { /* ignore */ } };
  const autoPrintRollStickers = async (ids: string[]) => {
    if (!autoStickers || !ids.length) return;
    try {
      const pv = await previewRollLabels(ids);
      if (pv.data.length) await printRollLabels(pv.data, { log: { source: 'INTAKE_AUTO' }, template: pv.template });
    } catch { /* الشريط اليدوي يبقى متاحاً */ }
  };
  const [printWarning, setPrintWarning] = useState('');
  const draftScopeId = !isEditMode
    ? intakeOperationId
      ? `in_${intakeOperationId}`
      : receiptJobId
        ? `ej_${receiptJobId}`
        : isLegacy
          ? 'legacy'
          : null
    : null;
  const draftOrderScopeKey = buildCreateItemDraftOrderKey(priceUser?.companyId, priceUser?.id, draftScopeId);
  const [draftRolls, setDraftRolls] = useState<DraftRoll[]>([]);
  draftRollsRef.current = draftRolls;
  // موسم أي تعريف خامة/كود جديد يُنشأ بهذا الإدخال (داخلي). الأكواد المعرَّفة مسبقاً تحتفظ بموسمها ولا يُسأل عنها.
  const [newItemSeason, setNewItemSeason] = useState<FabricSeason>('UNCLASSIFIED');
  const [newItemPatternId, setNewItemPatternId] = useState<string | null>(null);
  const [fabricPatterns, setFabricPatterns] = useState<FabricPattern[]>([]);
  useEffect(() => { void listPatterns().then(setFabricPatterns).catch(() => setFabricPatterns([])); }, []);
  // كود معرَّف مسبقاً (خامة + كود): يُستخدم تصنيفه الحالي تلقائياً دون سؤال في كل إدخال أو توب
  const [existingClass, setExistingClass] = useState<{ season: FabricSeason; patternName: string | null } | null>(null);
  useEffect(() => {
    const nm = name.trim();
    if (!nm) { setExistingClass(null); return; }
    const code = getCategoryCode(findCategoryById(categoryApiTree, catL2Id), nm);
    let alive = true;
    const timer = window.setTimeout(() => {
      void listFabricItems({ search: code || nm, pageSize: 50 }).then((res) => {
        if (!alive) return;
        const hit = res.data.find((it) => sameText(it.name, nm) && sameText(it.internal_code, code));
        setExistingClass(hit ? { season: (hit.season ?? 'UNCLASSIFIED') as FabricSeason, patternName: hit.pattern_name ?? null } : null);
      }).catch(() => { if (alive) setExistingClass(null); });
    }, 400);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [name, catL2Id, categoryApiTree]);
  const [editingDraftId, setEditingDraftId] = useState<string | null>(null);
  const [insertAfterLocalId, setInsertAfterLocalId] = useState<string | null>(null);
  const [retainEntryFields, setRetainEntryFields] = useState(
    () => localStorage.getItem(RETAIN_ENTRY_FIELDS_KEY) !== 'false',
  );
  const setRetainFieldsPersist = (v: boolean) => {
    setRetainEntryFields(v);
    localStorage.setItem(RETAIN_ENTRY_FIELDS_KEY, String(v));
  };
  const [autoPrint, setAutoPrintState] = useState<boolean>(
    () => localStorage.getItem(INVENTORY_AUTO_PRINT_KEY) === 'true',
  );
  // Wrapper that persists the toggle so the user's preference survives reloads
  // and is restored next time they open the form.
  const setAutoPrint = (value: boolean) => {
    setAutoPrintState(value);
    localStorage.setItem(INVENTORY_AUTO_PRINT_KEY, String(value));
  };
  const [showImageUpload, setShowImageUpload] = useState(() => localStorage.getItem(INVENTORY_SHOW_ITEM_IMAGE_KEY) === 'true');
  const [imageUrl, setImageUrl] = useState('');
  const lengthInputRef = React.useRef<HTMLInputElement>(null);

  /* ─── وضع استلام دفعة من مصنعية خارجية: نفس هذه الشاشة، والمرجع هو الكمية الإجمالية للمهمة ─── */
  const [receipt, setReceipt] = useState<ManufacturingResponse | null>(null);
  const [receiptStep, setReceiptStep] = useState<1 | 2>(1);
  const [locations, setLocations] = useState<{ id: string; name: string }[]>([]);
  const [locationId, setLocationId] = useState('');
  const [dyePaper, setDyePaper] = useState('');
  const [movementDate, setMovementDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [receiptNotes, setReceiptNotes] = useState('');
  const [completedServices, setCompletedServices] = useState<string[]>([]);
  // الاستلام من البرنامج القديم: مورد + خدمات منفذة + بيانات الفوترة السابقة (تُحدَّد بالخطوة الأولى)
  const [legacySuppliers, setLegacySuppliers] = useState<ApiSupplier[]>([]);
  const [legacySupplierId, setLegacySupplierId] = useState('');
  const [legacyServices, setLegacyServices] = useState<SupplierServiceLink[]>([]);
  const [legacyServiceIds, setLegacyServiceIds] = useState<string[]>([]);
  const [legacyDispatchNo, setLegacyDispatchNo] = useState('');
  const [legacyBilling, setLegacyBilling] = useState('UNKNOWN');
  const [legacyBillingNote, setLegacyBillingNote] = useState('');
  /** خدمات غير مصنّفة يكتبها المستلم يدوياً (تُقيَّد بدليل الخدمات وتُربط بالمصبغة). */
  const [legacyTypedServices, setLegacyTypedServices] = useState<string[]>([]);
  const [legacyTypedInput, setLegacyTypedInput] = useState('');
  const [legacyDoneSupplier, setLegacyDoneSupplier] = useState<string | null>(null);
  const [rItemId, setRItemId] = useState('');
  const [rColorName, setRColorName] = useState('');
  const [rColorCode, setRColorCode] = useState('');
  const [rDefective, setRDefective] = useState(false);
  const [rDefectReason, setRDefectReason] = useState<'DYE_HOUSE' | 'INTERNAL_KNITTING' | 'OTHER'>('DYE_HOUSE');
  const [rResponsible, setRResponsible] = useState('');
  const [rLineNotes, setRLineNotes] = useState('');
  const retryRef = useRef<{ payload: string; id: string } | null>(null);
  /** باركودات رفضها الخادم (تعارض): تُلوَّن صفوفها ويُحتفظ بباقي البيانات. */
  const [conflictBarcodes, setConflictBarcodes] = useState<string[]>([]);
  /** استلام حُفظ لكن مسودة البيع لم تُنشأ: بيانات البيع محفوظة هنا لإعادة المحاولة دون إعادة الإدخال. */
  const [pendingSale, setPendingSale] = useState<{ rollIds: string[]; drafts: DraftRoll[] } | null>(null);
  const [savedDoc, setSavedDoc] = useState<{ no: string; path: string } | null>(null);
  /** معرّف المسودة: يربط الحجوزات والنسخة على الخادم بهذه المسودة تحديداً (لا بالمستخدم فقط) — نوافذ الحساب الواحد لا تتشارك مسودة. */
  const [draftId, setDraftId] = useState<string>(() => crypto.randomUUID());
  const draftIdRef = useRef(draftId); draftIdRef.current = draftId;
  const restoredDraftKeyRef = useRef<string | null>(null);
  const [hydratedDraftKey, setHydratedDraftKey] = useState<string | null>(null);
  const errRef = useRef<HTMLDivElement | null>(null);
  /** خدمات المسودة المستعادة (محتفَظ بها للتوافق مع منطق تغيير المورد دون مسودات متصفح موازية). */
  const restoredServicesRef = useRef<{ supplierId: string; serviceIds: string[]; typed: string[] } | null>(null);
  // يحفظ ترتيب قائمة الأتواب بالجلسة الحالية (sessionStorage) معزولاً بـ companyId+userId فقط،
  // ولا يُستعاد قبل معرفتهما، ويُمسح عند الحفظ أو داخل clearNavState (تسجيل دخول/خروج/تبديل فرع).
  const clearStoredDraft = () => {
    if (!draftOrderScopeKey) return;
    try { sessionStorage.removeItem(draftOrderScopeKey); } catch { /* ignore */ }
  };
  useEffect(() => {
    if (!draftOrderScopeKey) return;
    if (restoredDraftKeyRef.current === draftOrderScopeKey) return;
    restoredDraftKeyRef.current = draftOrderScopeKey;
    try {
      if (draftRollsRef.current.length === 0) {
        const snap = restoreCreateItemDraftSnapshot<DraftRoll>(sessionStorage.getItem(draftOrderScopeKey));
        if (snap && snap.rolls.length > 0) {
          draftIdRef.current = snap.draftId;
          setDraftId(snap.draftId);
          draftRollsRef.current = snap.rolls;
          setDraftRolls(snap.rolls);
        }
      }
    } catch { /* ignore */ }
    setHydratedDraftKey(draftOrderScopeKey);
  }, [draftOrderScopeKey]);
  useEffect(() => {
    if (!draftOrderScopeKey || hydratedDraftKey !== draftOrderScopeKey) return;
    try {
      if (draftRolls.length === 0) sessionStorage.removeItem(draftOrderScopeKey);
      else sessionStorage.setItem(draftOrderScopeKey, serializeCreateItemDraftSnapshot(draftIdRef.current, draftRolls));
    } catch { /* ignore */ }
  }, [draftOrderScopeKey, hydratedDraftKey, draftRolls]);
  const finishServerDraft = () => {
    const nid = crypto.randomUUID();
    draftIdRef.current = nid;
    setDraftId(nid);
  };
  // تحذير قبل إغلاق/تحديث الصفحة وفيها أتواب لم تُحفظ
  useEffect(() => {
    if (draftRolls.length === 0) return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [draftRolls.length]);
  // الخطأ يظهر دائماً أمام المستخدم (القائمة قد تكون طويلة فيختفي الشريط خارج الشاشة)
  useEffect(() => { if (saveError) errRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, [saveError]);
  const reassignConflicts = async () => {
    // إجراء صريح من المستخدم: أرقام جديدة محجوزة بالخادم للأتواب المتعارضة فقط (لم تُطبع ولم تُحفظ بعد)
    const set = new Set(conflictBarcodes);
    const next: DraftRoll[] = [];
    for (const d of draftRollsRef.current) {
      if (set.has(d.barcode)) { const nb = await getNextRollBarcode(draftIdRef.current); autoBarcodesRef.current.add(nb); next.push({ ...d, barcode: nb }); } else next.push(d);
    }
    draftRollsRef.current = next; setDraftRolls(next); setConflictBarcodes([]); setSaveError(''); retryRef.current = null;
  };
  const retryPendingSale = async () => {
    if (!pendingSale || saving) return;
    setSaving(true); setSaveError('');
    try {
      const inv = await createSaleDraftFor(pendingSale.rollIds, pendingSale.drafts);
      setPendingSale(null);
      setSuccessMessage(`تم إنشاء مسودة البيع ${inv ?? ''} بانتظار التسعير`);
    } catch (e) { setSaveError(`تعذّر إنشاء مسودة البيع: ${(e as Error).message}. بيانات البيع ما زالت محفوظة؛ أعد المحاولة أو أنشئ الفاتورة يدوياً.`); }
    finally { setSaving(false); }
  };

  useEffect(() => {
    if (!receiptJobId) return;
    let active = true;
    getManufacturing(receiptJobId).then((r) => {
      if (!active) return;
      setReceipt(r);
      const w = Number(r.data.job.finished_width_cm);
      const g = Number(r.data.job.finished_gsm);
      setRollWidth(w > 0 ? w : '');
      setWidthUnit('cm');
      setWeightMultiplier(g > 0 ? g : '');
    }).catch((e) => { if (active) setSaveError(e instanceof Error ? e.message : String(e)); });
    return () => { active = false; };
  }, [receiptJobId]);

  useEffect(() => {
    if (!isLegacy) return;
    void listSuppliers({ isProcessingParty: true } as never).then((r) => setLegacySuppliers((r as unknown as { data: ApiSupplier[] }).data)).catch(() => setLegacySuppliers([]));
  }, [isLegacy]);
  useEffect(() => {
    const rs = restoredServicesRef.current;
    if (rs && rs.supplierId === legacySupplierId) { setLegacyServiceIds(rs.serviceIds); setLegacyTypedServices(rs.typed); setLegacyServices([]); restoredServicesRef.current = null; }
    else { setLegacyServiceIds([]); setLegacyServices([]); setLegacyTypedServices([]); }
    if (!isLegacy || !legacySupplierId) return;
    let active = true;
    void listSupplierServicesApi(legacySupplierId, true).then((r) => { if (active) setLegacyServices(r.filter((x) => x.domain !== 'YARN')); }).catch(() => {});
    return () => { active = false; };
  }, [isLegacy, legacySupplierId]);
  const legacyStep1Ok = !isLegacy || (Boolean(legacySupplierId) && (legacyServiceIds.length > 0 || legacyTypedServices.length > 0));

  useEffect(() => {
    setLocationId(''); setLocations([]);
    if (!isReceipt || !warehouseId) return;
    let active = true;
    listLocations(warehouseId).then((r) => { if (active) setLocations(r.filter((l) => l.is_active)); }).catch(() => {});
    return () => { active = false; };
  }, [warehouseId, isReceipt]);

  const [overReceiptPrompt, setOverReceiptPrompt] = useState<{ details: OverReceiptDetails; errorMessage?: string } | null>(null);
  const receiptAllLines = receipt ? receipt.data.lines.filter((l) => l.line_status !== 'CANCELLED') : [];
  const receiptItems = [...new Map(receiptAllLines.map((l) => [String(l.sent_item_id ?? l.item_id ?? ''), `${l.item_name} / ${l.internal_code}`])).entries()].filter(([k]) => k);
  const receiptRemaining = receipt
    ? Math.max(0, receipt.data.lines.reduce((n, l) => n + Number(l.sent_length_m) - Number(l.returned_m) - Number(l.shortage_m) + Number(l.excess_m), 0))
    : 0;
  const toMeters = (d: DraftRoll) => (d.lengthType === 'meter' ? d.length : d.length * 0.9144);
  const draftMeters = draftRolls.reduce((n, d) => n + (d.byWeight ? Number(d.weight) || 0 : toMeters(d)), 0);
  const receiptJobLines = (receipt?.data?.lines ?? []) as Array<{ sent_entry_basis?: string; entry_basis?: string }>;
  const receiptJobUnitLock: 'weight' | 'length' | null =
    isReceipt && !isLegacy && receipt
      ? (receipt.data.job as { qty_unit?: string } | undefined)?.qty_unit === 'KG'
        || (receiptJobLines.length > 0 && receiptJobLines.every((l) => l.sent_entry_basis === 'WEIGHT' || l.entry_basis === 'WEIGHT'))
        ? 'weight'
        : receiptJobLines.length > 0 && receiptJobLines.every((l) => (l.sent_entry_basis ?? l.entry_basis) === 'LENGTH')
          ? 'length'
          : null
      : null;
  const draftMatchBasis: 'weight' | 'length' | null = useMemo(() => {
    if (!catL1Id || !catL2Id) return null;
    const match = draftRolls.find((d) => d.catL1Id === catL1Id && d.catL2Id === catL2Id);
    if (!match) return null;
    return match.byWeight ? 'weight' : 'length';
  }, [draftRolls, catL1Id, catL2Id]);

  useEffect(() => {
    if (isEditMode || !catL1Id || !catL2Id || !getApiBaseUrl() || !getStoredToken()) {
      setServerItemUnitLock(null);
      return;
    }
    const l1 = findCategoryById(categoryApiTree, catL1Id);
    const l2 = findCategoryById(categoryApiTree, catL2Id);
    const norm = (v: string | null | undefined) => (v ?? '').trim().toLowerCase();
    const matName = norm(getCategoryLabel(l1, ''));
    const desCode = getCategoryCode(l2, '').trim();
    const targetCode = norm(desCode);
    if (!matName || !targetCode) {
      setServerItemUnitLock(null);
      return;
    }
    let cancelled = false;
    void listFabricItems({ search: desCode, pageSize: 100 })
      .then(async (res) => {
        if (cancelled) return;
        const rows = res.data ?? [];
        const matches = rows.filter((item) => {
          const codeHit =
            norm(item.internal_code) === targetCode
            || norm(item.supplier_code) === targetCode
            || norm(item.design_code) === targetCode
            || norm(item.design_no) === targetCode;
          const nameHit = norm(item.name) === matName;
          return codeHit && nameHit;
        });
        if (matches.length === 0) {
          setServerItemUnitLock(null);
          return;
        }
        if (matches.every((item) => normalizeItemUnit(item.unit) === 'kg')) {
          setServerItemUnitLock({ basis: 'weight', label: 'من بيانات الصنف المسجّل' });
          return;
        }
        const rollResults = await Promise.all(
          matches.map((item) => listFabricRolls({ itemId: item.id, pageSize: 200 }).catch(() => null)),
        );
        if (cancelled) return;
        if (rollResults.some((r) => !r)) {
          setServerItemUnitLock(null);
          return;
        }
        const rolls = rollResults.flatMap((r) => r?.data ?? []);
        if (rolls.length === 0) {
          setServerItemUnitLock(null);
          return;
        }
        const bases = rolls.map((r) => String(r.entry_basis ?? '').trim().toUpperCase());
        if (bases.every((b) => b === 'WEIGHT')) {
          setServerItemUnitLock({ basis: 'weight', label: 'حسب أتواب الصنف المسجّلة' });
        } else if (bases.every((b) => b === 'LENGTH')) {
          setServerItemUnitLock({ basis: 'length', label: 'حسب أتواب الصنف المسجّلة' });
        } else {
          setServerItemUnitLock(null);
        }
      })
      .catch(() => {
        if (!cancelled) setServerItemUnitLock(null);
      });
    return () => {
      cancelled = true;
    };
  }, [isEditMode, catL1Id, catL2Id, categoryApiTree]);

  const lockedQtyBasis: 'weight' | 'length' | null =
    receiptJobUnitLock ?? serverItemUnitLock?.basis ?? draftMatchBasis;
  const lockedQtyBasisReason: string = receiptJobUnitLock
    ? 'حسب المهمة المرسلة'
    : serverItemUnitLock
      ? serverItemUnitLock.label
      : 'مثبّتة لنفس الخامة والدسان بالدفعة';
  useEffect(() => {
    if (lockedQtyBasis && qtyBasis !== lockedQtyBasis) {
      setQtyBasis(lockedQtyBasis);
      if (lockedQtyBasis === 'weight') setLengthType('meter');
    }
  }, [lockedQtyBasis, qtyBasis]);
  const draftStats = useMemo(() => {
    let meterRolls = 0;
    let kgRolls = 0;
    let meters = 0;
    let kgOnlyQty = 0;
    let actualKg = 0;
    const gsms = new Set<number>();
    for (const d of draftRolls) {
      const w = Number(d.weight) || 0;
      actualKg += w;
      if (Number(d.weightMultiplier) > 0) gsms.add(Number(d.weightMultiplier));
      if (d.byWeight) {
        kgRolls += 1;
        kgOnlyQty += w > 0 ? w : Number(d.length) || 0;
      } else {
        meterRolls += 1;
        meters += toMeters(d);
      }
    }
    const gsmNote =
      gsms.size > 0
        ? [...gsms].sort((a, b) => a - b).join(' / ')
        : Number(weightMultiplier) > 0
          ? String(weightMultiplier)
          : undefined;
    return { rolls: draftRolls.length, meterRolls, kgRolls, meters, kgOnlyQty, actualKg, gsmNote };
  }, [draftRolls, weightMultiplier]);

  useEffect(() => {
    if (!getApiBaseUrl() || !getStoredToken()) return;
    let cancelled = false;

    listWarehouses({ status: 'active' })
      .then((rows) => {
        if (cancelled) return;
        setApiWarehouses(rows);
        if (!isReceipt && !intakeOperationId && !warehouseId && rows[0]?.id) setWarehouseId(rows[0].id);
      })
      .catch(() => {
        if (!cancelled) setApiWarehouses([]);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  // البيع الجماعي متاح بكل شاشات الإدخال (مخزون/شراء/استلام مصنعية/مصنعية قديمة/إنشاء مادة) عدا المرتجع والإرسال للمصنعية
  useEffect(() => {
    let cancelled = false;
    listCustomers({ status: 'active', pageSize: 500 }).then((res) => { if (!cancelled) setSaleCustomers(res.data); }).catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // سياق عملية الإدخال (إن وُجد): يُحمَّل مرة واحدة ويُقفل اختيار المستودع
  // على مستودع العملية — لا يمكن تغييره بينما نحن ضمن هذا السياق.
  useEffect(() => {
    if (!intakeOperationId) return;
    let cancelled = false;
    getIntakeOperation(intakeOperationId)
      .then((op) => {
        if (cancelled) return;
        setIntakeOperation(op);
        setWarehouseId(op.warehouse_id);
      })
      .catch(() => {
        if (!cancelled) setSaveError(t('intakeContext.loadFailed'));
      });
    getIntakeOperationReview(intakeOperationId)
      .then((rev) => {
        if (!cancelled) setIntakeMeta(rev.operation);
      })
      .catch(() => {
        // عرض احتياطي عبر intakeOperation فقط دون تعطيل الإدخال
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intakeOperationId]);

  useEffect(() => {
    if (!getApiBaseUrl() || !getStoredToken()) {
      setTreeLoading(false);
      return;
    }
    setTreeLoading(true);
    let stale = false; // تجاهل ردّ شجرة مرحلة سابقة وصل متأخراً (لا تُعرض ألوان الجاهز في إدخال الخام)
    getCategoryTree(treeStage)
      .then((tr) => {
        if (stale) return;
        setCategoryApiTree(tr);
        setTreeLoadErr('');
      })
      .catch(() => { if (!stale) setTreeLoadErr(t('errors.categoryTreeLoadFailed')); })
      .finally(() => { if (!stale) setTreeLoading(false); });
    return () => { stale = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [treeStage]);

  useEffect(() => {
    if (!catL1Id) return;
    const n = findCategoryById(categoryApiTree, catL1Id);
    if (n?.name) setName(n.name);
  }, [catL1Id, categoryApiTree]);

  /** اللوط الباقي من التوب السابق يخص خامته: يُفرَّغ عند اختيار خامة أخرى، ولا يُمسّ لوط كتبه المستخدم للتوب الحالي. */
  const dropRetainedLot = (nextName: string) => {
    if (retainedLotRef.current && lotNumber === retainedLotRef.current && normalizeText(nextName) !== normalizeText(name)) {
      retainedLotRef.current = '';
      setLotNumber('');
    }
  };

  const selectMaterialName = (category: ApiCategory) => {
    dropRetainedLot(category.name);
    setName(category.name);
    setCatL1Id(category.id);
    setCatL2Id('');
    setCatL3Id('');
    setCatL4Id('');
  };

  const handleMaterialNameChange = (value: string) => {
    dropRetainedLot(value);
    setName(value);
    const exact = categoryApiTree.find((c) => normalizeText(c.name) === normalizeText(value));
    setCatL1Id(exact?.id ?? '');
    setCatL2Id('');
    setCatL3Id('');
    setCatL4Id('');
  };

  useEffect(() => {
    if (!editingItem) return;

    setName(editingItem.name || '');
    setWarehouseId(editingItem.warehouseId || activeWarehouses[0]?.id || '');
    setBarcode(editingItem.barcode || '');
    setLotNumber(editingItem.lotNumber || '');
    setFabricCode(editingItem.fabricCode || '');
    setColorName(editingItem.colorName || '');
    setColorCode(editingItem.colorCode || '#000000');
    setLengthType(editingItem.lengthType || 'meter');
    setLength(editingItem.length || editingItem.meters || '');
    setWeight(editingItem.weight || '');
    setRollWidth(editingItem.rollWidth || '');
    setCostPrice(editingItem.costPrice || '');
    setSellingPrice(editingItem.sellingPrice || '');
    setImageUrl(editingItem.imageUrl || '');
  }, [editingItem]);

  useEffect(() => {
    setShowImageUpload(localStorage.getItem(INVENTORY_SHOW_ITEM_IMAGE_KEY) === 'true');
  }, []);

  const handleToggleImageUpload = (checked: boolean) => {
    setShowImageUpload(checked);
    localStorage.setItem(INVENTORY_SHOW_ITEM_IMAGE_KEY, String(checked));
  };

  const manualWeightRef = useRef(false);

  useEffect(() => {
    if (qtyBasis === 'weight') return;
    if (manualWeightRef.current) return;
    if (length !== '' && weightMultiplier !== '' && rollWidth !== '') {
      const lengthInMeters = lengthType === 'yard' ? Number(length) * 0.9144 : Number(length);
      const widthInMeters = widthUnit === 'inch' ? Number(rollWidth) * 0.0254 : Number(rollWidth) / 100;
      const area = lengthInMeters * widthInMeters;
      const calculatedWeight = (area * Number(weightMultiplier)) / 1000;
      setWeight(parseFloat(calculatedWeight.toFixed(2)));
    } else if (length === '') {
      setWeight('');
    }
  }, [length, weightMultiplier, rollWidth, widthUnit, lengthType, qtyBasis]);

  // الإدخال بالوزن: كمية التوب هي الكيلوغرامات نفسها (لا اشتقاق متر)؛ العرض/gsm معلومات فقط
  useEffect(() => {
    if (qtyBasis !== 'weight') return;
    const w = Number(weight);
    setLength(w > 0 ? w : '');
  }, [qtyBasis, weight]);

  const lengthEquivalentText = useMemo(() => {
    const value = Number(length);
    if (!Number.isFinite(value) || value <= 0) return '';
    if (lengthType === 'meter') return `${(value * 1.09361).toFixed(2)} ${t('units.yard')}`;
    return `${(value * 0.9144).toFixed(2)} ${t('units.meter')}`;
  }, [length, lengthType]);

  const printLabel = async (input: AdHocLabelInput) => {
    await autoPrintLabel({ settings, input, log: { source: 'INTAKE_AUTO', draftId: draftIdRef.current } });
  };

  /**
   * يحوّل توباً من المسودة المحلية (draftRolls) إلى سجل فعلي بقاعدة البيانات:
   * يحلّ/ينشئ الخامة (FabricItem) عند الحاجة، ثم ينشئ التوب (FabricRoll) فعلياً.
   * نفس منطق الحفظ الفوري القديم بالضبط، فقط يقرأ من "لقطة" الـ draft بدل الحالة المباشرة،
   * لأنه يُستدعى بالتتابع لكل سطر بالقائمة عند "حفظ كل الأتواب".
   */
  const saveRollToServer = async (
    draft: DraftRoll,
    batchCollect?: Array<{
      draft: DraftRoll;
      payload: FabricRollCreatePayload;
      buildResult: (roll: FabricRollDto) => { printInput: AdHocLabelInput; rollId: string };
    }>,
  ): Promise<{ printInput: AdHocLabelInput; rollId: string }> => {
    const selectedMaterialName = findCategoryById(categoryApiTree, draft.catL1Id);
    const selectedMaterialCode = findCategoryById(categoryApiTree, draft.catL2Id);
    const selectedColor = findCategoryById(categoryApiTree, draft.catL3Id);
    const selectedColorCode = findCategoryById(categoryApiTree, draft.catL4Id);
    const materialCodeValue = getCategoryCode(
      selectedMaterialCode,
      draft.name.trim(),
    );
    const { colorName: colorNameValue, colorCode: colorCodeValue } = resolveColorFields({
      selectedColor,
      selectedColorCode,
      manualColorName: colorName,
      manualColorCode: colorCode,
    });
    const lotNumberValue = draft.lotNumber.trim();

    const payload = {
      name: draft.name,
      fabricCode: materialCodeValue,
      colorName: emptyAsZero(colorNameValue),
      colorCode: emptyAsZero(colorCodeValue),
      lotNumber: lotNumberValue || undefined,
      lengthType: draft.lengthType,
      length: Number(draft.length) || 0,
      rollWidth: Number(draft.rollWidth) || 0,
      weight: Number(draft.weight) || 0,
      warehouseId: draft.warehouseId,
      barcode: draft.barcode,
      costPrice: Number(draft.costPrice) || 0,
      sellingPrice: Number(draft.sellingPrice) || 0,
      imageUrl: draft.imageUrl,
      minStockLevel: Number(localStorage.getItem(INVENTORY_LOW_STOCK_THRESHOLD_KEY)) || 0,
      status: Number(draft.length) > 0 ? ('available' as const) : ('out_of_stock' as const),
      type: 'عام',
      yards: draft.lengthType === 'yard' ? Number(draft.length) : Number(draft.length) * 1.09361,
      meters: draft.lengthType === 'meter' ? Number(draft.length) : Number(draft.length) * 0.9144,
      rollNumber: materialCodeValue,
    };

    const selectedWarehouse =
      apiWarehouses.find((w) => w.id === draft.warehouseId)
      ?? apiWarehouses.find((w) => w.is_active)
      ?? apiWarehouses[0];
    if (!selectedWarehouse) {
      throw new Error(t('errors.noActiveWarehouse'));
    }

    const lengthM =
      draft.lengthType === 'meter' ? Number(draft.length) || 0 : (Number(draft.length) || 0) * 0.9144;
    const widthCm =
      draft.widthUnit === 'cm' ? Number(draft.rollWidth) || null : (Number(draft.rollWidth) || 0) * 2.54;
    const gsmNum = Number(draft.weightMultiplier) || null;

    const hasFullClassification = Boolean(draft.catL1Id && draft.catL2Id && draft.catL3Id && draft.catL4Id);
    let resolved: {
      itemId: string;
      colorId: string | null;
      variantId: string | null;
      articleCode: string;
      fabricColorName: string;
      colorCode: string;
      designNr: string;
    };

    if (hasFullClassification) {
      try {
        resolved = await resolveFabricClassification({
          level1CategoryId: draft.catL1Id,
          level2CategoryId: draft.catL2Id,
          level3CategoryId: draft.catL3Id,
          level4CategoryId: draft.catL4Id,
          widthCm,
          gsm: gsmNum,
          fabricStage: entryStage || null,
          warehouseId: draft.warehouseId,
        });
      } catch (error) {
        console.warn('resolveFabricClassification failed, falling back to manual item creation logic', error);
        const internalCode = materialCodeValue || draft.name.trim();
        let apiItem = (await listFabricItems({ search: draft.name.trim(), pageSize: 100 })).data.find(
          (item) => sameText(item.name, draft.name.trim()) && sameText(item.internal_code, internalCode),
        );
        if (!apiItem) {
          apiItem = (await listFabricItems({ search: internalCode, pageSize: 100 })).data.find(
            (item) =>
              sameText(item.name, draft.name.trim())
              && (
                sameText(item.internal_code, internalCode)
                || sameText(item.supplier_code, internalCode)
              ),
          );
        }
        if (!apiItem) {
          const itemPayload = {
            name: draft.name.trim(),
            internal_code: internalCode,
            supplier_code: materialCodeValue || '',
            fabric_type: 'عام',
            fabric_stage: entryStage || undefined,
            unit: 'meter',
            notes: draft.imageUrl ? 'تم إرفاق صورة للمادة في واجهة النظام.' : '',
            category_id: selectedMaterialName?.id ?? null,
            season: newItemSeason,
            pattern_id: newItemPatternId,
          };
          try {
            apiItem = await createFabricItem(itemPayload);
          } catch (error2) {
            if (!(error2 instanceof ApiRequestError && error2.statusCode === 409)) throw error2;
            apiItem = await createFabricItem({
              ...itemPayload,
              internal_code: `${draft.name.trim()}::${internalCode}`,
              supplier_code: internalCode,
            });
          }
        }

        const colorId = await ensureFabricColorId(colorNameValue, colorCodeValue);

        resolved = {
          itemId: apiItem.id,
          colorId,
          variantId: null,
          articleCode: internalCode,
          fabricColorName: emptyAsZero(colorNameValue),
          colorCode: emptyAsZero(colorCodeValue),
          designNr: internalCode,
        };
      }
    } else {
      const internalCode = materialCodeValue || draft.name.trim();
      let apiItem = (await listFabricItems({ search: draft.name.trim(), pageSize: 100 })).data.find(
        (item) => sameText(item.name, draft.name.trim()) && sameText(item.internal_code, internalCode),
      );
      if (!apiItem) {
        apiItem = (await listFabricItems({ search: internalCode, pageSize: 100 })).data.find(
          (item) =>
            sameText(item.name, draft.name.trim())
            && (
              sameText(item.internal_code, internalCode)
              || sameText(item.supplier_code, internalCode)
            ),
        );
      }
      if (!apiItem) {
        const itemPayload = {
          name: draft.name.trim(),
          internal_code: internalCode,
          supplier_code: materialCodeValue || '',
          fabric_type: 'عام',
          fabric_stage: entryStage || undefined,
          unit: 'meter',
          notes: draft.imageUrl ? 'تم إرفاق صورة للمادة في واجهة النظام.' : '',
          category_id: selectedMaterialName?.id ?? null,
          season: newItemSeason,
          pattern_id: newItemPatternId,
        };
        try {
          apiItem = await createFabricItem(itemPayload);
        } catch (error) {
          if (!(error instanceof ApiRequestError && error.statusCode === 409)) throw error;
          apiItem = await createFabricItem({
            ...itemPayload,
            internal_code: `${draft.name.trim()}::${internalCode}`,
            supplier_code: internalCode,
          });
        }
      }

      const colorId = await ensureFabricColorId(colorNameValue, colorCodeValue);

      resolved = {
        itemId: apiItem.id,
        colorId,
        variantId: null,
        articleCode: internalCode,
        fabricColorName: emptyAsZero(colorNameValue),
        colorCode: emptyAsZero(colorCodeValue),
        designNr: internalCode,
      };
    }

    const rollPayloadBase: Omit<FabricRollCreatePayload, 'confirmStageMismatch'> = {
      barcode: draft.barcode.trim() || undefined,
      rollNo: draft.barcode.trim() || undefined,
      batchNo: lotNumberValue || null,
      lotNo: lotNumberValue || null,
      itemId: resolved.itemId,
      colorId: resolved.colorId,
      variantId: resolved.variantId ?? undefined,
      warehouseId: selectedWarehouse.id,
      lengthM,
      widthCm,
      gsm: gsmNum,
      actualWeightKg: Number(draft.weight) || null,
      entryBasis: draft.byWeight ? 'WEIGHT' : 'LENGTH',
      unitCost: Number(draft.costPrice) || null,
      currencyCode: branchCurrency,
      notes: draft.imageUrl ? 'تم إرفاق صورة للمادة في واجهة النظام.' : null,
      intakeOperationId: intakeOperationId || null,
    };

    const buildResult = (roll: FabricRollDto): { printInput: AdHocLabelInput; rollId: string } => {
      const l1 = findCategoryById(categoryApiTree, draft.catL1Id);
      const whName = activeWarehouses.find((w) => w.id === draft.warehouseId)?.name ?? null;
      const qrPayload = buildRollQrPayload({
        rollId: roll.id,
        barcode: roll.barcode,
        lot: lotNumberValue || '',
        articleCode: resolved.articleCode,
        fabricName: l1?.name ?? draft.name.trim(),
        fabricColor: resolved.fabricColorName,
        colorCode: resolved.colorCode,
        widthCm,
        gsm: gsmNum,
        lengthM: draft.byWeight ? 0 : lengthM, // توب الوزن: لا أمتار في QR/اللصاقة
        weightKg: Number(draft.weight) > 0 ? Number(draft.weight) : null,
        warehouse: whName,
        createdAt: roll.created_at ?? new Date().toISOString(),
      });

      const printInput: AdHocLabelInput = {
        barcode: roll.barcode,
        qrPayload,
        rollNo: draft.barcode.trim() || roll.roll_no || roll.barcode,
        itemName: (l1?.name ?? draft.name.trim()) || resolved.articleCode,
        internalCode: resolved.designNr ?? resolved.articleCode ?? materialCodeValue,
        supplierCode: null,
        colorNameAr: resolved.fabricColorName,
        colorNameTr: null,
        colorCode: resolved.colorCode,
        lengthM: draft.byWeight ? 0 : lengthM, // توب الوزن: لا أمتار في QR/اللصاقة
        entryBasis: draft.byWeight ? 'WEIGHT' : 'LENGTH',
        widthCm,
        gsm: gsmNum,
        actualWeightKg: Number(draft.weight) > 0 ? Number(draft.weight) : null,
        calculatedWeightKg:
          lengthM >= 0 && widthCm != null && widthCm > 0 && gsmNum != null && gsmNum > 0
            ? Number((lengthM * (widthCm / 100) * (gsmNum / 1000)).toFixed(3))
            : null,
        warehouseName: whName,
        batchNo: lotNumberValue || null,
        containerNo: null,
        purchaseInvoiceNo: null,
        supplierRollRef: null,
      };

      addFabric(payload);
      return { printInput, rollId: roll.id };
    };

    if (batchCollect) {
      batchCollect.push({ draft, payload: rollPayloadBase as FabricRollCreatePayload, buildResult });
      return { printInput: {} as AdHocLabelInput, rollId: '' };
    }

    const roll = await withStageConfirm((confirmStageMismatch) => createFabricRoll({
      ...rollPayloadBase,
      confirmStageMismatch,
    }));

    return buildResult(roll);
  };

  // مع «الاحتفاظ بالبيانات» يبقى اللوط بين الأتواب إلى أن يغيّره المستخدم أو تُحفظ الدفعة كلها
  const resetEntryFieldsForNextRoll = () => {
    if (retainEntryFields) {
      retainedLotRef.current = lotNumber;
      setLength('');
      setWeight('');
      setBarcode('');
      void generateBarcode();
    } else {
      setLength('');
      setWeight('');
      setLotNumber('');
      setBarcode('');
      setCatL1Id('');
      setCatL2Id('');
      setCatL3Id('');
      setCatL4Id('');
      setName('');
      void generateBarcode();
    }
    (qtyBasis === 'weight' ? document.getElementById('weight') : lengthInputRef.current)?.focus();
  };

  /**
   * وضع الإنشاء: إضافة/تحديث سطر بالمسودة المحلية فقط (بدون أي نداء API) —
   * التوب لا يُحفظ فعلياً بقاعدة البيانات حتى تضغطي "حفظ كل الأتواب".
   * وضع التعديل: يبقى كما كان بالضبط (تحديث تعريف الخامة مباشرة، لا علاقة له بالمسودة).
   */
  const handleSave = async () => {
    if (saving) return;
    setSaveError('');
    setPrintWarning('');

    if (lockedQtyBasis && qtyBasis !== lockedQtyBasis) {
      setSaveError(`وحدة البيع مثبّتة (${lockedQtyBasis === 'weight' ? 'كيلو — كغ' : 'متر — م'}) ${lockedQtyBasisReason}؛ لا يمكن التبديل بين المتر والكيلو لنفس الصنف.`);
      return;
    }
    if (qtyBasis === 'weight' && !(Number(weight) > 0)) {
      setSaveError('الإدخال بالوزن يتطلب الوزن بالكيلو.');
      return;
    }
    if (isReceipt) {
      if (!name.trim() || !catL1Id || !catL2Id) { setSaveError(t('errors.selectNameAndCode')); return; }
      if (length === '' || !(Number(length) > 0)) { setSaveError(t('errors.lengthRequired')); return; }
      if (receiptItems.length > 1 && !rItemId) { setSaveError(tj('receiptScreen.itemRequired')); return; }
      if (rDefective && !rResponsible.trim()) { setSaveError(tj('lifecycle.missing.responsible')); return; }
      const isEdit = Boolean(editingDraftId);
      const draftR: DraftRoll = {
        localId: editingDraftId ?? nextDraftRollId(), catL1Id, catL2Id, catL3Id, catL4Id,
        name, barcode, lotNumber, lengthType, length: Number(length) || 0,
        rollWidth: Number(rollWidth) || 0, widthUnit, weightMultiplier: Number(weightMultiplier) || 0, weight: Number(weight) || 0, byWeight: qtyBasis === 'weight',
        costPrice: 0, sellingPrice: 0, imageUrl: '', warehouseId, forSale: false,
        receipt: { itemId: rItemId, colorName: '', colorCode: '', defective: rDefective, defectReason: rDefectReason, responsibleParty: rResponsible.trim(), notes: rLineNotes.trim() },
      };
      // تحديث المرجع فوراً (قبل إعادة الرسم) وإلا يرى generateBarcode المسودة القديمة ويعيد نفس الباركود
      const nextList = isEdit
        ? draftRollsRef.current.map((d) => (d.localId === editingDraftId ? draftR : d))
        : insertRollAfterId(draftRollsRef.current, insertAfterLocalId, draftR);
      draftRollsRef.current = nextList;
      setDraftRolls(nextList);
      setEditingDraftId(null);
      setInsertAfterLocalId(null);
      setSuccessMessage(isEdit ? t('toast.updatedDraft') : t('toast.addedToDraft', { count: nextList.length }));
      clearSuccessLater(3000);
      setSavedReceipt(null);
      setRDefective(false); setRResponsible(''); setRLineNotes('');
      resetEntryFieldsForNextRoll();
      return;
    }

    if (!name?.trim()) {
      setSaveError(t('errors.nameRequired'));
      return;
    }

    if (isEditMode) {
      if (!fabricCode?.trim()) {
        setSaveError(t('errors.fabricCodeRequiredEdit'));
        return;
      }
    } else {
      if (!catL1Id || !catL2Id) {
        setSaveError(t('errors.selectNameAndCode'));
        return;
      }
      if (!warehouseId) {
        setSaveError(t('errors.warehouseRequired'));
        return;
      }
      if (qtyBasis !== 'weight' && (length === '' || !(Number(length) > 0))) {
        setSaveError(t('errors.lengthRequired'));
        return;
      }
      const trimmedBc = barcode.trim();
      if (trimmedBc && draftRolls.some((d) => d.localId !== editingDraftId && d.barcode.trim().toUpperCase() === trimmedBc.toUpperCase())) {
        setSaveError(`الباركود ${trimmedBc} مكرر داخل قائمة الأتواب الحالية`);
        return;
      }
      if (qtyBasis !== 'weight' && (rollWidth === '' || Number(rollWidth) <= 0)) {
        setSaveError(t('errors.rollWidthRequired'));
        return;
      }
      if (qtyBasis !== 'weight' && (weightMultiplier === '' || Number(weightMultiplier) <= 0)) {
        setSaveError(t('errors.gsmRequired'));
        return;
      }
    }

    if (isEditMode && editingItem) {
      setSaving(true);
      const selectedMaterialCode = findCategoryById(categoryApiTree, catL2Id);
      const materialCodeValue = getCategoryCode(
        selectedMaterialCode,
        fabricCode.trim() || barcode.trim() || name.trim(),
      );
      const editPayload = {
        name,
        fabricCode: materialCodeValue,
        colorName: emptyAsZero(colorName),
        colorCode: emptyAsZero(colorCode),
        lotNumber: lotNumber.trim() || undefined,
        lengthType,
        length: Number(length) || 0,
        rollWidth: Number(rollWidth) || 0,
        weight: Number(weight) || 0,
        warehouseId,
        barcode,
        costPrice: Number(costPrice) || 0,
        sellingPrice: Number(sellingPrice) || 0,
        imageUrl,
        minStockLevel: Number(localStorage.getItem(INVENTORY_LOW_STOCK_THRESHOLD_KEY)) || 0,
        status: Number(length) > 0 ? ('available' as const) : ('out_of_stock' as const),
        type: 'عام',
        yards: lengthType === 'yard' ? Number(length) : Number(length) * 1.09361,
        meters: lengthType === 'meter' ? Number(length) : Number(length) * 0.9144,
        rollNumber: materialCodeValue,
      };
      try {
        if (!getApiBaseUrl() || !getStoredToken()) {
          updateFabric(editingItem.id, editPayload);
          setSuccessMessage(t('toast.editedLocally', { name }));
          setSaving(false);
          return;
        }
        // FabricItem (Zustand) has no API fabric_items.id — resolve by ORIGINAL name+code only.
        // Refuse save on 0 or >1 matches (never silent LIMIT 1 / .find).
        const originalName = (editingItem.name || '').trim();
        const originalCode = (editingItem.fabricCode || '').trim();
        const searchKey = originalName || originalCode;
        const listed = searchKey
          ? (await listFabricItems({ search: searchKey, pageSize: 100 })).data
          : [];
        const resolved = resolveFabricItemForCreateItemEdit(
          {
            fabricItemId: null,
            originalName,
            originalCode,
          },
          listed,
        );
        if (resolved.ok === false) {
          setSaveError(createItemEditFailureMessage(resolved));
          setSaving(false);
          return;
        }
        const apiItem = listed.find((item) => item.id === resolved.item.id);
        if (!apiItem) {
          setSaveError(t('errors.identityNotFound'));
          setSaving(false);
          return;
        }
        await updateFabricItem(apiItem.id, {
          name,
          internal_code: apiItem.internal_code,
          supplier_code: barcode || apiItem.supplier_code || '',
          fabric_type: apiItem.fabric_type || 'عام',
          unit: apiItem.unit || 'meter',
          notes: imageUrl ? 'تم إرفاق صورة للمادة في واجهة النظام.' : apiItem.notes || '',
          category_id: apiItem.category_id,
          supplier_id: apiItem.supplier_id,
        });
        updateFabric(editingItem.id, editPayload);
        setSuccessMessage(t('toast.editedSaved', { name }));
        setSaving(false);
        setTimeout(() => navigate('/inventory'), 900);
      } catch (error) {
        if (error instanceof ApiRequestError && error.statusCode === 409) {
          setSaveError(t('errors.barcodeExists'));
        } else {
          setSaveError((error as { message?: string }).message ?? t('errors.saveFailedGeneric'));
        }
        setSaving(false);
      }
      return;
    }

    /* ─── وضع الإنشاء: إضافة/تحديث سطر بالمسودة المحلية فقط ─── */
    const existingDraft = editingDraftId ? draftRolls.find((d) => d.localId === editingDraftId) : undefined;
    const draft: DraftRoll = {
      localId: editingDraftId ?? nextDraftRollId(),
      catL1Id,
      catL2Id,
      catL3Id,
      catL4Id,
      name,
      barcode,
      lotNumber,
      lengthType,
      length: Number(length) || 0,
      rollWidth: Number(rollWidth) || 0,
      widthUnit,
      weightMultiplier: Number(weightMultiplier) || 0,
      weight: Number(weight) || 0,
      byWeight: qtyBasis === 'weight',
      costPrice: Number(costPrice) || 0,
      sellingPrice: Number(sellingPrice) || 0,
      imageUrl,
      warehouseId,
      forSale: existingDraft?.forSale ?? false,
    };

    if (editingDraftId) {
      const nextList = draftRollsRef.current.map((d) => (d.localId === editingDraftId ? draft : d));
      draftRollsRef.current = nextList;
      setDraftRolls(nextList);
      setEditingDraftId(null);
      setInsertAfterLocalId(null);
      setSuccessMessage(t('toast.updatedDraft'));
    } else {
      const nextList = insertRollAfterId(draftRollsRef.current, insertAfterLocalId, draft);
      draftRollsRef.current = nextList;
      setDraftRolls(nextList);
      setInsertAfterLocalId(null);
      setSuccessMessage(t('toast.addedToDraft', { count: nextList.length }));
    }
    clearSuccessLater(3000);
    setLastSavedPrintInput(null);
    resetEntryFieldsForNextRoll();
  };

  /** بيع جماعي بعد الحفظ (شاشات بلا إنهاء عملية إدخال): مسودة فاتورة بيع للعميل بالأتواب المحدَّدة بانتظار التسعير والاعتماد. */
  const createSaleDraftFor = async (rollIds: string[], drafts: DraftRoll[]): Promise<string | null> => {
    const idx = drafts.map((d, i) => (d.forSale ? i : -1)).filter((i) => i >= 0);
    if (!idx.length || !saleCustomerId) return null;
    if (rollIds.length !== drafts.length) throw new Error('حُفظت الأتواب لكن تعذّر مطابقة الأتواب المباعة؛ أنشئ فاتورة البيع يدوياً');
    const r = await createDraftSaleFromRolls({ customerId: saleCustomerId, rolls: idx.map((i) => ({ rollId: rollIds[i], unitPrice: Number(drafts[i].sellingPrice) || 0 })) });
    return r.invoiceNo;
  };

  /** "حفظ كل الأتواب" — يحوّل كل سطور المسودة لسجلات فعلية بالخادم بالتتابع. */
  const savingRef = useRef(false);
  const handleFinalSave = async (excessConfirm?: OverReceiptConfirmation) => {
    if (saving || savingRef.current) return;
    savingRef.current = true;
    try { await handleFinalSaveInner(excessConfirm); } finally { savingRef.current = false; }
  };
  const handleFinalSaveInner = async (excessConfirm?: OverReceiptConfirmation) => {
    setSaveError('');
    setPrintWarning('');

    if (draftRolls.length === 0) {
      setSaveError(t('errors.noDraftRolls'));
      return;
    }
    // رفض ذري مبكر للدفعة كاملة عند تكرار الباركود داخل نفس الجلسة (0 توب يُحفظ).
    {
      const seenBc = new Map<string, number>();
      const dupBc = new Set<string>();
      for (let i = 0; i < draftRolls.length; i += 1) {
        const rawBc = draftRolls[i].barcode.trim();
        if (!rawBc) continue;
        const key = rawBc.toUpperCase();
        if (seenBc.has(key)) dupBc.add(rawBc);
        else seenBc.set(key, i);
      }
      if (dupBc.size > 0) {
        const list = [...dupBc];
        setConflictBarcodes(list);
        setSaveError(`تم رفض الدفعة كاملةً ذرياً (0 توب حُفظ): الباركود مكرر داخل نفس الدفعة (${list.join('، ')}). عدّل الأرقام المكررة أو خصّص أرقاماً جديدة للأتواب المتعارضة ثم أعد المحاولة.`);
        return;
      }
      setConflictBarcodes([]);
    }
    if (saleCapable && draftRolls.some((d) => d.forSale) && !saleCustomerId) {
      setSaveError(t('intakeContext.saleCustomerRequired'));
      return;
    }
    if (!getApiBaseUrl() || !getStoredToken()) {
      setSaveError(t('errors.needsServerConnection'));
      return;
    }

    if (isReceipt && (receiptJobId || isLegacy)) {
      if (!warehouseId || !dyePaper.trim() || !legacyStep1Ok) { setSaveError(tj('lifecycle.step1Hint')); setReceiptStep(1); return; }
      setSaving(true);
      let resolvedFor: Awaited<ReturnType<typeof resolveFabricClassificationBatch>> = [];
      try {
        // طلب واحد لكل الأتواب (كان طلباً لكل تركيبة = عشرات الطلبات بكل محاولة حفظ)
        resolvedFor = await resolveFabricClassificationBatch(draftRolls.map((d) => ({
          level1CategoryId: d.catL1Id, level2CategoryId: d.catL2Id, level3CategoryId: d.catL3Id || undefined, level4CategoryId: d.catL4Id || undefined,
          widthCm: d.rollWidth > 0 ? Number((d.widthUnit === 'cm' ? d.rollWidth : d.rollWidth * 2.54).toFixed(2)) : null,
          gsm: d.weightMultiplier > 0 ? d.weightMultiplier : null,
        })), { fabricStage: entryStage || null, warehouseId });
      } catch (error) {
        setSaveError((error as { message?: string }).message ?? t('errors.saveFailedGeneric'));
        setSaving(false);
        return;
      }
      if (isLegacy) {
        const legacyPayload = {
          supplierId: legacySupplierId, serviceIds: legacyServiceIds, newServices: legacyTypedServices, legacyDispatchNo: legacyDispatchNo.trim() || null, supplierReceiptNo: dyePaper.trim(), movementDate: movementDate || null,
          notes: receiptNotes.trim() || undefined, attachments: [] as string[], billingStatus: legacyBilling, billingNote: legacyBillingNote.trim() || null,
          destinationWarehouseId: warehouseId, destinationLocationId: locationId || null,
          lines: draftRolls.map((d, i) => ({
            itemId: resolvedFor[i].itemId, variantId: resolvedFor[i].variantId ?? null, colorId: resolvedFor[i].colorId ?? null,
            lengthM: d.byWeight ? Number(d.weight) : Number(toMeters(d).toFixed(3)), entryBasis: d.byWeight ? 'WEIGHT' as const : 'LENGTH' as const, weightKg: d.weight > 0 ? d.weight : null, barcode: d.barcode.trim() || undefined, lotNo: d.lotNumber.trim() || null,
            widthCm: d.rollWidth > 0 ? Number((d.widthUnit === 'cm' ? d.rollWidth : d.rollWidth * 2.54).toFixed(2)) : null,
            gsm: d.weightMultiplier > 0 ? d.weightMultiplier : null,
            defective: Boolean(d.receipt?.defective), defectReason: d.receipt?.defective ? d.receipt.defectReason : undefined,
            responsibleParty: d.receipt?.defective ? d.receipt.responsibleParty : undefined, notes: d.receipt?.notes || undefined,
          })),
        };
        const sig = JSON.stringify(legacyPayload);
        if (!retryRef.current || retryRef.current.payload !== sig) retryRef.current = { payload: sig, id: crypto.randomUUID() };
        try {
          const r = await createLegacyReceiptApi({ ...legacyPayload, requestId: retryRef.current.id });
          // نجاح الاستلام مؤكَّد من الخادم هنا فقط: لا رسالة نجاح قبله ولا تفريغ للحقول قبله.
          retryRef.current = null; clearStoredDraft(); finishServerDraft(); setConflictBarcodes([]);
          const rollIds = r.data.rollIds ?? [];
          const snapshot = [...draftRolls];
          setSavedDoc({ no: r.data.jobNo, path: `/purchases/external-jobs/${r.data.jobId}` });
          let soldInv: string | null = null;
          if (snapshot.some((d) => d.forSale) && saleCustomerId) {
            try { soldInv = await createSaleDraftFor(rollIds, snapshot); }
            catch (e) {
              setPendingSale({ rollIds, drafts: snapshot });
              setSaveError(`حُفظ الاستلام ${r.data.jobNo} بنجاح، لكن تعذّر إنشاء مسودة البيع: ${(e as Error).message}. بيانات البيع محفوظة — اضغط «إعادة محاولة إنشاء فاتورة البيع».`);
            }
          }
          setDraftRolls([]);
          setSuccessMessage(`تم الاستلام — المرجع الداخلي ${r.data.jobNo}${soldInv ? ` — مسودة بيع ${soldInv} بانتظار التسعير` : ''}`);
          setSessionRollIds(rollIds);
          setLegacyDoneSupplier(legacySupplierId);
          void autoPrintRollStickers(rollIds);
        } catch (error) {
          const body = (error as { body?: { code?: string; conflicts?: Array<{ barcode: string }> } }).body;
          if (body?.code === 'BARCODE_CONFLICT') setConflictBarcodes((body.conflicts ?? []).map((c) => c.barcode));
          setSaveError((error as { message?: string }).message ?? t('errors.saveFailedGeneric'));
        } finally {
          setSaving(false);
        }
        return;
      }
      const payload = {
        destinationWarehouseId: warehouseId, destinationLocationId: locationId || null, dyePaperNo: dyePaper.trim(), movementDate: movementDate || null,
        notes: receiptNotes.trim() || undefined, attachments: [] as string[], completedServiceIds: completedServices,
        ...(excessConfirm ? { excess: excessConfirm } : {}),
        lines: draftRolls.map((d, i) => ({
          itemId: d.receipt?.itemId || undefined,
          resultItemId: resolvedFor[i].itemId, colorId: resolvedFor[i].colorId, resultVariantId: resolvedFor[i].variantId, lengthM: d.byWeight ? Number(d.weight) : Number(toMeters(d).toFixed(3)), entryBasis: d.byWeight ? 'WEIGHT' as const : 'LENGTH' as const,
          weightKg: d.weight > 0 ? d.weight : null, barcode: d.barcode.trim() || undefined, lotNo: d.lotNumber.trim() || null,
          widthCm: d.rollWidth > 0 ? Number((d.widthUnit === 'cm' ? d.rollWidth : d.rollWidth * 2.54).toFixed(2)) : null,
          gsm: d.weightMultiplier > 0 ? d.weightMultiplier : null,
          defective: Boolean(d.receipt?.defective), defectReason: d.receipt?.defective ? d.receipt.defectReason : undefined,
          responsibleParty: d.receipt?.defective ? d.receipt.responsibleParty : undefined, notes: d.receipt?.notes || undefined,
        })),
      };
      const signature = JSON.stringify(payload);
      if (!retryRef.current || retryRef.current.payload !== signature) retryRef.current = { payload: signature, id: crypto.randomUUID() };
      try {
        const rr = await manufacturingAction(receiptJobId, 'returns', { ...payload, requestId: retryRef.current.id });
        retryRef.current = null; clearStoredDraft(); finishServerDraft(); setConflictBarcodes([]);
        setOverReceiptPrompt(null);
        const savedIds = rr.data?.rollIds ?? [];
        const snapshot = [...draftRolls];
        let soldInv: string | null = null;
        if (snapshot.some((d) => d.forSale) && saleCustomerId) {
          try { soldInv = await createSaleDraftFor(savedIds, snapshot); }
          catch (e) { setPendingSale({ rollIds: savedIds, drafts: snapshot }); setSaveError(`حُفظ الاستلام بنجاح، لكن تعذّر إنشاء مسودة البيع: ${(e as Error).message}. بيانات البيع محفوظة — اضغط «إعادة محاولة إنشاء فاتورة البيع».`); }
        }
        setDraftRolls([]);
        setLotNumber('');
        // الملخص ورقم الإرسالية من الخادم فوراً؛ تعذّر القراءة لا يمسّ الاستلام المحفوظ
        const refreshed = await getManufacturing(receiptJobId).catch(() => null);
        if (refreshed) setReceipt(refreshed);
        window.clearTimeout(successTimerRef.current);
        setSavedReceipt({ jobId: receiptJobId, slip: refreshed?.data.batches.find((b) => b.id === rr.data?.id)?.slip ?? null });
        setSuccessMessage(tj('lifecycle.returnSaved') + (soldInv ? ` — مسودة بيع ${soldInv} بانتظار التسعير` : ''));
        setSessionRollIds(savedIds);
        if (autoStickers && savedIds.length) { await autoPrintRollStickers(savedIds); setTimeout(() => navigate(`/purchases/external-jobs/${receiptJobId}`), 2500); }
        else if (!savedIds.length) setTimeout(() => navigate(`/purchases/external-jobs/${receiptJobId}`), 900);
      } catch (error) {
        const err = error as { message?: string; body?: { code?: string; conflicts?: Array<{ barcode: string }>; overReceipt?: OverReceiptDetails } };
        const body = err.body;
        if (body?.code === 'BARCODE_CONFLICT') {
          setConflictBarcodes((body.conflicts ?? []).map((c) => c.barcode));
          setOverReceiptPrompt(null);
          setSaveError(err.message ?? t('errors.saveFailedGeneric'));
        } else if ((body?.code === 'OVER_RECEIPT' || body?.code === 'OVER_RECEIPT_MISMATCH' || body?.code === 'FORBIDDEN') && body.overReceipt) {
          if (body.code === 'OVER_RECEIPT_MISMATCH' && receiptJobId) {
            void getManufacturing(receiptJobId).then(setReceipt).catch(() => {});
          }
          setOverReceiptPrompt({
            details: body.overReceipt,
            errorMessage: body.code === 'OVER_RECEIPT' ? undefined : err.message,
          });
        } else {
          setOverReceiptPrompt(null);
          setSaveError(err.message ?? t('errors.saveFailedGeneric'));
        }
      } finally {
        setSaving(false);
      }
      return;
    }

    const rollsForSale = draftRolls.filter((d) => d.forSale);
    if (saleCapable && rollsForSale.length > 0 && !saleCustomerId) {
      setSaveError(t('intakeContext.saleCustomerRequired'));
      return;
    }

    setSaving(true);
    const rollsToSave = [...draftRolls];
    const batchCollect: Array<{
      draft: DraftRoll;
      payload: FabricRollCreatePayload;
      buildResult: (roll: FabricRollDto) => { printInput: AdHocLabelInput; rollId: string };
    }> = [];

    for (let i = 0; i < rollsToSave.length; i += 1) {
      const draft = rollsToSave[i];
      try {
        await saveRollToServer(draft, batchCollect);
      } catch (error) {
        const message = (error as { message?: string }).message || t('errors.saveFailedGeneric');
        serverNextBarcodeRef.current = null;
        setSaveError(t('errors.draftRollFailed', { index: i + 1, message }));
        setSaving(false);
        return;
      }
    }

    let createdRolls: FabricRollDto[];
    try {
      createdRolls = await withStageConfirm((confirmStageMismatch) => createFabricRollsBatch(
        batchCollect.map((entry) => ({
          ...entry.payload,
          confirmStageMismatch,
        })),
      ));
    } catch (error) {
      const message = (error as { message?: string }).message || t('errors.saveFailedGeneric');
      const body = (error as { body?: { code?: string; conflicts?: Array<{ barcode: string }> } }).body;
      const matchedFromMsg = rollsToSave
        .map((d) => d.barcode.trim())
        .filter((bc) => bc && message.includes(bc));
      const conflicts = [
        ...(body?.conflicts ?? []).map((c) => c.barcode),
        ...matchedFromMsg,
      ].filter(Boolean);
      if (conflicts.length > 0) setConflictBarcodes([...new Set(conflicts)]);
      serverNextBarcodeRef.current = null;
      setSaveError(`تم رفض الدفعة بالكامل دون حفظ أي توب أو قيد: ${message}`);
      setSaving(false);
      return;
    }

    let savedCount = 0;
    const savedRollIds: string[] = [];
    let lastPrintInput: AdHocLabelInput | null = null;
    const soldLines: { rollId: string; unitPrice: number }[] = [];

    for (let i = 0; i < createdRolls.length; i += 1) {
      const entry = batchCollect[i];
      const roll = createdRolls[i];
      if (!entry || !roll) continue;
      const result = entry.buildResult(roll);
      savedCount += 1;
      serverNextBarcodeRef.current = null;
      savedRollIds.push(result.rollId);
      lastPrintInput = result.printInput;
      if (entry.draft.forSale) {
        soldLines.push({ rollId: result.rollId, unitPrice: Number(entry.draft.sellingPrice) || 0 });
      }
      if (autoPrint) {
        if (
          typeof window !== 'undefined'
          && window.fabricApp?.isElectron
          && !settings?.defaultLabelPrinterName
        ) {
          setPrintWarning(t('toast.noDefaultPrinter'));
        }
        try {
          await printLabel(result.printInput);
        } catch {
          setSaveError(t('errors.printFailedAfterSave'));
        }
      }
    }
    draftRollsRef.current = [];
    setDraftRolls([]);
    clearStoredDraft();
    finishServerDraft();

    setEditingDraftId(null);
    setInsertAfterLocalId(null);
    setSessionRollIds((prev) => [...prev, ...savedRollIds.filter((id) => !prev.includes(id))]);
    setSuccessMessage(t('toast.allRollsSaved', { count: savedCount }));
    clearSuccessLater(5000);
    setLastSavedPrintInput(lastPrintInput);
    setCatL1Id('');
    setCatL2Id('');
    setCatL3Id('');
    setCatL4Id('');
    setName('');
    resetEntryFieldsForNextRoll();
    setLotNumber('');
    setSaving(false);

    // إنشاء مادة جديدة (بلا عملية إدخال ولا استلام مصنعية): ينتهي المسار بإرسالية قابلة للطباعة بالأتواب المضافة.
    if (!intakeOperationId && !isReceipt && savedRollIds.length > 0) {
      try {
        let soldInv: string | null = null;
        if (soldLines.length > 0 && saleCustomerId) {
          soldInv = (await createDraftSaleFromRolls({ customerId: saleCustomerId, rolls: soldLines })).invoiceNo;
        }
        const soldIdSet = new Set(soldLines.map((l) => l.rollId));
        const slipRollIds = savedRollIds.filter((id) => !soldIdSet.has(id));
        if (!slipRollIds.length) {
          setSuccessMessage(`تم إنشاء الأتواب — مسودة بيع ${soldInv} بانتظار التسعير والاعتماد`);
          setTimeout(() => navigate('/invoices/sales'), 1500);
          return;
        }
        const slip = await createItemCreationSlip(slipRollIds, movementDate || undefined);
        setSuccessMessage(t('toast.itemCreationSlip', { defaultValue: 'تم إنشاء الأتواب — إرسالية {{slipNo}} جاهزة للطباعة', slipNo: slip.slipNo }));
        setTimeout(() => navigate(`/inventory/intake-dispatch-slips?print=${slip.id}`), 1200);
      } catch {
        /* الأتواب محفوظة؛ تعذّر إنشاء الإرسالية فقط */
        setSaveError(t('errors.itemCreationSlipFailed', { defaultValue: 'حُفظت الأتواب لكن تعذّر إنشاء الإرسالية' }));
      }
    }

    if (intakeOperationId && savedCount > 0) {
      setFinalizing(true);
      try {
        const salePayload = soldLines.length > 0 ? { customerId: saleCustomerId, lines: soldLines } : undefined;
        const result = await finalizeIntakeOperation(intakeOperationId, salePayload);
        showFinalizeResult(result);
      } catch (error) {
        setSaveError(
          error instanceof ApiRequestError ? error.message : t('intakeContext.finalizeFailed'),
        );
      } finally {
        setFinalizing(false);
      }
    }
  };

  const showFinalizeResult = (result: Awaited<ReturnType<typeof finalizeIntakeOperation>>) => {
    if (result.externalJob) {
      setSuccessMessage(t('intakeContext.finalizedProcessing', { jobNo: result.externalJob.jobNo }));
      setTimeout(() => navigate(`/purchases/external-jobs/${result.externalJob!.id}`), 1500);
    } else if (result.salesInvoice && result.dispatchSlip) {
      setSuccessMessage(t('intakeContext.finalizedSaleAndSlip', {
        invoiceNo: result.salesInvoice.invoiceNo, slipNo: result.dispatchSlip.slipNo,
      }));
      setTimeout(() => navigate('/invoices/sales'), 1500);
    } else if (result.salesInvoice) {
      setSuccessMessage(t('intakeContext.finalizedSale', { invoiceNo: result.salesInvoice.invoiceNo }));
      setTimeout(() => navigate('/invoices/sales'), 1500);
    } else if (result.dispatchSlip) {
      setSuccessMessage(t('intakeContext.finalizedSlip', { slipNo: result.dispatchSlip.slipNo }));
      setTimeout(() => navigate('/inventory/intake-dispatch-slips'), 1500);
    } else if (result.returnInvoice) {
      setSuccessMessage(t('intakeContext.finalizedReturn', { returnNo: result.returnInvoice.returnNo }));
      // مستخدم المخزن لا يملك شاشة المرتجعات: يعود لقائمة عمليات الإدخال بدل صفحة «ليست لديك صلاحية».
      void fetchMe().catch(() => null).then((me) => {
        const target = canAccessRoute(me, '/invoices/returns') ? '/invoices/returns' : '/purchases/intake-operations';
        setTimeout(() => navigate(target), 1500);
      });
    }
  };

  // إنهاء عملية إدخال مسودة أُدخلت أتوابها سابقاً (فشل الإنهاء التلقائي أو أُغلقت الصفحة): تُحفظ كمسودة للمحاسب.
  const handleFinalizeExisting = async () => {
    if (!intakeOperationId) return;
    setFinalizing(true);
    setSaveError('');
    try {
      showFinalizeResult(await finalizeIntakeOperation(intakeOperationId));
    } catch (error) {
      setSaveError(error instanceof ApiRequestError ? error.message : t('intakeContext.finalizeFailed'));
    } finally {
      setFinalizing(false);
    }
  };

  const handleEditDraft = (localId: string) => {
    const draft = draftRolls.find((d) => d.localId === localId);
    if (!draft) return;
    setCatL1Id(draft.catL1Id);
    setCatL2Id(draft.catL2Id);
    setCatL3Id(draft.catL3Id);
    setCatL4Id(draft.catL4Id);
    setName(draft.name);
    setBarcode(draft.barcode);
    setLotNumber(draft.lotNumber);
    setLengthType(draft.lengthType);
    setLength(draft.length);
    setRollWidth(draft.rollWidth);
    setWidthUnit(draft.widthUnit);
    setWeightMultiplier(draft.weightMultiplier);
    manualWeightRef.current = draft.weight > 0;
    setQtyBasis(draft.byWeight ? 'weight' : 'length');
    setWeight(draft.weight);
    setCostPrice(draft.costPrice);
    setSellingPrice(draft.sellingPrice);
    setImageUrl(draft.imageUrl);
    setWarehouseId(draft.warehouseId);
    if (draft.receipt) {
      setRItemId(draft.receipt.itemId); setRColorName(draft.receipt.colorName); setRColorCode(draft.receipt.colorCode);
      setRDefective(draft.receipt.defective); setRDefectReason(draft.receipt.defectReason);
      setRResponsible(draft.receipt.responsibleParty); setRLineNotes(draft.receipt.notes);
    }
    setEditingDraftId(localId);
    setInsertAfterLocalId(null);
    setSaveError('');
    (qtyBasis === 'weight' ? document.getElementById('weight') : lengthInputRef.current)?.focus();
  };

  const handleDeleteDraft = (localId: string) => {
    draftRollsRef.current = draftRollsRef.current.filter((d) => d.localId !== localId);
    serverNextBarcodeRef.current = null;
    setDraftRolls((prev) => prev.filter((d) => d.localId !== localId));
    if (editingDraftId === localId) setEditingDraftId(null);
    if (insertAfterLocalId === localId) setInsertAfterLocalId(null);
  };

  const handleMoveDraftUp = (localId: string) => {
    const next = moveRollById(draftRollsRef.current, localId, 'up');
    draftRollsRef.current = next;
    setDraftRolls(next);
  };

  const handleMoveDraftDown = (localId: string) => {
    const next = moveRollById(draftRollsRef.current, localId, 'down');
    draftRollsRef.current = next;
    setDraftRolls(next);
  };

  const handleInsertAfterDraft = (localId: string) => {
    setEditingDraftId(null);
    setInsertAfterLocalId((cur) => (cur === localId ? null : localId));
    setSaveError('');
    (qtyBasis === 'weight' ? document.getElementById('weight') : lengthInputRef.current)?.focus();
  };

  const handleToggleForSale = (localId: string) => {
    setDraftRolls((prev) => prev.map((d) => (d.localId === localId ? { ...d, forSale: !d.forSale } : d)));
  };

  const handleToggleAllForSale = () => {
    setDraftRolls((prev) => {
      const allSelected = prev.length > 0 && prev.every((d) => d.forSale);
      return prev.map((d) => ({ ...d, forSale: !allSelected }));
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      handleSave();
    }
  };

  const enterToNext = (e: React.KeyboardEvent, nextId: string) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      document.getElementById(nextId)?.focus();
    }
  };

  const handleImageChange = (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = () => {
      setImageUrl(typeof reader.result === 'string' ? reader.result : '');
    };
    reader.readAsDataURL(file);
  };

  const l3Node = catL3Id ? findCategoryById(categoryApiTree, catL3Id) : null;
  const l4Node = catL4Id ? findCategoryById(categoryApiTree, catL4Id) : null;
  const swatchColor = (() => {
    const l4Code = l4Node?.code?.trim() ?? '';
    if (/^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/.test(l4Code) && !isPlaceholderColorCode(l4Code)) return l4Code;
    const label = l3Node?.name?.trim() || l4Node?.name?.trim() || '';
    if (!label) return '#e5e7eb';
    let hash = 0;
    for (let i = 0; i < label.length; i += 1) {
      hash = label.charCodeAt(i) + ((hash << 5) - hash);
    }
    return `hsl(${Math.abs(hash) % 360}, 55%, 45%)`;
  })();

  return (
    <div className="max-w-5xl mx-auto space-y-4 pb-24" dir="rtl">
      {savedDoc && (
        <div className="fixed bottom-4 right-4 z-[60] flex items-center gap-3 rounded-xl border border-emerald-300 bg-emerald-50 p-3 shadow-2xl" dir="rtl"><span className="text-sm font-bold text-emerald-900">تم حفظ المستند {savedDoc.no}</span><button type="button" data-testid="open-saved-doc" onClick={() => navigate(savedDoc.path)} className="rounded-lg bg-emerald-700 px-4 py-1.5 text-sm font-bold text-white">فتح المستند</button><button type="button" aria-label="إغلاق" onClick={() => setSavedDoc(null)} className="text-emerald-800">×</button></div>
      )}
      {saveError && (
        <div ref={errRef} role="alert" data-testid="save-error" className="fixed bottom-4 inset-x-0 mx-auto max-w-3xl z-[60] bg-rose-50 text-rose-700 p-4 rounded-xl border border-rose-300 font-bold text-center shadow-2xl space-y-2" dir="rtl">
          <button type="button" aria-label="إغلاق" onClick={() => setSaveError('')} className="absolute left-3 top-2 text-rose-700">×</button>
          <div>{saveError}</div>
          {conflictBarcodes.length > 0 && (
            <button type="button" data-testid="reassign-conflicts" onClick={() => void reassignConflicts()} className="rounded-lg bg-rose-600 px-4 py-1.5 text-white">تخصيص أرقام جديدة للأتواب المتعارضة ({conflictBarcodes.length}) فقط</button>
          )}
          {pendingSale && (
            <button type="button" data-testid="retry-sale" disabled={saving} onClick={() => void retryPendingSale()} className="rounded-lg bg-indigo-600 px-4 py-1.5 text-white disabled:opacity-50">إعادة محاولة إنشاء فاتورة البيع</button>
          )}
        </div>
      )}
      <div className="flex flex-wrap justify-between items-center gap-3">
        <div className="flex items-center gap-3">
          <button onClick={() => navigate(-1)} aria-label="رجوع" className="p-2 bg-white border border-[#E5E3EB] rounded-lg text-slate-600 hover:bg-[#F8F8FA] transition">
            <ArrowRight className="w-4 h-4" />
          </button>
          <div>
            <h2 className="text-lg sm:text-xl font-black text-[#242333]">{isLegacy ? 'استلام مصنعية من البرنامج القديم' : isReceipt ? tj('receiptScreen.title', { no: receipt?.data.job.job_no ?? '' }) : t('page.title')}</h2>
            <p className="hidden sm:block text-xs text-slate-500 mt-0.5">{isLegacy ? 'نفس شاشة إدخال الأتواب — بلا إرسالية سابقة ولا خصم من المخزون الحالي' : isReceipt ? tj('receiptScreen.subtitle') : t('page.subtitle')}</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Link
            to="/purchases/intake-operations"
            data-testid="intake-log-link"
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#E5E3EB] bg-white px-3 py-1.5 text-xs sm:text-sm font-bold text-[#242333] hover:bg-[#F8F8FA] transition"
          >
            <ClipboardList className="h-4 w-4 text-[#54349A]" />
            <span>سجل عمليات IN</span>
          </Link>
          <button
            type="button"
            onClick={() => navigate(isLegacy ? '/purchases/external-jobs' : isReceipt ? `/purchases/external-jobs/${receiptJobId}` : '/inventory')}
            className="bg-white border border-[#E5E3EB] text-slate-700 px-3 py-1.5 text-xs sm:text-sm rounded-lg hover:bg-[#F8F8FA] transition font-bold"
          >
            {t('page.cancel')}
          </button>
          {(isLegacy || isReceipt) && (
            <label className="flex items-center gap-2 rounded-lg border border-[#E5E3EB] bg-white px-3 py-1.5 text-xs font-bold text-[#242333]">
              <input type="checkbox" checked={autoStickers} onChange={(e) => toggleAutoStickers(e.target.checked)} className="accent-[#54349A]" />
              طباعة الستيكرات تلقائياً
            </label>
          )}
        </div>
      </div>

      {intakeOperation && (
        <div
          data-testid="intake-pinned-header"
          data-expanded={pinnedHeaderExpanded ? '1' : '0'}
          className="sticky top-[62px] z-20 rounded-xl border border-[#54349A]/25 bg-white/95 backdrop-blur px-3.5 py-2 shadow-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2 text-xs min-w-0">
              <span className="inline-flex items-center gap-1 rounded-md bg-[#54349A] px-2 py-0.5 font-mono text-[11px] font-black text-white shrink-0">
                <Lock className="h-3 w-3" />
                <bdi dir="ltr">{intakeOperation.order_no}</bdi>
              </span>
              <span className="rounded-md border border-[#54349A]/20 bg-[#54349A]/[0.06] px-2 py-0.5 text-[11px] font-bold text-[#54349A] shrink-0">
                {t(`intakeContext.action.${intakeOperation.action_type}`)}
              </span>
              <span className="font-bold text-[#242333] truncate max-w-[160px] sm:max-w-none" data-testid="intake-pinned-party">
                {intakeMeta?.party_name ?? '—'}
              </span>
              {!pinnedHeaderExpanded && (
                <>
                  <span className="hidden sm:inline text-slate-300">·</span>
                  <span className="hidden sm:inline text-slate-600 truncate">
                    {intakeMeta?.warehouse_name ?? activeWarehouses.find((w) => w.id === intakeOperation.warehouse_id)?.name ?? '—'}
                  </span>
                </>
              )}
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              {intakeOperation.status === 'DRAFT' && (intakeOperation.rolls_count ?? 0) > 0 && pinnedHeaderExpanded && (
                <>
                  <span className="hidden md:inline rounded-md border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-bold text-amber-800">
                    {t('intakeContext.pendingFinalize', { count: intakeOperation.rolls_count })}
                  </span>
                  <Link
                    to={`/purchases/intake-operations/${intakeOperation.id}`}
                    className="rounded-lg border border-[#E5E3EB] bg-white px-2.5 py-1 text-[11px] font-bold text-[#54349A] hover:bg-[#F8F8FA]"
                    data-testid="intake-review-link"
                  >
                    مراجعة الأتواب
                  </Link>
                  <button
                    type="button"
                    data-testid="intake-finalize-existing"
                    onClick={() => void handleFinalizeExisting()}
                    disabled={finalizing || saving}
                    className="rounded-lg border border-[#54349A] bg-[#54349A]/10 px-2.5 py-1 text-[11px] font-bold text-[#54349A] hover:bg-[#54349A]/15 disabled:opacity-50"
                  >
                    {finalizing ? t('intakeContext.finalizing') : t('intakeContext.finalizeExisting')}
                  </button>
                </>
              )}
              <button
                type="button"
                data-testid="toggle-pinned-header"
                aria-expanded={pinnedHeaderExpanded}
                onClick={() => setPinnedHeaderExpanded((v) => !v)}
                className="inline-flex items-center gap-1 rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-2 py-1 text-[11px] font-bold text-[#54349A] hover:bg-[#54349A]/[0.06] transition"
              >
                <span>{pinnedHeaderExpanded ? 'طيّ' : 'تفاصيل'}</span>
                {pinnedHeaderExpanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
              </button>
            </div>
          </div>

          {pinnedHeaderExpanded && (
            <div className="mt-2 grid grid-cols-2 sm:grid-cols-4 gap-2 text-xs">
              <div className="rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-1.5">
                <div className="text-[10px] font-medium text-slate-500">نوع العملية</div>
                <div className="font-bold text-[#242333] truncate">{t(`intakeContext.action.${intakeOperation.action_type}`)}</div>
              </div>
              <div className="rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-1.5">
                <div className="text-[10px] font-medium text-slate-500">
                  {intakeOperation.action_type === 'RETURN' ? 'الجهة (عميل)' : 'الجهة (مورد)'}
                </div>
                <div className="font-bold text-[#242333] truncate">
                  {intakeMeta?.party_name ?? '—'}
                </div>
              </div>
              <div className="rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-1.5">
                <div className="text-[10px] font-medium text-slate-500">المستودع</div>
                <div className="font-bold text-[#242333] truncate" data-testid="intake-pinned-warehouse">
                  {intakeMeta?.warehouse_name ?? activeWarehouses.find((w) => w.id === intakeOperation.warehouse_id)?.name ?? '—'}
                </div>
              </div>
              <div className="rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-1.5">
                <div className="text-[10px] font-medium text-slate-500">تاريخ الحركة</div>
                <div className="font-mono font-bold text-[#242333] tabular-nums" data-testid="intake-pinned-date">
                  <bdi dir="ltr">{(intakeMeta?.movement_date ?? intakeOperation.created_at).slice(0, 10)}</bdi>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {!isEditMode && (
        <EntryTotals
          permanent
          collapsible
          defaultExpanded={isDesktopInit}
          label={intakeOperation ? `ملخص ${intakeOperation.order_no}` : 'ملخص الدفعة'}
          rolls={draftStats.rolls}
          meterRolls={draftStats.meterRolls}
          kgRolls={draftStats.kgRolls}
          meters={draftStats.meters}
          kg={draftStats.kgOnlyQty}
          actualKg={draftStats.actualKg}
          gsmNote={draftStats.gsmNote}
        />
      )}

      {saleCapable && draftRolls.some((d) => d.forSale) && (
        <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 space-y-2">
          <p className="text-sm font-bold text-emerald-900">{t('intakeContext.saleSectionTitle')}</p>
          <label className="block max-w-sm">
            <span className="text-xs font-bold text-emerald-700">{t('intakeContext.saleCustomerLabel')}</span>
            <SmartPartySearch options={saleCustomers} selectedId={saleCustomerId} onSelect={(id: string) => { setSaleCustomerId(id); }} placeholder={t('intakeContext.chooseSaleCustomer')} className="min-w-[180px]" />
          </label>
        </div>
      )}

      {isReceipt && (() => {
        const rLines = (receipt?.data?.lines ?? []) as Array<{ sent_entry_basis?: string; entry_basis?: string }>;
        const isReceiptKg = (receipt?.data?.job as { qty_unit?: string } | undefined)?.qty_unit === 'KG'
          || (rLines.length > 0 && rLines.every((l) => l.sent_entry_basis === 'WEIGHT' || l.entry_basis === 'WEIGHT'));
        const sentOnly = receipt ? receipt.data.lines.reduce((n, l) => n + Number(l.sent_length_m), 0) : 0;
        const prevReceived = receipt ? receipt.data.lines.reduce((n, l) => n + Number(l.returned_m), 0) : 0;
        const existingExcess = receipt ? receipt.data.lines.reduce((n, l) => n + Number(l.excess_m), 0) : 0;
        const projectedOver = Math.max(0, draftMeters - receiptRemaining);
        const totalProjectedExcess = existingExcess + projectedOver;
        const remAfterDraft = Math.max(0, receiptRemaining - draftMeters);
        const showExcess = projectedOver > 0.0005 || (remAfterDraft <= 0.0005 && totalProjectedExcess > 0.0005);
        return (
        <div className="space-y-4 rounded-xl border border-indigo-200 bg-indigo-50/60 p-4">
          {!isLegacy && <div className="grid grid-cols-3 gap-2 rounded-lg border bg-white p-3 text-center text-sm" data-testid="receipt-summary-card">
            <div><div className="text-xs text-slate-500">{isReceiptKg ? 'إجمالي المرسل (كغ)' : tj('lifecycle.totalSent')}</div><b>{receipt ? sentOnly.toFixed(3) : '—'}</b></div>
            <div><div className="text-xs text-slate-500">{isReceiptKg ? 'إجمالي المستلم (كغ)' : tj('lifecycle.totalReceived')}</div><b>{receipt ? prevReceived.toFixed(3) : '—'}</b></div>
            {showExcess ? (
              <div data-testid="receipt-summary-excess">
                <div className="text-xs font-bold text-amber-800">{isReceiptKg ? 'زيادة (كغ)' : 'زيادة'}</div>
                <b className="text-amber-700" dir="ltr">+{totalProjectedExcess.toFixed(3)}</b>
              </div>
            ) : (
              <div><div className="text-xs text-slate-500">{isReceiptKg ? 'المتبقي (كغ)' : tj('lifecycle.totalRemaining')}</div><b className="text-amber-700">{remAfterDraft.toFixed(3)}</b></div>
            )}
          </div>}
          {overReceiptPrompt && (
            <OverReceiptConfirmModal
              details={overReceiptPrompt.details}
              userRole={priceUser?.role}
              busy={saving}
              errorMessage={overReceiptPrompt.errorMessage}
              onConfirm={(confirmation) => void handleFinalSave(confirmation)}
              onCancel={() => setOverReceiptPrompt(null)}
            />
          )}
          {receiptStep === 1 ? (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
                <label className="text-sm font-bold text-slate-700">{tj('lifecycle.warehouse')}
                  <select className="mt-1 w-full rounded-lg border border-slate-300 bg-white p-3" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
                    <option value="">{tj('lifecycle.chooseWarehouse')}</option>
                    {activeWarehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                  </select>
                </label>
                <label className="text-sm font-bold text-slate-700">نوع القماش
                  <select className="mt-1 w-full rounded-lg border border-slate-300 bg-white p-3" value={entryStage} onChange={(e) => setEntryStage(e.target.value as '' | 'RAW' | 'FINISHED')}>
                    <option value="">تلقائي حسب نوع المستودع</option>
                    <option value="RAW">خام</option>
                    <option value="FINISHED">جاهز</option>
                  </select>
                </label>
                <label className="text-sm font-bold text-slate-700">{tj('lifecycle.location')}
                  <select className="mt-1 w-full rounded-lg border border-slate-300 bg-white p-3" value={locationId} onChange={(e) => setLocationId(e.target.value)}>
                    <option value="">{tj('lifecycle.noLocation')}</option>
                    {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                  </select>
                </label>
                <label className="text-sm font-bold text-slate-700">{tj('lifecycle.dyePaper')}
                  <input className="mt-1 w-full rounded-lg border border-slate-300 bg-white p-3" value={dyePaper} onChange={(e) => setDyePaper(e.target.value)} />
                </label>
                <label className="text-sm font-bold text-slate-700">تاريخ الحركة
                  <input type="date" className="mt-1 w-full rounded-lg border border-slate-300 bg-white p-3" value={movementDate} max={new Date().toISOString().slice(0, 10)} onChange={(e) => setMovementDate(e.target.value)} />
                </label>
              </div>
              {isLegacy && (
                <div className="space-y-3 rounded-lg border bg-white p-3">
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <label className="text-sm font-bold text-slate-700">المورد *
                      <SmartPartySearch options={legacySuppliers} selectedId={legacySupplierId} onSelect={(id: string) => { setLegacySupplierId(id); }} placeholder={"— اختر —"} className="min-w-[180px]" />
                    </label>
                    <label className="text-sm font-bold text-slate-700">رقم ورقة الإرسال القديمة (اختياري)
                      <input className="mt-1 w-full rounded-lg border border-slate-300 bg-white p-3" value={legacyDispatchNo} onChange={(e) => setLegacyDispatchNo(e.target.value)} />
                    </label>
                    <label className="text-sm font-bold text-slate-700">حالة الفوترة السابقة
                      <select className="mt-1 w-full rounded-lg border border-slate-300 bg-white p-3" value={legacyBilling} onChange={(e) => setLegacyBilling(e.target.value)}>
                        <option value="UNKNOWN">غير معروفة (تُراجع قبل الفوترة)</option>
                        <option value="UNBILLED">غير مفوترة</option>
                        <option value="PARTIAL">مفوترة جزئياً</option>
                        <option value="FULL">مفوترة بالكامل (تُستبعد من الفوترة)</option>
                      </select>
                    </label>
                  </div>
                  <input className="w-full rounded-lg border border-slate-300 bg-white p-2 text-sm" placeholder="ملاحظة الفوترة السابقة" value={legacyBillingNote} onChange={(e) => setLegacyBillingNote(e.target.value)} />
                  <div>
                    <div className="mb-1 text-sm font-bold">الخدمات المنفذة (من خدمات المورد) *</div>
                    {legacySupplierId && !legacyServices.length
                      ? <p className="text-sm text-rose-700">لا خدمات مرتبطة بهذا المورد. اربطها من <Link className="underline" to={`/suppliers/${legacySupplierId}/external`}>ملف المورد</Link>.</p>
                      : <div className="flex flex-wrap gap-2">{legacyServices.map((sv) => (
                        <label key={sv.service_id} className={`flex items-center gap-1 rounded-full border px-3 py-1 text-sm ${legacyServiceIds.includes(sv.service_id) ? 'border-indigo-500 bg-indigo-50 font-bold' : ''}`}>
                          <input type="checkbox" checked={legacyServiceIds.includes(sv.service_id)} onChange={(e) => setLegacyServiceIds((a) => (e.target.checked ? [...a, sv.service_id] : a.filter((x) => x !== sv.service_id)))} /> {sv.name}
                        </label>))}</div>}
                    {legacySupplierId && (
                      <div className="mt-2 space-y-1">
                        <div className="text-xs font-bold text-slate-600">خدمة غير مصنّفة؟ اكتبها هنا — تُقيَّد في دليل الخدمات وتُربط بهذه المصبغة</div>
                        <div className="flex gap-2">
                          <input className="min-w-40 flex-1 rounded-lg border border-slate-300 bg-white p-2 text-sm" placeholder="اسم الخدمة" value={legacyTypedInput} onChange={(e) => setLegacyTypedInput(e.target.value)} />
                          <button type="button" disabled={!legacyTypedInput.trim()} className="rounded-lg bg-indigo-700 px-3 py-1 text-sm font-bold text-white disabled:opacity-40"
                            onClick={() => { const v = legacyTypedInput.trim(); if (v && !legacyTypedServices.includes(v)) setLegacyTypedServices((a) => [...a, v]); setLegacyTypedInput(''); }}>إضافة</button>
                        </div>
                        {legacyTypedServices.length > 0 && <div className="flex flex-wrap gap-2">{legacyTypedServices.map((n) => (
                          <span key={n} className="flex items-center gap-1 rounded-full border border-amber-400 bg-amber-50 px-3 py-1 text-sm font-bold">{n}
                            <button type="button" aria-label="إزالة" className="text-rose-600" onClick={() => setLegacyTypedServices((a) => a.filter((x) => x !== n))}>×</button></span>))}</div>}
                      </div>
                    )}
                  </div>
                </div>
              )}
              <button type="button" disabled={!warehouseId || !dyePaper.trim() || !legacyStep1Ok} onClick={() => setReceiptStep(2)}
                className="rounded-lg bg-indigo-700 px-5 py-2 font-bold text-white disabled:opacity-40">{tj('lifecycle.continueToRolls')}</button>
              {(!warehouseId || !dyePaper.trim() || !legacyStep1Ok) && <p className="text-xs text-amber-700">{tj('lifecycle.step1Hint')}</p>}
            </>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-white p-2 text-sm">
              <span>{activeWarehouses.find((w) => w.id === warehouseId)?.name}{locationId ? ` / ${locations.find((l) => l.id === locationId)?.name ?? ''}` : ''} — {tj('lifecycle.dyePaper')}: <b>{dyePaper}</b></span>
              <button type="button" className="font-bold text-indigo-700" onClick={() => setReceiptStep(1)}>{tj('lifecycle.editHeader')}</button>
            </div>
          )}
        </div>
        );
      })()}

      {!(isReceipt && receiptStep === 1) && <>
      <div className="bg-white rounded-xl border border-[#E5E3EB] shadow-xs overflow-hidden">
        <div className="px-4 py-3 sm:px-6 sm:py-4 border-b border-[#E5E3EB] flex items-center gap-2 bg-[#F8F8FA]">
           <FileText className="w-4 h-4 sm:w-5 sm:h-5 text-[#54349A]" />
           <h3 className="font-bold text-[#242333] text-sm sm:text-base">{t('page.dataSectionTitle')}</h3>
        </div>
        
        <div className="p-4 sm:p-6 lg:p-8">
          <div className="flex flex-col lg:flex-row gap-6 lg:gap-8">
            
            {/* Right Side Cards (RTL) / Quick inputs */}
            <div className="lg:w-1/3 flex flex-col gap-4 sm:gap-6 order-1">
              <div className="space-y-1.5">
                <div className="flex items-center gap-2 rounded-xl border border-[#E5E3EB] bg-white p-2 text-sm font-bold" role="group" aria-label="طريقة إدخال الكمية">
                  <span className="text-slate-500 px-1 text-xs">وحدة البيع</span>
                  <button
                    type="button"
                    disabled={lockedQtyBasis === 'weight'}
                    onClick={() => setQtyBasis('length')}
                    className={`flex-1 rounded-lg px-3 py-1.5 text-xs transition ${qtyBasis === 'length' ? 'bg-[#54349A] text-white' : 'bg-[#F8F8FA] text-slate-700 hover:bg-slate-100'} disabled:opacity-40 disabled:cursor-not-allowed`}
                  >
                    متر (طول)
                  </button>
                  <button
                    type="button"
                    disabled={lockedQtyBasis === 'length'}
                    onClick={() => { setQtyBasis('weight'); setLengthType('meter'); }}
                    className={`flex-1 rounded-lg px-3 py-1.5 text-xs transition ${qtyBasis === 'weight' ? 'bg-emerald-600 text-white' : 'bg-[#F8F8FA] text-slate-700 hover:bg-slate-100'} disabled:opacity-40 disabled:cursor-not-allowed`}
                  >
                    كيلو (وزن)
                  </button>
                </div>
                {lockedQtyBasis && (
                  <p data-testid="locked-unit-badge" className="inline-flex items-center gap-1 rounded-md border border-[#E5E3EB] bg-[#F8F8FA] px-2.5 py-1 text-[11px] font-bold text-[#54349A]">
                    <Lock className="h-3 w-3 shrink-0" />
                    <span>
                      وحدة البيع مثبّتة ({lockedQtyBasis === 'weight' ? 'كيلو — كغ' : 'متر — م'}) · {lockedQtyBasisReason}
                    </span>
                  </p>
                )}
              </div>
              {qtyBasis === 'weight' && <p className="-mt-3 rounded-lg bg-emerald-50 p-2 text-xs text-emerald-800">أدخل الوزن بالكيلو؛ كمية التوب هي الكيلوغرامات نفسها (لا أمتار ولا اشتقاق)، وسعر التكلفة للكيلو. العرض والوزن النوعي (gsm) معلومات للتوب فقط وليست معادلة.</p>}
              {/* الإدخال بالوزن: خانة المتر مخفية تماماً (الطول يُحسب تلقائياً ويظهر في الجدول) */}
              <div className={`bg-indigo-50 border-2 border-indigo-200 rounded-2xl p-6 shadow-sm ${qtyBasis === 'weight' ? 'hidden' : ''}`}>
                 <label className="block text-lg font-bold text-indigo-900 mb-4">{t('lengthCard.title', { unit: lengthType === 'yard' ? t('units.yard') : t('units.meter') })}</label>
                  <input 
                    id="length"
                    ref={lengthInputRef}
                    type="number" 
                    value={length}
                    readOnly={qtyBasis === 'weight'}
                    onChange={e => setLength(e.target.value === '' ? '' : Number(e.target.value))}
                    onKeyDown={handleKeyDown}
                    onWheel={e => e.currentTarget.blur()}
                    placeholder="0" 
                    className="w-full bg-white border border-indigo-300 rounded-xl focus:outline-none focus:ring-4 focus:ring-indigo-500/20 focus:border-indigo-500 transition shadow-sm font-mono text-center text-4xl py-6 font-black text-indigo-700" 
                    dir="ltr"
                    autoFocus
                  />
                  {lengthEquivalentText ? (
                    <div className="mt-3 text-center text-xs font-bold text-indigo-500">
                      {t('lengthCard.approxEquals', { value: lengthEquivalentText })}
                    </div>
                  ) : null}
              </div>

              {!isReceipt && <div className={`border-2 rounded-2xl p-4 shadow-sm flex items-center justify-between gap-4 transition-colors cursor-pointer select-none ${autoPrint ? 'bg-emerald-50 border-emerald-300' : 'bg-slate-50 border-slate-200'}`} onClick={() => setAutoPrint(!autoPrint)}>
                 <div className="flex flex-col">
                   <label className={`text-base font-bold cursor-pointer ${autoPrint ? 'text-emerald-800' : 'text-slate-600'}`}>{t('autoPrint.label')}</label>
                   <span className={`text-xs mt-1 ${autoPrint ? 'text-emerald-600' : 'text-slate-400'}`}>
                     {autoPrint
                       ? (settings?.silentLabelPrintingEnabled && settings?.defaultLabelPrinterName
                           ? t('autoPrint.silentNow', { printer: settings.defaultLabelPrinterName })
                           : t('autoPrint.willOpenDialog'))
                       : t('autoPrint.onSaveOrEnter')}
                   </span>
                 </div>
                 
                 {/* Toggle Switch */}
                 <button 
                   type="button"
                   className={`relative inline-flex h-8 w-14 shrink-0 cursor-pointer items-center justify-center rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 transition-colors ${autoPrint ? 'bg-emerald-500' : 'bg-slate-300'}`}
                   role="switch"
                   aria-checked={autoPrint}
                   onClick={(e) => { e.stopPropagation(); setAutoPrint(!autoPrint); }}
                 >
                   <span className="sr-only">{t('autoPrint.srToggle')}</span>
                   <span aria-hidden="true" className={`pointer-events-none absolute h-6 w-6 rounded-full bg-white shadow-md ring-0 transition-transform duration-200 ease-in-out ${autoPrint ? '-translate-x-3' : 'translate-x-3'}`} />
                 </button>
              </div>}

<div className="bg-emerald-50 border-2 border-emerald-200 rounded-2xl p-6 shadow-sm">
                  <label className="block text-lg font-bold text-emerald-900 mb-4">{t('weightCard.title')}</label>
                  <input 
                    id="weight"
                    type="number" 
                    value={weight}
                    onChange={e => {
                      manualWeightRef.current = e.target.value !== '';
                      setWeight(e.target.value === '' ? '' : Number(e.target.value));
                    }}
                    onKeyDown={handleKeyDown}
                    onWheel={e => e.currentTarget.blur()}
                    placeholder="0.00"
                    autoFocus={qtyBasis === 'weight'}
                    className="w-full bg-white border border-emerald-300 rounded-xl focus:outline-none focus:ring-4 focus:ring-emerald-500/20 focus:border-emerald-500 transition shadow-sm font-mono text-center text-3xl py-4 font-black text-emerald-700"
                    dir="ltr"
                  />
                  {qtyBasis === 'weight' && <p className="mt-2 text-center text-xs font-bold text-emerald-700">السعر يُحسب بالكيلوغرام (وليس بالمتر) · لا يُسجَّل متر لهذا التوب</p>}
               </div>

               <div className="bg-slate-50 border-2 border-slate-200 rounded-2xl p-4 shadow-sm flex items-center justify-between gap-4">
                  <label className="text-sm font-bold text-slate-700 whitespace-nowrap">{t('weightMultiplier.label')}</label>
                  <input 
                    id="weight-multiplier"
                    type="number" 
                    value={weightMultiplier}
                    onChange={e => {
                      userTouchedGsmRef.current = e.target.value !== '';
                      setWeightMultiplier(e.target.value === '' ? '' : Number(e.target.value));
                    }}
                    onKeyDown={handleKeyDown}
                    onWheel={e => e.currentTarget.blur()}
                    placeholder="150" 
                    step="0.01"
                    className="w-32 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-500 transition shadow-sm font-mono text-center text-xl font-bold py-2 text-slate-700" 
                    dir="ltr"
                  />
               </div>

               <CartelaSpecsNoticeBanner
                 matchResult={cartelaSpecsMatch}
                 activeReference={cartelaActiveRef}
                 currentGsm={weightMultiplier}
                 onPickCandidate={(cand) => {
                   pickCartelaSpecsCandidate(cand);
                   if (cand.widthCm && cand.widthCm > 0) {
                     setRollWidth(widthUnit === 'inch' ? Number((cand.widthCm / 2.54).toFixed(2)) : cand.widthCm);
                   }
                   if (cand.gsm && cand.gsm > 0) {
                     setWeightMultiplier(cand.gsm);
                   }
                 }}
               />

              <div className="bg-slate-50 p-4 rounded-xl border border-slate-200 text-sm text-slate-600 space-y-3">
                <p>💡 <b>{t('hint.tipLabel')}</b> {t('hint.bodyBeforeEnter')} <b>Enter</b> {t('hint.bodyAfterEnter')}</p>
                <label className="flex items-center gap-2 cursor-pointer select-none text-xs font-semibold text-slate-700">
                  <input
                    type="checkbox"
                    checked={retainEntryFields}
                    onChange={(e) => setRetainFieldsPersist(e.target.checked)}
                    className="w-3.5 h-3.5 rounded text-indigo-600"
                  />
                  {t('retainFields.label')}
                </label>
              </div>

              {!isEditMode && (
                <button
                  type="button"
                  onClick={handleSave}
                  className={`w-full py-3 rounded-xl font-bold text-sm border-2 transition shadow-sm ${
                    editingDraftId
                      ? 'bg-amber-50 border-amber-300 text-amber-800 hover:bg-amber-100'
                      : insertAfterLocalId
                        ? 'bg-violet-50 border-violet-300 text-violet-800 hover:bg-violet-100'
                        : 'bg-indigo-50 border-indigo-200 text-indigo-700 hover:bg-indigo-100'
                  }`}
                >
                  {editingDraftId
                    ? t('draftList.updateButton')
                    : insertAfterLocalId
                      ? `إضافة توب بعد #${draftRolls.findIndex((d) => d.localId === insertAfterLocalId) + 1}`
                      : t('draftList.addButton')}
                </button>
              )}

              {!isEditMode && editingDraftId && (
                <div className="bg-amber-50 border border-amber-200 text-amber-800 text-xs font-semibold rounded-lg p-3">
                  {t('draftList.editingBanner', {
                    index: draftRolls.findIndex((d) => d.localId === editingDraftId) + 1,
                    action: t('draftList.updateButton'),
                  })}
                </div>
              )}

              {!isEditMode && !editingDraftId && insertAfterLocalId && (() => {
                const targetIdx = draftRolls.findIndex((d) => d.localId === insertAfterLocalId);
                const targetRoll = targetIdx >= 0 ? draftRolls[targetIdx] : null;
                if (!targetRoll) return null;
                return (
                  <div
                    data-testid="insert-after-banner"
                    className="bg-violet-50 border border-violet-200 text-violet-900 text-xs font-semibold rounded-lg p-3 flex flex-wrap items-center justify-between gap-2"
                  >
                    <span>
                      سيُضاف التوب التالي بعد المسلسل <bdi dir="ltr" className="font-mono font-bold">#{targetIdx + 1}</bdi>
                      {targetRoll.barcode ? <> (<bdi dir="ltr" className="font-mono">{targetRoll.barcode}</bdi>)</> : null}
                    </span>
                    <button
                      type="button"
                      onClick={() => setInsertAfterLocalId(null)}
                      className="rounded-md border border-violet-300 bg-white px-2 py-0.5 text-[11px] font-bold text-violet-800 hover:bg-violet-100"
                    >
                      إلغاء
                    </button>
                  </div>
                );
              })()}

              {successMessage && (
                <div className="bg-emerald-100 text-emerald-800 p-4 rounded-xl border border-emerald-200 font-bold text-center animate-in fade-in slide-in-from-top-2 duration-300 shadow-sm space-y-3">
                  <div>{successMessage}</div>
                  {savedReceipt && (
                    <div data-testid="saved-receipt-links" className="flex flex-wrap items-center justify-center gap-2 text-sm">
                      {savedReceipt.slip && (
                        <Link to={`/inventory/intake-dispatch-slips?slip=${savedReceipt.slip.id}`} className="rounded-lg border border-emerald-300 bg-white px-4 py-2 text-emerald-800 hover:bg-emerald-50">
                          {tj('lifecycle.slipNo', { no: savedReceipt.slip.slip_no })}
                        </Link>
                      )}
                      <Link to={`/purchases/external-jobs/${savedReceipt.jobId}`} className="rounded-lg border border-emerald-300 bg-white px-4 py-2 text-emerald-800 hover:bg-emerald-50">{tj('lifecycle.backToJob')}</Link>
                    </div>
                  )}
                  {lastSavedPrintInput && (
                    <button
                      type="button"
                      onClick={() => printLabel(lastSavedPrintInput)}
                      className="mx-auto bg-white border border-emerald-300 text-emerald-700 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-emerald-50 transition shadow-sm text-sm"
                    >
                      <Printer className="w-4 h-4" />
                      <span>{t('printNow.label')}</span>
                    </button>
                  )}
                </div>
              )}

              <PrintRollsBar rollIds={sessionRollIds} onDismiss={() => setSessionRollIds([])} />
              {legacyDoneSupplier && (
                <button type="button" onClick={() => navigate(`/suppliers/${legacyDoneSupplier}/external`)} className="mx-auto block rounded-lg bg-slate-800 px-5 py-2 text-sm font-bold text-white">العودة لملف المورد</button>
              )}


              {printWarning && (
                <div className="bg-amber-50 text-amber-900 p-4 rounded-xl border border-amber-200 text-sm font-medium text-center shadow-sm">
                  {printWarning}
                </div>
              )}
            </div>

            {/* Form Fields Side — شبكة عمودين كما التصميم المعتمد */}
            <div className="lg:w-2/3 p-6 sm:p-8 order-2">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              
              <div className="space-y-3">
                <label className="block text-sm font-bold text-slate-700">{t('form.barcodeLabel')}</label>
                <div className="flex gap-2">
                  <div className="relative flex-1">
                    <div className="absolute inset-y-0 right-0 flex items-center pr-3 pointer-events-none">
                      <ScanLine className="w-5 h-5 text-slate-400" />
                    </div>
                    <input 
                      id="barcode"
                      type="text" 
                      value={barcode}
                      onChange={e => setBarcode(normalizeSevenDigitBarcode(e.target.value))}
                      maxLength={7}
                      inputMode="numeric"
                      onKeyDown={e => enterToNext(e, 'lot-number')}
                      placeholder={t('form.barcodePlaceholder')} 
                      className="w-full pr-10 pl-4 py-3 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 transition shadow-sm font-mono text-left" 
                      dir="ltr"
                    />
                  </div>
                  <button 
                    onClick={() => void generateBarcode()}
                    type="button"
                    className="px-4 py-2 bg-slate-100 text-slate-700 font-bold border border-slate-300 rounded-lg hover:bg-slate-200 transition whitespace-nowrap shadow-sm text-sm"
                    title={t('form.generateBarcodeTitle')}
                  >
                    {t('form.generate')}
                  </button>
                </div>
              </div>

              <div className="space-y-3">
                <label className="block text-sm font-bold text-slate-700">{t('form.lotLabel')}</label>
                <input
                  id="lot-number"
                  type="text"
                  value={lotNumber}
                  onChange={e => { retainedLotRef.current = ''; setLotNumber(e.target.value); }}
                  onKeyDown={e => enterToNext(e, 'warehouse')}
                  placeholder={t('form.lotPlaceholder')}
                  className="w-full p-3 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 transition shadow-sm font-mono text-left"
                  dir="ltr"
                />
              </div>

              <div className="space-y-3">
                <label className="block text-sm font-bold text-slate-700">{t('form.warehouseLabel')}</label>
                <select
                  id="warehouse"
                  onKeyDown={e => enterToNext(e, "name")}
                  value={warehouseId}
                  onChange={e => setWarehouseId(e.target.value)}
                  disabled={Boolean(intakeOperation) || isReceipt}
                  className="w-full p-3 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 transition shadow-sm disabled:opacity-60 disabled:cursor-not-allowed"
                >
                  {activeWarehouses.length === 0 && <option value="" disabled>{t('form.noActiveWarehouseOption')}</option>}
                  {activeWarehouses.map(wh => (
                    <option key={wh.id} value={wh.id}>{wh.name} ({wh.location})</option>
                  ))}
                </select>
                {intakeOperation && (
                  <p className="text-xs text-indigo-700">{t('intakeContext.warehouseLocked')}</p>
                )}
              </div>

              <div className="space-y-3">
                <label className="block text-sm font-bold text-slate-700">نوع القماش</label>
                <select
                  value={entryStage}
                  onChange={e => setEntryStage(e.target.value as '' | 'RAW' | 'FINISHED')}
                  className="w-full p-3 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 shadow-sm"
                  data-testid="entry-stage"
                >
                  <option value="">تلقائي حسب نوع المستودع</option>
                  <option value="RAW">خام</option>
                  <option value="FINISHED">جاهز</option>
                </select>
                <p className="text-xs text-slate-500">يُستخدم تصنيف هذا النوع فقط؛ اختيار نوع يخالف المستودع يتطلب تأكيداً.</p>
              </div>

              <div className="space-y-3 md:col-span-2">
                <label className="block text-sm font-bold text-slate-700">{t('form.materialNameLabel')}</label>
                  <input 
                    id="name"
                    onKeyDown={e => enterToNext(e, "fabric-code")}
                    type="text" 
                    value={name}
                    onChange={e => handleMaterialNameChange(e.target.value)}
                    placeholder={t('form.materialNamePlaceholder')} 
                    className="w-full p-3 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 transition shadow-sm" 
                  />
                  {!isEditMode && existingClass && (
                    <p className="text-xs font-bold text-slate-500">
                      التصنيف الحالي لهذا الكود (يُستخدم تلقائياً): {SEASON_LABELS[existingClass.season]}{existingClass.patternName ? ` · ${existingClass.patternName}` : ''}
                    </p>
                  )}
                  {!isEditMode && !existingClass && (
                    <label className="flex items-center gap-2 text-xs font-bold text-slate-600">
                      الموسم (للتعريف الجديد فقط)
                      <select value={newItemSeason} onChange={(e) => setNewItemSeason(e.target.value as FabricSeason)}
                        className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs">
                        {SEASON_ORDER.map((s) => <option key={s} value={s}>{SEASON_LABELS[s]}</option>)}
                      </select>
                      <span className="mr-2">النمط</span>
                      <select value={newItemPatternId ?? ''} onChange={(e) => setNewItemPatternId(e.target.value || null)}
                        className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs">
                        <option value="">غير مصنف</option>
                        {fabricPatterns.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                      </select>
                    </label>
                  )}
                  {!isEditMode && name.trim() && !catL1Id && materialNameSuggestions.length > 0 ? (
                    <div className="rounded-lg border border-indigo-100 bg-indigo-50/60 p-2 space-y-1">
                      {materialNameSuggestions.map((category) => (
                        <button
                          key={category.id}
                          type="button"
                          onClick={() => selectMaterialName(category)}
                          className="w-full text-right px-3 py-2 rounded-md bg-white hover:bg-indigo-50 border border-slate-100 text-sm font-bold text-slate-800"
                        >
                          {category.name}
                        </button>
                      ))}
                    </div>
                  ) : null}
                  {!isEditMode && name.trim() && !catL1Id ? (
                    <p className="text-xs text-amber-700">
                      {t('form.chooseFromSuggestionsHint')}
                    </p>
                  ) : null}
                  {!isEditMode && catL1Id ? (
                    <p className="text-xs text-emerald-700 font-bold">
                      {t('form.linkedToTreeHint')}
                    </p>
                  ) : null}
                </div>

              {!isEditMode && (
                <>
                  {treeLoadErr ? (
                    <p className="text-xs text-rose-600 md:col-span-2">{treeLoadErr}</p>
                  ) : null}
                  {!treeLoading && categoryApiTree.length === 0 ? (
                    <p className="text-xs text-amber-800 md:col-span-2">
                      {t('form.noCategoriesYet')}{' '}
                      <Link to="/inventory/categories" className="font-bold text-indigo-700 underline">
                        {t('form.categoriesLink')}
                      </Link>
                    </p>
                  ) : null}

                  <div className="space-y-3">
                    <label className="block text-sm font-bold text-slate-700">{t('form.materialCodeLabel')}</label>
                    <select
                      id="fabric-code"
                      onKeyDown={e => enterToNext(e, 'color-name')}
                      value={catL2Id}
                      onChange={(e) => {
                        setCatL2Id(e.target.value);
                        setCatL3Id('');
                        setCatL4Id('');
                      }}
                      disabled={!catL1Id || level2Options.length === 0}
                      className="w-full p-3 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 transition shadow-sm font-mono"
                    >
                      <option value="">{t('form.selectMaterialCodePlaceholder')}</option>
                      {level2Options.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.code}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="space-y-3">
                    <label className="block text-sm font-bold text-slate-700">{t('form.materialColorLabel')} <span className="text-slate-400 font-normal">{t('form.optional')}</span></label>
                    <select
                      id="color-name"
                      onKeyDown={e => enterToNext(e, 'color-code')}
                      value={catL3Id}
                      onChange={(e) => {
                        setCatL3Id(e.target.value);
                        setCatL4Id('');
                      }}
                      disabled={!catL2Id}
                      className="w-full p-3 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 transition shadow-sm disabled:opacity-50"
                    >
                      <option value="">{t('form.noColorOption')}</option>
                      {level3Options.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="space-y-3 md:col-span-2">
                    <label className="block text-sm font-bold text-slate-700">{t('form.colorCodeLabel')} <span className="text-slate-400 font-normal">{t('form.optional')}</span></label>
                    <div className="flex gap-3 items-stretch">
                      <div
                        className="w-14 h-[50px] shrink-0 rounded-lg border border-slate-300 shadow-sm self-center"
                        style={{ backgroundColor: swatchColor }}
                        title={l4Node?.code ?? ''}
                      />
                      <select
                        id="color-code"
                        onKeyDown={e => enterToNext(e, 'roll-width')}
                        value={catL4Id}
                        onChange={(e) => setCatL4Id(e.target.value)}
                        disabled={!catL2Id}
                        className="min-h-[50px] flex-1 p-3 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 transition shadow-sm font-mono text-left disabled:opacity-50"
                        dir="ltr"
                      >
                        <option value="">{t('form.noColorCodeOption')}</option>
                        {level4Options.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.code}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                </>
              )}

              {isEditMode && (
                <>
                  <div className="space-y-3">
                    <label className="block text-sm font-bold text-slate-700">{t('form.materialCodeRefLabel')}</label>
                    <input
                      type="text"
                      value={fabricCode}
                      onChange={(e) => setFabricCode(e.target.value)}
                      className="w-full p-3 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 font-mono"
                      dir="ltr"
                    />
                  </div>
                  <div className="space-y-3">
                    <label className="block text-sm font-bold text-slate-700">{t('form.materialColorRefLabel')}</label>
                    <input
                      type="text"
                      value={colorName}
                      onChange={(e) => setColorName(e.target.value)}
                      className="w-full p-3 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    />
                  </div>
                  <div className="space-y-3 md:col-span-2">
                    <label className="block text-sm font-bold text-slate-700">{t('form.colorCodeRefLabel')}</label>
                    <input
                      type="text"
                      value={colorCode}
                      onChange={(e) => setColorCode(e.target.value)}
                      className="w-full p-3 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 font-mono"
                      dir="ltr"
                    />
                  </div>
                </>
              )}

              {isReceipt && (
                <>
                  {receiptItems.length > 1 && (
                    <div className="space-y-3 md:col-span-2">
                      <label className="block text-sm font-bold text-slate-700">{tj('receiptScreen.sentItem')}</label>
                      <select className="w-full rounded-lg border border-slate-300 bg-white p-3" value={rItemId} onChange={(e) => setRItemId(e.target.value)}>
                        <option value="">{tj('lifecycle.chooseItem')}</option>
                        {receiptItems.map(([k, n]) => <option key={k} value={k}>{n}</option>)}
                      </select>
                    </div>
                  )}
                  <div className="space-y-3 md:col-span-2 rounded-lg border border-amber-200 bg-amber-50/60 p-3">
                    <label className="flex items-center gap-2 text-sm font-bold text-amber-900">
                      <input type="checkbox" checked={rDefective} onChange={(e) => setRDefective(e.target.checked)} /> {tj('lifecycle.defectiveCheck')}
                    </label>
                    {rDefective && (
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <select className="rounded-lg border border-slate-300 bg-white p-3" value={rDefectReason} onChange={(e) => setRDefectReason(e.target.value as typeof rDefectReason)}>
                          <option value="DYE_HOUSE">{tj('lifecycle.dyeDefect')}</option>
                          <option value="INTERNAL_KNITTING">{tj('lifecycle.knittingDefect')}</option>
                          <option value="OTHER">{tj('lifecycle.otherDefect')}</option>
                        </select>
                        <input placeholder={tj('lifecycle.responsible')} className="rounded-lg border border-slate-300 bg-white p-3" value={rResponsible} onChange={(e) => setRResponsible(e.target.value)} />
                      </div>
                    )}
                  </div>
                  <div className="space-y-3 md:col-span-2">
                    <label className="block text-sm font-bold text-slate-700">{tj('lifecycle.lineNotes')}</label>
                    <input className="w-full rounded-lg border border-slate-300 bg-white p-3" value={rLineNotes} onChange={(e) => setRLineNotes(e.target.value)} />
                  </div>
                </>
              )}

              <div className={`space-y-3 ${qtyBasis === 'weight' ? 'hidden' : ''}`}>
              <label className="block text-sm font-bold text-slate-700">{t('form.lengthTypeLabel')}</label>
              <div className="flex bg-slate-100 p-1 rounded-lg border border-slate-200">
                <button
                  type="button"
                  onClick={() => setLengthType('meter')}
                  className={`flex-1 py-2 text-sm font-bold rounded-md transition ${lengthType === 'meter' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}
                >
                  {t('units.meter')}
                </button>
                <button
                  type="button"
                  onClick={() => setLengthType('yard')}
                  className={`flex-1 py-2 text-sm font-bold rounded-md transition ${lengthType === 'yard' ? 'bg-white text-indigo-700 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}
                >
                  {t('units.yard')}
                </button>
              </div>
            </div>

                <div className="space-y-3">
                  <label className="block flex justify-between items-center text-sm font-bold text-slate-700">
                    <span>{t('form.rollWidthLabel')}</span>
                    <select 
                      value={widthUnit} 
                      onChange={(e) => setWidthUnit(e.target.value as 'inch' | 'cm')}
                      className="text-xs border border-slate-300 rounded px-2 py-1 bg-slate-50 focus:outline-none"
                    >
                      <option value="cm">{t('units.cm')}</option>
                      <option value="inch">{t('units.inch')}</option>
                    </select>
                  </label>
<input 
                     id="roll-width"
                     onKeyDown={e => enterToNext(e, "cost-price")}
                     type="number" 
                     value={rollWidth}
                     onChange={e => {
                       userTouchedWidthRef.current = e.target.value !== '';
                       setRollWidth(e.target.value === '' ? '' : Number(e.target.value));
                     }}
                     onWheel={e => e.currentTarget.blur()}
                     placeholder={t('form.rollWidthPlaceholder', { value: widthUnit === 'inch' ? '58' : '150' })} 
                     className="w-full p-3 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 transition shadow-sm font-mono text-left" 
                     dir="ltr"
                   />
                </div>

{!isReceipt && showPrices && <div className="space-y-3">
                   <label className="block text-sm font-bold text-slate-700">{t('form.costPriceLabel')}</label>
                   <div className="relative">
                     <input 
                       id="cost-price"
                       onKeyDown={e => enterToNext(e, "selling-price")}
                       type="number" 
                       value={costPrice}
                       onChange={e => setCostPrice(e.target.value === '' ? '' : Number(e.target.value))}
                       onWheel={e => e.currentTarget.blur()}
                       placeholder="0.00" 
                       className="w-full p-3 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500 transition shadow-sm font-mono text-left pr-12" 
                       dir="ltr"
                     />
                     <span className="absolute right-4 top-3 text-slate-400 font-bold">$</span>
                   </div>
                 </div>}

                 {!isReceipt && showPrices && <div className="space-y-3">
                   <label className="block text-sm font-bold text-slate-700">{t('form.sellingPriceLabel')}</label>
                   <div className="relative">
                     <input 
                       id="selling-price"
                       onKeyDown={e => enterToNext(e, "length")}
                       type="number" 
                       value={sellingPrice}
                       onChange={e => setSellingPrice(e.target.value === '' ? '' : Number(e.target.value))}
                       onWheel={e => e.currentTarget.blur()}
                       placeholder="0.00" 
                       className="w-full p-3 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-emerald-500 focus:border-emerald-500 transition shadow-sm font-mono text-left pr-12" 
                       dir="ltr"
                     />
                     <span className="absolute right-4 top-3 text-emerald-500 font-bold">$</span>
                  </div>
                </div>}

              </div>
            </div>
          </div>
        </div>

        {!isEditMode && (
          <DraftRollsPanel
            draftRolls={draftRolls}
            categoryApiTree={categoryApiTree}
            onEdit={handleEditDraft}
            onDelete={handleDeleteDraft}
            onMoveUp={handleMoveDraftUp}
            onMoveDown={handleMoveDraftDown}
            onInsertAfter={handleInsertAfterDraft}
            insertAfterLocalId={insertAfterLocalId}
            showForSale={saleCapable}
            onToggleForSale={handleToggleForSale}
            onToggleAllForSale={handleToggleAllForSale}
            conflictBarcodes={conflictBarcodes}
            stageHint={entryStage || null}
          />
        )}
        {isReceipt && receiptStep === 2 && (
          <div className="grid grid-cols-1 gap-4 rounded-xl border border-slate-200 bg-white p-4 sm:grid-cols-2">
            {!isLegacy && <div>
              <p className="mb-1 text-sm font-bold">{tj('lifecycle.completedServices')}</p>
              {(receipt?.data.services ?? []).map((sv) => (
                <label className="block text-sm" key={sv.id}>
                  <input type="checkbox" checked={completedServices.includes(sv.id)}
                    onChange={(e) => setCompletedServices((a) => (e.target.checked ? [...new Set([...a, sv.id])] : a.filter((id) => id !== sv.id)))} /> {sv.name}
                </label>
              ))}
            </div>}
            <textarea placeholder={tj('lifecycle.receiptNotes')} className="w-full rounded-lg border border-slate-300 p-3 text-sm" value={receiptNotes} onChange={(e) => setReceiptNotes(e.target.value)} />
          </div>
        )}
      </div>

      {/* خيارات إضافية — مطوية افتراضياً لتوفير المساحة خصوصاً على الموبايل */}
      <div
        data-testid="extra-options-section"
        className="rounded-xl border border-[#E5E3EB] bg-white shadow-xs overflow-hidden"
      >
        <button
          type="button"
          data-testid="toggle-extra-options"
          aria-expanded={extraOptionsOpen}
          onClick={() => setExtraOptionsOpen((v) => !v)}
          className="flex w-full items-center justify-between gap-2 px-4 py-3 text-right hover:bg-[#F8F8FA] transition"
        >
          <span className="inline-flex items-center gap-2 text-xs sm:text-sm font-bold text-[#242333]">
            <ImagePlus className="h-4 w-4 text-[#54349A]" />
            <span>خيارات إضافية</span>
            <span className="text-[11px] font-medium text-slate-500">(إضافة صورة للخامة)</span>
          </span>
          {extraOptionsOpen ? (
            <ChevronUp className="h-4 w-4 text-[#54349A]" />
          ) : (
            <ChevronDown className="h-4 w-4 text-slate-400" />
          )}
        </button>
        {extraOptionsOpen && (
          <div className="border-t border-[#E5E3EB] bg-[#F8F8FA]/60 p-4">
            <ItemImageControl
              enabled={showImageUpload}
              imageUrl={imageUrl}
              onToggle={handleToggleImageUpload}
              onImageChange={handleImageChange}
              onClear={() => setImageUrl('')}
            />
          </div>
        )}
      </div>
      </>}

      {/* شريط الحفظ المثبّت أسفل الشاشة — زر أساسي وحيد (#54349A) مع هامش أيسر آمن للموبايل */}
      <div
        data-testid="sticky-save-bar"
        className="sticky bottom-0 z-30 -mx-2 sm:mx-0 flex flex-wrap items-center justify-between gap-2 rounded-t-xl sm:rounded-xl border border-[#E5E3EB] bg-white/95 backdrop-blur px-4 py-2.5 pl-16 sm:pl-4 shadow-md"
      >
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs font-bold text-slate-600 tabular-nums">
          <span className="text-[#242333]">
            <bdi dir="ltr">{draftStats.rolls}</bdi> توب
          </span>
          <span className="text-slate-300">·</span>
          <span className="text-[#54349A]">
            <bdi dir="ltr">{draftStats.meters.toFixed(2)}</bdi> م
          </span>
          <span className="text-slate-300">·</span>
          <span className="text-emerald-700">
            <bdi dir="ltr">{draftStats.kgOnlyQty.toFixed(2)}</bdi> كغ
          </span>
        </div>

        <button
          type="button"
          onClick={isEditMode ? handleSave : () => void handleFinalSave()}
          disabled={saving || finalizing || (!isEditMode && draftRolls.length === 0)}
          data-testid="save-all-rolls-btn"
          className="inline-flex items-center justify-center gap-2 rounded-lg bg-[#54349A] px-5 py-2 text-xs sm:text-sm font-bold text-white shadow-xs transition hover:bg-[#462983] disabled:opacity-50 disabled:cursor-not-allowed"
        >
          <Save className="h-4 w-4" />
          <span>
            {finalizing
              ? t('intakeContext.finalizing')
              : saving ? t('page.saving') : (isEditMode ? t('page.saveItem') : isReceipt ? tj('receiptScreen.confirmAll') : t('page.saveAllRolls'))}
          </span>
        </button>
      </div>
    </div>
  );
};

type DraftSortMode = 'insertOrder' | 'newest' | 'material' | 'color';

const DraftRollsPanel = ({
  draftRolls,
  categoryApiTree,
  onEdit,
  onDelete,
  onMoveUp,
  onMoveDown,
  onInsertAfter,
  insertAfterLocalId = null,
  showForSale = false,
  onToggleForSale,
  onToggleAllForSale,
  conflictBarcodes = [],
  stageHint = null,
}: {
  draftRolls: DraftRoll[];
  categoryApiTree: ApiCategory[];
  onEdit: (localId: string) => void;
  onDelete: (localId: string) => void;
  onMoveUp: (localId: string) => void;
  onMoveDown: (localId: string) => void;
  onInsertAfter: (localId: string) => void;
  insertAfterLocalId?: string | null;
  showForSale?: boolean;
  onToggleForSale?: (localId: string) => void;
  onToggleAllForSale?: () => void;
  conflictBarcodes?: string[];
  stageHint?: 'RAW' | 'FINISHED' | null;
}) => {
  const { t } = useTranslation('createItem');
  const allForSale = draftRolls.length > 0 && draftRolls.every((d) => d.forSale);
  const [sortBy, setSortBy] = useState<DraftSortMode>('insertOrder');

  const materialName = (draft: DraftRoll) => findCategoryById(categoryApiTree, draft.catL1Id)?.name ?? '';
  const materialCode = (draft: DraftRoll) => findCategoryById(categoryApiTree, draft.catL2Id)?.code ?? '';
  const colorName = (draft: DraftRoll) => findCategoryById(categoryApiTree, draft.catL3Id)?.name ?? '';

  // المسلسل الثابت (1، 2، 3...) بحسب ترتيب القائمة الأصلي — لا يتأثر بالفرز المعروض أو حجوزات المستخدمين الآخرين
  const serialMap = useMemo(() => buildCanonicalSerialMap(draftRolls), [draftRolls]);

  const displayedDraftRolls = useMemo(() => {
    if (sortBy === 'newest') return [...draftRolls].reverse();
    if (sortBy === 'material') {
      return [...draftRolls].sort((a, b) => materialName(a).localeCompare(materialName(b), 'ar'));
    }
    if (sortBy === 'color') {
      return [...draftRolls].sort((a, b) => colorName(a).localeCompare(colorName(b), 'ar'));
    }
    return draftRolls;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftRolls, sortBy, categoryApiTree]);

  const sortButtonCls = (mode: DraftSortMode) =>
    `px-2.5 py-1 rounded-lg text-xs font-bold transition ${
      sortBy === mode ? 'bg-[#54349A] text-white' : 'bg-white text-slate-600 border border-[#E5E3EB] hover:bg-[#F8F8FA]'
    }`;

  const summary = useMemo(() => summarizeDraftRolls(draftRolls), [draftRolls]);
  const handleMove = (localId: string, dir: 'up' | 'down') => {
    if (sortBy !== 'insertOrder') setSortBy('insertOrder');
    if (dir === 'up') onMoveUp(localId);
    else onMoveDown(localId);
  };

  return (
    <div className="border-t border-[#E5E3EB] p-3.5 sm:p-6 bg-[#F8F8FA]/70 space-y-3 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-black text-[#242333] text-sm sm:text-base">
            {t('draftList.title', { count: draftRolls.length })}
          </h3>
          <div
            data-testid="draft-list-top-summary"
            className="flex flex-wrap items-center gap-1.5 text-xs font-bold tabular-nums"
          >
            <span className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-slate-700">
              <bdi dir="ltr">{summary.count}</bdi> توب
            </span>
            <span className="rounded-lg border border-[#54349A]/25 bg-[#54349A]/[0.06] px-2.5 py-1 text-[#54349A]">
              <bdi dir="ltr">{summary.totalMeters.toFixed(2)}</bdi> م
            </span>
            <span className="rounded-lg border border-emerald-200 bg-emerald-50 px-2.5 py-1 text-emerald-800">
              <bdi dir="ltr">{summary.totalKg.toFixed(2)}</bdi> كغ
            </span>
          </div>
        </div>
        {draftRolls.length > 1 && (
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-bold text-slate-500 ml-1">{t('draftList.sortLabel')}</span>
            <button type="button" className={sortButtonCls('insertOrder')} onClick={() => setSortBy('insertOrder')}>
              {t('draftList.sortDefault')}
            </button>
            <button type="button" className={sortButtonCls('newest')} onClick={() => setSortBy('newest')}>
              {t('draftList.sortNewest')}
            </button>
            <button type="button" className={sortButtonCls('material')} onClick={() => setSortBy('material')}>
              {t('draftList.sortByMaterial')}
            </button>
            <button type="button" className={sortButtonCls('color')} onClick={() => setSortBy('color')}>
              {t('draftList.sortByColor')}
            </button>
          </div>
        )}
      </div>

      {conflictBarcodes.length > 0 && (
        <div
          data-testid="duplicate-barcode-banner"
          role="alert"
          className="flex flex-wrap items-center gap-2 rounded-xl border border-rose-300 bg-rose-50 px-3.5 py-2.5 text-xs font-bold text-rose-800"
        >
          <AlertTriangle className="h-4 w-4 shrink-0 text-rose-600" />
          <span>
            تعارض باركود — تُرفَض الدفعة كاملةً ذرياً (0 توب يُحفظ):{' '}
            <bdi dir="ltr" className="font-mono underline">{conflictBarcodes.join(', ')}</bdi>
          </span>
        </div>
      )}

      {draftRolls.length === 0 ? (
        <div className="rounded-xl border border-dashed border-[#E5E3EB] bg-white px-4 py-6 text-center text-xs sm:text-sm text-slate-500">
          {t('draftList.empty')}
        </div>
      ) : (
        <>
          {/* عرض الموبايل (390px) بلا تمرير أفقي للصفحة مع أزرار النقل والإضافة بعد التوب */}
          <div className="sm:hidden space-y-2.5" data-testid="draft-rolls-mobile-list">
            {displayedDraftRolls.map((draft) => {
              const serial = serialMap.get(draft.localId) ?? 1;
              const isFirst = serial <= 1;
              const isLast = serial >= draftRolls.length;
              const isInsertTarget = insertAfterLocalId === draft.localId;
              const isConflict = conflictBarcodes.includes(draft.barcode);
              return (
                <div
                  key={draft.localId}
                  data-conflict={isConflict ? '1' : undefined}
                  className={`rounded-xl border p-3 space-y-2 bg-white shadow-xs ${
                    isConflict
                      ? 'border-rose-300 bg-rose-50'
                      : isInsertTarget
                        ? 'border-violet-400 bg-violet-50/40'
                        : draft.forSale
                          ? 'border-emerald-200 bg-emerald-50/30'
                          : 'border-[#E5E3EB]'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        data-testid={`draft-serial-${draft.localId}`}
                        className="inline-flex items-center justify-center rounded-md bg-slate-100 px-2 py-0.5 font-mono text-xs font-black text-slate-700 shrink-0"
                      >
                        <bdi dir="ltr">#{serial}</bdi>
                      </span>
                      <span className="font-mono text-xs font-bold text-[#242333] truncate" dir="ltr">
                        {draft.barcode || '—'}
                      </span>
                      {stageHint ? <StageBadge stage={stageHint} /> : null}
                    </div>
                    <span
                      className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[10px] font-bold shrink-0 ${
                        draft.byWeight
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                          : 'border-[#54349A]/25 bg-[#54349A]/[0.06] text-[#54349A]'
                      }`}
                    >
                      {draft.byWeight ? 'كيلو' : 'متر'}
                    </span>
                  </div>

                  <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
                    <div className="truncate text-[#242333] font-semibold">
                      {materialName(draft) || '—'} {materialCode(draft) ? <span className="font-mono text-slate-500">({materialCode(draft)})</span> : null}
                    </div>
                    <div className="truncate text-slate-700">{colorName(draft) || '—'}</div>
                    <div className="font-mono font-bold text-[#242333]">
                      {draft.byWeight ? (
                        <><bdi dir="ltr">{Number(draft.weight || draft.length || 0).toFixed(2)}</bdi> كغ</>
                      ) : (
                        <><bdi dir="ltr">{Number(draft.length).toFixed(2)}</bdi> {draft.lengthType === 'yard' ? t('units.yard') : 'م'}</>
                      )}
                    </div>
                    <div className="font-mono text-slate-600">
                      وزن فعلي: <bdi dir="ltr">{Number(draft.weight || 0).toFixed(2)}</bdi> كغ
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-1.5 pt-1.5 border-t border-slate-100">
                    <div className="flex flex-wrap items-center gap-1">
                      <button
                        type="button"
                        disabled={isFirst}
                        onClick={() => handleMove(draft.localId, 'up')}
                        aria-label="نقل لأعلى"
                        title="نقل لأعلى"
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-35"
                      >
                        <ArrowUp className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={isLast}
                        onClick={() => handleMove(draft.localId, 'down')}
                        aria-label="نقل لأسفل"
                        title="نقل لأسفل"
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-35"
                      >
                        <ArrowDown className="w-3.5 h-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => onInsertAfter(draft.localId)}
                        className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-bold transition ${
                          isInsertTarget
                            ? 'border-violet-500 bg-violet-600 text-white'
                            : 'border-violet-200 bg-violet-50 text-violet-800 hover:bg-violet-100'
                        }`}
                      >
                        <Plus className="w-3 h-3" />
                        <span>إضافة توب بعد هذا</span>
                      </button>
                    </div>
                    <div className="flex items-center gap-1">
                      {showForSale && (
                        <input
                          type="checkbox"
                          checked={draft.forSale}
                          onChange={() => onToggleForSale?.(draft.localId)}
                          className="accent-emerald-600 w-4 h-4 ml-1"
                          title={t('draftList.forSaleTitle', { price: draft.sellingPrice })}
                        />
                      )}
                      <button
                        type="button"
                        onClick={() => onEdit(draft.localId)}
                        title={t('draftList.editTitle')}
                        className="p-1.5 rounded-lg text-slate-500 hover:text-[#54349A] hover:bg-[#54349A]/[0.06] transition"
                      >
                        ✏️
                      </button>
                      <button
                        type="button"
                        onClick={() => onDelete(draft.localId)}
                        title={t('draftList.deleteTitle')}
                        className="p-1.5 rounded-lg text-slate-500 hover:text-rose-600 hover:bg-rose-50 transition"
                      >
                        🗑️
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* عرض سطح المكتب */}
          <div className="hidden sm:block overflow-x-auto rounded-xl border border-[#E5E3EB] bg-white shadow-xs">
            <table className="w-full text-xs sm:text-sm tabular-nums">
              <thead>
                <tr className="border-b border-[#E5E3EB] bg-[#F8F8FA] text-slate-500 text-[11px] font-bold">
                  <th className="px-3 py-2 text-right">{t('draftList.colIndex')}</th>
                  <th className="px-3 py-2 text-right">{t('draftList.colBarcode')}</th>
                  <th className="px-3 py-2 text-right">{t('draftList.colMaterialName')}</th>
                  <th className="px-3 py-2 text-right">{t('draftList.colMaterialCode')}</th>
                  <th className="px-3 py-2 text-right">{t('draftList.colColor')}</th>
                  <th className="px-3 py-2 text-right">وحدة البيع</th>
                  <th className="px-3 py-2 text-right">الكمية</th>
                  <th className="px-3 py-2 text-right">الوزن الفعلي</th>
                  <th className="px-3 py-2 text-right">GSM</th>
                  <th className="px-3 py-2 text-right">{t('draftList.colLot')}</th>
                  {showForSale && (
                    <th className="px-3 py-2 text-right">
                      <button
                        type="button"
                        onClick={() => onToggleAllForSale?.()}
                        className="text-emerald-700 hover:text-emerald-900 underline"
                      >
                        {t('draftList.colForSale')} · {allForSale ? t('draftList.unselectAll') : t('draftList.selectAll')}
                      </button>
                    </th>
                  )}
                  <th className="px-3 py-2 text-right">{t('draftList.colActions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#E5E3EB]/60">
                {displayedDraftRolls.map((draft) => {
                  const serial = serialMap.get(draft.localId) ?? 1;
                  const isFirst = serial <= 1;
                  const isLast = serial >= draftRolls.length;
                  const isInsertTarget = insertAfterLocalId === draft.localId;
                  return (
                    <tr
                      key={draft.localId}
                      data-conflict={conflictBarcodes.includes(draft.barcode) ? '1' : undefined}
                      className={
                        conflictBarcodes.includes(draft.barcode)
                          ? 'bg-rose-50 ring-1 ring-inset ring-rose-300'
                          : isInsertTarget
                            ? 'bg-violet-50/70 ring-1 ring-inset ring-violet-300'
                            : draft.forSale
                              ? 'bg-emerald-50/40'
                              : 'hover:bg-[#F8F8FA]/60'
                      }
                    >
                      <td className="px-3 py-2 text-slate-600 font-mono font-bold" data-testid={`draft-serial-cell-${draft.localId}`}>
                        <bdi dir="ltr">{serial}</bdi>
                      </td>
                      <td className="px-3 py-2 font-mono text-left" dir="ltr">
                        {draft.barcode || '—'}
                        {stageHint ? <StageBadge stage={stageHint} /> : null}
                      </td>
                      <td className="px-3 py-2 font-medium text-[#242333]">{materialName(draft) || '—'}</td>
                      <td className="px-3 py-2 font-mono text-left text-slate-600" dir="ltr">{materialCode(draft) || '—'}</td>
                      <td className="px-3 py-2 text-slate-700">{colorName(draft) || '—'}</td>
                      <td className="px-3 py-2">
                        <span
                          className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[10px] font-bold ${
                            draft.byWeight
                              ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                              : 'border-[#54349A]/25 bg-[#54349A]/[0.06] text-[#54349A]'
                          }`}
                        >
                          {draft.byWeight ? 'كيلو' : 'متر'}
                        </span>
                      </td>
                      <td className="px-3 py-2 font-mono font-bold text-[#242333]">
                        {draft.byWeight ? (
                          <>
                            <bdi dir="ltr">{Number(draft.weight || draft.length || 0).toFixed(2)}</bdi> <span className="text-[11px] font-semibold text-slate-500">كغ</span>
                          </>
                        ) : (
                          <>
                            <bdi dir="ltr">{Number(draft.length).toFixed(2)}</bdi>{' '}
                            <span className="text-[11px] font-semibold text-slate-500">
                              {draft.lengthType === 'yard' ? t('units.yard') : 'م'}
                            </span>
                          </>
                        )}
                      </td>
                      <td className="px-3 py-2 font-mono text-slate-700">
                        <bdi dir="ltr">{Number(draft.weight || 0).toFixed(2)}</bdi> <span className="text-[11px] text-slate-500">كغ</span>
                      </td>
                      <td className="px-3 py-2 font-mono text-slate-500">
                        {draft.weightMultiplier > 0 ? <bdi dir="ltr">{draft.weightMultiplier}</bdi> : '—'}
                      </td>
                      <td className="px-3 py-2 font-mono text-slate-600">{draft.lotNumber || '—'}</td>
                      {showForSale && (
                        <td className="px-3 py-2 text-center">
                          <input
                            type="checkbox"
                            checked={draft.forSale}
                            onChange={() => onToggleForSale?.(draft.localId)}
                            className="accent-emerald-600 w-4 h-4"
                            title={t('draftList.forSaleTitle', { price: draft.sellingPrice })}
                          />
                        </td>
                      )}
                      <td className="px-3 py-2">
                        <div className="flex items-center gap-1 whitespace-nowrap">
                          <button
                            type="button"
                            disabled={isFirst}
                            onClick={() => handleMove(draft.localId, 'up')}
                            title="نقل لأعلى"
                            aria-label="نقل لأعلى"
                            className="p-1.5 rounded-lg border border-slate-200 bg-white text-slate-600 hover:text-[#54349A] hover:bg-[#54349A]/[0.06] disabled:opacity-35 transition"
                          >
                            <ArrowUp className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={isLast}
                            onClick={() => handleMove(draft.localId, 'down')}
                            title="نقل لأسفل"
                            aria-label="نقل لأسفل"
                            className="p-1.5 rounded-lg border border-slate-200 bg-white text-slate-600 hover:text-[#54349A] hover:bg-[#54349A]/[0.06] disabled:opacity-35 transition"
                          >
                            <ArrowDown className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => onInsertAfter(draft.localId)}
                            title="إضافة توب بعد هذا"
                            className={`inline-flex items-center gap-1 px-2 py-1 rounded-lg border text-[11px] font-bold transition ${
                              isInsertTarget
                                ? 'border-violet-500 bg-violet-600 text-white'
                                : 'border-violet-200 bg-violet-50 text-violet-800 hover:bg-violet-100'
                            }`}
                          >
                            <Plus className="w-3 h-3" />
                            <span>إضافة توب بعد هذا</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => onEdit(draft.localId)}
                            title={t('draftList.editTitle')}
                            className="p-1.5 rounded-lg text-slate-500 hover:text-[#54349A] hover:bg-[#54349A]/[0.06] transition"
                          >
                            ✏️
                          </button>
                          <button
                            type="button"
                            onClick={() => onDelete(draft.localId)}
                            title={t('draftList.deleteTitle')}
                            className="p-1.5 rounded-lg text-slate-500 hover:text-rose-600 hover:bg-rose-50 transition"
                          >
                            🗑️
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot data-testid="draft-totals">
                <tr className="border-t border-[#E5E3EB] bg-[#F8F8FA] font-bold text-[#242333]">
                  <td className="px-3 py-2.5" colSpan={6}>
                    الإجمالي — <bdi dir="ltr">{summary.count}</bdi> توب
                  </td>
                  <td className="px-3 py-2.5 font-mono text-xs">
                    <span className="text-[#54349A]"><bdi dir="ltr">{summary.totalMeters.toFixed(2)}</bdi> م</span>
                    {summary.totalKg > 0 && (
                      <span className="mr-2 text-emerald-700"><bdi dir="ltr">{summary.totalKg.toFixed(2)}</bdi> كغ</span>
                    )}
                  </td>
                  <td className="px-3 py-2.5 font-mono text-xs">
                    <bdi dir="ltr">{summary.actualKg.toFixed(2)}</bdi> كغ
                  </td>
                  <td className="px-3 py-2.5" colSpan={showForSale ? 4 : 3} />
                </tr>
              </tfoot>
            </table>
          </div>
        </>
      )}
    </div>
  );
};

const ItemImageControl = ({
  enabled,
  imageUrl,
  onToggle,
  onImageChange,
  onClear,
}: {
  enabled: boolean;
  imageUrl: string;
  onToggle: (checked: boolean) => void;
  onImageChange: (event: React.ChangeEvent<HTMLInputElement>) => void;
  onClear: () => void;
}) => {
  const { t } = useTranslation('createItem');
  if (!enabled) {
    return (
      <aside data-testid="item-image-toggle" className="w-full xl:w-64 bg-white border border-slate-200 rounded-xl shadow-sm p-3 mb-4">
        <label className="flex items-center justify-between gap-3 cursor-pointer select-none">
          <span className="flex items-center gap-2 min-w-0">
            <span className="w-9 h-9 rounded-lg bg-slate-50 border border-slate-200 flex items-center justify-center shrink-0">
              <ImagePlus className="w-4 h-4 text-slate-500" />
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-bold text-slate-800 truncate">{t('imageControl.title')}</span>
              <span className="block text-[11px] text-slate-500 truncate">{t('imageControl.showToggle')}</span>
            </span>
          </span>
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => onToggle(event.target.checked)}
            className="w-4 h-4 rounded text-indigo-600 focus:ring-indigo-500 shrink-0"
          />
        </label>
      </aside>
    );
  }

  return (
    <aside data-testid="item-image-upload-box" className="w-full xl:w-72 bg-white border border-slate-200 rounded-xl shadow-sm overflow-hidden mb-4">
    <div className="p-4 border-b border-slate-100 bg-slate-50 flex items-center justify-between gap-3">
      <div className="flex items-center gap-2">
        <ImagePlus className="w-5 h-5 text-indigo-600" />
        <h3 className="font-bold text-slate-900">{t('imageControl.title')}</h3>
      </div>
      <div className="flex items-center gap-2">
        <label className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-600 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => onToggle(event.target.checked)}
            className="w-3.5 h-3.5 rounded text-indigo-600 focus:ring-indigo-500"
          />
          {t('imageControl.show')}
        </label>
      {imageUrl && (
        <button
          type="button"
          onClick={onClear}
          className="p-1.5 rounded-lg text-slate-500 hover:text-rose-600 hover:bg-rose-50 transition"
          title={t('imageControl.removeTitle')}
        >
          <X className="w-4 h-4" />
        </button>
      )}
      </div>
    </div>
    <label className="block p-4 cursor-pointer">
      <input type="file" accept="image/*" onChange={onImageChange} className="hidden" />
      <div className="aspect-square rounded-xl border-2 border-dashed border-slate-200 bg-slate-50 flex items-center justify-center overflow-hidden hover:border-indigo-300 hover:bg-indigo-50/40 transition">
        {imageUrl ? (
          <img src={imageUrl} alt={t('imageControl.altText')} className="w-full h-full object-cover" />
        ) : (
          <div className="text-center px-5">
            <Upload className="w-9 h-9 text-slate-400 mx-auto mb-3" />
            <p className="font-bold text-slate-700">{t('imageControl.addImage')}</p>
            <p className="text-xs text-slate-500 mt-1">{t('imageControl.formatsHint')}</p>
          </div>
        )}
      </div>
    </label>
    </aside>
  );
};
