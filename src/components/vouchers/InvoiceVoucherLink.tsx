import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { HandCoins } from 'lucide-react';
import { listOpenInvoices } from '../../lib/api/vouchersApi';
import { useLiveRefresh } from '../../lib/liveSync';
import { usePermissions } from '../../hooks/usePermissions';
import { invoiceVoucherPath } from '../../lib/vouchers/invoiceVoucher';

type Side = 'customer' | 'supplier';

export const InvoiceVoucherLink = ({ to, side, className }: { to: string | null; side: Side; className: string }) => {
  const { t } = useTranslation('voucherForm');
  if (!to) return null;
  return <Link to={to} data-testid="invoice-voucher" className={className}><HandCoins className="h-4 w-4 shrink-0" /> {t(side === 'customer' ? 'newReceipt' : 'newPayment')}</Link>;
};

/** أزرار السند في سطور الكشف: للفواتير التي بقي عليها مبلغ فقط. */
export function useStatementVoucherLinks(side: Side, partyId: string) {
  const { user } = usePermissions();
  const allowed = invoiceVoucherPath(user, side, { partyId, invoiceNo: '-' }) !== null && /^[0-9a-f-]{36}$/i.test(partyId);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const request = useRef(0);
  const load = useCallback(async () => {
    const id = ++request.current;
    if (!allowed) return;
    const rows = await listOpenInvoices(side === 'customer' ? 'CUSTOMER' : 'SUPPLIER', partyId).catch(() => null);
    if (rows && id === request.current) setOpen(new Set(rows.map((r) => r.id)));
  }, [allowed, side, partyId]);
  useEffect(() => { setOpen(new Set()); void load(); return () => { request.current += 1; }; }, [load]);
  useLiveRefresh(['sales', 'purchases', 'treasury', 'accounts'], () => { void load(); });

  return (row: { sourceType?: string; sourceId?: string; documentNo: string; currency?: string }) =>
    row.sourceType === (side === 'customer' ? 'SALES_INVOICE' : 'PURCHASE_INVOICE') && row.sourceId && open.has(row.sourceId)
      ? invoiceVoucherPath(user, side, { partyId, invoiceNo: row.documentNo, currency: row.currency })
      : null;
}
