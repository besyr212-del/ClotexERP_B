-- 280: سجل موحّد لطباعة الستيكرات: صف لكل (طلب طباعة × توب). إضافي فقط؛ لا يغيّر أي باركود ولا جدول قائم.
-- الحالة: REQUESTED (طُلبت) → SENT (أُرسلت للطابعة/نافذة الطباعة) | FAILED | CONFIRMED (أكّدها المستخدم أو مهمة طباعة PRINTED).
CREATE TABLE IF NOT EXISTS sticker_print_events (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  batch_id           uuid NOT NULL,
  roll_id            uuid NOT NULL REFERENCES fabric_rolls(id),
  barcode            text NOT NULL,
  printed_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  requested_at       timestamptz NOT NULL DEFAULT now(),
  result_at          timestamptz,
  status             text NOT NULL DEFAULT 'REQUESTED' CHECK (status IN ('REQUESTED','SENT','FAILED','CONFIRMED')),
  copies             integer NOT NULL DEFAULT 1 CHECK (copies BETWEEN 1 AND 99),
  is_reprint         boolean NOT NULL DEFAULT false,
  source             text NOT NULL DEFAULT 'GENERIC',
  context_type       text,
  context_id         uuid,
  context_no         text,
  template_id        uuid,
  printer_name       text,
  job_id             uuid,
  error              text,
  snapshot           jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS idx_sticker_events_roll ON sticker_print_events (company_id, roll_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_sticker_events_barcode ON sticker_print_events (company_id, barcode);
CREATE INDEX IF NOT EXISTS idx_sticker_events_batch ON sticker_print_events (batch_id);
CREATE INDEX IF NOT EXISTS idx_sticker_events_user_time ON sticker_print_events (company_id, printed_by_user_id, requested_at DESC);
