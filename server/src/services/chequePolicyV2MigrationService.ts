import type { PoolClient } from 'pg';
import { ensureChecksPendingCustomerAccount, getGlAccountIdByKey, GL_KEYS } from './glCoaService.js';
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

export type AdvanceReclassRow = { customerId: string; customerName: string; currency: string; credit: number };

/**
 * تصنيف لمرة واحدة (موافقة نبيل 2026-12-22): العملاء الذين رصيدهم دائن أصلاً على حساب الذمم 1120 يُنقل دائنهم إلى «دفعات مقدّمة من العملاء».
 * قيد تصنيف واحد لكل عميل/عملة، لا يغيّر كشوف الحساب التشغيلية (تُحسب من المستندات)، ولا يكرَّر عند إعادة التشغيل. dryRun افتراضي.
 */
export async function reclassExistingCustomerCredits(
  client: PoolClient,
  opts: { companyId: string; dryRun?: boolean; userId?: string | null; asOf?: string },
): Promise<{ dryRun: boolean; rows: AdvanceReclassRow[]; appliedEntries: number }> {
  const dryRun = opts.dryRun !== false;
  const ar = await getGlAccountIdByKey(client, opts.companyId, GL_KEYS.AR);
  const r = await client.query<{ customer_id: string; name: string; currency_code: string; net: string }>(
    `SELECT l.party_id AS customer_id, c.name, l.currency_code, SUM(l.debit - l.credit) AS net
       FROM journal_lines l JOIN journal_entries je ON je.id = l.entry_id AND je.company_id = l.company_id
       JOIN customers c ON c.id = l.party_id
      WHERE l.company_id=$1 AND je.status='POSTED' AND l.party_type='CUSTOMER' AND l.gl_account_id=$2
      GROUP BY l.party_id, c.name, l.currency_code HAVING SUM(l.debit - l.credit) < -0.005
      ORDER BY SUM(l.debit - l.credit)`,
    [opts.companyId, ar],
  );
  const rows = r.rows.map((x) => ({ customerId: x.customer_id, customerName: x.name, currency: x.currency_code, credit: round2(-Number(x.net)) }));
  let applied = 0;
  if (!dryRun && rows.length) {
    applied = await syncCustomerAdvances(client, opts.companyId, rows.map((x) => ({ partyId: x.customerId, currency: x.currency })), { entryDate: opts.asOf, userId: opts.userId ?? null });
  }
  return { dryRun, rows, appliedEntries: applied };
}
