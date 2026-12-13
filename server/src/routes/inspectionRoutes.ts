import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { getPool } from '../db/pool.js';
import { authenticateRequest, canApprove } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { todayYmd } from '../utils/businessDate.js';
import { handleStockError, inTx } from './stockCutRoutes.js';
import {
  approveInspectionReceipt, approveInspectionScrap, createInspectionDispatch, createInspectionReceipt, decideInspectionPiece, editInspectionReceipt, getInspectionDispatch,
  getInspectionHistory, getInspectionReceipt, inspectionReport, listDefectTypes, listInspectionDispatches, listInspectionReceipts, receiveInspectionLines, recordInspectionResult,
  recordStickerPrint, resetInspectionResult, returnInspectionReceipt, saveDefectType, staleStickers, submitInspectionReceipt, trackRoll, verifyInspectionReceiptBarcodes, voidInspectionDispatch,
  listPendingDefectPieces, RESULT_LABELS, FATE_LABELS, RESPONSIBLE_LABELS, SOURCE_LABELS, CUSTODY_LABELS,
} from '../services/inspectionService.js';

const canDate = (req: FastifyRequest) => canApprove(req.user, 'inspection.approve') || canApprove(req.user, 'inventory.stock_cut') || canApprove(req.user, 'inspection.send');
const id = (req: FastifyRequest) => (req.params as { id: string }).id;
const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, any>;

/** تاريخ سابق للحركة يحتاج صلاحية (اليوم هو الافتراضي لأي مستخدم). */
function assertDateAllowed(req: FastifyRequest, date: unknown) {
  if (typeof date === 'string' && date && date < todayYmd() && !canDate(req)) throw Object.assign(new Error('لا تملك صلاحية اختيار تاريخ حركة سابق'), { code: 'VALIDATION' });
}

export const inspectionRoutes: FastifyPluginAsync = async (app) => {
  const auth = { preHandler: authenticateRequest };

  // ── مراجع وتتبّع (مفتوحة للقراءة) ──
  app.get('/lookups/defect-types', auth, async (req, reply) => reply.send({ ok: true, data: await listDefectTypes(getPool(), req.user!.companyId) }));
  app.get('/lookups/enums', auth, async (_req, reply) => reply.send({ ok: true, data: { results: RESULT_LABELS, fates: FATE_LABELS, responsible: RESPONSIBLE_LABELS, sources: SOURCE_LABELS, custody: CUSTODY_LABELS } }));
  app.get('/track/:id', auth, async (req, reply) => { try { return reply.send({ ok: true, data: await trackRoll(getPool(), req.user!.companyId, decodeURIComponent(id(req))) }); } catch (e) { return handleStockError(reply, e); } });
  app.get('/lookups/stale-stickers', auth, async (req, reply) => {
    const ids = String((req.query as Record<string, string>).ids ?? '').split(',').filter(Boolean);
    return reply.send({ ok: true, data: await staleStickers(getPool(), req.user!.companyId, ids) });
  });

  // ── إرسال إلى الفحص (مسؤول المخزون) ──
  app.get('/send', auth, async (req, reply) => { const q = req.query as Record<string, string>; return reply.send({ ok: true, data: await listInspectionDispatches(getPool(), req.user!.companyId, { sort: q.sort, status: q.status, search: q.search }) }); });
  app.post('/send', auth, async (req, reply) => {
    try {
      assertDateAllowed(req, body(req).movementDate);
      const data = await inTx((c) => createInspectionDispatch(c, req.user!.companyId, req.user!.sub, req.body, { warehouseScope: req.user!.warehouseIds }));
      return reply.status(data.duplicate ? 200 : 201).send({ ok: true, data });
    } catch (e) { return handleStockError(reply, e); }
  });
  app.get('/send/:id', auth, async (req, reply) => { try { return reply.send({ ok: true, data: await getInspectionDispatch(getPool(), req.user!.companyId, id(req)) }); } catch (e) { return handleStockError(reply, e); } });
  app.post('/send/:id/void', auth, async (req, reply) => { try { await inTx((c) => voidInspectionDispatch(c, req.user!.companyId, req.user!.sub, id(req), String(body(req).reason ?? ''))); return reply.send({ ok: true }); } catch (e) { return handleStockError(reply, e); } });
  app.get('/send/:id/history', auth, async (req, reply) => { try { return reply.send({ ok: true, data: await getInspectionHistory(getPool(), req.user!.companyId, 'dispatch', id(req)) }); } catch (e) { return handleStockError(reply, e); } });
  app.post('/send/:id/print', auth, async (req, reply) => {
    try {
      const d = await getInspectionDispatch(getPool(), req.user!.companyId, id(req));
      await inTx((c) => recordStickerPrint(c, req.user!.companyId, req.user!.sub, d.lines.map((l: { roll_id: string }) => l.roll_id), { contextType: 'inspection_dispatch', contextId: id(req), auditEntityType: 'inspection_dispatch', auditEntityId: id(req) }));
      return reply.send({ ok: true });
    } catch (e) { return handleStockError(reply, e); }
  });

  // ── قسم الفحص (استلام، نتائج، مسودة الاستلام) ──
  app.get('/work/dispatches', auth, async (req, reply) => { const q = req.query as Record<string, string>; return reply.send({ ok: true, data: await listInspectionDispatches(getPool(), req.user!.companyId, { sort: q.sort, status: q.status, search: q.search }) }); });
  app.get('/work/dispatches/:id', auth, async (req, reply) => { try { return reply.send({ ok: true, data: await getInspectionDispatch(getPool(), req.user!.companyId, id(req)) }); } catch (e) { return handleStockError(reply, e); } });
  app.post('/work/dispatches/:id/receive', auth, async (req, reply) => { try { return reply.send({ ok: true, data: await inTx((c) => receiveInspectionLines(c, req.user!.companyId, req.user!.sub, id(req), req.body)) }); } catch (e) { return handleStockError(reply, e); } });
  app.post('/work/lines/:id/result', auth, async (req, reply) => { try { return reply.send({ ok: true, data: await inTx((c) => recordInspectionResult(c, req.user!.companyId, req.user!.sub, id(req), req.body)) }); } catch (e) { return handleStockError(reply, e); } });
  app.post('/work/lines/:id/reset', auth, async (req, reply) => { try { await inTx((c) => resetInspectionResult(c, req.user!.companyId, req.user!.sub, id(req), String(body(req).reason ?? ''))); return reply.send({ ok: true }); } catch (e) { return handleStockError(reply, e); } });
  app.get('/work/receipts', auth, async (req, reply) => { const q = req.query as Record<string, string>; return reply.send({ ok: true, data: await listInspectionReceipts(getPool(), req.user!.companyId, { sort: q.sort, status: q.status }) }); });
  app.post('/work/receipts', auth, async (req, reply) => {
    try {
      assertDateAllowed(req, body(req).movementDate);
      const data = await inTx((c) => createInspectionReceipt(c, req.user!.companyId, req.user!.sub, req.body));
      return reply.status(data.duplicate ? 200 : 201).send({ ok: true, data });
    } catch (e) { return handleStockError(reply, e); }
  });
  app.get('/work/receipts/:id', auth, async (req, reply) => { try { return reply.send({ ok: true, data: await getInspectionReceipt(getPool(), req.user!.companyId, id(req)) }); } catch (e) { return handleStockError(reply, e); } });
  app.patch('/work/receipts/:id', auth, async (req, reply) => { try { return reply.send({ ok: true, data: await inTx((c) => editInspectionReceipt(c, req.user!.companyId, req.user!.sub, id(req), req.body, { canChangeDate: canDate(req) })) }); } catch (e) { return handleStockError(reply, e); } });
  app.post('/work/receipts/:id/submit', auth, async (req, reply) => { try { await inTx((c) => submitInspectionReceipt(c, req.user!.companyId, req.user!.sub, id(req))); return reply.send({ ok: true }); } catch (e) { return handleStockError(reply, e); } });
  app.get('/work/receipts/:id/history', auth, async (req, reply) => { try { return reply.send({ ok: true, data: await getInspectionHistory(getPool(), req.user!.companyId, 'receipt', id(req)) }); } catch (e) { return handleStockError(reply, e); } });
  // طباعة ستيكرات/مستند الاستلام من الفحص قبل الاعتماد (بالباركودات المحجوزة نفسها)
  app.post('/work/receipts/:id/print', auth, async (req, reply) => {
    try {
      const d = await getInspectionReceipt(getPool(), req.user!.companyId, id(req));
      const only = Array.isArray(body(req).rollIds) ? (body(req).rollIds as string[]) : null;
      const rollIds = d.lines.flatMap((l: { pieces: Array<{ roll_id: string }> }) => l.pieces.map((p) => p.roll_id)).filter((r: string) => !only || only.includes(r));
      await inTx((c) => recordStickerPrint(c, req.user!.companyId, req.user!.sub, rollIds, { contextType: 'inspection_receipt', contextId: id(req), auditEntityType: 'inspection_receipt', auditEntityId: id(req) }));
      return reply.send({ ok: true });
    } catch (e) { return handleStockError(reply, e); }
  });

  // ── اعتماد مسؤول مخزون الجاهز ──
  app.get('/approve/receipts', auth, async (req, reply) => { const q = req.query as Record<string, string>; return reply.send({ ok: true, data: await listInspectionReceipts(getPool(), req.user!.companyId, { sort: q.sort, status: q.status ?? 'SUBMITTED' }) }); });
  app.get('/approve/receipts/:id', auth, async (req, reply) => { try { return reply.send({ ok: true, data: await getInspectionReceipt(getPool(), req.user!.companyId, id(req)) }); } catch (e) { return handleStockError(reply, e); } });
  app.post('/approve/receipts/:id/verify', auth, async (req, reply) => { try { return reply.send({ ok: true, data: await inTx((c) => verifyInspectionReceiptBarcodes(c, req.user!.companyId, req.user!.sub, id(req), (body(req).barcodes as string[]) ?? [])) }); } catch (e) { return handleStockError(reply, e); } });
  app.post('/approve/receipts/:id/return', auth, async (req, reply) => { try { await inTx((c) => returnInspectionReceipt(c, req.user!.companyId, req.user!.sub, id(req), String(body(req).reason ?? ''))); return reply.send({ ok: true }); } catch (e) { return handleStockError(reply, e); } });
  app.post('/approve/receipts/:id/approve', auth, async (req, reply) => { try { return reply.send({ ok: true, data: await inTx((c) => approveInspectionReceipt(c, req.user!.companyId, req.user!.sub, id(req), req.body)) }); } catch (e) { return handleStockError(reply, e); } });

  // ── قرارات الإدارة (إعدام/مصير الأجزاء المعيبة) ──
  app.get('/disposal/pieces', auth, async (req, reply) => reply.send({ ok: true, data: await listPendingDefectPieces(getPool(), req.user!.companyId) }));
  app.post('/disposal/pieces/:id/decide', auth, async (req, reply) => { try { await inTx((c) => decideInspectionPiece(c, req.user!.companyId, req.user!.sub, id(req), req.body)); return reply.send({ ok: true }); } catch (e) { return handleStockError(reply, e); } });
  app.post('/disposal/pieces/:id/approve', auth, async (req, reply) => { try { await inTx((c) => approveInspectionScrap(c, req.user!.companyId, req.user!.sub, id(req), String(body(req).reason ?? ''))); return reply.send({ ok: true }); } catch (e) { return handleStockError(reply, e); } });

  // ── إعدادات أنواع العيوب ──
  app.get('/settings/defect-types', auth, async (req, reply) => reply.send({ ok: true, data: await listDefectTypes(getPool(), req.user!.companyId, true) }));
  app.post('/settings/defect-types', auth, async (req, reply) => { try { return reply.status(201).send({ ok: true, data: await inTx((c) => saveDefectType(c, req.user!.companyId, req.user!.sub, req.body)) }); } catch (e) { return handleStockError(reply, e); } });
  app.patch('/settings/defect-types', auth, async (req, reply) => { try { return reply.send({ ok: true, data: await inTx((c) => saveDefectType(c, req.user!.companyId, req.user!.sub, req.body)) }); } catch (e) { return handleStockError(reply, e); } });

  // ── تقارير ──
  app.get('/reports/summary', auth, async (req, reply) => reply.send({ ok: true, data: await inspectionReport(getPool(), req.user!.companyId, req.query as Record<string, string>) }));
  void sendError;
};
