import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clearDefaultCurrencyCache,
  ensureBranchCurrencyLoaded,
  getBranchCurrencySnapshot,
  inferFrontendBranchCurrency,
  retryBranchCurrency,
  setBranchCurrencyFetcherForTests,
} from './useDefaultCurrency';
import { invalidateBranchCurrencySession } from '../lib/branchCurrencySession';

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('C-061 store: transient failure keeps loaded=false (never confirms USD), bounded auto-retry succeeds and locks Egypt to EGP', async () => {
  let calls = 0;
  setBranchCurrencyFetcherForTests(
    async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error('temporary network error');
      }
      return {
        companyCode: 'EG',
        companyName: 'فرع مصر',
        companyDefaultCurrency: 'EGP',
      };
    },
    [30, 60],
  );
  clearDefaultCurrencyCache();

  await ensureBranchCurrencyLoaded();
  const afterFirstFail = getBranchCurrencySnapshot();
  assert.equal(afterFirstFail.loaded, false, 'failure must NOT mark USD as confirmed');
  assert.equal(afterFirstFail.failed, true);

  await sleep(75);
  const afterRetry = getBranchCurrencySnapshot();
  assert.equal(calls, 2);
  assert.equal(afterRetry.loaded, true);
  assert.equal(afterRetry.failed, false);
  assert.equal(afterRetry.currency, 'EGP');

  setBranchCurrencyFetcherForTests(null, null);
});

test('C-061 store: permanent failure stops after bounded retries, keeps loaded=false, and manual retry recovers when endpoint returns', async () => {
  let calls = 0;
  let shouldSucceed = false;
  setBranchCurrencyFetcherForTests(
    async () => {
      calls += 1;
      if (!shouldSucceed) {
        throw new Error('service unavailable');
      }
      return {
        companyCode: 'EG',
        companyName: 'فرع مصر',
        companyDefaultCurrency: 'EGP',
      };
    },
    [20, 30],
  );
  clearDefaultCurrencyCache();

  await ensureBranchCurrencyLoaded();
  await sleep(120);

  // Initial + 2 bounded retries = 3 calls total, then stops
  assert.equal(calls, 3);
  const stuck = getBranchCurrencySnapshot();
  assert.equal(stuck.loaded, false);
  assert.equal(stuck.failed, true);

  // Manual retry after endpoint recovers
  shouldSucceed = true;
  await retryBranchCurrency();
  const recovered = getBranchCurrencySnapshot();
  assert.equal(calls, 4);
  assert.equal(recovered.loaded, true);
  assert.equal(recovered.currency, 'EGP');

  setBranchCurrencyFetcherForTests(null, null);
});

test('C-061 store: session switch TR -> EG -> SY invalidates cache and ignores late pre-switch responses', async () => {
  let pendingTrResolve: ((u: any) => void) | null = null;
  let activeBranch: 'TR_SLOW' | 'TR' | 'EG' | 'SY' = 'TR';

  setBranchCurrencyFetcherForTests(async () => {
    if (activeBranch === 'TR_SLOW') {
      return new Promise((resolve) => {
        pendingTrResolve = resolve;
      });
    }
    if (activeBranch === 'TR') {
      return { companyCode: 'TR', companyName: 'فرع تركيا', companyDefaultCurrency: 'USD' };
    }
    if (activeBranch === 'EG') {
      return { companyCode: 'EG', companyName: 'فرع مصر', companyDefaultCurrency: 'EGP' };
    }
    return { companyCode: 'SY', companyName: 'فرع سوريا', companyDefaultCurrency: 'USD' };
  }, [20]);
  clearDefaultCurrencyCache();

  // 1) Login Turkey -> USD
  await ensureBranchCurrencyLoaded();
  assert.equal(getBranchCurrencySnapshot().loaded, true);
  assert.equal(getBranchCurrencySnapshot().currency, 'USD');

  // 2) Start an in-flight slow Turkey request, then switch session to Egypt before it resolves
  invalidateBranchCurrencySession();
  activeBranch = 'TR_SLOW';
  const stalePromise = ensureBranchCurrencyLoaded();
  assert.equal(getBranchCurrencySnapshot().loading, true);

  activeBranch = 'EG';
  invalidateBranchCurrencySession();
  const egPromise = ensureBranchCurrencyLoaded();

  // Resolve the stale Turkey request AFTER switching to Egypt
  assert.ok(pendingTrResolve);
  (pendingTrResolve as (u: any) => void)({
    companyCode: 'TR',
    companyName: 'فرع تركيا',
    companyDefaultCurrency: 'USD',
  });
  await stalePromise;
  await egPromise;

  const egSnap = getBranchCurrencySnapshot();
  assert.equal(egSnap.loaded, true);
  assert.equal(egSnap.currency, 'EGP', 'stale TR response must be ignored after switch to EG');

  // 3) Switch from Egypt -> Syria in same session -> USD
  activeBranch = 'SY';
  invalidateBranchCurrencySession();
  await ensureBranchCurrencyLoaded();
  const sySnap = getBranchCurrencySnapshot();
  assert.equal(sySnap.loaded, true);
  assert.equal(sySnap.currency, 'USD');

  // Verify inferFrontendBranchCurrency remained unchanged
  assert.equal(inferFrontendBranchCurrency({ companyCode: 'EG', companyDefaultCurrency: 'USD' }), 'EGP');
  assert.equal(inferFrontendBranchCurrency({ companyCode: 'SY', companyDefaultCurrency: 'USD' }), 'USD');
  assert.equal(inferFrontendBranchCurrency({ companyCode: 'TR', companyDefaultCurrency: 'USD' }), 'USD');

  setBranchCurrencyFetcherForTests(null, null);
});
