import type { FabricRollDto } from '../api/fabricRollsApi';
import { displayInventoryMaterialCode } from '../importDisplay';
import { resolveRollSaleUnit } from '../saleUnit';
import { isRollStrictlyAvailableForSale } from './rollAvailability';

/** ما يعرضه جدول «قائمة الأتواب» من رد الخادم، ومنه وحده تُحسب المجاميع والاقتراحات. */

export type RollStatusFilter = '' | 'AVAILABLE' | 'RESERVED' | 'AT_EXTERNAL_JOB' | 'INSPECTION' | 'DAMAGED' | 'SOLD' | 'TRANSFERRED' | 'INACTIVE';

export interface RollSearchResult {
  /** البحث الذي طُلبت له هذه الصفوف. */
  search: string;
  rows: FabricRollDto[];
}

export interface MaterialOption {
  code: string;
  materialName: string;
  rollCount: number;
  totalMeters: number;
  totalKg: number;
  meterRollCount: number;
  kgRollCount: number;
}

const same = (a: string, b: string) => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase();
const nameOf = (roll: FabricRollDto) => String(roll.item_name ?? '').trim();
const codeOf = (roll: FabricRollDto) => displayInventoryMaterialCode(roll).trim();

/** الخادم يعيد المحجوز مع «المتاح للبيع»، فالفلترة الأخيرة هنا. */
export function visibleRolls(rows: FabricRollDto[], onlyAvailable: boolean, status: RollStatusFilter): FabricRollDto[] {
  if (onlyAvailable) return rows.filter(isRollStrictlyAvailableForSale);
  if (!status) return rows;
  return rows.filter((r) => {
    const inspection = Boolean(r.inspection_hold_ref && String(r.inspection_hold_ref).trim());
    const reserved = r.status === 'RESERVED' || Boolean(r.has_active_reservation);
    if (status === 'INSPECTION') return inspection;
    if (status === 'RESERVED') return !inspection && reserved;
    if (status === 'AVAILABLE') return !inspection && !reserved && r.status === 'AVAILABLE';
    return !inspection && r.status === status;
  });
}

/** سطر لكل (خامة + كود) يطابق اسمها أو كودها البحث، بعدد وكمية الصفوف المعروضة نفسها. المتر والكيلو منفصلان. */
export function materialOptions(rows: FabricRollDto[], search: string): MaterialOption[] {
  const needle = search.trim().toLocaleLowerCase();
  if (!needle) return [];
  const byKey = new Map<string, MaterialOption>();
  for (const roll of rows) {
    const materialName = nameOf(roll), code = codeOf(roll);
    if (!materialName || !(materialName.toLocaleLowerCase().includes(needle) || code.toLocaleLowerCase().includes(needle))) continue;
    const key = `${materialName.toLocaleLowerCase()}\u0001${code.toLocaleLowerCase()}`;
    const option = byKey.get(key) ?? { materialName, code, rollCount: 0, totalMeters: 0, totalKg: 0, meterRollCount: 0, kgRollCount: 0 };
    const { unit, quantity: qty } = resolveRollSaleUnit({
      itemUnit: roll.item_unit, entryBasis: roll.entry_basis, lengthM: roll.length_m, actualWeightKg: roll.actual_weight_kg, calculatedWeightKg: roll.calculated_weight_kg,
    });
    option.rollCount += 1;
    if (unit === 'kg') { option.kgRollCount += 1; option.totalKg += qty ?? 0; }
    else if (unit === 'meter') { option.meterRollCount += 1; option.totalMeters += qty ?? 0; }
    byKey.set(key, option);
  }
  return [...byKey.values()].sort((a, b) => a.materialName.localeCompare(b.materialName, undefined, { sensitivity: 'base' })
    || a.code.localeCompare(b.code, undefined, { numeric: true, sensitivity: 'base' }));
}

export function rollsOfMaterial(rows: FabricRollDto[], code: string, materialName: string): FabricRollDto[] {
  if (!code && !materialName) return rows;
  return rows.filter((roll) => same(codeOf(roll), code) && (!materialName || same(nameOf(roll), materialName)));
}

/** هل تخص هذه النتيجة ما هو مكتوب الآن؟ غير ذلك لا تُعرض صفوفها ولا مجاميعها ولا اقتراحاتها. */
export const isResultFor = (result: Pick<RollSearchResult, 'search'>, typed: string) => result.search === typed.trim();

/** يقبل رد آخر طلب فقط، مهما تأخرت الردود السابقة. */
export function latestOnly() {
  let last = 0;
  return () => {
    const id = ++last;
    return () => id === last;
  };
}
