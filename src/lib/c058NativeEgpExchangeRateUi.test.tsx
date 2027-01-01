import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import i18n from '../i18n/config.js';
import { ExchangeRateField } from '../components/ExchangeRateField.js';
import { ConvertCurrencyField } from '../components/ConvertCurrencyField.js';
import { isNativeEgpRateIgnored } from './nativeLedgerUi.js';

const EXPECTED_AR = 'فواتير هذا الفرع تُسجَّل بالجنيه. المعادل بالدولار يظهر في التقارير فقط';
const EXPECTED_TR = 'Bu şubenin faturaları Mısır Lirası olarak kaydedilir. Dolar karşılığı yalnızca raporlarda görünür.';

test('C-058: isNativeEgpRateIgnored applies only to EGP documents in an EGP-default branch and leaves USD/Syria/Turkey untouched', () => {
  assert.equal(isNativeEgpRateIgnored('EGP', 'EGP'), true);
  assert.equal(isNativeEgpRateIgnored('egp', 'egp'), true);

  // USD document in Egypt branch -> untouched
  assert.equal(isNativeEgpRateIgnored('EGP', 'USD'), false);
  assert.equal(isNativeEgpRateIgnored('EGP', 'TRY'), false);

  // Syria and Turkey branches (default USD) -> untouched even for EGP/TRY/SYP documents
  assert.equal(isNativeEgpRateIgnored('USD', 'USD'), false);
  assert.equal(isNativeEgpRateIgnored('USD', 'EGP'), false);
  assert.equal(isNativeEgpRateIgnored('USD', 'TRY'), false);
  assert.equal(isNativeEgpRateIgnored('USD', 'SYP'), false);
  assert.equal(isNativeEgpRateIgnored(null, 'EGP'), false);
});

test('C-058: ExchangeRateField hides toggle and input for Egypt EGP, shows exact AR/TR notice, and keeps cross-currency ConvertCurrencyField and other branches intact', async () => {
  const prevLang = i18n.language;
  try {
    await i18n.changeLanguage('ar');
    assert.equal(i18n.t('meta.nativeEgpNotice', { ns: 'invoices' }), EXPECTED_AR);
    assert.equal(i18n.t('rate.nativeEgpNotice', { ns: 'common' }), EXPECTED_AR);

    const egpArHtml = renderToStaticMarkup(
      React.createElement(ExchangeRateField, {
        currencyCode: 'EGP',
        branchDefaultCurrency: 'EGP',
        storedRate: 50,
        manual: true,
        noConversionWhenOff: true,
        onManualChange: () => undefined,
        value: '50',
        onValueChange: () => undefined,
      }),
    );
    assert.ok(egpArHtml.includes(EXPECTED_AR), 'Egypt EGP must render the exact Arabic policy notice');
    assert.ok(!egpArHtml.includes('type="checkbox"'), 'Egypt EGP must hide the manual rate checkbox');
    assert.ok(!egpArHtml.includes('type="number"'), 'Egypt EGP must hide the manual rate input');

    // USD document in Egypt -> nothing rendered
    const usdInEgyptHtml = renderToStaticMarkup(
      React.createElement(ExchangeRateField, {
        currencyCode: 'USD',
        branchDefaultCurrency: 'EGP',
        storedRate: 1,
        manual: false,
        onManualChange: () => undefined,
        value: '1',
        onValueChange: () => undefined,
      }),
    );
    assert.equal(usdInEgyptHtml, '');

    // Turkey / Syria branch -> manual rate checkbox and input still work as before
    const turkeyTryHtml = renderToStaticMarkup(
      React.createElement(ExchangeRateField, {
        currencyCode: 'TRY',
        branchDefaultCurrency: 'USD',
        storedRate: 35,
        manual: true,
        noConversionWhenOff: true,
        onManualChange: () => undefined,
        value: '35',
        onValueChange: () => undefined,
      }),
    );
    assert.ok(turkeyTryHtml.includes('type="checkbox"'), 'Turkey TRY must still render the manual rate checkbox');
    assert.ok(turkeyTryHtml.includes('type="number"'), 'Turkey TRY with manual=true must still render the rate input');

    // Real cross-currency execution field (ConvertCurrencyField) in Egypt stays visible
    const crossCcyHtml = renderToStaticMarkup(
      React.createElement(ConvertCurrencyField, {
        amount: 5000,
        currencyCode: 'EGP',
        rates: [{ currency_code: 'EGP', exchange_rate_to_usd: 50 }],
        value: { enabled: true, code: 'USD', rate: '0.02' },
        onChange: () => undefined,
      }),
    );
    assert.ok(crossCcyHtml.includes('type="checkbox"'), 'Cross-currency ConvertCurrencyField toggle must remain visible');
    assert.ok(crossCcyHtml.includes('type="number"'), 'Cross-currency ConvertCurrencyField rate input must remain visible');

    // Turkish localization check
    await i18n.changeLanguage('tr');
    assert.equal(i18n.t('meta.nativeEgpNotice', { ns: 'invoices' }), EXPECTED_TR);
    assert.equal(i18n.t('rate.nativeEgpNotice', { ns: 'common' }), EXPECTED_TR);

    const egpTrHtml = renderToStaticMarkup(
      React.createElement(ExchangeRateField, {
        currencyCode: 'EGP',
        branchDefaultCurrency: 'EGP',
        storedRate: 50,
        manual: false,
        noConversionWhenOff: true,
        onManualChange: () => undefined,
        value: '50',
        onValueChange: () => undefined,
      }),
    );
    assert.ok(egpTrHtml.includes(EXPECTED_TR), 'Egypt EGP in Turkish must render the Turkish policy notice');
    assert.ok(!/[\u0600-\u06FF]/.test(egpTrHtml), 'Turkish notice must not contain Arabic characters');
    assert.ok(!egpTrHtml.includes('type="checkbox"'), 'Egypt EGP in Turkish must hide the manual rate checkbox');
  } finally {
    await i18n.changeLanguage(prevLang || 'ar');
  }
});
