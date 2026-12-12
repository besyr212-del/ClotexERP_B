import assert from 'node:assert/strict';
import { test } from 'node:test';
import { matchRank, normalizeSearch } from './searchNormalize.js';

test('arabic spelling variants match', () => {
  assert.equal(normalizeSearch('أحمد'), normalizeSearch('احمد'));
  assert.equal(normalizeSearch('أسود'), normalizeSearch('اسود'));
  assert.equal(normalizeSearch('مؤسسة'), normalizeSearch('موسسه'));
  assert.equal(normalizeSearch('على'), normalizeSearch('علي'));
  assert.equal(normalizeSearch('مُحَمَّد'), 'محمد');
});
test('turkish and latin fold', () => {
  assert.equal(normalizeSearch('İstanbul Tekstil'), normalizeSearch('istanbul tekstil'));
  assert.equal(normalizeSearch('ŞİRKET'), 'sirket');
});
test('partial, multiword, code and phone', () => {
  const f = ['شركة النور للأقمشة', 'C-1042', '0933 123 456'];
  assert.equal(matchRank('نور', f), 1);
  assert.equal(matchRank('اقمشه نور', f), 1);
  assert.equal(matchRank('c-10', f), 0);
  assert.equal(matchRank('شركه', f), 0);
  assert.equal(matchRank('0933', f), 0);
  assert.equal(matchRank('غير موجود', f), null);
});
