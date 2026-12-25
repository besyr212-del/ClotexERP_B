/**
 * N-0244 — اختبارات نص رسالة مشاركة كشف الحساب (دالة صِرفة).
 * الأرقام من حالة «نيو اسد(جديد)» بعد التصحيح (كامل الفترة).
 */
import assert from 'node:assert/strict';
import {
  buildStatementShareMessage,
  buildStatementShareFileName,
  formatShareAmount,
  normalizeWhatsappPhone,
  resolveBranchStatementCurrency,
  inferRecipientKind,
  resolveStatementShareStyle,
  buildShareMessageTemplateVars,
  templatizeShareMessage,
  applyShareMessageTemplate,
  type StatementShareMessageInput,
} from './statementShareMessage';

const newAsad: StatementShareMessageInput = {
  kind: 'customer',
  recipient: 'party',
  partyName: 'نيو اسد(جديد)',
  fromDate: '2026-01-01',
  toDate: '2026-12-24',
  style: 'EG',
  summaries: [{ currency: 'EGP', opening: 840757.74, debit: 24934551.53, credit: 24738833.88, closing: 1036475.39, pendingCheques: 50000 }],
};

// 1) القالب الرسمي المصري حرفياً
const EXPECTED_EG = `شركة CLOTEX للأقمشة

السادة / نيو اسد(جديد) المحترمين
تحية طيبة وبعد،

برجاء التكرم بمراجعة كشف الحساب المرفق عن الفترة من 01/01/2026 حتى 24/12/2026.

📋 ملخص الحساب بالجنيه المصري (EGP)

الرصيد الافتتاحي: 840,757.74 مدين

🔴 إجمالي المدين: 24,934,551.53
🟢 إجمالي الدائن: 24,738,833.88

صافي الرصيد المستحق عليكم
1,036,475.39 جنيه مصري

🔸 شيكات قيد التحصيل: 50,000.00

وفي حال وجود أي ملاحظات أو استفسارات، يُسعدنا تواصل حضراتكم معنا.

شاكرين لحضراتكم حسن تعاونكم، ونتطلع دائماً لاستمرار شراكتنا.

وتفضلوا بقبول فائق الاحترام والتقدير،

الإدارة المالية
CLOTEX TEXTILE`;
assert.equal(buildStatementShareMessage(newAsad), EXPECTED_EG);

// 2) رصيد مستحق للعميل + إخفاء الافتتاحي والشيكات عند عدمها + لا إشارة سالب
const owedToCustomer = buildStatementShareMessage({
  ...newAsad,
  summaries: [{ currency: 'EGP', opening: 0, debit: 100, credit: 1100.5, closing: -1000.5, pendingCheques: 0 }],
});
assert.match(owedToCustomer, /صافي الرصيد المستحق لحضراتكم\n1,000\.50 جنيه مصري/);
assert.doesNotMatch(owedToCustomer, /الرصيد الافتتاحي/);
assert.doesNotMatch(owedToCustomer, /شيكات قيد التحصيل/);
assert.doesNotMatch(owedToCustomer, /-\d/);

// 3) رصيد صفري
const zero = buildStatementShareMessage({ ...newAsad, summaries: [{ currency: 'EGP', opening: 500, debit: 0, credit: 500, closing: 0, pendingCheques: 0 }] });
assert.match(zero, /رصيد الحساب متوازن حتى تاريخ 24\/12\/2026/);
assert.doesNotMatch(zero, /صافي الرصيد المستحق/);

// 4) مورد: الرصيد الموجب مستحق للمورد (دائن)، والسالب عليه (مدين)
const supplierOwed = buildStatementShareMessage({
  ...newAsad, kind: 'supplier', partyName: 'مورد', summaries: [{ currency: 'USD', opening: 200, debit: 300, credit: 1300, closing: 1200, pendingCheques: 0 }],
});
assert.match(supplierOwed, /الرصيد الافتتاحي: 200\.00 دائن/);
assert.match(supplierOwed, /صافي الرصيد المستحق لحضراتكم\n1,200\.00 دولار أمريكي/);
assert.match(supplierOwed, /📋 ملخص الحساب بالدولار الأمريكي \(USD\)/);
const supplierOwes = buildStatementShareMessage({ ...newAsad, kind: 'supplier', summaries: [{ currency: 'USD', opening: -50, debit: 500, credit: 0, closing: -550, pendingCheques: 0 }] });
assert.match(supplierOwes, /الرصيد الافتتاحي: 50\.00 مدين/);
assert.match(supplierOwes, /صافي الرصيد المستحق عليكم\n550\.00 دولار أمريكي/);

// 5) لشخص آخر: قالب محايد لا يخاطب الطرف
const other = buildStatementShareMessage({ ...newAsad, recipient: 'other' });
assert.equal(other, `📄 كشف حساب — نيو اسد(جديد)

📅 من 01/01/2026 إلى 24/12/2026
💵 العملة: الجنيه المصري (EGP)

📋 ملخص الحساب

الرصيد الافتتاحي: 840,757.74 مدين

🔴 إجمالي المدين: 24,934,551.53
🟢 إجمالي الدائن: 24,738,833.88

صافي الرصيد: 1,036,475.39 — مدين

🔸 شيكات قيد التحصيل: 50,000.00

مرفق كشف الحساب التفصيلي.`);
assert.doesNotMatch(other, /السادة|عليكم|حضراتكم/);

// 6) عملات متعددة: ملخص مستقل لكل عملة، بلا جمع، وإخفاء العملة بلا حركة
const multi = buildStatementShareMessage({
  ...newAsad, style: 'SY', summaries: [
    { currency: 'USD', opening: 0, debit: 1000, credit: 400, closing: 600, pendingCheques: 0 },
    { currency: 'SYP', opening: 0, debit: 5000000, credit: 0, closing: 5000000, pendingCheques: 0 },
    { currency: 'TRY', opening: 0, debit: 0, credit: 0, closing: 0, pendingCheques: 0 },
  ],
});
assert.match(multi, /ملخص الحساب بالدولار الأمريكي \(USD\)[\s\S]*600\.00 دولار أمريكي/);
assert.match(multi, /ملخص الحساب بالليرة السورية \(SYP\)[\s\S]*5,000,000\.00 ليرة سورية/);
assert.doesNotMatch(multi, /TRY/);
assert.match(multi, /^شركة CLOTEX للأقمشة/);
assert.match(multi, /نرجو التكرم بمراجعة/);
assert.doesNotMatch(multi, /برجاء|حضراتكم/);

// 7) الصيغة التركية
const tr = buildStatementShareMessage({ ...newAsad, style: 'TR', summaries: [{ currency: 'TRY', opening: 0, debit: 10, credit: 0, closing: 10, pendingCheques: 0 }] });
assert.match(tr, /Sayın نيو اسد\(جديد\),/);
assert.match(tr, /Hesap Özeti — Türk Lirası \(TRY\)/);
assert.match(tr, /Tarafınızca ödenecek net bakiye\n10\.00 Türk Lirası/);

// 7b) المخاطبة الديناميكية (شخص / محايد)
assert.match(buildStatementShareMessage({ ...newAsad, recipientKind: 'person' }), /الأستاذ الفاضل \/ نيو اسد\(جديد\)/);
assert.match(buildStatementShareMessage({ ...newAsad, recipientKind: 'neutral' }), /السادة \/ نيو اسد\(جديد\)\nتحية طيبة وبعد،/);

// 8) أدوات مساعدة
assert.equal(formatShareAmount(-25775309.274), '25,775,309.27');
assert.equal(resolveStatementShareStyle({ language: 'ar', defaultCurrency: 'EGP' }), 'EG');
assert.equal(resolveStatementShareStyle({ language: 'tr', defaultCurrency: 'USD' }), 'TR');
assert.equal(resolveStatementShareStyle({ language: 'ar', defaultCurrency: 'USD' }), 'SY');
assert.equal(buildStatementShareFileName('customer', 'نيو اسد(جديد)', '2026-01-01', '2026-12-24', 'egp'), 'كشف_حساب_نيو_اسد(جديد)_2026-01-01_2026-12-24_EGP.pdf');
assert.equal(normalizeWhatsappPhone('01001234567', 'EG'), '201001234567');
assert.equal(normalizeWhatsappPhone('+90 532 123 45 67', 'TR'), '905321234567');
assert.equal(normalizeWhatsappPhone('0944123456', 'SY'), '963944123456');
assert.equal(normalizeWhatsappPhone('', 'EG'), null);

assert.equal(resolveBranchStatementCurrency('EGP'), 'EGP');
assert.equal(resolveBranchStatementCurrency('TRY'), 'USD');
assert.equal(resolveBranchStatementCurrency('USD'), 'USD');
assert.equal(resolveBranchStatementCurrency('SYP'), 'USD');
assert.equal(inferRecipientKind('شركة الأمل للتجارة'), 'company');
assert.equal(inferRecipientKind('نيو اسد تكس'), 'company');
assert.equal(inferRecipientKind('أحمد محمد'), 'neutral');
const suppChkMsg = buildStatementShareMessage({ ...newAsad, kind: 'supplier', summaries: [{ currency: 'EGP', opening: 0, debit: 0, credit: 50000, closing: 50000, pendingCheques: 15000 }] });
assert.match(suppChkMsg, /🔸 شيكات صادرة قيد الصرف: 15,000\.00/);
const v1 = buildShareMessageTemplateVars({ partyName: 'راجي', fromDate: '2026-04-26', toDate: '2026-12-25', summary: { currency: 'EGP', opening: 0, debit: 6729536.4, credit: 4631316.6, closing: 2098219.8, pendingCheques: 0 } });
const tpl = templatizeShareMessage('مرحباً راجي، كشف من 26/04/2026 إلى 25/12/2026، الصافي 2,098,219.80', v1);
const v2 = buildShareMessageTemplateVars({ partyName: 'نيو اسد', fromDate: '2026-01-01', toDate: '2026-12-25', summary: { currency: 'EGP', opening: 0, debit: 100, credit: 0, closing: 100, pendingCheques: 0 } });
assert.equal(applyShareMessageTemplate(tpl, v2), 'مرحباً نيو اسد، كشف من 01/01/2026 إلى 25/12/2026، الصافي 100.00');
console.log('statementShareMessage tests passed');
