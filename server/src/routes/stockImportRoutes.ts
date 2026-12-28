import { warehouseAllowed, WAREHOUSE_FORBIDDEN_MSG } from '../services/warehouseAccess.js';
import { importBatchScopeGuard } from '../middleware/warehouseScopeGuard.js';
import type { FastifyPluginAsync } from 'fastify';
import { canTaxonomy } from './fabricTaxonomyRoutes.js';
import { z } from 'zod';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import {
  advanceStockImportBatch,
  driveStockImportBatchInBackground,
  listStockImportErrorRows,
  reopenStockImportErrorRows,
  backgroundImportEnabled,
  isStockImportBatchDriven,
  resumeStalledStockImportBatches,
  getStockImportBatchStatus,
  queueStockImportBatchJob,
  startStockImportBatch,
  type StockImportSourceType,
} from '../services/stockImportJobService.js';

const stockRow = z.object({
  itemName: z.string().trim().min(1, 'اسم الصنف مطلوب').max(200),
  itemCode: z.string().trim().max(64).optional().default(''),
  barcode: z.string().trim().max(64).optional().default(''),
  colorName: z.string().trim().max(120).optional().default(''),
  colorNameTr: z.string().trim().max(120).optional().default(''),
  colorCode: z.string().trim().max(64).optional().default(''),
  unit: z.string().trim().max(32).optional().default(''),
  quantity: z.number().min(0),
  price: z.number().min(0).optional().default(0),
  costPrice: z.number().min(0).optional().default(0),
  widthCm: z.number().min(0).optional().default(0),
  gsm: z.number().min(0).optional().default(0),
  actualWeightKg: z.number().min(0).optional().default(0),
  lotNo: z.string().trim().max(64).optional().default(''),
  date: z.string().trim().max(64).optional().default(''),
  purchaseInvoiceNo: z.string().trim().max(64).optional().default(''),
  season: z.enum(['SUMMER', 'WINTER', 'UNCLASSIFIED']).optional(),
  seasonOverwrite: z.boolean().optional(),
  patternId: z.string().uuid().optional(),
  patternOverwrite: z.boolean().optional(),
  fabricStage: z.enum(['RAW', 'FINISHED']).optional(),
});

const importBody = z.object({
  confirmStageMismatch: z.boolean().optional(),
  warehouseId: z.string().uuid().optional(),
  supplierId: z.string().uuid().optional().nullable(),
  sourceType: z.enum(['OPENING_STOCK', 'DIRECT_STOCK_IMPORT', 'PURCHASE_INVOICE', 'STOCK_IMPORT']).optional().default('OPENING_STOCK'),
  fileName: z.string().trim().max(255).optional().default('Excel import'),
  sheetName: z.string().trim().max(255).optional().default(''),
  detectedColumns: z.array(z.record(z.string(), z.unknown())).optional().default([]),
  extractedMetadata: z.record(z.string(), z.unknown()).optional().default({}),
  sourceLabel: z.string().trim().max(120).optional().default(''),
  rows: z.array(stockRow).min(1, 'لا توجد صفوف للاستيراد').max(20_000),
});

const batchIdParams = z.object({
  batchId: z.string().uuid(),
});

export const stockImportRoutes: FastifyPluginAsync = async (app) => {
  // استئناف الدفعات العالقة بعد إعادة تشغيل الخادم + مسح دوري (كل دقيقة)
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  app.addHook('onReady', async () => {
    if (!backgroundImportEnabled()) return;
    const sweep = () => { void resumeStalledStockImportBatches(app.log).catch((e) => app.log.error(e, 'stock-import sweep failed')); };
    setTimeout(sweep, 8000).unref();
    sweepTimer = setInterval(sweep, 60000);
    sweepTimer.unref();
  });
  app.addHook('onClose', async () => { if (sweepTimer) clearInterval(sweepTimer); });
  app.post('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const parsed = importBody.safeParse(req.body);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      return sendError(reply, 400, first?.message || 'بيانات الاستيراد غير صالحة', 'VALIDATION');
    }

    // من له مستودعات محددة يختار أحدها صراحة، فلا تُستورد أتواب إلى المستودع الافتراضي خارج صلاحيته
    if (!warehouseAllowed(req.user!.warehouseIds, parsed.data.warehouseId)) return sendError(reply, 403, WAREHOUSE_FORBIDDEN_MSG, 'FORBIDDEN');

    try {
      const started = await startStockImportBatch({
        companyId,
        userId,
        warehouseId: parsed.data.warehouseId,
        supplierId: parsed.data.supplierId,
        sourceType: parsed.data.sourceType as StockImportSourceType,
        fileName: parsed.data.fileName,
        sheetName: parsed.data.sheetName,
        detectedColumns: parsed.data.detectedColumns,
        extractedMetadata: parsed.data.extractedMetadata,
        sourceLabel: parsed.data.sourceLabel,
        confirmStageMismatch: parsed.data.confirmStageMismatch === true && canTaxonomy(req.user, 'edit'),
        rows: parsed.data.rows,
      });

      queueStockImportBatchJob(app.log, {
        companyId,
        userId,
        warehouseId: started.warehouseId,
        warehouseName: started.warehouseName,
        supplierId: started.supplierId,
        supplierName: started.supplierName,
        sourceType: parsed.data.sourceType as StockImportSourceType,
        fileName: parsed.data.fileName,
        sheetName: parsed.data.sheetName,
        detectedColumns: parsed.data.detectedColumns,
        extractedMetadata: parsed.data.extractedMetadata,
        sourceLabel: parsed.data.sourceLabel,
        rows: parsed.data.rows,
        batchId: started.batchId,
        batchTag: started.batchTag,
      });

      return reply.send({
        ok: true,
        data: {
          batchId: started.batchId,
          batchTag: started.batchTag,
          warehouseId: started.warehouseId,
          warehouseName: started.warehouseName,
          supplierId: started.supplierId,
          supplierName: started.supplierName,
          sourceType: parsed.data.sourceType,
          totalRows: parsed.data.rows.length,
          status: 'VALIDATED',
          queued: true,
        },
      });
    } catch (err) {
      if ((err as { code?: string }).code === 'STAGE_MISMATCH') return sendError(reply, 409, (err as Error).message, 'STAGE_MISMATCH');
      const msg = err instanceof Error ? err.message : String(err);
      app.log.error({ err }, 'stock-import start failed');
      return sendError(reply, 500, `فشل بدء استيراد المخزون: ${msg}`, 'INTERNAL');
    }
  });

  // صفوف الدفعة المرفوضة (محفوظة كاملة) + استكمالها بعد التصحيح دون إعادة رفع الملف ودون تكرار ما استُورد
  app.get('/:batchId/error-rows', { preHandler: [authenticateRequest, importBatchScopeGuard] }, async (req, reply) => {
    const parsed = batchIdParams.safeParse(req.params);
    if (!parsed.success) return sendError(reply, 400, 'معرّف دفعة الاستيراد غير صالح', 'VALIDATION');
    return reply.send({ ok: true, data: await listStockImportErrorRows(req.user!.companyId, parsed.data.batchId) });
  });
  app.post('/:batchId/retry-errors', { preHandler: [authenticateRequest, importBatchScopeGuard] }, async (req, reply) => {
    const { companyId } = req.user!;
    const parsed = batchIdParams.safeParse(req.params);
    const body = z.object({
      rowIds: z.array(z.string().uuid()).max(2000).optional(),
      fixes: z.array(z.object({ rowId: z.string().uuid(), colorName: z.string().max(200).optional(), colorCode: z.string().max(100).optional() })).max(2000).default([]),
    }).safeParse(req.body ?? {});
    if (!parsed.success || !body.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    try {
      const r = await reopenStockImportErrorRows(companyId, parsed.data.batchId, body.data.fixes, body.data.rowIds);
      if (r.reopened) void driveStockImportBatchInBackground(app.log, companyId, parsed.data.batchId);
      return reply.send({ ok: true, data: r });
    } catch (err) {
      const e = err as { statusCode?: number; message?: string };
      if (e.statusCode) return sendError(reply, e.statusCode, e.message ?? 'خطأ', e.statusCode === 404 ? 'NOT_FOUND' : 'CONFLICT');
      throw err;
    }
  });
  app.get('/:batchId/status', { preHandler: [authenticateRequest, importBatchScopeGuard] }, async (req, reply) => {
    const { companyId } = req.user!;
    const parsed = batchIdParams.safeParse(req.params);
    if (!parsed.success) {
      return sendError(reply, 400, 'معرّف دفعة الاستيراد غير صالح', 'VALIDATION');
    }

    try {
      if (!isStockImportBatchDriven(parsed.data.batchId)) await advanceStockImportBatch(app.log, companyId, parsed.data.batchId);
      const status = await getStockImportBatchStatus(companyId, parsed.data.batchId);
      if (!status) return sendError(reply, 404, 'دفعة الاستيراد غير موجودة', 'NOT_FOUND');
      return reply.send({ ok: true, data: status });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      app.log.error({ err }, 'stock-import status failed');
      return sendError(reply, 500, `تعذر قراءة حالة الاستيراد: ${msg}`, 'INTERNAL');
    }
  });
};
