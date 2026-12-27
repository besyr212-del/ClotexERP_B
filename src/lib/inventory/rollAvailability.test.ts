import assert from 'node:assert/strict';
import {
  canIncludeMissingRollInBalance,
  getRollWeightKg,
  isRollHeld,
  summarizeRollAvailability,
  getRollLengthMeters,
  isRollApplicableToSalesInvoice,
  isRollAvailableForSale,
  rollNeedsLengthCompletionFromInvoice,
} from './rollAvailability';

const availableWithLength = { status: 'AVAILABLE', length_m: 25.5 };
const availableZeroLength = { status: 'AVAILABLE', length_m: 0 };
const soldRoll = { status: 'SOLD', length_m: 10 };

assert.equal(isRollAvailableForSale(availableWithLength), true);
assert.equal(isRollAvailableForSale(availableZeroLength), false);
assert.equal(isRollApplicableToSalesInvoice(availableWithLength), true);
assert.equal(isRollApplicableToSalesInvoice(availableZeroLength), true);
assert.equal(isRollApplicableToSalesInvoice(soldRoll), false);
assert.equal(rollNeedsLengthCompletionFromInvoice(availableZeroLength), true);
assert.equal(rollNeedsLengthCompletionFromInvoice(availableWithLength), false);
assert.equal(getRollLengthMeters({ meters: '12.5' }), 12.5);

const sum = summarizeRollAvailability([
  { status: 'AVAILABLE', length_m: '50' }, { status: 'RESERVED', length_m: '30' }, { status: 'SOLD', length_m: '10' },
  { status: 'AVAILABLE', length_m: '40', entry_basis: 'WEIGHT', actual_weight_kg: '24.5' }, { status: 'RESERVED', length_m: '0' }, { status: 'DAMAGED', length_m: '9' },
]);
assert.deepEqual(sum.rolls, { physical: 3, reserved: 1, available: 2 });
assert.deepEqual(sum.meters, { physical: 80, reserved: 30, available: 50 });
assert.deepEqual(sum.kg, { physical: 24.5, reserved: 0, available: 24.5 });
assert.equal(sum.rolls.physical, sum.rolls.reserved + sum.rolls.available);

// 1) summarizeRollAvailability يبقي التوب الموقوف ضمن الرصيد الفعلي (بدون شرط isRollHeld داخلها)
const heldByRef = { status: 'AVAILABLE', length_m: '45', inspection_hold_ref: 'INSP-001' };
const heldByDisp = { status: 'AVAILABLE', length_m: '40', inspection_disposition: 'DEFECTIVE' };
const heldByReturn = { status: 'RESERVED', length_m: '35', has_unresolved_defective_return: true };
assert.equal(isRollHeld(heldByRef), true);
assert.equal(isRollHeld(heldByDisp), true);
assert.equal(isRollHeld(heldByReturn), true);
const sumWithHeld = summarizeRollAvailability([
  { status: 'AVAILABLE', length_m: '50' },
  heldByRef,
]);
assert.deepEqual(sumWithHeld.rolls, { physical: 2, reserved: 0, available: 2 });
assert.deepEqual(sumWithHeld.meters, { physical: 95, reserved: 0, available: 95 });
assert.deepEqual(sumWithHeld.kg, { physical: 0, reserved: 0, available: 0 });

// الاستثناء الوحيد لإضافة توب مفقود من الرصيد: توب وزن طوله 0 وله وزن مسجّل وغير موقوف ومؤكَّد
const zeroLenWeighed = { status: 'AVAILABLE', entry_basis: 'WEIGHT', length_m: '0', actual_weight_kg: '18.5' };
const zeroLenUnweighed = { status: 'AVAILABLE', entry_basis: 'WEIGHT', length_m: '0', actual_weight_kg: null, calculated_weight_kg: null };
const zeroLenWeighedHeld = { status: 'AVAILABLE', entry_basis: 'WEIGHT', length_m: '0', actual_weight_kg: '18.5', inspection_hold_ref: 'HOLD-1' };
assert.equal(canIncludeMissingRollInBalance(zeroLenWeighed, true), true);
assert.equal(canIncludeMissingRollInBalance(zeroLenWeighed, false), false, 'إذا تعذّر التأكد أنه غير موقوف لا يُضاف');
assert.equal(canIncludeMissingRollInBalance(zeroLenUnweighed, true), false);
assert.equal(canIncludeMissingRollInBalance(zeroLenWeighedHeld, true), false);
assert.equal(canIncludeMissingRollInBalance(heldByRef, true), false);
assert.equal(canIncludeMissingRollInBalance({ status: 'AVAILABLE', length_m: '50' }, true), false);

// 2) قاعدة النظام: توب WEIGHT بلا وزن فعلي ولا محسوب وطوله 30 يعطي 30 كغ؛ وإذا كل القيم الثلاث 0/فارغة يعيد null
const weightFromLength = { status: 'AVAILABLE', entry_basis: 'WEIGHT', length_m: '30', actual_weight_kg: null, calculated_weight_kg: null };
assert.equal(getRollWeightKg(weightFromLength), 30);
const sumWeightFromLength = summarizeRollAvailability([weightFromLength]);
assert.deepEqual(sumWeightFromLength.rolls, { physical: 1, reserved: 0, available: 1 });
assert.deepEqual(sumWeightFromLength.meters, { physical: 0, reserved: 0, available: 0 });
assert.deepEqual(sumWeightFromLength.kg, { physical: 30, reserved: 0, available: 30 });
assert.equal(getRollWeightKg(zeroLenUnweighed), null);

console.log('rollAvailability tests passed');
