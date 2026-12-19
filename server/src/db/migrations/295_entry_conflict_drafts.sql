-- 295: (1) تفاصيل منظَّمة (DETAIL JSON) لأخطاء تعارض التصنيف ليعرض العميل نافذة خيارات المعالجة؛
--      (2) جدول مسودات التعارض: تُحفظ فيه العملية الفاشلة كما أُدخلت (بدون فقدان المدخلات) لمراجعتها لاحقاً. لا تعديل لبيانات قائمة.
CREATE OR REPLACE FUNCTION fabric_rolls_classification_guard() RETURNS trigger AS $$
DECLARE
  nn text; nc text; found_name text; found_code text; found_nocode boolean;
  it_name text; it_cc text; it_stage text; tree_codes text;
BEGIN
  IF NEW.color_id IS NULL THEN RETURN NEW; END IF;
  IF coalesce(current_setting('app.taxonomy_bulk', true), '') = 'on' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.item_id IS NOT DISTINCT FROM OLD.item_id AND NEW.color_id IS NOT DISTINCT FROM OLD.color_id THEN
    RETURN NEW;
  END IF;
  IF EXISTS (SELECT 1 FROM fabric_rolls r WHERE r.item_id = NEW.item_id AND r.color_id = NEW.color_id AND r.id <> NEW.id) THEN
    RETURN NEW; -- الارتباط موجود أصلاً بهذه الخامة
  END IF;
  SELECT lower(btrim(coalesce(nullif(name_ar, ''), name_tr, ''))),
         lower(btrim(coalesce(nullif(color_code, ''), nullif(supplier_color_code, ''), '')))
    INTO nn, nc FROM fabric_colors WHERE id = NEW.color_id;
  IF coalesce(nn, '') = '' THEN RETURN NEW; END IF;
  IF nc IN ('', '0') OR nc = nn THEN RETURN NEW; END IF; -- الوارد بلا كود تجاري: لا ادّعاء كود
  IF nn = 'خام' THEN RETURN NEW; END IF;
  SELECT coalesce(nullif(c.name_ar, ''), c.name_tr), coalesce(nullif(c.color_code, ''), c.supplier_color_code),
         (lower(btrim(coalesce(nullif(c.color_code, ''), nullif(c.supplier_color_code, ''), ''))) IN ('', '0')
          OR lower(btrim(coalesce(nullif(c.color_code, ''), nullif(c.supplier_color_code, ''), ''))) = lower(btrim(coalesce(nullif(c.name_ar, ''), c.name_tr, ''))))
    INTO found_name, found_code, found_nocode
    FROM fabric_rolls r JOIN fabric_colors c ON c.id = r.color_id
   WHERE r.item_id = NEW.item_id AND r.company_id = NEW.company_id AND r.id <> NEW.id AND r.color_id <> NEW.color_id
     AND (
       -- نفس الاسم: كود تجاري آخر، أو بلا كود تجاري
       (lower(btrim(coalesce(nullif(c.name_ar, ''), c.name_tr, ''))) = nn
         AND lower(btrim(coalesce(nullif(c.color_code, ''), nullif(c.supplier_color_code, ''), ''))) <> nc
         -- درجتان للون نفسه بكودين مختلفين مسموحتان فقط بقرار صريح مسجّل (fabric_color_shades) لكلا الكودين
         AND NOT (EXISTS (SELECT 1 FROM fabric_color_shades s WHERE s.company_id = NEW.company_id AND s.item_id = NEW.item_id AND s.name_norm = nn AND s.code_norm = nc)
              AND EXISTS (SELECT 1 FROM fabric_color_shades s WHERE s.company_id = NEW.company_id AND s.item_id = NEW.item_id AND s.name_norm = nn
                          AND s.code_norm = lower(btrim(coalesce(nullif(c.color_code, ''), nullif(c.supplier_color_code, ''), ''))))))
       OR
       -- نفس الكود التجاري لاسم آخر
       (lower(btrim(coalesce(nullif(c.color_code, ''), nullif(c.supplier_color_code, ''), ''))) = nc
         AND lower(btrim(coalesce(nullif(c.name_ar, ''), c.name_tr, ''))) NOT IN ('', nn))
     )
   LIMIT 1;
  IF found_name IS NOT NULL THEN
    IF found_nocode THEN
      RAISE EXCEPTION 'تعارض تصنيف: اللون «%» مستخدم ضمن هذه الخامة بلا كود تجاري، والوارد يحمل الكود «%». اربط الكود بالون الموجود من شاشة تصنيف الألوان بدل إنشاء لون مكرر', found_name, nc USING ERRCODE = 'P0001';
    END IF;
    RAISE EXCEPTION 'تعارض تصنيف: اللون «% / %» يخالف اللون «% / %» المستخدم ضمن هذه الخامة (لكل لون كود تجاري واحد، ولكل كود لون اسم واحد)',
      nn, nc, found_name, found_code USING ERRCODE = 'P0001',
      DETAIL = jsonb_build_object('kind','STOCK','itemId',NEW.item_id,'colorId',NEW.color_id,'colorName',nn,'colorCode',nc,'otherName',found_name,'otherCode',found_code)::text;
  END IF;

  -- (294) ربط جديد (خامة+لون) يخالف كود شجرة التصنيف المعتمدة لنفس الخامة/الكود التجاري/اللون: يُرفض بدل أن يُنتج تعارضاً جديداً.
  SELECT fi.name, fi.fabric_stage,
         lower(COALESCE(NULLIF(btrim(fi.supplier_code), ''), NULLIF(CASE
           WHEN regexp_replace(fi.internal_code, '-(RAW|FIN)[0-9]*$', '') ~* '^(IMP-AUTO-|AUTO-)' THEN ''
           WHEN regexp_replace(fi.internal_code, '-(RAW|FIN)[0-9]*$', '') ~* '^IMP-.+-[^-]+$' THEN regexp_replace(regexp_replace(fi.internal_code, '-(RAW|FIN)[0-9]*$', ''), '^.*-', '')
           WHEN fi.internal_code LIKE '%::%' THEN split_part(fi.internal_code, '::', 2)
           ELSE regexp_replace(fi.internal_code, '-(RAW|FIN)[0-9]*$', '') END, ''), ''))
    INTO it_name, it_stage, it_cc FROM fabric_items fi WHERE fi.id = NEW.item_id;
  IF it_stage IS DISTINCT FROM 'RAW' AND coalesce(it_cc, '') <> '' THEN
    SELECT string_agg(DISTINCT lower(btrim(c4.code)), ', ') INTO tree_codes
      FROM fabric_categories c1
      JOIN fabric_categories c2 ON c2.parent_id = c1.id AND c2.is_active AND lower(btrim(c2.code)) = it_cc
      JOIN fabric_categories c3 ON c3.parent_id = c2.id AND c3.is_active AND lower(btrim(c3.name)) = nn
                               AND (c3.fabric_stage IS NULL OR c3.fabric_stage = 'FINISHED')
      JOIN fabric_categories c4 ON c4.parent_id = c3.id AND c4.is_active AND btrim(coalesce(c4.code, '')) <> ''
     WHERE c1.company_id = NEW.company_id AND lower(btrim(c1.name)) = lower(btrim(it_name));
    IF tree_codes IS NOT NULL
       AND (',' || replace(tree_codes, ' ', '') || ',') NOT LIKE '%,' || nc || ',%'
       AND NOT EXISTS (SELECT 1 FROM fabric_color_shades s WHERE s.company_id = NEW.company_id AND s.item_id = NEW.item_id AND s.name_norm = nn AND s.code_norm = nc) THEN
      RAISE EXCEPTION 'تعارض تصنيف: اللون «% / %» يخالف شجرة التصنيف لهذه الخامة (كود الشجرة: %). اختر اللون المعتمد من الشجرة، أو أضف درجة جديدة من إدارة التصنيفات، أو صحّح البيانات.', nn, nc, tree_codes USING ERRCODE = 'P0001',
        DETAIL = jsonb_build_object('kind','TREE','itemId',NEW.item_id,'colorId',NEW.color_id,'colorName',nn,'colorCode',nc,'treeCodes',tree_codes)::text;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TABLE IF NOT EXISTS entry_conflict_drafts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  user_id uuid,
  method text NOT NULL,
  path text NOT NULL,
  body jsonb,
  message text NOT NULL,
  conflict jsonb,
  note text,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','RESUBMITTING','RESOLVED','DISCARDED')),
  claimed_by uuid,
  claimed_at timestamptz,
  attempts int NOT NULL DEFAULT 0,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by uuid
);
CREATE INDEX IF NOT EXISTS idx_entry_conflict_drafts_company ON entry_conflict_drafts (company_id, status, created_at DESC);
