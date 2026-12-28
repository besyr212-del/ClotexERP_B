import assert from 'node:assert/strict';
import { test } from 'node:test';
import { distributeQty } from './distributeQty';

test('typed totals are distributed exactly and never negative', () => {
  const cases = [[80, 100, 80, 100, 80, 100, 99, 0], [0, 0, 0], [95.09, 20, 33, 5, 5, 95.09], [0, 41]];
  for (const actuals of cases) {
    const rolls = actuals.map((actual, i) => ({ id: String(i), actual }));
    for (let total = 0; total <= 1500; total += 0.75) {
      const qty = Object.values(distributeQty(total, rolls));
      assert.ok(qty.every((v) => v >= 0), `${actuals} / ${total}`);
      assert.equal(Math.round(qty.reduce((a, b) => a + b, 0) * 1000), Math.round(total * 1000));
      if (actuals.some((a) => a > 0)) qty.forEach((v, i) => { if (!actuals[i]) assert.equal(v, 0); });
    }
  }
  assert.deepEqual(distributeQty(10, []), {});
});
