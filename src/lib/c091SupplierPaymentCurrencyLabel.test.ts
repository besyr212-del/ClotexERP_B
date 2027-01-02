import assert from 'node:assert/strict';
import { test } from 'node:test';
import i18n from '../i18n/config.js';

test('C-091: supplier payment modal amountPaidLabel displays dynamic cashbox currency in Arabic and Turkish', async () => {
  await i18n.changeLanguage('ar');
  assert.equal(
    i18n.t('paymentModal.amountPaidLabel', { ns: 'supplierStatement', currency: 'EGP' }),
    'المبلغ المدفوع (EGP)',
  );
  assert.equal(
    i18n.t('paymentModal.amountPaidLabel', { ns: 'supplierStatement', currency: 'USD' }),
    'المبلغ المدفوع (USD)',
  );

  await i18n.changeLanguage('tr');
  assert.equal(
    i18n.t('paymentModal.amountPaidLabel', { ns: 'supplierStatement', currency: 'EGP' }),
    'Ödenen Tutar (EGP)',
  );
  assert.equal(
    i18n.t('paymentModal.amountPaidLabel', { ns: 'supplierStatement', currency: 'TRY' }),
    'Ödenen Tutar (TRY)',
  );
  await i18n.changeLanguage('ar');
});
