import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clampPageToTotal,
  filterAndMergeStatementInvoices,
  shouldOpenDeepLinkInvoice,
  type InvoiceStatementListItem,
} from './invoiceListHelpers';

test('deep-link ?invoice=<id>: closing or confirming prevents re-opening on page change/live refresh, while a different invoice opens normally', () => {
  // Initial load with ?invoice=inv-1
  let dismissed: string | null = null;
  assert.equal(shouldOpenDeepLinkInvoice('inv-1', dismissed), true);

  // User clicks "إغلاق" (or confirms inv-1)
  dismissed = 'inv-1';

  // Changing page (page 1 -> page 2) or live refresh keeps URL ?invoice=inv-1: MUST NOT re-open
  assert.equal(shouldOpenDeepLinkInvoice('inv-1', dismissed), false);

  // Navigating to a different deep-link ?invoice=inv-2 opens normally
  assert.equal(shouldOpenDeepLinkInvoice('inv-2', dismissed), true);

  // Empty deep-link never opens
  assert.equal(shouldOpenDeepLinkInvoice(null, dismissed), false);
});

test('clampPageToTotal moves silentRefresh/refresh back to last valid page when total shrinks', () => {
  assert.equal(clampPageToTotal(3, 130, 50), 3);
  assert.equal(clampPageToTotal(3, 100, 50), 2);
  assert.equal(clampPageToTotal(4, 20, 50), 1);
  assert.equal(clampPageToTotal(2, 0, 50), 1);
  assert.equal(clampPageToTotal(0, 50, 50), 1);
});

test('filterAndMergeStatementInvoices keeps date and invoiceType search on loaded 500 and merges older server results without duplicates', () => {
  const loaded: InvoiceStatementListItem[] = [
    { id: '1', invoiceNo: 'INV-500', invoiceDate: '2026-12-27', partyName: 'عميل حديث', totalAmount: 100, currencyCode: 'USD', invoiceType: 'sale' },
    { id: '2', invoiceNo: 'PUR-499', invoiceDate: '2026-12-20', partyName: 'مورد حديث', totalAmount: 200, currencyCode: 'USD', invoiceType: 'purchase' },
  ];
  const olderFromServer: InvoiceStatementListItem[] = [
    { id: '999', invoiceNo: 'INV-001', invoiceDate: '2024-01-15', partyName: 'عميل قديم', totalAmount: 300, currencyCode: 'USD', invoiceType: 'sale' },
    // Duplicate of id '1' returned by server
    { id: '1', invoiceNo: 'INV-500', invoiceDate: '2026-12-27', partyName: 'عميل حديث', totalAmount: 100, currencyCode: 'USD', invoiceType: 'sale' },
  ];

  // Empty search returns loaded 500
  assert.deepEqual(filterAndMergeStatementInvoices(loaded, [], '').map((r) => r.id), ['1', '2']);

  // Date search matches within loaded even if server returned 0 rows
  assert.deepEqual(filterAndMergeStatementInvoices(loaded, [], '2026-12-20').map((r) => r.id), ['2']);

  // Type search ('purchase') matches within loaded even if server returned 0 rows
  assert.deepEqual(filterAndMergeStatementInvoices(loaded, [], 'purchase').map((r) => r.id), ['2']);

  // Server search merges older invoice (> 500) + local matches with zero duplicates
  assert.deepEqual(filterAndMergeStatementInvoices(loaded, olderFromServer, 'INV').map((r) => r.id), ['1', '999']);
});
