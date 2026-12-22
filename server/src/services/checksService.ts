import type { PoolClient } from 'pg';
import { assertFreshVersion } from './realtimeSync.js';
import { getPool } from '../db/pool.js';
import { generateDocumentNo } from '../utils/documentNumbers.js';
import { todayYmd, daysUntilYmd } from '../utils/businessDate.js';
import { postCheckDepositToGl, postCheckReturnToGl, postEndorsedCheckReturnToGl, postOpeningCheckDepositToGl, postOpeningCheckReturnToGl } from './glPostingService.js';

type ServiceErrorCode = 'VALIDATION' | 'NOT_FOUND' | 'INVALID_STATE' | 'CONFLICT';

function fail(message: string, code: ServiceErrorCode): never {
  throw Object.assign(new Error(message), { code });
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export type CheckStatus = 'RECEIVED' | 'DEPOSITED' | 'CLEARED' | 'RETURNED' | 'PAID_OUT';

export type CheckRow = {
  id: string;
  check_no: string;
  bank_name: string;
  account_holder_name: string | null;
  beneficiary_name: string | null;
  party_type: string | null;
  party_id: string | null;
  party_name: string | null;
  amount: string;
  currency_code: string;
  received_date: string;
  due_date: string;
  image_data: string | null;
  /** للقوائم: وجود صورة دون إرسالها (تُجلب عند الطلب). */
  has_image?: boolean;
  /** سند القبض الذي استُلم به الشيك (إن كان بسند). */
  voucher_no?: string | null;
  voucher_id?: string | null;
  status: CheckStatus;
  needs_review: boolean;
  /** NORMAL | OPENING (شيك افتتاحي مستورد من نظام سابق). */
  check_kind: 'NORMAL' | 'OPENING';
  /** للافتتاحي فقط: قيمته مخصومة مسبقاً من رصيد العميل المستورد. */
  opening_pre_deducted: boolean | null;
  created_at: string;
  updated_at: string;
};

const CHECK_SELECT = `
  SELECT id, check_no, bank_name, account_holder_name, beneficiary_name, party_type, party_id, party_name,
         amount, currency_code, received_date, due_date, NULL::text AS image_data, (image_data IS NOT NULL) AS has_image,
         (SELECT v.voucher_no FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id WHERE vl.id = checks.source_voucher_line_id) AS voucher_no,
         (SELECT v.id FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id WHERE vl.id = checks.source_voucher_line_id) AS voucher_id,
         status, needs_review, check_kind, opening_pre_deducted,
         created_at, updated_at
  FROM checks
`;

export async function insertStatusHistory(
  client: PoolClient,
  input: { checkId: string; fromStatus: string | null; toStatus: string; note?: string | null; userId: string | null },
): Promise<void> {
  await client.query(
    `INSERT INTO check_status_history (check_id, from_status, to_status, note, changed_by_user_id)
     VALUES ($1,$2,$3,$4,$5)`,
    [input.checkId, input.fromStatus, input.toStatus, input.note ?? null, input.userId],
  );
}

export type CreateCheckInput = {
  companyId: string;
  userId: string | null;
  checkNo: string;
  bankName: string;
  accountHolderName?: string | null;
  beneficiaryName?: string | null;
  partyType?: 'CUSTOMER' | 'SUPPLIER' | 'OTHER' | null;
  partyId?: string | null;
  partyName?: string | null;
  amount: number;
  currencyCode?: string;
  receivedDate?: string;
  dueDate: string;
  imageData?: string | null;
  sourceVoucherLineId?: string | null;
  needsReview?: boolean;
  /** افتراضي NORMAL. OPENING: شيك افتتاحي — لا أثر محاسبي عند التسجيل. */
  checkKind?: 'NORMAL' | 'OPENING';
  /** إلزامي للافتتاحي: هل القيمة مخصومة مسبقاً من رصيد العميل المستورد؟ */
  openingPreDeducted?: boolean | null;
};

/** إنشاء شيك جديد بحالة "مستلم" — يُستدعى إما يدوياً أو من ضمن معاملة سند
 * القبض عند اختيار شيك كوسيلة (voucher_lines.check_id يُربَط لاحقاً من المستدعي). */
export async function createCheck(client: PoolClient, input: CreateCheckInput): Promise<CheckRow> {
  if (!input.checkNo.trim()) fail('رقم الشيك مطلوب', 'VALIDATION');
  if (!input.bankName.trim()) fail('اسم البنك مطلوب', 'VALIDATION');
  if (!(input.amount > 0)) fail('مبلغ الشيك يجب أن يكون أكبر من صفر', 'VALIDATION');
  if (!input.dueDate) fail('تاريخ استحقاق الشيك مطلوب', 'VALIDATION');
  const kind = input.checkKind ?? 'NORMAL';
  if (kind === 'OPENING') {
    if (typeof input.openingPreDeducted !== 'boolean') fail('حدّد هل قيمة الشيك الافتتاحي مخصومة مسبقاً من رصيد العميل المستورد', 'VALIDATION');
    if (input.partyType !== 'CUSTOMER' || !input.partyId) fail('الشيك الافتتاحي يتطلب اختيار العميل', 'VALIDATION');
    const cust = await client.query('SELECT 1 FROM customers WHERE id=$1 AND company_id=$2', [input.partyId, input.companyId]);
    if (!cust.rows.length) fail('العميل غير موجود', 'VALIDATION');
    if (input.sourceVoucherLineId) fail('الشيك الافتتاحي لا يرتبط بسند', 'VALIDATION');
  } else if (input.openingPreDeducted != null) {
    fail('خيار الخصم المسبق خاص بالشيك الافتتاحي فقط', 'VALIDATION');
  }

  const row = await client.query<CheckRow>(
    `INSERT INTO checks (
       company_id, check_no, bank_name, account_holder_name, beneficiary_name, party_type, party_id, party_name,
       amount, currency_code, received_date, due_date, image_data, status,
       source_voucher_line_id, needs_review, created_by_user_id, check_kind, opening_pre_deducted
     ) VALUES ($1,$2,$3,$4,$18,$5,$6,$7,$8,$9,COALESCE($10,current_date),$11,$12,'RECEIVED',$13,$14,$15,$16,$17)
     RETURNING id, check_no, bank_name, account_holder_name, beneficiary_name, party_type, party_id, party_name,
               amount, currency_code, received_date, due_date, image_data, status, needs_review, check_kind, opening_pre_deducted,
               created_at, updated_at`,
    [
      input.companyId,
      input.checkNo.trim(),
      input.bankName.trim(),
      input.accountHolderName?.trim() || null,
      input.partyType ?? null,
      input.partyId ?? null,
      input.partyName?.trim() || null,
      input.amount,
      String(input.currencyCode || 'USD').trim().toUpperCase(),
      input.receivedDate ?? null,
      input.dueDate,
      input.imageData ?? null,
      input.sourceVoucherLineId ?? null,
      input.needsReview ?? false,
      input.userId,
      kind,
      kind === 'OPENING' ? input.openingPreDeducted : null,
      input.beneficiaryName?.trim() || null,
    ],
  );
  const check = row.rows[0];
  await insertStatusHistory(client, {
    checkId: check.id, fromStatus: null, toStatus: 'RECEIVED', userId: input.userId,
    note: kind === 'OPENING' ? `شيك افتتاحي — ${input.openingPreDeducted ? 'مخصوم مسبقاً من رصيد العميل' : 'غير مخصوم من رصيد العميل'} (لا أثر محاسبي عند التسجيل)` : null,
  });
  if (input.imageData) {
    // الصورة الأولى تُحفظ أيضاً كأصل في check_images كي يمكن تعديلها لاحقاً دون فقدان الأصل.
    await client.query(
      `INSERT INTO check_images (company_id, check_id, side, sort_order, original_data, created_by_user_id) VALUES ($1,$2,'FRONT',0,$3,$4)`,
      [input.companyId, check.id, input.imageData, input.userId],
    );
  }
  return check;
}

export async function listChecks(
  companyId: string,
  filters: {
    status?: CheckStatus;
    /** NORMAL | OPENING؛ غيابه = الكل. */
    kind?: 'NORMAL' | 'OPENING';
    search?: string;
    dueFrom?: string;
    dueTo?: string;
    sortBy?: 'dueDate' | 'amountDesc' | 'amountAsc' | 'receivedDesc' | 'receivedAsc';
    page?: number;
    pageSize?: number;
  } = {},
): Promise<{ rows: CheckRow[]; total: number; page: number; pageSize: number }> {
  const page = Math.max(1, filters.page || 1);
  const pageSize = Math.min(200, Math.max(1, filters.pageSize || 50));
  const offset = (page - 1) * pageSize;

  const conditions: string[] = ['company_id = $1'];
  const params: unknown[] = [companyId];
  let p = 2;

  if (filters.status) {
    conditions.push(`status = $${p}`);
    params.push(filters.status);
    p++;
  }
  if (filters.kind) {
    conditions.push(`check_kind = $${p}`);
    params.push(filters.kind);
    p++;
  }
  if (filters.search) {
    conditions.push(`(check_no ILIKE $${p} OR bank_name ILIKE $${p} OR COALESCE(party_name,'') ILIKE $${p} OR COALESCE(account_holder_name,'') ILIKE $${p} OR COALESCE(beneficiary_name,'') ILIKE $${p})`);
    params.push(`%${filters.search}%`);
    p++;
  }
  if (filters.dueFrom) {
    conditions.push(`due_date >= $${p}::date`);
    params.push(filters.dueFrom);
    p++;
  }
  if (filters.dueTo) {
    conditions.push(`due_date <= $${p}::date`);
    params.push(filters.dueTo);
    p++;
  }

  const where = conditions.join(' AND ');
  let orderBy = 'due_date ASC, created_at ASC';
  if (filters.sortBy === 'amountDesc') orderBy = 'amount DESC';
  else if (filters.sortBy === 'amountAsc') orderBy = 'amount ASC';
  else if (filters.sortBy === 'receivedDesc') orderBy = 'received_date DESC, created_at DESC';
  else if (filters.sortBy === 'receivedAsc') orderBy = 'received_date ASC, created_at ASC';

  const pool = getPool();
  const [rows, countRow] = await Promise.all([
    pool.query<CheckRow>(`${CHECK_SELECT} WHERE ${where} ORDER BY ${orderBy} LIMIT $${p} OFFSET $${p + 1}`, [...params, pageSize, offset]),
    pool.query<{ c: string }>(`SELECT COUNT(*)::int AS c FROM checks WHERE ${where}`, params),
  ]);

  return { rows: rows.rows, total: Number(countRow.rows[0]?.c ?? 0), page, pageSize };
}

async function lockCheck(client: PoolClient, companyId: string, checkId: string): Promise<CheckRow> {
  const row = await client.query<CheckRow>(`${CHECK_SELECT} WHERE id=$1 AND company_id=$2 FOR UPDATE`, [checkId, companyId]);
  if (!row.rows.length) fail('الشيك غير موجود', 'NOT_FOUND');
  await assertFreshVersion(client, 'checks', companyId, checkId);
  return row.rows[0];
}

/** شيك سند قبض بلا سعر صرف يُرحَّل قيده بعملة الشيك (وإلا السلوك القديم). */
async function checkLedgerCurrency(client: PoolClient, companyId: string, checkId: string, currency: string): Promise<string | undefined> {
  const r = await client.query<{ usd_converted: boolean }>(
    `SELECT v.usd_converted FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id AND v.company_id = vl.company_id
      WHERE vl.check_id = $1 AND vl.company_id = $2 AND v.voucher_type = 'RECEIPT' LIMIT 1`, [checkId, companyId]);
  // شيك مسجَّل بلا سند: لا سعر صرف محفوظ ⇒ يُقيَّد بعملته الأصلية (لا يُعامَل مبلغه كدولار)
  if (!r.rows.length) { const c = String(currency).trim().toUpperCase(); return c && c !== 'USD' ? c : undefined; }
  return r.rows[0]?.usd_converted === false ? String(currency).trim().toUpperCase() : undefined;
}

/**
 * شيك افتتاحي — تحصيل (إيداع): المبلغ يدخل الحساب البنكي فقط؛ لا خزينة شيكات (لم يُسجَّل بها عند التسجيل، فلا تُنقص).
 * أثر العميل حسب خيار الخصم المسبق (انظر postOpeningCheckDepositToGl). يُنفَّذ مرة واحدة: حارس الحالة + قيد فريد.
 */
async function depositOpeningCheck(
  client: PoolClient,
  check: CheckRow,
  input: { companyId: string; bankCashboxId: string; depositDate?: string; userId: string | null },
): Promise<CheckRow> {
  const bankBox = await client.query<{ id: string; current_balance: string; currency_code: string }>(
    `SELECT id, current_balance, currency_code FROM cashboxes WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [input.bankCashboxId, input.companyId],
  );
  if (!bankBox.rows.length) fail('الحساب البنكي المحدَّد غير موجود', 'NOT_FOUND');
  if (String(bankBox.rows[0].currency_code).trim().toUpperCase() !== String(check.currency_code).trim().toUpperCase()) {
    fail('عملة الشيك يجب أن تطابق عملة الحساب البنكي المودَع به', 'VALIDATION');
  }
  const amount = Number(check.amount);
  const bankNext = round2(Number(bankBox.rows[0].current_balance) + amount);
  const depositDate = input.depositDate ?? todayYmd();
  await client.query(`UPDATE cashboxes SET current_balance=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [input.bankCashboxId, input.companyId, bankNext]);
  await client.query(
    `INSERT INTO cashbox_movements (
       company_id, cashbox_id, movement_no, movement_type, direction, amount, currency_code,
       balance_after, source_type, source_id, source_no, description, created_by_user_id
     ) VALUES ($1,$2,$3,'TRANSFER_IN','IN',$4,$5,$6,'OPENING_CHECK_DEPOSIT',$7,$8,$9,$10)`,
    [input.companyId, input.bankCashboxId, generateDocumentNo('MOV'), amount, check.currency_code, bankNext, check.id, check.check_no, `تحصيل شيك افتتاحي ${check.check_no}`, input.userId],
  );
  await postOpeningCheckDepositToGl(client, {
    companyId: input.companyId, checkId: check.id, checkNo: check.check_no, depositDate, amount, currencyCode: check.currency_code,
    preDeducted: check.opening_pre_deducted === true, customerId: check.party_id as string, bankCashboxId: input.bankCashboxId, userId: input.userId,
  });
  const updated = await client.query<CheckRow>(
    `UPDATE checks SET status='DEPOSITED', deposited_to_cashbox_id=$3, updated_at=now() WHERE id=$1 AND company_id=$2
     RETURNING id, check_no, bank_name, account_holder_name, beneficiary_name, party_type, party_id, party_name,
               amount, currency_code, received_date, due_date, image_data, status, needs_review, check_kind, opening_pre_deducted, created_at, updated_at`,
    [check.id, input.companyId, input.bankCashboxId],
  );
  await insertStatusHistory(client, { checkId: check.id, fromStatus: 'RECEIVED', toStatus: 'DEPOSITED', note: `تحصيل شيك افتتاحي بتاريخ ${depositDate}`, userId: input.userId });
  return updated.rows[0];
}

/** شيك افتتاحي — ارتجاع: لا خزينة شيكات؛ يخرج المبلغ من البنك فقط إن كان قد أُودع. أثر العميل مرة واحدة (انظر postOpeningCheckReturnToGl). */
async function returnOpeningCheck(
  client: PoolClient,
  check: CheckRow,
  input: { companyId: string; note?: string | null; returnDate?: string; userId: string | null },
): Promise<CheckRow> {
  if (check.status !== 'RECEIVED' && check.status !== 'DEPOSITED') fail('لا يمكن ارتجاع شيك بهذه الحالة', 'INVALID_STATE');
  const amount = Number(check.amount);
  const returnDate = input.returnDate ?? todayYmd();
  const wasDeposited = check.status === 'DEPOSITED';
  let bankBoxId: string | null = null;
  if (wasDeposited) {
    const dep = await client.query<{ deposited_to_cashbox_id: string | null }>(`SELECT deposited_to_cashbox_id FROM checks WHERE id=$1 AND company_id=$2`, [check.id, input.companyId]);
    bankBoxId = dep.rows[0]?.deposited_to_cashbox_id ?? null;
    if (!bankBoxId) fail('تعذّر تحديد الحساب الذي أُودع به الشيك', 'VALIDATION');
    const box = await client.query<{ current_balance: string }>(`SELECT current_balance FROM cashboxes WHERE id=$1 AND company_id=$2 FOR UPDATE`, [bankBoxId, input.companyId]);
    const next = round2(Number(box.rows[0].current_balance) - amount);
    await client.query(`UPDATE cashboxes SET current_balance=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [bankBoxId, input.companyId, next]);
    await client.query(
      `INSERT INTO cashbox_movements (
         company_id, cashbox_id, movement_no, movement_type, direction, amount, currency_code,
         balance_after, source_type, source_id, source_no, description, created_by_user_id
       ) VALUES ($1,$2,$3,'ADJUSTMENT','OUT',$4,$5,$6,'OPENING_CHECK_RETURN',$7,$8,$9,$10)`,
      [input.companyId, bankBoxId, generateDocumentNo('MOV'), amount, check.currency_code, next, check.id, check.check_no, `ارتجاع شيك افتتاحي ${check.check_no}`, input.userId],
    );
  }
  await postOpeningCheckReturnToGl(client, {
    companyId: input.companyId, checkId: check.id, checkNo: check.check_no, returnDate, amount, currencyCode: check.currency_code,
    preDeducted: check.opening_pre_deducted === true, wasDeposited, customerId: check.party_id as string, bankCashboxId: bankBoxId, userId: input.userId,
  });
  const updated = await client.query<CheckRow>(
    `UPDATE checks SET status='RETURNED', updated_at=now() WHERE id=$1 AND company_id=$2
     RETURNING id, check_no, bank_name, account_holder_name, beneficiary_name, party_type, party_id, party_name,
               amount, currency_code, received_date, due_date, image_data, status, needs_review, check_kind, opening_pre_deducted, created_at, updated_at`,
    [check.id, input.companyId],
  );
  await insertStatusHistory(client, { checkId: check.id, fromStatus: check.status, toStatus: 'RETURNED', note: input.note ?? 'ارتجاع شيك افتتاحي', userId: input.userId });
  return updated.rows[0];
}

/** إيداع شيك بالبنك — تسجيل الإيداع فقط (الحساب البنكي + الحالة «مودَع»). لا قيد ولا حركة صندوق ولا أثر على العميل:
 * الشيك يبقى «تحت التحصيل». الأثر المحاسبي يتم عند «تأكيد التحصيل» (markCheckCleared). */
export async function depositCheck(
  client: PoolClient,
  input: { companyId: string; checkId: string; bankCashboxId: string; depositDate?: string; userId: string | null },
): Promise<CheckRow> {
  const check = await lockCheck(client, input.companyId, input.checkId);
  if (check.status !== 'RECEIVED') fail('لا يمكن إيداع شيك إلا بحالة «مستلم»', 'INVALID_STATE');
  if (check.check_kind === 'OPENING') return depositOpeningCheck(client, check, input);
  const bankBox = await client.query<{ id: string; currency_code: string }>(
    `SELECT id, currency_code FROM cashboxes WHERE id=$1 AND company_id=$2`, [input.bankCashboxId, input.companyId]);
  if (!bankBox.rows.length) fail('الحساب البنكي المحدَّد غير موجود', 'NOT_FOUND');
  if (String(bankBox.rows[0].currency_code).trim().toUpperCase() !== String(check.currency_code).trim().toUpperCase()) {
    fail('عملة الشيك يجب أن تطابق عملة الحساب البنكي المودَع به', 'VALIDATION');
  }
  const updated = await client.query<CheckRow>(
    `UPDATE checks SET status='DEPOSITED', deposited_to_cashbox_id=$3, updated_at=now() WHERE id=$1 AND company_id=$2
     RETURNING id, check_no, bank_name, account_holder_name, beneficiary_name, party_type, party_id, party_name,
               amount, currency_code, received_date, due_date, image_data, status, needs_review, check_kind, opening_pre_deducted, created_at, updated_at`,
    [check.id, input.companyId, input.bankCashboxId],
  );
  await insertStatusHistory(client, { checkId: check.id, fromStatus: 'RECEIVED', toStatus: 'DEPOSITED', note: `إيداع بنكي بتاريخ ${input.depositDate ?? todayYmd()} — تحت التحصيل (لا أثر محاسبي حتى تأكيد التحصيل)`, userId: input.userId });
  return updated.rows[0];
}

/** هل سُوِّي هذا الشيك محاسبياً سابقاً (حركة CHECK_DEPOSIT)؟ يشمل شيكات أُودعت بالمنطق القديم حيث كان الإيداع هو التحصيل. */
async function isCollectionSettled(client: PoolClient, companyId: string, checkId: string): Promise<boolean> {
  const r = await client.query(`SELECT 1 FROM cashbox_movements WHERE company_id=$1 AND source_type='CHECK_DEPOSIT' AND source_id=$2 LIMIT 1`, [companyId, checkId]);
  return r.rows.length > 0;
}

/** التحصيل الفعلي: نقل من خزينة الشيكات (إن خُصمت عند القبض) إلى الحساب البنكي + القيد المحاسبي. */
async function settleCollection(client: PoolClient, check: CheckRow, bankBoxIdIn: string, collectDate: string, companyId: string, userId: string | null) {
  const deducted = !!check.voucher_id;
  const checksBox = await client.query<{ id: string; current_balance: string }>(
    `SELECT id, current_balance FROM cashboxes WHERE company_id=$1 AND account_kind='CHECKS' ORDER BY (currency_code = $2) DESC, created_at ASC LIMIT 1 FOR UPDATE`,
    [companyId, check.currency_code],
  );
  if (deducted && !checksBox.rows.length) fail('لا توجد خزينة شيكات مُعرَّفة بعد — أنشئيها أولاً من شاشة الصناديق', 'VALIDATION');
  const bankBox = await client.query<{ id: string; current_balance: string }>(
    `SELECT id, current_balance FROM cashboxes WHERE id=$1 AND company_id=$2 FOR UPDATE`, [bankBoxIdIn, companyId]);
  if (!bankBox.rows.length) fail('الحساب البنكي المودَع به غير موجود', 'NOT_FOUND');
  const amount = Number(check.amount);
  const checksBoxId = deducted ? checksBox.rows[0].id : null;
  const bankBoxId = bankBox.rows[0].id;
  const checksNext = deducted ? round2(Number(checksBox.rows[0].current_balance) - amount) : 0;
  const bankNext = round2(Number(bankBox.rows[0].current_balance) + amount);
  if (deducted) await client.query(`UPDATE cashboxes SET current_balance=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [checksBoxId, companyId, checksNext]);
  await client.query(`UPDATE cashboxes SET current_balance=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [bankBoxId, companyId, bankNext]);
  if (deducted) await client.query(
    `INSERT INTO cashbox_movements (company_id, cashbox_id, movement_no, movement_type, direction, amount, currency_code, balance_after, source_type, source_id, source_no, description, created_by_user_id)
     VALUES ($1,$2,$3,'TRANSFER_OUT','OUT',$4,$5,$6,'CHECK_DEPOSIT',$7,$8,$9,$10)`,
    [companyId, checksBoxId, generateDocumentNo('MOV'), amount, check.currency_code, checksNext, check.id, check.check_no, `تحصيل شيك ${check.check_no}`, userId]);
  await client.query(
    `INSERT INTO cashbox_movements (company_id, cashbox_id, movement_no, movement_type, direction, amount, currency_code, balance_after, source_type, source_id, source_no, description, created_by_user_id)
     VALUES ($1,$2,$3,'TRANSFER_IN','IN',$4,$5,$6,'CHECK_DEPOSIT',$7,$8,$9,$10)`,
    [companyId, bankBoxId, generateDocumentNo('MOV'), amount, check.currency_code, bankNext, check.id, check.check_no, `تحصيل شيك ${check.check_no}`, userId]);
  await postCheckDepositToGl(client, {
    companyId, checkId: check.id, checkNo: check.check_no, depositDate: collectDate, amountUsd: amount,
    ledgerCurrency: await checkLedgerCurrency(client, companyId, check.id, check.currency_code),
    bankCashboxId: bankBoxId, deductedAtReceipt: deducted, partyType: check.party_type, partyId: check.party_id, userId,
  });
}

/** تأكيد التحصيل الفعلي بعد الإيداع — هنا فقط يتحرك الرصيد: خزينة الشيكات → البنك، والقيد (بنك/عميل أو 1104). */
export async function markCheckCleared(
  client: PoolClient,
  input: { companyId: string; checkId: string; collectDate?: string; userId: string | null },
): Promise<CheckRow> {
  const check = await lockCheck(client, input.companyId, input.checkId);
  // شيك مودَع بالبنك، أو شيك مُعطى لمورد (PAID_OUT) يقرر المحاسب إقفاله بعد أن اندفع.
  if (check.status !== 'DEPOSITED' && check.status !== 'PAID_OUT') fail('لا يمكن تأكيد التحصيل إلا لشيك مودَع أو مدفوع به', 'INVALID_STATE');
  if (check.status === 'DEPOSITED' && check.check_kind !== 'OPENING' && !(await isCollectionSettled(client, input.companyId, check.id))) {
    const dep = await client.query<{ deposited_to_cashbox_id: string | null }>(`SELECT deposited_to_cashbox_id FROM checks WHERE id=$1 AND company_id=$2`, [check.id, input.companyId]);
    const bankId = dep.rows[0]?.deposited_to_cashbox_id;
    if (!bankId) fail('تعذّر تحديد الحساب الذي أُودع به الشيك', 'VALIDATION');
    await settleCollection(client, check, bankId, input.collectDate ?? todayYmd(), input.companyId, input.userId);
  }

  const updated = await client.query<CheckRow>(
    `UPDATE checks SET status='CLEARED', updated_at=now() WHERE id=$1 AND company_id=$2
     RETURNING id, check_no, bank_name, account_holder_name, beneficiary_name, party_type, party_id, party_name,
               amount, currency_code, received_date, due_date, image_data, status, needs_review, check_kind, opening_pre_deducted, created_at, updated_at`,
    [check.id, input.companyId],
  );
  await insertStatusHistory(client, {
    checkId: check.id, fromStatus: check.status, toStatus: 'CLEARED',
    note: check.status === 'PAID_OUT' ? 'إقفال: اندفع الشيك المُعطى للمستفيد' : null, userId: input.userId,
  });
  return updated.rows[0];
}

/** ارتجاع شيك — من حالة مستلم أو مودَع فقط (لا بعد التحصيل النهائي) — يعيد
 * أثره على ذمة العميل ويُخرجه من خزينة الشيكات/الحساب البنكي حسب حالته الحالية. */
export async function returnCheck(
  client: PoolClient,
  input: { companyId: string; checkId: string; note?: string | null; returnDate?: string; userId: string | null },
): Promise<CheckRow> {
  const check = await lockCheck(client, input.companyId, input.checkId);
  if (check.check_kind === 'OPENING') return returnOpeningCheck(client, check, input);
  if (check.status === 'PAID_OUT') {
    // CHEQUE_POLICY_V2 (سيناريو 2): شيك مظهّر لمورد/طرف بسند دفع مؤكد وارتدّ ⇒ تعود ذمة العميل الأصلي وذمة الطرف المستلم بقيد واحد
    // وبصفّين في الكشفين، ثم يُقفل مرتجعاً. إن تعذّر تحديد العميل الأصلي أو الطرف يبقى السلوك القديم (إقفال + «يحتاج مراجعة»).
    const endorse = await client.query<{ party_type: string | null; party_id: string | null; voucher_no: string }>(
      `SELECT v.party_type, v.party_id, v.voucher_no
         FROM checks c JOIN voucher_lines vl ON vl.id = c.used_in_voucher_line_id AND vl.company_id = c.company_id
         JOIN vouchers v ON v.id = vl.voucher_id AND v.company_id = vl.company_id
        WHERE c.id=$1 AND c.company_id=$2 AND v.voucher_type='PAYMENT' AND v.status='CONFIRMED'`,
      [check.id, input.companyId],
    );
    const ep = endorse.rows[0];
    const payeeOk = ep && ep.party_id && (ep.party_type === 'SUPPLIER' || ep.party_type === 'CUSTOMER');
    const origin = await client.query<{ party_id: string | null }>(
      `SELECT COALESCE(c.party_id, rv.party_id) AS party_id
         FROM checks c
         LEFT JOIN voucher_lines rl ON rl.check_id = c.id AND rl.company_id = c.company_id AND rl.id IS DISTINCT FROM c.used_in_voucher_line_id
         LEFT JOIN vouchers rv ON rv.id = rl.voucher_id AND rv.company_id = rl.company_id AND rv.voucher_type='RECEIPT' AND rv.party_type='CUSTOMER' AND rv.status='CONFIRMED'
        WHERE c.id=$1 AND c.company_id=$2 AND (c.party_type='CUSTOMER' OR rv.id IS NOT NULL)`,
      [check.id, input.companyId],
    );
    const customerId = origin.rows[0]?.party_id ?? null;
    const posted = !!(payeeOk && customerId);
    if (posted) {
      await postEndorsedCheckReturnToGl(client, {
        companyId: input.companyId, checkId: check.id, checkNo: check.check_no, returnDate: input.returnDate ?? todayYmd(),
        amount: Number(check.amount), currencyCode: check.currency_code, customerId: customerId!, payeeType: ep!.party_type as 'SUPPLIER' | 'CUSTOMER',
        payeeId: ep!.party_id!, userId: input.userId,
      });
    }
    const closed = await client.query<CheckRow>(
      `UPDATE checks SET status='RETURNED', needs_review=$3, updated_at=now() WHERE id=$1 AND company_id=$2
       RETURNING id, check_no, bank_name, account_holder_name, beneficiary_name, party_type, party_id, party_name,
                 amount, currency_code, received_date, due_date, image_data, status, needs_review, check_kind, opening_pre_deducted, created_at, updated_at`,
      [check.id, input.companyId, !posted],
    );
    await insertStatusHistory(client, { checkId: check.id, fromStatus: 'PAID_OUT', toStatus: 'RETURNED', note: input.note ?? (posted ? 'ارتدّ الشيك المظهّر: أُعيدت ذمة العميل والمورد' : 'إقفال: ارتدّ الشيك المُعطى للمستفيد'), userId: input.userId });
    return closed.rows[0];
  }
  // ارتداد بعد التحصيل النهائي: مسموح لشيك حُصِّل فعلاً في البنك (حركة CHECK_DEPOSIT) — يُعاد دين العميل ويُخرَج المبلغ من البنك.
  const clearedInBank = check.status === 'CLEARED' && (await isCollectionSettled(client, input.companyId, check.id));
  if (check.status !== 'RECEIVED' && check.status !== 'DEPOSITED' && !clearedInBank) {
    fail('لا يمكن ارتجاع شيك بهذه الحالة', 'INVALID_STATE');
  }
  const amount = Number(check.amount);
  const returnDate = input.returnDate ?? todayYmd();
  const deductedAtReceipt = !!check.voucher_id;
  // مودَع ولم يُحصَّل بعد (الإيداع لا أثر محاسبياً له) ⇒ يُعامَل كالمستلم؛ المودَع بالمنطق القديم (سُوّي عند الإيداع) يُعامَل كالسابق.
  const settled = check.status === 'DEPOSITED' && (await isCollectionSettled(client, input.companyId, check.id));
  const inBank = (check.status === 'DEPOSITED' && settled) || clearedInBank;

  // شيك مسجَّل مباشرة (لم تُخصم قيمته ولم يدخل خزينة الشيكات) وارتدّ قبل الإيداع: لا قيد ولا حركة صندوق ولا أثر على العميل.
  if (!deductedAtReceipt && !inBank) {
    const closed = await client.query<CheckRow>(
      `UPDATE checks SET status='RETURNED', updated_at=now() WHERE id=$1 AND company_id=$2
       RETURNING id, check_no, bank_name, account_holder_name, beneficiary_name, party_type, party_id, party_name,
                 amount, currency_code, received_date, due_date, image_data, status, needs_review, check_kind, opening_pre_deducted, created_at, updated_at`,
      [check.id, input.companyId],
    );
    await insertStatusHistory(client, { checkId: check.id, fromStatus: check.status, toStatus: 'RETURNED', note: input.note ?? 'ارتجاع قبل التحصيل — لم تُخصم قيمته سابقاً فلا أثر محاسبي', userId: input.userId });
    return closed.rows[0];
  }

  // إخراج المبلغ من الحساب الذي يحمله حالياً (خزينة الشيكات إن لم يُودَع بعد،
  // أو الحساب البنكي المودَع به إن كان قد أُودع فعلاً).
  let fromCashboxId: string;
  if (inBank) {
    const depositedRow = await client.query<{ deposited_to_cashbox_id: string | null }>(
      `SELECT deposited_to_cashbox_id FROM checks WHERE id=$1 AND company_id=$2`,
      [check.id, input.companyId],
    );
    fromCashboxId = depositedRow.rows[0]?.deposited_to_cashbox_id ?? '';
    if (!fromCashboxId) fail('تعذّر تحديد الحساب الذي أُودع به الشيك', 'VALIDATION');
  } else {
    const checksBox = await client.query<{ id: string }>(
      `SELECT id FROM cashboxes WHERE company_id=$1 AND account_kind='CHECKS' ORDER BY (currency_code = $2) DESC, created_at ASC LIMIT 1`,
      [input.companyId, check.currency_code],
    );
    if (!checksBox.rows.length) fail('لا توجد خزينة شيكات مُعرَّفة', 'VALIDATION');
    fromCashboxId = checksBox.rows[0].id;
  }

  const box = await client.query<{ current_balance: string }>(
    `SELECT current_balance FROM cashboxes WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [fromCashboxId, input.companyId],
  );
  const next = round2(Number(box.rows[0].current_balance) - amount);
  await client.query(`UPDATE cashboxes SET current_balance=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [fromCashboxId, input.companyId, next]);

  const movNo = generateDocumentNo('MOV');
  await client.query(
    `INSERT INTO cashbox_movements (
       company_id, cashbox_id, movement_no, movement_type, direction, amount, currency_code,
       balance_after, source_type, source_id, source_no, description, created_by_user_id
     ) VALUES ($1,$2,$3,'ADJUSTMENT','OUT',$4,$5,$6,'CHECK_RETURN',$7,$8,$9,$10)`,
    [input.companyId, fromCashboxId, movNo, amount, check.currency_code, next, check.id, check.check_no, `ارتجاع شيك ${check.check_no}`, input.userId],
  );

  await postCheckReturnToGl(client, {
    companyId: input.companyId,
    checkId: check.id,
    checkNo: check.check_no,
    returnDate,
    amountUsd: amount,
    ledgerCurrency: await checkLedgerCurrency(client, input.companyId, check.id, check.currency_code),
    partyType: check.party_type,
    partyId: check.party_id,
    depositedCashboxId: inBank ? fromCashboxId : null,
    deductedAtReceipt,
    userId: input.userId,
  });

  const updated = await client.query<CheckRow>(
    `UPDATE checks SET status='RETURNED', updated_at=now() WHERE id=$1 AND company_id=$2
     RETURNING id, check_no, bank_name, account_holder_name, beneficiary_name, party_type, party_id, party_name,
               amount, currency_code, received_date, due_date, image_data, status, needs_review, check_kind, opening_pre_deducted, created_at, updated_at`,
    [check.id, input.companyId],
  );
  await insertStatusHistory(client, { checkId: check.id, fromStatus: check.status, toStatus: 'RETURNED', note: input.note ?? null, userId: input.userId });
  return updated.rows[0];
}

/** صورة الشيك (base64 data URL) — تُجلب منفصلة لتخفيف القوائم. */
/** تعديل «اسم المستفيد» فقط (بيانات وصفية): لا يمسّ الحالة ولا المبلغ ولا القيود. يُسجَّل بسجل التدقيق. */
export async function updateCheckBeneficiary(companyId: string, userId: string, checkId: string, beneficiaryName: string | null): Promise<{ id: string; beneficiary_name: string | null }> {
  const name = beneficiaryName?.trim() ? beneficiaryName.trim().slice(0, 120) : null;
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const cur = (await client.query<{ check_no: string; beneficiary_name: string | null }>('SELECT check_no, beneficiary_name FROM checks WHERE id=$1 AND company_id=$2 FOR UPDATE', [checkId, companyId])).rows[0];
    if (!cur) throw Object.assign(new Error('الشيك غير موجود'), { code: 'NOT_FOUND' });
    if ((cur.beneficiary_name ?? null) !== name) {
      await client.query('UPDATE checks SET beneficiary_name=$3, updated_at=now() WHERE id=$1 AND company_id=$2', [checkId, companyId, name]);
      const { insertAuditLog } = await import('./auditLogService.js');
      await insertAuditLog(client, { companyId, userId, action: 'CHECK_BENEFICIARY_EDITED', entityType: 'check', entityId: checkId, details: { checkNo: cur.check_no, before: { beneficiaryName: cur.beneficiary_name }, after: { beneficiaryName: name } } });
    }
    await client.query('COMMIT');
    return { id: checkId, beneficiary_name: name };
  } catch (e) { await client.query('ROLLBACK').catch(() => undefined); throw e; } finally { client.release(); }
}

export async function getCheckImage(companyId: string, checkId: string): Promise<string | null> {
  const r = await getPool().query<{ image_data: string | null }>(
    `SELECT image_data FROM checks WHERE id = $1 AND company_id = $2`,
    [checkId, companyId],
  );
  if (!r.rows.length) fail('الشيك غير موجود', 'NOT_FOUND');
  return r.rows[0].image_data;
}

/** ملخص الاستحقاق للتنبيه: الشيوك المفتوحة (مستلم أو مُعطى للمورد) المتأخرة أو المستحقة خلال N يوماً. */
export async function dueSummary(companyId: string, withinDays = 7) {
  const rows = (await getPool().query<{ id: string; check_no: string; bank_name: string; party_name: string | null; amount: string; currency_code: string; due_date: string; status: string }>(
    `SELECT id, check_no, bank_name, party_name, amount, currency_code, due_date, status
       FROM checks WHERE company_id=$1 AND status IN ('RECEIVED','PAID_OUT') AND due_date <= $2::date + $3::int
       ORDER BY due_date ASC LIMIT 100`,
    [companyId, todayYmd(), withinDays],
  )).rows;
  const items = rows.map((r) => ({ ...r, days_remaining: daysUntilYmd(r.due_date) }));
  return { overdue: items.filter((i) => i.days_remaining < 0).length, dueSoon: items.filter((i) => i.days_remaining >= 0).length, items };
}
