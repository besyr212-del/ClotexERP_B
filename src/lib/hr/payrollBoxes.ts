import type { CashboxDto } from '../api/cashboxesApi';

const cur = (c: string | null | undefined) => String(c || 'USD').trim().toUpperCase();

/**
 * C-065: سعر الدولار يُسأل عنه فقط إذا كان الدفع يحوّل بين عملتين.
 * صندوق بعملة الراتب نفسها لا يحوّل شيئاً، والخادم يقرأ سعر الفرع للقيد من نفسه.
 */
export function payrollRateNeeded(
  salaryCurrency: string,
  boxes: Array<Pick<CashboxDto, 'currency_code'> | null | undefined>,
  branchDefaultCurrency?: string | null,
): boolean {
  if (branchDefaultCurrency && cur(branchDefaultCurrency) === 'EGP') return false;
  return cur(salaryCurrency) !== 'USD' && boxes.some((b) => b != null && cur(b.currency_code) !== cur(salaryCurrency));
}

/**
 * C-070: أين يُصرف راتب أو سلفة أو مسير. النقدي: الصناديق والمحافظ. البنك: الحسابات البنكية.
 * خزينة الشيكات ليست نقداً فلا تظهر أبداً، والخادم يرفضها أيضاً.
 */
export function payrollBoxes<T extends Pick<CashboxDto, 'account_kind'>>(boxes: T[]): { cash: T[]; bank: T[] } {
  return {
    cash: boxes.filter((b) => b.account_kind === 'CASH' || b.account_kind === 'WALLET'),
    bank: boxes.filter((b) => b.account_kind === 'BANK'),
  };
}
