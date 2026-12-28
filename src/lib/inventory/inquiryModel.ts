import type { FabricRollDto } from '../api/fabricRollsApi';
import type { ApiFabricItem, InquiryColor } from '../api/fabricItemsApi';
import { displayItemCode } from '../importDisplay';
import { normalizeItemUnit } from '../saleUnit';
import { summarizeRollAvailability, type RollAvailabilitySummary } from './rollAvailability';

/** لكل خامة ودسان وحدة بيع واحدة؛ mixed حالة تاريخية تُعرض فيها الوحدتان منفصلتين مع تنبيه. */
export type InquiryUnit = 'meter' | 'kg' | 'mixed';

export interface MaterialHit {
  key: string;
  name: string;
  code: string;
  itemIds: string[];
  unit: InquiryUnit;
  stock: RollAvailabilitySummary;
}
export interface StockPlace { key: string; warehouse: string; lot: string; stock: RollAvailabilitySummary; rolls: FabricRollDto[] }
export interface HeldStock { rolls: number; meters: number; kg: number }
export interface ColorRow {
  key: string;
  /** أول معرّف لون له أتواب، وإلا أول معرّف معروف. */
  colorId: string | null;
  name: string;
  nameTr: string;
  code: string;
  stock: RollAvailabilitySummary;
  held: HeldStock;
  places: StockPlace[];
}

const fold = (value: string | null | undefined) => (value ?? '').trim().toLowerCase();
/** لون بلا كود يُخزَّن أحياناً وكوده اسمه أو صفر: لون واحد لا اثنان. */
export const colorKey = (name: string | null | undefined, code: string | null | undefined) => {
  const c = fold(code);
  return `${fold(name)}|${c === '0' || c === fold(name) ? '' : c}`;
};
export const materialKey = (name: string | null | undefined, code: string | null | undefined) => `${fold(name)}|${fold(code)}`;
const rollCode = (roll: FabricRollDto) => displayItemCode(roll.internal_code, roll.supplier_code_item).trim();

export function unitOf(rolls: FabricRollDto[], fallback: InquiryUnit = 'meter'): InquiryUnit {
  const kg = rolls.some((r) => r.entry_basis === 'WEIGHT');
  const meter = rolls.some((r) => r.entry_basis !== 'WEIGHT');
  if (kg && meter) return 'mixed';
  return kg ? 'kg' : meter ? 'meter' : fallback;
}

/** نتائج البحث: بطاقة لكل خامة + كود، حتى لو كانت موزعة على عدة أصناف في الخادم أو بلا رصيد. */
export function groupMaterials(rolls: FabricRollDto[], items: ApiFabricItem[]): MaterialHit[] {
  const groups = new Map<string, { name: string; code: string; ids: Set<string>; rolls: FabricRollDto[]; unit: InquiryUnit }>();
  const group = (name: string, code: string) => {
    const key = materialKey(name, code);
    let g = groups.get(key);
    if (!g) { g = { name: name.trim() || code || '—', code, ids: new Set(), rolls: [], unit: 'meter' }; groups.set(key, g); }
    return g;
  };
  for (const item of items) {
    const g = group(item.name, displayItemCode(item.internal_code, item.supplier_code).trim());
    g.ids.add(item.id);
    if (normalizeItemUnit(item.unit) === 'kg') g.unit = 'kg';
  }
  for (const roll of rolls) {
    const g = group(roll.item_name ?? '', rollCode(roll));
    g.ids.add(roll.item_id); g.rolls.push(roll);
  }
  const size = (hit: MaterialHit) => hit.stock.rolls.physical;
  return [...groups.entries()]
    .map(([key, g]) => ({ key, name: g.name, code: g.code, itemIds: [...g.ids], unit: unitOf(g.rolls, g.unit), stock: summarizeRollAvailability(g.rolls) }))
    .sort((a, b) => size(b) - size(a) || a.name.localeCompare(b.name));
}

/** أتواب التوب المتاح والمحجوز حسب المستودع ثم اللوط. */
export function groupPlaces(rolls: FabricRollDto[]): StockPlace[] {
  const places = new Map<string, StockPlace>();
  for (const roll of rolls) {
    const lot = (roll.lot_no ?? '').trim();
    const key = `${roll.warehouse_id}|${lot}`;
    const place = places.get(key) ?? { key, warehouse: roll.warehouse_name ?? '—', lot, stock: summarizeRollAvailability([]), rolls: [] };
    place.rolls.push(roll); places.set(key, place);
  }
  return [...places.values()]
    .map((place) => ({ ...place, stock: summarizeRollAvailability(place.rolls) }))
    .sort((a, b) => a.warehouse.localeCompare(b.warehouse) || a.lot.localeCompare(b.lot, undefined, { numeric: true }));
}

export interface KnownColor extends Partial<InquiryColor> { name_ar: string; name_tr: string; color_code: string }

/** جدول الألوان: كل لون معروف للخامة ولو نفد، والمتوفر أولاً. */
export function buildColorRows(rolls: FabricRollDto[], known: KnownColor[]): ColorRow[] {
  const rows = new Map<string, ColorRow & { rolls: FabricRollDto[] }>();
  const row = (name: string, nameTr: string, code: string, colorId: string | null) => {
    const key = colorKey(name || nameTr, code);
    let r = rows.get(key);
    if (!r) {
      r = { key, colorId, name: name.trim() || nameTr.trim(), nameTr: nameTr.trim(), code: key.split('|')[1] ? code.trim() : '', stock: summarizeRollAvailability([]), held: { rolls: 0, meters: 0, kg: 0 }, places: [], rolls: [] };
      rows.set(key, r);
    }
    r.nameTr ||= nameTr.trim(); r.colorId ??= colorId;
    return r;
  };
  for (const roll of rolls) {
    const r = row(roll.color_name_ar ?? '', roll.color_name_tr ?? '', roll.color_code ?? '', roll.color_id);
    r.rolls.push(roll);
  }
  for (const color of known) {
    const held = Number(color.held_rolls) || 0;
    if (!color.color_id && !held && !color.name_ar && !color.name_tr && !color.color_code) continue;      // أتواب قديمة بلا لون ونفدت
    const r = row(color.name_ar, color.name_tr, color.color_code, color.color_id ?? null);
    r.held = { rolls: r.held.rolls + held, meters: r.held.meters + (Number(color.held_meters) || 0), kg: r.held.kg + (Number(color.held_kg) || 0) };
  }
  const rank = (r: ColorRow) => (r.stock.rolls.available ? 0 : r.stock.rolls.physical || r.held.rolls ? 1 : 2);
  return [...rows.values()]
    .map(({ rolls: own, ...r }) => ({ ...r, stock: summarizeRollAvailability(own), places: groupPlaces(own) }))
    .sort((a, b) => rank(a) - rank(b) || b.stock.meters.available + b.stock.kg.available - a.stock.meters.available - a.stock.kg.available || a.name.localeCompare(b.name));
}
