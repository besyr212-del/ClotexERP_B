-- أرصدة دائنة سابقة للعملاء قيد المراجعة: لا تُرحَّل تلقائياً إلى «دفعات مقدّمة من العملاء» عند الحركة القادمة (قرار نبيل 2026-12-22).
-- المزامنة التلقائية تتجاهل مقدار الحجز عند احتساب ما يُنقل إلى حساب الدفعات المقدّمة.
CREATE TABLE IF NOT EXISTS customer_credit_holds (
  company_id uuid NOT NULL REFERENCES companies(id),
  customer_id uuid NOT NULL REFERENCES customers(id),
  currency_code text NOT NULL,
  amount numeric(18,2) NOT NULL CHECK (amount >= 0),
  reason text,
  created_by_user_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (company_id, customer_id, currency_code)
);
