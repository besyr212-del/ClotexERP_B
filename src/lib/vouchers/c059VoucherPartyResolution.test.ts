import assert from 'node:assert/strict';
import test from 'node:test';
import i18n from '../../i18n/config.js';
import { findMatchingRegisteredParty, resolveVoucherParty } from './resolveVoucherParty.js';

const CUSTOMERS = [
  { id: 'cust-1', name: 'شركة الأمل للأقمشة' },
  { id: 'cust-2', name: 'İSTANBUL TEKSTİL' },
];

const SUPPLIERS = [
  { id: 'sup-1', name: 'مصنع النور للصباغة' },
];

const PARTNERS = [
  { id: 'part-1', name: 'حساب الشريك الأول' },
];

const tv = (key: string, options?: Record<string, unknown>) =>
  String(i18n.t(key, { ns: 'voucherForm', ...options }));

test('C-059: unselected CUSTOMER / SUPPLIER / PARTNER with empty manual name blocks save in AR & TR and requests search focus', async () => {
  const prevLang = i18n.language;
  try {
    await i18n.changeLanguage('ar');

    const custRes = resolveVoucherParty({
      voucherKind: 'RECEIPT',
      partyKind: 'CUSTOMER',
      partyId: '',
      partyName: '   ',
      glName: '',
      customers: CUSTOMERS,
      suppliers: SUPPLIERS,
      partnerAccounts: PARTNERS,
      tv,
    });
    assert.equal(custRes.ok, false);
    if (!custRes.ok) {
      assert.equal(custRes.reason, 'SELECT_FROM_LIST');
      assert.equal(custRes.focusTarget, 'PARTY_SEARCH');
      assert.equal(
        custRes.message,
        'اختر العميل من القائمة. إذا كان غير مسجل فاختر النوع «أخرى» واكتب اسمه',
      );
    }

    const supRes = resolveVoucherParty({
      voucherKind: 'PAYMENT',
      partyKind: 'SUPPLIER',
      partyId: '',
      partyName: '',
      glName: '',
      customers: CUSTOMERS,
      suppliers: SUPPLIERS,
      partnerAccounts: PARTNERS,
      tv,
    });
    assert.equal(supRes.ok, false);
    if (!supRes.ok) {
      assert.equal(supRes.focusTarget, 'PARTY_SEARCH');
      assert.equal(
        supRes.message,
        'اختر المورد من القائمة. إذا كان غير مسجل فاختر النوع «أخرى» واكتب اسمه',
      );
    }

    const partRes = resolveVoucherParty({
      voucherKind: 'RECEIPT',
      partyKind: 'PARTNER',
      partyId: '',
      partyName: '',
      glName: '',
      customers: CUSTOMERS,
      suppliers: SUPPLIERS,
      partnerAccounts: PARTNERS,
      tv,
    });
    assert.equal(partRes.ok, false);
    if (!partRes.ok) {
      assert.equal(partRes.focusTarget, 'PARTY_SEARCH');
      assert.equal(
        partRes.message,
        'اختر الشريك من القائمة. إذا كان غير مسجل فاختر النوع «أخرى» واكتب اسمه',
      );
    }

    await i18n.changeLanguage('tr');
    const trCustRes = resolveVoucherParty({
      voucherKind: 'RECEIPT',
      partyKind: 'CUSTOMER',
      partyId: '',
      partyName: '',
      glName: '',
      customers: CUSTOMERS,
      suppliers: SUPPLIERS,
      partnerAccounts: PARTNERS,
      tv,
    });
    assert.equal(trCustRes.ok, false);
    if (!trCustRes.ok) {
      assert.ok(!/[\u0600-\u06FF]/.test(trCustRes.message), 'Turkish message must contain no Arabic characters');
      assert.ok(trCustRes.message.includes('Diğer'));
    }
  } finally {
    await i18n.changeLanguage(prevLang);
  }
});

test('C-059: selected CUSTOMER / SUPPLIER / PARTNER resolves exact partyType and partyId, and draft clear blocks instead of falling back to OTHER', async () => {
  const prevLang = i18n.language;
  try {
    await i18n.changeLanguage('ar');

    const selectedCust = resolveVoucherParty({
      voucherKind: 'RECEIPT',
      partyKind: 'CUSTOMER',
      partyId: 'cust-1',
      partyName: '',
      glName: '',
      customers: CUSTOMERS,
      suppliers: SUPPLIERS,
      partnerAccounts: PARTNERS,
      tv,
    });
    assert.deepEqual(selectedCust, {
      ok: true,
      party: {
        partyType: 'CUSTOMER',
        partyId: 'cust-1',
        partyName: 'شركة الأمل للأقمشة',
      },
    });

    // Draft whose party was cleared must block, never silently save as دافع / مستفيد
    const clearedDraft = resolveVoucherParty({
      voucherKind: 'PAYMENT',
      partyKind: 'SUPPLIER',
      partyId: '',
      partyName: '',
      glName: '',
      customers: CUSTOMERS,
      suppliers: SUPPLIERS,
      partnerAccounts: PARTNERS,
      editingSavedPartyName: null,
      tv,
    });
    assert.equal(clearedDraft.ok, false);
  } finally {
    await i18n.changeLanguage(prevLang);
  }
});

test('C-059: OTHER empty is blocked (never دافع or مستفيد), OTHER non-matching saves as OTHER, and manual name matching registered customer/supplier via normalizeSearch is blocked', async () => {
  const prevLang = i18n.language;
  try {
    await i18n.changeLanguage('ar');

    const emptyReceiptOther = resolveVoucherParty({
      voucherKind: 'RECEIPT',
      partyKind: 'OTHER',
      partyId: '',
      partyName: '  ',
      glName: '',
      customers: CUSTOMERS,
      suppliers: SUPPLIERS,
      partnerAccounts: PARTNERS,
      tv,
    });
    assert.equal(emptyReceiptOther.ok, false);
    if (!emptyReceiptOther.ok) {
      assert.equal(emptyReceiptOther.reason, 'EMPTY_OTHER_NAME');
      assert.equal(emptyReceiptOther.focusTarget, 'OTHER_NAME');
    }

    const emptyPaymentOther = resolveVoucherParty({
      voucherKind: 'PAYMENT',
      partyKind: 'OTHER',
      partyId: '',
      partyName: '',
      glName: '',
      customers: CUSTOMERS,
      suppliers: SUPPLIERS,
      partnerAccounts: PARTNERS,
      tv,
    });
    assert.equal(emptyPaymentOther.ok, false);
    if (!emptyPaymentOther.ok) {
      assert.equal(emptyPaymentOther.reason, 'EMPTY_OTHER_NAME');
      assert.equal(emptyPaymentOther.focusTarget, 'OTHER_NAME');
    }

    // Spelling/hamza/tashkeel/Turkish-case match against registered customer or supplier -> blocked
    assert.ok(findMatchingRegisteredParty('شركه الامل للاقمشه', CUSTOMERS, SUPPLIERS));
    assert.ok(findMatchingRegisteredParty('istanbul tekstil', CUSTOMERS, SUPPLIERS));
    assert.ok(findMatchingRegisteredParty('مصنع النور للصباغه', CUSTOMERS, SUPPLIERS));

    const manualMatchesCust = resolveVoucherParty({
      voucherKind: 'RECEIPT',
      partyKind: 'CUSTOMER',
      partyId: '',
      partyName: 'شركه الامل للاقمشه',
      glName: '',
      customers: CUSTOMERS,
      suppliers: SUPPLIERS,
      partnerAccounts: PARTNERS,
      tv,
    });
    assert.equal(manualMatchesCust.ok, false);
    if (!manualMatchesCust.ok) {
      assert.equal(manualMatchesCust.reason, 'MANUAL_MATCHES_REGISTERED');
      assert.equal(manualMatchesCust.matchedKind, 'CUSTOMER');
    }

    const otherMatchesSup = resolveVoucherParty({
      voucherKind: 'PAYMENT',
      partyKind: 'OTHER',
      partyId: '',
      partyName: 'مصنع النور للصباغه',
      glName: '',
      customers: CUSTOMERS,
      suppliers: SUPPLIERS,
      partnerAccounts: PARTNERS,
      tv,
    });
    assert.equal(otherMatchesSup.ok, false);
    if (!otherMatchesSup.ok) {
      assert.equal(otherMatchesSup.reason, 'MANUAL_MATCHES_REGISTERED');
      assert.equal(otherMatchesSup.matchedKind, 'SUPPLIER');
    }

    // Non-matching manual name -> allowed as OTHER, and notice key matches exact Arabic text
    const nonMatchingOther = resolveVoucherParty({
      voucherKind: 'RECEIPT',
      partyKind: 'OTHER',
      partyId: '',
      partyName: 'جهة خارجية عابرة',
      glName: '',
      customers: CUSTOMERS,
      suppliers: SUPPLIERS,
      partnerAccounts: PARTNERS,
      tv,
    });
    assert.deepEqual(nonMatchingOther, {
      ok: true,
      party: {
        partyType: 'OTHER',
        partyId: null,
        partyName: 'جهة خارجية عابرة',
      },
    });
    assert.equal(tv('manualNoStatementNotice'), 'لن يظهر هذا السند في كشف أي عميل أو مورد');

    // GL_ACCOUNT untouched
    const glRes = resolveVoucherParty({
      voucherKind: 'PAYMENT',
      partyKind: 'GL_ACCOUNT',
      partyId: 'gl-1',
      partyName: '',
      glName: '5100 — مصاريف',
      customers: CUSTOMERS,
      suppliers: SUPPLIERS,
      partnerAccounts: PARTNERS,
      tv,
    });
    assert.deepEqual(glRes, {
      ok: true,
      party: {
        partyType: 'GL_ACCOUNT',
        partyId: 'gl-1',
        partyName: '5100 — مصاريف',
      },
    });
  } finally {
    await i18n.changeLanguage(prevLang);
  }
});
