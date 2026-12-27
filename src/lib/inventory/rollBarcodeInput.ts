import { normalizeScannedPayload, parseRollIdentityQrPayload } from '../rollScan';

/** رقم توب من 7 خانات أو أقل كما كُتب أو مُسح؛ من QR اللصاقة يؤخذ رقم التوب وحده. غير ذلك null: لا يُقصّ رقم أطول ولا تُحذف أحرفه. */
export function readRollBarcode(raw: string): string | null {
  const text = normalizeScannedPayload(raw);
  const code = text.startsWith('{') ? parseRollIdentityQrPayload(text)?.barcode ?? '' : text.split('|')[0].trim();
  return /^\d{1,7}$/.test(code) ? code : null;
}

/** باركود مُسح والمؤشر في خانة الكمية: رقم صحيح من 7 خانات أو أكثر ليس كمية توب. */
export const looksLikeBarcode = (quantity: string): boolean => /^\d{7,}$/.test(quantity.trim());

/** ما تحمله لصاقة QR عن توبها: كمية بالمتر، أو بالكيلو إن لم يكن فيها أمتار. */
export interface RollLabel {
  material: string;
  design: string;
  color: string;
  colorCode: string;
  basis: 'length' | 'weight';
  length: number;
  weight: number;
}

const text = (value: string | undefined) => (value && value !== '0' ? value.trim() : '');
/** «İ» و«ı» و«i» حرف واحد هنا: اللصاقة بالتركية والخيار قد يُكتب بغيرها. */
const fold = (value: string) => value.trim().toLowerCase().replace(/i\u0307|ı/g, 'i');
const same = (a: string, b: string) => fold(a) === fold(b);
const isArabic = (value: string) => /[\u0600-\u06FF]/.test(value);
const isLatin = (value: string) => /^[\x20-\x7E]+$/.test(value);

/** لصاقة كاملة فيها كمية؛ null لباركود عادي أو لصاقة بلا كمية. */
export function readRollLabel(raw: string): RollLabel | null {
  const code = normalizeScannedPayload(raw);
  if (!code.includes('|') && !code.startsWith('{')) return null;
  const qr = parseRollIdentityQrPayload(code);
  const length = Number(qr?.lengthM) || 0;
  const weight = Number(qr?.weightKg) || 0;
  if (!qr || (length <= 0 && weight <= 0)) return null;
  return {
    material: text(qr.fabricName), design: text(qr.articleCode), color: text(qr.fabricColor), colorCode: text(qr.colorCode),
    basis: length > 0 ? 'length' : 'weight', length: Math.max(length, 0), weight: Math.max(weight, 0),
  };
}

/** ما يعرفه الخادم عن الخامة المختارة: الأكواد التي تُطبع على لصاقاتها، وألوانها بالعربي والتركي. */
export interface LabelNames {
  codes: string[];
  colors: { name_ar: string; name_tr: string; color_code: string }[];
}

/** كل كود قد يظهر على لصاقة هذه المادة: المطبوع كود الصنف (مثل 349-RAW أو H7159) لا كود الشجرة دائماً. */
export const printedCodes = (item: { internal_code: string; supplier_code?: string | null }): string[] =>
  [item.internal_code.split('::').pop() ?? '', item.supplier_code ?? ''].map((code) => code.trim()).filter(Boolean);

/** هل اللصاقة لخامة أخرى؟ الماسح قد يشوّه الأسماء العربية، فلا يُقارن إلا الاسم اللاتيني. */
export function isOtherMaterial(label: RollLabel, material: string, codes: string[]): boolean {
  if (label.design && !codes.some((code) => same(label.design, code))) return true;
  return Boolean(label.material) && isLatin(material) && !same(label.material, material);
}

export interface ColorOption { colorId: string; codeId: string; name: string; code: string }

/**
 * لون اللصاقة بين ألوان الخامة: خيار واحد مؤكد، أو null إن لم يُعرف، أو undefined إن كانت اللصاقة بلا لون.
 * الخادم يطبع الاسم التركي أولاً والخيار غالباً عربي، فيُترجم الاسم من ألوان الخامة نفسها.
 */
export function findLabelColor(label: RollLabel, options: ColorOption[], known: LabelNames['colors'] = []): ColorOption | null | undefined {
  if (!label.color && !label.colorCode) return undefined;
  const translated = known
    .filter((color) => same(color.name_tr || '', label.color) && (!label.colorCode || same(color.color_code || '', label.colorCode)))
    .map((color) => color.name_ar);
  const named = (option: ColorOption) => [label.color, ...translated].some((name) => same(option.name, name));
  const inCode = options.filter((option) => (label.colorCode ? same(option.code, label.colorCode) : !option.codeId));
  // عقدتان بالاسم والكود نفسيهما لون واحد
  const single = (hits: ColorOption[]) => (hits.length && hits.every((hit) => same(hit.name, hits[0].name) && same(hit.code, hits[0].code)) ? hits[0] : null);
  if (label.colorCode && (!label.color || same(label.color, label.colorCode))) return single(inCode);
  const byName = single(inCode.filter(named));
  if (byName || !label.colorCode || translated.length) return byName;
  // اسم بلغة أخرى لا تعرف له ترجمة: يكفي الكود إن كان للون واحد. اسمان باللغة نفسها ومختلفان = لون آخر
  const only = single(inCode);
  return only && isArabic(only.name) !== isArabic(label.color) ? only : null;
}

/** ماسح لوحة مفاتيح والمؤشر في خانة الكمية: ما كُتب متصلاً ولا يصلح كمية (7 أرقام أو أكثر، أو لصاقة QR) هو قراءة باركود. */
export function createScanBuffer(maxGapMs = 500) {
  let keys = '';
  let last = 0;
  return {
    key(key: string, at: number) {
      if (key.length !== 1) return;
      keys = at - last <= maxGapMs ? keys + key : key;
      last = at;
    },
    take(): string | null {
      const scanned = looksLikeBarcode(keys) || (keys.length > 7 && /[|{]/.test(keys)) ? keys : null;
      keys = '';
      return scanned;
    },
  };
}
