/** وجهة فتح المستند الأصلي من مصدر قيد/حركة (يُفلتر بالصلاحيات عند العرض عبر canAccessRoute). */
export function routeForSource(sourceType: string | null | undefined, sourceId: string | null | undefined): string | null {
  if (!sourceType || !sourceId) return null;
  switch (sourceType) {
    case 'SALES_INVOICE':
    case 'PURCHASE_INVOICE':
      return `/invoices/statement/${sourceId}`;
    case 'VOUCHER':
    case 'VOUCHER_REVERSAL':
      return `/bonds/records/${sourceId}`;
    default:
      return null;
  }
}
