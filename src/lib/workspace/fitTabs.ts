/**
 * أي التبويبات يتسع لها الشريط؟ الباقي يذهب إلى «المزيد».
 * `priority`: ترتيب الأهمية (الأول يبقى دائماً، والتالي ما دام له مكان). يرجع أرقام التبويبات الظاهرة.
 */
export function fitTabs(widths: number[], priority: number[], available: number, moreWidth: number): Set<number> {
  const all = new Set(widths.map((_, i) => i));
  if (widths.reduce((sum, w) => sum + w, 0) <= available) return all;
  const shown = new Set<number>();
  let left = available - moreWidth;
  for (const i of priority) {
    if (shown.size && widths[i] > left) break;
    shown.add(i);
    left -= widths[i];
  }
  return shown;
}
