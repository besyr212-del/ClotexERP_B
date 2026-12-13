-- طلبات التصنيع/التجهيز من بند الطلبية إلى المكتب الفني: لا تشترط بطاقة مواصفات عند الإرسال؛
-- المكتب الفني يحدد المواصفات أو يختار بطاقة معتمدة لاحقاً. لا أوامر إنتاج ولا حركات مخزنية ولا مالية.
CREATE TABLE IF NOT EXISTS customer_order_line_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id),
  order_id uuid NOT NULL REFERENCES customer_orders(id),
  line_id uuid NOT NULL REFERENCES customer_order_lines(id),
  kind text NOT NULL CHECK (kind IN ('MANUFACTURE','FINISHING')),
  qty_m numeric(14,3) NOT NULL CHECK (qty_m > 0),
  state text NOT NULL DEFAULT 'PENDING_TECH' CHECK (state IN ('PENDING_TECH','SPEC_READY','IN_PROGRESS','DONE','CANCELLED')),
  note text,
  finishing_services jsonb NOT NULL DEFAULT '[]'::jsonb,
  spec_card_id uuid REFERENCES spec_cards(id),
  tech_note text,
  requested_by_user_id uuid REFERENCES users(id),
  spec_by_user_id uuid REFERENCES users(id),
  spec_at timestamptz,
  state_reason text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- طلب مفتوح واحد لكل (بند، نوع): الضغط المتكرر لا ينشئ طلبات مكررة
CREATE UNIQUE INDEX IF NOT EXISTS customer_order_line_requests_open_uq ON customer_order_line_requests(line_id, kind) WHERE state IN ('PENDING_TECH','SPEC_READY','IN_PROGRESS');
CREATE INDEX IF NOT EXISTS customer_order_line_requests_state ON customer_order_line_requests(company_id, state);
