/**
 * فرز مركزي مشترك لأكواد الألوان بالترتيب الرقمي الطبيعي (Natural Sorting).
 * - يعامل V وv بالطريقة نفسها دون تغيير النص الأصلي للكود (يحافظ على V01 كما هو).
 * - لا يدمج ولا يحذف الأكواد المتساوية رقمياً، ولا يملأ الأكواد الناقصة أو يعيد الترقيم.
 * - يضع الألوان بلا كود في نهاية القائمة دائماً (تصاعدياً وتنازلياً).
 * - يدعم الأكواد الأخرى التي لا تبدأ بحرف V بنفس الترتيب الطبيعي.
 */

export type ColorSortMode = 'CODE_ASC' | 'CODE_DESC' | 'NAME_ASC';

export const DEFAULT_COLOR_SORT_MODE: ColorSortMode = 'CODE_ASC';

export const COLOR_SORT_OPTIONS: ReadonlyArray<{ value: ColorSortMode; label: string }> = [
  { value: 'CODE_ASC', label: 'كود اللون تصاعدياً' },
  { value: 'CODE_DESC', label: 'كود اللون تنازلياً' },
  { value: 'NAME_ASC', label: 'اسم اللون أبجدياً' },
];

const TOKEN_RE = /\d+|\D+/g;

function cleanStr(v: string | null | undefined): string {
  return String(v ?? '').trim();
}

function compareDigitToken(a: string, b: string): number {
  const na = a.replace(/^0+/, '') || '0';
  const nb = b.replace(/^0+/, '') || '0';
  if (na.length !== nb.length) return na.length < nb.length ? -1 : 1;
  if (na !== nb) return na < nb ? -1 : 1;
  return 0;
}

/**
 * مقارنة نصين بالترتيب الرقمي الطبيعي.
 * النصوص الفارغة تُوضع دائماً في نهاية القائمة سواء في التصاعدي أو التنازلي.
 */
export function compareColorCodes(
  rawA: string | null | undefined,
  rawB: string | null | undefined,
  dir: 'asc' | 'desc' = 'asc',
): number {
  const a = cleanStr(rawA);
  const b = cleanStr(rawB);
  const aEmpty = a.length === 0;
  const bEmpty = b.length === 0;
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1;
  if (bEmpty) return -1;

  const ta = a.match(TOKEN_RE) ?? [];
  const tb = b.match(TOKEN_RE) ?? [];
  const len = Math.min(ta.length, tb.length);
  const sign = dir === 'desc' ? -1 : 1;

  for (let i = 0; i < len; i += 1) {
    const pa = ta[i];
    const pb = tb[i];
    const aNum = /^\d+$/.test(pa);
    const bNum = /^\d+$/.test(pb);
    let cmp = 0;
    if (aNum && bNum) {
      cmp = compareDigitToken(pa, pb);
    } else if (!aNum && !bNum) {
      const la = pa.toLowerCase();
      const lb = pb.toLowerCase();
      if (la !== lb) cmp = la.localeCompare(lb, 'en', { sensitivity: 'base' });
    } else {
      cmp = aNum ? -1 : 1;
    }
    if (cmp !== 0) return cmp * sign;
  }

  if (ta.length !== tb.length) return (ta.length - tb.length) * sign;

  const rawCmp = a.localeCompare(b, 'en', { numeric: false, sensitivity: 'variant' });
  return rawCmp * sign;
}

export function compareColorNames(rawA: string | null | undefined, rawB: string | null | undefined): number {
  const a = cleanStr(rawA);
  const b = cleanStr(rawB);
  const aEmpty = a.length === 0;
  const bEmpty = b.length === 0;
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1;
  if (bEmpty) return -1;
  return a.localeCompare(b, 'ar', { numeric: true, sensitivity: 'base' });
}

export interface ColorSortEntry {
  code?: string | null;
  name?: string | null;
  id?: string | null;
}

export function compareColorEntries(
  a: ColorSortEntry,
  b: ColorSortEntry,
  mode: ColorSortMode = DEFAULT_COLOR_SORT_MODE,
): number {
  let primary = 0;
  if (mode === 'NAME_ASC') {
    primary = compareColorNames(a.name, b.name);
    if (primary === 0) primary = compareColorCodes(a.code, b.code, 'asc');
  } else {
    const dir = mode === 'CODE_DESC' ? 'desc' : 'asc';
    primary = compareColorCodes(a.code, b.code, dir);
    if (primary === 0) primary = compareColorNames(a.name, b.name);
  }
  if (primary !== 0) return primary;
  return cleanStr(a.id).localeCompare(cleanStr(b.id), 'en');
}

/**
 * يُعيد مصفوفة جديدة مرتّبة دون تعديل المصفوفة الأصلية أو قيم الأكواد أو الأسماء.
 */
export function sortColorEntries<T>(
  items: readonly T[],
  getCode: (item: T) => string | null | undefined,
  getName: (item: T) => string | null | undefined,
  mode: ColorSortMode = DEFAULT_COLOR_SORT_MODE,
  getId?: (item: T) => string | null | undefined,
): T[] {
  return [...items].sort((a, b) =>
    compareColorEntries(
      { code: getCode(a), name: getName(a), id: getId ? getId(a) : undefined },
      { code: getCode(b), name: getName(b), id: getId ? getId(b) : undefined },
      mode,
    ),
  );
}
