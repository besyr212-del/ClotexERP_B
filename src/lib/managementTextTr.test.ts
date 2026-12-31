import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import i18n from '../i18n/config';
import { alertText, mgmtText, summaryText } from './managementTextTr';

const ARABIC = /[ء-ي]/;
const service = readFileSync(new URL('../../server/src/services/alertCenterService.ts', import.meta.url), 'utf8');

test('C-044: alert, decision and summary texts are shown in Turkish and unchanged in Arabic', async () => {
  const samples = [
    'شيك متأخر 445 — TEST', 'شيك يستحق قريباً 445', '1,000 USD · الاستحقاق 01/12/2026', '1,000 USD · الاستحقاق 01/12/2026 · مظهّر إلى SUP A (غير محصّل بعد)', '5 TRY · الاستحقاق 01/12/2026 · مظهّر (غير محصّل بعد)',
    'تجاوز حد الائتمان — TEST', 'الرصيد 5,000 USD > الحد 1,000', 'تجاوز موعد التحصيل — TEST', 'تجاوز موعد السداد — TEST', 'الموعد 01/12/2026 · المسؤول ALI', 'الموعد 01/12/2026',
    'قص بلا سعر — 0000604', 'مصنعية مسعّرة بانتظار الفوترة — EJ0000008', 'بانتظار التسعير — FB0000001', 'مسودة بيع متأخرة FB0000001', 'TEST · عمرها 5 يوماً', ' · عمرها 5 يوماً',
    'طلبية متأخرة 8', 'TEST · الموعد 01/12/2026 (تأخر 20 يوماً)', 'مصنعية خارجية متأخرة EJ1', 'TEST · مفتوحة منذ 40 يوماً', 'أمر إنتاج متأخر WO1', 'النهاية المخططة 01/12/2026',
    'لون/اختلاف جديد بالمخزون للكارتيلة K1', 'LINEN 77 — 2 لون جديد بالمخزون و1 اختلاف متبقٍ بعد الاعتماد', '3 لون جديد متاح للكارتيلة K1', 'LINEN 77 — 2 بالمخزون و1 من شجرة التصنيفات فقط',
    'احتمال تأخر: LINEN RED — طلبية 8 (TEST CO)', 'التسليم 01/12/2026 والجاهزية المتوقعة 05/12/2026', 'مرحلة لم تُحدَّث: LINEN RED — طلبية 8 (TEST)', 'آخر تحديث 2026-12-01', 'كمية خارج السماحية: LINEN RED — طلبية 8 (TEST)', 'الفرق -3 (سماحية 5%) — يحتاج اعتماداً',
    'وصلت بضاعة مطابقة: LINEN RED', '2 توب جديد (40 كغ) و1 بند مفتوح يحتاج 60 — لا حجز تلقائي', 'طلبية جديدة بانتظار المرش: 8', 'طلب حجز: LINEN RED — طلبية 8', 'الكمية 40', 'متابعة عينة متأخرة S1', 'حان موعد متابعة عينة S1',
    'TEST — الموعد 01/12/2026 (متأخر 3 يوماً) — المسؤول: غير محدد', 'TEST — الموعد 01/12/2026 — المسؤول: ALI', 'عينة S1: بانتظار الفحص', 'مناقلة معلّقة TR1', 'منذ 4 يوماً', '7 توب بلا موقع تخزين', 'معلومة فقط: تحديد المواقع اختياري ولا يمنع البيع أو الحجز أو المناقلة.',
    'طلب إذن تعديل — FB1', 'إهلاك مادي بانتظار الاعتماد W1', 'مناقلة بانتظار التأكيد TR1',
  ];
  const labels = [...service.matchAll(/type: '[A-Z_]+', label: '([^']+)', dept: '([^']+)'/g)].flatMap((m) => [m[1], m[2]]);
  assert.ok(labels.length > 30);
  const summary = 'ملخص يومي — 2026-12-31\nالمبيعات: 5 USD (السابق: —)\nالمبيعات بالمتر: 10 م (السابق: 4 م) · بالكيلو: 3 كغ · 2 فاتورة\nالمشتريات: — (السابق: —)\nأرصدة الصناديق: —\nذمم العملاء المدينة: 1 USD · ذمم الموردين علينا: 2 USD\nشيكات قيد التحصيل: 3 (متأخر 1)\nطلبيات متأخرة: 1 · مصنعية خارجية متأخرة: 2 · أوامر إنتاج متأخرة: 0\nتنبيهات: جديدة 1 · معالَجة 2 · نشطة 3 (عالية 1)\nقرارات معلّقة: 4';
  await i18n.changeLanguage('tr');
  for (const s of samples) assert.doesNotMatch(alertText(s), ARABIC, s);
  for (const s of labels) assert.doesNotMatch(mgmtText(s), ARABIC, s);
  assert.doesNotMatch(summaryText(summary), ARABIC);
  assert.equal(alertText('احتمال تأخر: كتان أحمر — طلبية 8 (محل الشام)'), 'Gecikebilir: كتان أحمر — sipariş 8 (محل الشام)', 'الأسماء كما كُتبت');
  assert.equal(alertText('نص غير معروف'), 'نص غير معروف');
  await i18n.changeLanguage('ar');
  for (const s of [...samples, ...labels]) { assert.equal(alertText(s), s); assert.equal(mgmtText(s), s); }
  assert.equal(summaryText(summary), summary);
});
