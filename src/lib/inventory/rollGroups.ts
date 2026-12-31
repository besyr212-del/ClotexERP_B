export interface GroupableRoll {
  id: string;
  barcode: string;
  material: string;
  design: string;
  color: string;
  colorCode: string;
  /** بالمتر أو بالكيلو؛ اليارد يُحوَّل قبل التجميع. */
  quantity: number;
  unit: 'm' | 'kg';
}

export interface RollTotals { count: number; meters: number; kg: number }
export interface ColorGroup extends RollTotals { key: string; color: string; colorCode: string; rolls: GroupableRoll[]; ids: string[] }
export interface MaterialGroup extends RollTotals { key: string; material: string; design: string; colors: ColorGroup[]; ids: string[] }

const round = (n: number) => Math.round(n * 100) / 100;
const norm = (v: string) => v.trim().replace(/\s+/g, ' ').toLowerCase();

export function rollTotals(rolls: readonly GroupableRoll[]): RollTotals {
  const sum = (unit: 'm' | 'kg') => round(rolls.reduce((n, r) => n + (r.unit === unit ? r.quantity : 0), 0));
  return { count: rolls.length, meters: sum('m'), kg: sum('kg') };
}

function groupBy(rolls: readonly GroupableRoll[], keyOf: (r: GroupableRoll) => string): Map<string, GroupableRoll[]> {
  const map = new Map<string, GroupableRoll[]>();
  for (const roll of rolls) {
    const key = keyOf(roll);
    const list = map.get(key);
    if (list) list.push(roll);
    else map.set(key, [roll]);
  }
  return map;
}

/** خامة مع دسانها، ثم ألوانها، بترتيب أول ظهور. */
export function groupRolls(rolls: readonly GroupableRoll[]): MaterialGroup[] {
  return [...groupBy(rolls, (r) => `${norm(r.material)}|${norm(r.design)}`)].map(([key, list]) => ({
    key,
    material: list[0].material,
    design: list[0].design,
    ids: list.map((r) => r.id),
    ...rollTotals(list),
    colors: [...groupBy(list, (r) => `${norm(r.color)}|${norm(r.colorCode)}`)].map(([colorKey, colorRolls]) => ({
      key: `${key}|${colorKey}`,
      color: colorRolls[0].color,
      colorCode: colorRolls[0].colorCode,
      rolls: colorRolls,
      ids: colorRolls.map((r) => r.id),
      ...rollTotals(colorRolls),
    })),
  }));
}

export type Picked = 'all' | 'some' | 'none';
export function pickedState(ids: readonly string[], picked: ReadonlySet<string>): Picked {
  const n = ids.filter((id) => picked.has(id)).length;
  return n === 0 ? 'none' : n === ids.length ? 'all' : 'some';
}
