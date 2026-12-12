import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { ALL_STAGES, advanceDm, cancelDm, createDm, dmKpis, getDm, holdDm, listDm, reassignDm, resubmitDm, resumeDm, returnDm, setProgress, setSpec } from '../services/directMfgService.js';

const uuid = z.string().uuid(); const date = z.string().date();
const color = z.object({ name: z.string().min(1).max(100), code: z.string().max(40).optional(), qty: z.number().positive() });
const createSchema = z.object({
  customerId: uuid.nullable().optional(), prospectName: z.string().max(200).nullable().optional(), materialName: z.string().min(1).max(200), description: z.string().max(4000).nullable().optional(),
  spec: z.record(z.unknown()).optional(), totalQty: z.number().positive(), unitType: z.enum(['meter', 'yard', 'kg']).optional(), colors: z.array(color).max(100).optional(),
  needsTech: z.boolean().optional(), needsFinishing: z.boolean().optional(), route: z.array(z.enum(ALL_STAGES)).max(7).optional(), priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']).optional(),
  expectedReadyDate: date.nullable().optional(), deliveryDate: date.nullable().optional(), notes: z.string().max(2000).nullable().optional(), salesUserId: uuid.nullable().optional(),
  techUserId: uuid.nullable().optional(), mfgUserId: uuid.nullable().optional(), sampleId: uuid.nullable().optional(), customerOrderId: uuid.nullable().optional(), customerOrderLineId: uuid.nullable().optional(), fabricItemId: uuid.nullable().optional(),
}).strict();

/** التصنيع المباشر لخامة جديدة: صلاحيات مستقلة (directmfg.*) تُفحص بالخدمة؛ لا حركات مخزنية أو مالية أو أوامر إنتاج. */
export const directMfgRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', async (req, reply) => { await authenticateRequest(req, reply); });
  async function run<T>(reply: FastifyReply, fn: (db: import('pg').PoolClient) => Promise<T>, write = true) {
    const db = await getPool().connect();
    try {
      if (write) await db.query('BEGIN');
      const data = await fn(db);
      if (write) await db.query('COMMIT');
      return { ok: true, data };
    } catch (e) {
      if (write) await db.query('ROLLBACK');
      const err = e as { code?: string; message: string };
      const map: Record<string, number> = { NOT_FOUND: 404, CONFLICT: 409, VALIDATION: 400, FORBIDDEN: 403 };
      if (err.code && map[err.code]) return sendError(reply, map[err.code], err.message, err.code);
      throw e;
    } finally { db.release(); }
  }
  const idp = (req: { params: unknown }) => (req.params as { id: string }).id;
  const ok = (v: string) => uuid.safeParse(v).success;
  const bad = (reply: FastifyReply) => sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');

  app.get('/', async (req, reply) => {
    const q = z.object({ status: z.string().max(40).optional(), q: z.string().max(100).optional(), customerId: uuid.optional(), mine: z.preprocess((v) => v === 'true', z.boolean()).optional(), overdue: z.preprocess((v) => v === 'true', z.boolean()).optional() }).safeParse(req.query);
    if (!q.success) return bad(reply);
    return run(reply, (db) => listDm(db, req.user!, q.data), false);
  });
  app.get('/kpis', async (req, reply) => run(reply, (db) => dmKpis(db, req.user!), false));
  app.get('/:id', async (req, reply) => (ok(idp(req)) ? run(reply, (db) => getDm(db, req.user!, idp(req)), false) : bad(reply)));
  app.post('/', async (req, reply) => {
    const b = createSchema.safeParse(req.body ?? {}); if (!b.success) return bad(reply);
    const r = await run(reply, (db) => createDm(db, req.user!, b.data)); if ((r as { ok?: boolean }).ok) reply.code(201); return r;
  });
  app.post('/:id/advance', async (req, reply) => {
    const b = z.object({ from: z.string().max(40), note: z.string().max(1000).nullable().optional() }).strict().safeParse(req.body ?? {});
    if (!ok(idp(req)) || !b.success) return bad(reply);
    return run(reply, (db) => advanceDm(db, req.user!, idp(req), b.data.from, b.data.note));
  });
  app.put('/:id/spec', async (req, reply) => {
    const b = z.object({ spec: z.record(z.unknown()).optional(), description: z.string().max(4000).nullable().optional() }).strict().safeParse(req.body ?? {});
    if (!ok(idp(req)) || !b.success) return bad(reply);
    return run(reply, async (db) => { await setSpec(db, req.user!, idp(req), b.data); return { updated: true }; });
  });
  app.put('/:id/progress', async (req, reply) => {
    const b = z.object({ expectedReadyDate: date.nullable().optional(), mfgUserId: uuid.nullable().optional(), note: z.string().max(1000).nullable().optional() }).strict().safeParse(req.body ?? {});
    if (!ok(idp(req)) || !b.success) return bad(reply);
    return run(reply, async (db) => { await setProgress(db, req.user!, idp(req), b.data); return { updated: true }; });
  });
  const reasonRoute = (path: string, fn: typeof holdDm) => app.post(`/:id/${path}`, async (req, reply) => {
    const b = z.object({ reason: z.string().min(1).max(1000) }).strict().safeParse(req.body ?? {});
    if (!ok(idp(req)) || !b.success) return bad(reply);
    return run(reply, (db) => fn(db, req.user!, idp(req), b.data.reason));
  });
  reasonRoute('hold', holdDm); reasonRoute('cancel', cancelDm); reasonRoute('return', returnDm);
  app.post('/:id/resume', async (req, reply) => (ok(idp(req)) ? run(reply, (db) => resumeDm(db, req.user!, idp(req))) : bad(reply)));
  app.post('/:id/resubmit', async (req, reply) => {
    const b = z.object({ description: z.string().max(4000).nullable().optional(), spec: z.record(z.unknown()).optional(), totalQty: z.number().positive().optional(), colors: z.array(color).max(100).optional(), notes: z.string().max(2000).nullable().optional() }).strict().safeParse(req.body ?? {});
    if (!ok(idp(req)) || !b.success) return bad(reply);
    return run(reply, (db) => resubmitDm(db, req.user!, idp(req), b.data));
  });
  app.post('/:id/reassign', async (req, reply) => {
    const b = z.object({ salesUserId: uuid.nullable().optional(), techUserId: uuid.nullable().optional(), mfgUserId: uuid.nullable().optional(), reason: z.string().min(1).max(1000) }).strict().safeParse(req.body ?? {});
    if (!ok(idp(req)) || !b.success) return bad(reply);
    const { reason, ...rest } = b.data;
    return run(reply, async (db) => { await reassignDm(db, req.user!, idp(req), rest, reason); return { updated: true }; });
  });
};
