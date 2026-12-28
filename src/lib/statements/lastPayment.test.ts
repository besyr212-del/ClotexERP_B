import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lastPaymentOf } from './lastPayment';

const row = (documentNo: string, type: string, credit: number, extra = {}) => ({ date: '2026-12-25', type, documentNo, debit: 0, credit, ...extra });

test('شيك مرتجع لا يصير «آخر دفعة» بل يظهر وحده', () => {
  const r = lastPaymentOf('customer', [row('A', 'RECEIPT_VOUCHER', 200), row('B', 'RECEIPT_VOUCHER', 50, { isReturnedCheckReceipt: true })]);
  assert.equal(r.last?.amount, 200);
  assert.equal(r.returned?.amount, 50);
});
test('مرتجع أقدم من آخر دفعة لا يُنبَّه عليه', () => {
  const r = lastPaymentOf('customer', [row('B', 'RECEIPT_VOUCHER', 50, { isReturnedCheckReceipt: true }), row('A', 'CHECK_COLLECTION', 200)]);
  assert.equal(r.last?.documentNo, 'A');
  assert.equal(r.returned, null);
});
test('المورد: سند الدفع وحده دفعة، لا المرتجع ولا القبض', () => {
  const r = lastPaymentOf('supplier', [
    { date: '1', type: 'PAYMENT_VOUCHER', documentNo: 'P', debit: 30, credit: 0 },
    { date: '2', type: 'PURCHASE_RETURN', documentNo: 'R', debit: 90, credit: 0 },
  ]);
  assert.equal(r.last?.amount, 30);
});
