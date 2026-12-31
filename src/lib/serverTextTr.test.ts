import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import i18n from '../i18n/config';
import { reservationNoticeText, rollReasonText, serverErrorText, cashboxMovementText, cashboxNameText, cashboxNoteText, pricingPartyText } from './serverTextTr';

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

test('أسباب الرفض: كل رسائل القاعدة وفحص الألوان لها مقابل تركي، والأسماء تبقى كما كُتبت', async () => {
  const dir = new URL('../../server/src/db/migrations/', import.meta.url);
  const raised = new Set<string>();
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.sql')) continue;
    for (const m of readFileSync(new URL(f, dir), 'utf8').matchAll(/RAISE EXCEPTION '([\u0600-\u06FF][^']*)'\s*(,|USING)/g)) raised.add(m[1]);
  }
  assert.ok(raised.size > 12);
  const guard = readFileSync(new URL('../../server/src/utils/classificationConflict.ts', import.meta.url), 'utf8');
  const checks = [...guard.matchAll(/return `([^`]+)`/g)].map((m) => `تعارض تصنيف: ${m[1].replace(/\$\{[^}]+\}/g, 'X1')}`);
  assert.equal(checks.length, 3);
  const stage = 'نوع القماش المختار (خام) يختلف عن نوع المستودع «W1» (جاهز) — أكّد التغيير صراحةً لإتمام العملية';
  const all = [...[...raised].map((r) => r.replaceAll('%', 'X1')), ...checks, stage, 'تعذر حفظ عملية المصنعية ولم يُحفظ شيء. رقم المتابعة req-9'];
  await i18n.changeLanguage('tr');
  for (const m of all) assert.doesNotMatch(serverErrorText(m), ARABIC, m);
  assert.match(serverErrorText('تعارض تصنيف: اللون «أحمر / 9» يخالف اللون «أحمر / 7» المستخدم ضمن هذه الخامة (لكل لون كود تجاري واحد، ولكل كود لون اسم واحد)'), /«أحمر \/ 9».*«أحمر \/ 7»/);
  await i18n.changeLanguage('ar');
  for (const m of all) assert.equal(serverErrorText(m), m);
});

test('حركات الصناديق: كل وصف يكتبه الخادم يُترجم، والأسماء والملاحظات تبقى، والرقم لا يتكرر', async () => {
  await i18n.changeLanguage('tr');
  const all = ['رصيد افتتاحي', 'تحصيل شيك 12', 'تحصيل شيك افتتاحي 12', 'ارتجاع شيك 12', 'ارتجاع شيك افتتاحي 12', 'عمولة تحصيل شيك 12', 'دفعة / تسوية فاتورة', 'دفعة / تسوية فاتورة — تظهير شيك رقم 12', 'دفعة / تسوية فاتورة — تظهير شيك D013-800', 'دفعة / تسوية فاتورة — تظهير شيك D013-800 — المستلم: Ali',
    'عربون', 'رد عربون — not', 'تعويض / عطل وضرر', 'أخرى', 'عكس سند ملغى PV-1', 'رد نقدي — مرتجع R-1', 'استرداد نقدي — مرتجع R-1', 'عكس رد نقدي — إلغاء مرتجع R-1', 'عكس استرداد نقدي — إلغاء مرتجع R-1', 'قبض — فاتورة مبيعات S-1', 'صرف — فاتورة مشتريات P-1',
    'مناقلة صادرة إلى Kasa - TRF-1', 'مناقلة واردة من Kasa - TRF-1', 'عكس مناقلة واردة إلى Kasa - TRF-1', 'عكس مناقلة صادرة من Kasa - TRF-1',
    ...['الشركة', 'العميل', 'المورد'].map((x) => `رسم ارتجاع شيك 12 — يتحمّله ${x} — not`)];
  for (const m of all) assert.doesNotMatch(cashboxMovementText(m), ARABIC, m);
  assert.equal(cashboxMovementText('مناقلة صادرة إلى الصندوق - TRF-1', 'TRF-1'), 'الصندوق kasasına transfer');
  assert.equal(cashboxMovementText('ملاحظة حرة'), 'ملاحظة حرة');
  assert.equal(cashboxMovementText('دفعة / تسوية فاتورة — تظهير شيك D013-800 — المستلم: تجربة مستلم'), 'Ödeme / fatura kapama — çek cirosu D013-800 — Teslim alan: تجربة مستلم');
  assert.equal(cashboxNameText('خزينة الشيكات (EGP)'), 'Çek kasası (EGP)');
  assert.equal(cashboxNameText('خزينة الشيكات الرئيسية'), 'خزينة الشيكات الرئيسية');
  assert.doesNotMatch(cashboxNoteText('أُنشئت تلقائياً عند أول استلام شيك بسند قبض'), ARABIC);
  assert.equal(cashboxNoteText('ملاحظة حرة'), 'ملاحظة حرة');
  assert.equal(pricingPartyText('مصبغة أ — 3 بند'), 'مصبغة أ — 3 kalem');
  await i18n.changeLanguage('ar');
  assert.equal(cashboxMovementText('مناقلة صادرة إلى الصندوق - TRF-1', 'TRF-1'), 'مناقلة صادرة إلى الصندوق');
  assert.equal(cashboxMovementText('رصيد افتتاحي', 'X'), 'رصيد افتتاحي');
});
