import assert from 'node:assert/strict';
import { test } from 'node:test';
import { splitPairs } from './splitPairs';

const all = () => true;
test('السند يُفتح على عميل الكشف الظاهر', () => {
  const side = (pathname: string, search: string) => splitPairs({ pathname, search }, all).find((p) => p.key === 'customer')?.side;
  assert.equal(side('/customers/statement', '?customerId=abc'), '/bonds/collection?customerId=abc');
  assert.equal(side('/suppliers/statement', '?supplierId=abc'), '/bonds/collection');
});
test('اختصار فيه شاشة بلا صلاحية لا يظهر', () => {
  const keys = splitPairs({ pathname: '/', search: '' }, (path) => path !== '/journal').map((p) => p.key);
  assert.deepEqual(keys, ['supplier', 'customer', 'checks', 'mill']);
});
