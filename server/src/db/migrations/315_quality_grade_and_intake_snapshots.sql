-- 315_quality_grade_and_intake_snapshots.sql
-- N-0257:
-- 1) Add quality_grade column to fabric_rolls (FIRST / SECOND_GRADE / SCRAP_PENDING / REWORK / DEFECTIVE)
--    with safe backfill from inspection_disposition.
-- 2) Add historical item/color snapshot columns to intake_operation_lines (if table exists).

ALTER TABLE fabric_rolls
  ADD COLUMN IF NOT EXISTS quality_grade TEXT NOT NULL DEFAULT 'FIRST';

UPDATE fabric_rolls
   SET quality_grade = CASE
     WHEN inspection_disposition = 'SECOND_GRADE' THEN 'SECOND_GRADE'
     WHEN inspection_disposition IN ('SCRAP_PENDING', 'SCRAPPED') THEN 'SCRAP_PENDING'
     WHEN inspection_disposition = 'REWORK' THEN 'REWORK'
     WHEN inspection_disposition IN ('DEFECTIVE', 'PENDING_DECISION') THEN 'DEFECTIVE'
     ELSE 'FIRST'
   END
 WHERE quality_grade = 'FIRST'
   AND inspection_disposition IS NOT NULL
   AND inspection_disposition IN ('SECOND_GRADE', 'SCRAP_PENDING', 'SCRAPPED', 'REWORK', 'DEFECTIVE', 'PENDING_DECISION');

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = current_schema() AND table_name = 'intake_operation_lines'
  ) THEN
    ALTER TABLE intake_operation_lines ADD COLUMN IF NOT EXISTS item_name_snapshot TEXT;
    ALTER TABLE intake_operation_lines ADD COLUMN IF NOT EXISTS item_code_snapshot TEXT;
    ALTER TABLE intake_operation_lines ADD COLUMN IF NOT EXISTS color_name_snapshot TEXT;
    ALTER TABLE intake_operation_lines ADD COLUMN IF NOT EXISTS color_code_snapshot TEXT;
  END IF;
END $$;
