import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { getPool } from '../db/pool.js';
import { authenticateRequest, canPrice } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import {
  createIntakeOperation,
  finalizeIntakeOperation,
  getIntakeOperationById,
  listIntakeOperations,
} from '../services/intakeOperationService.js';
import {
  assertExpectedRollsCount,
  getIntakeOperationReview,
  removeIntakeOperationRoll,
  updateIntakeOperationRoll,
} from '../services/intakeOperationReviewService.js';

function handleServiceError(reply: FastifyReply, e: unknown) {
  const err = e as { code?: string; message?: string; issues?: unknown };
  if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
  if (err.code === 'INVALID_STATE') return sendError(reply, 400, err.message || 'حالة غير صالحة', 'INVALID_STATE');
  if (err.code === 'INVALID_STOCK') return sendError(reply, 400, err.message || 'مخزون غير صالح', 'INVALID_STOCK');
  if (err.code === 'VALIDATION') return sendError(reply, 400, err.message || 'بيانات غير صالحة', 'VALIDATION');
  if (err.issues) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
  throw e;
}

export const intakeOperationRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const scope = (req.query as { scope?: string }).scope === 'all' ? 'all' : 'pending';
    const client = await getPool().connect();
    try {
      return reply.send({ ok: true, data: await listIntakeOperations(client, companyId, scope) });
    } finally {
      client.release();
    }
  });

  app.get('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      const op = await getIntakeOperationById(client, companyId, id);
      if (!op) return sendError(reply, 404, 'عملية الإدخال غير موجودة', 'NOT_FOUND');
      const cnt = await client.query<{ n: string }>('SELECT count(*)::text AS n FROM fabric_rolls WHERE intake_operation_id=$1 AND company_id=$2', [id, companyId]);
      return reply.send({ ok: true, data: { ...op, rolls_count: Number(cnt.rows[0]?.n ?? 0) } });
    } finally {
      client.release();
    }
  });

  /** مراجعة العملية: بياناتها + كل أتوابها (بلا بيانات مالية). */
  app.get('/:id/rolls', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const client = await getPool().connect();
    try {
      return reply.send({ ok: true, data: await getIntakeOperationReview(client, companyId, id) });
    } catch (e: unknown) {
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });

  app.patch('/:id/rolls/:rollId', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id, rollId } = req.params as { id: string; rollId: string };
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const result = await updateIntakeOperationRoll(client, companyId, userId, id, rollId, req.body);
      await client.query('COMMIT');
      return reply.send({ ok: true, data: result });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });

  app.delete('/:id/rolls/:rollId', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id, rollId } = req.params as { id: string; rollId: string };
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const result = await removeIntakeOperationRoll(client, companyId, userId, id, rollId, req.body);
      await client.query('COMMIT');
      return reply.send({ ok: true, data: result });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });

  app.post('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = await createIntakeOperation(client, companyId, userId, req.body);
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: row });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });

  app.post('/:id/finalize', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await assertExpectedRollsCount(client, companyId, id, (req.body as { expectedRollsCount?: unknown } | undefined)?.expectedRollsCount);
      const result = await finalizeIntakeOperation(client, companyId, userId, id, req.body, canPrice(req.user, 'sales.invoices'));
      await client.query('COMMIT');
      return reply.send({ ok: true, data: result });
    } catch (e: unknown) {
      await client.query('ROLLBACK');
      return handleServiceError(reply, e);
    } finally {
      client.release();
    }
  });
};
