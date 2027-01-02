import type { Pool, PoolClient } from 'pg';
import { convertAmountToInvoiceCurrency } from './invoiceAmountHelpers.js';
import { getPartyVoucherBalances } from './partyStatementService.js';
import { findMovedPaymentCheck, loadVoucherConfirmationLines } from './voucherCashboxService.js';
import { isBalanceParty } from './voucherBalanceSnapshot.js';
import { confirmedReturnsOf, linkedInvoiceOf, loadLinkedInvoice } from './voucherInvoiceLink.js';

type Db = Pool | PoolClient;

/** أقل طول لسبب الإلغاء، كباقي نوافذ السبب في البرنامج. */
export const MIN_CANCEL_REASON = 3;

export interface VoucherCancelRow {
  id: string; status: string; voucher_type: string; voucher_no: string; amount: string | number; currency_code: string; exchange_rate_to_usd: string | number | null;
  cashbox_id: string | null; party_type: string | null; party_id: string | null; reference_document_type: string | null; reference_document_no: string | null;
}

export interface ReceivedCheck { id: string; status: string; check_no: string; amount: string; currency_code: string; party_type: string | null; party_id: string | null; party_name: string | null }

export interface VoucherCancelBlock { kind: 'CANCELLED' | 'CUSTODY' | 'EMPLOYEE_ADVANCE' | 'CHECK'; message: string; statusCode: 400 | 409; checkId: string | null }

/** ما يمنع إلغاء السند، بالفحوص نفسها للمعاينة وللإلغاء الفعلي. lock للإلغاء فقط. */
export async function checkVoucherCancel(db: Db, companyId: string, v: VoucherCancelRow, lock: boolean): Promise<{ block: VoucherCancelBlock | null; receivedChecks: ReceivedCheck[] }> {
  const blocked = (kind: VoucherCancelBlock['kind'], message: string, statusCode: 400 | 409, checkId: string | null = null) => ({ block: { kind, message, statusCode, checkId }, receivedChecks: [] });
  if (v.status === 'CANCELLED') return blocked('CANCELLED', 'السند ملغى مسبقاً', 400);
  if (v.reference_document_type === 'CUSTODY') return blocked('CUSTODY', 'هذا سند عهدة: يُعكس من شاشة «العهد والتسويات» حتى تبقى أرصدة العهدة مطابقة', 409);
  if (v.reference_document_type === 'EMPLOYEE_ADVANCE') return blocked('EMPLOYEE_ADVANCE', 'هذا سند سلفة موظف: ألغِ صرفه من شاشة السلف', 409);
  if (v.status !== 'CONFIRMED') return { block: null, receivedChecks: [] };

  if (v.voucher_type === 'PAYMENT') {
    const moved = await findMovedPaymentCheck(db, companyId, v.id, lock);
    return moved ? blocked('CHECK', moved.message, 400, moved.checkId) : { block: null, receivedChecks: [] };
  }
  // شيكات استُلمت بهذا السند: لا إلغاء إن تحرّك أحدها (أُودع/حُصّل/صُرف)
  const received = (await db.query<ReceivedCheck>(
    `SELECT c.id, c.status, c.check_no, c.amount::text, c.currency_code, c.party_type, c.party_id, c.party_name
       FROM checks c JOIN voucher_lines vl ON vl.id = c.source_voucher_line_id
      WHERE vl.company_id=$1 AND vl.voucher_id=$2 ORDER BY c.id${lock ? ' FOR UPDATE OF c' : ''}`,
    [companyId, v.id],
  )).rows;
  const moved = received.find((c) => c.status !== 'RECEIVED');
  if (moved) return blocked('CHECK', `لا يمكن إلغاء السند: الشيك ${moved.check_no} لم يعد «مستلماً» (أُودع أو حُصّل أو صُرف) — عالجه من خزينة الشيكات أولاً`, 400, moved.id);
  return { block: null, receivedChecks: received };
}

export interface VoucherCancelPreview {
  block: VoucherCancelBlock | null;
  cashboxes: Array<{ id: string; name: string; currency: string; before: number; after: number }>;
  party: Array<{ currency: string; before: number; after: number }> | null;
  invoice: { no: string; currency: string; before: number; after: number } | null;
  checks: Array<{ id: string; no: string; status: string; nextStatus: string }>;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** C-078: ما سيتغير لو أُلغي السند الآن. قراءة فقط. الممنوع يعود بسببه وبلا أرقام. */
export async function previewVoucherCancel(db: Db, companyId: string, v: VoucherCancelRow, seesPartyMoney: boolean): Promise<VoucherCancelPreview> {
  const { block, receivedChecks } = await checkVoucherCancel(db, companyId, v, false);
  const out: VoucherCancelPreview = { block, cashboxes: [], party: null, invoice: null, checks: [] };
  // المسودة بلا أثر محاسبي: إلغاؤها لا يغيّر أي رقم
  if (block || v.status !== 'CONFIRMED') return out;

  const lines = await loadVoucherConfirmationLines(db as PoolClient, companyId, v.id);
  const effects = new Map<string, number>();
  const sign = v.voucher_type === 'RECEIPT' ? -1 : 1;
  for (const l of lines.length ? lines : v.cashbox_id ? [{ cashboxId: v.cashbox_id, amount: Number(v.amount) }] : []) {
    effects.set(l.cashboxId, (effects.get(l.cashboxId) ?? 0) + sign * l.amount);
  }
  const boxes = (await db.query<{ id: string; name: string; currency_code: string; current_balance: string }>(
    `SELECT id, name, currency_code, current_balance::text FROM cashboxes WHERE company_id=$1 AND id = ANY($2::uuid[]) ORDER BY name`, [companyId, [...effects.keys()]])).rows;
  out.cashboxes = boxes.map((b) => ({ id: b.id, name: b.name, currency: b.currency_code, before: round2(Number(b.current_balance)), after: round2(Number(b.current_balance) + effects.get(b.id)!) }));

  if (seesPartyMoney && isBalanceParty(v.party_type) && v.party_id) {
    out.party = (await getPartyVoucherBalances(db, v.party_type, companyId, v.party_id, { voucherId: v.id })).map((r) => ({ currency: r.currency, before: r.now, after: r.before }));
  }

  const ref = linkedInvoiceOf(v.voucher_type, v.reference_document_type, v.reference_document_no);
  const inv = ref ? await loadLinkedInvoice(db, companyId, ref, false) : null;
  if (ref && inv && (seesPartyMoney || !isBalanceParty(v.party_type))) {
    const back = convertAmountToInvoiceCurrency({
      amount: Number(v.amount), fromCurrency: String(v.currency_code), fromExchangeRateToUsd: Number(v.exchange_rate_to_usd) || 1,
      toCurrency: inv.currency_code, toExchangeRateToUsd: Number(inv.exchange_rate_to_usd) || 1,
    });
    const returned = await confirmedReturnsOf(db, companyId, ref.type, ref.no);
    const remaining = (paid: number) => round2(Math.max(0, Number(inv.total_amount) - Math.max(0, paid) - returned));
    out.invoice = { no: ref.no, currency: inv.currency_code, before: remaining(Number(inv.paid_amount)), after: remaining(round2(Number(inv.paid_amount) - back)) };
  }

  if (v.voucher_type === 'RECEIPT') out.checks = receivedChecks.map((c) => ({ id: c.id, no: c.check_no, status: c.status, nextStatus: 'CANCELLED' }));
  else {
    const paid = await db.query<{ id: string; check_no: string; status: string }>(
      `SELECT c.id, c.check_no, c.status FROM voucher_lines vl JOIN checks c ON c.id = vl.check_id AND c.company_id = vl.company_id
        WHERE vl.company_id=$1 AND vl.voucher_id=$2 ORDER BY vl.sort_order`, [companyId, v.id]);
    out.checks = paid.rows.map((c) => ({ id: c.id, no: c.check_no, status: c.status, nextStatus: 'RECEIVED' }));
  }
  return out;
}
