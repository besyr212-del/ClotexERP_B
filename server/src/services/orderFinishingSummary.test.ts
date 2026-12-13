import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarizeFinishing } from './orderFinishingSummary.js';

test('1000 م خام أُرسلت واستُلم 950 جاهزاً: الفرق 50 ولا يُغيَّر المطلوب ولا يُحتسب الخام والجاهز مرتين', () => {
  const s = summarizeFinishing([{ lineStatus: 'RECEIVED', sentM: 1000, receivedM: 950 }], { plannedRawM: 1000, targetM: 1000, reservedM: 0, deliveredM: 0 });
  assert.equal(s.sentM, 1000); assert.equal(s.receivedM, 950); assert.equal(s.lossM, 50); assert.equal(s.lossPct, 5);
  assert.equal(s.needsToSecureM, 1000, 'المؤمَّن فعلياً = المحجوز + المسلَّم فقط');
  assert.equal(s.inTransitM, 0); assert.equal(s.expectedFromFinishingM, 0);
});
test('جزء قيد التجهيز: المتوقع يعتمد على الفرق الفعلي السابق، وبلا تاريخ لا تقدير', () => {
  const rows = [{ lineStatus: 'RECEIVED', sentM: 500, receivedM: 475 }, { lineStatus: 'SENT', sentM: 500, receivedM: null }];
  const s = summarizeFinishing(rows, { plannedRawM: 1000, targetM: 1000, reservedM: 400, deliveredM: 100 });
  assert.equal(s.inTransitM, 500); assert.equal(s.yieldPct, 95); assert.equal(s.expectedFromFinishingM, 475);
  assert.equal(s.needsToSecureM, 500); assert.equal(s.shortfallAfterFinishingM, 25, 'النقص المتوقع بعد وصول ما في التجهيز');
  const none = summarizeFinishing([{ lineStatus: 'SENT', sentM: 300, receivedM: null }], { plannedRawM: 400, targetM: 400, reservedM: 0, deliveredM: 0 });
  assert.equal(none.expectedFromFinishingM, null, 'لا تقدير بلا تاريخ فعلي'); assert.equal(none.notYetSentM, 100);
});
test('الأسطر الملغاة لا تُحتسب', () => {
  const s = summarizeFinishing([{ lineStatus: 'CANCELLED', sentM: 200, receivedM: null }, { lineStatus: 'SENT', sentM: 100, receivedM: null }], { plannedRawM: 100, targetM: 100, reservedM: 0, deliveredM: 0 });
  assert.equal(s.sentM, 100);
});
