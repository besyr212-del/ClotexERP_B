import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { generateDocumentNo } from '../utils/documentNumbers.js';
import { ensureCompanyGlCoa, ensureChequePolicyAccounts, ensureChecksPendingCustomerAccount, ensureCompanyOpeningBalanceGlAccount, ensureCompanyInvoiceGlAccounts, ensureCompanyOperatingExpenseCoa, ensureCompanyExternalJobCoa, ensureCompanyInventoryWasteGlAccount, getGlAccountIdByKey, resolveCashboxGlAccountId, GL_KEYS } from './glCoaService.js';
import { todayYmd } from '../utils/businessDate.js';
import { assertPeriodOpen } from './accountingPeriodLockService.js';
import { effectiveConvertToUsd, nativeLedgerCurrency } from './nativeLedgerPolicy.js';

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** حساب GL الخاص بحساب شريك/إدارة/تمويل (يُحدَّد عند إنشاء الحساب حسب طبيعته). */
async function partnerGlAccountId(client: PoolClient, companyId: string, partnerId: string | null): Promise<string> {
  if (!partnerId) throw Object.assign(new Error('حساب الشريك مطلوب'), { code: 'VALIDATION' });
  const r = await client.query<{ gl_account_id: string }>(
    `SELECT gl_account_id FROM partner_accounts WHERE id=$1 AND company_id=$2`, [partnerId, companyId]);
  if (!r.rows.length) throw Object.assign(new Error('حساب الشريك غير موجود'), { code: 'VALIDATION' });
  return r.rows[0].gl_account_id;
}

/** حساب الأستاذ لطرف «حساب محاسبي» بالسند: يجب أن يتبع الفرع نفسه وقابلاً للترحيل (ليس تجميعياً). */
async function directGlAccountId(client: PoolClient, companyId: string, accountId: string | null): Promise<string> {
  if (!accountId) throw Object.assign(new Error('الحساب المحاسبي مطلوب'), { code: 'VALIDATION' });
  const r = await client.query<{ id: string; is_posting: boolean }>(`SELECT id, is_posting FROM gl_accounts WHERE id=$1 AND company_id=$2`, [accountId, companyId]);
  if (!r.rows.length) throw Object.assign(new Error('الحساب المحاسبي غير موجود في هذا الفرع'), { code: 'VALIDATION' });
  if (!r.rows[0].is_posting) throw Object.assign(new Error('لا يجوز الترحيل مباشرة إلى حساب تجميعي'), { code: 'VALIDATION' });
  return r.rows[0].id;
}

export async function postVoucherToGl(
  client: PoolClient,
  input: {
    companyId: string;
    voucherId: string;
    voucherNo: string;
    voucherDate: string;
    voucherType: 'RECEIPT' | 'PAYMENT';
    /** بند خزينة واحد لكل حساب فعلياً استُخدم — سند قديم بلا تقسيم يُمرَّر هنا
     * كمصفوفة من عنصر واحد (توافق خلفي كامل، نفس الناتج المحاسبي السابق
     * بالضبط). المجموع هو إجمالي السند؛ لا تحقّق هنا — يحدث بالـroute. */
    cashboxLines: Array<{ cashboxId: string; amountUsd: number; /** سند دفع بشيك مستلَم (تظهير): يُقيَّد دائناً على «شيكات مظهّرة للموردين» بدل 1104. */ endorsedCheque?: boolean }>;
    currencyCode: string;
    /** عملة القيد: غير مُمرَّرة = USD (السلوك القديم). عند تمريرها (سند بلا سعر صرف)
     * يحمل amountUsd مبلغ السند بعملته الأصلية ويُرحَّل القيد بها دون أي تحويل. */
    ledgerCurrency?: string;
    partyType: string | null;
    partyId: string | null;
    description: string | null;
    userId: string | null;
  },
): Promise<void> {
  await ensureCompanyGlCoa(client, input.companyId);

  const dup = await client.query(
    `SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='VOUCHER' AND source_id=$2`,
    [input.companyId, input.voucherId],
  );
  if (dup.rows.length) return;

  const amt = round2(input.cashboxLines.reduce((sum, l) => sum + l.amountUsd, 0));
  if (amt <= 0) return;

  const arId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.AR);
  const apId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.AP);
  const suspRec = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.SUSPENSE_RECEIPT);
  const suspPay = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.SUSPENSE_PAYMENT);

  const pt = input.partyType;
  const pid = input.partyId;
  const ccy = input.ledgerCurrency || 'USD';
  const desc = input.description ?? `${input.voucherType === 'RECEIPT' ? 'قبض' : 'صرف'} ${input.voucherNo}`;
  const entryDate = input.voucherDate.slice(0, 10);

  const lines: Array<{
    glAccountId: string;
    debit: number;
    credit: number;
    currencyCode: string;
    description: string;
    cashboxId?: string | null;
    partyType?: string | null;
    partyId?: string | null;
  }> = [];

  // سطر GL مستقل لكل حساب خزينة فعلياً دخل/خرج منه المبلغ (صندوق/بنك/محفظة/
  // شيكات) — لا يزال الترحيل بأكمله استدعاءً واحداً للدالة لكل سند، فيستمر
  // حارس التكرار أعلاه (source_type='VOUCHER') يعمل بلا أي تغيير.
  const cashboxKindRows = await client.query<{ id: string; account_kind: string }>(
    `SELECT id, account_kind FROM cashboxes WHERE company_id=$1 AND id = ANY($2::uuid[])`,
    [input.companyId, input.cashboxLines.map((l) => l.cashboxId)],
  );
  const kindByCashboxId = new Map(cashboxKindRows.rows.map((r) => [r.id, r.account_kind]));
  const treasuryLines: Array<{ cashboxId: string; amountUsd: number; glAccountId: string }> = [];
  for (const l of input.cashboxLines) {
    let glAccountId: string;
    if (l.endorsedCheque && input.voucherType === 'PAYMENT') {
      await ensureChequePolicyAccounts(client, input.companyId);
      glAccountId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.CHECKS_ENDORSED);
    } else {
      glAccountId = await resolveCashboxGlAccountId(
        client,
        input.companyId,
        kindByCashboxId.get(l.cashboxId) ?? 'CASH',
      );
    }
    treasuryLines.push({ cashboxId: l.cashboxId, amountUsd: round2(l.amountUsd), glAccountId });
  }

  if (input.voucherType === 'RECEIPT') {
    for (const tl of treasuryLines) {
      lines.push({
        glAccountId: tl.glAccountId,
        debit: tl.amountUsd,
        credit: 0,
        currencyCode: ccy,
        description: desc,
        cashboxId: tl.cashboxId,
      });
    }
    if (pt === 'GL_ACCOUNT') {
      lines.push({
        glAccountId: await directGlAccountId(client, input.companyId, pid),
        debit: 0,
        credit: amt,
        currencyCode: ccy,
        description: `قبض على حساب محاسبي — ${input.voucherNo}`,
        partyType: 'GL_ACCOUNT',
        partyId: pid,
      });
    } else if (pt === 'PARTNER') {
      lines.push({
        glAccountId: await partnerGlAccountId(client, input.companyId, pid),
        debit: 0,
        credit: amt,
        currencyCode: ccy,
        description: `إيداع/تحصيل شريك — ${input.voucherNo}`,
        partyType: 'PARTNER',
        partyId: pid,
      });
    } else if (pt === 'CUSTOMER') {
      // سياسة الشيكات الجديدة (CHEQUE_POLICY_V2): الشيك المقبوض يُخصم من ذمة العميل فور تثبيت السند (مدين 1104 «بحوزتنا» / دائن العميل)،
      // ولا يزيد النقد/البنك إلا عند التحصيل الفعلي. تستبدل هذه السياسة N-0020/N-0208 (حساب 2195 يبقى للتاريخ فقط).
      lines.push({
        glAccountId: arId,
        debit: 0,
        credit: amt,
        currencyCode: ccy,
        description: `تسوية ذمم عميل — ${input.voucherNo}`,
        partyType: 'CUSTOMER',
        partyId: pid,
      });
    } else if (pt === 'SUPPLIER') {
      lines.push({
        glAccountId: apId,
        debit: 0,
        credit: amt,
        currencyCode: ccy,
        description: `تخفيض ذمة مورد — ${input.voucherNo}`,
        partyType: 'SUPPLIER',
        partyId: pid,
      });
    } else {
      lines.push({
        glAccountId: suspRec,
        debit: 0,
        credit: amt,
        currencyCode: ccy,
        description: `قبض غير مصنف — ${input.voucherNo}`,
      });
    }
  } else {
    if (pt === 'GL_ACCOUNT') {
      lines.push({
        glAccountId: await directGlAccountId(client, input.companyId, pid),
        debit: amt,
        credit: 0,
        currencyCode: ccy,
        description: `صرف على حساب محاسبي — ${input.voucherNo}`,
        partyType: 'GL_ACCOUNT',
        partyId: pid,
      });
    } else if (pt === 'PARTNER') {
      lines.push({
        glAccountId: await partnerGlAccountId(client, input.companyId, pid),
        debit: amt,
        credit: 0,
        currencyCode: ccy,
        description: `صرف/سحب شريك — ${input.voucherNo}`,
        partyType: 'PARTNER',
        partyId: pid,
      });
    } else if (pt === 'SUPPLIER') {
      lines.push({
        glAccountId: apId,
        debit: amt,
        credit: 0,
        currencyCode: ccy,
        description: `صرف لمورد — ${input.voucherNo}`,
        partyType: 'SUPPLIER',
        partyId: pid,
      });
    } else if (pt === 'CUSTOMER') {
      lines.push({
        glAccountId: arId,
        debit: amt,
        credit: 0,
        currencyCode: ccy,
        description: `سداد/صرف لعميل — ${input.voucherNo}`,
        partyType: 'CUSTOMER',
        partyId: pid,
      });
    } else {
      lines.push({
        glAccountId: suspPay,
        debit: amt,
        credit: 0,
        currencyCode: ccy,
        description: `صرف غير مصنف — ${input.voucherNo}`,
      });
    }
    for (const tl of treasuryLines) {
      lines.push({
        glAccountId: tl.glAccountId,
        debit: 0,
        credit: tl.amountUsd,
        currencyCode: ccy,
        description: desc,
        cashboxId: tl.cashboxId,
      });
    }
  }

  await insertBalancedJournal(client, {
    companyId: input.companyId,
    entryDate,
    description: desc,
    sourceType: 'VOUCHER',
    sourceId: input.voucherId,
    userId: input.userId,
    lines,
  });
}

/** إيداع شيك بالبنك — نقل من حساب الشيكات تحت التحصيل إلى الحساب البنكي
 * المودَع به، وليس قبضاً جديداً بأي حال (بطلب المدير بشير حرفياً). */
export async function postCheckDepositToGl(
  client: PoolClient,
  input: {
    companyId: string;
    checkId: string;
    checkNo: string;
    depositDate: string;
    amountUsd: number;
    /** عملة القيد (شيك سند بلا سعر صرف): amountUsd يحمل مبلغ الشيك بعملته. */
    ledgerCurrency?: string;
    bankCashboxId: string;
    /** false = شيك سُجِّل بلا سند (لم تُخصم قيمته): الإيداع هو التحصيل ويُخفِّض ذمة العميل بدل نقل 1104. */
    deductedAtReceipt?: boolean;
    partyType?: string | null;
    partyId?: string | null;
    userId: string | null;
  },
): Promise<void> {
  await ensureCompanyGlCoa(client, input.companyId);

  const dup = await client.query(
    `SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='CHECK_DEPOSIT' AND source_id=$2`,
    [input.companyId, input.checkId],
  );
  if (dup.rows.length) return;

  const amt = round2(input.amountUsd);
  if (amt <= 0) return;

  const checksId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.CHECKS_RECEIVABLE);
  const bankKindRow = await client.query<{ account_kind: string }>(
    `SELECT account_kind FROM cashboxes WHERE id=$1 AND company_id=$2`,
    [input.bankCashboxId, input.companyId],
  );
  const bankGlId = await resolveCashboxGlAccountId(
    client,
    input.companyId,
    bankKindRow.rows[0]?.account_kind ?? 'BANK',
  );
  const desc = `إيداع شيك ${input.checkNo}`;
  const ccyL = input.ledgerCurrency || 'USD';

  let creditLine: { glAccountId: string; debit: number; credit: number; currencyCode: string; description: string; partyType?: string | null; partyId?: string | null };
  if (input.deductedAtReceipt === false) {
    // لم تُخصم قيمته عند الاستلام ⇒ يُخفَّض الذمة الآن (تحصيل)، ولا يُمسّ حساب الشيكات تحت التحصيل
    creditLine = input.partyType === 'CUSTOMER' && input.partyId
      ? { glAccountId: await getGlAccountIdByKey(client, input.companyId, GL_KEYS.AR), debit: 0, credit: amt, currencyCode: ccyL, description: desc, partyType: 'CUSTOMER', partyId: input.partyId }
      : { glAccountId: await getGlAccountIdByKey(client, input.companyId, GL_KEYS.SUSPENSE_RECEIPT), debit: 0, credit: amt, currencyCode: ccyL, description: desc };
  } else {
    creditLine = { glAccountId: checksId, debit: 0, credit: amt, currencyCode: ccyL, description: desc };
  }

  const collectionLines = [
    { glAccountId: bankGlId, debit: amt, credit: 0, currencyCode: ccyL, description: desc, cashboxId: input.bankCashboxId } as Record<string, unknown>,
    creditLine as Record<string, unknown>,
  ];
  await insertBalancedJournal(client, {
    companyId: input.companyId,
    entryDate: input.depositDate.slice(0, 10),
    description: desc,
    sourceType: 'CHECK_DEPOSIT',
    sourceId: input.checkId,
    userId: input.userId,
    lines: collectionLines as never,
  });
}

/** ارتجاع شيك — يعيد أثره على ذمة العميل (يزيد مديونيته مجدداً) ويُخرجه من
 * حساب الشيكات تحت التحصيل، بنفس منطق مرتجع عادي على ذمم العميل. */
export async function postCheckReturnToGl(
  client: PoolClient,
  input: {
    companyId: string;
    checkId: string;
    checkNo: string;
    returnDate: string;
    amountUsd: number;
    ledgerCurrency?: string;
    partyType: string | null;
    partyId: string | null;
    /** الحساب البنكي الذي أُودع فيه الشيك إن كان قد أُودع قبل الارتجاع (فيُخرَج المبلغ منه لا من 1104). */
    depositedCashboxId?: string | null;
    /** ما دخل البنك فعلاً في قيد التحصيل؛ إن خالف المقبوض عاد الفرق إلى 1104 الذي خرج منه. */
    deposited?: PostedCheckAmount | null;
    /** false = لم تُخصم قيمته سابقاً؛ ارتجاعه قبل الإيداع لا يُنشأ له قيد أصلاً (يُعالَج في الخدمة). */
    deductedAtReceipt?: boolean;
    userId: string | null;
  },
): Promise<void> {
  await ensureCompanyGlCoa(client, input.companyId);

  const dup = await client.query(
    `SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='CHECK_RETURN' AND source_id=$2`,
    [input.companyId, input.checkId],
  );
  if (dup.rows.length) return;

  const amt = round2(input.amountUsd);
  if (amt <= 0) return;

  const checksId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.CHECKS_RECEIVABLE);
  const suspRec = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.SUSPENSE_RECEIPT);
  const desc = `ارتجاع شيك ${input.checkNo}`;
  const lines: Array<{
    glAccountId: string;
    debit: number;
    credit: number;
    currencyCode: string;
    description: string;
    partyType?: string | null;
    partyId?: string | null;
  }> = [];

  if (input.partyType === 'CUSTOMER') {
    const arId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.AR);
    lines.push({ glAccountId: arId, debit: amt, credit: 0, currencyCode: input.ledgerCurrency || 'USD', description: desc, partyType: 'CUSTOMER', partyId: input.partyId });
  } else {
    lines.push({ glAccountId: suspRec, debit: amt, credit: 0, currencyCode: input.ledgerCurrency || 'USD', description: desc });
  }
  if (input.depositedCashboxId) {
    // بعد الإيداع كان الإيداع قد أخرج المبلغ من 1104 إلى البنك؛ الارتجاع يستردّه من البنك (لا يُجعل 1104 سالباً).
    const kind = await client.query<{ account_kind: string }>(`SELECT account_kind FROM cashboxes WHERE id=$1 AND company_id=$2`, [input.depositedCashboxId, input.companyId]);
    const bankGlId = await resolveCashboxGlAccountId(client, input.companyId, kind.rows[0]?.account_kind ?? 'BANK');
    const received = postedAmount({ amount: amt, currency: input.ledgerCurrency || 'USD' });
    const banked = input.deposited ? postedAmount(input.deposited) : received;
    lines.push({ glAccountId: bankGlId, debit: 0, credit: banked.amount, currencyCode: banked.currency, description: desc, cashboxId: input.depositedCashboxId } as never);
    if (banked.amount !== received.amount || banked.currency !== received.currency) {
      lines.push({ glAccountId: checksId, debit: banked.amount, credit: 0, currencyCode: banked.currency, description: desc });
      lines.push({ glAccountId: checksId, debit: 0, credit: received.amount, currencyCode: received.currency, description: desc });
    }
  } else {
    lines.push({ glAccountId: checksId, debit: 0, credit: amt, currencyCode: input.ledgerCurrency || 'USD', description: desc });
  }

  await insertBalancedJournal(client, {
    companyId: input.companyId,
    entryDate: input.returnDate.slice(0, 10),
    description: desc,
    sourceType: 'CHECK_RETURN',
    sourceId: input.checkId,
    userId: input.userId,
    lines,
  });
}

/**
 * شيك افتتاحي — تحصيل (إيداع بالبنك): قيد واحد لا يتكرر (فهرس فريد على المصدر).
 *  - مخصوم مسبقاً من رصيد العميل المستورد: مدين البنك / دائن «فروقات أرصدة افتتاحية» — لا يُمسّ العميل (خُصم أصلاً بالاستيراد).
 *  - غير مخصوم: مدين البنك / دائن ذمم العميل — تنخفض مديونيته عند التحصيل.
 * العملة = عملة الشيك بلا تحويل (كما الأرصدة الافتتاحية).
 */
export async function postOpeningCheckDepositToGl(
  client: PoolClient,
  input: { companyId: string; checkId: string; checkNo: string; depositDate: string; amount: number; currencyCode: string; preDeducted: boolean; customerId: string; bankCashboxId: string; userId: string | null },
): Promise<void> {
  await ensureCompanyGlCoa(client, input.companyId);
  await ensureCompanyOpeningBalanceGlAccount(client, input.companyId);
  const dup = await client.query(`SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='OPENING_CHECK_DEPOSIT' AND source_id=$2`, [input.companyId, input.checkId]);
  if (dup.rows.length) return;
  const amt = round2(input.amount);
  if (amt <= 0) return;
  const bankKind = await client.query<{ account_kind: string }>(`SELECT account_kind FROM cashboxes WHERE id=$1 AND company_id=$2`, [input.bankCashboxId, input.companyId]);
  const bankGlId = await resolveCashboxGlAccountId(client, input.companyId, bankKind.rows[0]?.account_kind ?? 'BANK');
  const ccy = String(input.currencyCode).trim().toUpperCase();
  const desc = `تحصيل شيك افتتاحي ${input.checkNo}`;
  const credit = input.preDeducted
    ? { glAccountId: await getGlAccountIdByKey(client, input.companyId, GL_KEYS.OPENING_BALANCE_EQUITY), debit: 0, credit: amt, currencyCode: ccy, description: desc }
    : { glAccountId: await getGlAccountIdByKey(client, input.companyId, GL_KEYS.AR), debit: 0, credit: amt, currencyCode: ccy, description: desc, partyType: 'CUSTOMER', partyId: input.customerId };
  await insertBalancedJournal(client, {
    companyId: input.companyId, entryDate: input.depositDate.slice(0, 10), description: desc, sourceType: 'OPENING_CHECK_DEPOSIT', sourceId: input.checkId, userId: input.userId,
    lines: [{ glAccountId: bankGlId, debit: amt, credit: 0, currencyCode: ccy, description: desc, cashboxId: input.bankCashboxId }, credit],
  });
}

/**
 * شيك افتتاحي — ارتجاع. يعيد مديونية العميل مرة واحدة فقط ولا يتكرر (فهرس فريد على المصدر):
 *  - لم يُودَع بعد + مخصوم مسبقاً: مدين ذمم العميل / دائن «فروقات أرصدة افتتاحية» (عودة الذمة المخصومة بالاستيراد).
 *  - لم يُودَع بعد + غير مخصوم: لا قيد (لم تتغير مديونية العميل).
 *  - بعد الإيداع: مدين ذمم العميل / دائن البنك (استرداد المبلغ من البنك وإعادة الذمة إلى ما كانت عليه قبل التحصيل).
 * يُرجِع true إن أُنشئ قيد.
 */
export async function postOpeningCheckReturnToGl(
  client: PoolClient,
  input: { companyId: string; checkId: string; checkNo: string; returnDate: string; amount: number; currencyCode: string; preDeducted: boolean; wasDeposited: boolean; customerId: string; bankCashboxId: string | null; userId: string | null },
): Promise<boolean> {
  if (!input.wasDeposited && !input.preDeducted) return false;
  await ensureCompanyGlCoa(client, input.companyId);
  await ensureCompanyOpeningBalanceGlAccount(client, input.companyId);
  const dup = await client.query(`SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='OPENING_CHECK_RETURN' AND source_id=$2`, [input.companyId, input.checkId]);
  if (dup.rows.length) return false;
  const amt = round2(input.amount);
  if (amt <= 0) return false;
  const ccy = String(input.currencyCode).trim().toUpperCase();
  const desc = `ارتجاع شيك افتتاحي ${input.checkNo}`;
  const arId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.AR);
  let creditLine: { glAccountId: string; debit: number; credit: number; currencyCode: string; description: string; cashboxId?: string | null };
  if (input.wasDeposited) {
    if (!input.bankCashboxId) throw Object.assign(new Error('تعذّر تحديد الحساب الذي أُودع به الشيك'), { code: 'VALIDATION' });
    const kind = await client.query<{ account_kind: string }>(`SELECT account_kind FROM cashboxes WHERE id=$1 AND company_id=$2`, [input.bankCashboxId, input.companyId]);
    creditLine = { glAccountId: await resolveCashboxGlAccountId(client, input.companyId, kind.rows[0]?.account_kind ?? 'BANK'), debit: 0, credit: amt, currencyCode: ccy, description: desc, cashboxId: input.bankCashboxId };
  } else {
    creditLine = { glAccountId: await getGlAccountIdByKey(client, input.companyId, GL_KEYS.OPENING_BALANCE_EQUITY), debit: 0, credit: amt, currencyCode: ccy, description: desc };
  }
  await insertBalancedJournal(client, {
    companyId: input.companyId, entryDate: input.returnDate.slice(0, 10), description: desc, sourceType: 'OPENING_CHECK_RETURN', sourceId: input.checkId, userId: input.userId,
    lines: [{ glAccountId: arId, debit: amt, credit: 0, currencyCode: ccy, description: desc, partyType: 'CUSTOMER', partyId: input.customerId }, creditLine],
  });
  return true;
}

/** مبلغ الشيك وعملته كما دخلا دفتر الأستاذ فعلاً (قد يكونان المعادل بالدولار، لا مبلغ الشيك). */
export interface PostedCheckAmount { amount: number; currency: string }
const postedAmount = (x: PostedCheckAmount): PostedCheckAmount => ({ amount: round2(x.amount), currency: String(x.currency).trim().toUpperCase() });

/**
 * ارتجاع شيك مظهّر (مُعطى لمورد بسند دفع) — CHEQUE_POLICY_V2 سيناريو 2:
 * تعود ذمة العميل الأصلي (مدين) وتعود ذمة المورد (دائن) بقيد واحد؛ حساب 1104 بلا أثر صافٍ
 * (التظهير أخرج الشيك منه، والارتجاع يلغي عدّه) فلا ازدواج. المصدر CHECK_RETURN فريد لكل شيك.
 */
export async function postEndorsedCheckReturnToGl(
  client: PoolClient,
  input: {
    companyId: string; checkId: string; checkNo: string; returnDate: string;
    /** ما قُيِّد فعلاً عند القبض وعند التظهير (المبلغ والعملة)، فيُعكس كل طرف بما دخل به. */
    received: PostedCheckAmount; endorsed: PostedCheckAmount;
    customerId: string; payeeType: 'SUPPLIER' | 'CUSTOMER'; payeeId: string; userId: string | null;
  },
): Promise<void> {
  await ensureCompanyGlCoa(client, input.companyId);
  const dup = await client.query(`SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='CHECK_RETURN' AND source_id=$2`, [input.companyId, input.checkId]);
  if (dup.rows.length) return;
  const received = postedAmount(input.received), endorsed = postedAmount(input.endorsed);
  if (received.amount <= 0 || endorsed.amount <= 0) return;
  await ensureChequePolicyAccounts(client, input.companyId);
  const ar = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.AR);
  const payeeAcc = await getGlAccountIdByKey(client, input.companyId, input.payeeType === 'SUPPLIER' ? GL_KEYS.AP : GL_KEYS.AR);
  const endorsedAcc = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.CHECKS_ENDORSED);
  const checksAcc = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.CHECKS_RECEIVABLE);
  const desc = `ارتجاع شيك مظهّر ${input.checkNo} — إعادة ذمة العميل والمورد`;
  await insertBalancedJournal(client, {
    companyId: input.companyId, entryDate: input.returnDate.slice(0, 10), description: desc, sourceType: 'CHECK_RETURN', sourceId: input.checkId, userId: input.userId,
    lines: [
      // إلغاء التظهير: مدين «شيكات مظهّرة» / دائن ذمة الطرف المستلم (تعود ذمته)
      { glAccountId: endorsedAcc, debit: endorsed.amount, credit: 0, currencyCode: endorsed.currency, description: desc },
      { glAccountId: payeeAcc, debit: 0, credit: endorsed.amount, currencyCode: endorsed.currency, description: desc, partyType: input.payeeType, partyId: input.payeeId },
      // ارتجاع الشيك: مدين ذمة العميل / دائن 1104
      { glAccountId: ar, debit: received.amount, credit: 0, currencyCode: received.currency, description: desc, partyType: 'CUSTOMER', partyId: input.customerId },
      { glAccountId: checksAcc, debit: 0, credit: received.amount, currencyCode: received.currency, description: desc },
    ],
  });
}

/** تأكيد تحصيل شيك مظهّر لدى المورد: إقفال «شيكات مظهّرة» مقابل 1104 (يخرج الشيك نهائياً من الأصول)؛ بلا أي أثر على العميل أو المورد (لا خصم مزدوج). */
export async function postEndorsedCheckCollectedToGl(
  client: PoolClient,
  input: { companyId: string; checkId: string; checkNo: string; collectDate: string; received: PostedCheckAmount; endorsed: PostedCheckAmount; userId: string | null },
): Promise<void> {
  await ensureCompanyGlCoa(client, input.companyId);
  await ensureChequePolicyAccounts(client, input.companyId);
  const dup = await client.query(`SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='CHECK_DEPOSIT' AND source_id=$2`, [input.companyId, input.checkId]);
  if (dup.rows.length) return;
  const received = postedAmount(input.received), endorsed = postedAmount(input.endorsed);
  if (received.amount <= 0 || endorsed.amount <= 0) return;
  // العملة نفسها بسعرين (سند دفع بسعر غير سعر القبض): الفرق المحقَّق وحده إلى «فروقات صرف عملة».
  // عملتان مختلفتان (قيود أقدم من C-042): لا يتوازن إقفالهما بلا قيد مبادلة، فيبقى وضع العملتين داخل «شيكات مظهّرة» ولا يدخل الأرباح.
  const closing = endorsed.currency === received.currency ? endorsed : received;
  const diff = round2(closing.amount - received.amount);
  if (diff !== 0) await ensureCompanyInvoiceGlAccounts(client, input.companyId);
  const endorsedAcc = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.CHECKS_ENDORSED);
  const checksAcc = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.CHECKS_RECEIVABLE);
  const desc = `تحصيل شيك مظهّر ${input.checkNo} لدى المورد`;
  await insertBalancedJournal(client, {
    companyId: input.companyId, entryDate: input.collectDate.slice(0, 10), description: desc, sourceType: 'CHECK_DEPOSIT', sourceId: input.checkId, userId: input.userId,
    lines: [
      { glAccountId: endorsedAcc, debit: closing.amount, credit: 0, currencyCode: closing.currency, description: desc },
      { glAccountId: checksAcc, debit: 0, credit: received.amount, currencyCode: received.currency, description: desc },
      ...(diff === 0 ? [] : [{
        glAccountId: await getGlAccountIdByKey(client, input.companyId, GL_KEYS.FX_GAIN_LOSS),
        debit: diff < 0 ? -diff : 0, credit: diff > 0 ? diff : 0, currencyCode: closing.currency, description: `${desc} — فرق سعر الصرف`,
      }]),
    ],
  });
}

/**
 * فصل الدفعات المقدّمة عن ذمم العملاء تلقائياً (قرار المحاسب 2026-12-22): لكل (عميل، عملة) يُحسب صافي ذمته على 1120 ناقص ما سبق نقله
 * لـ«دفعات مقدّمة من العملاء». إن كان الصافي دائناً ينتقل الزائد لحساب الدفعات المقدّمة (خصوم)، وإن عاد مديناً (فاتورة جديدة/ارتجاع شيك/عكس سند)
 * يُسدَّد الرصيد المقدّم أولاً ثم يبقى الفائض ذمة مدينة. قيد تسوية واحد فقط بمقدار الفرق (دالة صافية: تكرار الاستدعاء لا يضيف شيئاً).
 * الكشف التشغيلي للعميل موحّد ولا يتأثر (يُبنى من المستندات لا من هذه القيود).
 */
export async function syncCustomerAdvances(
  client: PoolClient,
  companyId: string,
  pairs: Array<{ partyId: string; currency: string }>,
  opts: { entryDate?: string; userId?: string | null } = {},
): Promise<number> {
  let posted = 0;
  const uniquePairs = new Map<string, { partyId: string; currency: string }>();
  for (const raw of pairs) {
    if (!raw.partyId) continue;
    const currency = String(raw.currency || 'USD').trim().toUpperCase() || 'USD';
    const k = `${raw.partyId}|${currency}`;
    if (!uniquePairs.has(k)) uniquePairs.set(k, { partyId: raw.partyId, currency });
  }
  const ordered = [...uniquePairs.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  for (const [, p] of ordered) {
    // قفل معاملة على مستوى (الشركة، العميل، العملة) لمنع تداخل قيدَي تسوية متزامنَين وتكرار إعادة التصنيف أو قلب حساب 2196 مديناً.
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`,
      [companyId, `${p.partyId}|${p.currency}`],
    );
    await ensureChequePolicyAccounts(client, companyId);
    const arId = await getGlAccountIdByKey(client, companyId, GL_KEYS.AR);
    const advId = await getGlAccountIdByKey(client, companyId, GL_KEYS.CUSTOMER_ADVANCES);
    const r = await client.query<{ ar: string; adv: string }>(
      `SELECT COALESCE(SUM(l.debit - l.credit) FILTER (WHERE l.gl_account_id = $2),0) AS ar,
              COALESCE(SUM(l.credit - l.debit) FILTER (WHERE l.gl_account_id = $3),0) AS adv
         FROM journal_lines l JOIN journal_entries je ON je.id = l.entry_id AND je.company_id = l.company_id
        WHERE l.company_id=$1 AND je.status='POSTED' AND l.party_type='CUSTOMER' AND l.party_id=$4
          AND COALESCE(NULLIF(UPPER(TRIM(l.currency_code)),''),'USD')=$5
          AND l.gl_account_id IN ($2,$3)`,
      [companyId, arId, advId, p.partyId, p.currency],
    );
    const ar = round2(Number(r.rows[0]?.ar ?? 0));
    const adv = round2(Number(r.rows[0]?.adv ?? 0));
    const net = round2(ar - adv);            // موجب = ذمة مدينة صافية، سالب = رصيد دائن للعميل
    // رصيد دائن سابق قيد المراجعة (customer_credit_holds) لا يُرحَّل تلقائياً — فقط الزيادة عنه.
    const holdQ = await client.query<{ amount: string }>(`SELECT amount FROM customer_credit_holds WHERE company_id=$1 AND customer_id=$2 AND currency_code=$3`, [companyId, p.partyId, p.currency]);
    let hold = round2(Number(holdQ.rows[0]?.amount ?? 0));
    // الحجز لا يتجاوز الرصيد الدائن القائم: حين يُستهلك الرصيد القديم يتقلص الحجز فتعمل المزامنة على الجديد بالكامل.
    const creditNow = net < 0 ? round2(-net) : 0;
    if (hold > creditNow + 0.004) {
      hold = creditNow;
      await client.query(`UPDATE customer_credit_holds SET amount=$4 WHERE company_id=$1 AND customer_id=$2 AND currency_code=$3`, [companyId, p.partyId, p.currency, hold]);
    }
    const advTarget = net < 0 ? Math.max(0, round2(-net - hold)) : 0;
    const delta = round2(advTarget - adv);   // موجب = نقل إضافي إلى الدفعات المقدّمة
    if (Math.abs(delta) < 0.005) continue;
    const desc = delta > 0 ? 'ترصيد الدفعات المقدّمة من العميل (رصيد دائن)' : 'تسوية الدفعات المقدّمة مقابل ذمة العميل';
    const amt = Math.abs(delta);
    await insertBalancedJournal(client, {
      companyId, entryDate: opts.entryDate ?? todayYmd(), description: desc, sourceType: 'CUSTOMER_ADVANCE_RECLASS', sourceId: randomUUID(), userId: opts.userId ?? null,
      skipAdvanceSync: true,
      lines: delta > 0
        ? [
            { glAccountId: arId, debit: amt, credit: 0, currencyCode: p.currency, description: desc, partyType: 'CUSTOMER', partyId: p.partyId },
            { glAccountId: advId, debit: 0, credit: amt, currencyCode: p.currency, description: desc, partyType: 'CUSTOMER', partyId: p.partyId },
          ]
        : [
            { glAccountId: advId, debit: amt, credit: 0, currencyCode: p.currency, description: desc, partyType: 'CUSTOMER', partyId: p.partyId },
            { glAccountId: arId, debit: 0, credit: amt, currencyCode: p.currency, description: desc, partyType: 'CUSTOMER', partyId: p.partyId },
          ],
    });
    posted++;
  }
  return posted;
}

export async function reverseVoucherGl(
  client: PoolClient,
  input: {
    companyId: string;
    voucherId: string;
    voucherNo: string;
    userId: string | null;
  },
): Promise<void> {
  await reverseJournalBySource(client, {
    companyId: input.companyId,
    originalSourceType: 'VOUCHER',
    originalSourceId: input.voucherId,
    reversalSourceType: 'VOUCHER_REVERSAL',
    reversalSourceId: input.voucherId,
    description: `عكس قيد سند ${input.voucherNo}`,
    userId: input.userId,
  });
}

export async function postReturnInvoiceToGl(
  client: PoolClient,
  input: {
    companyId: string;
    returnInvoiceId: string;
    returnNo: string;
    returnDate: string;
    returnType: 'SALES_RETURN' | 'PURCHASE_RETURN';
    totalAmountUsd: number;
    currencyCode: string;
    /** مرتجع بلا سعر صرف: totalAmountUsd يحمل الإجمالي بعملة المرتجع ويُرحَّل بها (التكلفة تبقى USD). */
    ledgerCurrency?: string;
    customerId: string | null;
    supplierId: string | null;
    userId: string | null;
    /** When set, skip all GL lines (including COGS) — physical stock may still move elsewhere. */
    settlementType?: string | null;
    cashboxId?: string | null;
    /** Per returned roll — restores inventory and reverses COGS (sales returns only). */
    linesForCogs?: SalesInvoiceLineCogsInput[];
  },
): Promise<void> {
  await ensureCompanyGlCoa(client, input.companyId);
  if (input.settlementType === 'NO_FINANCIAL_EFFECT') return;

  const dup = await client.query(
    `SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='RETURN_INVOICE' AND source_id=$2`,
    [input.companyId, input.returnInvoiceId],
  );
  if (dup.rows.length) return;

  const amt = round2(input.totalAmountUsd);
  if (amt <= 0) return;

  const cogsLines =
    input.returnType === 'SALES_RETURN' && input.linesForCogs?.length
      ? input.linesForCogs
      : [];
  const cogsTotal = round2(
    cogsLines.reduce((sum, ln) => {
      const { qty, uc } = cogsLineQtyAndUnitCost(ln);
      if (uc == null || uc <= 0) return sum;
      const cost = round2(qty * uc);
      return sum + (cost > 0 ? cost : 0);
    }, 0),
  );
  if (cogsTotal > 0) {
    await ensureCompanyInvoiceGlAccounts(client, input.companyId);
  }

  const arId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.AR);
  const apId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.AP);
  const cashId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.CASH);
  const salesRet = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.SALES_RETURNS);
  const purchRet = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.PURCHASE_RETURNS);
  const ccy = input.ledgerCurrency || 'USD';
  const entryDate = input.returnDate.slice(0, 10);
  const isCashRefund = input.settlementType === 'CASH_REFUND';

  const lines: {
    glAccountId: string;
    debit: number;
    credit: number;
    currencyCode: string;
    description: string;
    cashboxId?: string | null;
    partyType?: string | null;
    partyId?: string | null;
  }[] = [];

  if (input.returnType === 'SALES_RETURN') {
    lines.push({
      glAccountId: salesRet,
      debit: amt,
      credit: 0,
      currencyCode: ccy,
      description: `مرتجع مبيعات ${input.returnNo}`,
    });
    if (isCashRefund) {
      lines.push({
        glAccountId: cashId,
        debit: 0,
        credit: amt,
        currencyCode: ccy,
        description: `رد نقدي — مرتجع ${input.returnNo}`,
        cashboxId: input.cashboxId ?? null,
      });
    } else {
      lines.push({
        glAccountId: arId,
        debit: 0,
        credit: amt,
        currencyCode: ccy,
        description: `تخفيض ذمة عميل — ${input.returnNo}`,
        partyType: 'CUSTOMER',
        partyId: input.customerId,
      });
    }
    const invId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.INVENTORY);
    const cogsId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.COGS);
    for (const ln of cogsLines) {
      const { qty, uc } = cogsLineQtyAndUnitCost(ln);
      if (uc == null || uc <= 0) continue;
      const cost = round2(qty * uc);
      if (cost <= 0) continue;
      lines.push({
        glAccountId: invId,
        debit: cost,
        credit: 0,
        currencyCode: 'USD',
        description: `إعادة مخزون — ${input.returnNo}`,
      });
      lines.push({
        glAccountId: cogsId,
        debit: 0,
        credit: cost,
        currencyCode: 'USD',
        description: `عكس تكلفة — ${input.returnNo}`,
      });
    }
  } else {
    if (isCashRefund) {
      lines.push({
        glAccountId: cashId,
        debit: amt,
        credit: 0,
        currencyCode: ccy,
        description: `استرداد نقدي — مرتجع ${input.returnNo}`,
        cashboxId: input.cashboxId ?? null,
      });
    } else {
      lines.push({
        glAccountId: apId,
        debit: amt,
        credit: 0,
        currencyCode: ccy,
        description: `تخفيض ذمة مورد — ${input.returnNo}`,
        partyType: 'SUPPLIER',
        partyId: input.supplierId,
      });
    }
    lines.push({
      glAccountId: purchRet,
      debit: 0,
      credit: amt,
      currencyCode: ccy,
      description: `مرتجع مشتريات ${input.returnNo}`,
    });
  }

  await insertBalancedJournal(client, {
    companyId: input.companyId,
    entryDate,
    description: `مرتجع ${input.returnNo}`,
    sourceType: 'RETURN_INVOICE',
    sourceId: input.returnInvoiceId,
    userId: input.userId,
    lines,
  });
}

export async function reverseReturnInvoiceGl(
  client: PoolClient,
  input: {
    companyId: string;
    returnInvoiceId: string;
    returnNo: string;
    userId: string | null;
  },
): Promise<void> {
  await reverseJournalBySource(client, {
    companyId: input.companyId,
    originalSourceType: 'RETURN_INVOICE',
    originalSourceId: input.returnInvoiceId,
    reversalSourceType: 'RETURN_INVOICE_REVERSAL',
    reversalSourceId: input.returnInvoiceId,
    description: `عكس قيد مرتجع ${input.returnNo}`,
    userId: input.userId,
  });
  await reverseLateCogs(client, { companyId: input.companyId, documentNo: input.returnNo, userId: input.userId,
    sourceSql: "SELECT id FROM inventory_movements WHERE company_id=$1 AND reference_type='RETURN_INVOICE' AND reference_id=$2", documentId: input.returnInvoiceId });
}

export async function postPayrollAccrualToGl(
  client: PoolClient,
  input: {
    companyId: string;
    payrollRunId: string;
    payrollNo: string;
    periodDate: string;
    totalNet: number;
    currencyCode: string;
    /** سعر الصرف مقابل الدولار — افتراضياً 1 (دون تحويل، توافق خلفي كامل). كان
     * هذا مفقوداً سابقاً فيُرحَّل مبلغ العملة الأصلية كما هو للـGL (المُقوَّم
     * بالدولار) — نفس خطأ القيد الافتتاحي الذي صُحِّح لبركات. */
    exchangeRateToUsd?: number;
    userId: string | null;
  },
): Promise<void> {
  await ensureCompanyGlCoa(client, input.companyId);
  const dup = await client.query(
    `SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='PAYROLL_ACCRUAL' AND source_id=$2`,
    [input.companyId, input.payrollRunId],
  );
  if (dup.rows.length) return;

  const ccyIn = String(input.currencyCode || 'USD').trim().toUpperCase();
  const nativeUnconverted =
    ccyIn !== 'USD' && (await effectiveConvertToUsd(client, input.companyId, ccyIn, undefined)) === false;
  const rate = nativeUnconverted
    ? 1
    : (input.exchangeRateToUsd && input.exchangeRateToUsd > 0 ? input.exchangeRateToUsd : 1);
  const amt = nativeUnconverted ? round2(input.totalNet) : round2(input.totalNet / rate);
  if (amt <= 0) return;

  const expId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.PAYROLL_EXPENSE);
  const payId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.PAYROLL_PAYABLE);
  const ledgerCcy = nativeUnconverted ? ccyIn : 'USD';
  const originalNote = !nativeUnconverted && input.currencyCode && ccyIn !== 'USD'
    ? ` (الأصل: ${round2(input.totalNet)} ${input.currencyCode} @ سعر الصرف ${rate})`
    : '';

  await insertBalancedJournal(client, {
    companyId: input.companyId,
    entryDate: input.periodDate.slice(0, 10),
    description: `استحقاق رواتب ${input.payrollNo}`,
    sourceType: 'PAYROLL_ACCRUAL',
    sourceId: input.payrollRunId,
    userId: input.userId,
    lines: [
      {
        glAccountId: expId,
        debit: amt,
        credit: 0,
        currencyCode: ledgerCcy,
        description: `مصروف رواتب ${input.payrollNo}${originalNote}`,
      },
      {
        glAccountId: payId,
        debit: 0,
        credit: amt,
        currencyCode: ledgerCcy,
        description: `رواتب مستحقة ${input.payrollNo}${originalNote}`,
      },
    ],
  });
}

export async function postPayrollPaymentToGl(
  client: PoolClient,
  input: {
    companyId: string;
    payrollRunId: string;
    payrollNo: string;
    paymentDate: string;
    totalNet: number;
    currencyCode: string;
    cashboxId: string;
    userId: string | null;
    exchangeRateToUsd?: number;
    /** صرف مقسَّم: جزء التحويل البنكي يُرحَّل على حساب البنك المختار والباقي على الصندوق النقدي. */
    bank?: { amount: number; cashboxId: string } | null;
    /** تسوية السلف/الأقساط المخصومة من راتب الفترة: تُقيَّد دائناً على نفس حساب السلف (2990). */
    advanceSettlementAmount?: number;
    advanceSettlementNote?: string;
  },
): Promise<void> {
  await ensureCompanyGlCoa(client, input.companyId);
  const dup = await client.query(
    `SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='PAYROLL_PAYMENT' AND source_id=$2`,
    [input.companyId, input.payrollRunId],
  );
  if (dup.rows.length) return;

  const ccyIn = String(input.currencyCode || 'USD').trim().toUpperCase();
  let accrualCurrency: string | null = null;
  let nativeUnconverted = false;
  if (await nativeLedgerCurrency(client, input.companyId)) {
    const accrualCurRow = await client.query<{ currency_code: string }>(
      `SELECT COALESCE(NULLIF(trim(jl.currency_code), ''), 'USD') AS currency_code
         FROM journal_entries je
         JOIN journal_lines jl ON jl.entry_id = je.id AND jl.company_id = je.company_id
        WHERE je.company_id=$1 AND je.source_type='PAYROLL_ACCRUAL' AND je.source_id=$2
        ORDER BY jl.line_no ASC
        LIMIT 1`,
      [input.companyId, input.payrollRunId],
    );
    accrualCurrency = accrualCurRow.rows[0]?.currency_code?.toUpperCase() ?? null;
    nativeUnconverted = accrualCurrency
      ? accrualCurrency !== 'USD'
      : (ccyIn !== 'USD' && (await effectiveConvertToUsd(client, input.companyId, ccyIn, undefined)) === false);
  }

  const rate = nativeUnconverted
    ? 1
    : (input.exchangeRateToUsd && input.exchangeRateToUsd > 0 ? input.exchangeRateToUsd : 1);
  const cashTotalAmt = nativeUnconverted ? round2(input.totalNet) : round2(input.totalNet / rate);
  const bankAmt = input.bank && round2(input.bank.amount) > 0
    ? (nativeUnconverted ? round2(input.bank.amount) : round2(input.bank.amount / rate))
    : 0;
  const advAmt = input.advanceSettlementAmount && round2(input.advanceSettlementAmount) > 0
    ? (nativeUnconverted ? round2(input.advanceSettlementAmount) : round2(input.advanceSettlementAmount / rate))
    : 0;
  const totalPayableClear = round2(cashTotalAmt + advAmt);
  if (totalPayableClear <= 0) return;

  const payId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.PAYROLL_PAYABLE);
  const cbKinds = await client.query<{ id: string; account_kind: string }>(
    `SELECT id, account_kind FROM cashboxes WHERE company_id=$1 AND id = ANY($2::uuid[])`,
    [input.companyId, [input.cashboxId, ...(input.bank?.cashboxId ? [input.bank.cashboxId] : [])]],
  );
  const kindById = new Map(cbKinds.rows.map((r) => [r.id, r.account_kind]));
  const cashGlId = await resolveCashboxGlAccountId(client, input.companyId, kindById.get(input.cashboxId) ?? 'CASH');
  const bankGlId = input.bank && bankAmt > 0
    ? await resolveCashboxGlAccountId(client, input.companyId, kindById.get(input.bank.cashboxId) ?? 'BANK')
    : cashGlId;
  const advGlId = advAmt > 0
    ? await getGlAccountIdByKey(client, input.companyId, GL_KEYS.SUSPENSE_PAYMENT)
    : null;
  const ccy = nativeUnconverted
    ? (accrualCurrency || ccyIn)
    : (input.exchangeRateToUsd && input.exchangeRateToUsd > 0 ? 'USD' : (input.currencyCode || 'USD'));

  const lines: Array<{
    glAccountId: string;
    debit: number;
    credit: number;
    currencyCode: string;
    description: string;
    cashboxId?: string;
  }> = [
    {
      glAccountId: payId,
      debit: totalPayableClear,
      credit: 0,
      currencyCode: ccy,
      description: `شطب ذمة رواتب ${input.payrollNo}`,
    },
  ];

  const cashOnlyAmt = round2(cashTotalAmt - bankAmt);
  if (cashOnlyAmt > 0.004) {
    lines.push({
      glAccountId: cashGlId,
      debit: 0,
      credit: cashOnlyAmt,
      currencyCode: ccy,
      description: `صرف نقدي من صافي رواتب ${input.payrollNo}`,
      cashboxId: input.cashboxId,
    });
  }
  if (input.bank && bankAmt > 0) {
    lines.push({
      glAccountId: bankGlId,
      debit: 0,
      credit: bankAmt,
      currencyCode: ccy,
      description: `تحويل بنكي من صافي رواتب ${input.payrollNo}`,
      cashboxId: input.bank.cashboxId,
    });
  }
  if (advGlId && advAmt > 0) {
    lines.push({
      glAccountId: advGlId,
      debit: 0,
      credit: advAmt,
      currencyCode: ccy,
      description: input.advanceSettlementNote || `تسوية سلف وأقساط رواتب ${input.payrollNo}`,
    });
  }

  await insertBalancedJournal(client, {
    companyId: input.companyId,
    entryDate: input.paymentDate.slice(0, 10),
    description: `دفع رواتب ${input.payrollNo} — من الخزينة${advAmt > 0 ? ' وتسوية سلف' : ''}`,
    sourceType: 'PAYROLL_PAYMENT',
    sourceId: input.payrollRunId,
    userId: input.userId,
    lines,
  });
}

export async function reversePayrollPaymentGl(
  client: PoolClient,
  input: { companyId: string; payrollRunId: string; payrollNo: string; userId: string | null },
): Promise<void> {
  await reverseJournalBySource(client, {
    companyId: input.companyId,
    originalSourceType: 'PAYROLL_PAYMENT',
    originalSourceId: input.payrollRunId,
    reversalSourceType: 'PAYROLL_PAYMENT_REVERSAL',
    reversalSourceId: input.payrollRunId,
    description: `عكس صرف رواتب ${input.payrollNo}`,
    userId: input.userId,
  });
}

export async function reversePayrollAccrualGl(
  client: PoolClient,
  input: { companyId: string; payrollRunId: string; payrollNo: string; userId: string | null },
): Promise<void> {
  await reverseJournalBySource(client, {
    companyId: input.companyId,
    originalSourceType: 'PAYROLL_ACCRUAL',
    originalSourceId: input.payrollRunId,
    reversalSourceType: 'PAYROLL_REVERSAL',
    reversalSourceId: input.payrollRunId,
    description: `عكس استحقاق رواتب ${input.payrollNo}`,
    userId: input.userId,
  });
}

export type SalesInvoiceLineCogsInput =
  | { quantityMeters: number; unitCostPerMeter: number | null }
  | { quantityKg: number; unitCostPerKg: number | null };

/** يستخرج (الكمية، التكلفة/وحدة) من أي من الشكلين — بالمتر أو بالكيلوغرام. */
function cogsLineQtyAndUnitCost(ln: SalesInvoiceLineCogsInput): { qty: number; uc: number | null } {
  if ('quantityKg' in ln) return { qty: ln.quantityKg, uc: ln.unitCostPerKg };
  return { qty: ln.quantityMeters, uc: ln.unitCostPerMeter };
}

/** Revenue + AR (+ optional COGS / inventory from roll unit costs). Idempotent per invoice id. */
export async function postSalesInvoiceToGl(
  client: PoolClient,
  input: {
    companyId: string;
    salesInvoiceId: string;
    invoiceNo: string;
    invoiceDate: string;
    customerId: string;
    totalAmountUsd: number;
    currencyCode: string;
    /** فاتورة بلا سعر صرف: totalAmountUsd يحمل الإجمالي بعملة الفاتورة ويُرحَّل الإيراد والذمم بها.
     * قيد التكلفة/المخزون يبقى بعملة تقييم المخزون (USD) لأن المخزون مقيَّم بها. */
    ledgerCurrency?: string;
    userId: string | null;
    linesForCogs: SalesInvoiceLineCogsInput[];
  },
): Promise<void> {
  await ensureCompanyInvoiceGlAccounts(client, input.companyId);
  const dup = await client.query(
    `SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='SALES_INVOICE' AND source_id=$2`,
    [input.companyId, input.salesInvoiceId],
  );
  if (dup.rows.length) return;

  const total = round2(input.totalAmountUsd);
  if (total <= 0) return;

  const arId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.AR);
  const revId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.SALES_REVENUE);
  const cogsId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.COGS);
  const invId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.INVENTORY);

  const ccy = input.ledgerCurrency || 'USD';
  const entryDate = input.invoiceDate.slice(0, 10);

  const lines: Array<{
    glAccountId: string;
    debit: number;
    credit: number;
    currencyCode: string;
    description: string;
    cashboxId?: string | null;
    partyType?: string | null;
    partyId?: string | null;
  }> = [
    {
      glAccountId: arId,
      debit: total,
      credit: 0,
      currencyCode: ccy,
      description: `فاتورة مبيعات ${input.invoiceNo}`,
      partyType: 'CUSTOMER',
      partyId: input.customerId,
    },
    {
      glAccountId: revId,
      debit: 0,
      credit: total,
      currencyCode: ccy,
      description: `إيراد — ${input.invoiceNo}`,
    },
  ];

  for (const ln of input.linesForCogs) {
    const { qty: rawQty, uc } = cogsLineQtyAndUnitCost(ln);
    if (uc == null || uc <= 0) continue;
    const qty = round2(rawQty);
    const cost = round2(qty * uc);
    if (cost <= 0) continue;
    lines.push({
      glAccountId: cogsId,
      debit: cost,
      credit: 0,
      currencyCode: 'USD',
      description: `تكلفة — ${input.invoiceNo}`,
    });
    lines.push({
      glAccountId: invId,
      debit: 0,
      credit: cost,
      currencyCode: 'USD',
      description: `شطب مخزون — ${input.invoiceNo}`,
    });
  }

  await insertBalancedJournal(client, {
    companyId: input.companyId,
    entryDate,
    description: `فاتورة مبيعات ${input.invoiceNo}`,
    sourceType: 'SALES_INVOICE',
    sourceId: input.salesInvoiceId,
    userId: input.userId,
    lines,
  });
}

export async function reverseSalesInvoiceGl(
  client: PoolClient,
  input: { companyId: string; salesInvoiceId: string; invoiceNo: string; userId: string | null },
): Promise<void> {
  await reverseJournalBySource(client, {
    companyId: input.companyId,
    originalSourceType: 'SALES_INVOICE',
    originalSourceId: input.salesInvoiceId,
    reversalSourceType: 'SALES_INVOICE_REVERSAL',
    reversalSourceId: input.salesInvoiceId,
    description: `عكس قيد فاتورة مبيعات ${input.invoiceNo}`,
    userId: input.userId,
  });
  await reverseLateCogs(client, { companyId: input.companyId, documentNo: input.invoiceNo, userId: input.userId,
    sourceSql: 'SELECT id FROM sales_invoice_lines WHERE company_id=$1 AND invoice_id=$2', documentId: input.salesInvoiceId });
}

/**
 * قيد التكلفة المتأخرة (C-045): بضاعة بيعت أو أُرجعت قبل اعتماد تكلفة إنتاجها. قيد واحد لكل سطر بيع/حركة مرتجع،
 * وبنفس تقريب سطر التكلفة في قيد الفاتورة.
 */
export async function postLateCogsToGl(
  client: PoolClient,
  input: { companyId: string; userId: string | null; sourceId: string; documentNo: string; entryDate: string; quantity: number; unitCostUsd: number; direction: 'SALE' | 'RETURN' },
): Promise<void> {
  const cost = round2(round2(input.quantity) * input.unitCostUsd);
  if (!(cost > 0)) return;
  const dup = await client.query(
    `SELECT 1 FROM journal_entries WHERE company_id=$1 AND source_type='LATE_COGS' AND source_id=$2`, [input.companyId, input.sourceId]);
  if (dup.rows.length) return;
  await ensureCompanyInvoiceGlAccounts(client, input.companyId);
  const cogsId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.COGS);
  const invId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.INVENTORY);
  const sale = input.direction === 'SALE';
  const description = sale ? `تكلفة متأخرة — فاتورة مبيعات ${input.documentNo}` : `عكس تكلفة متأخرة — مرتجع ${input.documentNo}`;
  await insertBalancedJournal(client, {
    companyId: input.companyId, entryDate: input.entryDate, description, sourceType: 'LATE_COGS', sourceId: input.sourceId, userId: input.userId,
    lines: [
      { glAccountId: sale ? cogsId : invId, debit: cost, credit: 0, currencyCode: 'USD', description },
      { glAccountId: sale ? invId : cogsId, debit: 0, credit: cost, currencyCode: 'USD', description },
    ],
  });
}

/** قيد فرق التكلفة (C-046): تعديل السعر بعد البيع أو المرتجع. موجب = زيادة تكلفة المبيعات، وسالب = نقصها. */
export async function postCostAdjustmentToGl(
  client: PoolClient,
  input: { companyId: string; userId: string | null; adjustmentId: string; documentNo: string; isReturn: boolean; entryDate: string; amountUsd: number },
): Promise<void> {
  const amount = round2(Math.abs(input.amountUsd));
  if (!(amount > 0)) return;
  await ensureCompanyInvoiceGlAccounts(client, input.companyId);
  const cogsId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.COGS);
  const invId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.INVENTORY);
  const up = input.amountUsd > 0;
  const description = `فرق تكلفة — ${input.isReturn ? 'مرتجع' : 'فاتورة مبيعات'} ${input.documentNo}`;
  await insertBalancedJournal(client, {
    companyId: input.companyId, entryDate: input.entryDate, description, sourceType: 'COST_ADJUSTMENT', sourceId: input.adjustmentId, userId: input.userId,
    lines: [
      { glAccountId: up ? cogsId : invId, debit: amount, credit: 0, currencyCode: 'USD', description },
      { glAccountId: up ? invId : cogsId, debit: 0, credit: amount, currencyCode: 'USD', description },
    ],
  });
}

/** أجرة مصنعية نزلت مصروفاً لأن التوب كان بلا تكلفة: تُنقل إلى المخزون حين يوضع سعر خامته. مصدر القيد = سطر التحميل. */
export async function postReclassifiedJobFeeToGl(
  client: PoolClient,
  input: { companyId: string; userId: string | null; loadId: string; invoiceNo: string; entryDate: string; amount: number; currencyCode: string },
): Promise<void> {
  if (!(input.amount > 0)) return;
  await ensureCompanyInvoiceGlAccounts(client, input.companyId);
  const invId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.INVENTORY);
  const feeId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.EXTERNAL_JOB_FEE_EXPENSE);
  const description = `تحميل أجرة مصنعية على المخزون بعد تسعير الخامة — ${input.invoiceNo}`;
  await insertBalancedJournal(client, {
    companyId: input.companyId, entryDate: input.entryDate, description, sourceType: 'EXTERNAL_JOB_FEE_ADJUSTMENT', sourceId: input.loadId, userId: input.userId,
    lines: [
      { glAccountId: invId, debit: input.amount, credit: 0, currencyCode: input.currencyCode, description },
      { glAccountId: feeId, debit: 0, credit: input.amount, currencyCode: input.currencyCode, description },
    ],
  });
}

/** إلغاء فاتورة/مرتجع: تُعكس قيود تكلفتها المتأخرة معها (إن وُجدت). */
async function reverseLateCogs(
  client: PoolClient,
  input: { companyId: string; userId: string | null; documentNo: string; documentId: string; sourceSql: string },
): Promise<void> {
  const rows = (await client.query<{ source_id: string }>(
    `SELECT source_id FROM journal_entries WHERE company_id=$1 AND source_type='LATE_COGS' AND source_id IN (${input.sourceSql}) ORDER BY source_id`,
    [input.companyId, input.documentId])).rows;
  for (const r of rows) {
    await reverseJournalBySource(client, {
      companyId: input.companyId, originalSourceType: 'LATE_COGS', originalSourceId: r.source_id,
      reversalSourceType: 'LATE_COGS_REVERSAL', reversalSourceId: r.source_id,
      description: `عكس تكلفة متأخرة — ${input.documentNo}`, userId: input.userId,
    });
  }
  const adjustments = (await client.query<{ id: string }>(
    `SELECT id FROM sales_cost_adjustments WHERE company_id=$1 AND (sales_invoice_line_id IN (${input.sourceSql}) OR return_movement_id IN (${input.sourceSql})) ORDER BY id`,
    [input.companyId, input.documentId])).rows;
  for (const a of adjustments) {
    await reverseJournalBySource(client, {
      companyId: input.companyId, originalSourceType: 'COST_ADJUSTMENT', originalSourceId: a.id,
      reversalSourceType: 'COST_ADJUSTMENT_REVERSAL', reversalSourceId: a.id,
      description: `عكس فرق تكلفة — ${input.documentNo}`, userId: input.userId,
    });
  }
}

/** Dr Inventory / Cr AP. Idempotent per purchase invoice id. */
export async function postPurchaseInvoiceToGl(
  client: PoolClient,
  input: {
    companyId: string;
    purchaseInvoiceId: string;
    invoiceNo: string;
    invoiceDate: string;
    supplierId: string;
    totalAmountUsd: number;
    currencyCode: string;
    /** فاتورة بلا سعر صرف: totalAmountUsd يحمل الإجمالي بعملة الفاتورة ويُرحَّل بها. */
    ledgerCurrency?: string;
    userId: string | null;
  },
): Promise<void> {
  await ensureCompanyInvoiceGlAccounts(client, input.companyId);
  const dup = await client.query(
    `SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='PURCHASE_INVOICE' AND source_id=$2`,
    [input.companyId, input.purchaseInvoiceId],
  );
  if (dup.rows.length) return;

  const total = round2(input.totalAmountUsd);
  if (total <= 0) return;

  const invId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.INVENTORY);
  const apId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.AP);
  const ccy = input.ledgerCurrency || 'USD';
  const entryDate = input.invoiceDate.slice(0, 10);

  await insertBalancedJournal(client, {
    companyId: input.companyId,
    entryDate,
    description: `فاتورة مشتريات ${input.invoiceNo}`,
    sourceType: 'PURCHASE_INVOICE',
    sourceId: input.purchaseInvoiceId,
    userId: input.userId,
    lines: [
      {
        glAccountId: invId,
        debit: total,
        credit: 0,
        currencyCode: ccy,
        description: `زيادة مخزون — ${input.invoiceNo}`,
      },
      {
        glAccountId: apId,
        debit: 0,
        credit: total,
        currencyCode: ccy,
        description: `ذمة مورد — ${input.invoiceNo}`,
        partyType: 'SUPPLIER',
        partyId: input.supplierId,
      },
    ],
  });
}

export async function reversePurchaseInvoiceGl(
  client: PoolClient,
  input: { companyId: string; purchaseInvoiceId: string; invoiceNo: string; userId: string | null },
): Promise<void> {
  await reverseJournalBySource(client, {
    companyId: input.companyId,
    originalSourceType: 'PURCHASE_INVOICE',
    originalSourceId: input.purchaseInvoiceId,
    reversalSourceType: 'PURCHASE_INVOICE_REVERSAL',
    reversalSourceId: input.purchaseInvoiceId,
    description: `عكس قيد فاتورة مشتريات ${input.invoiceNo}`,
    userId: input.userId,
  });
}

/** رسالة واضحة قبل أن يرفض حارس القاعدة: الحساب التجميعي أو حساب فرع آخر. */
export async function assertPostableAccounts(client: PoolClient, companyId: string, accountIds: string[], opts: { requireActive?: boolean } = {}): Promise<void> {
  const ids = [...new Set(accountIds)];
  const r = await client.query<{ id: string; is_posting: boolean; company_id: string; name: string; is_active: boolean }>(
    `SELECT id, is_posting, company_id, name, is_active FROM gl_accounts WHERE id = ANY($1::uuid[])`, [ids]);
  const byId = new Map(r.rows.map((x) => [x.id, x]));
  for (const id of ids) {
    const a = byId.get(id);
    if (!a || a.company_id !== companyId) throw Object.assign(new Error('حساب غير موجود في هذا الفرع'), { code: 'VALIDATION' });
    if (!a.is_posting) throw Object.assign(new Error(`لا يجوز الترحيل مباشرة إلى حساب تجميعي: ${a.name}`), { code: 'VALIDATION' });
    if (opts.requireActive && !a.is_active) throw Object.assign(new Error(`الحساب موقوف: ${a.name}`), { code: 'VALIDATION' });
  }
}

export async function insertBalancedJournal(
  client: PoolClient,
  params: {
    companyId: string;
    entryDate: string;
    description: string;
    sourceType: string;
    sourceId: string;
    userId: string | null;
    /** true = لا مزامنة تلقائية للدفعات المقدّمة بعد هذا القيد (قيد التسوية نفسه، أو ترحيل يجري مزامنته دفعة واحدة). */
    skipAdvanceSync?: boolean;
    lines: Array<{
      glAccountId: string;
      debit: number;
      credit: number;
      currencyCode: string;
      description: string;
      cashboxId?: string | null;
      partyType?: string | null;
      partyId?: string | null;
    }>;
  },
): Promise<string> {
  // فرض قفل الفترة المحاسبية مركزياً لكل القيود (يدوي، فواتير، سندات، مرتجعات، إهلاك، رواتب).
  await assertPeriodOpen(client, params.companyId, params.entryDate);
  // التوازن لكل عملة على حدة (قيد بعملة المستند لا يُجمع مع عملة أخرى).
  const perCcy = new Map<string, { d: number; c: number }>();
  for (const l of params.lines) {
    const k = l.currencyCode || 'USD';
    const cur = perCcy.get(k) ?? { d: 0, c: 0 };
    cur.d += l.debit; cur.c += l.credit;
    perCcy.set(k, cur);
  }
  for (const [k, v] of perCcy) {
    const sumD = round2(v.d), sumC = round2(v.c);
    if (sumD !== sumC) {
      throw Object.assign(new Error(`قيد GL غير متوازن (${k}): مدين ${sumD} دائن ${sumC}`), { code: 'GL_UNBALANCED' });
    }
  }

  await assertPostableAccounts(client, params.companyId, params.lines.map((l) => l.glAccountId));
  const entryNo = generateDocumentNo('JE');
  const ins = await client.query<{ id: string }>(
    `INSERT INTO journal_entries (company_id, entry_no, entry_date, description, source_type, source_id, status, created_by_user_id)
     VALUES ($1,$2,$3::date,$4,$5,$6,'POSTED',$7) RETURNING id`,
    [params.companyId, entryNo, params.entryDate, params.description, params.sourceType, params.sourceId, params.userId],
  );
  const entryId = ins.rows[0].id;
  let i = 0;
  for (const ln of params.lines) {
    i++;
    await client.query(
      `INSERT INTO journal_lines (
         company_id, entry_id, line_no, gl_account_id, cashbox_id, party_type, party_id, description, debit, credit, currency_code
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        params.companyId,
        entryId,
        i,
        ln.glAccountId,
        ln.cashboxId ?? null,
        ln.partyType ?? null,
        ln.partyId ?? null,
        ln.description,
        ln.debit,
        ln.credit,
        ln.currencyCode,
      ],
    );
  }
  if (!params.skipAdvanceSync && params.sourceType !== 'CUSTOMER_ADVANCE_RECLASS') {
    const arRow = await client.query<{ id: string }>(`SELECT id FROM gl_accounts WHERE company_id=$1 AND system_key=$2`, [params.companyId, GL_KEYS.AR]);
    const arId = arRow.rows[0]?.id;
    const pairs = params.lines
      .filter((l) => l.partyType === 'CUSTOMER' && l.partyId && l.glAccountId === arId)
      .map((l) => ({ partyId: l.partyId as string, currency: String(l.currencyCode || 'USD').trim().toUpperCase() || 'USD' }));
    if (pairs.length) await syncCustomerAdvances(client, params.companyId, pairs, { entryDate: params.entryDate, userId: params.userId });
  }
  return entryId;
}

export async function reverseJournalBySource(
  client: PoolClient,
  input: {
    companyId: string;
    originalSourceType: string;
    originalSourceId: string;
    reversalSourceType: string;
    reversalSourceId: string;
    description: string;
    userId: string | null;
  },
): Promise<void> {
  const exist = await client.query<{ id: string }>(
    `SELECT id FROM journal_entries WHERE company_id=$1 AND source_type=$2 AND source_id=$3`,
    [input.companyId, input.originalSourceType, input.originalSourceId],
  );
  if (!exist.rows.length) return;

  const revDup = await client.query(
    `SELECT id FROM journal_entries WHERE company_id=$1 AND source_type=$2 AND source_id=$3`,
    [input.companyId, input.reversalSourceType, input.reversalSourceId],
  );
  if (revDup.rows.length) return;

  const origEntryId = exist.rows[0].id;
  const lines = await client.query(
    `SELECT gl_account_id, cashbox_id, party_type, party_id, description, debit, credit, currency_code
     FROM journal_lines WHERE entry_id=$1 ORDER BY line_no`,
    [origEntryId],
  );

  const entryNo = generateDocumentNo('JE');
  const entryDate = todayYmd();
  const insE = await client.query<{ id: string }>(
    `INSERT INTO journal_entries (
       company_id, entry_no, entry_date, description, source_type, source_id, status, reversed_entry_id, created_by_user_id
     ) VALUES ($1,$2,$3::date,$4,$5,$6,'POSTED',$7,$8) RETURNING id`,
    [
      input.companyId,
      entryNo,
      entryDate,
      input.description,
      input.reversalSourceType,
      input.reversalSourceId,
      origEntryId,
      input.userId,
    ],
  );
  const newEntryId = insE.rows[0].id;
  let lineNo = 0;
  for (const ln of lines.rows) {
    lineNo++;
    await client.query(
      `INSERT INTO journal_lines (
         company_id, entry_id, line_no, gl_account_id, cashbox_id, party_type, party_id, description, debit, credit, currency_code
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [
        input.companyId,
        newEntryId,
        lineNo,
        ln.gl_account_id,
        ln.cashbox_id,
        ln.party_type,
        ln.party_id,
        `عكس: ${ln.description ?? ''}`.trim(),
        Number(ln.credit),
        Number(ln.debit),
        ln.currency_code,
      ],
    );
  }
  const arRev = await client.query<{ id: string }>(`SELECT id FROM gl_accounts WHERE company_id=$1 AND system_key=$2`, [input.companyId, GL_KEYS.AR]);
  const arRevId = arRev.rows[0]?.id;
  const revPairs = lines.rows
    .filter((l) => l.party_type === 'CUSTOMER' && l.party_id && l.gl_account_id === arRevId)
    .map((l) => ({ partyId: l.party_id as string, currency: String(l.currency_code || 'USD').trim().toUpperCase() || 'USD' }));
  if (revPairs.length) await syncCustomerAdvances(client, input.companyId, revPairs, { entryDate, userId: input.userId });
}

export type ManualJournalLineInput = {
  glAccountId: string;
  debit: number;
  credit: number;
  currencyCode?: string;
  description?: string | null;
  cashboxId?: string | null;
  partyType?: string | null;
  partyId?: string | null;
};

export async function postManualJournal(
  client: PoolClient,
  input: {
    companyId: string;
    entryDate: string;
    description: string;
    userId: string | null;
    lines: ManualJournalLineInput[];
  },
): Promise<string> {
  await ensureCompanyGlCoa(client, input.companyId);
  const ccyDefault = 'USD';
  const lines = input.lines.map((l) => ({
    glAccountId: l.glAccountId,
    debit: round2(l.debit),
    credit: round2(l.credit),
    currencyCode: l.currencyCode || ccyDefault,
    description: (l.description?.trim() || input.description) as string,
    cashboxId: l.cashboxId ?? null,
    partyType: l.partyType ?? null,
    partyId: l.partyId ?? null,
  }));

  for (const l of lines) {
    if (l.debit < 0 || l.credit < 0) {
      throw Object.assign(new Error('مبالغ سالبة غير مسموحة'), { code: 'VALIDATION' });
    }
    if (l.debit > 0 && l.credit > 0) {
      throw Object.assign(new Error('السطر لا يجمع مدين ودائناً معاً'), { code: 'VALIDATION' });
    }
    if (l.debit === 0 && l.credit === 0) {
      throw Object.assign(new Error('سطر فارغ'), { code: 'VALIDATION' });
    }
  }

  await assertPostableAccounts(client, input.companyId, lines.map((l) => l.glAccountId), { requireActive: true });
  return insertBalancedJournal(client, {
    companyId: input.companyId,
    entryDate: input.entryDate.slice(0, 10),
    description: input.description,
    sourceType: 'MANUAL',
    sourceId: randomUUID(),
    userId: input.userId,
    lines,
  });
}

/** Customer allowance discount: Dr discount expense, Cr AR (party). */
export async function postCustomerDiscountToGl(
  client: PoolClient,
  input: {
    companyId: string;
    discountId: string;
    discountNo: string;
    discountDate: string;
    customerId: string;
    customerName: string;
    amountUsd: number;
    /** حسم بلا سعر صرف: amountUsd يحمل المبلغ بعملته ويُرحَّل بها. */
    ledgerCurrency?: string;
    currencyCode: string;
    description: string;
    userId: string | null;
  },
): Promise<string> {
  await ensureCompanyInvoiceGlAccounts(client, input.companyId);
  const exist = await client.query(
    `SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='CUSTOMER_DISCOUNT' AND source_id=$2`,
    [input.companyId, input.discountId],
  );
  if (exist.rows.length) return exist.rows[0].id as string;

  const discountAcct = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.SALES_DISCOUNT_ALLOWANCE);
  const arId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.AR);
  const amount = round2(input.amountUsd);
  const desc = input.description.trim() || `حسم عميل ${input.discountNo}`;

  return insertBalancedJournal(client, {
    companyId: input.companyId,
    entryDate: input.discountDate.slice(0, 10),
    description: desc,
    sourceType: 'CUSTOMER_DISCOUNT',
    sourceId: input.discountId,
    userId: input.userId,
    lines: [
      {
        glAccountId: discountAcct,
        debit: amount,
        credit: 0,
        currencyCode: input.ledgerCurrency || 'USD',
        description: desc,
      },
      {
        glAccountId: arId,
        debit: 0,
        credit: amount,
        currencyCode: input.ledgerCurrency || 'USD',
        description: desc,
        partyType: 'CUSTOMER',
        partyId: input.customerId,
      },
    ],
  });
}

export async function reverseCustomerDiscountGl(
  client: PoolClient,
  input: {
    companyId: string;
    discountId: string;
    discountNo: string;
    userId: string | null;
  },
): Promise<void> {
  await reverseJournalBySource(client, {
    companyId: input.companyId,
    originalSourceType: 'CUSTOMER_DISCOUNT',
    originalSourceId: input.discountId,
    reversalSourceType: 'CUSTOMER_DISCOUNT_REVERSAL',
    reversalSourceId: input.discountId,
    description: `عكس حسم عميل ${input.discountNo}`,
    userId: input.userId,
  });
}

/** Operating expense: Dr expense (by category), Cr cashbox GL account (cash/bank/wallet). */
export async function postOperatingExpenseToGl(
  client: PoolClient,
  input: {
    companyId: string;
    expenseId: string;
    expenseNo: string;
    expenseDate: string;
    expenseGlAccountId: string;
    amountUsd: number;
    /** مصروف بلا سعر صرف: amountUsd يحمل المبلغ بعملته ويُرحَّل بها. */
    ledgerCurrency?: string;
    cashboxId: string;
    description: string;
    userId: string | null;
  },
): Promise<string> {
  await ensureCompanyOperatingExpenseCoa(client, input.companyId);
  const exist = await client.query(
    `SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='OPERATING_EXPENSE' AND source_id=$2`,
    [input.companyId, input.expenseId],
  );
  if (exist.rows.length) return exist.rows[0].id as string;

  const boxRow = await client.query<{ account_kind: string | null }>(
    `SELECT account_kind FROM cashboxes WHERE id=$1 AND company_id=$2`,
    [input.cashboxId, input.companyId],
  );
  const creditGlId = await resolveCashboxGlAccountId(
    client,
    input.companyId,
    boxRow.rows[0]?.account_kind ?? 'CASH',
  );
  const amount = round2(input.amountUsd);
  const desc = input.description.trim() || `مصروف تشغيلي ${input.expenseNo}`;

  return insertBalancedJournal(client, {
    companyId: input.companyId,
    entryDate: input.expenseDate.slice(0, 10),
    description: desc,
    sourceType: 'OPERATING_EXPENSE',
    sourceId: input.expenseId,
    userId: input.userId,
    lines: [
      {
        glAccountId: input.expenseGlAccountId,
        debit: amount,
        credit: 0,
        currencyCode: input.ledgerCurrency || 'USD',
        description: desc,
      },
      {
        glAccountId: creditGlId,
        debit: 0,
        credit: amount,
        currencyCode: input.ledgerCurrency || 'USD',
        description: desc,
        cashboxId: input.cashboxId,
      },
    ],
  });
}

export async function reverseOperatingExpenseGl(
  client: PoolClient,
  input: {
    companyId: string;
    expenseId: string;
    expenseNo: string;
    userId: string | null;
  },
): Promise<void> {
  await reverseJournalBySource(client, {
    companyId: input.companyId,
    originalSourceType: 'OPERATING_EXPENSE',
    originalSourceId: input.expenseId,
    reversalSourceType: 'OPERATING_EXPENSE_REVERSAL',
    reversalSourceId: input.expenseId,
    description: `عكس مصروف ${input.expenseNo}`,
    userId: input.userId,
  });
}

export async function postExternalJobFeeToGl(
  client: PoolClient,
  input: {
    companyId: string;
    jobId: string;
    jobNo: string;
    feeDate: string;
    supplierId: string;
    feeAmountUsd: number;
    /** أجرة بعملة غير الدولار: feeAmountUsd يحمل المبلغ بعملته ويُرحَّل بها. */
    ledgerCurrency?: string;
    /** N-0251: الجزء المرسمل على المخزون (1130) عند وجود أتواب ناتجة مستلمة؛ الباقي لمصروف الأجرة (6206). */
    inventoryAmount?: number;
    userId: string | null;
  },
): Promise<void> {
  await ensureCompanyExternalJobCoa(client, input.companyId);
  const dup = await client.query(
    `SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='EXTERNAL_JOB_FEE' AND source_id=$2`,
    [input.companyId, input.jobId],
  );
  if (dup.rows.length) return;

  const amount = round2(input.feeAmountUsd);
  if (amount <= 0) return;

  const inv = Math.min(amount, Math.max(0, round2(input.inventoryAmount ?? 0)));
  const exp = round2(amount - inv);
  const invId = inv > 0 ? await getGlAccountIdByKey(client, input.companyId, GL_KEYS.INVENTORY) : null;
  const feeExpenseId = exp > 0 ? await getGlAccountIdByKey(client, input.companyId, GL_KEYS.EXTERNAL_JOB_FEE_EXPENSE) : null;
  const apId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.AP);
  const ccy = input.ledgerCurrency || 'USD';

  await insertBalancedJournal(client, {
    companyId: input.companyId,
    entryDate: input.feeDate.slice(0, 10),
    description: `أجرة مهمة خارجية ${input.jobNo}`,
    sourceType: 'EXTERNAL_JOB_FEE',
    sourceId: input.jobId,
    userId: input.userId,
    lines: [
      ...(inv > 0
        ? [{
            glAccountId: invId!,
            debit: inv,
            credit: 0,
            currencyCode: ccy,
            description: `تكلفة أعمال خارجية مرسملة على مخزون — ${input.jobNo}`,
          }]
        : []),
      ...(exp > 0
        ? [{
            glAccountId: feeExpenseId!,
            debit: exp,
            credit: 0,
            currencyCode: ccy,
            description: `أجرة أعمال خارجية — ${input.jobNo}`,
          }]
        : []),
      {
        glAccountId: apId,
        debit: 0,
        credit: amount,
        currencyCode: ccy,
        description: `ذمة مورد — مهمة خارجية ${input.jobNo}`,
        partyType: 'SUPPLIER',
        partyId: input.supplierId,
      },
    ],
  });
}

/** فاتورة خدمات مصنعية للمورد (قد تجمع عدة دفعات استلام أو إرساليات): مصروف أجرة / ذمة المورد بعملة الفاتورة. idempotent بمعرّف الفاتورة. */
export async function postExternalServiceInvoiceToGl(
  client: PoolClient,
  input: { companyId: string; invoiceId: string; invoiceNo: string; supplierInvoiceNo: string; entryDate: string; supplierId: string; amount: number; currencyCode: string; userId: string | null; /** الجزء المحمَّل على مخزون أتواب موجودة (يُرحَّل لحساب المخزون)؛ الباقي لمصروف الأجرة أو تكلفة المبيعات. */ inventoryAmount?: number; /** حصة الجزء المباع عند اختيار سياسة COGS. */ cogsAmount?: number },
): Promise<void> {
  await ensureCompanyExternalJobCoa(client, input.companyId);
  const dup = await client.query(`SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='EXTERNAL_JOB_FEE' AND source_id=$2`, [input.companyId, input.invoiceId]);
  if (dup.rows.length) return;
  const amount = round2(input.amount);
  if (amount <= 0) throw Object.assign(new Error('مبلغ الفاتورة غير صالح'), { code: 'VALIDATION' });
  const feeExpenseId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.EXTERNAL_JOB_FEE_EXPENSE);
  const apId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.AP);
  const ccy = input.currencyCode;
  const inv = Math.min(amount, Math.max(0, round2(input.inventoryAmount ?? 0)));
  const cogs = Math.min(round2(amount - inv), Math.max(0, round2(input.cogsAmount ?? 0)));
  const exp = round2(amount - inv - cogs);
  if (cogs > 0) await ensureCompanyInvoiceGlAccounts(client, input.companyId);
  const invId = inv > 0 ? await getGlAccountIdByKey(client, input.companyId, GL_KEYS.INVENTORY) : null;
  const cogsId = cogs > 0 ? await getGlAccountIdByKey(client, input.companyId, GL_KEYS.COGS) : null;
  await insertBalancedJournal(client, {
    companyId: input.companyId,
    entryDate: input.entryDate.slice(0, 10),
    description: `فاتورة خدمات مصنعية ${input.invoiceNo} — فاتورة المورد ${input.supplierInvoiceNo}`,
    sourceType: 'EXTERNAL_JOB_FEE',
    sourceId: input.invoiceId,
    userId: input.userId,
    lines: [
      ...(inv > 0 ? [{ glAccountId: invId!, debit: inv, credit: 0, currencyCode: ccy, description: `تكلفة خدمات مصنعية محمّلة على مخزون — ${input.invoiceNo}` }] : []),
      ...(cogs > 0 ? [{ glAccountId: cogsId!, debit: cogs, credit: 0, currencyCode: ccy, description: `تكلفة مبيعات (حصة الجزء المباع من خدمات مصنعية) — ${input.invoiceNo}` }] : []),
      ...(exp > 0 ? [{ glAccountId: feeExpenseId, debit: exp, credit: 0, currencyCode: ccy, description: `أجرة خدمات مصنعية (غير محمّلة على مخزون) — ${input.invoiceNo}` }] : []),
      { glAccountId: apId, debit: 0, credit: amount, currencyCode: ccy, description: `ذمة مورد — فاتورة خدمات مصنعية ${input.invoiceNo}`, partyType: 'SUPPLIER', partyId: input.supplierId },
    ],
  });
}

export async function reverseExternalServiceInvoiceGl(
  client: PoolClient,
  input: { companyId: string; invoiceId: string; invoiceNo: string; userId: string | null },
): Promise<void> {
  await reverseJournalBySource(client, {
    companyId: input.companyId,
    originalSourceType: 'EXTERNAL_JOB_FEE',
    originalSourceId: input.invoiceId,
    reversalSourceType: 'EXTERNAL_JOB_FEE_REVERSAL',
    reversalSourceId: input.invoiceId,
    description: `عكس فاتورة خدمات مصنعية ${input.invoiceNo}`,
    userId: input.userId,
  });
}

export async function reverseExternalJobFeeGl(
  client: PoolClient,
  input: { companyId: string; jobId: string; jobNo: string; userId: string | null },
): Promise<void> {
  await reverseJournalBySource(client, {
    companyId: input.companyId,
    originalSourceType: 'EXTERNAL_JOB_FEE',
    originalSourceId: input.jobId,
    reversalSourceType: 'EXTERNAL_JOB_FEE_REVERSAL',
    reversalSourceId: input.jobId,
    description: `عكس أجرة مهمة خارجية ${input.jobNo}`,
    userId: input.userId,
  });
}

/** تعويض مصبغة عن تلف: مدين ذمة المورد (يُخصم من مستحقاته) / دائن حساب تعويضات المصانع. يُرحَّل فقط بعد اعتماد المحاسب/المدير. */
export async function postExternalCompensationToGl(
  client: PoolClient,
  input: { companyId: string; compensationId: string; compNo: string; entryDate: string; supplierId: string; amount: number; currencyCode: string; userId: string | null },
): Promise<void> {
  await ensureCompanyExternalJobCoa(client, input.companyId);
  const dup = await client.query(`SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='EXTERNAL_COMPENSATION' AND source_id=$2`, [input.companyId, input.compensationId]);
  if (dup.rows.length) return;
  const amount = round2(input.amount);
  if (amount <= 0) throw Object.assign(new Error('مبلغ التعويض غير صالح'), { code: 'VALIDATION' });
  const apId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.AP);
  const compId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.EXTERNAL_COMPENSATION);
  await insertBalancedJournal(client, {
    companyId: input.companyId,
    entryDate: input.entryDate.slice(0, 10),
    description: `تعويض مصبغة عن تلف ${input.compNo}`,
    sourceType: 'EXTERNAL_COMPENSATION',
    sourceId: input.compensationId,
    userId: input.userId,
    lines: [
      { glAccountId: apId, debit: amount, credit: 0, currencyCode: input.currencyCode, description: `خصم من ذمة المورد — تعويض ${input.compNo}`, partyType: 'SUPPLIER', partyId: input.supplierId },
      { glAccountId: compId, debit: 0, credit: amount, currencyCode: input.currencyCode, description: `تعويض مصنع تصنيع عن تلف — ${input.compNo}` },
    ],
  });
}

export async function reverseExternalCompensationGl(
  client: PoolClient,
  input: { companyId: string; compensationId: string; compNo: string; userId: string | null },
): Promise<void> {
  await reverseJournalBySource(client, {
    companyId: input.companyId,
    originalSourceType: 'EXTERNAL_COMPENSATION',
    originalSourceId: input.compensationId,
    reversalSourceType: 'EXTERNAL_COMPENSATION_REVERSAL',
    reversalSourceId: input.compensationId,
    description: `عكس تعويض مصبغة ${input.compNo}`,
    userId: input.userId,
  });
}


/** ترحيل حركة شريك بلا خزينة (قيد واحد متوازن لكل عملة) — يُستدعى عند اعتماد الحركة فقط. */
export async function postPartnerTxnToGl(
  client: PoolClient,
  input: { companyId: string; txnId: string; txnNo: string; entryDate: string; description: string; userId: string | null; lines: ManualJournalLineInput[] },
): Promise<string> {
  const exist = await client.query<{ id: string }>(
    `SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='PARTNER_TXN' AND source_id=$2`, [input.companyId, input.txnId]);
  if (exist.rows.length) return exist.rows[0].id;
  return insertBalancedJournal(client, {
    companyId: input.companyId,
    entryDate: input.entryDate.slice(0, 10),
    description: input.description,
    sourceType: 'PARTNER_TXN',
    sourceId: input.txnId,
    userId: input.userId,
    lines: input.lines.map((l) => ({
      glAccountId: l.glAccountId, debit: l.debit, credit: l.credit, currencyCode: l.currencyCode ?? 'USD',
      description: l.description ?? input.description, cashboxId: l.cashboxId ?? null, partyType: l.partyType ?? null, partyId: l.partyId ?? null,
    })),
  });
}

export async function reversePartnerTxnGl(
  client: PoolClient,
  input: { companyId: string; txnId: string; txnNo: string; userId: string | null },
): Promise<void> {
  await reverseJournalBySource(client, {
    companyId: input.companyId,
    originalSourceType: 'PARTNER_TXN',
    originalSourceId: input.txnId,
    reversalSourceType: 'PARTNER_TXN_REVERSAL',
    reversalSourceId: input.txnId,
    description: `عكس حركة شريك ${input.txnNo}`,
    userId: input.userId,
  });
}

/** N-0252 (QA17-04): ترحيل إهلاك المخزون (مدين مصروف التوالف 6208 / دائن المخزون 1130) لكل عملة تكلفة. */
export async function postInventoryWasteToGl(
  client: PoolClient,
  input: {
    companyId: string;
    wasteId: string;
    wasteNo: string;
    entryDate: string;
    amountsByCurrency: Array<{ currencyCode: string; amount: number }>;
    userId: string | null;
  },
): Promise<void> {
  await ensureCompanyInvoiceGlAccounts(client, input.companyId);
  await ensureCompanyInventoryWasteGlAccount(client, input.companyId);
  const dup = await client.query(
    `SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='INVENTORY_WASTE' AND source_id=$2`,
    [input.companyId, input.wasteId],
  );
  if (dup.rows.length) return;
  const invId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.INVENTORY);
  const expId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.INVENTORY_WASTE_EXPENSE);
  const lines = input.amountsByCurrency
    .map((x) => ({ currencyCode: x.currencyCode.toUpperCase(), amount: round2(x.amount) }))
    .filter((x) => x.amount > 0)
    .flatMap((x) => [
      { glAccountId: expId, debit: x.amount, credit: 0, currencyCode: x.currencyCode, description: `مصروف إهلاك/توالف مخزون — ${input.wasteNo}` },
      { glAccountId: invId, debit: 0, credit: x.amount, currencyCode: x.currencyCode, description: `تخفيض مخزون بسبب إهلاك — ${input.wasteNo}` },
    ]);
  if (!lines.length) return;
  await insertBalancedJournal(client, {
    companyId: input.companyId,
    entryDate: input.entryDate.slice(0, 10),
    description: `اعتماد إهلاك مخزون ${input.wasteNo}`,
    sourceType: 'INVENTORY_WASTE',
    sourceId: input.wasteId,
    userId: input.userId,
    lines,
  });
}

export async function reverseInventoryWasteGl(
  client: PoolClient,
  input: { companyId: string; wasteId: string; wasteNo: string; userId: string | null },
): Promise<void> {
  await reverseJournalBySource(client, {
    companyId: input.companyId,
    originalSourceType: 'INVENTORY_WASTE',
    originalSourceId: input.wasteId,
    reversalSourceType: 'INVENTORY_WASTE_REVERSAL',
    reversalSourceId: input.wasteId,
    description: `عكس إهلاك مخزون ${input.wasteNo}`,
    userId: input.userId,
  });
}

/** N-0252 (QA14-04): ترحيل إدخال مخزني مباشر/افتتاحي مسعّر (مدين 1130 مخزون / دائن 3001 فروقات أرصدة افتتاحية). */
export async function postOpeningRollToGl(
  client: PoolClient,
  input: {
    companyId: string;
    rollId: string;
    barcode: string;
    entryDate: string;
    amount: number;
    currencyCode: string;
    userId: string | null;
  },
): Promise<void> {
  const amt = round2(input.amount);
  if (amt <= 0) return;
  await ensureCompanyInvoiceGlAccounts(client, input.companyId);
  await ensureCompanyOpeningBalanceGlAccount(client, input.companyId);
  const dup = await client.query(
    `SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='INVENTORY_OPENING' AND source_id=$2`,
    [input.companyId, input.rollId],
  );
  if (dup.rows.length) return;
  const invId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.INVENTORY);
  const eqId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.OPENING_BALANCE_EQUITY);
  const ccy = input.currencyCode.toUpperCase();
  await insertBalancedJournal(client, {
    companyId: input.companyId,
    entryDate: input.entryDate.slice(0, 10),
    description: `إدخال مخزني مباشر/افتتاحي — توب ${input.barcode}`,
    sourceType: 'INVENTORY_OPENING',
    sourceId: input.rollId,
    userId: input.userId,
    lines: [
      { glAccountId: invId, debit: amt, credit: 0, currencyCode: ccy, description: `إثبات مخزون توب ${input.barcode}` },
      { glAccountId: eqId, debit: 0, credit: amt, currencyCode: ccy, description: `رصيد افتتاحي مخزون — توب ${input.barcode}` },
    ],
  });
}

export async function reverseOpeningRollGl(
  client: PoolClient,
  input: { companyId: string; rollId: string; barcode: string; userId: string | null },
): Promise<void> {
  await reverseJournalBySource(client, {
    companyId: input.companyId,
    originalSourceType: 'INVENTORY_OPENING',
    originalSourceId: input.rollId,
    reversalSourceType: 'INVENTORY_OPENING_REVERSAL',
    reversalSourceId: input.rollId,
    description: `عكس إدخال مخزني مباشر/افتتاحي — توب ${input.barcode}`,
    userId: input.userId,
  });
}

/** C-087: ترحيل مناقلة بين صندوقين عند اختلاف حساب الأستاذ العام لهما (مثل نقدية 1101 -> بنك 1102). */
export async function postCashboxTransferToGl(
  client: PoolClient,
  input: {
    companyId: string;
    transferId: string;
    transferNo: string;
    transferDate: string;
    fromCashboxId: string;
    fromCashboxName: string;
    fromGlAccountId: string;
    toCashboxId: string;
    toCashboxName: string;
    toGlAccountId: string;
    amount: number;
    currencyCode: string;
    userId: string | null;
  },
): Promise<string | null> {
  if (input.fromGlAccountId === input.toGlAccountId) return null;
  const amt = round2(input.amount);
  if (amt <= 0) return null;
  const exist = await client.query<{ id: string }>(
    `SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='CASHBOX_TRANSFER' AND source_id=$2`,
    [input.companyId, input.transferId],
  );
  if (exist.rows.length) return exist.rows[0].id;

  const ccy = String(input.currencyCode || 'USD').trim().toUpperCase();
  const desc = `مناقلة بين الصناديق ${input.transferNo} (${input.fromCashboxName} ← ${input.toCashboxName})`;
  return insertBalancedJournal(client, {
    companyId: input.companyId,
    entryDate: input.transferDate.slice(0, 10),
    description: desc,
    sourceType: 'CASHBOX_TRANSFER',
    sourceId: input.transferId,
    userId: input.userId,
    lines: [
      {
        glAccountId: input.toGlAccountId,
        debit: amt,
        credit: 0,
        currencyCode: ccy,
        description: `مناقلة واردة إلى ${input.toCashboxName} — ${input.transferNo}`,
        cashboxId: input.toCashboxId,
      },
      {
        glAccountId: input.fromGlAccountId,
        debit: 0,
        credit: amt,
        currencyCode: ccy,
        description: `مناقلة صادرة من ${input.fromCashboxName} — ${input.transferNo}`,
        cashboxId: input.fromCashboxId,
      },
    ],
  });
}

export async function reverseCashboxTransferGl(
  client: PoolClient,
  input: {
    companyId: string;
    transferId: string;
    transferNo: string;
    userId: string | null;
  },
): Promise<void> {
  await reverseJournalBySource(client, {
    companyId: input.companyId,
    originalSourceType: 'CASHBOX_TRANSFER',
    originalSourceId: input.transferId,
    reversalSourceType: 'CASHBOX_TRANSFER_REVERSAL',
    reversalSourceId: input.transferId,
    description: `عكس مناقلة بين الصناديق ${input.transferNo}`,
    userId: input.userId,
  });
}
