import { byIdInPane } from '../../lib/workspace/tabContext';
import { SmartPartySearch } from '../../components/SmartPartySearch';
import {
  CartelaSpecsNoticeBanner,
  useCartelaSpecsAutoFill,
} from '../../components/cartela/hub/CartelaSpecsNoticeBanner';
import { useDefaultCurrency } from '../../hooks/useDefaultCurrency';
import { previewRollLabels } from '../../lib/api/labelsApi';
import { printRollLabels } from '../../lib/printing/printRollLabels';
import { DraftRollsPanel, findCategoryById, type DraftRoll } from '../../components/inventory/DraftRollsPanel';
import { MaterialSearchField } from '../../components/inventory/MaterialSearchField';
import { EntrySection, SalesTotalsBar, entryFieldClass, entryLabelClass } from '../../components/invoices/SalesEntryLayout';
import { BarcodeScanButton } from '../../components/common/BarcodeScanner';
import type { MaterialMatch } from '../../lib/inventory/materialSearch';
import {
  createScanBuffer, findLabelColor, isOtherMaterial, looksLikeBarcode, printedCodes, readRollBarcode, readRollLabel, type LabelNames, type RollLabel,
} from '../../lib/inventory/rollBarcodeInput';
import { playWarningBeep } from '../../lib/rollScan';
import { selectOnFocus } from '../../lib/selectOnFocus';
import { setLauncherDock } from '../../lib/launcherDock';
import { confirmLeave, useSmartBack, useUnsavedChanges } from '../../lib/smartBack';
import { createItemCreationSlip } from '../../lib/api/intakeDispatchSlipsApi';
import { fetchMe, type AuthUser } from '../../lib/api/authApi';
import { canPriceUser } from '../../lib/priceAccess';
import React, { useState, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowRight, ChevronDown, ImagePlus, Lock, Plus, Printer, RefreshCw, Upload, X } from 'lucide-react';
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
import { createFabricItem, getFabricItemColors, listFabricItems, updateFabricItem } from '../../lib/api/fabricItemsApi';
import { normalizeItemUnit } from '../../lib/saleUnit';
import { listPatterns, SEASON_LABELS, SEASON_ORDER, type FabricPattern, type FabricSeason } from '../../lib/api/seasonApi';
import {
  createItemEditFailureMessage,
  resolveFabricItemForCreateItemEdit,
} from '../../lib/inventory/createItemEditIdentity';
import {
  buildCreateItemDraftOrderKey,
  insertRollAfterId,
  moveRollById,
  restoreCreateItemDraftSnapshot,
  serializeCreateItemDraftSnapshot,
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
import { sentFabrics } from '../../lib/externalSentFabrics';
import { sentCategory } from '../../lib/externalJobFlow';
import { ManufacturingNextStep } from '../../components/purchases/ManufacturingNextStep';
import { useLiveRefresh } from '../../lib/liveSync';
import { todayYmd } from '../../lib/businessDate';

const INVENTORY_SHOW_ITEM_IMAGE_KEY = 'inventory_show_item_image_upload';
const INVENTORY_LOW_STOCK_THRESHOLD_KEY = 'inventory_low_stock_threshold';
const INVENTORY_AUTO_PRINT_KEY = 'inventory_create_item_auto_print';
const RETAIN_ENTRY_FIELDS_KEY = 'inventory_create_item_retain_fields';
const EMPTY_FIELD_MARKER = '0';
/** بلا أسهم الزيادة والنقصان: تأخذ من عرض الخانة وتغيّر الرقم بلمسة خاطئة. */
const NO_SPIN = '[appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none';
const CARD = 'rounded-xl border border-[#E5E3EB] bg-white p-3.5';

/** الحقل الذي رُفض التوب بسببه: يُلوَّن ويعود التركيز إليه. */
type EntryField = 'barcode' | 'quantity' | 'material' | 'design' | 'width' | 'gsm' | 'receiptItem' | 'responsible';

function emptyAsZero(value: string): string {
  return value.trim() || EMPTY_FIELD_MARKER;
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

/** ألوان أُنشئت من هذه الشاشة: الخامة + الاسم + الكود ← المعرّف. لا يراها الخادم على توب قبل حفظ الدفعة. */
const createdColors = new Map<string, string>();

const isPlainColor = (code: string | null | undefined, name: string) => ['', '0'].includes((code ?? '').trim()) || sameText(code, name);

/**
 * سجل اللون الذي تستعمله الخامة نفسها. البحث بالخامة لا بالاسم: قائمة الألوان مقصوصة عند 100،
 * وقد يحمل الاسم الواحد مئات السجلات لخامات أخرى.
 */
async function findItemColorId(itemId: string, name: string, code: string): Promise<string | null> {
  const plain = isPlainColor(code, name);
  const matches = (colorName: string | null | undefined, colorCode: string | null | undefined) =>
    sameText(colorName, name) && (plain ? isPlainColor(colorCode, name) : sameText(colorCode, code));
  const current = (await getFabricItemColors(itemId)).find((color) => matches(color.name_ar, color.color_code));
  if (current) return current.color_id;
  // نفدت أتواب اللون: سجله ما زال على أتواب الخامة المباعة
  for (let page = 1, seen = 0; ; page += 1) {
    const { data, total } = await listFabricRolls({ itemId, search: name, page, pageSize: 200 });
    const used = data.find((roll) => roll.color_id && matches(roll.color_name_ar, roll.color_code));
    if (used) return used.color_id;
    seen += data.length;
    if (!data.length || seen >= total) return null;
  }
}

async function ensureFabricColorId(itemId: string, colorName: string, colorCode: string): Promise<string | null> {
  if (!colorName && !colorCode) return null;
  const name = colorName || colorCode;
  const code = colorCode || colorName;
  const plain = isPlainColor(code, name);
  const key = `${itemId}|${normalizeText(name)}|${plain ? '' : normalizeText(code)}`;
  const known = createdColors.get(key) ?? await findItemColorId(itemId, name, code);
  if (known) return known;
  // لون بكود معرّف في الشركة يُستعمل كما كان؛ اللون بلا كود يخص خامته وحدها فلا يُربط بسجل خامة أخرى
  if (!plain) {
    const listed = (await listFabricColors({ search: name, colorCode: code, pageSize: 100 })).data;
    const shared = findMatchingFabricColor(listed, code, name);
    if (shared) return shared.id;
  }
  const created = await createFabricColor({ name_ar: name, color_code: plain ? '' : code, notes: 'تم إنشاؤه تلقائياً من شاشة إنشاء مادة جديدة.' });
  createdColors.set(key, created.id);
  return created.id;
}

function sameText(a: string | null | undefined, b: string): boolean {
  return normalizeText(a ?? '') === normalizeText(b);
}

/** وزن توب المتر المحسوب من الطول والعرض وGSM، ما لم يكتب المستخدم الوزن الفعلي. */
function meterRollWeight(roll: { length: number | ''; lengthType: 'meter' | 'yard'; rollWidth: number | ''; widthUnit: 'inch' | 'cm'; weightMultiplier: number | '' }): number | null {
  if (roll.length === '' || roll.weightMultiplier === '' || roll.rollWidth === '') return null;
  const meters = roll.lengthType === 'yard' ? Number(roll.length) * 0.9144 : Number(roll.length);
  const width = roll.widthUnit === 'inch' ? Number(roll.rollWidth) * 0.0254 : Number(roll.rollWidth) / 100;
  return parseFloat(((meters * width * Number(roll.weightMultiplier)) / 1000).toFixed(2));
}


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
  const { t, i18n } = useTranslation('createItem');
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
  const [warehousesFailed, setWarehousesFailed] = useState(false);
  const [warehousesReload, setWarehousesReload] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [lastSavedPrintInput, setLastSavedPrintInput] = useState<AdHocLabelInput | null>(null);
  const [intakeOperation, setIntakeOperation] = useState<ApiIntakeOperation | null>(null);
  const [intakeMeta, setIntakeMeta] = useState<IntakeReviewOperation | null>(null);
  const headerMenuRef = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const closeOutside = (e: PointerEvent) => {
      const menu = headerMenuRef.current;
      if (menu?.open && !menu.contains(e.target as Node)) menu.open = false;
    };
    document.addEventListener('pointerdown', closeOutside);
    return () => document.removeEventListener('pointerdown', closeOutside);
  }, []);
  /** `material` يربط القفل بخامته: قفل الخامة السابقة لا يقلب وحدة التوب المختار بعدها. */
  const [serverUnitLock, setServerItemUnitLock] = useState<{ basis: 'weight' | 'length'; label: string; material: string } | null>(null);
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
  const [barcodeInput, setBarcode] = useState('');
  const [lotNumber, setLotNumber] = useState('');
  const retainedLotRef = useRef('');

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
  /** يتغيّر مع كل كتابة أو توليد: رقم وصل متأخراً لا يكتب فوق باركود مسحه المستخدم في الأثناء. */
  const barcodeSeqRef = useRef(0);
  /** أتواب أُضيفت قبل وصول رقمها من الخادم. */
  const awaitingBarcodeRef = useRef(new Map<number, string>());
  const [pendingBarcodeSeq, setPendingBarcodeSeq] = useState<number | null>(null);
  const generateBarcode = async () => {
    barcodeSeqRef.current += 1;
    const seq = barcodeSeqRef.current;
    setPendingBarcodeSeq(seq);
    try {
      // كل توب يأخذ رقمه من الخادم فيُحجز في قاعدة البيانات فوراً وبشكل دائم (لا عدّ محلي ولا انتهاء صلاحية).
      const generated = await getNextRollBarcode(draftIdRef.current);
      autoBarcodesRef.current.add(generated);
      const rollId = awaitingBarcodeRef.current.get(seq);
      if (rollId) {
        const next = draftRollsRef.current.map((d) => (d.localId === rollId && !d.barcode ? { ...d, barcode: generated } : d));
        draftRollsRef.current = next;
        setDraftRolls(next);
      } else if (barcodeSeqRef.current === seq) {
        setBarcode(generated);
      }
    } catch {
      // احتياطي صامت — الخانة تبقى كما هي؛ التوليد التسلسلي الحقيقي بالخادم يعمل عند الحفظ لو تُركت فارغة.
    } finally {
      awaitingBarcodeRef.current.delete(seq);
      setPendingBarcodeSeq((cur) => (cur === seq ? null : cur));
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
  /** خانة الكمية نفسها للمتر والكيلو. */
  const lengthInputRef = React.useRef<HTMLInputElement>(null);
  const barcodeRef = useRef<HTMLInputElement>(null);
  const manualWeightRef = useRef(false);
  const materialRef = useRef<HTMLInputElement>(null);
  /** المستخدم يمسح باركودات جاهزة: يعود المؤشر للباركود بعد كل توب ولا يُحجز رقم جديد. */
  const typedBarcodeModeRef = useRef(false);
  const barcodeAdvancedAtRef = useRef(0);
  const barcodeSettleRef = useRef(0);
  const labelColorRef = useRef('');
  /** أسماء وأكواد لصاقات الخامة المختارة؛ null ما دامت تُحمَّل. */
  const labelNamesRef = useRef<LabelNames | null>(null);
  const refusalRef = useRef('');
  const scanBufferRef = useRef(createScanBuffer());
  const [labelToAdd, setLabelToAdd] = useState(0);
  const [errorField, setErrorField] = useState<EntryField | null>(null);
  const [materialCollapsed, setMaterialCollapsed] = useState(false);
  const [detailsOpenKey, setDetailsOpenKey] = useState(0);

  /* ─── وضع استلام دفعة من مصنعية خارجية: نفس هذه الشاشة، والمرجع هو الكمية الإجمالية للمهمة ─── */
  const [receipt, setReceipt] = useState<ManufacturingResponse | null>(null);
  const [receiptStep, setReceiptStep] = useState<1 | 2>(1);
  const [locations, setLocations] = useState<{ id: string; name: string }[]>([]);
  const [locationId, setLocationId] = useState('');
  const [dyePaper, setDyePaper] = useState('');
  const [movementDate, setMovementDate] = useState(() => todayYmd());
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
  /** التوب الذي خالف لونه التصنيف فأوقف الاستلام: يُلوَّن صفه وتبقى كل الأتواب المدخلة. */
  const [conflictRollId, setConflictRollId] = useState<string | null>(null);
  const showReceiptError = (error: unknown) => {
    const err = error as { message?: string; body?: { conflict?: { line?: number } | null } };
    const message = err.message || t('errors.saveFailedGeneric');
    const line = err.body?.conflict?.line;
    setConflictRollId((line && draftRollsRef.current[line - 1]?.localId) || null);
    setSaveError(line ? t('errors.draftRollFailed', { index: line, message, interpolation: { escapeValue: false } }) : message);
  };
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
  // تحذير قبل مغادرة الشاشة أو إغلاقها وفيها أتواب لم تُحفظ
  useUnsavedChanges(draftRolls.length > 0, t('entry.leaveWarning'));
  // الخطأ يظهر دائماً أمام المستخدم (القائمة قد تكون طويلة فيختفي الشريط خارج الشاشة)
  useEffect(() => { if (saveError) errRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); }, [saveError]);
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
  const receiptItems = sentFabrics(receiptAllLines);
  /** ما كتبه البرنامج وحده في خانة الخامة الناتجة: يُبدَّل ما دام كما كُتب، ولا يُمسّ اختيار الموظف. */
  const autoMaterialRef = useRef({ l1: '', l2: '' });
  useEffect(() => {
    if (!receipt || editingDraftId || !categoryApiTree.length) return;
    const lines = receipt.data.lines.filter((l) => l.line_status !== 'CANCELLED');
    const fabrics = sentFabrics(lines);
    const fabric = fabrics.length === 1 ? fabrics[0] : fabrics.find((f) => f.itemIds.includes(rItemId));
    const auto = autoMaterialRef.current;
    if (!fabric || catL1Id !== auto.l1 || catL2Id !== auto.l2 || (!catL1Id && name.trim())) return;
    const next = sentCategory(categoryApiTree, fabric, lines) ?? { l1: '', l2: '', name: '' };
    if (next.l1 === auto.l1 && next.l2 === auto.l2) return;
    autoMaterialRef.current = { l1: next.l1, l2: next.l2 };
    setName(next.name); setCatL1Id(next.l1); setCatL2Id(next.l2); setCatL3Id(''); setCatL4Id('');
    // يُعاد عند وصول المهمة أو الشجرة أو تبديل الخامة المرسلة فقط
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [receipt, categoryApiTree, rItemId]);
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
          setServerItemUnitLock({ basis: 'weight', label: t('entry.lockItem'), material: `${catL1Id}/${catL2Id}` });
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
          setServerItemUnitLock({ basis: 'weight', label: t('entry.lockRolls'), material: `${catL1Id}/${catL2Id}` });
        } else if (bases.every((b) => b === 'LENGTH')) {
          setServerItemUnitLock({ basis: 'length', label: t('entry.lockRolls'), material: `${catL1Id}/${catL2Id}` });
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

  useEffect(() => {
    labelNamesRef.current = { codes: [], colors: [] };
    if (isEditMode || !catL1Id || !catL2Id || !getApiBaseUrl() || !getStoredToken()) return;
    const material = getCategoryLabel(findCategoryById(categoryApiTree, catL1Id), '');
    const design = getCategoryCode(findCategoryById(categoryApiTree, catL2Id), '');
    if (!material || !design) return;
    labelNamesRef.current = null;
    let cancelled = false;
    void (async () => {
      const items = (await listFabricItems({ search: design, pageSize: 100 })).data
        .filter((item) => sameText(item.name, material) && printedCodes(item).some((code) => sameText(code, design)));
      const colors = (await Promise.all(items.map((item) => getFabricItemColors(item.id)))).flat();
      if (!cancelled) labelNamesRef.current = { codes: items.flatMap(printedCodes), colors };
    })().catch(() => { if (!cancelled) labelNamesRef.current = { codes: [], colors: [] }; });
    return () => { cancelled = true; };
  }, [isEditMode, catL1Id, catL2Id, categoryApiTree]);

  /** الرقم المكتوب هو كمية البيع: ينتقل مع الوحدة، ولا يحلّ محله وزن محسوب من المتر. */
  const changeQtyBasis = (next: 'length' | 'weight') => {
    if (next === qtyBasis) return;
    const typed = qtyBasis === 'weight' ? weight : length;
    manualWeightRef.current = false;
    setQtyBasis(next);
    if (next === 'weight') {
      setLengthType('meter');
      setWeight(typed);
    } else {
      setLength(typed);
      setWeight('');
    }
  };
  const serverItemUnitLock = serverUnitLock?.material === `${catL1Id}/${catL2Id}` ? serverUnitLock : null;
  const lockedQtyBasis: 'weight' | 'length' | null =
    receiptJobUnitLock ?? serverItemUnitLock?.basis ?? draftMatchBasis;
  const lockedQtyBasisReason: string = receiptJobUnitLock
    ? t('entry.lockJob')
    : serverItemUnitLock
      ? serverItemUnitLock.label
      : t('entry.lockBatch');
  useEffect(() => {
    if (lockedQtyBasis && qtyBasis !== lockedQtyBasis) {
      changeQtyBasis(lockedQtyBasis);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
    // الشاشة تبقى مفتوحة في تبويبها، فقراءة فاشلة واحدة كانت تترك القائمة فارغة دائماً:
    // محاولة ثانية تلقائية، ثم رسالة وزر إعادة.
    let cancelled = false;
    let timer = 0;
    const load = (retriesLeft: number) => {
      (getApiBaseUrl() && getStoredToken() ? listWarehouses({ status: 'active' }) : Promise.reject(new Error('NO_SESSION')))
        .then((rows) => {
          if (cancelled) return;
          setApiWarehouses(rows);
          if (!isReceipt && !intakeOperationId && rows[0]?.id) setWarehouseId((current) => current || rows[0].id);
        })
        .catch(() => {
          if (cancelled) return;
          if (retriesLeft > 0) timer = window.setTimeout(() => load(retriesLeft - 1), 2500);
          else setWarehousesFailed(true);
        });
    };
    setWarehousesFailed(false);
    load(1);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [warehousesReload]);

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
  const treeStageRef = useRef(treeStage); treeStageRef.current = treeStage;
  const pickedIdsRef = useRef<string[]>([]); pickedIdsRef.current = [catL1Id, catL2Id, catL3Id, catL4Id];
  // خامة أو لون أُضيف من شاشة أخرى يظهر هنا بلا تحديث الصفحة؛ الاختيار الحالي يبقى، والشجرة التي لم تتغيّر لا تعيد أي حساب.
  // المسودة تحفظ معرّفات العقد وتقرأ أسماءها من هذه الشجرة عند الحفظ: لو اختفت عقدة مستعملة (حذف/دمج/إيقاف) تبقى الشجرة السابقة كي لا يُحفظ توب بلا لون
  useLiveRefresh(['inventory'], () => {
    if (!getApiBaseUrl() || !getStoredToken()) return;
    void getCategoryTree(treeStage).then((tr) => {
      if (treeStageRef.current !== treeStage) return;
      const used = [...pickedIdsRef.current, ...draftRollsRef.current.flatMap((d) => [d.catL1Id, d.catL2Id, d.catL3Id, d.catL4Id])];
      setCategoryApiTree((prev) => {
        const lost = used.some((nodeId) => nodeId && findCategoryById(prev, nodeId) && !findCategoryById(tr, nodeId));
        return lost || JSON.stringify(prev) === JSON.stringify(tr) ? prev : tr;
      });
    }).catch(() => undefined);
  }, 30_000);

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

  const pickMaterial = ({ root, design }: MaterialMatch) => {
    clearError();
    dropRetainedLot(root.name);
    setName(root.name);
    setCatL1Id(root.id);
    setCatL2Id(design?.id ?? '');
    setCatL3Id('');
    setCatL4Id('');
    // القوائم التالية معطّلة إلى أن تُرسم خيارات الخامة المختارة
    window.setTimeout(() => byIdInPane(design ? 'color-name' : 'fabric-code')?.focus(), 0);
  };

  const handleMaterialNameChange = (value: string) => {
    clearError();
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


  useEffect(() => {
    if (qtyBasis === 'weight') return;
    if (manualWeightRef.current) return;
    const calculated = meterRollWeight({ length, lengthType, rollWidth, widthUnit, weightMultiplier });
    if (calculated !== null) setWeight(calculated);
    else if (length === '') setWeight('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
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

        const colorId = await ensureFabricColorId(apiItem.id, colorNameValue, colorCodeValue);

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

      const colorId = await ensureFabricColorId(apiItem.id, colorNameValue, colorCodeValue);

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
    } else {
      setLotNumber('');
      setCatL1Id('');
      setCatL2Id('');
      setCatL3Id('');
      setCatL4Id('');
      setName('');
    }
    setLength('');
    setWeight('');
    manualWeightRef.current = false;
    window.clearTimeout(barcodeSettleRef.current);
    setBarcode('');
    if (typedBarcodeModeRef.current) barcodeSeqRef.current += 1;
    else void generateBarcode();
    if (retainEntryFields && materialRef.current && window.innerWidth < 1024) setMaterialCollapsed(true);
    focusField(!retainEntryFields ? 'material' : typedBarcodeModeRef.current ? 'barcode' : 'quantity');
  };

  const clearError = () => {
    setSaveError('');
    setErrorField(null);
  };

  const focusField = (field: EntryField) => {
    if (field === 'width' || field === 'gsm') {
      setDetailsOpenKey((n) => n + 1);
      window.setTimeout(() => {
        const el = byIdInPane(field === 'width' ? 'roll-width' : 'weight-multiplier');
        el?.focus();
        el?.scrollIntoView({ block: 'center', behavior: 'instant' });
      }, 0);
      return;
    }
    if (field === 'material' || field === 'design' || field === 'receiptItem') {
      setMaterialCollapsed(false);
      window.setTimeout(() => {
        const el = field === 'material' ? materialRef.current : byIdInPane(field === 'design' ? 'fabric-code' : 'receipt-item');
        el?.focus();
        el?.scrollIntoView({ block: 'center', behavior: 'instant' });
      }, 0);
      return;
    }
    const el = field === 'barcode' ? barcodeRef.current : field === 'quantity' ? lengthInputRef.current : byIdInPane('defect-responsible') as HTMLInputElement | null;
    el?.focus();
    el?.select();
    el?.scrollIntoView({ block: 'center', behavior: 'instant' });
  };

  /** رفض محلي قبل الإضافة: رسالة واحدة، والحقل المطلوب ملوّن والمؤشر داخله. */
  const refuse = (message: string, field?: EntryField) => {
    setSuccessMessage('');
    refusalRef.current = message;
    setSaveError(message);
    setErrorField(field ?? null);
    if (field) focusField(field);
  };

  /** رفض قراءة ماسح: صوت تنبيه، فالمستخدم يمسح التالي غالباً دون النظر إلى الشاشة. */
  const refuseScan = (message: string, field: EntryField = 'barcode') => {
    playWarningBeep();
    refuse(message, field);
  };

  /** لصاقة QR كاملة: تعبّي باركود التوب ولونه وكميته وتضيفه، ثم ينتظر المؤشر اللصاقة التالية. */
  const addFromLabel = (code: string, label: RollLabel): boolean => {
    barcodeAdvancedAtRef.current = Date.now();
    if (!catL1Id || !catL2Id) { refuseScan(t('errors.selectNameAndCode'), catL1Id ? 'design' : 'material'); return false; }
    const design = getCategoryCode(findCategoryById(categoryApiTree, catL2Id), '');
    const names = labelNamesRef.current;
    if (isOtherMaterial(label, name, [design, ...(names?.codes ?? [])])) {
      if (!names) { refuseScan(t('errors.labelNamesLoading'), 'barcode'); return false; }
      refuseScan(t('errors.labelOtherMaterial', { label: [label.material, label.design].filter(Boolean).join(' '), selected: `${name} ${design}` }), 'barcode');
      return false;
    }
    if (lockedQtyBasis && lockedQtyBasis !== label.basis) {
      refuseScan(t(label.basis === 'weight' ? 'errors.labelInKg' : 'errors.labelInMeters'), 'barcode');
      return false;
    }
    const color = findLabelColor(label, level3Options.flatMap((l3) => [
      { colorId: l3.id, codeId: '', name: getCategoryLabel(l3), code: getCategoryCode(l3) },
      ...(l3.children ?? []).filter((l4) => l4.is_active !== false).map((l4) => ({ colorId: l3.id, codeId: l4.id, name: getCategoryLabel(l3), code: getCategoryCode(l4) })),
    ]), names?.colors);
    if (color === null) {
      if (!names) { refuseScan(t('errors.labelNamesLoading'), 'barcode'); return false; }
      refuseScan(t('errors.labelColorUnknown', { color: [...new Set([label.color, label.colorCode])].filter(Boolean).join(' / ') }), 'barcode');
      return false;
    }
    // لصاقة بلا لون: يبقى اللون الذي اختاره المستخدم، لا لون اللصاقة السابقة
    if (color || labelColorRef.current === `${catL2Id}/${catL3Id}/${catL4Id}`) { setCatL3Id(color?.colorId ?? ''); setCatL4Id(color?.codeId ?? ''); }
    if (color) labelColorRef.current = `${catL2Id}/${color.colorId}/${color.codeId}`;
    typedBarcodeModeRef.current = true;
    barcodeSeqRef.current += 1;
    manualWeightRef.current = label.weight > 0;
    setBarcode(code);
    setQtyBasis(label.basis);
    setLengthType('meter');
    setLength(label.basis === 'weight' ? label.weight : label.length);
    setWeight(label.weight > 0 ? label.weight : '');
    setLabelToAdd((n) => n + 1);
    return true;
  };

  /** القراءة اكتملت (Enter من الماسح أو توقّف الكتابة): رقم صالح ينقل المؤشر للكمية، وغيره يُرفض كما هو. */
  const settleBarcode = (raw: string, scannerEnter: boolean) => {
    window.clearTimeout(barcodeSettleRef.current);
    if (!raw.trim()) { if (scannerEnter) focusField('quantity'); return true; }
    const code = readRollBarcode(raw);
    if (!code) { refuseScan(t('errors.barcodeNotRoll', { barcode: raw.trim().slice(0, 40) }), 'barcode'); return false; }
    const label = isEditMode || editingDraftId ? null : readRollLabel(raw);
    if (label) return addFromLabel(code, label);
    setBarcode(code);
    if (!scannerEnter && code.length < 7) return true;
    if (!scannerEnter) barcodeAdvancedAtRef.current = Date.now();
    // قد ينتقل المستخدم بنفسه قبل انتهاء المهلة: لا يُسحب المؤشر من مكانه
    if (scannerEnter || document.activeElement === barcodeRef.current) focusField('quantity');
    return true;
  };

  /** الماسح يكتب حرفاً حرفاً: لا يتحرك المؤشر قبل انتهاء القراءة كي لا تنزل بقيتها في الكمية. */
  const handleBarcodeTyped = (raw: string) => {
    barcodeSeqRef.current += 1;
    typedBarcodeModeRef.current = raw !== '';
    if (errorField === 'barcode') clearError();
    setBarcode(raw);
    window.clearTimeout(barcodeSettleRef.current);
    // اللصاقة تُضاف وحدها، فمهلتها أطول: انقطاع قصير في القراءة لا يقصّ كميتها
    if (raw.trim().length >= 7) barcodeSettleRef.current = window.setTimeout(() => settleBarcode(raw, false), /[|{]/.test(raw) ? 800 : 300);
  };

  const handleQuantityTyped = (raw: string) => {
    if (errorField === 'quantity') clearError();
    const next = raw === '' ? '' : Number(raw);
    if (qtyBasis === 'weight') {
      manualWeightRef.current = raw !== '';
      setWeight(next);
    } else {
      setLength(next);
    }
  };

  /** التوب الذي أُضيف قبل وصول رقمه المولَّد: يُكتب فيه الرقم حين يصل. */
  const claimPendingBarcode = (localId: string) => {
    if (pendingBarcodeSeq !== null && pendingBarcodeSeq === barcodeSeqRef.current) awaitingBarcodeRef.current.set(pendingBarcodeSeq, localId);
  };

  const cancelRollTarget = () => {
    const wasEditing = Boolean(editingDraftId);
    setEditingDraftId(null);
    setInsertAfterLocalId(null);
    clearError();
    if (wasEditing) resetEntryFieldsForNextRoll();
    else focusField('quantity');
  };

  /**
   * وضع الإنشاء: إضافة/تحديث سطر بالمسودة المحلية فقط (بدون أي نداء API) —
   * التوب لا يُحفظ فعلياً بقاعدة البيانات حتى تضغطي "حفظ كل الأتواب".
   * وضع التعديل: يبقى كما كان بالضبط (تحديث تعريف الخامة مباشرة، لا علاقة له بالمسودة).
   */
  const handleSave = async () => {
    if (saving) return;
    clearError();
    setPrintWarning('');

    if (lockedQtyBasis && qtyBasis !== lockedQtyBasis) {
      setSaveError(`وحدة البيع مثبّتة (${lockedQtyBasis === 'weight' ? 'كيلو — كغ' : 'متر — م'}) ${lockedQtyBasisReason}؛ لا يمكن التبديل بين المتر والكيلو لنفس الصنف.`);
      return;
    }
    window.clearTimeout(barcodeSettleRef.current);
    const barcode = typedBarcodeModeRef.current && barcodeInput ? readRollBarcode(barcodeInput) : barcodeInput;
    if (barcode === null) {
      refuse(t('errors.barcodeNotRoll', { barcode: barcodeInput.trim().slice(0, 40) }), 'barcode');
      return;
    }
    if (looksLikeBarcode(lengthInputRef.current?.value ?? '')) {
      refuse(t('errors.quantityIsBarcode', { value: lengthInputRef.current?.value }), 'quantity');
      return;
    }
    if (qtyBasis === 'weight' && !(Number(weight) > 0)) {
      refuse(t('errors.weightRequired'), 'quantity');
      return;
    }
    // الإدخال السريع: قد يصل Enter قبل أن يُحسب وزن آخر رقم كُتب
    const rollWeight = qtyBasis === 'weight' || manualWeightRef.current ? Number(weight) || 0 : meterRollWeight({ length, lengthType, rollWidth, widthUnit, weightMultiplier }) ?? (Number(weight) || 0);
    const bc = barcode.trim();
    const duplicateInList = bc ? draftRolls.findIndex((d) => d.localId !== editingDraftId && d.barcode.trim() === bc) + 1 : 0;
    if (isReceipt) {
      if (!name.trim() || !catL1Id || !catL2Id) { refuse(t('errors.selectNameAndCode'), catL1Id ? 'design' : 'material'); return; }
      if (length === '' || !(Number(length) > 0)) { refuse(t('errors.lengthRequired'), 'quantity'); return; }
      if (receiptItems.length > 1 && !rItemId) { refuse(tj('receiptScreen.itemRequired'), 'receiptItem'); return; }
      if (rDefective && !rResponsible.trim()) { refuse(tj('lifecycle.missing.responsible'), 'responsible'); return; }
      if (duplicateInList) { refuse(t('errors.barcodeInList', { barcode: barcode.trim(), n: duplicateInList }), 'barcode'); return; }
      const isEdit = Boolean(editingDraftId);
      const draftR: DraftRoll = {
        localId: editingDraftId ?? nextDraftRollId(), catL1Id, catL2Id, catL3Id, catL4Id,
        name, barcode, lotNumber, lengthType, length: Number(length) || 0,
        rollWidth: Number(rollWidth) || 0, widthUnit, weightMultiplier: Number(weightMultiplier) || 0, weight: rollWeight, byWeight: qtyBasis === 'weight',
        costPrice: 0, sellingPrice: 0, imageUrl: '', warehouseId, forSale: false,
        receipt: { itemId: rItemId, colorName: '', colorCode: '', defective: rDefective, defectReason: rDefectReason, responsibleParty: rResponsible.trim(), notes: rLineNotes.trim() },
      };
      // تحديث المرجع فوراً (قبل إعادة الرسم) وإلا يرى generateBarcode المسودة القديمة ويعيد نفس الباركود
      const nextList = isEdit
        ? draftRollsRef.current.map((d) => (d.localId === editingDraftId ? draftR : d))
        : insertRollAfterId(draftRollsRef.current, insertAfterLocalId, draftR);
      if (!draftR.barcode) claimPendingBarcode(draftR.localId);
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
      refuse(t('errors.nameRequired'), 'material');
      return;
    }

    if (isEditMode) {
      if (!fabricCode?.trim()) {
        setSaveError(t('errors.fabricCodeRequiredEdit'));
        return;
      }
    } else {
      if (!catL1Id || !catL2Id) {
        refuse(t('errors.selectNameAndCode'), catL1Id ? 'design' : 'material');
        return;
      }
      if (!warehouseId) {
        setSaveError(t('errors.warehouseRequired'));
        return;
      }
      if (qtyBasis !== 'weight' && (length === '' || !(Number(length) > 0))) {
        refuse(t('errors.lengthRequired'), 'quantity');
        return;
      }
      if (duplicateInList) {
        refuse(t('errors.barcodeInList', { barcode: barcode.trim(), n: duplicateInList }), 'barcode');
        return;
      }
      if (qtyBasis !== 'weight' && (rollWidth === '' || Number(rollWidth) <= 0)) {
        refuse(t('errors.rollWidthRequired'), 'width');
        return;
      }
      if (qtyBasis !== 'weight' && (weightMultiplier === '' || Number(weightMultiplier) <= 0)) {
        refuse(t('errors.gsmRequired'), 'gsm');
        return;
      }
    }

    if (isEditMode && editingItem) {
      setSaving(true);
      const selectedMaterialCode = findCategoryById(categoryApiTree, catL2Id);
      const materialCodeValue = getCategoryCode(
        selectedMaterialCode,
        fabricCode.trim() || name.trim(),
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
          // كود الخامة يبقى كما هو: باركود التوب ليس كود خامة
          supplier_code: apiItem.supplier_code || '',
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
      weight: rollWeight,
      byWeight: qtyBasis === 'weight',
      costPrice: Number(costPrice) || 0,
      sellingPrice: Number(sellingPrice) || 0,
      imageUrl,
      warehouseId,
      forSale: existingDraft?.forSale ?? false,
    };

    if (!draft.barcode) claimPendingBarcode(draft.localId);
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
    if (Number(typedQuantity) > 0) {
      refuse(t(editingDraftId ? 'errors.rollNotUpdated' : 'errors.rollNotAdded', { quantity: typedQuantity }), 'quantity');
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
          showReceiptError(error);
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
          showReceiptError(error);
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
    barcodeSeqRef.current += 1;
    setBarcode(draft.barcode);
    setLotNumber(draft.lotNumber);
    setLengthType(draft.lengthType);
    setLength(draft.length);
    setRollWidth(draft.rollWidth);
    setWidthUnit(draft.widthUnit);
    setWeightMultiplier(draft.weightMultiplier);
    // وزن مطابق للحساب ليس وزناً مكتوباً: يتبع الكمية إن عُدّلت، ولا يوقف حساب الأتواب التالية
    manualWeightRef.current = draft.weight > 0 && draft.weight !== meterRollWeight(draft);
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
    clearError();
    // بعد أن تُرسم كمية التوب المفتوح، فتُحدَّد هي لا القيمة السابقة
    window.setTimeout(() => focusField('quantity'), 0);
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
    clearError();
    focusField('quantity');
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

  const handlePickForSale = (localIds: string[], on: boolean) => {
    const ids = new Set(localIds);
    setDraftRolls((prev) => prev.map((d) => (ids.has(d.localId) ? { ...d, forSale: on } : d)));
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      // Enter الذي يرسله الماسح بعد الباركود يصل هنا لأن المؤشر انتقل قبله
      if (lengthInputRef.current?.value === '' && Date.now() - barcodeAdvancedAtRef.current < 400) return;
      void handleSave();
    }
  };

  // بعد أن تُرسم قيم اللصاقة في الحقول، تمرّ بفحوص الإضافة نفسها
  useEffect(() => {
    if (!labelToAdd) return;
    refusalRef.current = '';
    void handleSave();
    // لصاقة مرفوضة: لا تبقى كميتها لتوب يُمسح بعدها
    if (refusalRef.current) { playWarningBeep(); setLength(''); setWeight(''); manualWeightRef.current = false; }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [labelToAdd]);

  /** مسح والمؤشر في الكمية أو الوزن: القراءة للباركود، ولا يبقى منها شيء في الخانة. */
  const handleQuantityKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'Enter') scanBufferRef.current.key(e.key, e.timeStamp);
    const scanned = e.key === 'Enter' ? scanBufferRef.current.take() : null;
    if (!scanned) { handleKeyDown(e); return; }
    e.preventDefault();
    (e.target as HTMLInputElement).value = '';
    handleQuantityTyped('');
    manualWeightRef.current = false;
    setWeight('');
    typedBarcodeModeRef.current = true;
    barcodeSeqRef.current += 1;
    setBarcode(scanned);
    settleBarcode(scanned, true);
  };

  const enterToNext = (e: React.KeyboardEvent, nextId: string) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      byIdInPane(nextId)?.focus();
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

  const isKg = qtyBasis === 'weight';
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

  const closeScreen = () => {
    if (!confirmLeave()) return;
    navigate(isLegacy ? '/purchases/external-jobs' : isReceipt ? `/purchases/external-jobs/${receiptJobId}` : '/inventory');
  };
  const goBack = useSmartBack();

  const warehouseName = intakeMeta?.warehouse_name ?? activeWarehouses.find((w) => w.id === (intakeOperation?.warehouse_id ?? warehouseId))?.name ?? '';
  const pendingRolls = intakeOperation?.status === 'DRAFT' ? (intakeOperation.rolls_count ?? 0) : 0;
  const entryVisible = !(isReceipt && receiptStep === 1);
  const typedQuantity = isKg ? weight : length;
  const unitLabel = isKg ? t('entry.unitKg') : lengthType === 'yard' ? t('units.yard') : t('units.meter');
  const designNode = catL2Id ? findCategoryById(categoryApiTree, catL2Id) : null;
  const materialReady = isEditMode || Boolean(catL1Id && catL2Id);
  const editingIndex = editingDraftId ? draftRolls.findIndex((d) => d.localId === editingDraftId) : -1;
  const insertIndex = insertAfterLocalId ? draftRolls.findIndex((d) => d.localId === insertAfterLocalId) : -1;
  const detailsHint = [
    Number(rollWidth) > 0 && `${t('entry.width')} ${rollWidth} ${widthUnit === 'inch' ? t('units.inch') : t('units.cm')}`,
    Number(weightMultiplier) > 0 && `GSM ${weightMultiplier}`,
    !isKg && lengthType === 'yard' && t('units.yard'),
    !isReceipt && autoPrint && t('autoPrint.label'),
  ].filter(Boolean).join(' · ');

  /** رسالة واحدة ظاهرة دائماً: داخل بطاقة الإدخال الثابتة، أو أعلى الصفحة في الخطوة الأولى من الاستلام. */
  const errorAlert = saveError && (
    <div ref={errRef} role="alert" data-testid="save-error" className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-2.5 py-2 text-sm font-bold text-rose-800">
      <div className="min-w-0 flex-1 space-y-2">
        <div className="break-words">{saveError}</div>
        {conflictBarcodes.length > 0 && (
          <button type="button" data-testid="reassign-conflicts" onClick={() => void reassignConflicts()} className="min-h-10 rounded-lg bg-rose-700 px-3 text-white">{t('entry.reassignConflicts', { n: conflictBarcodes.length })}</button>
        )}
        {pendingSale && (
          <button type="button" data-testid="retry-sale" disabled={saving} onClick={() => void retryPendingSale()} className="min-h-10 rounded-lg bg-[#54349A] px-3 text-white disabled:opacity-50">{t('entry.retrySale')}</button>
        )}
      </div>
      <button type="button" aria-label={t('entry.close')} onClick={clearError} className="-m-1 flex h-9 w-9 shrink-0 items-center justify-center"><X className="h-4 w-4" /></button>
    </div>
  );

  const warehouseRetry = warehousesFailed && activeWarehouses.length === 0 && (
    <div role="alert" data-testid="warehouses-failed" className="mt-1 flex flex-wrap items-center gap-2 text-sm font-bold text-rose-800">
      <span>{t('form.warehousesFailed')}</span>
      <button type="button" onClick={() => setWarehousesReload((n) => n + 1)} className="min-h-10 rounded-lg border border-rose-300 bg-white px-3">{t('form.warehousesRetry')}</button>
    </div>
  );

  const rollsPanel = !isEditMode && (
    <DraftRollsPanel
      draftRolls={draftRolls}
      categoryApiTree={categoryApiTree}
      onEdit={handleEditDraft}
      onDelete={handleDeleteDraft}
      onMoveUp={handleMoveDraftUp}
      onMoveDown={handleMoveDraftDown}
      onInsertAfter={handleInsertAfterDraft}
      insertAfterLocalId={insertAfterLocalId}
      editingLocalId={editingDraftId}
      showForSale={saleCapable}
      onToggleForSale={handleToggleForSale}
      onToggleAllForSale={handleToggleAllForSale}
      onPickForSale={handlePickForSale}
      conflictBarcodes={conflictBarcodes}
      conflictLocalId={saveError ? conflictRollId : null}
      stageHint={entryStage || null}
    />
  );

  const entryCard = (
    <section
      data-testid="roll-entry-card"
      className={`${CARD} space-y-2`}
    >
      {errorAlert}
      <div className="grid grid-cols-2 gap-2.5">
        <div className="col-span-2 min-w-0">
          <label htmlFor="barcode" className={entryLabelClass}>{t('form.barcodeLabel')}</label>
          <div className={`flex min-h-12 items-center rounded-[9px] border bg-white focus-within:border-[#54349A] focus-within:ring-2 focus-within:ring-[#54349A]/25 ${errorField === 'barcode' ? 'border-rose-400 bg-rose-50' : 'border-[#E5E3EB]'}`}>
            <input
              id="barcode"
              ref={barcodeRef}
              type="text"
              value={barcodeInput}
              onChange={(e) => handleBarcodeTyped(e.target.value)}
              {...selectOnFocus}
              inputMode="numeric"
              autoComplete="off"
              enterKeyHint="next"
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); settleBarcode(e.currentTarget.value, true); } }}
              placeholder={t('entry.barcodeAuto')}
              dir="ltr"
              className="min-h-12 h-full w-0 min-w-0 flex-1 rounded-[9px] bg-transparent px-2 text-left text-base font-bold tabular-nums text-[#242333] placeholder:text-sm placeholder:font-semibold focus:outline-none"
            />
            <button type="button" onClick={() => { typedBarcodeModeRef.current = false; void generateBarcode(); focusField('quantity'); }} aria-label={t('form.generate')} title={t('entry.generateTitle')} className="inline-flex min-h-12 w-9 max-w-[40px] shrink-0 items-center justify-center text-[#54349A] hover:bg-[#F1EDFA]">
              <RefreshCw className="h-4 w-4 max-h-[18px] max-w-[18px]" />
            </button>
            <BarcodeScanButton
              onDetect={(code) => {
                const clean = readRollBarcode(code);
                if (!clean) return { ok: false, message: t('errors.barcodeNotRoll', { barcode: code.slice(0, 40) }) };
                handleBarcodeTyped(code);
                return settleBarcode(code, true) ? { ok: true, message: clean } : { ok: false, message: refusalRef.current };
              }}
              className="inline-flex min-h-12 w-9 max-w-[40px] shrink-0 items-center justify-center rounded-e-[9px] border-s border-[#E5E3EB] text-[#54349A] hover:bg-[#F1EDFA]"
            />
          </div>
        </div>

        <div className={`min-w-0 ${isKg || isEditMode ? 'col-span-2' : ''}`}>
          <div className="mb-1 flex flex-wrap items-center justify-between gap-1.5">
            <label htmlFor={isKg ? 'weight' : 'length'} className="text-[13px] font-bold text-[#68657A]">{t('entry.quantity')}</label>
            {lockedQtyBasis ? (
              <span data-testid="locked-unit-badge" title={lockedQtyBasisReason} className={`inline-flex items-center gap-1 rounded-md px-1.5 text-xs font-bold ${isKg ? 'bg-amber-100 text-amber-800' : 'bg-sky-100 text-sky-800'}`}>
                <Lock className="h-3 w-3 shrink-0" />{unitLabel}<span className="sr-only">{lockedQtyBasisReason}</span>
              </span>
            ) : (
              <span role="group" aria-label={t('entry.saleUnit')} className="inline-flex overflow-hidden rounded-md border border-[#E5E3EB] text-xs font-bold">
                {(['length', 'weight'] as const).map((basis) => (
                  <button key={basis} type="button" aria-pressed={qtyBasis === basis} onClick={() => { changeQtyBasis(basis); focusField('quantity'); }} className={`px-2 py-0.5 ${qtyBasis === basis ? 'bg-[#54349A] text-white' : 'bg-white text-[#68657A] hover:bg-[#F8F8FA]'}`}>
                    {basis === 'weight' ? t('entry.unitKg') : lengthType === 'yard' ? t('units.yard') : t('units.meter')}
                  </button>
                ))}
              </span>
            )}
          </div>
          <input
            id={isKg ? 'weight' : 'length'}
            ref={lengthInputRef}
            data-testid="roll-quantity"
            {...selectOnFocus}
            type="number"
            inputMode="decimal"
            enterKeyHint={isEditMode ? 'done' : 'send'}
            value={typedQuantity}
            onChange={(e) => handleQuantityTyped(e.target.value)}
            onKeyDown={handleQuantityKeyDown}
            onWheel={(e) => e.currentTarget.blur()}
            placeholder="0"
            dir="ltr"
            className={`min-h-12 w-full rounded-[9px] border-[1.5px] bg-white px-2 text-center text-xl font-extrabold tabular-nums text-[#242333] focus:outline-none ${NO_SPIN} focus:ring-2 focus:ring-[#54349A]/25 ${errorField === 'quantity' ? 'border-rose-400 bg-rose-50' : 'border-[#54349A]'}`}
          />
        </div>

        {!isKg && (
          <div className="flex min-w-0 flex-col justify-end">
            <label htmlFor="weight" className={entryLabelClass}>{t('entry.actualWeight')} <span className="font-semibold">({t('entry.kgShort')})</span></label>
            <input
              id="weight"
              type="number"
              inputMode="decimal"
              value={weight}
              onChange={(e) => {
                manualWeightRef.current = e.target.value !== '';
                setWeight(e.target.value === '' ? '' : Number(e.target.value));
              }}
              onKeyDown={handleQuantityKeyDown}
              {...selectOnFocus}
              onWheel={(e) => e.currentTarget.blur()}
              placeholder="0.00"
              dir="ltr"
              className={`${entryFieldClass()} ${NO_SPIN} min-h-12 px-2 text-center font-bold tabular-nums`}
            />
          </div>
        )}
        {!isEditMode && (
          <button
            type="button"
            data-testid="roll-add"
            onClick={() => void handleSave()}
            disabled={saving || finalizing}
            className={`col-span-2 inline-flex min-h-11 items-center justify-center gap-1.5 rounded-[9px] px-3 text-base font-bold text-white transition disabled:opacity-50 ${editingDraftId ? 'bg-amber-700 hover:bg-amber-800' : 'bg-[#54349A] hover:bg-[#462A84]'}`}
          >
            {editingDraftId ? t('draftList.updateButton') : <><Plus className="h-5 w-5" /> {t('entry.addRoll')}</>}
          </button>
        )}
      </div>

      {/* سطر واحد ثابت الارتفاع: لا يتحرك ما تحته مع كل توب يُضاف */}
      {!isEditMode && (
        <div className="flex min-h-6 items-center gap-2 text-[13px] font-bold" data-testid="entry-status">
          {editingIndex >= 0 || insertIndex >= 0 ? (
            <>
              <span className={`min-w-0 flex-1 truncate ${editingIndex >= 0 ? 'text-amber-800' : 'text-[#54349A]'}`} data-testid={editingIndex >= 0 ? 'editing-banner' : 'insert-after-banner'}>
                {editingIndex >= 0 ? t('entry.editingRoll', { n: editingIndex + 1 }) : t('entry.insertingAfter', { n: insertIndex + 1 })}
              </span>
              <button type="button" onClick={cancelRollTarget} className="shrink-0 px-1 text-[#54349A] underline underline-offset-4">{t('page.cancel')}</button>
            </>
          ) : (
            <span role="status" className={`min-w-0 truncate ${successMessage ? 'text-emerald-700' : 'text-[#68657A]'}`}>{successMessage || t('entry.enterHint')}</span>
          )}
        </div>
      )}

      {isReceipt && (
        <EntrySection testId="receipt-roll-notes" title={t('entry.defectSection')} hasValue={rDefective || Boolean(rLineNotes)}>
          <label className="flex min-h-10 items-center gap-2 text-sm font-bold text-amber-900">
            <input type="checkbox" className="h-5 w-5 accent-[#54349A]" checked={rDefective} onChange={(e) => setRDefective(e.target.checked)} /> {tj('lifecycle.defectiveCheck')}
          </label>
          {rDefective && (
            <div className="grid grid-cols-2 gap-2.5">
              <select aria-label={tj('lifecycle.defectiveCheck')} className={entryFieldClass()} value={rDefectReason} onChange={(e) => setRDefectReason(e.target.value as typeof rDefectReason)}>
                <option value="DYE_HOUSE">{tj('lifecycle.dyeDefect')}</option>
                <option value="INTERNAL_KNITTING">{tj('lifecycle.knittingDefect')}</option>
                <option value="OTHER">{tj('lifecycle.otherDefect')}</option>
              </select>
              <input id="defect-responsible" placeholder={tj('lifecycle.responsible')} className={entryFieldClass(errorField === 'responsible')} value={rResponsible} onChange={(e) => setRResponsible(e.target.value)} />
            </div>
          )}
          <input aria-label={tj('lifecycle.lineNotes')} placeholder={tj('lifecycle.lineNotes')} className={entryFieldClass()} value={rLineNotes} onChange={(e) => setRLineNotes(e.target.value)} />
        </EntrySection>
      )}
    </section>
  );

  const materialCard = (
    <section data-testid="material-card" className={`${CARD} space-y-2.5`}>
      {materialCollapsed && materialReady && !isEditMode ? (
        <div className="flex items-center gap-2.5" data-testid="material-summary">
          <span className="h-9 w-9 shrink-0 rounded-lg border border-[#E5E3EB]" style={{ backgroundColor: swatchColor }} />
          <div className="min-w-0 flex-1 leading-snug">
            <div className="break-words font-bold text-[#242333]"><bdi>{name} <bdi dir="ltr">{designNode?.code}</bdi></bdi></div>
            <div className="break-words text-sm text-[#68657A]">
              {l3Node ? <bdi>{l3Node.name}</bdi> : t('entry.noColor')}{l4Node && <> <bdi dir="ltr">{l4Node.code}</bdi></>}
              {lotNumber && <> · {t('form.lotLabel')} <bdi dir="ltr">{lotNumber}</bdi></>}
            </div>
          </div>
          <button type="button" onClick={() => setMaterialCollapsed(false)} className="min-h-10 shrink-0 rounded-[9px] border border-[#E5E3EB] px-3 text-sm font-bold text-[#54349A] hover:bg-[#F8F8FA]">{t('entry.changeMaterial')}</button>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-2.5">
          {isReceipt && receiptItems.length > 1 && (
            <label className="col-span-2 block">
              <span className={entryLabelClass}>{tj('receiptScreen.sentItem')}</span>
              <select id="receipt-item" className={entryFieldClass(errorField === 'receiptItem')} value={receiptItems.find((f) => f.itemIds.includes(rItemId))?.id ?? ''} onChange={(e) => setRItemId(e.target.value)}>
                <option value="">{tj('lifecycle.chooseItem')}</option>
                {receiptItems.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
              </select>
            </label>
          )}
          <div className="col-span-2">
            <label htmlFor="name" className={entryLabelClass}>{t('entry.materialLabel')}</label>
            {isEditMode ? (
              <input id="name" type="text" value={name} onChange={(e) => handleMaterialNameChange(e.target.value)} className={entryFieldClass(errorField === 'material')} />
            ) : (
              <MaterialSearchField
                id="name"
                inputRef={materialRef}
                tree={categoryApiTree}
                value={name}
                linked={Boolean(catL1Id)}
                hasError={errorField === 'material'}
                onType={handleMaterialNameChange}
                onPick={pickMaterial}
                onNext={() => byIdInPane('fabric-code')?.focus()}
              />
            )}
          </div>
          {isEditMode ? (
            <>
              <label className="block"><span className={entryLabelClass}>{t('form.materialCodeRefLabel')}</span><input type="text" dir="ltr" value={fabricCode} onChange={(e) => setFabricCode(e.target.value)} className={entryFieldClass()} /></label>
              <label className="block"><span className={entryLabelClass}>{t('form.materialColorRefLabel')}</span><input type="text" value={colorName} onChange={(e) => setColorName(e.target.value)} className={entryFieldClass()} /></label>
              <label className="block"><span className={entryLabelClass}>{t('form.colorCodeRefLabel')}</span><input type="text" dir="ltr" value={colorCode} onChange={(e) => setColorCode(e.target.value)} className={entryFieldClass()} /></label>
            </>
          ) : (
            <>
              <div className="min-w-0">
                <label htmlFor="fabric-code" className={entryLabelClass}>{t('entry.design')}</label>
                <select
                  id="fabric-code"
                  dir="ltr"
                  value={catL2Id}
                  onKeyDown={(e) => enterToNext(e, 'color-name')}
                  onChange={(e) => { clearError(); setCatL2Id(e.target.value); setCatL3Id(''); setCatL4Id(''); }}
                  disabled={!catL1Id || level2Options.length === 0}
                  className={`${entryFieldClass(errorField === 'design')} font-bold disabled:opacity-50`}
                >
                  <option value="">{t('entry.choose')}</option>
                  {level2Options.map((c) => <option key={c.id} value={c.id}>{c.code}</option>)}
                </select>
              </div>
              <div className="min-w-0">
                <label htmlFor="color-name" className={entryLabelClass}>{t('draftList.colColor')}</label>
                <select
                  id="color-name"
                  value={catL3Id}
                  onKeyDown={(e) => enterToNext(e, 'color-code')}
                  onChange={(e) => { setCatL3Id(e.target.value); setCatL4Id(''); }}
                  disabled={!catL2Id}
                  className={`${entryFieldClass()} disabled:opacity-50`}
                >
                  <option value="">{t('entry.noColor')}</option>
                  {level3Options.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </div>
              <div className="min-w-0">
                <label htmlFor="color-code" className={entryLabelClass}>{t('form.colorCodeLabel')}</label>
                <div className="flex items-center gap-1.5">
                  <span className="h-8 w-8 shrink-0 rounded-lg border border-[#E5E3EB]" style={{ backgroundColor: swatchColor }} />
                  <select
                    id="color-code"
                    dir="ltr"
                    value={catL4Id}
                    onKeyDown={(e) => enterToNext(e, 'lot-number')}
                    onChange={(e) => setCatL4Id(e.target.value)}
                    disabled={!catL2Id}
                    className={`${entryFieldClass()} min-w-0 disabled:opacity-50`}
                  >
                    <option value="">{t('entry.noCode')}</option>
                    {level4Options.map((c) => <option key={c.id} value={c.id}>{c.code}</option>)}
                  </select>
                </div>
              </div>
            </>
          )}
          <div className="min-w-0">
            <label htmlFor="lot-number" className={entryLabelClass}>{t('form.lotLabel')}</label>
            <input
              id="lot-number"
              type="text"
              dir="ltr"
              autoComplete="off"
              value={lotNumber}
              onChange={(e) => { retainedLotRef.current = ''; setLotNumber(e.target.value); }}
              onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); focusField('quantity'); } }}
              placeholder={t('entry.optional')}
              className={entryFieldClass()}
            />
          </div>
        </div>
      )}

      {treeLoadErr && <p className="text-sm font-bold text-rose-700">{treeLoadErr}</p>}
      {!isEditMode && !treeLoading && categoryApiTree.length === 0 && (
        <p className="text-sm text-amber-800">{t('form.noCategoriesYet')} <Link to="/inventory/categories" className="font-bold text-[#54349A] underline">{t('form.categoriesLink')}</Link></p>
      )}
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

      {!isEditMode && !(materialCollapsed && materialReady) && (
        <label className="flex min-h-9 cursor-pointer items-center gap-2 text-sm font-bold text-[#242333]">
          <input type="checkbox" checked={retainEntryFields} onChange={(e) => setRetainFieldsPersist(e.target.checked)} className="h-5 w-5 accent-[#54349A]" />
          {t('entry.retain')}
        </label>
      )}

      <div className={materialCollapsed && materialReady && !isEditMode && detailsOpenKey === 0 ? 'hidden' : 'border-t border-[#E5E3EB] pt-1.5'}>
        <EntrySection key={detailsOpenKey} testId="material-details" title={t('entry.details')} hint={detailsHint} hasValue={isEditMode || detailsOpenKey > 0}>
          <div className="grid grid-cols-2 gap-2.5">
            <div className="min-w-0">
              <label htmlFor="roll-width" className={entryLabelClass}>{t('form.rollWidthLabel')}</label>
              <div className="flex gap-1.5">
                <input
                  id="roll-width"
                  type="number"
                  inputMode="decimal"
                  dir="ltr"
                  value={rollWidth}
                  onKeyDown={(e) => enterToNext(e, 'weight-multiplier')}
                  onChange={(e) => {
                    userTouchedWidthRef.current = e.target.value !== '';
                    setRollWidth(e.target.value === '' ? '' : Number(e.target.value));
                  }}
                  onWheel={(e) => e.currentTarget.blur()}
                  className={`${entryFieldClass(errorField === 'width')} min-w-0`}
                />
                <select aria-label={t('entry.widthUnit')} value={widthUnit} onChange={(e) => setWidthUnit(e.target.value as 'inch' | 'cm')} className="min-h-11 shrink-0 rounded-[9px] border border-[#E5E3EB] bg-white px-1 text-sm">
                  <option value="cm">{t('units.cm')}</option>
                  <option value="inch">{t('units.inch')}</option>
                </select>
              </div>
            </div>
            <div className="min-w-0">
              <label htmlFor="weight-multiplier" className={entryLabelClass}>GSM</label>
              <input
                id="weight-multiplier"
                type="number"
                inputMode="decimal"
                step="0.01"
                dir="ltr"
                value={weightMultiplier}
                onChange={(e) => {
                  userTouchedGsmRef.current = e.target.value !== '';
                  setWeightMultiplier(e.target.value === '' ? '' : Number(e.target.value));
                }}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); focusField('quantity'); } }}
                onWheel={(e) => e.currentTarget.blur()}
                className={entryFieldClass(errorField === 'gsm')}
              />
            </div>
            {!isKg && (
              <div className="min-w-0">
                <span className={entryLabelClass}>{t('form.lengthTypeLabel')}</span>
                <div className="flex min-h-11 overflow-hidden rounded-[9px] border border-[#E5E3EB]">
                  {(['meter', 'yard'] as const).map((unit) => (
                    <button key={unit} type="button" aria-pressed={lengthType === unit} onClick={() => setLengthType(unit)} className={`flex-1 text-sm font-bold ${lengthType === unit ? 'bg-[#F1EDFA] text-[#54349A]' : 'bg-white text-[#68657A]'}`}>{t(unit === 'yard' ? 'units.yard' : 'units.meter')}</button>
                  ))}
                </div>
                {lengthEquivalentText && <p className="mt-1 text-xs text-[#68657A]">{t('lengthCard.approxEquals', { value: lengthEquivalentText })}</p>}
              </div>
            )}
            <label className="block min-w-0">
              <span className={entryLabelClass}>{t('entry.fabricStage')}</span>
              <select value={entryStage} onChange={(e) => setEntryStage(e.target.value as '' | 'RAW' | 'FINISHED')} className={entryFieldClass()} data-testid="entry-stage">
                <option value="">{t('entry.stageAuto')}</option>
                <option value="RAW">{t('entry.stageRaw')}</option>
                <option value="FINISHED">{t('entry.stageFinished')}</option>
              </select>
            </label>
            {!isReceipt && !intakeOperation && (
              <label className="block min-w-0">
                <span className={entryLabelClass}>{t('form.warehouseLabel')}</span>
                <select id="warehouse" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)} className={entryFieldClass()}>
                  {activeWarehouses.length === 0 && <option value="" disabled>{t('form.noActiveWarehouseOption')}</option>}
                  {activeWarehouses.map((wh) => <option key={wh.id} value={wh.id}>{wh.name} ({wh.location})</option>)}
                </select>
                {warehouseRetry}
              </label>
            )}
            {!isReceipt && showPrices && (
              <>
                <label className="block min-w-0">
                  <span className={entryLabelClass}>{t('form.costPriceLabel')} ({branchCurrency})</span>
                  <input id="cost-price" type="number" inputMode="decimal" dir="ltr" value={costPrice} onKeyDown={(e) => enterToNext(e, 'selling-price')} onChange={(e) => setCostPrice(e.target.value === '' ? '' : Number(e.target.value))} onWheel={(e) => e.currentTarget.blur()} placeholder="0.00" className={entryFieldClass()} />
                </label>
                <label className="block min-w-0">
                  <span className={entryLabelClass}>{t('form.sellingPriceLabel')} ({branchCurrency})</span>
                  <input id="selling-price" type="number" inputMode="decimal" dir="ltr" value={sellingPrice} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); focusField('quantity'); } }} onChange={(e) => setSellingPrice(e.target.value === '' ? '' : Number(e.target.value))} onWheel={(e) => e.currentTarget.blur()} placeholder="0.00" className={entryFieldClass()} />
                </label>
              </>
            )}
          </div>
          {!isEditMode && name.trim() && existingClass && (
            <p className="text-sm text-[#68657A]">{t('entry.existingClass')} <b className="text-[#242333]">{SEASON_LABELS[existingClass.season]}{existingClass.patternName ? ` · ${existingClass.patternName}` : ''}</b></p>
          )}
          {!isEditMode && !existingClass && (
            <div className="grid grid-cols-2 gap-2.5">
              <label className="block min-w-0">
                <span className={entryLabelClass}>{t('entry.newSeason')}</span>
                <select value={newItemSeason} onChange={(e) => setNewItemSeason(e.target.value as FabricSeason)} className={entryFieldClass()}>
                  {SEASON_ORDER.map((s) => <option key={s} value={s}>{SEASON_LABELS[s]}</option>)}
                </select>
              </label>
              <label className="block min-w-0">
                <span className={entryLabelClass}>{t('entry.newPattern')}</span>
                <select value={newItemPatternId ?? ''} onChange={(e) => setNewItemPatternId(e.target.value || null)} className={entryFieldClass()}>
                  <option value="">{t('entry.unclassified')}</option>
                  {fabricPatterns.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
            </div>
          )}
          {!isReceipt && !isEditMode && (
            <label className="flex min-h-10 cursor-pointer items-start gap-2 text-sm font-bold text-[#242333]">
              <input type="checkbox" checked={autoPrint} onChange={(e) => setAutoPrint(e.target.checked)} className="mt-0.5 h-5 w-5 shrink-0 accent-[#54349A]" />
              <span className="min-w-0">
                {t('autoPrint.label')}
                {autoPrint && (
                  <span className="block text-xs font-semibold text-[#68657A]">
                    {settings?.silentLabelPrintingEnabled && settings?.defaultLabelPrinterName
                      ? t('autoPrint.silentNow', { printer: settings.defaultLabelPrinterName })
                      : t('autoPrint.willOpenDialog')}
                  </span>
                )}
              </span>
            </label>
          )}
          {(isLegacy || isReceipt) && (
            <label className="flex min-h-10 cursor-pointer items-center gap-2 text-sm font-bold text-[#242333]">
              <input type="checkbox" checked={autoStickers} onChange={(e) => toggleAutoStickers(e.target.checked)} className="h-5 w-5 accent-[#54349A]" />
              {t('entry.autoStickers')}
            </label>
          )}
          <ItemImageControl
            enabled={showImageUpload}
            imageUrl={imageUrl}
            onToggle={handleToggleImageUpload}
            onImageChange={handleImageChange}
            onClear={() => setImageUrl('')}
          />
        </EntrySection>
      </div>
    </section>
  );

  return (
    <div
      className="mx-auto flex min-h-[calc(100dvh-62px-var(--ws-strip,0px))] w-full max-w-7xl flex-col [&_:is(input,select,textarea,button,a)]:scroll-mb-[calc(var(--page-bottom-bar,0px)+1.5rem)] [&_:is(input,select,textarea,button,a)]:scroll-mt-[calc(124px+var(--ws-strip,0px))] lg:[&_:is(input,select,textarea,button,a)]:scroll-mt-[calc(112px+var(--ws-strip,0px))]"
      dir={i18n.dir()}
      data-testid="roll-entry-screen"
    >
      <div data-nav-skip="" className="space-y-2.5 pb-6 lg:space-y-3">
        <header
          data-testid="intake-pinned-header"
          className="sticky top-[62px] z-30 -mx-4 flex min-h-[52px] items-center gap-2 border-b border-[#E5E3EB] bg-[#F8F8FA] px-4 py-1 sm:-mx-6 sm:px-6 lg:static lg:mx-0 lg:border-0 lg:px-0 lg:py-0"
        >
          <button type="button" onClick={goBack} aria-label={t('entry.back')} className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-[9px] border border-[#E5E3EB] bg-white text-[#68657A] transition hover:bg-white/60">
            <ArrowRight className="h-5 w-5 ltr:rotate-180" />
          </button>
          <div className="min-w-0 flex-1 leading-tight lg:flex lg:items-baseline lg:gap-3">
            <h2 className="flex min-w-0 items-baseline gap-2 text-[17px] font-bold text-[#242333] lg:text-2xl">
              {intakeOperation ? (
                <>
                  <bdi dir="ltr" className="shrink-0">{intakeOperation.order_no}</bdi>
                  <span className="truncate text-sm text-[#54349A] lg:text-lg">{t(`intakeContext.action.${intakeOperation.action_type}`)}</span>
                </>
              ) : isReceipt && !isLegacy ? (
                <>
                  <bdi dir="ltr" className="shrink-0">{receipt?.data.job.job_no ?? 'EJ'}</bdi>
                  <span className="truncate text-sm text-[#54349A] lg:text-lg">{t('entry.receiptType')}</span>
                </>
              ) : (
                <span className="truncate">{isLegacy ? t('entry.legacyTitle') : isEditMode ? t('entry.editTitle') : t('entry.title')}</span>
              )}
            </h2>
            {intakeOperation && (
              <p className="truncate text-[13px] text-[#68657A] lg:text-base">
                <bdi data-testid="intake-pinned-warehouse">{warehouseName || '—'}</bdi> · <bdi data-testid="intake-pinned-party">{intakeMeta?.party_name ?? '—'}</bdi>
                <span className="hidden sm:inline"> · <bdi dir="ltr" data-testid="intake-pinned-date">{(intakeMeta?.movement_date ?? intakeOperation.created_at).slice(0, 10)}</bdi></span>
              </p>
            )}
          </div>
          {!isEditMode && (
            <details ref={headerMenuRef} className="relative shrink-0">
              <summary data-testid="toggle-pinned-header" aria-label={t('entry.operationDetails')} className="flex h-10 cursor-pointer list-none items-center gap-1 rounded-[9px] border border-[#E5E3EB] bg-white px-2.5 text-sm font-bold text-[#54349A] [&::-webkit-details-marker]:hidden">
                {pendingRolls > 0 && <span className="rounded-full bg-amber-100 px-1.5 text-xs text-amber-800"><bdi>{pendingRolls}</bdi></span>}
                <span className="hidden sm:inline">{t('entry.operationDetails')}</span>
                <ChevronDown className="h-4 w-4" />
              </summary>
              <div className="absolute end-0 top-full z-50 mt-1 w-[min(320px,calc(100vw-2rem))] space-y-2.5 rounded-xl border border-[#E5E3EB] bg-white p-3.5 text-sm shadow-2xl">
                {intakeOperation && (
                  <dl className="space-y-1">
                    {[
                      [t('entry.opType'), t(`intakeContext.action.${intakeOperation.action_type}`)],
                      [t(intakeOperation.action_type === 'RETURN' ? 'entry.customer' : 'entry.supplier'), intakeMeta?.party_name ?? '—'],
                      [t('entry.warehouse'), warehouseName || '—'],
                      [t('entry.date'), (intakeMeta?.movement_date ?? intakeOperation.created_at).slice(0, 10)],
                    ].map(([label, value]) => (
                      <div key={label} className="flex justify-between gap-3"><dt className="text-[#68657A]">{label}</dt><dd className="min-w-0 break-words text-end font-bold text-[#242333]"><bdi>{value}</bdi></dd></div>
                    ))}
                  </dl>
                )}
                {pendingRolls > 0 && intakeOperation && (
                  <div className="space-y-2 rounded-lg bg-amber-50 p-2.5">
                    <p className="font-bold text-amber-800">{t('intakeContext.pendingFinalize', { count: pendingRolls })}</p>
                    <div className="flex flex-wrap gap-2">
                      <Link to={`/purchases/intake-operations/${intakeOperation.id}`} data-testid="intake-review-link" className="inline-flex min-h-10 items-center rounded-lg border border-[#E5E3EB] bg-white px-3 font-bold text-[#54349A]">{t('entry.reviewRolls')}</Link>
                      <button type="button" data-testid="intake-finalize-existing" onClick={() => void handleFinalizeExisting()} disabled={finalizing || saving} className="min-h-10 rounded-lg border border-[#54349A] bg-white px-3 font-bold text-[#54349A] disabled:opacity-50">
                        {finalizing ? t('intakeContext.finalizing') : t('intakeContext.finalizeExisting')}
                      </button>
                    </div>
                  </div>
                )}
                <div className="flex gap-2">
                  <button type="button" data-testid="intake-log-link" onClick={() => { if (confirmLeave()) navigate('/purchases/intake-operations'); }} className="min-h-10 flex-1 rounded-lg border border-[#E5E3EB] font-bold text-[#242333] hover:bg-[#F8F8FA]">{t('entry.operationsLog')}</button>
                  <button type="button" onClick={closeScreen} className="min-h-10 rounded-lg border border-[#E5E3EB] px-3 font-bold text-[#242333] hover:bg-[#F8F8FA]">{t('page.cancel')}</button>
                </div>
              </div>
            </details>
          )}
          <div ref={setLauncherDock} className="flex shrink-0 items-center gap-2 empty:hidden print:hidden" />
        </header>

        {savedDoc && (
          <div className="flex items-center gap-3 rounded-xl border border-emerald-300 bg-emerald-50 p-3">
            <span className="min-w-0 flex-1 text-sm font-bold text-emerald-900">{t('entry.docSaved')} <bdi dir="ltr">{savedDoc.no}</bdi></span>
            <button type="button" data-testid="open-saved-doc" onClick={() => navigate(savedDoc.path)} className="min-h-10 rounded-lg bg-emerald-700 px-4 text-sm font-bold text-white">{t('entry.openDoc')}</button>
            <button type="button" aria-label={t('entry.close')} onClick={() => setSavedDoc(null)} className="flex h-10 w-8 items-center justify-center text-emerald-800"><X className="h-4 w-4" /></button>
          </div>
        )}
        {(savedReceipt || lastSavedPrintInput) && successMessage && (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-sm font-bold text-emerald-800">
            <span className="min-w-0 flex-1 basis-full sm:basis-0">{successMessage}</span>
            {savedReceipt && (
              <div data-testid="saved-receipt-links" className="flex flex-wrap gap-2">
                {savedReceipt.slip && (
                  <Link to={`/inventory/intake-dispatch-slips?slip=${savedReceipt.slip.id}`} className="inline-flex min-h-10 items-center rounded-lg border border-emerald-300 bg-white px-3">{tj('lifecycle.slipNo', { no: savedReceipt.slip.slip_no })}</Link>
                )}
                <Link to={`/purchases/external-jobs/${savedReceipt.jobId}`} className="inline-flex min-h-10 items-center rounded-lg border border-emerald-300 bg-white px-3">{tj('lifecycle.backToJob')}</Link>
              </div>
            )}
            {lastSavedPrintInput && (
              <button type="button" onClick={() => void printLabel(lastSavedPrintInput)} className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-emerald-300 bg-white px-3"><Printer className="h-4 w-4" /> {t('printNow.label')}</button>
            )}
          </div>
        )}
        {savedReceipt && receipt && receiptJobId && <ManufacturingNextStep jobId={receiptJobId} response={receipt} receiving />}
        <PrintRollsBar rollIds={sessionRollIds} onDismiss={() => setSessionRollIds([])} />
        {legacyDoneSupplier && (
          <button type="button" onClick={() => navigate(`/suppliers/${legacyDoneSupplier}/external`)} className="block min-h-10 rounded-lg border border-[#E5E3EB] bg-white px-4 text-sm font-bold text-[#54349A]">{t('entry.backToSupplier')}</button>
        )}
        {printWarning && <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm font-bold text-amber-900">{printWarning}</div>}
        {!entryVisible && errorAlert}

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
          <div className={receiptStep === 1 ? `${CARD} space-y-4` : `${CARD} !py-2.5 space-y-1.5 lg:flex lg:flex-row-reverse lg:items-center lg:justify-between lg:gap-4 lg:space-y-0`}>
            {!isLegacy && <div className="grid shrink-0 grid-cols-3 gap-2 text-center text-sm lg:gap-6" data-testid="receipt-summary-card">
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
                  <label className="text-sm font-bold text-[#68657A]">{tj('lifecycle.warehouse')}
                    <select className="mt-1 w-full min-h-11 rounded-[9px] border border-[#E5E3EB] bg-white px-3 py-2 text-base sm:text-sm" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
                      <option value="">{tj('lifecycle.chooseWarehouse')}</option>
                      {activeWarehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
                    </select>
                    {warehouseRetry}
                  </label>
                  <label className="text-sm font-bold text-[#68657A]">{t('entry.fabricStage')}
                    <select className="mt-1 w-full min-h-11 rounded-[9px] border border-[#E5E3EB] bg-white px-3 py-2 text-base sm:text-sm" value={entryStage} onChange={(e) => setEntryStage(e.target.value as '' | 'RAW' | 'FINISHED')}>
                      <option value="">{t('entry.stageAuto')}</option>
                      <option value="RAW">{t('entry.stageRaw')}</option>
                      <option value="FINISHED">{t('entry.stageFinished')}</option>
                    </select>
                  </label>
                  <label className="text-sm font-bold text-[#68657A]">{tj('lifecycle.location')}
                    <select className="mt-1 w-full min-h-11 rounded-[9px] border border-[#E5E3EB] bg-white px-3 py-2 text-base sm:text-sm" value={locationId} onChange={(e) => setLocationId(e.target.value)}>
                      <option value="">{tj('lifecycle.noLocation')}</option>
                      {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                    </select>
                  </label>
                  <label className="text-sm font-bold text-[#68657A]">{tj('lifecycle.dyePaper')}
                    <input className="mt-1 w-full min-h-11 rounded-[9px] border border-[#E5E3EB] bg-white px-3 py-2 text-base sm:text-sm" value={dyePaper} onChange={(e) => setDyePaper(e.target.value)} />
                    <span className="mt-1 block text-xs font-normal text-slate-500">{tj('lifecycle.dyePaperHint')}</span>
                    {dyePaper.trim() && receipt?.data?.batches?.some((b) => (b.dye_paper_no ?? '').trim().toLowerCase() === dyePaper.trim().toLowerCase()) && (
                      <span role="status" data-testid="dye-paper-repeated" className="mt-1 block text-xs font-bold text-amber-700">{tj('lifecycle.dyePaperRepeated')}</span>
                    )}
                  </label>
                  <label className="text-sm font-bold text-[#68657A]">{tj('job.movementDate')}
                    <input type="date" className="mt-1 w-full min-h-11 rounded-[9px] border border-[#E5E3EB] bg-white px-3 py-2 text-base sm:text-sm" value={movementDate} max={todayYmd()} onChange={(e) => setMovementDate(e.target.value)} />
                  </label>
                </div>
                {isLegacy && (
                  <div className="space-y-3 rounded-lg border border-[#E5E3EB] bg-white p-3">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <label className="text-sm font-bold text-[#68657A]">المورد *
                        <SmartPartySearch options={legacySuppliers} selectedId={legacySupplierId} onSelect={(id: string) => { setLegacySupplierId(id); }} placeholder={"— اختر —"} className="min-w-[180px]" />
                      </label>
                      <label className="text-sm font-bold text-[#68657A]">رقم ورقة الإرسال القديمة (اختياري)
                        <input className="mt-1 w-full min-h-11 rounded-[9px] border border-[#E5E3EB] bg-white px-3 py-2 text-base sm:text-sm" value={legacyDispatchNo} onChange={(e) => setLegacyDispatchNo(e.target.value)} />
                      </label>
                      <label className="text-sm font-bold text-[#68657A]">حالة الفوترة السابقة
                        <select className="mt-1 w-full min-h-11 rounded-[9px] border border-[#E5E3EB] bg-white px-3 py-2 text-base sm:text-sm" value={legacyBilling} onChange={(e) => setLegacyBilling(e.target.value)}>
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
                          <label key={sv.service_id} className={`flex items-center gap-1 rounded-full border px-3 py-1 text-sm ${legacyServiceIds.includes(sv.service_id) ? 'border-[#54349A] bg-[#F1EDFA] font-bold' : ''}`}>
                            <input type="checkbox" checked={legacyServiceIds.includes(sv.service_id)} onChange={(e) => setLegacyServiceIds((a) => (e.target.checked ? [...a, sv.service_id] : a.filter((x) => x !== sv.service_id)))} /> {sv.name}
                          </label>))}</div>}
                      {legacySupplierId && (
                        <div className="mt-2 space-y-1">
                          <div className="text-xs font-bold text-slate-600">خدمة غير مصنّفة؟ اكتبها هنا — تُقيَّد في دليل الخدمات وتُربط بهذه المصبغة</div>
                          <div className="flex gap-2">
                            <input className="min-w-40 flex-1 rounded-lg border border-slate-300 bg-white p-2 text-sm" placeholder="اسم الخدمة" value={legacyTypedInput} onChange={(e) => setLegacyTypedInput(e.target.value)} />
                            <button type="button" disabled={!legacyTypedInput.trim()} className="rounded-lg bg-[#54349A] px-3 py-1 text-sm font-bold text-white disabled:opacity-40"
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
                  className="min-h-11 rounded-[9px] bg-[#54349A] px-5 font-bold text-white hover:bg-[#462A84] disabled:opacity-40">{tj('lifecycle.continueToRolls')}</button>
                {(!warehouseId || !dyePaper.trim() || !legacyStep1Ok) && <p className="text-xs text-amber-700">{tj('lifecycle.step1Hint')}</p>}
              </>
            ) : (
              <div className="flex min-w-0 flex-1 items-center justify-between gap-2 text-sm lg:justify-start lg:gap-4">
                <span className="min-w-0">{activeWarehouses.find((w) => w.id === warehouseId)?.name}{locationId ? ` / ${locations.find((l) => l.id === locationId)?.name ?? ''}` : ''} — {tj('lifecycle.dyePaper')}: <b>{dyePaper}</b></span>
                <button type="button" className="min-h-9 shrink-0 font-bold text-[#54349A] underline underline-offset-4" onClick={() => setReceiptStep(1)}>{tj('lifecycle.editHeader')}</button>
              </div>
            )}
          </div>
          );
        })()}

        {entryVisible && (
          <div className="@container">
            <div className="flex flex-col gap-2.5 @[60rem]:grid @[60rem]:grid-cols-[minmax(21.25rem,25rem)_minmax(0,1fr)] @[60rem]:items-start @[60rem]:gap-3.5">
              <div className="flex flex-col gap-2.5 @[60rem]:gap-3">
                {entryCard}
                {materialCard}
              </div>
              <div className="min-w-0 space-y-2.5 @[60rem]:space-y-3">
                {saleCapable && draftRolls.some((d) => d.forSale) && (
                  <label className={`${CARD} block shrink-0`}>
                    <span className={entryLabelClass}>{t('intakeContext.saleSectionTitle')} · {t('intakeContext.saleCustomerLabel')}</span>
                    <SmartPartySearch options={saleCustomers} selectedId={saleCustomerId} onSelect={(id: string) => { setSaleCustomerId(id); }} placeholder={t('intakeContext.chooseSaleCustomer')} />
                  </label>
                )}
                {rollsPanel}
                {isReceipt && (
                  <section className={`${CARD} grid shrink-0 gap-3 sm:grid-cols-2`}>
                    {!isLegacy && (
                      <div>
                        <p className={entryLabelClass}>{tj('lifecycle.completedServices')}</p>
                        {(receipt?.data.services ?? []).map((sv) => (
                          <label className="flex min-h-9 items-center gap-2 text-sm font-bold" key={sv.id}>
                            <input type="checkbox" className="h-5 w-5 accent-[#54349A]" checked={completedServices.includes(sv.id)}
                              onChange={(e) => setCompletedServices((a) => (e.target.checked ? [...new Set([...a, sv.id])] : a.filter((id) => id !== sv.id)))} /> {sv.name}
                          </label>
                        ))}
                      </div>
                    )}
                    <textarea aria-label={tj('lifecycle.receiptNotes')} placeholder={tj('lifecycle.receiptNotes')} className={entryFieldClass()} value={receiptNotes} onChange={(e) => setReceiptNotes(e.target.value)} />
                  </section>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {isEditMode ? (
        <div className="sticky bottom-0 z-40 -mx-4 -mb-4 mt-auto border-t border-[#E5E3EB] bg-white px-4 py-2.5 sm:-mx-6 sm:-mb-6 sm:px-6 lg:-mx-7 lg:-mb-7 lg:px-7">
          <button type="button" data-testid="save-item" disabled={saving} onClick={() => void handleSave()} className="min-h-12 w-full rounded-[9px] bg-[#54349A] px-4 font-bold text-white hover:bg-[#462A84] disabled:opacity-50 sm:w-72">{saving ? t('page.saving') : successMessage || t('page.saveItem')}</button>
        </div>
      ) : (
        <SalesTotalsBar
          rollCount={draftStats.rolls}
          meters={draftStats.meters}
          kilos={draftStats.kgOnlyQty}
          alwaysKilos
          total={0}
          remaining={null}
          currency=""
          showPrices={false}
          primaryLabel={isReceipt ? tj('receiptScreen.confirmAll') : t('page.saveAllRolls')}
          onPrimary={() => void handleFinalSave()}
          disabled={draftRolls.length === 0}
          busyLabel={finalizing ? t('intakeContext.finalizing') : saving ? t('page.saving') : ''}
        />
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
