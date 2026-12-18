-- تخطيط لوحة التحكم لكل مستخدم: ترتيب المؤشرات وإخفاؤها (يُحفظ في الحساب ويظهر من أي جهاز). إضافة فقط.
-- لا يغيّر الصلاحيات: المؤشر غير المسموح لا تصل بياناته من الخادم أصلاً مهما كان التخطيط المحفوظ.
CREATE TABLE IF NOT EXISTS user_dashboard_layout (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  widgets jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
