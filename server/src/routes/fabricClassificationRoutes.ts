import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { getPool } from '../db/pool.js';
import { resolveEntryStage } from '../utils/fabricStageResolve.js';
import { canTaxonomy } from './fabricTaxonomyRoutes.js';
import { resolveFabricClassification } from '../services/fabricClassificationService.js';

const resolveBody = z.object({
  level1CategoryId: z.string().uuid('معرّف اسم الخامة غير صالح'),
  level2CategoryId: z.string().uuid('معرّف كود الخامة غير صالح'),
  level3CategoryId: z.string().uuid('معرّف لون الخامة غير صالح').optional(),
  level4CategoryId: z.string().uuid('معرّف كود اللون غير صالح').optional(),
  widthCm: z.number().positive().nullable().optional(),
  gsm: z.number().positive().nullable().optional(),
  fabricStage: z.enum(['RAW', 'FINISHED']).nullable().optional(),
  warehouseId: z.string().uuid().nullable().optional(),
  confirmStageMismatch: z.boolean().optional(),
});

const resolveBatchBody = z.object({
  items: z.array(resolveBody.pick({ level1CategoryId: true, level2CategoryId: true, level3CategoryId: true, level4CategoryId: true, widthCm: true, gsm: true })).min(1).max(500),
  fabricStage: resolveBody.shape.fabricStage, warehouseId: resolveBody.shape.warehouseId, confirmStageMismatch: resolveBody.shape.confirmStageMismatch,
});

export const fabricClassificationRoutes: FastifyPluginAsync = async (app) => {
  /**
   * Ensures fabric_item + fabric_color (+ optional variant) exist for the
   * 3-level category selection. Idempotent: reuses existing master rows.
   */
  /** دفعة واحدة بدل طلب لكل توب (61 توباً = 61 طلباً سابقاً): المرحلة تُحسب مرة، والتركيبات المتطابقة تُحلّ مرة، تسلسلياً لمنع سباق إنشاء الخامة/اللون. */
  app.post('/resolve-batch', { preHandler: authenticateRequest }, async (req, reply) => {
    const parsed = resolveBatchBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    try {
      const confirm = d.confirmStageMismatch === true && canTaxonomy(req.user, 'edit');
      const { stage } = await resolveEntryStage(getPool(), req.user!.companyId, { warehouseId: d.warehouseId ?? null, requested: d.fabricStage ?? null, confirmMismatch: confirm });
      const cache = new Map<string, unknown>(); const out: unknown[] = [];
      for (const it of d.items) {
        const key = [it.level1CategoryId, it.level2CategoryId, it.level3CategoryId ?? '', it.level4CategoryId ?? '', it.widthCm ?? '', it.gsm ?? ''].join('|');
        if (!cache.has(key)) cache.set(key, await resolveFabricClassification({ stage, companyId: req.user!.companyId, level1CategoryId: it.level1CategoryId, level2CategoryId: it.level2CategoryId, level3CategoryId: it.level3CategoryId, level4CategoryId: it.level4CategoryId, widthCm: it.widthCm ?? null, gsm: it.gsm ?? null }));
        out.push(cache.get(key));
      }
      return reply.send({ ok: true, data: out });
    } catch (e: unknown) {
      const err = e as { statusCode?: number; message?: string };
      if (err.statusCode === 404) return sendError(reply, 404, err.message ?? 'غير موجود', 'NOT_FOUND');
      if (err.statusCode === 400) return sendError(reply, 400, err.message ?? 'VALIDATION', 'VALIDATION');
      throw e;
    }
  });

  app.post('/resolve', { preHandler: authenticateRequest }, async (req, reply) => {
    const parsed = resolveBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    try {
      const confirm = d.confirmStageMismatch === true && canTaxonomy(req.user, 'edit');
      const { stage } = await resolveEntryStage(getPool(), req.user!.companyId, {
        warehouseId: d.warehouseId ?? null,
        requested: d.fabricStage ?? null,
        confirmMismatch: confirm,
      });
      const data = await resolveFabricClassification({
        stage,
        companyId: req.user!.companyId,
        level1CategoryId: d.level1CategoryId,
        level2CategoryId: d.level2CategoryId,
        level3CategoryId: d.level3CategoryId,
        level4CategoryId: d.level4CategoryId,
        widthCm: d.widthCm ?? null,
        gsm: d.gsm ?? null,
      });
      return reply.send({ ok: true, data });
    } catch (e: unknown) {
      const err = e as { statusCode?: number; message?: string };
      if (err.statusCode === 404) return sendError(reply, 404, err.message ?? 'غير موجود', 'NOT_FOUND');
      if (err.statusCode === 400) return sendError(reply, 400, err.message ?? 'VALIDATION', 'VALIDATION');
      throw e;
    }
  });
};
