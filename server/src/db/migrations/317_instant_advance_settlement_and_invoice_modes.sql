-- N-0259: Safe additive idempotent migration for:
-- 1) Settling non-installment (instant) employee advances in payroll (W2-06)
-- 2) Storing discount_mode / tax_mode ('FIXED' | 'PERCENT') on sales/purchase invoices (W2-05)
-- Does NOT touch draft migrations 306 or 307.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = 'payroll_employee_advances'
  ) THEN
    ALTER TABLE payroll_employee_advances
      ADD COLUMN IF NOT EXISTS settled_at timestamptz,
      ADD COLUMN IF NOT EXISTS settled_payroll_run_id uuid;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = 'sales_invoices'
  ) THEN
    ALTER TABLE sales_invoices
      ADD COLUMN IF NOT EXISTS discount_mode text,
      ADD COLUMN IF NOT EXISTS tax_mode text;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = 'purchase_invoices'
  ) THEN
    ALTER TABLE purchase_invoices
      ADD COLUMN IF NOT EXISTS discount_mode text,
      ADD COLUMN IF NOT EXISTS tax_mode text;
  END IF;
END $$;
