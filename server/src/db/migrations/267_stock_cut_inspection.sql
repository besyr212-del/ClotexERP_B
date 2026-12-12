-- 267: القص المخزني (دون بيع) + دورة الفحص والجودة (إرسال/استلام/نتائج/مسودة استلام/اعتماد) + سجل طباعة الستيكرات.
-- لا تُعدَّل أي بيانات قائمة؛ أعمدة وجداول جديدة فقط.

-- تصنيف التوب بعد الفحص (الحالة تبقى كما هي؛ الحجب يتم بـ inspection_hold_ref الموجود أصلاً ويفرضه assertNoQualityHold)
ALTER TABLE fabric_rolls ADD COLUMN IF NOT EXISTS inspection_disposition text;
ALTER TABLE fabric_rolls DROP CONSTRAINT IF EXISTS fabric_rolls_inspection_disposition_chk;
ALTER TABLE fabric_rolls ADD CONSTRAINT fabric_rolls_inspection_disposition_chk
  CHECK (inspection_disposition IS NULL OR inspection_disposition IN ('GOOD','SECOND_GRADE','DEFECTIVE','REWORK','PENDING_DECISION','REMNANT','SCRAP_PENDING','SCRAPPED'));

-- ───────── القص المخزني ─────────
CREATE TABLE IF NOT EXISTS stock_cut_dispatches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  dispatch_no text NOT NULL,
  movement_date date NOT NULL DEFAULT CURRENT_DATE,
  reason text,
  notes text,
  status text NOT NULL DEFAULT 'CONFIRMED' CHECK (status IN ('CONFIRMED','VOID')),
  request_key text,
  created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, dispatch_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_stock_cut_request_key ON stock_cut_dispatches(company_id, request_key) WHERE request_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS stock_cut_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dispatch_id uuid NOT NULL REFERENCES stock_cut_dispatches(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  original_roll_id uuid NOT NULL REFERENCES fabric_rolls(id),
  original_barcode text NOT NULL,
  length_before_m numeric(14,3) NOT NULL,
  weight_before_kg numeric(14,3),
  piece_roll_id uuid NOT NULL REFERENCES fabric_rolls(id),
  piece_barcode text NOT NULL,
  piece_seq int NOT NULL,
  is_original boolean NOT NULL DEFAULT false,
  length_after_m numeric(14,3) NOT NULL CHECK (length_after_m > 0),
  weight_after_kg numeric(14,3)
);
CREATE INDEX IF NOT EXISTS idx_stock_cut_lines_dispatch ON stock_cut_lines(dispatch_id);
CREATE INDEX IF NOT EXISTS idx_stock_cut_lines_piece ON stock_cut_lines(piece_roll_id);

-- ───────── أنواع العيوب (قابلة للإدارة) ─────────
CREATE TABLE IF NOT EXISTS inspection_defect_types (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  code text NOT NULL,
  name_ar text NOT NULL,
  is_active boolean NOT NULL DEFAULT true,
  sort_order int NOT NULL DEFAULT 100,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, code)
);

-- ───────── إرسالية الإرسال إلى الفحص ─────────
CREATE TABLE IF NOT EXISTS inspection_dispatches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  dispatch_no text NOT NULL,
  movement_date date NOT NULL DEFAULT CURRENT_DATE,
  status text NOT NULL DEFAULT 'SENT' CHECK (status IN ('SENT','IN_PROGRESS','CLOSED','VOID')),
  reason text,
  notes text,
  request_key text,
  created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, dispatch_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_inspection_dispatch_request_key ON inspection_dispatches(company_id, request_key) WHERE request_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS inspection_dispatch_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dispatch_id uuid NOT NULL REFERENCES inspection_dispatches(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  roll_id uuid NOT NULL REFERENCES fabric_rolls(id),
  barcode text NOT NULL,
  source_type text NOT NULL,
  source_doc_no text,
  source_doc_id uuid,
  length_sent_m numeric(14,3) NOT NULL,
  weight_sent_kg numeric(14,3),
  warehouse_id uuid REFERENCES warehouses(id),
  location_id uuid,
  line_status text NOT NULL DEFAULT 'SENT' CHECK (line_status IN ('SENT','RECEIVED','INSPECTED','IN_RECEIPT','RETURNED','CANCELLED')),
  received_at timestamptz,
  received_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  -- نتيجة الفحص
  result_code text CHECK (result_code IS NULL OR result_code IN ('OK','OK_TRIMMED','SPLIT','SECOND_GRADE','DEFECTIVE','REWORK','PENDING_DECISION')),
  length_after_m numeric(14,3),
  weight_after_kg numeric(14,3),
  defect_length_m numeric(14,3),
  defect_type_id uuid REFERENCES inspection_defect_types(id),
  responsible_party text,
  defect_fate text CHECK (defect_fate IS NULL OR defect_fate IN ('REMNANT','SECOND_GRADE','SCRAP_PENDING','REWORK','PENDING_DECISION')),
  variance_m numeric(14,3),
  defect_pct numeric(7,3),
  result_notes text,
  inspected_at timestamptz,
  inspected_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_insp_lines_dispatch ON inspection_dispatch_lines(dispatch_id);
CREATE INDEX IF NOT EXISTS idx_insp_lines_roll ON inspection_dispatch_lines(roll_id);
-- التوب لا يكون إلا في إرسالية فحص مفتوحة واحدة (منع الإرسال المكرر)
CREATE UNIQUE INDEX IF NOT EXISTS uq_insp_line_open_roll ON inspection_dispatch_lines(roll_id) WHERE line_status <> 'RETURNED' AND line_status <> 'CANCELLED';

-- القطع الناتجة عن الفحص (صالحة/معيبة) — الباركودات تُحجز عند التسجيل قبل أي طباعة
CREATE TABLE IF NOT EXISTS inspection_result_pieces (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  line_id uuid NOT NULL REFERENCES inspection_dispatch_lines(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  roll_id uuid NOT NULL REFERENCES fabric_rolls(id),
  barcode text NOT NULL,
  seq int NOT NULL,
  kind text NOT NULL CHECK (kind IN ('GOOD','DEFECT')),
  is_original boolean NOT NULL DEFAULT false,
  length_m numeric(14,3) NOT NULL,
  weight_kg numeric(14,3),
  fate text CHECK (fate IS NULL OR fate IN ('REMNANT','SECOND_GRADE','SCRAP_PENDING','REWORK','PENDING_DECISION')),
  voided boolean NOT NULL DEFAULT false,
  scrap_approved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  scrap_approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_insp_pieces_line ON inspection_result_pieces(line_id);

-- ───────── إرسالية الاستلام من الفحص (مسودة ← مرسلة ← معتمدة / معادة) ─────────
CREATE TABLE IF NOT EXISTS inspection_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  receipt_no text NOT NULL,
  dispatch_id uuid NOT NULL REFERENCES inspection_dispatches(id),
  movement_date date NOT NULL DEFAULT CURRENT_DATE,
  status text NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT','SUBMITTED','RETURNED','APPROVED','VOID')),
  notes text,
  request_key text,
  return_reason text,
  created_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  submitted_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  submitted_at timestamptz,
  returned_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  returned_at timestamptz,
  approved_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (company_id, receipt_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_inspection_receipt_request_key ON inspection_receipts(company_id, request_key) WHERE request_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS inspection_receipt_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  receipt_id uuid NOT NULL REFERENCES inspection_receipts(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  dispatch_line_id uuid NOT NULL REFERENCES inspection_dispatch_lines(id),
  warehouse_id uuid REFERENCES warehouses(id),
  location_id uuid,
  verified_at timestamptz,
  UNIQUE (receipt_id, dispatch_line_id)
);

-- ───────── سجل طباعة الستيكرات (لتنبيه «أعد الطباعة» عند تغيّر الطول/الوزن) ─────────
CREATE TABLE IF NOT EXISTS roll_sticker_prints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  roll_id uuid NOT NULL REFERENCES fabric_rolls(id),
  barcode text NOT NULL,
  printed_length_m numeric(14,3),
  printed_weight_kg numeric(14,3),
  context_type text,
  context_id uuid,
  reprint boolean NOT NULL DEFAULT false,
  printed_by_user_id uuid REFERENCES users(id) ON DELETE SET NULL,
  printed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_roll_sticker_prints_roll ON roll_sticker_prints(roll_id, printed_at DESC);
