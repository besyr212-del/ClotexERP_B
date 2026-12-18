-- موقع الإرسالية المصنعية (اختياري): معرّف الموقع + لقطة تاريخية للاسم والرابط وقت الإنشاء،
-- فلا يتغير الموقع المطبوع على المستند القديم إن عُدّل موقع المورد أو أُلغي لاحقاً. إضافة فقط.
ALTER TABLE external_jobs ADD COLUMN IF NOT EXISTS dispatch_location_id uuid REFERENCES party_locations(id);
ALTER TABLE external_jobs ADD COLUMN IF NOT EXISTS dispatch_location_name text;
ALTER TABLE external_jobs ADD COLUMN IF NOT EXISTS dispatch_location_url text;
