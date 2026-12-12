import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computePricing } from './sampleStudyMath.js';

const base = { costAmount: 2, costCurrency: 'USD', sellCurrency: 'USD' };
test('markup: cost 2 + 20% = 2.40', () => {
  const r = computePricing({ ...base, method: 'MARKUP', markupPct: 20 });
  assert.equal(r.sellPrice, 2.4); assert.equal(r.profitAmount, 0.4); assert.equal(r.effectiveMarkupPct, 20); assert.equal(r.effectiveMarginPct, 16.67);
});
test('margin: cost 2 and 20% margin = 2.50', () => {
  const r = computePricing({ ...base, method: 'MARGIN', marginPct: 20 });
  assert.equal(r.sellPrice, 2.5); assert.equal(r.effectiveMarginPct, 20); assert.equal(r.effectiveMarkupPct, 25);
});
test('manual price computes profit, markup and margin', () => {
  const r = computePricing({ ...base, method: 'MANUAL', sellPrice: 3 });
  assert.deepEqual([r.profitAmount, r.effectiveMarkupPct, r.effectiveMarginPct], [1, 50, 33.33]);
});
test('margin of 100% or more is rejected (division by zero)', () => {
  assert.throws(() => computePricing({ ...base, method: 'MARGIN', marginPct: 100 }), /القسمة على صفر/);
  assert.throws(() => computePricing({ ...base, method: 'MARGIN', marginPct: 120 }), /أقل من 100/);
});
test('missing cost is not treated as zero', () => {
  assert.throws(() => computePricing({ ...base, costAmount: null, method: 'MARKUP', markupPct: 10 }), /التكلفة المفقودة/);
  assert.throws(() => computePricing({ ...base, costAmount: undefined, method: 'MANUAL', sellPrice: 1 }), /التكلفة/);
});
test('different currencies need a saved exchange rate and convert before profit', () => {
  assert.throws(() => computePricing({ costAmount: 100, costCurrency: 'EGP', sellCurrency: 'USD', method: 'MARKUP', markupPct: 10 }), /سعر صرف/);
  assert.throws(() => computePricing({ costAmount: 100, costCurrency: 'EGP', sellCurrency: 'USD', fxRate: 0, method: 'MARKUP', markupPct: 10 }), /سعر صرف/);
  const r = computePricing({ costAmount: 100, costCurrency: 'EGP', sellCurrency: 'USD', fxRate: 0.02, method: 'MARKUP', markupPct: 50 });
  assert.equal(r.costInSellCurrency, 2); assert.equal(r.sellPrice, 3);
});
test('selling below cost is allowed but flagged; zero cost avoids division', () => {
  const r = computePricing({ ...base, method: 'MANUAL', sellPrice: 1.5 });
  assert.equal(r.belowCost, true); assert.deepEqual(r.warnings, ['سعر البيع أقل من التكلفة']); assert.equal(r.profitAmount, -0.5);
  const z = computePricing({ costAmount: 0, costCurrency: 'USD', sellCurrency: 'USD', method: 'MANUAL', sellPrice: 1 });
  assert.equal(z.effectiveMarkupPct, null); assert.equal(z.effectiveMarginPct, 100);
});
test('invalid values are rejected', () => {
  assert.throws(() => computePricing({ ...base, costAmount: -1, method: 'MANUAL', sellPrice: 1 }), /سالبة/);
  assert.throws(() => computePricing({ ...base, method: 'MARKUP', markupPct: -100 }), /-100/);
  assert.throws(() => computePricing({ ...base, method: 'MANUAL', sellPrice: -1 }), /سالباً/);
});
