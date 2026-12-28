import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clampShare, scaleWidths } from './splitShare';

test('لا تضيق أي شاشة عن 360 بكسل', () => {
  assert.equal(clampShare(0.05, 1440), 0.25);
  assert.equal(clampShare(0.99, 1440), 0.75);
  assert.equal(clampShare(0.6, 1440), 0.6);
  assert.equal(clampShare(Number.NaN, 1440), 0.5);
  assert.equal(clampShare(0.9, 600), 0.5);
});
test('شروط العرض تتناسب مع حصة الشاشة وما سواها لا يتغير', () => {
  assert.equal(scaleWidths('(min-width: 48rem) and (hover: hover)', 2), '(min-width: 96rem) and (hover: hover)');
  assert.equal(scaleWidths('(width >= 40rem)', 1 / 0.4), '(width >= 100rem)');
});
