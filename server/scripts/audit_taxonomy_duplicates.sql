-- =============================================================================
-- تقرير استكشافي للمكررات المحتملة في بيانات التصنيفات (للقراءة فقط — لا يعدّل أي بيانات)
-- راجع النتائج يدوياً قبل اعتماد ترحيل 306_taxonomy_uniqueness_constraints.sql على الإنتاج.
-- تذكير: تشابه الاسم أو الكود وحده لا يبرر الدمج (قد يختلف العرض أو GSM أو المرحلة).
-- =============================================================================

-- 1) مكررات fabric_item_variants بنفس الشركة + الخامة + اللون + العرض (width_cm) + الوزن (gsm) (الفعالة فقط)
SELECT
  v.company_id,
  fi.name AS item_name,
  COALESCE(NULLIF(btrim(fi.supplier_code), ''), fi.internal_code) AS item_code,
  fi.fabric_stage,
  fc.name_ar AS color_name,
  fc.color_code,
  v.width_cm,
  v.gsm,
  count(*) AS duplicate_count,
  array_agg(v.id ORDER BY v.created_at) AS variant_ids,
  array_agg(v.variant_code ORDER BY v.created_at) AS variant_codes
FROM fabric_item_variants v
JOIN fabric_items fi ON fi.id = v.item_id
JOIN fabric_colors fc ON fc.id = v.color_id
WHERE v.is_active = true
GROUP BY v.company_id, fi.name, fi.supplier_code, fi.internal_code, fi.fabric_stage, fc.name_ar, fc.color_code, v.width_cm, v.gsm, v.item_id, v.color_id
HAVING count(*) > 1
ORDER BY duplicate_count DESC, item_name;

-- 2) فروقات مشروعة يجب عدم دمجها (نفس الخامة + اللون ولكن تختلف بـ width_cm أو gsm)
SELECT
  v.company_id,
  v.item_id,
  v.color_id,
  count(DISTINCT (COALESCE(v.width_cm, -1), COALESCE(v.gsm, -1))) AS distinct_specs,
  jsonb_agg(jsonb_build_object('id', v.id, 'variant_code', v.variant_code, 'width_cm', v.width_cm, 'gsm', v.gsm, 'is_active', v.is_active)) AS specs
FROM fabric_item_variants v
WHERE v.is_active = true
GROUP BY v.company_id, v.item_id, v.color_id
HAVING count(DISTINCT (COALESCE(v.width_cm, -1), COALESCE(v.gsm, -1))) > 1;

-- 3) مكررات fabric_colors بنفس الشركة + الاسم العربي + التركي + الكود التجاري (الفعالة فقط)
SELECT
  c.company_id,
  lower(btrim(coalesce(c.name_ar, ''))) AS name_ar_norm,
  lower(btrim(coalesce(c.name_tr, ''))) AS name_tr_norm,
  lower(btrim(coalesce(c.color_code, ''))) AS color_code_norm,
  count(*) AS duplicate_count,
  array_agg(c.id ORDER BY c.created_at) AS color_ids,
  array_agg(
    (SELECT count(*) FROM fabric_rolls r WHERE r.color_id = c.id)
    ORDER BY c.created_at
  ) AS roll_counts
FROM fabric_colors c
WHERE c.is_active = true AND c.company_id IS NOT NULL
GROUP BY c.company_id, lower(btrim(coalesce(c.name_ar, ''))), lower(btrim(coalesce(c.name_tr, ''))), lower(btrim(coalesce(c.color_code, '')))
HAVING count(*) > 1
ORDER BY duplicate_count DESC;

-- 4) مكررات عقد شجرة fabric_categories تحت نفس الأصل والمرحلة (الفعالة فقط)
SELECT
  fc.company_id,
  fc.parent_id,
  lower(btrim(coalesce(fc.name, ''))) AS name_norm,
  lower(btrim(coalesce(fc.code, ''))) AS code_norm,
  coalesce(fc.fabric_stage, '') AS stage_norm,
  count(*) AS duplicate_count,
  array_agg(fc.id ORDER BY fc.created_at) AS category_ids
FROM fabric_categories fc
WHERE fc.is_active = true
GROUP BY fc.company_id, fc.parent_id, lower(btrim(coalesce(fc.name, ''))), lower(btrim(coalesce(fc.code, ''))), coalesce(fc.fabric_stage, '')
HAVING count(*) > 1
ORDER BY duplicate_count DESC;
