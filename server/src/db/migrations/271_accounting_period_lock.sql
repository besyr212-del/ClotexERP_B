-- إقفال الفترات المحاسبية: لا تُنشأ ولا تُعدَّل حركات بتاريخ <= locked_through
CREATE TABLE IF NOT EXISTS accounting_period_locks (
  company_id uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
  locked_through date NOT NULL,
  reason text,
  updated_by_user_id uuid,
  updated_at timestamptz NOT NULL DEFAULT now()
);
