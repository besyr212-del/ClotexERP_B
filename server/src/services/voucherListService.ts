import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { VOUCHER_PURPOSES } from '../utils/voucherPurpose.js';

type Db = Pool | PoolClient;

const UUID_SCHEMA = z.string().uuid();
const PAYMENT_METHOD_FILTERS = ['CASH', 'BANK', 'INSTAPAY', 'WALLET', 'CHECK'] as const;
export type VoucherPaymentMethodFilter = (typeof PAYMENT_METHOD_FILTERS)[number];

export interface ListCompanyVouchersQuery {
  type?: string;
  status?: string;
  cashboxId?: string;
  paymentMethod?: string;
  partyType?: string;
  partyId?: string;
  purpose?: string;
  search?: string;
  dateFrom?: string;
  dateTo?: string;
  page?: string | number;
  pageSize?: string | number;
}

/**
 * C-080: استعلام سجل السندات الموحّد (بحث برقم الشيك والمرجع عبر EXISTS داخل company_id دون تكرار،
 * وفلتر الصندوق شاملاً voucher_lines.cashbox_id، وفلتر وسيلة الدفع الشامل للوسائل الخمس، وترقيم الصفحات).
 */
export async function listCompanyVouchers(
  db: Db,
  companyId: string,
  q: ListCompanyVouchersQuery,
): Promise<{
  ok: true;
  data: Array<Record<string, unknown>>;
  total: number;
  page: number;
  pageSize: number;
}> {
  const voucherType = typeof q.type === 'string' ? q.type.trim().toUpperCase() : '';
  const status = typeof q.status === 'string' ? q.status.trim().toUpperCase() : '';
  const cashboxId = typeof q.cashboxId === 'string' ? q.cashboxId.trim() : '';
  const paymentMethod = typeof q.paymentMethod === 'string' ? q.paymentMethod.trim().toUpperCase() : '';
  const partyIdFilter = typeof q.partyId === 'string' ? q.partyId.trim() : '';
  const partyType = typeof q.partyType === 'string' ? q.partyType.trim().toUpperCase() : '';
  const purposeFilter = typeof q.purpose === 'string' ? q.purpose.trim().toUpperCase() : '';
  const search = typeof q.search === 'string' ? q.search.trim() : '';
  const dateFrom = typeof q.dateFrom === 'string' ? q.dateFrom.trim() : '';
  const dateTo = typeof q.dateTo === 'string' ? q.dateTo.trim() : '';

  const page = Math.max(1, parseInt(String(q.page ?? '1'), 10) || 1);
  const pageSize = Math.min(100, Math.max(1, parseInt(String(q.pageSize ?? '20'), 10) || 20));
  const offset = (page - 1) * pageSize;

  const extraConditions: string[] = [];
  const params: unknown[] = [companyId];
  let p = 2;

  if (voucherType && ['RECEIPT', 'PAYMENT'].includes(voucherType)) {
    extraConditions.push(`v.voucher_type = $${p}`);
    params.push(voucherType);
    p++;
  }
  if (status && ['DRAFT', 'CONFIRMED', 'CANCELLED'].includes(status)) {
    extraConditions.push(`v.status = $${p}`);
    params.push(status);
    p++;
  }
  if (cashboxId) {
    if (!UUID_SCHEMA.safeParse(cashboxId).success) {
      return { ok: true, data: [], total: 0, page, pageSize };
    }
    extraConditions.push(
      `(v.cashbox_id = $${p}::uuid OR EXISTS (
         SELECT 1 FROM voucher_lines vl
         WHERE vl.company_id = v.company_id
           AND vl.voucher_id = v.id
           AND vl.cashbox_id = $${p}::uuid
       ))`,
    );
    params.push(cashboxId);
    p++;
  }
  if (paymentMethod && (PAYMENT_METHOD_FILTERS as readonly string[]).includes(paymentMethod)) {
    const isLineCheck = `(vl.payment_method = 'CHECK' OR cb.account_kind = 'CHECKS' OR vl.check_id IS NOT NULL OR NULLIF(btrim(vl.check_details->>'checkNo'), '') IS NOT NULL)`;
    const noLines = `NOT EXISTS (SELECT 1 FROM voucher_lines vl0 WHERE vl0.company_id = v.company_id AND vl0.voucher_id = v.id)`;

    if (paymentMethod === 'CHECK') {
      extraConditions.push(
        `(EXISTS (
           SELECT 1 FROM voucher_lines vl
           LEFT JOIN cashboxes cb ON cb.id = vl.cashbox_id AND cb.company_id = vl.company_id
           WHERE vl.company_id = v.company_id AND vl.voucher_id = v.id AND ${isLineCheck}
         ) OR (${noLines} AND (v.payment_method = 'CHECK' OR c.account_kind = 'CHECKS')))`,
      );
    } else if (paymentMethod === 'INSTAPAY') {
      extraConditions.push(
        `EXISTS (
           SELECT 1 FROM voucher_lines vl
           LEFT JOIN cashboxes cb ON cb.id = vl.cashbox_id AND cb.company_id = vl.company_id
           WHERE vl.company_id = v.company_id
             AND vl.voucher_id = v.id
             AND NOT ${isLineCheck}
             AND vl.channel = 'INSTAPAY'
         )`,
      );
    } else if (paymentMethod === 'WALLET') {
      extraConditions.push(
        `(EXISTS (
           SELECT 1 FROM voucher_lines vl
           LEFT JOIN cashboxes cb ON cb.id = vl.cashbox_id AND cb.company_id = vl.company_id
           WHERE vl.company_id = v.company_id
             AND vl.voucher_id = v.id
             AND NOT ${isLineCheck}
             AND COALESCE(vl.channel, '') <> 'INSTAPAY'
             AND (vl.payment_method = 'WALLET' OR cb.account_kind = 'WALLET')
         ) OR (${noLines} AND (v.payment_method = 'WALLET' OR c.account_kind = 'WALLET')))`,
      );
    } else if (paymentMethod === 'BANK') {
      extraConditions.push(
        `(EXISTS (
           SELECT 1 FROM voucher_lines vl
           LEFT JOIN cashboxes cb ON cb.id = vl.cashbox_id AND cb.company_id = vl.company_id
           WHERE vl.company_id = v.company_id
             AND vl.voucher_id = v.id
             AND NOT ${isLineCheck}
             AND COALESCE(vl.channel, '') <> 'INSTAPAY'
             AND NOT (vl.payment_method = 'WALLET' OR cb.account_kind = 'WALLET')
             AND (vl.payment_method = 'BANK' OR cb.account_kind = 'BANK')
         ) OR (${noLines} AND (v.payment_method IN ('BANK', 'TRANSFER', 'BANK_TRANSFER') OR c.account_kind = 'BANK')))`,
      );
    } else if (paymentMethod === 'CASH') {
      extraConditions.push(
        `(EXISTS (
           SELECT 1 FROM voucher_lines vl
           LEFT JOIN cashboxes cb ON cb.id = vl.cashbox_id AND cb.company_id = vl.company_id
           WHERE vl.company_id = v.company_id
             AND vl.voucher_id = v.id
             AND NOT ${isLineCheck}
             AND COALESCE(vl.channel, '') <> 'INSTAPAY'
             AND NOT (vl.payment_method = 'WALLET' OR cb.account_kind = 'WALLET')
             AND NOT (vl.payment_method = 'BANK' OR cb.account_kind = 'BANK')
         ) OR (${noLines}
             AND COALESCE(v.payment_method, 'CASH') NOT IN ('CHECK', 'WALLET', 'BANK', 'TRANSFER', 'BANK_TRANSFER')
             AND COALESCE(c.account_kind, 'CASH') = 'CASH'))`,
      );
    }
  }
  if (partyType && ['CUSTOMER', 'SUPPLIER', 'EMPLOYEE', 'OTHER', 'PARTNER', 'GL_ACCOUNT'].includes(partyType)) {
    extraConditions.push(`v.party_type = $${p}`);
    params.push(partyType);
    p++;
  }
  if (partyIdFilter) {
    if (!UUID_SCHEMA.safeParse(partyIdFilter).success) {
      return { ok: true, data: [], total: 0, page, pageSize };
    }
    extraConditions.push(`v.party_id = $${p}::uuid`);
    params.push(partyIdFilter);
    p++;
  }
  if (purposeFilter && (VOUCHER_PURPOSES as readonly string[]).includes(purposeFilter)) {
    extraConditions.push(`v.purpose = $${p}`);
    params.push(purposeFilter);
    p++;
  }
  if (search) {
    extraConditions.push(
      `(v.voucher_no ILIKE $${p}
        OR v.party_name ILIKE $${p}
        OR COALESCE(v.description, '') ILIKE $${p}
        OR COALESCE(v.reference_document_no, '') ILIKE $${p}
        OR EXISTS (
          SELECT 1
          FROM voucher_lines vl
          LEFT JOIN checks chk ON chk.id = vl.check_id AND chk.company_id = vl.company_id
          WHERE vl.company_id = v.company_id
            AND vl.voucher_id = v.id
            AND (
              COALESCE(vl.transaction_ref, '') ILIKE $${p}
              OR COALESCE(chk.check_no, '') ILIKE $${p}
              OR COALESCE(vl.check_details->>'checkNo', '') ILIKE $${p}
            )
        ))`,
    );
    params.push(`%${search}%`);
    p++;
  }
  if (dateFrom) {
    extraConditions.push(`v.voucher_date >= $${p}::date`);
    params.push(dateFrom);
    p++;
  }
  if (dateTo) {
    extraConditions.push(`v.voucher_date <= $${p}::date`);
    params.push(dateTo);
    p++;
  }

  const extraWhere = extraConditions.length ? ` AND ${extraConditions.join(' AND ')}` : '';

  const [rows, countRow] = await Promise.all([
    db.query(
      `SELECT v.id, v.voucher_no, v.voucher_type, v.voucher_date, v.cashbox_id, v.party_type, v.party_id,
              v.party_name, v.amount, v.currency_code, v.exchange_rate_to_usd, v.amount_usd, v.usd_converted,
              v.convert_to_currency_code, v.convert_rate, v.converted_amount,
              v.payment_method, v.status, v.purpose, v.description, v.notes,
              v.reference_document_type, v.reference_document_no,
              v.confirmed_at, v.cancelled_at, v.created_at, v.corrects_voucher_id,
              c.code AS cashbox_code, c.name AS cashbox_name, c.account_kind AS cashbox_kind
       FROM vouchers v
       LEFT JOIN cashboxes c ON c.id = v.cashbox_id AND c.company_id = v.company_id
       WHERE v.company_id = $1${extraWhere}
       ORDER BY v.voucher_date DESC, v.created_at DESC, v.id
       LIMIT $${p} OFFSET $${p + 1}`,
      [...params, pageSize, offset],
    ),
    db.query(
      `SELECT COUNT(*)::int AS total
       FROM vouchers v
       LEFT JOIN cashboxes c ON c.id = v.cashbox_id AND c.company_id = v.company_id
       WHERE v.company_id = $1${extraWhere}`,
      params,
    ),
  ]);

  const voucherIds = rows.rows.map((r) => String(r.id));
  const linesByVoucher = new Map<string, Array<Record<string, unknown>>>();
  if (voucherIds.length) {
    const listLines = await db.query(
      `SELECT vl.voucher_id, vl.id, vl.cashbox_id, c.name AS cashbox_name, c.account_kind, vl.payment_method, vl.channel, vl.amount,
              vl.currency_code, vl.transaction_ref, vl.transaction_date, vl.sort_order,
              vl.check_id, chk.check_no, chk.bank_name AS check_bank_name, chk.due_date::text AS check_due_date, chk.status AS check_status,
              (vl.check_details - 'imageData') AS check_details
       FROM voucher_lines vl
       LEFT JOIN cashboxes c ON c.id = vl.cashbox_id AND c.company_id = vl.company_id
       LEFT JOIN checks chk ON chk.id = vl.check_id AND chk.company_id = vl.company_id
       WHERE vl.company_id = $1 AND vl.voucher_id = ANY($2::uuid[])
       ORDER BY vl.sort_order ASC, vl.created_at ASC`,
      [companyId, voucherIds],
    );
    for (const ln of listLines.rows) {
      const key = String(ln.voucher_id);
      const arr = linesByVoucher.get(key) ?? [];
      arr.push(ln);
      linesByVoucher.set(key, arr);
    }
  }
  const enriched = rows.rows.map((r) => ({ ...r, lines: linesByVoucher.get(String(r.id)) ?? [] }));

  return { ok: true, data: enriched, total: countRow.rows[0].total as number, page, pageSize };
}
