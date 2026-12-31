interface KgLineLike { quantity?: number | null; unitType?: string | null; weightKg?: number | null; weight?: number | null; cutOriginalBarcode?: string | null }

/**
 * كمية البند بوحدة بيعه: بند الكيلو كيلوغرامات فقط ولا أمتار له (المشتق من العرض والـgsm تقدير لم يُبَع)،
 * وبند المتر أمتار ووزنه للعلم.
 */
export function statementQuantity(item: KgLineLike): { meters: number; kg: number } {
  const q = Number(item.quantity ?? 0) || 0;
  if (item.unitType === 'kg') return { meters: 0, kg: q };
  return { meters: q, kg: Number(item.weightKg ?? item.weight ?? 0) || 0 };
}

/** قطعة مقصوصة لا يُعرف وزنها (أصلها بلا وزن): تُكتب «غير معروف» لا صفراً. */
export function cutWeightUnknown(item: KgLineLike): boolean {
  return item.unitType !== 'kg' && Boolean(item.cutOriginalBarcode) && !(statementQuantity(item).kg > 0);
}

/** نص الوزن أو مجموعه، ومعه عدد القطع غير معروفة الوزن فلا يُقرأ المجموع كاملاً وهو ناقص. */
export function weightText(kg: string, isZero: boolean, unknownCount: number, unknownLabel: string): string {
  if (!unknownCount) return kg;
  return isZero ? unknownLabel : `${kg} · ${unknownLabel}: ${unknownCount}`;
}
