-- حفظ مراجعات اعتماد فوترة المصنعيات في قاعدة البيانات (بدل المتصفح): مرتبطة بالمستند، تُظهر من أكّد ومتى ولماذا.
-- fingerprint: يتغير عند تغيّر ما رُوجع (حالة الفوترة السابقة / الأرصدة الافتتاحية للمورد) فتسقط الصلاحية ويُطلب التأكيد ثانية.
CREATE TABLE IF NOT EXISTS external_billing_acks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL,
  job_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('UNKNOWN_BILLING','OPENING_BALANCE')),
  fingerprint text NOT NULL,
  reason text,
  acknowledged_by uuid,
  acknowledged_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS external_billing_acks_job_idx ON external_billing_acks (company_id, job_id, kind, acknowledged_at DESC);
