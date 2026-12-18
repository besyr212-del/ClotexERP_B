import assert from 'node:assert/strict';
import { test } from 'node:test';
import { routeForSource } from './docRoutes';

test('journal/movement sources map to the original document screen', () => {
  assert.equal(routeForSource('SALES_INVOICE', 'a'), '/invoices/statement/a');
  assert.equal(routeForSource('PURCHASE_INVOICE', 'b'), '/invoices/statement/b');
  assert.equal(routeForSource('VOUCHER', 'c'), '/bonds/records/c');
  assert.equal(routeForSource('MANUAL', 'd'), null);
  assert.equal(routeForSource('VOUCHER', null), null);
  assert.equal(routeForSource(null, 'x'), null);
});
