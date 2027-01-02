-- C-099 إلى C-106: قواعد رواتب فرع مصر. كل شيء هنا إضافي ومطفأ: أعمدة تقبل الفراغ أو لها قيمة افتراضية، وجداول جديدة فارغة.
-- لا يُعدَّل أي صف موجود. الاستثناء الوحيد: إعادة إنشاء قيد أنواع بنود الراتب بقائمته الحالية كاملة ومعها البنود الجديدة.

-- ───── إعدادات لكل شركة ─────
-- القواعد بتاريخ سريان: آخر صف شهره ليس بعد شهر الراتب هو الساري. بلا صف = كل القواعد مطفأة.
-- تغيير قاعدة لاحقاً صف جديد من شهر جديد، فلا يتغير حساب الأشهر السابقة.
CREATE TABLE IF NOT EXISTS hr_payroll_rules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  effective_from date NOT NULL CHECK (EXTRACT(DAY FROM effective_from) = 1),
  late_enabled boolean NOT NULL DEFAULT false,
  late_grace_minutes integer NOT NULL DEFAULT 15 CHECK (late_grace_minutes BETWEEN 0 AND 120),
  -- فارغ = لا تقريب
  rounding_step numeric(8,2) CHECK (rounding_step > 0),
  -- C-103 وC-104: تُستعملان من مهمتيهما. فارغ = لا حد.
  advance_cap_percent numeric(5,2) CHECK (advance_cap_percent > 0 AND advance_cap_percent <= 100),
  min_wage_amount numeric(14,2) CHECK (min_wage_amount > 0),
  created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT hr_payroll_rules_month UNIQUE (company_id, effective_from)
);
-- موعد القبض في الشهر التالي (تذكير فقط)، والفترة التجريبية من شهر إلى شهر (أول يوم كل شهر).
ALTER TABLE hr_settings ADD COLUMN IF NOT EXISTS payday_day smallint CHECK (payday_day BETWEEN 1 AND 28);
ALTER TABLE hr_settings ADD COLUMN IF NOT EXISTS trial_from date;
ALTER TABLE hr_settings ADD COLUMN IF NOT EXISTS trial_to date;
ALTER TABLE hr_settings DROP CONSTRAINT IF EXISTS hr_settings_trial_chk;
ALTER TABLE hr_settings ADD CONSTRAINT hr_settings_trial_chk CHECK ((trial_from IS NULL) = (trial_to IS NULL) AND (trial_from IS NULL OR trial_from <= trial_to));

-- ───── C-099: مواعيد الوردية بتاريخ سريان، وتعيينها لفترة، ووردية اليوم ─────
-- وردية بلا صف هنا تستعمل مواعيدها في attendance_shift_types.
CREATE TABLE IF NOT EXISTS attendance_shift_schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  shift_type_id uuid NOT NULL REFERENCES attendance_shift_types(id) ON DELETE CASCADE,
  effective_from date NOT NULL,
  start_time time NOT NULL,
  end_time time NOT NULL,
  crosses_midnight boolean NOT NULL DEFAULT false,
  created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT attendance_shift_schedules_from UNIQUE (shift_type_id, effective_from)
);
CREATE INDEX IF NOT EXISTS idx_attendance_shift_schedules_company ON attendance_shift_schedules(company_id);

CREATE TABLE IF NOT EXISTS attendance_shift_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES payroll_employees(id) ON DELETE CASCADE,
  shift_type_id uuid NOT NULL REFERENCES attendance_shift_types(id) ON DELETE CASCADE,
  date_from date NOT NULL,
  date_to date NOT NULL,
  created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (date_from <= date_to)
);
CREATE INDEX IF NOT EXISTS idx_attendance_shift_assignments_employee
  ON attendance_shift_assignments(company_id, employee_id, date_from, date_to);

-- shift_type_id: وردية اليوم التي أكدها الموظف. suggested: اقتراح البرنامج بانتظار القرار.
ALTER TABLE attendance_daily_records ADD COLUMN IF NOT EXISTS shift_type_id uuid REFERENCES attendance_shift_types(id) ON DELETE SET NULL;
ALTER TABLE attendance_daily_records ADD COLUMN IF NOT EXISTS suggested_shift_type_id uuid REFERENCES attendance_shift_types(id) ON DELETE SET NULL;
ALTER TABLE attendance_daily_records ADD COLUMN IF NOT EXISTS needs_shift_decision boolean NOT NULL DEFAULT false;
-- مصدر دقائق التأخير: AUTO حسبها البرنامج من الوردية، MANUAL كتبها الموظف بسبب، وفارغ كما كان قبل القاعدة.
ALTER TABLE attendance_daily_records ADD COLUMN IF NOT EXISTS late_source text CHECK (late_source IN ('AUTO', 'MANUAL'));
-- C-101: يوم ببصمة واحدة أكد الموظف أنه حضور.
ALTER TABLE attendance_daily_records ADD COLUMN IF NOT EXISTS single_punch_confirmed boolean NOT NULL DEFAULT false;

-- ───── C-101 وC-104: مبالغ للموظف بتاريخ سريان (بدل انتقال لليوم، حصة التأمينات الشهرية، الضريبة الشهرية) ─────
-- الأحدث تاريخاً هو الساري، وصفر يعني إيقافها.
CREATE TABLE IF NOT EXISTS employee_dated_amounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigint GENERATED ALWAYS AS IDENTITY,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES payroll_employees(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('DAILY_TRANSPORT', 'SOCIAL_INSURANCE', 'INCOME_TAX')),
  effective_from date NOT NULL,
  amount numeric(14,2) NOT NULL CHECK (amount >= 0),
  notes text,
  created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_employee_dated_amounts_employee
  ON employee_dated_amounts(company_id, employee_id, kind, effective_from);

-- C-102: طريقة تسجيل الدوام. فارغ السبب للبصمة.
ALTER TABLE payroll_employees ADD COLUMN IF NOT EXISTS attendance_mode text NOT NULL DEFAULT 'FINGERPRINT' CHECK (attendance_mode IN ('FINGERPRINT', 'MANUAL_SHEET'));
ALTER TABLE payroll_employees ADD COLUMN IF NOT EXISTS attendance_mode_reason text;

-- ───── بنود الراتب ─────
-- is_auto: بند حسبه الخادم ويُعاد بناؤه عند إعادة الحساب، بعكس البند الذي أضافه المحاسب.
ALTER TABLE payroll_run_line_items ADD COLUMN IF NOT EXISTS is_auto boolean NOT NULL DEFAULT false;
ALTER TABLE payroll_run_line_items DROP CONSTRAINT IF EXISTS payroll_run_line_items_kind_check;
ALTER TABLE payroll_run_line_items ADD CONSTRAINT payroll_run_line_items_kind_check CHECK (kind IN (
  'BONUS', 'TRANSPORT', 'ANNUAL_INCREASE', 'SALARY_ADJUSTMENT', 'SETTLEMENT_ADD',
  'PURCHASE_DEDUCTION', 'SETTLEMENT_DEDUCT',
  'ATTENDANCE_ABSENCE_DEDUCTION', 'ATTENDANCE_HALF_PAY_DEDUCTION',
  'OVERTIME', 'ATTENDANCE_OVERTIME',
  'ADVANCE_INSTALLMENT', 'SERVICE_PRORATION_DEDUCTION',
  'ATTENDANCE_LATE_DEDUCTION', 'ATTENDANCE_PERMISSION_DEDUCTION',
  'SOCIAL_INSURANCE', 'INCOME_TAX', 'ROUNDING_DIFF'
));
-- C-105: فرق التقريب على السطر أيضاً، لأن الدفع الفردي بلا بنود.
ALTER TABLE payroll_run_lines ADD COLUMN IF NOT EXISTS rounding_adjustment numeric(14,2) NOT NULL DEFAULT 0;

-- ───── C-106: الفترة التجريبية ─────
-- قفل شهر تجريبي: «الشهر دُفع من الإكسل»، مرة واحدة للشهر.
CREATE TABLE IF NOT EXISTS payroll_trial_closures (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  period_year integer NOT NULL,
  period_month integer NOT NULL CHECK (period_month BETWEEN 1 AND 12),
  closed_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  closed_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payroll_trial_closures_month UNIQUE (company_id, period_year, period_month)
);
-- سلفة أُدخلت للحساب فقط في فترة التجربة: قسطها يُخصم من صافي الموظف ولا يدخل في الاستحقاق ولا في تسوية 2990.
ALTER TABLE payroll_employee_advances ADD COLUMN IF NOT EXISTS is_trial boolean NOT NULL DEFAULT false;
ALTER TABLE payroll_employee_advances ADD COLUMN IF NOT EXISTS trial_closure_id uuid REFERENCES payroll_trial_closures(id) ON DELETE SET NULL;
ALTER TABLE advance_installments ADD COLUMN IF NOT EXISTS trial_closure_id uuid REFERENCES payroll_trial_closures(id) ON DELETE SET NULL;
-- C-103: موافقة على تجاوز الحد، بسببها والمبلغ الذي وُوفق عليه.
ALTER TABLE payroll_employee_advances ADD COLUMN IF NOT EXISTS cap_override_reason text;
ALTER TABLE payroll_employee_advances ADD COLUMN IF NOT EXISTS cap_override_amount numeric(14,2);
ALTER TABLE payroll_employee_advances ADD COLUMN IF NOT EXISTS cap_override_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL;

-- سبب فرق المقارنة مع الإكسل. لا يُحفظ أي أجر من الملف، فقط قيمة الفرق التي كُتب لها السبب.
CREATE TABLE IF NOT EXISTS payroll_trial_notes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  employee_id uuid NOT NULL REFERENCES payroll_employees(id) ON DELETE CASCADE,
  period_year integer NOT NULL,
  period_month integer NOT NULL CHECK (period_month BETWEEN 1 AND 12),
  difference numeric(14,2) NOT NULL,
  reason text,
  understood boolean NOT NULL DEFAULT false,
  updated_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payroll_trial_notes_month UNIQUE (company_id, employee_id, period_year, period_month)
);
