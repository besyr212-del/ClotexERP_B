-- 308: فهارس أداء سجل الرقابة والتدقيق للعملاء والموردين (N-0238)
-- ملاحظة: الترقيم 308 يتجاوز عن عمد مسودتي 306 و 307 في draft_migrations دون المساس بهما.
-- جميع الفهارس إضافية للقراءة الآمنة فقط (CREATE INDEX IF NOT EXISTS) ولا تعدّل أي بيانات أو قيود.

-- 1) سجل التدقيق العام audit_logs: تسريع فهرسة أحدث الأحداث والبحث حسب الطرف ومفتاح منع التكرار والأحداث التاريخية
CREATE INDEX IF NOT EXISTS idx_audit_logs_company_created_desc
  ON audit_logs (company_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_audit_logs_party_audit_type_created
  ON audit_logs (company_id, (details->>'partyType'), created_at DESC, id DESC)
  WHERE (details->>'_partyAudit') = 'true';

CREATE INDEX IF NOT EXISTS idx_audit_logs_party_audit_party_txt
  ON audit_logs (company_id, (details->>'partyType'), (details->>'partyId'), created_at DESC, id DESC)
  WHERE (details->>'_partyAudit') = 'true' AND (details->>'partyId') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_audit_logs_party_audit_event_key
  ON audit_logs (company_id, (details->>'eventKey'))
  WHERE (details->>'_partyAudit') = 'true' AND (details->>'eventKey') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_audit_logs_party_audit_pl_id
  ON audit_logs (company_id, (details->>'partyLogId'))
  WHERE (details->>'_partyAudit') = 'true' AND (details->>'partyLogId') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_audit_logs_legacy_party_actions
  ON audit_logs (company_id, created_at DESC, id DESC)
  WHERE COALESCE(details->>'_partyAudit', '') <> 'true'
    AND action IN (
      'OPENING_BALANCE_POSTED',
      'OPENING_BALANCE_VOIDED',
      'VOUCHER_CREATED',
      'VOUCHER_CONFIRMED',
      'CHECK_BENEFICIARY_EDITED',
      'CUSTOMER_ORDER_TOLERANCE',
      'SERVICE_INVOICE_REVISED'
    );

CREATE INDEX IF NOT EXISTS idx_audit_logs_legacy_entity
  ON audit_logs (company_id, action, entity_id)
  WHERE action IN (
    'OPENING_BALANCE_POSTED',
    'OPENING_BALANCE_VOIDED',
    'VOUCHER_CREATED',
    'VOUCHER_CONFIRMED',
    'SERVICE_INVOICE_REVISED'
  );

-- 2) العملاء والموردون
CREATE INDEX IF NOT EXISTS idx_customers_company_created_desc
  ON customers (company_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_suppliers_company_created_desc
  ON suppliers (company_id, created_at DESC, id DESC);

-- 3) فواتير المبيعات والمشتريات
CREATE INDEX IF NOT EXISTS idx_sales_inv_company_created_desc
  ON sales_invoices (company_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_sales_inv_company_confirmed_desc
  ON sales_invoices (company_id, confirmed_at DESC, id DESC)
  WHERE confirmed_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sales_inv_company_voided_desc
  ON sales_invoices (company_id, COALESCE(voided_at, updated_at) DESC, id DESC)
  WHERE document_status = 'VOIDED';

CREATE INDEX IF NOT EXISTS idx_purchase_inv_company_created_desc
  ON purchase_invoices (company_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_purchase_inv_company_confirmed_desc
  ON purchase_invoices (company_id, confirmed_at DESC, id DESC)
  WHERE confirmed_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_purchase_inv_company_voided_desc
  ON purchase_invoices (company_id, COALESCE(voided_at, updated_at) DESC, id DESC)
  WHERE document_status = 'VOIDED';

-- 4) السندات
CREATE INDEX IF NOT EXISTS idx_vouchers_company_party_created
  ON vouchers (company_id, party_type, party_id, created_at DESC)
  WHERE party_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_vouchers_company_party_type_created_desc
  ON vouchers (company_id, party_type, created_at DESC, id DESC)
  WHERE party_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_vouchers_company_party_type_confirmed_desc
  ON vouchers (company_id, party_type, COALESCE(confirmed_at, created_at) DESC, id DESC)
  WHERE party_id IS NOT NULL AND (confirmed_at IS NOT NULL OR status IN ('CONFIRMED', 'CANCELLED'));

CREATE INDEX IF NOT EXISTS idx_vouchers_company_party_type_cancelled_desc
  ON vouchers (company_id, party_type, COALESCE(cancelled_at, updated_at) DESC, id DESC)
  WHERE party_id IS NOT NULL AND status = 'CANCELLED';

-- 5) المرتجعات
CREATE INDEX IF NOT EXISTS idx_return_inv_company_type_created_desc
  ON return_invoices (company_id, return_type, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_return_inv_company_type_posted_desc
  ON return_invoices (company_id, return_type, COALESCE(posted_at, created_at) DESC, id DESC)
  WHERE posted_at IS NOT NULL OR status IN ('CONFIRMED', 'CANCELLED');

CREATE INDEX IF NOT EXISTS idx_return_inv_company_type_cancelled_desc
  ON return_invoices (company_id, return_type, COALESCE(cancelled_at, updated_at) DESC, id DESC)
  WHERE status = 'CANCELLED';

CREATE INDEX IF NOT EXISTS idx_return_inv_company_customer
  ON return_invoices (company_id, customer_id)
  WHERE customer_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_return_inv_company_supplier
  ON return_invoices (company_id, supplier_id)
  WHERE supplier_id IS NOT NULL;

-- 6) الأرصدة الافتتاحية
CREATE INDEX IF NOT EXISTS idx_opening_balances_company_kind_created_desc
  ON opening_balances (company_id, kind, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_opening_balances_company_kind_voided_desc
  ON opening_balances (company_id, kind, voided_at DESC, id DESC)
  WHERE status = 'VOIDED' AND voided_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_opening_balances_company_subject
  ON opening_balances (company_id, kind, subject_id);

-- 7) الشيكات وسجل حالاتها واستبدالها
CREATE INDEX IF NOT EXISTS idx_check_status_history_changed_desc
  ON check_status_history (changed_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_checks_company_party_type_id
  ON checks (company_id, party_type, party_id)
  WHERE party_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_checks_used_voucher_line
  ON checks (company_id, used_in_voucher_line_id)
  WHERE used_in_voucher_line_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_check_replacements_company_created
  ON check_replacements (company_id, created_at DESC, id DESC);

-- 8) ملاحظات وملفات المتابعة وحسومات العملاء وكشوف الأرشيف القديم
CREATE INDEX IF NOT EXISTS idx_party_collection_notes_company_type_created
  ON party_collection_notes (company_id, party_type, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_party_collection_profiles_company_type_updated
  ON party_collection_profiles (company_id, party_type, updated_at DESC, party_id);

CREATE INDEX IF NOT EXISTS idx_customer_discounts_company_created_desc
  ON customer_discounts (company_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_customer_discounts_company_cancelled_desc
  ON customer_discounts (company_id, cancelled_at DESC, id DESC)
  WHERE status = 'CANCELLED' AND cancelled_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_cust_legacy_batches_company_created_desc
  ON customer_legacy_statement_batches (company_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_cust_legacy_batches_company_customer
  ON customer_legacy_statement_batches (company_id, customer_id, created_at DESC);

-- 9) المصنعية الخارجية وسجل النشاط التاريخي القديم
CREATE INDEX IF NOT EXISTS idx_external_jobs_company_created_desc
  ON external_jobs (company_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_external_jobs_company_fee_posted_desc
  ON external_jobs (company_id, fee_posted_at DESC, id DESC)
  WHERE fee_posted_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_external_jobs_company_voided_desc
  ON external_jobs (company_id, updated_at DESC, id DESC)
  WHERE document_status = 'VOIDED';

CREATE INDEX IF NOT EXISTS idx_external_jobs_company_supplier
  ON external_jobs (company_id, supplier_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ext_service_inv_company_created_desc
  ON external_service_invoices (company_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_ext_service_inv_company_voided_desc
  ON external_service_invoices (company_id, voided_at DESC, id DESC)
  WHERE status = 'VOIDED' AND voided_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_ext_service_inv_company_supplier
  ON external_service_invoices (company_id, supplier_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ext_service_inv_rev_company_created_desc
  ON external_service_invoice_revisions (company_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_party_logs_company_type_created_desc
  ON party_activity_logs (company_id, party_type, created_at DESC, id DESC);
