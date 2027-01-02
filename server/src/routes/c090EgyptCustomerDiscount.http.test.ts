import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { LOCAL_TESTS_OFF, openHrBranches } from '../scripts/testkit/hrBranch.js';
import { inferFrontendBranchCurrency } from '../../../src/hooks/useDefaultCurrency.js';
import { isNativeEgpRateIgnored } from '../../../src/lib/nativeLedgerUi.js';

test('C-090: حسم عميل في فرع مصر بعملة EGP الافتراضية يُسجّل ويُرحّل بالجنيه بلا سعر صرف، وإلغاؤه يعيد الرصيد، وسوريا وتركيا USD', { skip: LOCAL_TESTS_OFF }, async () => {
  // تحقق منطق الواجهة لعملة الفرع الافتراضية وإخفاء سعر الصرف في مصر
  assert.equal(inferFrontendBranchCurrency({ companyCode: 'EG', companyName: 'مصر', companyDefaultCurrency: 'EGP' }), 'EGP');
  assert.equal(inferFrontendBranchCurrency({ companyCode: 'SY', companyName: 'سوريا', companyDefaultCurrency: 'USD' }), 'USD');
  assert.equal(inferFrontendBranchCurrency({ companyCode: 'TR', companyName: 'تركيا', companyDefaultCurrency: 'USD' }), 'USD');
  assert.equal(isNativeEgpRateIgnored('EGP', 'EGP'), true);
  assert.equal(isNativeEgpRateIgnored('EGP', 'USD'), false);
  assert.equal(isNativeEgpRateIgnored('USD', 'EGP'), false);

  const hr = await openHrBranches();
  try {
    const { q } = hr;
    const eg = await hr.branch('EG', 'مصر', 'EGP');
    const egpCash = await eg.box('EG-DISC-CASH', 'CASH', 'EGP');

    // إنشاء عميل وتسجيل ذمة مدينة 100 جنيه عليه في فرع مصر
    const cust = await eg.admin.call('POST', '/api/customers', {
      name: 'عميل مصر للحسم',
    });
    const debitVoucher = await eg.admin.call('POST', '/api/vouchers', {
      voucherType: 'PAYMENT',
      voucherDate: '2026-07-01',
      cashboxId: egpCash,
      partyType: 'CUSTOMER',
      partyId: cust.id,
      partyName: cust.name,
      amount: 100,
      currencyCode: 'EGP',
      convertToUsd: false,
      description: 'دفعة مدينة للعميل بالجنيه',
    });
    await eg.admin.call('PATCH', `/api/vouchers/${debitVoucher.id}/confirm`, {});

    const stBefore = await eg.admin.call('GET', `/api/customers/${cust.id}/statement?currency=EGP`);
    assert.equal(Number(stBefore.totals.closingBalance), 100);

    // تسجيل حسم 10 جنيه (مع تكرار الطلب بنفس clientRequestId للتحقق من عدم التكرار)
    const clientRequestId = randomUUID();
    const payload = {
      clientRequestId,
      customerId: cust.id,
      discountDate: '2026-07-10',
      amount: 10,
      currencyCode: 'EGP',
      exchangeRateToUsd: 1,
      convertToUsd: false,
      description: 'حسم تسوية بالجنيه',
    };
    const disc1 = await eg.admin.call('POST', '/api/customer-discounts', payload);
    const disc2 = await eg.admin.call('POST', '/api/customer-discounts', payload);
    assert.equal(disc2.id, disc1.id, 'إعادة الإرسال بنفس clientRequestId تعيد نفس الحسم');
    assert.equal(disc1.currency_code, 'EGP');
    assert.equal(Number(disc1.amount), 10);
    assert.equal(Number(disc1.amount_usd), 0);

    const stAfter = await eg.admin.call('GET', `/api/customers/${cust.id}/statement?currency=EGP`);
    assert.equal(Number(stAfter.totals.closingBalance), 90);

    const glLines = await q(
      `SELECT ga.code, jl.debit::float AS dr, jl.credit::float AS cr, jl.currency_code AS ccy
         FROM journal_entries je
         JOIN journal_lines jl ON jl.entry_id = je.id AND jl.company_id = je.company_id
         JOIN gl_accounts ga ON ga.id = jl.gl_account_id
        WHERE je.company_id=$1 AND je.source_type='CUSTOMER_DISCOUNT' AND je.source_id=$2
        ORDER BY jl.line_no`,
      [eg.co, disc1.id],
    );
    assert.equal(glLines.length, 2);
    assert.ok(glLines.every((l) => l.ccy === 'EGP'));
    assert.equal(glLines.find((l) => l.code === '1120')?.cr, 10);
    await hr.assertBalanced(eg.co);

    // إلغاء الحسم يعيد رصيد العميل في الكشف وفي الأستاذ العام إلى 100 جنيه
    await eg.admin.call('POST', `/api/customer-discounts/${disc1.id}/cancel`, {
      reason: 'اختبار إلغاء حسم العميل بالجنيه',
    });
    const stAfterCancel = await eg.admin.call('GET', `/api/customers/${cust.id}/statement?currency=EGP`);
    assert.equal(Number(stAfterCancel.totals.closingBalance), 100);
    await hr.assertBalanced(eg.co);
  } finally {
    await hr.close();
  }
});
