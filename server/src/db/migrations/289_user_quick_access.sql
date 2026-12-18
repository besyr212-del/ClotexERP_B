-- الوصول السريع لكل مستخدم (محفوظ في قاعدة البيانات ليظهر من أي جهاز). إضافة فقط.
-- كل صف اختصار لأي شاشة (مسار تطبيق، وقد يحمل فلاتر في الاستعلام). الصلاحية تُفحص عند العرض بحسب صلاحيات المستخدم الحالية،
-- فيبقى الاختصار محفوظاً ويظهر تلقائياً إن مُنحت الصلاحية لاحقاً، ولا يظهر لمن لا يملكها.
CREATE TABLE IF NOT EXISTS user_quick_access (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label text,
  label_key text,
  path text NOT NULL CHECK (path LIKE '/%' AND length(path) <= 400),
  icon text,
  group_name text,
  pinned boolean NOT NULL DEFAULT false,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (label IS NOT NULL OR label_key IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_user_quick_access_user ON user_quick_access(company_id, user_id, sort_order);
-- وجود صف هنا يعني أن المستخدم خصّص/رُحِّلت اختصاراته؛ غيابه = عرض الافتراضي دون حفظ.
CREATE TABLE IF NOT EXISTS user_quick_access_prefs (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  source text NOT NULL DEFAULT 'USER',
  updated_at timestamptz NOT NULL DEFAULT now()
);
