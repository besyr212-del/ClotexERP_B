import { randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';

/** أرقام وثائق فريدة لكل شركة — بدون تسلسل DB معقد (MVP). */
export function generateDocumentNo(prefix: string): string {
  const t = Date.now().toString(36).toUpperCase();
  const s = randomBytes(3).toString('hex').toUpperCase();
  return `${prefix}-${t}-${s}`;
}

type SequentialDocumentKind =
  | 'SALES_INVOICE'
  | 'PURCHASE_INVOICE'
  | 'CUSTOMER_ORDER'
  | 'RECEIPT_VOUCHER'
  | 'PAYMENT_VOUCHER'
  | 'ACCOUNT_STATEMENT'
  | 'CUSTOMER_DISCOUNT'
  | 'OPERATING_EXPENSE'
  | 'EXTERNAL_JOB'
  | 'INTAKE_ORDER'
  | 'INTAKE_DISPATCH_SLIP'
  | 'PURCHASE_RECEIPT'
  | 'CUT_DISPATCH'
  | 'STOCKTAKE'
  | 'EXTERNAL_SERVICE_INVOICE'
  | 'LEGACY_EXTERNAL_RECEIPT'
  | 'YARN_EXTERNAL_JOB'
  | 'SELL_BUY_ORDER'
  | 'EXTERNAL_COMPENSATION'
  | 'PARTNER_TXN'
  | 'PARTNER_ACCOUNT'
  | 'STOCK_RESERVATION'
  | 'CUSTODY'
  | 'CUSTODY_SETTLEMENT'
  | 'CUSTODY_PERSON'
  | 'STOCK_CUT'
  | 'INSPECTION_DISPATCH'
  | 'INSPECTION_RECEIPT';

const SEQUENTIAL_DOCUMENTS: Record<
  SequentialDocumentKind,
  { prefix: string; width: number; table: string; column: string; lockKey?: string; voucherType?: 'RECEIPT' | 'PAYMENT' }
> = {
  SALES_INVOICE: { prefix: 'FB', width: 7, table: 'sales_invoices', column: 'invoice_no' },
  PURCHASE_INVOICE: { prefix: 'FS', width: 7, table: 'purchase_invoices', column: 'invoice_no' },
  CUSTOMER_ORDER: { prefix: 'CO', width: 7, table: 'customer_orders', column: 'order_no' },
  RECEIPT_VOUCHER: { prefix: 'SQ', width: 6, table: 'vouchers', column: 'voucher_no', voucherType: 'RECEIPT' },
  PAYMENT_VOUCHER: { prefix: 'SD', width: 6, table: 'vouchers', column: 'voucher_no', voucherType: 'PAYMENT' },
  ACCOUNT_STATEMENT: { prefix: '', width: 10, table: 'journal_entries', column: 'entry_no', lockKey: 'ACCOUNT_STATEMENT' },
  CUSTOMER_DISCOUNT: { prefix: 'CD', width: 6, table: 'customer_discounts', column: 'discount_no' },
  OPERATING_EXPENSE: { prefix: 'EX', width: 6, table: 'operating_expenses', column: 'expense_no' },
  EXTERNAL_JOB: { prefix: 'EJ', width: 7, table: 'external_jobs', column: 'job_no' },
  INTAKE_ORDER: { prefix: 'IN', width: 7, table: 'intake_operations', column: 'order_no' },
  INTAKE_DISPATCH_SLIP: { prefix: 'DS', width: 7, table: 'intake_dispatch_slips', column: 'slip_no' },
  PURCHASE_RECEIPT: { prefix: 'RC', width: 7, table: 'purchase_receipts', column: 'receipt_no' },
  CUT_DISPATCH: { prefix: 'CQ', width: 7, table: 'roll_cut_dispatches', column: 'dispatch_no' },
  STOCKTAKE: { prefix: 'ST', width: 7, table: 'stocktake_sessions', column: 'session_no' },
  EXTERNAL_SERVICE_INVOICE: { prefix: 'XI', width: 7, table: 'external_service_invoices', column: 'invoice_no' },
  LEGACY_EXTERNAL_RECEIPT: { prefix: 'LX', width: 7, table: 'external_jobs', column: 'job_no' },
  YARN_EXTERNAL_JOB: { prefix: 'YJ', width: 7, table: 'external_jobs', column: 'job_no' },
  EXTERNAL_COMPENSATION: { prefix: 'EC', width: 7, table: 'external_job_compensations', column: 'comp_no' },
  SELL_BUY_ORDER: { prefix: 'SB', width: 7, table: 'external_sell_buy_orders', column: 'order_no' },
  PARTNER_TXN: { prefix: 'PT', width: 6, table: 'partner_transactions', column: 'txn_no' },
  PARTNER_ACCOUNT: { prefix: 'PA', width: 4, table: 'partner_accounts', column: 'code' },
  STOCK_RESERVATION: { prefix: 'RS', width: 6, table: 'stock_reservations', column: 'reservation_no' },
  CUSTODY: { prefix: 'CU', width: 6, table: 'custodies', column: 'custody_no' },
  CUSTODY_SETTLEMENT: { prefix: 'CS', width: 6, table: 'custody_settlements', column: 'settlement_no' },
  CUSTODY_PERSON: { prefix: 'EP', width: 4, table: 'custody_persons', column: 'code' },
  STOCK_CUT: { prefix: 'SC', width: 7, table: 'stock_cut_dispatches', column: 'dispatch_no' },
  INSPECTION_DISPATCH: { prefix: 'IQ', width: 7, table: 'inspection_dispatches', column: 'dispatch_no' },
  INSPECTION_RECEIPT: { prefix: 'IR', width: 7, table: 'inspection_receipts', column: 'receipt_no' },
};

/** أرقام طلبيات العملاء — أرقام فقط (1، 2، 3…) مع دعم التسلسل القديم CO0000001 */
export async function generateCustomerOrderNo(client: PoolClient, companyId: string): Promise<string> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext('CUSTOMER_ORDER_NUM'))`, [companyId]);
  const result = await client.query<{ max_seq: string | null }>(
    `SELECT GREATEST(
      COALESCE((SELECT MAX(order_no::bigint) FROM customer_orders WHERE company_id = $1 AND order_no ~ '^[0-9]+$'), 0),
      COALESCE(
        (SELECT MAX((substring(order_no from 3))::bigint) FROM customer_orders WHERE company_id = $1 AND order_no ~ '^CO[0-9]+$'),
        0
      )
    )::text AS max_seq`,
    [companyId],
  );
  return String(Number(result.rows[0]?.max_seq ?? 0) + 1);
}

/**
 * رقم طلبية خاص بمورّد مُحدَّد (لمهمات "مصنعية") — عدّاد مستقل لكل (شركة، مورّد)،
 * يبدأ من 1 ويزيد بواحد، ولا يُعاد استخدام رقم مهمة ملغاة. يُستدعى فقط داخل
 * transaction الإنشاء، بعد BEGIN وقبل COMMIT، بنفس شكل generateSequentialDocumentNo.
 */
export async function generateSupplierOrderNo(
  client: PoolClient,
  companyId: string,
  supplierId: string,
): Promise<number> {
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`,
    [companyId, `EJ_SUPPLIER_ORDER:${supplierId}`],
  );
  const result = await client.query<{ next_no: string }>(
    `SELECT COALESCE(MAX(supplier_order_no), 0) + 1 AS next_no
     FROM external_jobs
     WHERE company_id = $1 AND supplier_id = $2`,
    [companyId, supplierId],
  );
  return Number(result.rows[0]?.next_no ?? 1);
}

/** قفل عدّاد النوع حتى نهاية المعاملة. يُؤخذ وحده مبكراً عندما يلزم ترتيب ثابت مع أقفال أخرى. */
export async function lockDocumentSequence(client: PoolClient, companyId: string, kind: SequentialDocumentKind): Promise<void> {
  const cfg = SEQUENTIAL_DOCUMENTS[kind];
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`, [companyId, cfg.lockKey ?? cfg.prefix]);
}

export async function generateSequentialDocumentNo(
  client: PoolClient,
  companyId: string,
  kind: SequentialDocumentKind,
): Promise<string> {
  const cfg = SEQUENTIAL_DOCUMENTS[kind];
  await lockDocumentSequence(client, companyId, kind);

  const params: unknown[] = [companyId];
  let typeFilter = '';
  if (cfg.voucherType) {
    params.push(cfg.voucherType);
    typeFilter = ` AND voucher_type = $2`;
  }

  const result = await client.query<{ max_seq: string | null }>(
    `SELECT MAX((substring(${cfg.column} from ${cfg.prefix.length + 1}))::int)::text AS max_seq
     FROM ${cfg.table}
     WHERE company_id = $1
       ${typeFilter}
       AND ${cfg.column} ~ '^${cfg.prefix}[0-9]{${cfg.width}}$'`,
    params,
  );
  const next = Number(result.rows[0]?.max_seq ?? 0) + 1;
  return `${cfg.prefix}${String(next).padStart(cfg.width, '0')}`;
}
