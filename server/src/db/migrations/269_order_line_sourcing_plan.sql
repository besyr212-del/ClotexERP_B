-- خطة تأمين بند الطلبية: توزيع الكمية المطلوبة على طرق التأمين (جاهز / خام / تصنيع / شراء خارجي).
-- هي خطة مستهدفة فقط: لا حجز ولا حركة مخزنية ولا قيد مالي، ولا تُحتسب كمية جاهزة للتسليم.
CREATE TABLE IF NOT EXISTS customer_order_line_sources (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  line_id uuid NOT NULL REFERENCES customer_order_lines(id) ON DELETE CASCADE,
  method text NOT NULL CHECK (method IN ('READY_STOCK','RAW_STOCK','MANUFACTURE','EXTERNAL_PURCHASE')),
  planned_qty numeric(14,3) NOT NULL CHECK (planned_qty > 0),
  expected_date date,
  supplier_id uuid REFERENCES suppliers(id),
  arrival_form text CHECK (arrival_form IN ('RAW','READY')),
  note text,
  created_by_user_id uuid REFERENCES users(id),
  updated_by_user_id uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (line_id, method)
);
CREATE INDEX IF NOT EXISTS customer_order_line_sources_line ON customer_order_line_sources(company_id, line_id);
