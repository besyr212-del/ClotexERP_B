import assert from 'node:assert/strict';
import test from 'node:test';

test('a business day starts at local midnight, not at UTC midnight', async () => {
  process.env.BUSINESS_TIMEZONE = 'Europe/Berlin';                         // توقيت صيفي وشتوي
  const { businessDayStart, todayYmd } = await import('./businessDate.js');
  assert.equal(businessDayStart('2026-12-28').toISOString(), '2026-12-27T23:00:00.000Z');
  assert.equal(businessDayStart('2026-07-01').toISOString(), '2026-06-30T22:00:00.000Z');
  assert.equal(businessDayStart('2026-03-30').toISOString(), '2026-03-29T22:00:00.000Z');
  assert.equal(todayYmd(businessDayStart('2026-12-28')), '2026-12-28');
});
