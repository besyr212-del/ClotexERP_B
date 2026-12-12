-- حارس التصنيف v2: كود اللون التجاري الفعلي فقط يدخل في المقارنة.
-- «بلا كود» = فارغ أو 0 أو مطابق لاسم اللون (بقايا نسخ الاسم إلى الكود). لا تعديل لأي بيانات قائمة.
-- لون بلا كود تجاري مستخدم في الخامة + وصول لون بنفس الاسم بكود تجاري = تعارض يُحلّ بربط الكود من شاشة التصنيفات.
-- (الخام/0 معتمد وغير مشمول). عمليات التصنيف المسجلة تتجاوز عبر app.taxonomy_bulk كما في v1.
CREATE OR REPLACE FUNCTION fabric_rolls_classification_guard() RETURNS trigger AS $$
DECLARE
  nn text; nc text; found_name text; found_code text; found_nocode boolean;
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
         AND lower(btrim(coalesce(nullif(c.color_code, ''), nullif(c.supplier_color_code, ''), ''))) <> nc)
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
      nn, nc, found_name, found_code USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
