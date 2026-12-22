-- CHEQUE_POLICY_V2: صلاحيات مستقلة جديدة (تظهير، استبدال شيك مرتجع، إعدادات حسابات الشيكات).
-- من كان يحمل «اعتماد» على خزينة الشيكات يحتفظ بقدراته السابقة.
INSERT INTO user_permission_grants (user_id, company_id, permission_code, granted_by)
SELECT g.user_id, g.company_id, 'p:treasury.checks.' || a.action, g.granted_by
  FROM user_permission_grants g
  CROSS JOIN (VALUES ('endorse'), ('replace'), ('settings')) AS a(action)
 WHERE g.permission_code = 'p:treasury.checks.approve'
ON CONFLICT (user_id, permission_code) DO NOTHING;
