import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { getPeriodLock, setPeriodLock } from '../services/accountingPeriodLockService.js';

export const accountingPeriodLockRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    return reply.send({ ok: true, data: await getPeriodLock(getPool(), req.user!.companyId) });
  });
  app.put('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const p = z.object({ lockedThrough: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(), reason: z.string().trim().min(3).max(500) }).safeParse(req.body);
    if (!p.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    try {
      return reply.send({ ok: true, data: await setPeriodLock(getPool(), req.user!.companyId, req.user!.sub, p.data) });
    } catch (e) {
      const err = e as { code?: string; message?: string };
      if (err.code === 'VALIDATION') return sendError(reply, 400, err.message || 'غير صالح', 'VALIDATION');
      throw e;
    }
  });
};
