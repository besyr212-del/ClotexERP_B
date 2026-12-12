-- 261: التصنيع المباشر لخامة جديدة، الكمية غير الموزعة على الألوان، ترتيب مراحل العينة المرن، إعادة استخدام الدراسة الفنية.
-- إضافي فقط: لا يحذف ولا يعدّل بيانات قائمة، ولا ينشئ حركات مخزنية أو مالية أو أوامر إنتاج.

-- ترتيب مراحل العينة اختياري: الافتراضي (فني ← تجربة ← تكلفة) ويمكن تغييره قبل بدء المرحلة (مثلاً تسعير قبل التجربة)
ALTER TABLE sample_requests ADD COLUMN IF NOT EXISTS stage_order text[];

-- إعادة استخدام دراسة فنية سابقة: نسخة مستقلة تحتفظ بمرجع المصدر ولا تعدّل الأصل
ALTER TABLE sample_versions ADD COLUMN IF NOT EXISTS copied_from_version_id uuid REFERENCES sample_versions(id);

-- الكمية غير الموزعة على الألوان: سطر مرئي بالطلبية لا يمثل لوناً فعلياً ولا يُنشئ لوناً بشجرة التصنيفات
ALTER TABLE customer_order_lines ADD COLUMN IF NOT EXISTS is_undistributed boolean NOT NULL DEFAULT false;
ALTER TABLE customer_order_lines DROP CONSTRAINT IF EXISTS customer_order_lines_undistributed_no_color;
ALTER TABLE customer_order_lines ADD CONSTRAINT customer_order_lines_undistributed_no_color
  CHECK (NOT is_undistributed OR (btrim(color_name) = '' AND btrim(color_code) = '')) NOT VALID;

-- منع الحجز لصالح كمية غير موزعة (يجب تخصيصها للون فعلي أولاً)
CREATE OR REPLACE FUNCTION guard_undistributed_reservation() RETURNS trigger AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM customer_order_lines l WHERE l.id = NEW.reference_id AND l.is_undistributed) THEN
    RAISE EXCEPTION 'لا يمكن حجز أتواب لكمية غير موزعة على الألوان؛ وزّعها على لون فعلي أولاً' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_guard_undistributed_reservation ON inventory_roll_reservations;
CREATE TRIGGER trg_guard_undistributed_reservation BEFORE INSERT ON inventory_roll_reservations
  FOR EACH ROW EXECUTE FUNCTION guard_undistributed_reservation();

-- منع التسليم/الفوترة لصالح كمية غير موزعة
CREATE OR REPLACE FUNCTION guard_undistributed_delivery() RETURNS trigger AS $$
BEGIN
  IF NEW.customer_order_line_id IS NOT NULL
     AND EXISTS (SELECT 1 FROM customer_order_lines l WHERE l.id = NEW.customer_order_line_id AND l.is_undistributed) THEN
    RAISE EXCEPTION 'لا يمكن إصدار تسليم أو فاتورة لكمية غير موزعة على الألوان؛ وزّعها على لون فعلي أولاً' USING ERRCODE = 'P0001';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_guard_undistributed_delivery ON sales_invoice_lines;
CREATE TRIGGER trg_guard_undistributed_delivery BEFORE INSERT OR UPDATE OF customer_order_line_id ON sales_invoice_lines
  FOR EACH ROW EXECUTE FUNCTION guard_undistributed_delivery();

-- أوامر التصنيع المباشر لخامة جديدة: متابعة إدارية فقط (بلا أوامر إنتاج ولا خصم خيوط ولا حركات مخزنية أو مالية)
CREATE TABLE IF NOT EXISTS direct_mfg_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  seq integer NOT NULL,
  order_no text NOT NULL,
  customer_id uuid REFERENCES customers(id),
  prospect_name text,
  material_name text NOT NULL,
  description text,
  spec jsonb NOT NULL DEFAULT '{}'::jsonb,
  total_qty numeric(14,3) NOT NULL CHECK (total_qty > 0),
  unit_type text NOT NULL DEFAULT 'meter' CHECK (unit_type IN ('meter','yard','kg')),
  colors jsonb NOT NULL DEFAULT '[]'::jsonb,
  route text[] NOT NULL,
  status text NOT NULL CHECK (status IN ('AWAITING_TECH','AWAITING_MFG','WEAVING','AWAITING_FINISHING','FINISHING','AWAITING_QC_RECEIPT','READY_IN_STOCK','ON_HOLD','CANCELLED','RETURNED_FOR_EDIT')),
  resume_status text,
  status_reason text,
  priority text NOT NULL DEFAULT 'NORMAL' CHECK (priority IN ('LOW','NORMAL','HIGH','URGENT')),
  expected_ready_date date,
  delivery_date date,
  sales_user_id uuid,
  tech_user_id uuid,
  mfg_user_id uuid,
  sample_id uuid REFERENCES sample_requests(id),
  customer_order_id uuid REFERENCES customer_orders(id),
  customer_order_line_id uuid REFERENCES customer_order_lines(id),
  fabric_item_id uuid REFERENCES fabric_items(id),
  receipt_confirmed_at timestamptz,
  receipt_confirmed_by uuid,
  notes text,
  created_by_user_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (company_id, seq),
  CHECK (customer_id IS NOT NULL OR btrim(coalesce(prospect_name,'')) <> '')
);
CREATE INDEX IF NOT EXISTS direct_mfg_orders_status ON direct_mfg_orders(company_id, status);

CREATE TABLE IF NOT EXISTS direct_mfg_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  order_id uuid NOT NULL REFERENCES direct_mfg_orders(id),
  event_type text NOT NULL,
  from_status text,
  to_status text,
  note text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  user_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS direct_mfg_events_order ON direct_mfg_events(company_id, order_id, created_at);

-- صلاحيات مستقلة قابلة للمنح والمنع
INSERT INTO permissions (code, name, category) VALUES
  ('directmfg.view', 'عرض التصنيع المباشر', 'directmfg'),
  ('directmfg.register', 'تسجيل ومتابعة طلبيات التصنيع المباشر (المبيعات والمرش)', 'directmfg'),
  ('directmfg.tech', 'تحديد مواصفات التصنيع المباشر (المكتب الفني)', 'directmfg'),
  ('directmfg.progress', 'تحديث مراحل التصنيع والجاهزية المتوقعة', 'directmfg'),
  ('directmfg.receive', 'تأكيد الاستلام الفعلي (المخزن)', 'directmfg'),
  ('directmfg.manage', 'الإشراف وإعادة التعيين والتدخل (المدير العام)', 'directmfg'),
  ('orders.distribute_colors', 'توزيع الكميات غير الموزعة على الألوان', 'orders'),
  ('samples.library', 'مكتبة العينات وإعادة استخدام الدراسات الفنية', 'samples')
ON CONFLICT (code) DO NOTHING;
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r CROSS JOIN permissions p
 WHERE r.code IN ('admin','manager') AND p.code IN ('directmfg.view','directmfg.register','directmfg.tech','directmfg.progress','directmfg.receive','directmfg.manage','orders.distribute_colors','samples.library')
ON CONFLICT DO NOTHING;
