-- خصم وضريبة فواتير الخدمات المصنعية. total يبقى = صافي المستحق للمورد (هو المرحَّل للقيد وكشف المورد)،
-- فلا يتغير أي رصيد/قيد قائم. الأعمدة الجديدة تفصّل: إجمالي الخدمات - الخصم + الضريبة = total.
ALTER TABLE external_service_invoices
  ADD COLUMN IF NOT EXISTS subtotal numeric(18,2),
  ADD COLUMN IF NOT EXISTS discount_type text CHECK (discount_type IS NULL OR discount_type IN ('FIXED','PERCENT')),
  ADD COLUMN IF NOT EXISTS discount_value numeric(18,4),
  ADD COLUMN IF NOT EXISTS discount_amount numeric(18,2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_type text CHECK (tax_type IS NULL OR tax_type IN ('FIXED','PERCENT')),
  ADD COLUMN IF NOT EXISTS tax_value numeric(18,4),
  ADD COLUMN IF NOT EXISTS tax_amount numeric(18,2) NOT NULL DEFAULT 0;
