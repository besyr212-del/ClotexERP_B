import assert from 'node:assert/strict';
import { test } from 'node:test';
import { invoiceVoucherPath } from './invoiceVoucher';

const inv = { partyId: 'p1', invoiceNo: 'FS0000001', currency: 'try' };
const custom = (...permMatrix: string[]) => ({ role: 'warehouse', permMode: 'CUSTOM', permMatrix }) as never;
const role = (r: string) => ({ role: r, permMode: 'ROLE', permMatrix: [] }) as never;

test('زر السند من الفاتورة: المسار والصلاحية', () => {
  assert.equal(invoiceVoucherPath(role('admin'), 'customer', inv), '/bonds/collection?customerId=p1&invoice=FS0000001&currency=TRY');
  assert.equal(invoiceVoucherPath(role('accountant'), 'supplier', inv), '/bonds/payment?supplierId=p1&invoice=FS0000001&currency=TRY');
  for (const r of ['viewer', 'warehouse']) assert.equal(invoiceVoucherPath(role(r), 'customer', inv), null);
  assert.equal(invoiceVoucherPath(custom('p:customers.finance.view'), 'customer', inv), null, 'بلا صلاحية سندات');
  assert.equal(invoiceVoucherPath(custom('p:treasury.vouchers.create'), 'customer', inv), null, 'بلا مالية العميل');
  assert.ok(invoiceVoucherPath(custom('p:treasury.vouchers.create', 'p:customers.finance.view'), 'customer', inv));
  assert.equal(invoiceVoucherPath(role('admin'), 'customer', { ...inv, partyId: '' }), null, 'بيع نقدي بلا عميل');
  assert.equal(invoiceVoucherPath(null, 'customer', inv), null);
});
