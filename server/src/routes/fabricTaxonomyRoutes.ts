import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { authenticateRequest, type JwtPayload } from '../middleware/auth.js';
import { sendError, sendKnownRefusal } from '../middleware/errorHandler.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { getPool } from '../db/pool.js';
import { applyRelink, editDefinition, listOperations, mergeDefinitions, previewMerge, previewRelink, undoOperation, withTx } from '../services/fabricTaxonomyService.js';
import { loadTaxonomyTree, runTaxonomyAudit } from '../services/fabricTaxonomyAuditService.js';
import { applyDecision, listConflictGroups, previewDecision } from '../services/fabricTaxonomyDecisionService.js';
import { applyColorTable, colorInfo, infoRolls, itemInfo, loadColorTable, previewColorTable, resolvedLog, suggestOriginals } from '../services/fabricTaxonomyColorTableService.js';
import { applyRawWarehouseReclass, previewRawWarehouseReclass } from '../services/fabricStageReclassService.js';
import { applyCorrection, planCorrection } from '../services/fabricTaxonomyCorrectionService.js';
import {
  applyItemBulkColorCorrection,
  loadItemBulkColorTable,
  loadItemBulkRowRolls,
  previewItemBulkColorCorrection,
} from '../services/cartelaBulkColorService.js';
import {
  applyBatchImportAuditCorrection,
  loadImportAuditItemDetails,
  previewBatchImportAuditCorrection,
  scanImportAuditItems,
  type ImportAuditConflictType,
  type ImportAuditReasonCode,
} from '../services/importAuditBulkService.js';

export type TaxonomyAction = 'edit' | 'merge' | 'move' | 'delete' | 'audit' | 'audit_imports' | 'approve_bulk' | 'view_log' | 'undo';

/** المدير دائماً، وغيره بصلاحية taxonomy.<action> صريحة فقط (لا تُمنح تلقائياً بالدور). */
export function canTaxonomy(user: JwtPayload | undefined, action: TaxonomyAction): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  const code = `taxonomy.${action}`;
  return (user.permissions ?? []).includes(code) || (user.matrix ?? []).includes(`p:${code}`);
}

const uuid = z.string().uuid();
const reason = z.string().trim().min(3).max(500);
const key = z.string().trim().min(8).max(100);

function fail(reply: FastifyReply, e: unknown) {
  const x = e as { code?: string; message?: string; conflicts?: string[]; duplicateId?: string; conflictKind?: string; affectedItems?: unknown[]; blockers?: string[] };
  const msg = String(x.message ?? '');
  if (x.code === '23505') {
    return reply.status(409).send({
      ok: false,
      message: 'تعارض: توجد قيمة مطابقة مسجّلة مسبقاً (اسم أو كود أو باركود)',
      code: 'DUPLICATE',
    });
  }
  if (x.code === 'CARTELA_IMMUTABLE' || msg.includes('CARTELA_IMMUTABLE')) {
    return reply.status(409).send({
      ok: false,
      message: 'لا يمكن تعديل كارتيلة غير فعّالة (موقوفة/ملغاة/مستبدلة) أو باركود صادر',
      code: 'CARTELA_IMMUTABLE',
    });
  }
  if (x.code === 'CARTELA_TARGET' || msg.includes('CARTELA_TARGET')) {
    return reply.status(409).send({
      ok: false,
      message: 'تعذّر ربط الكارتيلة: الهدف غير صالح أو غير متطابق مع هوية الكارتيلة',
      code: 'CARTELA_TARGET',
    });
  }
  const status = x.code === 'NOT_FOUND' ? 404 : x.code === 'CONFLICT' || x.code === 'DUPLICATE' || x.code === 'STALE_PREVIEW' ? 409 : x.code === 'VALIDATION' ? 400 : 500;
  if (status === 500) {
    if (sendKnownRefusal(e, reply)) return reply;
    reply.log.error({ err: e }, '[taxonomy] unhandled error');
    return sendError(reply, 500, ArabicErrors.server ?? 'خطأ داخلي', 'SERVER_ERROR');
  }
  return reply.status(status).send({ ok: false, message: x.message, code: x.conflictKind || x.code, conflicts: x.conflicts, duplicateId: x.duplicateId, affectedItems: x.affectedItems, blockers: x.blockers });
}

export const fabricTaxonomyRoutes: FastifyPluginAsync = async (app) => {
  const guard = (action: TaxonomyAction) => async (req: any, reply: FastifyReply) => {
    await authenticateRequest(req, reply);
    if (reply.sent) return;
    if (!canTaxonomy(req.user, action)) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
  };

  const stageQ = z.object({ stage: z.enum(['RAW', 'FINISHED']).optional() });
  const treeQ = stageQ.extend({
    itemId: uuid.optional(),
    itemIds: z.string().max(4000).optional(),
    includeEmpty: z.enum(['0', '1', 'true', 'false']).optional(),
  });
  app.get('/tree', { preHandler: guard('audit') }, async (req, reply) => {
    const q = treeQ.safeParse(req.query);
    if (!q.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const parsedIds = q.data.itemIds
      ? q.data.itemIds.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    if (parsedIds && parsedIds.some((id) => !uuid.safeParse(id).success)) {
      return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    }
    const includeEmptyColors = q.data.includeEmpty === '1' || q.data.includeEmpty === 'true';
    return reply.send({
      ok: true,
      data: await loadTaxonomyTree(req.user!.companyId, undefined, q.data.stage ?? null, {
        itemId: q.data.itemId ?? null,
        itemIds: parsedIds ?? null,
        includeEmptyColors,
      }),
    });
  });

  // معاينة فقط: إعادة تصنيف أتواب مستودع خام كـ«خام» — لا تنفيذ قبل اعتماد المالك
  app.post('/stage-reclass/preview', { preHandler: guard('audit') }, async (req, reply) => {
    const b = z.object({ warehouseId: uuid }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try { return reply.send({ ok: true, data: await previewRawWarehouseReclass(getPool() as never, req.user!.companyId, b.data.warehouseId) }); }
    catch (e) { return fail(reply, e); }
  });

  app.get('/audit', { preHandler: guard('audit') }, async (req, reply) =>
    reply.send({ ok: true, data: await runTaxonomyAudit(req.user!.companyId) }));

  app.get('/rolls', { preHandler: guard('audit') }, async (req, reply) => {
    const q = z.object({ itemId: uuid, colorId: uuid.optional() }).safeParse(req.query);
    if (!q.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const r = await getPool().query(
      `SELECT id, barcode, roll_no, length_m, actual_weight_kg, status, warehouse_id, lot_no, color_id
         FROM fabric_rolls WHERE company_id=$1 AND item_id=$2 AND ($3::uuid IS NULL OR color_id=$3)
        ORDER BY barcode LIMIT 5000`, [req.user!.companyId, q.data.itemId, q.data.colorId ?? null]);
    return reply.send({ ok: true, data: r.rows });
  });

  app.post('/preview-relink', { preHandler: guard('move') }, async (req, reply) => {
    const b = z.object({ rollIds: z.array(uuid).min(1).max(5000), targetItemId: uuid, targetColorId: uuid.nullable().optional() }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const db = getPool() as never, companyId = req.user!.companyId;
      const pv = await previewRelink(db, { companyId, ...b.data });
      // قبل/بعد للمصادر (مع المتبقي) وللهدف: النقل الجزئي يُبقي المصدر ظاهراً بالمتبقي فقط
      const sources = [];
      for (const it of pv.items) {
        const before = await itemInfo(db, companyId, it.itemId);
        const mv = await getPool().query(`SELECT COALESCE(sum(CASE WHEN entry_basis='WEIGHT' THEN 0 ELSE length_m END),0)::float m, COALESCE(sum(CASE WHEN entry_basis='WEIGHT' THEN length_m ELSE 0 END),0)::float kg
            FROM fabric_rolls WHERE company_id=$1 AND id = ANY($2::uuid[]) AND item_id=$3`, [companyId, b.data.rollIds, it.itemId]);
        sources.push({ before, moved: it.rolls, after: { ...before, rolls: before.rolls - it.rolls, meters: before.meters - mv.rows[0].m, kg: before.kg - mv.rows[0].kg } });
      }
      const tb = await itemInfo(db, companyId, b.data.targetItemId);
      const target = { before: tb, after: { ...tb, rolls: tb.rolls + pv.rolls, meters: tb.meters + pv.meters, kg: tb.kg + pv.kg } };
      return reply.send({ ok: true, data: { ...pv, sources, target } });
    }
    catch (e) { return fail(reply, e); }
  });

  // تنفيذ إعادة تصنيف مستودع خام (بعد اعتماد المعاينة): عمليات مسجَّلة وقابلة للتراجع، لا تمس الباركود/الكمية/التكلفة
  app.post('/stage-reclass/apply', { preHandler: guard('approve_bulk') }, async (req, reply) => {
    const b = z.object({ warehouseId: uuid, reason, requestKey: key }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const data = await withTx((c) => applyRawWarehouseReclass(c as never, { companyId: req.user!.companyId, userId: req.user!.sub, ...b.data }));
      return reply.send({ ok: true, data });
    } catch (e) { return fail(reply, e); }
  });

  app.post('/relink', { preHandler: guard('move') }, async (req, reply) => {
    const b = z.object({ rollIds: z.array(uuid).min(1).max(5000), targetItemId: uuid, targetColorId: uuid.nullable().optional(), reason, requestKey: key }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const data = await withTx((c) => applyRelink(c as never, { companyId: req.user!.companyId, userId: req.user!.sub, opType: 'MOVE_ROLLS', ...b.data }));
      return reply.send({ ok: true, data });
    } catch (e) { return fail(reply, e); }
  });

  app.post('/edit', { preHandler: guard('edit') }, async (req, reply) => {
    const b = z.object({ entity: z.enum(['item', 'color']), id: uuid, patch: z.record(z.unknown()), reason, requestKey: key, withinItemId: uuid.nullable().optional(), updateCartelaText: z.boolean().optional(), preserveBarcodes: z.boolean().optional(), targetCartelaIds: z.array(uuid).max(200).nullable().optional(), reactivateInactive: z.boolean().optional() }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    // التعطيل يتطلب صلاحية الحذف
    if ('is_active' in b.data.patch && !canTaxonomy(req.user, 'delete')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    try {
      const data = await withTx((c) => editDefinition(c as never, { companyId: req.user!.companyId, userId: req.user!.sub, ...b.data }));
      return reply.send({ ok: true, data });
    } catch (e) { return fail(reply, e); }
  });

  app.post('/preview-merge', { preHandler: guard('merge') }, async (req, reply) => {
    const b = z.object({ entity: z.enum(['item', 'color']), sourceId: uuid, targetId: uuid, withinItemId: uuid.optional() }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const db = getPool() as never, companyId = req.user!.companyId;
      const pv = await previewMerge(db, { companyId, ...b.data });
      const item = b.data.entity === 'item';
      const info = (id: string) => (item ? itemInfo(db, companyId, id) : colorInfo(db, companyId, b.data.withinItemId!, id));
      const sb = await info(b.data.sourceId), tb = await info(b.data.targetId);
      return reply.send({ ok: true, data: { ...pv,
        source: { before: sb, after: { ...sb, rolls: 0, meters: 0, kg: 0, state: 'MERGED' } },
        target: { before: tb, after: { ...tb, rolls: tb.rolls + pv.rolls, meters: tb.meters + pv.meters, kg: tb.kg + pv.kg } } } });
    }
    catch (e) { return fail(reply, e); }
  });

  app.post('/merge', { preHandler: guard('merge') }, async (req, reply) => {
    const b = z.object({ entity: z.enum(['item', 'color']), sourceId: uuid, targetId: uuid, withinItemId: uuid.optional(), reason, requestKey: key, reactivateInactive: z.boolean().optional() }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const data = await withTx((c) => mergeDefinitions(c as never, { companyId: req.user!.companyId, userId: req.user!.sub, ...b.data }));
      return reply.send({ ok: true, data });
    } catch (e) { return fail(reply, e); }
  });

  app.get('/operations', { preHandler: guard('view_log') }, async (req, reply) =>
    reply.send({ ok: true, data: await listOperations(getPool() as never, req.user!.companyId) }));

  app.post('/operations/:id/undo', { preHandler: guard('undo') }, async (req, reply) => {
    const p = z.object({ id: uuid }).safeParse(req.params);
    if (!p.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try { return reply.send({ ok: true, data: await withTx((c) => undoOperation(c as never, req.user!.companyId, p.data.id, req.user!.sub)) }); }
    catch (e) { return fail(reply, e); }
  });

  // ── التصحيح الجماعي المبني على تدقيق الاستيراد
  app.post('/correction/plan', { preHandler: guard('audit_imports') }, async (req, reply) => {
    const b = z.object({ batchIds: z.array(uuid).max(200).optional() }).safeParse(req.body ?? {});
    if (!b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    return reply.send({ ok: true, data: await planCorrection(req.user!.companyId, { batchIds: b.data.batchIds }, getPool() as never) });
  });

  app.post('/correction/apply', { preHandler: guard('approve_bulk') }, async (req, reply) => {
    const b = z.object({ batchIds: z.array(uuid).max(200).optional(), excludeRollIds: z.array(uuid).max(50000).optional(), reason, requestKey: key }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const data = await withTx((c) => applyCorrection(c, { companyId: req.user!.companyId, userId: req.user!.sub, ...b.data }));
      return reply.send({ ok: true, data });
    } catch (e) { return fail(reply, e); }
  });

  // ── N-0235: تصحيح من تدقيق الاستيراد بالاعتماد الكامل على محرك التصحيح الجماعي N-0231 ──
  const importAuditPerms = (user: JwtPayload | undefined) => ({
    edit: canTaxonomy(user, 'edit'),
    merge: canTaxonomy(user, 'merge'),
    move: canTaxonomy(user, 'move'),
    undo: canTaxonomy(user, 'undo'),
    audit: canTaxonomy(user, 'audit') || canTaxonomy(user, 'audit_imports'),
    approveBulk: canTaxonomy(user, 'approve_bulk'),
  });
  const bulkEditRowSchema = z.object({
    rowKey: z.string().trim().min(1).max(160),
    rollIds: z.array(uuid).max(5000).optional(),
    targetName: z.string().trim().max(200),
    targetCode: z.string().trim().max(100),
    addToCartela: z.boolean().optional(),
    deactivateEmpty: z.boolean().optional(),
    isolateShared: z.boolean().optional(),
  });
  const bulkTargetsSchema = z.object({
    stock: z.boolean().optional(),
    tree: z.boolean().optional(),
    cartelaIds: z.array(uuid).max(200).optional(),
    preserveBarcodes: z.boolean().optional(),
    regenerateBarcodes: z.boolean().optional(),
    autoIsolateShared: z.boolean().optional(),
    isolateAllShared: z.boolean().optional(),
  }).optional();
  const itemPatchSchema = z.object({
    name: z.string().trim().max(200).nullable().optional(),
    code: z.string().trim().max(100).nullable().optional(),
    designNo: z.string().trim().max(100).nullable().optional(),
  }).nullable().optional();

  app.get('/import-audit/items', { preHandler: guard('audit_imports') }, async (req, reply) => {
    const q = z.object({
      q: z.string().max(150).optional(),
      stage: z.enum(['ALL', 'RAW', 'FINISHED']).optional(),
      conflictType: z.enum([
        'ITEM_IDENTITY_MISMATCH', 'COLOR_NAME_OR_CODE_MISMATCH', 'CODE_SWAP_OR_INTERNAL_CONFLICT',
        'STOCK_TREE_CARTELA_DIFF', 'SHARED_OR_DUPLICATE_COLOR', 'EMPTY_DEF',
        'MISSING_IN_TREE_OR_CARTELA', 'CONFLICTING_IMPORT_SOURCES', 'MISSING_COLOR_DATA',
      ]).optional(),
      reason: z.enum([
        'ITEM_NAME_DIFF', 'ITEM_CODE_DIFF', 'COLOR_NAME_DIFF', 'COLOR_CODE_DIFF',
        'COLOR_BOTH_DIFF', 'ISOLATE_ONLY', 'MISSING_IN_TREE', 'MISSING_IN_CARTELA', 'EMPTY_DEF',
      ]).optional(),
      status: z.enum(['ALL', 'OPEN', 'MANUAL_REVIEW', 'MISSING_DATA', 'APPROVED_RESOLVED', 'REOPENED', 'CLEAN']).optional(),
      sort: z.enum(['conflicts', 'rolls', 'meters', 'name']).optional(),
    }).safeParse(req.query);
    if (!q.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const data = await scanImportAuditItems(getPool() as never, req.user!.companyId, {
        q: q.data.q,
        stage: q.data.stage,
        conflictType: (q.data.conflictType ?? '') as ImportAuditConflictType | '',
        reason: (q.data.reason ?? '') as ImportAuditReasonCode | '',
        status: q.data.status,
        sort: q.data.sort,
      });
      return reply.send({ ok: true, data, permissions: importAuditPerms(req.user) });
    } catch (e) { return fail(reply, e); }
  });

  app.get('/import-audit/items/:itemId/details', { preHandler: guard('audit_imports') }, async (req, reply) => {
    const p = z.object({ itemId: uuid }).safeParse(req.params);
    if (!p.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const data = await loadImportAuditItemDetails(getPool() as never, req.user!.companyId, p.data.itemId);
      return reply.send({ ok: true, data });
    } catch (e) { return fail(reply, e); }
  });

  app.get('/import-audit/items/:itemId/bulk-table', { preHandler: guard('audit_imports') }, async (req, reply) => {
    const p = z.object({ itemId: uuid }).safeParse(req.params);
    if (!p.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const data = await loadItemBulkColorTable(getPool() as never, req.user!.companyId, p.data.itemId);
      return reply.send({ ok: true, data, permissions: importAuditPerms(req.user) });
    } catch (e) { return fail(reply, e); }
  });

  app.get('/import-audit/items/:itemId/bulk-rolls', { preHandler: guard('audit_imports') }, async (req, reply) => {
    const p = z.object({ itemId: uuid }).safeParse(req.params);
    const q = z.object({ rowKey: z.string().trim().min(1).max(160) }).safeParse(req.query);
    if (!p.success || !q.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const rolls = await loadItemBulkRowRolls(getPool() as never, req.user!.companyId, p.data.itemId, q.data.rowKey);
      return reply.send({ ok: true, data: { rolls } });
    } catch (e) { return fail(reply, e); }
  });

  app.post('/import-audit/items/:itemId/bulk-preview', { preHandler: guard('audit_imports') }, async (req, reply) => {
    const p = z.object({ itemId: uuid }).safeParse(req.params);
    const b = z.object({
      rows: z.array(bulkEditRowSchema).max(500),
      targets: bulkTargetsSchema,
      itemPatch: itemPatchSchema,
    }).safeParse(req.body ?? {});
    if (!p.success || !b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      // مزامنة إلزامية في تدقيق الاستيراد: المخزون + الشجرة + جميع الكارتيلات المرتبطة (بما فيها الترويسة) + العزل التلقائي
      const data = await previewItemBulkColorCorrection(getPool() as never, req.user!.companyId, p.data.itemId, {
        rows: b.data.rows,
        targets: {
          ...b.data.targets,
          stock: true,
          tree: true,
          cartelaIds: undefined,
          autoIsolateShared: true,
          preserveBarcodes: true,
        },
        itemPatch: b.data.itemPatch,
      });
      return reply.send({ ok: true, data });
    } catch (e) { return fail(reply, e); }
  });

  app.post('/import-audit/items/:itemId/bulk-apply', { preHandler: guard('approve_bulk') }, async (req, reply) => {
    const p = z.object({ itemId: uuid }).safeParse(req.params);
    const b = z.object({
      rows: z.array(bulkEditRowSchema).max(500),
      targets: bulkTargetsSchema,
      itemPatch: itemPatchSchema,
      previewToken: z.string().trim().max(120).nullable().optional(),
      reason,
      requestKey: key,
    }).safeParse(req.body ?? {});
    if (!p.success || !b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const data = await withTx((c) => applyItemBulkColorCorrection(
        c as never,
        { companyId: req.user!.companyId, userId: req.user!.sub, itemId: p.data.itemId, source: 'IMPORT_AUDIT' },
        {
          rows: b.data.rows,
          targets: {
            ...b.data.targets,
            stock: true,
            tree: true,
            cartelaIds: undefined,
            autoIsolateShared: true,
            preserveBarcodes: true,
          },
          itemPatch: b.data.itemPatch,
          previewToken: b.data.previewToken,
          reason: b.data.reason,
          requestKey: b.data.requestKey,
        },
      ));
      return reply.send({ ok: true, data });
    } catch (e) { return fail(reply, e); }
  });

  app.post('/import-audit/batch-preview', { preHandler: guard('audit_imports') }, async (req, reply) => {
    const b = z.object({ itemIds: z.array(uuid).min(1).max(200) }).safeParse(req.body ?? {});
    if (!b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const data = await previewBatchImportAuditCorrection(getPool() as never, req.user!.companyId, b.data.itemIds);
      return reply.send({ ok: true, data });
    } catch (e) { return fail(reply, e); }
  });

  app.post('/import-audit/batch-apply', { preHandler: guard('approve_bulk') }, async (req, reply) => {
    const b = z.object({
      items: z.array(z.object({ itemId: uuid, previewToken: z.string().trim().max(120).nullable().optional() })).min(1).max(200),
      reason,
      requestKey: key,
    }).safeParse(req.body ?? {});
    if (!b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const data = await withTx((c) => applyBatchImportAuditCorrection(
        c as never,
        { companyId: req.user!.companyId, userId: req.user!.sub },
        b.data,
      ));
      return reply.send({ ok: true, data });
    } catch (e) { return fail(reply, e); }
  });
  // ── قرارات تعارض الألوان (مجموعة ← قرار واحد)
  const target = z.union([z.object({ colorId: uuid }), z.object({ name: z.string().trim().min(1).max(200), code: z.string().trim().min(1).max(100) })]);
  const decisionBody = z.object({ itemId: uuid, colorIds: z.array(uuid).min(1).max(100), target });

  app.get('/conflicts', { preHandler: guard('audit') }, async (req, reply) => {
    const q = stageQ.extend({ q: z.string().max(100).optional(), kind: z.enum(['COLOR_MULTI_CODES', 'CODE_MULTI_COLORS']).optional(),
      warehouseId: uuid.optional(), sort: z.enum(['rolls', 'quantity']).optional() }).safeParse(req.query);
    if (!q.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    return reply.send({ ok: true, data: await listConflictGroups(req.user!.companyId, getPool() as never, q.data.stage ?? null,
      { q: q.data.q, kind: q.data.kind, warehouseId: q.data.warehouseId, sort: q.data.sort }) });
  });

  app.get('/conflicts/resolved', { preHandler: guard('audit') }, async (req, reply) =>
    reply.send({ ok: true, data: await resolvedLog(getPool() as never, req.user!.companyId) }));

  // ── جدول تصحيح الخامة (مستوى الخامة كاملة) ──
  const tableRows = z.array(z.object({ colorId: uuid.nullable().optional(), rollIds: z.array(uuid).max(5000).optional(),
    fromName: z.string().trim().max(200).nullable().optional(), fromCode: z.string().trim().max(100).nullable().optional(),
    name: z.string().trim().min(1).max(200), code: z.string().trim().min(1).max(100) })).min(1).max(500);
  const tableTargets = z.object({ stock: z.boolean().optional(), tree: z.boolean().optional(), cartelaIds: z.array(uuid).max(200).optional(), preserveBarcodes: z.boolean().optional(), regenerateBarcodes: z.boolean().optional() }).optional();
  app.get('/color-table', { preHandler: guard('audit') }, async (req, reply) => {
    const q = z.object({ itemId: uuid }).safeParse(req.query);
    if (!q.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try { return reply.send({ ok: true, data: await loadColorTable(getPool() as never, req.user!.companyId, q.data.itemId) }); }
    catch (e) { return fail(reply, e); }
  });
  app.get('/color-table/suggest-originals', { preHandler: guard('audit') }, async (req, reply) => {
    const q = z.object({ itemId: uuid }).safeParse(req.query);
    if (!q.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try { return reply.send({ ok: true, data: await suggestOriginals(getPool() as never, req.user!.companyId, q.data.itemId) }); }
    catch (e) { return fail(reply, e); }
  });
  app.post('/color-table/preview', { preHandler: guard('audit') }, async (req, reply) => {
    const b = z.object({ itemId: uuid, rows: tableRows, targets: tableTargets }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try { return reply.send({ ok: true, data: await previewColorTable(getPool() as never, { companyId: req.user!.companyId, ...b.data }) }); }
    catch (e) { return fail(reply, e); }
  });
  app.post('/color-table/apply', { preHandler: guard('approve_bulk') }, async (req, reply) => {
    const b = z.object({ itemId: uuid, rows: tableRows, targets: tableTargets, previewToken: z.string().trim().max(120).nullable().optional(), reason, requestKey: key }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const data = await withTx((c) => applyColorTable(c as never, { companyId: req.user!.companyId, userId: req.user!.sub, ...b.data }));
      return reply.send({ ok: true, data });
    } catch (e) { return fail(reply, e); }
  });

  // ── بطاقات المعلومات وتصفّح الأتواب ──
  app.get('/info', { preHandler: guard('audit') }, async (req, reply) => {
    const q = z.object({ itemId: uuid, colorId: uuid.optional() }).safeParse(req.query);
    if (!q.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const db = getPool() as never;
      return reply.send({ ok: true, data: q.data.colorId ? await colorInfo(db, req.user!.companyId, q.data.itemId, q.data.colorId) : await itemInfo(db, req.user!.companyId, q.data.itemId) });
    } catch (e) { return fail(reply, e); }
  });
  app.get('/info/rolls', { preHandler: guard('audit') }, async (req, reply) => {
    const q = z.object({ itemId: uuid, colorId: uuid.optional() }).safeParse(req.query);
    if (!q.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    return reply.send({ ok: true, data: await infoRolls(getPool() as never, req.user!.companyId, q.data.itemId, q.data.colorId ?? null) });
  });

  app.post('/conflicts/preview', { preHandler: guard('audit') }, async (req, reply) => {
    const b = decisionBody.safeParse(req.body);
    if (!b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try { return reply.send({ ok: true, data: await previewDecision(getPool() as never, { companyId: req.user!.companyId, ...b.data }) }); }
    catch (e) { return fail(reply, e); }
  });

  app.post('/conflicts/apply', { preHandler: guard('approve_bulk') }, async (req, reply) => {
    const b = decisionBody.extend({ reason, requestKey: key }).safeParse(req.body);
    if (!b.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const data = await withTx((c) => applyDecision(c as never, { companyId: req.user!.companyId, userId: req.user!.sub, ...b.data }));
      return reply.send({ ok: true, data });
    } catch (e) { return fail(reply, e); }
  });
};
