/**
 * C-066: الحساب الوحيد لبنية الأجر في الشاشات (مرآة لـ server/src/services/hr/wageStructure.ts).
 * البدلات تُقتطع من الشامل أولاً، والباقي أساسي وحوافز بنسبة الأساسي، والحوافز 35% انتظام و65% جودة.
 */
const r2 = (n: number) => Math.round(n * 100) / 100;

export type WagePreviewInput = {
  mode: 'COMPREHENSIVE' | 'COMPONENTS';
  comprehensive: number; basic: number; transport: number; other: number; regularity: number; quality: number;
  baseSharePercent: number;
};

export function previewWageStructure(i: WagePreviewInput) {
  const { transport, other } = i;
  if (i.mode === 'COMPONENTS') {
    return { comprehensive: r2(i.basic + transport + other + i.regularity + i.quality), basic: i.basic, transport, other, regularity: i.regularity, quality: i.quality };
  }
  const rest = Math.max(0, r2(i.comprehensive - transport - other));
  if (!(i.baseSharePercent > 0 && i.baseSharePercent <= 100)) return { comprehensive: i.comprehensive, basic: rest, transport, other, regularity: 0, quality: 0 };
  const basic = r2(rest * (i.baseSharePercent / 100));
  const incentives = r2(rest - basic);
  const regularity = r2(incentives * 0.35);
  return { comprehensive: i.comprehensive, basic, transport, other, regularity, quality: r2(incentives - regularity) };
}
