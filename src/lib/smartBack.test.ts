import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fallbackParent } from './smartBack';

test('direct-link back goes to the related section, never blindly home', () => {
  assert.equal(fallbackParent('/invoices/statement/abc'), '/invoices/statement');
  assert.equal(fallbackParent('/invoices/sales/1/edit'), '/invoices/sales');
  assert.equal(fallbackParent('/inventory/cut-dispatches/9'), '/inventory/cut-dispatches');
  assert.equal(fallbackParent('/inventory/rolls/5'), '/inventory');
  assert.equal(fallbackParent('/bonds/records/7'), '/bonds/records');
  assert.equal(fallbackParent('/purchases/external-jobs/3'), '/purchases/external-jobs');
  assert.equal(fallbackParent('/samples/work/murash'), '/samples/work/overview');
  assert.equal(fallbackParent('/customers/statement'), '/customers');
});
test('no self-loop and unknown pages fall back to home', () => {
  assert.equal(fallbackParent('/samples/work/overview'), '/');
  assert.equal(fallbackParent('/some/unknown'), '/');
  assert.equal(fallbackParent('/'), '/');
});
