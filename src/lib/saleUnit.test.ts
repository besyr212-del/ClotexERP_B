import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lineAmount, normalizeItemUnit, resolveRollSaleUnit } from './saleUnit';

test('item unit spellings are normalised, unknown stays null', () => {
  for (const v of ['meter', 'متر', ' Meter ', 'm']) assert.equal(normalizeItemUnit(v), 'meter');
  for (const v of ['kg', 'كغ', 'كيلو', 'KG']) assert.equal(normalizeItemUnit(v), 'kg');
  for (const v of ['', null, undefined, 'piece', 'ياردة']) assert.equal(normalizeItemUnit(v), null);
});

test('meter item: length × price, weight-entered roll is blocked (never auto-switched)', () => {
  const ok = resolveRollSaleUnit({ itemUnit: 'متر', entryBasis: 'LENGTH', lengthM: '48.5' });
  assert.deepEqual([ok.unit, ok.quantity, ok.blocked, ok.warning], ['meter', 48.5, false, null]);
  const missing = resolveRollSaleUnit({ itemUnit: 'meter', entryBasis: 'LENGTH', lengthM: 0 });
  assert.equal(missing.unit, 'meter'); assert.equal(missing.quantity, null); assert.equal(missing.blocked, false); assert.ok(missing.warning);
  const mismatch = resolveRollSaleUnit({ itemUnit: 'meter', entryBasis: 'WEIGHT', lengthM: 30 });
  assert.equal(mismatch.blocked, true); assert.equal(mismatch.unit, 'meter');
});

test('kg item: net weight × price; weight-basis roll uses its kg quantity; missing weight keeps kg and warns; length-basis roll sold whole by its weight', () => {
  const w = resolveRollSaleUnit({ itemUnit: 'kg', entryBasis: 'WEIGHT', lengthM: '25.4' });
  assert.deepEqual([w.unit, w.quantity, w.blocked], ['kg', 25.4, false]);
  const l = resolveRollSaleUnit({ itemUnit: 'kg', entryBasis: 'LENGTH', lengthM: 60, actualWeightKg: '18.2' });
  assert.deepEqual([l.unit, l.quantity, l.blocked], ['kg', 18.2, false]); // خامة كيلو + توب طول مسجّل وزنه: يُباع كاملاً بوزنه
  const lc = resolveRollSaleUnit({ itemUnit: 'kg', entryBasis: 'LENGTH', lengthM: 60, calculatedWeightKg: '20' });
  assert.equal(lc.quantity, 20);
  const ln = resolveRollSaleUnit({ itemUnit: 'kg', entryBasis: 'LENGTH', lengthM: 60 });
  assert.equal(ln.unit, 'kg'); assert.equal(ln.quantity, null); assert.equal(ln.blocked, false); assert.ok(ln.warning); // يُدخل الوزن عند البيع
  const none = resolveRollSaleUnit({ itemUnit: 'kg', entryBasis: 'WEIGHT', lengthM: 0 });
  assert.equal(none.unit, 'kg'); assert.equal(none.blocked, false); assert.equal(none.quantity, null); assert.ok(none.warning);
});

test('undefined item unit blocks with a clear warning', () => {
  const r = resolveRollSaleUnit({ itemUnit: null, entryBasis: 'LENGTH', lengthM: 10 });
  assert.equal(r.unit, null); assert.equal(r.blocked, true); assert.match(r.warning!, /وحدة الخامة/);
});

test('line amount rounds to cents', () => {
  assert.equal(lineAmount(48.5, 3.25), 157.63);
  assert.equal(lineAmount(18.2, 10), 182);
  assert.equal(lineAmount('x', 1), 0);
});
