-- C-046: تكلفة عامة لكل خامة (بموافقة بشير 2026-12-31).
-- سعر واحد لكل خامة ووحدة في الفرع، يُطبَّق على كل توب بلا سعر حقيقي. تكلفة التوب = السعر العام + أجرة المصنعية المحمّلة عليه.
-- سعر فاتورة الشراء أو الإدخال اليدوي أو تكلفة الإنتاج المعتمدة يحل محل السعر العام. لا يمسّ هذا الملف أي توب أو بيع موجود.

-- 1) سجل الأسعار: إضافة فقط، والحالي هو الأحدث. لا تحويل ضمني بين المتر والكيلو.
CREATE TABLE IF NOT EXISTS fabric_general_costs (
  id bigserial PRIMARY KEY,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  item_id uuid NOT NULL REFERENCES fabric_items(id) ON DELETE CASCADE,
  basis text NOT NULL CHECK (basis IN ('METER','KG')),
  unit_cost numeric(18,4) NOT NULL CHECK (unit_cost > 0),
  currency_code text NOT NULL,
  notes text,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fabric_general_costs_item ON fabric_general_costs(company_id, item_id, basis, id DESC);

-- 2) الجزء العام من تكلفة التوب. item فارغ = تكلفة التوب خاصة به ولا يمسها السعر العام.
--    base = 0 مع item: على التوب أجرة مصنعية فقط وسعر خامته غير معروف بعد (تكلفة ناقصة).
--    share: نسبة السعر العام في توب خرج من عدة أتواب بعضها بسعر حقيقي.
ALTER TABLE fabric_rolls
  ADD COLUMN IF NOT EXISTS general_cost_item_id uuid REFERENCES fabric_items(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS general_cost_base numeric(18,4),
  ADD COLUMN IF NOT EXISTS general_cost_share numeric(12,8) NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS general_cost_at timestamptz;
CREATE INDEX IF NOT EXISTS idx_fabric_rolls_general_cost ON fabric_rolls(company_id, general_cost_item_id) WHERE general_cost_item_id IS NOT NULL;

-- 3) كل توب جديد بلا تكلفة يأخذ السعر العام لخامته إن وُجد، من أي شاشة دخل. وقطعة القص ترث من أصلها.
CREATE OR REPLACE FUNCTION fabric_rolls_general_cost() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p record; g record;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    -- تغيير الوحدة: الجزء العام يتحول بنسبة التكلفة نفسها
    IF NEW.general_cost_item_id IS NOT NULL AND NEW.entry_basis IS DISTINCT FROM OLD.entry_basis AND OLD.unit_cost > 0 AND NEW.unit_cost > 0 THEN
      NEW.general_cost_base := round(OLD.general_cost_base * NEW.unit_cost / OLD.unit_cost, 4);
    END IF;
    -- تصحيح خامة التوب: يتبع سعر خامته الجديدة عند حفظه
    IF NEW.item_id IS DISTINCT FROM OLD.item_id AND NEW.general_cost_item_id = OLD.item_id THEN
      NEW.general_cost_item_id := NEW.item_id;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.general_cost_item_id IS NOT NULL THEN RETURN NEW; END IF;
  IF NEW.cut_from_roll_id IS NOT NULL THEN
    SELECT unit_cost, general_cost_item_id, general_cost_base, general_cost_share, general_cost_at INTO p
      FROM fabric_rolls WHERE id = NEW.cut_from_roll_id AND company_id = NEW.company_id;
    IF p.general_cost_item_id IS NOT NULL AND p.unit_cost IS NOT DISTINCT FROM NEW.unit_cost THEN
      NEW.general_cost_item_id := p.general_cost_item_id; NEW.general_cost_base := p.general_cost_base;
      NEW.general_cost_share := p.general_cost_share; NEW.general_cost_at := p.general_cost_at;
      RETURN NEW;
    END IF;
  END IF;
  IF COALESCE(NEW.unit_cost, 0) > 0 THEN RETURN NEW; END IF;
  -- يمنع دخول توب بالسعر القديم أثناء تعديله (التعديل يأخذ القفل نفسه حصرياً)
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('general-cost:' || NEW.company_id || ':' || NEW.item_id, 0));
  SELECT unit_cost, currency_code INTO g FROM fabric_general_costs
   WHERE company_id = NEW.company_id AND item_id = NEW.item_id AND basis = CASE WHEN NEW.entry_basis = 'WEIGHT' THEN 'KG' ELSE 'METER' END
   ORDER BY id DESC LIMIT 1;
  IF FOUND THEN
    NEW.unit_cost := g.unit_cost; NEW.currency_code := g.currency_code;
    NEW.general_cost_item_id := NEW.item_id; NEW.general_cost_base := g.unit_cost; NEW.general_cost_share := 1; NEW.general_cost_at := now();
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_fabric_rolls_general_cost ON fabric_rolls;
CREATE TRIGGER trg_fabric_rolls_general_cost BEFORE INSERT OR UPDATE OF item_id, entry_basis ON fabric_rolls
  FOR EACH ROW EXECUTE FUNCTION fabric_rolls_general_cost();

-- 4) أجرة مصنعية نزلت مصروفاً لأن التوب كان بلا تكلفة، ثم حُمّلت عليه حين وُضع سعر الخامة.
ALTER TABLE external_service_cost_loads ADD COLUMN IF NOT EXISTS reclassified_at timestamptz;

-- 5) فروق تكلفة ما بيع أو أُرجع قبل تعديل السعر: سطر لكل فرق، وهو مصدر قيده.
CREATE TABLE IF NOT EXISTS sales_cost_adjustments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  roll_id uuid NOT NULL REFERENCES fabric_rolls(id) ON DELETE CASCADE,
  sales_invoice_line_id uuid REFERENCES sales_invoice_lines(id) ON DELETE CASCADE,
  return_movement_id uuid REFERENCES inventory_movements(id) ON DELETE CASCADE,
  reason text NOT NULL CHECK (reason IN ('GENERAL_PRICE','OWN_PRICE','PRODUCTION_COST')),
  quantity numeric(14,3) NOT NULL,
  amount_usd numeric(18,2) NOT NULL,
  -- false: فاتورة بشهر مقفل، بقي رقمها كما هو والفرق قيد بتاريخ اليوم فقط
  snapshot_updated boolean NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (num_nonnulls(sales_invoice_line_id, return_movement_id) = 1)
);
CREATE INDEX IF NOT EXISTS idx_sales_cost_adjustments_line ON sales_cost_adjustments(company_id, sales_invoice_line_id);
CREATE INDEX IF NOT EXISTS idx_sales_cost_adjustments_return ON sales_cost_adjustments(company_id, return_movement_id);

-- 6) نوع قيد الفرق وعكسه، على القائمة الحالية (321) دون حذف أي نوع.
ALTER TABLE journal_entries DROP CONSTRAINT IF EXISTS journal_entries_source_chk;
ALTER TABLE journal_entries ADD CONSTRAINT journal_entries_source_chk CHECK (source_type IN (
  'VOUCHER', 'VOUCHER_REVERSAL', 'RETURN_INVOICE', 'RETURN_INVOICE_REVERSAL',
  'PAYROLL_ACCRUAL', 'PAYROLL_PAYMENT', 'PAYROLL_PAYMENT_REVERSAL', 'PAYROLL_REVERSAL',
  'MANUAL', 'OPENING', 'SYSTEM',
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
  'CHEQUE_POLICY_V2_MIGRATION', 'CUSTOMER_ADVANCE_RECLASS', 'CHECK_FEE',
  'INVENTORY_WASTE', 'INVENTORY_WASTE_REVERSAL',
  'INVENTORY_OPENING', 'INVENTORY_OPENING_REVERSAL',
  'LATE_COGS', 'LATE_COGS_REVERSAL',
  'COST_ADJUSTMENT', 'COST_ADJUSTMENT_REVERSAL'
));

CREATE UNIQUE INDEX IF NOT EXISTS idx_journal_entries_cost_adjustment
  ON journal_entries(company_id, source_type, source_id)
  WHERE source_id IS NOT NULL AND source_type IN ('COST_ADJUSTMENT', 'COST_ADJUSTMENT_REVERSAL');

-- 7) صلاحية مستقلة لتعديل السعر العام، افتراضياً للمدير والمحاسب. المنح مرة واحدة مع إنشاء الصلاحية: إعادة التشغيل لا تعيد ما أُلغي.
DO $$
DECLARE new_id permissions.id%TYPE;
BEGIN
  INSERT INTO permissions (code, name, category) VALUES ('inventory.general_cost', 'تعديل السعر العام للخامة', 'inventory')
  ON CONFLICT (code) DO NOTHING RETURNING id INTO new_id;
  IF new_id IS NULL THEN RETURN; END IF;
  INSERT INTO roles (code, name) VALUES ('admin', 'مدير النظام'), ('accountant', 'محاسب') ON CONFLICT (code) DO NOTHING;
  INSERT INTO role_permissions (role_id, permission_id)
  SELECT r.id, new_id FROM roles r WHERE r.code IN ('admin', 'accountant') ON CONFLICT DO NOTHING;
  INSERT INTO user_permission_grants (user_id, company_id, permission_code)
  SELECT u.id, u.company_id, 'p:inventory.general_cost.edit' FROM users u
   WHERE u.role = 'accountant' AND u.perm_mode = 'CUSTOM' AND u.company_id IS NOT NULL
  ON CONFLICT (user_id, permission_code) DO NOTHING;
END $$;
