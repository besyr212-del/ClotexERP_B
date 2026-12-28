/** دون هذا العرض تصير الشاشة أضيق من هاتف. */
const MIN_PANE = 360;

/** حصة الشاشة الأساسية (0–1) بحيث لا تضيق أي من الشاشتين عن أقل عرض. */
export function clampShare(share: number, windowWidth: number): number {
  const min = Math.min(0.5, MIN_PANE / Math.max(windowWidth, 1));
  return Math.min(1 - min, Math.max(min, Number.isFinite(share) ? share : 0.5));
}

/** يضرب أطوال شروط العرض في استعلام CSS ويترك بقية الشروط كما هي. */
export const scaleWidths = (query: string, factor: number): string => query.replace(/\(([^()]*)\)/g, (all, inner: string) => (
  /width/.test(inner)
    ? `(${inner.replace(/(\d*\.?\d+)(px|rem|em)/g, (_, n: string, unit: string) => `${Number((Number(n) * factor).toFixed(3))}${unit}`)})`
    : all
));
