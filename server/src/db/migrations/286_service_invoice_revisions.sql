-- 286: تعديل فواتير المصنعية المعتمدة بقيد تسوية موثّق مع بقاء رقم الفاتورة (بدلاً من الإلغاء وإعادة الإصدار).
-- كل الأعمدة والجداول إضافية؛ لا تغيير ولا حذف لأي بيانات قائمة.

-- 1) نوع قيد جديد: تسوية فاتورة مصنعية (معرّف مصدره = معرّف سجل التعديل، فيتعدد لكل فاتورة)
ALTER TABLE journal_entries DROP CONSTRAINT IF EXISTS journal_entries_source_chk;
ALTER TABLE journal_entries ADD CONSTRAINT journal_entries_source_chk CHECK (source_type IN (
  'VOUCHER', 'VOUCHER_REVERSAL', 'RETURN_INVOICE', 'RETURN_INVOICE_REVERSAL',
  'PAYROLL_ACCRUAL', 'PAYROLL_PAYMENT', 'PAYROLL_REVERSAL', 'MANUAL', 'OPENING', 'SYSTEM',
  'SALES_INVOICE', 'SALES_INVOICE_REVERSAL',
  'PURCHASE_INVOICE', 'PURCHASE_INVOICE_REVERSAL',
  'CUSTOMER_DISCOUNT', 'CUSTOMER_DISCOUNT_REVERSAL',
  'OPERATING_EXPENSE', 'OPERATING_EXPENSE_REVERSAL',
  'EXTERNAL_JOB_FEE', 'EXTERNAL_JOB_FEE_REVERSAL', 'EXTERNAL_JOB_FEE_ADJUSTMENT',
  'OPENING_CHECK_DEPOSIT', 'OPENING_CHECK_RETURN',
  'CHECK_DEPOSIT', 'CHECK_RETURN',
  'EXTERNAL_COMPENSATION', 'EXTERNAL_COMPENSATION_REVERSAL',
  'PARTNER_TXN', 'PARTNER_TXN_REVERSAL',
  'CUSTODY_SETTLEMENT', 'CUSTODY_SETTLEMENT_REVERSAL'
));

-- 2) رقم تعديل الفاتورة (للتحكم بالتزامن) + استبعاد الخدمة داخل الفاتورة دون حذف سجلها
ALTER TABLE external_service_invoices ADD COLUMN IF NOT EXISTS revision_no integer NOT NULL DEFAULT 0;

ALTER TABLE external_service_billing_lines ADD COLUMN IF NOT EXISTS invoice_excluded_at timestamptz;
ALTER TABLE external_service_billing_lines ADD COLUMN IF NOT EXISTS invoice_excluded_by uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE external_service_billing_lines ADD COLUMN IF NOT EXISTS invoice_excluded_reason text;

ALTER TABLE external_service_direct_lines ADD COLUMN IF NOT EXISTS cancelled_at timestamptz;
ALTER TABLE external_service_direct_lines ADD COLUMN IF NOT EXISTS cancelled_by uuid REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE external_service_direct_lines ADD COLUMN IF NOT EXISTS cancel_reason text;

-- 3) خدمات مضافة على فاتورة معتمدة (بند مالي بحت، بلا أثر مخزني)
CREATE TABLE IF NOT EXISTS external_service_invoice_extra_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL REFERENCES external_service_invoices(id),
  service_id uuid NOT NULL REFERENCES external_job_preparation_types(id),
  description text,
  quantity numeric(14,3) NOT NULL CHECK (quantity > 0),
  pricing_unit text NOT NULL CHECK (pricing_unit IN ('METER','KG','ROLL','FIXED')),
  unit_price numeric(14,4) NOT NULL CHECK (unit_price >= 0),
  total numeric(18,2) NOT NULL,
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES users(id) ON DELETE SET NULL,
  cancel_reason text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ext_inv_extra_invoice ON external_service_invoice_extra_lines(invoice_id);

-- 4) سجل التعديلات (من/متى/السبب/قبل وبعد/القيد المرتبط) — لا يُعدَّل ولا يُحذف
CREATE TABLE IF NOT EXISTS external_service_invoice_revisions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  invoice_id uuid NOT NULL REFERENCES external_service_invoices(id),
  revision_no integer NOT NULL,
  request_id uuid NOT NULL,
  reason text NOT NULL CHECK (length(trim(reason)) >= 3),
  currency_code text NOT NULL,
  subtotal_before numeric(18,2) NOT NULL, subtotal_after numeric(18,2) NOT NULL,
  discount_before numeric(18,2) NOT NULL DEFAULT 0, discount_after numeric(18,2) NOT NULL DEFAULT 0,
  tax_before numeric(18,2) NOT NULL DEFAULT 0, tax_after numeric(18,2) NOT NULL DEFAULT 0,
  total_before numeric(18,2) NOT NULL, total_after numeric(18,2) NOT NULL,
  entry_id uuid REFERENCES journal_entries(id),
  before_state jsonb NOT NULL DEFAULT '{}'::jsonb,
  after_state jsonb NOT NULL DEFAULT '{}'::jsonb,
  effects jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (invoice_id, revision_no),
  UNIQUE (company_id, request_id)
);
CREATE INDEX IF NOT EXISTS idx_ext_inv_rev_invoice ON external_service_invoice_revisions(invoice_id, revision_no);

-- 5) أثر التسوية على تكلفة الأتواب: سجل إضافي لكل تحميل أصلي (التحميل الأصلي لا يُعدَّل)
CREATE TABLE IF NOT EXISTS external_service_cost_load_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  revision_id uuid NOT NULL REFERENCES external_service_invoice_revisions(id),
  load_id uuid NOT NULL REFERENCES external_service_cost_loads(id),
  roll_id uuid NOT NULL REFERENCES fabric_rolls(id),
  delta_share numeric(18,4) NOT NULL DEFAULT 0,
  delta_stock numeric(18,4) NOT NULL DEFAULT 0,
  delta_cogs numeric(18,4) NOT NULL DEFAULT 0,
  delta_expense numeric(18,4) NOT NULL DEFAULT 0,
  remaining_len_m numeric(14,3),
  unit_cost_before numeric(14,4),
  unit_cost_after numeric(14,4),
  delta_per_m numeric(18,6) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  reversed_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_ext_cl_adj_load ON external_service_cost_load_adjustments(load_id);
CREATE INDEX IF NOT EXISTS idx_ext_cl_adj_revision ON external_service_cost_load_adjustments(revision_id);
