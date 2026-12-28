/** الرصيد بعد السند. العميل: موجب = عليه، المورد: موجب = له. القبض ينقص ما على العميل، والصرف ينقص ما للمورد. */
export function balanceAfterVoucher(side: 'customer' | 'supplier', type: 'RECEIPT' | 'PAYMENT', before: number, amount: number): number {
  const reduces = (side === 'customer') === (type === 'RECEIPT');
  return Math.round((before + (reduces ? -amount : amount)) * 100) / 100;
}

/** مبلغ السند أكبر من المتبقي على الفاتورة المختارة. */
export function settlementError(invoice: { remaining: number } | null, amount: number): boolean {
  return invoice !== null && amount > invoice.remaining + 0.005;
}
