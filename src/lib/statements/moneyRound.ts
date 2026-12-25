/**
 * تقريب مالي قياسي متماثل الإشارة إلى خانتين عشريتين (Half-Away-From-Zero).
 * يطابق server/src/services/partyStatementService.ts تماماً:
 * - يعالج عدم دقة الأعداد العائمة (مثل 414321.955 * 100 = 41432195.49999999).
 * - يتعامل بتماثل مع الإشارات السالبة (Math.round(-41432195.5) !== -41432196).
 */
export function roundMoney2(value: number): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  const sign = value < 0 ? -1 : 1;
  const scaled = Math.abs(value) * 100;
  const eps = Number.EPSILON * Math.max(1, scaled) * 4;
  const rounded = (sign * Math.round(scaled + eps)) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

/** تنسيق مالي بخانتين عشريتين دائماً (لا يظهر 414,321.955 أبداً). */
export function formatMoney2(value: number, locale?: string | string[]): string {
  return roundMoney2(value).toLocaleString(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}
