-- 311: تجميد لقطات الجرد المغلق ولقطات أطوال وأوزان الحجوزات (N-0250: P0-04 / QA17-02 / QA20-03).
-- إضافي وقابل للتكرار بالكامل (IF NOT EXISTS) مع تعبئة رجعية آمنة دون المساس بأي بيانات قائمة.

ALTER TABLE stocktake_sessions
  ADD COLUMN IF NOT EXISTS snapshot_json jsonb,
  ADD COLUMN IF NOT EXISTS snapshot_at timestamptz;

ALTER TABLE stock_reservation_rolls
  ADD COLUMN IF NOT EXISTS reserved_length_m numeric(14,3),
  ADD COLUMN IF NOT EXISTS reserved_actual_weight_kg numeric(14,3),
  ADD COLUMN IF NOT EXISTS reserved_calculated_weight_kg numeric(14,3),
  ADD COLUMN IF NOT EXISTS reserved_entry_basis text;

UPDATE stock_reservation_rolls srr
   SET reserved_length_m = fr.length_m,
       reserved_actual_weight_kg = fr.actual_weight_kg,
       reserved_calculated_weight_kg = fr.calculated_weight_kg,
       reserved_entry_basis = fr.entry_basis
  FROM fabric_rolls fr
 WHERE fr.id = srr.roll_id
   AND fr.company_id = srr.company_id
   AND srr.reserved_length_m IS NULL;
