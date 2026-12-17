-- 283: أرصدة الإجازات المستوردة + الراحة الأسبوعية (مبنية فوق leave_balance_adjustments والحضور الحالي، لا نظام موازٍ)

-- يوم الراحة الأسبوعية: افتراضي للشركة/الفرع (0=الأحد … 5=الجمعة … 6=السبت، بصيغة JS getUTCDay) + استثناء لكل موظف.
ALTER TABLE hr_settings ADD COLUMN IF NOT EXISTS default_weekly_rest_day smallint CHECK (default_weekly_rest_day BETWEEN 0 AND 6);
ALTER TABLE payroll_employees ADD COLUMN IF NOT EXISTS weekly_rest_day smallint CHECK (weekly_rest_day BETWEEN -1 AND 6);
COMMENT ON COLUMN payroll_employees.weekly_rest_day IS 'NULL = افتراضي الفرع؛ -1 = لا راحة أسبوعية ثابتة؛ 0..6 = يوم الراحة (0 الأحد، 5 الجمعة)';

-- فرع مصر: الجمعة راحة أسبوعية افتراضياً (إعداد فقط؛ لا يعدّل أي سجل حضور أو مسير قائم)
INSERT INTO hr_settings (company_id, require_review, default_weekly_rest_day)
SELECT c.id, false, 5 FROM companies c WHERE c.name LIKE '%مصر%'
ON CONFLICT (company_id) DO UPDATE SET default_weekly_rest_day = COALESCE(hr_settings.default_weekly_rest_day, 5);

CREATE TABLE IF NOT EXISTS leave_balance_import_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  year int NOT NULL,
  file_name text,
  history_through date NOT NULL,           -- الحركات المستوردة تغطي حتى هذا التاريخ؛ الحضور بعده يُحتسب من النظام
  rows_total int NOT NULL DEFAULT 0,
  rows_imported int NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','ROLLED_BACK')),
  approval_date date,
  note text,
  created_by_user_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  approved_by_user_id uuid REFERENCES users(id),
  approved_at timestamptz,
  rolled_back_by_user_id uuid REFERENCES users(id),
  rolled_back_at timestamptz,
  rollback_reason text
);

CREATE TABLE IF NOT EXISTS employee_leave_balances (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  employee_id uuid NOT NULL REFERENCES payroll_employees(id),
  year int NOT NULL,
  carried_annual numeric(7,2) NOT NULL DEFAULT 0,
  entitlement_annual numeric(7,2) NOT NULL DEFAULT 0,
  entitlement_casual numeric(7,2) NOT NULL DEFAULT 0,
  -- {"1":{"a":2,"c":0},…,"12":{…}} مستخدم سنوية/عارضة لكل شهر (شهر وسنة فقط — لا تواريخ أيام)
  monthly_used jsonb NOT NULL DEFAULT '{}'::jsonb,
  declared_remaining numeric(7,2),          -- الرصيد النهائي المكتوب بالملف (للمقارنة فقط)
  history_through date NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','ROLLED_BACK')),
  source text NOT NULL DEFAULT 'IMPORT' CHECK (source IN ('IMPORT','MANUAL','CARRY_FORWARD')),
  batch_id uuid REFERENCES leave_balance_import_batches(id),
  discrepancy_note text,
  approval_date date,
  created_by_user_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  approved_by_user_id uuid REFERENCES users(id),
  approved_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- منع إعادة الاستيراد لنفس الموظف والسنة (إلا بعد التراجع عن الدفعة)
CREATE UNIQUE INDEX IF NOT EXISTS uq_employee_leave_balances_active ON employee_leave_balances (company_id, employee_id, year) WHERE status <> 'ROLLED_BACK';
CREATE INDEX IF NOT EXISTS idx_employee_leave_balances_batch ON employee_leave_balances (batch_id);

CREATE TABLE IF NOT EXISTS leave_balance_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  employee_id uuid REFERENCES payroll_employees(id),
  year int,
  action text NOT NULL,          -- IMPORT / APPROVE / EDIT / ROLLBACK / CARRY_FORWARD
  batch_id uuid REFERENCES leave_balance_import_batches(id),
  previous_balance numeric(7,2),
  new_balance numeric(7,2),
  reason text,
  user_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_leave_balance_audit_emp ON leave_balance_audit (company_id, employee_id, year);
