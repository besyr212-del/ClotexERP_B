import assert from 'node:assert/strict';
import { test } from 'node:test';
import { computeWageStructure } from '../../../server/src/services/hr/wageStructure';
import { previewWageStructure } from './wageSplitPreview';

test('C-066: حساب الشاشة يطابق حساب الخادم', () => {
  for (const [comprehensive, transport, other, pct] of [[6000, 300, 200, 80], [10000, 0, 0, 75], [5333.33, 111.11, 0, 80], [7000, 300, 0, 0]]) {
    const { mode: _m, incentives: _i, ...server } = computeWageStructure({ mode: 'COMPREHENSIVE', comprehensive, transport, other, baseSharePercent: pct || null });
    assert.deepEqual(previewWageStructure({ mode: 'COMPREHENSIVE', comprehensive, transport, other, baseSharePercent: pct, basic: 0, regularity: 0, quality: 0 }), server);
  }
  assert.equal(previewWageStructure({ mode: 'COMPREHENSIVE', comprehensive: 6000, transport: 300, other: 200, baseSharePercent: 80, basic: 0, regularity: 0, quality: 0 }).basic, 4400);
});
