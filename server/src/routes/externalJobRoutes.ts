import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { getPool } from '../db/pool.js';
import { authenticateRequest, userCan } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { externalManufacturingRoutes } from './externalManufacturingRoutes.js';
import { canManageCatalog } from '../services/externalMfgAccess.js';
import {
  createExternalJob,
  listExternalJobs,
  getExternalJobById,
  confirmExternalJob,
  receiveExternalJobLine,
  setExternalJobFee,
  setExternalJobProcessingPricing,
  postExternalJobFee,
  voidExternalJob,
  updateExternalJobDraftRolls,
  updateExternalJobDraftServices,
  listPreparationTypes,
  createPreparationType,
  updatePreparationType,
  createProcessingExternalJob,
  editProcessingExternalJob,
  voidProcessingExternalJob,
} from '../services/externalJobService.js';
import {
  createExternalJobReceipt,
  getExternalJobReceipt,
  approveExternalJobReceiptShortage,
} from '../services/externalJobReceiptService.js';

function handleServiceError(reply: FastifyReply, e: unknown) {
  const err = e as { code?: string; message?: string; issues?: unknown };
  if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
  if (err.code === 'INVALID_STATE') return sendError(reply, 400, err.message || 'حالة غير صالحة', 'INVALID_STATE');
  if (err.code === 'INVALID_STOCK') return sendError(reply, 400, err.message || 'مخزون غير صالح', 'INVALID_STOCK');
  if (err.code === 'VALIDATION') return sendError(reply, 400, err.message || 'بيانات غير صالحة', 'VALIDATION');
  if (err.code === 'BARCODE_CONFLICT') return reply.status(409).send({ ok: false, message: err.message, code: 'BARCODE_CONFLICT', conflicts: (e as { conflicts?: unknown }).conflicts });
  if (err.code === 'DUPLICATE') return sendError(reply, 409, err.message || 'مكرَّر', 'DUPLICATE');
  if (err.code === 'PASSWORD_INVALID') return sendError(reply, 403, 'كلمة المرور غير صحيحة', 'PASSWORD_INVALID');
  if (err.code === 'REAUTH_RATE_LIMITED') return sendError(reply, 429, err.message || 'محاولات كثيرة جداً', 'REAUTH_RATE_LIMITED');
  if (err.issues) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
  throw e;
}

/** تسعير أجرة المهام الخارجية — محصور بالمحاسب أو المدير (الدور الوحيد الشامل بهذا النظام). */
function isPricingAllowed(user: { role: string } | undefined): boolean {
  return user?.role === 'admin' || user?.role === 'accountant';
}

export const externalJobRoutes: FastifyPluginAsync = async (app) => {
  await app.register(externalManufacturingRoutes);
  app.get('/customer-order-lines', { preHandler: authenticateRequest }, async (req, reply) => {
    const search = String((req.query as Record<string,string>).search || '').trim().slice(0, 100);
    const data = await getPool().query(`SELECT o.id AS order_id,o.order_no,c.name AS customer_name,
      l.id AS line_id,l.line_no,l.material_name,l.color_name,l.color_code
      FROM customer_orders o JOIN customer_order_lines l ON l.order_id=o.id AND l.company_id=o.company_id
      JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
      WHERE o.company_id=$1 AND o.status NOT IN ('draft','cancelled','completed')
      AND ($2='' OR o.order_no ILIKE '%'||$2||'%' OR c.name ILIKE '%'||$2||'%' OR l.color_name ILIKE '%'||$2||'%')
      ORDER BY o.order_date DESC,o.id,l.line_no LIMIT 100`, [req.user!.companyId,search]);
    return reply.send({ok:true,data:data.rows});
  });
  // ===== Preparation types ("مصنعية") — مُسجَّلة قبل '/:id' كمسارات حرفية =====
  app.get('/preparation-types', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const pool = getPool();
    const data = await listPreparationTypes(pool, companyId, q.includeInactive === 'true');
    return reply.send({ ok: true, data });
  });

  app.post('/preparation-types', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canManageCatalog(req.user)) return sendError(reply, 403, 'إدارة دليل الخدمات بصلاحية مستقلة', 'FORBIDDEN');
    const { companyId } = req.user!;
    const pool = getPool();
    try {
      const data = await createPreparationType(pool, companyId, req.body);
      return reply.status(201).send({ ok: true, data });
    } catch (e: unknown) {
      return handleServiceError(reply, e);
    }
  });

  app.patch('/preparation-types/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canManageCatalog(req.user)) return sendError(reply, 403, 'إدارة دليل الخدمات بصلاحية مستقلة', 'FORBIDDEN');
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    try {
      const data = await updatePreparationType(pool, companyId, id, req.body);
      return reply.send({ ok: true, data });
    } catch (e: unknown) {
      return handleServiceError(reply, e);
    }
  });

  // ===== Processing ("مصنعية") dispatch =====
  app.post('/processing', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    // الإرسال المباشر يتبع صلاحية الإنشاء فقط (لا اعتماد إضافي)؛ المسودة خيار اختياري يؤكدها صاحب الصلاحية لاحقاً.
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await createProcessingExternalJob(client, companyId, userId, req.body);
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: result });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });

  app.patch('/:id/processing', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await editProcessingExternalJob(client, companyId, userId, id, req.body);
      await client.query('COMMIT');
      return reply.send({ ok: true });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });

  app.post('/:id/void-processing', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await voidProcessingExternalJob(client, companyId, userId, id, req.body);
      await client.query('COMMIT');
      return reply.send({ ok: true });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });

  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const pool = getPool();
    const result = await listExternalJobs(pool, companyId, {
      search: q.search,
      supplierId: q.supplierId,
      documentStatus: q.documentStatus,
      dateFrom: q.dateFrom,
      dateTo: q.dateTo,
      jobKind: q.jobKind,
      lifecycle: q.lifecycle,
      page: q.page ? parseInt(q.page, 10) : undefined,
      pageSize: q.pageSize ? parseInt(q.pageSize, 10) : undefined,
    });
    return reply.send({ ok: true, ...result });
  });

  app.get('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const data = await getExternalJobById(pool, companyId, id);
    if (!data) return sendError(reply, 404, 'المهمة الخارجية غير موجودة', 'NOT_FOUND');
    return reply.send({ ok: true, data });
  });

  app.post('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await createExternalJob(client, companyId, userId, req.body);
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: result });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });

  app.post('/:id/confirm', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await confirmExternalJob(client, companyId, userId, id);
      await client.query('COMMIT');
      return reply.send({ ok: true });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });

  app.put('/:id/draft-rolls', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const body = req.body as { rollIds?: unknown } | null;
    const rollIds = Array.isArray(body?.rollIds) ? (body!.rollIds as unknown[]).map(String) : null;
    if (!rollIds) return sendError(reply, 400, 'قائمة الأتواب مطلوبة', 'VALIDATION');
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const data = await updateExternalJobDraftRolls(client, companyId, userId, id, rollIds);
      await client.query('COMMIT');
      return reply.send({ ok: true, data });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });

  app.put('/:id/draft-services', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const body = req.body as { quantities?: unknown } | null;
    if (!Array.isArray(body?.quantities)) return sendError(reply, 400, 'كميات الخدمات مطلوبة', 'VALIDATION');
    const quantities: Array<number | null> = [];
    for (const item of body!.quantities as unknown[]) {
      if (item === null || item === '') {
        quantities.push(null);
      } else {
        const n = Number(item);
        if (!Number.isFinite(n)) return sendError(reply, 400, 'كمية الخدمة يجب أن تكون رقماً صالحاً', 'VALIDATION');
        quantities.push(n);
      }
    }
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const data = await updateExternalJobDraftServices(client, companyId, id, quantities);
      await client.query('COMMIT');
      return reply.send({ ok: true, data });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });

  app.post('/:id/lines/:lineId/receive', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { lineId } = req.params as { id: string; lineId: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await receiveExternalJobLine(client, companyId, userId, lineId, req.body);
      await client.query('COMMIT');
      return reply.send({ ok: true });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });

  app.post('/:id/fee', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    if (!isPricingAllowed(req.user)) return sendError(reply, 403, 'ليس لديك صلاحية التسعير', 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await setExternalJobFee(client, companyId, id, req.body);
      await client.query('COMMIT');
      return reply.send({ ok: true });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });

  app.post('/:id/pricing', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    if (!isPricingAllowed(req.user)) return sendError(reply, 403, 'ليس لديك صلاحية التسعير', 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await setExternalJobProcessingPricing(client, companyId, id, req.body);
      await client.query('COMMIT');
      return reply.send({ ok: true });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });

  app.post('/:id/post-fee', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    if (!isPricingAllowed(req.user)) return sendError(reply, 403, 'ليس لديك صلاحية التسعير', 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await postExternalJobFee(client, companyId, userId, id);
      await client.query('COMMIT');
      return reply.send({ ok: true });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });

  // الاستلام الموحَّد لمهمة مصنعية — متاح لموظف المستودع (لا تقييد صلاحية
  // هنا)، بخلاف اعتماد الفرق كفاقد بالأسفل الذي يبقى محصوراً بالمحاسب/المدير.
  app.get('/:id/receipt', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const result = await getExternalJobReceipt(getPool(), companyId, id);
    return reply.send({ ok: true, data: result });
  });

  app.post('/:id/receipt', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await createExternalJobReceipt(client, companyId, userId, id, req.body);
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: result });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });

  app.post('/:id/receipt/approve-shortage', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    if (!isPricingAllowed(req.user)) return sendError(reply, 403, 'ليس لديك صلاحية اعتماد النقص', 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await approveExternalJobReceiptShortage(client, companyId, userId, id, req.body);
      await client.query('COMMIT');
      return reply.send({ ok: true, data: result });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });

  app.post('/:id/void', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const body = (req.body as Record<string, unknown>) || {};
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await voidExternalJob(client, companyId, userId, id, typeof body.reason === 'string' ? body.reason : null);
      await client.query('COMMIT');
      return reply.send({ ok: true });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });
};
