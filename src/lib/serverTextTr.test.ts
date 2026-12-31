import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import i18n from '../i18n/config';
import { reservationNoticeText, rollReasonText } from './serverTextTr';

const ARABIC = /[\u0600-\u06FF]/;

test('كل أسباب المنع التي يكتبها الخادم لها مقابل تركي، والعربية لا تتغير', async () => {
  const src = readFileSync(new URL('../../server/src/services/rollBulkStatusService.ts', import.meta.url), 'utf8');
  const block = (from: string, to: string) => src.slice(src.indexOf(from), src.indexOf(to, src.indexOf(from)));
  const literals = (s: string) => [...s.matchAll(/'([^'\n]*[\u0600-\u06FF][^'\n]*)'/g)].map((m) => m[1]);
  const fk = literals(block('const FK_REASON_LABELS', '};'));
  const movements = literals(block('const MOVEMENT_LABELS', '};'));
  const statuses = literals(block('const statusAr', '};'));
  const pushed = [...src.matchAll(/reasons\.push\('([^'\n]+)'\)/g)].map((m) => m[1]);
  assert.ok(fk.length > 15 && movements.length > 10 && statuses.length > 5 && pushed.length > 5);
  const all = [...fk, ...pushed,
    `عليه حركات تشغيلية: ${movements.join('، ')}`, `تعارض مع حركات سابقة: ${movements.join('، ')}`,
    ...statuses.map((s) => `حالة التوب الحالية «${s}» — يسمح بتعطيل الأتواب المتاحة فقط`), 'مرتبط بسجل نظام (some_table)'];
  await i18n.changeLanguage('tr');
  for (const r of all) assert.doesNotMatch(rollReasonText(r), ARABIC, r);
  await i18n.changeLanguage('ar');
  for (const r of all) assert.equal(rollReasonText(r), r);
});

test('إشعارات الحجوزات: القالب يُترجم، ونص المستخدم يبقى كما كُتب', async () => {
  await i18n.changeLanguage('tr');
  assert.equal(reservationNoticeText('أُلغي الحجز RSV-7 ومسودته FS0001'), 'Rezervasyon RSV-7 ve taslağı FS0001 iptal edildi');
  assert.equal(reservationNoticeText('العميل: أحمد · أوردر 12'), 'Müşteri: أحمد · Sipariş 12');
  assert.equal(reservationNoticeText('العميل غيّر رأيه'), 'العميل غيّر رأيه');
  await i18n.changeLanguage('ar');
  assert.equal(reservationNoticeText('حجز متأخر — RSV-7'), 'حجز متأخر — RSV-7');
});
