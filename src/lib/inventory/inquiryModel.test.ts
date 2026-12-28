import assert from 'node:assert/strict';
import test from 'node:test';
import type { ApiFabricItem } from '../api/fabricItemsApi';
import type { FabricRollDto } from '../api/fabricRollsApi';
import { buildColorRows, colorKey, groupMaterials } from './inquiryModel';

let n = 0;
const roll = (over: Partial<FabricRollDto>): FabricRollDto => ({
  id: `r${n += 1}`, item_id: 'i1', item_name: 'POPLIN', internal_code: 'D1', color_id: 'c1', color_name_ar: 'أحمر', color_code: 'R1',
  warehouse_id: 'w1', warehouse_name: 'A', status: 'AVAILABLE', length_m: '50', entry_basis: 'LENGTH', ...over,
} as FabricRollDto);

test('a material split over several server items is one result, and one without stock still shows', () => {
  const items = [{ id: 'i9', name: 'SATIN', internal_code: 'S1', unit: 'kg' }] as ApiFabricItem[];
  const hits = groupMaterials([roll({}), roll({ item_id: 'i2', internal_code: 'IMP-POPLIN-D1', supplier_code_item: 'D1' })], items);
  assert.deepEqual(hits.map((h) => [h.name, h.itemIds, h.unit, h.stock.rolls.available]), [['POPLIN', ['i1', 'i2'], 'meter', 2], ['SATIN', ['i9'], 'kg', 0]]);
});

test('sold-out colours stay in the table after the stocked ones, and held rolls are never available', () => {
  const rows = buildColorRows([roll({}), roll({ status: 'RESERVED', length_m: '20' })], [
    { color_id: 'c1', name_ar: 'أحمر', name_tr: 'KIRMIZI', color_code: 'R1' },
    { color_id: 'c2', name_ar: 'كحلي', name_tr: '', color_code: 'كحلي' },
    { color_id: 'c3', name_ar: 'أسود', name_tr: '', color_code: 'B1', held_rolls: 1, held_meters: 30, held_kg: 0 },
    { color_id: null, name_ar: '', name_tr: '', color_code: '' },
  ]);
  assert.deepEqual(rows.map((r) => [r.name, r.code, r.stock.meters.available, r.stock.meters.reserved, r.held.meters]), [
    ['أحمر', 'R1', 50, 20, 0], ['أسود', 'B1', 0, 0, 30], ['كحلي', '', 0, 0, 0],
  ]);
  assert.equal(rows[0].nameTr, 'KIRMIZI');
});

test('two records of one colour are one row, grouped by warehouse and lot', () => {
  const rows = buildColorRows([roll({ color_id: 'a', lot_no: 'L1' }), roll({ color_id: 'b', lot_no: 'L1' }), roll({ lot_no: 'L2' })], []);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].places.map((p) => [p.lot, p.rolls.length]), [['L1', 2], ['L2', 1]]);
  assert.equal(colorKey('أحمر', '0'), colorKey('أحمر', 'أحمر'));
});

test('kilogram rolls never enter the metres', () => {
  const rows = buildColorRows([roll({ entry_basis: 'WEIGHT', actual_weight_kg: '12.5', length_m: '40' })], []);
  assert.deepEqual([rows[0].stock.meters.available, rows[0].stock.kg.available], [0, 12.5]);
});
