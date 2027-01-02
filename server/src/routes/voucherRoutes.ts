import { createHash } from 'node:crypto';
import type { FastifyPluginAsync } from 'fastify';
import type { PoolClient } from 'pg';
import { assertFreshVersion } from '../services/realtimeSync.js';
import { z } from 'zod';
import {validateCustomerOrderVoucherLink} from '../services/customerOrderVoucherLink.js';
import { getPool } from '../db/pool.js';
import { authenticateRequest, canSeeCustomerFinance, canSeeFinance } from '../middleware/auth.js';
import { assertVoucherUsableAccount } from '../services/glAccountManagementService.js';
import { insertAuditLog } from '../services/auditLogService.js';
import { AUDIT_ACTION_LABELS, getAuditTrail } from '../services/auditTrailService.js';
import { recordPartyAuditEvent } from '../services/partyAuditLogService.js';
import { sendError } from '../middleware/errorHandler.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { generateSequentialDocumentNo } from '../utils/documentNumbers.js';
import {
  applyVoucherCancellation,
  applyVoucherConfirmation,
  loadVoucherConfirmationLines,
} from '../services/voucherCashboxService.js';
import {
  applyPurchaseInvoicePaymentOnVoucherConfirm,
  validatePurchaseInvoicePaymentVoucher,
} from '../services/purchaseInvoiceService.js';
import {
  applySaleInvoiceReceiptOnVoucherConfirm,
  validateSaleInvoiceReceiptVoucher,
} from '../services/salesInvoiceService.js';
import { assertNoCheckOnInvoiceLink, listOpenPartyInvoices, lockInvoiceBeforeVoucher, releaseInvoicePaymentOnVoucherCancel } from '../services/voucherInvoiceLink.js';
import { lockVoucherAccounts, lockVoucherParty, saveVoucherBalanceSnapshot, voucherPartyBalance } from '../services/voucherBalanceSnapshot.js';
import { MIN_CANCEL_REASON, checkVoucherCancel, previewVoucherCancel } from '../services/voucherCancelService.js';
import { getExchangeRateToUsdTx } from '../services/exchangeRateService.js';
import { createCheck, resolveActualChecksCashboxId } from '../services/checksService.js';
import {
  VOUCHER_PURPOSES,
  mergeVoucherDescription,
  type VoucherPurpose,
} from '../utils/voucherPurpose.js';
import { todayYmd } from '../utils/businessDate.js';
import { assertVoucherPartyAndCashboxes } from '../services/voucherBranchGuard.js';
import { assertActivePartnerForVoucher } from '../services/partnerAccountsService.js';
import { effectiveConvertToUsd } from '../services/nativeLedgerPolicy.js';
import {
  acquireClientRequestLock,
  assertMatchingClientRequestHash,
  computeClientRequestHash,
} from '../utils/clientRequestIdempotency.js';

const partyTypeSchema = z.enum(['CUSTOMER', 'SUPPLIER', 'EMPLOYEE', 'OTHER', 'PARTNER', 'GL_ACCOUNT']).optional().nullable();

/** طرف «حساب محاسبي»: المدير؛ بوضع «مخصّص» من مُنح «استخدام الحسابات المباشرة»؛ وبالدور المحاسب والمدير التشغيلي. */
function canUseDirectAccounts(user: { role?: string; customPerms?: boolean; matrix?: string[] } | undefined): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.customPerms) return (user.matrix ?? []).includes('p:finance.direct_accounts.create');
  return user.role === 'accountant' || user.role === 'manager';
}
/** مبالغ الطرف لمن يرى ماليته فقط؛ وما ليس عميلاً ولا مورداً لا رصيد له هنا. */
function seesPartyMoney(user: Parameters<typeof canSeeCustomerFinance>[0], partyType: string | null | undefined): boolean {
  return partyType === 'CUSTOMER' ? canSeeCustomerFinance(user) : partyType === 'SUPPLIER' ? canSeeFinance(user, 'suppliers') : false;
}
const paymentMethodSchema = z.enum(['CASH', 'BANK', 'TRANSFER', 'OTHER']);
const purposeSchema = z.enum(VOUCHER_PURPOSES).default('INVOICE_PAYMENT');

/** بند تقسيم السند على أكثر من حساب/وسيلة — اختياري بالكامل. عند إرساله، يجب
 * أن يساوي مجموع مبالغه إجمالي السند (amount) تماماً، وإلا يُرفَض الحفظ. */
const voucherLineSchema = z.object({
  /** اختياري لبند الشيك الجديد: يُحدَّد خزينة الشيكات بعملة السند تلقائياً (تُنشأ إن لم توجد). */
  cashboxId: z.string().uuid().optional().nullable(),
  paymentMethod: z.enum(['CASH', 'BANK', 'WALLET', 'CHECK']).default('CASH'),
  amount: z.coerce.number().positive(),
  transactionRef: z.string().optional().nullable(),
  transactionDate: z.string().optional().nullable(),
  attachmentImage: z.string().optional().nullable(),
  /** قناة الدفع للعرض والبحث فقط: إنستا باي على حساب بنكي أو محفظة. */
  channel: z.enum(['INSTAPAY']).optional().nullable(),
  /** تعديل مسودة: البند القديم الذي تبقى صورة شيكه كما هي (GET لا يرسل الصورة). */
  keepCheckImageFromLineId: z.string().uuid().optional().nullable(),
  /** الدفع بشيك مستلَم سابقاً من خزينة الشيكات — سند دفع فقط. cashboxId يبقى
   * خزينة الشيكات (account_kind='CHECKS') كأي بند آخر؛ هذا الحقل يربط الشيك
   * الفعلي المُصروف به لتحديث حالته لاحقاً عند التأكيد. */
  checkId: z.string().uuid().optional().nullable(),
  /** شيك جديد يُستلَم داخل سند القبض (ملاحظة بشير): يُنشأ سجله عند التأكيد ويدخل خزينة الشيكات بحالة «مستلم». */
  checkDetails: z.object({
    checkNo: z.string().trim().min(1, 'رقم الشيك مطلوب').max(60),
    bankName: z.string().trim().min(1, 'اسم البنك مطلوب').max(120),
    accountHolderName: z.string().trim().max(120).optional().nullable(),
    beneficiaryName: z.string().trim().max(120).optional().nullable(),
    dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'تاريخ استحقاق الشيك غير صالح'),
    imageData: z.string().max(900_000, 'صورة الشيك كبيرة جداً').optional().nullable(),
  }).optional().nullable(),
});

const createBody = z.object({
  clientRequestId: z.string().uuid('معرّف الطلب غير صالح').toLowerCase().optional().nullable(),
  voucherType: z.enum(['RECEIPT', 'PAYMENT']),
  voucherDate: z.string().optional(),
  cashboxId: z.string().uuid().optional().nullable(),
  partyType: partyTypeSchema,
  partyId: z.string().uuid().optional().nullable(),
  partyName: z.string().min(1, 'اسم الجهة مطلوب'),
  amount: z.coerce.number().positive(),
  currencyCode: z.string().min(1).default('USD'),
  exchangeRateToUsd: z.coerce.number().optional(),
  /** false (مع عملة غير الدولار) = تسجيل بالعملة فقط بلا معادل دولار. الافتراضي true للتوافق. */
  convertToUsd: z.boolean().optional(),
  amountUsd: z.coerce.number().optional(),
  /** تحويل اختياري للعرض: مكافئ المبلغ بعملة أخرى بسعر محدد (لا يغيّر الأرصدة). */
  convertToCurrencyCode: z.string().trim().min(1).max(10).optional().nullable(),
  convertRate: z.coerce.number().positive().optional().nullable(),
  paymentMethod: paymentMethodSchema.default('CASH'),
  purpose: purposeSchema,
  description: z.string().optional().nullable(),
  notes: z.string().optional().nullable(),
  referenceDocumentType: z.string().optional().nullable(),
  referenceDocumentNo: z.string().optional().nullable(),
  /** السند الملغى الذي يصححه هذا السند (عند الإنشاء فقط). */
  correctsVoucherId: z.string().uuid().optional().nullable(),
  lines: z.array(voucherLineSchema).optional(),
});

const updateBody = createBody;
const LINE_SUM_EPS = 0.01;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function conversionOf(d: { amount: number; currencyCode?: string; convertToCurrencyCode?: string | null; convertRate?: number | null }) {
  const code = d.convertToCurrencyCode?.trim().toUpperCase() || null;
  const rate = d.convertRate ?? null;
  if (!code || !rate || code === (d.currencyCode ?? '').toUpperCase()) return { code: null, rate: null, amount: null };
  return { code, rate, amount: round2(d.amount * rate) };
}

/** يحدد سعر الصرف وهل يُحوَّل للدولار: بلا تحويل = تسجيل بالعملة فقط ولا يُفترض سعر 1. */
async function resolveVoucherRate(
  client: import('pg').PoolClient,
  companyId: string,
  currencyCode: string,
  d: { exchangeRateToUsd?: number; convertToUsd?: boolean },
): Promise<{ rate: number; usdConverted: boolean }> {
  const convertFlag = await effectiveConvertToUsd(client, companyId, currencyCode, d.convertToUsd);
  if (currencyCode !== 'USD' && convertFlag === false) return { rate: 1, usdConverted: false };
  let rate = d.exchangeRateToUsd != null ? Number(d.exchangeRateToUsd) : NaN;
  if (!Number.isFinite(rate) || rate <= 0) {
    if (currencyCode === 'USD') rate = 1;
    else rate = (await getExchangeRateToUsdTx(client, companyId, currencyCode)) ?? NaN;
  }
  if (!Number.isFinite(rate) || rate <= 0) {
    throw Object.assign(new Error('لا يمكن تنفيذ العملية بدون سعر صرف'), { code: 'VALIDATION' });
  }
  return { rate: currencyCode === 'USD' ? 1 : rate, usdConverted: true };
}

function computeUsd(amountOriginal: number, exchangeRateToUsd: number): number {
  if (!Number.isFinite(amountOriginal) || !Number.isFinite(exchangeRateToUsd) || exchangeRateToUsd <= 0) return 0;
  return round2(amountOriginal / exchangeRateToUsd);
}

type ParsedVoucherLine = z.infer<typeof voucherLineSchema>;

/**
 * خزينة الشيكات (أوراق القبض / «شيكات تحت التحصيل» محاسبياً) بعملة معينة: تُستعمل إن وُجدت وإلا تُنشأ تلقائياً
 * برصيد افتتاحي صفر، فلا يتوقف استلام الشيك على إعداد يدوي مسبق. الربط المحاسبي بحسب نوع الحساب لا بكل صندوق.
 */
async function ensureChecksCashbox(
  client: import('pg').PoolClient,
  companyId: string,
  currencyCode: string,
  userId: string | null,
): Promise<string> {
  const currency = String(currencyCode || 'USD').trim().toUpperCase();
  const existing = await client.query<{ id: string }>(
    `SELECT id FROM cashboxes WHERE company_id=$1 AND account_kind='CHECKS' AND currency_code=$2 AND is_active
      ORDER BY created_at ASC LIMIT 1`,
    [companyId, currency],
  );
  if (existing.rows.length) return existing.rows[0].id;
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`${companyId}:checks_cashbox:${currency}`]);
  const again = await client.query<{ id: string }>(
    `SELECT id FROM cashboxes WHERE company_id=$1 AND account_kind='CHECKS' AND currency_code=$2 AND is_active
      ORDER BY created_at ASC LIMIT 1`,
    [companyId, currency],
  );
  if (again.rows.length) return again.rows[0].id;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const code = attempt === 0 ? `CHK-${currency}` : `CHK-${currency}-${attempt + 1}`;
    try {
      await client.query('SAVEPOINT ensure_checks_cashbox');
      const ins = await client.query<{ id: string }>(
        `INSERT INTO cashboxes (company_id, code, name, currency_code, opening_balance, current_balance,
                                is_default, is_active, notes, created_by_user_id, account_kind)
         VALUES ($1,$2,$3,$4,0,0,false,true,$5,$6,'CHECKS') RETURNING id`,
        [companyId, code, `خزينة الشيكات (${currency})`, currency, 'أُنشئت تلقائياً عند أول استلام شيك بسند قبض', userId],
      );
      await client.query('RELEASE SAVEPOINT ensure_checks_cashbox');
      return ins.rows[0].id;
    } catch (err) {
      await client.query('ROLLBACK TO SAVEPOINT ensure_checks_cashbox');
      if ((err as { code?: string }).code !== '23505') throw err;
    }
  }
  throw Object.assign(new Error('تعذّر إنشاء خزينة الشيكات تلقائياً'), { code: 'VALIDATION' });
}

/** C-076: خزينة الشيكات لا تُقبض ولا تُدفع بلا شيك. المنع عند الحفظ فقط، والسندات القديمة تبقى كما هي. */
async function assertPaymentMeans(client: PoolClient, companyId: string, d: z.infer<typeof createBody>, currencyCode: string): Promise<void> {
  const fail = (message: string): never => { throw Object.assign(new Error(message), { code: 'VALIDATION' }); };
  const lines = d.lines ?? [];
  const ids = [d.cashboxId, ...lines.map((l) => l.cashboxId)].filter((x): x is string => Boolean(x));
  const kinds = new Map(ids.length ? (await client.query<{ id: string; account_kind: string }>(
    `SELECT id, account_kind FROM cashboxes WHERE company_id=$1 AND id = ANY($2::uuid[])`, [companyId, ids])).rows.map((b) => [b.id, b.account_kind]) : []);
  if (d.cashboxId && kinds.get(d.cashboxId) === 'CHECKS') fail('خزينة الشيكات لا تُختار صندوقاً للسند. أضف الشيك ببياناته كوسيلة دفع');
  for (const l of lines) {
    if (l.cashboxId && kinds.get(l.cashboxId) === 'CHECKS' && !l.checkId && !l.checkDetails) fail('بند على خزينة الشيكات بلا شيك. اختر الشيك أو أدخل بياناته');
    if (!l.channel) continue;
    if (currencyCode !== 'EGP') fail('إنستا باي متاح لسندات الجنيه المصري فقط');
    if (l.checkId || l.checkDetails || !l.cashboxId || !['BANK', 'WALLET'].includes(kinds.get(l.cashboxId) ?? '')) fail('إنستا باي يدخل حساباً بنكياً أو محفظة');
  }
}

/** C-078: التصحيح لسند ملغى من الفرع نفسه، وليس له تصحيح قائم. القفل يمنع طلبين معاً. */
async function assertCorrectableVoucher(client: PoolClient, companyId: string, correctsVoucherId: string, voucherType: string): Promise<void> {
  const fail = (message: string): never => { throw Object.assign(new Error(message), { code: 'VALIDATION' }); };
  const old = (await client.query(`SELECT status, voucher_type, reference_document_type FROM vouchers WHERE id=$1 AND company_id=$2 FOR UPDATE`, [correctsVoucherId, companyId])).rows[0];
  if (!old) return fail('السند المطلوب تصحيحه غير موجود');
  if (old.status !== 'CANCELLED') fail('يُلغى السند أولاً ثم يُنشأ سند التصحيح');
  if (old.voucher_type !== voucherType) fail('سند التصحيح من نوع السند الملغى نفسه');
  if (old.reference_document_type === 'CUSTODY' || old.reference_document_type === 'EMPLOYEE_ADVANCE') fail('سند العهدة أو السلفة يُصحَّح من شاشته');
  const other = (await client.query(`SELECT voucher_no FROM vouchers WHERE company_id=$1 AND corrects_voucher_id=$2 AND status<>'CANCELLED' LIMIT 1`, [companyId, correctsVoucherId])).rows[0];
  if (other) fail(`للسند الملغى سند تصحيح قائم: ${other.voucher_no}`);
}

/** C-081: وسائل الدفع كما كُتبت، للسجل قبل التعديل وبعده. بلا صور. */
async function paymentLinesForAudit(client: PoolClient, companyId: string, voucherId: string) {
  const r = await client.query(
    `SELECT vl.payment_method, vl.channel, c.name AS cashbox, vl.amount::float8 AS amount, vl.currency_code, vl.transaction_ref, vl.transaction_date::text AS transaction_date,
            COALESCE(chk.check_no, vl.check_details->>'checkNo') AS check_no
       FROM voucher_lines vl LEFT JOIN cashboxes c ON c.id = vl.cashbox_id LEFT JOIN checks chk ON chk.id = vl.check_id
      WHERE vl.company_id=$1 AND vl.voucher_id=$2
     UNION ALL
     SELECT CASE WHEN c.account_kind IN ('BANK','WALLET') THEN c.account_kind ELSE 'CASH' END, NULL, c.name, v.amount::float8, v.currency_code, NULL, NULL, NULL
       FROM vouchers v LEFT JOIN cashboxes c ON c.id = v.cashbox_id
      WHERE v.company_id=$1 AND v.id=$2 AND NOT EXISTS (SELECT 1 FROM voucher_lines x WHERE x.voucher_id = v.id)`, [companyId, voucherId]);
  return r.rows.map((x) => ({
    method: x.payment_method as string, channel: x.channel ?? null, cashbox: x.cashbox ?? null, amount: Number(x.amount), currencyCode: x.currency_code as string,
    reference: x.transaction_ref ?? null, date: x.transaction_date ? String(x.transaction_date).slice(0, 10) : null, checkNo: x.check_no ?? null,
  }));
}

/** بصمة قصيرة لمحتوى صورة: تغيير الصورة يغيّر بصمة الطلب دون تخزينها فيها. */
const imageFingerprint = (data: string | null | undefined): string | null => (data ? createHash('sha256').update(data).digest('hex').slice(0, 16) : null);

/** يشتق طريقة الدفع الفعلية من نوع الصندوق المختار عند تركها CASH افتراضياً. */
async function resolveEffectivePaymentMethod(
  client: import('pg').PoolClient,
  companyId: string,
  cashboxId: string | null | undefined,
  requested: z.infer<typeof paymentMethodSchema>,
  lines?: ParsedVoucherLine[],
): Promise<z.infer<typeof paymentMethodSchema>> {
  if (lines && lines.length > 0 && lines.some((l) => l.paymentMethod === 'CHECK') && requested === 'CASH') {
    return 'OTHER';
  }
  if (requested !== 'CASH') return requested;
  const candidateBoxId = cashboxId ?? (lines && lines.length === 1 ? lines[0].cashboxId : null);
  if (!candidateBoxId) return requested;
  const box = await client.query<{ account_kind: string | null }>(
    `SELECT account_kind FROM cashboxes WHERE id=$1 AND company_id=$2 LIMIT 1`,
    [candidateBoxId, companyId],
  );
  if (String(box.rows[0]?.account_kind || '').toUpperCase() === 'BANK') {
    return 'BANK';
  }
  return requested;
}

/** يستبدل بنود السند بالكامل (حذف ثم إعادة إدخال) — نمط نماذج البنود الفرعية
 * الموجود أصلاً بالمشروع (سطور الفاتورة مثلاً)، بسيط وآمن لعدد بنود صغير كهذا. */
async function replaceVoucherLines(
  client: import('pg').PoolClient,
  companyId: string,
  voucherId: string,
  lines: ParsedVoucherLine[],
  headerCurrencyCode: string,
  headerExchangeRateToUsd: number,
  voucherType: 'RECEIPT' | 'PAYMENT',
  userId: string | null = null,
  usdConverted = true,
): Promise<void> {
  // الصور تُقرأ قبل الحذف، ومن بنود هذا السند وحده
  const keptImages = new Map((await client.query<{ id: string; image: string }>(
    `SELECT id, check_details->>'imageData' AS image FROM voucher_lines WHERE company_id=$1 AND voucher_id=$2 AND check_details->>'imageData' IS NOT NULL`,
    [companyId, voucherId])).rows.map((x) => [x.id, x.image]));
  await client.query(`DELETE FROM voucher_lines WHERE company_id=$1 AND voucher_id=$2`, [companyId, voucherId]);
  let sortOrder = 0;
  const seenNewChecks = new Set<string>();
  for (const line of lines) {
    const amountUsd = usdConverted ? computeUsd(line.amount, headerExchangeRateToUsd) : 0;

    let lineCashboxId = line.cashboxId ?? null;
    if (!lineCashboxId && !line.checkId) {
      if (!line.checkDetails || voucherType !== 'RECEIPT') {
        throw Object.assign(new Error('الصندوق مطلوب لكل بند'), { code: 'VALIDATION' });
      }
      lineCashboxId = await ensureChecksCashbox(client, companyId, headerCurrencyCode, userId);
    }

    if (line.checkDetails) {
      if (voucherType !== 'RECEIPT') {
        throw Object.assign(new Error('إدخال شيك جديد يتم في سند القبض فقط؛ سند الدفع يدفع بشيك مستلَم من خزينة الشيكات'), { code: 'VALIDATION' });
      }
      if (line.checkId) {
        throw Object.assign(new Error('لا يمكن الجمع بين شيك جديد وشيك موجود في البند نفسه'), { code: 'VALIDATION' });
      }
      const box = await client.query<{ account_kind: string }>(`SELECT account_kind FROM cashboxes WHERE id=$1 AND company_id=$2`, [lineCashboxId, companyId]);
      if (!box.rows.length || box.rows[0].account_kind !== 'CHECKS') {
        throw Object.assign(new Error('الشيك يُستلَم على خزينة الشيكات فقط'), { code: 'VALIDATION' });
      }
      const dupKey = `${line.checkDetails.checkNo.toLowerCase()}|${line.checkDetails.bankName.toLowerCase()}`;
      if (seenNewChecks.has(dupKey)) {
        throw Object.assign(new Error(`الشيك ${line.checkDetails.checkNo} مكرر في السند`), { code: 'VALIDATION' });
      }
      seenNewChecks.add(dupKey);
      const dup = await client.query(
        `SELECT 1 FROM checks WHERE company_id=$1 AND check_no=$2 AND bank_name=$3 LIMIT 1`,
        [companyId, line.checkDetails.checkNo, line.checkDetails.bankName],
      );
      if (dup.rows.length) {
        throw Object.assign(new Error(`يوجد شيك بنفس الرقم والبنك مسبقاً (${line.checkDetails.checkNo})`), { code: 'VALIDATION' });
      }
    } else if (voucherType === 'RECEIPT' && line.paymentMethod === 'CHECK') {
      throw Object.assign(new Error('بيانات الشيك مطلوبة (الرقم والبنك وتاريخ الاستحقاق)'), { code: 'VALIDATION' });
    }

    if (line.checkId) {
      const checkRow = await client.query<{ id: string; status: string; amount: string; currency_code: string; used_in_voucher_line_id: string | null; check_kind: string }>(
        `SELECT id, status, amount, currency_code, used_in_voucher_line_id, check_kind FROM checks WHERE id=$1 AND company_id=$2 FOR UPDATE`,
        [line.checkId, companyId],
      );
      if (!checkRow.rows.length) {
        throw Object.assign(new Error('الشيك المحدَّد غير موجود'), { code: 'VALIDATION' });
      }
      const check = checkRow.rows[0];
      if (check.check_kind === 'OPENING') {
        throw Object.assign(new Error('الشيك الافتتاحي لا يُستخدم كوسيلة دفع — حصّله أو أرجعه من شاشة الشيكات'), { code: 'VALIDATION' });
      }
      if (check.status !== 'RECEIVED') {
        throw Object.assign(new Error('لا يمكن الدفع إلا بشيك بحالة «مستلم وغير محصّل»'), { code: 'VALIDATION' });
      }
      if (check.used_in_voucher_line_id) {
        throw Object.assign(new Error('هذا الشيك مُستخدَم بالفعل بسند دفع آخر'), { code: 'VALIDATION' });
      }
      if (Math.abs(Number(check.amount) - line.amount) > LINE_SUM_EPS) {
        throw Object.assign(new Error('مبلغ البند يجب أن يساوي قيمة الشيك بالضبط'), { code: 'VALIDATION' });
      }
      // QA13-08: استخدم خزينة الشيكات الفعلية التي استُلِم عليها هذا الشيك بعينه
      const actualChecksBox = await resolveActualChecksCashboxId(client, companyId, check.id, check.currency_code, Number(check.amount));
      if (!actualChecksBox) {
        throw Object.assign(new Error('تعذّر تحديد خزينة الشيكات التي تحوي هذا الشيك'), { code: 'VALIDATION' });
      }
      lineCashboxId = actualChecksBox;
    }

    await client.query(
      `INSERT INTO voucher_lines (
         company_id, voucher_id, cashbox_id, payment_method, amount, currency_code,
         exchange_rate_to_usd, amount_usd, transaction_ref, transaction_date, attachment_image, check_id, sort_order, check_details, channel
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,$15)`,
      [
        companyId,
        voucherId,
        lineCashboxId,
        line.paymentMethod,
        line.amount,
        headerCurrencyCode,
        headerExchangeRateToUsd,
        amountUsd,
        line.transactionRef?.trim() || null,
        line.transactionDate || null,
        line.attachmentImage || null,
        line.checkId ?? null,
        sortOrder++,
        line.checkDetails ? JSON.stringify({ ...line.checkDetails, imageData: line.checkDetails.imageData || (line.keepCheckImageFromLineId ? keptImages.get(line.keepCheckImageFromLineId) : null) || null }) : null,
        line.channel ?? null,
      ],
    );
  }
}

/** الربط بفاتورة يُفحص عند الحفظ أيضاً لا عند التثبيت فقط، كي لا تبقى مسودة لا يمكن تثبيتها. */
async function validateInvoiceLink(client: PoolClient, companyId: string, d: z.infer<typeof createBody>, currencyCode: string, exchangeRateToUsd: number, usdConverted: boolean): Promise<void> {
  assertNoCheckOnInvoiceLink({ referenceDocumentType: d.referenceDocumentType, referenceDocumentNo: d.referenceDocumentNo, hasCheck: Boolean(d.lines?.some((l) => l.paymentMethod === 'CHECK')) });
  const voucher = {
    voucherType: d.voucherType, amount: d.amount, referenceDocumentType: d.referenceDocumentType ?? null, referenceDocumentNo: d.referenceDocumentNo ?? null,
    partyType: d.partyType ?? null, partyId: d.partyId ?? null, currencyCode, exchangeRateToUsd, usdConverted,
  };
  await validateSaleInvoiceReceiptVoucher(client, companyId, voucher);
  await validatePurchaseInvoicePaymentVoucher(client, companyId, voucher);
}

export const voucherRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const voucherType = q.type as string | undefined;
    const status = q.status as string | undefined;
    const cashboxId = q.cashboxId?.trim();
    const partyIdFilter = q.partyId?.trim();
    const partyType = q.partyType?.trim();
    const search = q.search?.trim() || '';
    const dateFrom = q.dateFrom?.trim();
    const dateTo = q.dateTo?.trim();
    const page = Math.max(1, parseInt(q.page) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(q.pageSize) || 20));
    const offset = (page - 1) * pageSize;

    const conditions: string[] = ['v.company_id = $1'];
    const params: unknown[] = [companyId];
    let p = 2;

    if (voucherType && ['RECEIPT', 'PAYMENT'].includes(voucherType)) {
      conditions.push(`v.voucher_type = $${p}`);
      params.push(voucherType);
      p++;
    }
    if (status && ['DRAFT', 'CONFIRMED', 'CANCELLED'].includes(status)) {
      conditions.push(`v.status = $${p}`);
      params.push(status);
      p++;
    }
    if (cashboxId) {
      conditions.push(`v.cashbox_id = $${p}`);
      params.push(cashboxId);
      p++;
    }
    if (partyType && ['CUSTOMER', 'SUPPLIER', 'EMPLOYEE', 'OTHER', 'PARTNER'].includes(partyType)) {
      conditions.push(`v.party_type = $${p}`);
      params.push(partyType);
      p++;
    }
    if (partyIdFilter) {
      conditions.push(`v.party_id = $${p}::uuid`);
      params.push(partyIdFilter);
      p++;
    }
    const purposeFilter = q.purpose?.trim();
    if (purposeFilter && (VOUCHER_PURPOSES as readonly string[]).includes(purposeFilter)) {
      conditions.push(`v.purpose = $${p}`);
      params.push(purposeFilter);
      p++;
    }
    if (search) {
      conditions.push(`(v.voucher_no ILIKE $${p} OR v.party_name ILIKE $${p} OR COALESCE(v.description,'') ILIKE $${p})`);
      params.push(`%${search}%`);
      p++;
    }
    if (dateFrom) {
      conditions.push(`v.voucher_date >= $${p}::date`);
      params.push(dateFrom);
      p++;
    }
    if (dateTo) {
      conditions.push(`v.voucher_date <= $${p}::date`);
      params.push(dateTo);
      p++;
    }

    const where = conditions.join(' AND ');
    const pool = getPool();

    const [rows, countRow] = await Promise.all([
      pool.query(
        `SELECT v.id, v.voucher_no, v.voucher_type, v.voucher_date, v.cashbox_id, v.party_type, v.party_id,
                v.party_name, v.amount, v.currency_code, v.payment_method, v.status,
                v.purpose, v.description,
                v.reference_document_type, v.reference_document_no,
                v.confirmed_at, v.cancelled_at, v.created_at, v.corrects_voucher_id,
                c.code AS cashbox_code, c.name AS cashbox_name, c.account_kind AS cashbox_kind
         FROM vouchers v
         LEFT JOIN cashboxes c ON c.id = v.cashbox_id AND c.company_id = v.company_id
         WHERE ${where}
         ORDER BY v.voucher_date DESC, v.created_at DESC, v.id
         LIMIT $${p} OFFSET $${p + 1}`,
        [...params, pageSize, offset],
      ),
      pool.query(`SELECT COUNT(*)::int AS total FROM vouchers v WHERE ${where}`, params),
    ]);

    const voucherIds = rows.rows.map((r) => String(r.id));
    const linesByVoucher = new Map<string, Array<Record<string, unknown>>>();
    if (voucherIds.length) {
      const listLines = await pool.query(
        `SELECT vl.voucher_id, vl.id, vl.cashbox_id, c.name AS cashbox_name, c.account_kind, vl.payment_method, vl.channel, vl.amount,
                vl.currency_code, vl.transaction_ref, vl.transaction_date, vl.sort_order,
                vl.check_id, chk.check_no, chk.bank_name AS check_bank_name, chk.due_date::text AS check_due_date, chk.status AS check_status,
                (vl.check_details - 'imageData') AS check_details
         FROM voucher_lines vl
         LEFT JOIN cashboxes c ON c.id = vl.cashbox_id AND c.company_id = vl.company_id
         LEFT JOIN checks chk ON chk.id = vl.check_id AND chk.company_id = vl.company_id
         WHERE vl.company_id=$1 AND vl.voucher_id = ANY($2::uuid[])
         ORDER BY vl.sort_order ASC, vl.created_at ASC`,
        [companyId, voucherIds],
      );
      for (const ln of listLines.rows) {
        const key = String(ln.voucher_id);
        const arr = linesByVoucher.get(key) ?? [];
        arr.push(ln);
        linesByVoucher.set(key, arr);
      }
    }
    const enriched = rows.rows.map((r) => ({ ...r, lines: linesByVoucher.get(String(r.id)) ?? [] }));

    return reply.send({ ok: true, data: enriched, total: countRow.rows[0].total, page, pageSize });
  });

  /** الفواتير المفتوحة للطرف، لاختيار فاتورة عند القبض أو الدفع. */
  app.get('/open-invoices', { preHandler: authenticateRequest }, async (req, reply) => {
    const q = z.object({ partyType: z.enum(['CUSTOMER', 'SUPPLIER']), partyId: z.string().uuid() }).safeParse(req.query);
    if (!q.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const seesMoney = q.data.partyType === 'CUSTOMER' ? canSeeCustomerFinance(req.user) : canSeeFinance(req.user, 'suppliers');
    if (!seesMoney) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    return reply.send({ ok: true, data: await listOpenPartyInvoices(getPool(), req.user!.companyId, q.data.partyType, q.data.partyId) });
  });

  app.get('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const row = await pool.query(
      `SELECT v.*, c.code AS cashbox_code, c.name AS cashbox_name, c.account_kind AS cashbox_kind,
              old.voucher_no AS corrects_voucher_no, fix.id AS corrected_by_voucher_id, fix.voucher_no AS corrected_by_voucher_no
       FROM vouchers v
       LEFT JOIN cashboxes c ON c.id = v.cashbox_id AND c.company_id = v.company_id
       LEFT JOIN vouchers old ON old.id = v.corrects_voucher_id AND old.company_id = v.company_id
       LEFT JOIN vouchers fix ON fix.corrects_voucher_id = v.id AND fix.company_id = v.company_id AND fix.status <> 'CANCELLED'
       WHERE v.id=$1 AND v.company_id=$2`,
      [id, companyId],
    );
    if (!row.rows.length) return sendError(reply, 404, 'السند غير موجود', 'NOT_FOUND');

    const lines = await pool.query(
      `SELECT vl.id, vl.cashbox_id, c.name AS cashbox_name, c.account_kind, vl.payment_method, vl.channel, vl.amount,
              vl.currency_code, vl.transaction_ref, vl.transaction_date, vl.attachment_image, vl.sort_order,
              vl.check_id, chk.check_no, chk.bank_name AS check_bank_name, chk.due_date::text AS check_due_date, chk.status AS check_status,
              (vl.check_details - 'imageData') AS check_details, (vl.check_details->>'imageData') IS NOT NULL AS check_has_image
       FROM voucher_lines vl
       LEFT JOIN cashboxes c ON c.id = vl.cashbox_id AND c.company_id = vl.company_id
       LEFT JOIN checks chk ON chk.id = vl.check_id AND chk.company_id = vl.company_id
       WHERE vl.company_id=$1 AND vl.voucher_id=$2
       ORDER BY vl.sort_order ASC, vl.created_at ASC`,
      [companyId, id],
    );

    // الرصيد المحفوظ لا يخرج خاماً: شكل واحد للمحفوظ والمحسوب، ولمن يرى مالية الطرف فقط
    const { party_balance_snapshot: _saved, request_hash: _hash, ...voucher } = row.rows[0];
    const partyBalance = seesPartyMoney(req.user, voucher.party_type) ? await voucherPartyBalance(pool, companyId, row.rows[0]) : null;
    return reply.send({ ok: true, data: { ...voucher, party_balance: partyBalance, lines: lines.rows } });
  });

  /** C-078: أثر الإلغاء قبل تنفيذه. قراءة فقط. */
  app.get('/:id/cancel-preview', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    if (!z.string().uuid().safeParse(id).success) return sendError(reply, 400, 'معرّف السند غير صالح', 'VALIDATION');
    const pool = getPool();
    const row = (await pool.query(`SELECT * FROM vouchers WHERE id=$1 AND company_id=$2`, [id, companyId])).rows[0];
    if (!row) return sendError(reply, 404, 'السند غير موجود', 'NOT_FOUND');
    return reply.send({ ok: true, data: await previewVoucherCancel(pool, companyId, row, seesPartyMoney(req.user, row.party_type)) });
  });

  app.post('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const parsed = createBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;

    if (d.lines && d.lines.length > 0) {
      const linesSum = round2(d.lines.reduce((sum, l) => sum + l.amount, 0));
      if (Math.abs(linesSum - round2(d.amount)) > LINE_SUM_EPS) {
        return sendError(
          reply, 400,
          `مجموع بنود الدفع (${linesSum}) لا يساوي إجمالي السند (${round2(d.amount)})`,
          'VALIDATION',
        );
      }
    }

    const vd = d.voucherDate ? d.voucherDate : todayYmd();
    const clientRequestId = d.clientRequestId?.trim().toLowerCase() || null;
    const reqHash = clientRequestId
      ? computeClientRequestHash('create-voucher', {
          voucherType: d.voucherType,
          voucherDate: vd,
          cashboxId: d.cashboxId ?? null,
          partyType: d.partyType ?? null,
          partyId: d.partyId ?? null,
          partyName: d.partyName.trim(),
          amount: round2(d.amount),
          currencyCode: String(d.currencyCode || 'USD').trim().toUpperCase(),
          exchangeRateToUsd: d.exchangeRateToUsd != null ? round2(Number(d.exchangeRateToUsd)) : null,
          convertToUsd: d.convertToUsd ?? null,
          convertToCurrencyCode: d.convertToCurrencyCode?.trim().toUpperCase() || null,
          convertRate: d.convertRate != null ? Number(d.convertRate) : null,
          paymentMethod: d.paymentMethod ?? 'CASH',
          purpose: d.purpose ?? 'INVOICE_PAYMENT',
          description: d.description?.trim() || null,
          notes: d.notes?.trim() || null,
          referenceDocumentType: d.referenceDocumentType?.trim() || null,
          referenceDocumentNo: d.referenceDocumentNo?.trim() || null,
          ...(d.correctsVoucherId ? { correctsVoucherId: d.correctsVoucherId } : {}),
          lines: (d.lines ?? []).map((l) => ({
            ...(l.channel ? { channel: l.channel } : {}),
            ...(l.attachmentImage ? { attachmentFingerprint: imageFingerprint(l.attachmentImage) } : {}),
            ...(l.checkDetails?.imageData ? { checkImageFingerprint: imageFingerprint(l.checkDetails.imageData) } : {}),
            cashboxId: l.cashboxId ?? null,
            paymentMethod: l.paymentMethod ?? 'CASH',
            amount: round2(l.amount),
            transactionRef: l.transactionRef?.trim() || null,
            transactionDate: l.transactionDate?.trim() || null,
            checkId: l.checkId ?? null,
            checkDetails: l.checkDetails
              ? {
                  checkNo: l.checkDetails.checkNo.trim(),
                  bankName: l.checkDetails.bankName.trim(),
                  accountHolderName: l.checkDetails.accountHolderName?.trim() || null,
                  beneficiaryName: l.checkDetails.beneficiaryName?.trim() || null,
                  dueDate: l.checkDetails.dueDate,
                }
              : null,
          })),
        })
      : null;

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (clientRequestId && reqHash) {
        await acquireClientRequestLock(client, 'vouchers', companyId, clientRequestId);
        const existing = await client.query(
          `SELECT id, voucher_no, voucher_type, voucher_date, cashbox_id, party_type, party_id, party_name,
                  amount, currency_code, exchange_rate_to_usd, amount_usd, payment_method, status, purpose,
                  description, notes, reference_document_type, reference_document_no, created_at, request_hash
             FROM vouchers WHERE company_id=$1 AND client_request_id=$2 LIMIT 1`,
          [companyId, clientRequestId],
        );
        if (existing.rows.length) {
          const { request_hash: storedHash, ...existingVoucher } = existing.rows[0];
          assertMatchingClientRequestHash(
            storedHash,
            reqHash,
            'استُخدم معرّف الطلب مع بيانات مختلفة عن السند المحفوظ',
          );
          const existingLines = await client.query(
            `SELECT vl.id, vl.cashbox_id, c.name AS cashbox_name, c.account_kind, vl.payment_method, vl.channel, vl.amount,
                    vl.currency_code, vl.transaction_ref, vl.transaction_date, vl.sort_order,
                    vl.check_id, chk.check_no, chk.bank_name AS check_bank_name, chk.due_date::text AS check_due_date,
                    (vl.check_details - 'imageData') AS check_details
               FROM voucher_lines vl
               LEFT JOIN cashboxes c ON c.id = vl.cashbox_id AND c.company_id = vl.company_id
               LEFT JOIN checks chk ON chk.id = vl.check_id AND chk.company_id = vl.company_id
              WHERE vl.company_id=$1 AND vl.voucher_id=$2
              ORDER BY vl.sort_order ASC, vl.created_at ASC`,
            [companyId, existingVoucher.id],
          );
          await client.query('COMMIT');
          return reply.status(200).send({
            ok: true,
            data: { ...existingVoucher, lines: existingLines.rows },
            idempotentReplay: true,
          });
        }
      }
      await assertVoucherPartyAndCashboxes(client, companyId, { partyType: d.partyType, partyId: d.partyId, cashboxIds: [d.cashboxId, ...(d.lines ?? []).map((l) => l.cashboxId)] });
      await validateCustomerOrderVoucherLink(client,companyId,d);
      if (d.partyType === 'PARTNER') d.partyName = (await assertActivePartnerForVoucher(client, companyId, d.partyId)).name;
      if (d.partyType === 'GL_ACCOUNT') {
        if (!canUseDirectAccounts(req.user)) { await client.query('ROLLBACK'); return sendError(reply, 403, 'ليست لديك صلاحية استخدام الحسابات المباشرة في السندات', 'FORBIDDEN'); }
        const acc = await assertVoucherUsableAccount(client, companyId, d.partyId ?? null);
        d.partyName = `${acc.code} — ${acc.name}`;
        d.referenceDocumentType = null; d.referenceDocumentNo = null;
      }
      if (d.correctsVoucherId) await assertCorrectableVoucher(client, companyId, d.correctsVoucherId, d.voucherType);
      const voucherNo = await generateSequentialDocumentNo(
        client,
        companyId,
        d.voucherType === 'RECEIPT' ? 'RECEIPT_VOUCHER' : 'PAYMENT_VOUCHER',
      );
      const currencyCode = String(d.currencyCode || 'USD').trim().toUpperCase();
      await assertPaymentMeans(client, companyId, d, currencyCode);
      const { rate: exchangeRateToUsd, usdConverted } = await resolveVoucherRate(client, companyId, currencyCode, d);

      await validateInvoiceLink(client, companyId, d, currencyCode, exchangeRateToUsd, usdConverted);
      const amountUsd = usdConverted ? computeUsd(d.amount, exchangeRateToUsd) : 0;
      const purpose: VoucherPurpose = d.purpose ?? 'INVOICE_PAYMENT';
      const description = mergeVoucherDescription(purpose, d.description);
      const effectivePaymentMethod = await resolveEffectivePaymentMethod(client, companyId, d.cashboxId, d.paymentMethod, d.lines);
      const ins = await client.query(
        `INSERT INTO vouchers (
           company_id, voucher_no, voucher_type, voucher_date, cashbox_id, party_type, party_id, party_name,
           amount, currency_code, exchange_rate_to_usd, amount_usd,
           payment_method, status, purpose, description, notes,
           reference_document_type, reference_document_no,
           created_by_user_id, convert_to_currency_code, convert_rate, converted_amount, usd_converted,
           client_request_id, request_hash, corrects_voucher_id
         ) VALUES ($1,$2,$3,$4::date,$5,$6,$7,$8,$9,$10,$11,$12,$13,'DRAFT',$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26)
         RETURNING id, voucher_no, voucher_type, voucher_date, cashbox_id, party_type, party_id, party_name,
                   amount, currency_code, exchange_rate_to_usd, amount_usd, payment_method, status, purpose,
                   description, notes, reference_document_type, reference_document_no, created_at`,
        [
          companyId,
          voucherNo,
          d.voucherType,
          vd,
          d.cashboxId ?? null,
          d.partyType ?? null,
          d.partyId ?? null,
          d.partyName.trim(),
          d.amount,
          currencyCode,
          exchangeRateToUsd,
          amountUsd,
          effectivePaymentMethod,
          purpose,
          description,
          d.notes ?? null,
          d.referenceDocumentType?.trim() || null,
          d.referenceDocumentNo?.trim() || null,
          userId,
          ...(() => { const c = conversionOf({ amount: d.amount, currencyCode, convertToCurrencyCode: d.convertToCurrencyCode, convertRate: d.convertRate }); return [c.code, c.rate, c.amount]; })(),
          usdConverted,
          clientRequestId,
          reqHash,
          d.correctsVoucherId ?? null,
        ],
      );

      let createdLines: Array<Record<string, unknown>> = [];
      if (d.lines && d.lines.length > 0) {
        await replaceVoucherLines(client, companyId, ins.rows[0].id, d.lines, currencyCode, exchangeRateToUsd, d.voucherType, userId, usdConverted);
        const linesRes = await client.query(
          `SELECT vl.id, vl.cashbox_id, c.name AS cashbox_name, c.account_kind, vl.payment_method, vl.channel, vl.amount,
                  vl.currency_code, vl.transaction_ref, vl.transaction_date, vl.sort_order,
                  vl.check_id, chk.check_no, chk.bank_name AS check_bank_name, chk.due_date::text AS check_due_date,
                  (vl.check_details - 'imageData') AS check_details
           FROM voucher_lines vl
           LEFT JOIN cashboxes c ON c.id = vl.cashbox_id AND c.company_id = vl.company_id
           LEFT JOIN checks chk ON chk.id = vl.check_id AND chk.company_id = vl.company_id
           WHERE vl.company_id=$1 AND vl.voucher_id=$2
           ORDER BY vl.sort_order ASC, vl.created_at ASC`,
          [companyId, ins.rows[0].id],
        );
        createdLines = linesRes.rows;
      }

      const isAuditedParty = d.partyType === 'CUSTOMER' || d.partyType === 'SUPPLIER';
      await insertAuditLog(client, {
        companyId,
        userId,
        action: 'VOUCHER_CREATED',
        entityType: 'voucher',
        entityId: ins.rows[0].id,
        details: {
          voucherNo: ins.rows[0].voucher_no,
          voucherType: d.voucherType,
          amount: d.amount,
          currencyCode,
          partyType: d.partyType ?? null,
          ...(isAuditedParty
            ? {
                _partyAudit: true,
                partyId: d.partyId ?? null,
                partyName: d.partyName.trim(),
                activityType: 'VOUCHER_CREATED',
                categoryGroup: 'FINANCIAL',
                referenceType: 'VOUCHER',
                referenceId: ins.rows[0].id,
                referenceNo: ins.rows[0].voucher_no,
                status: 'DRAFT',
                description: `إنشاء مسودة سند ${d.voucherType === 'RECEIPT' ? 'قبض' : 'صرف'} رقم ${ins.rows[0].voucher_no} — ${d.amount} ${currencyCode}`,
                after: { voucherNo: ins.rows[0].voucher_no, voucherType: d.voucherType, amount: d.amount, currencyCode, paymentMethod: ins.rows[0].payment_method, purpose },
                eventKey: `VC_CR:${ins.rows[0].id}`,
              }
            : {}),
        },
      });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: { ...ins.rows[0], lines: createdLines } });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'REQUEST_CONFLICT') return sendError(reply, 409, err.message || 'تعارض في معرّف الطلب', 'REQUEST_CONFLICT');
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });

  /** QA13-08 & QA13-09: تظهير شيك مستلَم لمورد (أو طرف) وإنشاء وتأكيد سند الصرف ضمن معاملة ذرية واحدة
   * مع استرجاع خزينة الشيكات الفعلية التي استُلِم عليها الشيك — يمنع أي مسودات SD يتيمة عند الفشل. */
  const endorseCheckBody = z.object({
    clientRequestId: z.string().uuid('معرّف الطلب غير صالح').toLowerCase().optional().nullable(),
    checkId: z.string().uuid(),
    partyType: z.enum(['SUPPLIER', 'CUSTOMER', 'OTHER', 'PARTNER']).default('SUPPLIER'),
    partyId: z.string().uuid().optional().nullable(),
    partyName: z.string().trim().min(1, 'اسم الجهة مطلوب'),
    voucherDate: z.string().optional(),
    purpose: purposeSchema,
    description: z.string().optional().nullable(),
    notes: z.string().optional().nullable(),
    exchangeRateToUsd: z.coerce.number().optional(),
    convertToUsd: z.boolean().optional(),
  });
  app.post('/endorse-check', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const parsed = endorseCheckBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    if ((d.partyType === 'SUPPLIER' || d.partyType === 'CUSTOMER' || d.partyType === 'PARTNER') && !d.partyId) {
      return sendError(reply, 400, 'يجب اختيار الجهة المستلمة للتظهير', 'VALIDATION');
    }

    const vd = d.voucherDate || todayYmd();
    const clientRequestId = d.clientRequestId?.trim().toLowerCase() || null;
    const reqHash = clientRequestId
      ? computeClientRequestHash('endorse-check', {
          checkId: d.checkId,
          partyType: d.partyType,
          partyId: d.partyId ?? null,
          partyName: d.partyName.trim(),
          voucherDate: vd,
          purpose: d.purpose ?? 'INVOICE_PAYMENT',
          description: d.description?.trim() || null,
          notes: d.notes?.trim() || null,
        })
      : null;

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      if (clientRequestId && reqHash) {
        await acquireClientRequestLock(client, 'vouchers', companyId, clientRequestId);
        const existing = await client.query(
          `SELECT id, voucher_no, voucher_type, voucher_date, party_type, party_id, party_name,
                  amount, currency_code, exchange_rate_to_usd, amount_usd, payment_method, status, purpose, description, created_at, request_hash
             FROM vouchers WHERE company_id=$1 AND client_request_id=$2 LIMIT 1`,
          [companyId, clientRequestId],
        );
        if (existing.rows.length) {
          const { request_hash: storedHash, ...existingVoucher } = existing.rows[0];
          assertMatchingClientRequestHash(
            storedHash,
            reqHash,
            'استُخدم معرّف الطلب مع بيانات مختلفة عن سند التظهير المحفوظ',
          );
          const confirmationLines = await loadVoucherConfirmationLines(client, companyId, existingVoucher.id);
          await client.query('COMMIT');
          return reply.status(200).send({
            ok: true,
            data: {
              ...existingVoucher,
              cashboxId: confirmationLines[0]?.cashboxId ?? null,
              lines: confirmationLines,
            },
            idempotentReplay: true,
          });
        }
      }
      await lockVoucherParty(client, companyId, d.partyType, d.partyId);
      const chkRes = await client.query<{
        id: string; check_no: string; bank_name: string; amount: string; currency_code: string;
        status: string; check_kind: string; used_in_voucher_line_id: string | null;
        party_type: string | null; party_id: string | null; party_name: string | null;
      }>(
        `SELECT id, check_no, bank_name, amount::text, currency_code, status, check_kind, used_in_voucher_line_id,
                party_type, party_id, party_name
           FROM checks WHERE id=$1 AND company_id=$2 FOR UPDATE`,
        [d.checkId, companyId],
      );
      if (!chkRes.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'الشيك المحدَّد غير موجود', 'NOT_FOUND');
      }
      const chk = chkRes.rows[0];
      if (chk.check_kind === 'OPENING') {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'الشيك الافتتاحي لا يُستخدم كوسيلة دفع — حصّله أو أرجعه من شاشة الشيكات', 'VALIDATION');
      }
      if (chk.status !== 'RECEIVED') {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'لا يمكن تظهير إلا شيك بحالة «مستلم وغير محصّل»', 'VALIDATION');
      }
      if (chk.used_in_voucher_line_id) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'هذا الشيك مُستخدَم بالفعل بسند دفع آخر', 'VALIDATION');
      }
      if (d.partyType === 'PARTNER') {
        await assertActivePartnerForVoucher(client, companyId, d.partyId ?? null);
      }
      await assertVoucherPartyAndCashboxes(client, companyId, { partyType: d.partyType, partyId: d.partyId, cashboxIds: [] });

      const amount = round2(Number(chk.amount));
      const currencyCode = String(chk.currency_code || 'USD').trim().toUpperCase();
      // C-042: الشيك يخرج إلى المستفيد كما دخل: وضع التحويل والسعر من سند قبضه، لا من سعر يوم التظهير.
      const receipt = (await client.query<{ usd_converted: boolean | null; rate: string | null }>(
        `SELECT v.usd_converted, v.exchange_rate_to_usd::text AS rate
           FROM voucher_lines vl JOIN vouchers v ON v.id = vl.voucher_id AND v.company_id = vl.company_id
          WHERE vl.check_id=$1 AND vl.company_id=$2 AND v.voucher_type='RECEIPT' AND v.status='CONFIRMED'
          ORDER BY v.confirmed_at DESC NULLS LAST LIMIT 1`,
        [chk.id, companyId],
      )).rows[0];
      const { rate: exchangeRateToUsd, usdConverted } = await resolveVoucherRate(client, companyId, currencyCode, receipt
        ? { convertToUsd: receipt.usd_converted !== false, exchangeRateToUsd: Number(receipt.rate) || undefined }
        : d);
      const amountUsd = usdConverted ? computeUsd(amount, exchangeRateToUsd) : 0;
      const actualChecksBox = await resolveActualChecksCashboxId(client, companyId, chk.id, currencyCode, amount);
      if (!actualChecksBox) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'تعذّر تحديد خزينة الشيكات التي تحوي هذا الشيك', 'VALIDATION');
      }

      const voucherNo = await generateSequentialDocumentNo(client, companyId, 'PAYMENT_VOUCHER');
      const purpose: VoucherPurpose = d.purpose ?? 'INVOICE_PAYMENT';
      const description = mergeVoucherDescription(purpose, d.description ?? `تظهير شيك رقم ${chk.check_no}`);

      const ins = await client.query(
        `INSERT INTO vouchers (
           company_id, voucher_no, voucher_type, voucher_date, cashbox_id, party_type, party_id, party_name,
           amount, currency_code, exchange_rate_to_usd, amount_usd,
           payment_method, status, purpose, description, notes, created_by_user_id, usd_converted,
           client_request_id, request_hash
         ) VALUES ($1,$2,'PAYMENT',$3::date,NULL,$4,$5,$6,$7,$8,$9,$10,'OTHER','DRAFT',$11,$12,$13,$14,$15,$16,$17)
         RETURNING id, voucher_no, voucher_type, voucher_date, party_type, party_id, party_name,
                   amount, currency_code, exchange_rate_to_usd, amount_usd, payment_method, status, purpose, description, created_at`,
        [companyId, voucherNo, vd, d.partyType, d.partyId ?? null, d.partyName.trim(), amount, currencyCode, exchangeRateToUsd, amountUsd, purpose, description, d.notes ?? null, userId, usdConverted, clientRequestId, reqHash],
      );
      const voucherId = ins.rows[0].id;

      await replaceVoucherLines(
        client, companyId, voucherId,
        [{ cashboxId: actualChecksBox, paymentMethod: 'CHECK', amount, checkId: chk.id, transactionRef: chk.check_no }],
        currencyCode, exchangeRateToUsd, 'PAYMENT', userId, usdConverted,
      );

      const confirmationLines = await loadVoucherConfirmationLines(client, companyId, voucherId);
      await applyVoucherConfirmation(client, {
        companyId,
        voucherId,
        voucherNo,
        voucherDate: vd,
        voucherType: 'PAYMENT',
        amount,
        currencyCode,
        exchangeRateToUsd,
        amountUsd,
        usdConverted,
        cashboxId: actualChecksBox,
        partyType: d.partyType,
        partyId: d.partyId ?? null,
        partyName: d.partyName.trim(),
        description,
        userId,
        lines: confirmationLines,
      });

      const lineId = confirmationLines[0]?.lineId;
      const marked = await client.query(
        `UPDATE checks SET status='PAID_OUT', used_in_voucher_line_id=$3, updated_at=now()
          WHERE id=$1 AND company_id=$2 AND status='RECEIVED' RETURNING id`,
        [chk.id, companyId, lineId],
      );
      if (!marked.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'أحد الشيكات المُختارة لم يعد متاحاً للدفع به', 'VALIDATION');
      }
      const chkHist = await client.query<{ id: string }>(
        `INSERT INTO check_status_history (check_id, from_status, to_status, note, changed_by_user_id)
         VALUES ($1,'RECEIVED','PAID_OUT',$2,$3) RETURNING id`,
        [chk.id, `تظهير بسند دفع ${voucherNo}`, userId],
      );
      if (chk.party_type === 'CUSTOMER' || chk.party_type === 'SUPPLIER') {
        await recordPartyAuditEvent(client, {
          companyId, userId, partyType: chk.party_type, partyId: chk.party_id, partyName: chk.party_name,
          action: 'CHECK_ENDORSED', categoryGroup: 'FINANCIAL', entityType: 'check', entityId: chk.id,
          referenceType: 'CHECK', referenceId: chk.id, referenceNo: chk.check_no, status: 'CONFIRMED',
          amount, currencyCode,
          description: `تظهير شيك رقم ${chk.check_no} (${chk.bank_name}) بسند ${voucherNo}`,
          before: { status: 'RECEIVED' }, after: { status: 'PAID_OUT', voucherNo },
          eventKey: `CHK_HIST:${chkHist.rows[0].id}`,
        });
      }
      if ((d.partyType === 'CUSTOMER' || d.partyType === 'SUPPLIER') && (d.partyType !== chk.party_type || d.partyId !== chk.party_id)) {
        await recordPartyAuditEvent(client, {
          companyId, userId, partyType: d.partyType, partyId: d.partyId ?? null, partyName: d.partyName.trim(),
          action: 'CHECK_ENDORSED', categoryGroup: 'FINANCIAL', entityType: 'check', entityId: chk.id,
          referenceType: 'CHECK', referenceId: chk.id, referenceNo: chk.check_no, status: 'CONFIRMED',
          amount, currencyCode,
          description: `استلام شيك مظهّر رقم ${chk.check_no} (${chk.bank_name}) بسند ${voucherNo}`,
          after: { status: 'PAID_OUT', checkNo: chk.check_no, voucherNo },
          eventKey: `CHK_END_SUP:${chk.id}`,
        });
      }

      await client.query(`UPDATE vouchers SET status='CONFIRMED', confirmed_at=now(), updated_at=now() WHERE id=$1 AND company_id=$2`, [voucherId, companyId]);
      await saveVoucherBalanceSnapshot(client, companyId, voucherId);
      await insertAuditLog(client, {
        companyId, userId, action: 'VOUCHER_CONFIRMED', entityType: 'voucher', entityId: voucherId,
        details: { voucherNo, voucherType: 'PAYMENT', amount, currencyCode, checkId: chk.id, checkNo: chk.check_no, cashboxId: actualChecksBox, endorsedAtomic: true },
      });

      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: { ...ins.rows[0], status: 'CONFIRMED', cashboxId: actualChecksBox, lines: confirmationLines } });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'REQUEST_CONFLICT') return sendError(reply, 409, err.message || 'تعارض في معرّف الطلب', 'REQUEST_CONFLICT');
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err?.code === 'GL_UNBALANCED') return sendError(reply, 400, err.message || 'قيد محاسبي غير متوازن', 'GL_UNBALANCED');
      if (err?.code === '22P02') return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });

  app.put('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = updateBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;

    if (d.lines && d.lines.length > 0) {
      const linesSum = round2(d.lines.reduce((sum, l) => sum + l.amount, 0));
      if (Math.abs(linesSum - round2(d.amount)) > LINE_SUM_EPS) {
        return sendError(
          reply, 400,
          `مجموع بنود الدفع (${linesSum}) لا يساوي إجمالي السند (${round2(d.amount)})`,
          'VALIDATION',
        );
      }
    }

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await lockInvoiceBeforeVoucher(client, companyId, id);
      const cur = await client.query<{
        status: string;
        row_version?: number;
        voucher_no: string;
        voucher_type: string;
        party_type: string | null;
        party_id: string | null;
        party_name: string;
        amount: string;
        currency_code: string;
        payment_method: string;
        purpose: string | null;
        description: string | null;
      }>(
        `SELECT status, row_version, voucher_no, voucher_type, party_type, party_id, party_name, amount, currency_code, payment_method, purpose, description
         FROM vouchers WHERE id=$1 AND company_id=$2 FOR UPDATE`,
        [id, companyId],
      );
      if (!cur.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'السند غير موجود', 'NOT_FOUND');
      }
      await assertFreshVersion(client, 'vouchers', companyId, id, cur.rows[0].row_version);
      if (cur.rows[0].status !== 'DRAFT') {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'لا يمكن التعديل إلا في حالة مسودة', 'INVALID_STATE');
      }

      await assertVoucherPartyAndCashboxes(client, companyId, { partyType: d.partyType, partyId: d.partyId, cashboxIds: [d.cashboxId, ...(d.lines ?? []).map((l) => l.cashboxId)] });
      await validateCustomerOrderVoucherLink(client,companyId,d);
      if (d.partyType === 'PARTNER') d.partyName = (await assertActivePartnerForVoucher(client, companyId, d.partyId)).name;
      if (d.partyType === 'GL_ACCOUNT') {
        if (!canUseDirectAccounts(req.user)) { await client.query('ROLLBACK'); return sendError(reply, 403, 'ليست لديك صلاحية استخدام الحسابات المباشرة في السندات', 'FORBIDDEN'); }
        const acc = await assertVoucherUsableAccount(client, companyId, d.partyId ?? null);
        d.partyName = `${acc.code} — ${acc.name}`;
        d.referenceDocumentType = null; d.referenceDocumentNo = null;
      }
      const vd = d.voucherDate ? d.voucherDate : todayYmd();
      const currencyCode = String(d.currencyCode || 'USD').trim().toUpperCase();
      await assertPaymentMeans(client, companyId, d, currencyCode);
      const linesBefore = await paymentLinesForAudit(client, companyId, id);

      const { rate: exchangeRateToUsd, usdConverted } = await resolveVoucherRate(client, companyId, currencyCode, d);
      await validateInvoiceLink(client, companyId, d, currencyCode, exchangeRateToUsd, usdConverted);
      const amountUsd = usdConverted ? computeUsd(d.amount, exchangeRateToUsd) : 0;
      const purpose: VoucherPurpose = d.purpose ?? 'INVOICE_PAYMENT';
      const description = mergeVoucherDescription(purpose, d.description);

      const row = await client.query(
        `UPDATE vouchers SET
           voucher_type=$3, voucher_date=$4::date, cashbox_id=$5, party_type=$6, party_id=$7, party_name=$8,
           amount=$9, currency_code=$10, exchange_rate_to_usd=$11, amount_usd=$12,
           payment_method=$13, purpose=$14, description=$15, notes=$16,
           reference_document_type=$17, reference_document_no=$18,
           updated_at=now(),
           convert_to_currency_code=$19, convert_rate=$20, converted_amount=$21, usd_converted=$22
         WHERE id=$1 AND company_id=$2
         RETURNING id, voucher_no, status, purpose, updated_at`,
        [
          id,
          companyId,
          d.voucherType,
          vd,
          d.cashboxId ?? null,
          d.partyType ?? null,
          d.partyId ?? null,
          d.partyName.trim(),
          d.amount,
          currencyCode,
          exchangeRateToUsd,
          amountUsd,
          d.paymentMethod,
          purpose,
          description,
          d.notes ?? null,
          d.referenceDocumentType?.trim() || null,
          d.referenceDocumentNo?.trim() || null,
          ...(() => { const c = conversionOf({ amount: d.amount, currencyCode, convertToCurrencyCode: d.convertToCurrencyCode, convertRate: d.convertRate }); return [c.code, c.rate, c.amount]; })(),
          usdConverted,
        ],
      );

      // استبدال كامل للبنود دائماً عند التعديل (حتى لو أُرسلت فارغة — يعني
      // رجوعاً لسند أحادي الخزينة) — السند لا يزال DRAFT هنا فقط، لا أثر مالي بعد.
      await replaceVoucherLines(client, companyId, id, d.lines ?? [], currencyCode, exchangeRateToUsd, d.voucherType, userId, usdConverted);

      const prev = cur.rows[0];
      const linesAfter = await paymentLinesForAudit(client, companyId, id);
      const before = {
        voucherType: prev.voucher_type, partyName: prev.party_name, amount: Number(prev.amount), currencyCode: prev.currency_code,
        paymentMethod: prev.payment_method, purpose: prev.purpose, description: prev.description, paymentLines: linesBefore,
      };
      const after = { voucherType: d.voucherType, partyName: d.partyName.trim(), amount: d.amount, currencyCode, paymentMethod: d.paymentMethod, purpose, description, paymentLines: linesAfter };
      const nextPartyType = d.partyType === 'CUSTOMER' || d.partyType === 'SUPPLIER' ? d.partyType : null;
      const prevPartyType = prev.party_type === 'CUSTOMER' || prev.party_type === 'SUPPLIER' ? prev.party_type : null;
      const targetPartyType = nextPartyType ?? prevPartyType;
      if (targetPartyType) {
        const targetPartyId = (nextPartyType ? d.partyId : prev.party_id) ?? null;
        const targetPartyName = nextPartyType ? d.partyName.trim() : prev.party_name;
        await recordPartyAuditEvent(client, {
          companyId,
          userId,
          partyType: targetPartyType,
          partyId: targetPartyId,
          partyName: targetPartyName,
          action: 'VOUCHER_UPDATED',
          categoryGroup: 'FINANCIAL',
          entityType: 'voucher',
          entityId: id,
          referenceType: 'VOUCHER',
          referenceId: id,
          referenceNo: prev.voucher_no,
          status: 'DRAFT',
          amount: d.amount,
          currencyCode,
          description: `تعديل مسودة سند ${d.voucherType === 'RECEIPT' ? 'قبض' : 'صرف'} رقم ${prev.voucher_no} (${d.amount} ${currencyCode})`,
          before,
          after,
        });
      } else {
        await insertAuditLog(client, {
          companyId, userId, action: 'VOUCHER_UPDATED', entityType: 'voucher', entityId: id,
          details: { voucherNo: prev.voucher_no, amount: d.amount, currencyCode, before, after },
        });
      }

      await client.query('COMMIT');
      return reply.send({ ok: true, data: row.rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });

  // Financial confirm: lock voucher (DRAFT), cashbox + GL + invoice paid/remaining in one transaction.
  app.get('/:id/audit', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    if (!z.string().uuid().safeParse(id).success) return sendError(reply, 400, 'معرّف السند غير صالح', 'VALIDATION');
    const base = await getAuditTrail(getPool(), companyId, [{ type: 'voucher', id }]);
    if (base.length) return reply.send({ ok: true, data: base });
    // سندات سابقة لهذا السجل: نعرض ما هو مخزَّن على السند نفسه (لا مستخدم لاعتماد/إلغاء قديم).
    const v = (await getPool().query(`SELECT voucher_no, created_at, created_by_user_id, confirmed_at, cancelled_at FROM vouchers WHERE id=$1 AND company_id=$2`, [id, companyId])).rows[0];
    if (!v) return sendError(reply, 404, 'السند غير موجود', 'NOT_FOUND');
    const u = v.created_by_user_id ? (await getPool().query(`SELECT COALESCE(NULLIF(btrim(full_name),''), username) AS n FROM users WHERE id=$1`, [v.created_by_user_id])).rows[0]?.n ?? null : null;
    const mk = (a: string, at: unknown, name: string | null) => ({ id: `${a}-${id}`, at: new Date(at as string).toISOString(), action: a, label: AUDIT_ACTION_LABELS[a], userId: null, userName: name, entityType: 'voucher', reason: null, summary: `السند: ${v.voucher_no}`, changes: [] });
    const out = [mk('VOUCHER_CREATED', v.created_at, u)];
    if (v.confirmed_at) out.push(mk('VOUCHER_CONFIRMED', v.confirmed_at, null));
    if (v.cancelled_at) out.push(mk('VOUCHER_CANCELLED', v.cancelled_at, null));
    return reply.send({ ok: true, data: out, meta: { note: 'سند سابق لتفعيل سجل العمليات: المستخدم غير مسجّل لبعض الإجراءات.' } });
  });

  app.patch('/:id/confirm', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    if (!z.string().uuid().safeParse(id).success) {
      return sendError(reply, 400, 'معرّف السند غير صالح', 'VALIDATION');
    }

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await lockInvoiceBeforeVoucher(client, companyId, id);

      const v = await client.query(
        `SELECT * FROM vouchers WHERE id=$1 AND company_id=$2 FOR UPDATE`,
        [id, companyId],
      );
      if (!v.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'السند غير موجود', 'NOT_FOUND');
      }
      try { await assertFreshVersion(client, 'vouchers', companyId, id, v.rows[0].row_version); } catch (e) { await client.query('ROLLBACK'); throw e; }
      const row = v.rows[0];
      if (row.status !== 'DRAFT') {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'لا يمكن التأكيد في هذه الحالة', 'INVALID_STATE');
      }
      if (row.party_type === 'GL_ACCOUNT') {
        await assertVoucherUsableAccount(client, companyId, row.party_id);
      }

      await validateCustomerOrderVoucherLink(client,companyId,{referenceDocumentType:row.reference_document_type,referenceDocumentNo:row.reference_document_no,voucherType:row.voucher_type,partyType:row.party_type,partyId:row.party_id});
      const confirmationLines = await loadVoucherConfirmationLines(client, companyId, id);
      await assertVoucherPartyAndCashboxes(client, companyId, { partyType: row.party_type, partyId: row.party_id, cashboxIds: [row.cashbox_id, ...confirmationLines.map((l) => l.cashboxId)] });
      if (!row.cashbox_id && confirmationLines.length === 0) {
        await client.query('ROLLBACK');
        return sendError(reply, 400, 'يجب اختيار صندوق أو إضافة بند دفع واحد على الأقل قبل التأكيد', 'VALIDATION');
      }

      // سياسة العملات: عملة وسعر صرف السند نفسه — تُستخدَم لتحويل مبلغه لعملة
      // الفاتورة المرجعية قبل أي مقارنة/خصم (voucherRoutes.ts لا يفترض تطابق
      // العملتين إطلاقاً بعد الآن).
      const voucherCurrencyCode = String(row.currency_code || 'USD').trim().toUpperCase();
      const voucherExchangeRateToUsd =
        Number(row.exchange_rate_to_usd ?? 1) > 0 ? Number(row.exchange_rate_to_usd ?? 1) : 1;

      assertNoCheckOnInvoiceLink({ referenceDocumentType: row.reference_document_type, referenceDocumentNo: row.reference_document_no, hasCheck: (await client.query(`SELECT 1 FROM voucher_lines WHERE company_id=$1 AND voucher_id=$2 AND payment_method='CHECK' LIMIT 1`, [companyId, id])).rows.length > 0 });
      await validateSaleInvoiceReceiptVoucher(client, companyId, {
        voucherType: row.voucher_type,
        amount: Number(row.amount),
        referenceDocumentType: row.reference_document_type,
        referenceDocumentNo: row.reference_document_no,
        partyType: row.party_type,
        partyId: row.party_id,
        currencyCode: voucherCurrencyCode,
        exchangeRateToUsd: voucherExchangeRateToUsd,
        usdConverted: row.usd_converted !== false,
      });
      await validatePurchaseInvoicePaymentVoucher(client, companyId, {
        voucherType: row.voucher_type,
        amount: Number(row.amount),
        referenceDocumentType: row.reference_document_type,
        referenceDocumentNo: row.reference_document_no,
        partyType: row.party_type,
        partyId: row.party_id,
        currencyCode: voucherCurrencyCode,
        exchangeRateToUsd: voucherExchangeRateToUsd,
        usdConverted: row.usd_converted !== false,
      });
      await lockVoucherParty(client, companyId, row.party_type, row.party_id);
      await lockVoucherAccounts(client, companyId, confirmationLines.map((l) => l.checkId), [row.cashbox_id, ...confirmationLines.map((l) => l.cashboxId)]);

      await applyVoucherConfirmation(client, {
        companyId,
        voucherId: id,
        voucherNo: row.voucher_no,
        voucherDate:
          row.voucher_date instanceof Date
            ? row.voucher_date.toISOString().slice(0, 10)
            : String(row.voucher_date).slice(0, 10),
        voucherType: row.voucher_type,
        amount: Number(row.amount),
        currencyCode: String(row.currency_code || 'USD').trim().toUpperCase(),
        exchangeRateToUsd: Number(row.exchange_rate_to_usd ?? 1) > 0 ? Number(row.exchange_rate_to_usd ?? 1) : 1,
        amountUsd: row.usd_converted === false ? 0 : Number(row.amount_usd ?? 0) || computeUsd(Number(row.amount), Number(row.exchange_rate_to_usd ?? 1) || 1),
        usdConverted: row.usd_converted !== false,
        cashboxId: row.cashbox_id,
        partyType: row.party_type,
        partyId: row.party_id,
        partyName: row.party_name,
        description: row.description,
        userId,
        lines: confirmationLines,
      });

      // دفع بشيك مستلَم سابقاً — علامة "مصروف" فقط عند تأكيد سند الدفع فعلياً،
      // لا عند إضافته كبند بمسودة (قد تُحذف/تُعدَّل قبل التأكيد). إعادة التحقق
      // من حالة "مستلم" هنا (لا الاكتفاء بفحص وقت الإضافة) تمنع استخدام نفس
      // الشيك مرتين لو مرّ وقت بين إنشاء السند ومحاولات تأكيد متزامنة.
      for (const line of confirmationLines) {
        if (!line.checkId || !line.lineId) continue;
        const marked = await client.query<{ id: string; check_no: string; bank_name: string; amount: string; currency_code: string; party_type: string | null; party_id: string | null; party_name: string | null }>(
          `UPDATE checks SET status='PAID_OUT', used_in_voucher_line_id=$3, updated_at=now()
           WHERE id=$1 AND company_id=$2 AND status='RECEIVED'
           RETURNING id, check_no, bank_name, amount::text, currency_code, party_type, party_id, party_name`,
          [line.checkId, companyId, line.lineId],
        );
        if (!marked.rows.length) {
          await client.query('ROLLBACK');
          return sendError(reply, 400, 'أحد الشيكات المُختارة لم يعد متاحاً للدفع به', 'VALIDATION');
        }
        const chkHist = await client.query<{ id: string }>(
          `INSERT INTO check_status_history (check_id, from_status, to_status, note, changed_by_user_id)
           VALUES ($1,'RECEIVED','PAID_OUT',$2,$3) RETURNING id`,
          [line.checkId, `سند دفع ${row.voucher_no}`, userId],
        );
        const chk = marked.rows[0];
        if (chk.party_type === 'CUSTOMER' || chk.party_type === 'SUPPLIER') {
          await recordPartyAuditEvent(client, {
            companyId, userId, partyType: chk.party_type, partyId: chk.party_id, partyName: chk.party_name,
            action: 'CHECK_ENDORSED', categoryGroup: 'FINANCIAL', entityType: 'check', entityId: chk.id,
            referenceType: 'CHECK', referenceId: chk.id, referenceNo: chk.check_no, status: 'CONFIRMED',
            amount: Number(chk.amount), currencyCode: chk.currency_code,
            description: `تظهير شيك رقم ${chk.check_no} (${chk.bank_name}) بسند ${row.voucher_no}`,
            before: { status: 'RECEIVED' }, after: { status: 'PAID_OUT', voucherNo: row.voucher_no },
            eventKey: `CHK_HIST:${chkHist.rows[0].id}`,
          });
        }
        if ((row.party_type === 'CUSTOMER' || row.party_type === 'SUPPLIER') && (row.party_type !== chk.party_type || row.party_id !== chk.party_id)) {
          await recordPartyAuditEvent(client, {
            companyId, userId, partyType: row.party_type, partyId: row.party_id, partyName: row.party_name,
            action: 'CHECK_ENDORSED', categoryGroup: 'FINANCIAL', entityType: 'check', entityId: chk.id,
            referenceType: 'CHECK', referenceId: chk.id, referenceNo: chk.check_no, status: 'CONFIRMED',
            amount: Number(chk.amount), currencyCode: chk.currency_code,
            description: `استلام شيك مظهّر رقم ${chk.check_no} (${chk.bank_name}) بسند ${row.voucher_no}`,
            after: { status: 'PAID_OUT', checkNo: chk.check_no, voucherNo: row.voucher_no },
            eventKey: `CHK_END_SUP:${chk.id}`,
          });
        }
      }

      // استلام شيكات جديدة بسند القبض: يُنشأ سجل كل شيك بحالة «مستلم» عند التأكيد فقط، ويُربَط بالبند.
      if (row.voucher_type === 'RECEIPT') {
        const pendingChecks = await client.query<{ id: string; amount: string; check_details: {
          checkNo: string; bankName: string; accountHolderName?: string | null; beneficiaryName?: string | null; dueDate: string; imageData?: string | null;
        } }>(
          `SELECT id, amount, check_details FROM voucher_lines
            WHERE company_id=$1 AND voucher_id=$2 AND check_details IS NOT NULL AND check_id IS NULL
            ORDER BY sort_order ASC`,
          [companyId, id],
        );
        for (const pl of pendingChecks.rows) {
          const cd = pl.check_details;
          const created = await createCheck(client, {
            companyId,
            userId,
            checkNo: cd.checkNo,
            bankName: cd.bankName,
            accountHolderName: cd.accountHolderName ?? null,
            beneficiaryName: cd.beneficiaryName ?? null,
            partyType: row.party_type === 'CUSTOMER' || row.party_type === 'SUPPLIER' ? row.party_type : 'OTHER',
            partyId: row.party_id ?? null,
            partyName: row.party_name,
            amount: Number(pl.amount),
            currencyCode: voucherCurrencyCode,
            receivedDate:
              row.voucher_date instanceof Date ? row.voucher_date.toISOString().slice(0, 10) : String(row.voucher_date).slice(0, 10),
            dueDate: cd.dueDate,
            imageData: cd.imageData ?? null,
            sourceVoucherLineId: pl.id,
          });
          await client.query(`UPDATE voucher_lines SET check_id=$2 WHERE id=$1`, [pl.id, created.id]);
        }
      }

      await client.query(
        `UPDATE vouchers SET status='CONFIRMED', confirmed_at=now(), updated_at=now() WHERE id=$1 AND company_id=$2`,
        [id, companyId],
      );

      await applySaleInvoiceReceiptOnVoucherConfirm(client, companyId, userId, {
        voucherId: id,
        voucherType: row.voucher_type,
        amount: Number(row.amount),
        referenceDocumentType: row.reference_document_type,
        referenceDocumentNo: row.reference_document_no,
        partyType: row.party_type,
        partyId: row.party_id,
        currencyCode: voucherCurrencyCode,
        exchangeRateToUsd: voucherExchangeRateToUsd,
        usdConverted: row.usd_converted !== false,
      });
      await applyPurchaseInvoicePaymentOnVoucherConfirm(client, companyId, userId, {
        voucherId: id,
        voucherType: row.voucher_type,
        amount: Number(row.amount),
        referenceDocumentType: row.reference_document_type,
        referenceDocumentNo: row.reference_document_no,
        partyType: row.party_type,
        partyId: row.party_id,
        currencyCode: voucherCurrencyCode,
        exchangeRateToUsd: voucherExchangeRateToUsd,
        usdConverted: row.usd_converted !== false,
      });

      await saveVoucherBalanceSnapshot(client, companyId, id);

      if (row.party_type !== 'CUSTOMER' && row.party_type !== 'SUPPLIER') {
        await insertAuditLog(client, {
          companyId,
          userId,
          action: 'VOUCHER_CONFIRMED',
          entityType: 'voucher',
          entityId: id,
          details: {
            voucherNo: row.voucher_no,
            amount: Number(row.amount),
            currencyCode: voucherCurrencyCode,
            paymentMethod: row.payment_method,
          },
        });
      }
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { id, status: 'CONFIRMED' } });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err?.code === 'GL_UNBALANCED') return sendError(reply, 400, err.message || 'قيد محاسبي غير متوازن', 'GL_UNBALANCED');
      if (err?.code === '22P02') return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
      if (err?.code === '23503') return sendError(reply, 400, err.message || 'مرجع غير صالح', 'VALIDATION');
      if (err?.code === '23505') return sendError(reply, 409, err.message || 'تعارض في البيانات', 'CONFLICT');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });

  app.patch('/:id/cancel', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    if (!z.string().uuid().safeParse(id).success) {
      return sendError(reply, 400, 'معرّف السند غير صالح', 'VALIDATION');
    }

    const reason = String((req.body as { reason?: unknown } | null)?.reason ?? '').trim().slice(0, 500);
    if (reason.length < MIN_CANCEL_REASON) return sendError(reply, 400, 'اكتب سبب إلغاء السند', 'VALIDATION');

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await lockInvoiceBeforeVoucher(client, companyId, id);

      const v = await client.query(
        `SELECT * FROM vouchers WHERE id=$1 AND company_id=$2 FOR UPDATE`,
        [id, companyId],
      );
      if (!v.rows.length) {
        await client.query('ROLLBACK');
        return sendError(reply, 404, 'السند غير موجود', 'NOT_FOUND');
      }
      try { await assertFreshVersion(client, 'vouchers', companyId, id, v.rows[0].row_version); } catch (e) { await client.query('ROLLBACK'); throw e; }
      const row = v.rows[0];
      await lockVoucherParty(client, companyId, row.party_type, row.party_id);
      const { block, receivedChecks } = await checkVoucherCancel(client, companyId, row, true);
      if (block) {
        await client.query('ROLLBACK');
        return sendError(reply, block.statusCode, block.message, 'INVALID_STATE');
      }

      const cancellationLines = await loadVoucherConfirmationLines(client, companyId, id);
      if (row.status === 'CONFIRMED' && (row.cashbox_id || cancellationLines.length > 0)) {
        await lockVoucherAccounts(client, companyId, [], [row.cashbox_id, ...cancellationLines.map((l) => l.cashboxId)]);
        await applyVoucherCancellation(client, {
          companyId,
          voucherId: id,
          voucherNo: row.voucher_no,
          voucherType: row.voucher_type,
          amount: Number(row.amount),
          currencyCode: String(row.currency_code || 'USD').trim().toUpperCase(),
          exchangeRateToUsd: Number(row.exchange_rate_to_usd ?? 1) > 0 ? Number(row.exchange_rate_to_usd ?? 1) : 1,
          amountUsd: row.usd_converted === false ? 0 : Number(row.amount_usd ?? 0) || computeUsd(Number(row.amount), Number(row.exchange_rate_to_usd ?? 1) || 1),
          cashboxId: row.cashbox_id,
          userId,
          lines: cancellationLines,
        });

        for (const line of cancellationLines) {
          // إعادة الشيك «مستلم» تخص سند الدفع فقط؛ شيكات سند القبض تُعالَج أدناه (receivedChecks).
          if (!line.checkId || row.voucher_type !== 'PAYMENT') continue;
          const restored = await client.query(
            `UPDATE checks SET status='RECEIVED', used_in_voucher_line_id=NULL, updated_at=now()
             WHERE id=$1 AND company_id=$2 AND status='PAID_OUT' RETURNING id`,
            [line.checkId, companyId],
          );
          if (!restored.rows.length) continue;
          await client.query(
            `INSERT INTO check_status_history (check_id, from_status, to_status, note, changed_by_user_id)
             VALUES ($1,'PAID_OUT','RECEIVED',$2,$3)`,
            [line.checkId, `إلغاء سند دفع ${row.voucher_no}`, userId],
          );
        }
      }

      for (const c of receivedChecks) {
        await client.query(`UPDATE checks SET status='CANCELLED', updated_at=now() WHERE id=$1 AND company_id=$2 AND status='RECEIVED'`, [c.id, companyId]);
        const cHist = await client.query<{ id: string }>(
          `INSERT INTO check_status_history (check_id, from_status, to_status, note, changed_by_user_id)
           VALUES ($1,'RECEIVED','CANCELLED',$2,$3) RETURNING id`,
          [c.id, `إلغاء سند قبض ${row.voucher_no}`, userId],
        );
        if (c.party_type === 'CUSTOMER' || c.party_type === 'SUPPLIER') {
          await recordPartyAuditEvent(client, {
            companyId, userId, partyType: c.party_type, partyId: c.party_id, partyName: c.party_name,
            action: 'CHECK_CANCELLED', categoryGroup: 'FINANCIAL', entityType: 'check', entityId: c.id,
            referenceType: 'CHECK', referenceId: c.id, referenceNo: c.check_no, status: 'CANCELLED',
            amount: Number(c.amount), currencyCode: c.currency_code,
            description: `إلغاء شيك رقم ${c.check_no} تبعاً لإلغاء السند ${row.voucher_no}`,
            before: { status: 'RECEIVED' }, after: { status: 'CANCELLED' }, eventKey: `CHK_HIST:${cHist.rows[0].id}`,
          });
        }
      }

      if (row.status === 'CONFIRMED') {
        await releaseInvoicePaymentOnVoucherCancel(client, companyId, userId, {
          voucherType: row.voucher_type, amount: Number(row.amount), currencyCode: String(row.currency_code || 'USD').trim().toUpperCase(),
          exchangeRateToUsd: Number(row.exchange_rate_to_usd) || 1, referenceDocumentType: row.reference_document_type, referenceDocumentNo: row.reference_document_no,
        });
      }
      await client.query(
        `UPDATE vouchers SET status='CANCELLED', cancelled_at=now(), updated_at=now() WHERE id=$1 AND company_id=$2`,
        [id, companyId],
      );

      await insertAuditLog(client, {
        companyId,
        userId,
        action: 'VOUCHER_CANCELLED',
        entityType: 'voucher',
        entityId: id,
        details: {
          voucherNo: row.voucher_no,
          amount: Number(row.amount),
          wasStatus: row.status,
          reason,
          ...(row.party_type === 'CUSTOMER' || row.party_type === 'SUPPLIER'
            ? {
                _partyAudit: true,
                partyType: row.party_type,
                partyId: row.party_id,
                partyName: row.party_name,
                activityType: 'VOUCHER_CANCELLED',
                categoryGroup: 'FINANCIAL',
                referenceType: 'VOUCHER',
                referenceId: id,
                referenceNo: row.voucher_no,
                status: 'CANCELLED',
                currencyCode: String(row.currency_code || 'USD').trim().toUpperCase(),
                description: `إلغاء سند ${row.voucher_type === 'RECEIPT' ? 'قبض' : 'صرف'} رقم ${row.voucher_no} (${row.amount} ${row.currency_code})`,
                before: { status: row.status, amount: Number(row.amount), currencyCode: row.currency_code },
                after: { status: 'CANCELLED' },
                eventKey: `VC_CA:${id}`,
              }
            : {}),
        },
      });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { id, status: 'CANCELLED' } });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'INVALID_STATE') return sendError(reply, 400, err.message || ArabicErrors.validation, 'INVALID_STATE');
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err?.code === 'GL_UNBALANCED') return sendError(reply, 400, err.message || 'قيد محاسبي غير متوازن', 'GL_UNBALANCED');
      if (err?.code === '22P02') return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
      if (err?.code === '23503') return sendError(reply, 400, err.message || 'مرجع غير صالح', 'VALIDATION');
      if (err?.code === '23505') return sendError(reply, 409, err.message || 'تعارض في البيانات', 'CONFLICT');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });
};
