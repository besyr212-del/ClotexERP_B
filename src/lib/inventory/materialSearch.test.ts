import assert from 'node:assert/strict';
import test from 'node:test';
import type { ApiCategory } from '../api/fabricCategoriesApi';
import { searchMaterials } from './materialSearch';

const node = (name: string, children: ApiCategory[] = [], is_active = true): ApiCategory => ({ id: name, parent_id: null, code: name, name, is_active, children });
const tree = [
  node('TOKYO', [node('1651'), node('349')]),
  node('PAMUK20674', [node('349'), node('77', [], false)]),
  node('OLD', [node('349')], false),
];
const labels = (query: string, limit?: number) => searchMaterials(tree, query, limit).map((m) => (m.design ? `${m.root.name}/${m.design.code}` : m.root.name));

test('material search finds a material by its name or by one of its designs', () => {
  assert.deepEqual(labels('tok'), ['TOKYO', 'TOKYO/1651', 'TOKYO/349']);
  assert.deepEqual(labels('349'), ['TOKYO/349', 'PAMUK20674/349']);
  assert.deepEqual(labels('349 pamuk'), ['PAMUK20674/349']);
});

test('material search lists materials when empty, and skips disabled entries', () => {
  assert.deepEqual(labels(' '), ['TOKYO', 'PAMUK20674']);
  assert.deepEqual(labels('77'), []);
  assert.deepEqual(labels('old'), []);
  assert.equal(labels('tok', 2).length, 2);
});
