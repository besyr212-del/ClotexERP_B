import { SmartPartySearch } from '../SmartPartySearch';
import { PartyStatementButton } from '../workspace/PartyStatementPanel';
import { useServerDraft, DraftSyncUI } from '../../lib/useServerDraft';
import { DateInput } from '../common/DateInput';
import { tx } from '../../lib/orders/orderI18n';
import { OrderMetadataFields } from './OrderMetadataFields';
import type { CustomerOrderMetadata } from '../../types';
import React, { KeyboardEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  ChevronDown,
  ChevronUp,
  ClipboardList,
  FileText,
  ImagePlus,
  Loader2,
  Plus,
  Save,
  Trash2,
  X,
  QrCode,
} from 'lucide-react';
import { format } from 'date-fns';
import { useTranslation } from 'react-i18next';
import { calculateFabricInvoiceSummary, calculateFabricWeightKg } from '../../lib/fabricInvoiceSummary';
import type {
  Customer,
  CustomerOrder,
  CustomerOrderLine,
  FabricItem,
  OrderTemplate,
} from '../../types';
import { ORDER_STATUS_LABELS, ORDER_STATUS_FLOW } from '../../pages/orders/orderStatusUi';
import { displayCustomerOrderNumber, formatOrderQuantity } from '../../lib/orderDisplay';
import { compressOrderLineImage, compressOrderLineImageErrorMessage } from '../../lib/compressOrderLineImage';
import { isValidPriceInput, normalizePriceInput } from '../../lib/orderPriceInput';
import { lookupCartelaByScan } from '../../lib/api/cartelaApi';
import { OrderBulkAddDialog, type BulkLine } from './OrderBulkAddDialog';
import { listWarehouses, type ApiWarehouse } from '../../lib/api/warehousesApi';
import { resolveOrderWarehouseLabel } from '../../lib/warehouseSelect';
import { ApiRequestError } from '../../lib/api/client';
import { useToast } from '../NonBlockingToast';
import { useDefaultCurrency, savePreferredCurrency } from '../../hooks/useDefaultCurrency';
import { usePermissions } from '../../hooks/usePermissions';

export interface OrderFollowMeta { deliveryMode?: 'PARTIAL_OK' | 'FULL_ONLY'; priority?: 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT'; tolerancePct?: number | null }
export interface OrderFormSubmitPayload extends CustomerOrderMetadata {
  followMeta?: OrderFollowMeta;
  orderNumber?: string;
  date: string;
  customerId: string;
  currency: string;
  warehouse?: string;
  shippingMethod?: string;
  notes?: string;
  items: CustomerOrderLine[];
  status: CustomerOrder['status'];
  expectedDate?: string;
  templateId?: string;
  advancePayment?: number;
  expectedUpdatedAt?: string;
  changeReason?:string;
}

/** للملخص والوزن: الكمية تُعتبر بالمتر في السطر */

interface FormLine {
  id: string;
  /** كمية غير موزعة على الألوان (لا لون ولا حجز ولا تسليم قبل التوزيع). */
  isUndistributed?: boolean;
  /** خانة الخامة / مرجع — باركود أو مرجع يدوي */
  scanBarcode: string;
  /** كود خامة من القائمة أو من المخزون */
  fabricCode: string;
  colorCode: string;
  colorName: string;
  /** متر لكل رول */
  metersPerRoll: string;
  /** السطر بالكيلو (توب مُدخل بالوزن): الكمية بالكيلو وتُحجز له أتواب الوزن فقط. */
  byKg?: boolean;
  /** عدد الرول */
  rollCount: string;
  /** إجمالي الأمتار (محسوب) */
  length: string;
  price: string;
  materialName: string;
  dsamNumber: string;
  rollNo: string;
  /** من الكارتيلا فقط — لا يُعرض في الطلبية */
  widthCm: string;
  gsm: string;
  weight: string;
  note: string;
  imageUrl?: string;
  /** باركود غير موجود في الكارتيلا — تُنشأ مسودة عند الحفظ */
  needsCartelaDraft?: boolean;
}

const YARDS_TO_METERS = 0.9144;

function matchFabric(inv: FabricItem[], scan: string): FabricItem | undefined {
  const q = scan.trim().toLowerCase();
  if (!q) return undefined;
  return inv.find((f) => {
    const bc = f.barcode?.trim().toLowerCase();
    const qr = f.qrCode?.trim().toLowerCase() ?? '';
    return (
      (bc && bc === q) ||
      qr === q ||
      f.fabricCode.trim().toLowerCase() === q ||
      f.id.trim().toLowerCase() === q ||
      f.name.trim().toLowerCase() === q
    );
  });
}

const emptyLine = (): FormLine => ({
  id: crypto.randomUUID(),
  scanBarcode: '',
  fabricCode: '',
  colorCode: '',
  colorName: '',
  metersPerRoll: '',
  rollCount: '1',
  length: '0',
  price: '',
  materialName: '',
  dsamNumber: '',
  rollNo: '',
  widthCm: '0',
  gsm: '0',
  weight: '0',
  note: '',
  imageUrl: undefined,
});

function recalcCartelaWeight(line: FormLine): string {
  const widthCm = numberValue(line.widthCm);
  const gsm = numberValue(line.gsm);
  if (widthCm <= 0 || gsm <= 0) return '0';
  return String(calculateFabricWeightKg(numberValue(line.length), widthCm, gsm));
}

function syncLineQuantities(line: FormLine): FormLine {
  const metersPerRoll = numberValue(line.metersPerRoll);
  const rollCount = Math.max(1, Math.round(numberValue(line.rollCount)) || 1);
  const totalM = Math.round(metersPerRoll * rollCount * 100) / 100;
  return {
    ...line,
    rollCount: String(rollCount),
    length: String(totalM),
  };
};

const toFormLine = (row: CustomerOrderLine): FormLine => {
  let len = row.length;
  if (row.unitType === 'yard') {
    len = Math.round(row.length * YARDS_TO_METERS * 100) / 100;
  }
  const rollCount = row.rollCount && row.rollCount > 0 ? row.rollCount : 1;
  const metersPerRoll =
    row.metersPerRoll != null && row.metersPerRoll > 0 ? row.metersPerRoll : len / rollCount;
  const synced = syncLineQuantities({
    id: row.id,
    isUndistributed: row.isUndistributed === true,
    byKg: row.unitType === 'kg',
    scanBarcode: row.referenceBarcode ?? '',
    fabricCode: row.rollNo || row.dsamNumber || '',
    colorCode: row.colorCode,
    colorName: row.colorName,
    metersPerRoll: String(metersPerRoll),
    rollCount: String(rollCount),
    length: String(len),
    price: String(row.price),
    materialName: row.materialName,
    dsamNumber: row.dsamNumber,
    rollNo: row.rollNo,
    widthCm: String(row.widthCm),
    gsm: String(row.gsm),
    weight: String(row.weight),
    note: row.note ?? '',
    imageUrl: row.imageUrl,
  });
  return {
    ...synced,
    weight: String(
      row.weight ||
        recalcCartelaWeight({ ...synced, widthCm: String(row.widthCm), gsm: String(row.gsm) }),
    ),
  };
};

const numberValue = (value: string) => Number(value) || 0;

function numericFromCartelaField(value: string | undefined): number {
  const n = Number(String(value ?? '').replace(/[^\d.]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function isBlankOrderLine(line: FormLine): boolean {
  return (
    !line.scanBarcode.trim() &&
    !line.materialName.trim() &&
    !line.fabricCode.trim() &&
    !line.colorCode.trim() &&
    !line.colorName.trim() &&
    numberValue(line.metersPerRoll) <= 0
  );
}

/** سطر جاهز للحفظ — يجب أن يكون فيه خامة وكمية ولون */
function isSavableOrderLine(line: FormLine): boolean {
  if (isBlankOrderLine(line)) return false;
  const hasFabric = !!(line.materialName.trim() || line.fabricCode.trim() || line.scanBarcode.trim());
  const hasQty = numberValue(line.metersPerRoll) > 0;
  const hasColor = !!(line.colorCode.trim() || line.colorName.trim()) || !!line.isUndistributed;
  return hasFabric && hasQty && hasColor;
}

/** ما ينقص سطراً بدأ المستخدم بتعبئته؛ لا يُحفظ الأوردر ما دام فيه سطر ناقص (كان يُسقط بصمت). */
function missingInLine(line: FormLine): Array<'fabric' | 'quantity' | 'color'> {
  if (isBlankOrderLine(line)) return [];
  return [
    ...(line.materialName.trim() || line.fabricCode.trim() || line.scanBarcode.trim() ? [] : ['fabric' as const]),
    ...(numberValue(line.metersPerRoll) > 0 ? [] : ['quantity' as const]),
    ...(line.colorCode.trim() || line.colorName.trim() || line.isUndistributed ? [] : ['color' as const]),
  ];
}

/** سطر يظهر في الملخص — خامة + كمية (اللون ليس شرطاً للعرض) */
function isSummaryLine(line: FormLine): boolean {
  if (isBlankOrderLine(line)) return false;
  const hasFabric = !!(line.materialName.trim() || line.fabricCode.trim() || line.scanBarcode.trim());
  const hasQty = numberValue(line.metersPerRoll) > 0;
  return hasFabric && hasQty;
}

function applyCartelaToLinePatch(cartela: {
  title: string;
  art_code: string;
  design_no: string;
  serial_no: string;
  width_value: string;
  weight_value: string;
  color?: {
    color_code: string;
    barcode_code: string;
    name_ar: string;
    name_tr: string;
  };
}, scanFallback: string, inventory: FabricItem[]): Partial<FormLine> {
  const art = cartela.art_code.trim();
  const title = cartela.title.trim();
  const design = cartela.design_no.trim();
  const widthCm = numericFromCartelaField(cartela.width_value);
  const gsm = numericFromCartelaField(cartela.weight_value);
  const invHit = art ? inventory.find((i) => i.fabricCode.trim().toLowerCase() === art.toLowerCase()) : undefined;
  const materialName = art || title;
  const fabricCode = design || art;
  const color = cartela.color;
  const colorName = color
    ? [color.name_ar, color.name_tr].map((v) => v.trim()).filter(Boolean).join(' / ') || color.color_code
    : '';
  return {
    scanBarcode: color?.barcode_code || cartela.serial_no.trim() || scanFallback,
    fabricCode,
    dsamNumber: art || design,
    materialName,
    rollNo: design,
    colorCode: color?.color_code || '',
    colorName,
    ...(widthCm > 0 ? { widthCm: String(widthCm) } : {}),
    ...(gsm > 0 ? { gsm: String(gsm) } : {}),
    ...(invHit ? { price: String(invHit.sellingPrice) } : {}),
  };
}
const money = (value: number, currency: string) =>
  `${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency || 'USD'}`;

/** سطر أول جاهز عند فتح طلبية من الاستعلام. */
export interface OrderPrefill { materialName: string; code: string; colorName: string; colorCode: string; byKg: boolean }

type OrderFormModalProps = {
  open: boolean;
  prefill?: OrderPrefill | null;
  onClose: () => void;
  customers: Customer[];
  inventory: FabricItem[];
  templates: OrderTemplate[];
  editingOrder: CustomerOrder | null;
  onSubmit: (
    payload: OrderFormSubmitPayload,
    mode: 'create' | 'update',
  ) => Promise<{ cartelaDraftsCreated?: number }>;
};

export function OrderFormModal({
  open,
  prefill,
  onClose,
  customers,
  inventory,
  templates,
  editingOrder,
  onSubmit,
}: OrderFormModalProps) {
  const { t } = useTranslation('orderFormModal');
  const { showToast } = useToast();
  const [metadata, setMetadata] = useState<CustomerOrderMetadata>({});
  const [date, setDate] = useState(format(new Date(), 'yyyy-MM-dd'));
  const [changeReason,setChangeReason]=useState('');
  const [orderNumber, setOrderNumber] = useState('');
  const [partyId, setPartyId] = useState('');
  const [warehouse, setWarehouse] = useState('');
  const [warehouses, setWarehouses] = useState<ApiWarehouse[]>([]);
  const [warehousesLoading, setWarehousesLoading] = useState(false);
  const [shippingMethod, setShippingMethod] = useState('');
  const { defaultCurrency } = useDefaultCurrency();
  // التسعير صلاحية orders.price: بدونها لا تظهر الأسعار والإجماليات (والخادم يفرض ذلك أيضاً)
  const perms = usePermissions();
  const canPrice = perms.has('orders.price');
  // الحقول الإدارية (المكتب المستلم، الآخذ، المتابعة، العينة) تُخفى عن المبيعات؛ القيم القديمة تبقى محفوظة وتُرسل كما هي
  const showAdminFields = perms.user?.role === 'admin';
  const [currency, setCurrency] = useState('USD');
  /** يجعل العملة المختارة افتراضية لهذا المستخدم (ملاحظة بشير). */
  const [makeDefaultCurrency, setMakeDefaultCurrency] = useState(false);
  useEffect(() => {
    if (makeDefaultCurrency) savePreferredCurrency(currency);
  }, [makeDefaultCurrency, currency]);
  const [notes, setNotes] = useState('');
  const [expectedDate, setExpectedDate] = useState('');
  const [advancePayment, setAdvancePayment] = useState('');
  const [status, setStatus] = useState<CustomerOrder['status']>('draft');
  const [templateId, setTemplateId] = useState<string | undefined>(undefined);
  const [items, setItems] = useState<FormLine[]>([emptyLine()]);
  const [bulkOpen, setBulkOpen] = useState(false);
  const [fmDelivery, setFmDelivery] = useState('');
  const [fmPriority, setFmPriority] = useState('');
  const [fmTol, setFmTol] = useState('');
  // ── حفظ تلقائي للمسودة (محلي + خادم) للأوردر الجديد فقط. صور الأسطر (base64) لا تدخل المسودة كي لا تتضخّم ──
  const orderDraftSnapshot = {
    metadata, date, orderNumber, partyId, warehouse, shippingMethod, currency, notes, expectedDate, advancePayment, status, templateId: templateId ?? null,
    items: items.map((l) => ({ ...l, imageUrl: undefined })), fmDelivery, fmPriority, fmTol,
  };
  const orderHasContent = open && !editingOrder && (Boolean(partyId) || items.some((l) => Boolean(l.materialName || l.dsamNumber || l.colorName || l.colorCode || l.scanBarcode)));
  const orderDraft = useServerDraft<Record<string, unknown>>({
    kind: 'CUSTOMER_ORDER', scope: 'new', enabled: open && !editingOrder, hasContent: orderHasContent, snapshot: orderDraftSnapshot as Record<string, unknown>,
    countOf: (x) => ((x.items as unknown[]) ?? []).length, title: 'أوردر',
    onRestore: (d) => {
      const x = d as typeof orderDraftSnapshot;
      setMetadata(x.metadata ?? {}); setDate(x.date); setOrderNumber(x.orderNumber); setPartyId(x.partyId); setWarehouse(x.warehouse); setShippingMethod(x.shippingMethod);
      setCurrency(x.currency); setNotes(x.notes); setExpectedDate(x.expectedDate); setAdvancePayment(x.advancePayment); setStatus(x.status);
      setTemplateId(x.templateId ?? undefined); setItems(x.items?.length ? (x.items as typeof items) : [emptyLine()]);
      setFmDelivery(x.fmDelivery ?? ''); setFmPriority(x.fmPriority ?? ''); setFmTol(x.fmTol ?? '');
    },
  });
  const addBulkLines = (rows: BulkLine[]) => {
    const made = rows.map((r) => syncLineQuantities({
      ...emptyLine(), materialName: r.materialName, dsamNumber: r.dsamNumber, fabricCode: r.dsamNumber,
      colorName: r.colorName, colorCode: r.colorCode, scanBarcode: r.barcode ?? '', metersPerRoll: String(r.qty), rollCount: '1',
    }));
    // نحذف الأسطر الفارغة من الشاشة ثم نضيف الجديدة ونُبقي سطراً فارغاً للإدخال اليدوي
    setItems((prev) => [...prev.filter((l) => l.materialName || l.dsamNumber || l.colorName || l.colorCode || l.scanBarcode || Number(l.length) > 0), ...made, emptyLine()]);
  };
  const [summaryOpen, setSummaryOpen] = useState(true);
  const [saving, setSaving] = useState(false);
  const [compressingLineId, setCompressingLineId] = useState<string | null>(null);
  const barcodeCommittingRef = useRef<string | null>(null);
  const fileInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const barcodeInputRefs = useRef<Record<string, HTMLInputElement | null>>({});
  const colorCodeInputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  const patchLine = useCallback((id: string, patch: Partial<FormLine>) => {
    setItems((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;
        const next = syncLineQuantities({ ...item, ...patch });
        next.weight = recalcCartelaWeight(next);
        return next;
      }),
    );
  }, []);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setWarehousesLoading(true);
    void listWarehouses({ status: 'active' })
      .then((rows) => {
        if (!cancelled) setWarehouses(rows);
      })
      .catch(() => {
        if (!cancelled) setWarehouses([]);
      })
      .finally(() => {
        if (!cancelled) setWarehousesLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setChangeReason('');
    setMetadata(editingOrder ? {
      receivedOfficeId: editingOrder.receivedOfficeId ?? null,
      takenByEmployeeId: editingOrder.takenByEmployeeId ?? null,
      followUpEmployeeId: editingOrder.followUpEmployeeId ?? null,
      followUpUserId: editingOrder.followUpUserId ?? null,
      sampleKind: editingOrder.sampleKind ?? null,
      sampleStatus: editingOrder.sampleStatus ?? null,
      sampleRequestedDate: editingOrder.sampleRequestedDate ?? null,
      sampleReceivedDate: editingOrder.sampleReceivedDate ?? null,
      sampleApprovedDate: editingOrder.sampleApprovedDate ?? null,
    } : {});
    if (editingOrder) {
      setDate(editingOrder.date);
      setOrderNumber(displayCustomerOrderNumber(editingOrder.orderNumber));
      setPartyId(editingOrder.customerId);
      setShippingMethod(editingOrder.shippingMethod || '');
      setCurrency(editingOrder.currency);
      setNotes(editingOrder.notes || '');
      setExpectedDate(editingOrder.expectedDate || '');
      setAdvancePayment(editingOrder.advancePayment != null ? String(editingOrder.advancePayment) : '');
      setStatus(editingOrder.status);
      setTemplateId(editingOrder.templateId ?? undefined);
      setItems(editingOrder.items.length ? [...editingOrder.items.map(toFormLine), emptyLine()] : [emptyLine()]);
    } else {
      setDate(format(new Date(), 'yyyy-MM-dd'));
      setOrderNumber('');
      setPartyId('');
      setShippingMethod('');
      setCurrency(defaultCurrency);
      setNotes('');
      setExpectedDate('');
      setAdvancePayment('');
      setStatus('draft');
      setTemplateId(undefined);
      setItems(prefill
        ? [{ ...emptyLine(), materialName: prefill.materialName, dsamNumber: prefill.code, fabricCode: prefill.code, colorName: prefill.colorName, colorCode: prefill.colorCode, byKg: prefill.byKg }, emptyLine()]
        : [emptyLine()]);
    }
  }, [open, editingOrder, defaultCurrency, prefill]);

  useEffect(() => {
    if (!open || !warehouses.length) return;
    if (editingOrder) {
      setWarehouse(resolveOrderWarehouseLabel(editingOrder.warehouse, warehouses));
    } else {
      setWarehouse(warehouses[0].name);
    }
  }, [open, editingOrder, warehouses]);

  const summaryItems = useMemo(() => items.filter(isSummaryLine), [items]);
  const savableItems = useMemo(() => items.filter(isSavableOrderLine), [items]);
  const incompleteLines = useMemo(
    () => items.map((item, index) => ({ line: index + 1, missing: missingInLine(item) })).filter((row) => row.missing.length > 0),
    [items],
  );
  const incompleteTexts = incompleteLines.map((row) =>
    t('incomplete.line', { line: row.line, missing: row.missing.map((key) => t(`incomplete.${key}`)).join(t('incomplete.separator')) }));
  const selectedCustomer = useMemo(
    () => customers.find((c) => c.id === partyId),
    [customers, partyId],
  );

  const summary = useMemo(
    () =>
      calculateFabricInvoiceSummary(
        summaryItems.map((item) => ({
          unit: item.byKg ? ('kg' as const) : ('meter' as const),
          materialName: item.materialName || item.fabricCode,
          designCode: item.fabricCode || item.dsamNumber,
          colorCode: item.colorCode,
          colorName: item.colorName,
          rollNo: item.rollNo,
          lengthMeters: numberValue(item.length),
          pricePerMeter: item.price,
        })),
      ),
    [summaryItems],
  );

  const totalAmount = summary.totals.totalAmount;

  const handleBarcodeCommit = async (lineId: string) => {
    const row = items.find((i) => i.id === lineId);
    if (!row) return;
    const scan = row.scanBarcode.trim();
    if (!scan) return;
    if (barcodeCommittingRef.current === lineId) return;
    barcodeCommittingRef.current = lineId;

    const commitLine = (merged: Partial<FormLine>) => {
      let focusRowId = '';
      setItems((prev) => {
        const lineIndex = prev.findIndex((it) => it.id === lineId);
        if (lineIndex === -1) return prev;

        const source = prev[lineIndex];
        const filled = (() => {
          const u = syncLineQuantities({ ...source, ...merged });
          u.weight = recalcCartelaWeight(u);
          return u;
        })();

        const next = prev.map((it) => (it.id === lineId ? filled : it));

        // السطر التالي يُفتح فقط عند إكمال آخر سطر في الجدول — وليس عند تعديل سطر سابق
        if (lineIndex !== prev.length - 1) {
          return next;
        }

        // سطر فارغ تماماً تحت السطر الممتلئ (كفاتورة البيع) — بدون نسخ بيانات السطر السابق
        const blank = emptyLine();
        focusRowId = blank.id;
        return [...next, blank];
      });
      if (focusRowId) {
        setTimeout(() => (barcodeInputRefs.current[focusRowId!] ?? colorCodeInputRefs.current[focusRowId!])?.focus(), 50);
      }
    };

    try {
      try {
        const cartela = await lookupCartelaByScan(scan);
        if(cartela.lifecycle==='paused'||cartela.lifecycle==='cancelled'){
          showToast({type:'warning',message:cartela.serial_no+' · '+(cartela.lifecycle==='paused'?'موقوفة':'ملغاة')+' · '+cartela.lifecycle_reason});return;
        }
        commitLine({ ...applyCartelaToLinePatch(cartela, scan, inventory), needsCartelaDraft: false });
        const colorHint =
          cartela.match_type === 'color' && cartela.color
            ? ` · ${t('toast.cartelaColorMatched', {
                code: cartela.color.color_code,
                name: cartela.color.name_ar ? ` (${cartela.color.name_ar})` : '',
              })}`
            : ` ${t('toast.cartelaCompleteColorQty')}`;
        showToast({
          type: 'success',
          message: (cartela.original_serial?'مستبدلة '+cartela.original_serial+' · المعتمدة '+cartela.serial_no+' · ':'')+`${t('toast.cartelaFoundPrefix', {
            title: cartela.title || cartela.art_code,
            artCode: cartela.art_code,
          })}${cartela.design_no ? ` · ${cartela.design_no}` : ''}${colorHint}`,
        });
        return;
      } catch (e) {
        if (!(e instanceof ApiRequestError) || e.statusCode !== 404) {
          showToast({
            type: 'error',
            message: e instanceof ApiRequestError ? e.message : t('toast.cartelaSearchFailed'),
          });
          return;
        }
      }

      const hit = matchFabric(inventory, scan);
      if (!hit) {
        commitLine({ scanBarcode: scan, needsCartelaDraft: true });
        showToast({
          type: 'warning',
          message: t('toast.cartelaNotFoundManual'),
        });
        return;
      }

      commitLine({
        fabricCode: hit.rollNumber?.trim() || hit.fabricCode,
        dsamNumber: hit.fabricCode,
        materialName: hit.name,
        colorCode: '',
        colorName: '',
        price: String(hit.sellingPrice),
        rollNo: hit.rollNumber?.trim() || hit.fabricCode,
        imageUrl: hit.imageUrl ?? undefined,
        needsCartelaDraft: true,
      });
      showToast({
        type: 'warning',
        message: t('toast.cartelaNotFoundFromInventory'),
      });
    } finally {
      barcodeCommittingRef.current = null;
    }
  };

  const handleAddItem = () => {
    const last = items[items.length - 1];
    if (!last) {
      setItems([emptyLine()]);
      return;
    }
    const blank = emptyLine();
    setItems([...items, blank]);
    setTimeout(() => (barcodeInputRefs.current[blank.id] ?? colorCodeInputRefs.current[blank.id])?.focus(), 50);
  };
  /** سطر «كمية غير موزعة على الألوان» لنفس الخامة: يبقى ظاهراً ويُوزَّع لاحقاً على ألوان فعلية. */
  const handleAddUndistributed = () => {
    const base = [...items].reverse().find((l) => !isBlankOrderLine(l) && !l.isUndistributed) ?? items[items.length - 1];
    const line: FormLine = { ...emptyLine(), isUndistributed: true, materialName: base?.materialName ?? '', fabricCode: base?.fabricCode ?? '', dsamNumber: base?.dsamNumber ?? '', rollNo: base?.rollNo ?? '', price: base?.price ?? '', byKg: base?.byKg };
    setItems([...items.filter((l) => !isBlankOrderLine(l)), line]);
  };
  const handleRemoveItem = (id: string) => setItems(items.filter((item) => item.id !== id));

  const applyTemplate = (tid: string) => {
    const tpl = templates.find((x) => x.id === tid);
    if (!tpl || !tpl.lines.length) return;
    setTemplateId(tid);
    setItems([...tpl.lines.map((line) => {
        const row = emptyLine();
        return {
          ...row,
          fabricCode: line.dsamNumber,
          dsamNumber: line.dsamNumber,
          materialName: line.materialName,
          colorCode: line.colorCode,
          colorName: line.colorName,
          metersPerRoll: line.length > 0 ? String(line.length) : '',
          length: String(line.length),
          widthCm: String(line.widthCm || 0),
          gsm: String(line.gsm || 0),
          weight: '0',
          price: String(line.price),
          note: line.note || '',
        };
      }), emptyLine()]);
    setSummaryOpen(true);
  };

  const handleImagePick = async (lineId: string, file: File | null) => {
    if (!file) return;
    const looksLikeImage =
      file.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|bmp)$/i.test(file.name);
    if (!looksLikeImage) {
      showToast({ type: 'error', message: t('toast.notAnImage') });
      return;
    }

    setCompressingLineId(lineId);
    try {
      const { dataUrl } = await compressOrderLineImage(file);
      patchLine(lineId, { imageUrl: dataUrl });
      showToast({ type: 'success', message: t('toast.imageCompressed') });
    } catch (err) {
      showToast({ type: 'error', message: compressOrderLineImageErrorMessage(err) });
    } finally {
      setCompressingLineId(null);
      const input = fileInputRefs.current[lineId];
      if (input) input.value = '';
    }
  };

  const quantityText = (meters: number, kg: number) => formatOrderQuantity({ meters, kg }, t('unit.meter'), t('unit.kg'));

  const groupText = (value: string) => value.trim() || t('misc.unspecified');

  const groupKey = (materialName: string, designCode: string, unit: 'meter' | 'kg') => `${materialName}|||${designCode}|||${unit}`;
  const sameUnit = (item: FormLine, unit: 'meter' | 'kg') => Boolean(item.byKg) === (unit === 'kg');

  const getGroupPriceValue = (materialName: string, designCode: string, unit: 'meter' | 'kg'): string => {
    const hit = items.find(
      (item) =>
        sameUnit(item, unit) &&
        groupText(item.materialName || item.fabricCode) === materialName &&
        groupText(item.fabricCode || item.dsamNumber) === designCode,
    );
    return hit?.price ?? '';
  };

  const updateGroupPrice = (materialName: string, designCode: string, unit: 'meter' | 'kg', price: string) => {
    if (!isValidPriceInput(price)) return;
    const normalized = normalizePriceInput(price);
    setItems((prev) =>
      prev.map((item) =>
        sameUnit(item, unit) &&
        groupText(item.materialName || item.fabricCode) === materialName &&
        groupText(item.fabricCode || item.dsamNumber) === designCode
          ? { ...item, price: normalized }
          : item,
      ),
    );
  };

  const getItemError = (item: FormLine, field: 'metersPerRoll' | 'rollCount') => {
    if (isBlankOrderLine(item)) return '';
    if (field === 'metersPerRoll') {
      const value = numberValue(item.metersPerRoll);
      if (value <= 0) return t('validation.metersPerRollRequired');
    }
    if (field === 'rollCount') {
      // عدد الرولات اختياري: الفراغ = رول واحد (الكمية إجمالي أمتار اللون)؛ يُرفض فقط إدخال صفر أو سالب صراحةً
      if (item.rollCount.trim() === '') return '';
      const value = Math.round(numberValue(item.rollCount));
      if (value <= 0) return t('validation.rollCountRequired');
    }
    return '';
  };

  const hasValidationErrors =
    savableItems.length === 0 ||
    savableItems.some(
      (item) => getItemError(item, 'metersPerRoll') || getItemError(item, 'rollCount'),
    );

  const buildPayload = (): OrderFormSubmitPayload | null => {
    if (hasValidationErrors || !partyId) return null;
    const lines: CustomerOrderLine[] = savableItems.map((item) => {
      const synced = syncLineQuantities(item);
      const rollCount = Math.max(1, Math.round(numberValue(synced.rollCount)) || 1);
      const metersPerRoll = numberValue(synced.metersPerRoll);
      const designNo = item.fabricCode.trim() || item.rollNo.trim();
      return {
        id: item.id,
        materialName: item.materialName.trim() || designNo || '—',
        dsamNumber: item.dsamNumber.trim(),
        rollNo: designNo,
        colorCode: item.isUndistributed ? '' : item.colorCode.trim(),
        colorName: item.isUndistributed ? '' : item.colorName.trim(),
        isUndistributed: item.isUndistributed === true,
        length: numberValue(synced.length),
        metersPerRoll,
        rollCount,
        widthCm: numberValue(item.widthCm),
        gsm: numberValue(item.gsm),
        weight: numberValue(item.weight),
        price: numberValue(item.price),
        note: item.note.trim() || undefined,
        imageUrl: item.imageUrl?.trim() || undefined,
        referenceBarcode: item.scanBarcode.trim() || undefined,
        unitType: (item.byKg ? 'kg' : 'meter') as 'meter' | 'kg',
      };
    });
    return {
      expectedUpdatedAt: editingOrder?.updatedAt,
      changeReason:changeReason.trim()||undefined,
      orderNumber: orderNumber.trim() || undefined,
      date,
      customerId: partyId,
      currency,
      ...metadata,
      warehouse: warehouse.trim() || undefined,
      shippingMethod: shippingMethod.trim() || undefined,
      notes: notes.trim() || undefined,
      items: lines,
      status,
      expectedDate: expectedDate.trim() || undefined,
      templateId: templateId || undefined,
      advancePayment: advancePayment.trim() ? Number(advancePayment) || undefined : undefined,
      followMeta: (fmDelivery || fmPriority || fmTol.trim()) ? { deliveryMode: (fmDelivery || undefined) as OrderFollowMeta['deliveryMode'], priority: (fmPriority || undefined) as OrderFollowMeta['priority'], ...(fmTol.trim() ? { tolerancePct: Number(fmTol) } : {}) } : undefined,
    };
  };

  const handleSave = async (kind: 'draft' | 'final') => {
    if (incompleteTexts.length > 0) {
      showToast({ type: 'error', message: `${t('incomplete.title')} ${incompleteTexts.join(' · ')}` });
      return;
    }
    const payload = buildPayload();
    if (!payload || !partyId) {
      showToast({
        type: 'error',
        message: !partyId
          ? t('toast.selectCustomerFirst')
          : savableItems.length === 0
            ? summaryItems.length > 0
              ? t('toast.completeColorFirst')
              : t('toast.addAtLeastOneLine')
            : t('toast.checkQuantities'),
      });
      return;
    }
    const st =
      kind === 'draft'
        ? ('draft' as const)
        : payload.status === 'draft'
          ? ('pending_supply' as const)
          : payload.status;
    setSaving(true);
    try {
      const result = await onSubmit({ ...payload, status: st }, editingOrder ? 'update' : 'create');
      const draftsCreated = result?.cartelaDraftsCreated ?? 0;
      if (draftsCreated > 0) {
        showToast({
          type: 'success',
          message: t('toast.cartelaDraftsCreated', { count: draftsCreated }),
        });
      }
      setFmDelivery(''); setFmPriority(''); setFmTol('');
      if (!editingOrder) orderDraft.finish(); // نجح حفظ المستند فعلاً
      onClose();
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof ApiRequestError ? e.message : t('toast.saveFailed'),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleKeyDownTable = (e: KeyboardEvent<HTMLInputElement>, lineId: string) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const lineIndex = items.findIndex((i) => i.id === lineId);
    if (lineIndex === -1) return;

    const currentInput = e.currentTarget;
    const currentRow = currentInput.closest('tr');
    if (!currentRow) return;
    const inputsInRow = Array.from(
      currentRow.querySelectorAll('input[type="number"],input:not([type])'),
    ) as HTMLInputElement[];
    const currentIndex = inputsInRow.indexOf(currentInput);
    if (currentIndex > -1 && currentIndex < inputsInRow.length - 1) {
      inputsInRow[currentIndex + 1].focus();
      return;
    }

    if (lineIndex < items.length - 1) {
      const nextLineId = items[lineIndex + 1].id;
      const nextFocus =
        barcodeInputRefs.current[nextLineId] ?? colorCodeInputRefs.current[nextLineId];
      nextFocus?.focus();
      return;
    }

    handleAddItem();
  };

  const inputClass = (hasError = false) =>
    `w-full bg-white border rounded px-2 py-1.5 text-sm focus:outline-none focus:border-indigo-500 shadow-sm ${
      hasError ? 'border-rose-300 bg-rose-50' : 'border-slate-200'
    }`;

  const selectClass =
    'w-full bg-white border border-slate-200 rounded px-2 py-1.5 text-xs focus:outline-none focus:border-indigo-500 shadow-sm';

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[200] flex items-stretch justify-center p-2 sm:p-3 md:p-4 bg-slate-900/55 backdrop-blur-[2px]"
      dir="rtl"
    >
      <DraftSyncUI draft={orderDraft} hasContent={orderHasContent} label="مسودة أوردر" />
      <div className="relative flex min-h-0 w-full max-w-[1600px] flex-1 flex-col h-[calc(100dvh-1rem)] sm:h-[calc(100dvh-1.5rem)] md:h-[calc(100dvh-2rem)] bg-white rounded-2xl border border-slate-200 shadow-2xl overflow-hidden mx-auto">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-5 py-4 border-b border-slate-200 bg-gradient-to-l from-indigo-50/80 to-white shrink-0">
          <div className="flex items-start gap-3 min-w-0">
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-lg border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 transition shrink-0"
              aria-label={t('header.closeAriaLabel')}
            >
              <ArrowRight className="w-5 h-5" />
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-indigo-700 font-bold text-lg">
                <ClipboardList className="w-5 h-5 shrink-0" />
                {editingOrder ? t('header.titleEdit') : t('header.titleCreate')}
              </div>
              <p className="text-sm text-slate-500 mt-0.5">
                {t('header.subtitle')}
              </p>
            </div>
          </div>
          <div className="flex flex-wrap gap-2 justify-end">
            <button
              type="button"
              onClick={onClose}
              className="bg-white border border-slate-200 text-slate-700 px-3 py-2 rounded-lg flex items-center gap-1.5 hover:bg-slate-50 text-sm font-medium"
            >
              <X className="w-4 h-4" />
              {t('actions.cancel')}
            </button>
            <button
              type="button"
              disabled={hasValidationErrors || !partyId || saving || Boolean(editingOrder && editingOrder.status!=='draft')}
              onClick={() => void handleSave('draft')}
              className="bg-amber-50 text-amber-800 border border-amber-200 px-3 py-2 rounded-lg flex items-center gap-1.5 text-sm font-medium disabled:opacity-50"
            >
              <FileText className="w-4 h-4" />
              {saving ? t('actions.saving') : t('actions.saveDraft')}
            </button>
            <button
              type="button"
              disabled={hasValidationErrors || !partyId || saving}
              onClick={() => void handleSave('final')}
              className="bg-indigo-600 text-white px-4 py-2 rounded-lg flex items-center gap-1.5 text-sm font-medium hover:bg-indigo-700 disabled:opacity-50"
            >
              <Save className="w-4 h-4" />
              {saving ? t('actions.saving') : editingOrder ? t('actions.saveChanges') : t('actions.confirmOrder')}
            </button>
          </div>
        </div>

        <div className="min-h-0 overflow-y-auto flex-1 px-4 sm:px-6 py-5 space-y-6">
          <div className="rounded-xl border border-cyan-200 bg-cyan-50/80 px-4 py-3 text-sm text-cyan-900 flex flex-wrap gap-2 items-center">
            <strong>{t('alert.title')}</strong>
            <span>
              {t('alert.scanPrefix')} <strong>{t('alert.scanBold')}</strong> {t('alert.scanMiddle')}{' '}
              <strong>{t('alert.colorCodeBold')}</strong> {t('alert.and')}<strong>{t('alert.colorBold')}</strong> {t('alert.scanSuffix')}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-6 gap-4">
            {editingOrder&&<label className="space-y-1.5 xl:col-span-2"><span className="text-xs font-bold text-slate-700">سبب تعديل الكميات بعد بدء الإنتاج</span><input className="w-full rounded-lg border px-3 py-2 text-sm" value={changeReason} onChange={e=>setChangeReason(e.target.value)} placeholder="مطلوب عند تعديل كمية لها إنتاج بدأ فعلياً"/></label>}
            <div className="space-y-1.5 xl:col-span-2">
              <label className="text-xs font-bold text-slate-700">{t('form.orderNumberLabel')}</label>
              <input
                type="text"
                value={orderNumber}
                onChange={(e) => setOrderNumber(e.target.value)}
                placeholder={t('form.orderNumberPlaceholder')}
                className="w-full bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 text-sm font-mono"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">{t('form.dateLabel')}</label>
              <DateInput
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="w-full bg-white border border-slate-200 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            {showAdminFields && <OrderMetadataFields value={metadata} onChange={setMetadata} />}
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">{t('form.expectedDateLabel')}</label>
              <DateInput
                value={expectedDate}
                onChange={(e) => setExpectedDate(e.target.value)}
                className="w-full bg-white border border-slate-200 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">{t('form.advancePaymentLabel')}</label>
              <input
                type="number"
                min="0"
                step="0.01"
                value={advancePayment}
                onChange={(e) => setAdvancePayment(e.target.value)}
                placeholder="0.00"
                className="w-full bg-white border border-slate-200 rounded-lg px-3 py-2 text-sm"
              />
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">{t('form.customerLabel')}</label>
              <SmartPartySearch options={customers} selectedId={partyId} onSelect={(id: string) => { setPartyId(id); }} placeholder={t('form.selectCustomerOption')} className="min-w-[180px]" />
              <PartyStatementButton side="customer" partyId={partyId} name={selectedCustomer?.name} />
              {selectedCustomer && (
                <p className="text-[11px] text-slate-500 leading-relaxed">
                  <span className="font-bold text-slate-600">{t('form.fromCustomerRecord')}</span>{' '}
                  {selectedCustomer.phone?.trim() || '—'}
                  {selectedCustomer.address?.trim() ? ` · ${selectedCustomer.address.trim()}` : ''}
                </p>
              )}
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">{t('form.statusLabel')}</label>
              <select
                value={status}
                disabled={Boolean(editingOrder)}
                onChange={(e) => setStatus(e.target.value as CustomerOrder['status'])}
                className="w-full bg-white border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-indigo-500"
              >
                {ORDER_STATUS_FLOW.filter(s=>editingOrder?s===editingOrder.status:['draft','pending_supply'].includes(s)).map((s) => (
                  <option key={s} value={s}>
                    {ORDER_STATUS_LABELS[s]}
                  </option>
                ))}
              </select>
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">{t('form.shippingMethodLabel')}</label>
              <input
                type="text"
                value={shippingMethod}
                onChange={(e) => setShippingMethod(e.target.value)}
                list="shipping-method-options"
                placeholder={t('form.shippingMethodPlaceholder')}
                className="w-full bg-white border border-slate-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:border-indigo-500"
              />
              <datalist id="shipping-method-options">
                <option value={t('form.shippingOptionInternal')} />
                <option value={t('form.shippingOptionWarehousePickup')} />
                <option value={t('form.shippingOptionDeliverToCustomer')} />
                <option value={t('form.shippingOptionExternal')} />
              </datalist>
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">{t('form.warehouseLabel')}</label>
              <select
                value={warehouse}
                onChange={(e) => setWarehouse(e.target.value)}
                disabled={warehousesLoading || warehouses.length === 0}
                className="w-full bg-white border border-slate-200 rounded-lg px-3 py-2 text-sm disabled:bg-slate-50"
              >
                {warehousesLoading ? (
                  <option value="">{t('form.warehouseLoading')}</option>
                ) : warehouses.length === 0 ? (
                  <option value="">{t('form.warehouseNoneActive')}</option>
                ) : (
                  warehouses.map((w) => (
                    <option key={w.id} value={w.name}>
                      {w.name}
                      {w.code ? ` (${w.code})` : ''}
                    </option>
                  ))
                )}
              </select>
            </div>
            <div className="space-y-1.5">
              <label className="text-xs font-bold text-slate-700">{t('form.currencyLabel')}</label>
              <select
                value={currency}
                onChange={(e) => setCurrency(e.target.value)}
                className="w-full bg-white border border-slate-200 rounded-lg px-3 py-2 text-sm"
              >
                <option value="EGP">{t('form.currencyEgp')}</option>
                <option value="USD">{t('form.currencyUsd')}</option>
                <option value="SYP">{t('form.currencySyp')}</option>
                <option value="TRY">{t('form.currencyTry')}</option>
                <option value="SAR">{t('form.currencySar')}</option>
              </select>
              <label className="mt-1 flex items-center gap-1.5 text-[11px] text-slate-500">
                <input type="checkbox" checked={makeDefaultCurrency} onChange={(e) => setMakeDefaultCurrency(e.target.checked)} />
                {t('form.makeDefaultCurrency')}
              </label>
            </div>
            <div className="space-y-1.5 xl:col-span-2">
              <label className="text-xs font-bold text-slate-700">{t('form.templateLabel')}</label>
              <select
                value={templateId || ''}
                onChange={(e) => {
                  const v = e.target.value;
                  setTemplateId(v || undefined);
                  if (v) applyTemplate(v);
                }}
                className="w-full bg-white border border-slate-200 rounded-lg px-3 py-2 text-sm"
              >
                <option value="">{t('form.noTemplateOption')}</option>
                {templates.map((tpl) => (
                  <option key={tpl.id} value={tpl.id}>
                    {tpl.name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <details data-testid="order-follow-meta" className="rounded-xl border border-slate-200 bg-slate-50/60 p-3 text-sm">
            <summary className="cursor-pointer font-bold text-slate-700">{tx('المتابعة والتسليم (اختياري — يُطبَّق عند الحفظ النهائي)')}</summary>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <label className="space-y-1"><span className="text-xs font-bold text-slate-700">{tx('نمط التسليم')}</span>
                <select className="w-full rounded-lg border bg-white px-3 py-2 text-sm" value={fmDelivery} onChange={(e) => setFmDelivery(e.target.value)}>
                  <option value="">{tx('(افتراضي)')}</option><option value="PARTIAL_OK">{tx('يسمح بالتسليم الجزئي')}</option><option value="FULL_ONLY">{tx('تسليم كامل فقط')}</option></select></label>
              <label className="space-y-1"><span className="text-xs font-bold text-slate-700">{tx('أولوية الطلبية')}</span>
                <select className="w-full rounded-lg border bg-white px-3 py-2 text-sm" value={fmPriority} onChange={(e) => setFmPriority(e.target.value)}>
                  <option value="">{tx('(عادية)')}</option><option value="LOW">{tx('منخفضة')}</option><option value="HIGH">{tx('عالية')}</option><option value="URGENT">{tx('عاجلة')}</option></select></label>
              <label className="space-y-1"><span className="text-xs font-bold text-slate-700">{tx('سماحية الكمية % (± — فارغ = حسب العميل)')}</span>
                <input className="w-full rounded-lg border bg-white px-3 py-2 text-sm" type="number" min="0" max="50" step="0.5" value={fmTol} onChange={(e) => setFmTol(e.target.value)} /></label>
            </div>
            <p className="mt-2 text-xs text-slate-500">{tx('مسؤول المتابعة (المرش) يُحدَّد من حقل «المتابع» أعلاه. الباقي يمكن تعديله لاحقاً من قائمة المرش.')}</p>
          </details>

          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-bold text-slate-900">{t('table.itemsTitle')}</h3>
              <button
                type="button"
                onClick={handleAddItem}
                className="bg-indigo-50 text-indigo-700 hover:bg-indigo-100 px-3 py-1.5 rounded-lg text-sm font-bold flex items-center gap-1"
              >
                <Plus className="w-4 h-4" /> {t('actions.addLine')}
              </button>
              <button
                type="button"
                data-testid="order-add-undistributed"
                onClick={handleAddUndistributed}
                className="bg-amber-50 text-amber-800 hover:bg-amber-100 px-3 py-1.5 rounded-lg text-sm font-bold"
              >
                + كمية غير موزعة على الألوان
              </button>
              <button
                type="button"
                data-testid="order-bulk-add-btn"
                onClick={() => setBulkOpen(true)}
                className="bg-emerald-50 text-emerald-700 hover:bg-emerald-100 px-3 py-1.5 rounded-lg text-sm font-bold"
              >
                إضافة دفعة (كارتيلة / Excel)
              </button>
            </div>

            {incompleteTexts.length > 0 && (
              <div data-testid="order-incomplete-lines" className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-start text-sm text-amber-900">
                <strong>{t('incomplete.title')}</strong>
                <ul className="mt-1 list-disc ps-5">{incompleteTexts.map((text) => <li key={text}>{text}</li>)}</ul>
              </div>
            )}

            <div className="overflow-x-auto rounded-xl border border-slate-200">
              <table className="w-full text-right text-xs sm:text-sm border-collapse min-w-[880px]">
                <thead>
                  <tr className="bg-slate-50 text-slate-600 border-b border-slate-200">
                    <th className="p-2 font-bold w-10 text-center">#</th>
                    <th className="p-2 font-bold min-w-[120px]">{t('table.colBarcode')}</th>
                    <th className="p-2 font-bold min-w-[130px]">{t('table.colMaterialName')}</th>
                    <th className="p-2 font-bold min-w-[90px]">DESIGN NO</th>
                    <th className="p-2 font-bold min-w-[100px]">{t('table.colColorCode')}</th>
                    <th className="p-2 font-bold min-w-[110px]">{t('table.colColorName')}</th>
                    <th className="p-2 font-bold min-w-[90px]">{t('table.colMetersPerRoll')}</th>
                    <th className="p-2 font-bold min-w-[70px]">{t('table.colRollCount')}</th>
                    <th className="p-2 font-bold min-w-[80px]">{t('table.colTotalMeters')}</th>
                    <th className="p-2 font-bold w-14 text-center">{t('table.colImage')}</th>
                    <th className="p-2 w-10" />
                  </tr>
                </thead>
                <tbody>
                  {items.map((item, index) => {
                    const lengthError = getItemError(item, 'metersPerRoll');
                    const rollCountError = getItemError(item, 'rollCount');

                    return (
                      <tr key={item.id} className="border-b border-slate-100">
                        <td className="p-1.5 text-center font-bold text-slate-400">{index + 1}</td>
                        <td className="p-1.5">
                          <div className="relative">
                            <QrCode className="w-3.5 h-3.5 absolute right-2 top-2 text-slate-400 pointer-events-none" />
                            <input
                              ref={(el) => {
                                barcodeInputRefs.current[item.id] = el;
                              }}
                              type="text"
                              placeholder={t('table.barcodePlaceholder')}
                              value={item.scanBarcode}
                              onChange={(e) => patchLine(item.id, { scanBarcode: e.target.value })}
                              onBlur={() => void handleBarcodeCommit(item.id)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  void handleBarcodeCommit(item.id);
                                }
                              }}
                              className="w-full bg-white border border-slate-200 rounded pr-7 pl-1.5 py-1.5 text-xs font-mono"
                              dir="ltr"
                            />
                          </div>
                        </td>
                        <td className="p-1.5">
                          <input
                            type="text"
                            placeholder={t('table.materialNamePlaceholder')}
                            value={item.materialName}
                            onChange={(e) => patchLine(item.id, { materialName: e.target.value })}
                            onKeyDown={(e) => handleKeyDownTable(e, item.id)}
                            className={inputClass()}
                          />
                        </td>
                        <td className="p-1.5">
                          <input
                            type="text"
                            placeholder="7025"
                            value={item.fabricCode}
                            onChange={(e) =>
                              patchLine(item.id, { fabricCode: e.target.value, rollNo: e.target.value })
                            }
                            onKeyDown={(e) => handleKeyDownTable(e, item.id)}
                            className={`${inputClass()} font-mono text-xs`}
                            dir="ltr"
                            title={t('table.designNoTitle')}
                          />
                        </td>
                        <td className="p-1.5">
                          <input
                            ref={(el) => {
                              colorCodeInputRefs.current[item.id] = el;
                            }}
                            type="text"
                            placeholder={t('table.colorCodePlaceholder')}
                            value={item.isUndistributed ? '' : item.colorCode}
                            disabled={item.isUndistributed}
                            onChange={(e) => patchLine(item.id, { colorCode: e.target.value })}
                            onKeyDown={(e) => handleKeyDownTable(e, item.id)}
                            className={inputClass()}
                          />
                        </td>
                        <td className="p-1.5">
                          <input
                            type="text"
                            placeholder={item.isUndistributed ? 'كمية غير موزعة على الألوان' : t('table.colorNamePlaceholder')}
                            value={item.isUndistributed ? '' : item.colorName}
                            disabled={item.isUndistributed}
                            data-testid={item.isUndistributed ? 'undistributed-line' : undefined}
                            onChange={(e) => patchLine(item.id, { colorName: e.target.value })}
                            onKeyDown={(e) => handleKeyDownTable(e, item.id)}
                            className={inputClass()}
                          />
                        </td>
                        <td className="p-1.5">
                          <input
                            type="number"
                            min="0.01"
                            step="0.01"
                            value={item.metersPerRoll}
                            onChange={(e) => patchLine(item.id, { metersPerRoll: e.target.value })}
                            onKeyDown={(e) => handleKeyDownTable(e, item.id)}
                            title={lengthError}
                            placeholder="0"
                            className={`${inputClass(Boolean(lengthError))} min-w-[4.5rem]`}
                            dir="ltr"
                          />
                          <label className="mt-0.5 flex items-center gap-1 text-[10px] font-bold text-slate-500">
                            <input type="checkbox" checked={Boolean(item.byKg)} onChange={(e) => patchLine(item.id, { byKg: e.target.checked })} />
                            {t('unit.byKg')}
                          </label>
                        </td>
                        <td className="p-1.5">
                          <input
                            type="number"
                            min="1"
                            step="1"
                            value={item.rollCount}
                            onChange={(e) => patchLine(item.id, { rollCount: e.target.value })}
                            onKeyDown={(e) => handleKeyDownTable(e, item.id)}
                            title={rollCountError}
                            placeholder="1"
                            className={`${inputClass(Boolean(rollCountError))} min-w-[3.5rem]`}
                            dir="ltr"
                          />
                        </td>
                        <td className="p-1.5 font-bold text-slate-700 bg-slate-50/80 text-center font-mono text-[11px]">
                          {numberValue(item.length).toFixed(2)} {t(item.byKg ? 'unit.kg' : 'unit.meter')}
                        </td>
                        <td className="p-1.5 align-middle">
                          <input
                            type="file"
                            accept="image/jpeg,image/png,image/webp,image/*"
                            capture="environment"
                            className="hidden"
                            ref={(el) => {
                              fileInputRefs.current[item.id] = el;
                            }}
                            onChange={(e) => void handleImagePick(item.id, e.target.files?.[0] ?? null)}
                          />
                          <button
                            type="button"
                            disabled={compressingLineId === item.id}
                            onClick={() => fileInputRefs.current[item.id]?.click()}
                            className="w-10 h-10 mx-auto rounded-lg border border-dashed border-slate-300 flex items-center justify-center overflow-hidden bg-slate-50 hover:border-indigo-400 transition disabled:opacity-60"
                            title={t('table.attachImageTitle')}
                          >
                            {compressingLineId === item.id ? (
                              <Loader2 className="w-4 h-4 text-indigo-500 animate-spin" />
                            ) : item.imageUrl ? (
                              <img src={item.imageUrl} alt="" className="w-full h-full object-cover" />
                            ) : (
                              <ImagePlus className="w-4 h-4 text-slate-400" />
                            )}
                          </button>
                        </td>
                        <td className="p-1.5 text-center">
                          <button
                            type="button"
                            onClick={() => handleRemoveItem(item.id)}
                            disabled={items.length === 1}
                            className="text-slate-400 hover:text-rose-500 disabled:opacity-30 p-1"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot className="bg-slate-50 font-bold border-t border-slate-200 text-slate-700 text-xs">
                  <tr>
                    <td colSpan={8} className="p-2 text-left">
                      {t('table.totalLabel')}
                    </td>
                    <td className="p-2 font-mono" data-testid="order-total-quantity">{quantityText(summary.totals.totalMeters, summary.totals.soldKg)}</td>
                    <td className="p-2" colSpan={2} />
                  </tr>
                </tfoot>
              </table>
            </div>
          </div>

          <section className="rounded-xl border border-slate-200 bg-slate-50">
            <button
              type="button"
              onClick={() => setSummaryOpen(!summaryOpen)}
              className="w-full flex items-center justify-between px-4 py-3 text-right"
            >
              <div>
                <h3 className="text-base font-bold text-slate-900">{t('summary.title')}</h3>
                <p className="text-xs text-slate-500">{t('summary.subtitle')}</p>
              </div>
              {summaryOpen ? <ChevronUp className="w-5 h-5" /> : <ChevronDown className="w-5 h-5" />}
            </button>
            {summaryOpen && (
              <div className="px-4 pb-4 space-y-3">
                <div className="overflow-x-auto bg-white border border-slate-200 rounded-lg">
                  <table className="w-full text-xs sm:text-sm text-right">
                    <thead className="bg-slate-100 text-slate-600">
                      <tr>
                        <th className="p-2">{t('summary.colMaterial')}</th>
                        <th className="p-2">{t('summary.colDesign')}</th>
                        <th className="p-2">{t('summary.colColors')}</th>
                        <th className="p-2">{t('summary.colRolls')}</th>
                        <th className="p-2">{t('summary.colMeters')}</th>
                        {canPrice && <th className="p-2">{t('summary.colPricePerMeter')}</th>}
                        {canPrice && <th className="p-2">{t('summary.colTotal')}</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {summary.groups.length === 0 ? (
                        <tr>
                          <td colSpan={canPrice ? 7 : 5} className="p-4 text-center text-slate-400 text-sm">
                            {items.some(isSummaryLine)
                              ? (canPrice ? t('summary.emptyEnterPrice') : t('summary.emptyScanBarcode'))
                              : t('summary.emptyScanBarcode')}
                          </td>
                        </tr>
                      ) : (
                        summary.groups.map((group) => (
                        <tr
                          key={groupKey(group.materialName, group.designCode, group.unit)}
                          className="border-t border-slate-100"
                        >
                          <td className="p-2 font-bold">{group.materialName}</td>
                          <td className="p-2 font-mono text-[11px]">{group.designCode}</td>
                          <td className="p-2">{group.colorCount}</td>
                          <td className="p-2">{group.rollCount}</td>
                          <td className="p-2 font-mono">{quantityText(group.totalMeters, group.soldKg)}</td>
                          {canPrice && <td className="p-2">
                            <input
                              type="text"
                              inputMode="decimal"
                              placeholder="0.00"
                              value={getGroupPriceValue(group.materialName, group.designCode, group.unit)}
                              onChange={(event) =>
                                updateGroupPrice(group.materialName, group.designCode, group.unit, event.target.value)
                              }
                              className="w-24 bg-white border border-slate-200 rounded px-1.5 py-1 font-mono text-left"
                              dir="ltr"
                              aria-label={t('summary.pricePerMeterAriaLabel', { materialName: group.materialName })}
                            />
                          </td>}
                          {canPrice && <td className="p-2 font-mono font-bold text-indigo-700">{money(group.totalAmount, currency)}</td>}
                        </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <SummaryStat label={t('summary.statRolls')} value={String(summary.totals.rollCount)} />
                  <SummaryStat
                    label={
                      summary.totals.soldKg > 0
                        ? summary.totals.totalMeters > 0
                          ? t('summary.colMeters')
                          : t('unit.kg')
                        : t('summary.statMeters')
                    }
                    value={quantityText(summary.totals.totalMeters, summary.totals.soldKg)}
                  />
                  {canPrice && <SummaryStat label={t('summary.statTotal', { currency })} value={money(summary.totals.totalAmount, currency)} />}
                  <SummaryStat label={t('summary.statGroups')} value={String(summary.totals.groupCount)} />
                </div>
              </div>
            )}
          </section>

          <div>
            <label className="text-xs font-bold text-slate-700">{t('form.notesLabel')}</label>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={2}
              className="mt-1 w-full bg-white border border-slate-200 rounded-lg px-3 py-2 text-sm"
              placeholder={t('form.notesPlaceholder')}
            />
          </div>
        </div>
      </div>
      {bulkOpen && <OrderBulkAddDialog onClose={() => setBulkOpen(false)} onAdd={addBulkLines} />}
    </div>
  );
}

function SummaryStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="bg-white border border-slate-200 rounded-lg p-2.5">
      <div className="text-[10px] font-bold text-slate-500">{label}</div>
      <div className="mt-0.5 font-black text-slate-900 font-mono text-sm">{value}</div>
    </div>
  );
}
