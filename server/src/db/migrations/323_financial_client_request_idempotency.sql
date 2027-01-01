-- Additive only. Existing rows remain unchanged. Follows pattern in migration 078.
ALTER TABLE vouchers ADD COLUMN IF NOT EXISTS client_request_id uuid;
ALTER TABLE vouchers ADD COLUMN IF NOT EXISTS request_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS uq_vouchers_client_request
  ON vouchers (company_id, client_request_id) WHERE client_request_id IS NOT NULL;

ALTER TABLE operating_expenses ADD COLUMN IF NOT EXISTS client_request_id uuid;
ALTER TABLE operating_expenses ADD COLUMN IF NOT EXISTS request_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS uq_operating_expenses_client_request
  ON operating_expenses (company_id, client_request_id) WHERE client_request_id IS NOT NULL;

ALTER TABLE cashbox_transfers ADD COLUMN IF NOT EXISTS client_request_id uuid;
ALTER TABLE cashbox_transfers ADD COLUMN IF NOT EXISTS request_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS uq_cashbox_transfers_client_request
  ON cashbox_transfers (company_id, client_request_id) WHERE client_request_id IS NOT NULL;

ALTER TABLE customer_discounts ADD COLUMN IF NOT EXISTS client_request_id uuid;
ALTER TABLE customer_discounts ADD COLUMN IF NOT EXISTS request_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS uq_customer_discounts_client_request
  ON customer_discounts (company_id, client_request_id) WHERE client_request_id IS NOT NULL;

ALTER TABLE partner_transactions ADD COLUMN IF NOT EXISTS client_request_id uuid;
ALTER TABLE partner_transactions ADD COLUMN IF NOT EXISTS request_hash text;
CREATE UNIQUE INDEX IF NOT EXISTS uq_partner_transactions_client_request
  ON partner_transactions (company_id, client_request_id) WHERE client_request_id IS NOT NULL;
