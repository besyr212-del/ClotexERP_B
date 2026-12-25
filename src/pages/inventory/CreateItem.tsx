import { SmartPartySearch } from '../../components/SmartPartySearch';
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
import { Save, FileText, ArrowRight, ScanLine, ImagePlus, Upload, X, Printer } from 'lucide-react';
import { useStore } from '../../store/useStore';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { canAccessRoute } from '../../lib/permissionNav';
import { getIntakeOperation, finalizeIntakeOperation, type ApiIntakeOperation } from '../../lib/api/intakeOperationsApi';
import { listCustomers, type ApiCustomer } from '../../lib/api/customersApi';
import { createDraftSaleFromRolls } from '../../lib/api/salesInvoicesApi';
import { autoPrintLabel } from '../../lib/printing/autoPrintLabel';
import { PrintRollsBar } from '../../components/inventory/PrintRollsBar';
import { useElectronSettings } from '../../lib/electron/useElectronSettings';
import type { AdHocLabelInput } from '../../components/labels/LabelCard';
import { ApiRequestError, getApiBaseUrl, getStoredToken } from '../../lib/api/client';
import { createFabricItem, listFabricItems, updateFabricItem } from '../../lib/api/fabricItemsApi';
import { listPatterns, SEASON_LABELS, SEASON_ORDER, type FabricPattern, type FabricSeason } from '../../lib/api/seasonApi';
import {
  createItemEditFailureMessage,
  resolveFabricItemForCreateItemEdit,
} from '../../lib/inventory/createItemEditIdentity';
import {
  createFabricRoll,
  createFabricRollsBatch,
  getNextRollBarcode,
  type FabricRollCreatePayload,
  type FabricRollDto,
} from '../../lib/api/fabricRollsApi';
import { createFabricColor, listFabricColors, type ApiFabricColor } from '../../lib/api/fabricColorsApi';
import { listWarehouses, listLocations, type ApiWarehouse } from '../../lib/api/warehousesApi';
import { getCategoryTree, type ApiCategory } from '../../lib/api/fabricCategoriesApi';
import { resolveFabricClassification, resolveFabricClassificationBatch, withStageConfirm } from '../../lib/api/fabricClassificationApi';
import { WINDOW_ID } from '../../lib/liveSync';
import { completeEntryDraft, discardEntryDraft, getEntryDraft, listEntryDrafts, saveEntryDraft, type EntryDraftKind, type EntryDraftSummary } from '../../lib/api/entryDraftsApi';
import { buildRollQrPayload } from '../../lib/labels/buildRollQrPayload';
import { getManufacturing, manufacturingAction, type ManufacturingResponse } from '../../lib/api/externalManufacturingApi';
import { createLegacyReceiptApi, listSupplierServicesApi, type SupplierServiceLink } from '../../lib/api/externalMfgApi';
import { listSuppliers, type ApiSupplier } from '../../lib/api/suppliersApi';
import { getCategoryCode, getCategoryLabel } from '../../lib/fabricCategoryValues';
import {ManufacturingRawReceiptAdapter} from '../../components/manufacturing/ProductionQualityPanel';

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
  const jobId = query.get('externalJobId');
  const batchId=query.get('productionBatchId');
  if(batchId)return <ManufacturingRawReceiptAdapter key={batchId} batchId={batchId}/>;
  return jobId ? <CreateItemForm key={jobId} receiptJobId={jobId} /> : <CreateItemForm />;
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
  
  // أسعار التكلفة والبيع: للمحاسب/المدير أو من مُنح «عرض التكلفة»؛ غيرهم يُنشئون المادة بلا أسعار ويسعّرها المحاسب لاحقاً (التسعير الجماعي).
  const [priceUser, setPriceUser] = useState<AuthUser | null>(null);
  useEffect(() => { void fetchMe().then(setPriceUser).catch(() => setPriceUser(null)); }, []);
  const showPrices = canPriceUser(priceUser, 'inventory.items') || (priceUser?.permMode === 'CUSTOM' && (priceUser.permMatrix ?? []).some((c) => c === 'p:inventory.items.costView' || c === 'p:inventory.rolls.costView'));
  const [costPrice, setCostPrice] = useState<number | ''>('');
  const [sellingPrice, setSellingPrice] = useState<number | ''>('');
  
  const [successMessage, setSuccessMessage] = useState('');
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
  const serverVersionRef = useRef(0);
  const draftKind: EntryDraftKind = isLegacy ? 'LEGACY_RECEIPT' : receiptJobId ? 'JOB_RECEIPT' : 'ROLL_INTAKE';
  type SyncState = 'idle' | 'saving' | 'ok' | 'offline' | 'elsewhere' | 'stale' | 'failed';
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  const [justSynced, setJustSynced] = useState(false);
  const wasOfflineRef = useRef(false);
  const [syncState, setSyncState] = useState<SyncState>('idle');
  const [serverOffers, setServerOffers] = useState<EntryDraftSummary[]>([]);
  type StoredDraft = { draftId?: string; baseVersion?: number; openWindow?: string; openAt?: number; savedAt: number; draftRolls: DraftRoll[]; dyePaper: string; legacySupplierId: string; legacyServiceIds: string[]; legacyTypedServices: string[]; legacyDispatchNo: string; legacyBilling: string; legacyBillingNote: string; warehouseId: string; locationId: string; movementDate: string; receiptNotes: string; saleCustomerId: string; retry: { payload: string; id: string } | null };
  const [localOffers, setLocalOffers] = useState<StoredDraft[]>([]);
  const errRef = useRef<HTMLDivElement | null>(null);
  const snapshotRef = useRef<StoredDraft | null>(null);
  const forceNextPushRef = useRef(false);
  /** خدمات المسودة المستعادة: تُعاد بعد أن يصفّر تأثير تغيّر المورد القائمةَ. */
  const restoredServicesRef = useRef<{ supplierId: string; serviceIds: string[]; typed: string[] } | null>(null);
  const hadDraftsRef = useRef(false);
  // كل مسودة بمفتاح خاص بها (draftId): نافذتان بالمتصفح نفسه لا تكتب إحداهما فوق الأخرى
  const draftPrefix = `clotex.intakeDraft.v2:${isLegacy ? 'legacy' : receiptJobId ? 'job-' + receiptJobId : 'intake-' + intakeOperationId}:`;
  const draftKey = draftPrefix + draftId;
  const clearStoredDraft = () => { try { localStorage.removeItem(draftPrefix + draftIdRef.current); } catch { /* ignore */ } hadDraftsRef.current = false; };
  // استعادة مسودة غير محفوظة (إغلاق المتصفح/تحديث الصفحة/فشل الحفظ/انقطاع الاتصال)
  useEffect(() => {
    if (isEditMode) return;
    try {
      const found: StoredDraft[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i); if (!k || !k.startsWith(draftPrefix)) continue;
        try { const st = JSON.parse(localStorage.getItem(k) ?? '') as StoredDraft; if (st?.draftId && st.draftRolls?.length && st.draftId !== draftIdRef.current) found.push(st); } catch { /* تالفة: تُتجاهل */ }
      }
      setLocalOffers(found.sort((a, b) => b.savedAt - a.savedAt));
    } catch { /* ignore */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const applyRestore = (st: StoredDraft) => {
    if (st.draftId) { draftIdRef.current = st.draftId; setDraftId(st.draftId); serverVersionRef.current = st.baseVersion ?? 0; }
    draftRollsRef.current = st.draftRolls; setDraftRolls(st.draftRolls);
    setDyePaper(st.dyePaper ?? ''); setLegacySupplierId(st.legacySupplierId ?? ''); setLegacyServiceIds(st.legacyServiceIds ?? []); setLegacyTypedServices(st.legacyTypedServices ?? []);
    setLegacyDispatchNo(st.legacyDispatchNo ?? ''); setLegacyBilling(st.legacyBilling ?? 'UNKNOWN'); setLegacyBillingNote(st.legacyBillingNote ?? '');
    if (st.warehouseId && !intakeOperationId) setWarehouseId(st.warehouseId);
    if (!intakeOperationId) setLocationId(st.locationId ?? '');
    if (st.movementDate) setMovementDate(st.movementDate); setReceiptNotes(st.receiptNotes ?? ''); setSaleCustomerId(st.saleCustomerId ?? '');
    restoredServicesRef.current = st.legacySupplierId ? { supplierId: st.legacySupplierId, serviceIds: st.legacyServiceIds ?? [], typed: st.legacyTypedServices ?? [] } : null;
    if (isReceipt && st.warehouseId && st.dyePaper?.trim()) setReceiptStep(2); // قائمة الأتواب لا تظهر إلا بالخطوة 2
    retryRef.current = st.retry ?? null; hadDraftsRef.current = true; setLocalOffers([]); setServerOffers([]);
  };
  // حفظ تلقائي محلي عند كل تغيير (لا يدخل المخزون ولا الحركات المحاسبية: مجرد نسخة في المتصفح)
  useEffect(() => {
    if (isEditMode) return;
    if (draftRolls.length === 0) { if (hadDraftsRef.current) { clearStoredDraft(); void discardEntryDraft(draftIdRef.current).catch(() => undefined); } return; }
    hadDraftsRef.current = true;
    try {
      const st: StoredDraft = { draftId: draftIdRef.current, baseVersion: serverVersionRef.current, savedAt: Date.now(), openWindow: WINDOW_ID, openAt: Date.now(), draftRolls, dyePaper, legacySupplierId, legacyServiceIds, legacyTypedServices, legacyDispatchNo, legacyBilling, legacyBillingNote, warehouseId, locationId, movementDate, receiptNotes, saleCustomerId, retry: retryRef.current };
      snapshotRef.current = st;
      localStorage.setItem(draftKey, JSON.stringify(st));
    } catch { /* امتلاء التخزين: لا يعطّل الإدخال */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftRolls, dyePaper, legacySupplierId, legacyServiceIds, legacyTypedServices, legacyDispatchNo, legacyBilling, legacyBillingNote, warehouseId, locationId, movementDate, receiptNotes, saleCustomerId]);
  useEffect(() => {
    if (isEditMode) return;
    const t = window.setInterval(() => { const st = snapshotRef.current; if (st && draftRollsRef.current.length) { try { st.openAt = Date.now(); localStorage.setItem(draftPrefix + draftIdRef.current, JSON.stringify(st)); } catch { /* */ } } }, 20_000);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // تحذير قبل إغلاق/تحديث الصفحة وفيها أتواب لم تُحفظ
  useEffect(() => {
    if (draftRolls.length === 0) return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [draftRolls.length]);
  // ── مزامنة المسودة مع الخادم: استعادة من جهاز آخر؛ المحلي يستمر عند انقطاع الاتصال وتُرسل النسخة عند عودته ──
  const pushingRef = useRef(false);
  const pushAgainRef = useRef(false);
  const pushDraft = async (force = false): Promise<void> => {
    // دفعة واحدة في الوقت نفسه (وإلا تسابق طلبان بالنسخة نفسها فيُرفض الثاني كأنه تعارض)؛ الطلب اللاحق يُدمج بدفعة تالية
    if (pushingRef.current) { pushAgainRef.current = true; if (force) forceNextPushRef.current = true; return; }
    const snap = snapshotRef.current;
    if (isEditMode || !snap || draftRollsRef.current.length === 0) return;
    pushingRef.current = true;
    setSyncState('saving');
    try {
      const r = await saveEntryDraft(draftIdRef.current, {
        kind: draftKind, title: dyePaper.trim() ? `مصبغة: ${dyePaper.trim()}` : undefined, payload: snap as unknown as Record<string, unknown>, rollCount: snap.draftRolls.length,
        baseVersion: serverVersionRef.current, windowId: WINDOW_ID, force: force || forceNextPushRef.current || undefined,
      });
      forceNextPushRef.current = false; serverVersionRef.current = r.version; setSyncState('ok'); setLastSavedAt(Date.now());
      if (wasOfflineRef.current) { wasOfflineRef.current = false; setJustSynced(true); window.setTimeout(() => setJustSynced(false), 6000); }
    } catch (e) {
      const body = (e as { body?: { code?: string; serverVersion?: number; lastWindow?: string } }).body;
      const code = body?.code;
      if (code === 'DRAFT_STALE' && body?.lastWindow === WINDOW_ID && typeof body.serverVersion === 'number') {
        // الكاتب الأخير هو هذه النافذة نفسها (ضاع الرد بانقطاع الاتصال): ليست نسخة غيري، فنتبنّى رقم الخادم ونعيد
        serverVersionRef.current = body.serverVersion; pushAgainRef.current = true; setSyncState('saving');
      } else {
        const status = (e as { statusCode?: number }).statusCode ?? 0;
        const next: SyncState = code === 'DRAFT_OPEN_ELSEWHERE' ? 'elsewhere' : code === 'DRAFT_STALE' ? 'stale' : status === 0 ? 'offline' : 'failed';
        if (next === 'offline') wasOfflineRef.current = true;
        setSyncState(next);
      }
    } finally {
      pushingRef.current = false;
      if (pushAgainRef.current) { pushAgainRef.current = false; void pushDraft(); }
    }
  };
  useEffect(() => {
    if (isEditMode || draftRolls.length === 0 || syncState === 'elsewhere' || syncState === 'stale') return;
    const t = window.setTimeout(() => void pushDraft(), 2500);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftRolls, dyePaper, legacySupplierId, legacyServiceIds, legacyTypedServices, legacyDispatchNo, legacyBilling, legacyBillingNote, warehouseId, locationId, movementDate, receiptNotes, saleCustomerId]);
  useEffect(() => {
    if (isEditMode) return;
    const beat = window.setInterval(() => { if (draftRollsRef.current.length && (syncState === 'ok' || syncState === 'offline' || syncState === 'failed')) void pushDraft(); }, 45_000);
    const online = () => { if (draftRollsRef.current.length && syncState !== 'elsewhere' && syncState !== 'stale') void pushDraft(); };
    window.addEventListener('online', online);
    return () => { window.clearInterval(beat); window.removeEventListener('online', online); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [syncState]);
  useEffect(() => {
    if (isEditMode) return;
    void listEntryDrafts(draftKind).then((l) => setServerOffers(l.filter((x) => x.id !== draftIdRef.current))).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const restoreFromServer = async (o: EntryDraftSummary) => {
    if (o.openElsewhere && !window.confirm('هذه المسودة مفتوحة الآن في نافذة/جهاز آخر. الاستعادة هنا ستنقل التحرير إليك. متابعة؟')) return;
    try {
      const d = await getEntryDraft(o.id);
      const st = d.payload as unknown as StoredDraft;
      applyRestore({ ...st, draftId: o.id, baseVersion: d.version });
      forceNextPushRef.current = true; setServerOffers([]); setSyncState('idle');
    } catch (e) { setSaveError((e as Error).message || 'تعذّرت استعادة المسودة'); }
  };
  type Offer = { id: string; rollCount: number; at: number; title: string | null; local?: StoredDraft; server?: EntryDraftSummary; elsewhere: boolean };
  const offers: Offer[] = (() => {
    const m = new Map<string, Offer>();
    for (const l of localOffers) m.set(l.draftId!, { id: l.draftId!, rollCount: l.draftRolls.length, at: l.savedAt, title: l.dyePaper ? `مصبغة: ${l.dyePaper}` : null, local: l, elsewhere: !!l.openWindow && l.openWindow !== WINDOW_ID && Date.now() - (l.openAt ?? 0) < 60_000 });
    for (const sv of serverOffers) {
      const o = m.get(sv.id);
      const elsewhere = sv.openElsewhere && sv.openWindow !== WINDOW_ID;
      if (o) { o.server = sv; o.elsewhere = o.elsewhere || elsewhere; if ((o.local?.baseVersion ?? 0) < sv.version) { o.rollCount = sv.rollCount; o.at = new Date(sv.updatedAt).getTime(); } }
      else m.set(sv.id, { id: sv.id, rollCount: sv.rollCount, at: new Date(sv.updatedAt).getTime(), title: sv.title, server: sv, elsewhere });
    }
    return [...m.values()].sort((a, b) => b.at - a.at);
  })();
  const restoreOffer = async (o: Offer) => {
    if (o.elsewhere && !window.confirm('هذه المسودة مفتوحة الآن في نافذة/جهاز آخر. الاستكمال هنا ينقل التحرير إليك. متابعة؟')) return;
    const localNewer = o.local && (!o.server || (o.local.baseVersion ?? 0) >= o.server.version);
    if (localNewer && o.local) { applyRestore(o.local); forceNextPushRef.current = true; setSyncState('idle'); return; }
    if (o.server) await restoreFromServer({ ...o.server, openElsewhere: false });
  };
  const discardOffer = (o: Offer) => {
    try { localStorage.removeItem(draftPrefix + o.id); } catch { /* */ }
    void discardEntryDraft(o.id).catch(() => undefined);
    setLocalOffers((l) => l.filter((x) => x.draftId !== o.id)); setServerOffers((l) => l.filter((x) => x.id !== o.id));
  };
  const finishServerDraft = () => {
    void completeEntryDraft(draftIdRef.current).catch(() => undefined);
    const nid = crypto.randomUUID(); draftIdRef.current = nid; setDraftId(nid); serverVersionRef.current = 0; setSyncState('idle'); snapshotRef.current = null;
  };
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

  const receiptOpenLines = receipt ? receipt.data.lines.filter((l) => Number(l.sent_length_m) - Number(l.returned_m) - Number(l.shortage_m) > 0.0005) : [];
  const receiptItems = [...new Map(receiptOpenLines.map((l) => [String(l.sent_item_id ?? l.item_id ?? ''), `${l.item_name} / ${l.internal_code}`])).entries()].filter(([k]) => k);
  const receiptRemaining = receipt
    ? Math.max(0, receipt.data.lines.reduce((n, l) => n + Number(l.sent_length_m) - Number(l.returned_m) - Number(l.shortage_m) + Number(l.excess_m), 0))
    : 0;
  const toMeters = (d: DraftRoll) => (d.lengthType === 'meter' ? d.length : d.length * 0.9144);
  const draftMeters = draftRolls.reduce((n, d) => n + (d.byWeight ? Number(d.weight) || 0 : toMeters(d)), 0);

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

  const selectMaterialName = (category: ApiCategory) => {
    setName(category.name);
    setCatL1Id(category.id);
    setCatL2Id('');
    setCatL3Id('');
    setCatL4Id('');
  };

  const handleMaterialNameChange = (value: string) => {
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
          try {
            apiItem = await createFabricItem({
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
            });
          } catch (error2) {
            if (!(error2 instanceof ApiRequestError && error2.statusCode === 409)) throw error2;
            apiItem = (await listFabricItems({ search: internalCode, pageSize: 100 })).data.find(
              (item) => sameText(item.internal_code, internalCode),
            );
            if (!apiItem) throw error2;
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
        try {
          apiItem = await createFabricItem({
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
          });
        } catch (error) {
          if (!(error instanceof ApiRequestError && error.statusCode === 409)) throw error;
          apiItem = (await listFabricItems({ search: internalCode, pageSize: 100 })).data.find(
            (item) => sameText(item.internal_code, internalCode),
          );
          if (!apiItem) throw error;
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

  // اللوط يبقى كما هو بين الأتواب إلى أن يغيّره المستخدم (لا يُفرَّغ بعد الإضافة)
  const resetEntryFieldsForNextRoll = () => {
    if (retainEntryFields) {
      setLength('');
      setWeight('');
      setBarcode('');
      void generateBarcode();
    } else {
      setLength('');
      setWeight('');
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
      draftRollsRef.current = isEdit ? draftRollsRef.current.map((d) => (d.localId === editingDraftId ? draftR : d)) : [...draftRollsRef.current, draftR];
      setDraftRolls((prev) => (isEdit ? prev.map((d) => (d.localId === editingDraftId ? draftR : d)) : [...prev, draftR]));
      setEditingDraftId(null);
      setSuccessMessage(isEdit ? t('toast.updatedDraft') : t('toast.addedToDraft', { count: draftRolls.length + 1 }));
      setTimeout(() => setSuccessMessage(''), 3000);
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
      draftRollsRef.current = draftRollsRef.current.map((d) => (d.localId === editingDraftId ? draft : d));
      setDraftRolls((prev) => prev.map((d) => (d.localId === editingDraftId ? draft : d)));
      setEditingDraftId(null);
      setSuccessMessage(t('toast.updatedDraft'));
    } else {
      draftRollsRef.current = [...draftRollsRef.current, draft];
      setDraftRolls((prev) => [...prev, draft]);
      setSuccessMessage(t('toast.addedToDraft', { count: draftRolls.length + 1 }));
    }
    setTimeout(() => setSuccessMessage(''), 3000);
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
  const handleFinalSave = async () => {
    if (saving || savingRef.current) return;
    savingRef.current = true;
    try { await handleFinalSaveInner(); } finally { savingRef.current = false; }
  };
  const handleFinalSaveInner = async () => {
    setSaveError('');
    setPrintWarning('');

    if (draftRolls.length === 0) {
      setSaveError(t('errors.noDraftRolls'));
      return;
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
      if (!isLegacy && draftMeters > receiptRemaining + 0.0005) { setSaveError(tj('lifecycle.missing.exceeds')); return; }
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
        const savedIds = rr.data?.rollIds ?? [];
        const snapshot = [...draftRolls];
        let soldInv: string | null = null;
        if (snapshot.some((d) => d.forSale) && saleCustomerId) {
          try { soldInv = await createSaleDraftFor(savedIds, snapshot); }
          catch (e) { setPendingSale({ rollIds: savedIds, drafts: snapshot }); setSaveError(`حُفظ الاستلام بنجاح، لكن تعذّر إنشاء مسودة البيع: ${(e as Error).message}. بيانات البيع محفوظة — اضغط «إعادة محاولة إنشاء فاتورة البيع».`); }
        }
        setDraftRolls([]);
        setSuccessMessage(tj('lifecycle.returnSaved') + (soldInv ? ` — مسودة بيع ${soldInv} بانتظار التسعير` : ''));
        setSessionRollIds(savedIds);
        if (autoStickers && savedIds.length) { await autoPrintRollStickers(savedIds); setTimeout(() => navigate(`/purchases/external-jobs/${receiptJobId}`), 2500); }
        else if (!savedIds.length) setTimeout(() => navigate(`/purchases/external-jobs/${receiptJobId}`), 900);
      } catch (error) {
        const body = (error as { body?: { code?: string; conflicts?: Array<{ barcode: string }> } }).body;
        if (body?.code === 'BARCODE_CONFLICT') setConflictBarcodes((body.conflicts ?? []).map((c) => c.barcode));
        setSaveError((error as { message?: string }).message ?? t('errors.saveFailedGeneric'));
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
    setDraftRolls([]);

    setEditingDraftId(null);
    setSessionRollIds((prev) => [...prev, ...savedRollIds.filter((id) => !prev.includes(id))]);
    setSuccessMessage(t('toast.allRollsSaved', { count: savedCount }));
    setTimeout(() => setSuccessMessage(''), 5000);
    setLastSavedPrintInput(lastPrintInput);
    setCatL1Id('');
    setCatL2Id('');
    setCatL3Id('');
    setCatL4Id('');
    setName('');
    resetEntryFieldsForNextRoll();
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
    setSaveError('');
    (qtyBasis === 'weight' ? document.getElementById('weight') : lengthInputRef.current)?.focus();
  };

  const handleDeleteDraft = (localId: string) => {
    draftRollsRef.current = draftRollsRef.current.filter((d) => d.localId !== localId);
    serverNextBarcodeRef.current = null;
    setDraftRolls((prev) => prev.filter((d) => d.localId !== localId));
    if (editingDraftId === localId) setEditingDraftId(null);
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
    <div className="max-w-5xl mx-auto space-y-6" dir="rtl">
      {draftRolls.length === 0 && offers.length > 0 && (
        <div data-testid="restore-draft" className="fixed top-24 inset-x-0 mx-auto max-w-2xl z-[60] bg-amber-50 text-amber-900 p-4 rounded-xl border border-amber-300 font-bold shadow-2xl space-y-2" dir="rtl">
          <div>مسودات غير مكتملة (محفوظة على هذا الجهاز و/أو على الخادم) — استكمل أو ألغِ:</div>
          {offers.map((o) => (
            <div key={o.id} data-testid="draft-offer" className="flex items-center justify-between gap-2 text-sm">
              <span>{o.title || 'مسودة'} — {o.rollCount} توب — {new Date(o.at).toLocaleString('ar')}{o.elsewhere ? ' — ⚠ مفتوحة الآن في نافذة/جهاز آخر' : ''}</span>
              <span className="flex gap-1">
                <button type="button" data-testid="restore-draft-yes" onClick={() => void restoreOffer(o)} className="rounded-lg bg-amber-600 px-3 py-1 text-white">استكمال</button>
                <button type="button" data-testid="discard-draft" onClick={() => discardOffer(o)} className="rounded-lg border border-amber-400 bg-white px-3 py-1">إلغاء</button>
              </span>
            </div>
          ))}
        </div>
      )}
              {draftRolls.length > 0 && !isEditMode && (
                <div data-testid="sync-state" data-state={syncState} className="fixed bottom-4 left-4 z-[55] rounded-full border bg-white px-3 py-1 text-xs font-bold shadow" dir="rtl">
                  {(() => {
                    const at = lastSavedAt ? new Date(lastSavedAt).toLocaleTimeString('ar', { hour: '2-digit', minute: '2-digit' }) : '';
                    if (syncState === 'saving') return 'جارٍ حفظ المسودة…';
                    if (syncState === 'offline') return 'محفوظ محلياً بانتظار الاتصال';
                    if (syncState === 'failed') return 'تعذّر الحفظ على الخادم — محفوظ محلياً';
                    if (syncState === 'ok') return justSynced ? `تمت المزامنة ✓ ${at}` : `تم حفظ المسودة ✓ ${at}`;
                    if (syncState === 'idle') return 'مسودة محلية';
                    return '';
                  })()}
                </div>
              )}
              {(syncState === 'elsewhere' || syncState === 'stale') && (
                <div data-testid="sync-conflict" className="fixed top-24 inset-x-0 mx-auto max-w-xl z-[60] bg-amber-50 text-amber-900 p-4 rounded-xl border border-amber-300 font-bold text-center shadow-2xl space-y-2" dir="rtl">
                  <div>{syncState === 'elsewhere' ? 'هذه المسودة مفتوحة الآن في نافذة/جهاز آخر؛ لن تُحفظ على الخادم من هنا حتى تستلم التحرير. ما أدخلته هنا محفوظ محلياً.' : 'توجد نسخة أحدث من هذه المسودة على الخادم (عُدّلت من نافذة/جهاز آخر). لم تُستبدل بنسختك الأقدم.'}</div>
                  <div className="flex justify-center gap-2">
                    <button type="button" data-testid="sync-take-over" onClick={() => void pushDraft(true)} className="rounded-lg bg-amber-600 px-4 py-1.5 text-white">{syncState === 'elsewhere' ? 'استلام التحرير هنا' : 'الاحتفاظ بنسختي واستبدال نسخة الخادم'}</button>
                    {syncState === 'stale' && <button type="button" onClick={async () => { try { const d = await getEntryDraft(draftIdRef.current); applyRestore({ ...(d.payload as unknown as StoredDraft), draftId: draftIdRef.current, baseVersion: d.version }); setSyncState('idle'); } catch { /* */ } }} className="rounded-lg border border-amber-400 bg-white px-4 py-1.5">تحميل نسخة الخادم</button>}
                  </div>
                </div>
              )}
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
      <div className="flex justify-between items-end">
        <div className="flex items-center gap-4">
          <button onClick={() => navigate(-1)} className="p-2 bg-white border border-slate-200 rounded-lg text-slate-600 hover:bg-slate-50 transition">
            <ArrowRight className="w-5 h-5" />
          </button>
          <div>
            <h2 className="text-2xl font-bold text-slate-900">{isLegacy ? 'استلام مصنعية من البرنامج القديم' : isReceipt ? tj('receiptScreen.title', { no: receipt?.data.job.job_no ?? '' }) : t('page.title')}</h2>
            <p className="text-slate-500 mt-1">{isLegacy ? 'نفس شاشة إدخال الأتواب — بلا إرسالية سابقة ولا خصم من المخزون الحالي' : isReceipt ? tj('receiptScreen.subtitle') : t('page.subtitle')}</p>
          </div>
        </div>
        <div className="flex items-center gap-3">
          <button 
            type="button"
            onClick={() => navigate(isLegacy ? '/purchases/external-jobs' : isReceipt ? `/purchases/external-jobs/${receiptJobId}` : '/inventory')}
            className="bg-white border border-slate-200 text-slate-700 px-4 py-2 rounded-lg hover:bg-slate-50 transition shadow-sm font-medium"
          >
            {t('page.cancel')}
          </button>
          {(isLegacy || isReceipt) && (
            <label className="flex items-center gap-2 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-sm font-bold text-indigo-900">
              <input type="checkbox" checked={autoStickers} onChange={(e) => toggleAutoStickers(e.target.checked)} />
              طباعة الستيكرات تلقائياً بعد الحفظ
            </label>
          )}
          <button
            onClick={isEditMode ? handleSave : handleFinalSave}
            disabled={saving || finalizing || (!isEditMode && draftRolls.length === 0)}
            className="bg-indigo-600 text-white px-6 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-700 transition shadow-sm font-medium disabled:opacity-60 disabled:cursor-not-allowed"
          >
            <Save className="w-4 h-4" />
            <span>
              {finalizing
                ? t('intakeContext.finalizing')
                : saving ? t('page.saving') : (isEditMode ? t('page.saveItem') : isReceipt ? tj('receiptScreen.confirmAll') : t('page.saveAllRolls'))}
            </span>
          </button>
        </div>
      </div>

      {intakeOperation && (
        <div className="rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-3 flex flex-wrap items-center gap-4 text-sm">
          <span className="font-black text-indigo-900">
            {t('intakeContext.bannerTitle', { orderNo: intakeOperation.order_no })}
          </span>
          <span className="text-indigo-700">
            {t(`intakeContext.action.${intakeOperation.action_type}`)}
          </span>
          <span className="text-indigo-700">
            {activeWarehouses.find((w) => w.id === intakeOperation.warehouse_id)?.name}
          </span>
          {intakeOperation.status === 'DRAFT' && (intakeOperation.rolls_count ?? 0) > 0 && (
            <>
              <span className="text-amber-800 font-bold">{t('intakeContext.pendingFinalize', { count: intakeOperation.rolls_count })}</span>
              <Link to={`/purchases/intake-operations/${intakeOperation.id}`} className="rounded-lg border border-indigo-300 bg-white px-3 py-1.5 font-black text-indigo-700 hover:bg-indigo-50" data-testid="intake-review-link">مراجعة الأتواب المدخلة</Link>
              <button
                type="button"
                data-testid="intake-finalize-existing"
                onClick={() => void handleFinalizeExisting()}
                disabled={finalizing || saving}
                className="rounded-lg bg-indigo-600 px-3 py-1.5 font-black text-white hover:bg-indigo-700 disabled:opacity-50"
              >
                {finalizing ? t('intakeContext.finalizing') : t('intakeContext.finalizeExisting')}
              </button>
            </>
          )}
        </div>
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
        return (
        <div className="space-y-4 rounded-xl border border-indigo-200 bg-indigo-50/60 p-4">
          {!isLegacy && <div className="grid grid-cols-3 gap-2 rounded-lg border bg-white p-3 text-center text-sm">
            <div><div className="text-xs text-slate-500">{isReceiptKg ? 'إجمالي المرسل (كغ)' : tj('lifecycle.totalSent')}</div><b>{receipt ? receipt.data.lines.reduce((n, l) => n + Number(l.sent_length_m) + Number(l.excess_m), 0).toFixed(3) : '—'}</b></div>
            <div><div className="text-xs text-slate-500">{isReceiptKg ? 'إجمالي المستلم (كغ)' : tj('lifecycle.totalReceived')}</div><b>{receipt ? receipt.data.lines.reduce((n, l) => n + Number(l.returned_m), 0).toFixed(3) : '—'}</b></div>
            <div><div className="text-xs text-slate-500">{isReceiptKg ? 'المتبقي (كغ)' : tj('lifecycle.totalRemaining')}</div><b className="text-amber-700">{Math.max(0, receiptRemaining - draftMeters).toFixed(3)}</b></div>
          </div>}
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
      <ItemImageControl
        enabled={showImageUpload}
        imageUrl={imageUrl}
        onToggle={handleToggleImageUpload}
        onImageChange={handleImageChange}
        onClear={() => setImageUrl('')}
      />

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-6 border-b border-slate-200 flex items-center gap-2 bg-slate-50">
           <FileText className="w-5 h-5 text-indigo-600" />
           <h3 className="font-bold text-slate-800 text-lg">{t('page.dataSectionTitle')}</h3>
        </div>
        
        <div className="p-8">
          <div className="flex flex-col lg:flex-row gap-8">
            
            {/* Right Side Cards (RTL) / Quick inputs */}
            <div className="lg:w-1/3 flex flex-col gap-6 order-1">
              <div className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white p-2 text-sm font-bold" role="group" aria-label="طريقة إدخال الكمية">
                <span className="text-slate-500 px-1">الإدخال بـ</span>
                <button type="button" onClick={() => setQtyBasis('length')} className={`flex-1 rounded-lg px-3 py-1.5 ${qtyBasis === 'length' ? 'bg-indigo-600 text-white' : 'bg-slate-50 text-slate-700'}`}>الطول</button>
                <button type="button" onClick={() => { setQtyBasis('weight'); setLengthType('meter'); }} className={`flex-1 rounded-lg px-3 py-1.5 ${qtyBasis === 'weight' ? 'bg-emerald-600 text-white' : 'bg-slate-50 text-slate-700'}`}>الوزن (كغ)</button>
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
                    onChange={e => setWeightMultiplier(e.target.value === '' ? '' : Number(e.target.value))}
                    onKeyDown={handleKeyDown}
                    onWheel={e => e.currentTarget.blur()}
                    placeholder="150" 
                    step="0.01"
                    className="w-32 bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-slate-500 transition shadow-sm font-mono text-center text-xl font-bold py-2 text-slate-700" 
                    dir="ltr"
                  />
               </div>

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
                      : 'bg-indigo-50 border-indigo-200 text-indigo-700 hover:bg-indigo-100'
                  }`}
                >
                  {editingDraftId ? t('draftList.updateButton') : t('draftList.addButton')}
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

              {successMessage && (
                <div className="bg-emerald-100 text-emerald-800 p-4 rounded-xl border border-emerald-200 font-bold text-center animate-in fade-in slide-in-from-top-2 duration-300 shadow-sm space-y-3">
                  <div>{successMessage}</div>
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
                  onChange={e => setLotNumber(e.target.value)}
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
                     onChange={e => setRollWidth(e.target.value === '' ? '' : Number(e.target.value))}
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
      </>}
    </div>
  );
};

type DraftSortMode = 'insertOrder' | 'newest' | 'material' | 'color';

const DraftRollsPanel = ({
  draftRolls,
  categoryApiTree,
  onEdit,
  onDelete,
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
      sortBy === mode ? 'bg-indigo-600 text-white' : 'bg-white text-slate-600 border border-slate-200 hover:bg-slate-50'
    }`;

  return (
    <div className="border-t border-slate-200 p-6 sm:p-8 bg-slate-50/60">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
        <h3 className="font-bold text-slate-800 text-base">
          {t('draftList.title', { count: draftRolls.length })}
        </h3>
        <EntryTotals rolls={draftRolls.length}
          meters={draftRolls.reduce((n, d) => n + (d.byWeight ? 0 : (d.lengthType === 'meter' ? Number(d.length) : Number(d.length) * 0.9144) || 0), 0)}
          kg={draftRolls.reduce((n, d) => n + (Number(d.weight) || 0), 0)} />
        {draftRolls.length > 1 && (
          <div className="flex items-center gap-1.5">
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
      {draftRolls.length === 0 ? (
        <p className="text-sm text-slate-500">{t('draftList.empty')}</p>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-slate-100 text-slate-600 text-xs font-bold">
                <th className="px-3 py-2 text-right">{t('draftList.colIndex')}</th>
                <th className="px-3 py-2 text-right">{t('draftList.colBarcode')}</th>
                <th className="px-3 py-2 text-right">{t('draftList.colMaterialName')}</th>
                <th className="px-3 py-2 text-right">{t('draftList.colMaterialCode')}</th>
                <th className="px-3 py-2 text-right">{t('draftList.colColor')}</th>
                <th className="px-3 py-2 text-right">{t('draftList.colLength')}</th>
                <th className="px-3 py-2 text-right">{t('draftList.colWeight')}</th>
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
            <tbody>
              {displayedDraftRolls.map((draft, index) => (
                <tr key={draft.localId} data-conflict={conflictBarcodes.includes(draft.barcode) ? '1' : undefined} className={`border-t border-slate-100 ${conflictBarcodes.includes(draft.barcode) ? 'bg-rose-100 ring-1 ring-rose-400' : draft.forSale ? 'bg-emerald-50/50' : ''}`}>
                  <td className="px-3 py-2 text-slate-500 font-mono">{index + 1}</td>
                  <td className="px-3 py-2 font-mono text-left" dir="ltr">{draft.barcode || '—'}{stageHint ? <StageBadge stage={stageHint} /> : null}</td>
                  <td className="px-3 py-2">{materialName(draft) || '—'}</td>
                  <td className="px-3 py-2 font-mono text-left" dir="ltr">{materialCode(draft) || '—'}</td>
                  <td className="px-3 py-2">{colorName(draft) || '—'}</td>
                  <td className="px-3 py-2 font-mono">
                    {draft.byWeight
                      ? `${Number(draft.weight || draft.length || 0).toFixed(2)} كغ`
                      : `${draft.length} ${draft.lengthType === 'yard' ? t('units.yard') : t('units.meter')}`}
                  </td>
                  <td className="px-3 py-2 font-mono">{draft.weight} {draft.byWeight ? 'كغ' : 'kg'}</td>
                  <td className="px-3 py-2 font-mono">{draft.lotNumber || '—'}</td>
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
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => onEdit(draft.localId)}
                        title={t('draftList.editTitle')}
                        className="p-1.5 rounded-lg text-slate-500 hover:text-indigo-600 hover:bg-indigo-50 transition"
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
              ))}
            </tbody>
            <tfoot data-testid="draft-totals">
              <tr className="bg-slate-100 font-bold text-slate-800">
                <td className="px-3 py-2" colSpan={5}>الإجمالي — {displayedDraftRolls.length} توب</td>
                <td className="px-3 py-2">{displayedDraftRolls.filter((d) => !d.byWeight).reduce((n, d) => n + (d.lengthType === 'meter' ? d.length : d.length * 0.9144), 0).toFixed(2)} م</td>
                <td className="px-3 py-2">{displayedDraftRolls.reduce((n, d) => n + (Number(d.weight) || 0), 0).toFixed(2)} كغ</td>
                <td className="px-3 py-2" colSpan={showForSale ? 3 : 2} />
              </tr>
            </tfoot>
          </table>
        </div>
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
