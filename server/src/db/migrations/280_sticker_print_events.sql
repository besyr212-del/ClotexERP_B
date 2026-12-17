-- 280: سجل موحّد لطباعة الستيكرات: صف لكل (طلب طباعة × باركود). إضافي فقط؛ لا يغيّر أي باركود ولا جدول قائم.
-- الحالة: REQUESTED (طُلبت) → SENT (أُرسلت للطابعة/نافذة الطباعة — لا تعني خروج الورق) | FAILED | CONFIRMED (أكّدها المستخدم أو مهمة طباعة PRINTED).
-- الطباعة قبل الحفظ النهائي: roll_id فارغ + draft_id + الباركود المحجوز؛ يُربط بالتوب تلقائياً عند إنشائه، ويبقى السجل لو أُلغيت المسودة.
-- عدم التكرار عند المزامنة: batch_id يولّده العميل ويُفرض فريداً مع الباركود (إعادة الإرسال لا تنشئ صفاً ثانياً).
CREATE TABLE IF NOT EXISTS sticker_print_events (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id         uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  batch_id           uuid NOT NULL,
  roll_id            uuid REFERENCES fabric_rolls(id),
  warehouse_id       uuid,
  barcode            text NOT NULL,
  draft_id           uuid,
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
  snapshot           jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_sticker_events_batch_barcode ON sticker_print_events (batch_id, barcode);
CREATE INDEX IF NOT EXISTS idx_sticker_events_roll ON sticker_print_events (company_id, roll_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_sticker_events_barcode ON sticker_print_events (company_id, barcode);
CREATE INDEX IF NOT EXISTS idx_sticker_events_user_time ON sticker_print_events (company_id, printed_by_user_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_sticker_events_time ON sticker_print_events (company_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_sticker_events_wh ON sticker_print_events (company_id, warehouse_id, requested_at DESC);

-- ربط الطباعة السابقة للحفظ بالتوب عند إنشائه (بالباركود نفسه، دون تغيير أي صف آخر)
CREATE OR REPLACE FUNCTION link_sticker_events_to_roll() RETURNS trigger AS $$
BEGIN
  UPDATE sticker_print_events SET roll_id = NEW.id WHERE company_id = NEW.company_id AND barcode = NEW.barcode AND roll_id IS NULL;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_fabric_rolls_link_sticker_events ON fabric_rolls;
CREATE TRIGGER trg_fabric_rolls_link_sticker_events AFTER INSERT ON fabric_rolls FOR EACH ROW EXECUTE FUNCTION link_sticker_events_to_roll();
