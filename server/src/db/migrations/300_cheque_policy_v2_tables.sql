-- CHEQUE_POLICY_V2: مصادر قيود جديدة + حالة «ملغى» + رسوم الارتجاع + ربط الاستبدال + إعدادات حسابات الرسوم.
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
  'CUSTODY_SETTLEMENT', 'CUSTODY_SETTLEMENT_REVERSAL',
  'CHEQUE_POLICY_V2_MIGRATION', 'CUSTOMER_ADVANCE_RECLASS', 'CHECK_FEE'
));

ALTER TABLE checks DROP CONSTRAINT IF EXISTS checks_status_check;
ALTER TABLE checks ADD CONSTRAINT checks_status_check CHECK (status IN ('RECEIVED', 'DEPOSITED', 'CLEARED', 'RETURNED', 'PAID_OUT', 'CANCELLED'));

CREATE TABLE IF NOT EXISTS check_return_fees (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  check_id uuid NOT NULL REFERENCES checks(id),
  amount numeric(18,2) NOT NULL CHECK (amount >= 0),
  currency_code text NOT NULL,
  bearer text NOT NULL CHECK (bearer IN ('COMPANY', 'CUSTOMER', 'SUPPLIER', 'NONE')),
  reason text,
  journal_entry_id uuid REFERENCES journal_entries(id),
  created_by_user_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_check_return_fees_check ON check_return_fees(check_id);

CREATE TABLE IF NOT EXISTS check_replacements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  returned_check_id uuid NOT NULL REFERENCES checks(id),
  kind text NOT NULL CHECK (kind IN ('CHEQUE', 'CASH', 'BANK_TRANSFER', 'LEFT_ON_CUSTOMER')),
  reference_type text,
  reference_id uuid,
  note text,
  created_by_user_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (returned_check_id)
);

CREATE TABLE IF NOT EXISTS check_accounting_settings (
  company_id uuid PRIMARY KEY REFERENCES companies(id),
  collection_fee_account_id uuid REFERENCES gl_accounts(id),
  return_fee_account_id uuid REFERENCES gl_accounts(id),
  updated_by_user_id uuid REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
