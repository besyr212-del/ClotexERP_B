import { normalizeScannedPayload, parseRollIdentityQrPayload } from '../rollScan';

/** رقم توب من 7 خانات أو أقل كما كُتب أو مُسح؛ من QR اللصاقة يؤخذ رقم التوب وحده. غير ذلك null: لا يُقصّ رقم أطول ولا تُحذف أحرفه. */
export function readRollBarcode(raw: string): string | null {
  const text = normalizeScannedPayload(raw);
  const code = text.startsWith('{') ? parseRollIdentityQrPayload(text)?.barcode ?? '' : text.split('|')[0].trim();
  return /^\d{1,7}$/.test(code) ? code : null;
}

/** باركود مُسح والمؤشر في خانة الكمية: رقم صحيح من 7 خانات أو أكثر ليس كمية توب. */
export const looksLikeBarcode = (quantity: string): boolean => /^\d{7,}$/.test(quantity.trim());
