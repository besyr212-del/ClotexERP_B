import assert from 'node:assert/strict';
import test from 'node:test';
import { autoServiceQuantity, pickerValid, servicesPayload, type PickerRoll, type PickerValue } from './SupplierServicesPicker.js';

test('C-057: SupplierServicesPicker uses manual service quantity when entered and auto-follows roll totals when left blank', () => {
  const rolls: PickerRoll[] = [
    { id: 'r1', barcode: 'B1', item_id: 'it1', length_m: 40, actual_weight_kg: 12 },
    { id: 'r2', barcode: 'B2', item_id: 'it1', length_m: 25, actual_weight_kg: 8 },
  ];

  const autoVal: PickerValue = {
    dueDate: '',
    services: [
      { serviceId: 's-meter', basis: 'METER', scope: 'JOB', itemId: '', rollIds: [], quantity: '' },
      { serviceId: 's-kg', basis: 'KG', scope: 'JOB', itemId: '', rollIds: [], quantity: '' },
    ],
  };
  assert.equal(pickerValid(autoVal), true);
  assert.equal(autoServiceQuantity(autoVal.services[0], rolls), 65);
  assert.equal(autoServiceQuantity(autoVal.services[1], rolls), 20);
  assert.deepEqual(
    servicesPayload(autoVal, rolls).map((s) => [s.serviceId, s.quantity]),
    [['s-meter', 65], ['s-kg', 20]],
  );

  const manualVal: PickerValue = {
    dueDate: '',
    services: [
      { serviceId: 's-meter', basis: 'METER', scope: 'JOB', itemId: '', rollIds: [], quantity: '58.5' },
    ],
  };
  assert.equal(pickerValid(manualVal), true);
  assert.equal(servicesPayload(manualVal, rolls)[0].quantity, 58.5);

  const invalidVal: PickerValue = {
    dueDate: '',
    services: [
      { serviceId: 's-meter', basis: 'METER', scope: 'JOB', itemId: '', rollIds: [], quantity: '0' },
    ],
  };
  assert.equal(pickerValid(invalidVal), false);
});
