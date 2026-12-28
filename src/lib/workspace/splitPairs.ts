/** اختصارات المحاسب: شاشتان تُفتحان معاً. */
export interface SplitPair { key: 'supplier' | 'customer' | 'journal' | 'checks' | 'mill'; main: string; side: string }

const PAIRS: SplitPair[] = [
  { key: 'supplier', main: '/suppliers/statement', side: '/invoices/purchases' },
  { key: 'customer', main: '/customers/statement', side: '/bonds/collection' },
  { key: 'journal', main: '/invoices/statement', side: '/journal' },
  { key: 'checks', main: '/treasury/checks-vault', side: '/customers/statement' },
  { key: 'mill', main: '/purchases/external-jobs', side: '/purchases/external-billing' },
];

/** ما يملك المستخدم الشاشتين فيه، والسند يُفتح على عميل الكشف الظاهر. */
export function splitPairs(here: { pathname: string; search: string }, canOpen: (path: string) => boolean): SplitPair[] {
  const customerId = here.pathname === '/customers/statement' ? new URLSearchParams(here.search).get('customerId') : null;
  return PAIRS.filter((pair) => canOpen(pair.main) && canOpen(pair.side))
    .map((pair) => (pair.key === 'customer' && customerId ? { ...pair, side: `${pair.side}?customerId=${encodeURIComponent(customerId)}` } : pair));
}
