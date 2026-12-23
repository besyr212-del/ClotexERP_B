-- 305: إضافة خدمات بعد الاستلام من شاشة «مصنعيات بانتظار التسعير والفوترة»
-- (نطاق: مستند/خامة/ألوان/أتواب محددة، تكرار مقصود موثّق، خدمة يدوية، ربط الأتواب الفعلية،
-- سياسة معالجة الجزء المباع EXPENSE/COGS، وربط الفواتير التكميلية والتسويات بالأتواب).
-- إضافات فقط؛ لا تغيير ولا حذف لأي بيانات قائمة أو سجلات استلام أصلية.

-- 1) توسيع external_job_services لتوثيق الخدمات المضافة محاسبياً بعد الاستلام
ALTER TABLE external_job_services ADD COLUMN IF NOT EXISTS added_at_billing boolean NOT NULL DEFAULT false;
ALTER TABLE external_job_services ADD COLUMN IF NOT EXISTS added_by uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE external_job_services ADD COLUMN IF NOT EXISTS added_at timestamptz;
ALTER TABLE external_job_services ADD COLUMN IF NOT EXISTS billing_request_id uuid;
ALTER TABLE external_job_services ADD COLUMN IF NOT EXISTS is_manual_service boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS uq_ext_job_svc_billing_req
  ON external_job_services(company_id, billing_request_id)
  WHERE billing_request_id IS NOT NULL;

-- توسيع نطاق الخدمة على مستوى external_job_services لدعم اختيار الألوان أيضاً
ALTER TABLE external_job_services DROP CONSTRAINT IF EXISTS external_job_services_scope_chk;
ALTER TABLE external_job_services ADD CONSTRAINT external_job_services_scope_chk
  CHECK (scope_type IN ('JOB','ITEM','COLOR','ROLLS'));

-- 2) توسيع بنود الفوترة external_service_billing_lines
ALTER TABLE external_service_billing_lines ADD COLUMN IF NOT EXISTS origin text NOT NULL DEFAULT 'RECEIPT';
ALTER TABLE external_service_billing_lines DROP CONSTRAINT IF EXISTS ext_billing_lines_origin_chk;
ALTER TABLE external_service_billing_lines ADD CONSTRAINT ext_billing_lines_origin_chk
  CHECK (origin IN ('RECEIPT','BILLING_ADDED'));
ALTER TABLE external_service_billing_lines ADD COLUMN IF NOT EXISTS scope_type text NOT NULL DEFAULT 'DOC';
ALTER TABLE external_service_billing_lines DROP CONSTRAINT IF EXISTS ext_billing_lines_scope_chk;
ALTER TABLE external_service_billing_lines ADD CONSTRAINT ext_billing_lines_scope_chk
  CHECK (scope_type IN ('DOC','ITEM','COLOR','ROLLS'));
ALTER TABLE external_service_billing_lines ADD COLUMN IF NOT EXISTS scope_item_ids uuid[];
ALTER TABLE external_service_billing_lines ADD COLUMN IF NOT EXISTS scope_color_ids uuid[];
ALTER TABLE external_service_billing_lines ADD COLUMN IF NOT EXISTS roll_count_selected integer;
ALTER TABLE external_service_billing_lines ADD COLUMN IF NOT EXISTS is_manual_service boolean NOT NULL DEFAULT false;
ALTER TABLE external_service_billing_lines ADD COLUMN IF NOT EXISTS added_reason text;
ALTER TABLE external_service_billing_lines ADD COLUMN IF NOT EXISTS added_by uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE external_service_billing_lines ADD COLUMN IF NOT EXISTS added_at timestamptz;
ALTER TABLE external_service_billing_lines ADD COLUMN IF NOT EXISTS billing_request_id uuid;
ALTER TABLE external_service_billing_lines ADD COLUMN IF NOT EXISTS duplicate_confirmed boolean NOT NULL DEFAULT false;
ALTER TABLE external_service_billing_lines ADD COLUMN IF NOT EXISTS duplicate_of_line_ids uuid[];
ALTER TABLE external_service_billing_lines ADD COLUMN IF NOT EXISTS sold_cost_policy text;
ALTER TABLE external_service_billing_lines DROP CONSTRAINT IF EXISTS ext_billing_lines_sold_policy_chk;
ALTER TABLE external_service_billing_lines ADD CONSTRAINT ext_billing_lines_sold_policy_chk
  CHECK (sold_cost_policy IS NULL OR sold_cost_policy IN ('EXPENSE','COGS'));

CREATE UNIQUE INDEX IF NOT EXISTS uq_ext_billing_line_req
  ON external_service_billing_lines(company_id, billing_request_id)
  WHERE billing_request_id IS NOT NULL;

-- 3) ربط الخدمة المضافة بالأَتواب الراجعة الفعلية التي شملتها (لا يمسّ external_job_return_line_services ولا إرسالية الاستلام)
CREATE TABLE IF NOT EXISTS external_service_billing_rolls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  billing_line_id uuid NOT NULL REFERENCES external_service_billing_lines(id) ON DELETE CASCADE,
  return_line_id uuid REFERENCES external_job_return_lines(id) ON DELETE SET NULL,
  roll_id uuid NOT NULL REFERENCES fabric_rolls(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (billing_line_id, roll_id)
);
CREATE INDEX IF NOT EXISTS idx_ext_billing_rolls_roll ON external_service_billing_rolls(company_id, roll_id);
CREATE INDEX IF NOT EXISTS idx_ext_billing_rolls_line ON external_service_billing_rolls(company_id, billing_line_id);

-- 4) تتبع سياسة الجزء المباع وحصة COGS ورقم التسوية في تحميل التكلفة على الأتواب
ALTER TABLE external_service_cost_loads ADD COLUMN IF NOT EXISTS cogs_amount numeric(18,4) NOT NULL DEFAULT 0;
ALTER TABLE external_service_cost_loads ADD COLUMN IF NOT EXISTS sold_policy text;
ALTER TABLE external_service_cost_loads DROP CONSTRAINT IF EXISTS ext_cost_loads_sold_policy_chk;
ALTER TABLE external_service_cost_loads ADD CONSTRAINT ext_cost_loads_sold_policy_chk
  CHECK (sold_policy IS NULL OR sold_policy IN ('EXPENSE','COGS'));
ALTER TABLE external_service_cost_loads ADD COLUMN IF NOT EXISTS created_in_revision_id uuid REFERENCES external_service_invoice_revisions(id);

-- 5) ربط الفواتير التكميلية بالمستند الأصلي / الفاتورة الأصلية
ALTER TABLE external_service_invoices ADD COLUMN IF NOT EXISTS parent_invoice_id uuid REFERENCES external_service_invoices(id);
ALTER TABLE external_service_invoices ADD COLUMN IF NOT EXISTS supplemental_for_job_id uuid REFERENCES external_jobs(id);
ALTER TABLE external_service_invoices ADD COLUMN IF NOT EXISTS supplemental_for_batch_id uuid REFERENCES external_job_return_batches(id);
CREATE INDEX IF NOT EXISTS idx_ext_service_inv_parent ON external_service_invoices(company_id, parent_invoice_id) WHERE parent_invoice_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ext_service_inv_supp_job ON external_service_invoices(company_id, supplemental_for_job_id) WHERE supplemental_for_job_id IS NOT NULL;
