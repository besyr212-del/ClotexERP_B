import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DEFAULT_LEGACY_IDS, FILTER_PRESETS, LEGACY_DEFAULTS, SCREEN_CATALOG, defaultItems, itemsFromLegacyIds, pathOnly } from './quickAccessCatalog';

const app = readFileSync(new URL('../App.tsx', import.meta.url), 'utf8');
const routes = new Set([...app.matchAll(/<Route path="([^"]+)"/g)].map((m) => '/' + m[1].replace(/^\//, '')));

test('every catalog and preset path is a real app route', () => {
  const missing = [...SCREEN_CATALOG, ...FILTER_PRESETS].map((c) => pathOnly(c.path)).filter((p) => p !== '/' && !routes.has(p) && !routes.has(p.replace(/\/[^/]+$/, '/:ws')));
  assert.deepEqual(missing, []);
});
test('legacy ids migrate and unknown ids are dropped; defaults keep the old 9', () => {
  assert.deepEqual(itemsFromLegacyIds(['sales', 'zzz', 'orders']).map((i) => i.path), ['/invoices/sales', '/orders']);
  assert.deepEqual(itemsFromLegacyIds('bad'), []);
  assert.equal(defaultItems().length, DEFAULT_LEGACY_IDS.length);
  assert.ok(LEGACY_DEFAULTS.every((d) => routes.has(d.path)));
});
test('filter presets carry a query and a unique path', () => {
  assert.ok(FILTER_PRESETS.every((p) => p.path.includes('?')));
  assert.equal(new Set(SCREEN_CATALOG.map((c) => c.path)).size, SCREEN_CATALOG.length);
});
