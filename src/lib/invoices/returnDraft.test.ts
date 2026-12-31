import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SourceInvoiceLineForReturn } from '../api/returnsApi';
import { availableOf, itemProblem, returnLines, returnTotals, weightOf, type ReturnItem } from './returnDraft';

const line = (over: Partial<SourceInvoiceLineForReturn> = {}): SourceInvoiceLineForReturn => ({
  id: 'L1', line_no: 1, description: 'TOKYO', quantity: '100', unit: 'meter', quantity_meters: 100, unit_price: '3', line_total: '300', fabric_roll_id: 'R1', fabric_item_id: 'I1',
  barcode: 'B1', roll_weight_kg: '20', item_name: 'TOKYO', internal_code: '349', color_name_ar: 'أسود', returned_meters: 0, available_meters: 100, ...over,
});
const item = (over: Partial<ReturnItem> = {}): ReturnItem => ({
  key: 1, source: line(), description: 'TOKYO', name: 'TOKYO', code: '349', color: 'أسود', barcode: 'B1', unit: 'meter', quantity: '50', unitPrice: '3', reason: '', rollRef: 'R1', ...over,
});

test('حسم الفاتورة وضريبتها يتبعان حصة المرتجع، والمكتوب يدوياً يبقى كما هو', () => {
  const source = { subtotal: 300, discountTotal: 30, taxTotal: 15 };
  assert.deepEqual(returnTotals([item()], source, { discount: null, tax: null }), { subtotal: 150, discount: 15, tax: 7.5, total: 142.5 });
  assert.deepEqual(returnTotals([item()], source, { discount: '0', tax: null }), { subtotal: 150, discount: 0, tax: 7.5, total: 157.5 });
  assert.deepEqual(returnTotals([item({ quantity: '33.333', unitPrice: '3.333' })], null, { discount: null, tax: null }), { subtotal: 111.1, discount: 0, tax: 0, total: 111.1 });
});

test('سطران على سطر الفاتورة نفسه لا يتجاوزان المتاح معاً', () => {
  const a = item({ quantity: '60' });
  const b = item({ key: 2, quantity: '41' });
  assert.equal(itemProblem(a, [a]), null);
  assert.equal(itemProblem(a, [a, b]), 'available');
  assert.equal(itemProblem(item({ quantity: '0' }), []), 'quantity');
  assert.equal(itemProblem(item({ source: null, description: ' ' }), []), 'description');
});

test('المتاح والوزن بوحدة السطر', () => {
  assert.equal(availableOf(line({ unit: 'yard', available_meters: 91.44 })), 100);
  assert.equal(availableOf(line({ unit: 'kg', available_meters: 26.4 })), 26.4);
  assert.equal(weightOf(item()), 10);
  assert.equal(weightOf(item({ unit: 'kg', quantity: '26.4' })), 26.4);
  assert.equal(weightOf(item({ source: line({ roll_weight_kg: null }) })), null);
  assert.equal(weightOf(item({ source: line({ roll_weight_kg: '0' }) })), null);
});

test('السطر يُرسل مربوطاً بسطر فاتورته حسب نوع المرتجع', () => {
  assert.equal(returnLines([item({ rollRef: '' })], 'SALES_RETURN', 'x')[0].fabricRollId, 'R1');
  assert.equal(returnLines([item()], 'SALES_RETURN', 'x')[0].originalSalesInvoiceLineId, 'L1');
  assert.equal(returnLines([item()], 'PURCHASE_RETURN', 'x')[0].originalPurchaseInvoiceLineId, 'L1');
  assert.equal(returnLines([item()], 'PURCHASE_RETURN', 'x')[0].originalSalesInvoiceLineId, undefined);
});
