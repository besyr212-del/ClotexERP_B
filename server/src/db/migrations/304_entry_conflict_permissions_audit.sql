-- N-0226: أسباب قرارات مسودات تعارض الإدخال + نوع القرار. لا منح صلاحيات تلقائي لأي مستخدم.
ALTER TABLE entry_conflict_drafts ADD COLUMN IF NOT EXISTS decision_reason text;
ALTER TABLE entry_conflict_drafts ADD COLUMN IF NOT EXISTS decision text;
