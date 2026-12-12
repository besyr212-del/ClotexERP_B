-- 260: مساحات عمل العينات — إنهاء المهمة والإرسال بإجراء واحد، دراسات التكلفة والتسعير، قرارات العملاء.
-- إضافي فقط: لا يحذف ولا يغيّر بيانات قائمة، ولا ينشئ حركات مالية أو مخزنية.

-- حالة «دراسة منتهية» لعينة غرضها دراسة فنية فقط (لا تسعير ولا تجربة)
ALTER TABLE sample_requests DROP CONSTRAINT IF EXISTS sample_requests_status_check;
ALTER TABLE sample_requests ADD CONSTRAINT sample_requests_status_check CHECK (status IN ('DRAFT','REGISTERED','TECH_REVIEW','COSTING','QUOTED','TRIAL','QC',
  'AWAITING_DECISION','APPROVED','REVISION_REQUESTED','REJECTED','NO_RESPONSE','CONVERTED','ARCHIVED','COMPLETED'));
ALTER TABLE sample_requests ADD COLUMN IF NOT EXISTS priority text NOT NULL DEFAULT 'NORMAL';
ALTER TABLE sample_requests DROP CONSTRAINT IF EXISTS sample_requests_priority_check;
ALTER TABLE sample_requests ADD CONSTRAINT sample_requests_priority_check CHECK (priority IN ('LOW','NORMAL','HIGH','URGENT'));

-- المهام: ربط بالإصدار/التفرع، وأولوية، وبيانات الإنجاز والإرجاع
ALTER TABLE sample_tasks ADD COLUMN IF NOT EXISTS branch_id uuid REFERENCES sample_branches(id);
ALTER TABLE sample_tasks ADD COLUMN IF NOT EXISTS version_id uuid REFERENCES sample_versions(id);
ALTER TABLE sample_tasks ADD COLUMN IF NOT EXISTS priority text NOT NULL DEFAULT 'NORMAL';
ALTER TABLE sample_tasks ADD COLUMN IF NOT EXISTS department text;
ALTER TABLE sample_tasks ADD COLUMN IF NOT EXISTS completed_by_user_id uuid;
ALTER TABLE sample_tasks ADD COLUMN IF NOT EXISTS completion_note text;
ALTER TABLE sample_tasks ADD COLUMN IF NOT EXISTS return_reason text;
ALTER TABLE sample_tasks ADD COLUMN IF NOT EXISTS source_task_id uuid;
-- مهمة مفتوحة واحدة لكل (عينة، مرحلة، تفرع): يمنع تكرار المهام عند الضغط المتكرر.
-- لا يُتجاوز القيد بصمت: عند وجود مهام مفتوحة مكررة يفشل الترحيل كاملاً (يُلغى بالكامل) برسالة تسرد السجلات المتعارضة،
-- ويُعالَج التعارض قبل إعادة التشغيل بالأداة المسجِّلة: npm run samples:tasks-dup-report (قراءة فقط) ثم
-- npm run samples:tasks-dup-fix -- --apply (تحتفظ بالأقدم وتُحوّل المكررات إلى «غير مطلوبة» مع سجل كامل، بلا حذف).
DO $$
DECLARE dup_report text; dup_count integer;
BEGIN
  SELECT count(*), string_agg(format('عينة %s / مرحلة %s / %s مهام مفتوحة', sample_id, stage, c), E'\n')
    INTO dup_count, dup_report
    FROM (SELECT sample_id, stage, count(*) c FROM sample_tasks WHERE state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION','ON_HOLD')
           GROUP BY sample_id, stage, COALESCE(branch_id,'00000000-0000-0000-0000-000000000000'::uuid) HAVING count(*) > 1 LIMIT 50) d;
  IF dup_count > 0 THEN
    RAISE EXCEPTION E'الترحيل 260 متوقف: توجد مهام عينات مفتوحة مكررة (% مجموعة أو أكثر) تمنع إنشاء قيد المنع. لم يُغيَّر شيء.\n%\nشغّل تقرير الفحص ثم المعالجة الآمنة قبل إعادة الترحيل.', dup_count, dup_report;
  END IF;
  CREATE UNIQUE INDEX IF NOT EXISTS sample_tasks_open_uq ON sample_tasks(sample_id, stage, COALESCE(branch_id,'00000000-0000-0000-0000-000000000000'::uuid))
    WHERE state IN ('PENDING_RECEIPT','IN_PROGRESS','NEEDS_REVISION','ON_HOLD');
  IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE tablename = 'sample_tasks' AND indexname = 'sample_tasks_open_uq') THEN
    RAISE EXCEPTION 'تعذر التحقق من وجود قيد sample_tasks_open_uq بعد إنشائه';
  END IF;
END $$;

-- دراسات التكلفة والتسعير: أكثر من دراسة لنفس الإصدار الفني؛ القديمة المعتمدة لا تُستبدل.
CREATE TABLE IF NOT EXISTS sample_pricing_studies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  sample_id uuid NOT NULL REFERENCES sample_requests(id),
  version_id uuid NOT NULL REFERENCES sample_versions(id),
  branch_id uuid REFERENCES sample_branches(id),
  study_no integer NOT NULL,
  state text NOT NULL DEFAULT 'DRAFT' CHECK (state IN ('DRAFT','APPROVED','RETURNED')),
  cost_basis text NOT NULL DEFAULT 'FINISHED' CHECK (cost_basis IN ('RAW','FINISHED')),
  cost_amount numeric(14,4),
  cost_currency text,
  sell_currency text,
  fx_rate numeric(18,8),
  pricing_method text NOT NULL DEFAULT 'MARKUP' CHECK (pricing_method IN ('MARKUP','MARGIN','MANUAL')),
  markup_pct numeric(10,4),
  margin_pct numeric(10,4),
  sell_price numeric(14,4),
  profit_amount numeric(14,4),
  effective_markup_pct numeric(10,4),
  effective_margin_pct numeric(10,4),
  notes text,
  reprice_reason text,
  previous_study_id uuid REFERENCES sample_pricing_studies(id),
  below_cost_confirmed boolean NOT NULL DEFAULT false,
  return_note text,
  created_by_user_id uuid,
  approved_by_user_id uuid,
  approved_at timestamptz,
  returned_by_user_id uuid,
  returned_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (sample_id, study_no),
  CHECK (cost_amount IS NULL OR cost_amount >= 0),
  CHECK (sell_price IS NULL OR sell_price >= 0)
);
CREATE INDEX IF NOT EXISTS sample_pricing_studies_sample ON sample_pricing_studies(company_id, sample_id, state);

-- قرارات العملاء: سجل لكل عينة أو تفرع؛ لا تغيّر الاعتماد الفني ولا تنشئ طلبية.
CREATE TABLE IF NOT EXISTS sample_customer_decisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  sample_id uuid NOT NULL REFERENCES sample_requests(id),
  branch_id uuid REFERENCES sample_branches(id),
  decision text NOT NULL CHECK (decision IN ('AWAITING_SEND','SENT','AWAITING_DECISION','SAMPLE_APPROVED','PRICE_APPROVED','REVISION_REQUESTED','SAMPLE_REJECTED','PRICE_REJECTED','NO_RESPONSE','ORDER_CONFIRMED')),
  note text,
  next_follow_up date,
  user_id uuid,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS sample_customer_decisions_sample ON sample_customer_decisions(company_id, sample_id, created_at DESC);

-- صلاحيات جديدة (تُمنح للمدير ومدير العمليات افتراضياً، كصلاحية التكلفة القائمة)
INSERT INTO permissions (code, name, category) VALUES
  ('samples.cost_edit', 'إدخال وتعديل تكلفة وسعر العينات', 'samples'),
  ('samples.cost_approve', 'اعتماد تكلفة وسعر بيع العينات', 'samples'),
  ('samples.history', 'الاطلاع على تاريخ التكلفة والأسعار', 'samples'),
  ('samples.tech_view', 'عرض مساحة المكتب الفني للعينات', 'samples'),
  ('samples.tech_approve', 'إنهاء واعتماد الدراسة الفنية للعينات', 'samples'),
  ('samples.execute', 'مساحة التنفيذ والتطوير للعينات', 'samples')
ON CONFLICT (code) DO NOTHING;
INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id FROM roles r CROSS JOIN permissions p WHERE r.code IN ('admin','manager') AND p.code IN ('samples.tech_view','samples.cost_edit','samples.cost_approve','samples.history','samples.tech_approve','samples.execute') ON CONFLICT DO NOTHING;
