-- 278: (1) ربط حجز الباركود بالمسودة والتوب، (2) نسخة صف لمنع الحفظ فوق تعديل أحدث، (3) مسودات إدخال على الخادم.
-- لا يغيّر أي بيانات قائمة: أعمدة جديدة بقيم افتراضية فقط، وجدول جديد.

-- (1) الحجز يعرف مسودته والتوب الذي استُهلك به؛ لا يُعاد منحه أبداً (يبقى سجلاً حتى لو أُلغيت المسودة).
ALTER TABLE roll_barcode_reservations
  ADD COLUMN IF NOT EXISTS draft_id uuid,
  ADD COLUMN IF NOT EXISTS used_roll_id uuid,
  ADD COLUMN IF NOT EXISTS used_at timestamptz;

CREATE OR REPLACE FUNCTION mark_barcode_reservation_used() RETURNS trigger AS $$
BEGIN
  UPDATE roll_barcode_reservations
     SET used_roll_id = NEW.id, used_at = now()
   WHERE company_id = NEW.company_id AND barcode = NEW.barcode AND used_roll_id IS NULL;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_fabric_rolls_mark_barcode_used ON fabric_rolls;
CREATE TRIGGER trg_fabric_rolls_mark_barcode_used AFTER INSERT ON fabric_rolls
  FOR EACH ROW EXECUTE FUNCTION mark_barcode_reservation_used();

-- (2) نسخة الصف: ترتفع تلقائياً مع أي UPDATE فعلي على المستندات الرئيسية (إلا وسم «آخر معدِّل» نفسه).
CREATE OR REPLACE FUNCTION bump_row_version() RETURNS trigger AS $$
BEGIN
  IF current_setting('clotex.skip_bump', true) = 'on' THEN RETURN NEW; END IF;
  NEW.row_version := COALESCE(OLD.row_version, 0) + 1;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['sales_invoices','purchase_invoices','stock_reservations','external_jobs','customers','suppliers','customer_orders'] LOOP
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS row_version integer NOT NULL DEFAULT 1', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS last_modified_by uuid', t);
    EXECUTE format('ALTER TABLE %I ADD COLUMN IF NOT EXISTS last_modified_at timestamptz', t);
    EXECUTE format('DROP TRIGGER IF EXISTS trg_%s_bump_version ON %I', t, t);
    EXECUTE format('CREATE TRIGGER trg_%s_bump_version BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION bump_row_version()', t, t);
  END LOOP;
END $$;

-- (3) مسودات الإدخال: تُحفظ تلقائياً من الشاشة وتُستعاد من أي جهاز. لا تدخل المخزون ولا المحاسبة.
CREATE TABLE IF NOT EXISTS entry_drafts (
  id           uuid PRIMARY KEY,
  company_id   uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL,
  kind         text NOT NULL,
  title        text,
  payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
  roll_count   integer NOT NULL DEFAULT 0,
  version      integer NOT NULL DEFAULT 1,
  status       text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','COMPLETED','DISCARDED')),
  open_window  text,
  open_at      timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_entry_drafts_open ON entry_drafts (company_id, user_id, kind, status, updated_at DESC);
