-- C-124: دقائق الإذن بلا خصم في الشهر (تأخير أو انصراف بإذن)، ضمن قواعد الشهر وبتاريخ سريانها. فارغ = لا شيء مجاني، كما كان.
-- إضافة فقط، بلا تعديل أي صف موجود.
ALTER TABLE hr_payroll_rules ADD COLUMN IF NOT EXISTS free_permission_minutes integer CHECK (free_permission_minutes BETWEEN 0 AND 6000);
