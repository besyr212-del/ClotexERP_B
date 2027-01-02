import type { CashboxDto } from './api/cashboxesApi';

/**
 * C-097: المصاريف التشغيلية تُصرف من الصناديق النقدية والحسابات البنكية والمحافظ فقط.
 * خزينة الشيكات (CHECKS) تحمل أوراقاً تجارية لا نقداً، فلا تُعرض ولا تُختار تلقائياً.
 */
export function payableExpenseCashboxes<T extends Pick<CashboxDto, 'account_kind'>>(boxes: readonly T[]): T[] {
  return boxes.filter((b) => b.account_kind !== 'CHECKS');
}
