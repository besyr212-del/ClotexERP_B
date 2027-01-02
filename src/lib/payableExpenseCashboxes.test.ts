import assert from 'node:assert/strict';
import { test } from 'node:test';
import i18n from '../i18n/config';
import { payableExpenseCashboxes } from './payableExpenseCashboxes';
import { serverErrorText } from './serverTextTr';

test('C-097: payableExpenseCashboxes excludes CHECKS vault from selectable and auto-selected cashboxes and serverErrorText translates to pure Turkish', async () => {
  const boxes = [
    { id: 'chk-1', name: 'خزينة الشيكات', account_kind: 'CHECKS' as const },
    { id: 'cash-1', name: 'صندوق نقدي', account_kind: 'CASH' as const },
    { id: 'bank-1', name: 'حساب بنكي', account_kind: 'BANK' as const },
    { id: 'wal-1', name: 'محفظة', account_kind: 'WALLET' as const },
  ];
  const payable = payableExpenseCashboxes(boxes);
  assert.deepEqual(payable.map((b) => b.id), ['cash-1', 'bank-1', 'wal-1']);
  assert.equal(payable[0]?.id, 'cash-1', 'لا تُختار خزينة الشيكات تلقائياً حتى لو كانت الأولى');
  assert.deepEqual(payableExpenseCashboxes([{ id: 'chk-only', account_kind: 'CHECKS' as const }]), []);

  const prev = i18n.language;
  try {
    await i18n.changeLanguage('tr');
    const trMsg = serverErrorText('لا يُصرف مصروف تشغيلي من خزينة الشيكات. اختر صندوقاً نقدياً أو حساباً بنكياً أو محفظة');
    assert.match(trMsg, /Çek kasasından işletme gideri ödenemez/);
    assert.doesNotMatch(trMsg, /[\u0600-\u06FF]/, 'لا يبقى أي حرف عربي في الرسالة التركية');
  } finally {
    await i18n.changeLanguage(prev || 'ar');
  }
});
