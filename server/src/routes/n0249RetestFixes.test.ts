import assert from 'node:assert/strict';
import test from 'node:test';
import { pickStatementRowAmounts, roundMoney2 } from '../services/partyStatementService.js';
import { normalizePurchaseLineUnit } from '../services/purchaseInvoiceService.js';
import { roundMoney2 as feRoundMoney2, formatMoney2 } from '../../../src/lib/statements/moneyRound.js';
import { buildVoucherNarrativeParagraph } from '../../../src/lib/printing/voucherNarrative.js';
import i18n from '../../../src/i18n/config.js';

test('N-0249 (03): symmetric Half-Away-From-Zero rounding matches between BE and FE on 20,716,097.75 EGP / 50', () => {
  const raw = 20_716_097.75 / 50; // 414321.955
  assert.equal(raw, 414321.955);

  assert.equal(roundMoney2(raw), 414321.96);
  assert.equal(roundMoney2(-raw), -414321.96);
  assert.equal(feRoundMoney2(raw), 414321.96);
  assert.equal(feRoundMoney2(-raw), -414321.96);

  // Additional half-cent symmetry cases
  assert.equal(roundMoney2(0.005), 0.01);
  assert.equal(roundMoney2(-0.005), -0.01);
  assert.equal(roundMoney2(1.005), 1.01);
  assert.equal(roundMoney2(-1.005), -1.01);
  assert.equal(roundMoney2(0), 0);

  // Statement row picking + supplier running balance / totals reconciliation
  const picked = pickStatementRowAmounts(
    { debit: '0', credit: '20716097.75', debit_usd: '0', credit_usd: '414321.955' },
    false,
  );
  assert.deepEqual(picked, { debit: 0, credit: 414321.96 });

  const openingBalance = 0;
  const totalCredit = roundMoney2(picked.credit);
  const runningBalance = roundMoney2(openingBalance + picked.credit - picked.debit);
  assert.equal(totalCredit, 414321.96);
  assert.equal(runningBalance, 414321.96);

  // Display format always uses exactly 2 decimals
  assert.equal(formatMoney2(raw, 'en-US'), '414,321.96');
  assert.equal(formatMoney2(-raw, 'en-US'), '-414,321.96');
  assert.equal(formatMoney2(20_716_097.75, 'en-US'), '20,716,097.75');
});

test('N-0249 (08): cheque receipt & payment voucher narratives include check details and never say cash', async () => {
  const prevLang = i18n.language;
  try {
    await i18n.changeLanguage('ar');
    const printData = {
      voucherType: 'RECEIPT' as const,
      partyName: 'عميل تجريبي',
      amount: '3',
      currencyCode: 'USD',
      paymentMethod: 'CASH', // header fallback when DB constraint forbids CHECK
      checks: [
        {
          checkNo: 'DOT-QA-N244-RETEST-CHK1',
          bankName: 'Ziraat Bank',
          dueDate: '2026-12-30',
        },
      ],
      lineMethods: [{ paymentMethod: 'CHECK' }],
    };

    const arReceipt = buildVoucherNarrativeParagraph({
      voucherType: printData.voucherType,
      partyName: printData.partyName,
      amount: Number(printData.amount),
      currencyCode: printData.currencyCode,
      paymentMethod: printData.paymentMethod,
      checks: printData.checks,
      lineMethods: printData.lineMethods,
    });
    assert.match(arReceipt, /DOT-QA-N244-RETEST-CHK1/);
    assert.match(arReceipt, /Ziraat Bank/);
    assert.match(arReceipt, /بموجب شيك/);
    assert.doesNotMatch(arReceipt, /نقداً/);

    // Pure cash receipt keeps saying نقداً
    const arCash = buildVoucherNarrativeParagraph({
      voucherType: 'RECEIPT',
      partyName: 'عميل نقدي',
      amount: 50,
      currencyCode: 'USD',
      paymentMethod: 'CASH',
    });
    assert.match(arCash, /نقداً/);

    // Mixed split voucher (cash + check) mentions check details and doesn't hide check
    const arMixed = buildVoucherNarrativeParagraph({
      voucherType: 'RECEIPT',
      partyName: 'عميل مختلط',
      amount: 100,
      currencyCode: 'USD',
      paymentMethod: 'OTHER',
      checks: [{ checkNo: 'CHK-99', bankName: 'Isbank' }],
      lineMethods: [{ paymentMethod: 'CASH' }, { paymentMethod: 'CHECK' }],
    });
    assert.match(arMixed, /CHK-99/);
    assert.match(arMixed, /Isbank/);
    assert.match(arMixed, /نقداً/);

    // Turkish language cheque receipt
    await i18n.changeLanguage('tr');
    const trReceipt = buildVoucherNarrativeParagraph({
      voucherType: printData.voucherType,
      partyName: printData.partyName,
      amount: Number(printData.amount),
      currencyCode: printData.currencyCode,
      paymentMethod: printData.paymentMethod,
      checks: printData.checks,
      lineMethods: printData.lineMethods,
    });
    assert.match(trReceipt, /DOT-QA-N244-RETEST-CHK1/);
    assert.match(trReceipt, /Ziraat Bank/);
    assert.match(trReceipt, /çek ile/);
    assert.doesNotMatch(trReceipt, /nakit/i);
  } finally {
    await i18n.changeLanguage(prevLang);
  }
});

test('N-0249 (04): normalizePurchaseLineUnit normalizes empty/uppercase/missing units to meter while preserving unknown values for Zod rejection', () => {
  assert.equal(normalizePurchaseLineUnit(''), 'meter');
  assert.equal(normalizePurchaseLineUnit('   '), 'meter');
  assert.equal(normalizePurchaseLineUnit(null), 'meter');
  assert.equal(normalizePurchaseLineUnit(undefined), 'meter');
  assert.equal(normalizePurchaseLineUnit('METER'), 'meter');
  assert.equal(normalizePurchaseLineUnit('Yard'), 'yard');
  assert.equal(normalizePurchaseLineUnit('KG'), 'kg');
  assert.equal(normalizePurchaseLineUnit('PACKAGE'), 'package');
  assert.equal(normalizePurchaseLineUnit('PIECE'), 'piece');
  assert.equal(normalizePurchaseLineUnit('invalid_unit'), 'invalid_unit');
});
