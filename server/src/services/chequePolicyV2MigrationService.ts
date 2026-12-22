import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { ensureChecksPendingCustomerAccount, getGlAccountIdByKey, GL_KEYS, ensureChequePolicyAccounts } from './glCoaService.js';
import { insertBalancedJournal, syncCustomerAdvances } from './glPostingService.js';

/**
 * ترحيل الشيكات القائمة إلى سياسة CHEQUE_POLICY_V2 (الشيك يُخصم من العميل فور تثبيت سند القبض).
 *
 * الشيك المشمول: حالته RECEIVED، مربوط بسند قبض مؤكد لعميل، وقيد السند الأصلي دائن على 2195 (السياسة القديمة).
 * (الشيكات المودَعة/المحصَّلة/المرتجعة سابقاً سُوّي 2195 الخاص بها بقيودها هي — لا تُمسّ.)
 * القيد: مدين 2195 / دائن ذمم العميل (طرف العميل) بمبلغ الشيك، بتاريخ التنفيذ، مصدره CHEQUE_POLICY_V2_MIGRATION ومعرّف الشيك.
 * لا تعديل ولا حذف لأي قيد سابق. إعادة التشغيل آمنة (فهرس المصدر الفريد + تخطّي ما رُحّل).
 * dryRun=true (الافتراضي): لا يكتب شيئاً ويعيد تقرير ما قبل/بعد.
 */
export type MigrationRow = {
  checkId: string; checkNo: string; voucherNo: string; customerId: string; customerName: string;
  amount: number; currency: string; alreadyMigrated: boolean;
};
export type MigrationReport = {
  dryRun: boolean; companyId: string; asOf: string; rows: MigrationRow[];
  balances: Array<{ customerId: string; customerName: string; currency: string; before: number; after: number }>;
  gl2195Before: number; gl2195After: number; appliedEntries: number; skipped: number;
};

const round2 = (n: number) => Math.round(n * 100) / 100;

async function arBalances(client: PoolClient, companyId: string, customerIds: string[]) {
  // رصيد العميل من دفتر الأستاذ (مدين − دائن) لحساب العملاء 1120، لكل عملة.
  const r = await client.query<{ party_id: string; currency_code: string; bal: string }>(
    `SELECT l.party_id, l.currency_code, COALESCE(SUM(l.debit - l.credit),0) AS bal
       FROM journal_lines l JOIN gl_accounts g ON g.id = l.gl_account_id
      WHERE l.company_id=$1 AND g.code='1120' AND l.party_type='CUSTOMER' AND l.party_id = ANY($2::uuid[])
      GROUP BY 1,2`,
    [companyId, customerIds],
  );
  return r.rows.map((x) => ({ customerId: x.party_id, currency: x.currency_code, bal: round2(Number(x.bal)) }));
}

async function balance2195(client: PoolClient, companyId: string): Promise<number> {
  const r = await client.query<{ bal: string }>(
    `SELECT COALESCE(SUM(l.credit - l.debit),0) AS bal FROM journal_lines l JOIN gl_accounts g ON g.id=l.gl_account_id
      WHERE l.company_id=$1 AND g.code='2195'`, [companyId]);
  return round2(Number(r.rows[0]?.bal ?? 0));
}

export async function migrateChequesToPolicyV2(
  client: PoolClient,
  opts: { companyId: string; dryRun?: boolean; userId?: string | null; asOf?: string },
): Promise<MigrationReport> {
  const dryRun = opts.dryRun !== false;
  const asOf = (opts.asOf ?? new Date().toISOString()).slice(0, 10);
  const { companyId } = opts;

  const cand = await client.query<{
    check_id: string; check_no: string; voucher_no: string; customer_id: string; customer_name: string;
    amount: string; currency_code: string; migrated: boolean; credit_2195: string;
  }>(
    `SELECT c.id AS check_id, c.check_no, v.voucher_no, v.party_id AS customer_id, p.name AS customer_name,
            c.amount, c.currency_code,
            EXISTS (SELECT 1 FROM journal_entries m WHERE m.company_id=c.company_id AND m.source_type='CHEQUE_POLICY_V2_MIGRATION' AND m.source_id=c.id) AS migrated,
            COALESCE((SELECT SUM(l.credit) FROM journal_entries je JOIN journal_lines l ON l.entry_id=je.id JOIN gl_accounts g ON g.id=l.gl_account_id
                       WHERE je.company_id=v.company_id AND je.source_type='VOUCHER' AND je.source_id=v.id AND g.code='2195'),0) AS credit_2195
       FROM checks c
       JOIN voucher_lines vl ON vl.check_id=c.id AND vl.company_id=c.company_id
       JOIN vouchers v ON v.id=vl.voucher_id AND v.company_id=vl.company_id
       JOIN customers p ON p.id=v.party_id
      WHERE c.company_id=$1 AND c.status='RECEIVED' AND c.check_kind='NORMAL'
        AND v.party_type='CUSTOMER' AND v.voucher_type='RECEIPT' AND v.status='CONFIRMED'
      ORDER BY v.voucher_no`,
    [companyId],
  );

  // يُشمل الشيك فقط إن كان قيد سنده فعلاً دائناً على 2195 (سياسة قديمة) — وإلا فهو مخصوم أصلاً ولا يُكرَّر.
  const rows: MigrationRow[] = [];
  let skipped = 0;
  for (const r of cand.rows) {
    if (round2(Number(r.credit_2195)) < round2(Number(r.amount))) { skipped++; continue; }
    rows.push({ checkId: r.check_id, checkNo: r.check_no, voucherNo: r.voucher_no, customerId: r.customer_id, customerName: r.customer_name,
      amount: round2(Number(r.amount)), currency: r.currency_code, alreadyMigrated: r.migrated });
  }

  const custIds = [...new Set(rows.map((r) => r.customerId))];
  const before = custIds.length ? await arBalances(client, companyId, custIds) : [];
  const gl2195Before = await balance2195(client, companyId);

  let applied = 0;
  if (!dryRun) {
    const acc2195 = await ensureChecksPendingCustomerAccount(client, companyId);
    const ar = await getGlAccountIdByKey(client, companyId, GL_KEYS.AR);
    for (const r of rows) {
      if (r.alreadyMigrated) continue;
      const desc = `ترحيل سياسة الشيكات الجديدة — شيك ${r.checkNo} (سند ${r.voucherNo})`;
      await insertBalancedJournal(client, {
        companyId, entryDate: asOf, description: desc, sourceType: 'CHEQUE_POLICY_V2_MIGRATION', sourceId: r.checkId,
        userId: opts.userId ?? null, skipAdvanceSync: true,
        lines: [
          { glAccountId: acc2195, debit: r.amount, credit: 0, currencyCode: r.currency, description: desc },
          { glAccountId: ar, debit: 0, credit: r.amount, currencyCode: r.currency, description: desc, partyType: 'CUSTOMER', partyId: r.customerId },
        ],
      });
      applied++;
    }
    // فصل الدفعات المقدّمة (قرار المحاسب): دائن العميل الزائد يُنقل إلى «دفعات مقدّمة من العملاء» بقيد واحد لكل عميل/عملة.
    const pairs = [...new Map(rows.filter((x) => !x.alreadyMigrated).map((x) => [`${x.customerId}|${x.currency}`, { partyId: x.customerId, currency: x.currency }])).values()];
    if (pairs.length) await syncCustomerAdvances(client, companyId, pairs, { entryDate: asOf, userId: opts.userId ?? null });
  }

  const after = custIds.length ? await arBalances(client, companyId, custIds) : [];
  const names = new Map(rows.map((r) => [r.customerId, r.customerName]));
  const keys = new Set<string>();
  const balances: MigrationReport['balances'] = [];
  for (const r of rows) {
    const k = `${r.customerId}|${r.currency}`;
    if (keys.has(k)) continue; keys.add(k);
    const b = before.find((x) => x.customerId === r.customerId && x.currency === r.currency)?.bal ?? 0;
    const a = after.find((x) => x.customerId === r.customerId && x.currency === r.currency)?.bal ?? 0;
    // في المحاكاة لا يُكتب شيء: الرصيد بعد = قبل − مجموع شيكات العميل غير المرحَّلة.
    const pending = dryRun ? rows.filter((x) => x.customerId === r.customerId && x.currency === r.currency && !x.alreadyMigrated).reduce((s, x) => s + x.amount, 0) : 0;
    balances.push({ customerId: r.customerId, customerName: names.get(r.customerId) ?? '', currency: r.currency, before: b, after: round2(a - pending) });
  }
  const gl2195After = await balance2195(client, companyId);
  const projected2195 = dryRun ? round2(gl2195Before - rows.filter((x) => !x.alreadyMigrated).reduce((s, x) => s + x.amount, 0)) : gl2195After;
  return { dryRun, companyId, asOf, rows, balances, gl2195Before, gl2195After: projected2195, appliedEntries: applied, skipped };
}

export type LegacyCreditCategory = 'receipts' | 'salesReturns' | 'purchaseOffsets' | 'openingCredit' | 'salesInvoices' | 'openingDebit' | 'otherDebit';
export type LegacyCreditRow = {
  customerId: string; customerCode: string; customerName: string; currency: string; credit: number; creditSince: string | null;
  firstEntryDate: string | null; lastEntryDate: string | null;
  composition: Record<LegacyCreditCategory, number>;
  /** الجزء المثبت كدفعة مقدمة = الرصيد الدائن ناقص (مرتجع بيع + افتتاحي دائن + مقاصة فاتورة شراء)، محدوداً بصافي التحصيلات. */
  provenAdvance: number;
  /** الباقي: يُعرض للمراجعة ولا يُحوَّل تلقائياً. */
  forReview: number;
};

const r2 = (n: number) => Math.round(n * 100) / 100;

/** تدقيق قراءة فقط: العملاء ذوو الرصيد الدائن على حساب الذمم 1120 (صافي القيود المرحّلة) وتكوين الرصيد حسب مصدر القيد/وصفه. */
export async function auditLegacyCustomerCredits(client: PoolClient, companyId: string): Promise<LegacyCreditRow[]> {
  const ar = await getGlAccountIdByKey(client, companyId, GL_KEYS.AR);
  const q = await client.query<{ party_id: string; code: string; name: string; currency_code: string; entry_date: string; source_type: string; description: string; debit: string; credit: string }>(
    `SELECT l.party_id, cu.code, cu.name, l.currency_code, to_char(je.entry_date,'YYYY-MM-DD') AS entry_date, je.source_type, je.description, l.debit, l.credit
       FROM journal_lines l JOIN journal_entries je ON je.id = l.entry_id AND je.company_id = l.company_id JOIN customers cu ON cu.id = l.party_id
      WHERE l.company_id=$1 AND je.status='POSTED' AND l.party_type='CUSTOMER' AND l.gl_account_id=$2
      ORDER BY l.party_id, l.currency_code, je.entry_date, je.created_at`, [companyId, ar]);
  const groups = new Map<string, typeof q.rows>();
  for (const r of q.rows) { const k = `${r.party_id}|${r.currency_code}`; (groups.get(k) ?? groups.set(k, []).get(k)!).push(r); }
  const out: LegacyCreditRow[] = [];
  for (const list of groups.values()) {
    const net = list.reduce((s, r) => s + Number(r.debit) - Number(r.credit), 0);
    if (net >= -0.005) continue;
    const comp: Record<LegacyCreditCategory, number> = { receipts: 0, salesReturns: 0, purchaseOffsets: 0, openingCredit: 0, salesInvoices: 0, openingDebit: 0, otherDebit: 0 };
    let run = 0; let since: string | null = null;
    for (const r of list) {
      const d = Number(r.debit), c = Number(r.credit);
      if (r.source_type === 'OPENING') { if (c > 0) comp.openingCredit += c - d; else comp.openingDebit += d; }
      else if (r.source_type === 'SALES_INVOICE') comp.salesInvoices += d - c;
      else if (/مرتجع/.test(r.description)) comp.salesReturns += c - d;
      else if (/فاتورة شراء/.test(r.description)) comp.purchaseOffsets += c - d;
      else if (c > 0 || d > 0) { if (c >= d) comp.receipts += c - d; else comp.otherDebit += d - c; }
      run += d - c;
      if (run < -0.005) { since = since ?? r.entry_date; } else since = null;
    }
    const credit = r2(-net);
    const nonAdvance = Math.max(0, comp.salesReturns) + Math.max(0, comp.openingCredit) + Math.max(0, comp.purchaseOffsets);
    const proven = r2(Math.max(0, Math.min(Math.max(0, comp.receipts), credit - Math.min(credit, nonAdvance))));
    for (const k of Object.keys(comp) as LegacyCreditCategory[]) comp[k] = r2(comp[k]);
    out.push({ customerId: list[0].party_id, customerCode: list[0].code, customerName: list[0].name, currency: list[0].currency_code, credit, creditSince: since,
      firstEntryDate: list[0].entry_date, lastEntryDate: list[list.length - 1].entry_date, composition: comp, provenAdvance: proven, forReview: r2(credit - proven) });
  }
  return out.sort((a, b) => b.credit - a.credit);
}

/**
 * إعادة تصنيف لمرة واحدة (موافقة نبيل 2026-12-22): ينقل «الدفعة المقدمة المثبتة» فقط إلى 2196 بقيد لكل عميل/عملة،
 * ويحجز المتبقي (للمراجعة) في customer_credit_holds كي لا يُرحَّل تلقائياً عند الحركة القادمة. dryRun افتراضي، وإعادة التشغيل لا تكرر.
 */
export async function reclassExistingCustomerCredits(
  client: PoolClient,
  opts: { companyId: string; dryRun?: boolean; userId?: string | null; asOf?: string },
): Promise<{ dryRun: boolean; rows: LegacyCreditRow[]; appliedEntries: number }> {
  const dryRun = opts.dryRun !== false;
  const rows = await auditLegacyCustomerCredits(client, opts.companyId);
  let applied = 0;
  if (!dryRun) {
    const arId = await getGlAccountIdByKey(client, opts.companyId, GL_KEYS.AR);
    await ensureChequePolicyAccounts(client, opts.companyId);
    const advId = await getGlAccountIdByKey(client, opts.companyId, GL_KEYS.CUSTOMER_ADVANCES);
    for (const r of rows) {
      await client.query(
        `INSERT INTO customer_credit_holds (company_id, customer_id, currency_code, amount, reason, created_by_user_id) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (company_id, customer_id, currency_code) DO NOTHING`,
        [opts.companyId, r.customerId, r.currency, r.forReview, 'رصيد دائن سابق قيد المراجعة (غير مثبت كدفعة مقدمة)', opts.userId ?? null]);
      const already = await client.query<{ s: string }>(
        `SELECT COALESCE(SUM(l.credit - l.debit),0) s FROM journal_lines l WHERE l.company_id=$1 AND l.gl_account_id=$2 AND l.party_type='CUSTOMER' AND l.party_id=$3 AND l.currency_code=$4`,
        [opts.companyId, advId, r.customerId, r.currency]);
      const delta = r2(r.provenAdvance - Number(already.rows[0]?.s ?? 0));
      if (delta <= 0.005) continue;
      const desc = 'إعادة تصنيف لمرة واحدة: دفعة مقدمة مثبتة من رصيد دائن سابق';
      await insertBalancedJournal(client, {
        companyId: opts.companyId, entryDate: opts.asOf ?? new Date().toISOString().slice(0, 10), description: desc, sourceType: 'CUSTOMER_ADVANCE_RECLASS', sourceId: randomUUID(), userId: opts.userId ?? null, skipAdvanceSync: true,
        lines: [
          { glAccountId: arId, debit: delta, credit: 0, currencyCode: r.currency, description: desc, partyType: 'CUSTOMER', partyId: r.customerId },
          { glAccountId: advId, debit: 0, credit: delta, currencyCode: r.currency, description: desc, partyType: 'CUSTOMER', partyId: r.customerId },
        ],
      });
      applied++;
    }
  }
  return { dryRun, rows, appliedEntries: applied };
}
