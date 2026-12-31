-- C-016: إلغاء قص قبل تسعيره. توسعة فقط: حالة جديدة وثلاثة أعمدة، ولا يتغيّر أي صف موجود.
-- لا علاقة لها بالمسودتين 306 و307.
ALTER TABLE fabric_roll_cuts
  ADD COLUMN IF NOT EXISTS cancel_reason text,
  ADD COLUMN IF NOT EXISTS cancelled_at timestamptz,
  ADD COLUMN IF NOT EXISTS cancelled_by_user_id uuid REFERENCES users(id);

ALTER TABLE fabric_roll_cuts DROP CONSTRAINT IF EXISTS fabric_roll_cuts_pricing_status_chk;
ALTER TABLE fabric_roll_cuts ADD CONSTRAINT fabric_roll_cuts_pricing_status_chk
  CHECK (pricing_status IN ('PENDING', 'PRICED', 'CANCELLED'));

ALTER TABLE roll_cut_dispatches DROP CONSTRAINT IF EXISTS roll_cut_dispatches_status_check;
ALTER TABLE roll_cut_dispatches ADD CONSTRAINT roll_cut_dispatches_status_check
  CHECK (status IN ('UNPRICED', 'PRICED', 'CANCELLED'));

-- C-030: صلاحية مستقلة «إلغاء القص قبل تسعيره» للمدير وموظف المستودع (قرار بشير 31/12/2026).
INSERT INTO permissions (code, name, category)
VALUES ('inventory.cut_cancel', 'إلغاء القص قبل تسعيره', 'inventory')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_id)
SELECT r.id, p.id
  FROM roles r CROSS JOIN permissions p
 WHERE r.code IN ('admin', 'inventory', 'warehouse') AND p.code = 'inventory.cut_cancel'
ON CONFLICT DO NOTHING;

-- موظف المستودع بصلاحيات مخصّصة: من يستطيع القص اليوم («إضافة» على الأتواب) يستطيع إلغاءه. غير موظفي المستودع لا يُمنحون شيئاً.
INSERT INTO user_permission_grants (user_id, company_id, permission_code, granted_by)
SELECT g.user_id, g.company_id, 'p:inventory.cut_cancel.cancel', g.granted_by
  FROM user_permission_grants g
  JOIN users u ON u.id = g.user_id AND u.company_id = g.company_id
 WHERE u.role IN ('inventory', 'warehouse') AND u.perm_mode = 'CUSTOM'
   AND g.permission_code = 'p:inventory.rolls.create'
ON CONFLICT (user_id, permission_code) DO NOTHING;
