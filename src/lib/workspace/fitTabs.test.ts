import assert from 'node:assert/strict';
import test from 'node:test';
import { fitTabs } from './fitTabs';

const shown = (...args: Parameters<typeof fitTabs>) => [...fitTabs(...args)].sort();

test('every tab shows when there is room, without reserving a place for «more»', () => {
  assert.deepEqual(shown([100, 100, 100], [2, 0, 1], 300, 90), [0, 1, 2]);
});

test('when they do not fit, the open tab and the most recent ones stay', () => {
  assert.deepEqual(shown([100, 100, 100, 100], [3, 0, 2, 1], 390, 90), [0, 2, 3]);
  assert.deepEqual(shown([500, 100], [0, 1], 200, 90), [0]);
});
