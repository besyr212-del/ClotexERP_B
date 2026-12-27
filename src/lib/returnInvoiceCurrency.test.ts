import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  resolveBranchDefaultReturnCurrency,
  resolveDraftReturnCurrency,
  resolveLinkedReturnCurrency,
} from './returnInvoiceCurrency';

const RATES = [
  { currency_code: 'EGP', exchange_rate_to_usd: 50.5 },
  { currency_code: 'TRY', exchange_rate_to_usd: 34.2 },
  { currency_code: 'SYP', exchange_rate_to_usd: 15000 },
];

test('standalone return defaults to branch currency with its exchange rate (Egypt=EGP, Turkey/Syria=USD)', () => {
  const eg = resolveBranchDefaultReturnCurrency(
    { companyCode: 'EG', companyName: 'فرع مصر', companyDefaultCurrency: 'EGP' },
    RATES,
  );
  assert.deepEqual(eg, { currencyCode: 'EGP', exchangeRateToUsd: '50.5' });

  const tr = resolveBranchDefaultReturnCurrency(
    { companyCode: 'TR', companyName: 'تركيا', companyDefaultCurrency: 'USD' },
    RATES,
  );
  assert.deepEqual(tr, { currencyCode: 'USD', exchangeRateToUsd: '1' });

  const sy = resolveBranchDefaultReturnCurrency(
    { companyCode: 'CLOTEX-MAIN', companyName: 'سوريا', companyDefaultCurrency: 'USD' },
    RATES,
  );
  assert.deepEqual(sy, { currencyCode: 'USD', exchangeRateToUsd: '1' });
});

test('linked return keeps its original invoice currency and exchange rate regardless of branch default', () => {
  const egLinkedUsd = resolveLinkedReturnCurrency(
    { currency_code: 'USD', exchange_rate_to_usd: 1 },
    'EGP',
    RATES,
  );
  assert.deepEqual(egLinkedUsd, { currencyCode: 'USD', exchangeRateToUsd: '1' });

  const trLinkedTry = resolveLinkedReturnCurrency(
    { currency_code: 'TRY', exchange_rate_to_usd: 35.75 },
    'USD',
    RATES,
  );
  assert.deepEqual(trLinkedTry, { currencyCode: 'TRY', exchangeRateToUsd: '35.75' });
});

test('editing a saved return draft keeps its saved currency and exchange rate', () => {
  const savedDraft = resolveDraftReturnCurrency(
    { currency_code: 'EGP', exchange_rate_to_usd: 49.25 },
    'USD',
    RATES,
  );
  assert.deepEqual(savedDraft, { currencyCode: 'EGP', exchangeRateToUsd: '49.25' });

  const savedUsdInEgypt = resolveDraftReturnCurrency(
    { currency_code: 'USD', exchange_rate_to_usd: 1 },
    'EGP',
    RATES,
  );
  assert.deepEqual(savedUsdInEgypt, { currencyCode: 'USD', exchangeRateToUsd: '1' });
});
