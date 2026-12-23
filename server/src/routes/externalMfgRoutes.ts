import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { canCancelInvoiceService, canCreateBillingInvoice, canEditBilling, canManageCatalog, canPrices, canReviseServiceInvoice, canSeeFinancial } from '../services/externalMfgAccess.js';
import { addBillingService, addBillingServiceSchema, getBillingDocumentContext, previewAddedService } from '../services/externalBillingAddService.js';
import { randomUUID } from 'node:crypto';
import { getInvoiceEditContext, listInvoiceRevisions, reviseServiceInvoice } from '../services/externalServiceInvoiceRevision.js';
import { canYarn } from '../services/yarnPermissions.js';
import { approveCompensation, listCompensationRolls, releaseCompensationHold, cancelCompensation, getJobRollsForCompensation, listCompensations, lookupJobByNo, proposeCompensation, rejectCompensation, suggestCompensation } from '../services/externalCompensationService.js';
import { createYarnJob, getYarnJob, listYarnJobs, receiveYarnJob } from '../services/externalYarnJobService.js';
import { closeSellBuyOrder, createSellBuyOrder, getSellBuyOrder, linkSellBuyDoc, listSellBuyOrders, unlinkSellBuyDoc } from '../services/externalSellBuyService.js';
import {
  addSupplierPrice, bulkLinkSupplierServices, changeBillingService, getServiceInvoiceDetail, listBillingServiceChanges, createDirectServiceInvoice, createLegacyReceipt, listSuppliersWithoutServices, listProcessingSuppliersOverview, supplierOpeningBalance, createServiceInvoices, externalMfgIndicators, getLegacyReceiptEnabled, listBillingLines, listServiceInvoices, listSupplierCategories, listSupplierPrices,
  listSupplierServices, listJobToothCounts, setJobToothCount, priceBillingLines, listBillingRolls, saveSupplierCategory, setBillingExcluded, setLegacyReceiptEnabled, setSupplierCategories, setSupplierServices, supplierExternalSummary, voidServiceInvoice,
} from '../services/externalMfgService.js';

function handle(reply: FastifyReply, e: unknown) {
  const err = e as { code?: string; message?: string; issues?: unknown };
  const map: Record<string, number> = { NOT_FOUND: 404, INVALID_STATE: 400, VALIDATION: 400, DUPLICATE: 409, FORBIDDEN: 403, CONFLICT: 409 };
  if (err.code === 'BARCODE_CONFLICT') return reply.status(409).send({ ok: false, message: err.message, code: 'BARCODE_CONFLICT', conflicts: (e as { conflicts?: unknown }).conflicts });
  if (err.code === 'DUPLICATE_SERVICE_WARNING') return reply.status(409).send({ ok: false, message: err.message, code: 'DUPLICATE_SERVICE_WARNING', existingLines: (e as { existingLines?: unknown }).existingLines });
  if (err.code && map[err.code]) return sendError(reply, map[err.code], err.message || 'خطأ', err.code);
  if (err.issues) {
    const first = (err.issues as Array<{ path?: Array<string | number>; message?: string }>)[0];
    const where = first?.path?.length ? ` — الحقل: ${first.path.map((p) => (typeof p === 'number' ? `السطر ${p + 1}` : p)).join(' › ')}${first.message ? ` (${first.message})` : ''}` : '';
    return sendError(reply, 400, `بيانات غير صالحة${where}`, 'VALIDATION');
  }
  throw e;
}
/** الأسعار والتكاليف والفوترة: المحاسب أو المدير فقط (نفس قاعدة تسعير المصنعية الحالية) — يفرضها الخادم لا الواجهة. */
const isFinancial = (req: FastifyRequest) => canSeeFinancial(req.user);
const canManage = (req: FastifyRequest) => canManageCatalog(req.user);
const canReceive = (req: FastifyRequest) => req.user?.role === 'admin' || !!req.user?.permissions.includes('inventory.manage');
const deny = (reply: FastifyReply) => sendError(reply, 403, 'ليست لديك صلاحية هذا الإجراء', 'FORBIDDEN');
async function tx<T>(fn: (c: import('pg').PoolClient) => Promise<T>): Promise<T> {
  const c = await getPool().connect();
  try { await c.query('BEGIN'); const r = await fn(c); await c.query('COMMIT'); return r; } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
}
const uuid = z.string().uuid();
const idParam = (req: FastifyRequest) => (req.params as { id: string }).id;

/** ملف مورد المصنعية: تصنيفات، خدمات، أسعار، كشف، استلام مرحّل. */
export const supplierExternalRoutes: FastifyPluginAsync = async (app) => {
  const auth = { preHandler: authenticateRequest };
  app.get('/categories', auth, async (req, reply) => reply.send({ ok: true, data: await listSupplierCategories(getPool(), req.user!.companyId, true) }));
  app.post('/categories', auth, async (req, reply) => {
    if (!canManage(req)) return deny(reply);
    try { return reply.send({ ok: true, data: await saveSupplierCategory(getPool(), req.user!.companyId, req.body) }); } catch (e) { return handle(reply, e); }
  });
  app.get('/settings', auth, async (req, reply) => reply.send({ ok: true, data: { legacyReceiptEnabled: await getLegacyReceiptEnabled(getPool(), req.user!.companyId) } }));
  app.put('/settings', auth, async (req, reply) => {
    if (req.user!.role !== 'admin') return deny(reply);
    const p = z.object({ legacyReceiptEnabled: z.boolean() }).strict().safeParse(req.body);
    if (!p.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    await setLegacyReceiptEnabled(getPool(), req.user!.companyId, req.user!.sub, p.data.legacyReceiptEnabled);
    return reply.send({ ok: true });
  });
  // أسماء خدمات المورد فقط (بلا أسعار): تُستعمل لاختيار الخدمات بالإرسال والاستلام.
  app.get('/suppliers/:id/services', auth, async (req, reply) => {
    const active = (req.query as Record<string, string>).active === 'true';
    return reply.send({ ok: true, data: await listSupplierServices(getPool(), req.user!.companyId, idParam(req), active) });
  });
  app.get('/suppliers/:id/file', auth, async (req, reply) => {
    const id = idParam(req); const co = req.user!.companyId; const db = getPool();
    const sup = (await db.query('SELECT id, name, is_processing_party FROM suppliers WHERE id=$1 AND company_id=$2', [id, co])).rows[0];
    if (!sup) return sendError(reply, 404, 'المورد غير موجود', 'NOT_FOUND');
    const cats = (await db.query('SELECT category_id FROM supplier_category_links WHERE supplier_id=$1 AND company_id=$2', [id, co])).rows.map((r) => r.category_id);
    return reply.send({ ok: true, data: { supplier: sup, categoryIds: cats, categories: await listSupplierCategories(db, co, true), services: await listSupplierServices(db, co, id), canManage: canManage(req), canPrice: isFinancial(req) } });
  });
  app.put('/suppliers/:id/categories', auth, async (req, reply) => {
    if (!canManage(req)) return deny(reply);
    const p = z.object({ categoryIds: z.array(uuid).max(50) }).strict().safeParse(req.body);
    if (!p.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    try { await tx((c) => setSupplierCategories(c, req.user!.companyId, idParam(req), p.data.categoryIds)); return reply.send({ ok: true }); } catch (e) { return handle(reply, e); }
  });
  app.put('/suppliers/:id/services', auth, async (req, reply) => {
    if (!canManage(req)) return deny(reply);
    const p = z.object({ items: z.array(z.object({ serviceId: uuid, isActive: z.boolean() }).strict()).min(1).max(60) }).strict().safeParse(req.body);
    if (!p.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    try { await tx((c) => setSupplierServices(c, req.user!.companyId, req.user!.sub, idParam(req), p.data.items)); return reply.send({ ok: true }); } catch (e) { return handle(reply, e); }
  });
  app.get('/suppliers/:id/prices', auth, async (req, reply) => {
    if (!canPrices(req.user, 'view')) return deny(reply);
    reply.header('Cache-Control', 'no-store');
    return reply.send({ ok: true, data: await listSupplierPrices(getPool(), req.user!.companyId, idParam(req)) });
  });
  app.post('/suppliers/:id/prices', auth, async (req, reply) => {
    if (!canPrices(req.user, 'create')) return deny(reply);
    try { return reply.send({ ok: true, data: await tx((c) => addSupplierPrice(c, req.user!.companyId, req.user!.sub, idParam(req), req.body)) }); } catch (e) { return handle(reply, e); }
  });
  // تنبيه الموردين الحاليين الذين لم تُربط بهم خدمات + الربط الجماعي بقوائم يختارها المحاسب/المدير (لا ربط تلقائي بالتخمين)
  app.get('/suppliers-overview', auth, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return reply.send({ ok: true, data: await listProcessingSuppliersOverview(getPool(), req.user!.companyId, canPrices(req.user, 'view')) });
  });
  app.get('/unlinked-suppliers', auth, async (req, reply) => reply.send({ ok: true, data: await listSuppliersWithoutServices(getPool(), req.user!.companyId) }));
  app.put('/bulk-services', auth, async (req, reply) => {
    if (!canManage(req)) return deny(reply);
    const p = z.object({ supplierIds: z.array(uuid).min(1).max(200), serviceIds: z.array(uuid).min(1).max(60) }).strict().safeParse(req.body);
    if (!p.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    try { return reply.send({ ok: true, data: await tx((c) => bulkLinkSupplierServices(c, req.user!.companyId, req.user!.sub, p.data.supplierIds, p.data.serviceIds)) }); } catch (e) { return handle(reply, e); }
  });
  app.get('/suppliers/:id/opening-balance', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    return reply.send({ ok: true, data: await supplierOpeningBalance(getPool(), req.user!.companyId, idParam(req)) });
  });
  app.get('/suppliers/:id/summary', auth, async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const q = req.query as Record<string, string>;
    try {
      const data = await tx((c) => supplierExternalSummary(c, req.user!.companyId, idParam(req), { from: q.from || null, to: q.to || null, financial: isFinancial(req) }));
      return reply.send({ ok: true, data, canPrice: isFinancial(req) });
    } catch (e) { return handle(reply, e); }
  });
  // استلام مصنعية من البرنامج القديم: بلا إرسالية سابقة ولا حركة خروج؛ مفعّل لكل فرع في مرحلة الانتقال.
  app.post('/legacy-receipt', auth, async (req, reply) => {
    if (!canReceive(req)) return deny(reply);
    try { return reply.status(201).send({ ok: true, data: await tx((c) => createLegacyReceipt(c, req.user!.companyId, req.user!.sub, req.body)) }); } catch (e) { return handle(reply, e); }
  });

  // ── مصنعية النسيج/الدائري: إرسال خيوط من اللوتات القائمة واستلام قماش ناتج على دفعات ──
  const yarnCosts = (req: FastifyRequest) => isFinancial(req);
  app.post('/yarn-jobs', auth, async (req, reply) => {
    if (!canReceive(req) || !canYarn(req.user, 'external')) return deny(reply);
    try { return reply.status(201).send({ ok: true, data: await tx((c) => createYarnJob(c, req.user!.companyId, req.user!.sub, req.body)) }); } catch (e) { return handle(reply, e); }
  });
  app.get('/yarn-jobs', auth, async (req, reply) => {
    if (!canReceive(req)) return deny(reply);
    try { return reply.send({ ok: true, data: await tx((c) => listYarnJobs(c, req.user!.companyId)) }); } catch (e) { return handle(reply, e); }
  });
  app.get('/yarn-jobs/:id', auth, async (req, reply) => {
    if (!canReceive(req)) return deny(reply);
    try {
      const d = await tx((c) => getYarnJob(c, req.user!.companyId, idParam(req)));
      if (!yarnCosts(req)) d.batches = d.batches.map((b: Record<string, unknown>) => ({ ...b, yarn_cost: null, cost_currency: null }));
      return reply.send({ ok: true, data: d });
    } catch (e) { return handle(reply, e); }
  });
  app.post('/yarn-jobs/:id/receive', auth, async (req, reply) => {
    if (!canReceive(req)) return deny(reply);
    const body = (req.body ?? {}) as { yarn?: Array<{ wasteKg?: number }> };
    const waste = (body.yarn ?? []).some((y) => Number(y.wasteKg ?? 0) > 0);
    if (!canYarn(req.user, 'external') || (waste && !canYarn(req.user, 'settlement'))) return deny(reply);
    try {
      const d = await tx((c) => receiveYarnJob(c, req.user!.companyId, req.user!.sub, idParam(req), req.body));
      return reply.status(201).send({ ok: true, data: yarnCosts(req) ? d : { ...d, yarnCost: null, unitCost: null, costCurrency: null } });
    } catch (e) { return handle(reply, e); }
  });
  // عدد السن لكل إرسالية وخامة (للتسعير بالسن)
  app.get('/jobs/:id/tooth-counts', auth, async (req, reply) => {
    if (!isFinancial(req) && !canReceive(req)) return deny(reply);
    try { return reply.send({ ok: true, data: await tx((c) => listJobToothCounts(c, req.user!.companyId, idParam(req))) }); } catch (e) { return handle(reply, e); }
  });
  app.put('/jobs/:id/tooth-counts', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    try { return reply.send({ ok: true, data: await tx((c) => setJobToothCount(c, req.user!.companyId, req.user!.sub, idParam(req), req.body)) }); } catch (e) { return handle(reply, e); }
  });
  // ── إعادة الإرسال والتعويضات ──
  app.get('/jobs/lookup', auth, async (req, reply) => {
    if (!isFinancial(req) && !canReceive(req)) return deny(reply);
    const no = String((req.query as Record<string, string>).jobNo ?? '');
    try { return reply.send({ ok: true, data: await tx((c) => lookupJobByNo(c, req.user!.companyId, no)) }); } catch (e) { return handle(reply, e); }
  });
  app.get('/jobs/:id/rolls', auth, async (req, reply) => {
    if (!isFinancial(req) && !canReceive(req)) return deny(reply);
    try {
      const { rows, job } = await tx(async (c) => ({ rows: await getJobRollsForCompensation(c, req.user!.companyId, idParam(req)),
        job: (await c.query('SELECT j.id, j.job_no, j.supplier_id, s.name AS supplier_name, j.fabric_stage, j.source_warehouse_id FROM external_jobs j JOIN suppliers s ON s.id=j.supplier_id WHERE j.id=$1 AND j.company_id=$2', [idParam(req), req.user!.companyId])).rows[0] ?? null }));
      return reply.send({ ok: true, job, data: isFinancial(req) ? rows : rows.map((r: Record<string, unknown>) => ({ ...r, unit_cost: null, currency_code: null })) });
    } catch (e) { return handle(reply, e); }
  });
  app.get('/compensations', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    const q = req.query as Record<string, string>;
    try { return reply.send({ ok: true, data: await tx((c) => listCompensations(c, req.user!.companyId, { supplierId: q.supplierId || null, jobId: q.jobId || null, status: q.status || null })) }); } catch (e) { return handle(reply, e); }
  });
  app.post('/compensations/suggest', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    const b = z.object({ jobId: uuid, rollIds: z.array(uuid).min(1).max(500) }).parse(req.body);
    try { return reply.send({ ok: true, data: await tx((c) => suggestCompensation(c, req.user!.companyId, b.jobId, b.rollIds)) }); } catch (e) { return handle(reply, e); }
  });
  app.post('/compensations', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    try { return reply.status(201).send({ ok: true, data: await tx((c) => proposeCompensation(c, req.user!.companyId, req.user!.sub, req.body)) }); } catch (e) { return handle(reply, e); }
  });
  app.post('/compensations/:id/approve', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    const b = z.object({ note: z.string().trim().max(1000).optional(), dispositions: z.record(uuid, z.enum(['KEEP', 'QUALITY_HOLD', 'REWORK', 'SCRAP'])).optional() }).parse(req.body ?? {});
    try { await tx((c) => approveCompensation(c, req.user!.companyId, req.user!.sub, idParam(req), b.note, b.dispositions)); return reply.send({ ok: true }); } catch (e) { return handle(reply, e); }
  });
  app.get('/compensations/:id/rolls', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    try { return reply.send({ ok: true, data: await tx((c) => listCompensationRolls(c, req.user!.companyId, idParam(req))) }); } catch (e) { return handle(reply, e); }
  });
  app.post('/compensations/:id/release-hold', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    const b = z.object({ note: z.string().trim().min(1).max(1000) }).parse(req.body ?? {});
    try { const n = await tx((c) => releaseCompensationHold(c, req.user!.companyId, req.user!.sub, idParam(req), b.note)); return reply.send({ ok: true, released: n }); } catch (e) { return handle(reply, e); }
  });
  app.post('/compensations/:id/reject', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    const b = z.object({ note: z.string().trim().min(1).max(1000) }).parse(req.body ?? {});
    try { await tx((c) => rejectCompensation(c, req.user!.companyId, req.user!.sub, idParam(req), b.note)); return reply.send({ ok: true }); } catch (e) { return handle(reply, e); }
  });
  app.post('/compensations/:id/cancel', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    const b = z.object({ note: z.string().trim().min(1).max(1000) }).parse(req.body ?? {});
    try { await tx((c) => cancelCompensation(c, req.user!.companyId, req.user!.sub, idParam(req), b.note)); return reply.send({ ok: true }); } catch (e) { return handle(reply, e); }
  });
  // ── بيع المواد لجهة التصنيع ثم شراء الناتج ──
  app.get('/sell-buy', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    try { return reply.send({ ok: true, data: await tx((c) => listSellBuyOrders(c, req.user!.companyId)) }); } catch (e) { return handle(reply, e); }
  });
  app.post('/sell-buy', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    try { return reply.status(201).send({ ok: true, data: await tx((c) => createSellBuyOrder(c, req.user!.companyId, req.user!.sub, req.body)) }); } catch (e) { return handle(reply, e); }
  });
  app.get('/sell-buy/:id', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    try { return reply.send({ ok: true, data: await tx((c) => getSellBuyOrder(c, req.user!.companyId, idParam(req))) }); } catch (e) { return handle(reply, e); }
  });
  app.post('/sell-buy/:id/docs', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    try { return reply.status(201).send({ ok: true, data: await tx((c) => linkSellBuyDoc(c, req.user!.companyId, req.user!.sub, idParam(req), req.body)) }); } catch (e) { return handle(reply, e); }
  });
  app.delete('/sell-buy/:id/docs/:docId', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    try { await tx((c) => unlinkSellBuyDoc(c, req.user!.companyId, idParam(req), (req.params as { docId: string }).docId)); return reply.send({ ok: true }); } catch (e) { return handle(reply, e); }
  });
  app.post('/sell-buy/:id/close', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    try { await tx((c) => closeSellBuyOrder(c, req.user!.companyId, idParam(req))); return reply.send({ ok: true }); } catch (e) { return handle(reply, e); }
  });
};

/** شاشة المحاسب: مصنعيات بانتظار التسعير والفوترة، ومؤشرات المصنعية للوحة الإدارة. */
export const externalBillingRoutes: FastifyPluginAsync = async (app) => {
  const auth = { preHandler: authenticateRequest };
  app.addHook('onSend', async (_req, reply) => { reply.header('Cache-Control', 'no-store'); });
  app.get('/lines', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    const q = req.query as Record<string, string>;
    try { return reply.send({ ok: true, data: await tx((c) => listBillingLines(c, req.user!.companyId, { supplierId: q.supplierId || null, status: q.status || null, jobId: q.jobId || null, search: q.search || null, from: q.from || null, to: q.to || null })) }); } catch (e) { return handle(reply, e); }
  });
  app.post('/lines/price', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    try { return reply.send({ ok: true, data: await tx((c) => priceBillingLines(c, req.user!.companyId, req.user!.sub, req.body)) }); } catch (e) { return handle(reply, e); }
  });
  // تصحيح نوع الخدمة محاسبياً (بلا أي أثر مخزني؛ يُسجَّل الأصل والجديد والسبب والمستخدم)
  app.post('/lines/service', auth, async (req, reply) => {
    if (!isFinancial(req) || !canEditBilling(req.user)) return deny(reply);
    try { return reply.send({ ok: true, data: await tx((c) => changeBillingService(c, req.user!.companyId, req.user!.sub, req.body)) }); } catch (e) { return handle(reply, e); }
  });
  app.get('/lines/:id/service-changes', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    return reply.send({ ok: true, data: await listBillingServiceChanges(getPool(), req.user!.companyId, idParam(req)) });
  });
  app.get('/invoices/:id', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    try { return reply.send({ ok: true, data: await getServiceInvoiceDetail(getPool(), req.user!.companyId, idParam(req)) }); } catch (e) { return handle(reply, e); }
  });
  app.post('/lines/exclude', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    const p = z.object({ ids: z.array(uuid).min(1).max(1000), exclude: z.boolean(), note: z.string().max(500).default('') }).strict().safeParse(req.body);
    if (!p.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    try { return reply.send({ ok: true, data: await tx((c) => setBillingExcluded(c, req.user!.companyId, p.data.ids, p.data.exclude, p.data.note, req.user!.sub)) }); } catch (e) { return handle(reply, e); }
  });
  app.get('/rolls', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    const q = z.object({ jobId: uuid, batchId: uuid.optional() }).safeParse(req.query);
    if (!q.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    return reply.send({ ok: true, data: await listBillingRolls(getPool(), req.user!.companyId, q.data) });
  });
  // سياق إضافة خدمة بعد الاستلام: الأتواب والألوان والخامات والفواتير المعتمدة والخدمات المتاحة والصلاحيات
  app.get('/documents/context', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    const q = z.object({ jobId: uuid, batchId: uuid.optional() }).safeParse(req.query);
    if (!q.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    try { return reply.send({ ok: true, data: await getBillingDocumentContext(getPool(), req.user!.companyId, req.user!, q.data) }); } catch (e) { return handle(reply, e); }
  });
  // معاينة الأثر المالي والمخزني (قيد GL + تكلفة كل توب قبل/بعد + التحذير من التكرار) بلا حفظ
  app.post('/documents/services/preview', auth, async (req, reply) => {
    if (!isFinancial(req) || !canEditBilling(req.user)) return deny(reply);
    const c = await getPool().connect();
    try {
      await c.query('BEGIN');
      const parsed = addBillingServiceSchema.safeParse(req.body);
      if (!parsed.success) { await c.query('ROLLBACK'); throw parsed.error; }
      const preview = await previewAddedService(c, req.user!.companyId, req.user!, parsed.data);
      let revisionPreview = null;
      if (parsed.data.mode === 'REVISE_INVOICE' && parsed.data.targetInvoiceId) {
        if (!canReviseServiceInvoice(req.user)) { await c.query('ROLLBACK'); return deny(reply); }
        if (parsed.data.unitPrice == null || parsed.data.unitPrice < 0) throw Object.assign(new Error('أدخل سعر الوحدة لمعاينة تسوية الفاتورة'), { code: 'VALIDATION' });
        if (parsed.data.expectedRevision == null) throw Object.assign(new Error('رقم تعديل الفاتورة مطلوب'), { code: 'VALIDATION' });
        const spRev = 'sp_rev_prev_' + randomUUID().replaceAll('-', '').slice(0, 10);
        await c.query(`SAVEPOINT ${spRev}`);
        try {
          revisionPreview = await reviseServiceInvoice(c, req.user!.companyId, req.user!.sub, parsed.data.targetInvoiceId, {
            requestId: randomUUID(),
            expectedRevision: parsed.data.expectedRevision,
            reason: parsed.data.reason,
            lines: [],
            addServices: [{
              serviceId: parsed.data.serviceId ?? null,
              manualServiceName: parsed.data.manualServiceName ?? null,
              saveToCatalog: parsed.data.saveToCatalog,
              jobId: parsed.data.jobId,
              batchId: parsed.data.batchId ?? null,
              scope: parsed.data.scope,
              pricingUnit: parsed.data.pricingUnit,
              quantity: parsed.data.billableQty ?? null,
              unitPrice: parsed.data.unitPrice,
              overrideReason: parsed.data.overrideReason ?? null,
              addedReason: parsed.data.reason,
              confirmDuplicate: true,
              soldPolicy: parsed.data.soldPolicy ?? 'COGS',
            }],
          }, {
            canCancel: canCancelInvoiceService(req.user),
            canManageCatalog: canManageCatalog(req.user),
            role: req.user!.role,
            customPerms: req.user!.customPerms,
            matrix: req.user!.matrix,
          });
        } finally {
          await c.query(`ROLLBACK TO SAVEPOINT ${spRev}`);
          await c.query(`RELEASE SAVEPOINT ${spRev}`);
        }
      }
      await c.query('ROLLBACK');
      return reply.send({ ok: true, data: { ...preview, revisionPreview } });
    } catch (e) { await c.query('ROLLBACK').catch(() => undefined); return handle(reply, e); } finally { c.release(); }
  });
  // إضافة خدمة ناقصة بعد الاستلام: بند غير مفوتر، فاتورة تكميلية مرتبطة، أو تعديل فاتورة معتمدة بقيد تسوية
  app.post('/documents/services', auth, async (req, reply) => {
    if (!isFinancial(req) || !canEditBilling(req.user)) return deny(reply);
    try {
      const parsed = addBillingServiceSchema.safeParse(req.body);
      if (!parsed.success) throw parsed.error;
      const d = parsed.data;
      if (d.mode === 'REVISE_INVOICE') {
        if (!canReviseServiceInvoice(req.user)) return deny(reply);
        if (!d.targetInvoiceId) return sendError(reply, 400, 'اختر الفاتورة المعتمدة المراد إضافة الخدمة إليها', 'VALIDATION');
        if (d.expectedRevision == null) return sendError(reply, 400, 'رقم تعديل الفاتورة مطلوب', 'VALIDATION');
        if (d.unitPrice == null || d.unitPrice < 0) return sendError(reply, 400, 'سعر الوحدة مطلوب لتسوية الفاتورة المعتمدة', 'VALIDATION');
        const rev = await tx((c) => reviseServiceInvoice(c, req.user!.companyId, req.user!.sub, d.targetInvoiceId!, {
          requestId: d.requestId ?? randomUUID(),
          expectedRevision: d.expectedRevision,
          reason: d.reason,
          lines: [],
          addServices: [{
            serviceId: d.serviceId ?? null,
            manualServiceName: d.manualServiceName ?? null,
            saveToCatalog: d.saveToCatalog,
            jobId: d.jobId,
            batchId: d.batchId ?? null,
            scope: d.scope,
            pricingUnit: d.pricingUnit,
            quantity: d.billableQty ?? null,
            unitPrice: d.unitPrice,
            overrideReason: d.overrideReason ?? null,
            addedReason: d.reason,
            confirmDuplicate: d.confirmDuplicate,
            soldPolicy: d.soldPolicy ?? 'COGS',
          }],
        }, {
          canCancel: canCancelInvoiceService(req.user),
          canManageCatalog: canManageCatalog(req.user),
          role: req.user!.role,
          customPerms: req.user!.customPerms,
          matrix: req.user!.matrix,
        }));
        return reply.status(rev.duplicate ? 200 : 201).send({ ok: true, data: { mode: 'REVISE_INVOICE', duplicate: Boolean(rev.duplicate), revision: rev } });
      }
      if (d.mode === 'SUPPLEMENTAL_INVOICE' && !canCreateBillingInvoice(req.user)) return deny(reply);
      const out = await tx((c) => addBillingService(c, req.user!.companyId, req.user!, d));
      return reply.status(out.duplicate ? 200 : 201).send({ ok: true, data: { mode: d.mode, ...out } });
    } catch (e) { return handle(reply, e); }
  });
  app.get('/invoices', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    return reply.send({ ok: true, data: await listServiceInvoices(getPool(), req.user!.companyId, (req.query as Record<string, string>).supplierId || null) });
  });
  app.post('/invoices', auth, async (req, reply) => {
    if (!isFinancial(req) || !canCreateBillingInvoice(req.user)) return deny(reply);
    try { return reply.status(201).send({ ok: true, data: await tx((c) => createServiceInvoices(c, req.user!.companyId, req.user!.sub, req.body)) }); } catch (e) { return handle(reply, e); }
  });
  // فاتورة خدمات مصنعية مستقلة (بلا إرسالية أو استلام): لا حركة مخزنية ولا صنف وهمي
  app.post('/direct-invoices', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    try { return reply.status(201).send({ ok: true, data: await tx((c) => createDirectServiceInvoice(c, req.user!.companyId, req.user!.sub, req.body)) }); } catch (e) { return handle(reply, e); }
  });
  // سياق تعديل الفاتورة المعتمدة (بنودها بخاماتها وألوانها وكمياتها) وسجل عملياتها
  app.get('/invoices/:id/edit-context', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    try { return reply.send({ ok: true, data: { ...(await getInvoiceEditContext(getPool(), req.user!.companyId, idParam(req))), canRevise: canReviseServiceInvoice(req.user), canCancelService: canCancelInvoiceService(req.user), canManageCatalog: canManageCatalog(req.user) } }); } catch (e) { return handle(reply, e); }
  });
  app.get('/invoices/:id/revisions', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    try { return reply.send({ ok: true, data: await listInvoiceRevisions(getPool(), req.user!.companyId, idParam(req)) }); } catch (e) { return handle(reply, e); }
  });
  app.post('/invoices/:id/void', auth, async (req, reply) => {
    if (!isFinancial(req)) return deny(reply);
    try { await tx((c) => voidServiceInvoice(c, req.user!.companyId, req.user!.sub, idParam(req))); return reply.send({ ok: true }); } catch (e) { return handle(reply, e); }
  });
};

/** مسار مستقل للتعديل بقيد تسوية: صلاحيته المركزية external.invoice_edit (لا تتطلب «إنشاء» على الفوترة)، وإلغاء/استعادة الخدمات تُفحص داخل المعالج. */
export const externalInvoiceRevisionRoutes: FastifyPluginAsync = async (app) => {
  const auth = { preHandler: authenticateRequest };
  // تعديل فاتورة معتمدة بقيد تسوية (يبقى رقمها). dryRun=true: معاينة الأثر كاملاً ثم تراجع بلا حفظ.
  app.post('/:id/revise', auth, async (req, reply) => {
    if (!isFinancial(req) || !canReviseServiceInvoice(req.user)) return deny(reply);
    const { dryRun, ...body } = (req.body ?? {}) as Record<string, unknown>;
    const perms = { canCancel: canCancelInvoiceService(req.user), canManageCatalog: canManageCatalog(req.user), role: req.user!.role, customPerms: req.user!.customPerms, matrix: req.user!.matrix };
    try {
      if (dryRun === true) {
        const c = await getPool().connect();
        try {
          await c.query('BEGIN');
          const r = await reviseServiceInvoice(c, req.user!.companyId, req.user!.sub, idParam(req), { ...body, requestId: randomUUID() }, perms);
          await c.query('ROLLBACK');
          return reply.send({ ok: true, data: { ...r, preview: true } });
        } catch (e) { await c.query('ROLLBACK'); throw e; } finally { c.release(); }
      }
      return reply.send({ ok: true, data: await tx((c) => reviseServiceInvoice(c, req.user!.companyId, req.user!.sub, idParam(req), body, perms)) });
    } catch (e) { return handle(reply, e); }
  });
};

/** مؤشرات المصنعية للوحة الإدارة (يُسجَّل داخل مسارات اللوحة بحارسها): المالي منها للمخوّل فقط من الخادم. */
export async function externalIndicatorsForUser(req: FastifyRequest) {
  return tx((c) => externalMfgIndicators(c, req.user!.companyId, isFinancial(req)));
}
