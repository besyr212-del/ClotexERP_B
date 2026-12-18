-- المنطقة الزمنية المحلية لكل فرع (لتحديد «اليوم» في مؤشرات لوحة التحكم والحضور).
-- NULL = المنطقة الافتراضية للنظام (BUSINESS_TIMEZONE). لا يغيّر أي سجل مالي أو مخزني.
ALTER TABLE companies ADD COLUMN IF NOT EXISTS timezone text;

-- فروع الإنتاج المعروفة فقط، ولا تُستبدل قيمة موجودة.
UPDATE companies SET timezone = 'Africa/Cairo'     WHERE timezone IS NULL AND code = 'مصر';
UPDATE companies SET timezone = 'Europe/Istanbul'  WHERE timezone IS NULL AND code = 'تركيا';
UPDATE companies SET timezone = 'Asia/Damascus'    WHERE timezone IS NULL AND code = 'CLOTEX-MAIN';
