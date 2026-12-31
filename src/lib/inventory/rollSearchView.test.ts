import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { FabricRollDto } from '../api/fabricRollsApi';
import { isResultFor, latestOnly, materialOptions, rollsOfMaterial, visibleRolls, type RollSearchResult } from './rollSearchView';

let seq = 0;
const roll = (over: Partial<FabricRollDto>): FabricRollDto => ({
  id: String(++seq), barcode: String(seq), status: 'AVAILABLE', item_name: 'TEST-0272-AR', internal_code: 'A1', item_unit: 'meter', entry_basis: 'LENGTH', length_m: '10', has_active_reservation: false, ...over,
} as FabricRollDto);

const rows = [
  roll({}), roll({ length_m: '5.5' }),
  roll({ status: 'RESERVED', length_m: '100' }),
  roll({ has_active_reservation: true, length_m: '200' }),
  roll({ inspection_hold_ref: 'QC1', length_m: '300' }),
  roll({ item_name: 'TEST-0272-TR', internal_code: 'B2', item_unit: 'kg', entry_basis: 'WEIGHT', length_m: '7', actual_weight_kg: '7' }),
  roll({ item_name: 'قطن', internal_code: 'TEST-0272', length_m: '3' }),
];

test('الاقتراحات من صفوف الجدول نفسها: المحجوز وتحت الفحص خارجها، والمتر والكيلو منفصلان', () => {
  const shown = visibleRolls(rows, true, '');
  assert.equal(shown.length, 4);
  const options = materialOptions(shown, 'test-0272');
  assert.deepEqual(options.map((o) => [o.materialName, o.code, o.rollCount, o.totalMeters, o.totalKg]), [
    ['TEST-0272-AR', 'A1', 2, 15.5, 0], ['TEST-0272-TR', 'B2', 1, 0, 7], ['قطن', 'TEST-0272', 1, 3, 0],
  ]);
  assert.equal(options.reduce((n, o) => n + o.rollCount, 0), shown.length);
  for (const o of options) assert.equal(rollsOfMaterial(shown, o.code, o.materialName).length, o.rollCount);
});

test('كل فلتر حالة: مجموع الاقتراحات يساوي الجدول', () => {
  for (const [status, count] of [['', 7], ['AVAILABLE', 4], ['RESERVED', 2], ['INSPECTION', 1], ['SOLD', 0]] as const) {
    const shown = visibleRolls(rows, false, status);
    assert.equal(shown.length, count, status);
    assert.equal(materialOptions(shown, 'TEST-0272').reduce((n, o) => n + o.rollCount, 0), count, status);
  }
});

test('بحث بلا خامة مطابقة (باركود أو لون) أو فارغ: لا اقتراحات', () => {
  assert.deepEqual(materialOptions(rows, '0000123'), []);
  assert.deepEqual(materialOptions(rows, '  '), []);
});

test('رد بحث قديم يصل متأخراً: لا يغيّر النتيجة، وما كُتب بعدها يخفيها', async () => {
  const start = latestOnly();
  let result: RollSearchResult = { search: '', rows: [] };
  const run = async (search: string, delay: number, found: FabricRollDto[]) => {
    const isLatest = start();
    await new Promise((done) => setTimeout(done, delay));
    if (isLatest()) result = { search, rows: found };
  };
  const slow = run('TEST', 30, rows), barcode = run('0000001', 5, [rows[0]]);
  await barcode;
  assert.equal(isResultFor(result, ' 0000001 '), true);
  await slow;
  assert.deepEqual(result, { search: '0000001', rows: [rows[0]] });
  assert.equal(isResultFor(result, '00000012'), false);
  assert.equal(isResultFor(result, '0000001'), true, 'عاد النص كما كان: لا يبقى التحميل عالقاً');
});
