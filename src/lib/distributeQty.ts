/**
 * يوزّع إجمالياً مكتوباً على الأتواب بنسبة كمياتها الفعلية (بالتساوي إن لم تكن لها كميات)، بثلاث خانات عشرية.
 * فرق التقريب يذهب لأكبر توب، فلا تنتج كمية سالبة لتوب كميته الفعلية صفر ويبقى المجموع مطابقاً للمكتوب.
 */
export function distributeQty(total: number, rolls: Array<{ id: string; actual: number }>): Record<string, number> {
  if (!rolls.length) return {};
  const target = Math.round(total * 1000);
  const sum = rolls.reduce((a, r) => a + r.actual, 0);
  const parts = rolls.map((r) => Math.floor(target * (sum > 0 ? r.actual / sum : 1 / rolls.length)));
  const largest = rolls.reduce((best, r, i) => (r.actual > rolls[best].actual ? i : best), 0);
  parts[largest] += target - parts.reduce((a, b) => a + b, 0);
  return Object.fromEntries(rolls.map((r, i) => [r.id, parts[i] / 1000]));
}
