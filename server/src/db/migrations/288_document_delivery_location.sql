-- موقع تسليم العميل على مستندات البيع الصادرة (حجز البضاعة، فاتورة البيع، إرسالية القص). إضافة فقط، كلها اختيارية.
-- المعرّف للربط مع party_locations، والاسم والرابط لقطة تاريخية وقت الاختيار: لا يتغير المستند القديم إن عُدّل موقع العميل أو أُلغي لاحقاً.
ALTER TABLE stock_reservations ADD COLUMN IF NOT EXISTS delivery_location_id uuid REFERENCES party_locations(id);
ALTER TABLE stock_reservations ADD COLUMN IF NOT EXISTS delivery_location_name text;
ALTER TABLE stock_reservations ADD COLUMN IF NOT EXISTS delivery_location_url text;
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS delivery_location_id uuid REFERENCES party_locations(id);
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS delivery_location_name text;
ALTER TABLE sales_invoices ADD COLUMN IF NOT EXISTS delivery_location_url text;
ALTER TABLE roll_cut_dispatches ADD COLUMN IF NOT EXISTS delivery_location_id uuid REFERENCES party_locations(id);
ALTER TABLE roll_cut_dispatches ADD COLUMN IF NOT EXISTS delivery_location_name text;
ALTER TABLE roll_cut_dispatches ADD COLUMN IF NOT EXISTS delivery_location_url text;
