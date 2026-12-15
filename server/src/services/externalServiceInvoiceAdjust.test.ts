import test from 'node:test';
import assert from 'node:assert/strict';
import { computeInvoiceAdjust } from './externalMfgService.js';

test('خصم نسبة + ضريبة ثابتة: الترتيب إجمالي ← خصم ← بعد الخصم ← ضريبة ← صافي', () => {
  const r = computeInvoiceAdjust(1000, { type: 'PERCENT', value: 10 }, { type: 'FIXED', value: 25 });
  assert.deepEqual(r, { subtotal: 1000, discountAmount: 100, afterDiscount: 900, taxAmount: 25, net: 925 });
});
test('ضريبة نسبة تُحسب بعد الخصم', () => {
  const r = computeInvoiceAdjust(1000, { type: 'FIXED', value: 200 }, { type: 'PERCENT', value: 15 });
  assert.equal(r.taxAmount, 120); assert.equal(r.net, 920);
});
test('بلا خصم/ضريبة: الصافي = الإجمالي', () => {
  assert.equal(computeInvoiceAdjust(12550.55).net, 12550.55);
});
test('خصم أكبر من الإجمالي أو نسبة > 100 مرفوضان', () => {
  assert.throws(() => computeInvoiceAdjust(100, { type: 'FIXED', value: 101 }));
  assert.throws(() => computeInvoiceAdjust(100, { type: 'PERCENT', value: 101 }));
});
