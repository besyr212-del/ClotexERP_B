import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest, userCan } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import {
  addAttachment, analyzeInvoiceForCustody, approveSettlement, cancelDraftCustody, cancelSettlement, closeCustody, createCustody, createPerson, createSettlement, custodySummary,
  disburseCustody, getCustodyDetail, listCustodies, personBalances, reopenCustody, returnRemaining, reverseMovement, searchHolders, updateCustody, updatePerson,
} from '../services/custodyService.js';
import { financeRoleGuard, financeTx, handleFinanceError } from './accountsTreeRoutes.js';

/**
 * العهد المالية (/api/custody) وتسوياتها (/api/custody-settlements). الصلاحيات مركزية: finance.custody و finance.custody_settlements.
 * التسليم/الإعادة سندات حقيقية بمحرك السندات نفسه؛ التسوية قيد GL عند الاعتماد؛ العكس بقيد عكسي — لا حذف.
 */
const uuid = z.string().uuid();
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const money = z.coerce.number().positive().max(1e12);

function guards(app: import('fastify').FastifyInstance) {
  app.addHook('preHandler', authenticateRequest);
  app.addHook('preHandler', financeRoleGuard);
  app.addHook('preHandler', async (req, reply) => {
    const p = req.params as Record<string, string> | undefined;
    for (const k of ['id', 'mid']) if (p?.[k] && !uuid.safeParse(p[k]).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
  });
}

const holder = z.object({ type: z.enum(['EMPLOYEE', 'EXTERNAL']), id: uuid });

export const custodyRoutes: FastifyPluginAsync = async (app) => {
  guards(app);

  app.get('/summary', async (req, reply) => reply.send({ ok: true, data: await custodySummary(getPool(), req.user!.companyId) }));

  app.get('/', async (req, reply) => {
    const q = req.query as Record<string, string>;
    return reply.send({ ok: true, data: await listCustodies(getPool(), req.user!.companyId, {
      status: q.status || undefined, holderId: q.holderId || undefined, overdue: q.overdue === '1', search: q.search?.trim() || undefined,
      purpose: q.purpose?.trim() || undefined, department: q.department?.trim() || undefined, currency: q.currency || undefined,
    }) });
  });

  // ───── الأشخاص ومستلمو العهد ─────
  app.get('/holders/search', async (req, reply) => reply.send({ ok: true, data: await searchHolders(getPool(), req.user!.companyId, String((req.query as Record<string, string>).q ?? '')) }));

  app.get('/persons', async (req, reply) => {
    const r = await getPool().query(`SELECT id, code, name, phone, relation_type, notes, is_active, created_at FROM custody_persons WHERE company_id=$1 ORDER BY name`, [req.user!.companyId]);
    return reply.send({ ok: true, data: r.rows });
  });
  const personBody = z.object({ name: z.string().trim().min(1).max(150), phone: z.string().trim().max(40).optional().nullable(), relationType: z.string().trim().max(120).optional().nullable(), notes: z.string().max(500).optional().nullable() });
  app.post('/persons', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const b = personBody.safeParse(req.body);
    if (!b.success) return sendError(reply, 400, 'بيانات الشخص غير صالحة', 'VALIDATION');
    try { return reply.status(201).send({ ok: true, data: { id: await financeTx((c) => createPerson(c, companyId, userId, b.data)) } }); }
    catch (e) { return handleFinanceError(reply, e); }
  });
  app.patch('/persons/:id', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const b = personBody.partial().extend({ isActive: z.boolean().optional(), reason: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, 'بيانات غير صالحة (سبب التعديل مطلوب)', 'VALIDATION');
    try { await financeTx((c) => updatePerson(c, companyId, userId, (req.params as { id: string }).id, b.data)); return reply.send({ ok: true }); }
    catch (e) { return handleFinanceError(reply, e); }
  });

  // ───── التقارير ─────
  app.get('/reports/by-person', async (req, reply) => reply.send({ ok: true, data: await personBalances(getPool(), req.user!.companyId) }));
  app.get('/reports/by-person/export', async (req, reply) => reply.send({ ok: true, data: await personBalances(getPool(), req.user!.companyId) }));
  app.get('/reports/by-purpose', async (req, reply) => {
    const rows = await listCustodies(getPool(), req.user!.companyId, { status: 'OPEN' });
    const m = new Map<string, { key: string; department: string | null; purpose: string; currency: string; count: number; balance: number }>();
    for (const r of rows) {
      const k = `${r.department ?? ''}|${r.purpose}|${r.currency}`;
      const e = m.get(k) ?? { key: k, department: r.department, purpose: r.purpose, currency: r.currency, count: 0, balance: 0 };
      e.count++; e.balance = Math.round((e.balance + r.balance) * 100) / 100; m.set(k, e);
    }
    return reply.send({ ok: true, data: [...m.values()] });
  });

  // ───── العهدة ─────
  const createBody = z.object({
    holder, purpose: z.string().trim().min(2).max(300), department: z.string().trim().max(120).optional().nullable(), responsibleUserId: uuid.optional().nullable(),
    currencyCode: z.string().trim().min(2).max(10), expectedSettlementDate: ymd.optional().nullable(), notes: z.string().max(1000).optional().nullable(), purchasing: z.boolean().optional(),
  });
  app.post('/', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const b = createBody.safeParse(req.body);
    if (!b.success) return sendError(reply, 400, 'بيانات العهدة غير صالحة', 'VALIDATION');
    try { return reply.status(201).send({ ok: true, data: await financeTx((c) => createCustody(c, companyId, userId, b.data)) }); }
    catch (e) { return handleFinanceError(reply, e); }
  });

  app.get('/:id', async (req, reply) => {
    try { return reply.send({ ok: true, data: await getCustodyDetail(getPool(), req.user!.companyId, (req.params as { id: string }).id) }); }
    catch (e) { return handleFinanceError(reply, e); }
  });
  app.get('/:id/audit', async (req, reply) => {
    const d = await getCustodyDetail(getPool(), req.user!.companyId, (req.params as { id: string }).id).catch((e) => e);
    if (d instanceof Error) return handleFinanceError(reply, d);
    return reply.send({ ok: true, data: d.audit });
  });
  app.get('/:id/print', async (req, reply) => {
    try { return reply.send({ ok: true, data: await getCustodyDetail(getPool(), req.user!.companyId, (req.params as { id: string }).id) }); }
    catch (e) { return handleFinanceError(reply, e); }
  });

  app.patch('/:id', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const b = z.object({ purpose: z.string().trim().min(2).max(300).optional(), department: z.string().trim().max(120).nullable().optional(), responsibleUserId: uuid.nullable().optional(),
      expectedSettlementDate: ymd.nullable().optional(), notes: z.string().max(1000).nullable().optional(), reason: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, 'بيانات غير صالحة (سبب التعديل مطلوب)', 'VALIDATION');
    try { await financeTx((c) => updateCustody(c, companyId, userId, (req.params as { id: string }).id, b.data)); return reply.send({ ok: true }); }
    catch (e) { return handleFinanceError(reply, e); }
  });

  const cashBody = z.object({ cashboxId: uuid, amount: money, date: ymd.optional(), notes: z.string().max(500).optional().nullable() });
  // اعتماد وصرف: الدفعة الأولى وكل دفعة إضافية (سند صرف حقيقي)
  app.post('/:id/disburse', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const b = cashBody.safeParse(req.body);
    if (!b.success) return sendError(reply, 400, 'بيانات الصرف غير صالحة', 'VALIDATION');
    try { return reply.status(201).send({ ok: true, data: await financeTx((c) => disburseCustody(c, companyId, userId, (req.params as { id: string }).id, b.data)) }); }
    catch (e) { return handleFinanceError(reply, e); }
  });
  // إعادة المتبقي (سند قبض حقيقي)
  app.post('/:id/return', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const b = cashBody.safeParse(req.body);
    if (!b.success) return sendError(reply, 400, 'بيانات الإعادة غير صالحة', 'VALIDATION');
    try { return reply.status(201).send({ ok: true, data: await financeTx((c) => returnRemaining(c, companyId, userId, (req.params as { id: string }).id, b.data)) }); }
    catch (e) { return handleFinanceError(reply, e); }
  });
  app.post('/:id/close', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    try { await financeTx((c) => closeCustody(c, companyId, userId, (req.params as { id: string }).id)); return reply.send({ ok: true }); }
    catch (e) { return handleFinanceError(reply, e); }
  });
  app.post('/:id/reopen', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    if (!userCan(req.user, 'finance.custody', 'approve')) return sendError(reply, 403, 'ليست لديك صلاحية إعادة فتح العهد', 'FORBIDDEN');
    const b = z.object({ reason: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, 'السبب مطلوب', 'VALIDATION');
    try { await financeTx((c) => reopenCustody(c, companyId, userId, (req.params as { id: string }).id, b.data.reason)); return reply.send({ ok: true }); }
    catch (e) { return handleFinanceError(reply, e); }
  });
  app.post('/:id/cancel', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const b = z.object({ reason: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, 'السبب مطلوب', 'VALIDATION');
    try { await financeTx((c) => cancelDraftCustody(c, companyId, userId, (req.params as { id: string }).id, b.data.reason)); return reply.send({ ok: true }); }
    catch (e) { return handleFinanceError(reply, e); }
  });
  // عكس حركة صندوق (صرف/إعادة) — قيد وحركة صندوق عكسيان
  app.post('/:id/movements/:mid/cancel', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const b = z.object({ reason: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, 'السبب مطلوب', 'VALIDATION');
    const p = req.params as { id: string; mid: string };
    try { await financeTx((c) => reverseMovement(c, companyId, userId, p.id, p.mid, b.data.reason)); return reply.send({ ok: true }); }
    catch (e) { return handleFinanceError(reply, e); }
  });

  // تحليل فاتورة مورد قبل التسوية (الحالات الأربع)
  app.get('/:id/invoice-check/:invoiceId', async (req, reply) => {
    const p = req.params as { id: string; invoiceId: string };
    if (!uuid.safeParse(p.invoiceId).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    try { return reply.send({ ok: true, data: await analyzeInvoiceForCustody(getPool(), req.user!.companyId, p.id, p.invoiceId) }); }
    catch (e) { return handleFinanceError(reply, e); }
  });
  app.get('/:id/invoices', async (req, reply) => {
    const { companyId } = req.user!;
    const q = String((req.query as Record<string, string>).q ?? '').trim();
    const r = await getPool().query(
      `SELECT pi.id, pi.invoice_no, pi.invoice_date, pi.total_amount, pi.remaining_amount, pi.currency_code, s.name AS supplier_name
         FROM purchase_invoices pi LEFT JOIN suppliers s ON s.id = pi.supplier_id
        WHERE pi.company_id=$1 AND pi.document_status='CONFIRMED' AND pi.currency_code = (SELECT currency_code FROM custodies WHERE id=$2 AND company_id=$1)
          AND ($3 = '' OR pi.invoice_no ILIKE '%'||$3||'%' OR s.name ILIKE '%'||$3||'%')
        ORDER BY pi.invoice_date DESC LIMIT 40`, [companyId, (req.params as { id: string }).id, q]);
    return reply.send({ ok: true, data: r.rows });
  });

  app.post('/:id/attachments', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const b = z.object({ settlementId: uuid.optional().nullable(), fileName: z.string().trim().min(1).max(200), contentType: z.string().min(3).max(80), data: z.string().min(10) }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, 'المرفق غير صالح', 'VALIDATION');
    try { return reply.status(201).send({ ok: true, data: { id: await financeTx((c) => addAttachment(c, companyId, userId, (req.params as { id: string }).id, b.data)) } }); }
    catch (e) { return handleFinanceError(reply, e); }
  });
  app.get('/:id/attachments/:mid', async (req, reply) => {
    const p = req.params as { id: string; mid: string };
    const r = await getPool().query(`SELECT file_name, content_type, data FROM custody_attachments WHERE id=$1 AND custody_id=$2 AND company_id=$3`, [p.mid, p.id, req.user!.companyId]);
    if (!r.rows.length) return sendError(reply, 404, 'المرفق غير موجود', 'NOT_FOUND');
    return reply.send({ ok: true, data: r.rows[0] });
  });
};

export const custodySettlementRoutes: FastifyPluginAsync = async (app) => {
  guards(app);
  const line = z.object({
    kind: z.enum(['EXPENSE', 'SUPPLIER_INVOICE', 'LINK_ONLY']), amount: money, glAccountId: uuid.optional().nullable(), purchaseInvoiceId: uuid.optional().nullable(),
    documentRef: z.string().trim().max(120).optional().nullable(), description: z.string().trim().max(300).optional().nullable(),
  });
  app.post('/', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const b = z.object({ custodyId: uuid, date: ymd.optional(), notes: z.string().max(500).optional().nullable(), lines: z.array(line).min(1).max(100) }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, 'بيانات التسوية غير صالحة', 'VALIDATION');
    try { return reply.status(201).send({ ok: true, data: await financeTx((c) => createSettlement(c, companyId, userId, b.data.custodyId, b.data)) }); }
    catch (e) { return handleFinanceError(reply, e); }
  });
  app.post('/:id/approve', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    try { return reply.send({ ok: true, data: await financeTx((c) => approveSettlement(c, companyId, userId, (req.params as { id: string }).id)) }); }
    catch (e) { return handleFinanceError(reply, e); }
  });
  app.post('/:id/cancel', async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const b = z.object({ reason: z.string().trim().min(3).max(300) }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, 'السبب مطلوب', 'VALIDATION');
    try { await financeTx((c) => cancelSettlement(c, companyId, userId, (req.params as { id: string }).id, b.data.reason)); return reply.send({ ok: true }); }
    catch (e) { return handleFinanceError(reply, e); }
  });
  app.get('/', async (req, reply) => {
    const q = req.query as Record<string, string>;
    const r = await getPool().query(
      `SELECT s.id, s.settlement_no, s.settlement_date, s.status, s.total_amount, c.custody_no, c.currency_code, c.id AS custody_id
         FROM custody_settlements s JOIN custodies c ON c.id = s.custody_id WHERE s.company_id=$1 AND ($2 = '' OR s.status = $2) ORDER BY s.created_at DESC LIMIT 500`, [req.user!.companyId, q.status ?? '']);
    return reply.send({ ok: true, data: r.rows });
  });
};
