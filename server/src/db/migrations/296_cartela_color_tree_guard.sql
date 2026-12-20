-- حارس تعارض ألوان الكارتيلات مع شجرة التصنيفات (نفس منطق 294/295 للأتواب).
-- يُرفض إدراج/تعديل لون كارتيلة مرتبطة بخامة (fabric_item_id) إذا كان اسمه موجوداً بالشجرة لهذه الخامة/الدسان
-- بأكواد مختلفة عن كوده، ما لم يوجد قرار درجة صريح (fabric_color_shades) أو فُعّل app.taxonomy_bulk (مزامنة/استعادة الشجرة).
-- لا يُعدَّل أي صف قائم: الحارس يفحص الإدراج الجديد وتعديل الاسم/الكود فقط.

CREATE OR REPLACE FUNCTION cartela_label_colors_tree_guard() RETURNS trigger AS $$
DECLARE
  nn text; nc text; v_item uuid; it_name text; it_cc text; it_stage text; tree_codes text;
BEGIN
  IF coalesce(current_setting('app.taxonomy_bulk', true), '') = 'on' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE'
     AND NEW.name_ar IS NOT DISTINCT FROM OLD.name_ar AND NEW.name_tr IS NOT DISTINCT FROM OLD.name_tr
     AND NEW.color_code IS NOT DISTINCT FROM OLD.color_code THEN
    RETURN NEW;
  END IF;
  nn := lower(btrim(coalesce(nullif(NEW.name_ar, ''), NEW.name_tr, '')));
  nc := lower(btrim(coalesce(NEW.color_code, '')));
  IF nn = '' OR nc IN ('', '0') OR nc = nn OR nn = 'خام' THEN RETURN NEW; END IF;
  SELECT l.fabric_item_id INTO v_item FROM cartela_labels l WHERE l.id = NEW.cartela_label_id;
  IF v_item IS NULL THEN RETURN NEW; END IF; -- كارتيلة خارجية غير مرتبطة: بياناتها التجارية كما هي
  SELECT fi.name, fi.fabric_stage,
         lower(COALESCE(NULLIF(btrim(fi.supplier_code), ''), NULLIF(CASE
           WHEN regexp_replace(fi.internal_code, '-(RAW|FIN)[0-9]*$', '') ~* '^(IMP-AUTO-|AUTO-)' THEN ''
           WHEN regexp_replace(fi.internal_code, '-(RAW|FIN)[0-9]*$', '') ~* '^IMP-.+-[^-]+$' THEN regexp_replace(regexp_replace(fi.internal_code, '-(RAW|FIN)[0-9]*$', ''), '^.*-', '')
           WHEN fi.internal_code LIKE '%::%' THEN split_part(fi.internal_code, '::', 2)
           ELSE regexp_replace(fi.internal_code, '-(RAW|FIN)[0-9]*$', '') END, ''), ''))
    INTO it_name, it_stage, it_cc FROM fabric_items fi WHERE fi.id = v_item;
  IF it_stage IS NOT DISTINCT FROM 'RAW' OR coalesce(it_cc, '') = '' THEN RETURN NEW; END IF;
  SELECT string_agg(DISTINCT lower(btrim(c4.code)), ', ') INTO tree_codes
    FROM fabric_categories c1
    JOIN fabric_categories c2 ON c2.parent_id = c1.id AND c2.is_active AND lower(btrim(c2.code)) = it_cc
    JOIN fabric_categories c3 ON c3.parent_id = c2.id AND c3.is_active AND lower(btrim(c3.name)) = nn
                             AND (c3.fabric_stage IS NULL OR c3.fabric_stage = 'FINISHED')
    JOIN fabric_categories c4 ON c4.parent_id = c3.id AND c4.is_active AND btrim(coalesce(c4.code, '')) <> ''
   WHERE c1.company_id = NEW.company_id AND lower(btrim(c1.name)) = lower(btrim(it_name));
  IF tree_codes IS NOT NULL
     AND (',' || replace(tree_codes, ' ', '') || ',') NOT LIKE '%,' || nc || ',%'
     AND NOT EXISTS (SELECT 1 FROM fabric_color_shades s WHERE s.company_id = NEW.company_id AND s.item_id = v_item AND s.name_norm = nn AND s.code_norm = nc) THEN
    RAISE EXCEPTION 'تعارض تصنيف: لون الكارتيلة «% / %» يخالف شجرة التصنيف لهذه الخامة (كود الشجرة: %). اختر اللون المعتمد من الشجرة، أو أضف درجة جديدة بقرار صريح.',
      nn, nc, tree_codes USING ERRCODE = 'P0001',
      DETAIL = jsonb_build_object('kind','TREE','itemId',v_item,'cartelaId',NEW.cartela_label_id,'colorName',nn,'colorCode',nc,'treeCodes',tree_codes)::text;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_cartela_label_colors_tree_guard ON cartela_label_colors;
CREATE TRIGGER trg_cartela_label_colors_tree_guard
  BEFORE INSERT OR UPDATE OF name_ar, name_tr, color_code ON cartela_label_colors
  FOR EACH ROW EXECUTE FUNCTION cartela_label_colors_tree_guard();
