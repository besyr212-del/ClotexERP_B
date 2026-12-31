-- C-045: البيع قبل اعتماد تكلفة أمر الإنتاج.
-- 1) الحارس لم يعد يمنع حجز/بيع/قص رولات الإنتاج قبل اعتماد تكلفتها: يُسجَّل البيع «بلا تكلفة بعد»، وعند اعتماد
--    التكلفة تصل إلى المباع وغير المباع معاً (lateManufacturingCostService). التريغر نفسه باقٍ بلا تغيير.
CREATE OR REPLACE FUNCTION guard_manufacturing_uncosted_sale() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RETURN NEW;
END $$;

-- 2) قيد التكلفة المتأخرة: نوعان جديدان فقط على القائمة الحالية (آخرها 314) دون حذف أي نوع.
ALTER TABLE journal_entries DROP CONSTRAINT IF EXISTS journal_entries_source_chk;
ALTER TABLE journal_entries ADD CONSTRAINT journal_entries_source_chk CHECK (source_type IN (
  'VOUCHER', 'VOUCHER_REVERSAL', 'RETURN_INVOICE', 'RETURN_INVOICE_REVERSAL',
  'PAYROLL_ACCRUAL', 'PAYROLL_PAYMENT', 'PAYROLL_PAYMENT_REVERSAL', 'PAYROLL_REVERSAL',
  'MANUAL', 'OPENING', 'SYSTEM',
  'SALES_INVOICE', 'SALES_INVOICE_REVERSAL',
  'PURCHASE_INVOICE', 'PURCHASE_INVOICE_REVERSAL',
  'CUSTOMER_DISCOUNT', 'CUSTOMER_DISCOUNT_REVERSAL',
  'OPERATING_EXPENSE', 'OPERATING_EXPENSE_REVERSAL',
  'EXTERNAL_JOB_FEE', 'EXTERNAL_JOB_FEE_REVERSAL', 'EXTERNAL_JOB_FEE_ADJUSTMENT',
  'OPENING_CHECK_DEPOSIT', 'OPENING_CHECK_RETURN',
  'CHECK_DEPOSIT', 'CHECK_RETURN',
  'EXTERNAL_COMPENSATION', 'EXTERNAL_COMPENSATION_REVERSAL',
  'PARTNER_TXN', 'PARTNER_TXN_REVERSAL',
  'CUSTODY_SETTLEMENT', 'CUSTODY_SETTLEMENT_REVERSAL',
  'CHEQUE_POLICY_V2_MIGRATION', 'CUSTOMER_ADVANCE_RECLASS', 'CHECK_FEE',
  'INVENTORY_WASTE', 'INVENTORY_WASTE_REVERSAL',
  'INVENTORY_OPENING', 'INVENTORY_OPENING_REVERSAL',
  'LATE_COGS', 'LATE_COGS_REVERSAL'
));

-- قيد تكلفة متأخرة واحد فقط لكل سطر بيع/حركة مرتجع (لا تكرار حتى مع التزامن).
CREATE UNIQUE INDEX IF NOT EXISTS idx_journal_entries_late_cogs
  ON journal_entries(company_id, source_type, source_id)
  WHERE source_id IS NOT NULL AND source_type IN ('LATE_COGS', 'LATE_COGS_REVERSAL');
