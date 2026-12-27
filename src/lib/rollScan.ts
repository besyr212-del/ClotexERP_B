import { ApiRequestError } from './api/client';
import { bulkLookupRolls, getFabricRoll, listFabricRolls, type FabricRollDto } from './api/fabricRollsApi';

/** قراءة باركود التوب أو QR الخاص به، مشتركة بين شاشات إدخال الأتواب (البيع، الحجز…). */

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type FabricRollScanIdentity = FabricRollDto & {
  supplierBarcode?: string | null;
  supplier_barcode?: string | null;
  rollNumber?: string | null;
  roll_number?: string | null;
  internalRollId?: string | null;
  qrCode?: string | null;
  qr_code?: string | null;
};

export const normalizeScannedPayload = (value: string) =>
  String(value || '')
    .replace(/[｜¦]/g, '|')
    .replace(/\r?\n/g, '|')
    .replace(/\t/g, '|')
    .trim();

export const isCartelaBarcode = (raw: string) => /^(?:CT|KC|CRT)/i.test(raw.trim()) || /^\d{4}-[A-Z0-9]+(?:-[A-Z0-9]+)+$/i.test(raw.trim()) || /^CLX-/i.test(raw.trim());

export function collectRollIdentityCandidates(r: FabricRollDto): string[] {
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

export function parseRollIdentityQrPayload(value: string): {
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

/** يبحث في الخادم عن التوب المطابق لباركوده (أو لرقمه/مرجع المورد إن كان وحيداً)؛ يرمي خطأ عند تعذّر الاتصال كي لا يُعدّ «غير موجود». */
export async function fetchRollForScan(code: string, rollId = ''): Promise<FabricRollDto | 'ambiguous' | null> {
  if (UUID_RE.test(rollId)) {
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
  const lc = code.toLowerCase();
  const matches = (await listFabricRolls({ search: code, pageSize: 25 })).data
    .filter((roll) => collectRollIdentityCandidates(roll).includes(lc));
  return matches.length > 1 ? 'ambiguous' : matches[0] ?? null;
}

export function playWarningBeep() {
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
