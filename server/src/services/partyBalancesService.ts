import type { Pool, PoolClient } from 'pg';
import { recordPartyAuditEvent } from './partyAuditLogService.js';
import { CHECK_WAS_CLEARED, CHECK_EVENT_DATE, CHECK_EVENT_TS, CHECK_NO_VOUCHER, ENDORSED_RETURNS, VOUCHER_FULLY_RETURNED } from './partyStatementService.js';
import { todayYmd } from '../utils/businessDate.js';

type Db = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;
export type PartyKind = 'CUSTOMER' | 'SUPPLIER';

/**
 * أرصدة العملاء/الموردين الحقيقية: نفس مصادر كشف الحساب وقواعده حرفياً (الشيك المعلّق لا يُخصم قبل التحصيل،
 * المرتجع والحسم والقيود اليدوية…)، لكن مجمَّعة لكل طرف ولكل عملة على حدة دون أي تحويل.
 * اختبار مطابقة يقارن كل رصيد هنا بكشف الحساب نفسه.
 */
/**
 * سندات القبض المستوردة من «كشف حساب قديم» تُسجَّل كقيود يدوية (دائن) وصفها «<نوع السند> <رقم> — مستورد من <ملف>».
 * نعدّها دفعات (لآخر دفعة) عندما يدلّ نوع السند على قبض/تحصيل/سداد، حتى تظهر بتقارير الذمم ولوحة المالك.
 */
export const IMPORTED_RECEIPT_COND = `je.description LIKE '% — مستورد من %' AND split_part(je.description, ' — مستورد من ', 1) ~ '(قبض|تحصيل|دفعة|سداد)'`;

/**
 * أعمار الديون: متبقي كل فاتورة بحسب عمرها. المقبوضات/المرتجعات/الحسومات غير المربوطة بفاتورة (مثل سندات القبض المستوردة
 * من كشف حساب قديم، أو دفعة مقدّمة) تُوزَّع على الأقدم فالأحدث (FIFO) فلا تبقى الفواتير القديمة المسدَّدة فعلياً في «+90 يوماً».
 * الفائض الموجب (مدين بلا فاتورة كرصيد افتتاحي) يبقى «غير مخصص» كما كان. الرصيد نفسه لا يتغيّر.
 */
export function ageOpenInvoices(
  open: { d0_30: number; d31_60: number; d61_90: number; d90plus: number },
  balance: number,
): AgingBuckets {
  const openTotal = open.d0_30 + open.d31_60 + open.d61_90 + open.d90plus;
  let credit = Math.max(0, openTotal - balance); // دائن لم يُخصَم من الفواتير المفتوحة
  if (credit < EPS) credit = 0;
  const left = { ...open };
  for (const k of ['d90plus', 'd61_90', 'd31_60', 'd0_30'] as const) {
    const take = Math.min(left[k], credit);
    left[k] = Math.round((left[k] - take) * 100) / 100;
    credit -= take;
  }
  const leftTotal = left.d0_30 + left.d31_60 + left.d61_90 + left.d90plus;
  return { ...left, unallocated: balance - leftTotal };
}

export const CUSTOMER_LEDGER = `
  SELECT si.customer_id AS party_id, si.invoice_date AS row_date, 'INVOICE' AS kind, si.currency_code, si.total_amount AS debit, 0::numeric AS credit, NULL::timestamptz AS row_at
    FROM sales_invoices si WHERE si.company_id=$1 AND si.document_status='CONFIRMED'
  UNION ALL
  SELECT v.party_id, v.voucher_date, CASE WHEN ${VOUCHER_FULLY_RETURNED('v')} THEN 'RECEIPT_RETURNED' ELSE 'RECEIPT' END, v.currency_code, 0::numeric, v.amount, COALESCE(v.confirmed_at, v.created_at)
    FROM vouchers v WHERE v.company_id=$1 AND v.party_type='CUSTOMER' AND v.voucher_type='RECEIPT' AND v.status='CONFIRMED'
  UNION ALL
  SELECT c.party_id, ${CHECK_EVENT_DATE('CLEARED')}, CASE WHEN c.status='RETURNED' THEN 'RECEIPT_RETURNED' ELSE 'CHECK_COLLECTION' END, c.currency_code, 0::numeric, c.amount, ${CHECK_EVENT_TS('CLEARED')}
    FROM checks c
   WHERE c.company_id=$1 AND c.party_type='CUSTOMER' AND c.check_kind='NORMAL' AND c.status IN ('CLEARED','RETURNED') AND ${CHECK_WAS_CLEARED} AND ${CHECK_NO_VOUCHER}
  UNION ALL
  SELECT COALESCE(c.party_id, v.party_id), ${CHECK_EVENT_DATE('RETURNED')}, 'CHECK_RETURN', c.currency_code, c.amount, 0::numeric, NULL
    FROM checks c
    LEFT JOIN voucher_lines vl ON vl.check_id = c.id AND vl.company_id = c.company_id
    LEFT JOIN vouchers v ON v.id = vl.voucher_id AND v.company_id = vl.company_id AND v.party_type='CUSTOMER' AND v.voucher_type='RECEIPT' AND v.status='CONFIRMED'
   WHERE c.company_id=$1 AND c.status='RETURNED' AND c.check_kind='NORMAL'
     AND ((${CHECK_WAS_CLEARED} AND c.party_type='CUSTOMER' AND vl.id IS NULL) OR v.id IS NOT NULL)
  UNION ALL
  SELECT v.party_id, v.voucher_date, 'PAYMENT', v.currency_code, v.amount, 0::numeric, NULL
    FROM vouchers v WHERE v.company_id=$1 AND v.party_type='CUSTOMER' AND v.voucher_type='PAYMENT' AND v.status='CONFIRMED'
  UNION ALL
  SELECT z.party_id, z.entry_date, 'JOURNAL', z.currency_code, 0::numeric, z.amount, NULL FROM (${ENDORSED_RETURNS('CUSTOMER')}) z
  UNION ALL
  SELECT r.customer_id, r.return_date, 'RETURN', r.currency_code, 0::numeric, r.total_amount, NULL
    FROM return_invoices r WHERE r.company_id=$1 AND r.return_type='SALES_RETURN' AND r.status='CONFIRMED' AND COALESCE(r.settlement_type,'CREDIT_BALANCE') <> 'NO_FINANCIAL_EFFECT'
  UNION ALL
  SELECT cd.customer_id, cd.discount_date, 'DISCOUNT', cd.currency_code, 0::numeric, cd.amount, NULL
    FROM customer_discounts cd WHERE cd.company_id=$1 AND cd.status='CONFIRMED'
  UNION ALL
  SELECT jl.party_id, je.entry_date, CASE WHEN je.source_type='OPENING' THEN 'OPENING' WHEN jl.credit > 0 AND ${IMPORTED_RECEIPT_COND} THEN 'IMPORTED_RECEIPT' ELSE 'JOURNAL' END, jl.currency_code, jl.debit, jl.credit, je.created_at
    FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id AND je.company_id = jl.company_id
   WHERE jl.company_id=$1 AND jl.party_type='CUSTOMER' AND je.status='POSTED' AND je.source_type IN ('MANUAL', 'OPENING', 'SYSTEM', 'CUSTODY_SETTLEMENT', 'CUSTODY_SETTLEMENT_REVERSAL', 'CHECK_FEE')`;

export const SUPPLIER_LEDGER = `
  SELECT pi.supplier_id AS party_id, pi.invoice_date AS row_date, 'INVOICE' AS kind, pi.currency_code, 0::numeric AS debit, pi.total_amount AS credit, NULL::timestamptz AS row_at
    FROM purchase_invoices pi WHERE pi.company_id=$1 AND pi.document_status='CONFIRMED'
  UNION ALL
  SELECT v.party_id, v.voucher_date, CASE WHEN ${VOUCHER_FULLY_RETURNED('v')} THEN 'PAYMENT_RETURNED' ELSE 'PAYMENT' END, v.currency_code, v.amount, 0::numeric, v.created_at
    FROM vouchers v WHERE v.company_id=$1 AND v.party_type='SUPPLIER' AND v.voucher_type='PAYMENT' AND v.status='CONFIRMED'
  UNION ALL
  SELECT v.party_id, v.voucher_date, 'RECEIPT', v.currency_code, 0::numeric, v.amount, NULL
    FROM vouchers v WHERE v.company_id=$1 AND v.party_type='SUPPLIER' AND v.voucher_type='RECEIPT' AND v.status='CONFIRMED'
  UNION ALL
  SELECT r.supplier_id, r.return_date, 'RETURN', r.currency_code, r.total_amount, 0::numeric, NULL
    FROM return_invoices r WHERE r.company_id=$1 AND r.return_type='PURCHASE_RETURN' AND r.status='CONFIRMED' AND COALESCE(r.settlement_type,'CREDIT_BALANCE') <> 'NO_FINANCIAL_EFFECT'
  UNION ALL
  SELECT jl.party_id, je.entry_date, 'JOURNAL', jl.currency_code, jl.debit, jl.credit, NULL
    FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id AND je.company_id = jl.company_id
   WHERE jl.company_id=$1 AND jl.party_type='SUPPLIER' AND je.status='POSTED' AND je.source_type IN ('MANUAL', 'OPENING', 'SYSTEM', 'CUSTODY_SETTLEMENT', 'CUSTODY_SETTLEMENT_REVERSAL', 'EXTERNAL_JOB_FEE', 'EXTERNAL_JOB_FEE_REVERSAL', 'EXTERNAL_JOB_FEE_ADJUSTMENT', 'EXTERNAL_COMPENSATION', 'EXTERNAL_COMPENSATION_REVERSAL', 'CHECK_FEE')
  UNION ALL
  SELECT z.party_id, z.entry_date, 'JOURNAL', z.currency_code, 0::numeric, z.amount, NULL FROM (${ENDORSED_RETURNS('SUPPLIER')}) z`;

export interface AgingBuckets { d0_30: number; d31_60: number; d61_90: number; d90plus: number; unallocated: number }
export interface CurrencyBalance {
  currency: string;
  /** موجب = على الطرف (مدين للعميل / دائن للمورد)، سالب = له. */
  balance: number;
  side: 'OWES_US' | 'WE_OWE' | 'ZERO';
  pendingCheques: number;
  /** شيكات غير محصّلة تجاوز استحقاقها، ومرتجعة (قيمتها)، وإجمالي حركة المدين/الدائن (CHEQUE_POLICY_V2). */
  overdueCheques: number;
  returnedCheques: number;
  /** تفصيل الشيكات غير المحصّلة بلا تداخل: بحوزتنا + مودَعة + مظهّرة = pendingCheques. المستحقة اليوم/المتأخرة مجموعتان جزئيتان منها. */
  inHandCheques: number;
  depositedCheques: number;
  endorsedCheques: number;
  dueTodayCheques: number;
  /** التعرض الائتماني الفعلي = max(0, الرصيد + الشيكات غير المحصّلة). الرصيد الدائن لا يظهر تعرضاً سالباً ولا يُضاعف مع الشيكات. */
  exposure: number;
  totalDebit: number;
  totalCredit: number;
  expectedBalance: number;
  /** تقادم الفواتير المفتوحة حسب تاريخ الفاتورة (لا تواريخ استحقاق مخزَّنة) + «غير مخصص» = ما لا تفسّره فواتير مفتوحة. */
  aging: AgingBuckets;
  openInvoices: number;
  sales12m: number;
  lastOperationDate: string | null;
  lastPaymentDate: string | null;
  /** قيمة آخر دفعة (بعملة هذا الرصيد). */
  lastPaymentAmount: number;
  creditLimit: number | null;
  limitExceeded: boolean;
}
export interface PartyBalanceRow {
  id: string; code: string | null; name: string; phone: string | null; isActive: boolean;
  telegramEnabled: boolean; telegramChatId: string | null;
  currencies: CurrencyBalance[];
  profile: { ownerUserId: string | null; ownerName: string | null; expectedCollectionDate: string | null; promisedAmount: number | null; promisedCurrency: string | null; creditLimit: number | null; creditLimitCurrency: string | null } | null;
  alerts: { promiseOverdue: boolean; limitExceeded: boolean };
  lastOperationDate: string | null;
  lastPaymentDate: string | null;
  /** آخر ملاحظة متابعة. */
  lastNote: string | null;
}
export interface PartyBalancesResult {
  agingBasis: 'INVOICE_DATE';
  dueDatesAvailable: false;
  note: string;
  rows: PartyBalanceRow[];
  /** إجمالي الأرصدة لكل عملة منفصلاً: ما هو على الأطراف وما هو لهم، دون تحويل بين العملات. */
  totals: Array<{ currency: string; owedToUs: number; weOwe: number; pendingCheques: number; exposure: number; parties: number }>;
  /** بطاقات الملخص لكل عملة على حدة، محسوبة على نفس الصفوف المعروضة (تتبع الفلاتر). كل شيك يُحتسب مرة واحدة. */
  summary: PartyBalancesSummary[];
}
export interface PartyBalancesSummary {
  currency: string;
  parties: number;
  debtors: number;
  creditors: number;
  /** صافي الرصيد الحالي = المدين − الدائن. */
  net: number;
  pendingCheques: number;
  endorsedCheques: number;
  overdueCheques: number;
  returnedCheques: number;
  /** صافي الرصيد المحتمل عند ارتجاع كل الشيكات غير المحصّلة = الصافي + غير المحصّل. */
  potentialNet: number;
  exposure: number;
}
export type ChequeFilter = 'any' | 'inHand' | 'deposited' | 'endorsed' | 'dueToday' | 'overdue' | 'returned';
export type SideFilter = 'debtors' | 'creditors';

const num = (v: unknown) => Number(v ?? 0);
const EPS = 0.005;
const ymd = (v: unknown) => (v ? String(v).slice(0, 10) : null);

export async function getPartyBalances(
  db: Db,
  companyId: string,
  kind: PartyKind,
  opts: { search?: string; currency?: string; side?: SideFilter; cheque?: ChequeFilter; onlyWithBalance?: boolean; onlyAlerts?: boolean; salesRepId?: string; sort?: 'name' | 'balance' | 'lastPayment' | 'lastOperation'; dir?: 'asc' | 'desc' } = {},
): Promise<PartyBalancesResult> {
  const sign = kind === 'CUSTOMER' ? 1 : -1; // رصيد العميل = مدين − دائن، والمورد = دائن − مدين
  const ledger = kind === 'CUSTOMER' ? CUSTOMER_LEDGER : SUPPLIER_LEDGER;
  const paymentKinds = kind === 'CUSTOMER' ? `('RECEIPT','CHECK_COLLECTION','IMPORTED_RECEIPT')` : `('PAYMENT')`;
  const table = kind === 'CUSTOMER' ? 'customers' : 'suppliers';
  const partyType = kind;

  const ledgerRows = (await db.query<{ party_id: string; currency_code: string; d: string; c: string; last_op: string | null; last_pay: string | null; last_pay_amt: string | null }>(
    `SELECT party_id, currency_code, COALESCE(SUM(debit),0) AS d, COALESCE(SUM(credit),0) AS c,
            MAX(row_date)::text AS last_op, MAX(row_date) FILTER (WHERE kind IN ${paymentKinds})::text AS last_pay,
            (array_agg(GREATEST(credit, debit) ORDER BY row_date DESC, row_at DESC NULLS LAST) FILTER (WHERE kind IN ${paymentKinds}))[1]::text AS last_pay_amt
       FROM (${ledger}) l WHERE party_id IS NOT NULL GROUP BY party_id, currency_code`, [companyId])).rows;

  // كل شيك مرة واحدة (DISTINCT ON) حتى لو تكرر ربطه بسندات؛ التصنيف حسب حالته الحالية.
  const pending = kind === 'CUSTOMER'
    ? (await db.query<{ party_id: string; currency_code: string; amount: string; in_hand: string; deposited: string; endorsed: string; overdue: string; due_today: string; returned: string }>(
        `SELECT x.party_id, x.currency_code,
                COALESCE(SUM(x.amt) FILTER (WHERE x.status IN ('RECEIVED','DEPOSITED','PAID_OUT')),0) AS amount,
                COALESCE(SUM(x.amt) FILTER (WHERE x.status = 'RECEIVED'),0) AS in_hand,
                COALESCE(SUM(x.amt) FILTER (WHERE x.status = 'DEPOSITED'),0) AS deposited,
                COALESCE(SUM(x.amt) FILTER (WHERE x.status = 'PAID_OUT'),0) AS endorsed,
                COALESCE(SUM(x.amt) FILTER (WHERE x.status IN ('RECEIVED','DEPOSITED','PAID_OUT') AND x.due_date < current_date),0) AS overdue,
                COALESCE(SUM(x.amt) FILTER (WHERE x.status IN ('RECEIVED','DEPOSITED','PAID_OUT') AND x.due_date = current_date),0) AS due_today,
                COALESCE(SUM(x.amt) FILTER (WHERE x.status = 'RETURNED'),0) AS returned
           FROM (SELECT DISTINCT ON (c.id) c.id, v.party_id, v.currency_code, vl.amount AS amt, c.status, c.due_date
                   FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id AND v.company_id = vl.company_id
                   JOIN checks c ON c.id = vl.check_id AND c.company_id = vl.company_id
                  WHERE v.company_id=$1 AND v.party_type='CUSTOMER' AND v.voucher_type='RECEIPT' AND v.status='CONFIRMED' AND c.status IN ('RECEIVED','DEPOSITED','PAID_OUT','RETURNED')
                  ORDER BY c.id, v.voucher_date DESC) x
          GROUP BY x.party_id, x.currency_code`, [companyId])).rows
    : [];

  const invTable = kind === 'CUSTOMER' ? 'sales_invoices' : 'purchase_invoices';
  const partyCol = kind === 'CUSTOMER' ? 'customer_id' : 'supplier_id';
  const open = (await db.query<{ party_id: string; currency_code: string; b1: string; b2: string; b3: string; b4: string; n: string }>(
    `SELECT ${partyCol} AS party_id, currency_code,
            COALESCE(SUM(remaining_amount) FILTER (WHERE current_date - invoice_date <= 30),0) AS b1,
            COALESCE(SUM(remaining_amount) FILTER (WHERE current_date - invoice_date BETWEEN 31 AND 60),0) AS b2,
            COALESCE(SUM(remaining_amount) FILTER (WHERE current_date - invoice_date BETWEEN 61 AND 90),0) AS b3,
            COALESCE(SUM(remaining_amount) FILTER (WHERE current_date - invoice_date > 90),0) AS b4,
            count(*)::text AS n
       FROM ${invTable} WHERE company_id=$1 AND document_status='CONFIRMED' AND remaining_amount > ${EPS}
      GROUP BY ${partyCol}, currency_code`, [companyId])).rows;

  const s12 = (await db.query<{ party_id: string; currency_code: string; total: string }>(
    `SELECT ${partyCol} AS party_id, currency_code, SUM(total_amount) AS total FROM ${invTable}
      WHERE company_id=$1 AND document_status='CONFIRMED' AND invoice_date >= current_date - 365 GROUP BY ${partyCol}, currency_code`, [companyId])).rows;

  const profiles = (await db.query<{ party_id: string; owner_user_id: string | null; owner_name: string | null; credit_limit: string | null; credit_limit_currency: string | null; expected_collection_date: string | null; promised_amount: string | null; promised_currency: string | null }>(
    `SELECT p.party_id, p.owner_user_id, COALESCE(u.full_name, u.username) AS owner_name, p.credit_limit, p.credit_limit_currency, p.expected_collection_date::text, p.promised_amount, p.promised_currency
       FROM party_collection_profiles p LEFT JOIN users u ON u.id = p.owner_user_id WHERE p.company_id=$1 AND p.party_type=$2`, [companyId, partyType])).rows;

  const notes = (await db.query<{ party_id: string; note: string }>(
    `SELECT DISTINCT ON (party_id) party_id, note FROM party_collection_notes WHERE company_id=$1 AND party_type=$2 ORDER BY party_id, created_at DESC`, [companyId, partyType])).rows;
  const noteM = new Map(notes.map((n) => [n.party_id, n.note]));

  const parties = (await db.query<{ id: string; code: string | null; name: string; phone: string | null; is_active: boolean; telegram_enabled: boolean | null; telegram_chat_id: string | null }>(
    `SELECT id, code, name, phone, is_active, telegram_enabled, telegram_chat_id FROM ${table} WHERE company_id=$1${kind === 'SUPPLIER' ? " AND COALESCE(code,'') NOT LIKE 'LEGACY-SUP-%'" : ''}`, [companyId])).rows;

  const key = (p: string, c: string) => `${p}|${c}`;
  const pendM = new Map(pending.map((r) => [key(r.party_id, r.currency_code), num(r.amount)]));
  const overdueM = new Map(pending.map((r) => [key(r.party_id, r.currency_code), num(r.overdue)]));
  const returnedM = new Map(pending.map((r) => [key(r.party_id, r.currency_code), num(r.returned)]));
  const pm = (f: 'in_hand' | 'deposited' | 'endorsed' | 'due_today') => new Map(pending.map((r) => [key(r.party_id, r.currency_code), num(r[f])]));
  const inHandM = pm('in_hand'), depositedM = pm('deposited'), endorsedM = pm('endorsed'), dueTodayM = pm('due_today');
  const openM = new Map(open.map((r) => [key(r.party_id, r.currency_code), r]));
  const s12M = new Map(s12.map((r) => [key(r.party_id, r.currency_code), num(r.total)]));
  const profM = new Map(profiles.map((r) => [r.party_id, r]));
  const ledgerBy = new Map<string, typeof ledgerRows>();
  for (const r of ledgerRows) ledgerBy.set(r.party_id, [...(ledgerBy.get(r.party_id) ?? []), r]);
  const today = todayYmd();

  let rows: PartyBalanceRow[] = parties.map((p) => {
    const prof = profM.get(p.id) ?? null;
    const lrows = ledgerBy.get(p.id) ?? [];
    // العملات: كل عملة لها حركة، مع عملات الفواتير المفتوحة.
    const currencies = [...new Set([...lrows.map((r) => r.currency_code), ...open.filter((o) => o.party_id === p.id).map((o) => o.currency_code)])].sort();
    const cur: CurrencyBalance[] = currencies.map((ccy) => {
      const l = lrows.find((r) => r.currency_code === ccy);
      const balance = sign * (num(l?.d) - num(l?.c));
      const pend = pendM.get(key(p.id, ccy)) ?? 0;
      const o = openM.get(key(p.id, ccy));
      const openTotal = o ? num(o.b1) + num(o.b2) + num(o.b3) + num(o.b4) : 0;
      const limit = prof?.credit_limit != null && prof.credit_limit_currency === ccy ? num(prof.credit_limit) : null;
      return {
        currency: ccy, balance,
        side: balance > EPS ? (kind === 'CUSTOMER' ? 'OWES_US' : 'WE_OWE') : balance < -EPS ? (kind === 'CUSTOMER' ? 'WE_OWE' : 'OWES_US') : 'ZERO',
        pendingCheques: pend,
        overdueCheques: overdueM.get(key(p.id, ccy)) ?? 0,
        returnedCheques: returnedM.get(key(p.id, ccy)) ?? 0,
        inHandCheques: inHandM.get(key(p.id, ccy)) ?? 0,
        depositedCheques: depositedM.get(key(p.id, ccy)) ?? 0,
        endorsedCheques: endorsedM.get(key(p.id, ccy)) ?? 0,
        dueTodayCheques: dueTodayM.get(key(p.id, ccy)) ?? 0,
        exposure: kind === 'CUSTOMER' ? Math.max(0, balance + pend) : 0,
        totalDebit: num(l?.d),
        totalCredit: num(l?.c),
        // إجمالي التعرض: الرصيد + الشيكات غير المحصّلة (للعميل فقط).
        expectedBalance: kind === 'CUSTOMER' ? balance + pend : balance, // إجمالي التعرض المالي (CHEQUE_POLICY_V2)
        aging: ageOpenInvoices({ d0_30: num(o?.b1), d31_60: num(o?.b2), d61_90: num(o?.b3), d90plus: num(o?.b4) }, balance),
        openInvoices: num(o?.n),
        sales12m: s12M.get(key(p.id, ccy)) ?? 0,
        lastOperationDate: ymd(l?.last_op),
        lastPaymentDate: ymd(l?.last_pay),
        lastPaymentAmount: num(l?.last_pay_amt),
        creditLimit: limit,
        limitExceeded: kind === 'CUSTOMER' && limit != null && balance > limit + EPS,
      };
    });
    const promiseOverdue = Boolean(prof?.expected_collection_date && prof.expected_collection_date < today && cur.some((c) => c.balance > EPS));
    return {
      id: p.id, code: p.code, name: p.name, phone: p.phone, isActive: p.is_active,
      telegramEnabled: Boolean(p.telegram_enabled), telegramChatId: p.telegram_chat_id,
      currencies: cur,
      profile: prof ? {
        ownerUserId: prof.owner_user_id, ownerName: prof.owner_name, expectedCollectionDate: ymd(prof.expected_collection_date),
        promisedAmount: prof.promised_amount != null ? num(prof.promised_amount) : null, promisedCurrency: prof.promised_currency,
        creditLimit: prof.credit_limit != null ? num(prof.credit_limit) : null, creditLimitCurrency: prof.credit_limit_currency,
      } : null,
      alerts: { promiseOverdue, limitExceeded: cur.some((c) => c.limitExceeded) },
      lastOperationDate: cur.map((c) => c.lastOperationDate).filter(Boolean).sort().pop() ?? null,
      lastPaymentDate: cur.map((c) => c.lastPaymentDate).filter(Boolean).sort().pop() ?? null,
      lastNote: noteM.get(p.id) ?? null,
    };
  });

  // التصفية
  const q = opts.search?.trim().toLowerCase();
  if (q) rows = rows.filter((r) => r.name.toLowerCase().includes(q) || (r.code ?? '').toLowerCase().includes(q) || (r.phone ?? '').includes(q));
  if (opts.currency) rows = rows.filter((r) => r.currencies.some((c) => c.currency === opts.currency) || (!opts.onlyWithBalance && !opts.side && !opts.cheque && r.currencies.length === 0));
  if (opts.onlyWithBalance && !opts.cheque) rows = rows.filter((r) => r.currencies.some((c) => (!opts.currency || c.currency === opts.currency) && Math.abs(c.balance) > EPS));
  if (opts.onlyAlerts) rows = rows.filter((r) => r.alerts.promiseOverdue || r.alerts.limitExceeded);
  // فلاتر على مستوى (طرف × عملة): تُبقي فقط العملات المطابقة، فتتّسق الجداول والبطاقات والتصدير.
  const chqTest: Record<ChequeFilter, (c: CurrencyBalance) => boolean> = {
    any: (c) => c.pendingCheques > EPS, inHand: (c) => c.inHandCheques > EPS, deposited: (c) => c.depositedCheques > EPS,
    endorsed: (c) => c.endorsedCheques > EPS, dueToday: (c) => c.dueTodayCheques > EPS, overdue: (c) => c.overdueCheques > EPS, returned: (c) => c.returnedCheques > EPS,
  };
  const sideTest = (c: CurrencyBalance) => opts.side === 'debtors' ? c.side === 'OWES_US' : c.side === 'WE_OWE';
  if (opts.side || (kind === 'CUSTOMER' && opts.cheque)) {
    rows = rows.map((r) => ({ ...r, currencies: r.currencies.filter((c) => (!opts.side || sideTest(c)) && (kind !== 'CUSTOMER' || !opts.cheque || chqTest[opts.cheque](c))) })).filter((r) => r.currencies.length > 0);
  }
  // فلتر المندوب (للعملاء): زبائن المندوب الحاليون. مبيعاته التاريخية في تقرير «المبيعات حسب المندوب» وفق لقطة كل فاتورة.
  if (kind === 'CUSTOMER' && opts.salesRepId) {
    const ids = new Set((await db.query<{ id: string }>(
      opts.salesRepId === 'none'
        ? `SELECT id FROM customers WHERE company_id=$1 AND sales_rep_id IS NULL`
        : `SELECT id FROM customers WHERE company_id=$1 AND sales_rep_id=$2::uuid`,
      opts.salesRepId === 'none' ? [companyId] : [companyId, opts.salesRepId])).rows.map((x) => x.id));
    rows = rows.filter((r) => ids.has(r.id));
  }

  // الفرز (حسب العملة المحددة، أو أكبر رصيد مطلق عند غياب العملة — للترتيب فقط لا للجمع)
  const bal = (r: PartyBalanceRow) => Math.max(0, ...r.currencies.filter((c) => !opts.currency || c.currency === opts.currency).map((c) => Math.abs(c.balance)));
  const dir = opts.dir === 'asc' ? 1 : -1;
  const sort = opts.sort ?? 'balance';
  rows.sort((a, b) => {
    if (sort === 'name') return a.name.localeCompare(b.name, 'ar') * (opts.dir === 'desc' ? -1 : 1);
    if (sort === 'lastPayment') return String(a.lastPaymentDate ?? '').localeCompare(String(b.lastPaymentDate ?? '')) * dir;
    if (sort === 'lastOperation') return String(a.lastOperationDate ?? '').localeCompare(String(b.lastOperationDate ?? '')) * dir;
    return (bal(a) - bal(b)) * dir;
  });

  // إجمالي المدين والدائن منفصلين لكل عملة (على الصفوف المعروضة)
  const tot = new Map<string, { currency: string; owedToUs: number; weOwe: number; pendingCheques: number; exposure: number; parties: number }>();
  for (const r of rows) for (const c of r.currencies) {
    if (opts.currency && c.currency !== opts.currency) continue;
    const t = tot.get(c.currency) ?? { currency: c.currency, owedToUs: 0, weOwe: 0, pendingCheques: 0, exposure: 0, parties: 0 };
    if (c.side === 'OWES_US') t.owedToUs += Math.abs(c.balance);
    else if (c.side === 'WE_OWE') t.weOwe += Math.abs(c.balance);
    t.pendingCheques += c.pendingCheques;
    t.exposure += Math.max(0, c.expectedBalance); // إجمالي التعرض المالي للعملاء المدينين فعلياً (CHEQUE_POLICY_V2)
    if (Math.abs(c.balance) > EPS) t.parties += 1;
    tot.set(c.currency, t);
  }
  const sumM = new Map<string, PartyBalancesSummary>();
  for (const r of rows) for (const c of r.currencies) {
    if (opts.currency && c.currency !== opts.currency) continue;
    const t = sumM.get(c.currency) ?? { currency: c.currency, parties: 0, debtors: 0, creditors: 0, net: 0, pendingCheques: 0, endorsedCheques: 0, overdueCheques: 0, returnedCheques: 0, potentialNet: 0, exposure: 0 };
    const owes = kind === 'CUSTOMER' ? c.side === 'OWES_US' : c.side === 'WE_OWE';
    if (owes) t.debtors += Math.abs(c.balance); else if (c.side !== 'ZERO') t.creditors += Math.abs(c.balance);
    t.net += owes ? Math.abs(c.balance) : c.side === 'ZERO' ? 0 : -Math.abs(c.balance);
    t.pendingCheques += c.pendingCheques; t.endorsedCheques += c.endorsedCheques; t.overdueCheques += c.overdueCheques; t.returnedCheques += c.returnedCheques;
    t.exposure += c.exposure; t.parties += 1;
    sumM.set(c.currency, t);
  }
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const summary = [...sumM.values()].map((t) => ({ ...t, debtors: r2(t.debtors), creditors: r2(t.creditors), net: r2(t.net), pendingCheques: r2(t.pendingCheques), endorsedCheques: r2(t.endorsedCheques), overdueCheques: r2(t.overdueCheques), returnedCheques: r2(t.returnedCheques), potentialNet: r2(t.net + (kind === 'CUSTOMER' ? t.pendingCheques : 0)), exposure: r2(t.exposure) })).sort((a, b) => a.currency.localeCompare(b.currency));
  return {
    agingBasis: 'INVOICE_DATE',
    dueDatesAvailable: false,
    note: 'لا توجد تواريخ استحقاق مخزَّنة بالفواتير، فالتقادم محسوب من تاريخ الفاتورة على المتبقي الفعلي لكل فاتورة (بعد الدفعات المرتبطة بها). «غير مخصص» = ما لا تفسّره فواتير مفتوحة (دفعات/خصومات غير مرتبطة بفاتورة، أو رصيد افتتاحي).',
    rows,
    totals: [...tot.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
    summary,
  };
}

/* ───── ملف المتابعة وملاحظاته ───── */
export interface ProfileInput {
  ownerUserId?: string | null; creditLimit?: number | null; creditLimitCurrency?: string | null;
  expectedCollectionDate?: string | null; promisedAmount?: number | null; promisedCurrency?: string | null;
}
const fail = (m: string, code = 'VALIDATION') => Object.assign(new Error(m), { code });

export async function savePartyProfile(db: Db, companyId: string, userId: string, kind: PartyKind, partyId: string, p: ProfileInput) {
  const table = kind === 'CUSTOMER' ? 'customers' : 'suppliers';
  const partyRow = (await db.query<{ name: string; code: string | null }>(`SELECT name, code FROM ${table} WHERE id=$1 AND company_id=$2`, [partyId, companyId])).rows[0];
  if (!partyRow) throw fail('الطرف غير موجود', 'NOT_FOUND');
  if (p.ownerUserId && !(await db.query('SELECT 1 FROM users WHERE id=$1 AND company_id=$2 AND is_active', [p.ownerUserId, companyId])).rows.length) throw fail('مسؤول المتابعة غير صالح');
  const limit = p.creditLimit ?? null, promised = p.promisedAmount ?? null;
  if (limit != null && (!(limit >= 0) || !p.creditLimitCurrency)) throw fail('حد الائتمان يحتاج مبلغاً صالحاً وعملته');
  if (promised != null && (!(promised >= 0) || !p.promisedCurrency)) throw fail('المبلغ الموعود يحتاج قيمة صالحة وعملته');
  if (p.expectedCollectionDate && !/^\d{4}-\d{2}-\d{2}$/.test(p.expectedCollectionDate)) throw fail('تاريخ التحصيل غير صالح');
  const prev = (await db.query<{
    owner_user_id: string | null; credit_limit: string | null; credit_limit_currency: string | null;
    expected_collection_date: string | null; promised_amount: string | null; promised_currency: string | null;
  }>(
    `SELECT owner_user_id, credit_limit::text, credit_limit_currency, expected_collection_date::text, promised_amount::text, promised_currency
       FROM party_collection_profiles WHERE company_id=$1 AND party_type=$2 AND party_id=$3`,
    [companyId, kind, partyId],
  )).rows[0];
  const saved = (await db.query<{ sec: string }>(
    `INSERT INTO party_collection_profiles (company_id, party_type, party_id, owner_user_id, credit_limit, credit_limit_currency, expected_collection_date, promised_amount, promised_currency, updated_by_user_id, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8,$9,$10,now())
     ON CONFLICT (company_id, party_type, party_id) DO UPDATE SET owner_user_id=EXCLUDED.owner_user_id, credit_limit=EXCLUDED.credit_limit, credit_limit_currency=EXCLUDED.credit_limit_currency,
       expected_collection_date=EXCLUDED.expected_collection_date, promised_amount=EXCLUDED.promised_amount, promised_currency=EXCLUDED.promised_currency, updated_by_user_id=EXCLUDED.updated_by_user_id, updated_at=now()
     RETURNING FLOOR(EXTRACT(EPOCH FROM updated_at))::bigint::text AS sec`,
    [companyId, kind, partyId, p.ownerUserId ?? null, limit, limit != null ? p.creditLimitCurrency!.toUpperCase() : null, p.expectedCollectionDate ?? null, promised, promised != null ? p.promisedCurrency!.toUpperCase() : null, userId])).rows[0];
  const nextCur = limit != null ? p.creditLimitCurrency!.toUpperCase() : null;
  await recordPartyAuditEvent(db, {
    companyId, userId, partyType: kind, partyId, partyName: partyRow.name, partyCode: partyRow.code,
    action: 'PARTY_PROFILE', categoryGroup: 'ADMIN', entityType: 'party_collection_profile', entityId: partyId,
    referenceType: kind, referenceId: partyId, referenceNo: partyRow.code, status: 'ACTIVE',
    amount: limit, currencyCode: nextCur,
    description: `تحديث ملف المتابعة${limit != null ? ` — سقف الائتمان: ${limit} ${nextCur ?? ''}` : ''}`,
    before: prev ? {
      ownerUserId: prev.owner_user_id,
      creditLimit: prev.credit_limit != null ? Number(prev.credit_limit) : null,
      creditLimitCurrency: prev.credit_limit_currency,
      expectedCollectionDate: prev.expected_collection_date,
      promisedAmount: prev.promised_amount != null ? Number(prev.promised_amount) : null,
      promisedCurrency: prev.promised_currency,
    } : null,
    after: {
      ownerUserId: p.ownerUserId ?? null,
      creditLimit: limit,
      creditLimitCurrency: nextCur,
      expectedCollectionDate: p.expectedCollectionDate ?? null,
      promisedAmount: promised,
      promisedCurrency: promised != null ? p.promisedCurrency!.toUpperCase() : null,
    },
    eventKey: `COL_PROF:${partyId}:${saved?.sec ?? Math.floor(Date.now() / 1000)}`,
  });
}

export async function addPartyNote(db: Db, companyId: string, userId: string, kind: PartyKind, partyId: string, note: string) {
  const text = note.trim();
  if (!text || text.length > 2000) throw fail('نص الملاحظة مطلوب (حتى 2000 حرف)');
  const table = kind === 'CUSTOMER' ? 'customers' : 'suppliers';
  const partyRow = (await db.query<{ name: string; code: string | null }>(`SELECT name, code FROM ${table} WHERE id=$1 AND company_id=$2`, [partyId, companyId])).rows[0];
  if (!partyRow) throw fail('الطرف غير موجود', 'NOT_FOUND');
  const ins = (await db.query<{ id: string }>(
    'INSERT INTO party_collection_notes (company_id, party_type, party_id, note, created_by_user_id) VALUES ($1,$2,$3,$4,$5) RETURNING id',
    [companyId, kind, partyId, text, userId],
  )).rows[0];
  await recordPartyAuditEvent(db, {
    companyId, userId, partyType: kind, partyId, partyName: partyRow.name, partyCode: partyRow.code,
    action: 'COLLECTION_NOTE', categoryGroup: 'ADMIN', entityType: 'party_collection_note', entityId: ins.id,
    referenceType: kind, referenceId: partyId, referenceNo: partyRow.code, status: 'ACTIVE',
    description: text, after: { note: text }, eventKey: `COL_NOTE:${ins.id}`,
  });
}

export async function listPartyNotes(db: Db, companyId: string, kind: PartyKind, partyId: string) {
  return (await db.query(
    `SELECT n.id, n.note, n.created_at::text AS created_at, COALESCE(u.full_name, u.username) AS author
       FROM party_collection_notes n LEFT JOIN users u ON u.id = n.created_by_user_id
      WHERE n.company_id=$1 AND n.party_type=$2 AND n.party_id=$3 ORDER BY n.created_at DESC LIMIT 100`, [companyId, kind, partyId])).rows;
}

export interface PartyChequeRow {
  checkId: string; checkNo: string; bankName: string; amount: number; currency: string; dueDate: string; status: string;
  bucket: 'IN_HAND' | 'DEPOSITED' | 'ENDORSED' | 'RETURNED'; overdue: boolean; dueToday: boolean;
  receiptVoucherId: string | null; receiptVoucherNo: string | null; paymentVoucherId: string | null; paymentVoucherNo: string | null; endorsedTo: string | null;
}

export interface BranchChequeRow extends PartyChequeRow {
  customerId: string;
  customerName: string;
  customerCode: string | null;
}

/** شيكات عميل: غير المحصّلة + المرتجعة (كل شيك مرة واحدة)، مع سند القبض وسند الدفع (للمظهّر). */
export async function listPartyCheques(db: Db, companyId: string, partyId: string): Promise<PartyChequeRow[]> {
  const r = await db.query<Record<string, string | null>>(
    `SELECT DISTINCT ON (c.id) c.id, c.check_no, c.bank_name, vl.amount, v.currency_code, c.due_date::text AS due_date, c.status,
            v.id AS rv_id, v.voucher_no AS rv_no, pv.id AS pv_id, pv.voucher_no AS pv_no, pv.party_name AS endorsed_to
       FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id AND v.company_id = vl.company_id
       JOIN checks c ON c.id = vl.check_id AND c.company_id = vl.company_id
       LEFT JOIN voucher_lines pvl ON pvl.id = c.used_in_voucher_line_id
       LEFT JOIN vouchers pv ON pv.id = pvl.voucher_id AND c.status = 'PAID_OUT'
      WHERE v.company_id=$1 AND v.party_id=$2 AND v.party_type='CUSTOMER' AND v.voucher_type='RECEIPT' AND v.status='CONFIRMED' AND c.status IN ('RECEIVED','DEPOSITED','PAID_OUT','RETURNED')
      ORDER BY c.id, v.voucher_date DESC`, [companyId, partyId]);
  const today = todayYmd();
  return r.rows.map((x) => {
    const status = String(x.status); const due = String(x.due_date).slice(0, 10);
    const pending = status !== 'RETURNED';
    return {
      checkId: String(x.id), checkNo: String(x.check_no), bankName: String(x.bank_name ?? ''), amount: num(x.amount), currency: String(x.currency_code), dueDate: due, status,
      bucket: status === 'RECEIVED' ? 'IN_HAND' : status === 'DEPOSITED' ? 'DEPOSITED' : status === 'PAID_OUT' ? 'ENDORSED' : 'RETURNED',
      overdue: pending && due < today, dueToday: pending && due === today,
      receiptVoucherId: x.rv_id, receiptVoucherNo: x.rv_no, paymentVoucherId: x.pv_id, paymentVoucherNo: x.pv_no, endorsedTo: x.endorsed_to,
    } as PartyChequeRow;
  }).sort((a, b) => a.dueDate.localeCompare(b.dueDate));
}

/** شيكات الفرع المطابقة لفلاتر شاشة الأرصدة ولمؤشر شيكات محدد (مطابقة ١:١ لمجاميع بطاقات المؤشرات). */
export async function listFilteredCustomerCheques(
  db: Db,
  companyId: string,
  opts: {
    bucket: ChequeFilter;
    search?: string;
    currency?: string;
    side?: SideFilter;
    onlyWithBalance?: boolean;
    onlyAlerts?: boolean;
    salesRepId?: string;
  },
): Promise<{ rows: BranchChequeRow[]; totalsByCurrency: Array<{ currency: string; amount: number; count: number }> }> {
  const balances = await getPartyBalances(db, companyId, 'CUSTOMER', {
    search: opts.search,
    currency: opts.currency,
    side: opts.side,
    onlyWithBalance: opts.onlyWithBalance,
    onlyAlerts: opts.onlyAlerts,
    salesRepId: opts.salesRepId,
    cheque: opts.bucket,
  });
  const allowedPartyCurrencies = new Set<string>();
  const partyMeta = new Map<string, { name: string; code: string | null }>();
  for (const r of balances.rows) {
    partyMeta.set(r.id, { name: r.name, code: r.code });
    for (const c of r.currencies) {
      if (opts.currency && c.currency !== opts.currency) continue;
      allowedPartyCurrencies.add(`${r.id}|${c.currency}`);
    }
  }
  if (allowedPartyCurrencies.size === 0) return { rows: [], totalsByCurrency: [] };

  const res = await db.query<Record<string, string | null>>(
    `SELECT DISTINCT ON (c.id)
            c.id, c.check_no, c.bank_name, vl.amount, v.currency_code, c.due_date::text AS due_date, c.status,
            v.party_id AS customer_id,
            v.id AS rv_id, v.voucher_no AS rv_no, pv.id AS pv_id, pv.voucher_no AS pv_no, pv.party_name AS endorsed_to
       FROM voucher_lines vl
       JOIN vouchers v ON v.id = vl.voucher_id AND v.company_id = vl.company_id
       JOIN checks c ON c.id = vl.check_id AND c.company_id = vl.company_id
       LEFT JOIN voucher_lines pvl ON pvl.id = c.used_in_voucher_line_id
       LEFT JOIN vouchers pv ON pv.id = pvl.voucher_id AND c.status = 'PAID_OUT'
      WHERE v.company_id=$1 AND v.party_type='CUSTOMER' AND v.voucher_type='RECEIPT' AND v.status='CONFIRMED'
        AND c.status IN ('RECEIVED','DEPOSITED','PAID_OUT','RETURNED')
      ORDER BY c.id, v.voucher_date DESC`,
    [companyId],
  );

  const today = todayYmd();
  const rows: BranchChequeRow[] = [];
  const totMap = new Map<string, { currency: string; amount: number; count: number }>();

  for (const x of res.rows) {
    const cid = String(x.customer_id ?? '');
    const ccy = String(x.currency_code ?? '');
    if (!allowedPartyCurrencies.has(`${cid}|${ccy}`)) continue;
    const status = String(x.status);
    const due = String(x.due_date ?? '').slice(0, 10);
    const pending = status !== 'RETURNED';
    const overdue = pending && due < today;
    const dueToday = pending && due === today;
    const matchesBucket =
      opts.bucket === 'any' ? pending :
      opts.bucket === 'inHand' ? status === 'RECEIVED' :
      opts.bucket === 'deposited' ? status === 'DEPOSITED' :
      opts.bucket === 'endorsed' ? status === 'PAID_OUT' :
      opts.bucket === 'overdue' ? overdue :
      opts.bucket === 'dueToday' ? dueToday :
      opts.bucket === 'returned' ? status === 'RETURNED' :
      false;
    if (!matchesBucket) continue;

    const amt = num(x.amount);
    const meta = partyMeta.get(cid);
    rows.push({
      checkId: String(x.id),
      checkNo: String(x.check_no),
      bankName: String(x.bank_name ?? ''),
      amount: amt,
      currency: ccy,
      dueDate: due,
      status,
      bucket: status === 'RECEIVED' ? 'IN_HAND' : status === 'DEPOSITED' ? 'DEPOSITED' : status === 'PAID_OUT' ? 'ENDORSED' : 'RETURNED',
      overdue,
      dueToday,
      receiptVoucherId: x.rv_id,
      receiptVoucherNo: x.rv_no,
      paymentVoucherId: x.pv_id,
      paymentVoucherNo: x.pv_no,
      endorsedTo: x.endorsed_to,
      customerId: cid,
      customerName: meta?.name ?? '—',
      customerCode: meta?.code ?? null,
    });
    const cur = totMap.get(ccy) ?? { currency: ccy, amount: 0, count: 0 };
    cur.amount = Math.round((cur.amount + amt) * 100) / 100;
    cur.count += 1;
    totMap.set(ccy, cur);
  }

  rows.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.customerName.localeCompare(b.customerName, 'ar'));
  return {
    rows,
    totalsByCurrency: [...totMap.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
  };
}
