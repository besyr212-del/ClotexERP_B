-- 310: أرشفة النسخ المرتبطة بألوان مفصولة (بما فيها KC) وتجميد هوية العهد وقت التسليم وعند تغيير الربط (N-0243).
CREATE TABLE IF NOT EXISTS cartela_archived_copies (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  copy_id uuid NOT NULL REFERENCES cartela_copies(id) ON DELETE CASCADE,
  cartela_label_id uuid NOT NULL REFERENCES cartela_labels(id) ON DELETE CASCADE,
  archived_at timestamptz NOT NULL DEFAULT now(),
  snapshot jsonb NOT NULL,
  PRIMARY KEY (company_id, copy_id)
);
CREATE INDEX IF NOT EXISTS idx_cartela_archived_copies_label
  ON cartela_archived_copies(company_id, cartela_label_id);

CREATE TABLE IF NOT EXISTS cartela_custody_line_snapshots (
  company_id uuid NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  line_id uuid NOT NULL REFERENCES cartela_custody_lines(id) ON DELETE CASCADE,
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, line_id)
);
