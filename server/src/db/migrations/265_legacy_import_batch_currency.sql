-- سجل دفعة استيراد كشف الحساب القديم: عملة الملف وملخص المستندات المسجّلة كقيود (إضافي فقط، آمن لإعادة التشغيل).
ALTER TABLE customer_legacy_statement_batches ADD COLUMN IF NOT EXISTS currency_code text;
ALTER TABLE customer_legacy_statement_batches ADD COLUMN IF NOT EXISTS summary jsonb NOT NULL DEFAULT '{}'::jsonb;
