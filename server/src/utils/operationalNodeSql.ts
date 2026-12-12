/**
 * operational node: active, not a technical code (IMP-/AUTO-), and no inactive/technical ancestor. (alias = اسم جدول fabric_categories)
 *
 * الأداء: كان الشرط «لا سلف غير فعّال» استعلاماً تعاودياً مترابطاً لكل صف (مع مسح كامل للجدول في كل مرة) فيستغرق ~25 ثانية
 * لشجرة من ~4000 عقدة ويحجب الخادم. الصيغة الحالية تحسب مجموعة العقد غير التشغيلية (غير الفعالة/التقنية وكل أحفادها) مرة واحدة
 * (استعلام فرعي غير مترابط) ثم تستبعدها — النتيجة مطابقة تماماً (اختُبر على بيانات الإنتاج) وزمنها ~40ms.
 */
export const operationalNodeSql = (c = 'c') => `(${c}.is_active AND ${c}.name !~* '^(IMP|AUTO)-' AND ${c}.id NOT IN (
  WITH RECURSIVE nonop AS (
    SELECT b.id FROM fabric_categories b WHERE NOT b.is_active OR b.name ~* '^(IMP|AUTO)-'
    UNION ALL SELECT k.id FROM fabric_categories k JOIN nonop ON k.parent_id = nonop.id)
  SELECT id FROM nonop))`;
