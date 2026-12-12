-- تاريخ الحركة (يحدده المستخدم) مفصول عن created_at (تاريخ التسجيل الفعلي الذي يسجله النظام)
ALTER TABLE intake_dispatch_slips ADD COLUMN IF NOT EXISTS movement_date date;
UPDATE intake_dispatch_slips SET movement_date = (created_at AT TIME ZONE 'UTC')::date WHERE movement_date IS NULL;
ALTER TABLE intake_dispatch_slips ALTER COLUMN movement_date SET DEFAULT CURRENT_DATE;
ALTER TABLE intake_dispatch_slips ALTER COLUMN movement_date SET NOT NULL;
ALTER TABLE intake_operations ADD COLUMN IF NOT EXISTS movement_date date;
