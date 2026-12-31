import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import {
  createCheck,
  depositCheck,
  getCheckImage,
  dueSummary,
  checksPortfolioSummary,
  checkTimeline,
  listChecks,
  markCheckCleared,
  replaceReturnedCheck,
  returnCheck,
  updateCheckBeneficiary,
  type CheckStatus,
} from '../services/checksService.js';

const createBody = z.object({
  checkNo: z.string().min(1, 'رقم الشيك مطلوب'),
  bankName: z.string().min(1, 'اسم البنك مطلوب'),
  accountHolderName: z.string().optional().nullable(),
  beneficiaryName: z.string().trim().max(120).optional().nullable(),
  partyType: z.enum(['CUSTOMER', 'SUPPLIER', 'OTHER']).optional().nullable(),
  partyId: z.string().uuid().optional().nullable(),
  partyName: z.string().optional().nullable(),
  amount: z.coerce.number().positive(),
  currencyCode: z.string().min(1).default('USD'),
  receivedDate: z.string().optional().nullable(),
  dueDate: z.string().min(1, 'تاريخ الاستحقاق مطلوب'),
  imageData: z.string().optional().nullable(),
  needsReview: z.boolean().optional().default(false),
  checkKind: z.enum(['NORMAL', 'OPENING']).optional().default('NORMAL'),
  /** إلزامي للشيك الافتتاحي: هل قيمته مخصومة مسبقاً من رصيد العميل المستورد؟ */
  openingPreDeducted: z.boolean().optional().nullable(),
});

const depositBody = z.object({
  bankCashboxId: z.string().uuid(),
  depositDate: z.string().optional(),
});

const returnBody = z.object({
  note: z.string().optional().nullable(),
  returnDate: z.string().optional(),
  fee: z.object({
    amount: z.number().min(0),
    bearer: z.enum(['COMPANY', 'CUSTOMER', 'SUPPLIER', 'NONE']),
    reason: z.string().trim().max(300).optional().nullable(),
    cashboxId: z.string().uuid().optional().nullable(),
  }).optional().nullable(),
});

const clearBody = z.object({
  collectDate: z.string().optional(),
  note: z.string().trim().max(300).optional().nullable(),
  collectionFee: z.object({ amount: z.number().min(0), reason: z.string().trim().max(300).optional().nullable() }).optional().nullable(),
}).optional().nullable();

function isAccountant(role: string | undefined) {
  return role === 'admin' || role === 'accountant';
}

/** إقفال شيك مُعطى لمورد (اندفع/ارتدّ) قرار المحاسب أو المدير فقط. */
async function isPaidOutLocked(companyId: string, checkId: string, role: string | undefined): Promise<boolean> {
  if (isAccountant(role)) return false;
  const r = await getPool().query<{ status: string }>('SELECT status FROM checks WHERE id=$1 AND company_id=$2', [checkId, companyId]);
  return r.rows[0]?.status === 'PAID_OUT' || r.rows[0]?.status === 'CLEARED'; // الارتداد بعد التحصيل أيضاً للمحاسب/المدير فقط
}

export const checksRoutes: FastifyPluginAsync = async (app) => {
  // تنبيه الاستحقاق (للجرس): متأخر أو خلال 7 أيام.
  app.get('/due-summary', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    return reply.send({ ok: true, data: await dueSummary(companyId, 7) });
  });

  app.get('/summary', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    return reply.send({ ok: true, data: await checksPortfolioSummary(companyId) });
  });

  /** إعدادات حسابات الشيكات: حساب عمولات التحصيل وحساب رسوم الارتجاع (افتراضيهما 6231 و6232). */
  app.get('/accounting-settings', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const pool = getPool();
    const st = await pool.query(`SELECT collection_fee_account_id, return_fee_account_id FROM check_accounting_settings WHERE company_id=$1`, [companyId]);
    const defaults = await pool.query(`SELECT system_key, id FROM gl_accounts WHERE company_id=$1 AND system_key IN ('GL_CHECK_COLLECTION_FEES','GL_CHECK_RETURN_FEES')`, [companyId]);
    const expenses = await pool.query(`SELECT id, code, name FROM gl_accounts WHERE company_id=$1 AND account_type='EXPENSE' AND is_posting=true AND is_active=true ORDER BY code`, [companyId]);
    const def = (k: string) => defaults.rows.find((r) => r.system_key === k)?.id ?? null;
    return reply.send({ ok: true, data: {
      collectionFeeAccountId: st.rows[0]?.collection_fee_account_id ?? def('GL_CHECK_COLLECTION_FEES'),
      returnFeeAccountId: st.rows[0]?.return_fee_account_id ?? def('GL_CHECK_RETURN_FEES'),
      expenseAccounts: expenses.rows,
    } });
  });

  app.put('/accounting-settings', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const p = z.object({ collectionFeeAccountId: z.string().uuid().nullable(), returnFeeAccountId: z.string().uuid().nullable() }).safeParse(req.body);
    if (!p.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const pool = getPool();
    for (const id of [p.data.collectionFeeAccountId, p.data.returnFeeAccountId]) {
      if (!id) continue;
      const ok = await pool.query(`SELECT 1 FROM gl_accounts WHERE id=$1 AND company_id=$2 AND account_type='EXPENSE' AND is_posting=true`, [id, companyId]);
      if (!ok.rows.length) return sendError(reply, 400, 'الحساب المختار يجب أن يكون حساب مصروف قابلاً للترحيل', 'VALIDATION');
    }
    await pool.query(
      `INSERT INTO check_accounting_settings (company_id, collection_fee_account_id, return_fee_account_id) VALUES ($1,$2,$3)
       ON CONFLICT (company_id) DO UPDATE SET collection_fee_account_id=EXCLUDED.collection_fee_account_id, return_fee_account_id=EXCLUDED.return_fee_account_id, updated_at=now()`,
      [companyId, p.data.collectionFeeAccountId, p.data.returnFeeAccountId]);
    return reply.send({ ok: true });
  });

  app.get('/:id/timeline', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    try {
      return reply.send({ ok: true, data: await checkTimeline(companyId, id) });
    } catch (e) {
      return sendError(reply, 404, e instanceof Error ? e.message : 'الشيك غير موجود', 'NOT_FOUND');
    }
  });

  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const statusParam = q.status as CheckStatus | undefined;
    const sortBy = q.sortBy as 'dueDate' | 'amountDesc' | 'amountAsc' | 'receivedDesc' | 'receivedAsc' | 'openFirst' | undefined;
    const result = await listChecks(companyId, {
      status: statusParam,
      kind: q.kind === 'NORMAL' || q.kind === 'OPENING' ? q.kind : undefined,
      search: q.search?.trim() || undefined,
      currency: q.currency?.trim() || undefined,
      dueFrom: q.dueFrom?.trim() || undefined,
      dueTo: q.dueTo?.trim() || undefined,
      sortBy,
      page: q.page ? Number(q.page) : undefined,
      pageSize: q.pageSize ? Number(q.pageSize) : undefined,
    });
    return reply.send({ ok: true, ...result });
  });

  app.post('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const parsed = createBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    // الشيك الافتتاحي (يمسّ ترتيب الأرصدة الافتتاحية): للمحاسب أو المدير فقط
    if (d.checkKind === 'OPENING' && !isAccountant(req.user!.role)) return sendError(reply, 403, 'تسجيل الشيكات الافتتاحية من صلاحية المحاسب أو المدير', 'FORBIDDEN');

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const check = await createCheck(client, {
        companyId,
        userId,
        checkNo: d.checkNo,
        bankName: d.bankName,
        accountHolderName: d.accountHolderName,
        beneficiaryName: d.beneficiaryName,
        partyType: d.partyType,
        partyId: d.partyId,
        partyName: d.partyName,
        amount: d.amount,
        currencyCode: d.currencyCode,
        receivedDate: d.receivedDate ?? undefined,
        dueDate: d.dueDate,
        imageData: d.imageData,
        needsReview: d.needsReview,
        checkKind: d.checkKind,
        openingPreDeducted: d.checkKind === 'OPENING' ? d.openingPreDeducted : null,
      });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: check });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === '23505') return sendError(reply, 409, 'يوجد شيك بنفس الرقم والبنك مسبقاً', 'DUPLICATE');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });

  // تعديل اسم المستفيد (محاسب/مدير): حقل وصفي فقط، لا أثر على الحالة أو القيود أو الأرصدة.
  app.patch('/:id/beneficiary', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    if (!isAccountant(req.user!.role)) return sendError(reply, 403, 'تعديل اسم المستفيد من صلاحية المحاسب أو المدير', 'FORBIDDEN');
    const body = z.object({ beneficiaryName: z.string().trim().max(120).nullable() }).safeParse(req.body);
    if (!z.string().uuid().safeParse(id).success || !body.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      return reply.send({ ok: true, data: await updateCheckBeneficiary(companyId, userId, id, body.data.beneficiaryName) });
    } catch (error) {
      const err = error as { code?: string; message?: string };
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    }
  });

  app.get('/:id/image', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    if (!z.string().uuid().safeParse(id).success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      return reply.send({ ok: true, data: { image: await getCheckImage(companyId, id) } });
    } catch (error) {
      const err = error as { code?: string; message?: string };
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    }
  });

  app.post('/:id/deposit', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = depositBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const check = await depositCheck(client, {
        companyId,
        checkId: id,
        bankCashboxId: d.bankCashboxId,
        depositDate: d.depositDate,
        userId,
      });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: check });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err?.code === 'INVALID_STATE') return sendError(reply, 400, err.message || 'حالة غير صالحة', 'INVALID_STATE');
      if (err?.code === 'GL_UNBALANCED') return sendError(reply, 400, err.message || 'قيد محاسبي غير متوازن', 'GL_UNBALANCED');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });

  app.post('/:id/clear', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    if (await isPaidOutLocked(companyId, id, req.user!.role)) return sendError(reply, 403, 'إقفال الشيك المُعطى للمستفيد من صلاحية المحاسب أو المدير', 'FORBIDDEN');

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const cb = clearBody.safeParse(req.body ?? {});
      if (!cb.success) { await client.query('ROLLBACK'); return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION'); }
      const check = await markCheckCleared(client, { companyId, checkId: id, userId, collectDate: cb.data?.collectDate, note: cb.data?.note ?? null, collectionFee: cb.data?.collectionFee ?? null });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: check });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err?.code === 'INVALID_STATE') return sendError(reply, 400, err.message || 'حالة غير صالحة', 'INVALID_STATE');
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });

  app.post('/:id/replace', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const p = z.object({
      kind: z.enum(['CHEQUE', 'CASH', 'BANK_TRANSFER', 'LEFT_ON_CUSTOMER']),
      referenceType: z.string().max(40).optional().nullable(), referenceId: z.string().uuid().optional().nullable(), note: z.string().trim().max(300).optional().nullable(),
    }).safeParse(req.body);
    if (!p.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await replaceReturnedCheck(client, { companyId, checkId: id, ...p.data, userId });
      await client.query('COMMIT');
      return reply.send({ ok: true });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err?.code === 'INVALID_STATE' || err?.code === 'VALIDATION' || err?.code === 'CONFLICT') return sendError(reply, 400, err.message || 'طلب غير صالح', err.code);
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });

  app.post('/:id/return', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = returnBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    if (await isPaidOutLocked(req.user!.companyId, id, req.user!.role)) return sendError(reply, 403, 'إقفال الشيك المُعطى للمستفيد من صلاحية المحاسب أو المدير', 'FORBIDDEN');

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const check = await returnCheck(client, {
        companyId,
        checkId: id,
        note: d.note,
        returnDate: d.returnDate,
        userId,
        fee: d.fee ?? null,
      });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: check });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err?.code === 'INVALID_STATE') return sendError(reply, 400, err.message || 'حالة غير صالحة', 'INVALID_STATE');
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'GL_UNBALANCED') return sendError(reply, 400, err.message || 'قيد محاسبي غير متوازن', 'GL_UNBALANCED');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });
};
