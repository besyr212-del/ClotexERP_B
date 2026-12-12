import { Link } from 'react-router-dom';

/** مسار المستند الأصلي لقيد دفتر الأستاذ حسب نوع المصدر؛ null إن لم تتوفر شاشة للمستند. */
export function sourceDocPath(sourceType: string, sourceId: string | null | undefined): string | null {
  if (!sourceId) return null;
  switch (sourceType) {
    case 'VOUCHER': case 'VOUCHER_REVERSAL': return `/bonds/records/${sourceId}`;
    case 'SALES_INVOICE': case 'SALES_INVOICE_REVERSAL': return `/invoices/sales/${sourceId}/edit`;
    case 'PURCHASE_INVOICE': case 'PURCHASE_INVOICE_REVERSAL': return `/invoices/purchases/${sourceId}/edit`;
    case 'CUSTODY_SETTLEMENT': case 'CUSTODY_SETTLEMENT_REVERSAL': return '/custody';
    case 'EXTERNAL_JOB_FEE': case 'EXTERNAL_JOB_FEE_REVERSAL': return `/purchases/external-jobs/${sourceId}`;
    case 'OPERATING_EXPENSE': case 'OPERATING_EXPENSE_REVERSAL': return '/expenses';
    case 'RETURN_INVOICE': case 'RETURN_INVOICE_REVERSAL': return '/invoices/returns';
    case 'PAYROLL_ACCRUAL': case 'PAYROLL_PAYMENT': case 'PAYROLL_REVERSAL': return '/salaries/log';
    default: return null;
  }
}

/** رقم المستند كرابط للمستند الأصلي (إن وُجد)، وإلا نصاً عادياً. */
export function DocLink({ sourceType, sourceId, label }: { sourceType: string; sourceId?: string | null; label: string }) {
  const to = sourceDocPath(sourceType, sourceId);
  if (!to) return <>{label}</>;
  return <Link to={to} className="text-indigo-700 underline" data-testid="doc-link" title="فتح المستند الأصلي">{label}</Link>;
}
