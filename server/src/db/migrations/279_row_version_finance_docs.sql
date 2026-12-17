-- 279: نسخة الصف (منع الحفظ فوق تعديل أحدث) للسندات والشيكات والمصاريف التشغيلية. إضافي فقط؛ تستعمل دالة 278.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['vouchers','checks','operating_expenses'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS row_version integer NOT NULL DEFAULT 1', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS last_modified_by uuid', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS last_modified_at timestamptz', t);
    EXECUTE format('DROP TRIGGER IF EXISTS trg_%s_bump_version ON %I', t, t);
    EXECUTE format('CREATE TRIGGER trg_%s_bump_version BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION bump_row_version()', t, t);
  END LOOP;
END $$;
