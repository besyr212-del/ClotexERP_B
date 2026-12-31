-- C-032: صلاحية مستقلة «مجاميع الصناديق والمقبوضات والمدفوعات بالشاشة الرئيسية» (قرار بشير 31/12/2026).
-- الافتراضي: المدير والمحاسب. المنح يتم مرة واحدة فقط مع إنشاء الصلاحية: إعادة التشغيل لا تعيد ما ألغاه المدير.
DO $$
DECLARE
  new_id permissions.id%TYPE;
BEGIN
  INSERT INTO permissions (code, name, category)
  VALUES ('dashboard.cash_totals', 'مجاميع الصناديق والمقبوضات والمدفوعات بالشاشة الرئيسية', 'dashboard')
  ON CONFLICT (code) DO NOTHING
  RETURNING id INTO new_id;
  IF new_id IS NULL THEN
    RETURN;
  END IF;

  INSERT INTO roles (code, name) VALUES ('admin', 'مدير النظام'), ('accountant', 'محاسب') ON CONFLICT (code) DO NOTHING;
  INSERT INTO role_permissions (role_id, permission_id)
  SELECT r.id, new_id FROM roles r WHERE r.code IN ('admin', 'accountant')
  ON CONFLICT DO NOTHING;

  -- المحاسب بصلاحيات مخصّصة يحصل عليها ليبقى يرى المجاميع، ويمكن إلغاؤها عنه من شاشة الصلاحيات.
  INSERT INTO user_permission_grants (user_id, company_id, permission_code)
  SELECT u.id, u.company_id, 'p:dashboard.cash_totals.view'
    FROM users u
   WHERE u.role = 'accountant' AND u.perm_mode = 'CUSTOM' AND u.company_id IS NOT NULL
  ON CONFLICT (user_id, permission_code) DO NOTHING;
END $$;
