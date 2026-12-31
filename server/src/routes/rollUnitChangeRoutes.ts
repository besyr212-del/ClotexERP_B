import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { authenticateRequest, type JwtPayload } from '../middleware/auth.js';
import { sendError, sendKnownRefusal } from '../middleware/errorHandler.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { getPool } from '../db/pool.js';
import { withTx } from '../services/fabricTaxonomyService.js';
import { applyUnitChange, listUnitOperations, operationDetails, previewUnitChange, resolveRollsByClassification, undoUnitChange } from '../services/rollUnitChangeService.js';

export type RollUnitAction = 'change' | 'undo';
/** المدير دائماً، وغيره بصلاحية صريحة فقط. */
export function canRollUnit(user: JwtPayload | undefined, action: RollUnitAction): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const code = action === 'change' ? 'inventory.change_roll_unit' : 'inventory.undo_roll_unit';
  return (user.permissions ?? []).includes(code) || (user.matrix ?? []).includes(`p:${code}`);
}

const uuid = z.string().uuid();
const target = z.enum(['KG', 'METER']);
const selection = z.object({
  rollIds: z.array(uuid).min(1).max(5000).optional(),
  barcodes: z.array(z.string().trim().min(1).max(100)).min(1).max(5000).optional(),
  itemId: uuid.optional(), colorId: uuid.nullable().optional(),
  targetUnit: target,
  overrides: z.record(z.coerce.number().positive()).optional(),
}).refine((b) => b.rollIds || b.barcodes || b.itemId, 'حدّد أتواباً أو تصنيفاً');

function fail(reply: FastifyReply, e: unknown) {
  const x = e as { code?: string; message?: string; conflicts?: string[] };
  const status = x.code === 'NOT_FOUND' ? 404 : x.code === 'CONFLICT' ? 409 : x.code === 'VALIDATION' ? 400 : 500;
  if (status === 500 && sendKnownRefusal(e, reply)) return reply;
  if (status === 500) return sendError(reply, 500, ArabicErrors.server ?? 'خطأ داخلي', 'SERVER_ERROR');
  return reply.status(status).send({ ok: false, message: x.message, code: x.code, conflicts: x.conflicts });
}

export const rollUnitChangeRoutes: FastifyPluginAsync = async (app) => {
  const guard = (action: RollUnitAction) => async (req: any, reply: FastifyReply) => {
    await authenticateRequest(req, reply);
    if (reply.sent) return;
    if (!canRollUnit(req.user, action)) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
  };
  const ids = async (req: any, b: z.infer<typeof selection>) =>
    b.rollIds ?? (b.barcodes
      ? (await getPool().query(`SELECT id FROM fabric_rolls WHERE company_id=$1 AND barcode = ANY($2::text[])`, [req.user.companyId, b.barcodes])).rows.map((r: { id: string }) => r.id)
      : await resolveRollsByClassification(getPool() as never, req.user.companyId, b.itemId!, b.colorId ?? null, b.targetUnit));

  app.post('/preview', { preHandler: guard('change') }, async (req, reply) => {
    const b = selection.safeParse(req.body);
    if (!b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const rollIds = await ids(req, b.data);
      if (!rollIds.length) return reply.send({ ok: true, data: { targetUnit: b.data.targetUnit, rows: [], blocked: 0, ready: 0, skipped: 0 } });
      return reply.send({ ok: true, data: await previewUnitChange(getPool() as never, { companyId: req.user!.companyId, rollIds, targetUnit: b.data.targetUnit, overrides: b.data.overrides }) });
    } catch (e) { return fail(reply, e); }
  });

  app.post('/apply', { preHandler: guard('change') }, async (req, reply) => {
    const b = selection.and(z.object({ reason: z.string().trim().min(3).max(500), requestKey: z.string().trim().min(8).max(100) })).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const rollIds = await ids(req, b.data);
      const data = await withTx((c) => applyUnitChange(c as never, { companyId: req.user!.companyId, userId: req.user!.sub, rollIds, targetUnit: b.data.targetUnit, overrides: b.data.overrides, reason: b.data.reason, requestKey: b.data.requestKey }));
      return reply.send({ ok: true, data });
    } catch (e) { return fail(reply, e); }
  });

  app.post('/undo', { preHandler: guard('undo') }, async (req, reply) => {
    const b = z.object({ operationId: uuid }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try { return reply.send({ ok: true, data: await withTx((c) => undoUnitChange(c as never, req.user!.companyId, b.data.operationId, req.user!.sub)) }); }
    catch (e) { return fail(reply, e); }
  });

  app.get('/operations', { preHandler: guard('change') }, async (req, reply) =>
    reply.send({ ok: true, data: await listUnitOperations(getPool() as never, req.user!.companyId) }));

  app.get('/operations/:id', { preHandler: guard('change') }, async (req, reply) => {
    const p = z.object({ id: uuid }).safeParse(req.params);
    if (!p.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    return reply.send({ ok: true, data: await operationDetails(getPool() as never, req.user!.companyId, p.data.id) });
  });
};
