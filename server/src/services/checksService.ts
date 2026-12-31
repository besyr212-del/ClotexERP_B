import type { PoolClient } from 'pg';
import { assertFreshVersion } from './realtimeSync.js';
import { getPool } from '../db/pool.js';
import { generateDocumentNo } from '../utils/documentNumbers.js';
import { todayYmd, daysUntilYmd } from '../utils/businessDate.js';
import { postCheckDepositToGl, postCheckReturnToGl, postEndorsedCheckReturnToGl, postEndorsedCheckCollectedToGl, postOpeningCheckDepositToGl, postOpeningCheckReturnToGl, type PostedCheckAmount } from './glPostingService.js';

import { postCollectionFee, postReturnFee, resolveCheckParties, type FeeBearer } from './checkFeesService.js';
import { recordPartyAuditEvent } from './partyAuditLogService.js';
import { getExchangeRateToUsdTx } from './exchangeRateService.js';

type ServiceErrorCode = 'VALIDATION' | 'NOT_FOUND' | 'INVALID_STATE' | 'CONFLICT';

function fail(message: string, code: ServiceErrorCode): never {
  throw Object.assign(new Error(message), { code });
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export type CheckStatus = 'RECEIVED' | 'DEPOSITED' | 'CLEARED' | 'RETURNED' | 'PAID_OUT' | 'CANCELLED';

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
  /** CHEQUE_POLICY_V2: بيانات التظهير (للشيك المُعطى لطرف بسند دفع). */
  endorsed_to_name?: string | null;
  endorsed_voucher_no?: string | null;
  endorsed_date?: string | null;
  /** طرفا الارتجاع كما يحددهما الخادم عند التنفيذ: عميل الشيك، ومن سُلّم له. */
  customer_id?: string | null;
  endorsed_to_type?: string | null;
  endorsed_to_id?: string | null;
  status: CheckStatus;
  needs_review: boolean;
  /** NORMAL | OPENING (شيك افتتاحي مستورد من نظام سابق). */
  check_kind: 'NORMAL' | 'OPENING';
  /** للافتتاحي فقط: قيمته مخصومة مسبقاً من رصيد العميل المستورد. */
  opening_pre_deducted: boolean | null;
  /** للعرض: البنك المودَع به، وصندوق الشيكات الذي دخله عند القبض، وهل سُوّي تحصيله فعلاً. */
  deposited_to_cashbox_id?: string | null;
  received_cashbox_id?: string | null;
  collection_settled?: boolean;
  replacement_kind?: string | null;
  created_at: string;
  updated_at: string;
};

const CHECK_SELECT = `
  SELECT id, check_no, bank_name, account_holder_name, beneficiary_name, party_type, party_id, party_name,
         amount, currency_code, received_date, due_date, NULL::text AS image_data, (image_data IS NOT NULL) AS has_image,
         (SELECT v.voucher_no FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id WHERE vl.id = checks.source_voucher_line_id) AS voucher_no,
         (SELECT v.id FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id WHERE vl.id = checks.source_voucher_line_id) AS voucher_id,
         (SELECT v.party_name FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id WHERE vl.id = checks.used_in_voucher_line_id) AS endorsed_to_name,
         (SELECT v.voucher_no FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id WHERE vl.id = checks.used_in_voucher_line_id) AS endorsed_voucher_no,
         (SELECT v.voucher_date::text FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id WHERE vl.id = checks.used_in_voucher_line_id) AS endorsed_date,
         COALESCE(CASE WHEN party_type='CUSTOMER' THEN party_id END, (SELECT v.party_id FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id WHERE vl.id = checks.source_voucher_line_id AND v.party_type='CUSTOMER')) AS customer_id,
         (SELECT v.party_type FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id WHERE vl.id = checks.used_in_voucher_line_id) AS endorsed_to_type,
         (SELECT v.party_id FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id WHERE vl.id = checks.used_in_voucher_line_id) AS endorsed_to_id,
         status, needs_review, check_kind, opening_pre_deducted, deposited_to_cashbox_id,
         (SELECT vl.cashbox_id FROM voucher_lines vl WHERE vl.id = checks.source_voucher_line_id AND vl.company_id = checks.company_id) AS received_cashbox_id,
         EXISTS (SELECT 1 FROM cashbox_movements m WHERE m.company_id = checks.company_id AND m.source_type = 'CHECK_DEPOSIT' AND m.source_id = checks.id) AS collection_settled,
         (SELECT r.kind FROM check_replacements r WHERE r.returned_check_id = checks.id AND r.company_id = checks.company_id ORDER BY r.created_at DESC LIMIT 1) AS replacement_kind,
         created_at, updated_at
  FROM checks
`;

export async function insertStatusHistory(
  client: PoolClient,
  input: { checkId: string; fromStatus: string | null; toStatus: string; note?: string | null; userId: string | null },
): Promise<string> {
  const r = await client.query<{ id: string }>(
    `INSERT INTO check_status_history (check_id, from_status, to_status, note, changed_by_user_id)
     VALUES ($1,$2,$3,$4,$5)
     RETURNING id`,
    [input.checkId, input.fromStatus, input.toStatus, input.note ?? null, input.userId],
  );
  return r.rows[0].id;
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
  const histId = await insertStatusHistory(client, {
    checkId: check.id, fromStatus: null, toStatus: 'RECEIVED', userId: input.userId,
    note: kind === 'OPENING' ? `شيك افتتاحي — ${input.openingPreDeducted ? 'مخصوم مسبقاً من رصيد العميل' : 'غير مخصوم من رصيد العميل'} (لا أثر محاسبي عند التسجيل)` : null,
  });
  if (input.partyType === 'CUSTOMER' || input.partyType === 'SUPPLIER') {
    await recordPartyAuditEvent(client, {
      companyId: input.companyId,
      userId: input.userId,
      partyType: input.partyType,
      partyId: input.partyId ?? null,
      partyName: input.partyName?.trim() || null,
      action: 'CHECK_CREATED',
      categoryGroup: 'FINANCIAL',
      entityType: 'check',
      entityId: check.id,
      referenceType: 'CHECK',
      referenceId: check.id,
      referenceNo: check.check_no,
      status: 'ACTIVE',
      amount: Number(check.amount),
      currencyCode: check.currency_code,
      description: `استلام شيك رقم ${check.check_no} (${check.bank_name}) بمبلغ ${check.amount} ${check.currency_code}`,
      after: { checkNo: check.check_no, bankName: check.bank_name, amount: Number(check.amount), currencyCode: check.currency_code, dueDate: check.due_date, checkKind: kind },
      eventKey: `CHK_HIST:${histId}`,
    });
  }
  if (input.imageData) {
    // الصورة الأولى تُحفظ أيضاً كأصل في check_images كي يمكن تعديلها لاحقاً دون فقدان الأصل.
    await client.query(
      `INSERT INTO check_images (company_id, check_id, side, sort_order, original_data, created_by_user_id) VALUES ($1,$2,'FRONT',0,$3,$4)`,
      [input.companyId, check.id, input.imageData, input.userId],
    );
  }
  return check;
}

/** CHEQUE_POLICY_V2: إجماليات المحفظة لكل حالة وعملة (بلا تحويل بين العملات) + «غير محصّل» = بحوزتنا + مودَع + مظهّر. */
export async function checksPortfolioSummary(companyId: string) {
  const r = await getPool().query<{ status: string; currency_code: string; n: string; total: string }>(
    `SELECT status, currency_code, COUNT(*)::int AS n, COALESCE(SUM(amount),0) AS total
       FROM checks WHERE company_id=$1 GROUP BY status, currency_code ORDER BY currency_code, status`,
    [companyId],
  );
  const byStatus = r.rows.map((x) => ({ status: x.status as CheckStatus, currency: x.currency_code, count: Number(x.n), total: Number(x.total) }));
  const uncollected = new Map<string, { currency: string; count: number; total: number }>();
  for (const x of byStatus) {
    if (x.status !== 'RECEIVED' && x.status !== 'DEPOSITED' && x.status !== 'PAID_OUT') continue;
    const u = uncollected.get(x.currency) ?? { currency: x.currency, count: 0, total: 0 };
    u.count += x.count; u.total = Math.round((u.total + x.total) * 100) / 100; uncollected.set(x.currency, u);
  }
  // المفتوحة (بحوزتنا أو مظهّرة لمورد): المتأخرة والمستحقة اليوم، لكل عملة على حدة
  const due = await getPool().query<{ late: boolean; currency_code: string; n: string; total: string }>(
    `SELECT due_date < $2::date AS late, currency_code, COUNT(*)::int AS n, COALESCE(SUM(amount),0) AS total
       FROM checks WHERE company_id=$1 AND status IN ('RECEIVED','PAID_OUT') AND due_date <= $2::date
      GROUP BY 1, currency_code ORDER BY currency_code`,
    [companyId, todayYmd()],
  );
  const bucket = (late: boolean) => due.rows.filter((x) => x.late === late).map((x) => ({ currency: x.currency_code, count: Number(x.n), total: Number(x.total) }));
  return { byStatus, uncollected: [...uncollected.values()], late: bucket(true), dueToday: bucket(false) };
}

/** الخط الزمني للشيك: تغيّرات الحالة + سند الاستلام + سند التظهير + القيود المحاسبية المرتبطة، مرتبة زمنياً. */
export async function checkTimeline(companyId: string, checkId: string) {
  const pool = getPool();
  const c = await pool.query(
    `SELECT c.id, c.check_no, c.bank_name, c.account_holder_name, c.beneficiary_name, c.party_name, c.amount, c.currency_code, c.received_date::text, c.due_date::text, c.status,
            (c.image_data IS NOT NULL) AS has_image
       FROM checks c WHERE c.id=$1 AND c.company_id=$2`, [checkId, companyId]);
  if (!c.rows.length) fail('الشيك غير موجود', 'NOT_FOUND');
  const events: Array<{ at: string; kind: string; label: string; ref?: string | null; user?: string | null }> = [];
  const hist = await pool.query<{ at: string; from_status: string | null; to_status: string; note: string | null; user_name: string | null }>(
    `SELECT h.changed_at::text AS at, h.from_status, h.to_status, h.note, u.username AS user_name
       FROM check_status_history h LEFT JOIN users u ON u.id = h.changed_by_user_id WHERE h.check_id=$1 ORDER BY h.changed_at`, [checkId]);
  for (const h of hist.rows) events.push({ at: h.at, kind: 'STATUS', label: `${h.from_status ?? '—'} ← ${h.to_status}${h.note ? ' — ' + h.note : ''}`, user: h.user_name });
  const vs = await pool.query<{ at: string; voucher_no: string; voucher_type: string; party_name: string | null; party_type: string | null; usr: string | null; is_use: boolean }>(
    `SELECT COALESCE(v.confirmed_at, v.created_at)::text AS at, v.voucher_no, v.voucher_type, v.party_name, v.party_type, u.username AS usr,
            (vl.id = c.used_in_voucher_line_id) AS is_use
       FROM checks c JOIN voucher_lines vl ON vl.check_id = c.id AND vl.company_id = c.company_id
       JOIN vouchers v ON v.id = vl.voucher_id AND v.company_id = vl.company_id
       LEFT JOIN users u ON u.id = v.created_by_user_id
      WHERE c.id=$1 AND c.company_id=$2 AND v.status='CONFIRMED'`, [checkId, companyId]);
  for (const v of vs.rows) events.push({ at: v.at, kind: v.is_use ? 'ENDORSE' : 'RECEIPT', label: v.is_use ? `تظهير/دفع بالشيك إلى ${v.party_name ?? '—'}` : `استلام بسند قبض من ${v.party_name ?? '—'}`, ref: v.voucher_no, user: v.usr });
  const je = await pool.query<{ at: string; entry_no: string; source_type: string; description: string | null }>(
    `SELECT created_at::text AS at, entry_no, source_type, description FROM journal_entries
      WHERE company_id=$1 AND source_id=$2 AND source_type IN ('CHECK_DEPOSIT','CHECK_RETURN','CHEQUE_POLICY_V2_MIGRATION','OPENING_CHECK_DEPOSIT','OPENING_CHECK_RETURN')`, [companyId, checkId]);
  for (const j of je.rows) events.push({ at: j.at, kind: 'GL', label: `قيد محاسبي (${j.source_type})${j.description ? ' — ' + j.description : ''}`, ref: j.entry_no });
  const fees = await pool.query<{ at: string; amount: string; currency_code: string; bearer: string; reason: string | null }>(
    `SELECT created_at::text AS at, amount, currency_code, bearer, reason FROM check_return_fees WHERE check_id=$1 AND company_id=$2`, [checkId, companyId]);
  const bearerAr: Record<string, string> = { COMPANY: 'الشركة', CUSTOMER: 'العميل', SUPPLIER: 'المورد', NONE: 'بلا رسوم' };
  for (const f of fees.rows) events.push({ at: f.at, kind: 'FEE', label: `رسم ارتجاع ${Number(f.amount).toLocaleString('en-US')} ${f.currency_code} — يتحمّله: ${bearerAr[f.bearer] ?? f.bearer}${f.reason ? ' — ' + f.reason : ''}` });
  const rep = await pool.query<{ at: string; kind: string; note: string | null }>(
    `SELECT created_at::text AS at, kind, note FROM check_replacements WHERE returned_check_id=$1 AND company_id=$2`, [checkId, companyId]);
  for (const r of rep.rows) events.push({ at: r.at, kind: 'REPLACEMENT', label: `معالجة الشيك المرتجع: ${REPLACEMENT_LABELS[r.kind] ?? r.kind}${r.note ? ' — ' + r.note : ''}` });
  events.sort((a, b) => a.at.localeCompare(b.at));
  return { check: c.rows[0], events };
}

export const REPLACEMENT_LABELS: Record<string, string> = { CHEQUE: 'استُبدل بشيك جديد', CASH: 'سُدِّد نقداً', BANK_TRANSFER: 'سُدِّد بتحويل بنكي', LEFT_ON_CUSTOMER: 'أُبقي على ذمة العميل' };

/** معالجة الشيك المرتجع: استبدال بشيك جديد/نقد/تحويل، أو إبقاؤه على ذمة العميل. لا قيد محاسبي هنا — السداد الفعلي يتم بسند قبض مستقل. */
export async function replaceReturnedCheck(
  client: PoolClient,
  input: { companyId: string; checkId: string; kind: 'CHEQUE' | 'CASH' | 'BANK_TRANSFER' | 'LEFT_ON_CUSTOMER'; referenceType?: string | null; referenceId?: string | null; note?: string | null; userId: string | null },
): Promise<void> {
  const check = await lockCheck(client, input.companyId, input.checkId);
  if (check.status !== 'RETURNED') fail('الاستبدال لا يكون إلا لشيك مرتجع', 'INVALID_STATE');
  if (input.kind !== 'LEFT_ON_CUSTOMER' && !input.referenceId && !input.note?.trim()) fail('اذكر مرجع السداد (سند/شيك جديد) أو ملاحظة', 'VALIDATION');
  const dup = await client.query(`SELECT 1 FROM check_replacements WHERE company_id=$1 AND returned_check_id=$2`, [input.companyId, input.checkId]);
  if (dup.rows.length) fail('سُجّلت معالجة لهذا الشيك مسبقاً', 'CONFLICT');
  const repIns = await client.query<{ id: string }>(
    `INSERT INTO check_replacements (company_id, returned_check_id, kind, reference_type, reference_id, note, created_by_user_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [input.companyId, input.checkId, input.kind, input.referenceType ?? null, input.referenceId ?? null, input.note?.trim() || null, input.userId]);
  await insertStatusHistory(client, { checkId: input.checkId, fromStatus: 'RETURNED', toStatus: 'RETURNED', note: `${REPLACEMENT_LABELS[input.kind]}${input.note ? ' — ' + input.note : ''}`, userId: input.userId });
  if (check.party_type === 'CUSTOMER' || check.party_type === 'SUPPLIER') {
    await recordPartyAuditEvent(client, {
      companyId: input.companyId,
      userId: input.userId,
      partyType: check.party_type,
      partyId: check.party_id,
      partyName: check.party_name,
      action: 'CHECK_REPLACED',
      categoryGroup: 'FINANCIAL',
      entityType: 'check',
      entityId: input.checkId,
      referenceType: 'CHECK',
      referenceId: input.checkId,
      referenceNo: check.check_no,
      status: 'CONFIRMED',
      amount: Number(check.amount),
      currencyCode: check.currency_code,
      reason: input.note?.trim() || null,
      description: `معالجة الشيك المرتجع رقم ${check.check_no}: ${REPLACEMENT_LABELS[input.kind]}`,
      before: { status: 'RETURNED' },
      after: { replacementKind: input.kind, amount: Number(check.amount), currencyCode: check.currency_code },
      eventKey: `CHK_REP:${repIns.rows[0].id}`,
    });
  }
}

/** توحيد أشكال الحروف العربية للبحث. */
const FOLD_SQL = (expr: string) => `translate(${expr}, 'أإآٱىةؤئ', 'اااايهوي')`;

export async function listChecks(
  companyId: string,
  filters: {
    status?: CheckStatus;
    /** NORMAL | OPENING؛ غيابه = الكل. */
    kind?: 'NORMAL' | 'OPENING';
    search?: string;
    dueFrom?: string;
    dueTo?: string;
    sortBy?: 'dueDate' | 'amountDesc' | 'amountAsc' | 'receivedDesc' | 'receivedAsc' | 'openFirst';
    currency?: string;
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
  // كل كلمة يجب أن تطابق أحد الحقول (رقم الشيك، البنك، الأسماء، المبلغ)، مع تجاهل فروق الهمزة والتاء المربوطة.
  for (const word of (filters.search ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 8)) {
    const fields = ['check_no', 'bank_name', 'party_name', 'account_holder_name', 'beneficiary_name']
      .map((c) => `${FOLD_SQL(`COALESCE(${c},'')`)} ILIKE ${FOLD_SQL(`$${p}`)}`);
    conditions.push(`(${fields.join(' OR ')} OR amount::text LIKE replace($${p}, ',', ''))`);
    params.push(`%${word.replace(/[\\%_]/g, '\\$&')}%`);
    p++;
  }
  if (filters.currency) {
    conditions.push(`UPPER(currency_code) = $${p}`);
    params.push(filters.currency.toUpperCase());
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
  // المفتوحة أولاً حسب الأقرب استحقاقاً، والمنتهية (محصّل/مرتجع/ملغى) بعدها
  else if (filters.sortBy === 'openFirst') orderBy = `(status IN ('CLEARED','RETURNED','CANCELLED')) ASC, due_date ASC, created_at ASC`;
  else if (filters.sortBy === 'receivedAsc') orderBy = 'received_date ASC, created_at ASC';

  const pool = getPool();
  const [rows, countRow] = await Promise.all([
    pool.query<CheckRow>(`${CHECK_SELECT} WHERE ${where} ORDER BY ${orderBy}, id LIMIT $${p} OFFSET $${p + 1}`, [...params, pageSize, offset]),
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
 * ما قُيِّد فعلاً لهذا الشيك في سند القبض أو سند الدفع (التظهير): العملة من قيد السند نفسه، والمبلغ من بند الشيك فيه.
 * سند محوَّل للدولار ⇒ المعادل بالدولار، وإلا مبلغ الشيك بعملته. null = لا سند مؤكد مقيَّد له.
 */
async function postedCheckAmount(client: PoolClient, companyId: string, checkId: string, voucherType: 'RECEIPT' | 'PAYMENT'): Promise<PostedCheckAmount | null> {
  const r = (await client.query<{ amount: string; amount_usd: string | null; currency_code: string; ledger_ccy: string | null }>(
    `SELECT vl.amount::text, vl.amount_usd::text, UPPER(v.currency_code) AS currency_code,
            (SELECT MIN(UPPER(l.currency_code)) FROM journal_entries je JOIN journal_lines l ON l.entry_id = je.id AND l.company_id = je.company_id
              WHERE je.company_id = v.company_id AND je.source_type = 'VOUCHER' AND je.source_id = v.id AND je.status = 'POSTED') AS ledger_ccy
       FROM voucher_lines vl
       JOIN vouchers v ON v.id = vl.voucher_id AND v.company_id = vl.company_id
      WHERE vl.check_id = $1 AND vl.company_id = $2 AND v.voucher_type = $3 AND v.status = 'CONFIRMED'
      ORDER BY v.confirmed_at DESC NULLS LAST LIMIT 1`,
    [checkId, companyId, voucherType],
  )).rows[0];
  if (!r?.ledger_ccy) return null;
  return { currency: r.ledger_ccy, amount: Number(r.ledger_ccy === r.currency_code ? r.amount : r.amount_usd) };
}

/** ما دخل البنك فعلاً في قيد تحصيل الشيك (قيود أقدم قد تحمل مبلغاً غير المقبوض). null = لا قيد تحصيل. */
async function depositedCheckAmount(client: PoolClient, companyId: string, checkId: string): Promise<PostedCheckAmount | null> {
  const r = (await client.query<{ debit: string; currency_code: string }>(
    `SELECT l.debit::text, l.currency_code FROM journal_entries je JOIN journal_lines l ON l.entry_id = je.id AND l.company_id = je.company_id
      WHERE je.company_id=$1 AND je.source_type='CHECK_DEPOSIT' AND je.source_id=$2 AND je.status='POSTED' AND l.debit > 0 AND l.cashbox_id IS NOT NULL LIMIT 1`,
    [companyId, checkId])).rows[0];
  return r ? { amount: Number(r.debit), currency: r.currency_code } : null;
}

/** طرفا الشيك المظهَّر كما قُيِّدا: القبض من العميل والتظهير للمستفيد. بلا قيد محفوظ: مبلغ الشيك بعملته. */
async function postedEndorsementAmounts(client: PoolClient, companyId: string, check: CheckRow): Promise<{ received: PostedCheckAmount; endorsed: PostedCheckAmount }> {
  const own = { amount: Number(check.amount), currency: check.currency_code };
  return {
    received: (await postedCheckAmount(client, companyId, check.id, 'RECEIPT')) ?? own,
    endorsed: (await postedCheckAmount(client, companyId, check.id, 'PAYMENT')) ?? own,
  };
}

/** احتساب سعر الصرف والمعادل بالدولار لحركة الشيك دون افتراض سعر 1 عند غيابه. */
async function resolveCheckUsdMetrics(
  client: PoolClient,
  companyId: string,
  currencyCode: string,
  amount: number,
  checkId?: string,
): Promise<{ rate: number; amountUsd: number }> {
  const ccy = String(currencyCode || 'USD').trim().toUpperCase();
  if (ccy === 'USD') return { rate: 1, amountUsd: round2(amount) };
  if (checkId) {
    const r = await client.query<{ rate: string; usd_converted: boolean | null }>(
      `SELECT v.exchange_rate_to_usd::text AS rate, v.usd_converted
         FROM voucher_lines vl
         JOIN vouchers v ON v.id = vl.voucher_id AND v.company_id = vl.company_id
        WHERE vl.check_id = $1 AND vl.company_id = $2 AND v.voucher_type = 'RECEIPT'
        LIMIT 1`,
      [checkId, companyId],
    );
    if (r.rows.length) {
      if (r.rows[0].usd_converted === false) return { rate: 1, amountUsd: 0 };
      const vr = Number(r.rows[0].rate);
      if (Number.isFinite(vr) && vr > 0) return { rate: vr, amountUsd: round2(amount / vr) };
    }
  }
  const fx = await getExchangeRateToUsdTx(client, companyId, ccy);
  if (fx && Number.isFinite(fx) && fx > 0) return { rate: fx, amountUsd: round2(amount / fx) };
  return { rate: 1, amountUsd: 0 };
}

/** استرجاع خزينة الشيكات الفعلية التي استُلِم عليها الشيك بعينه (أو أقرب خزينة شيكات مطابقة للعملة). */
export async function resolveActualChecksCashboxId(
  client: PoolClient,
  companyId: string,
  checkId: string,
  currencyCode: string,
  amount: number,
): Promise<string | null> {
  const fromReceipt = await client.query<{ cashbox_id: string | null }>(
    `SELECT vl.cashbox_id
       FROM checks ch
       JOIN voucher_lines vl ON vl.id = ch.source_voucher_line_id AND vl.company_id = ch.company_id
      WHERE ch.id = $1 AND ch.company_id = $2 AND vl.cashbox_id IS NOT NULL
      LIMIT 1`,
    [checkId, companyId],
  );
  if (fromReceipt.rows[0]?.cashbox_id) return fromReceipt.rows[0].cashbox_id;

  const byCheckLine = await client.query<{ cashbox_id: string | null }>(
    `SELECT vl.cashbox_id
       FROM voucher_lines vl
       JOIN vouchers v ON v.id = vl.voucher_id AND v.company_id = vl.company_id
      WHERE vl.check_id = $1 AND vl.company_id = $2 AND v.voucher_type = 'RECEIPT' AND vl.cashbox_id IS NOT NULL
      ORDER BY vl.created_at ASC
      LIMIT 1`,
    [checkId, companyId],
  );
  if (byCheckLine.rows[0]?.cashbox_id) return byCheckLine.rows[0].cashbox_id;

  const fallback = await client.query<{ id: string }>(
    `SELECT id FROM cashboxes
      WHERE company_id = $1 AND account_kind = 'CHECKS'
      ORDER BY (UPPER(currency_code) = UPPER($2)) DESC, (current_balance >= $3) DESC, created_at ASC
      LIMIT 1`,
    [companyId, currencyCode, amount],
  );
  return fallback.rows[0]?.id ?? null;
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
  const bankBox = await client.query<{ id: string; current_balance: string; currency_code: string; account_kind: string }>(
    `SELECT id, current_balance, currency_code, account_kind FROM cashboxes WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [input.bankCashboxId, input.companyId],
  );
  if (!bankBox.rows.length) fail('الحساب البنكي المحدَّد غير موجود', 'NOT_FOUND');
  if (String(bankBox.rows[0].account_kind || '').toUpperCase() !== 'BANK') {
    fail('إيداع الشيك يتم في حساب بنكي فقط (وليس صندوقاً نقدياً أو خزينة شيكات)', 'VALIDATION');
  }
  if (String(bankBox.rows[0].currency_code).trim().toUpperCase() !== String(check.currency_code).trim().toUpperCase()) {
    fail('عملة الشيك يجب أن تطابق عملة الحساب البنكي المودَع به', 'VALIDATION');
  }
  const amount = Number(check.amount);
  const bankNext = round2(Number(bankBox.rows[0].current_balance) + amount);
  const depositDate = input.depositDate ?? todayYmd();
  const usdMetrics = await resolveCheckUsdMetrics(client, input.companyId, check.currency_code, amount, check.id);
  await client.query(`UPDATE cashboxes SET current_balance=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [input.bankCashboxId, input.companyId, bankNext]);
  await client.query(
    `INSERT INTO cashbox_movements (
       company_id, cashbox_id, movement_no, movement_type, direction, amount, currency_code,
       exchange_rate_to_usd, amount_usd, balance_after, source_type, source_id, source_no, description, created_by_user_id
     ) VALUES ($1,$2,$3,'TRANSFER_IN','IN',$4,$5,$6,$7,$8,'OPENING_CHECK_DEPOSIT',$9,$10,$11,$12)`,
    [input.companyId, input.bankCashboxId, generateDocumentNo('MOV'), amount, check.currency_code, usdMetrics.rate, usdMetrics.amountUsd, bankNext, check.id, check.check_no, `تحصيل شيك افتتاحي ${check.check_no}`, input.userId],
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
    const usdMetrics = await resolveCheckUsdMetrics(client, input.companyId, check.currency_code, amount, check.id);
    await client.query(`UPDATE cashboxes SET current_balance=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [bankBoxId, input.companyId, next]);
    await client.query(
      `INSERT INTO cashbox_movements (
         company_id, cashbox_id, movement_no, movement_type, direction, amount, currency_code,
         exchange_rate_to_usd, amount_usd, balance_after, source_type, source_id, source_no, description, created_by_user_id
       ) VALUES ($1,$2,$3,'ADJUSTMENT','OUT',$4,$5,$6,$7,$8,'OPENING_CHECK_RETURN',$9,$10,$11,$12)`,
      [input.companyId, bankBoxId, generateDocumentNo('MOV'), amount, check.currency_code, usdMetrics.rate, usdMetrics.amountUsd, next, check.id, check.check_no, `ارتجاع شيك افتتاحي ${check.check_no}`, input.userId],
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
  const histId = await insertStatusHistory(client, { checkId: check.id, fromStatus: check.status, toStatus: 'RETURNED', note: input.note ?? 'ارتجاع شيك افتتاحي', userId: input.userId });
  if (check.party_type === 'CUSTOMER' || check.party_type === 'SUPPLIER') {
    await recordPartyAuditEvent(client, {
      companyId: input.companyId, userId: input.userId, partyType: check.party_type, partyId: check.party_id, partyName: check.party_name,
      action: 'CHECK_RETURNED', categoryGroup: 'FINANCIAL', entityType: 'check', entityId: check.id,
      referenceType: 'CHECK', referenceId: check.id, referenceNo: check.check_no, status: 'CANCELLED',
      amount: Number(check.amount), currencyCode: check.currency_code, reason: input.note ?? null,
      description: `ارتجاع شيك افتتاحي رقم ${check.check_no} (${check.amount} ${check.currency_code})`,
      before: { status: check.status }, after: { status: 'RETURNED' }, eventKey: `CHK_HIST:${histId}`,
    });
  }
  return updated.rows[0];
}

/** إيداع شيك بالبنك — تسجيل الإيداع فقط (الحساب البنكي + الحالة «مودَع»).
 * الشيك يبقى «تحت التحصيل»؛ ذمة العميل خُصمت عند الاستلام والتحويل للبنك يتم عند «تأكيد التحصيل» (markCheckCleared). */
export async function depositCheck(
  client: PoolClient,
  input: { companyId: string; checkId: string; bankCashboxId: string; depositDate?: string; userId: string | null },
): Promise<CheckRow> {
  const check = await lockCheck(client, input.companyId, input.checkId);
  if (check.status !== 'RECEIVED') fail('لا يمكن إيداع شيك إلا بحالة «مستلم»', 'INVALID_STATE');
  if (check.check_kind === 'OPENING') return depositOpeningCheck(client, check, input);
  const bankBox = await client.query<{ id: string; currency_code: string; account_kind: string }>(
    `SELECT id, currency_code, account_kind FROM cashboxes WHERE id=$1 AND company_id=$2`, [input.bankCashboxId, input.companyId]);
  if (!bankBox.rows.length) fail('الحساب البنكي المحدَّد غير موجود', 'NOT_FOUND');
  if (String(bankBox.rows[0].account_kind || '').toUpperCase() !== 'BANK') {
    fail('إيداع الشيك يتم في حساب بنكي فقط (وليس صندوقاً نقدياً أو خزينة شيكات)', 'VALIDATION');
  }
  if (String(bankBox.rows[0].currency_code).trim().toUpperCase() !== String(check.currency_code).trim().toUpperCase()) {
    fail('عملة الشيك يجب أن تطابق عملة الحساب البنكي المودَع به', 'VALIDATION');
  }
  const updated = await client.query<CheckRow>(
    `UPDATE checks SET status='DEPOSITED', deposited_to_cashbox_id=$3, updated_at=now() WHERE id=$1 AND company_id=$2
     RETURNING id, check_no, bank_name, account_holder_name, beneficiary_name, party_type, party_id, party_name,
               amount, currency_code, received_date, due_date, image_data, status, needs_review, check_kind, opening_pre_deducted, created_at, updated_at`,
    [check.id, input.companyId, input.bankCashboxId],
  );
  const histId = await insertStatusHistory(client, { checkId: check.id, fromStatus: 'RECEIVED', toStatus: 'DEPOSITED', note: `إيداع بنكي بتاريخ ${input.depositDate ?? todayYmd()} — تحت التحصيل (خُصم العميل عند الاستلام؛ التحويل للبنك يتم عند تأكيد التحصيل)`, userId: input.userId });
  if (check.party_type === 'CUSTOMER' || check.party_type === 'SUPPLIER') {
    await recordPartyAuditEvent(client, {
      companyId: input.companyId, userId: input.userId, partyType: check.party_type, partyId: check.party_id, partyName: check.party_name,
      action: 'CHECK_DEPOSITED', categoryGroup: 'FINANCIAL', entityType: 'check', entityId: check.id,
      referenceType: 'CHECK', referenceId: check.id, referenceNo: check.check_no, status: 'PENDING',
      amount: Number(check.amount), currencyCode: check.currency_code,
      description: `إيداع شيك رقم ${check.check_no} بالبنك (${check.amount} ${check.currency_code})`,
      before: { status: 'RECEIVED' }, after: { status: 'DEPOSITED' }, eventKey: `CHK_HIST:${histId}`,
    });
  }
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
  const amount = Number(check.amount);
  const resolvedChecksBoxId = deducted ? await resolveActualChecksCashboxId(client, companyId, check.id, check.currency_code, amount) : null;
  if (deducted && !resolvedChecksBoxId) fail('لا توجد خزينة شيكات مُعرَّفة بعد — أنشئيها أولاً من شاشة الصناديق', 'VALIDATION');
  const checksBox = deducted
    ? await client.query<{ id: string; current_balance: string }>(`SELECT id, current_balance FROM cashboxes WHERE id=$1 AND company_id=$2 FOR UPDATE`, [resolvedChecksBoxId, companyId])
    : null;
  const bankBox = await client.query<{ id: string; current_balance: string }>(
    `SELECT id, current_balance FROM cashboxes WHERE id=$1 AND company_id=$2 FOR UPDATE`, [bankBoxIdIn, companyId]);
  if (!bankBox.rows.length) fail('الحساب البنكي المودَع به غير موجود', 'NOT_FOUND');
  const checksBoxId = deducted && checksBox?.rows.length ? checksBox.rows[0].id : null;
  const bankBoxId = bankBox.rows[0].id;
  const checksNext = deducted && checksBox?.rows.length ? round2(Number(checksBox.rows[0].current_balance) - amount) : 0;
  const bankNext = round2(Number(bankBox.rows[0].current_balance) + amount);
  const usdMetrics = await resolveCheckUsdMetrics(client, companyId, check.currency_code, amount, check.id);
  if (deducted && checksBoxId) await client.query(`UPDATE cashboxes SET current_balance=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [checksBoxId, companyId, checksNext]);
  await client.query(`UPDATE cashboxes SET current_balance=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [bankBoxId, companyId, bankNext]);
  if (deducted && checksBoxId) await client.query(
    `INSERT INTO cashbox_movements (company_id, cashbox_id, movement_no, movement_type, direction, amount, currency_code, exchange_rate_to_usd, amount_usd, balance_after, source_type, source_id, source_no, description, created_by_user_id)
     VALUES ($1,$2,$3,'TRANSFER_OUT','OUT',$4,$5,$6,$7,$8,'CHECK_DEPOSIT',$9,$10,$11,$12)`,
    [companyId, checksBoxId, generateDocumentNo('MOV'), amount, check.currency_code, usdMetrics.rate, usdMetrics.amountUsd, checksNext, check.id, check.check_no, `تحصيل شيك ${check.check_no}`, userId]);
  await client.query(
    `INSERT INTO cashbox_movements (company_id, cashbox_id, movement_no, movement_type, direction, amount, currency_code, exchange_rate_to_usd, amount_usd, balance_after, source_type, source_id, source_no, description, created_by_user_id)
     VALUES ($1,$2,$3,'TRANSFER_IN','IN',$4,$5,$6,$7,$8,'CHECK_DEPOSIT',$9,$10,$11,$12)`,
    [companyId, bankBoxId, generateDocumentNo('MOV'), amount, check.currency_code, usdMetrics.rate, usdMetrics.amountUsd, bankNext, check.id, check.check_no, `تحصيل شيك ${check.check_no}`, userId]);
  const posted = await postedCheckAmount(client, companyId, check.id, 'RECEIPT');
  await postCheckDepositToGl(client, {
    companyId, checkId: check.id, checkNo: check.check_no, depositDate: collectDate, amountUsd: posted?.amount ?? amount,
    ledgerCurrency: posted?.currency ?? (await checkLedgerCurrency(client, companyId, check.id, check.currency_code)),
    bankCashboxId: bankBoxId, deductedAtReceipt: deducted, partyType: check.party_type, partyId: check.party_id, userId,
  });
}

/** تأكيد التحصيل الفعلي بعد الإيداع — هنا فقط يتحرك الرصيد: خزينة الشيكات → البنك، والقيد (بنك/عميل أو 1104). */
export async function markCheckCleared(
  client: PoolClient,
  input: {
    companyId: string; checkId: string; collectDate?: string; userId: string | null;
    /** تأكيد تحصيل مظهّر لدى المورد: ملاحظة/إثبات اختياريان تُسجَّلان بسجل الشيك. */
    note?: string | null;
    /** عمولة تحصيل بنكي (تُخصم من البنك المودَع به، وتُقيَّد بـ«عمولات تحصيل الشيكات») — منفصلة عن ذمة العميل. */
    collectionFee?: { amount: number; reason?: string | null } | null;
  },
): Promise<CheckRow> {
  const check = await lockCheck(client, input.companyId, input.checkId);
  // شيك مودَع بالبنك، أو شيك مُعطى لمورد (PAID_OUT) يقرر المحاسب إقفاله بعد أن اندفع.
  if (check.status !== 'DEPOSITED' && check.status !== 'PAID_OUT') fail('لا يمكن تأكيد التحصيل إلا لشيك مودَع أو مدفوع به', 'INVALID_STATE');
  if (check.status === 'DEPOSITED' && check.check_kind !== 'OPENING' && !(await isCollectionSettled(client, input.companyId, check.id))) {
    const dep = await client.query<{ deposited_to_cashbox_id: string | null }>(`SELECT deposited_to_cashbox_id FROM checks WHERE id=$1 AND company_id=$2`, [check.id, input.companyId]);
    const bankId = dep.rows[0]?.deposited_to_cashbox_id;
    if (!bankId) fail('تعذّر تحديد الحساب الذي أُودع به الشيك', 'VALIDATION');
    await settleCollection(client, check, bankId, input.collectDate ?? todayYmd(), input.companyId, input.userId);
    if (input.collectionFee && input.collectionFee.amount > 0) {
      await postCollectionFee(client, { companyId: input.companyId, checkId: check.id, checkNo: check.check_no, currency: check.currency_code, amount: input.collectionFee.amount, bankCashboxId: bankId, date: input.collectDate, reason: input.collectionFee.reason ?? null, userId: input.userId });
    }
  }
  if (check.status === 'PAID_OUT' && check.check_kind !== 'OPENING') {
    // تحصيل لدى المورد: يُقفل «شيكات مظهّرة» مقابل 1104 فقط إن كان التظهير مقيَّداً بالحساب الجديد (لا لمس للعميل/المورد: لا خصم مزدوج).
    const viaEndorsed = await client.query(
      `SELECT 1 FROM checks c JOIN voucher_lines vl ON vl.id = c.used_in_voucher_line_id JOIN journal_entries je ON je.company_id = c.company_id AND je.source_type='VOUCHER' AND je.source_id = vl.voucher_id
         JOIN journal_lines l ON l.entry_id = je.id JOIN gl_accounts g ON g.id = l.gl_account_id AND g.system_key='GL_CHECKS_ENDORSED' WHERE c.id=$1 AND c.company_id=$2 LIMIT 1`,
      [check.id, input.companyId]);
    if (viaEndorsed.rows.length) {
      await postEndorsedCheckCollectedToGl(client, { companyId: input.companyId, checkId: check.id, checkNo: check.check_no, collectDate: input.collectDate ?? todayYmd(), ...(await postedEndorsementAmounts(client, input.companyId, check)), userId: input.userId });
    }
  }

  const updated = await client.query<CheckRow>(
    `UPDATE checks SET status='CLEARED', updated_at=now() WHERE id=$1 AND company_id=$2
     RETURNING id, check_no, bank_name, account_holder_name, beneficiary_name, party_type, party_id, party_name,
               amount, currency_code, received_date, due_date, image_data, status, needs_review, check_kind, opening_pre_deducted, created_at, updated_at`,
    [check.id, input.companyId],
  );
  const clearHistId = await insertStatusHistory(client, {
    checkId: check.id, fromStatus: check.status, toStatus: 'CLEARED',
    note: check.status === 'PAID_OUT' ? `تحصيل لدى المورد: اندفع الشيك المظهّر${input.note ? ' — ' + input.note : ''}` : null, userId: input.userId,
  });
  if (check.party_type === 'CUSTOMER' || check.party_type === 'SUPPLIER') {
    await recordPartyAuditEvent(client, {
      companyId: input.companyId, userId: input.userId, partyType: check.party_type, partyId: check.party_id, partyName: check.party_name,
      action: 'CHECK_CLEARED', categoryGroup: 'FINANCIAL', entityType: 'check', entityId: check.id,
      referenceType: 'CHECK', referenceId: check.id, referenceNo: check.check_no, status: 'CONFIRMED',
      amount: Number(check.amount), currencyCode: check.currency_code, reason: input.note ?? null,
      description: `تحصيل شيك رقم ${check.check_no} (${check.amount} ${check.currency_code})`,
      before: { status: check.status }, after: { status: 'CLEARED' }, eventKey: `CHK_HIST:${clearHistId}`,
    });
  }
  return updated.rows[0];
}

/** ارتجاع شيك — من حالة مستلم أو مودَع فقط (لا بعد التحصيل النهائي) — يعيد
 * أثره على ذمة العميل ويُخرجه من خزينة الشيكات/الحساب البنكي حسب حالته الحالية. */
export async function returnCheck(
  client: PoolClient,
  input: {
    companyId: string; checkId: string; note?: string | null; returnDate?: string; userId: string | null;
    /** رسم الارتجاع: القيمة والجهة المتحملة (شركة/عميل/مورد/بلا) والسبب، وحساب الدفع إن لم يكن الشيك مودَعاً ببنك. */
    fee?: { amount: number; bearer: FeeBearer; reason?: string | null; cashboxId?: string | null } | null;
  },
): Promise<CheckRow> {
  const pre = await lockCheck(client, input.companyId, input.checkId);
  const depBox = (await client.query<{ b: string | null }>(`SELECT deposited_to_cashbox_id AS b FROM checks WHERE id=$1 AND company_id=$2`, [input.checkId, input.companyId])).rows[0]?.b ?? null;
  const wasInBank = !!depBox && (pre.status === 'CLEARED' || (pre.status === 'DEPOSITED' && (await isCollectionSettled(client, input.companyId, input.checkId))));
  const result = await returnCheckCore(client, input);
  if (input.fee) {
    const parties = await resolveCheckParties(client, input.companyId, input.checkId);
    await postReturnFee(client, {
      companyId: input.companyId, checkId: input.checkId, checkNo: pre.check_no, currency: pre.currency_code, amount: input.fee.amount, bearer: input.fee.bearer,
      reason: input.fee.reason ?? null, payerCashboxId: input.fee.cashboxId ?? (wasInBank ? depBox : null),
      customerId: parties.customerId, supplierId: parties.payeeType === 'SUPPLIER' ? parties.payeeId : null, date: input.returnDate, userId: input.userId,
    });
  }
  return result;
}

async function returnCheckCore(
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
        ...(await postedEndorsementAmounts(client, input.companyId, check)), customerId: customerId!, payeeType: ep!.party_type as 'SUPPLIER' | 'CUSTOMER',
        payeeId: ep!.party_id!, userId: input.userId,
      });
    }
    const closed = await client.query<CheckRow>(
      `UPDATE checks SET status='RETURNED', needs_review=$3, updated_at=now() WHERE id=$1 AND company_id=$2
       RETURNING id, check_no, bank_name, account_holder_name, beneficiary_name, party_type, party_id, party_name,
                 amount, currency_code, received_date, due_date, image_data, status, needs_review, check_kind, opening_pre_deducted, created_at, updated_at`,
      [check.id, input.companyId, !posted],
    );
    const histId = await insertStatusHistory(client, { checkId: check.id, fromStatus: 'PAID_OUT', toStatus: 'RETURNED', note: input.note ?? (posted ? 'ارتدّ الشيك المظهّر: أُعيدت ذمة العميل والمورد' : 'إقفال: ارتدّ الشيك المُعطى للمستفيد'), userId: input.userId });
    if (check.party_type === 'CUSTOMER' || check.party_type === 'SUPPLIER') {
      await recordPartyAuditEvent(client, {
        companyId: input.companyId, userId: input.userId, partyType: check.party_type, partyId: check.party_id, partyName: check.party_name,
        action: 'CHECK_RETURNED', categoryGroup: 'FINANCIAL', entityType: 'check', entityId: check.id,
        referenceType: 'CHECK', referenceId: check.id, referenceNo: check.check_no, status: 'CANCELLED',
        amount: Number(check.amount), currencyCode: check.currency_code, reason: input.note ?? null,
        description: `ارتجاع شيك مظهّر رقم ${check.check_no} (${check.amount} ${check.currency_code})`,
        before: { status: 'PAID_OUT' }, after: { status: 'RETURNED' }, eventKey: `CHK_HIST:${histId}`,
      });
    }
    if (payeeOk && (ep!.party_type !== check.party_type || ep!.party_id !== check.party_id)) {
      await recordPartyAuditEvent(client, {
        companyId: input.companyId, userId: input.userId, partyType: ep!.party_type as 'CUSTOMER' | 'SUPPLIER', partyId: ep!.party_id,
        action: 'CHECK_RETURNED', categoryGroup: 'FINANCIAL', entityType: 'check', entityId: check.id,
        referenceType: 'CHECK', referenceId: check.id, referenceNo: check.check_no, status: 'CANCELLED',
        amount: Number(check.amount), currencyCode: check.currency_code, reason: input.note ?? null,
        description: `ارتجاع شيك مظهّر رقم ${check.check_no} (${check.amount} ${check.currency_code})`,
        before: { status: 'PAID_OUT' }, after: { status: 'RETURNED' }, eventKey: `CHK_END_RET:${check.id}:${histId}`,
      });
    }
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
    const histId = await insertStatusHistory(client, { checkId: check.id, fromStatus: check.status, toStatus: 'RETURNED', note: input.note ?? 'ارتجاع قبل التحصيل — لم تُخصم قيمته سابقاً فلا أثر محاسبي', userId: input.userId });
    if (check.party_type === 'CUSTOMER' || check.party_type === 'SUPPLIER') {
      await recordPartyAuditEvent(client, {
        companyId: input.companyId, userId: input.userId, partyType: check.party_type, partyId: check.party_id, partyName: check.party_name,
        action: 'CHECK_RETURNED', categoryGroup: 'FINANCIAL', entityType: 'check', entityId: check.id,
        referenceType: 'CHECK', referenceId: check.id, referenceNo: check.check_no, status: 'CANCELLED',
        amount: Number(check.amount), currencyCode: check.currency_code, reason: input.note ?? null,
        description: `ارتجاع شيك رقم ${check.check_no} (${check.amount} ${check.currency_code})`,
        before: { status: check.status }, after: { status: 'RETURNED' }, eventKey: `CHK_HIST:${histId}`,
      });
    }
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
    const resolvedBox = await resolveActualChecksCashboxId(client, input.companyId, check.id, check.currency_code, amount);
    if (!resolvedBox) fail('لا توجد خزينة شيكات مُعرَّفة', 'VALIDATION');
    fromCashboxId = resolvedBox;
  }

  const box = await client.query<{ current_balance: string }>(
    `SELECT current_balance FROM cashboxes WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [fromCashboxId, input.companyId],
  );
  const next = round2(Number(box.rows[0].current_balance) - amount);
  const usdMetrics = await resolveCheckUsdMetrics(client, input.companyId, check.currency_code, amount, check.id);
  await client.query(`UPDATE cashboxes SET current_balance=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [fromCashboxId, input.companyId, next]);

  const movNo = generateDocumentNo('MOV');
  await client.query(
    `INSERT INTO cashbox_movements (
       company_id, cashbox_id, movement_no, movement_type, direction, amount, currency_code,
       exchange_rate_to_usd, amount_usd, balance_after, source_type, source_id, source_no, description, created_by_user_id
     ) VALUES ($1,$2,$3,'ADJUSTMENT','OUT',$4,$5,$6,$7,$8,'CHECK_RETURN',$9,$10,$11,$12)`,
    [input.companyId, fromCashboxId, movNo, amount, check.currency_code, usdMetrics.rate, usdMetrics.amountUsd, next, check.id, check.check_no, `ارتجاع شيك ${check.check_no}`, input.userId],
  );

  const posted = await postedCheckAmount(client, input.companyId, check.id, 'RECEIPT');
  await postCheckReturnToGl(client, {
    companyId: input.companyId,
    checkId: check.id,
    checkNo: check.check_no,
    returnDate,
    amountUsd: posted?.amount ?? amount,
    ledgerCurrency: posted?.currency ?? (await checkLedgerCurrency(client, input.companyId, check.id, check.currency_code)),
    deposited: inBank ? await depositedCheckAmount(client, input.companyId, check.id) : null,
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
  const histId = await insertStatusHistory(client, { checkId: check.id, fromStatus: check.status, toStatus: 'RETURNED', note: input.note ?? null, userId: input.userId });
  if (check.party_type === 'CUSTOMER' || check.party_type === 'SUPPLIER') {
    await recordPartyAuditEvent(client, {
      companyId: input.companyId, userId: input.userId, partyType: check.party_type, partyId: check.party_id, partyName: check.party_name,
      action: 'CHECK_RETURNED', categoryGroup: 'FINANCIAL', entityType: 'check', entityId: check.id,
      referenceType: 'CHECK', referenceId: check.id, referenceNo: check.check_no, status: 'CANCELLED',
      amount: Number(check.amount), currencyCode: check.currency_code, reason: input.note ?? null,
      description: `ارتجاع شيك رقم ${check.check_no} (${check.amount} ${check.currency_code})`,
      before: { status: check.status }, after: { status: 'RETURNED' }, eventKey: `CHK_HIST:${histId}`,
    });
  }
  return updated.rows[0];
}

/** صورة الشيك (base64 data URL) — تُجلب منفصلة لتخفيف القوائم. */
/** تعديل «اسم المستفيد» فقط (بيانات وصفية): لا يمسّ الحالة ولا المبلغ ولا القيود. يُسجَّل بسجل التدقيق. */
export async function updateCheckBeneficiary(companyId: string, userId: string, checkId: string, beneficiaryName: string | null): Promise<{ id: string; beneficiary_name: string | null }> {
  const name = beneficiaryName?.trim() ? beneficiaryName.trim().slice(0, 120) : null;
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const cur = (await client.query<{ check_no: string; beneficiary_name: string | null; party_type: string | null; party_id: string | null; party_name: string | null; amount: string; currency_code: string }>(
      'SELECT check_no, beneficiary_name, party_type, party_id, party_name, amount, currency_code FROM checks WHERE id=$1 AND company_id=$2 FOR UPDATE',
      [checkId, companyId],
    )).rows[0];
    if (!cur) throw Object.assign(new Error('الشيك غير موجود'), { code: 'NOT_FOUND' });
    if ((cur.beneficiary_name ?? null) !== name) {
      await client.query('UPDATE checks SET beneficiary_name=$3, updated_at=now() WHERE id=$1 AND company_id=$2', [checkId, companyId, name]);
      if (cur.party_type === 'CUSTOMER' || cur.party_type === 'SUPPLIER') {
        await recordPartyAuditEvent(client, {
          companyId,
          userId,
          partyType: cur.party_type,
          partyId: cur.party_id,
          partyName: cur.party_name,
          action: 'CHECK_BENEFICIARY_EDITED',
          categoryGroup: 'ADMIN',
          entityType: 'check',
          entityId: checkId,
          referenceType: 'CHECK',
          referenceId: checkId,
          referenceNo: cur.check_no,
          status: 'ACTIVE',
          amount: Number(cur.amount),
          currencyCode: cur.currency_code,
          description: `تعديل اسم المستفيد للشيك رقم ${cur.check_no}`,
          before: { beneficiaryName: cur.beneficiary_name },
          after: { beneficiaryName: name },
          extra: { checkNo: cur.check_no },
        });
      } else {
        const { insertAuditLog } = await import('./auditLogService.js');
        await insertAuditLog(client, { companyId, userId, action: 'CHECK_BENEFICIARY_EDITED', entityType: 'check', entityId: checkId, details: { checkNo: cur.check_no, before: { beneficiaryName: cur.beneficiary_name }, after: { beneficiaryName: name } } });
      }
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
