import type { PoolClient } from 'pg';
import { assertFreshVersion } from './realtimeSync.js';
import { insertAuditLog } from './auditLogService.js';
import { lockVoucherAccounts, lockVoucherParty } from './voucherBalanceSnapshot.js';
import { generateDocumentNo, generateSequentialDocumentNo } from '../utils/documentNumbers.js';
import { insertPartyActivityLog } from './partyActivityLogService.js';
import { recordPartyAuditEvent } from './partyAuditLogService.js';
import { postVoucherToGl, reverseVoucherGl } from './glPostingService.js';

const EPS = 1e-4;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function computeUsd(amountOriginal: number, exchangeRateToUsd: number): number {
  if (!Number.isFinite(amountOriginal) || !Number.isFinite(exchangeRateToUsd) || exchangeRateToUsd <= 0) return 0;
  return round2(amountOriginal / exchangeRateToUsd);
}

/** يقرأ بنود السند المقسَّم (voucher_lines) إن وُجدت — مصفوفة فارغة لسند أحادي
 * الخزينة القديم (لا صفوف له أصلاً)، فيعود applyVoucherConfirmation/Cancellation
 * لسلوكهما الافتراضي بناءً على الحقول القديمة بالضبط. */
export async function loadVoucherConfirmationLines(
  client: PoolClient,
  companyId: string,
  voucherId: string,
): Promise<VoucherConfirmationLine[]> {
  const rows = await client.query<{
    id: string;
    cashbox_id: string;
    amount: string;
    currency_code: string;
    exchange_rate_to_usd: string | null;
    amount_usd: string | null;
    check_id: string | null;
    usd_converted: boolean;
  }>(
    `SELECT l.id, l.cashbox_id, l.amount, l.currency_code, l.exchange_rate_to_usd, l.amount_usd, l.check_id, v.usd_converted
     FROM voucher_lines l JOIN vouchers v ON v.id = l.voucher_id AND v.company_id = l.company_id
     WHERE l.company_id=$1 AND l.voucher_id=$2 ORDER BY l.sort_order ASC, l.created_at ASC`,
    [companyId, voucherId],
  );
  return rows.rows.map((r) => ({
    lineId: r.id,
    cashboxId: r.cashbox_id,
    amount: Number(r.amount),
    currencyCode: String(r.currency_code || 'USD').trim().toUpperCase(),
    exchangeRateToUsd: Number(r.exchange_rate_to_usd ?? 1) > 0 ? Number(r.exchange_rate_to_usd ?? 1) : 1,
    amountUsd: r.usd_converted === false ? 0 : Number(r.amount_usd ?? 0) || computeUsd(Number(r.amount), Number(r.exchange_rate_to_usd ?? 1) || 1),
    checkId: r.check_id,
  }));
}

export async function insertDraftVoucher(
  client: PoolClient,
  input: {
    companyId: string;
    userId: string | null;
    voucherType: 'RECEIPT' | 'PAYMENT';
    voucherDate: string;
    cashboxId: string;
    partyType: 'CUSTOMER' | 'SUPPLIER' | 'EMPLOYEE' | 'OTHER' | null;
    partyId: string | null;
    partyName: string;
    amount: number;
    currencyCode: string;
    exchangeRateToUsd: number;
    amountUsd: number;
    /** false = بلا سعر صرف (يُسجَّل بعملته فقط). */
    usdConverted?: boolean;
    description: string | null;
    notes: string | null;
    referenceDocumentType?: string | null;
    referenceDocumentNo?: string | null;
  },
): Promise<{ id: string; voucherNo: string }> {
  const voucherNo = await generateSequentialDocumentNo(
    client,
    input.companyId,
    input.voucherType === 'RECEIPT' ? 'RECEIPT_VOUCHER' : 'PAYMENT_VOUCHER',
  );
  const vd = input.voucherDate.slice(0, 10);
  const row = await client.query<{ id: string; voucher_no: string }>(
    `INSERT INTO vouchers (
       company_id, voucher_no, voucher_type, voucher_date, cashbox_id, party_type, party_id, party_name,
       amount, currency_code, exchange_rate_to_usd, amount_usd, payment_method, status, description, notes,
       reference_document_type, reference_document_no, created_by_user_id, usd_converted
     ) VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,$9,$10,$11,$12,'CASH','DRAFT',$13,$14,$15,$16,$17,$18)
     RETURNING id, voucher_no`,
    [
      input.companyId,
      voucherNo,
      input.voucherType,
      vd,
      input.cashboxId,
      input.partyType,
      input.partyId,
      input.partyName.trim(),
      input.amount,
      input.currencyCode,
      input.exchangeRateToUsd,
      input.amountUsd,
      input.description ?? null,
      input.notes ?? null,
      input.referenceDocumentType?.trim() || null,
      input.referenceDocumentNo?.trim() || null,
      input.userId,
      input.usdConverted !== false,
    ],
  );
  return { id: row.rows[0].id, voucherNo: row.rows[0].voucher_no };
}

export type VoucherConfirmationLine = {
  /** معرّف صف voucher_lines نفسه — فارغ لسند أحادي الخزينة القديم بلا بنود. */
  lineId?: string;
  cashboxId: string;
  amount: number;
  currencyCode: string;
  exchangeRateToUsd: number;
  amountUsd: number;
  /** دفع بشيك مستلَم سابقاً — المستدعي (route) يتولى تحديث حالة الشيك نفسه. */
  checkId?: string | null;
};

/** تُسجِّل حركة خزينة واحدة + تحديث رصيد لحساب خزينة واحد — منطق مشترك بين
 * السند القديم (بند واحد ضمني) والسند المقسَّم على عدة بنود (كل بند يستدعيها). */
async function applyOneCashboxLine(
  client: PoolClient,
  input: {
    companyId: string;
    voucherId: string;
    voucherNo: string;
    voucherType: 'RECEIPT' | 'PAYMENT';
    line: VoucherConfirmationLine;
    description: string | null;
    userId: string | null;
  },
): Promise<void> {
  const movementNo = generateDocumentNo('MOV');
  const isReceipt = input.voucherType === 'RECEIPT';
  const direction = isReceipt ? 'IN' : 'OUT';
  const movementType = isReceipt ? 'RECEIPT' : 'PAYMENT';
  const { cashboxId, amount, currencyCode, exchangeRateToUsd, amountUsd } = input.line;

  const box = await client.query<{ current_balance: string; currency_code: string }>(
    `SELECT current_balance, currency_code FROM cashboxes WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [cashboxId, input.companyId],
  );
  if (!box.rows.length) throw Object.assign(new Error('الصندوق غير موجود'), { code: 'NOT_FOUND' });
  const boxCurrency = String(box.rows[0].currency_code || 'USD').trim().toUpperCase();
  if (boxCurrency !== String(currencyCode || 'USD').trim().toUpperCase()) {
    throw Object.assign(new Error('عملة السند يجب أن تطابق عملة الصندوق المحدد'), { code: 'VALIDATION' });
  }

  const prev = Number(box.rows[0].current_balance);
  const next = isReceipt ? prev + amount : prev - amount;
  if (!isReceipt && next < -EPS) {
    throw Object.assign(new Error('الرصيد غير كافٍ في الصندوق'), { code: 'VALIDATION' });
  }

  await client.query(
    `INSERT INTO cashbox_movements (
       company_id, cashbox_id, movement_no, movement_type, direction, amount,
       currency_code, exchange_rate_to_usd, amount_usd, balance_after,
       source_type, source_id, source_no, description, created_by_user_id
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
    [
      input.companyId,
      cashboxId,
      movementNo,
      movementType,
      direction,
      amount,
      currencyCode,
      exchangeRateToUsd,
      amountUsd,
      next,
      'VOUCHER',
      input.voucherId,
      input.voucherNo,
      input.description ?? (isReceipt ? `قبض — ${input.voucherNo}` : `صرف — ${input.voucherNo}`),
      input.userId,
    ],
  );

  await client.query(
    `UPDATE cashboxes SET current_balance=$3, updated_at=now() WHERE id=$1 AND company_id=$2`,
    [cashboxId, input.companyId, next],
  );
}

export async function applyVoucherConfirmation(
  client: PoolClient,
  input: {
    companyId: string;
    voucherId: string;
    voucherNo: string;
    voucherDate: string;
    voucherType: 'RECEIPT' | 'PAYMENT';
    amount: number;
    currencyCode: string;
    exchangeRateToUsd: number;
    amountUsd: number;
    /** false = سند بلا سعر صرف: يُرحَّل القيد بعملة السند دون أي معادل دولار. */
    usdConverted?: boolean;
    cashboxId: string;
    partyType: string | null;
    partyId: string | null;
    partyName: string;
    description: string | null;
    userId: string | null;
    /** سند مقسَّم على أكثر من حساب/وسيلة — عند تمريرها، تُعتمَد بدل
     * cashboxId/amount أعلاه (يبقيان لتوافق النداءات القديمة فقط). غير
     * مُمرَّرة أو فارغة = بالضبط نفس سلوك السند أحادي الخزينة كما كان دائماً. */
    lines?: VoucherConfirmationLine[];
  },
): Promise<void> {
  const lines: VoucherConfirmationLine[] =
    input.lines && input.lines.length > 0
      ? input.lines
      : [
          {
            cashboxId: input.cashboxId,
            amount: input.amount,
            currencyCode: input.currencyCode,
            exchangeRateToUsd: input.exchangeRateToUsd,
            amountUsd: input.amountUsd,
          },
        ];

  for (const line of lines) {
    await applyOneCashboxLine(client, {
      companyId: input.companyId,
      voucherId: input.voucherId,
      voucherNo: input.voucherNo,
      voucherType: input.voucherType,
      line,
      description: input.description,
      userId: input.userId,
    });
  }

  if (input.partyType === 'CUSTOMER' || input.partyType === 'SUPPLIER') {
    const partyLogId = await insertPartyActivityLog(client, {
      companyId: input.companyId,
      partyType: input.partyType,
      partyId: input.partyId,
      partyName: input.partyName,
      activityType: 'PAYMENT',
      description: `${input.voucherType === 'RECEIPT' ? 'سند قبض' : 'سند صرف'} مؤكد ${input.voucherNo}`,
      userId: input.userId,
      referenceType: 'VOUCHER',
      referenceId: input.voucherId,
      referenceNo: input.voucherNo,
      amount: input.amount,
      currencyCode: input.currencyCode,
    });
    const signedDelta =
      input.voucherType === 'RECEIPT'
        ? (input.partyType === 'CUSTOMER' ? -input.amount : input.amount)
        : (input.partyType === 'CUSTOMER' ? input.amount : -input.amount);
    await recordPartyAuditEvent(client, {
      companyId: input.companyId,
      userId: input.userId,
      approvedByUserId: input.userId,
      partyType: input.partyType,
      partyId: input.partyId,
      partyName: input.partyName,
      action: 'VOUCHER_CONFIRMED',
      categoryGroup: 'FINANCIAL',
      entityType: 'voucher',
      entityId: input.voucherId,
      referenceType: 'VOUCHER',
      referenceId: input.voucherId,
      referenceNo: input.voucherNo,
      status: 'CONFIRMED',
      amount: input.amount,
      currencyCode: input.currencyCode,
      financialDelta: signedDelta,
      description: `${input.voucherType === 'RECEIPT' ? 'اعتماد سند قبض' : 'اعتماد سند صرف'} رقم ${input.voucherNo} — ${input.amount} ${input.currencyCode}`,
      before: { status: 'DRAFT' },
      after: { status: 'CONFIRMED', amount: input.amount, currencyCode: input.currencyCode },
      eventKey: `VC_CF:${input.voucherId}`,
      partyLogId,
    });
  }

  await postVoucherToGl(client, {
    companyId: input.companyId,
    voucherId: input.voucherId,
    voucherNo: input.voucherNo,
    voucherDate: input.voucherDate,
    voucherType: input.voucherType,
    currencyCode: input.currencyCode,
    ledgerCurrency: input.usdConverted === false ? String(input.currencyCode).trim().toUpperCase() : undefined,
    cashboxLines: lines.map((l) => ({ cashboxId: l.cashboxId, amountUsd: input.usdConverted === false ? l.amount : l.amountUsd, endorsedCheque: input.voucherType === 'PAYMENT' && !!l.checkId })),
    partyType: input.partyType,
    partyId: input.partyId,
    description: input.description,
    userId: input.userId,
  });
}

async function reverseOneCashboxLine(
  client: PoolClient,
  input: {
    companyId: string;
    voucherId: string;
    voucherNo: string;
    voucherType: 'RECEIPT' | 'PAYMENT';
    line: VoucherConfirmationLine;
    userId: string | null;
  },
): Promise<void> {
  const movementNo = generateDocumentNo('MOV');
  const wasReceipt = input.voucherType === 'RECEIPT';
  const reversalDirection = wasReceipt ? 'OUT' : 'IN';
  const { cashboxId, amount, currencyCode, exchangeRateToUsd, amountUsd } = input.line;

  const box = await client.query<{ current_balance: string; currency_code: string }>(
    `SELECT current_balance, currency_code FROM cashboxes WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [cashboxId, input.companyId],
  );
  if (!box.rows.length) throw Object.assign(new Error('الصندوق غير موجود'), { code: 'NOT_FOUND' });
  const boxCurrency = String(box.rows[0].currency_code || 'USD').trim().toUpperCase();
  if (boxCurrency !== String(currencyCode || 'USD').trim().toUpperCase()) {
    throw Object.assign(new Error('عملة السند يجب أن تطابق عملة الصندوق المحدد'), { code: 'VALIDATION' });
  }

  const prev = Number(box.rows[0].current_balance);
  const next = wasReceipt ? prev - amount : prev + amount;

  await client.query(
    `INSERT INTO cashbox_movements (
       company_id, cashbox_id, movement_no, movement_type, direction, amount,
       currency_code, exchange_rate_to_usd, amount_usd, balance_after,
       source_type, source_id, source_no, description, created_by_user_id
     ) VALUES ($1,$2,$3,'ADJUSTMENT',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
    [
      input.companyId,
      cashboxId,
      movementNo,
      reversalDirection,
      amount,
      currencyCode,
      exchangeRateToUsd,
      amountUsd,
      next,
      'VOUCHER_CANCEL',
      input.voucherId,
      input.voucherNo,
      `عكس سند ملغى ${input.voucherNo}`,
      input.userId,
    ],
  );

  await client.query(
    `UPDATE cashboxes SET current_balance=$3, updated_at=now() WHERE id=$1 AND company_id=$2`,
    [cashboxId, input.companyId, next],
  );
}

export async function applyVoucherCancellation(
  client: PoolClient,
  input: {
    companyId: string;
    voucherId: string;
    voucherNo: string;
    voucherType: 'RECEIPT' | 'PAYMENT';
    amount: number;
    currencyCode: string;
    exchangeRateToUsd: number;
    amountUsd: number;
    cashboxId: string;
    userId: string | null;
    /** نفس بنود التأكيد الأصلية — لعكس حركة كل حساب على حدة. غير مُمرَّرة =
     * سند أحادي الخزينة كالسابق تماماً. */
    lines?: VoucherConfirmationLine[];
  },
): Promise<void> {
  await reverseVoucherGl(client, {
    companyId: input.companyId,
    voucherId: input.voucherId,
    voucherNo: input.voucherNo,
    userId: input.userId,
  });

  const lines: VoucherConfirmationLine[] =
    input.lines && input.lines.length > 0
      ? input.lines
      : [
          {
            cashboxId: input.cashboxId,
            amount: input.amount,
            currencyCode: input.currencyCode,
            exchangeRateToUsd: input.exchangeRateToUsd,
            amountUsd: input.amountUsd,
          },
        ];

  for (const line of lines) {
    await reverseOneCashboxLine(client, {
      companyId: input.companyId,
      voucherId: input.voucherId,
      voucherNo: input.voucherNo,
      voucherType: input.voucherType,
      line,
      userId: input.userId,
    });
  }
}

/** Cancel a confirmed voucher (GL + cashbox reversal) and mark it CANCELLED. No-op if already cancelled. */
const CHECK_STATUS_TEXT: Record<string, string> = {
  RECEIVED: 'مستلم وغير محصّل', DEPOSITED: 'مودَع — تحت التحصيل', CLEARED: 'محصّل', RETURNED: 'مرتجع', PAID_OUT: 'مسلّم للمورد', CANCELLED: 'ملغى',
};

/**
 * C-074: سند دفع بشيك لا يُلغى إلا والشيك ما زال مسلّماً بهذا السند نفسه. بعد ارتجاعه أو تحصيله
 * عُكس أثره من خزينة الشيكات، فالإلغاء يعيده إلى الخزينة ويدفع ذمة المورد مرة ثانية.
 */
export async function findMovedPaymentCheck(client: Pick<PoolClient, 'query'>, companyId: string, voucherId: string, lock: boolean): Promise<{ checkId: string; message: string } | null> {
  const checks = await client.query<{ id: string; check_no: string; status: string; ours: boolean }>(
    `SELECT k.id, k.check_no, k.status, (k.used_in_voucher_line_id IS NOT DISTINCT FROM vl.id) AS ours
       FROM voucher_lines vl JOIN checks k ON k.id = vl.check_id AND k.company_id = vl.company_id
      WHERE vl.company_id=$1 AND vl.voucher_id=$2 ORDER BY k.id${lock ? ' FOR UPDATE OF k' : ''}`,
    [companyId, voucherId],
  );
  const moved = checks.rows.find((c) => c.status !== 'PAID_OUT' || !c.ours);
  return moved ? { checkId: moved.id, message: `لا يمكن إلغاء السند: الشيك ${moved.check_no} حالته ${CHECK_STATUS_TEXT[moved.status] ?? moved.status}. عالجه من خزينة الشيكات` } : null;
}

export async function assertPaymentChecksStillOut(client: PoolClient, companyId: string, voucherId: string): Promise<void> {
  const moved = await findMovedPaymentCheck(client, companyId, voucherId, true);
  if (moved) throw Object.assign(new Error(moved.message), { code: 'INVALID_STATE' });
}

export async function cancelConfirmedVoucher(
  client: PoolClient,
  input: {
    companyId: string;
    voucherId: string;
    userId: string | null;
    /** سبب الإلغاء في السجل: المستند الأصلي الذي أُلغي (C-078). */
    reason: string;
    allowEmployeeAdvance?: boolean;
  },
): Promise<void> {
  const v = await client.query(
    `SELECT * FROM vouchers WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [input.voucherId, input.companyId],
  );
  if (!v.rows.length) return;
  const row = v.rows[0];
  await assertFreshVersion(client, 'vouchers', input.companyId, input.voucherId, row.row_version);
  if (row.status === 'CANCELLED') return;
  if (row.reference_document_type === 'EMPLOYEE_ADVANCE' && !input.allowEmployeeAdvance) {
    throw Object.assign(new Error('هذا سند سلفة موظف: ألغِ صرفه من شاشة السلف'), {
      code: 'INVALID_STATE',
      statusCode: 409,
    });
  }
  await lockVoucherParty(client, input.companyId, row.party_type, row.party_id);
  if (row.status === 'CONFIRMED' && row.voucher_type === 'PAYMENT') await assertPaymentChecksStillOut(client, input.companyId, input.voucherId);

  const existingLines = row.status === 'CONFIRMED'
    ? await loadVoucherConfirmationLines(client, input.companyId, input.voucherId)
    : [];
  if (row.status === 'CONFIRMED' && (row.cashbox_id || existingLines.length > 0)) {
    await lockVoucherAccounts(client, input.companyId, [], [row.cashbox_id, ...existingLines.map((l) => l.cashboxId)]);
    await applyVoucherCancellation(client, {
      companyId: input.companyId,
      voucherId: input.voucherId,
      voucherNo: row.voucher_no,
      voucherType: row.voucher_type,
      amount: Number(row.amount),
      currencyCode: String(row.currency_code || 'USD').trim().toUpperCase(),
      exchangeRateToUsd: Number(row.exchange_rate_to_usd ?? 1) > 0 ? Number(row.exchange_rate_to_usd ?? 1) : 1,
      amountUsd:
        row.usd_converted === false ? 0 : Number(row.amount_usd ?? 0) ||
        computeUsd(Number(row.amount), Number(row.exchange_rate_to_usd ?? 1) || 1),
      cashboxId: row.cashbox_id,
      userId: input.userId,
      lines: existingLines,
    });
  }

  await client.query(
    `UPDATE vouchers SET status='CANCELLED', cancelled_at=now(), updated_at=now() WHERE id=$1 AND company_id=$2`,
    [input.voucherId, input.companyId],
  );
  if (row.party_type === 'CUSTOMER' || row.party_type === 'SUPPLIER') {
    await recordPartyAuditEvent(client, {
      companyId: input.companyId,
      userId: input.userId,
      partyType: row.party_type,
      partyId: row.party_id ?? null,
      partyName: row.party_name,
      action: 'VOUCHER_CANCELLED',
      categoryGroup: 'FINANCIAL',
      entityType: 'voucher',
      entityId: input.voucherId,
      referenceType: 'VOUCHER',
      referenceId: input.voucherId,
      referenceNo: row.voucher_no,
      status: 'CANCELLED',
      amount: Number(row.amount),
      currencyCode: String(row.currency_code || 'USD').trim().toUpperCase(),
      description: `إلغاء سند ${row.voucher_type === 'RECEIPT' ? 'قبض' : 'صرف'} رقم ${row.voucher_no}`,
      reason: input.reason,
      before: { status: row.status, amount: Number(row.amount), currencyCode: row.currency_code },
      after: { status: 'CANCELLED' },
      eventKey: `VC_CA:${input.voucherId}`,
    });
  } else {
    await insertAuditLog(client, {
      companyId: input.companyId, userId: input.userId, action: 'VOUCHER_CANCELLED', entityType: 'voucher', entityId: input.voucherId,
      details: { voucherNo: row.voucher_no, amount: Number(row.amount), currencyCode: String(row.currency_code || 'USD').trim().toUpperCase(), wasStatus: row.status, reason: input.reason },
    });
  }
}
