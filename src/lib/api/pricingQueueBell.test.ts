import assert from 'node:assert/strict';
import test from 'node:test';
import { bellPricingItems, type PricingQueueItem } from './pricingQueueApi';

const many = (kind: PricingQueueItem['kind'], n: number) => Array.from({ length: n }, (_, i) => ({ kind, id: `${kind}${i}` }));

test('الجرس يعرض أحدث عنصر من كل نوع ولو سبقته مرتجعات كثيرة', () => {
  const shown = bellPricingItems([...many('RETURN', 12), ...many('CUT', 3), ...many('EXTERNAL', 20), ...many('SALES', 1)]).map((x) => x.id);
  assert.deepEqual(shown, ['RETURN0', 'RETURN1', 'RETURN2', 'CUT0', 'CUT1', 'EXTERNAL0', 'EXTERNAL1', 'SALES0']);
  assert.equal(bellPricingItems(many('RETURN', 12)).length, 8);
  assert.deepEqual(bellPricingItems(many('CUT', 2)).map((x) => x.id), ['CUT0', 'CUT1']);
});
