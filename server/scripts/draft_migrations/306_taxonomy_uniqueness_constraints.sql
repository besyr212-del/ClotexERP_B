-- =============================================================================
-- ⚠️ WARNING / تحذير مهم (N-0231 — 2026-12-23):
--   DO NOT APPLY THIS DRAFT AS-IS! لا يُطبَّق هذا الترحيل بصيغته الحالية!
--   الفهرس uq_fabric_colors_active_identity أدناه يفرض تفرد
--   (company_id, name_ar, name_tr, color_code) على مستوى الشركة كلها،
--   وهو يتعارض مباشرةً مع سياسة العزل الدائم المعتمدة في المهمة N-0231
--   (السماح بتكرار اسم اللون وكوده بشكل مستقل بين خامات مختلفة في الشركة
--   نفسها دون مشاركة سجل fabric_colors واحد).
--   يجب إعادة تصميم هذا الفهرس قبل أي اعتماد أو تطبيق مستقبلي للترحيل 306.
-- =============================================================================
-- Migration 306 (DRAFT — للمراجعة المحلية قبل الاعتماد على الإنتاج)
-- G-05: قيود UNIQUE جزئية ذكية لمنع التكرارات الجديدة حتى مع الطلبات المتزامنة.
-- القواعد المحمية:
--   1. تحترم العرض (width_cm) والوزن (gsm) في fabric_item_variants.
--   2. تحترم المرحلة (fabric_stage) في fabric_categories.
--   3. تطبق على السجلات الفعالة فقط (WHERE is_active = true) حتى لا تحجب الأرشيف.
--   4. لا تحذف ولا تدمج ولا تعطّل أي سجل تاريخي تلقائياً؛ عند وجود مكررات حالية
--      تكتفي بإصدار NOTICE واضح وتترك القرار للمالك بعد تشغيل audit_taxonomy_duplicates.sql.
-- =============================================================================

DO $$
DECLARE
  v_dup_var int;
  v_dup_col int;
  v_dup_cat int;
BEGIN
  -- 1) fabric_item_variants: يشمل width_cm و gsm حتى لا يُمنع اختلاف المواصفات المشروعة
  SELECT count(*) INTO v_dup_var FROM (
    SELECT 1 FROM fabric_item_variants
    WHERE is_active = true
    GROUP BY company_id, item_id, color_id, COALESCE(width_cm, -1), COALESCE(gsm, -1)
    HAVING count(*) > 1
  ) t;

  IF v_dup_var = 0 THEN
    EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS uq_fabric_item_variants_active_spec
      ON fabric_item_variants (company_id, item_id, color_id, COALESCE(width_cm, -1), COALESCE(gsm, -1))
      WHERE is_active = true';
  ELSE
    RAISE NOTICE 'SKIPPED uq_fabric_item_variants_active_spec: found % existing active duplicate groups. Run server/scripts/audit_taxonomy_duplicates.sql first.', v_dup_var;
  END IF;

  -- 2) fabric_colors: يمنع تكرار (الشركة، الاسم العربي، الاسم التركي، الكود التجاري) للسجلات الفعالة
  SELECT count(*) INTO v_dup_col FROM (
    SELECT 1 FROM fabric_colors
    WHERE is_active = true AND company_id IS NOT NULL
    GROUP BY company_id, lower(btrim(coalesce(name_ar, ''))), lower(btrim(coalesce(name_tr, ''))), lower(btrim(coalesce(color_code, '')))
    HAVING count(*) > 1
  ) t;

  IF v_dup_col = 0 THEN
    EXECUTE $idx$CREATE UNIQUE INDEX IF NOT EXISTS uq_fabric_colors_active_identity
      ON fabric_colors (company_id, lower(btrim(coalesce(name_ar, ''))), lower(btrim(coalesce(name_tr, ''))), lower(btrim(coalesce(color_code, ''))))
      WHERE is_active = true AND company_id IS NOT NULL$idx$;
  ELSE
    RAISE NOTICE 'SKIPPED uq_fabric_colors_active_identity: found % existing active duplicate groups. Run server/scripts/audit_taxonomy_duplicates.sql first.', v_dup_col;
  END IF;

  -- 3) fabric_categories: يمنع تكرار الأخوة الفعالة تحت نفس الأصل والمرحلة
  SELECT count(*) INTO v_dup_cat FROM (
    SELECT 1 FROM fabric_categories
    WHERE is_active = true
    GROUP BY company_id, COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid),
             lower(btrim(coalesce(name, ''))), lower(btrim(coalesce(code, ''))), COALESCE(fabric_stage, '')
    HAVING count(*) > 1
  ) t;

  IF v_dup_cat = 0 THEN
    EXECUTE $idx$CREATE UNIQUE INDEX IF NOT EXISTS uq_fabric_categories_active_sibling
      ON fabric_categories (
        company_id,
        COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid),
        lower(btrim(coalesce(name, ''))),
        lower(btrim(coalesce(code, ''))),
        COALESCE(fabric_stage, '')
      )
      WHERE is_active = true$idx$;
  ELSE
    RAISE NOTICE 'SKIPPED uq_fabric_categories_active_sibling: found % existing active duplicate groups. Run server/scripts/audit_taxonomy_duplicates.sql first.', v_dup_cat;
  END IF;
END $$;
