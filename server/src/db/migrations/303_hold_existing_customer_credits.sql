-- قرار نبيل 2026-12-22: الأرصدة الدائنة السابقة للعملاء (قبل السياسة الجديدة) لا تُنقل ولا تُعاد تصنيفها تلقائياً.
-- نحجز كامل الرصيد الدائن الحالي لكل عميل/عملة؛ المزامنة التلقائية للدفعات المقدّمة لا تمس المحجوز، وتعمل فقط على الجديد.
-- لا يغيّر أي قيد ولا أي رصيد. يتقلص الحجز تلقائياً حين يُستهلك الرصيد القديم. إعادة التصنيف لاحقاً بقرار المحاسب فقط.
INSERT INTO customer_credit_holds (company_id, customer_id, currency_code, amount, reason)
SELECT l.company_id, l.party_id, l.currency_code, ROUND(-SUM(l.debit - l.credit), 2),
       'رصيد دائن سابق قبل سياسة الشيكات الجديدة — لا يُصنَّف تلقائياً (بانتظار قرار المحاسب)'
  FROM journal_lines l
  JOIN journal_entries je ON je.id = l.entry_id AND je.company_id = l.company_id
  JOIN gl_accounts g ON g.id = l.gl_account_id AND g.system_key = 'GL_AR'
 WHERE je.status = 'POSTED' AND l.party_type = 'CUSTOMER' AND l.party_id IS NOT NULL
 GROUP BY l.company_id, l.party_id, l.currency_code
HAVING SUM(l.debit - l.credit) < -0.005
ON CONFLICT (company_id, customer_id, currency_code) DO NOTHING;
