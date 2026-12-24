import test from 'node:test';
import assert from 'node:assert/strict';
import { compareSnapshots, normalizeTimestamp, normalizeTimestampMap } from './verify-prod-readonly.mjs';

test('normalizeTimestamp unifies Date objects and ISO strings without false diffs', () => {
  const iso = '2026-12-23T18:56:44.030Z';
  const d = new Date(iso);
  assert.equal(normalizeTimestamp(d), iso);
  assert.equal(normalizeTimestamp(iso), iso);
  assert.equal(normalizeTimestamp('2026-12-23T21:56:44.030+03:00'), iso);
  assert.equal(normalizeTimestamp(null), null);
  assert.equal(normalizeTimestamp(''), null);

  const map = normalizeTimestampMap({ a: d, b: null, c: '2026-12-23T12:00:00Z' });
  assert.deepEqual(map, { a: iso, b: null, c: '2026-12-23T12:00:00.000Z' });
});

test('compareSnapshots reports zero timestamp changes when Date equals ISO string and detects real advances', () => {
  const baseDb = {
    trialBalanceByCompanyCurrency: [
      { company_name: 'EG', currency_code: 'EGP', total_debit: '100.0000', total_credit: '100.0000', diff: '0.0000' },
    ],
    migrations: { appliedAll: ['305.sql'], draft306307Applied: [] },
    hashes: {
      rolls_barcodes_md5: 'aaa',
      cartela_barcodes_md5: 'bbb',
      cartela_color_barcodes_md5: 'ccc',
      item_codes_md5: 'ddd',
      colors_core_md5: 'eee',
      categories_core_md5: 'fff',
      rolls_core_md5: 'ggg',
    },
    counts: { rolls_total: 10 },
    journalEntriesByCompany: [],
    rollsByCompanyStatus: [],
    sharedColorsByCompany: [],
  };

  const before = {
    db: { ...baseDb, timestamps: { rolls_max_updated_at: '2026-12-23T18:56:44.030Z' } },
    release: { currentTarget: '/r/1', releasesCount: 10, latestBundle: 'index-1.js' },
    api: null,
  };
  const afterSameDate = {
    db: { ...baseDb, timestamps: { rolls_max_updated_at: new Date('2026-12-23T18:56:44.030Z') } },
    release: { currentTarget: '/r/2', releasesCount: 11, latestBundle: 'index-2.js' },
    api: null,
  };

  const cmpSame = compareSnapshots(before, afterSameDate);
  assert.equal(cmpSame.status, 'OK');
  assert.equal(cmpSame.timestampsChanged.length, 0);
  assert.equal(cmpSame.natural.length, 0);
  assert.equal(cmpSame.critical.length, 0);

  const afterRealAdvance = {
    db: { ...baseDb, timestamps: { rolls_max_updated_at: new Date('2026-12-23T19:00:00.000Z') } },
    release: { currentTarget: '/r/2', releasesCount: 11, latestBundle: 'index-2.js' },
    api: null,
  };
  const cmpAdv = compareSnapshots(before, afterRealAdvance);
  assert.equal(cmpAdv.status, 'OK');
  assert.equal(cmpAdv.timestampsChanged.length, 1);
  assert.equal(cmpAdv.timestampsChanged[0].before, '2026-12-23T18:56:44.030Z');
  assert.equal(cmpAdv.timestampsChanged[0].after, '2026-12-23T19:00:00.000Z');
  assert.equal(cmpAdv.natural.length, 1);
});
