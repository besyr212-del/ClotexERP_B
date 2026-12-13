-- يسمح بطلب إذن تعديل إرسالية بعد ترحيلها/اعتمادها (تعديل غير مالي فقط: التاريخ وبيانات الأتواب).
ALTER TABLE edit_requests DROP CONSTRAINT IF EXISTS edit_requests_entity_type_check;
ALTER TABLE edit_requests ADD CONSTRAINT edit_requests_entity_type_check
  CHECK (entity_type IN ('CUSTOMER', 'SUPPLIER', 'SALES_INVOICE', 'PURCHASE_INVOICE', 'INTAKE_SLIP'));
