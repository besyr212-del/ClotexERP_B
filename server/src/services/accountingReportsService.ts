import type { Pool, PoolClient } from 'pg';
import { getPool } from '../db/pool.js';
import { GL_KEYS } from './glCoaService.js';
import { getGlTrialBalance } from './glReportService.js';
import { getAccountStatement } from './glAccountManagementService.js';

type Db = Pool | PoolClient;
const r2 = (n: number) => Math.round(n * 100) / 100;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const okDate = (v?: string) => (v && DATE_RE.test(v) ? v : undefined);

/* ═════════════ ميزان المراجعة ═════════════ */
export interface TrialBalanceLine {
  accountId: string; code: string; name: string; level: number; isPosting: boolean; currency: string;
  openingDebit: number; openingCredit: number; periodDebit: number; periodCredit: number; closingDebit: number; closingCredit: number;
}

/**
 * ميزان المراجعة (يعتمد خدمة getGlTrialBalance القائمة) مع فلتر عملة، وعرض تفصيلي (حسابات الحركة فقط)
 * أو تجميعي (شجرة: المجموعات تجمع أبناءها). الإجماليات تُحسب من حسابات الحركة فقط (لا عدّ مزدوج) ولكل عملة على حدة.
 */
export async function getTrialBalanceReport(companyId: string, q: { fromDate?: string; toDate?: string; currency?: string; mode?: 'detail' | 'tree' }) {
  const base = await getGlTrialBalance(companyId, { fromDate: okDate(q.fromDate), toDate: okDate(q.toDate) });
  const ccy = q.currency?.trim().toUpperCase() || null;
  const accs = (await getPool().query(`SELECT id, code, name, parent_id, is_posting FROM gl_accounts WHERE company_id=$1 ORDER BY sort_order, code`, [companyId])).rows;
  const byId = new Map(accs.map((a) => [a.id as string, a]));
  const levelOf = (id: string) => { let l = 0; let cur = byId.get(id)?.parent_id as string | null; while (cur && l < 20) { l++; cur = byId.get(cur)?.parent_id ?? null; } return l; };
  const leaf = base.rows.filter((r) => !ccy || r.currency_code === ccy);
  const mk = (a: { id: string; code: string; name: string; is_posting: boolean }, c: string, od: number, oc: number, pd: number, pc: number): TrialBalanceLine => {
    const net = od - oc + pd - pc;
    return { accountId: a.id, code: a.code, name: a.name, level: levelOf(a.id), isPosting: a.is_posting, currency: c,
      openingDebit: r2(od), openingCredit: r2(oc), periodDebit: r2(pd), periodCredit: r2(pc), closingDebit: r2(net > 0 ? net : 0), closingCredit: r2(net < 0 ? -net : 0) };
  };
  let rows: TrialBalanceLine[];
  if (q.mode === 'tree') {
    const sums = new Map<string, { od: number; oc: number; pd: number; pc: number }>();
    for (const r of leaf) {
      let cur: string | null = r.account_id; let g = 0;
      while (cur && g++ < 25) {
        const k = `${cur}|${r.currency_code}`; const s = sums.get(k) ?? { od: 0, oc: 0, pd: 0, pc: 0 };
        s.od += r.opening_debit; s.oc += r.opening_credit; s.pd += r.period_debit; s.pc += r.period_credit; sums.set(k, s);
        cur = (byId.get(cur)?.parent_id as string | null) ?? null;
      }
    }
    rows = [...sums.entries()].map(([k, s]) => { const [id, c] = k.split('|'); return mk(byId.get(id)!, c, s.od, s.oc, s.pd, s.pc); });
    const order = new Map(accs.map((a, i) => [a.id as string, i]));
    rows.sort((x, y) => (order.get(x.accountId)! - order.get(y.accountId)!) || x.currency.localeCompare(y.currency));
  } else {
    rows = leaf.map((r) => mk({ id: r.account_id, code: r.code, name: r.name, is_posting: true }, r.currency_code, r.opening_debit, r.opening_credit, r.period_debit, r.period_credit));
  }
  // الإجماليات من حسابات الحركة فقط، لكل عملة
  const totals = new Map<string, { od: number; oc: number; pd: number; pc: number; cd: number; cc: number }>();
  for (const r of leaf) {
    const t = totals.get(r.currency_code) ?? { od: 0, oc: 0, pd: 0, pc: 0, cd: 0, cc: 0 };
    t.od += r.opening_debit; t.oc += r.opening_credit; t.pd += r.period_debit; t.pc += r.period_credit; t.cd += r.closing_debit; t.cc += r.closing_credit; totals.set(r.currency_code, t);
  }
  return {
    filters: { fromDate: okDate(q.fromDate) ?? null, toDate: okDate(q.toDate) ?? null, currency: ccy, mode: q.mode === 'tree' ? 'tree' : 'detail' },
    rows,
    totals: [...totals.entries()].map(([currency, t]) => ({
      currency, openingDebit: r2(t.od), openingCredit: r2(t.oc), periodDebit: r2(t.pd), periodCredit: r2(t.pc), closingDebit: r2(t.cd), closingCredit: r2(t.cc),
      balanced: r2(t.cd) === r2(t.cc) && r2(t.pd) === r2(t.pc),
    })).sort((a, b) => a.currency.localeCompare(b.currency)),
  };
}

/* ═════════════ قائمة الأرباح والخسائر ═════════════ */
export interface IncomeLine { code: string; name: string; amount: number }
export interface IncomeStatementCurrency {
  currency: string;
  sales: IncomeLine[]; salesDeductions: IncomeLine[]; netSales: number;
  costOfSales: IncomeLine[]; totalCostOfSales: number; grossProfit: number;
  operatingExpenses: IncomeLine[]; totalOperatingExpenses: number; operatingResult: number;
  otherIncome: IncomeLine[]; otherExpenses: IncomeLine[]; netResult: number;
}

/**
 * قائمة الأرباح والخسائر من القيود والحسابات (لا من فواتير المبيعات)، لكل عملة على حدة.
 * التصنيف حسب مفتاح النظام: مبيعات | مرتجعات/حسومات (تخصم من المبيعات) | تكلفة البضاعة + أجور المصنعية الخارجية
 * (تُخفَّض بمرتجعات المشتريات) | مصاريف تشغيلية (بقية المصروفات) | إيرادات/مصاريف أخرى (بقية الإيرادات وفروق الصرف).
 * النتيجة «غير نهائية» ما دامت هناك فجوات ترحيل معروفة أو تحذيرات بيانات — تُعرض صراحةً في warnings/knownGaps.
 */
export async function getIncomeStatement(companyId: string, q: { fromDate?: string; toDate?: string; currency?: string }) {
  const db = getPool();
  const from = okDate(q.fromDate), to = okDate(q.toDate);
  const ccyF = q.currency?.trim().toUpperCase() || null;
  const params: unknown[] = [companyId]; let w = `jl.company_id=$1 AND je.status='POSTED' AND je.source_type <> 'OPENING'`;
  if (from) { params.push(from); w += ` AND je.entry_date >= $${params.length}::date`; }
  if (to) { params.push(to); w += ` AND je.entry_date <= $${params.length}::date`; }
  if (ccyF) { params.push(ccyF); w += ` AND COALESCE(NULLIF(jl.currency_code,''),'USD') = $${params.length}`; }
  const res = await db.query(
    `SELECT a.code, a.name, a.account_type, a.system_key, COALESCE(NULLIF(jl.currency_code,''),'USD') AS ccy, SUM(jl.debit - jl.credit) AS net
       FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id AND je.company_id=jl.company_id
       JOIN gl_accounts a ON a.id=jl.gl_account_id AND a.company_id=jl.company_id
      WHERE ${w} AND a.account_type IN ('REVENUE','EXPENSE') GROUP BY 1,2,3,4,5 ORDER BY a.code`, params);

  const by = new Map<string, IncomeStatementCurrency>();
  const get = (c: string): IncomeStatementCurrency => {
    let x = by.get(c);
    if (!x) { x = { currency: c, sales: [], salesDeductions: [], netSales: 0, costOfSales: [], totalCostOfSales: 0, grossProfit: 0, operatingExpenses: [], totalOperatingExpenses: 0, operatingResult: 0, otherIncome: [], otherExpenses: [], netResult: 0 }; by.set(c, x); }
    return x;
  };
  const COST_KEYS: string[] = [GL_KEYS.COGS, GL_KEYS.EXTERNAL_JOB_FEE_EXPENSE];
  for (const r of res.rows) {
    const net = Number(r.net); if (Math.abs(net) < 0.005) continue;
    const c = get(r.ccy); const key = r.system_key as string | null; const line = (amount: number): IncomeLine => ({ code: r.code, name: r.name, amount: r2(amount) });
    if (key === GL_KEYS.SALES_REVENUE) c.sales.push(line(-net));
    else if (key === GL_KEYS.SALES_RETURNS || key === GL_KEYS.SALES_DISCOUNT_ALLOWANCE) c.salesDeductions.push(line(net));
    else if (key && COST_KEYS.includes(key)) c.costOfSales.push(line(net));
    else if (key === GL_KEYS.PURCHASE_RETURNS) c.costOfSales.push({ ...line(net), name: `${r.name} (تخفيض تكلفة)` }); // دائن => سالب في التكلفة
    else if (key === GL_KEYS.FX_GAIN_LOSS) (net <= 0 ? c.otherIncome : c.otherExpenses).push(line(Math.abs(net)));
    else if (r.account_type === 'REVENUE') c.otherIncome.push(line(-net));
    else c.operatingExpenses.push(line(net));
  }
  const sum = (l: IncomeLine[]) => r2(l.reduce((a, x) => a + x.amount, 0));
  for (const c of by.values()) {
    c.netSales = r2(sum(c.sales) - sum(c.salesDeductions));
    c.totalCostOfSales = sum(c.costOfSales); c.grossProfit = r2(c.netSales - c.totalCostOfSales);
    c.totalOperatingExpenses = sum(c.operatingExpenses); c.operatingResult = r2(c.grossProfit - c.totalOperatingExpenses);
    c.netResult = r2(c.operatingResult + sum(c.otherIncome) - sum(c.otherExpenses));
  }

  // ───── فحوص اكتمال الترحيل ─────
  const warnings: string[] = [];
  const dp: unknown[] = [companyId]; let dw = `si.company_id=$1 AND si.document_status='CONFIRMED'`;
  if (from) { dp.push(from); dw += ` AND si.invoice_date >= $${dp.length}::date`; }
  if (to) { dp.push(to); dw += ` AND si.invoice_date <= $${dp.length}::date`; }
  const cov = (await db.query(
    `SELECT COUNT(*)::int AS invoices,
            COUNT(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM journal_entries je WHERE je.company_id=si.company_id AND je.source_type='SALES_INVOICE' AND je.source_id=si.id))::int AS no_gl,
            COUNT(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM journal_entries je JOIN journal_lines jl ON jl.entry_id=je.id JOIN gl_accounts a ON a.id=jl.gl_account_id AND a.system_key=$${dp.length + 1}
                                                WHERE je.company_id=si.company_id AND ((je.source_type='SALES_INVOICE' AND je.source_id=si.id)
                                                   OR (je.source_type='LATE_COGS' AND je.source_id IN (SELECT l.id FROM sales_invoice_lines l WHERE l.invoice_id=si.id AND l.company_id=si.company_id))))
                             OR EXISTS (SELECT 1 FROM sales_invoice_lines l WHERE l.invoice_id=si.id AND l.company_id=si.company_id AND l.cost_missing IS TRUE))::int AS no_cogs
       FROM sales_invoices si WHERE ${dw}`, [...dp, GL_KEYS.COGS])).rows[0];
  if (cov.no_gl > 0) warnings.push(`${cov.no_gl} من ${cov.invoices} فاتورة مبيعات معتمدة في الفترة بلا قيد محاسبي: الإيرادات ناقصة.`);
  if (cov.no_cogs > 0) warnings.push(`${cov.no_cogs} من ${cov.invoices} فاتورة مبيعات كلها أو بعض بنودها بلا تكلفة بعد: مجمل الربح مبالغ فيه حتى تُعتمد تكلفتها.`);
  for (const c of by.values()) {
    if (sum(c.sales) > 0 && c.currency !== 'USD' && c.totalCostOfSales === 0) warnings.push(`عملة ${c.currency}: مبيعات بلا أي تكلفة بضاعة، لأن تكلفة البضاعة تُرحَّل دائماً بالدولار ولا تُجمع مع عملة أخرى — لا يُعتمد مجمل الربح لهذه العملة.`);
  }
  const knownGaps = [
    'حركات الجرد (زيادة/نقص) والتالف والهالك وتحويلات المستودعات لا تُرحَّل إلى دفتر الأستاذ.',
    'تكلفة التصنيع الداخلي (غزل/تسدية/نسيج/جودة) لا تُرحَّل محاسبياً؛ لا يوجد حساب «إنتاج تحت التشغيل».',
    'تكلفة البضاعة المباعة تُحمَّل بالدولار فقط وعند توفّر تكلفة وحدة الرول.',
  ];
  return {
    filters: { fromDate: from ?? null, toDate: to ?? null, currency: ccyF },
    currencies: [...by.values()].sort((a, b) => a.currency.localeCompare(b.currency)),
    coverage: { salesInvoices: cov.invoices, withoutJournal: cov.no_gl, withoutCogs: cov.no_cogs },
    warnings, knownGaps,
    complete: warnings.length === 0 && knownGaps.length === 0,
    statusLabel: 'نتيجة غير نهائية — لا تُعتمد كربح فعلي قبل معالجة التحذيرات وفجوات الترحيل المذكورة',
  };
}

/* ═════════════ دفتر الأستاذ العام ═════════════ */
export async function getGeneralLedger(db: Db, companyId: string, q: { fromDate?: string; toDate?: string; currency?: string; search?: string; accountId?: string }) {
  const from = okDate(q.fromDate), to = okDate(q.toDate);
  let ids: string[];
  if (q.accountId) ids = [q.accountId];
  else {
    const p: unknown[] = [companyId]; let w = `jl.company_id=$1 AND je.status='POSTED'`;
    if (from) { p.push(from); w += ` AND je.entry_date >= $${p.length}::date`; }
    if (to) { p.push(to); w += ` AND je.entry_date <= $${p.length}::date`; }
    const r = await db.query(
      `SELECT DISTINCT a.id, a.code FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id AND je.company_id=jl.company_id JOIN gl_accounts a ON a.id=jl.gl_account_id WHERE ${w} ORDER BY a.code LIMIT 81`, p);
    ids = r.rows.slice(0, 80).map((x) => x.id as string);
    if (r.rows.length > 80) return { truncated: true, accounts: [], note: 'عدد الحسابات ذات الحركة كبير: ضيّق الفترة أو اختر حساباً.' };
  }
  const accounts = [];
  for (const id of ids) accounts.push(await getAccountStatement(db, companyId, id, { dateFrom: from, dateTo: to, currency: q.currency, search: q.search }));
  return { truncated: false, accounts: accounts.filter((a) => a.rows.length > 0 || Object.values(a.opening).some((v) => Math.abs(v) > 0.004)) };
}

/* ═════════════ مصدر القيد: القيد وسطوره وملخص المستند الأصلي ═════════════ */
type SrcSummary = { docNo: string | null; date: string | null; party: string | null; amount: number | null; currency: string | null; status: string | null; description: string | null; openPath: string | null };

export async function getEntrySource(db: Db, companyId: string, entryId: string) {
  const eh = await db.query(
    `SELECT je.id, je.entry_no, je.entry_date, je.description, je.source_type, je.source_id, je.status, je.created_at, u.full_name, u.username
       FROM journal_entries je LEFT JOIN users u ON u.id = je.created_by_user_id
      WHERE je.id = $1 AND je.company_id = $2`, [entryId, companyId]).catch(async () =>
    db.query(`SELECT id, entry_no, entry_date, description, source_type, source_id, status, created_at, NULL::text AS full_name, NULL::text AS username FROM journal_entries WHERE id=$1 AND company_id=$2`, [entryId, companyId]));
  const e = eh.rows[0];
  if (!e) return null;
  const ls = await db.query(
    `SELECT a.code, a.name, jl.debit, jl.credit, COALESCE(NULLIF(jl.currency_code,''),'USD') AS ccy, jl.description, jl.party_type
       FROM journal_lines jl JOIN gl_accounts a ON a.id = jl.gl_account_id
      WHERE jl.entry_id = $1 AND jl.company_id = $2 ORDER BY jl.line_no`, [entryId, companyId]);
  const st = String(e.source_type); const sid = e.source_id as string | null;
  let summary: SrcSummary | null = null;
  const one = async (sql: string) => (sid ? (await db.query(sql, [sid, companyId])).rows[0] : undefined);
  const d10 = (v: unknown) => (v ? String(v).slice(0, 10) : null);
  if (sid) {
    if (st === 'OPERATING_EXPENSE' || st === 'OPERATING_EXPENSE_REVERSAL') {
      const r = await one(`SELECT expense_no, expense_date, beneficiary_name, amount, currency_code, status, description FROM operating_expenses WHERE id=$1 AND company_id=$2`);
      if (r) summary = { docNo: r.expense_no, date: d10(r.expense_date), party: r.beneficiary_name, amount: Number(r.amount), currency: r.currency_code, status: r.status, description: r.description, openPath: null };
    } else if (st === 'RETURN_INVOICE' || st === 'RETURN_INVOICE_REVERSAL') {
      const r = await one(`SELECT return_no, return_date, return_type, total_amount, currency_code, status, original_invoice_no FROM return_invoices WHERE id=$1 AND company_id=$2`);
      if (r) summary = { docNo: r.return_no, date: d10(r.return_date), party: null, amount: Number(r.total_amount), currency: r.currency_code, status: r.status, description: `${r.return_type ?? ''} — فاتورة أصلية ${r.original_invoice_no ?? '—'}`, openPath: null };
    } else if (st === 'CUSTOMER_DISCOUNT' || st === 'CUSTOMER_DISCOUNT_REVERSAL') {
      const r = await one(`SELECT discount_no, discount_date, amount, currency_code, status, description FROM customer_discounts WHERE id=$1 AND company_id=$2`);
      if (r) summary = { docNo: r.discount_no, date: d10(r.discount_date), party: null, amount: Number(r.amount), currency: r.currency_code, status: r.status, description: r.description, openPath: null };
    } else if (st === 'PARTNER_TXN' || st === 'PARTNER_TXN_REVERSAL') {
      const r = await one(`SELECT txn_no, txn_date, txn_type, amount, currency_code, status, description FROM partner_transactions WHERE id=$1 AND company_id=$2`);
      if (r) summary = { docNo: r.txn_no, date: d10(r.txn_date), party: null, amount: Number(r.amount), currency: r.currency_code, status: r.status, description: `${r.txn_type ?? ''} ${r.description ?? ''}`.trim(), openPath: '/partners' };
    } else if (st === 'EXTERNAL_JOB_FEE_ADJUSTMENT') {
      const r = await one(`SELECT i.invoice_no, i.supplier_invoice_date, r.total_after, r.currency_code, r.reason FROM external_service_invoice_revisions r JOIN external_service_invoices i ON i.id=r.invoice_id WHERE r.id=$1 AND r.company_id=$2`);
      if (r) summary = { docNo: r.invoice_no, date: d10(r.supplier_invoice_date), party: null, amount: Number(r.total_after), currency: r.currency_code, status: 'POSTED', description: `تسوية فاتورة مصنعية — ${r.reason ?? ''}`, openPath: null };
    } else if (st === 'EXTERNAL_JOB_FEE' || st === 'EXTERNAL_JOB_FEE_REVERSAL') {
      const r = await one(`SELECT job_no, sent_date, fee_amount, fee_currency_code, document_status, notes FROM external_jobs WHERE id=$1 AND company_id=$2`);
      if (r) summary = { docNo: r.job_no, date: d10(r.sent_date), party: null, amount: r.fee_amount == null ? null : Number(r.fee_amount), currency: r.fee_currency_code, status: r.document_status, description: r.notes, openPath: `/purchases/external-jobs/${sid}` };
    } else if (st === 'CUSTODY_SETTLEMENT' || st === 'CUSTODY_SETTLEMENT_REVERSAL') {
      const r = await one(`SELECT s.settlement_no, s.settlement_date, s.total_amount, s.status, s.notes, s.custody_id, c.currency_code FROM custody_settlements s JOIN custodies c ON c.id = s.custody_id WHERE s.id=$1 AND s.company_id=$2`);
      if (r) summary = { docNo: r.settlement_no, date: d10(r.settlement_date), party: null, amount: Number(r.total_amount), currency: r.currency_code, status: r.status, description: r.notes, openPath: `/custody?open=${r.custody_id}` };
    } else if (st === 'VOUCHER' || st === 'VOUCHER_REVERSAL') {
      summary = { docNo: null, date: null, party: null, amount: null, currency: null, status: null, description: null, openPath: `/bonds/records/${sid}` };
    } else if (st === 'LATE_COGS' || st === 'LATE_COGS_REVERSAL') {
      const r = await one(`SELECT i.id AS invoice_id, i.invoice_no AS doc_no, i.invoice_date AS doc_date, l.cost_total_usd AS amount, i.document_status AS status
          FROM sales_invoice_lines l JOIN sales_invoices i ON i.id=l.invoice_id AND i.company_id=l.company_id WHERE l.id=$1 AND l.company_id=$2`)
        ?? await one(`SELECT NULL AS invoice_id, i.return_no AS doc_no, i.return_date AS doc_date, NULL AS amount, i.status
          FROM inventory_movements m JOIN return_invoices i ON i.id=m.reference_id AND i.company_id=m.company_id WHERE m.id=$1 AND m.company_id=$2 AND m.reference_type='RETURN_INVOICE'`);
      if (r) summary = { docNo: r.doc_no, date: d10(r.doc_date), party: null, amount: r.amount == null ? null : Number(r.amount), currency: r.amount == null ? null : 'USD', status: r.status,
        description: 'تكلفة وصلت بعد اعتماد تكلفة الإنتاج', openPath: r.invoice_id ? `/invoices/sales/${r.invoice_id}/edit` : '/invoices/returns' };
    } else if (st === 'COST_ADJUSTMENT' || st === 'COST_ADJUSTMENT_REVERSAL') {
      const r = await one(`SELECT i.id AS invoice_id, COALESCE(i.invoice_no,x.return_no) AS doc_no, COALESCE(i.invoice_date,x.return_date) AS doc_date, a.amount_usd AS amount, COALESCE(i.document_status,x.status) AS status, a.reason, a.snapshot_updated
          FROM sales_cost_adjustments a LEFT JOIN sales_invoice_lines l ON l.id=a.sales_invoice_line_id LEFT JOIN sales_invoices i ON i.id=l.invoice_id
          LEFT JOIN inventory_movements m ON m.id=a.return_movement_id LEFT JOIN return_invoices x ON x.id=m.reference_id WHERE a.id=$1 AND a.company_id=$2`);
      if (r) summary = { docNo: r.doc_no, date: d10(r.doc_date), party: null, amount: Number(r.amount), currency: 'USD', status: r.status,
        description: `${r.reason === 'GENERAL_PRICE' ? 'تعديل السعر العام للخامة بعد البيع' : r.reason === 'PRODUCTION_COST' ? 'تكلفة الإنتاج الفعلية حلّت محل السعر المؤقت' : 'سعر حقيقي حلّ محل السعر العام'}${r.snapshot_updated ? '' : ' — الفاتورة بشهر مقفل'}`,
        openPath: r.invoice_id ? `/invoices/sales/${r.invoice_id}/edit` : '/invoices/returns' };
    } else if (st === 'SALES_INVOICE' || st === 'SALES_INVOICE_REVERSAL') {
      summary = { docNo: null, date: null, party: null, amount: null, currency: null, status: null, description: null, openPath: `/invoices/sales/${sid}/edit` };
    } else if (st === 'PURCHASE_INVOICE' || st === 'PURCHASE_INVOICE_REVERSAL') {
      summary = { docNo: null, date: null, party: null, amount: null, currency: null, status: null, description: null, openPath: `/invoices/purchases/${sid}/edit` };
    } else if (st === 'CASHBOX_TRANSFER' || st === 'CASHBOX_TRANSFER_REVERSAL') {
      const r = await one(`SELECT transfer_no, transfer_date, amount, currency_code, status, notes FROM cashbox_transfers WHERE id=$1 AND company_id=$2`);
      if (r) summary = { docNo: r.transfer_no, date: d10(r.transfer_date), party: null, amount: Number(r.amount), currency: r.currency_code, status: r.status, description: r.notes, openPath: '/treasury/safes' };
    }
  }
  return {
    entry: { id: e.id, entryNo: e.entry_no, date: d10(e.entry_date), description: e.description, sourceType: st, sourceId: sid, status: e.status, createdAt: e.created_at, createdBy: e.full_name || e.username || null },
    lines: ls.rows.map((l) => ({ code: l.code, name: l.name, debit: Number(l.debit), credit: Number(l.credit), currency: l.ccy, description: l.description, partyType: l.party_type })),
    summary,
  };
}
