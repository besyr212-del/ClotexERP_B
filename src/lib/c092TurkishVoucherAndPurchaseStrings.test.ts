import assert from 'node:assert/strict';
import { test } from 'node:test';
import i18n from '../i18n/config.js';
import { tabLabel } from '../components/workspace/tabTitle.js';

const ARABIC_RE = /[\u0600-\u06FF]/;

test('C-092: Turkish UI translations for vouchers, GL panel, bond records/details, tabTitle, and purchase list have zero Arabic and preserve Arabic text unchanged', async () => {
  await i18n.changeLanguage('ar');
  assert.equal(i18n.t('partyKindPartner', { ns: 'voucherForm' }), 'الشركاء والتمويل (حساب جاري)');
  assert.equal(i18n.t('partyKindGlAccount', { ns: 'voucherForm' }), 'حساب محاسبي (من شجرة الحسابات)');
  assert.equal(i18n.t('searchPartnerPlaceholder', { ns: 'voucherForm' }), 'ابحث عن حساب شريك / إدارة / ممول…');
  assert.equal(i18n.t('searchCustomerPlaceholder', { ns: 'voucherForm' }), 'ابحث عن عميل بالاسم أو الكود أو الهاتف…');
  assert.equal(i18n.t('searchSupplierPlaceholder', { ns: 'voucherForm' }), 'ابحث عن مورد بالاسم أو الكود أو الهاتف…');
  assert.equal(i18n.t('filters.partyPartner', { ns: 'bondRecords' }), 'الشركاء والتمويل');
  assert.equal(i18n.t('partyType.partner', { ns: 'bondDetails' }), 'الشركاء والتمويل');
  assert.equal(i18n.t('list.needsPricingCountLabel', { ns: 'invoices' }), 'مطلوب تسعيرها:');
  assert.equal(i18n.t('list.colDate', { ns: 'invoices' }), 'التاريخ');
  assert.equal(i18n.t('list.colActions', { ns: 'invoices' }), 'الإجراءات');

  const fakeBondDetailsTab = {
    id: 't1',
    title: 'تفاصيل السند',
    stack: [{ pathname: '/bonds/records/550e8400-e29b-41d4-a716-446655440000', search: '', hash: '', state: null, key: 'k1' }],
    lastActive: 0,
    nonce: 0,
    mounted: true,
  };
  assert.equal(tabLabel(fakeBondDetailsTab as never), 'تفاصيل السند');

  await i18n.changeLanguage('tr');
  const trValues = [
    i18n.t('partyKindPartner', { ns: 'voucherForm' }),
    i18n.t('partyKindGlAccount', { ns: 'voucherForm' }),
    i18n.t('glAccountLabel', { ns: 'voucherForm' }),
    i18n.t('searchPartnerPlaceholder', { ns: 'voucherForm' }),
    i18n.t('searchCustomerPlaceholder', { ns: 'voucherForm' }),
    i18n.t('searchSupplierPlaceholder', { ns: 'voucherForm' }),
    i18n.t('glPanel.paymentBanner', { ns: 'voucherForm' }),
    i18n.t('glPanel.receiptBanner', { ns: 'voucherForm' }),
    i18n.t('glPanel.effectTitle', { ns: 'voucherForm' }),
    i18n.t('filters.partyPartner', { ns: 'bondRecords' }),
    i18n.t('partyType.partner', { ns: 'bondDetails' }),
    i18n.t('partyType.glAccount', { ns: 'bondDetails' }),
    i18n.t('list.needsPricingCountLabel', { ns: 'invoices' }),
    i18n.t('list.pricingAction', { ns: 'invoices' }),
    i18n.t('list.closePricing', { ns: 'invoices' }),
    i18n.t('list.colDate', { ns: 'invoices' }),
    i18n.t('list.colActions', { ns: 'invoices' }),
    tabLabel(fakeBondDetailsTab as never),
  ];
  for (const val of trValues) {
    assert.ok(val && !ARABIC_RE.test(val), `Expected Turkish string without Arabic, got: ${val}`);
  }
  assert.equal(tabLabel(fakeBondDetailsTab as never), 'Fiş Detayları');
  await i18n.changeLanguage('ar');
});
