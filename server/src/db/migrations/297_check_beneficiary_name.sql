-- إضافية بحتة: «اسم المستفيد» على الشيك (نص حر اختياري). الشيكات السابقة تبقى NULL بلا تغيير؛ لا أثر على القيود/الأرصدة/التحصيل.
ALTER TABLE checks ADD COLUMN IF NOT EXISTS beneficiary_name text;
