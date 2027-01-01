import type { CashboxDto } from '../api/cashboxesApi';

const cur = (c: string | null | undefined) => String(c || 'USD').trim().toUpperCase();

/**
 * C-065: سعر الدولار يُسأل عنه فقط إذا كان الدفع يحوّل بين عملتين.
 * صندوق بعملة الراتب نفسها لا يحوّل شيئاً، والخادم يقرأ سعر الفرع للقيد من نفسه.
 */
export function payrollRateNeeded(salaryCurrency: string, boxes: Array<Pick<CashboxDto, 'currency_code'> | null | undefined>): boolean {
  return cur(salaryCurrency) !== 'USD' && boxes.some((b) => b != null && cur(b.currency_code) !== cur(salaryCurrency));
}
