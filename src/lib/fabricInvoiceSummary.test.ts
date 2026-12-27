import assert from 'node:assert/strict';
import { calculateFabricInvoiceSummary, calculateFabricWeightKg, UNKNOWN_FABRIC_VALUE } from './fabricInvoiceSummary';

assert.equal(calculateFabricWeightKg(100, 150, 150), 22.5);

const summary = calculateFabricInvoiceSummary([
  {
    materialName: 'LONDRA',
    designCode: 'KL-131',
    colorCode: 'RED',
    rollNo: 'R-1',
    lengthMeters: 300,
    weightKg: 45,
    pricePerMeter: 2,
  },
  {
    materialName: 'LONDRA',
    designCode: 'KL-131',
    colorCode: 'BLUE',
    rollNo: 'R-2',
    lengthMeters: 350,
    weightKg: 50,
    pricePerMeter: 2,
  },
  {
    materialName: 'LONDRA',
    designCode: 'KL-131',
    colorName: 'RED',
    rollNo: 'R-3',
    lengthMeters: 312.7,
    weightKg: 47.5,
    pricePerMeter: 2,
  },
  {
    materialName: 'SOFIA',
    designCode: 'SF-008',
    colorName: 'Black',
    rollNo: 'R-4',
    lengthMeters: 125,
    weightKg: 18,
    pricePerMeter: 3.5,
  },
  {
    materialName: 'MILANO',
    designCode: 'ML-220',
    colorCode: 'GOLD',
    rollNo: 'R-5',
    lengthMeters: 75,
    weightKg: '',
    pricePerMeter: 4,
  },
  {
    materialName: '',
    designCode: '',
    colorCode: '',
    rollNo: 'R-6',
    lengthMeters: 10,
    weightKg: -2,
    pricePerMeter: -1,
  },
]);

assert.equal(summary.groups.length, 4);

const londra = summary.groups.find((group) => group.materialName === 'LONDRA');
assert.ok(londra);
assert.equal(londra.designCode, 'KL-131');
assert.equal(londra.colorCount, 2);
assert.equal(londra.rollCount, 3);
assert.equal(londra.totalMeters, 962.7);
assert.equal(londra.totalKg, 142.5);
assert.equal(londra.totalAmount, 1925.4);

const unknown = summary.groups.find((group) => group.materialName === UNKNOWN_FABRIC_VALUE);
assert.ok(unknown);
assert.equal(unknown.designCode, UNKNOWN_FABRIC_VALUE);
assert.equal(unknown.colorCount, 0);
assert.equal(unknown.rollCount, 1);
assert.equal(unknown.totalKg, 0);
assert.equal(unknown.totalAmount, 0);

assert.deepEqual(summary.totals, {
  groupCount: 4,
  rollCount: 6,
  returnedRollCount: 0,
  netRollCount: 6,
  totalMeters: 1172.7,
  returnedMeters: 0,
  netMeters: 1172.7,
  totalKg: 160.5,
  returnedKg: 0,
  netKg: 160.5,
  soldKg: 0,
  totalAmount: 2662.9,
});

// Returned-quantity handling: a fully-returned line and a partially-returned line.
const withReturns = calculateFabricInvoiceSummary([
  {
    materialName: 'LONDRA',
    designCode: 'KL-131',
    colorCode: 'RED',
    rollNo: 'R-1',
    lengthMeters: 100,
    weightKg: 15,
    pricePerMeter: 2,
    returnedQuantity: 100, // fully returned roll
  },
  {
    materialName: 'LONDRA',
    designCode: 'KL-131',
    colorCode: 'RED',
    rollNo: 'R-2',
    lengthMeters: 200,
    weightKg: 30,
    pricePerMeter: 2,
    returnedQuantity: 50, // partially returned roll: part of it stays with the customer, so it is not a returned roll
  },
  {
    materialName: 'LONDRA',
    designCode: 'KL-131',
    colorCode: 'RED',
    rollNo: 'R-3',
    lengthMeters: 50,
    weightKg: 7.5,
    pricePerMeter: 2,
    // no returnedQuantity — untouched roll
  },
]);

const londraReturns = withReturns.groups.find((group) => group.materialName === 'LONDRA');
assert.ok(londraReturns);
assert.equal(londraReturns.rollCount, 3);
assert.equal(londraReturns.returnedRollCount, 1);
assert.equal(londraReturns.netRollCount, 2);
assert.equal(londraReturns.totalMeters, 350);
assert.equal(londraReturns.returnedMeters, 150);
assert.equal(londraReturns.netMeters, 200);

assert.equal(withReturns.totals.rollCount, 3);
assert.equal(withReturns.totals.returnedRollCount, 1);
assert.equal(withReturns.totals.netRollCount, 2);
assert.equal(withReturns.totals.totalMeters, 350);
assert.equal(withReturns.totals.returnedMeters, 150);
assert.equal(withReturns.totals.netMeters, 200);

console.log('fabricInvoiceSummary tests passed');

import { test as mixedTest } from 'node:test';
mixedTest('mixed meter/kg invoice: groups split by unit and price, totals stay independent, one financial total', () => {
  const s = calculateFabricInvoiceSummary([
    { unit: 'meter', materialName: 'قطن', designCode: 'D1', colorCode: 'A', lengthMeters: 50, weightKg: 12, pricePerMeter: 4 },
    { unit: 'meter', materialName: 'قطن', designCode: 'D1', colorCode: 'B', lengthMeters: 30, weightKg: 7, pricePerMeter: 4 },
    { unit: 'kg', materialName: 'قطن', designCode: 'D1', colorCode: 'C', lengthMeters: 20, pricePerMeter: 4 },
    { unit: 'kg', materialName: 'بوليستر', designCode: 'D2', colorCode: 'A', lengthMeters: 18.5, pricePerMeter: 10 },
    { unit: 'meter', materialName: 'قطن', designCode: 'D1', colorCode: 'D', lengthMeters: 10, weightKg: 2, pricePerMeter: 5 },
  ]);
  assert.equal(s.groups.length, 4, 'خامة+دسان+وحدة+سعر');
  const kgCotton = s.groups.find((g) => g.unit === 'kg' && g.materialName === 'قطن')!;
  assert.equal(kgCotton.soldKg, 20); assert.equal(kgCotton.totalMeters, 0); assert.equal(kgCotton.totalAmount, 80);
  const m4 = s.groups.find((g) => g.unit === 'meter' && g.pricePerMeter === 4)!;
  assert.equal(m4.totalMeters, 80); assert.equal(m4.totalAmount, 320); assert.equal(m4.rollCount, 2);
  assert.equal(s.totals.totalMeters, 90, 'أمتار الأسطر بالمتر فقط');
  assert.equal(s.totals.soldKg, 38.5, 'وزن الأسطر بالكيلو فقط');
  assert.equal(s.totals.rollCount, 5);
  assert.equal(s.totals.totalAmount, 320 + 80 + 185 + 50, 'إجمالي مالي واحد = متر×سعر + كغ×سعر');
});
