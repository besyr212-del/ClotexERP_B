import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
  load: (url, context, next) =>
    /\.(png|svg)(\?|$)/.test(url)
      ? { format: 'module', shortCircuit: true, source: "export default ''" }
      : next(url, context),
});

const { default: i18n } = await import('../../i18n/config.js');
const { renderVoucherA5Html, voucherRowToPrintData } = await import('./renderVoucherA5.js');

test('C-054: check receipt voucher print shows portfolio name without under-collection suffix and prints actual check status in AR and TR', async () => {
  const prevLang = i18n.language;
  try {
    await i18n.changeLanguage('ar');
    const clearedRow = {
      voucher_no: 'RCV-000101',
      voucher_type: 'RECEIPT' as const,
      voucher_date: '2026-12-30',
      party_name: 'عميل اختبار',
      party_type: 'CUSTOMER',
      amount: '1500',
      currency_code: 'USD',
      payment_method: 'OTHER',
      cashbox_name: null,
      purpose: 'INVOICE_PAYMENT',
      lines: [
        {
          payment_method: 'CHECK',
          check_no: 'CHK-9001',
          check_bank_name: 'بنك الاختبار',
          check_due_date: '2027-01-15',
          check_status: 'CLEARED',
        },
      ],
    };

    const arHtml = renderVoucherA5Html(voucherRowToPrintData(clearedRow));
    assert.ok(arHtml.includes('حافظة الشيكات'), 'Arabic print must display checks portfolio label');
    assert.ok(!arHtml.includes('قيد التحصيل'), 'Cleared check voucher must never claim under-collection');
    assert.ok(arHtml.includes('الحالة: <b>محصّل</b>'), 'Cleared check must print its actual collected status in Arabic');

    const receivedRow = {
      ...clearedRow,
      lines: [{ ...clearedRow.lines[0], check_status: 'RECEIVED' }],
    };
    const arReceivedHtml = renderVoucherA5Html(voucherRowToPrintData(receivedRow));
    assert.ok(!arReceivedHtml.includes('حافظة الشيكات — قيد التحصيل'));
    assert.ok(arReceivedHtml.includes('الحالة: <b>مستلم وغير محصّل</b>'));

    await i18n.changeLanguage('tr');
    const trHtml = renderVoucherA5Html(voucherRowToPrintData(clearedRow));
    assert.ok(trHtml.includes('Çek Kasası'), 'Turkish print must display localized Çek Kasası');
    assert.ok(!trHtml.includes('حافظة الشيكات'), 'Turkish print must not leak hardcoded Arabic portfolio label');
    assert.ok(trHtml.includes('Durum: <b>Tahsil edildi</b>'), 'Cleared check must print Tahsil edildi in Turkish');
  } finally {
    await i18n.changeLanguage(prevLang || 'ar');
  }
});
