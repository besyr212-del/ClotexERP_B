-- إلغاء مسودة الفاتورة يحفظها كمستند ملغى (VOIDED) بكامل سطورها بدل حذفها؛ هنا سبب الإلغاء وفاعله.
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS void_reason text, ADD COLUMN IF NOT EXISTS voided_by_user_id uuid REFERENCES users(id);
ALTER TABLE purchase_invoices ADD COLUMN IF NOT EXISTS void_reason text, ADD COLUMN IF NOT EXISTS voided_by_user_id uuid REFERENCES users(id);
