-- N-0251: Safe idempotent dispatch snapshot columns on external_job_lines
-- Preserves sent lot_no, design_code, color_code, and backfills missing sent_* snapshot fields from linked rolls.

ALTER TABLE external_job_lines
  ADD COLUMN IF NOT EXISTS sent_lot_no text,
  ADD COLUMN IF NOT EXISTS sent_design_code text,
  ADD COLUMN IF NOT EXISTS sent_color_code text;

-- Safe backfill for existing lines where snapshot columns are NULL
UPDATE external_job_lines ejl
SET
  sent_item_id   = COALESCE(ejl.sent_item_id, fr.item_id),
  sent_color_id  = COALESCE(ejl.sent_color_id, fr.color_id),
  sent_barcode   = COALESCE(ejl.sent_barcode, fr.barcode),
  sent_length_m  = COALESCE(ejl.sent_length_m, fr.length_m),
  sent_weight_kg = COALESCE(ejl.sent_weight_kg, fr.actual_weight_kg, fr.calculated_weight_kg),
  sent_lot_no    = COALESCE(ejl.sent_lot_no, NULLIF(btrim(fr.lot_no), '')),
  sent_design_code = COALESCE(ejl.sent_design_code, NULLIF(btrim(fi.design_no), ''), NULLIF(btrim(fi.supplier_code), ''), NULLIF(btrim(fi.internal_code), '')),
  sent_color_code  = COALESCE(ejl.sent_color_code, NULLIF(btrim(fc.color_code), ''))
FROM fabric_rolls fr
LEFT JOIN fabric_items fi ON fi.id = fr.item_id
LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
WHERE ejl.roll_id = fr.id
  AND (
    ejl.sent_item_id IS NULL
    OR ejl.sent_color_id IS NULL
    OR ejl.sent_barcode IS NULL
    OR ejl.sent_length_m IS NULL
    OR ejl.sent_weight_kg IS NULL
    OR ejl.sent_lot_no IS NULL
    OR ejl.sent_design_code IS NULL
    OR ejl.sent_color_code IS NULL
  );
