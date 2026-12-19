-- 293: مطابقة الكارتيلات مع المخزون والشجرة (فرع مصر): درجات اللون المعتمدة، حالة مراجعة كل كارتيلة، وسجل قرارات المطابقة (قابل للتراجع).
-- لا يعدّل أي بيانات موجودة. الدرجات المتعددة بكودين لا تُسمح إلا بقرار صريح (fabric_color_shades).
CREATE TABLE IF NOT EXISTS fabric_color_shades (
  company_id uuid NOT NULL,
  item_id uuid NOT NULL,
  name_norm text NOT NULL,
  code_norm text NOT NULL,
  reason text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, item_id, name_norm, code_norm)
);

CREATE TABLE IF NOT EXISTS cartela_stock_reviews (
  cartela_id uuid PRIMARY KEY REFERENCES cartela_labels(id) ON DELETE CASCADE,
  company_id uuid NOT NULL,
  approved boolean NOT NULL DEFAULT false,
  approved_keys jsonb NOT NULL DEFAULT '[]'::jsonb,
  approved_by uuid,
  approved_at timestamptz,
  last_reviewed_by uuid,
  last_reviewed_at timestamptz
);

CREATE TABLE IF NOT EXISTS cartela_reconcile_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  cartela_id uuid NOT NULL REFERENCES cartela_labels(id) ON DELETE CASCADE,
  action text NOT NULL,
  color_key text,
  note text,
  reason text,
  user_id uuid,
  before_state jsonb,
  after_state jsonb,
  taxonomy_operation_id uuid,
  status text NOT NULL DEFAULT 'APPLIED' CHECK (status IN ('APPLIED','UNDONE','DEFERRED','CLEARED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  undone_at timestamptz,
  undone_by uuid
);
CREATE INDEX IF NOT EXISTS idx_cartela_reconcile_actions_cartela ON cartela_reconcile_actions (cartela_id, created_at DESC);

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
      nn, nc, found_name, found_code USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
