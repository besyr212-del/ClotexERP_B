-- شجرة الحسابات التشغيلية + العهد والتسويات (فرع تطوير مستقل).
-- كل شيء مقيَّد بـ company_id (الفرع = شركة): لا توزيع لقيود تاريخية ولا تعديل لها.
-- إضافي فقط: أعمدة جديدة بقيم افتراضية آمنة + جداول جديدة + توسيع قيود CHECK + حارس ترحيل.

-- ───── 1) حسابات الأستاذ: إدارة (إيقاف/استخدام مباشر بالسندات/دور تحليلي) ─────
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;
-- حساب مسموح استخدامه مباشرة كطرف «حساب محاسبي» بسندات القبض والصرف. الحسابات القائمة: لا (حتى يفعّلها المحاسب صراحةً).
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS voucher_usable boolean NOT NULL DEFAULT false;
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS account_role text;
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS description text;
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS created_by_user_id uuid;
ALTER TABLE gl_accounts ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE gl_accounts DROP CONSTRAINT IF EXISTS gl_accounts_role_chk;
ALTER TABLE gl_accounts ADD CONSTRAINT gl_accounts_role_chk CHECK (account_role IS NULL OR account_role IN ('CUSTODY_GROUP', 'CUSTODY_PERSON', 'CUSTODY_DUE_GROUP', 'CUSTODY_DUE_PERSON'));

-- ───── 2) حارس الترحيل: لا ترحيل لحساب تجميعي ولا لحساب فرع آخر (حتى لو تجاوز التطبيق) ─────
CREATE OR REPLACE FUNCTION journal_lines_account_guard() RETURNS trigger AS $$
DECLARE a record;
BEGIN
  SELECT company_id, is_posting INTO a FROM gl_accounts WHERE id = NEW.gl_account_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'حساب الأستاذ غير موجود' USING ERRCODE = '23503';
  END IF;
  IF a.company_id <> NEW.company_id THEN
    RAISE EXCEPTION 'الحساب يخص فرعاً آخر' USING ERRCODE = '23514';
  END IF;
  IF NOT a.is_posting THEN
    RAISE EXCEPTION 'لا يجوز الترحيل مباشرة إلى حساب تجميعي' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_journal_lines_account_guard ON journal_lines;
CREATE TRIGGER trg_journal_lines_account_guard BEFORE INSERT ON journal_lines
  FOR EACH ROW EXECUTE FUNCTION journal_lines_account_guard();

-- منع تحويل حساب له حركات إلى تجميعي، وتغيير طبيعته (النوع) إذا له حركات.
CREATE OR REPLACE FUNCTION gl_accounts_integrity_guard() RETURNS trigger AS $$
BEGIN
  IF (OLD.account_type IS DISTINCT FROM NEW.account_type OR (OLD.is_posting AND NOT NEW.is_posting))
     AND EXISTS (SELECT 1 FROM journal_lines WHERE gl_account_id = OLD.id) THEN
    RAISE EXCEPTION 'لا يجوز تغيير طبيعة حساب عليه حركات محاسبية' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_gl_accounts_integrity_guard ON gl_accounts;
CREATE TRIGGER trg_gl_accounts_integrity_guard BEFORE UPDATE ON gl_accounts
  FOR EACH ROW EXECUTE FUNCTION gl_accounts_integrity_guard();

-- ───── 3) توسيع أنواع الطرف ومصادر القيود (الأنواع القائمة كلها محفوظة) ─────
ALTER TABLE vouchers DROP CONSTRAINT IF EXISTS vouchers_party_type_chk;
ALTER TABLE vouchers ADD CONSTRAINT vouchers_party_type_chk CHECK (
  party_type IS NULL OR party_type IN ('CUSTOMER','SUPPLIER','EMPLOYEE','OTHER','PARTNER','GL_ACCOUNT')
);
ALTER TABLE journal_lines DROP CONSTRAINT IF EXISTS journal_lines_party_chk;
ALTER TABLE journal_lines ADD CONSTRAINT journal_lines_party_chk CHECK (
  party_type IS NULL OR party_type IN ('CUSTOMER','SUPPLIER','EMPLOYEE','OTHER','PARTNER','GL_ACCOUNT','CUSTODY')
);
ALTER TABLE journal_entries DROP CONSTRAINT IF EXISTS journal_entries_source_chk;
ALTER TABLE journal_entries ADD CONSTRAINT journal_entries_source_chk CHECK (source_type IN (
  'VOUCHER', 'VOUCHER_REVERSAL', 'RETURN_INVOICE', 'RETURN_INVOICE_REVERSAL',
  'PAYROLL_ACCRUAL', 'PAYROLL_PAYMENT', 'PAYROLL_REVERSAL', 'MANUAL', 'OPENING', 'SYSTEM',
  'SALES_INVOICE', 'SALES_INVOICE_REVERSAL',
  'PURCHASE_INVOICE', 'PURCHASE_INVOICE_REVERSAL',
  'CUSTOMER_DISCOUNT', 'CUSTOMER_DISCOUNT_REVERSAL',
  'OPERATING_EXPENSE', 'OPERATING_EXPENSE_REVERSAL',
  'EXTERNAL_JOB_FEE', 'EXTERNAL_JOB_FEE_REVERSAL',
  'OPENING_CHECK_DEPOSIT', 'OPENING_CHECK_RETURN',
  'CHECK_DEPOSIT', 'CHECK_RETURN',
  'EXTERNAL_COMPENSATION', 'EXTERNAL_COMPENSATION_REVERSAL',
  'PARTNER_TXN', 'PARTNER_TXN_REVERSAL',
  'CUSTODY_SETTLEMENT', 'CUSTODY_SETTLEMENT_REVERSAL'
));

-- ───── 4) الأشخاص الخارجيون (غير الموظفين) مستلمو العهد ─────
CREATE TABLE IF NOT EXISTS custody_persons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  code text NOT NULL,
  name text NOT NULL,
  phone text,
  relation_type text,
  notes text,
  is_active boolean NOT NULL DEFAULT true,
  created_by_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT custody_persons_company_code UNIQUE (company_id, code)
);
-- منع تكرار الشخص (الاسم + الهاتف) داخل الفرع الواحد
CREATE UNIQUE INDEX IF NOT EXISTS uq_custody_persons_identity
  ON custody_persons (company_id, lower(btrim(name)), COALESCE(btrim(phone), ''));

-- ───── 5) الحساب التحليلي لكل شخص (واحد لكل شخص داخل الفرع) ─────
CREATE TABLE IF NOT EXISTS custody_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  holder_type text NOT NULL CHECK (holder_type IN ('EMPLOYEE', 'EXTERNAL')),
  employee_id uuid REFERENCES payroll_employees(id),
  person_id uuid REFERENCES custody_persons(id),
  gl_account_id uuid NOT NULL REFERENCES gl_accounts(id),
  due_gl_account_id uuid REFERENCES gl_accounts(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT custody_accounts_holder_chk CHECK (
    (holder_type = 'EMPLOYEE' AND employee_id IS NOT NULL AND person_id IS NULL)
    OR (holder_type = 'EXTERNAL' AND person_id IS NOT NULL AND employee_id IS NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_custody_accounts_employee ON custody_accounts (company_id, employee_id) WHERE employee_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_custody_accounts_person ON custody_accounts (company_id, person_id) WHERE person_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_custody_accounts_gl ON custody_accounts (gl_account_id);

-- ───── 6) العهد ─────
CREATE TABLE IF NOT EXISTS custodies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  custody_no text NOT NULL,
  custody_account_id uuid NOT NULL REFERENCES custody_accounts(id),
  purpose text NOT NULL,
  department text,
  responsible_user_id uuid,
  currency_code text NOT NULL,
  expected_settlement_date date,
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'OPEN', 'CLOSED', 'CANCELLED')),
  notes text,
  created_by_user_id uuid,
  approved_by_user_id uuid,
  closed_by_user_id uuid,
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT custodies_company_no UNIQUE (company_id, custody_no)
);
CREATE INDEX IF NOT EXISTS idx_custodies_company_status ON custodies (company_id, status);
CREATE INDEX IF NOT EXISTS idx_custodies_account ON custodies (company_id, custody_account_id);

-- حركات الصندوق/البنك على العهدة: صرف (دفعة أولى/إضافية) أو إعادة متبقٍّ؛ كلٌّ منها مرتبط بسند حقيقي.
CREATE TABLE IF NOT EXISTS custody_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  custody_id uuid NOT NULL REFERENCES custodies(id),
  kind text NOT NULL CHECK (kind IN ('DISBURSEMENT', 'RETURN')),
  amount numeric(18,2) NOT NULL CHECK (amount > 0),
  currency_code text NOT NULL,
  movement_date date NOT NULL,
  cashbox_id uuid NOT NULL REFERENCES cashboxes(id),
  voucher_id uuid REFERENCES vouchers(id),
  status text NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED', 'REVERSED')),
  notes text,
  created_by_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  reversed_at timestamptz,
  reversed_by_user_id uuid,
  reversal_reason text
);
CREATE INDEX IF NOT EXISTS idx_custody_movements_custody ON custody_movements (company_id, custody_id);

-- تسويات العهدة (ترأس + بنود). الترحيل عند الاعتماد فقط.
CREATE TABLE IF NOT EXISTS custody_settlements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  custody_id uuid NOT NULL REFERENCES custodies(id),
  settlement_no text NOT NULL,
  settlement_date date NOT NULL,
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'APPROVED', 'REVERSED', 'CANCELLED')),
  total_amount numeric(18,2) NOT NULL DEFAULT 0,
  -- الجزء من التسوية الذي تجاوز رصيد العهدة: مستحق للموظف (التزام) وليس مأخوذاً من العهدة.
  excess_amount numeric(18,2) NOT NULL DEFAULT 0,
  notes text,
  created_by_user_id uuid,
  approved_by_user_id uuid,
  approved_at timestamptz,
  reversed_by_user_id uuid,
  reversed_at timestamptz,
  reversal_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT custody_settlements_company_no UNIQUE (company_id, settlement_no)
);
CREATE INDEX IF NOT EXISTS idx_custody_settlements_custody ON custody_settlements (company_id, custody_id);

CREATE TABLE IF NOT EXISTS custody_settlement_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  settlement_id uuid NOT NULL REFERENCES custody_settlements(id) ON DELETE CASCADE,
  line_no integer NOT NULL,
  -- EXPENSE: مدين حساب المصروف/الأصل. SUPPLIER_INVOICE: مدين المورد وتخصيص على فاتورة مسجلة. LINK_ONLY: توثيق فقط بلا قيد.
  kind text NOT NULL CHECK (kind IN ('EXPENSE', 'SUPPLIER_INVOICE', 'LINK_ONLY')),
  amount numeric(18,2) NOT NULL CHECK (amount > 0),
  gl_account_id uuid REFERENCES gl_accounts(id),
  purchase_invoice_id uuid REFERENCES purchase_invoices(id),
  supplier_id uuid REFERENCES suppliers(id),
  document_ref text,
  description text,
  CONSTRAINT custody_settlement_lines_unique UNIQUE (settlement_id, line_no),
  CONSTRAINT custody_settlement_lines_shape CHECK (
    (kind = 'EXPENSE' AND gl_account_id IS NOT NULL)
    OR (kind IN ('SUPPLIER_INVOICE', 'LINK_ONLY') AND purchase_invoice_id IS NOT NULL)
  )
);
CREATE INDEX IF NOT EXISTS idx_custody_settlement_lines_invoice ON custody_settlement_lines (company_id, purchase_invoice_id) WHERE purchase_invoice_id IS NOT NULL;

-- مرفقات (فواتير/مستندات) تُربط بالعهدة أو ببند تسوية. تخزين base64 بسقف حجم (كصور الشيكات).
CREATE TABLE IF NOT EXISTS custody_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  custody_id uuid NOT NULL REFERENCES custodies(id),
  settlement_id uuid REFERENCES custody_settlements(id),
  file_name text NOT NULL,
  content_type text NOT NULL,
  data text NOT NULL,
  created_by_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_custody_attachments_custody ON custody_attachments (company_id, custody_id);
