import type { AuthUser } from '../api/authApi';
import { canSeeCustomerFinanceUser, canSeeFinanceUser } from '../priceAccess';

type User = Pick<AuthUser, 'role' | 'permMode' | 'permMatrix'> | null | undefined;

/** رابط سند يسدّد فاتورة بعينها: قبض للبيع وصرف للشراء. null لمن لا يسجّل سندات أو لا يرى مالية الطرف. */
export function invoiceVoucherPath(user: User, side: 'customer' | 'supplier', invoice: { partyId?: string | null; invoiceNo?: string | null; currency?: string | null }): string | null {
  if (!user || !invoice.partyId || !invoice.invoiceNo) return null;
  if (user.role !== 'admin' && user.permMode === 'CUSTOM' && !(user.permMatrix ?? []).includes('p:treasury.vouchers.create')) return null;
  if (!(side === 'customer' ? canSeeCustomerFinanceUser(user) : canSeeFinanceUser(user, 'suppliers'))) return null;
  const query = new URLSearchParams({ [side === 'customer' ? 'customerId' : 'supplierId']: invoice.partyId, invoice: invoice.invoiceNo, currency: (invoice.currency || 'USD').trim().toUpperCase() });
  return `${side === 'customer' ? '/bonds/collection' : '/bonds/payment'}?${query}`;
}
