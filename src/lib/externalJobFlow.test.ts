import test from 'node:test';
import assert from 'node:assert/strict';
import type { ManufacturingOverview, ReturnLine } from './api/externalManufacturingApi';
import type { ApiCategory } from './api/fabricCategoriesApi';
import { jobFlow, sentCategory, toGroupable } from './externalJobFlow';
import { sentFabrics } from './externalSentFabrics';
import { groupRolls, pickedState, rollTotals } from './inventory/rollGroups';

const roll = (id: string, over: Partial<ReturnLine> = {}) => ({ id, barcode: `B${id}`, length_m: 50, status: 'AVAILABLE', entry_basis: 'LENGTH', ...over }) as ReturnLine;
const job = (rolls: ReturnLine[], status = 'CONFIRMED') => ({ job: { document_status: status }, batches: rolls.length ? [{ lines: rolls }] : [] }) as unknown as ManufacturingOverview;

test('the step follows the received rolls and their sale invoices', () => {
  assert.equal(jobFlow(job([], 'DRAFT')).step, 'send');
  assert.equal(jobFlow(job([])).step, 'receive');
  assert.equal(jobFlow(job([roll('1')])).step, 'price');
  const draft = roll('2', { status: 'RESERVED', sale_id: 's1', sale_no: 'SI-1', sale_status: 'DRAFT' });
  assert.deepEqual(jobFlow(job([draft, { ...draft, id: '3' }])).drafts, [{ id: 's1', no: 'SI-1' }]);
  const sold = roll('4', { status: 'SOLD', sale_id: 's2', sale_no: 'SI-2', sale_status: 'CONFIRMED' });
  assert.equal(jobFlow(job([sold])).step, 'invoice');
  assert.equal(jobFlow(job([sold, roll('5')])).step, 'price', 'part of the goods is still unsold');
});

test('only available rolls can be sold, and a returned roll drops its old invoice', () => {
  const flow = jobFlow(job([roll('1'), roll('2', { status: 'RESERVED', defective: true }), roll('3', { sale_id: 's', sale_no: 'SI-9', sale_status: 'CONFIRMED' })]));
  assert.deepEqual(flow.sellable.map((r) => r.id), ['1', '3']);
  assert.deepEqual(flow.invoices, []);
});

test('rolls group by fabric with design, then colour; metres and kilos stay apart', () => {
  const rows = [
    toGroupable(roll('1', { item_name: 'بوبلين', supplier_code: 'P100', result_color_name: 'أسود', result_color_code: 'BK' })),
    toGroupable(roll('2', { item_name: 'بوبلين ', supplier_code: 'p100', result_color_name: 'أبيض', length_m: 30.5 })),
    toGroupable(roll('3', { item_name: 'بوبلين', internal_code: 'P200-FIN1', entry_basis: 'WEIGHT', current_length_m: 12 })),
  ];
  const groups = groupRolls(rows);
  assert.deepEqual(groups.map((g) => [g.design, g.count, g.meters, g.kg, g.colors.length]), [['P100', 2, 80.5, 0, 2], ['P200', 1, 0, 12, 1]]);
  assert.deepEqual(rollTotals(rows), { count: 3, meters: 80.5, kg: 12 });
  assert.equal(pickedState(groups[0].ids, new Set(['1'])), 'some');
  assert.equal(pickedState(groups[0].ids, new Set(['1', '2'])), 'all');
  assert.equal(pickedState(groups[0].ids, new Set()), 'none');
});

test('the output fabric defaults to the sent one, design only when one design was sent', () => {
  const node = (id: string, name: string, code: string, children: ApiCategory[] = []) => ({ id, name, code, children, is_active: true, parent_id: null }) as ApiCategory;
  const tree = [node('m1', 'بوبلين', 'POP', [node('d1', 'P100', 'P100'), node('d2', 'P200', 'P200')]), node('m2', 'كتان', 'LIN')];
  const line = (id: string, code: string, supplier: string | null = null) => ({ item_id: id, sent_item_id: id, item_name: 'بوبلين', internal_code: code, supplier_code: supplier });
  const pick = (lines: ReturnType<typeof line>[]) => sentCategory(tree, sentFabrics(lines)[0], lines);
  assert.deepEqual(pick([line('i1', 'P100-RAW')]), { l1: 'm1', l2: 'd1', name: 'بوبلين' });
  assert.deepEqual(pick([line('i1', 'X9', 'P200')]), { l1: 'm1', l2: 'd2', name: 'بوبلين' });
  assert.deepEqual(pick([line('i1', 'P100'), line('i2', 'P200')]), { l1: 'm1', l2: '', name: 'بوبلين' });
  assert.equal(pick([{ ...line('i1', 'P100'), item_name: 'حرير' }]), null);
});
