import assert from 'node:assert/strict';
import { test } from 'node:test';
import i18n from '../../i18n/config';
import type { VoucherLineRow, VoucherRow } from '../api/vouchersApi';
import {
  canVoucherAction,
  normalizeVoucherDisplayLines,
  voucherAccountsSummary,
  voucherPaymentMethodLabel,
} from './voucherMethodDisplay';

function makeLine(overrides: Partial<VoucherLineRow>): VoucherLineRow {
  return {
    id: 'l1',
    cashbox_id: 'cb-1',
    cashbox_name: 'الصندوق الرئيسي',
    account_kind: 'CASH',
    payment_method: 'CASH',
    amount: '100',
    currency_code: 'EGP',
    transaction_ref: null,
    transaction_date: null,
    attachment_image: null,
    sort_order: 1,
    ...overrides,
  };
}

function makeVoucher(overrides: Partial<VoucherRow> = {}): VoucherRow {
  return {
    id: 'v1',
    voucher_no: 'SQ000001',
    voucher_type: 'RECEIPT',
    voucher_date: '2027-01-02',
    cashbox_id: 'cb-1',
    cashbox_name: 'الصندوق الرئيسي',
    cashbox_kind: 'CASH',
    party_type: 'CUSTOMER',
    party_id: 'cust-1',
    party_name: 'عميل تجربة',
    amount: '100',
    currency_code: 'EGP',
    payment_method: 'CASH',
    status: 'CONFIRMED',
    description: null,
    confirmed_at: '2027-01-02T10:00:00Z',
    cancelled_at: null,
    created_at: '2027-01-02T10:00:00Z',
    ...overrides,
  };
}

test('C-077 (1): voucherPaymentMethodLabel derives label from header, single method, multiple checks, and mixed methods in AR & TR', () => {
  // 1. Header-only legacy vouchers (no lines)
  assert.equal(voucherPaymentMethodLabel(makeVoucher({ lines: [], payment_method: 'CASH', cashbox_kind: 'CASH' }), { lng: 'ar' }), 'نقدي');
  assert.equal(voucherPaymentMethodLabel(makeVoucher({ lines: [], payment_method: 'CASH', cashbox_kind: 'CASH' }), { lng: 'tr' }), 'Nakit');
  assert.equal(voucherPaymentMethodLabel(makeVoucher({ lines: [], payment_method: 'BANK', cashbox_kind: 'BANK' }), { lng: 'ar' }), 'حوالة بنكية');
  assert.equal(voucherPaymentMethodLabel(makeVoucher({ lines: [], payment_method: 'TRANSFER', cashbox_kind: 'BANK' }), { lng: 'tr' }), 'Banka havalesi');
  assert.equal(voucherPaymentMethodLabel(makeVoucher({ lines: [], payment_method: 'OTHER', cashbox_kind: 'WALLET' }), { lng: 'ar' }), 'محفظة');
  assert.equal(voucherPaymentMethodLabel(makeVoucher({ lines: [], payment_method: 'OTHER', cashbox_kind: 'CHECKS' }), { lng: 'ar' }), 'شيك');

  // 2. Single method across 1 or multiple lines (non-check)
  const twoCash = makeVoucher({
    cashbox_id: null,
    amount: '300',
    lines: [
      makeLine({ id: 'l1', cashbox_id: 'cb-1', cashbox_name: 'صندوق 1', amount: '100' }),
      makeLine({ id: 'l2', cashbox_id: 'cb-2', cashbox_name: 'صندوق 2', amount: '200' }),
    ],
  });
  assert.equal(voucherPaymentMethodLabel(twoCash, { lng: 'ar' }), 'نقدي');
  assert.equal(voucherPaymentMethodLabel(twoCash, { lng: 'tr' }), 'Nakit');
  assert.equal(voucherAccountsSummary(twoCash, { lng: 'ar' }), 'حسابان');
  assert.equal(voucherAccountsSummary(twoCash, { lng: 'tr' }), '2 hesap');

  // InstaPay single line
  const insta = makeVoucher({
    lines: [makeLine({ payment_method: 'BANK', account_kind: 'BANK', channel: 'INSTAPAY', amount: '250' })],
  });
  assert.equal(voucherPaymentMethodLabel(insta, { lng: 'ar' }), 'إنستا باي');
  assert.equal(voucherPaymentMethodLabel(insta, { lng: 'tr' }), 'InstaPay');

  // 3. Checks: 1 check vs multiple checks
  const oneCheck = makeVoucher({
    lines: [makeLine({ payment_method: 'CHECK', account_kind: 'CHECKS', check_no: '101', amount: '300' })],
  });
  assert.equal(voucherPaymentMethodLabel(oneCheck, { lng: 'ar' }), 'شيك');
  assert.equal(voucherPaymentMethodLabel(oneCheck, { lng: 'tr' }), 'Çek');

  const threeChecks = makeVoucher({
    amount: '900',
    lines: [
      makeLine({ id: 'c1', payment_method: 'CHECK', account_kind: 'CHECKS', check_no: '101', amount: '300' }),
      makeLine({ id: 'c2', payment_method: 'CHECK', account_kind: 'CHECKS', check_no: '102', amount: '300' }),
      makeLine({ id: 'c3', payment_method: 'CHECK', account_kind: 'CHECKS', check_no: '103', amount: '300' }),
    ],
  });
  assert.equal(voucherPaymentMethodLabel(threeChecks, { lng: 'ar' }), 'شيكات (3)');
  assert.equal(voucherPaymentMethodLabel(threeChecks, { lng: 'tr' }), 'Çekler (3)');

  // 4. Mixed methods (SQ000021: 100 cash + 200 bank + 300 check = 600; also Bank + InstaPay)
  const mixed = makeVoucher({
    cashbox_id: null,
    cashbox_name: null,
    payment_method: 'OTHER',
    amount: '600',
    lines: [
      makeLine({ id: 'm1', cashbox_id: 'cb-cash', cashbox_name: 'صندوق نقدي', payment_method: 'CASH', account_kind: 'CASH', amount: '100' }),
      makeLine({ id: 'm2', cashbox_id: 'cb-bank', cashbox_name: 'بنك مصر', payment_method: 'BANK', account_kind: 'BANK', amount: '200' }),
      makeLine({ id: 'm3', cashbox_id: 'cb-chk', cashbox_name: 'خزينة الشيكات', payment_method: 'CHECK', account_kind: 'CHECKS', check_no: '991', amount: '300' }),
    ],
  });
  assert.equal(voucherPaymentMethodLabel(mixed, { lng: 'ar' }), 'متعدد الوسائل');
  assert.equal(voucherPaymentMethodLabel(mixed, { lng: 'tr' }), 'Çoklu yöntem');
  assert.equal(voucherAccountsSummary(mixed, { lng: 'ar' }), '3 حسابات');
  assert.equal(voucherAccountsSummary(mixed, { lng: 'tr' }), '3 hesap');

  const bankPlusInsta = makeVoucher({
    lines: [
      makeLine({ id: 'b1', payment_method: 'BANK', account_kind: 'BANK', channel: null, amount: '100' }),
      makeLine({ id: 'b2', payment_method: 'BANK', account_kind: 'BANK', channel: 'INSTAPAY', amount: '100' }),
    ],
  });
  assert.equal(voucherPaymentMethodLabel(bankPlusInsta, { lng: 'ar' }), 'متعدد الوسائل');

  // 5. Legacy header-only normalization creates 1 display row
  const legacyRows = normalizeVoucherDisplayLines(makeVoucher({ lines: [], amount: '450', currency_code: 'USD' }), { lng: 'ar' });
  assert.equal(legacyRows.length, 1);
  assert.equal(legacyRows[0].amount, 450);
  assert.equal(legacyRows[0].currencyCode, 'USD');
  assert.equal(legacyRows[0].methodLabel, 'نقدي');

  void i18n.changeLanguage('ar');
});

test('C-077 (8): canVoucherAction enforces viewer read-only in ROLE mode and matrix codes in CUSTOM mode', () => {
  assert.equal(canVoucherAction(null, 'view'), false);
  assert.equal(canVoucherAction({ role: 'admin', permMode: 'CUSTOM', permMatrix: [] }, 'delete'), true);
  assert.equal(canVoucherAction({ role: 'accountant', permMode: 'ROLE', permMatrix: [] }, 'approve'), true);
  assert.equal(canVoucherAction({ role: 'viewer', permMode: 'ROLE', permMatrix: [] }, 'print'), true);
  assert.equal(canVoucherAction({ role: 'viewer', permMode: 'ROLE', permMatrix: [] }, 'approve'), false);
  assert.equal(canVoucherAction({ role: 'viewer', permMode: 'ROLE', permMatrix: [] }, 'delete'), false);
  assert.equal(canVoucherAction({ role: 'viewer', permMode: 'ROLE', permMatrix: [] }, 'edit'), false);
  assert.equal(
    canVoucherAction({ role: 'accountant', permMode: 'CUSTOM', permMatrix: ['p:treasury.vouchers.view', 'p:treasury.vouchers.print'] }, 'print'),
    true,
  );
  assert.equal(
    canVoucherAction({ role: 'accountant', permMode: 'CUSTOM', permMatrix: ['p:treasury.vouchers.view', 'p:treasury.vouchers.print'] }, 'delete'),
    false,
  );
});
