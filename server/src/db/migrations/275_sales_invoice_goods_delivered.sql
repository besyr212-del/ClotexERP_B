-- علامة صريحة: بضاعة الفاتورة سُلّمت فعلاً للعميل قبل اعتماد المحاسبة.
-- حالات سير التسعير تُشتق من الإرسال الفعلي للمحاسبة (stock_reservations) وهذه العلامة، لا من كون السعر صفراً.
ALTER TABLE sales_invoices
  ADD COLUMN IF NOT EXISTS goods_delivered_at timestamptz,
  ADD COLUMN IF NOT EXISTS goods_delivered_by uuid REFERENCES users(id);
CREATE INDEX IF NOT EXISTS idx_sales_inv_delivered ON sales_invoices(company_id) WHERE goods_delivered_at IS NOT NULL AND document_status = 'DRAFT';
