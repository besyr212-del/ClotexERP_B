import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import { generateDocumentNo } from '../utils/documentNumbers.js';
import { todayYmd } from '../utils/businessDate.js';
import { ensureChequePolicyAccounts, getGlAccountIdByKey, GL_KEYS, resolveCashboxGlAccountId } from './glCoaService.js';
import { insertBalancedJournal } from './glPostingService.js';
import { getExchangeRateToUsdTx } from './exchangeRateService.js';

/**
 * رسوم الشيكات (قرار المحاسب 2026-12-22):
 *  - عمولة التحصيل البنكي: مدين «عمولات تحصيل الشيكات» (تابع للمصاريف البنكية؛ قابل للتغيير من إعدادات حسابات الشيكات) / دائن البنك.
 *  - رسم الارتجاع: الجهة المتحمّلة تُحدَّد عند كل حالة: الشركة (مدين «رسوم ارتجاع الشيكات»)، العميل (مدين ذمته)، المورد (مدين ذمته)، أو بلا رسوم.
 *    الدائن دائماً الحساب الذي دفع منه الرسم فعلياً (البنك المودَع به أو صندوق يحدده المستخدم). تُسجَّل القيمة والسبب والجهة في check_return_fees.
 */
const round2 = (n: number) => Math.round(n * 100) / 100;
const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };

export type FeeBearer = 'COMPANY' | 'CUSTOMER' | 'SUPPLIER' | 'NONE';

async function feeAccountId(client: PoolClient, companyId: string, kind: 'COLLECTION' | 'RETURN'): Promise<string> {
  await ensureChequePolicyAccounts(client, companyId);
  const col = kind === 'COLLECTION' ? 'collection_fee_account_id' : 'return_fee_account_id';
  const s = await client.query<{ id: string | null }>(`SELECT ${col} AS id FROM check_accounting_settings WHERE company_id=$1`, [companyId]);
  if (s.rows[0]?.id) return s.rows[0].id;
  return getGlAccountIdByKey(client, companyId, kind === 'COLLECTION' ? GL_KEYS.CHECK_COLLECTION_FEES : GL_KEYS.CHECK_RETURN_FEES);
}

async function payFromCashbox(client: PoolClient, companyId: string, cashboxId: string, amount: number, currency: string, sourceId: string, sourceNo: string, description: string, userId: string | null) {
  const box = await client.query<{ current_balance: string; currency_code: string; account_kind: string }>(
    `SELECT current_balance, currency_code, account_kind FROM cashboxes WHERE id=$1 AND company_id=$2 FOR UPDATE`, [cashboxId, companyId]);
  if (!box.rows.length) fail('الحساب/الصندوق الذي دُفع منه الرسم غير موجود', 'NOT_FOUND');
  if (String(box.rows[0].currency_code).toUpperCase() !== currency.toUpperCase()) fail('عملة الرسم يجب أن تطابق عملة الصندوق/الحساب المختار', 'VALIDATION');
  const next = round2(Number(box.rows[0].current_balance) - amount);
  await client.query(`UPDATE cashboxes SET current_balance=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [cashboxId, companyId, next]);
  const ccy = String(currency || 'USD').trim().toUpperCase();
  const rate = ccy === 'USD' ? 1 : (await getExchangeRateToUsdTx(client, companyId, ccy)) ?? 1;
  const amountUsd = ccy === 'USD' ? round2(amount) : (rate > 0 && rate !== 1 ? round2(amount / rate) : 0);
  await client.query(
    `INSERT INTO cashbox_movements (company_id, cashbox_id, movement_no, movement_type, direction, amount, currency_code, exchange_rate_to_usd, amount_usd, balance_after, source_type, source_id, source_no, description, created_by_user_id)
     VALUES ($1,$2,$3,'ADJUSTMENT','OUT',$4,$5,$6,$7,$8,'CHECK_FEE',$9,$10,$11,$12)`,
    [companyId, cashboxId, generateDocumentNo('MOV'), amount, ccy, rate, amountUsd, next, sourceId, sourceNo, description, userId]);
  return resolveCashboxGlAccountId(client, companyId, box.rows[0].account_kind ?? 'BANK');
}

/** عمولة تحصيل بنكي: تُخصم من حساب البنك الذي حُصِّل فيه الشيك. */
export async function postCollectionFee(
  client: PoolClient,
  input: { companyId: string; checkId: string; checkNo: string; currency: string; amount: number; bankCashboxId: string; date?: string; reason?: string | null; userId: string | null },
): Promise<void> {
  const amount = round2(input.amount);
  if (!(amount > 0)) return;
  const sourceId = randomUUID();
  const desc = `عمولة تحصيل شيك ${input.checkNo}${input.reason ? ' — ' + input.reason : ''}`;
  const bankGl = await payFromCashbox(client, input.companyId, input.bankCashboxId, amount, input.currency, input.checkId, input.checkNo, desc, input.userId);
  const exp = await feeAccountId(client, input.companyId, 'COLLECTION');
  await insertBalancedJournal(client, {
    companyId: input.companyId, entryDate: (input.date ?? todayYmd()).slice(0, 10), description: desc, sourceType: 'CHECK_FEE', sourceId, userId: input.userId,
    lines: [
      { glAccountId: exp, debit: amount, credit: 0, currencyCode: input.currency, description: desc },
      { glAccountId: bankGl, debit: 0, credit: amount, currencyCode: input.currency, description: desc, cashboxId: input.bankCashboxId },
    ],
  });
}

/** رسم ارتجاع: يُسجَّل دائماً في check_return_fees (حتى «بلا رسوم» بسبب)، ويُقيَّد محاسبياً إن كانت القيمة > 0 والجهة ≠ NONE. */
export async function postReturnFee(
  client: PoolClient,
  input: {
    companyId: string; checkId: string; checkNo: string; currency: string; amount: number; bearer: FeeBearer; reason?: string | null;
    payerCashboxId?: string | null; customerId?: string | null; supplierId?: string | null; date?: string; userId: string | null;
  },
): Promise<void> {
  const amount = round2(input.amount || 0);
  if (amount < 0) fail('قيمة الرسم لا يمكن أن تكون سالبة');
  const bearer: FeeBearer = amount > 0 ? input.bearer : 'NONE';
  if (amount > 0 && input.bearer === 'NONE') fail('حدّد الجهة التي تتحمل الرسم (الشركة/العميل/المورد) أو اجعل القيمة صفراً');
  if (amount > 0 && !input.reason?.trim()) fail('سبب الرسم مطلوب');
  let entryId: string | null = null;
  if (bearer !== 'NONE') {
    if (!input.payerCashboxId) fail('اختر الحساب/الصندوق الذي دُفع منه رسم الارتجاع');
    const sourceId = randomUUID();
    const desc = `رسم ارتجاع شيك ${input.checkNo} — يتحمّله ${bearer === 'COMPANY' ? 'الشركة' : bearer === 'CUSTOMER' ? 'العميل' : 'المورد'}${input.reason ? ' — ' + input.reason : ''}`;
    const payerGl = await payFromCashbox(client, input.companyId, input.payerCashboxId!, amount, input.currency, input.checkId, input.checkNo, desc, input.userId);
    let debitLine: { glAccountId: string; partyType?: string; partyId?: string };
    if (bearer === 'COMPANY') debitLine = { glAccountId: await feeAccountId(client, input.companyId, 'RETURN') };
    else if (bearer === 'CUSTOMER') {
      if (!input.customerId) fail('تعذّر تحديد العميل لتحميله الرسم');
      debitLine = { glAccountId: await getGlAccountIdByKey(client, input.companyId, GL_KEYS.AR), partyType: 'CUSTOMER', partyId: input.customerId! };
    } else {
      if (!input.supplierId) fail('الشيك لم يُظهَّر لمورد؛ لا يمكن تحميل الرسم للمورد');
      debitLine = { glAccountId: await getGlAccountIdByKey(client, input.companyId, GL_KEYS.AP), partyType: 'SUPPLIER', partyId: input.supplierId! };
    }
    entryId = await insertBalancedJournal(client, {
      companyId: input.companyId, entryDate: (input.date ?? todayYmd()).slice(0, 10), description: desc, sourceType: 'CHECK_FEE', sourceId, userId: input.userId,
      lines: [
        { ...debitLine, debit: amount, credit: 0, currencyCode: input.currency, description: desc },
        { glAccountId: payerGl, debit: 0, credit: amount, currencyCode: input.currency, description: desc, cashboxId: input.payerCashboxId },
      ],
    });
  }
  await client.query(
    `INSERT INTO check_return_fees (company_id, check_id, amount, currency_code, bearer, reason, journal_entry_id, created_by_user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [input.companyId, input.checkId, amount, input.currency, bearer, input.reason?.trim() || null, entryId, input.userId],
  );
}

/** الأطراف المرتبطة بالشيك: العميل الأصلي (سند القبض) والطرف الذي ظُهِّر له (سند الدفع) إن وُجد. */
export async function resolveCheckParties(client: PoolClient, companyId: string, checkId: string): Promise<{ customerId: string | null; payeeType: 'SUPPLIER' | 'CUSTOMER' | null; payeeId: string | null }> {
  const ep = await client.query<{ party_type: string | null; party_id: string | null }>(
    `SELECT v.party_type, v.party_id FROM checks c JOIN voucher_lines vl ON vl.id = c.used_in_voucher_line_id AND vl.company_id = c.company_id
       JOIN vouchers v ON v.id = vl.voucher_id AND v.company_id = vl.company_id
      WHERE c.id=$1 AND c.company_id=$2 AND v.voucher_type='PAYMENT' AND v.status='CONFIRMED'`, [checkId, companyId]);
  const origin = await client.query<{ party_id: string | null }>(
    `SELECT COALESCE(c.party_id, rv.party_id) AS party_id
       FROM checks c
       LEFT JOIN voucher_lines rl ON rl.check_id = c.id AND rl.company_id = c.company_id AND rl.id IS DISTINCT FROM c.used_in_voucher_line_id
       LEFT JOIN vouchers rv ON rv.id = rl.voucher_id AND rv.company_id = rl.company_id AND rv.voucher_type='RECEIPT' AND rv.party_type='CUSTOMER' AND rv.status='CONFIRMED'
      WHERE c.id=$1 AND c.company_id=$2 AND (c.party_type='CUSTOMER' OR rv.id IS NOT NULL)`, [checkId, companyId]);
  const e = ep.rows[0];
  const payeeOk = e && e.party_id && (e.party_type === 'SUPPLIER' || e.party_type === 'CUSTOMER');
  return { customerId: origin.rows[0]?.party_id ?? null, payeeType: payeeOk ? (e!.party_type as 'SUPPLIER' | 'CUSTOMER') : null, payeeId: payeeOk ? e!.party_id : null };
}
