import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { listInventoryMovementsLog } from '../services/inventoryMovementsLogService.js';
import { listInventoryMovementDocuments, type DocKind } from '../services/inventoryMovementDocumentsService.js';

const uuidSchema = z.string().uuid();

export const inventoryMovementsLogRoutes: FastifyPluginAsync = async (app) => {
  // عرض مجمَّع حسب المستند (إدخال مخزون/شراء/مصنعية/مرتجع، بيع) — سطر واحد
  // لكل عملية، لا لكل توب. التفاصيل الفردية عبر GET / نفسها بتصفية
  // referenceType/referenceId لنفس المستند.
  app.get('/documents', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, warehouseIds } = req.user!;
    const q = req.query as Record<string, string | undefined>;
    let itemId: string | undefined;
    if (q.itemId) {
      const parsed = uuidSchema.safeParse(q.itemId);
      if (!parsed.success) return sendError(reply, 400, 'معرّف الخامة غير صالح', 'VALIDATION');
      itemId = parsed.data;
    }
    const result = await listInventoryMovementDocuments(companyId, {
      docKind: q.docKind as DocKind | undefined,
      warehouseId: q.warehouseId,
      itemId,
      authorizedWarehouseIds: warehouseIds ?? null,
      search: q.search,
      dateFrom: q.dateFrom,
      dateTo: q.dateTo,
      page: q.page ? Number(q.page) : undefined,
      pageSize: q.pageSize ? Number(q.pageSize) : undefined,
    });
    return reply.send({ ok: true, ...result });
  });

  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, warehouseIds } = req.user!;
    const q = req.query as Record<string, string | undefined>;
    let itemId: string | undefined;
    if (q.itemId) {
      const parsed = uuidSchema.safeParse(q.itemId);
      if (!parsed.success) return sendError(reply, 400, 'معرّف الخامة غير صالح', 'VALIDATION');
      itemId = parsed.data;
    }
    const result = await listInventoryMovementsLog(companyId, {
      movementKind: q.movementKind,
      warehouseId: q.warehouseId,
      itemId,
      authorizedWarehouseIds: warehouseIds ?? null,
      search: q.search,
      dateFrom: q.dateFrom,
      dateTo: q.dateTo,
      referenceType: q.referenceType,
      referenceId: q.referenceId,
      page: q.page ? Number(q.page) : undefined,
      pageSize: q.pageSize ? Number(q.pageSize) : undefined,
    });
    return reply.send({ ok: true, ...result });
  });
};
