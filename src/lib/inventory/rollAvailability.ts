import type { FabricRollDto, RollStatus } from '../api/fabricRollsApi';

const LEN_EPS = 1e-6;

/** Numeric meters on a roll row (API snake_case or mixed payloads). */
export function getRollLengthMeters(roll: FabricRollDto | Record<string, unknown>): number {
  const r = roll as Record<string, unknown>;
  const raw = r.length_m ?? r.lengthM ?? r.meters ?? r.length;
  const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
}

function rollStatus(roll: FabricRollDto | Record<string, unknown>): RollStatus | string {
  const s = (roll as Record<string, unknown>).status;
  return typeof s === 'string' ? s : '';
}

const BLOCKED_SALE_STATUSES = new Set(['SOLD', 'INACTIVE', 'DAMAGED', 'TRANSFERRED']);

/**
 * Roll is sellable from warehouse stock: AVAILABLE and positive length.
 * (RESERVED / SOLD / INACTIVE / DAMAGED / TRANSFERRED are excluded via status check.)
 */
export function isRollAvailableForSale(roll: FabricRollDto | Record<string, unknown>): boolean {
  if (rollStatus(roll) !== 'AVAILABLE') return false;
  return getRollLengthMeters(roll) > LEN_EPS;
}

/**
 * Roll may be added to a sales invoice line (including zero-length AVAILABLE rolls
 * that get length completed from the invoice).
 */
export function isRollApplicableToSalesInvoice(roll: FabricRollDto | Record<string, unknown>): boolean {
  const status = rollStatus(roll);
  if (BLOCKED_SALE_STATUSES.has(status)) return false;
  return status === 'AVAILABLE' || status === 'RESERVED';
}

export function rollNeedsLengthCompletionFromInvoice(roll: FabricRollDto | Record<string, unknown>): boolean {
  return isRollApplicableToSalesInvoice(roll) && getRollLengthMeters(roll) <= LEN_EPS;
}

/** Roll is linked to a draft sales invoice (shown in inventory with draft badge). */
export function isRollInDraftSalesInvoice(roll: FabricRollDto | Record<string, unknown>): boolean {
  const r = roll as Record<string, unknown>;
  return Boolean(String(r.draft_sales_invoice_id ?? '').trim() || String(r.draft_sales_invoice_no ?? '').trim());
}

/** True if payload looks like a fabric roll row (has barcode) vs a bare fabric-item suggestion. */
export function isFabricRollStockRow(stock: Record<string, unknown>): boolean {
  return Boolean(String(stock.barcode ?? '').trim());
}

const BLOCKED_INSPECTION_DISPOSITIONS = new Set([
  'SCRAP_PENDING',
  'SCRAPPED',
  'DEFECTIVE',
  'REWORK',
  'PENDING_DECISION',
]);

/**
 * الوزن المسجّل (الفعلي أو المحسوب) لتوب الوزن بالكيلو فقط — لا يُستعمل length_m ككيلو أبداً.
 * يعيد null إذا لم يوجد وزن مسجّل (> 0).
 */
export function getRollWeightKg(roll: FabricRollDto | Record<string, unknown>): number | null {
  const r = roll as Record<string, unknown>;
  for (const raw of [r.actual_weight_kg, r.actualWeightKg, r.calculated_weight_kg, r.calculatedWeightKg]) {
    if (raw == null || String(raw).trim() === '') continue;
    const n = typeof raw === 'number' ? raw : Number(String(raw).replace(',', '.'));
    if (Number.isFinite(n) && n > LEN_EPS) return n;
  }
  return null;
}

/** هل التوب موقوف/مستبعد عن المتاح للبيع (تعليق فحص أو قرار فحص معيب/معلّق أو مرتجع معيب غير محلول). */
export function isRollHeld(roll: FabricRollDto | Record<string, unknown>): boolean {
  const r = roll as Record<string, unknown>;
  if (String(r.inspection_hold_ref ?? r.inspectionHoldRef ?? '').trim()) return true;
  const disp = String(r.inspection_disposition ?? r.inspectionDisposition ?? '').trim().toUpperCase();
  if (disp && BLOCKED_INSPECTION_DISPOSITIONS.has(disp)) return true;
  if (r.has_unresolved_defective_return === true || r.defective_unresolved === true) return true;
  return false;
}

/**
 * الاستثناء الوحيد لإضافة توب لم يرجعه استعلام الرصيد (onlyAvailable مع length_m > 0):
 * توب وزن (WEIGHT) طوله 0 وله وزن مسجّل ومؤكَّد من السيرفر أنه غير موقوف.
 */
export function canIncludeMissingRollInBalance(
  roll: FabricRollDto | Record<string, unknown>,
  serverVerifiedUnheld: boolean,
): boolean {
  if (!serverVerifiedUnheld) return false;
  const st = rollStatus(roll);
  if (st !== 'AVAILABLE' && st !== 'RESERVED') return false;
  if (isRollHeld(roll)) return false;
  const r = roll as Record<string, unknown>;
  if (r.entry_basis !== 'WEIGHT') return false;
  if (getRollLengthMeters(roll) > LEN_EPS) return false;
  return getRollWeightKg(roll) !== null;
}

export interface RollAvailabilitySummary {
  rolls: { physical: number; reserved: number; available: number };
  meters: { physical: number; reserved: number; available: number };
  kg: { physical: number; reserved: number; available: number };
}

/**
 * مصدر التوفر الموحّد على العميل (يطابق inventoryAvailabilityService على الخادم):
 * الفعلي = AVAILABLE + RESERVED غير الموقوفة؛ المحجوز = RESERVED؛ المتاح = AVAILABLE.
 * أتواب الوزن بالكيلو لا تدخل الأمتار ولا يُستعمل length_m ككيلو أبداً (إن لم يُسجّل وزن تُحسب بالعدد وكميتها 0 كغ).
 */
export function summarizeRollAvailability(rolls: Array<FabricRollDto | Record<string, unknown>>): RollAvailabilitySummary {
  const out: RollAvailabilitySummary = {
    rolls: { physical: 0, reserved: 0, available: 0 }, meters: { physical: 0, reserved: 0, available: 0 }, kg: { physical: 0, reserved: 0, available: 0 },
  };
  for (const roll of rolls) {
    const st = rollStatus(roll);
    if (st !== 'AVAILABLE' && st !== 'RESERVED') continue;
    if (isRollHeld(roll)) continue;
    const r = roll as Record<string, unknown>;
    const weight = r.entry_basis === 'WEIGHT';
    const keys: Array<'physical' | 'reserved' | 'available'> = st === 'RESERVED' ? ['physical', 'reserved'] : ['physical', 'available'];
    if (weight) {
      const kg = getRollWeightKg(roll) ?? 0;
      for (const k of keys) { out.rolls[k] += 1; out.kg[k] += kg; }
    } else {
      const m = getRollLengthMeters(roll);
      if (m <= LEN_EPS) continue;
      for (const k of keys) { out.rolls[k] += 1; out.meters[k] += m; }
    }
  }
  return out;
}
