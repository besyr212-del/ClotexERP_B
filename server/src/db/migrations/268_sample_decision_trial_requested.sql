-- قرار العميل «طلب تجربة»: يُعيد فتح مرحلة التنفيذ. توسيع قيد القيم فقط؛ لا تغيير على البيانات.
ALTER TABLE sample_customer_decisions DROP CONSTRAINT IF EXISTS sample_customer_decisions_decision_check;
ALTER TABLE sample_customer_decisions ADD CONSTRAINT sample_customer_decisions_decision_check CHECK (decision IN
  ('AWAITING_SEND','SENT','AWAITING_DECISION','SAMPLE_APPROVED','PRICE_APPROVED','REVISION_REQUESTED','SAMPLE_REJECTED','PRICE_REJECTED','NO_RESPONSE','ORDER_CONFIRMED','TRIAL_REQUESTED'));
