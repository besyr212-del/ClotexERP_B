/** وجهة فتح المستند الأصلي من مصدر قيد/حركة (يُفلتر بالصلاحيات عند العرض عبر canAccessRoute). */
export function routeForSource(sourceType: string | null | undefined, sourceId: string | null | undefined): string | null {
  if (!sourceType) return null;
  switch (sourceType) {
    case 'SALES_INVOICE':
    case 'SALES_INVOICE_REVERSAL':
    case 'PURCHASE_INVOICE':
    case 'PURCHASE_INVOICE_REVERSAL':
      return sourceId ? `/invoices/statement/${sourceId}` : '/invoices/statement';
    case 'VOUCHER':
    case 'VOUCHER_REVERSAL':
      return sourceId ? `/bonds/records/${sourceId}` : '/bonds/records';
    case 'LATE_COGS':
    case 'LATE_COGS_REVERSAL':
    case 'COST_ADJUSTMENT':
    case 'COST_ADJUSTMENT_REVERSAL':
      return '/invoices/statement';
    case 'RETURN_INVOICE':
    case 'RETURN_INVOICE_REVERSAL':
      return '/invoices/returns';
    case 'CUSTOMER_DISCOUNT':
    case 'CUSTOMER_DISCOUNT_REVERSAL':
      return '/invoices/returns';
    case 'OPERATING_EXPENSE':
    case 'OPERATING_EXPENSE_REVERSAL':
      return '/expenses';
    case 'PAYROLL_ACCRUAL':
    case 'PAYROLL_PAYMENT':
    case 'PAYROLL_PAYMENT_REVERSAL':
    case 'PAYROLL_REVERSAL':
      return '/salaries/log';
    case 'EXTERNAL_JOB_FEE':
    case 'EXTERNAL_JOB_FEE_REVERSAL':
    case 'EXTERNAL_JOB_FEE_ADJUSTMENT':
      return '/purchases/external-billing';
    case 'EXTERNAL_COMPENSATION':
    case 'EXTERNAL_COMPENSATION_REVERSAL':
      return '/purchases/external-compensations';
    case 'OPENING_CHECK_DEPOSIT':
    case 'OPENING_CHECK_RETURN':
    case 'CHECK_DEPOSIT':
    case 'CHECK_RETURN':
    case 'CHECK_FEE':
    case 'CHEQUE_POLICY_V2_MIGRATION':
      return '/treasury/checks-vault';
    case 'PARTNER_TXN':
    case 'PARTNER_TXN_REVERSAL':
      return '/partners';
    case 'CUSTODY_SETTLEMENT':
    case 'CUSTODY_SETTLEMENT_REVERSAL':
      return '/custody';
    case 'CUSTOMER_ADVANCE_RECLASS':
      return '/customers/balances';
    case 'INVENTORY_WASTE':
    case 'INVENTORY_WASTE_REVERSAL':
      return '/inventory/depreciation';
    case 'INVENTORY_OPENING':
    case 'INVENTORY_OPENING_REVERSAL':
      return '/inventory/movements-log';
    case 'CASHBOX_TRANSFER':
    case 'CASHBOX_TRANSFER_REVERSAL':
      return '/treasury/safes';
    default:
      return null;
  }
}
