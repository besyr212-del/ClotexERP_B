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
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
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

/** هل اللصاقة لخامة أخرى؟ الماسح قد يشوّه الأسماء العربية، فلا يُقارن إلا الاسم اللاتيني. */
export function isOtherMaterial(label: RollLabel, material: string, design: string): boolean {
  if (label.design && !same(label.design, design)) return true;
  return Boolean(label.material) && isLatin(material) && !same(label.material, material);
}

export interface ColorOption { colorId: string; codeId: string; name: string; code: string }

/** لون اللصاقة بين ألوان الخامة: خيار واحد مؤكد، أو null إن لم يُعرف، أو undefined إن كانت اللصاقة بلا لون. */
export function findLabelColor(label: RollLabel, options: ColorOption[]): ColorOption | null | undefined {
  if (!label.color && !label.colorCode) return undefined;
  const hits = options.filter((option) => (label.colorCode ? same(option.code, label.colorCode) : !option.codeId && same(option.name, label.color))
    && (!label.color || same(label.color, label.colorCode) || same(option.name, label.color)));
  // عقدتان بالاسم والكود نفسيهما لون واحد
  return hits.length && hits.every((hit) => same(hit.name, hits[0].name) && same(hit.code, hits[0].code)) ? hits[0] : null;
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
