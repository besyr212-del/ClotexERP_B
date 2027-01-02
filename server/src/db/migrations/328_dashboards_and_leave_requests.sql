-- C-107 وC-108: اختيار الشكل الجديد أو القديم لكل شاشة، وطلب الإجازة بموافقة المدير. إضافي، ولا يعدّل أي صف موجود.

-- C-107: القيم الحالية (owner, branch) كما هي، ومعها الجديدة. ui_accountant وui_pricing وui_landing للدفعة التالية.
ALTER TABLE dashboard_preferences DROP CONSTRAINT IF EXISTS dashboard_preferences_scope_check;
ALTER TABLE dashboard_preferences ADD CONSTRAINT dashboard_preferences_scope_check CHECK (scope IN (
  'owner', 'branch', 'ui_home', 'ui_hr', 'ui_warehouse', 'ui_accountant', 'ui_pricing', 'ui_landing'
));

-- C-108
CREATE TABLE IF NOT EXISTS hr_leave_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES payroll_employees(id) ON DELETE CASCADE,
  leave_type text NOT NULL CHECK (leave_type IN ('ANNUAL', 'CASUAL', 'SICK', 'MARRIAGE', 'PERMITTED_ABSENCE', 'COMP_LEAVE', 'MISSION_LEAVE')),
  date_from date NOT NULL,
  date_to date NOT NULL,
  reason text,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED')),
  requested_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  -- القرار: موافقة أو رفض
  decided_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  decided_at timestamptz,
  reject_reason text,
  -- سبب الموافقة مع نقص الرصيد، أو قبل تاريخ إتاحة السنوية
  override_reason text,
  cancelled_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  cancelled_at timestamptz,
  cancel_reason text,
  CHECK (date_from <= date_to),
  CHECK (status <> 'REJECTED' OR reject_reason IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_hr_leave_requests_status ON hr_leave_requests(company_id, status, requested_at);
CREATE INDEX IF NOT EXISTS idx_hr_leave_requests_employee ON hr_leave_requests(company_id, employee_id, date_from, date_to);

-- الطلب الذي كتب حالة هذا اليوم. يُفرَّغ إذا غيّر الحالة طريق آخر، فلا يمسها إلغاء الطلب.
ALTER TABLE attendance_daily_records ADD COLUMN IF NOT EXISTS leave_request_id uuid REFERENCES hr_leave_requests(id) ON DELETE SET NULL;

-- كل يوم كتبته الموافقة: السجل قبلها (فارغ = لم يكن لليوم سجل) وبعدها، ليعود كما كان عند الإلغاء.
CREATE TABLE IF NOT EXISTS hr_leave_request_days (
  request_id uuid NOT NULL REFERENCES hr_leave_requests(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  attendance_date date NOT NULL,
  before_record jsonb,
  after_record jsonb NOT NULL,
  PRIMARY KEY (request_id, attendance_date)
);
