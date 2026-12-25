/** اختبارات العملة الافتراضية لكل فرع (ملاحظة مدير بشير: الجنيه لفرع مصر). */
import assert from 'node:assert/strict';
import {
  effectiveDefaultCurrency,
  enforcedBranchPricingCurrency,
  inferBranchPolicyCurrency,
  normalizeTransactionCurrency,
} from './defaultCurrency.js';

function testNormalizeAcceptsSupportedCaseInsensitive() {
  assert.equal(normalizeTransactionCurrency('egp'), 'EGP');
  assert.equal(normalizeTransactionCurrency(' EGP '), 'EGP');
  assert.equal(normalizeTransactionCurrency('usd'), 'USD');
  assert.equal(normalizeTransactionCurrency('TRY'), 'TRY');
  assert.equal(normalizeTransactionCurrency('syp'), 'SYP');
}

function testNormalizeRejectsUnknownAndEmpty() {
  for (const bad of ['EUR', 'GBP', '', '   ', null, undefined, 'جنيه', 'EG', 123]) {
    assert.equal(normalizeTransactionCurrency(bad), null, String(bad));
  }
}

function testEffectiveFallsBackToUsdForUnsetBranches() {
  // الفروع القديمة (سوريا/تركيا) بلا قيمة ⇒ USD كما كانت تماماً، فلا يتغير سلوكها بالنشر.
  assert.equal(effectiveDefaultCurrency(null), 'USD');
  assert.equal(effectiveDefaultCurrency(undefined), 'USD');
  assert.equal(effectiveDefaultCurrency('garbage'), 'USD');
  assert.equal(effectiveDefaultCurrency('EGP'), 'EGP');
}

function testBranchPolicyCurrency() {
  // مصر (كود عربي أو EG أو عملة EGP) ⇒ EGP ومُلزَمة
  assert.equal(inferBranchPolicyCurrency({ code: 'مصر', name: 'فرع مصر', default_currency_code: null }), 'EGP');
  assert.equal(inferBranchPolicyCurrency({ code: 'EG', name: 'Egypt Branch', default_currency_code: null }), 'EGP');
  assert.equal(inferBranchPolicyCurrency({ code: 'X', name: 'فرع مصر الجديد', default_currency_code: 'USD' }), 'EGP');
  assert.equal(inferBranchPolicyCurrency({ code: 'A', name: 'فرع', default_currency_code: 'EGP' }), 'EGP');
  assert.equal(enforcedBranchPricingCurrency({ code: 'مصر', name: 'فرع مصر', default_currency_code: null }), 'EGP');

  // سوريا وتركيا ⇒ USD حتى لو كانت القيمة المخزنة TRY أو SYP أو NULL، وغير مقيدة للتجاوز اليدوي
  assert.equal(inferBranchPolicyCurrency({ code: 'CLOTEX-MAIN', name: 'سوريا', default_currency_code: null }), 'USD');
  assert.equal(inferBranchPolicyCurrency({ code: 'SY', name: 'CLOTEX SY', default_currency_code: 'SYP' }), 'USD');
  assert.equal(inferBranchPolicyCurrency({ code: 'تركيا', name: 'فرع تركيا', default_currency_code: 'TRY' }), 'USD');
  assert.equal(inferBranchPolicyCurrency({ code: 'TR', name: 'CLOTEX TR', default_currency_code: null }), 'USD');
  assert.equal(enforcedBranchPricingCurrency({ code: 'تركيا', name: 'فرع تركيا', default_currency_code: 'TRY' }), null);
  assert.equal(enforcedBranchPricingCurrency({ code: 'CLOTEX-MAIN', name: 'سوريا', default_currency_code: 'SYP' }), null);
}

testNormalizeAcceptsSupportedCaseInsensitive();
testNormalizeRejectsUnknownAndEmpty();
testEffectiveFallsBackToUsdForUnsetBranches();
testBranchPolicyCurrency();
console.log('defaultCurrency tests passed');

