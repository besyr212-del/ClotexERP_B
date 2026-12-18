-- مرفقات ملف العميل/المورد (روابط https أو مسارات /uploads/ كبقية النظام). إضافة فقط؛ الإزالة «منطقية» فيبقى الأثر.
CREATE TABLE IF NOT EXISTS party_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  party_kind text NOT NULL CHECK (party_kind IN ('CUSTOMER','SUPPLIER')),
  party_id uuid NOT NULL,
  title text NOT NULL CHECK (length(trim(title)) > 0),
  url text NOT NULL CHECK (length(trim(url)) > 0),
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  removed_at timestamptz,
  removed_by uuid REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_party_attachments_party ON party_attachments(company_id, party_kind, party_id) WHERE removed_at IS NULL;
