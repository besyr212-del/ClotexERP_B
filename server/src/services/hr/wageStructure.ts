import { REGULARITY_SHARE } from './wageSplit.js';

/**
 * بنية الأجر: الشامل = أساسي + بدل انتقال + بدلات أخرى + حافز انتظام + حافز جودة (دالة صِرفة).
 *  - COMPREHENSIVE: يُدخَل الشامل. بدل الانتقال والبدلات الأخرى (إن وُجدا) تُقتطع من الشامل، والباقي يُقسَّم
 *    أساسي/حوافز بنسبة الأساسي المحفوظة للموظف (75/25 صالة، 80/20 إدارة)، والحوافز 35% انتظام / 65% جودة.
 *  - COMPONENTS: تُدخَل المكوّنات ويُحسب الشامل منها.
 * في الحالتين المجموع يساوي الشامل بالضبط؛ لا تُضاف الحوافز فوق الشامل أبداً.
 */
export type WageMode = 'COMPREHENSIVE' | 'COMPONENTS';

export type WageInput = {
  mode: WageMode;
  comprehensive?: number | null;
  basic?: number | null;
  transport?: number | null;
  other?: number | null;
  regularity?: number | null;
  quality?: number | null;
  baseSharePercent?: number | null;
};

export type WageStructure = {
  mode: WageMode;
  comprehensive: number;
  basic: number;
  transport: number;
  other: number;
  regularity: number;
  quality: number;
  incentives: number;
};

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const nn = (v: number | null | undefined, label: string): number => {
  const x = Number(v ?? 0);
  if (!Number.isFinite(x) || x < 0) throw Object.assign(new Error(`قيمة غير صالحة: ${label}`), { code: 'VALIDATION' });
  return round2(x);
};

export function computeWageStructure(input: WageInput): WageStructure {
  const transport = nn(input.transport, 'بدل الانتقال');
  const other = nn(input.other, 'البدلات الأخرى');

  if (input.mode === 'COMPONENTS') {
    const basic = nn(input.basic, 'الأجر الأساسي');
    const regularity = nn(input.regularity, 'حافز الانتظام');
    const quality = nn(input.quality, 'حافز الجودة');
    const comprehensive = round2(basic + transport + other + regularity + quality);
    return { mode: 'COMPONENTS', comprehensive, basic, transport, other, regularity, quality, incentives: round2(regularity + quality) };
  }

  const comprehensive = nn(input.comprehensive, 'الأجر الشامل');
  const rest = round2(comprehensive - transport - other);
  if (rest < 0) throw Object.assign(new Error('بدل الانتقال والبدلات الأخرى أكبر من الأجر الشامل'), { code: 'VALIDATION' });
  const pct = input.baseSharePercent == null ? null : Number(input.baseSharePercent);
  if (pct == null || !Number.isFinite(pct) || pct <= 0 || pct > 100) {
    return { mode: 'COMPREHENSIVE', comprehensive, basic: rest, transport, other, regularity: 0, quality: 0, incentives: 0 };
  }
  const basic = round2(rest * (pct / 100));
  const incentives = round2(rest - basic);
  const regularity = round2(incentives * REGULARITY_SHARE);
  return { mode: 'COMPREHENSIVE', comprehensive, basic, transport, other, regularity, quality: round2(incentives - regularity), incentives };
}

/** العمر بالسنوات الكاملة في تاريخ معيّن (null إن لم يُعرف تاريخ الميلاد أو كان غير صالح). */
export function ageOn(birthDate: string | null | undefined, onDate: string): number | null {
  if (!birthDate || !/^\d{4}-\d{2}-\d{2}/.test(birthDate)) return null;
  const [by, bm, bd] = birthDate.slice(0, 10).split('-').map(Number);
  const [y, m, d] = onDate.slice(0, 10).split('-').map(Number);
  if (by < 1900 || by > y) return null;
  let age = y - by;
  if (m < bm || (m === bm && d < bd)) age--;
  return age >= 0 ? age : null;
}

/** مكوّنات الأجر كما تُحفظ مع سجل الأجر (C-066). */
export type WageComponents = { basic: number; transport: number; other: number; regularity: number; quality: number };
export const wageComponents = (s: WageStructure): WageComponents => ({ basic: s.basic, transport: s.transport, other: s.other, regularity: s.regularity, quality: s.quality });

export type WageHistoryPoint = { effectiveFrom: string; wage: number; createdAt?: string; components?: Partial<WageComponents> | null };

/** سجل الأجر الساري في تاريخ معيّن: آخر تغيير سريانه ≤ التاريخ، أو null إن سبق التاريخ كل السجلات. */
export function pickEffectiveRecord(history: WageHistoryPoint[], onDate: string): WageHistoryPoint | null {
  const day = onDate.slice(0, 10);
  const due = history.filter((h) => h.effectiveFrom.slice(0, 10) <= day);
  if (!due.length) return null;
  due.sort((a, b) =>
    a.effectiveFrom === b.effectiveFrom
      ? String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''))
      : a.effectiveFrom.localeCompare(b.effectiveFrom),
  );
  return due[due.length - 1];
}

/** الأجر الساري في تاريخ معيّن، وإلا الاحتياطي (الأجر الحالي). */
export function pickEffectiveWage(history: WageHistoryPoint[], onDate: string, fallback: number): number {
  return pickEffectiveRecord(history, onDate)?.wage ?? fallback;
}
