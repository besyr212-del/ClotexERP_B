-- مسودة ترحيل 307 — لقطات التصنيف التاريخية للمستندات المعتمدة (DRAFT ONLY — لا يُطبَّق تلقائياً قبل موافقة المالك)
-- الهدف: تجميد اسم الخامة، كود الدسان، اسم اللون، كود اللون، والباركود لحظة إصدار/اعتماد المستند،
-- بحيث لا تتغيّر المستندات التاريخية عند إعادة التسمية أو تبديل الأكواد أو الدمج لاحقاً.
-- تنبيه صريح: الأعمدة الجديدة اختيارية (NULLable). لا يمكن استعادة أسماء تاريخية فُقدت قبل تطبيق هذا الترحيل،
-- وأي تعبئة أولية من الجداول الحية تعكس الأسماء الحالية اليوم فقط وليست سجل ما قبل التعديلات السابقة.

ALTER TABLE external_job_lines ADD COLUMN IF NOT EXISTS taxonomy_snapshot jsonb;
ALTER TABLE external_job_return_lines ADD COLUMN IF NOT EXISTS taxonomy_snapshot jsonb;
ALTER TABLE external_service_billing_lines ADD COLUMN IF NOT EXISTS taxonomy_snapshot jsonb;
ALTER TABLE intake_dispatch_slip_lines ADD COLUMN IF NOT EXISTS taxonomy_snapshot jsonb;
ALTER TABLE inventory_transfer_lines ADD COLUMN IF NOT EXISTS taxonomy_snapshot jsonb;
ALTER TABLE stock_reservation_rolls ADD COLUMN IF NOT EXISTS taxonomy_snapshot jsonb;
ALTER TABLE return_invoice_lines ADD COLUMN IF NOT EXISTS taxonomy_snapshot jsonb;

-- فواتير البيع والشراء تمتلك عمود metadata jsonb جاهزاً وتُقرأ منه اللقطات التاريخية حالياً في invoiceDbMappers / returnInvoiceEligibilityService.
-- هذه الفهارس الجزئية اختيارية ولا تغيّر أي بيانات قائمة:
COMMENT ON COLUMN external_job_lines.taxonomy_snapshot IS 'لقطة تصنيف الخامة واللون والباركود لحظة إرسال/استلام المصنعية الخارجية';
COMMENT ON COLUMN external_job_return_lines.taxonomy_snapshot IS 'لقطة تصنيف التوب المرتجع من المصنعية الخارجية لحظة الاستلام';
COMMENT ON COLUMN external_service_billing_lines.taxonomy_snapshot IS 'لقطة تصنيف الخامات والألوان لحظة التسعير والفوترة';
COMMENT ON COLUMN intake_dispatch_slip_lines.taxonomy_snapshot IS 'لقطة تصنيف التوب لحظة إصدار إرسالية الإدخال/الصرف';
COMMENT ON COLUMN inventory_transfer_lines.taxonomy_snapshot IS 'لقطة تصنيف التوب لحظة تنفيذ التحويل المخزني';
COMMENT ON COLUMN stock_reservation_rolls.taxonomy_snapshot IS 'لقطة تصنيف التوب لحظة تثبيت الحجز';
COMMENT ON COLUMN return_invoice_lines.taxonomy_snapshot IS 'لقطة تصنيف السطر المرتجع لحظة إصدار فاتورة المرتجع';
