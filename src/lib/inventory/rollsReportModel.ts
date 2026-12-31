import type { FabricRollDto } from '../api/fabricRollsApi';
import { resolveRollSaleUnit } from '../saleUnit';
import { displayImportedColorCode, displayImportedColorName, displayItemCode } from '../importDisplay';

/**
 * نموذج بيانات كشف جرد الأتواب (التفصيلي والإجمالي) — مصدر واحد للأرقام فيتطابق الكشفان عند الفلاتر نفسها.
 *
 * - وحدة التوب الأساسية: كيلو للتوب المُدخل بالوزن (كميته المتبقية الفعلية في length_m)، وإلا متر. لا يُخلط المتر والكيلو أبداً.
 * - المحجوز كما في القائمة: حالة RESERVED (الكامل، أو الجزء الفعلي لبند المسودة reserved_qty)، أو توب متاح عليه حجز نشط. المعيب/المباع/غير النشط ليس حجزاً تجارياً.
 * - المتاح للبيع = الكمية − المحجوز − غير المتاح (تحت الفحص/مباع/معيب/غير نشط/محوّل/عند المصنع).
 */
export type QtyUnit = 'm' | 'kg';

const EPS = 1e-6;
const RESERVABLE_OR_AVAILABLE = new Set(['AVAILABLE', 'RESERVED']);

export interface UnitTotals { rolls: number; qty: number; reserved: number; unavailable: number }
export interface Totals { rolls: number; m: UnitTotals; kg: UnitTotals }

export interface PreparedRoll {
  roll: FabricRollDto;
  barcode: string;
  unit: QtyUnit;
  qty: number;
  /** الكمية المحجوزة فعلياً (0 لغير المحجوز) */
  reserved: number;
  /** كمية غير متاحة للبيع (حالة غير AVAILABLE/RESERVED، أو تحت الفحص) */
  unavailable: number;
  lot: string;
}

export interface ColorGroup { name: string; code: string; rolls: PreparedRoll[]; totals: Totals }
export interface ItemGroup { name: string; code: string; colors: ColorGroup[]; totals: Totals }
export interface RollsReportModel {
  items: ItemGroup[]; grand: Totals; rollsCount: number; hasLots: boolean;
  /** أتواب كميتها هنا (length_m) غير المعروضة في القائمة (الوزن الفعلي أولا، ووحدة الخامة): تُذكر للمستخدم ولا تُصحَّح. */
  listMismatch: PreparedRoll[];
}

/** نوع الكشف. «summary» و«detail» محفوظان في أجهزة المستخدمين من قبل. */
export type RollsReportKind = 'item' | 'summary' | 'colorLot' | 'detail';
export const ROLLS_REPORT_KINDS: RollsReportKind[] = ['item', 'summary', 'colorLot', 'detail'];

export interface SummaryLine {
  itemName: string; itemCode: string; colorName: string; colorCode: string; lot: string; unit: QtyUnit;
  rolls: number; qty: number; reserved: number; unavailable: number; net: number;
}

const num = (v: unknown): number => {
  const n = typeof v === 'number' ? v : Number(String(v ?? '').replace(',', '.'));
  return Number.isFinite(n) ? n : 0;
};
const round3 = (n: number) => Math.round(n * 1000) / 1000;

export const emptyUnitTotals = (): UnitTotals => ({ rolls: 0, qty: 0, reserved: 0, unavailable: 0 });
export const emptyTotals = (): Totals => ({ rolls: 0, m: emptyUnitTotals(), kg: emptyUnitTotals() });

export function rollUnit(roll: Pick<FabricRollDto, 'entry_basis'>): QtyUnit {
  return roll.entry_basis === 'WEIGHT' ? 'kg' : 'm';
}

export function prepareRoll(roll: FabricRollDto): PreparedRoll {
  const unit = rollUnit(roll);
  const qty = Math.max(0, num(roll.length_m));
  let reserved = 0;
  let unavailable = 0;
  if (roll.quality_hold || String(roll.inspection_hold_ref ?? '').trim()) {
    unavailable = qty;
  } else if (roll.status === 'RESERVED' || (roll.status === 'AVAILABLE' && roll.has_active_reservation)) {
    const r = num(roll.reserved_qty);
    // لا حجز جزئي مسجَّل → كامل التوب؛ ولا يتجاوز المحجوز كمية التوب
    reserved = r > EPS ? Math.min(r, qty) : qty;
  } else if (!RESERVABLE_OR_AVAILABLE.has(String(roll.status))) {
    unavailable = qty;
  }
  return { roll, barcode: String(roll.barcode ?? ''), unit, qty, reserved, unavailable, lot: String(roll.lot_no ?? '').trim() };
}

function differsFromList({ roll, unit, qty }: PreparedRoll): boolean {
  const list = resolveRollSaleUnit({ itemUnit: roll.item_unit, entryBasis: roll.entry_basis, lengthM: roll.length_m, actualWeightKg: roll.actual_weight_kg, calculatedWeightKg: roll.calculated_weight_kg });
  return (list.unit === 'kg' ? 'kg' : 'm') !== unit || Math.abs((list.quantity ?? 0) - qty) > 0.005;
}

export function addToTotals(t: Totals, p: PreparedRoll): void {
  const u = t[p.unit];
  t.rolls += 1; u.rolls += 1;
  u.qty = round3(u.qty + p.qty);
  u.reserved = round3(u.reserved + p.reserved);
  u.unavailable = round3(u.unavailable + p.unavailable);
}

export const netAvailable = (u: Pick<UnitTotals, 'qty' | 'reserved' | 'unavailable'>): number =>
  Math.max(0, round3(u.qty - u.reserved - u.unavailable));

const collator = new Intl.Collator('ar', { numeric: true, sensitivity: 'base' });
const cmp = (a: string, b: string) => (a === b ? 0 : collator.compare(a, b));

export function buildRollsReportModel(rolls: FabricRollDto[]): RollsReportModel {
  // لا تكرار: توب واحد بمعرّفه مرة واحدة فقط
  const seen = new Set<string>();
  const prepared: Array<PreparedRoll & { itemName: string; itemCode: string; colorName: string; colorCode: string }> = [];
  for (const roll of rolls) {
    if (roll.id && seen.has(roll.id)) continue;
    if (roll.id) seen.add(roll.id);
    prepared.push({
      ...prepareRoll(roll),
      itemName: String(roll.item_name || '—').trim() || '—',
      itemCode: displayItemCode(roll.internal_code, roll.supplier_code_item),
      colorName: displayImportedColorName(roll.color_name_ar || roll.color_name_tr),
      colorCode: displayImportedColorCode(roll.color_code),
    });
  }
  prepared.sort((a, b) =>
    cmp(a.itemName, b.itemName) || cmp(a.itemCode, b.itemCode)
    || cmp(a.colorName, b.colorName) || cmp(a.colorCode, b.colorCode)
    || cmp(a.lot, b.lot) || cmp(a.barcode, b.barcode));

  const grand = emptyTotals();
  const itemMap = new Map<string, ItemGroup>();
  const colorMap = new Map<string, ColorGroup>();
  for (const p of prepared) {
    const ik = `${p.itemName}\u0000${p.itemCode}`;
    let item = itemMap.get(ik);
    if (!item) { item = { name: p.itemName, code: p.itemCode, colors: [], totals: emptyTotals() }; itemMap.set(ik, item); }
    const ck = `${ik}\u0000${p.colorName}\u0000${p.colorCode}`;
    let color = colorMap.get(ck);
    if (!color) { color = { name: p.colorName, code: p.colorCode, rolls: [], totals: emptyTotals() }; colorMap.set(ck, color); item.colors.push(color); }
    color.rolls.push(p);
    addToTotals(color.totals, p); addToTotals(item.totals, p); addToTotals(grand, p);
  }
  return { items: [...itemMap.values()], grand, rollsCount: prepared.length, hasLots: prepared.some((p) => p.lot !== ''), listMismatch: prepared.filter(differsFromList) };
}

/** أسطر الكشف الإجمالي: سطر لكل لون (وللوت عند وجود لوطات، ولكل وحدة قياس حتى لا تُخلط). */
export function summaryLinesOf(item: ItemGroup, color: Pick<ColorGroup, 'name' | 'code' | 'rolls'>, splitByLot: boolean): SummaryLine[] {
  const map = new Map<string, SummaryLine>();
  for (const p of color.rolls) {
    const lot = splitByLot ? p.lot : '';
    const k = `${lot}\u0000${p.unit}`;
    let l = map.get(k);
    if (!l) {
      l = { itemName: item.name, itemCode: item.code, colorName: color.name, colorCode: color.code, lot, unit: p.unit, rolls: 0, qty: 0, reserved: 0, unavailable: 0, net: 0 };
      map.set(k, l);
    }
    l.rolls += 1;
    l.qty = round3(l.qty + p.qty);
    l.reserved = round3(l.reserved + p.reserved);
    l.unavailable = round3(l.unavailable + p.unavailable);
  }
  const lines = [...map.values()];
  for (const l of lines) l.net = netAvailable(l);
  return lines.sort((a, b) => cmp(a.lot, b.lot) || cmp(a.unit, b.unit));
}

/** أسطر خامة واحدة حسب نوع الكشف (كل الأنواع عدا التفصيلي). */
export function linesOfItem(item: ItemGroup, kind: Exclude<RollsReportKind, 'detail'>): SummaryLine[] {
  if (kind === 'item') return summaryLinesOf(item, { name: '', code: '', rolls: item.colors.flatMap((c) => c.rolls) }, false);
  return item.colors.flatMap((color) => summaryLinesOf(item, color, kind === 'colorLot'));
}
