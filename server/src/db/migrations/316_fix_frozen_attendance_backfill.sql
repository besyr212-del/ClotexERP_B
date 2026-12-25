-- N-0258: Safe additive idempotent backfill to correct legacy frozen monthly attendance
-- rows that miscounted absences/leaves as present days (DW1-08).
-- Does NOT touch draft migrations 306 or 307.

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = 'monthly_attendance_reviews'
  ) AND EXISTS (
    SELECT 1 FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = 'attendance_daily_records'
  ) THEN
    UPDATE monthly_attendance_reviews m
       SET days_present = sub.actual_present
      FROM (
        SELECT r.company_id,
               r.employee_id,
               EXTRACT(MONTH FROM r.attendance_date)::int AS period_month,
               EXTRACT(YEAR FROM r.attendance_date)::int AS period_year,
               COUNT(*) FILTER (WHERE r.check_in_time IS NOT NULL OR r.check_out_time IS NOT NULL)::int AS actual_present
          FROM attendance_daily_records r
         GROUP BY 1, 2, 3, 4
      ) sub
     WHERE m.company_id = sub.company_id
       AND m.employee_id = sub.employee_id
       AND m.period_month = sub.period_month
       AND m.period_year = sub.period_year
       AND m.status = 'APPROVED'
       AND m.days_present > sub.actual_present;
  END IF;
END $$;
