import { isImportedReceiptRow } from '../customers/customerDuesReport';

export interface StatementPaymentRow {
  date: string;
  type: string;
  documentNo: string;
  description?: string;
  debit: number;
  credit: number;
  /** من الخادم: كل شيكات السند ارتجعت، فلم تصل الدفعة فعلياً. */
  isReturnedCheckReceipt?: boolean;
}
export interface StatementPayment { date: string; amount: number; documentNo: string }

/** حركة دفع (وصلت أم ارتجعت): نفس الأنواع التي تعدّها شاشة الأرصدة على الخادم. */
const isPaymentRow = (kind: 'customer' | 'supplier', r: StatementPaymentRow) => (kind === 'customer'
  ? r.credit > 0 && (r.type === 'RECEIPT_VOUCHER' || r.type === 'CHECK_COLLECTION' || isImportedReceiptRow(r))
  : r.debit > 0 && r.type === 'PAYMENT_VOUCHER');

/** آخر دفعة وصلت فعلاً، ومعها آخر دفعة أحدث منها ارتجع شيكها (تنبيه منفصل لا يحلّ محلها). */
export function lastPaymentOf(kind: 'customer' | 'supplier', rows: StatementPaymentRow[]): { last: StatementPayment | null; returned: StatementPayment | null } {
  let returned: StatementPayment | null = null;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const r = rows[i];
    if (!isPaymentRow(kind, r)) continue;
    const payment = { date: r.date, amount: kind === 'customer' ? r.credit : r.debit, documentNo: r.documentNo };
    if (!r.isReturnedCheckReceipt) return { last: payment, returned };
    returned ??= payment;
  }
  return { last: null, returned };
}
