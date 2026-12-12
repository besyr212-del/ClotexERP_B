-- نوعا الكارتيلة الخارجية: TREE = خارجية مرتبطة بشجرة التصنيفات، STANDALONE = خارجية مستقلة بحتة.
-- NULL = كارتيلات قائمة قبل هذا الترحيل (لا تُصنَّف ولا تُربط تلقائياً؛ القرار للمستخدم).
-- لا تعديل لأي بيانات قائمة.
ALTER TABLE cartela_labels ADD COLUMN IF NOT EXISTS external_kind text;
ALTER TABLE cartela_labels DROP CONSTRAINT IF EXISTS cartela_labels_external_kind_chk;
ALTER TABLE cartela_labels ADD CONSTRAINT cartela_labels_external_kind_chk CHECK (external_kind IS NULL OR external_kind IN ('TREE', 'STANDALONE'));
