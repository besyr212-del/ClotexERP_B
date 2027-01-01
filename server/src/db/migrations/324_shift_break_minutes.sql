-- C-072: مدة الاستراحة في الوردية، بالدقائق. للعرض فقط: لا تدخل في حساب الساعات ولا الإضافي.
ALTER TABLE attendance_shift_types
  ADD COLUMN IF NOT EXISTS break_minutes integer NOT NULL DEFAULT 0;
ALTER TABLE attendance_shift_types DROP CONSTRAINT IF EXISTS attendance_shift_types_break_minutes_chk;
ALTER TABLE attendance_shift_types
  ADD CONSTRAINT attendance_shift_types_break_minutes_chk CHECK (break_minutes BETWEEN 0 AND 480);
