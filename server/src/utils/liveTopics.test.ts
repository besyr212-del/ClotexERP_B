import assert from 'node:assert/strict';
import test from 'node:test';
import { topicsForWrite } from './liveTopics.js';

test('POST requests that only read are not announced as changes', () => {
  for (const path of ['/api/inventory/rolls/bulk-lookup', '/api/inventory/rolls/bulk-status/preview?x=1', '/api/fabric/items/season-lookup',
    '/api/fabric/taxonomy/preview-merge', '/api/cartela/1/stock-reconcile/bulk-preview']) assert.deepEqual(topicsForWrite('POST', path), [], path);
});

test('real writes are still announced', () => {
  for (const path of ['/api/inventory/rolls/bulk-status', '/api/inventory/rolls/batch', '/api/fabric/categories', '/api/cartela/1/color-suggestions',
    '/api/cartela/1/stock-reconcile/resolve']) assert.ok(topicsForWrite('POST', path).includes('inventory'), path);
  assert.ok(topicsForWrite('PUT', '/api/purchase-invoices/1').includes('purchases'));
});

test('C-014: a cut or its pricing refreshes the pricing queue', () => {
  for (const path of ['/api/inventory/rolls/cut', '/api/inventory/rolls/cut-batch', '/api/inventory/rolls/cut/1/price', '/api/inventory/rolls/cut-dispatches/1/price']) {
    for (const topic of ['inventory', 'sales', 'pricing']) assert.ok(topicsForWrite('POST', path).includes(topic), path);
  }
});
