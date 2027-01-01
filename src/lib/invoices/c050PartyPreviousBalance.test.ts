import test from 'node:test';
import assert from 'node:assert/strict';
import i18n from '../../i18n/config.js';
import {
  buildPartyPreviousBalanceView,
  extractBalancesByCurrency,
} from './partyPreviousBalance.js';

test('C-050: previous party balance shows invoice currency code, separates other non-zero currencies without summing, respects customer vs supplier sign, and handles unavailable state in AR and TR', async () => {
  await i18n.changeLanguage('ar');
  const zeroAr = i18n.t('party.zeroBalance', { ns: 'invoices' });

  // 1) Egypt customer with EGP balance + separate USD balance: never summed
  const balances = extractBalancesByCurrency([
    { currency: 'egp', totals: { debit: 2000, credit: 500, closingBalance: 1500 } },
    { currency: 'USD', totals: { debit: 0, credit: 250, closingBalance: -250 } },
    { currency: 'TRY', totals: { debit: 100, credit: 100, closingBalance: 0 } },
  ]);

  const custEgp = buildPartyPreviousBalanceView({
    side: 'customer',
    invoiceCurrency: 'EGP',
    balancesByCurrency: balances,
    zeroBalanceLabel: zeroAr,
  });
  assert.ok(custEgp);
  assert.equal(custEgp.primary.formattedAmount, '1,500.00 EGP');
  assert.equal(custEgp.primary.statusText, 'مدين');
  assert.equal(custEgp.primary.tone, 'positive');
  assert.equal(custEgp.otherNonZero.length, 1, 'zero TRY must be omitted while non-zero USD is shown separately');
  assert.equal(custEgp.otherNonZero[0].formattedAmount, '250.00 USD');
  assert.equal(custEgp.otherNonZero[0].statusText, 'دائن');
  assert.equal(custEgp.otherNonZero[0].tone, 'negative');

  // Switching invoice currency to TRY shows 0.00 TRY primary and both EGP + USD separately
  const custTry = buildPartyPreviousBalanceView({
    side: 'customer',
    invoiceCurrency: 'TRY',
    balancesByCurrency: balances,
    zeroBalanceLabel: zeroAr,
  });
  assert.ok(custTry);
  assert.equal(custTry.primary.formattedAmount, '0.00 TRY');
  assert.equal(custTry.primary.statusText, 'رصيد صفري');
  assert.equal(custTry.otherNonZero.length, 2);
  assert.deepEqual(
    custTry.otherNonZero.map((o) => `${o.formattedAmount} (${o.statusText})`),
    ['1,500.00 EGP (مدين)', '250.00 USD (دائن)'],
  );

  // 2) Purchase invoice supplier sign convention (positive = credit to supplier, negative = debit to us)
  const suppBalances = extractBalancesByCurrency([
    { currency: 'EGP', totals: { debit: 0, credit: 4200, closingBalance: 4200 } },
    { currency: 'USD', totals: { debit: 300, credit: 0, closingBalance: -300 } },
  ]);
  const suppAr = buildPartyPreviousBalanceView({
    side: 'supplier',
    invoiceCurrency: 'EGP',
    balancesByCurrency: suppBalances,
    zeroBalanceLabel: zeroAr,
  });
  assert.ok(suppAr);
  assert.equal(suppAr.primary.formattedAmount, '4,200.00 EGP');
  assert.equal(suppAr.primary.statusText, 'دائن للمورد');
  assert.equal(suppAr.otherNonZero[0].formattedAmount, '300.00 USD');
  assert.equal(suppAr.otherNonZero[0].statusText, 'مدين لنا');

  // 3) Unavailable / failed fetch returns null view (caller renders party.balanceUnavailable, never 0)
  const failedView = buildPartyPreviousBalanceView({
    side: 'customer',
    invoiceCurrency: 'EGP',
    balancesByCurrency: null,
    zeroBalanceLabel: zeroAr,
  });
  assert.equal(failedView, null);
  assert.equal(i18n.t('party.balanceUnavailable', { ns: 'invoices' }), 'تعذّر عرض الرصيد');

  // 4) Turkish localization
  await i18n.changeLanguage('tr');
  const zeroTr = i18n.t('party.zeroBalance', { ns: 'invoices' });
  const suppTr = buildPartyPreviousBalanceView({
    side: 'supplier',
    invoiceCurrency: 'EGP',
    balancesByCurrency: suppBalances,
    zeroBalanceLabel: zeroTr,
  });
  assert.ok(suppTr);
  assert.equal(suppTr.primary.statusText, 'Tedarikçiye Alacak');
  assert.equal(suppTr.otherNonZero[0].statusText, 'Bize Borç');
  assert.equal(i18n.t('party.balanceUnavailable', { ns: 'invoices' }), 'Bakiye görüntülenemedi');

  await i18n.changeLanguage('ar');
});
