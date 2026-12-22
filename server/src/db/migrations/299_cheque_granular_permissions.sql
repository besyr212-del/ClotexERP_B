-- CHEQUE_POLICY_V2: فصل صلاحيات الشيكات (إيداع بنكي / تأكيد التحصيل / تسجيل ارتجاع) عن «اعتماد».
-- كل من كان يحمل «اعتماد» على خزينة الشيكات يحتفظ بما كان يستطيعه: تُمنح له الصلاحيات الثلاث الجديدة، ويُقيّدها المدير لاحقاً كما يشاء.
INSERT INTO user_permission_grants (user_id, company_id, permission_code, granted_by)
SELECT g.user_id, g.company_id, 'p:treasury.checks.' || a.action, g.granted_by
  FROM user_permission_grants g
  CROSS JOIN (VALUES ('deposit'), ('collect'), ('recordReturn')) AS a(action)
 WHERE g.permission_code = 'p:treasury.checks.approve'
ON CONFLICT (user_id, permission_code) DO NOTHING;
