-- C-016: إلغاء قص قبل تسعيره. توسعة فقط: حالة جديدة وثلاثة أعمدة، ولا يتغيّر أي صف موجود.
-- لا علاقة لها بالمسودتين 306 و307.
ALTER TABLE fabric_roll_cuts
  ADD COLUMN IF NOT EXISTS cancel_reason text,
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_by_user_id uuid REFERENCES users(id);

ALTER TABLE fabric_roll_cuts DROP CONSTRAINT IF EXISTS fabric_roll_cuts_pricing_status_chk;
ALTER TABLE fabric_roll_cuts ADD CONSTRAINT fabric_roll_cuts_pricing_status_chk
  CHECK (pricing_status IN ('PENDING', 'PRICED', 'CANCELLED'));

ALTER TABLE roll_cut_dispatches DROP CONSTRAINT IF EXISTS roll_cut_dispatches_status_check;
ALTER TABLE roll_cut_dispatches ADD CONSTRAINT roll_cut_dispatches_status_check
  CHECK (status IN ('UNPRICED', 'PRICED', 'CANCELLED'));
