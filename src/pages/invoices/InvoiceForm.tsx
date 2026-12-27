import { DateInput } from '../../components/common/DateInput';
import { DecimalDraftInput } from '../../components/common/DecimalDraftInput';
import { useServerDraft, DraftSyncUI, DraftOffersMenuButton } from '../../lib/useServerDraft';
import { BarcodeScanButton } from '../../components/common/BarcodeScanner';
import { fetchMe, type AuthUser } from '../../lib/api/authApi';
import { getDraftPayment, setDraftPayment } from '../../lib/draftPayment';
import { setLauncherDock } from '../../lib/launcherDock';
import { canPriceUser, canEditDirectUser } from '../../lib/priceAccess';
import { EditRequestBar } from '../../components/EditRequestBar';
import React, { KeyboardEvent, useEffect, useMemo, useRef, useState } from 'react';
import { useBranchPricingCurrency, useCurrencyWithBranchDefault } from '../../hooks/useDefaultCurrency';
import { createPortal, flushSync } from 'react-dom';
import { useNavigate, useLocation, useParams } from 'react-router-dom';
import { useStore } from '../../store/useStore';
import { ArrowRight, Save, X, FileText, Plus, Trash2, QrCode, ChevronDown, ChevronUp } from 'lucide-react';
import { format } from 'date-fns';
import { calculateFabricInvoiceSummary, calculateFabricWeightKg, UNKNOWN_FABRIC_VALUE, type FabricInvoiceSummaryGroup } from '../../lib/fabricInvoiceSummary';
import { sendTelegramInvoiceFromSavedInvoice } from '../../lib/telegramInvoice';
import { listCustomers, findOrCreateCustomerFromSupplier, type ApiCustomer } from '../../lib/api/customersApi';
import { listSuppliers, type ApiSupplier } from '../../lib/api/suppliersApi';
import {
  listFabricRolls,
  getFabricRoll,
  completeMissingRollFields,
  type FabricRollDto,
  bulkLookupRolls,
} from '../../lib/api/fabricRollsApi';
import { BulkBarcodeModal } from '../../components/inventory/BulkBarcodeModal';
import { ROLL_STATUS_REASON, type BulkRules } from '../../lib/bulkBarcode';
import { getRollLengthMeters, isFabricRollStockRow, isRollApplicableToSalesInvoice, isRollAvailableForSale, rollNeedsLengthCompletionFromInvoice } from '../../lib/inventory/rollAvailability';
import { listFabricItems, type ApiFabricItem } from '../../lib/api/fabricItemsApi';
import { normalizeItemUnit, resolveRollSaleUnit, unitLabelAr } from '../../lib/saleUnit';
import { listYarnLots, getYarnLot, type YarnLotDto } from '../../lib/api/yarnLotsApi';
import { getYarnLotWeightKg, isYarnLotAvailableForSale } from '../../lib/inventory/yarnLotAvailability';
import { ApiRequestError } from '../../lib/api/client';
import { listCashboxes } from '../../lib/api/cashboxesApi';
import {
  createSalesInvoice as postSalesInvoice,
  getSalesInvoice,
  getSalesInvoiceEditEligibility,
  updateSalesInvoice,
  setSalesInvoiceDeliveryLocation,
  updateSalesInvoiceConfirmed,
  confirmSalesInvoice,
} from '../../lib/api/salesInvoicesApi';
import type { SalesInvoiceCreatePayload } from '../../lib/api/salesInvoicesApi';
import { fetchCustomerOrderImportPreview } from '../../lib/api/customerOrdersApi';
import { displayCustomerOrderNumber } from '../../lib/orderDisplay';
import {
  createPurchaseInvoice as postPurchaseInvoice,
  getPurchaseInvoice,
  getPurchaseInvoiceEditEligibility,
  updatePurchaseInvoice,
  updatePurchaseInvoiceConfirmed,
  confirmPurchaseInvoice,
} from '../../lib/api/purchaseInvoicesApi';
import type { PurchaseInvoiceCreatePayload } from '../../lib/api/purchaseInvoicesApi';
import { getCustomerStatement } from '../../lib/api/partyStatementsApi';
import { focusNextFormControl } from '../../lib/forms/enterNavigation';
import { useToast } from '../../components/NonBlockingToast';
import { InvoiceSaveActionsModal } from '../../components/invoices/InvoiceSaveActionsModal';
import {
  EntrySection,
  entryCellClass,
  entryFieldClass,
  entryLabelClass,
  RollGroupSummary,
  RollLineSheet,
  RollEntryList,
  RollScanBox,
  EntryTotalsBar,
} from '../../components/rollEntry/RollEntryLayout';
import { useMediaQuery } from '../../lib/useMediaQuery';
import { useScanQueue, type ScanOutcome } from '../../lib/useScanQueue';
import i18n from '../../i18n/config';
import { SmartPartySearch } from '../../components/SmartPartySearch';
import { DeliveryLocationField } from '../../components/parties/DeliveryLocationField';
import { ShareLocationButton } from '../../components/parties/ShareLocationButton';
import { listExchangeRates, type ExchangeRateDto } from '../../lib/api/exchangeRatesApi';
import { listWarehouses, type ApiWarehouse } from '../../lib/api/warehousesApi';
import {
  resolveWarehouseIdFromStored,
  warehouseNameById,
} from '../../lib/warehouseSelect';
import { convertToUsd, getCurrencyName, normalizeExchangeRate, round2, SUPPORTED_CURRENCIES } from '../../lib/currency';
import {
  ParsedSupplierLabel,
  isLikelyBarcodePayload,
  parseSupplierLabelQr,
} from '../../lib/supplierLabelParser';
import { buildInvoiceFormLineDraftsFromDbLines, INVOICE_NUMBER_PENDING_LABEL, INVOICE_NUMBER_MISSING_LABEL, normalizeStoredInvoiceNo } from '../../lib/invoiceDbMappers';
import {
  buildInvoiceSaveDuplicateKey,
  buildInvoiceScanDuplicateKey,
  incomingStockConflictsWithLine,
  INVOICE_LINE_UUID_RE,
} from '../../lib/invoiceLineDuplicateIdentity';
import type { Invoice } from '../../types';
import { resolveDisplayMaterialCode } from '../../lib/importDisplay';
import { useTranslation } from 'react-i18next';

function stockDisplayMaterialCode(stock: Record<string, unknown>): string {
  return resolveDisplayMaterialCode({
    internalCode: String(stock.internal_code || stock.fabricCode || stock.designNumber || ''),
    supplierCode: String(stock.supplier_code_item || ''),
  });
}

/** Optional keys some APIs return for scanner / label matching (not all on FabricRollDto). */
type FabricRollScanIdentity = FabricRollDto & {
  supplierBarcode?: string | null;
  supplier_barcode?: string | null;
  rollNumber?: string | null;
  roll_number?: string | null;
  internalRollId?: string | null;
  qrCode?: string | null;
  qr_code?: string | null;
};

type StockLookupOptions = {
  /** حقل الباركود في الفاتورة: طابق عمود barcode فقط — لا roll_no (يتجنب تكراراً خاطئاً). */
  barcodeColumnOnly?: boolean;
};

function rollMatchesBarcodeColumn(
  stock: FabricRollDto | Record<string, unknown>,
  scanned: string,
): boolean {
  const lc = String(scanned ?? '').trim().toLowerCase();
  if (!lc) return true;
  return collectRollBarcodeColumnCandidates(stock).includes(lc);
}

function collectRollBarcodeColumnCandidates(r: FabricRollDto | Record<string, unknown>): string[] {
  const x = r as FabricRollScanIdentity & Record<string, unknown>;
  return [x.barcode, x.supplierBarcode, x.supplier_barcode]
    .filter((v): v is string => v != null && String(v).trim() !== '')
    .map((v) => String(v).trim().toLowerCase());
}

function collectRollIdentityCandidates(r: FabricRollDto): string[] {
  const x: FabricRollScanIdentity = r;
  return [
    x.barcode,
    x.supplierBarcode,
    x.supplier_barcode,
    x.supplier_roll_ref,
    x.roll_no,
    x.rollNumber,
    x.roll_number,
    x.internalRollId,
    x.id,
    x.qrCode,
    x.qr_code,
  ]
    .filter((v): v is string => v != null && String(v).trim() !== '')
    .map((v) => String(v).trim().toLowerCase());
}

interface InvoiceFormItem {
  id: number;
  /** نوع البيع/الشراء لهذا السطر: توب/متر (الافتراضي، القماش) أو كج (الخيط بالوزن). */
  unit: 'meter' | 'kg';
  materialName: string;
  dsamNumber: string;
  rollNo: string;
  colorCode: string;
  colorName: string;
  length: string;
  widthCm: string;
  gsm: string;
  weight: string;
  price: string;
  note: string;
  supplierBarcode: string;
  printBarcode: string;
  qualityGrade: string;
  internalRollId: string;
  baseRollLength?: number;
  baseRollActualWeight?: number;
  rawQrPayload: string;
  rawBarcodePayload: string;
  customerOrderLineId?: string;
  orderReferencePrice?: number;
}

interface StagedRollItemPayload {
  name: string;
  fabricCode: string;
  designNumber: string;
  colorName: string;
  colorCode: string;
  lotNumber: string;
  lengthType: 'meter' | 'yard';
  length: number;
  rollWidth: number;
  weight: number;
  warehouseId: string;
  barcode: string;
  supplierBarcode: string;
  qualityGrade: string;
  internalRollId: string;
  costPrice: number;
  sellingPrice: number;
  minStockLevel: number;
  status: 'available' | 'low_stock' | 'out_of_stock';
  type: string;
  yards: number;
  meters: number;
  rollNumber: string;
}

const emptyItem = (): InvoiceFormItem => ({
  id: Date.now() + Math.floor(Math.random() * 1000),
  unit: 'meter',
  materialName: '',
  dsamNumber: '',
  rollNo: '',
  colorCode: '',
  colorName: '',
  length: '',
  widthCm: '',
  gsm: '',
  weight: '',
  price: '',
  note: '',
  supplierBarcode: '',
  printBarcode: '',
  qualityGrade: '',
  internalRollId: '',
  rawQrPayload: '',
  rawBarcodePayload: '',
});

const EDIT_INVOICE_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** قيمة `invoiceNo` في جسم POST عند الإنشاء — الخادم لا يستخدمها لتخزين الرقم (يُولَّد تسلسلياً). */
const CREATE_INVOICE_API_NO_STUB = '-';

const numberValue = (value: string) => Number(value) || 0;
const ROLL_PHYSICAL_EPS = 1e-6;

/** يُحسَب الخصم أولاً (نسبة من الإجمالي الفرعي أو قيمة ثابتة)، ثم الضريبة على
 * الصافي بعد الخصم — بهذا الترتيب بالضبط كما طلب المدير، فتبقى الضريبة مشمولة
 * ضمن الإجمالي النهائي بلا إضافتها فوقه مرة ثانية (المعادلة أدناه بمكان
 * الاستخدام تطرح الخصم ثم تضيف الضريبة كما كانت أصلاً، فقط القيمتان لم تعودا
 * صفراً/مُدخَلة مباشرة بل محسوبتان من النسبة أو القيمة الثابتة). */
function computeDiscountTotal(subtotal: number, mode: 'PERCENT' | 'FIXED', value: number): number {
  if (!(value > 0)) return 0;
  const raw = mode === 'PERCENT' ? subtotal * (value / 100) : value;
  return Math.round(Math.max(0, Math.min(raw, subtotal)) * 100) / 100;
}

function computeTaxTotal(subtotal: number, discountTotal: number, mode: 'PERCENT' | 'FIXED', value: number): number {
  if (!(value > 0)) return 0;
  const netAfterDiscount = Math.max(0, subtotal - discountTotal);
  const raw = mode === 'PERCENT' ? netAfterDiscount * (value / 100) : value;
  return Math.round(Math.max(0, raw) * 100) / 100;
}

function printableShortBarcode(value: unknown): string {
  const raw = String(value ?? '').trim();
  const exact = raw.match(/^\d{6,7}$/);
  if (exact) return exact[0];
  return raw.match(/(?<!\d)\d{6,7}(?!\d)/)?.[0] || '';
}

function meaningfulBarcode(value: unknown, context: Array<unknown>): string {
  const candidate = String(value ?? '').trim();
  if (!candidate || candidate === '-' || candidate === '—') return '';
  const invalid = new Set(
    context
      .map((part) => String(part ?? '').trim().toLowerCase())
      .filter(Boolean),
  );
  if (invalid.has(candidate.toLowerCase())) return '';
  return candidate;
}

function stockBarcodeValue(stock: any, fallbackContext: Array<unknown> = []): string {
  const context = [
    stock?.item_name,
    stock?.itemName,
    stock?.name,
    stock?.materialName,
    stock?.fabricName,
    stock?.internal_code,
    stock?.internalCode,
    stock?.fabricCode,
    stock?.designNumber,
    stock?.color_name_ar,
    stock?.colorNameAr,
    stock?.colorName,
    stock?.color_code,
    stock?.colorCode,
    ...fallbackContext,
  ];
   return (
     meaningfulBarcode(stock?.barcode, context) ||
     meaningfulBarcode(stock?.label_barcode, context) ||
     meaningfulBarcode(stock?.supplierBarcode, context) ||
     meaningfulBarcode(stock?.roll_no, context) ||
     meaningfulBarcode(stock?.rollNumber, context) ||
     meaningfulBarcode(stock?.supplier_roll_ref, context) ||
     meaningfulBarcode(stock?.internalRollId, context) ||
     meaningfulBarcode(stock?.raw_barcode_payload, context) ||
     ''
   );
}

function resolveInvoiceScanBarcode(
  stock: FabricRollDto | StagedRollItemPayload | Record<string, unknown>,
  scannedBarcode = '',
  lineContext: Array<unknown> = [],
): string {
  const scanned = String(scannedBarcode ?? '').trim();
  if (scanned) return scanned;
  return stockBarcodeValue(stock, lineContext) || String((stock as Record<string, unknown>).barcode ?? '');
}

function stockPrintBarcodeValue(stock: any, fallbackContext: Array<unknown> = []): string {
  const candidates = [
    stock?.barcode,
    stock?.supplierBarcode,
    stock?.printBarcode,
    stock?.supplier_barcode,
    stock?.roll_barcode,
    stock?.labelBarcode,
    stock?.label_barcode,
    stock?.rawBarcodePayload,
    stock?.raw_barcode_payload,
    stock?.qrCode,
    stock?.qr_code,
    ...fallbackContext,
  ];
  for (const candidate of candidates) {
    const barcode = printableShortBarcode(candidate);
    if (barcode) return barcode;
  }
  return '';
}

/** تعبئة سطر فاتورة من توب المخزون — مشتركة بين الإدخال الفردي (applyStockToLine) والجماعي (باركودات بالجملة). */
function mergeStockIntoLine(line: InvoiceFormItem, stock: any, mixedFabric = false): InvoiceFormItem {
  const lengthM = stock.length_m ?? stock.meters ?? stock.length ?? '';
  const updated = {
    ...line,
    materialName: stock.item_name || stock.name || line.materialName,
    dsamNumber: stockDisplayMaterialCode(stock as Record<string, unknown>) || line.dsamNumber,
    rollNo: stock.roll_no || stock.rollNumber || stock.internalRollId || line.rollNo,
    colorCode: stock.color_code || stock.colorCode || line.colorCode,
    colorName: stock.color_name_ar || stock.colorName || line.colorName,
    length: lengthM !== '' ? String(Number(lengthM).toFixed ? Number(lengthM).toFixed(2) : lengthM) : line.length,
    widthCm: stock.width_cm ? String(Number(stock.width_cm)) : stock.rollWidth ? String(stock.rollWidth) : line.widthCm,
    gsm: stock.gsm ? String(Number(stock.gsm)) : line.gsm,
    weight: stock.actual_weight_kg || stock.calculated_weight_kg || stock.weight || line.weight,
    baseRollLength: Number(lengthM) > 0 && Number(stock.actual_weight_kg) > 0 ? Number(lengthM) : line.baseRollLength,
    baseRollActualWeight: Number(lengthM) > 0 && Number(stock.actual_weight_kg) > 0 ? Number(stock.actual_weight_kg) : line.baseRollActualWeight,
    price: stock.sellingPrice ? String(stock.sellingPrice) : line.price,
    supplierBarcode:
      line.supplierBarcode.trim() ||
      stockBarcodeValue(stock, [line.materialName, line.dsamNumber, line.colorName, line.colorCode]),
    printBarcode: stockPrintBarcodeValue(stock, [line.supplierBarcode, line.rawBarcodePayload]) || line.printBarcode,
    internalRollId: stock.id || stock.internalRollId || line.internalRollId,
  };
  // بيع أقمشة (متر/كيلو معاً): وحدة السطر من تعريف الخامة؛ توب الكيلو كميته وزنه الصافي. لا تبديل تلقائي للوحدة عند نقص الطول/الوزن.
  if (mixedFabric && stock && 'item_unit' in stock) {
    const isRoll = Boolean(stock.barcode) || stock.entry_basis != null || stock.length_m != null;
    const r = resolveRollSaleUnit({ itemUnit: stock.item_unit, entryBasis: stock.entry_basis, lengthM: stock.length_m, actualWeightKg: stock.actual_weight_kg, calculatedWeightKg: stock.calculated_weight_kg });
    if (r.unit) updated.unit = r.unit;
    if (isRoll && r.unit) {
      updated.length = r.quantity != null ? r.quantity.toFixed(2) : '';
      if (r.unit === 'kg') updated.weight = '';
    }
  }
  return sanitizeInvoiceFormItemBarcode(updated);
}

function sanitizeInvoiceFormItemBarcode(item: InvoiceFormItem): InvoiceFormItem {
  const supplierBarcode = meaningfulBarcode(item.supplierBarcode, [
    item.materialName,
    item.dsamNumber,
    item.colorName,
    item.colorCode,
  ]);
  const printBarcode = item.printBarcode || printableShortBarcode(item.supplierBarcode) || printableShortBarcode(item.rawBarcodePayload);
  if (supplierBarcode === item.supplierBarcode && printBarcode === item.printBarcode) return item;
  return { ...item, supplierBarcode, printBarcode };
}

function invoiceRollLengthMissingInInventory(lengthM: string | null | undefined): boolean {
  const n = lengthM != null && lengthM !== '' ? Number(lengthM) : 0;
  return !Number.isFinite(n) || n <= ROLL_PHYSICAL_EPS;
}

function invoiceRollActualWeightMissingInInventory(actual: string | null | undefined): boolean {
  if (actual == null || String(actual).trim() === '') return true;
  const n = Number(actual);
  return !Number.isFinite(n) || n <= ROLL_PHYSICAL_EPS;
}
const money = (value: number, currency: string) => `${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency || 'USD'}`;
const isEmptyInvoiceItem = (item: InvoiceFormItem) =>
  !item.materialName.trim() &&
  !item.dsamNumber.trim() &&
  !item.rollNo.trim() &&
  !item.supplierBarcode.trim() &&
  !item.colorCode.trim() &&
  !item.colorName.trim() &&
  !item.length.trim() &&
  !item.weight.trim() &&
  !item.price.trim();

const isCompleteSupplierQrPayload = (value: string) => {
  if (!value.includes('|')) return false;
  return value.split('|').length >= 6;
};

function isLikelyIdentityBarcodePayload(value: string): boolean {
  const raw = String(value || '').trim();
  if (!raw) return false;
  if (raw.includes('|')) return true;
  if (raw.startsWith('{') && raw.endsWith('}')) return true;
  if (/\s/.test(raw)) return false;
  if (!/[0-9._:/#-]/.test(raw)) return false;
  return /^[A-Za-z0-9._:/#-]{4,}$/.test(raw);
}

function parseRollIdentityQrPayload(value: string): {
  rollId: string;
  barcode: string;
  lot?: string;
  articleCode?: string;
  fabricName?: string;
  fabricColor?: string;
  colorCode?: string;
  lengthM?: number;
  weightKg?: number;
  widthCm?: number | null;
  gsm?: number | null;
} | null {
  const raw = String(value || '')
    .replace(/[｜¦]/g, '|')
    .replace(/\r?\n/g, '|')
    .replace(/\t/g, '|')
    .trim();
  if (!raw) return null;
  const cleanScannedColor = (value: string | undefined, fallback: string | undefined) => {
    const rawColor = String(value || '').trim();
    if (!rawColor) return fallback;
    if (/[«»�ØÙÃÂ]/.test(rawColor)) return fallback || rawColor.replace(/[«»�]/g, '').trim();
    return rawColor;
  };

  if (raw.startsWith('{') && raw.endsWith('}')) {
    try {
      const payload = JSON.parse(raw) as Record<string, unknown>;
      if (String(payload.type || '').toUpperCase() !== 'CLOTEX_ROLL') return null;
      const rollId = String(payload.rollId || '').trim();
      const barcode = String(payload.barcode || '').trim();
      const toNumberOrUndefined = (v: unknown) => {
        const n = Number(v);
        return Number.isFinite(n) ? n : undefined;
      };
      const toNumberOrNull = (v: unknown) => {
        const n = Number(v);
        return Number.isFinite(n) ? n : null;
      };
      const articleCode = String(payload.articleCode || '').trim() || undefined;
      const fabricName = String(payload.fabricName || payload.itemName || '').trim() || undefined;
      const colorCode = String(payload.colorCode || '').trim() || undefined;
      const fabricColor = cleanScannedColor(
        String(payload.fabricColor || payload.colorName || '').trim() || undefined,
        colorCode,
      );
      const lot = String(payload.lot || payload.rollNo || '').trim() || undefined;
      const lengthM = toNumberOrUndefined(payload.lengthM);
      const weightKg = toNumberOrUndefined(payload.weightKg);
      const widthCm = toNumberOrNull(payload.widthCm);
      const gsm = toNumberOrNull(payload.gsm);

      // Accept compact v2 payload that only carries fabric identity fields.
      if (!rollId && !barcode && !articleCode && !fabricName && !fabricColor && !colorCode && lengthM == null && weightKg == null) {
        return null;
      }

      return {
        rollId,
        barcode,
        lot,
        articleCode,
        fabricName,
        fabricColor,
        colorCode,
        lengthM,
        weightKg,
        widthCm,
        gsm,
      };
    } catch {
      return null;
    }
  }

  if (!raw.includes('|')) return null;
  const parts = raw.split('|').map((p) => String(p || '').trim());
  const toNumberOrUndefined = (v: string) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  };

  // Current compact CLOTEX invoice QR format:
  // barcode|materialName|materialCode|colorName|colorCode|length|weight
  if (parts.length >= 4 && String(parts[0] || '').toUpperCase() !== 'ROLL') {
    const looksLikeInvoiceFormat = parts.length >= 7
      && toNumberOrUndefined(parts[5]) !== undefined
      && toNumberOrUndefined(parts[6]) !== undefined;
    const zeroIfMissing = (value: string | undefined) => String(value || '').trim() || '0';
    const barcode = looksLikeInvoiceFormat ? zeroIfMissing(parts[0]) : '0';
    const fabricName = zeroIfMissing(parts[looksLikeInvoiceFormat ? 1 : 0]);
    const articleCode = zeroIfMissing(parts[looksLikeInvoiceFormat ? 2 : 1]);
    const colorCode = zeroIfMissing(parts[looksLikeInvoiceFormat ? 4 : 3]);
    const fabricColor = cleanScannedColor(
      zeroIfMissing(parts[looksLikeInvoiceFormat ? 3 : 2]),
      colorCode,
    );
    const lengthRaw = parts[looksLikeInvoiceFormat ? 5 : 4] ?? '';
    const weightRaw = parts[looksLikeInvoiceFormat ? 6 : 5] ?? '';
    const lengthM = lengthRaw ? toNumberOrUndefined(lengthRaw) : 0;
    const weightKg = weightRaw ? toNumberOrUndefined(weightRaw) : 0;
    if (!barcode && !fabricName && !articleCode && !fabricColor && !colorCode) return null;
    return {
      rollId: '',
      barcode,
      lot: undefined,
      fabricName,
      articleCode,
      fabricColor,
      colorCode,
      lengthM: lengthM ?? 0,
      weightKg: weightKg ?? 0,
    };
  }

  // Legacy format:
  // ROLL|rollId|barcode|fabricName|articleCode|fabricColor|colorCode|length|weight
  if (String(parts[0] || '').toUpperCase() !== 'ROLL') return null;
  const rollId = String(parts[1] || '').trim();
  const barcode = String(parts[2] || '').trim();
  const fabricName = String(parts[3] || '').trim() || undefined;
  const articleCode = String(parts[4] || '').trim() || undefined;
  const colorCode = String(parts[6] || '').trim() || undefined;
  const fabricColor = cleanScannedColor(String(parts[5] || '').trim() || undefined, colorCode);
  const lot = undefined;
  const lengthM = parts[7] ? toNumberOrUndefined(parts[7]) : undefined;
  const weightKg = parts[8] ? toNumberOrUndefined(parts[8]) : undefined;

  if (!rollId && !barcode && !fabricName && !articleCode) return null;
  
  return { rollId, barcode, lot, fabricName, articleCode, fabricColor, colorCode, lengthM, weightKg };
}

/** حقول السطر المأخوذة من QR التوب نفسه (تُستكمل من سجل المخزون بعدها). */
function rollQrLineFields(rollQr: NonNullable<ReturnType<typeof parseRollIdentityQrPayload>>, raw: string): Partial<InvoiceFormItem> {
  const fixed2 = (value: number | undefined) => (Number.isFinite(Number(value)) ? Number(value).toFixed(2) : '');
  const plain = (value: number | null | undefined) => (Number.isFinite(Number(value)) ? String(Number(value)) : '');
  return {
    supplierBarcode: rollQr.barcode || '',
    internalRollId: rollQr.rollId || '',
    rollNo: rollQr.lot || '',
    materialName: rollQr.fabricName || rollQr.articleCode || '',
    dsamNumber: rollQr.articleCode || '',
    colorName: rollQr.fabricColor || '',
    colorCode: rollQr.colorCode || '',
    length: fixed2(rollQr.lengthM),
    weight: fixed2(rollQr.weightKg),
    widthCm: plain(rollQr.widthCm),
    gsm: plain(rollQr.gsm),
    rawQrPayload: raw,
  };
}

/** حقول السطر من ملصق المورد (QR كامل). */
function supplierLabelLineFields(parsed: ParsedSupplierLabel, internalRollId: string): Partial<InvoiceFormItem> {
  return {
    materialName: parsed.itemName || parsed.articleCode,
    dsamNumber: parsed.designNumber,
    rollNo: parsed.lotNumber,
    colorCode: parsed.colorCode,
    colorName: parsed.colorName,
    length: parsed.meters.toFixed(2),
    widthCm: '150',
    gsm: '150',
    weight: parsed.netWeight.toFixed(2),
    note: `Supplier QR prototype scan${parsed.qualityGrade ? ` | Q:${parsed.qualityGrade}` : ''}`,
    supplierBarcode: parsed.supplierBarcode || '',
    qualityGrade: parsed.qualityGrade || '1',
    internalRollId,
    rawQrPayload: parsed.rawQrPayload || '',
    rawBarcodePayload: parsed.rawBarcodePayload || '',
  };
}

/** حقول سطر الفاتورة: ترتيب صريح للتنقل بـ Enter (يتجاهل الأعمدة المخفية). */
function collectInvoiceLineNavInputs(row: HTMLElement): HTMLInputElement[] {
  return Array.from(row.querySelectorAll<HTMLInputElement>('input[data-invoice-field-index]'))
    .filter((el) => {
      if (el.disabled) return false;
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const td = el.closest('td');
      if (td) {
        const tdStyle = window.getComputedStyle(td);
        if (tdStyle.display === 'none' || tdStyle.visibility === 'hidden') return false;
      }
      return true;
    })
    .sort((a, b) => Number(a.dataset.invoiceFieldIndex || '0') - Number(b.dataset.invoiceFieldIndex || '0'));
}

function focusAndSelect(el: HTMLElement | null) {
  if (!el) return;
  el.focus();
  if (el instanceof HTMLInputElement && (el.type === 'text' || el.type === 'search' || el.type === 'number')) {
    try {
      el.select();
    } catch {
      /* ignore */
    }
  }
}

function playWarningBeep() {
  try {
    if (typeof window === 'undefined') return;
    const AC = (window as any).AudioContext || (window as any).webkitAudioContext;
    if (!AC) return;
    const ctx = new AC();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'square';
    osc.frequency.value = 880;
    gain.gain.value = 0.04;
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    window.setTimeout(() => {
      try {
        osc.stop();
        osc.disconnect();
        gain.disconnect();
      } catch {
        void 0;
      }
      try {
        void ctx.close();
      } catch {
        void 0;
      }
    }, 120);
  } catch {
    void 0;
  }
}

export const InvoiceForm = () => {
  const { t } = useTranslation('invoices');
  const navigate = useNavigate();
  const location = useLocation();
  const { id: routeInvoiceId } = useParams<{ id: string }>();
  const { showToast } = useToast();
  const isSales = location.pathname.includes('sales');
  const editInvoiceId =
    routeInvoiceId && EDIT_INVOICE_ID_RE.test(routeInvoiceId) && location.pathname.includes('/edit')
      ? routeInvoiceId
      : undefined;

  const { customers, suppliers, inventory } = useStore();

  const [openedOn] = useState(() => format(new Date(), 'yyyy-MM-dd'));
  const [date, setDate] = useState(openedOn);
  const [invoiceNumber, setInvoiceNumber] = useState(INVOICE_NUMBER_PENDING_LABEL);
  const [partyId, setPartyId] = useState('');
  /** نوع الفاتورة بأكملها: توب/متر (الافتراضي، القماش) أو كج (الخيط بالوزن) — على مستوى الفاتورة، بجانب اختيار العميل/المورد. */
  const [invoiceUnitMode, setInvoiceUnitMode] = useState<'meter' | 'kg'>('meter');
  /** عند 'kg': يميّز "قماش بالكيلو" (نفس واجهة/منطق بيع الأتواب بالمتر، لكن
   * الوزن أساس السعر) عن "خيوط بالكيلو" (دفعات الخيط الموجودة فعلاً). افتراضي
   * YARN للحفاظ التام على سلوك الفاتورة الحالي عند عدم التغيير. */
  const [kgCommodity, setKgCommodity] = useState<'FABRIC' | 'YARN'>('YARN');
  const isYarnMode = invoiceUnitMode === 'kg' && kgCommodity === 'YARN';
  /** بيع أقمشة: فاتورة واحدة تجمع أسطراً بالمتر وأسطراً بالكيلو؛ وحدة كل سطر من تعريف خامته (مبيعات فقط، الخيوط مستقلة). */
  const isMixedFabric = isSales && invoiceUnitMode === 'meter';
  /** شكل إدخال الأتواب المشترك: فاتورة بيع أو شراء بالتوب. الخيوط على الشكل القديم. */
  const isRollEntry = invoiceUnitMode === 'meter';
  /** الشراء يكتب أتواباً جديدة، فتُكتب حقولها داخل الجدول على الشاشة العريضة. */
  const inlineRollEntry = useMediaQuery('(min-width: 1280px)') && isRollEntry && !isSales;
  const [warehouse, setWarehouse] = useState('');
  const [apiWarehouses, setApiWarehouses] = useState<ApiWarehouse[]>([]);
  const [warehousesLoading, setWarehousesLoading] = useState(true);
  // سياسة عملة الفرع (N-0264 / N-0265): مصر = EGP مقفلة في الفواتير الجديدة؛ سوريا/تركيا = USD افتراضياً مع تنبيه المخالفة.
  const branchCurrency = useBranchPricingCurrency();
  const [currency, setCurrency] = useCurrencyWithBranchDefault();
  const isCurrencyLockedForBranch = !editInvoiceId && branchCurrency.loaded && branchCurrency.locked;
  const isCurrencyMismatch =
    branchCurrency.loaded &&
    !branchCurrency.locked &&
    String(currency || '').trim().toUpperCase() !== '' &&
    String(currency || '').trim().toUpperCase() !== branchCurrency.currency;
  useEffect(() => {
    if (isCurrencyLockedForBranch && currency !== 'EGP') {
      setCurrency('EGP');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCurrencyLockedForBranch, currency]);
  // سعر الصرف اختياري: مطفأ افتراضياً (يُستعمل السعر المسجّل للعملة)، ويُفعَّل يدوياً لفاتورة بعينها.
  const [manualRate, setManualRate] = useState(false);
  const [exchangeRates, setExchangeRates] = useState<ExchangeRateDto[]>([]);
  const [exchangeRateToUsd, setExchangeRateToUsd] = useState('1');
  const [items, setItems] = useState<InvoiceFormItem[]>([emptyItem()]);
  const [summaryOpen, setSummaryOpen] = useState(true);
  const [invoiceZoomLevel, setInvoiceZoomLevel] = useState(() => {
    const saved = Number(window.localStorage.getItem('clotex.salesInvoiceZoomLevel') || '1');
    return Number.isInteger(saved) && saved >= 1 && saved <= 5 ? saved : 1;
  });
  const [scanInput, setScanInput] = useState('');
  const [bulkOpen, setBulkOpen] = useState(false);
  const [paymentOpen, setPaymentOpen] = useState(false);
  const paymentCardRef = useRef<HTMLElement>(null);
  /** شاشة بيع الأقمشة: السطر المفتوح للتعديل، وحقل المسح الثابت، وآخر نسخة من الأسطر لطابور المسح. */
  const [editLineId, setEditLineId] = useState<number | null>(null);
  const editLineIdRef = useRef<number | null>(null);
  editLineIdRef.current = editLineId;
  const salesScanInputRef = useRef<HTMLInputElement | null>(null);
  const scanFieldUsedRef = useRef(false);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  // نوع البيع الحالي لحظة وصول رد المسح، لا لحظة إرساله
  const mixedFabricRef = useRef(isMixedFabric);
  mixedFabricRef.current = isMixedFabric;
  const rollEntryRef = useRef(isRollEntry);
  rollEntryRef.current = isRollEntry;
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [scanMessage, setScanMessage] = useState('');
  const [latestScannedLineId, setLatestScannedLineId] = useState<number | null>(null);
  const [stagedRoll, setStagedRoll] = useState<{ item: StagedRollItemPayload; action: 'found' | 'created' | 'staged' } | null>(null);
  const [apiCustomers, setApiCustomers] = useState<ApiCustomer[]>([]);
  const [apiSuppliers, setApiSuppliers] = useState<ApiSupplier[]>([]);
  const [apiRolls, setApiRolls] = useState<FabricRollDto[]>([]);
  const [apiYarnLots, setApiYarnLots] = useState<YarnLotDto[]>([]);
  const [rollsLoading, setRollsLoading] = useState(true);
  const scanParseTimersRef = useRef<Record<number, ReturnType<typeof setTimeout> | null>>({});
  const rollPatchInFlightRef = useRef<Set<string>>(new Set());
  const internalRollSequenceRef = useRef(0);
  /**
   * Cache successful barcode/identity lookups only.
   * A miss must never be cached: a roll can become sellable immediately after
   * another user voids an invoice, without this already-open form remounting.
   */
  const barcodeLookupCacheRef = useRef<Map<string, FabricRollDto>>(new Map());
  /** Tracks in-flight server lookups so a single scan never fires two parallel HTTP calls. */
  const barcodeLookupInFlightRef = useRef<Map<string, Promise<FabricRollDto | null>>>(new Map());

  const [saleType, setSaleType] = useState(isSales ? 'credit' : 'cash');
  const [deliveryLocId, setDeliveryLocId] = useState<string | null>(null);
  const [deliveryLocSnap, setDeliveryLocSnap] = useState<{ name: string | null; url: string | null } | null>(null);
  const [paymentAmount, setPaymentAmount] = useState('');
  const [cashboxId, setCashboxId] = useState('');
  /** صندوق معروف للفاتورة المفتوحة (سندها أو اختيار مسودتها) بانتظار تحميل قائمة الصناديق. */
  const [knownCashboxId, setKnownCashboxId] = useState('');
  const [cashboxOptions, setCashboxOptions] = useState<{ id: string; name: string; code: string }[]>([]);
  const [discount, setDiscount] = useState('');
  const [discountMode, setDiscountMode] = useState<'PERCENT' | 'FIXED'>('FIXED');
  const [taxValue, setTaxValue] = useState('');
  const [taxMode, setTaxMode] = useState<'PERCENT' | 'FIXED'>('PERCENT');
  const [headerNotes, setHeaderNotes] = useState('');
  const [supplierInvoiceNo, setSupplierInvoiceNo] = useState('');
  const [receiveViaWarehouse, setReceiveViaWarehouse] = useState(false);
  const [customerOrderId, setCustomerOrderId] = useState<string | null>(null);
  const [linkedOrderNumber, setLinkedOrderNumber] = useState('');
  const [importOrderInput, setImportOrderInput] = useState('');
  const [importOrderBusy, setImportOrderBusy] = useState(false);
  const [draftLoading, setDraftLoading] = useState(false);
  const [editBlocked, setEditBlocked] = useState(false);
  const editGatedRef = useRef(false);
  const [salesConfirmedEdit, setSalesConfirmedEdit] = useState(false);
  const [purchaseConfirmedEdit, setPurchaseConfirmedEdit] = useState(false);
  const [salesEditBlockReason, setSalesEditBlockReason] = useState<string | null>(null);
  const [purchaseEditBlockReason, setPurchaseEditBlockReason] = useState<string | null>(null);
  const [savedInvoiceActions, setSavedInvoiceActions] = useState<{ invoice: Invoice; partyName: string } | null>(null);
  const [partyStatementBalance, setPartyStatementBalance] = useState<number | null>(null);
  const [partyStatementBalanceLoading, setPartyStatementBalanceLoading] = useState(false);

  // ── حفظ تلقائي للمسودة (محلي + خادم) للفاتورة الجديدة فقط؛ لا يُنشئ مستنداً ولا يمسّ المخزون/المحاسبة ──
  const invoiceDraftSnapshot = {
    date, partyId, invoiceUnitMode, kgCommodity, warehouse, manualRate, exchangeRateToUsd, items, saleType, paymentAmount, cashboxId,
    discount, discountMode, taxValue, taxMode, headerNotes, supplierInvoiceNo, receiveViaWarehouse, customerOrderId, linkedOrderNumber,
  };
  const invoiceHasContent = !editInvoiceId && (Boolean(partyId) || items.some((it) => Boolean(it.materialName || it.length || it.supplierBarcode || it.internalRollId || it.price || it.weight)));
  const invoiceDraft = useServerDraft<Record<string, unknown>>({
    kind: isSales ? 'SALES_INVOICE' : 'PURCHASE_INVOICE', scope: isSales ? 'sales' : 'purchase', enabled: !editInvoiceId, hasContent: invoiceHasContent,
    snapshot: invoiceDraftSnapshot as Record<string, unknown>, countOf: (x) => ((x.items as unknown[]) ?? []).length,
    title: isSales ? 'فاتورة بيع' : 'فاتورة شراء',
    onRestore: (d) => {
      const x = d as typeof invoiceDraftSnapshot;
      setDate(x.date); setPartyId(x.partyId); setInvoiceUnitMode(x.invoiceUnitMode); setKgCommodity(x.kgCommodity); setWarehouse(x.warehouse);
      setManualRate(x.manualRate); setExchangeRateToUsd(x.exchangeRateToUsd); setItems(x.items?.length ? x.items : [emptyItem()]);
      setSaleType(x.saleType); setPaymentAmount(x.paymentAmount); setCashboxId(x.cashboxId); setDiscount(x.discount); setDiscountMode(x.discountMode);
      setTaxValue(x.taxValue); setTaxMode(x.taxMode); setHeaderNotes(x.headerNotes); setSupplierInvoiceNo(x.supplierInvoiceNo);
      setReceiveViaWarehouse(x.receiveViaWarehouse); setCustomerOrderId(x.customerOrderId); setLinkedOrderNumber(x.linkedOrderNumber);
    },
  });
  // نجاح حفظ المستند الفعلي (بأي مسار من مسارات الحفظ) = إغلاق المسودة
  useEffect(() => { if (savedInvoiceActions) invoiceDraft.finish(); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedInvoiceActions]);

  useEffect(() => {
    if (editInvoiceId) return;
    setInvoiceNumber(INVOICE_NUMBER_PENDING_LABEL);
    setPartyId('');
    setItems([emptyItem()]);
    setScanInput('');
    setScanMessage('');
    setLatestScannedLineId(null);
    setStagedRoll(null);
    setHeaderNotes('');
    setSupplierInvoiceNo('');
    setReceiveViaWarehouse(false);
    setCustomerOrderId(null);
    setLinkedOrderNumber('');
    setImportOrderInput('');
    setEditBlocked(false);
    scanParseTimersRef.current = {};
  }, [isSales, editInvoiceId]);

  useEffect(() => {
    if (!editInvoiceId) {
      setDraftLoading(false);
      setEditBlocked(false);
      return;
    }
    let cancelled = false;
    setDraftLoading(true);
    setEditBlocked(false);
    setSalesConfirmedEdit(false);
    setSalesEditBlockReason(null);
    setPurchaseConfirmedEdit(false);
    setPurchaseEditBlockReason(null);
    void (async () => {
      try {
        const res = isSales ? await getSalesInvoice(editInvoiceId) : await getPurchaseInvoice(editInvoiceId);
        if (cancelled) return;
        const doc = String(res.data.header.document_status ?? '').toUpperCase();
        if (doc !== 'DRAFT') {
          if (isSales && doc === 'CONFIRMED') {
            const elig = await getSalesInvoiceEditEligibility(editInvoiceId);
            if (!elig.data.editable) {
              setEditBlocked(true);
              const blockText = elig.data.blocks
                .filter((b) => b.reason.trim())
                .map((b) => (b.barcode ? `${b.barcode}: ${b.reason}` : b.reason))
                .join(' · ');
              setSalesEditBlockReason(blockText || t('page.editBlockReasonSalesFallback'));
              return;
            }
            setSalesConfirmedEdit(true);
          } else if (!isSales && doc === 'CONFIRMED') {
            const elig = await getPurchaseInvoiceEditEligibility(editInvoiceId);
            if (!elig.data.editable) {
              setEditBlocked(true);
              const blockText = elig.data.blocks
                .filter((b) => b.reason.trim())
                .map((b) => (b.barcode ? `${b.barcode}: ${b.reason}` : b.reason))
                .join(' · ');
              setPurchaseEditBlockReason(blockText || t('page.editBlockReasonPurchaseFallback'));
              return;
            }
            setPurchaseConfirmedEdit(true);
          } else {
            setEditBlocked(true);
            return;
          }
        }
        const h = res.data.header;
        setDate(String(h.invoice_date ?? '').slice(0, 10) || format(new Date(), 'yyyy-MM-dd'));
        setInvoiceNumber(normalizeStoredInvoiceNo(h.invoice_no) || INVOICE_NUMBER_MISSING_LABEL);
        setPartyId(isSales ? String(h.customer_id ?? '') : String(h.supplier_id ?? ''));
        if (isSales) {
          setDeliveryLocId(h.delivery_location_id ? String(h.delivery_location_id) : null);
          setDeliveryLocSnap({ name: (h.delivery_location_name as string | null) ?? null, url: (h.delivery_location_url as string | null) ?? null });
        }
        const whs =
          apiWarehouses.length > 0 ? apiWarehouses : await listWarehouses({ status: 'active' });
        if (!cancelled && apiWarehouses.length === 0) setApiWarehouses(whs);
        setWarehouse(
          resolveWarehouseIdFromStored(
            h.warehouse_id != null ? String(h.warehouse_id) : null,
            h.warehouse_label == null ? null : String(h.warehouse_label),
            whs,
          ),
        );
        setCurrency(String(h.currency_code ?? 'USD'));
        const ccy = String(h.currency_code ?? 'USD').trim().toUpperCase();
        const rateNum = Number(h.exchange_rate_to_usd);
        setExchangeRateToUsd(ccy === 'USD' || !Number.isFinite(rateNum) || rateNum <= 0 ? '1' : String(rateNum));
        const rawSub = Number(h.subtotal ?? 0) || 0;
        const rawDisc = Number(h.discount_total ?? 0) || 0;
        const rawTax = Number((h as { tax_total?: number }).tax_total ?? 0) || 0;
        const savedDiscMode = String((h as { discount_mode?: string }).discount_mode ?? '').toUpperCase() === 'PERCENT' ? 'PERCENT' : 'FIXED';
        const savedTaxMode = String((h as { tax_mode?: string }).tax_mode ?? '').toUpperCase() === 'PERCENT' ? 'PERCENT' : 'FIXED';
        setDiscountMode(savedDiscMode);
        if (savedDiscMode === 'PERCENT' && rawSub > 0 && rawDisc > 0) {
          setDiscount(String(Math.round((rawDisc / rawSub) * 10000) / 100));
        } else {
          setDiscount(String(rawDisc || ''));
        }
        setTaxMode(savedTaxMode);
        const rawTaxable = Math.max(0, rawSub - rawDisc);
        if (savedTaxMode === 'PERCENT' && rawTaxable > 0 && rawTax > 0) {
          setTaxValue(String(Math.round((rawTax / rawTaxable) * 10000) / 100));
        } else {
          setTaxValue(String(rawTax || ''));
        }
        setHeaderNotes(h.notes != null ? String(h.notes) : '');
        setSupplierInvoiceNo(!isSales && h.supplier_invoice_no != null ? String(h.supplier_invoice_no) : '');
        setReceiveViaWarehouse(!isSales && h.receive_via_warehouse === true);
        if (isSales && h.customer_order_id) {
          setCustomerOrderId(String(h.customer_order_id));
          setLinkedOrderNumber('');
        } else {
          setCustomerOrderId(null);
          setLinkedOrderNumber('');
        }
        const paid = Number(h.paid_amount ?? 0) || 0;
        const total = Number(h.total_amount ?? 0) || 0;
        if (total > 0 && paid >= total - 1e-4) {
          setSaleType('cash');
          setPaymentAmount('');
        } else if (paid <= 1e-4) {
          setSaleType('credit');
          setPaymentAmount('');
        } else {
          setSaleType('credit');
          setPaymentAmount(String(paid));
        }
        const draftPayment = doc === 'DRAFT' ? getDraftPayment(editInvoiceId) : null;
        // مسودة نقدية بلا مبلغ مدفوع محفوظ كانت تُفتح «آجل»
        if (draftPayment?.paymentType === 'cash' && paid <= 1e-4) setSaleType('cash');
        setKnownCashboxId(draftPayment ? draftPayment.cashboxId : String(h.payment_cashbox_id ?? ''));
        const drafts = buildInvoiceFormLineDraftsFromDbLines(res.data.lines);
        setItems(
          drafts.length > 0
            ? drafts.map((d, i) => ({ ...emptyItem(), ...d, id: Date.now() + i }))
            : [emptyItem()],
        );
        const hasYarnKgLine = res.data.lines.some((ln) => ln.unit === 'kg' && ln.fabric_roll_id == null);
        // مبيعات: أسطر القماش بالكيلو تُعرض ضمن «بيع أقمشة» (فاتورة مختلطة)؛ الخيوط وحدها تبقى وضع الخيوط.
        if (drafts.some((d) => d.unit === 'kg') && !(isSales && !hasYarnKgLine)) {
          setInvoiceUnitMode('kg');
          // عند تحميل فاتورة قائمة للتعديل: استنتج هل كانت "قماش بالكيلو" أم
          // "خيوط بالكيلو" من البيانات الفعلية المحفوظة (fabric_roll_id مقابل
          // yarn_lot_id)، لا افتراض اليخيط الدائم.
          const hasFabricKgLine = res.data.lines.some(
            (ln) => ln.unit === 'kg' && ln.fabric_roll_id != null,
          );
          setKgCommodity(hasFabricKgLine ? 'FABRIC' : 'YARN');
        }
        if (isSales) {
          const rollIds = [
            ...new Set(
              res.data.lines
                .map((ln) => ln.fabric_roll_id)
                .filter((x): x is string => x != null && EDIT_INVOICE_ID_RE.test(String(x)))
                .map((x) => String(x)),
            ),
          ];
          if (rollIds.length) {
            const fetched: FabricRollDto[] = [];
            for (const rid of rollIds) {
              try {
                fetched.push(await getFabricRoll(rid));
              } catch {
                /* roll missing */
              }
            }
            if (fetched.length && !cancelled) {
              setApiRolls((prev) => {
                const byId = new Map(prev.map((x) => [x.id, x]));
                for (const r of fetched) byId.set(r.id, r);
                return Array.from(byId.values());
              });
            }
          }
          const yarnLotIds = [
            ...new Set(
              res.data.lines
                .map((ln) => ln.yarn_lot_id)
                .filter((x): x is string => x != null && EDIT_INVOICE_ID_RE.test(String(x)))
                .map((x) => String(x)),
            ),
          ];
          if (yarnLotIds.length) {
            const fetchedLots: YarnLotDto[] = [];
            for (const lid of yarnLotIds) {
              try {
                fetchedLots.push(await getYarnLot(lid));
              } catch {
                /* lot missing */
              }
            }
            if (fetchedLots.length && !cancelled) {
              setApiYarnLots((prev) => {
                const byId = new Map(prev.map((x) => [x.id, x]));
                for (const l of fetchedLots) byId.set(l.id, l);
                return Array.from(byId.values());
              });
            }
          }
        }
      } catch (e) {
        if (!cancelled) {
          showToast({
            type: 'error',
            message: e instanceof ApiRequestError ? e.message : t('page.loadFailed'),
          });
          navigate(isSales ? '/invoices/sales' : '/invoices/purchases');
        }
      } finally {
        if (!cancelled) setDraftLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [editInvoiceId, isSales, navigate, showToast]);

  useEffect(() => {
    if (!knownCashboxId || !cashboxOptions.length) return;
    // صندوق أُوقف أو من فرع آخر لا يُختار، فيبقى الاختيار للموظف
    if (cashboxOptions.some((box) => box.id === knownCashboxId)) setCashboxId((current) => current || knownCashboxId);
    setKnownCashboxId('');
  }, [knownCashboxId, cashboxOptions]);

  useEffect(() => {
    let cancelled = false;
    setRollsLoading(true);
    setWarehousesLoading(true);
    void (async () => {
      try {
       // كل طلب مستقل: فشل واحد (مثلاً الصناديق بلا صلاحية خزينة) لا يُسقط بقية القوائم — وإلا اختفى العملاء عن حساب بصلاحيات محدودة.
       const [cust, sup, stock, yarnLots, boxes, rates, whs] = await Promise.allSettled([
         listCustomers({ status: 'active', pageSize: 1000 }),
         listSuppliers({ status: 'active', pageSize: 1000 }),
         listFabricRolls({ onlyAvailable: true, pageSize: 10000 }), // متاح للبيع فقط (AVAILABLE + length_m > 0)
         listYarnLots({ onlyAvailable: true, pageSize: 10000 }), // دفعات خيط متاحة للبيع فقط
         listCashboxes({ active: true }),
         listExchangeRates(),
         listWarehouses({ status: 'active' }),
       ]);
        if (cancelled) return;
        const val = <T,>(r: PromiseSettledResult<T>): T | null => (r.status === 'fulfilled' ? r.value : null);
        const custV = val(cust);
        const supV = val(sup);
        const stockV = val(stock);
        const yarnV = val(yarnLots);
        const boxesV = val(boxes);
        const ratesV = val(rates);
        const whsV = val(whs) ?? [];
        setApiCustomers(custV?.data ?? []);
        setApiSuppliers(supV?.data ?? []);
        setApiRolls((stockV?.data ?? []).filter((r) => (isSales ? isRollApplicableToSalesInvoice(r) : isRollAvailableForSale(r))));
        setApiYarnLots(isSales ? (yarnV?.data ?? []).filter(isYarnLotAvailableForSale) : []);
        setExchangeRates(ratesV?.data ?? []);
        setApiWarehouses(whsV);
        setWarehouse((prev) => {
          if (prev && whsV.some((w) => w.id === prev)) return prev;
          return whsV[0]?.id ?? '';
        });
        setCashboxOptions(
          (boxesV?.data ?? []).map((b) => ({ id: b.id, name: b.name, code: b.code })),
        );
      } catch {
        if (cancelled) return;
        setApiCustomers([]);
        setApiSuppliers([]);
        setApiRolls([]);
        setApiYarnLots([]);
        setExchangeRates([]);
        setCashboxOptions([]);
        setApiWarehouses([]);
      } finally {
        if (!cancelled) {
          setRollsLoading(false);
          setWarehousesLoading(false);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!isSales || !partyId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(partyId)) {
      setPartyStatementBalance(null);
      setPartyStatementBalanceLoading(false);
      return;
    }
    let cancelled = false;
    setPartyStatementBalanceLoading(true);
    void (async () => {
      try {
        const res = await getCustomerStatement(partyId, { toDate: date });
        if (!cancelled) setPartyStatementBalance(Number(res.data.totals.closingBalance || 0));
      } catch {
        if (!cancelled) setPartyStatementBalance(null);
      } finally {
        if (!cancelled) setPartyStatementBalanceLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isSales, partyId, date]);

  useEffect(() => {
    const code = String(currency || 'USD').trim().toUpperCase();
    if (code === 'USD') {
      setExchangeRateToUsd('1');
      return;
    }
    const row = exchangeRates.find((r) => r.currency_code === code);
    if (row) setExchangeRateToUsd(String(row.exchange_rate_to_usd ?? '1'));
  }, [currency, exchangeRates]);

  const customerSource = apiCustomers.length ? apiCustomers : customers;
  const supplierSource = apiSuppliers.length ? apiSuppliers : suppliers;
  const inventorySource = apiRolls.length ? apiRolls : inventory;

   const [materialSuggest, setMaterialSuggest] = useState<{
     lineId: number;
     query: string;
     rect: DOMRect;
   } | null>(null);
   const [materialSuggestIndex, setMaterialSuggestIndex] = useState(0);
   const materialSuggestInputRef = useRef<HTMLInputElement | null>(null);
   const materialSuggestDropdownRef = useRef<HTMLDivElement | null>(null);
   const [allFabricItems, setAllFabricItems] = useState<ApiFabricItem[]>([]);
   const [itemsLoading, setItemsLoading] = useState(false);

   useEffect(() => {
     const fetchAllItems = async () => {
       setItemsLoading(true);
       try {
          const res = await listFabricItems({ pageSize: 10000, status: 'active' });
         setAllFabricItems(res.data);
       } catch (error) {
         console.error('Failed to fetch all fabric items:', error);
       } finally {
         setItemsLoading(false);
       }
     };
     fetchAllItems();
   }, []);

  type MaterialSuggestOption = {
    key: string;
    title: string;
    subtitle: string;
    stock: any;
  };

   const materialSuggestOptions = useMemo<MaterialSuggestOption[]>(() => {
     if (!materialSuggest) return [];
     const qRaw = String(materialSuggest.query || '').trim();
     if (qRaw.includes('|') || isLikelyBarcodePayload(qRaw) || isLikelyIdentityBarcodePayload(qRaw)) return [];
     const q = qRaw.toLowerCase();
     const rollRowsForSuggest = isYarnMode
       ? (apiYarnLots as unknown as Record<string, unknown>[])
       : isSales
       ? (inventorySource.map((stock): Record<string, unknown> => ({ ...stock }))).filter(
           (s) => !isFabricRollStockRow(s) || isRollApplicableToSalesInvoice(s),
         )
       : (inventorySource.map((stock): Record<string, unknown> => ({ ...stock })));

     const itemsForSuggest = isYarnMode
       ? allFabricItems.filter((it) => it.unit === 'kg')
       : isMixedFabric
       ? allFabricItems
       : allFabricItems.filter((it) => it.unit !== 'kg');

      const buildOptionFromStock = (stock: any): MaterialSuggestOption => {
        const name = stock.item_name || stock.name || '';
        const design = stock.internal_code || stock.fabricCode || stock.designNumber || '';
        const colorName = stock.color_name_ar || stock.colorName || '';
        const colorCode = stock.color_code || stock.colorCode || '';
        // Order of preference for identity display: barcode → supplierBarcode → roll_no → rollNumber → internalRollId
        const identity =
          stock.barcode ||
          stock.supplierBarcode ||
          stock.roll_no ||
          stock.rollNumber ||
          stock.internalRollId ||
          '';
        const key = String(
          stock.id ||
          stock.internalRollId ||
          stock.barcode ||
          stock.roll_no ||
          stock.rollNumber ||
          name ||
          Math.random()
        );

        return {
          key,
          title: [name, design].filter(Boolean).join(' - '),
          subtitle: [colorName || colorCode, String(identity || '').trim()].filter(Boolean).join(' | '),
          stock,
        };
      };

     const buildOptionFromItem = (item: ApiFabricItem): MaterialSuggestOption => {
       const name = item.name || '';
       const design = item.internal_code || '';
       return {
         key: `item-${item.id}`,
         title: name,
         subtitle: design,
         stock: {
           id: item.id,
           item_name: name,
           internal_code: design,
           color_name_ar: undefined,
           color_code: undefined,
           barcode: undefined,
           length_m: undefined,
           item_unit: item.unit,
         } as any,
       };
     };

     // If query empty: show ALL fabric items + ALL inventory rolls
     if (!q) {
       const fromItems = itemsForSuggest.map(buildOptionFromItem);
       const fromInventory = rollRowsForSuggest.map(buildOptionFromStock);
       return [...fromItems, ...fromInventory];
     }

     // Otherwise: search in both
     const out: MaterialSuggestOption[] = [];

     // Search in itemsForSuggest
     for (const item of itemsForSuggest) {
       if (
         (item.name && item.name.toLowerCase().includes(q)) ||
         (item.internal_code && item.internal_code.toLowerCase().includes(q))
       ) {
         out.push(buildOptionFromItem(item));
       }
     }

     // Search in inventorySource (rolls)
     for (const stock of rollRowsForSuggest as any[]) {
       const fields = [
         stock.item_name,
         stock.name,
         stock.internal_code,
         stock.fabricCode,
         stock.designNumber,
         stock.color_name_ar,
         stock.colorName,
         stock.color_code,
         stock.colorCode,
         stock.barcode,
         stock.supplierBarcode,
         stock.roll_no,
         stock.rollNumber,
         stock.internalRollId,
         stock.qrCode,
         stock.id,
       ]
         .filter(Boolean)
         .map((v: any) => String(v).toLowerCase());
       if (fields.some((v: string) => v.includes(q))) {
         out.push(buildOptionFromStock(stock));
       }
     }

     return out.slice(0, 60);
   }, [materialSuggest?.lineId, materialSuggest?.query, inventorySource, allFabricItems, isSales, items, apiYarnLots]);

  useEffect(() => {
    setMaterialSuggestIndex(0);
  }, [materialSuggest?.lineId, materialSuggest?.query]);

  useEffect(() => {
    if (!materialSuggest) return;

    const syncRect = () => {
      const el = materialSuggestInputRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      setMaterialSuggest((prev) => {
        if (!prev) return prev;
        if (prev.lineId !== materialSuggest.lineId) return prev;
        return { ...prev, rect };
      });
    };

    const onDocMouseDown = (ev: MouseEvent) => {
      const target = ev.target as Node | null;
      if (!target) return;
      if (materialSuggestInputRef.current?.contains(target)) return;
      if (materialSuggestDropdownRef.current?.contains(target)) return;
      setMaterialSuggest(null);
    };

    window.addEventListener('resize', syncRect);
    window.addEventListener('scroll', syncRect, true);
    document.addEventListener('mousedown', onDocMouseDown);
    return () => {
      window.removeEventListener('resize', syncRect);
      window.removeEventListener('scroll', syncRect, true);
      document.removeEventListener('mousedown', onDocMouseDown);
    };
  }, [materialSuggest?.lineId]);

  // خانة "الجهة" بفاتورة البيع تضم العملاء والموردين معاً — بعض الموردين
  // يبيعهم المدير فعلياً (يصبحون عملاء عملياً) لكن لا سجل عميل لهم بعد.
  // مورّد يحمل نفس اسم عميل موجود فعلاً يُخفى من هذه القائمة (نفس الجهة
  // أصلاً ضمن قائمة العملاء) تفادياً لازدواج ظاهري بالاختيار.
  const mergedSalesPartyOptions = useMemo(() => {
    if (!isSales) return [];
    const customerNames = new Set(
      customerSource.map((c) => String(c.name ?? '').trim().toLocaleLowerCase()).filter(Boolean),
    );
    const taggedCustomers = customerSource.map((c) => ({ ...c, partyKind: 'customer' as const }));
    const taggedSuppliers = supplierSource
      .filter((s) => !customerNames.has(String(s.name ?? '').trim().toLocaleLowerCase()))
      .map((s) => ({ ...s, name: `${s.name} (${t('party.supplierBadge')})`, partyKind: 'supplier' as const }));
    return [...taggedCustomers, ...taggedSuppliers];
  }, [isSales, customerSource, supplierSource]);

  const selectedParty = isSales
    ? mergedSalesPartyOptions.find((party) => party.id === partyId)
    : supplierSource.find((supplier) => supplier.id === partyId);

  const partyOptions = useMemo(
    () => (isSales ? mergedSalesPartyOptions : supplierSource),
    [isSales, mergedSalesPartyOptions, supplierSource],
  );

  const partyBalance = isSales && partyStatementBalance != null
    ? partyStatementBalance
    : selectedParty && 'balance' in selectedParty
      ? Number(selectedParty.balance)
      : 0;
  const balanceText = partyBalance > 0 ? t('party.debtor') : partyBalance < 0 ? t('party.creditor') : t('party.zeroBalance');
  const balanceColor = partyBalance > 0 ? 'text-rose-500' : partyBalance < 0 ? 'text-emerald-500' : 'text-slate-500';

  const summary = useMemo(
    () =>
      calculateFabricInvoiceSummary(
        items
          // الأسطر الفارغة (بلا خامة أو كمية) لا تُحتسب أتواباً في الملخص
          .filter((item) => Boolean(String(item.materialName ?? '').trim()) || Number(item.length) > 0 || Number(item.weight) > 0 || Boolean(String(item.rollNo ?? '').trim()))
          .map((item) => ({
          unit: item.unit,
          materialName: item.materialName,
          designCode: item.dsamNumber,
          colorCode: item.colorCode,
          colorName: item.colorName,
          rollNo: item.rollNo,
          lengthMeters: item.length,
          weightKg: item.weight,
          pricePerMeter: item.price,
        })),
      ),
    [items],
  );

  const handleAddItem = () => {
    setItems((prev) => [...prev.map(sanitizeInvoiceFormItemBarcode), { ...emptyItem(), unit: invoiceUnitMode }]);
  };

  /** تبديل نوع الفاتورة بأكملها (توب/متر ↔ كج) — يطبَّق على كل الأسطر دفعة واحدة، مع مسح الحقول الخاصة بالنوع القديم. */
  const handleInvoiceUnitModeChange = (unit: 'meter' | 'kg') => {
    setInvoiceUnitMode(unit);
    setItems((prev) =>
      (prev.length ? prev : [{ ...emptyItem(), unit }]).map((item) => {
        if (item.unit === unit) return item;
        if (unit === 'kg') {
          return {
            ...item,
            unit,
            internalRollId: '',
            materialName: '',
            dsamNumber: '',
            colorCode: '',
            colorName: '',
            length: '',
            widthCm: '',
            gsm: '',
            weight: '',
            rollNo: '',
            supplierBarcode: '',
            printBarcode: '',
          };
        }
        return { ...item, unit, internalRollId: '', materialName: '', length: '', weight: '' };
      }),
    );
  };

  const handleRemoveItem = (id: number) => {
    setItems((prev) => prev.filter((item) => item.id !== id).map(sanitizeInvoiceFormItemBarcode));
  };

  const updateItem = (id: number, field: keyof InvoiceFormItem, value: string) => {
    setItems((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;
        const updatedItem = sanitizeInvoiceFormItemBarcode({ ...item, [field]: value });
        if (updatedItem.unit === 'kg') {
          return updatedItem;
        }
        if (field === 'length' && updatedItem.baseRollLength && updatedItem.baseRollLength > 0 && updatedItem.baseRollActualWeight && updatedItem.baseRollActualWeight > 0) {
          const newLen = Math.max(0, numberValue(updatedItem.length));
          const propWeight = Math.round(((newLen / updatedItem.baseRollLength) * updatedItem.baseRollActualWeight) * 100) / 100;
          return sanitizeInvoiceFormItemBarcode({
            ...updatedItem,
            weight: String(propWeight),
          });
        }
        if (field === 'length' || field === 'widthCm' || field === 'gsm') {
          return sanitizeInvoiceFormItemBarcode({
            ...updatedItem,
            weight: String(calculateFabricWeightKg(numberValue(updatedItem.length), numberValue(updatedItem.widthCm), numberValue(updatedItem.gsm))),
          });
        }
        return updatedItem;
      }),
    );
  };

  const rejectDuplicateInvoiceScan = (incoming: InvoiceFormItem, excludeLineId: number) => {
    const incomingSanitized = sanitizeInvoiceFormItemBarcode(incoming);
    const incomingKey = buildInvoiceScanDuplicateKey(incomingSanitized);
    if (incomingKey.startsWith('i:')) return false;
    const duplicateLine = items.find((line) => {
      if (line.id === excludeLineId || isEmptyInvoiceItem(line)) return false;
      return buildInvoiceScanDuplicateKey(sanitizeInvoiceFormItemBarcode(line)) === incomingKey;
    });
    if (!duplicateLine) return false;
    playWarningBeep();
    const scanned = String(incoming.rawBarcodePayload || incoming.supplierBarcode || '').trim().toLowerCase();
    const scannedAlreadyOnInvoice =
      scanned &&
      items.some(
        (line) =>
          line.id !== excludeLineId &&
          !isEmptyInvoiceItem(line) &&
          (line.supplierBarcode.trim().toLowerCase() === scanned ||
            line.rawBarcodePayload.trim().toLowerCase() === scanned),
      );
    const existingBarcode = duplicateLine.supplierBarcode.trim();
    showToast({
      type: 'warning',
      message: scanned && !scannedAlreadyOnInvoice && existingBarcode
        ? t('toast.duplicateBarcodeOtherRoll', { code: incoming.supplierBarcode || scanned, existingBarcode })
        : scannedAlreadyOnInvoice
          ? t('toast.duplicateBarcodeSame', { code: incoming.supplierBarcode || scanned })
          : t('toast.duplicateLineFallback'),
    });
    setScanMessage(t('scanBox.duplicateNotAdded'));
    setItems((prev) =>
      prev.map((line) => {
        if (line.id !== excludeLineId) return line;
        const current = sanitizeInvoiceFormItemBarcode(line);
        const onlyScanEcho =
          !current.dsamNumber.trim() &&
          !current.rollNo.trim() &&
          !current.colorCode.trim() &&
          !current.colorName.trim() &&
          !current.length.trim() &&
          !current.weight.trim() &&
          !current.price.trim() &&
          (
            !current.materialName.trim() ||
            current.materialName.trim() === incoming.materialName.trim() ||
            current.materialName.trim() === incoming.supplierBarcode.trim() ||
            current.materialName.trim() === incoming.rawBarcodePayload.trim()
          );
        return isEmptyInvoiceItem(current) || onlyScanEcho ? { ...emptyItem(), id: line.id } : current;
      }),
    );
    return true;
  };

  const rejectDuplicateStockScan = (
    lineId: number,
    stock: FabricRollDto | StagedRollItemPayload | any,
    scannedBarcode = '',
  ) => {
    const lengthM = stock.length_m ?? stock.meters ?? stock.length ?? '';
    const incoming = sanitizeInvoiceFormItemBarcode({
      ...emptyItem(),
      id: lineId,
      materialName: stock.item_name || stock.name || '',
      dsamNumber: stockDisplayMaterialCode(stock as Record<string, unknown>),
      rollNo: stock.roll_no || stock.rollNumber || stock.internalRollId || '',
      colorCode: stock.color_code || stock.colorCode || '',
      colorName: stock.color_name_ar || stock.colorName || '',
      length: lengthM !== '' ? String(Number(lengthM).toFixed ? Number(lengthM).toFixed(2) : lengthM) : '',
      weight: stock.actual_weight_kg || stock.calculated_weight_kg || stock.weight || '',
      supplierBarcode: resolveInvoiceScanBarcode(stock, scannedBarcode, []),
      printBarcode: stockPrintBarcodeValue(stock, [scannedBarcode]) || printableShortBarcode(scannedBarcode),
      rawBarcodePayload: scannedBarcode,
      internalRollId: String((stock as Record<string, unknown>).id ?? stock.internalRollId ?? ''),
    });
    return rejectDuplicateInvoiceScan(incoming, lineId);
  };

  /** Auto-fill من المخزون فقط عند تطابق هوية صارمة (باركود / رقم رول / UUID) — ليس باسم الخامة أو كود التصميم وحده. */
  const findStockMatchStrictIdentity = (value: string, options: StockLookupOptions = {}) => {
    const query = value.trim().toLowerCase();
    if (!query) return null;
    const found =
      inventorySource.find((raw) => {
        const item: Record<string, unknown> = { ...raw };
        const candidates = options.barcodeColumnOnly
          ? collectRollBarcodeColumnCandidates(item)
          : [
              item.barcode,
              item.supplierBarcode,
              item.supplier_roll_ref,
              item.supplier_code_item,
              item.roll_no,
              item.rollNumber,
              item.internalRollId,
              item.internal_code,
              item.qrCode,
              item.id,
            ]
              .filter(Boolean)
              .map((field) => String(field).trim().toLowerCase());
        return candidates.includes(query);
      }) ?? null;
    if (!found) return null;
    if (isSales && isFabricRollStockRow({ ...found }) && !isRollApplicableToSalesInvoice(found as FabricRollDto)) {
      return null;
    }
    return found;
  };

  /**
   * Resolve a scanned identity (barcode / roll number / supplier ref / UUID) by:
   *   1) searching the local in-memory inventory (instant — works in 99% of cases),
   *   2) falling back to a targeted server lookup when nothing matches locally.
   *
   * The server fallback covers two real-world failure modes:
   *   • The user scans before the initial `listFabricRolls` request finishes
   *     (slow VPN/VPS — scanner is faster than the network).
   *   • The roll was created (or updated) after this form was opened, so it's
   *     not in the local cache yet.
   *
   * Resolved server hits are merged into `apiRolls` so subsequent scans of the
   * same code hit the local cache instantly. A per-key in-flight map prevents
   * duplicate parallel requests when the user hammers the scanner.
   */
  const lookupStockFromAnywhere = async (
    value: string,
    options: StockLookupOptions = {},
  ): Promise<FabricRollDto | null> => {
    const query = value.trim();
    if (!query) return null;

    const local = findStockMatchStrictIdentity(query, options);
    if (local) {
      if (options.barcodeColumnOnly && !rollMatchesBarcodeColumn({ ...local }, query)) {
        return null;
      }
      return local as FabricRollDto;
    }

    const cacheKey = `${options.barcodeColumnOnly ? 'bc:' : 'id:'}${query.toLowerCase()}`;
    const cached = barcodeLookupCacheRef.current.get(cacheKey);
    if (cached) return cached;
    const inFlight = barcodeLookupInFlightRef.current.get(cacheKey);
    if (inFlight) return inFlight;

    const requestPromise = (async (): Promise<FabricRollDto | null> => {
      try {
        // Try the dedicated barcode column first (fast, indexed). If we don't
        // find an exact identity match, broaden to the generic `search` field
        // so roll_no / supplier_roll_ref / UUID scans are still picked up.
        const exactMatchOf = (rolls: FabricRollDto[]): FabricRollDto | null => {
          const lc = query.toLowerCase();
          for (const r of rolls) {
            const candidates = options.barcodeColumnOnly
              ? collectRollBarcodeColumnCandidates(r)
              : collectRollIdentityCandidates(r);
            if (candidates.includes(lc)) return r;
          }
          return null;
        };

        const fetchExactIdentity = async (withSaleFilter: boolean): Promise<FabricRollDto | null> => {
          const filter = isSales && withSaleFilter ? ({ onlyAvailable: true } as const) : ({} as Record<string, never>);
          const byBarcode = await listFabricRolls({ barcode: query, pageSize: 10, ...filter });
          let found = exactMatchOf(byBarcode.data);
          if (!found && !options.barcodeColumnOnly) {
            const bySearch = await listFabricRolls({ search: query, pageSize: 10, ...filter });
            found = exactMatchOf(bySearch.data);
          }
          return found;
        };

        let match = await fetchExactIdentity(true);
        if (!match && isSales) {
          match = await fetchExactIdentity(false);
        }

        if (isSales && !match) {
          const probe = await listFabricRolls({ search: query, pageSize: 25 });
          const dead = exactMatchOf(probe.data);
          if (dead) {
            const status = String(dead.status ?? '');
            if (status === 'SOLD') {
              showToast({ type: 'warning', message: t('toast.rollSoldOut') });
            } else if (!isRollApplicableToSalesInvoice(dead)) {
              showToast({
                type: 'warning',
                message: t('toast.rollUnavailableWithStatus', { statusSuffix: status ? t('toast.statusSuffix', { status }) : '' }),
              });
            }
            return null;
          }
        }

        if (match && isSales && !isRollApplicableToSalesInvoice(match)) {
          const status = String(match.status ?? '');
          showToast({
            type: 'warning',
            message: status === 'SOLD'
              ? t('toast.rollSoldOut')
              : t('toast.rollUnavailableWithStatus', { statusSuffix: status ? t('toast.statusSuffix', { status }) : '' }),
          });
          return null;
        }

        if (match) {
          setApiRolls((prev) => (prev.some((r) => r.id === match!.id) ? prev : [match!, ...prev]));
          barcodeLookupCacheRef.current.set(cacheKey, match);
        }
        return match;
      } catch {
        return null;
      } finally {
        barcodeLookupInFlightRef.current.delete(cacheKey);
      }
    })();

    barcodeLookupInFlightRef.current.set(cacheKey, requestPromise);
    return requestPromise;
  };

  /**
   * موازٍ لـ lookupStockFromAnywhere لكن لدفعات الخيط (unit==='kg') — يبحث في
   * apiYarnLots المحمَّلة مسبقاً، ثم بنداء خادم إن لم يجد تطابقاً محلياً. بدون
   * هذا، مسح باركود على سطر بالوزن كان يُعاد توجيهه خطأً لبحث fabric_rolls
   * (lookupStockFromAnywhere)، فيُرجَع معرّف توب حقيقي لكنه لا يطابق أي دفعة
   * خيط — فيفشل الحفظ بخطأ قيد مفتاح أجنبي (yarn_lot_id) غير معروف للخادم.
   */
  const lookupYarnLotFromAnywhere = async (value: string): Promise<YarnLotDto | null> => {
    const query = value.trim();
    if (!query) return null;
    const lc = query.toLowerCase();
    const matchesQuery = (lot: YarnLotDto) =>
      [lot.barcode, lot.lot_no, lot.id]
        .filter(Boolean)
        .map((v) => String(v).trim().toLowerCase())
        .includes(lc);

    const local = apiYarnLots.find(matchesQuery);
    if (local) return local;

    try {
      const remote = await listYarnLots({ search: query, pageSize: 10, onlyAvailable: isSales });
      const match = remote.data.find(matchesQuery) ?? null;
      if (match) {
        setApiYarnLots((prev) => (prev.some((l) => l.id === match.id) ? prev : [match, ...prev]));
      }
      return match;
    } catch {
      return null;
    }
  };

  const notifySalesBarcodeLookupMiss = (raw: string) => {
    showToast({
      type: 'warning',
      message: t('toast.barcodeNotFoundOrUnavailable', { code: raw }),
    });
  };

  const applyStockToLine = (lineId: number, stock: FabricRollDto | StagedRollItemPayload | any) => {
    if (rejectDuplicateStockScan(lineId, stock)) return false;
    const row = stock as Record<string, unknown>;
    const needsLengthCompletion = isSales && isFabricRollStockRow(row) && rollNeedsLengthCompletionFromInvoice(row);
    if (isSales && isFabricRollStockRow(row) && !isRollApplicableToSalesInvoice(row)) {
      const status = String(row.status ?? '');
      if (status === 'SOLD' || getRollLengthMeters(row) <= 1e-6) {
        showToast({
          type: 'warning',
          message: status === 'SOLD'
            ? t('toast.rollSoldOutNoPeriod')
            : t('toast.rollUnavailableNoLength'),
        });
      } else {
        showToast({
          type: 'warning',
          message: t('toast.rollUnavailableWithStatusNoPeriod', { statusSuffix: status ? t('toast.statusSuffix', { status }) : '' }),
        });
      }
      return false;
    }
    // توب مُدخل بالوزن: كميته كيلوغرامات (لا أمتار) فيُباع بوضع «قماش بالكيلو» فقط
    if (isMixedFabric && isFabricRollStockRow(row)) {
      const sale = resolveRollSaleUnit({ itemUnit: row.item_unit, entryBasis: row.entry_basis as string | null, lengthM: row.length_m, actualWeightKg: row.actual_weight_kg, calculatedWeightKg: row.calculated_weight_kg });
      if (sale.blocked) { playWarningBeep(); showToast({ type: 'warning', message: sale.warning ?? 'لا يمكن بيع هذا التوب' }); return false; }
      if (sale.warning && sale.unit === 'kg') showToast({ type: 'warning', message: sale.warning });
    }
    if (!isMixedFabric && isSales && isFabricRollStockRow(row) && row.entry_basis === 'WEIGHT' && (invoiceUnitMode !== 'kg' || isYarnMode)) {
      showToast({ type: 'warning', message: 'هذا التوب مُدخل بالوزن (كيلو): غيّر وحدة الفاتورة إلى «كيلو — قماش» لبيعه، لأن كميته بالكيلوغرام وليست بالمتر.' });
      return false;
    }
    const lengthM = stock.length_m ?? stock.meters ?? stock.length ?? '';
    setItems((prev) => {
      const dup = prev.some((line) =>
        incomingStockConflictsWithLine(line, lineId, stock as Record<string, unknown>),
      );
      if (dup) {
        playWarningBeep();
        queueMicrotask(() => {
          showToast({
            type: 'warning',
            message: t('toast.duplicateStockScan'),
          });
        });
        return prev;
      }
      return prev.map((line) => {
        if (line.id !== lineId) return sanitizeInvoiceFormItemBarcode(line);
        return mergeStockIntoLine(line, stock, isMixedFabric);
      });
    });
    if (needsLengthCompletion && !(isMixedFabric && normalizeItemUnit(row.item_unit) === 'kg')) {
      queueMicrotask(() => {
        showToast({
          type: 'info',
          message: t('toast.rollNeedsLength'),
        });
      });
    }
    return true;
  };

  /**
   * موازٍ لـ applyStockToLine لكن لسطور الخيط (unit==='kg') — يملأ السطر من دفعة
   * خيط موجودة (بيع) أو من صنف خيط بلا دفعة بعد (شراء، دفعة جديدة تُنشأ عند
   * التأكيد بالخادم). لا يلمس منطق applyStockToLine الخاص بالتوب إطلاقاً.
   */
  const applyYarnStockToLine = (lineId: number, stock: YarnLotDto | ApiFabricItem | Record<string, unknown>) => {
    const row = stock as Record<string, unknown>;
    const isLot = typeof row.weight_kg !== 'undefined';
    if (isLot && isSales && !isYarnLotAvailableForSale(row)) {
      const status = String(row.status ?? '');
      showToast({
        type: 'warning',
        message: status === 'SOLD' ? t('toast.lotSoldOut') : t('toast.lotUnavailableWithStatus', { statusSuffix: status ? t('toast.statusSuffix', { status }) : '' }),
      });
      return false;
    }
    const weightKg = isLot ? getYarnLotWeightKg(row) : undefined;
    setItems((prev) =>
      prev.map((line) => {
        if (line.id !== lineId) return line;
        return {
          ...line,
          materialName: String(row.item_name ?? row.name ?? line.materialName),
          dsamNumber: String(row.item_internal_code ?? row.internal_code ?? line.dsamNumber),
          colorCode: String(row.color_code ?? line.colorCode),
          colorName: String(row.color_name_ar ?? line.colorName),
          length: isLot && typeof weightKg === 'number' ? String(weightKg) : line.length,
          internalRollId: String(row.id ?? line.internalRollId),
          supplierBarcode: String(row.barcode ?? line.supplierBarcode),
          unit: 'kg',
        };
      }),
    );
    return true;
  };

  const ensureTrailingEmptyLine = (lineId: number) => {
    // شاشة بيع الأقمشة لا تعرض سطراً فارغاً دائماً: السطر يُنشأ بعد نجاح المسح أو بزر «إدخال يدوي»
    if (isMixedFabric) return;
    setItems((prev) => {
      const hasEmptyLine = prev.some(
        (line) =>
          line.id !== lineId &&
          !line.materialName.trim() &&
          !line.dsamNumber.trim() &&
          !line.rollNo.trim() &&
          !line.supplierBarcode.trim() &&
          !line.colorCode.trim() &&
          !line.colorName.trim() &&
          !line.length.trim() &&
          !line.weight.trim(),
      );
      const sanitized = prev.map(sanitizeInvoiceFormItemBarcode);
      return hasEmptyLine ? sanitized : [...sanitized, emptyItem()];
    });
  };

  const focusNextRowFirstField = (row: HTMLElement | null) => {
    if (!row) return;
    const tbody = row.closest('tbody');
    if (!tbody) return;
    const allRows = Array.from(tbody.querySelectorAll<HTMLElement>('[data-invoice-item-row]'));
    const rowIdx = allRows.indexOf(row);
    const nextRow = allRows[rowIdx + 1];
    if (!nextRow) return;
    const nextInputs = collectInvoiceLineNavInputs(nextRow);
    if (nextInputs[0]) focusAndSelect(nextInputs[0]);
  };

  const handleMaterialInput = async (lineId: number, raw: string) => {
    updateItem(lineId, 'materialName', raw);
    const local = findStockMatchStrictIdentity(raw);
    if (local) {
      applyStockToLine(lineId, local);
      return;
    }
    // Server fallback only for inputs that look like an identifier — we don't
    // want to spam the API while the user is typing a free-text material name.
    if (isLikelyIdentityBarcodePayload(raw.trim())) {
      const remote = await lookupStockFromAnywhere(raw);
      if (remote) applyStockToLine(lineId, remote);
    }
  };

  const nextInternalRollId = () => {
    const ids = [...inventory, ...items]
      .map((item) => item.internalRollId || ('rollNumber' in item ? item.rollNumber : '') || '')
      .map((value) => {
        const match = value.match(/TXR-\d{4}-(\d{6})/);
        return match ? Number(match[1]) : 0;
      });
    const maxId = Math.max(internalRollSequenceRef.current, ...(ids.length ? ids : [0]));
    const nextId = maxId + 1;
    internalRollSequenceRef.current = nextId;
    return `TXR-${new Date().getFullYear()}-${String(nextId).padStart(6, '0')}`;
  };

  const applyParsedScanToLine = (lineId: number, parsed: ParsedSupplierLabel) => {
    const internalRollId = nextInternalRollId();
    const incoming = sanitizeInvoiceFormItemBarcode({
      ...emptyItem(),
      id: lineId,
      materialName: parsed.itemName || parsed.articleCode,
      dsamNumber: parsed.designNumber,
      rollNo: parsed.lotNumber,
      colorCode: parsed.colorCode,
      colorName: parsed.colorName,
      length: parsed.meters.toFixed(2),
      weight: parsed.netWeight.toFixed(2),
      supplierBarcode: parsed.supplierBarcode || '',
      internalRollId,
      rawQrPayload: parsed.rawQrPayload || '',
      rawBarcodePayload: parsed.rawBarcodePayload || '',
    });
    if (rejectDuplicateInvoiceScan(incoming, lineId)) return false;
    setItems((prev) => {
      const updated = prev.map((line) =>
        line.id === lineId
          ? {
              ...line,
              materialName: parsed.itemName || parsed.articleCode,
              dsamNumber: parsed.designNumber,
              rollNo: parsed.lotNumber,
              colorCode: parsed.colorCode,
              colorName: parsed.colorName,
              length: parsed.meters.toFixed(2),
              widthCm: line.widthCm || '150',
              gsm: line.gsm || '150',
              weight: parsed.netWeight.toFixed(2),
              note: `Supplier QR prototype scan${parsed.qualityGrade ? ` | Q:${parsed.qualityGrade}` : ''}`,
              supplierBarcode: parsed.supplierBarcode || line.supplierBarcode || '',
              qualityGrade: parsed.qualityGrade || line.qualityGrade || '1',
              internalRollId,
              rawQrPayload: parsed.rawQrPayload || '',
              rawBarcodePayload: parsed.rawBarcodePayload || line.rawBarcodePayload || '',
            }
          : line,
      );
      const hasEmptyLine = updated.some(
        (line) =>
          line.id !== lineId &&
          !line.materialName.trim() &&
          !line.dsamNumber.trim() &&
          !line.rollNo.trim() &&
          !line.supplierBarcode.trim() &&
          !line.colorCode.trim() &&
          !line.colorName.trim() &&
          !line.length.trim() &&
          !line.weight.trim(),
      );
      return hasEmptyLine ? updated : [...updated, emptyItem()];
    });
    setLatestScannedLineId(lineId);
    if (!isSales) {
      setStagedRoll({
        item: {
          name: parsed.itemName || parsed.articleCode,
          fabricCode: parsed.articleCode || parsed.itemName,
          designNumber: parsed.designNumber,
          colorName: parsed.colorName,
          colorCode: parsed.colorCode,
          lotNumber: parsed.lotNumber,
          lengthType: 'meter' as const,
          length: parsed.meters,
          rollWidth: 150,
          weight: parsed.netWeight,
          warehouseId: warehouse,
          barcode: parsed.supplierBarcode || '',
          supplierBarcode: parsed.supplierBarcode || '',
          qualityGrade: parsed.qualityGrade || '1',
          internalRollId,
          costPrice: 0,
          sellingPrice: 0,
          minStockLevel: 0,
          status: 'available' as const,
          type: parsed.itemName || parsed.articleCode,
          yards: Number((parsed.meters * 1.09361).toFixed(2)),
          meters: parsed.meters,
          rollNumber: internalRollId,
        },
        action: 'staged',
      });
    }
    return true;
  };

  const normalizeScannedPayload = (value: string) =>
    String(value || '')
      .replace(/[｜¦]/g, '|')
      .replace(/\r?\n/g, '|')
      .replace(/\t/g, '|')
      .trim();

  const shouldReplaceScannedField = (currentValue: string, rawPayload: string) => {
    const current = String(currentValue || '').trim();
    return !current || current === rawPayload || current.includes('|') || current.length > 40;
  };

  const handleScannedValueOnMaterialField = async (lineId: number, rawValue: string) => {
    const raw = normalizeScannedPayload(rawValue);
    if (!raw) return false;
    if (isSales && isCartelaBarcode(raw)) {
      setScanMessage(CARTELA_SALE_REJECT_MSG);
      showToast({ type: 'warning', message: CARTELA_SALE_REJECT_MSG });
      return false;
    }

    const rollQr = parseRollIdentityQrPayload(raw);
    if (rollQr) {
      const stock =
        (rollQr.rollId ? await lookupStockFromAnywhere(rollQr.rollId) : null) ||
        (rollQr.barcode ? await lookupStockFromAnywhere(rollQr.barcode, { barcodeColumnOnly: true }) : null);
      if (isSales && !stock) {
        notifySalesBarcodeLookupMiss(raw);
        return false;
      }
      const incoming = sanitizeInvoiceFormItemBarcode({
        ...emptyItem(),
        id: lineId,
        supplierBarcode: rollQr.barcode || '',
        internalRollId: rollQr.rollId || '',
        rollNo: rollQr.lot || '',
        materialName: rollQr.fabricName || rollQr.articleCode || '',
        dsamNumber: rollQr.articleCode || '',
        colorName: rollQr.fabricColor || '',
        colorCode: rollQr.colorCode || '',
        length: Number.isFinite(Number(rollQr.lengthM)) ? Number(rollQr.lengthM).toFixed(2) : '',
        weight: Number.isFinite(Number(rollQr.weightKg)) ? Number(rollQr.weightKg).toFixed(2) : '',
        rawQrPayload: raw,
        rawBarcodePayload: rollQr.barcode || '',
      });
      if (stock ? rejectDuplicateStockScan(lineId, stock, rollQr.barcode || raw) : rejectDuplicateInvoiceScan(incoming, lineId)) {
        return false;
      }
      setItems((prev) =>
        prev.map((line) => {
          if (line.id !== lineId) return sanitizeInvoiceFormItemBarcode(line);
          return sanitizeInvoiceFormItemBarcode({
                ...line,
                supplierBarcode: rollQr.barcode || (shouldReplaceScannedField(line.supplierBarcode, raw) ? '' : line.supplierBarcode),
                internalRollId: rollQr.rollId || line.internalRollId,
                rollNo: line.rollNo || rollQr.lot || line.rollNo,
                materialName: shouldReplaceScannedField(line.materialName, raw)
                  ? (rollQr.fabricName || rollQr.articleCode || line.materialName)
                  : line.materialName,
                dsamNumber: shouldReplaceScannedField(line.dsamNumber, raw)
                  ? (rollQr.articleCode || line.dsamNumber)
                  : line.dsamNumber,
                colorName: shouldReplaceScannedField(line.colorName, raw)
                  ? (rollQr.fabricColor || line.colorName)
                  : line.colorName,
                colorCode: shouldReplaceScannedField(line.colorCode, raw)
                  ? (rollQr.colorCode || line.colorCode)
                  : line.colorCode,
                length:
                  !line.length.trim() && Number.isFinite(Number(rollQr.lengthM))
                    ? Number(rollQr.lengthM).toFixed(2)
                    : line.length,
                weight:
                  !line.weight.trim() && Number.isFinite(Number(rollQr.weightKg))
                    ? Number(rollQr.weightKg).toFixed(2)
                    : line.weight,
                widthCm:
                  !line.widthCm.trim() && Number.isFinite(Number(rollQr.widthCm))
                    ? String(Number(rollQr.widthCm))
                    : line.widthCm,
                gsm:
                  !line.gsm.trim() && Number.isFinite(Number(rollQr.gsm))
                    ? String(Number(rollQr.gsm))
                    : line.gsm,
                rawQrPayload: raw,
              });
        }),
      );
      if (stock) applyStockToLine(lineId, stock);
      ensureTrailingEmptyLine(lineId);
      setLatestScannedLineId(lineId);
      return true;
    }

    if (raw.includes('|')) {
      if (isCompleteSupplierQrPayload(raw)) {
        const parsed = parseSupplierLabelQr(raw);
        return applyParsedScanToLine(lineId, parsed);
      }
      showToast({ type: 'warning', message: t('scanBox.unsupportedQr') });
      return false;
    }

    if (isLikelyIdentityBarcodePayload(raw)) {
      const isYarnLine = isYarnMode;
      const stock = isYarnLine ? await lookupYarnLotFromAnywhere(raw) : await lookupStockFromAnywhere(raw);
      if (stock ? rejectDuplicateStockScan(lineId, stock, raw) : rejectDuplicateInvoiceScan({ ...emptyItem(), id: lineId, supplierBarcode: raw, rawBarcodePayload: raw }, lineId)) {
        return false;
      }
      if (isSales && !stock) {
        notifySalesBarcodeLookupMiss(raw);
        return false;
      }
      setItems((prev) =>
        prev.map((line) =>
          line.id === lineId
            ? sanitizeInvoiceFormItemBarcode({ ...line, supplierBarcode: raw, rawBarcodePayload: raw })
            : sanitizeInvoiceFormItemBarcode(line),
        ),
      );
      if (stock) {
        if (isYarnLine) applyYarnStockToLine(lineId, stock as YarnLotDto);
        else applyStockToLine(lineId, stock as FabricRollDto);
      }
      ensureTrailingEmptyLine(lineId);
      setLatestScannedLineId(lineId);
      if (stagedRoll) {
        setStagedRoll({
          ...stagedRoll,
          item: { ...stagedRoll.item, supplierBarcode: raw, barcode: raw },
        });
      }
      return true;
    }
    return false;
  };

  const handleBarcodeFieldSubmit = async (lineId: number, rawValue: string, rowEl?: HTMLElement | null) => {
    const raw = normalizeScannedPayload(rawValue);
    if (!raw) return;
    if (isSales && isCartelaBarcode(raw)) {
      showToast({ type: 'warning', message: CARTELA_SALE_REJECT_MSG });
      return;
    }

    const rollQr = parseRollIdentityQrPayload(raw);
    if (rollQr) {
      const stock =
        (rollQr.rollId ? await lookupStockFromAnywhere(rollQr.rollId) : null) ||
        (rollQr.barcode ? await lookupStockFromAnywhere(rollQr.barcode, { barcodeColumnOnly: true }) : null);
      if (isSales && !stock) {
        notifySalesBarcodeLookupMiss(raw);
        return;
      }
      const incoming = sanitizeInvoiceFormItemBarcode({
        ...emptyItem(),
        id: lineId,
        supplierBarcode: rollQr.barcode || '',
        internalRollId: rollQr.rollId || '',
        rollNo: rollQr.lot || '',
        materialName: rollQr.fabricName || rollQr.articleCode || '',
        dsamNumber: rollQr.articleCode || '',
        colorName: rollQr.fabricColor || '',
        colorCode: rollQr.colorCode || '',
        length: Number.isFinite(Number(rollQr.lengthM)) ? Number(rollQr.lengthM).toFixed(2) : '',
        weight: Number.isFinite(Number(rollQr.weightKg)) ? Number(rollQr.weightKg).toFixed(2) : '',
        rawQrPayload: raw,
        rawBarcodePayload: rollQr.barcode || '',
      });
      if (stock ? rejectDuplicateStockScan(lineId, stock, rollQr.barcode || raw) : rejectDuplicateInvoiceScan(incoming, lineId)) {
        return;
      }
      setItems((prev) =>
        prev.map((line) => {
          if (line.id !== lineId) return sanitizeInvoiceFormItemBarcode(line);
          return sanitizeInvoiceFormItemBarcode({
                ...line,
                supplierBarcode: rollQr.barcode || (shouldReplaceScannedField(line.supplierBarcode, raw) ? '' : line.supplierBarcode),
                internalRollId: rollQr.rollId || line.internalRollId,
                rollNo: line.rollNo || rollQr.lot || line.rollNo,
                materialName: shouldReplaceScannedField(line.materialName, raw)
                  ? (rollQr.fabricName || rollQr.articleCode || line.materialName)
                  : line.materialName,
                dsamNumber: shouldReplaceScannedField(line.dsamNumber, raw)
                  ? (rollQr.articleCode || line.dsamNumber)
                  : line.dsamNumber,
                colorName: shouldReplaceScannedField(line.colorName, raw)
                  ? (rollQr.fabricColor || line.colorName)
                  : line.colorName,
                colorCode: shouldReplaceScannedField(line.colorCode, raw)
                  ? (rollQr.colorCode || line.colorCode)
                  : line.colorCode,
                length:
                  !line.length.trim() && Number.isFinite(Number(rollQr.lengthM))
                    ? Number(rollQr.lengthM).toFixed(2)
                    : line.length,
                weight:
                  !line.weight.trim() && Number.isFinite(Number(rollQr.weightKg))
                    ? Number(rollQr.weightKg).toFixed(2)
                    : line.weight,
                widthCm:
                  !line.widthCm.trim() && Number.isFinite(Number(rollQr.widthCm))
                    ? String(Number(rollQr.widthCm))
                    : line.widthCm,
                gsm:
                  !line.gsm.trim() && Number.isFinite(Number(rollQr.gsm))
                    ? String(Number(rollQr.gsm))
                    : line.gsm,
                rawQrPayload: raw,
              });
        }),
      );
      if (stock) applyStockToLine(lineId, stock);
      setLatestScannedLineId(lineId);
      ensureTrailingEmptyLine(lineId);
      window.setTimeout(() => focusNextRowFirstField(rowEl || null), 60);
      return;
    }

    if (raw.includes('|')) {
      if (isCompleteSupplierQrPayload(raw)) {
        const parsed = parseSupplierLabelQr(raw);
        const applied = applyParsedScanToLine(lineId, parsed);
        if (applied) {
          ensureTrailingEmptyLine(lineId);
          window.setTimeout(() => focusNextRowFirstField(rowEl || null), 60);
        }
        return;
      }
      showToast({ type: 'warning', message: t('scanBox.unsupportedQr') });
      return;
    }

    const isYarnLine = isYarnMode;

    if (isLikelyIdentityBarcodePayload(raw)) {
      const stock = isYarnLine
        ? await lookupYarnLotFromAnywhere(raw)
        : await lookupStockFromAnywhere(raw, { barcodeColumnOnly: true });
      if (stock ? rejectDuplicateStockScan(lineId, stock, raw) : rejectDuplicateInvoiceScan({ ...emptyItem(), id: lineId, supplierBarcode: raw, rawBarcodePayload: raw }, lineId)) {
        return;
      }
      if (isSales && !stock) {
        notifySalesBarcodeLookupMiss(raw);
        return;
      }
      setItems((prev) =>
        prev.map((line) =>
          line.id === lineId
            ? sanitizeInvoiceFormItemBarcode({ ...line, supplierBarcode: raw, rawBarcodePayload: raw })
            : sanitizeInvoiceFormItemBarcode(line),
        ),
      );
      if (stock) {
        if (isYarnLine) applyYarnStockToLine(lineId, stock as YarnLotDto);
        else applyStockToLine(lineId, stock as FabricRollDto);
      }
      setLatestScannedLineId(lineId);
      ensureTrailingEmptyLine(lineId);
      window.setTimeout(() => focusNextRowFirstField(rowEl || null), 60);
      return;
    }

    // Last-chance fallback: even if our heuristics didn't classify this as a
    // "likely barcode" payload, try a server lookup anyway. This protects
    // against shorter scanner outputs (e.g. 4-digit internal codes) that
    // `isLikelyIdentityBarcodePayload` may otherwise reject.
    const fallback = isYarnLine
      ? await lookupYarnLotFromAnywhere(raw)
      : await lookupStockFromAnywhere(raw, { barcodeColumnOnly: true });
    if (fallback) {
      if (rejectDuplicateStockScan(lineId, fallback, raw)) return;
      if (isYarnLine) applyYarnStockToLine(lineId, fallback as YarnLotDto);
      else applyStockToLine(lineId, fallback as FabricRollDto);
      setLatestScannedLineId(lineId);
      ensureTrailingEmptyLine(lineId);
      window.setTimeout(() => focusNextRowFirstField(rowEl || null), 60);
      return;
    }
    if (isSales) {
      notifySalesBarcodeLookupMiss(raw);
    }
  };

  /** قواعد الإدخال الجماعي = نفس قواعد الإدخال الفردي (isRollApplicableToSalesInvoice وغيرها) + منع حجز مسودة أخرى. */
  const bulkRules: BulkRules = {
    reject: (roll) => {
      if (!isRollApplicableToSalesInvoice(roll)) return ROLL_STATUS_REASON[String(roll.status)] ?? `غير متاح (${roll.status})`;
      if (isMixedFabric) {
        const sale = resolveRollSaleUnit({ itemUnit: roll.item_unit, entryBasis: roll.entry_basis, lengthM: roll.length_m, actualWeightKg: roll.actual_weight_kg, calculatedWeightKg: roll.calculated_weight_kg });
        if (sale.blocked) return sale.warning;
      } else if (roll.entry_basis === 'WEIGHT' && (invoiceUnitMode !== 'kg' || isYarnMode)) return 'توب مُدخل بالكيلو: غيّر وحدة الفاتورة إلى «كيلو — قماش»';
      const draftId = String(roll.draft_sales_invoice_id ?? '').trim();
      if (draftId && draftId !== String(routeInvoiceId ?? '')) return `محجوز في مسودة فاتورة ${roll.draft_sales_invoice_no ?? ''}`.trim();
      return null;
    },
    note: (roll) => (roll.status === 'RESERVED' ? 'محجوز (طلبية)' : rollNeedsLengthCompletionFromInvoice(roll) ? 'الطول يُستكمل في الفاتورة' : ''),
    alreadyInDocument: (roll) => items.some((line) => incomingStockConflictsWithLine(line, -1, roll as unknown as Record<string, unknown>)),
  };

  const CARTELA_SALE_REJECT_MSG = 'هذا باركود كارتيلة للاستعلام والعهد فقط — يرجى مسح باركود التوب للبيع';
  const isCartelaBarcode = (raw: string) => /^(?:CT|KC|CRT)/i.test(raw.trim()) || /^\d{4}-[A-Z0-9]+(?:-[A-Z0-9]+)+$/i.test(raw.trim()) || /^CLX-/i.test(raw.trim());

  /** تحقق قبل قبول قراءة الكاميرا في سطر الفاتورة: القبول الأخضر لا يظهر إلا لتوب مقبول فعلاً في هذه العملية. */
  const verifyLineScan = async (code: string): Promise<{ ok: boolean; message?: string; meters?: number }> => {
    if (!isSales) return { ok: true };
    const raw = normalizeScannedPayload(code);
    const key = parseRollIdentityQrPayload(raw)?.barcode || raw;
    if (isCartelaBarcode(key)) return { ok: false, message: CARTELA_SALE_REJECT_MSG };
    try {
      const roll = (await bulkLookupRolls([key]))[0];
      if (!roll) return { ok: false, message: 'غير موجود في النظام' };
      if (bulkRules.alreadyInDocument(roll)) return { ok: false, message: 'موجود مسبقاً في الفاتورة' };
      const why = bulkRules.reject(roll);
      if (why) return { ok: false, message: why };
      return { ok: true, meters: Number(roll.length_m) || 0 };
    } catch { return { ok: false, message: 'تعذّر التحقق من الباركود' }; }
  };

  /** يضيف الأتواب الصالحة كسطور مستقلة بنفس منطق الإدخال الفردي — بلا تأكيد ولا قيد مالي (تبقى مسودة). */
  const addBulkRolls = (rolls: FabricRollDto[]) => {
    if (!rolls.length) return;
    const stamp = Date.now() + 5000;
    let added = 0;
    setItems((prev) => {
      const kept = prev.filter((line) => !isEmptyInvoiceItem(line)).map(sanitizeInvoiceFormItemBarcode);
      const next = [...kept];
      rolls.forEach((roll, i) => {
        if (next.some((line) => incomingStockConflictsWithLine(line, -1, roll as unknown as Record<string, unknown>))) return;
        const base: InvoiceFormItem = { ...emptyItem(), id: stamp + i, unit: invoiceUnitMode, supplierBarcode: roll.barcode, rawBarcodePayload: roll.barcode };
        next.push(mergeStockIntoLine(base, roll, isMixedFabric));
        added += 1;
      });
      return [...next, { ...emptyItem(), unit: invoiceUnitMode }];
    });
    setApiRolls((prev) => {
      const have = new Set(prev.map((r) => r.id));
      return [...rolls.filter((r) => !have.has(r.id)), ...prev];
    });
    setLatestScannedLineId(stamp + rolls.length - 1);
    setScanMessage(`أُضيف ${rolls.length} توب بالإدخال الجماعي.`);
    showToast({ type: 'success', message: `أُضيف ${rolls.length} توب إلى الفاتورة (مسودة — راجعها قبل الحفظ).` });
    void added;
  };

  // ── شاشة بيع الأقمشة: مسح متتالٍ عبر طابور، والسطر يُنشأ بعد قبول التوب فقط ──

  /** يعيد التوب المطابق لباركوده (أو لرقمه/مرجع المورد إن كان وحيداً)؛ يرمي خطأ عند تعذّر الاتصال كي لا يُعدّ «غير موجود». */
  const findRollForScan = async (code: string, rollId = ''): Promise<FabricRollDto | 'ambiguous' | null> => {
    const lc = code.toLowerCase();
    const local = inventorySource.find((row) => {
      const stock = row as unknown as FabricRollDto;
      if (!isFabricRollStockRow({ ...row })) return false;
      return rollId ? stock.id === rollId : collectRollBarcodeColumnCandidates(stock).includes(lc);
    });
    if (local) return local as unknown as FabricRollDto;
    if (INVOICE_LINE_UUID_RE.test(rollId)) {
      try {
        const { movements: _movements, ...roll } = await getFabricRoll(rollId);
        return roll as FabricRollDto;
      } catch (e) {
        if (!(e instanceof ApiRequestError && e.statusCode === 404)) throw e;
      }
    }
    if (!code || code.length > 80) return null;
    const byBarcode = (await bulkLookupRolls([code]))[0];
    if (byBarcode) return byBarcode;
    const matches = (await listFabricRolls({ search: code, pageSize: 25 })).data
      .filter((roll) => collectRollIdentityCandidates(roll).includes(lc));
    return matches.length > 1 ? 'ambiguous' : matches[0] ?? null;
  };

  const appendScannedLine = (line: InvoiceFormItem, roll?: FabricRollDto) => {
    let id = line.id;
    while (itemsRef.current.some((row) => row.id === id)) id += 1;
    let spareId = id + 1;
    while (itemsRef.current.some((row) => row.id === spareId)) spareId += 1;
    // flushSync: يجب أن يرى المسح التالي في الطابور هذا السطر قبل فحص التكرار
    flushSync(() => {
      setItems((prev) => [
        ...prev.filter((row) => !isEmptyInvoiceItem(row) || row.id === editLineIdRef.current).map(sanitizeInvoiceFormItemBarcode),
        { ...line, id },
        // جدول الشراء يُكتب فيه مباشرة، فيبقى سطر فارغ جاهز في آخره
        ...(isSales ? [] : [{ ...emptyItem(), id: spareId }]),
      ]);
      if (roll) setApiRolls((prev) => (prev.some((r) => r.id === roll.id) ? prev : [roll, ...prev]));
      setLatestScannedLineId(id);
    });
  };

  const processSalesScan = async (rawValue: string): Promise<ScanOutcome> => {
    const raw = normalizeScannedPayload(rawValue);
    if (!raw) return { ok: false, message: '' };
    const refuse = (message: string): ScanOutcome => {
      playWarningBeep();
      return { ok: false, message };
    };
    const accept = (line: InvoiceFormItem, barcode: string, notes: string[] = []): ScanOutcome => ({
      ok: true,
      meters: line.unit === 'meter' ? numberValue(line.length) : 0,
      message: [
        t('entry.scanAdded', {
          barcode,
          name: [line.materialName, line.dsamNumber].filter(Boolean).join(' '),
          qty: numberValue(line.length).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
          unit: t(line.unit === 'kg' ? 'entry.unitKgShort' : 'entry.unitMeterShort'),
        }),
        ...notes.filter(Boolean),
      ].join('. '),
    });

    const rollQr = parseRollIdentityQrPayload(raw);
    const barcode = rollQr ? rollQr.barcode || rollQr.rollId : raw;
    if (savingRef.current) return refuse(t('entry.scanWhileSaving', { barcode }));
    if (!rollEntryRef.current) return refuse(t('entry.scanModeChanged', { barcode }));
    if (isCartelaBarcode(barcode)) return refuse(t('entry.scanCartela', { barcode }));

    // QR مورد كامل: سطر من بيانات الملصق نفسها كما كان
    if (!rollQr && raw.includes('|')) {
      if (!isCompleteSupplierQrPayload(raw)) return refuse(t('entry.scanUnsupported'));
      const parsed = parseSupplierLabelQr(raw);
      const line = sanitizeInvoiceFormItemBarcode({ ...emptyItem(), ...supplierLabelLineFields(parsed, nextInternalRollId()) });
      const label = parsed.supplierBarcode || parsed.itemName || parsed.articleCode;
      const key = buildInvoiceScanDuplicateKey(line);
      const duplicate = !key.startsWith('i:') && itemsRef.current.some((row) =>
        !isEmptyInvoiceItem(row) && buildInvoiceScanDuplicateKey(sanitizeInvoiceFormItemBarcode(row)) === key);
      if (duplicate) return refuse(t('entry.scanDuplicate', { barcode: label }));
      appendScannedLine(line);
      return accept(line, label);
    }

    let roll = await findRollForScan(rollQr ? '' : raw, rollQr?.rollId);
    if (!roll && rollQr?.barcode) roll = await findRollForScan(rollQr.barcode);
    if (roll === 'ambiguous') return refuse(t('entry.scanAmbiguous', { barcode }));
    if (!isSales) {
      // الشراء: الباركود غير الموجود توب جديد يُكمل الموظف بياناته، والموجود يعبّئ السطر ببياناته كما كان
      if (!rollEntryRef.current) return refuse(t('entry.scanModeChanged', { barcode }));
      const line = sanitizeInvoiceFormItemBarcode({ ...emptyItem(), ...(rollQr ? rollQrLineFields(rollQr, raw) : { supplierBarcode: raw, rawBarcodePayload: raw }) });
      const lineKey = buildInvoiceScanDuplicateKey(line);
      if (itemsRef.current.some((row) => !isEmptyInvoiceItem(row) && (
        roll
          ? incomingStockConflictsWithLine(row, -1, roll as unknown as Record<string, unknown>, barcode)
          : !lineKey.startsWith('i:') && buildInvoiceScanDuplicateKey(sanitizeInvoiceFormItemBarcode(row)) === lineKey
      ))) return refuse(t('entry.scanDuplicate', { barcode }));
      const filled = roll ? mergeStockIntoLine(line, roll, false) : line;
      appendScannedLine(filled, roll ?? undefined);
      return numberValue(filled.length) > 0
        ? accept(filled, barcode)
        : { ok: true, meters: 0, message: t('entry.scanAddedNew', { barcode }) };
    }
    if (!roll) return refuse(t('entry.scanNotFound', { barcode }));
    // توب المتر لا يدخل شاشة الخيط إن تبدّل نوع البيع أثناء التحقق
    if (!mixedFabricRef.current) return refuse(t('entry.scanModeChanged', { barcode }));
    const stock = roll as unknown as Record<string, unknown>;
    if (itemsRef.current.some((row) => incomingStockConflictsWithLine(row, -1, stock, barcode))) {
      return refuse(t('entry.scanDuplicate', { barcode }));
    }
    const reason = bulkRules.reject(roll);
    if (reason) return refuse(t('entry.scanRejected', { barcode, reason }));

    const base = rollQr ? rollQrLineFields(rollQr, raw) : { supplierBarcode: raw, rawBarcodePayload: raw };
    const line = mergeStockIntoLine(sanitizeInvoiceFormItemBarcode({ ...emptyItem(), ...base }), roll, true);
    appendScannedLine(line, roll);
    const sale = resolveRollSaleUnit({ itemUnit: roll.item_unit, entryBasis: roll.entry_basis, lengthM: roll.length_m, actualWeightKg: roll.actual_weight_kg, calculatedWeightKg: roll.calculated_weight_kg });
    return accept(line, barcode, [
      sale.unit === 'kg' ? sale.warning ?? '' : '',
      line.unit === 'meter' && rollNeedsLengthCompletionFromInvoice(roll) ? t('toast.rollNeedsLength') : '',
    ]);
  };

  const salesScan = useScanQueue(processSalesScan, (raw) => t('entry.scanConnection', { barcode: raw }));

  const closeLineEditor = () => {
    // يُثبَّت الحقل المفتوح قبل الإغلاق (إكمال الطول/الوزن يحدث عند مغادرة الحقل)
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    const closedId = editLineIdRef.current;
    setEditLineId(null);
    setMaterialSuggest(null);
    if (isSales) setItems((prev) => prev.filter((row) => row.id !== closedId || !isEmptyInvoiceItem(row)));
    if (scanFieldUsedRef.current || window.matchMedia('(pointer: fine)').matches) {
      window.setTimeout(() => salesScanInputRef.current?.focus(), 0);
    }
  };

  const addManualLine = () => {
    // سطر الشراء الفارغ في آخر الجدول هو نفسه السطر اليدوي التالي
    const spare = isSales ? undefined : items.find((row) => isEmptyInvoiceItem(row));
    const line = spare ?? emptyItem();
    if (inlineRollEntry) {
      if (!spare) setItems((prev) => [...prev, line]);
      window.setTimeout(() => {
        const row = document.querySelector<HTMLElement>(`[data-row-id="${line.id}"]`);
        focusAndSelect(row ? collectInvoiceLineNavInputs(row)[0] : null);
      }, 0);
      return;
    }
    setItems((prev) => [...prev.filter((row) => !isEmptyInvoiceItem(row)), line]);
    setEditLineId(line.id);
  };

  /** توب مرفوض (تعارض وحدة/غير متاح): يُمسح الباركود من السطر الفارغ ويبقى التنبيه ظاهراً. */
  const clearRejectedScanLine = (lineId: number) =>
    setItems((prev) => prev.map((it) => (it.id === lineId && !it.materialName.trim() ? { ...it, supplierBarcode: '', printBarcode: '', rawBarcodePayload: '', rollNo: '' } : it)));

  const handleDedicatedScanSubmit = async (value = scanInput) => {
    const raw = normalizeScannedPayload(value);
    if (!raw) return;

    if (isSales && isCartelaBarcode(raw)) {
      setScanMessage(CARTELA_SALE_REJECT_MSG);
      showToast({ type: 'warning', message: CARTELA_SALE_REJECT_MSG });
      setScanInput('');
      return;
    }

    if (parseRollIdentityQrPayload(raw) || isCompleteSupplierQrPayload(raw)) {
      const targetLine = items.find((line) => !line.materialName.trim()) || items[items.length - 1];
      if (!targetLine) return;
      const rollIdentityQr = parseRollIdentityQrPayload(raw);
      const applied = await handleScannedValueOnMaterialField(targetLine.id, raw);
      if (applied) setScanMessage(t('scanBox.qrParsedSuccess'));
      else {
        if (isSales && rollIdentityQr) setScanMessage(t('scanBox.salesRollUnavailable'));
        clearRejectedScanLine(targetLine.id);
      }
      setScanInput('');
      return;
    }

    if (isLikelyIdentityBarcodePayload(raw)) {
      const targetLine = items.find((line) => !line.materialName.trim()) || items[items.length - 1];
      if (!targetLine) return;
      const applied = await handleScannedValueOnMaterialField(targetLine.id, raw);
      if (applied) {
        setScanMessage(t('scanBox.barcodeParsedSuccess'));
      } else {
        clearRejectedScanLine(targetLine.id);
        setScanMessage(
          isSales
            ? t('scanBox.salesRollNotFound')
            : t('scanBox.purchaseRollNotFound'),
        );
      }
      setScanInput('');
      return;
    }

    setScanMessage(t('scanBox.unparsable'));
  };

  const groupText = (value: string) => value.trim() || t('misc.unknown');
  // مجموعة التسعير = خامة + دسان + وحدة + سعر: التعديل يمسّ أسطر المجموعة نفسها فقط ولا يدمج مجموعات بوحدة أو سعر مختلف.
  const updateGroupPrice = (materialName: string, designCode: string, unit: 'meter' | 'kg', pricePerUnit: number, price: string) => {
    setItems((prev) =>
      prev.map((item) =>
        sanitizeInvoiceFormItemBarcode(
          groupText(item.materialName) === materialName && groupText(item.dsamNumber) === designCode &&
          (item.unit === 'kg' ? 'kg' : 'meter') === unit && Math.max(0, numberValue(item.price)) === pricePerUnit
            ? { ...item, price }
            : item,
        ),
      ),
    );
  };

  const SALES_METER_PRICE_MSG =
    invoiceUnitMode === 'kg'
      ? t('validation.kgPriceRequired')
      : t('validation.meterPriceRequired');

  const handleImportCustomerOrder = async (override?: string) => {
    const orderNo = (override ?? importOrderInput).trim();
    if (!orderNo) {
      showToast({ type: 'warning', message: t('orderImport.emptyInput') });
      return;
    }
    setImportOrderBusy(true);
    try {
      const data = await fetchCustomerOrderImportPreview(orderNo);
      if (partyId && partyId !== data.customerId) {
        showToast({
          type: 'error',
          message: t('orderImport.customerMismatch'),
        });
        return;
      }
      if (!partyId) setPartyId(data.customerId);
      const whs =
        apiWarehouses.length > 0 ? apiWarehouses : await listWarehouses({ status: 'active' });
      if (apiWarehouses.length === 0) setApiWarehouses(whs);
      if (data.warehouse) {
        setWarehouse(resolveWarehouseIdFromStored(null, data.warehouse, whs));
      }
      if (data.currency) setCurrency(data.currency);
      setCustomerOrderId(data.orderId);
      setLinkedOrderNumber(displayCustomerOrderNumber(data.orderNumber));

      const importedLines: InvoiceFormItem[] = data.lines.map((line) => ({
        ...emptyItem(),
        materialName: line.materialName || '',
        dsamNumber: line.dsamNumber || '',
        rollNo: line.rollNo || (line.rollCount ? String(line.rollCount) : ''),
        colorCode: line.colorCode || '',
        colorName: line.colorName || '',
        length: line.remainingMeters > 0 ? String(line.remainingMeters) : '',
        widthCm: line.widthCm != null ? String(line.widthCm) : '',
        gsm: line.gsm != null ? String(line.gsm) : '',
        weight: line.weight != null ? String(line.weight) : '',
        price: '',
        orderReferencePrice: line.price,
        note: line.note || '',
        supplierBarcode: line.referenceBarcode || '',
        customerOrderLineId: line.orderLineId,
      }));

      setItems((prev) => {
        const meaningful = prev.filter((row) => !isEmptyInvoiceItem(row));
        if (!meaningful.length) {
          return importedLines.length ? importedLines : [emptyItem()];
        }
        return [...meaningful, ...importedLines];
      });

      showToast({
        type: 'success',
        message: t('orderImport.success', { count: importedLines.length, orderNo: displayCustomerOrderNumber(data.orderNumber) }),
      });
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof ApiRequestError ? e.message : t('orderImport.failed'),
      });
    } finally {
      setImportOrderBusy(false);
    }
  };

  // فتح مسودة فاتورة مبيعات من شاشة الطلبيات: /invoices/sales/new?fromOrder=<رقم الطلبية> (يستورد بنود المتبقي؛ يبقى مسودة حتى الحفظ)
  const fromOrderDone = useRef(false);
  useEffect(() => {
    if (fromOrderDone.current || !isSales || routeInvoiceId) return;
    const q = new URLSearchParams(location.search).get('fromOrder')?.replace(/\D/g, '');
    if (!q) return;
    fromOrderDone.current = true;
    setImportOrderInput(q);
    void handleImportCustomerOrder(q);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSales, routeInvoiceId, location.search]);

  const blockSalesSaveWithoutMeterPrice = (): boolean => {
    if (!isSales) return false;
    const missingLine = activeItems.some((item) => Boolean(getItemError(item, 'price')));
    const missingGroup = summary.groups.some((group) => group.totalMeters > 1e-6 && group.pricePerMeter <= 0);
    if (!missingLine && !missingGroup) return false;
    playWarningBeep();
    showToast({ type: 'warning', message: SALES_METER_PRICE_MSG });
    return true;
  };

  const getItemError = (item: InvoiceFormItem, field: 'length' | 'weight' | 'price') => {
    const value = numberValue(item[field]);
    if (field === 'length' && value <= 0) {
      return item.unit === 'kg' ? t('validation.weightRequired') : t('validation.lengthRequired');
    }
    if (field === 'price') {
      if (value < 0) return t('validation.priceNegative');
      if (isSales && value <= 0) return t('validation.salesPriceRequired');
    }
    if (field === 'weight' && value < 0) return t('validation.weightNegative');
    return '';
  };

  const warnIfDuplicateLine = (lineId: number) => {
    const line = items.find((x) => x.id === lineId);
    if (!line) return;
    const hasStrongIdentity =
      Boolean(line.supplierBarcode.trim()) ||
      Boolean(line.internalRollId.trim()) ||
      Boolean(line.rollNo.trim()) ||
      (Boolean(line.materialName.trim()) && Boolean(line.dsamNumber.trim()) && Boolean(line.colorName.trim()));
    if (!hasStrongIdentity) return;

    const keys = items
      .filter((x) => !isEmptyInvoiceItem(x))
      .map((x) => ({ id: x.id, key: buildInvoiceSaveDuplicateKey(x, warehouse) }));
    const current = keys.find((k) => k.id === lineId);
    if (!current) return;
    const count = keys.reduce((acc, k) => (k.key === current.key ? acc + 1 : acc), 0);
    if (count <= 1) return;

    playWarningBeep();
    showToast({
      type: 'warning',
      message: t('toast.duplicateLineWarning'),
    });
  };

  // موظف بصلاحيات مخصّصة بلا «تسعير/اعتماد»: فاتورة أولية (عميل + بضاعة) تُحفظ مسودة ويسعّرها ويرحّلها المحاسب.
  const [permUser, setPermUser] = useState<AuthUser | null>(null);
  useEffect(() => { void fetchMe().then(setPermUser).catch(() => setPermUser(null)); }, []);
  // بيع وشراء: من لا يملك التسعير (محاسب/مدير أو «تسعير» بالمصفوفة) يحفظ مسودة بلا أسعار تظهر للمحاسب بإشعار.
  const canPostInvoice = canPriceUser(permUser, isSales ? 'sales.invoices' : 'purchases.invoices');
  // تعديل فاتورة محفوظة: مباشر لمن يملكه، وإلا بإذن المسؤول (طلب عبر الدردشة، يُستهلك مرة واحدة).
  const editDirect = canEditDirectUser(permUser, isSales ? 'sales.invoices' : 'purchases.invoices');
  const [editGrantOk, setEditGrantOk] = useState(false);
  const editGated = Boolean(editInvoiceId) && Boolean(permUser) && !editDirect && !editGrantOk;
  editGatedRef.current = editGated;
  const activeItems = items.filter((item) => !isEmptyInvoiceItem(item));
  const hasHardValidationErrors = activeItems.some(
    (item) => getItemError(item, 'length') || getItemError(item, 'weight'),
  );
  const hasPriceValidationErrors = isSales && activeItems.some((item) => Boolean(getItemError(item, 'price')));
  const hasValidationErrors = hasHardValidationErrors || hasPriceValidationErrors;

  const mergeRollIntoApiRolls = (r: FabricRollDto) => {
    setApiRolls((prev) => {
      const i = prev.findIndex((x) => x.id === r.id);
      if (i === -1) return [...prev, r];
      const n = [...prev];
      n[i] = { ...n[i], ...r };
      return n;
    });
  };

  async function syncMissingRollPhysicalFromInvoiceLine(
    item: InvoiceFormItem,
    rolls: FabricRollDto[],
    mergeRoll: (r: FabricRollDto) => void,
    opts: {
      field: 'length' | 'weight' | 'both';
      lengthInput?: string;
      weightInput?: string;
      toastOnSuccess: boolean;
      toastOnError: boolean;
    },
  ): Promise<'applied' | 'noop' | 'error'> {
    // Confirmed sales edits use the server-side inventory snapshot and safe
    // restore/repost transaction. They must never enter the missing-fields
    // completion flow, because sold rolls legitimately have length_m = 0.
    if (!isSales || salesConfirmedEdit) return 'noop';
    // سطر بالكيلو ضمن فاتورة الأقمشة: الكمية المدخلة وزن؛ لا تُكتب أبداً كطول للتوب.
    if (item.unit === 'kg' && isMixedFabric) {
      if (opts.field === 'weight') return 'noop';
      opts = { ...opts, field: 'weight', weightInput: opts.lengthInput ?? item.length, lengthInput: undefined };
    }
    const rollId = String(item.internalRollId || '').trim();
    if (!INVOICE_LINE_UUID_RE.test(rollId)) return 'noop';

    let roll = rolls.find((r) => r.id === rollId);
    let effectiveRollId = rollId;
    if (!roll) {
      try {
        const full = await getFabricRoll(rollId);
        const { movements: _mov, ...rest } = full as FabricRollDto & { movements?: unknown[] };
        roll = rest;
        mergeRoll(rest);
      } catch {
        const tokens = [item.supplierBarcode, item.printBarcode, item.rawBarcodePayload, item.rollNo]
          .map((v) => String(v ?? '').trim())
          .filter(Boolean);
        for (const token of tokens) {
          const remote = await lookupStockFromAnywhere(token, { barcodeColumnOnly: true });
          if (remote?.id) {
            roll = remote;
            effectiveRollId = remote.id;
            mergeRoll(remote);
            setItems((prev) =>
              prev.map((line) => (line.id === item.id ? { ...line, internalRollId: remote.id } : line)),
            );
            break;
          }
        }
        if (!roll) {
          setItems((prev) =>
            prev.map((line) => (line.id === item.id ? { ...line, internalRollId: '' } : line)),
          );
          if (opts.toastOnError) {
            showToast({ type: 'error', message: t('toast.rollUpdateFailed') });
          }
          return opts.toastOnError ? 'error' : 'noop';
        }
      }
    }

    if (item.unit === 'kg' && isMixedFabric && roll.entry_basis === 'WEIGHT') return 'noop';
    const lenStr = opts.lengthInput ?? item.length;
    const wStr = opts.weightInput ?? item.weight;
    const lenVal = Number(String(lenStr).replace(',', '.'));
    const wVal = Number(String(wStr).replace(',', '.'));

    const payload: { lengthMeters?: number; weightKg?: number } = {};
    if (
      (opts.field === 'length' || opts.field === 'both') &&
      invoiceRollLengthMissingInInventory(roll.length_m) &&
      Number.isFinite(lenVal) &&
      lenVal > 0
    ) {
      payload.lengthMeters = lenVal;
    }
    if (
      (opts.field === 'weight' || opts.field === 'both') &&
      invoiceRollActualWeightMissingInInventory(roll.actual_weight_kg) &&
      Number.isFinite(wVal) &&
      wVal > 0
    ) {
      payload.weightKg = wVal;
    }
    if (Object.keys(payload).length === 0) return 'noop';

    if (rollPatchInFlightRef.current.has(effectiveRollId)) return 'noop';
    rollPatchInFlightRef.current.add(effectiveRollId);
    try {
      const result = await completeMissingRollFields(effectiveRollId, payload);
      mergeRoll(result.data);
      if (result.applied && opts.toastOnSuccess) {
        showToast({
          type: 'success',
          message: result.message || t('toast.rollUpdateSuccess'),
        });
      }
      return result.applied ? 'applied' : 'noop';
    } catch (e) {
      if (opts.toastOnError) {
        const msg =
          e instanceof ApiRequestError ? e.message : t('toast.rollUpdateFailed');
        showToast({ type: 'error', message: msg });
      }
      return 'error';
    } finally {
      rollPatchInFlightRef.current.delete(effectiveRollId);
    }
  }

  const advanceInvoiceLineFocusFrom = (target: HTMLInputElement | null, item: InvoiceFormItem) => {
    if (!target || !target.isConnected) return;
    const row = target.closest('[data-invoice-item-row]') as HTMLElement | null;
    if (!row) return;

    const inputs = collectInvoiceLineNavInputs(row);
    const idx = inputs.indexOf(target);
    if (idx === -1) return;

    if (idx < inputs.length - 1) {
      focusAndSelect(inputs[idx + 1]);
      return;
    }

    if (isRollEntry && !row.closest('tbody')) {
      closeLineEditor();
      return;
    }

    if (summaryOpen) {
      const pricePm = numberValue(item.price);
      const gr = summary.groups.find(
        (g) =>
          groupText(item.materialName) === g.materialName &&
          groupText(item.dsamNumber) === g.designCode &&
          Math.abs(g.pricePerMeter - pricePm) < 1e-4,
      );
      if (gr) {
        const priceEl = Array.from(document.querySelectorAll<HTMLInputElement>('input[data-invoice-summary-price]')).find(
          (inp) => inp.dataset.summaryMaterial === gr.materialName && inp.dataset.summaryDesign === gr.designCode,
        );
        if (priceEl && priceEl.offsetParent !== null) {
          focusAndSelect(priceEl);
          return;
        }
      }
    }

    const tbody = row.closest('tbody');
    if (!tbody) return;
    const allRows = Array.from(tbody.querySelectorAll<HTMLElement>('[data-invoice-item-row]'));
    const rowIdx = allRows.indexOf(row);
    const nextRow = allRows[rowIdx + 1];
    if (nextRow) {
      const nextInputs = collectInvoiceLineNavInputs(nextRow);
      if (nextInputs[0]) {
        focusAndSelect(nextInputs[0]);
        return;
      }
    }

    handleAddItem();
    window.setTimeout(() => {
      const table = tbody.closest('table');
      const lastRow = table?.querySelector('tbody tr[data-invoice-item-row]:last-child') as HTMLElement | null;
      const first = lastRow ? collectInvoiceLineNavInputs(lastRow)[0] : null;
      focusAndSelect(first);
    }, 50);
  };

  const advanceInvoiceLineFocus = (e: KeyboardEvent<HTMLInputElement>, item: InvoiceFormItem) => {
    e.preventDefault();
    advanceInvoiceLineFocusFrom(e.currentTarget, item);
  };

  const handleInvoiceLineEnter = (e: KeyboardEvent<HTMLInputElement>, item: InvoiceFormItem) => {
    if (e.key !== 'Enter') return;
    if (e.nativeEvent.isComposing) return;
    if (e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;

    const target = e.currentTarget;
    const row = target.closest('[data-invoice-item-row]') as HTMLElement | null;
    if (!row) return;

    const inputs = collectInvoiceLineNavInputs(row);
    const idx = inputs.indexOf(target);
    if (idx === -1) return;

    if (isSales && idx === 5) {
      e.preventDefault();
      const inputEl = e.currentTarget;
      void (async () => {
        await syncMissingRollPhysicalFromInvoiceLine(item, apiRolls, mergeRollIntoApiRolls, {
          field: 'length',
          lengthInput: inputEl.value,
          toastOnSuccess: true,
          toastOnError: true,
        });
        advanceInvoiceLineFocusFrom(inputEl, item);
      })();
      return;
    }

    if (isSales && idx === 6) {
      e.preventDefault();
      const inputEl = e.currentTarget;
      void (async () => {
        await syncMissingRollPhysicalFromInvoiceLine(item, apiRolls, mergeRollIntoApiRolls, {
          field: 'weight',
          weightInput: inputEl.value,
          toastOnSuccess: true,
          toastOnError: true,
        });
        advanceInvoiceLineFocusFrom(inputEl, item);
      })();
      return;
    }

    advanceInvoiceLineFocus(e, item);
  };

  const totalAmount = summary.totals.totalAmount;
  const headerDiscountTotal = computeDiscountTotal(totalAmount, discountMode, numberValue(discount));
  const headerTaxTotal = computeTaxTotal(totalAmount, headerDiscountTotal, taxMode, numberValue(taxValue));
  const finalTotalAmount = Math.max(0, totalAmount - headerDiscountTotal + headerTaxTotal);

  const handleSave = async (status: 'draft' | 'final') => {
    if (editBlocked || draftLoading || editGatedRef.current) return;
    if (!activeItems.length) return;
    // السعر مطلوب عند الترحيل فقط؛ المسودة (عميل + بضاعة) تُحفظ بلا سعر ليسعّرها المحاسب.
    if (status === 'final' && blockSalesSaveWithoutMeterPrice()) return;
    if (hasHardValidationErrors || (status === 'final' && hasPriceValidationErrors)) {
      const blockedItem = activeItems.find(
        (item) => getItemError(item, 'length') || getItemError(item, 'price') || getItemError(item, 'weight'),
      );
      if (blockedItem) {
        const message =
          getItemError(blockedItem, 'length') ||
          getItemError(blockedItem, 'price') ||
          getItemError(blockedItem, 'weight');
        playWarningBeep();
        showToast({ type: 'warning', message });
      }
      return;
    }

    const uuidRe =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    const dupSaveKeys = activeItems.map((i) => buildInvoiceSaveDuplicateKey(i, warehouse));
    const seenSave = new Set<string>();
    for (const k of dupSaveKeys) {
      if (seenSave.has(k)) {
        playWarningBeep();
        showToast({
          type: 'warning',
          message:
            t('validation.duplicateLinesBlock'),
        });
        return;
      }
      seenSave.add(k);
    }

    let salesRollsAcc: FabricRollDto[] | null = null;
    if (isSales) {
      let rollsAcc = [...apiRolls];
      const mergeRollDuringSave = (r: FabricRollDto) => {
        rollsAcc = rollsAcc.some((x) => x.id === r.id)
          ? rollsAcc.map((x) => (x.id === r.id ? { ...x, ...r } : x))
          : [...rollsAcc, r];
        setApiRolls(rollsAcc);
      };
      if (!salesConfirmedEdit) {
        for (const item of activeItems) {
          if (item.unit === 'kg') continue;
          const r = await syncMissingRollPhysicalFromInvoiceLine(
            item,
            rollsAcc,
            mergeRollDuringSave,
            { field: 'both', toastOnSuccess: false, toastOnError: true },
          );
          if (r === 'error') return;
        }
        for (const item of activeItems) {
          if (item.unit === 'kg') continue;
          const rid = String(item.internalRollId || '').trim();
          if (!INVOICE_LINE_UUID_RE.test(rid)) continue;
          const roll = rollsAcc.find((r) => r.id === rid);
          if (!roll) {
            showToast({
              type: 'error',
              message: t('validation.rollDataMissing'),
            });
            return;
          }
          if (numberValue(item.length) > 0 && invoiceRollLengthMissingInInventory(roll.length_m)) {
            showToast({
              type: 'error',
              message: t('validation.rollDataMissing'),
            });
            return;
          }
        }
        if (status === 'final') {
          for (const item of activeItems) {
            if (item.unit === 'kg') continue;
            const rid = String(item.internalRollId || '').trim();
            if (!INVOICE_LINE_UUID_RE.test(rid)) continue;
            const roll = rollsAcc.find((r) => r.id === rid);
            if (!roll) continue;
            const stockLen = Number(roll.length_m);
            const qty = numberValue(item.length);
            if (qty > stockLen + 1e-4) {
              showToast({
                type: 'warning',
                message: t('validation.qtyExceedsRollStock'),
              });
              return;
            }
          }
          for (const item of activeItems) {
            if (item.unit !== 'kg') continue;
            const lotId = String(item.internalRollId || '').trim();
            if (!INVOICE_LINE_UUID_RE.test(lotId)) continue;
            const lot = apiYarnLots.find((l) => l.id === lotId);
            if (!lot) continue;
            const stockKg = getYarnLotWeightKg(lot);
            const qty = numberValue(item.length);
            if (qty > stockKg + 1e-4) {
              showToast({
                type: 'warning',
                message: t('validation.qtyExceedsLotStock'),
              });
              return;
            }
          }
        }
      }
      salesRollsAcc = rollsAcc;
    }

    const lineRound2 = (n: number) => Math.round(n * 100) / 100;

    const resolveSalesFabricRollId = async (item: typeof activeItems[number]): Promise<string | null> => {
      const rollRaw = String(item.internalRollId || '').trim();
      const rolls = salesRollsAcc ?? apiRolls;
      if (uuidRe.test(rollRaw)) {
        if (rolls.some((r) => r.id === rollRaw)) return rollRaw;
        try {
          await getFabricRoll(rollRaw);
          return rollRaw;
        } catch {
          /* stale UUID — resolve via barcode below */
        }
      }
      const tokens = [
        item.supplierBarcode,
        item.printBarcode,
        item.rawBarcodePayload,
        item.rollNo,
        rollRaw,
      ]
        .map((v) => String(v ?? '').trim())
        .filter(Boolean);
      for (const token of tokens) {
        const lc = token.toLowerCase();
        const match = rolls.find(
          (r) =>
            r.id === rollRaw
            || String(r.barcode ?? '').trim().toLowerCase() === lc
            || String(r.roll_no ?? '').trim().toLowerCase() === lc
            || String(r.supplier_roll_ref ?? '').trim().toLowerCase() === lc,
        );
        if (match?.id) return match.id;
        const remote = await lookupStockFromAnywhere(token, { barcodeColumnOnly: true });
        if (remote?.id) return remote.id;
      }
      return null;
    };

    const apiLines = await Promise.all(activeItems.map(async (item, index) => {
      // "قماش بالكيلو" (unit='kg' بدون وضع الخيوط) يُحَل كثوب حقيقي بالضبط كما
      // يحدث بالمتر — فقط الخيوط الفعلية (isYarnMode) تذهب لمسار دفعة الخيط.
      const isYarnLine = item.unit === 'kg' && isYarnMode;
      const isFabricKgLine = item.unit === 'kg' && !isYarnMode;
      const fabricRollId = isYarnLine ? null : isSales ? await resolveSalesFabricRollId(item) : (() => {
        const rollRaw = String(item.internalRollId || '').trim();
        return uuidRe.test(rollRaw) ? rollRaw : null;
      })();
      const yarnLotId = isYarnLine && isSales
        ? await (async () => {
            const raw = String(item.internalRollId || '').trim();
            if (!uuidRe.test(raw)) return null;
            // لا نرسل internalRollId كـ yarnLotId بثقة عمياء — قد يكون فعلياً
            // معرّف توب (fabric_rolls.id) إن أخطأ مسار مسح الباركود (الحالة
            // التي أدّت فعلاً لفشل الحفظ بقيد مفتاح أجنبي). نتحقّق أنه ينتمي
            // فعلاً لدفعة خيط قبل إرساله.
            if (apiYarnLots.some((lot) => lot.id === raw)) return raw;
            try {
              const lot = await getYarnLot(raw);
              return lot?.id === raw ? raw : null;
            } catch {
              return null;
            }
          })()
        : null;
      const quantity = numberValue(item.length);
      const unitPrice = Math.max(0, numberValue(item.price));
      const desc =
        [item.materialName, item.dsamNumber, item.colorName].filter((p) => String(p).trim()).join(' · ') ||
        t('misc.lineFallback', { n: index + 1 });
      return {
        fabricRollId,
        yarnLotId,
        description: desc,
        quantity,
        unit: (item.unit === 'kg' ? 'kg' : 'meter') as 'kg' | 'meter',
        commodityType: isFabricKgLine ? ('FABRIC' as const) : isYarnLine ? ('YARN' as const) : undefined,
        unitPrice,
        lineDiscount: 0,
        lineTax: 0,
        lineTotal: lineRound2(quantity * unitPrice),
        customerOrderLineId: item.customerOrderLineId || null,
        metadata: {
          materialName: item.materialName,
          fabricName: item.materialName,
          designCode: item.dsamNumber,
          colorCode: item.colorCode,
          colorName: item.colorName,
          internalRollId: item.internalRollId || undefined,
          fabricRollId: fabricRollId || undefined,
          customerOrderLineId: item.customerOrderLineId || undefined,
          orderReferencePrice:item.orderReferencePrice,
          barcode: meaningfulBarcode(item.supplierBarcode, [item.materialName, item.dsamNumber, item.colorName, item.colorCode]) || '',
          supplierBarcode: meaningfulBarcode(item.supplierBarcode, [item.materialName, item.dsamNumber, item.colorName, item.colorCode]) || '',
          printBarcode: item.printBarcode || printableShortBarcode(item.supplierBarcode) || printableShortBarcode(item.rawBarcodePayload) || '',
          rollNo: item.rollNo,
          rollNumber: item.rollNo,
          weightKg: item.unit === 'kg' ? quantity : Math.max(0, numberValue(item.weight)),
          widthCm: Math.max(0, numberValue(item.widthCm)),
          gsm: Math.max(0, numberValue(item.gsm)),
          rawQrPayload: item.rawQrPayload || undefined,
          rawBarcodePayload: item.rawBarcodePayload || undefined,
        },
      };
    }));

    const persistedSubtotal = lineRound2(
      apiLines.reduce((sum, ln) => sum + lineRound2(ln.quantity * ln.unitPrice), 0),
    );
    const persistedDiscountTotal = computeDiscountTotal(persistedSubtotal, discountMode, numberValue(discount));
    const persistedTaxTotal = computeTaxTotal(persistedSubtotal, persistedDiscountTotal, taxMode, numberValue(taxValue));
    const persistedFinalTotal = lineRound2(Math.max(0, persistedSubtotal - persistedDiscountTotal + persistedTaxTotal));

    const paidAmount = saleType === 'cash' ? persistedFinalTotal : numberValue(paymentAmount);

    if (!partyId || !uuidRe.test(partyId)) {
      showToast({
        type: 'warning',
        message: t('validation.partyRequired'),
      });
      return;
    }

    // فاتورة بيع مرتبطة تقنياً بجدول العملاء فقط — إن كانت الجهة المختارة
    // مورّداً (partyId يشير فعلياً لسجل مورّد) يُنشأ/يُطابَق له سجل عميل
    // تلقائياً أولاً، فيصبح partyId معرّف العميل الفعلي المُستخدَم بالفاتورة.
    let effectivePartyId = partyId;
    if (isSales && selectedParty && (selectedParty as { partyKind?: string }).partyKind === 'supplier') {
      try {
        const matched = await findOrCreateCustomerFromSupplier(partyId);
        effectivePartyId = matched.id;
      } catch (e) {
        showToast({
          type: 'error',
          message: e instanceof ApiRequestError ? e.message : t('party.resolveSupplierFailed'),
        });
        return;
      }
    }

    if (status === 'final' && paidAmount > 0) {
      const uuidReCash =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
      if (uuidReCash.test(partyId) && !cashboxId) {
        showToast({
          type: 'warning',
          message: t('validation.cashboxRequired'),
        });
        return;
      }
    }

    const paymentStatus: 'unpaid' | 'partial' | 'paid' =
      paidAmount <= 0
        ? 'unpaid'
        : paidAmount >= persistedFinalTotal - 1e-4
          ? 'paid'
          : 'partial';

    const partyNameForVoucher =
      (selectedParty as { name?: string; company?: string })?.name ||
      (selectedParty as { company?: string })?.company ||
      t('party.fallbackName');

    const warehouseLabel = warehouseNameById(warehouse, apiWarehouses);

    if (!warehouse || !apiWarehouses.some((w) => w.id === warehouse)) {
      showToast({ type: 'warning', message: t('validation.warehouseRequired') });
      return;
    }

    const currencyCode = String(currency || 'USD').trim().toUpperCase();
    // سعر الصرف مطفأ (غير الدولار): تُسجَّل الفاتورة بعملتها فقط بلا أي معادل بالدولار.
    const noConversion = currencyCode !== 'USD' && !manualRate;
    const rate = currencyCode === 'USD' || noConversion ? 1 : normalizeExchangeRate(exchangeRateToUsd);
    if (!rate) {
      showToast({ type: 'warning', message: t('validation.exchangeRateRequired') });
      return;
    }
    const usdOf = (v: number) => (noConversion ? 0 : round2(convertToUsd(v, rate)));
    const subtotalUsd = usdOf(persistedSubtotal);
    const discountUsd = usdOf(persistedDiscountTotal);
    const taxUsd = usdOf(persistedTaxTotal);
    const totalUsd = usdOf(persistedFinalTotal);
    const paidUsd = usdOf(paidAmount);
    const remainingUsd = usdOf(Math.max(0, persistedFinalTotal - paidAmount));

    const invoicePayload = {
      date,
      partyId,
      invoiceNumber,
      currency,
      warehouse,
      notes: headerNotes.trim(),
      documentStatus: status === 'draft' ? ('DRAFT' as const) : ('CONFIRMED' as const),
      totalAmount: persistedFinalTotal,
      paidAmount,
      remainingAmount: Math.max(0, persistedFinalTotal - paidAmount),
      status: status === 'draft' ? ('unpaid' as const) : paymentStatus,
      items: activeItems.map((item, index) => {
        const quantity = numberValue(item.length);
        const unitPrice = Math.max(0, numberValue(item.price));
        return {
          fabricId: item.materialName || item.rollNo || `LINE-${index + 1}`,
          quantity,
          unitType: (item.unit === 'kg' ? 'kg' : 'meter') as 'kg' | 'meter',
          unitPrice,
          total: quantity * unitPrice,
          fabricName: item.materialName,
          materialName: item.materialName,
          designCode: item.dsamNumber,
          rollNumber: item.rollNo,
          rollNo: item.rollNo,
          colorCode: item.colorCode,
          colorName: item.colorName,
          weight: Math.max(0, numberValue(item.weight)),
          weightKg: Math.max(0, numberValue(item.weight)),
          widthCm: Math.max(0, numberValue(item.widthCm)),
          gsm: Math.max(0, numberValue(item.gsm)),
          barcode: meaningfulBarcode(item.supplierBarcode, [item.materialName, item.dsamNumber, item.colorName, item.colorCode]) || '',
          supplierBarcode: meaningfulBarcode(item.supplierBarcode, [item.materialName, item.dsamNumber, item.colorName, item.colorCode]) || undefined,
          printBarcode: item.printBarcode || printableShortBarcode(item.supplierBarcode) || printableShortBarcode(item.rawBarcodePayload) || undefined,
          lotNumber: item.rollNo || undefined,
          qualityGrade: item.qualityGrade || undefined,
          internalRollId: item.internalRollId || undefined,
          rawQrPayload: item.rawQrPayload || undefined,
          rawBarcodePayload: item.rawBarcodePayload || undefined,
          note: item.note,
        };
      }),
    };

    const notesPayload = headerNotes.trim() || null;

    const trimmedInvoiceNo = invoiceNumber.trim();
    const isInvoiceNoUiPlaceholder =
      trimmedInvoiceNo === INVOICE_NUMBER_PENDING_LABEL || trimmedInvoiceNo === INVOICE_NUMBER_MISSING_LABEL;

    const invoicePersistCommon = {
      invoiceDate: date.slice(0, 10),
      warehouseId: warehouse,
      warehouseLabel,
      currencyCode,
      exchangeRateToUsd: rate,
      convertToUsd: !noConversion,
      notes: notesPayload,
      subtotal: persistedSubtotal,
      discountTotal: persistedDiscountTotal,
      taxTotal: persistedTaxTotal,
      discountMode,
      taxMode,
      totalAmount: persistedFinalTotal,
      paidAmount,
      remainingAmount: Math.max(0, persistedFinalTotal - paidAmount),
      subtotalUsd,
      discountTotalUsd: discountUsd,
      taxTotalUsd: taxUsd,
      totalAmountUsd: totalUsd,
      paidAmountUsd: paidUsd,
      remainingAmountUsd: remainingUsd,
      paymentStatus,
      lines: apiLines,
    };

    const salesPersistBodyCreate: SalesInvoiceCreatePayload = {
      invoiceNo: CREATE_INVOICE_API_NO_STUB,
      ...invoicePersistCommon,
      customerId: effectivePartyId,
      customerOrderId,
    };

    const salesPersistBodyUpdate: Partial<SalesInvoiceCreatePayload> = {
      ...invoicePersistCommon,
      customerId: effectivePartyId,
      customerOrderId,
      ...(isInvoiceNoUiPlaceholder || !trimmedInvoiceNo ? {} : { invoiceNo: trimmedInvoiceNo }),
    };

    const purchasePersistBodyCreate: PurchaseInvoiceCreatePayload = {
      invoiceNo: CREATE_INVOICE_API_NO_STUB,
      ...invoicePersistCommon,
      supplierId: partyId,
      supplierInvoiceNo: supplierInvoiceNo.trim() || null,
      receiveViaWarehouse,
    };

    const purchasePersistBodyUpdate: Partial<PurchaseInvoiceCreatePayload> = {
      ...invoicePersistCommon,
      supplierId: partyId,
      supplierInvoiceNo: supplierInvoiceNo.trim() || null,
      receiveViaWarehouse,
      ...(isInvoiceNoUiPlaceholder || !trimmedInvoiceNo ? {} : { invoiceNo: trimmedInvoiceNo }),
    };

    if (editInvoiceId && status === 'final') {
      const msg = salesConfirmedEdit
        ? t('confirm.editConfirmedSale')
        : purchaseConfirmedEdit
          ? t('confirm.editConfirmedPurchase')
          : t('confirm.postInvoice');
      if (!window.confirm(msg)) return;
    }

    let invoiceForTelegram: Invoice | null = null;

    try {
      if (!editInvoiceId) {
        if (isSales) {
          const created = await postSalesInvoice({
            ...salesPersistBodyCreate,
            confirm: status === 'final',
            cashboxId: status === 'final' && paidAmount > 0 ? cashboxId || null : null,
            partyNameForVoucher,
          });
          if (status === 'draft') setDraftPayment(created.data.id, cashboxId, saleType);
          if (deliveryLocId) {
            try { await setSalesInvoiceDeliveryLocation(created.data.id, deliveryLocId); }
            catch { showToast({ type: 'warning', message: 'حُفظت الفاتورة لكن تعذّر حفظ موقع التسليم — اخترْه من الفاتورة.' }); }
          }
          const newNo = created.data.invoiceNo?.trim() || '';
          if (!newNo) {
            showToast({ type: 'error', message: t('toast.invoiceNoMissing') });
            return;
          }
          invoicePayload.invoiceNumber = newNo;
          const savedInvoiceForActions: Invoice = {
            ...invoicePayload,
            id: created.data.id,
            date,
            type: 'sale',
            partyId,
            partyDisplayName: partyNameForVoucher,
            invoiceNumber: newNo,
            currency,
            warehouse: warehouseLabel,
            notes: headerNotes.trim() || undefined,
            totalAmount: persistedFinalTotal,
            paidAmount,
            remainingAmount: Math.max(0, persistedFinalTotal - paidAmount),
            subtotalUsd,
            discountUsd,
            taxUsd,
            totalAmountUsd: totalUsd,
            paidAmountUsd: paidUsd,
            remainingAmountUsd: remainingUsd,
            status: status === 'draft' ? 'unpaid' : paymentStatus,
          };
          flushSync(() => {
            setInvoiceNumber(newNo);
            setSavedInvoiceActions({
              invoice: savedInvoiceForActions,
              partyName: partyNameForVoucher,
            });
          });
          if (status === 'final') invoiceForTelegram = savedInvoiceForActions;
          showToast({
            type: 'success',
            message:
              status === 'draft'
                ? t('toast.draftSaved', { no: newNo })
                : t('toast.createdAndConfirmed', { no: newNo }),
          });
        } else {
          const created = await postPurchaseInvoice({
            ...purchasePersistBodyCreate,
            confirm: status === 'final',
            cashboxId: status === 'final' && paidAmount > 0 ? cashboxId || null : null,
            partyNameForVoucher,
          });
          if (status === 'draft') setDraftPayment(created.data.id, cashboxId, saleType);
          const newNo = created.data.invoiceNo?.trim() || '';
          if (!newNo) {
            showToast({ type: 'error', message: t('toast.invoiceNoMissing') });
            return;
          }
          invoicePayload.invoiceNumber = newNo;
          const savedInvoiceForActions: Invoice = {
            ...invoicePayload,
            id: created.data.id,
            date,
            type: 'purchase',
            partyId,
            partyDisplayName: partyNameForVoucher,
            invoiceNumber: newNo,
            currency,
            warehouse: warehouseLabel,
            notes: headerNotes.trim() || undefined,
            totalAmount: persistedFinalTotal,
            paidAmount,
            remainingAmount: Math.max(0, persistedFinalTotal - paidAmount),
            subtotalUsd,
            discountUsd,
            taxUsd,
            totalAmountUsd: totalUsd,
            paidAmountUsd: paidUsd,
            remainingAmountUsd: remainingUsd,
            status: status === 'draft' ? 'unpaid' : paymentStatus,
          };
          flushSync(() => {
            setInvoiceNumber(newNo);
            setSavedInvoiceActions({
              invoice: savedInvoiceForActions,
              partyName: partyNameForVoucher,
            });
          });
          if (status === 'final') invoiceForTelegram = savedInvoiceForActions;
          showToast({
            type: 'success',
            message:
              status === 'draft'
                ? t('toast.draftSaved', { no: newNo })
                : t('toast.createdAndConfirmed', { no: newNo }),
          });
        }
      } else if (isSales && salesConfirmedEdit) {
        await updateSalesInvoiceConfirmed(editInvoiceId, salesPersistBodyUpdate);
        showToast({
          type: 'success',
          message: t('toast.confirmedEditsSavedSale', { no: trimmedInvoiceNo || '' }).trim(),
        });
        navigate('/invoices/sales');
      } else if (isSales) {
        await updateSalesInvoice(editInvoiceId, salesPersistBodyUpdate);
        const noAfterSave =
          isInvoiceNoUiPlaceholder || !trimmedInvoiceNo ? INVOICE_NUMBER_MISSING_LABEL : trimmedInvoiceNo;
        if (status === 'draft') {
          setDraftPayment(editInvoiceId, cashboxId, saleType);
          showToast({
            type: 'success',
            message: t('toast.draftSaved', { no: noAfterSave }),
          });
        }
        if (status === 'final') {
          await confirmSalesInvoice(editInvoiceId, {
            cashboxId: paidAmount > 0 ? cashboxId || null : null,
            partyNameForVoucher,
          });
          const confirmedNo =
            isInvoiceNoUiPlaceholder || !trimmedInvoiceNo ? INVOICE_NUMBER_MISSING_LABEL : trimmedInvoiceNo;
          invoicePayload.invoiceNumber = confirmedNo;
          const savedInvoiceForActions: Invoice = {
            ...invoicePayload,
            id: editInvoiceId,
            date,
            type: 'sale',
            partyId,
            partyDisplayName: partyNameForVoucher,
            invoiceNumber: confirmedNo,
            currency,
            warehouse: warehouseLabel,
            notes: headerNotes.trim() || undefined,
            totalAmount: persistedFinalTotal,
            paidAmount,
            remainingAmount: Math.max(0, persistedFinalTotal - paidAmount),
            subtotalUsd,
            discountUsd,
            taxUsd,
            totalAmountUsd: totalUsd,
            paidAmountUsd: paidUsd,
            remainingAmountUsd: remainingUsd,
            status: paymentStatus,
          };
          flushSync(() => {
            setSavedInvoiceActions({
              invoice: savedInvoiceForActions,
              partyName: partyNameForVoucher,
            });
          });
          invoiceForTelegram = savedInvoiceForActions;
          showToast({
            type: 'success',
            message: t('toast.confirmed', { no: confirmedNo }),
          });
        }
      } else if (purchaseConfirmedEdit && editInvoiceId) {
        await updatePurchaseInvoiceConfirmed(editInvoiceId, purchasePersistBodyUpdate);
        showToast({
          type: 'success',
          message: t('toast.confirmedEditsSavedPurchase', { no: trimmedInvoiceNo || '' }).trim(),
        });
        navigate('/invoices/purchases');
      } else {
        await updatePurchaseInvoice(editInvoiceId, purchasePersistBodyUpdate);
        const noAfterSave =
          isInvoiceNoUiPlaceholder || !trimmedInvoiceNo ? INVOICE_NUMBER_MISSING_LABEL : trimmedInvoiceNo;
        if (status === 'draft') {
          setDraftPayment(editInvoiceId, cashboxId, saleType);
          showToast({
            type: 'success',
            message: t('toast.draftSaved', { no: noAfterSave }),
          });
        }
        if (status === 'final') {
          await confirmPurchaseInvoice(editInvoiceId, {
            cashboxId: paidAmount > 0 ? cashboxId || null : null,
            partyNameForVoucher,
          });
          const confirmedNo =
            isInvoiceNoUiPlaceholder || !trimmedInvoiceNo ? INVOICE_NUMBER_MISSING_LABEL : trimmedInvoiceNo;
          invoicePayload.invoiceNumber = confirmedNo;
          const savedInvoiceForActions: Invoice = {
            ...invoicePayload,
            id: editInvoiceId,
            date,
            type: 'purchase',
            partyId,
            partyDisplayName: partyNameForVoucher,
            invoiceNumber: confirmedNo,
            currency,
            warehouse: warehouseLabel,
            notes: headerNotes.trim() || undefined,
            totalAmount: persistedFinalTotal,
            paidAmount,
            remainingAmount: Math.max(0, persistedFinalTotal - paidAmount),
            subtotalUsd,
            discountUsd,
            taxUsd,
            totalAmountUsd: totalUsd,
            paidAmountUsd: paidUsd,
            remainingAmountUsd: remainingUsd,
            status: paymentStatus,
          };
          flushSync(() => {
            setInvoiceNumber(confirmedNo);
            setSavedInvoiceActions({
              invoice: savedInvoiceForActions,
              partyName: partyNameForVoucher,
            });
          });
          invoiceForTelegram = savedInvoiceForActions;
          showToast({
            type: 'success',
            message: t('toast.purchasePosted', { no: confirmedNo }),
          });
        }
      }
    } catch (e) {
      showToast({
        type: 'error',
        message: e instanceof ApiRequestError ? e.message : t('toast.genericSaveError'),
      });
      return;
    }

    if (status === 'final' && invoiceForTelegram) {
      try {
        await sendTelegramInvoiceFromSavedInvoice(
          invoiceForTelegram,
          invoiceForTelegram.partyDisplayName || partyNameForVoucher,
        );
      } catch (error) {
        console.warn('Telegram invoice notification failed', error);
      }
    }

    if (isSales) {
      if (editInvoiceId && status === 'draft') return;
      return;
    }

    if (editInvoiceId && status === 'draft') return;
  };

  const inputClass = (hasError = false) =>
    `w-full bg-white border rounded px-2 py-1.5 focus:outline-none focus:border-indigo-500 shadow-sm ${
      hasError ? 'border-rose-300 bg-rose-50' : 'border-slate-200'
    }`;

  const lineFieldAtFocusRef = useRef('');
  /** حقول السطر نفسها لجدول المشتريات/الخيوط ولنافذة تعديل التوب في شاشة بيع الأقمشة. */
  const renderLineFields = (item: InvoiceFormItem, inCell = false) => {
    const lengthError = getItemError(item, 'length');
    const weightError = getItemError(item, 'weight');
    const fieldClass = !isRollEntry ? inputClass : inCell ? entryCellClass : entryFieldClass;
    return {
      barcode: (
        <div className="relative">
          <QrCode className={`w-4 h-4 absolute right-3 text-slate-400 ${isRollEntry ? 'top-3.5' : 'top-2.5'} ${inCell ? 'hidden' : ''}`} />
          <input
            type="text"
            data-invoice-field-index={0}
            autoComplete="off"
            placeholder={inCell ? '' : t('table.barcodePlaceholder')}
            value={item.supplierBarcode}
            onChange={(e) => {
              const raw = e.target.value || '';
              const rowEl = e.currentTarget.closest('[data-invoice-item-row]') as HTMLElement | null;
              updateItem(item.id, 'supplierBarcode', raw);
              setLatestScannedLineId(item.id);

              const normalized = raw.trim();
              const timerKey = item.id * 1000 + 777;
              const existingTimer = scanParseTimersRef.current[timerKey];
              if (existingTimer) clearTimeout(existingTimer);
              if (parseRollIdentityQrPayload(normalized) || (isLikelyIdentityBarcodePayload(normalized) && normalized.length >= 4)) {
                scanParseTimersRef.current[timerKey] = setTimeout(() => {
                  void handleBarcodeFieldSubmit(item.id, normalized, rowEl);
                }, 120);
              }
            }}
            onFocus={(e) => { lineFieldAtFocusRef.current = e.currentTarget.value; }}
            onBlur={(e) => {
              if (isRollEntry && e.currentTarget.value === lineFieldAtFocusRef.current) return;
              const normalized = (e.currentTarget.value || '').trim();
              if (parseRollIdentityQrPayload(normalized) || isLikelyIdentityBarcodePayload(normalized)) {
                const row = e.currentTarget.closest('[data-invoice-item-row]') as HTMLElement | null;
                void handleBarcodeFieldSubmit(item.id, normalized, row);
              }
              window.setTimeout(() => warnIfDuplicateLine(item.id), 0);
            }}
            onKeyDown={(e) => {
              const unchanged = isRollEntry && e.currentTarget.value === lineFieldAtFocusRef.current;
              if (e.key === 'Enter' && !unchanged && !e.nativeEvent.isComposing) {
                const raw = (e.currentTarget.value || '').trim();
                if (parseRollIdentityQrPayload(raw) || isLikelyIdentityBarcodePayload(raw)) {
                  e.preventDefault();
                  const row = e.currentTarget.closest('[data-invoice-item-row]') as HTMLElement | null;
                  void handleBarcodeFieldSubmit(item.id, raw, row);
                  return;
                }
              }
              handleInvoiceLineEnter(e, item);
            }}
            className={isRollEntry ? `${fieldClass()} ${inCell ? '' : '!pl-11 !pr-9'} font-semibold` : 'w-full bg-white border border-slate-200 rounded pr-9 pl-9 py-1.5 focus:outline-none focus:border-indigo-500 shadow-sm font-mono text-xs'}
            dir="ltr"
          />
          {!inCell && <BarcodeScanButton mode="single" onDetect={async (code) => { const v = await verifyLineScan(code); if (v.ok) { updateItem(item.id, 'supplierBarcode', code); setLatestScannedLineId(item.id); void handleBarcodeFieldSubmit(item.id, code.trim(), null); } return v; }} className={`absolute left-1 top-1 inline-flex items-center rounded text-slate-500 hover:bg-slate-100 ${isRollEntry ? 'p-2' : 'p-1'}`} />}
        </div>
      ),
      material: (
        <div className="relative">
          <input
            type="text"
            data-invoice-field-index={1}
            autoComplete="off"
            placeholder={isYarnMode ? t('table.yarnTypePlaceholder') : t('table.materialPlaceholder')}
            value={item.materialName}
            onFocus={(e) => {
              lineFieldAtFocusRef.current = e.currentTarget.value;
              materialSuggestInputRef.current = e.currentTarget;
              setMaterialSuggest({
                lineId: item.id,
                query: e.currentTarget.value || '',
                rect: e.currentTarget.getBoundingClientRect(),
              });
            }}
            onChange={(e) => {
              const raw = e.target.value || '';
              void handleMaterialInput(item.id, raw);
              materialSuggestInputRef.current = e.currentTarget;
              setMaterialSuggest({
                lineId: item.id,
                query: raw,
                rect: e.currentTarget.getBoundingClientRect(),
              });

              const normalized = raw.trim();
              const existingTimer = scanParseTimersRef.current[item.id];
              if (existingTimer) {
                clearTimeout(existingTimer);
              }
              scanParseTimersRef.current[item.id] = setTimeout(() => {
                if (parseRollIdentityQrPayload(normalized) || isCompleteSupplierQrPayload(normalized)) {
                  void handleScannedValueOnMaterialField(item.id, normalized);
                  return;
                }
                if (isLikelyIdentityBarcodePayload(normalized)) {
                  void handleScannedValueOnMaterialField(item.id, normalized);
                }
              }, 140);
            }}
            onBlur={(e) => {
              if (isRollEntry && e.currentTarget.value === lineFieldAtFocusRef.current) {
                window.setTimeout(() => setMaterialSuggest((prev) => (prev?.lineId === item.id ? null : prev)), 120);
                return;
              }
              const normalized = (e.currentTarget.value || '').trim();
              if (
                parseRollIdentityQrPayload(normalized)
                || isCompleteSupplierQrPayload(normalized)
                || isLikelyIdentityBarcodePayload(normalized)
              ) {
                void handleScannedValueOnMaterialField(item.id, normalized);
                return;
              }
              const stock = findStockMatchStrictIdentity(normalized);
              if (stock) applyStockToLine(item.id, stock);
              window.setTimeout(() => {
                setMaterialSuggest((prev) => (prev?.lineId === item.id ? null : prev));
              }, 120);
              window.setTimeout(() => warnIfDuplicateLine(item.id), 0);
            }}
            onKeyDown={(e) => {
              // تعديل سطر ممتلئ: Enter بلا كتابة ولا تنقّل بالأسهم ينتقل للحقل التالي ولا يستبدل الخامة
              const unchanged = isRollEntry && e.currentTarget.value === lineFieldAtFocusRef.current;
              const suggestActive =
                materialSuggest?.lineId === item.id && materialSuggestOptions.length > 0;
              if (suggestActive) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setMaterialSuggestIndex((prev) =>
                    Math.min(prev + 1, materialSuggestOptions.length - 1),
                  );
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setMaterialSuggestIndex((prev) => Math.max(prev - 1, 0));
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setMaterialSuggest(null);
                  return;
                }
                if (e.key === 'Enter' && !(unchanged && materialSuggestIndex === 0) && !e.nativeEvent.isComposing) {
                  const raw = (e.currentTarget.value || '').trim();
                  if (!raw.includes('|') && !isLikelyBarcodePayload(raw)) {
                    const opt = materialSuggestOptions[materialSuggestIndex];
                    if (opt) {
                      if (isYarnMode) applyYarnStockToLine(item.id, opt.stock);
                      else applyStockToLine(item.id, opt.stock);
                      updateItem(
                        item.id,
                        'supplierBarcode',
                        stockBarcodeValue(opt.stock, [item.materialName, item.dsamNumber, item.colorName, item.colorCode]) || item.supplierBarcode,
                      );
                      setMaterialSuggest(null);
                      advanceInvoiceLineFocus(e, item);
                      return;
                    }
                  }
                }
              } else if (e.key === 'ArrowDown') {
                materialSuggestInputRef.current = e.currentTarget;
                setMaterialSuggest({
                  lineId: item.id,
                  query: e.currentTarget.value || '',
                  rect: e.currentTarget.getBoundingClientRect(),
                });
              }
              if (e.key === 'Enter' && !unchanged && !e.nativeEvent.isComposing) {
                const raw = (e.currentTarget.value || '').trim();
                if (parseRollIdentityQrPayload(raw) || isLikelyIdentityBarcodePayload(raw)) {
                  e.preventDefault();
                  void handleScannedValueOnMaterialField(item.id, raw);
                  return;
                }
              }
              handleInvoiceLineEnter(e, item);
            }}
            className={isRollEntry ? fieldClass() : 'w-full bg-white border border-slate-200 rounded pr-9 pl-2 py-1.5 focus:outline-none focus:border-indigo-500 shadow-sm'}
          />
        </div>
      ),
      design: (
        <input data-invoice-field-index={2} type="text" value={item.dsamNumber} onChange={(e) => updateItem(item.id, 'dsamNumber', e.target.value)} onBlur={() => warnIfDuplicateLine(item.id)} onKeyDown={(e) => handleInvoiceLineEnter(e, item)} className={`${fieldClass()} font-mono text-xs`} dir="ltr" />
      ),
      colorName: (
        <input data-invoice-field-index={3} type="text" value={item.colorName} onChange={(e) => updateItem(item.id, 'colorName', e.target.value)} onBlur={() => warnIfDuplicateLine(item.id)} onKeyDown={(e) => handleInvoiceLineEnter(e, item)} className={fieldClass()} />
      ),
      colorCode: (
        <input data-invoice-field-index={4} type="text" value={item.colorCode} onChange={(e) => updateItem(item.id, 'colorCode', e.target.value)} onBlur={() => warnIfDuplicateLine(item.id)} onKeyDown={(e) => handleInvoiceLineEnter(e, item)} className={`${fieldClass()} font-mono text-xs`} dir="ltr" placeholder="#000" />
      ),
      quantity: (
        <div className="flex items-center gap-1.5"><input data-invoice-field-index={5} type="number" min="0.01" value={item.length} onChange={(e) => updateItem(item.id, 'length', e.target.value)} onBlur={(e) => { if (isSales) { void syncMissingRollPhysicalFromInvoiceLine(item, apiRolls, mergeRollIntoApiRolls, { field: 'length', lengthInput: e.currentTarget.value, toastOnSuccess: true, toastOnError: false }); } }} onKeyDown={(e) => handleInvoiceLineEnter(e, item)} title={lengthError} className={`${fieldClass(Boolean(lengthError) && !(isRollEntry && isEmptyInvoiceItem(item)))} ${inCell ? 'font-bold' : 'min-w-[104px]'}`} />{isMixedFabric && (item.materialName.trim() || item.internalRollId) ? <span data-testid="line-unit" title={item.unit === 'kg' ? 'وحدة الخامة: كيلو (وزن صافي)' : 'وحدة الخامة: متر (طول)'} className={`shrink-0 rounded px-1.5 py-0.5 text-[11px] font-black ${item.unit === 'kg' ? 'bg-amber-100 text-amber-800' : 'bg-sky-100 text-sky-800'}`}>{unitLabelAr(item.unit)}</span> : null}</div>
      ),
      weight: (
        <input data-invoice-field-index={6} type="number" min="0" value={item.weight} onChange={(e) => updateItem(item.id, 'weight', e.target.value)} onBlur={(e) => { if (isSales) { void syncMissingRollPhysicalFromInvoiceLine(item, apiRolls, mergeRollIntoApiRolls, { field: 'weight', weightInput: e.currentTarget.value, toastOnSuccess: true, toastOnError: false }); } }} onKeyDown={(e) => handleInvoiceLineEnter(e, item)} title={weightError} className={`${fieldClass(Boolean(weightError))} ${inCell ? '' : 'min-w-[96px]'}`} />
      ),
    };
  };

  const canAdjustSalesInvoiceZoom = isSales && !editInvoiceId;
  const cycleSalesInvoiceZoom = () => {
    setInvoiceZoomLevel((current) => {
      const next = current >= 5 ? 1 : current + 1;
      window.localStorage.setItem('clotex.salesInvoiceZoomLevel', String(next));
      return next;
    });
  };

  // ── حقول رأس الفاتورة والدفع: معرّفة مرة واحدة ويستعملها الشكلان (بيع الأقمشة، والمشتريات/الخيوط) ──
  const controlClass = (legacy: string) => (isRollEntry ? entryFieldClass() : legacy);
  const modeBtnClass = isRollEntry ? 'min-h-9 px-3' : 'px-2 py-0.5';
  const modeOnClass = isRollEntry ? 'bg-[#54349A] text-white' : 'bg-indigo-600 text-white';

  const partyPicker = (
    <SmartPartySearch
      options={partyOptions}
      selectedId={partyId}
      onSelect={setPartyId}
      onEnterFallback={focusNextFormControl}
      placeholder={isSales ? t('party.partyPlaceholder') : t('party.supplierPlaceholder')}
      emptyLabel={isSales ? t('party.partyEmpty') : t('party.supplierEmpty')}
    />
  );

  const deliveryLocationBox = isSales && partyId ? (
    <div className="flex flex-wrap items-end gap-2" data-testid="inv-location-box">
      <DeliveryLocationField
        customerId={partyId}
        value={deliveryLocId}
        snapshot={deliveryLocSnap}
        autoPrimary={!editInvoiceId}
        testId="inv-delivery-location"
        className="w-60"
        onChange={(id, loc) => {
          setDeliveryLocId(id);
          setDeliveryLocSnap(loc ? { name: loc.name, url: loc.maps_url } : null);
          if (editInvoiceId) {
            void setSalesInvoiceDeliveryLocation(editInvoiceId, id)
              .then(() => showToast({ type: 'success', message: 'تم تحديث موقع التسليم' }))
              .catch((e) => showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تحديث موقع التسليم' }));
          }
        }}
      />
      <ShareLocationButton name={deliveryLocSnap?.name} url={deliveryLocSnap?.url} docNo={invoiceNumber || undefined} docLabel="فاتورة" />
    </div>
  ) : null;

  const partyBalanceLine = partyId && selectedParty && canPostInvoice ? (
    <p className={`text-xs font-bold font-mono px-0.5 ${balanceColor}`}>
      {partyStatementBalanceLoading
        ? t('party.loadingBalance')
        : t('party.previousBalance', { amount: Math.abs(partyBalance).toFixed(2), status: balanceText })}
    </p>
  ) : null;

  const unitModeSelect = (
    <select
      value={invoiceUnitMode === 'meter' ? 'meter' : `kg_${kgCommodity.toLowerCase()}`}
      disabled={salesScan.pending > 0}
      onChange={(e) => {
        const v = e.target.value;
        if (v === 'meter') { handleInvoiceUnitModeChange('meter'); return; }
        setKgCommodity(v === 'kg_fabric' ? 'FABRIC' : 'YARN');
        handleInvoiceUnitModeChange('kg');
      }}
      className={controlClass('w-full sm:w-48 bg-white border border-slate-200 rounded-lg px-4 py-2 text-slate-900 font-bold focus:outline-none focus:border-indigo-500')}
    >
      <option value="meter">{isSales ? t('typeField.fabricSaleOption') : t('typeField.meterOption')}</option>
      <option value="kg_yarn">{isSales ? t('typeField.kgYarnSaleOption') : t('typeField.kgYarnOption')}</option>
    </select>
  );

  const orderImportBox = (
    <div className={isRollEntry ? 'space-y-1.5' : 'rounded-lg border border-violet-200 bg-violet-50/60 px-3 py-2.5 space-y-1.5'}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className={isRollEntry ? 'text-[13px] font-bold text-[#68657A]' : 'text-xs font-bold text-violet-900 shrink-0'}>{t('orderImport.sectionLabel')}</span>
        {linkedOrderNumber ? (
          <span className="text-[11px] font-bold text-[#54349A]">{t('orderImport.linkedWithNumber', { number: linkedOrderNumber })}</span>
        ) : customerOrderId ? (
          <span className="text-[11px] font-bold text-[#54349A]">{t('orderImport.linkedNoNumber')}</span>
        ) : null}
      </div>
      <div className="flex gap-2">
        <input
          type="text"
          inputMode="numeric"
          value={importOrderInput}
          onChange={(e) => setImportOrderInput(e.target.value.replace(/[^\d]/g, ''))}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void handleImportCustomerOrder();
            } else {
              focusNextFormControl(e);
            }
          }}
          placeholder={t('orderImport.placeholder')}
          disabled={importOrderBusy || editBlocked}
          className={`min-w-0 flex-1 ${isRollEntry ? entryFieldClass() : 'bg-white border border-violet-200 rounded-lg px-3 py-2 text-sm text-slate-900 focus:outline-none focus:border-violet-400 font-mono'}`}
          dir="ltr"
        />
        <button
          type="button"
          onClick={() => void handleImportCustomerOrder()}
          disabled={importOrderBusy || editBlocked}
          className={`shrink-0 text-white px-3 sm:px-4 py-2 text-sm font-bold disabled:opacity-50 ${isRollEntry ? 'rounded-[9px] bg-[#54349A] hover:bg-[#462A84]' : 'rounded-lg bg-violet-600 hover:bg-violet-700'}`}
        >
          {importOrderBusy ? '…' : t('orderImport.button')}
        </button>
      </div>
      {!linkedOrderNumber && !customerOrderId ? (
        <p className="text-[11px] text-[#68657A] leading-snug">{t('orderImport.helper')}</p>
      ) : null}
    </div>
  );

  const dateField = (
    <DateInput
      value={date}
      onChange={(e) => setDate(e.target.value)}
      onKeyDown={focusNextFormControl}
      className={controlClass('w-full bg-white border border-slate-200 rounded-lg px-3 py-2 text-sm text-slate-900 focus:outline-none focus:border-indigo-500')}
    />
  );

  const warehouseSelect = (
    <select
      value={warehouse}
      onChange={(e) => setWarehouse(e.target.value)}
      onKeyDown={focusNextFormControl}
      disabled={warehousesLoading || apiWarehouses.length === 0}
      className={controlClass('w-full bg-white border border-slate-200 rounded-lg px-3 py-2 text-sm text-slate-900 focus:outline-none focus:border-indigo-500 disabled:bg-slate-50')}
    >
      {warehousesLoading ? (
        <option value="">{t('meta.warehouseLoading')}</option>
      ) : apiWarehouses.length === 0 ? (
        <option value="">{t('meta.warehouseEmpty')}</option>
      ) : (
        apiWarehouses.map((w) => (
          <option key={w.id} value={w.id}>
            {w.name}
            {w.code ? ` (${w.code})` : ''}
          </option>
        ))
      )}
    </select>
  );

  const currencyPills = (
    <>
      {isCurrencyLockedForBranch && (
        <span
          data-testid="invoice-currency-locked-pill"
          className="inline-flex items-center gap-1 rounded-full border border-[#E5E3EB] bg-[#FBF6EC] px-2 py-0.5 text-[11px] font-semibold text-[#8B6B2E]"
        >
          EGP — مقفلة لفرع مصر
        </span>
      )}
      {isCurrencyMismatch && (
        <span
          data-testid="invoice-currency-mismatch-badge"
          className="inline-flex items-center gap-1 rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-semibold text-amber-800"
        >
          تنبيه: عملة الفرع الأساسية {branchCurrency.currency} (تُحفظ العملة الأصلية وسعر الصرف)
        </span>
      )}
    </>
  );

  const currencySelect = (
    <select
      value={isCurrencyLockedForBranch ? 'EGP' : currency}
      disabled={isCurrencyLockedForBranch}
      onChange={(e) => {
        if (isCurrencyLockedForBranch) return;
        setCurrency(e.target.value);
      }}
      onKeyDown={focusNextFormControl}
      className={`${controlClass('w-full bg-white border border-[#E5E3EB] rounded-[9px] px-3 py-2 text-sm text-[#242333] focus:outline-none focus:border-[#54349A] disabled:bg-[#F4F3F8] disabled:text-[#68657A] disabled:cursor-not-allowed')} disabled:bg-[#F4F3F8]`}
    >
      {SUPPORTED_CURRENCIES.map((c) => (
        <option key={c.code} value={c.code}>
          {getCurrencyName(c.code)} ({c.code})
        </option>
      ))}
    </select>
  );

  const exchangeRateBox = String(currency || 'USD').trim().toUpperCase() !== 'USD' ? (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 max-w-xl">
      <div className="space-y-1.5">
        <label className="flex items-center gap-2 text-xs sm:text-sm font-bold text-slate-600">
          <input type="checkbox" checked={manualRate} onChange={(e) => setManualRate(e.target.checked)} className="accent-indigo-600" />
          تفعيل سعر الصرف لهذه الفاتورة (اختياري)
        </label>
        {manualRate ? (
          <>
            <label className="text-xs sm:text-sm font-bold text-slate-600">{t('meta.exchangeRateLabel')}</label>
            <input
              type="number"
              step="0.000001"
              value={exchangeRateToUsd}
              onChange={(e) => setExchangeRateToUsd(e.target.value)}
              onKeyDown={focusNextFormControl}
              className={controlClass('w-full bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 text-sm text-slate-900 focus:outline-none focus:border-indigo-500 font-mono text-left')}
              dir="ltr"
            />
            <p className="text-[11px] text-slate-500">{t('meta.exchangeRateHelper')}</p>
          </>
        ) : (
          <p className="text-[11px] text-slate-500">تُسجَّل الفاتورة بعملتها فقط دون تحويل أو معادل بالدولار. فعّل الخيار لإدخال سعر صرف.</p>
        )}
      </div>
    </div>
  ) : null;

  const notesField = (
    <textarea
      value={headerNotes}
      onChange={(e) => setHeaderNotes(e.target.value)}
      onKeyDown={focusNextFormControl}
      rows={2}
      className={`${controlClass(inputClass())} min-h-[3rem]`}
      placeholder={t('meta.notesPlaceholder')}
    />
  );

  const saleTypeSelect = (
    <select value={saleType} onChange={(e) => setSaleType(e.target.value)} onKeyDown={focusNextFormControl} className={controlClass('w-full bg-white border border-slate-200 rounded-lg px-4 py-2 text-slate-900 focus:outline-none focus:border-indigo-500')}>
      <option value="cash">{t('payment.cashOption')}</option>
      <option value="credit">{t('payment.creditOption')}</option>
    </select>
  );

  const cashboxField = (
    <>
      <select value={cashboxId} onChange={(e) => setCashboxId(e.target.value)} onKeyDown={focusNextFormControl} className={controlClass('w-full bg-white border border-slate-200 rounded-lg px-4 py-2 text-slate-900 focus:outline-none focus:border-indigo-500')}>
        <option value="">{t('payment.cashboxPlaceholder')}</option>
        {cashboxOptions.map((box) => (
          <option key={box.id} value={box.id}>
            {box.name} ({box.code})
          </option>
        ))}
      </select>
      {cashboxOptions.length === 0 && (
        <p className="text-xs text-amber-700">{t('payment.cashboxEmpty')}</p>
      )}
    </>
  );

  const advanceInput = (
    <input type="number" value={paymentAmount} onChange={(e) => setPaymentAmount(e.target.value)} onKeyDown={focusNextFormControl} placeholder="0.00" className={controlClass('w-full bg-white border border-slate-200 rounded-lg px-4 py-2 text-slate-900 focus:outline-none focus:border-indigo-500')} />
  );

  const discountField = (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <label className="text-xs font-bold text-slate-500">{t('payment.discountLabel')}</label>
        <div className="flex rounded border border-slate-200 overflow-hidden text-[11px] font-bold">
          <button type="button" onClick={() => setDiscountMode('FIXED')} className={`${modeBtnClass} ${discountMode === 'FIXED' ? modeOnClass : 'bg-white text-slate-600'}`}>{t('payment.modeFixed')}</button>
          <button type="button" onClick={() => setDiscountMode('PERCENT')} className={`${modeBtnClass} ${discountMode === 'PERCENT' ? modeOnClass : 'bg-white text-slate-600'}`}>{t('payment.modePercent')}</button>
        </div>
      </div>
      <div className="relative">
        <input type="number" value={discount} onChange={(e) => setDiscount(e.target.value)} onKeyDown={focusNextFormControl} placeholder="0.00" className={isRollEntry ? `${entryFieldClass()} !pl-12 text-left` : 'w-full bg-slate-50 border border-slate-200 rounded px-3 py-1.5 pl-7 text-slate-900 focus:outline-none focus:border-indigo-500 text-left font-mono'} dir="ltr" />
        <span className={`absolute left-2 text-slate-500 text-xs ${isRollEntry ? 'top-3.5' : 'top-1.5'}`}>{discountMode === 'PERCENT' ? '%' : currency}</span>
      </div>
      {headerDiscountTotal > 0 && (
        <p className="text-[11px] text-slate-500">{t('payment.discountComputed', { amount: money(headerDiscountTotal, currency) })}</p>
      )}
    </div>
  );

  const taxField = (
    <div className="space-y-1">
      <div className="flex items-center justify-between">
        <label className="text-xs font-bold text-slate-500">{t('payment.taxLabel')}</label>
        <div className="flex rounded border border-slate-200 overflow-hidden text-[11px] font-bold">
          <button type="button" onClick={() => setTaxMode('FIXED')} className={`${modeBtnClass} ${taxMode === 'FIXED' ? modeOnClass : 'bg-white text-slate-600'}`}>{t('payment.modeFixed')}</button>
          <button type="button" onClick={() => setTaxMode('PERCENT')} className={`${modeBtnClass} ${taxMode === 'PERCENT' ? modeOnClass : 'bg-white text-slate-600'}`}>{t('payment.modePercent')}</button>
        </div>
      </div>
      <div className="relative">
        <input type="number" value={taxValue} onChange={(e) => setTaxValue(e.target.value)} onKeyDown={focusNextFormControl} placeholder="0.00" className={isRollEntry ? `${entryFieldClass()} !pl-12 text-left` : 'w-full bg-slate-50 border border-slate-200 rounded px-3 py-1.5 pl-7 text-slate-900 focus:outline-none focus:border-indigo-500 text-left font-mono'} dir="ltr" />
        <span className={`absolute left-2 text-slate-500 text-xs ${isRollEntry ? 'top-3.5' : 'top-1.5'}`}>{taxMode === 'PERCENT' ? '%' : currency}</span>
      </div>
      {headerTaxTotal > 0 && (
        <p className="text-[11px] text-slate-500">{t('payment.taxComputed', { amount: money(headerTaxTotal, currency) })}</p>
      )}
    </div>
  );

  const renderGroupPrice = (group: FabricInvoiceSummaryGroup) => {
    // Match the summary engine's normalized material/design/price key.
    // rollNo identifies a roll and is not a fallback design code.
    const referencePrices = [...new Set(items
      .filter((row) =>
        (row.materialName.trim() || UNKNOWN_FABRIC_VALUE) === group.materialName &&
        (row.dsamNumber.trim() || UNKNOWN_FABRIC_VALUE) === group.designCode &&
        Math.max(0, numberValue(row.price)) === group.pricePerMeter &&
        (row.unit === 'kg' ? 'kg' : 'meter') === group.unit &&
        row.orderReferencePrice != null,
      )
      .map((row) => row.orderReferencePrice))];
    const summaryPriceError =
      isSales && group.pricePerMeter <= 0 ? t('summary.priceRequired') : '';
    return (
      <div><DecimalDraftInput
        data-invoice-summary-price
        data-summary-material={group.materialName}
        data-summary-design={group.designCode}
        data-summary-unit={group.unit}
        value={group.pricePerMeter === 0 ? '' : group.pricePerMeter}
        onCommit={(next) =>
          updateGroupPrice(group.materialName, group.designCode, group.unit, group.pricePerMeter, next)
        }
        onKeyDown={(ev) => {
          if (ev.key !== 'Enter' || ev.nativeEvent.isComposing) return;
          ev.preventDefault();
          focusNextFormControl(ev);
        }}
        title={summaryPriceError || undefined}
        placeholder={isRollEntry ? t(isSales ? 'entry.priceMissing' : 'entry.priceEmpty') : undefined}
        aria-label={`${t('summary.colPricePerUnit')} ${group.materialName} ${group.designCode}`}
        className={isRollEntry ? `${entryFieldClass(Boolean(summaryPriceError))} text-left text-lg font-bold sm:text-lg` : `w-28 bg-white border rounded px-2 py-1.5 text-left font-mono focus:outline-none ${
          summaryPriceError
            ? 'border-rose-400 focus:border-rose-500'
            : 'border-slate-200 focus:border-indigo-500'
        }`}
        dir="ltr"
      />
      {referencePrices.length > 0 && <p className="mt-1 text-xs text-slate-500">{t('orderImport.referencePrice')}: {referencePrices.join(' / ')} {currency}</p>}
      </div>
    );
  };

  const pageTitle = editInvoiceId
      ? isSales
        ? salesConfirmedEdit
          ? t('page.titleEditConfirmedSale')
          : t('page.titleEditDraftSale')
        : purchaseConfirmedEdit
          ? t('page.titleEditConfirmedPurchase')
          : t('page.titleEditDraftPurchase')
      : isSales
        ? t('page.titleNewSale')
        : t('page.titleNewPurchase');

  const zoomButton = canAdjustSalesInvoiceZoom ? (
    <button
      type="button"
      onClick={cycleSalesInvoiceZoom}
      className="hidden lg:inline-flex bg-slate-900 text-white px-3 py-2 rounded-lg items-center hover:bg-slate-800 transition shadow-sm font-bold"
      title={t('page.zoomTooltip')}
    >
      {t('page.zoomLabel', { level: invoiceZoomLevel })}
    </button>
  ) : null;

  const overlays = (
    <>
      <InvoiceSaveActionsModal
        isOpen={Boolean(savedInvoiceActions)}
        invoice={savedInvoiceActions?.invoice ?? null}
        partyName={savedInvoiceActions?.partyName ?? ''}
        invoiceKind={savedInvoiceActions?.invoice.type === 'purchase' ? 'purchase' : 'sale'}
        onClose={() => {
          const listPath =
            savedInvoiceActions?.invoice.type === 'purchase' ? '/invoices/purchases' : '/invoices/sales';
          setSavedInvoiceActions(null);
          navigate(listPath);
        }}
      />
      <BulkBarcodeModal open={bulkOpen} onClose={() => setBulkOpen(false)} title={i18n.language === 'tr' ? 'Toplu Barkod Girişi — Satış Faturası' : 'إدخال باركودات بالجملة — فاتورة البيع'} rules={bulkRules} onAdd={addBulkRolls} />
      {materialSuggest &&
        materialSuggestOptions.length > 0 &&
        createPortal(
          <div
            ref={materialSuggestDropdownRef}
            style={{
              position: 'fixed',
              top: Math.min(window.innerHeight - 12, materialSuggest.rect.bottom + 6),
              left: Math.max(8, Math.min(materialSuggest.rect.left, window.innerWidth - materialSuggest.rect.width - 8)),
              width: materialSuggest.rect.width,
              zIndex: 100000,
            }}
          >
            <div className="rounded-lg border border-slate-200 bg-white shadow-2xl overflow-hidden">
              <ul className="max-h-80 overflow-auto text-sm">
                {materialSuggestOptions.map((opt, idx) => (
                  <li key={opt.key} className="border-b last:border-b-0 border-slate-100">
                    <button
                      type="button"
                      onMouseEnter={() => setMaterialSuggestIndex(idx)}
                      onMouseDown={(ev) => {
                        ev.preventDefault();
                        if (isYarnMode) applyYarnStockToLine(materialSuggest.lineId, opt.stock);
                        else applyStockToLine(materialSuggest.lineId, opt.stock);
                        setMaterialSuggest(null);
                      }}
                      className={`w-full text-right px-3 py-2 hover:bg-indigo-50 ${
                        idx === materialSuggestIndex ? 'bg-indigo-50' : 'bg-white'
                      }`}
                    >
                      <div className="font-bold text-slate-800">{opt.title || '—'}</div>
                      {opt.subtitle ? (
                        <div className="text-xs text-slate-500 font-mono mt-0.5" dir="ltr">
                          {opt.subtitle}
                        </div>
                      ) : null}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          </div>,
          document.body,
        )}
    </>
  );

  const documentState = (
    <>
      {draftLoading && editInvoiceId ? (
        <div className="rounded-xl border border-indigo-200 bg-indigo-50 px-4 py-3 text-sm font-bold text-indigo-900">
          {t('page.loadingDraft')}
        </div>
      ) : null}
      {editInvoiceId && editBlocked && !draftLoading ? (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-4 text-amber-950 space-y-3">
          <p className="font-black">{t('page.cannotEditTitle')}</p>
          <p className="text-sm">
            {salesEditBlockReason ||
              purchaseEditBlockReason ||
              (isSales
                ? t('page.cannotEditSalesFallback')
                : t('page.cannotEditPurchaseFallback'))}
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => navigate(`/invoices/statement/${editInvoiceId}`)}
              className="rounded-lg bg-white border border-amber-300 px-4 py-2 text-sm font-bold text-amber-900 hover:bg-amber-100"
            >
              {t('page.viewStatement')}
            </button>
            <button
              type="button"
              onClick={() => navigate(isSales ? '/invoices/sales' : '/invoices/purchases')}
              className="rounded-lg bg-amber-800 px-4 py-2 text-sm font-bold text-white hover:bg-amber-900"
            >
              {t('page.backToList')}
            </button>
          </div>
        </div>
      ) : null}
    </>
  );

  const accessNotices = (
    <>
      {editInvoiceId && permUser && (
        <EditRequestBar entityType={isSales ? 'SALES_INVOICE' : 'PURCHASE_INVOICE'} entityId={editInvoiceId} direct={editDirect} onAllowed={setEditGrantOk} />
      )}
      {!canPostInvoice && permUser && (
        <div className="rounded-xl border border-orange-200 bg-orange-50 px-4 py-3 text-sm font-bold text-orange-800">
          تُحفظ هذه الفاتورة كمسودة «بحاجة إلى تسعير»: أدخل الطرف والبضاعة والكميات فقط. يسعّرها ويرحّلها المحاسب أو المدير، وتصله إشعاراً.
        </div>
      )}
    </>
  );

  // ── شاشة إدخال الأتواب (بيع وشراء) ──
  const advanceAmount = saleType === 'credit' ? numberValue(paymentAmount) : 0;
  const editingLine = editLineId == null ? undefined : items.find((item) => item.id === editLineId);

  /** حفظ واحد في كل مرة؛ وعند نقص معلومة ينتقل إلى مكانها بدل زر معطّل بلا سبب. الفحوص نفسها تبقى في handleSave. */
  const saveRollInvoice = async (status: 'draft' | 'final') => {
    if (savingRef.current || salesScan.pending > 0) return;
    const stopAt = (message: string, selector: string) => {
      playWarningBeep();
      showToast({ type: 'warning', message });
      const target = document.querySelector<HTMLElement>(selector);
      target?.scrollIntoView({ block: 'center' });
      target?.focus({ preventScroll: true });
    };
    if (!activeItems.length) {
      stopAt(t(isSales ? 'entry.addRollFirst' : 'entry.addRollFirstPurchase'), '[data-testid="sales-scan-input"]');
      return;
    }
    if (isSales && status === 'final') {
      const missingPrice = summary.groups.findIndex((group) => group.pricePerMeter <= 0);
      if (missingPrice >= 0) {
        stopAt(SALES_METER_PRICE_MSG, `[data-testid="sales-summary-group"]:nth-of-type(${missingPrice + 1}) input[data-invoice-summary-price]`);
        return;
      }
    }
    const invalidLine = activeItems.find((item) => getItemError(item, 'length') || getItemError(item, 'weight'));
    if (invalidLine) {
      playWarningBeep();
      showToast({ type: 'warning', message: getItemError(invalidLine, 'length') || getItemError(invalidLine, 'weight') });
      setEditLineId(invalidLine.id);
      return;
    }
    if (!EDIT_INVOICE_ID_RE.test(partyId)) {
      stopAt(t('validation.partyRequired'), '[data-sales-party] input');
      return;
    }
    if (status === 'final' && !cashboxId && (saleType === 'cash' ? finalTotalAmount > 0 : advanceAmount > 0)) {
      flushSync(() => setPaymentOpen(true));
      stopAt(t('validation.cashboxRequired'), '[data-sales-cashbox] select');
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      await handleSave(status);
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  if (isRollEntry) {
    const rollRows = activeItems.map((item, index) => ({
      id: item.id,
      position: index + 1,
      barcode: item.supplierBarcode || item.printBarcode || item.rollNo,
      materialName: item.materialName,
      designCode: item.dsamNumber,
      colorName: item.colorName,
      colorCode: item.colorCode,
      unit: item.unit,
      quantity: numberValue(item.length),
      weightKg: numberValue(item.weight),
      total: numberValue(item.length) * numberValue(item.price),
      error: getItemError(item, 'length') || getItemError(item, 'weight'),
      awaitingRoll: Boolean(item.customerOrderLineId) && !item.internalRollId,
    }));
    const formLocked = editBlocked || draftLoading || editGated;
    const isNumberPending = invoiceNumber === INVOICE_NUMBER_PENDING_LABEL;
    const optionsHint = [
      date,
      isCurrencyLockedForBranch ? 'EGP' : currency,
      deliveryLocSnap?.name,
      linkedOrderNumber ? t('orderImport.linkedWithNumber', { number: linkedOrderNumber }) : '',
    ].filter(Boolean).join(' · ');
    const editFields = editingLine ? renderLineFields(editingLine) : null;
    const paymentFields = (
      <div className="space-y-3">
      <div>
        <span className={entryLabelClass}>{t(isSales ? 'payment.saleTypeLabel' : 'entry.paymentMethod')}</span>
        {saleTypeSelect}
      </div>
      {(saleType === 'cash' || advanceAmount > 0) && (
        <div data-sales-cashbox>
          <span className={entryLabelClass}>{t('payment.cashboxLabel')}</span>
          {cashboxField}
        </div>
      )}
      {canPostInvoice && (
        <>
          <EntrySection
            testId="sales-adjustments"
            title={t(saleType === 'credit' ? 'entry.adjustments' : 'entry.adjustmentsNoAdvance')}
            hasValue={numberValue(discount) > 0 || numberValue(taxValue) > 0 || advanceAmount > 0}
          >
            {discountField}
            {taxField}
            {saleType === 'credit' && (
              <div>
                <span className={entryLabelClass}>{t('payment.advancePaymentLabel')}</span>
                {advanceInput}
              </div>
            )}
          </EntrySection>
          <dl className="space-y-1 border-t border-[#E5E3EB] pt-2.5 text-sm">
            <div className="flex justify-between gap-3">
              <dt className="text-[#68657A]">{t('payment.materialsTotalLabel')}</dt>
              <dd className="font-bold text-[#242333]"><bdi dir="ltr">{money(totalAmount, currency)}</bdi></dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="font-bold text-[#54349A]">{t('payment.finalTotalLabel')}</dt>
              <dd data-testid="sales-final-total" className="font-extrabold text-[#54349A]"><bdi dir="ltr">{money(finalTotalAmount, currency)}</bdi></dd>
            </div>
          </dl>
        </>
      )}
      </div>
    );
    const needsCashbox = saleType === 'cash' || advanceAmount > 0;
    // نقدي (أو آجل بدفعة) بلا صندوق: الحفظ النهائي معطّل. يُستثنى نقدي صفّره الحسم، فلا قبض له.
    const cashboxMissing = canPostInvoice && !cashboxId && (advanceAmount > 0 || (saleType === 'cash' && !(finalTotalAmount <= 0 && headerDiscountTotal > 0)));
    const cashboxName = cashboxOptions.find((box) => box.id === cashboxId)?.name;
    const paymentText = [
      t(saleType === 'cash' ? 'payment.cashOption' : 'payment.creditOption'),
      cashboxMissing ? t('entry.cashboxNeeded') : needsCashbox ? cashboxName ?? '' : '',
      canPostInvoice && headerDiscountTotal > 0 ? `${t('entry.discountShort')} ${money(headerDiscountTotal, currency)}` : '',
      canPostInvoice && headerTaxTotal > 0 ? `${t('entry.taxShort')} ${money(headerTaxTotal, currency)}` : '',
      canPostInvoice && advanceAmount > 0 ? `${t('entry.advanceShort')} ${money(advanceAmount, currency)}` : '',
    ].filter(Boolean).join(' · ');

    return (
      <div className="mx-auto flex min-h-[calc(100dvh-62px)] w-full max-w-7xl flex-col">
        {overlays}
        {editingLine && editFields && !inlineRollEntry && (
          <RollLineSheet
            title={[editingLine.materialName, editingLine.dsamNumber].filter(Boolean).join(' ') || t('entry.newLine')}
            onClose={closeLineEditor}
            onRemove={() => { handleRemoveItem(editingLine.id); setMaterialSuggest(null); setEditLineId(null); }}
          >
            <div data-invoice-item-row className="grid grid-cols-2 gap-3">
              <div className="col-span-2"><span className={entryLabelClass}>{t('table.colBarcode')}</span>{editFields.barcode}</div>
              <div className="col-span-2"><span className={entryLabelClass}>{t('table.colMaterial')}</span>{editFields.material}</div>
              <div className="col-span-2"><span className={entryLabelClass}>{t('table.colMaterialCode')}</span>{editFields.design}</div>
              <div><span className={entryLabelClass}>{t('table.colColor')}</span>{editFields.colorName}</div>
              <div><span className={entryLabelClass}>{t('table.colColorCode')}</span>{editFields.colorCode}</div>
              <div><span className={entryLabelClass}>{t('table.colQuantityMixed')}</span>{editFields.quantity}</div>
              {editingLine.unit !== 'kg' && <div><span className={entryLabelClass}>{t('table.colWeightKg')}</span>{editFields.weight}</div>}
            </div>
          </RollLineSheet>
        )}
        {paymentOpen && (
          <RollLineSheet title={t('entry.paymentTitle')} testId="sales-payment-sheet" onClose={() => setPaymentOpen(false)}>
            {paymentFields}
          </RollLineSheet>
        )}
        {/* data-nav-skip: استعادة التنقل تعيد الحقول بترتيبها على الصفحة، فقد تضع قيمة حقل قديم في «نوع البيع» وتفتح الفاتورة على الخيوط.
            إدخال الفاتورة تحفظه «المسودات غير المكتملة» وحدها. */}
        <div data-nav-skip="" className={`space-y-3.5 pb-20 md:pb-6 ${canAdjustSalesInvoiceZoom ? `invoice-form-zoom invoice-form-zoom-${invoiceZoomLevel}` : ''}`}>
          {documentState}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex w-full min-w-0 items-center gap-3 lg:w-auto">
              <button type="button" onClick={() => navigate(-1)} aria-label={t('page.cancel')} className="shrink-0 rounded-[9px] border border-[#E5E3EB] bg-white p-2.5 text-[#68657A] transition hover:bg-[#F8F8FA]">
                <ArrowRight className="h-5 w-5 ltr:rotate-180" />
              </button>
              <h2 className="min-w-0 text-xl font-bold leading-tight text-[#242333] sm:text-2xl">{pageTitle}</h2>
              {/* زرّا المحادثة والمساعد هنا بدل أن يطفوا فوق الأتواب والأرقام */}
              <div ref={setLauncherDock} data-testid="sales-launcher-dock" className="ms-auto flex shrink-0 items-center gap-2 empty:hidden print:hidden" />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <DraftSyncUI
                draft={invoiceDraft}
                hasContent={invoiceHasContent}
                inline
                texts={{
                  saving: t('entry.autosaveSaving'),
                  ok: t('entry.autosaveSaved'),
                  idle: t('entry.autosaveIdle'),
                  offline: t('entry.autosaveOffline'),
                  failed: t('entry.autosaveFailed'),
                }}
              />
              <span data-testid="sales-invoice-number" className="rounded-full border border-[#E5E3EB] bg-white px-3 py-1 text-[13px] font-bold text-[#242333]">
                {t('meta.invoiceNoLabel')}: <bdi>{isNumberPending ? t('entry.numberNew') : invoiceNumber}</bdi>
              </span>
              <DraftOffersMenuButton
                draft={invoiceDraft}
                hasContent={invoiceHasContent}
                label={i18n.language === 'tr' ? 'Fatura Taslağı' : 'مسودة فاتورة'}
              />
              {zoomButton}
            </div>
          </div>
          {accessNotices}

          <div className={`space-y-3.5 ${editBlocked || draftLoading ? 'pointer-events-none opacity-50' : ''}`} data-enter-scope>
            <section className={`grid gap-3 rounded-xl border border-[#E5E3EB] bg-white p-3.5 sm:grid-cols-2 ${isSales ? '' : 'lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]'}`}>
              <div data-sales-party className="space-y-1">
                <span className={entryLabelClass}>{t(isSales ? 'party.customerLabel' : 'party.supplierLabel')}</span>
                {partyPicker}
                {/* الرصيد السابق مالي: لا يظهر لمن لا يملك التسعير (محاسب/مدير). */}
                {partyBalanceLine}
              </div>
              <div>
                <span className={entryLabelClass}>{t('meta.warehouseLabel')}</span>
                {warehouseSelect}
              </div>
              {!isSales && (
                <div>
                  <label className="block">
                    <span className={entryLabelClass}>{t('meta.supplierInvoiceNoLabel')}</span>
                    <input type="text" value={supplierInvoiceNo} onChange={(e) => setSupplierInvoiceNo(e.target.value)} onKeyDown={focusNextFormControl} className={entryFieldClass()} dir="ltr" />
                  </label>
                </div>
              )}
            </section>

            {/* من 1024px: المسح والأتواب عمود ثابت تتمرر قائمته داخله، فلا يغطي الحقل أي سطر ويبقى الملخص بجانبه */}
            <div className="flex flex-col gap-3.5 lg:grid lg:grid-cols-[minmax(0,1fr)_360px] lg:items-start">
              <div className="contents lg:sticky lg:top-[106px] lg:flex lg:max-h-[calc(100dvh-106px-var(--page-bottom-bar,0px)-58px)] lg:min-w-0 lg:flex-col lg:gap-3.5">
                <RollScanBox
                  inputRef={salesScanInputRef}
                  onScan={(raw) => { scanFieldUsedRef.current = true; return salesScan.enqueue(raw); }}
                  pending={salesScan.pending}
                  stockLoading={rollsLoading}
                  disabled={formLocked || Boolean(savedInvoiceActions)}
                  onBulk={isSales ? () => setBulkOpen(true) : undefined}
                />
                <RollEntryList
                  rows={rollRows}
                  latestId={latestScannedLineId}
                  showPrices={canPostInvoice}
                  onEdit={setEditLineId}
                  onRemove={handleRemoveItem}
                  onAdd={isSales ? undefined : addManualLine}
                  inlineRows={inlineRollEntry ? items.map((item) => ({ id: item.id, total: numberValue(item.length) * numberValue(item.price), fields: renderLineFields(item, true) })) : undefined}
                />
              </div>
              <div className="min-w-0 space-y-3.5">
                <RollGroupSummary summary={summary} currency={currency} showPrices={canPostInvoice} renderPrice={renderGroupPrice} />

                {/* الحقول نفسها في مكان واحد: هنا، أو في نافذة الدفع عند فتحها من الشريط السفلي */}
                <section ref={paymentCardRef} style={paymentOpen ? { minHeight: paymentCardRef.current?.offsetHeight } : undefined} className="space-y-3 rounded-xl border border-[#E5E3EB] bg-white p-3.5" data-testid="sales-payment">
                  <h3 className="text-[17px] font-bold text-[#242333]">{t('entry.paymentTitle')}</h3>
                  {!paymentOpen && paymentFields}
                </section>

                <EntrySection
                  boxed
                  testId="sales-options"
                  title={t('entry.moreOptions')}
                  hint={optionsHint}
                  hasValue={receiveViaWarehouse || Boolean(headerNotes.trim()) || Boolean(customerOrderId) || date !== openedOn || manualRate || isCurrencyMismatch || Boolean(editInvoiceId && deliveryLocId)}
                >
                  <div>
                    <span className={entryLabelClass}>{t('typeField.label', { kind: t(isSales ? 'typeField.sale' : 'typeField.purchase') })}</span>
                    {unitModeSelect}
                  </div>
                  {isSales && (
                    <>
                      <button
                        type="button"
                        data-testid="sales-manual-add"
                        onClick={addManualLine}
                        className="inline-flex min-h-11 w-full items-center justify-center gap-1.5 rounded-[9px] border border-[#E5E3EB] bg-white px-3.5 text-sm font-bold text-[#242333] hover:bg-[#F8F8FA]"
                      >
                        <Plus className="h-4 w-4" /> {t('entry.manual')}
                      </button>
                      {orderImportBox}
                    </>
                  )}
                  {!isSales && (
                    <label className="flex items-start gap-2.5 text-sm font-bold text-[#242333]">
                      <input type="checkbox" checked={receiveViaWarehouse} onChange={(e) => setReceiveViaWarehouse(e.target.checked)} className="mt-1 h-4 w-4 accent-[#54349A]" />
                      <span>{t('entry.receiveViaWarehouse')}<span className="block text-xs font-semibold text-[#68657A]">{t('entry.receiveViaWarehouseHint')}</span></span>
                    </label>
                  )}
                  <div>
                    <span className={entryLabelClass}>{t('meta.dateLabel')}</span>
                    {dateField}
                  </div>
                  <div>
                    <div className="mb-1 flex flex-wrap items-center gap-2">
                      <span className="text-[13px] font-bold text-[#68657A]">{t('meta.currencyLabel')}</span>
                      {currencyPills}
                    </div>
                    {currencySelect}
                  </div>
                  {exchangeRateBox}
                  {deliveryLocationBox}
                  <div>
                    <span className={entryLabelClass}>{t('meta.notesLabel')}</span>
                    {notesField}
                  </div>
                </EntrySection>
              </div>
            </div>
          </div>
        </div>

        <EntryTotalsBar
          rollCount={summary.totals.rollCount}
          meters={summary.totals.totalMeters}
          kilos={summary.totals.soldKg}
          total={finalTotalAmount}
          remaining={advanceAmount > 0 ? Math.max(0, finalTotalAmount - advanceAmount) : null}
          currency={currency}
          showPrices={canPostInvoice}
          payment={{ text: paymentText, incomplete: cashboxMissing, onOpen: () => setPaymentOpen(true) }}
          primaryLabel={canPostInvoice ? (salesConfirmedEdit || purchaseConfirmedEdit ? t('page.saveEdits') : t('page.saveFinal')) : t('entry.saveForPricing')}
          onPrimary={canPostInvoice ? () => void saveRollInvoice('final') : salesConfirmedEdit || purchaseConfirmedEdit ? undefined : () => void saveRollInvoice('draft')}
          onDraft={canPostInvoice && !salesConfirmedEdit && !purchaseConfirmedEdit ? () => void saveRollInvoice('draft') : undefined}
          disabled={formLocked || Boolean(savedInvoiceActions)}
          busyLabel={saving ? t('entry.saving') : salesScan.pending > 0 ? t('entry.waitScan') : ''}
        />
      </div>
    );
  }

  return (
    <div data-nav-skip={isSales ? '' : undefined} className={`max-w-7xl mx-auto space-y-6 ${canAdjustSalesInvoiceZoom ? `invoice-form-zoom invoice-form-zoom-${invoiceZoomLevel}` : ''}`}>
      <DraftSyncUI draft={invoiceDraft} hasContent={invoiceHasContent} label={i18n.language === 'tr' ? 'Fatura Taslağı' : 'مسودة فاتورة'} />
      {overlays}
      {documentState}
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          <button onClick={() => navigate(-1)} className="p-2 bg-white border border-slate-200 rounded-lg text-slate-600 hover:bg-slate-50 transition">
            <ArrowRight className="w-5 h-5" />
          </button>
          <div>
            <h2 className="text-2xl font-bold text-slate-900">
              {pageTitle}
            </h2>
            <p className="text-slate-500 mt-1">{t('page.subtitle')}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <DraftOffersMenuButton
            draft={invoiceDraft}
            hasContent={invoiceHasContent}
            label={i18n.language === 'tr' ? 'Fatura Taslağı' : 'مسودة فاتورة'}
          />
          {zoomButton}
          <button onClick={() => navigate(-1)} className="bg-white border border-slate-200 text-slate-700 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-slate-50 transition shadow-sm font-medium">
            <X className="w-4 h-4" />
            <span className="hidden sm:inline">{t('page.cancel')}</span>
          </button>
          {!salesConfirmedEdit && !purchaseConfirmedEdit ? (
            <button onClick={() => handleSave('draft')} disabled={hasHardValidationErrors || draftLoading || editBlocked || editGated} className={canPostInvoice ? 'bg-amber-50 text-amber-700 border border-amber-200 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-amber-100 transition shadow-sm font-medium disabled:opacity-50' : 'bg-indigo-600 text-white px-6 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-700 transition shadow-sm font-medium disabled:opacity-50'}>
              <FileText className="w-4 h-4" />
              <span className="hidden sm:inline">{canPostInvoice ? t('page.saveDraft') : 'حفظ للتسعير (مسودة)'}</span>
            </button>
          ) : null}
          {canPostInvoice && <button onClick={() => handleSave('final')} disabled={hasHardValidationErrors || draftLoading || editBlocked || editGated} className="bg-indigo-600 text-white px-6 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-700 transition shadow-sm font-medium disabled:opacity-50">
            <Save className="w-4 h-4" />
            <span className="hidden sm:inline">{salesConfirmedEdit || purchaseConfirmedEdit ? t('page.saveEdits') : t('page.saveFinal')}</span>
          </button>}
        </div>
      </div>

      {accessNotices}

      <div
        className={`bg-white rounded-xl border border-slate-200 shadow-sm p-4 sm:p-6 space-y-6 ${editBlocked || draftLoading ? 'pointer-events-none opacity-50' : ''}`}
        data-enter-scope
      >
        {/* صف 1: العميل / المورد + نوع البيع (توب/متر أو كج) — الأول على الموبايل */}
        <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-3 items-start">
          <div className="space-y-2">
            <label className="text-sm font-bold text-slate-700">{isSales ? t('party.partyLabel') : t('party.supplierLabel')}</label>
            {partyPicker}
            {deliveryLocationBox}
            {/* الرصيد السابق مالي: لا يظهر لمن لا يملك التسعير (محاسب/مدير). */}
            {partyBalanceLine}
          </div>
          <div className="space-y-2">
            <label className="text-sm font-bold text-slate-700">{t('typeField.label', { kind: isSales ? t('typeField.sale') : t('typeField.purchase') })}</label>
            {unitModeSelect}
          </div>
        </div>

        {/* صف 2 (مبيعات): استيراد طلبية — شريط مضغوط */}
        {isSales ? orderImportBox : null}

        {/* صف 3: بيانات الفاتورة — شبكة 2×2 على الموبايل */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <div className="space-y-1.5">
            <label className="text-xs sm:text-sm font-bold text-slate-700">{t('meta.invoiceNoLabel')}</label>
            <input
              type="text"
              value={invoiceNumber}
              readOnly
              onKeyDown={focusNextFormControl}
              className={`w-full bg-slate-50 border border-slate-200 rounded-lg px-3 py-2 text-sm text-slate-600 focus:outline-none ${
                invoiceNumber === INVOICE_NUMBER_PENDING_LABEL || invoiceNumber === INVOICE_NUMBER_MISSING_LABEL
                  ? 'text-xs font-sans text-slate-500'
                  : 'font-mono'
              }`}
            />
          </div>
          <div className="space-y-1.5">
            <label className="text-xs sm:text-sm font-bold text-slate-700">{t('meta.dateLabel')}</label>
            {dateField}
          </div>
          <div className="space-y-1.5">
            <label className="text-xs sm:text-sm font-bold text-slate-700">{t('meta.warehouseLabel')}</label>
            {warehouseSelect}
          </div>
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <label className="text-xs sm:text-sm font-bold text-slate-700">{t('meta.currencyLabel')}</label>
              {currencyPills}
            </div>
            {currencySelect}
          </div>
        </div>

        {exchangeRateBox}

        {!isSales ? (
          <div className="space-y-2 max-w-md">
            <label className="text-sm font-bold text-slate-700">{t('meta.supplierInvoiceNoLabel')}</label>
            <input
              type="text"
              value={supplierInvoiceNo}
              onChange={(e) => setSupplierInvoiceNo(e.target.value)}
              onKeyDown={focusNextFormControl}
              className={inputClass()}
              dir="ltr"
            />
            <label className="flex items-start gap-2 pt-2 text-sm font-bold text-slate-700">
              <input type="checkbox" checked={receiveViaWarehouse} onChange={(e) => setReceiveViaWarehouse(e.target.checked)} className="mt-1" />
              <span>استلام عبر المخزن<span className="block text-xs font-normal text-slate-500">لا تُنشئ الفاتورة أتواباً ولا دفعات؛ يسجّل المخزن الاستلام (كاملاً أو على دفعات) من «استلام المشتريات»، بلا قيد مالي ثانٍ.</span></span>
            </label>
          </div>
        ) : null}

        <div className="space-y-2">
          <label className="text-sm font-bold text-slate-700">{t('meta.notesLabel')}</label>
          {notesField}
        </div>

        <section className="rounded-xl border border-cyan-200 bg-cyan-50/60 p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="text-sm font-bold text-cyan-900">{t('scanBox.title')}</div>
            {rollsLoading && (
              <div className="flex items-center gap-2 text-xs font-bold text-amber-700 bg-amber-50 border border-amber-200 rounded-full px-3 py-1">
                <span className="inline-block w-2 h-2 rounded-full bg-amber-500 animate-pulse" />
                {t('scanBox.loadingStock')}
              </div>
            )}
          </div>
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="text"
              value={scanInput}
              onChange={(e) => setScanInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  void handleDedicatedScanSubmit(e.currentTarget.value);
                }
              }}
              placeholder={t('scanBox.placeholder')}
              className="flex-1 bg-white border border-cyan-300 rounded-lg px-3 py-2 font-mono text-sm focus:outline-none focus:ring-2 focus:ring-cyan-400"
            />
            <button
              type="button"
              onClick={() => void handleDedicatedScanSubmit()}
              className="px-4 py-2 rounded-lg bg-cyan-700 text-white hover:bg-cyan-800 font-bold"
            >
              {t('scanBox.analyzeButton')}
            </button>
            {isSales && !isYarnMode && (
              <button
                type="button"
                onClick={() => setBulkOpen(true)}
                className="px-4 py-2 rounded-lg border border-cyan-700 bg-white text-cyan-800 hover:bg-cyan-50 font-bold"
              >
                إدخال باركودات بالجملة
              </button>
            )}
          </div>
          {scanMessage && <div className="text-xs font-bold text-cyan-800">{scanMessage}</div>}
        </section>

        <hr className="border-slate-100" />

        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-lg font-bold text-slate-900">{t('table.sectionTitle')}</h3>
            <div className="flex flex-wrap items-center gap-2">
              <button onClick={handleAddItem} className="bg-indigo-50 text-indigo-700 hover:bg-indigo-100 px-3 py-1.5 rounded-lg text-sm font-bold flex items-center gap-1 transition">
                <Plus className="w-4 h-4" /> {t('table.addItem')}
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-right text-sm border-collapse">
              <thead>
                <tr className="bg-slate-50 text-slate-600 border border-slate-200">
                  <th className="p-3 font-bold w-12 text-center">#</th>
                  <th className="p-3 font-bold min-w-[160px]">{t('table.colBarcode')}</th>
                  <th className="p-3 font-bold min-w-[220px]">{isYarnMode ? t('table.colYarnType') : t('table.colMaterial')}</th>
                  <th className="p-3 font-bold min-w-[120px]">{isYarnMode ? t('table.colSackCount') : t('table.colMaterialCode')}</th>
                  <th className="p-3 font-bold min-w-[130px]">{t('table.colColor')}</th>
                  {!isYarnMode && <th className="p-3 font-bold min-w-[120px]">{t('table.colColorCode')}</th>}
                  <th className="p-3 font-bold min-w-[120px]">{invoiceUnitMode === 'kg' ? t('table.colQuantityKg') : t('table.colQuantityMeter')}</th>
                  {invoiceUnitMode !== 'kg' && <th className="p-3 font-bold min-w-[112px]">{t('table.colWeightKg')}</th>}
                  {invoiceUnitMode === 'kg' && <th className="p-3 font-bold w-28">{t('table.colPrice')}</th>}
                  <th className="p-3 font-bold w-32">{t('table.colTotal')}</th>
                  <th className="p-3 font-bold w-12 text-center"></th>
                </tr>
              </thead>
              <tbody>
                {items.map((item, index) => {
                  const fields = renderLineFields(item);
                  return (
                    <tr key={item.id} data-invoice-item-row className="border-b border-x border-slate-200">
                      <td className="p-2 text-center font-bold text-slate-400">{index + 1}</td>
                      <td className="p-2">{fields.barcode}</td>
                      <td className="p-2">{fields.material}</td>
                      <td className="p-2">{fields.design}</td>
                      <td className="p-2">{fields.colorName}</td>
                      {!isYarnMode && <td className="p-2">{fields.colorCode}</td>}
                      <td className="p-2">{fields.quantity}</td>
                      {invoiceUnitMode !== 'kg' && <td className="p-2">{fields.weight}</td>}
                      {invoiceUnitMode === 'kg' && (
                        <td className="p-2">
                          <input
                            type="number"
                            min={isSales ? '0.01' : '0'}
                            value={item.price}
                            onChange={(e) => updateItem(item.id, 'price', e.target.value)}
                            onKeyDown={(e) => handleInvoiceLineEnter(e, item)}
                            title={getItemError(item, 'price')}
                            className={inputClass(Boolean(getItemError(item, 'price')))}
                          />
                        </td>
                      )}
                      <td className="p-2 font-bold text-slate-700 bg-slate-50 text-center font-mono text-xs">{(numberValue(item.length) * numberValue(item.price)).toFixed(2)}</td>
                      <td className="p-2 text-center">
                        <button onClick={() => handleRemoveItem(item.id)} disabled={items.length === 1} className="text-slate-400 hover:text-rose-500 disabled:opacity-30 transition p-1">
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot className="bg-slate-50 font-bold border-t border-slate-300 text-slate-700">
                <tr>
                  {/* الأعمدة الظاهرة قبل الكمية: # والباركود والخامة والكود واللون (وكود اللون لغير الخيوط) */}
                  <td colSpan={isYarnMode ? 5 : 6} className="p-3 text-left">{t('table.footerTotal')}</td>
                  <td className="p-3 font-mono" data-testid="footer-quantity">
                    {invoiceUnitMode === 'kg'
                      ? t('table.footerKgSuffix', { value: summary.totals.totalKg.toFixed(2) })
                      : t('table.footerMeterSuffix', { value: summary.totals.totalMeters.toFixed(2) })}
                  </td>
                  <td className="p-3 font-mono" data-testid="footer-weight">
                    {invoiceUnitMode === 'kg' ? null : t('table.footerKgSuffix', { value: summary.totals.totalKg.toFixed(2) })}
                  </td>
                  <td className="p-3 font-mono text-indigo-700" data-testid="footer-total">{money(totalAmount, currency)}</td>
                  <td></td>
                </tr>
              </tfoot>
            </table>
          </div>
        </div>

        <section className="rounded-xl border border-slate-200 bg-slate-50">
          <button type="button" onClick={() => setSummaryOpen(!summaryOpen)} className="w-full flex items-center justify-between px-5 py-4 text-right">
            <div>
              <h3 className="text-lg font-bold text-slate-900">
                {isYarnMode ? t('summary.titleByYarn') : t('summary.titleByMaterial')}
              </h3>
              <p className="text-sm text-slate-500">{isYarnMode ? t('summary.subtitleByYarn') : t('summary.subtitleByMaterial')}</p>
            </div>
            {summaryOpen ? <ChevronUp className="w-5 h-5 text-slate-500" /> : <ChevronDown className="w-5 h-5 text-slate-500" />}
          </button>

          {summaryOpen && (
            <div className="px-5 pb-5 space-y-4">
              <div className="overflow-x-auto bg-white border border-slate-200 rounded-lg">
                <table className="w-full text-sm text-right">
                  <thead className="bg-slate-100 text-slate-600">
                    <tr>
                      <th className="p-3">{isYarnMode ? t('summary.colYarn') : t('summary.colMaterialFabric')}</th>
                      <th className="p-3">{t('summary.colDesignCode')}</th>
                      <th className="p-3">{t('summary.colColorCount')}</th>
                      <th className="p-3">{isYarnMode ? t('summary.colBatchCount') : t('summary.colRollCount')}</th>
                      <th className="p-3">{invoiceUnitMode === 'kg' ? t('summary.colTotalWeightKg') : t('summary.colTotalMeters')}</th>
                      <th className="p-3">{invoiceUnitMode === 'kg' ? t('summary.colPricePerKilo') : t('summary.colPricePerMeter')}</th>
                      <th className="p-3">{t('summary.colTotal')}</th>
                      {invoiceUnitMode !== 'kg' && <th className="p-3">{t('summary.colTotalWeight')}</th>}
                    </tr>
                  </thead>
                  <tbody>
                    {summary.groups.map((group, groupIdx) => (
                      <tr key={`${group.materialName}-${group.designCode}-${group.unit}-${groupIdx}`} className="border-t border-slate-100" data-summary-unit={group.unit}>
                        <td className="p-3 font-bold">{group.materialName}</td>
                        <td className="p-3 font-mono text-xs">{group.designCode}</td>
                        <td className="p-3">{group.colorCount}</td>
                        <td className="p-3">{group.rollCount}</td>
                        <td className="p-3 font-mono">{(invoiceUnitMode === 'kg' || group.unit === 'kg' ? group.totalKg : group.totalMeters).toFixed(2)}</td>
                        <td className="p-3">
                          {renderGroupPrice(group)}
                        </td>
                        <td className="p-3 font-mono font-bold text-indigo-700">{money(group.totalAmount, currency)}</td>
                        {invoiceUnitMode !== 'kg' && <td className="p-3 font-mono">{group.totalKg.toFixed(2)}</td>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
                <SummaryStat label={isYarnMode ? t('summary.statTotalBatches') : t('summary.statTotalRolls')} value={summary.totals.rollCount.toString()} />
                {invoiceUnitMode === 'kg' ? (
                  <SummaryStat label={t('summary.statTotalWeightKg')} value={summary.totals.totalKg.toFixed(2)} />
                ) : (
                  <>
                    <SummaryStat label={t('summary.statTotalMeters')} value={summary.totals.totalMeters.toFixed(2)} />
                    <SummaryStat label={t('summary.statTotalWeight')} value={summary.totals.totalKg.toFixed(2)} />
                  </>
                )}
                <SummaryStat label={t('summary.statTotalCurrency', { currency })} value={money(summary.totals.totalAmount, currency)} />
                <SummaryStat label={t('summary.statGroupCount')} value={summary.totals.groupCount.toString()} />
              </div>
            </div>
          )}
        </section>

        <hr className="border-slate-100" />

        <div className="bg-slate-50 p-6 rounded-xl border border-slate-200 flex flex-col md:flex-row gap-8 justify-between items-start">
          <div className="w-full md:w-2/3 space-y-4">
            <h4 className="font-bold text-slate-900 border-b border-slate-200 pb-2">{t('payment.sectionTitle')}</h4>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
              <div className="space-y-2">
                <label className="text-sm font-bold text-slate-700">{t('payment.saleTypeLabel')}</label>
                {saleTypeSelect}
              </div>
              <div className="space-y-2">
                <label className="text-sm font-bold text-slate-700">{t('payment.cashboxLabel')}</label>
                {cashboxField}
              </div>
              {saleType === 'credit' && (
                <div className="space-y-2">
                  <label className="text-sm font-bold text-slate-700">{t('payment.advancePaymentLabel')}</label>
                  {advanceInput}
                </div>
              )}
            </div>
          </div>

          <div className="w-full md:w-1/3 bg-white p-4 rounded-lg shadow-sm border border-slate-200 space-y-3">
            <div className="flex justify-between items-center text-sm mb-2 border-b border-slate-100 pb-2">
              <span className="text-slate-600">{t('payment.materialsTotalLabel')}</span>
              <span className="font-bold font-mono">{money(totalAmount, currency)}</span>
            </div>
            {discountField}
            {taxField}
            <div className="space-y-1 pt-3 border-t border-slate-100">
              <label className="text-xs font-bold text-indigo-700">{t('payment.finalTotalLabel')}</label>
              <div className="w-full bg-indigo-50 border border-indigo-200 rounded px-3 py-2 text-indigo-900 font-bold text-lg text-left font-mono" dir="ltr">
                {money(finalTotalAmount, currency)}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};

const SummaryStat = ({ label, value }: { label: string; value: string }) => (
  <div className="bg-white border border-slate-200 rounded-lg p-3">
    <div className="text-xs font-bold text-slate-500 uppercase tracking-wide">{label}</div>
    <div className="mt-1 font-black text-slate-900 font-mono">{value}</div>
  </div>
);
