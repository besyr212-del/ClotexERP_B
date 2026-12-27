interface KgLineLike { quantity?: number | null; unitType?: string | null; weightKg?: number | null; weight?: number | null }

/**
 * كمية البند بوحدة بيعه: بند الكيلو كيلوغرامات فقط ولا أمتار له (المشتق من العرض والـgsm تقدير لم يُبَع)،
 * وبند المتر أمتار ووزنه للعلم.
 */
export function statementQuantity(item: KgLineLike): { meters: number; kg: number } {
  const q = Number(item.quantity ?? 0) || 0;
  if (item.unitType === 'kg') return { meters: 0, kg: q };
  return { meters: q, kg: Number(item.weightKg ?? item.weight ?? 0) || 0 };
}
