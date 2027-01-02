-- C-075 / C-078: أعمدة جديدة تقبل الفراغ فقط، بلا تعديل أي صف موجود.
-- رصيد الطرف قبل السند وبعده لكل عملة، كما كان لحظة التثبيت. فارغ للسندات الأقدم.
ALTER TABLE vouchers ADD COLUMN IF NOT EXISTS party_balance_snapshot jsonb;
-- السند الملغى الذي يصححه هذا السند.
ALTER TABLE vouchers ADD COLUMN IF NOT EXISTS corrects_voucher_id uuid REFERENCES vouchers(id) ON DELETE SET NULL;
-- قناة الدفع للعرض والطباعة والبحث؛ لا تغيّر الحساب ولا القيد.
ALTER TABLE voucher_lines ADD COLUMN IF NOT EXISTS channel text CHECK (channel IN ('INSTAPAY'));

-- لا يكون للسند الملغى أكثر من سند تصحيح قائم.
CREATE UNIQUE INDEX IF NOT EXISTS idx_vouchers_active_correction
  ON vouchers(company_id, corrects_voucher_id)
  WHERE corrects_voucher_id IS NOT NULL AND status <> 'CANCELLED';
