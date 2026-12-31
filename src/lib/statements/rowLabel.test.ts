import assert from 'node:assert/strict';
import { test } from 'node:test';
import i18n from '../../i18n/config';
import { statementTypeLabel } from './rowLabel';

const CHEQUE = 'سند قبض — دفعة / تسوية فاتورة — شيك رقم 77 / BANK A / استحقاق 2026-12-25 / القيمة 5000.00 USD / محصَّل — ما يعادل 250000.00 EGP بسعر 50';

test('إخفاء المبالغ يحذف قيمة الشيك ومبلغ التحويل ويبقي رقم الشيك واستحقاقه', () => {
  const out = statementTypeLabel(CHEQUE, true);
  assert.doesNotMatch(out, /5000|250000|القيمة|بسعر/);
  assert.match(out, /شيك رقم 77 \/ BANK A \/ استحقاق 2026-12-25 \/ محصَّل/);
  assert.equal(statementTypeLabel(CHEQUE), CHEQUE);
});
test('بالتركية لا يبقى حرف عربي', async () => {
  await i18n.changeLanguage('tr');
  try { assert.doesNotMatch(statementTypeLabel(CHEQUE), /[\u0600-\u06FF]/); assert.equal(statementTypeLabel('رسم ارتجاع شيك'), 'Çek iade masrafı'); } finally { await i18n.changeLanguage('ar'); }
});
