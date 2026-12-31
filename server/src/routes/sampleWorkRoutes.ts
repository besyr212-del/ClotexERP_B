import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { setStageOrder, completeTask, listSampleInbox, markSampleNoticeRead, reassignTask, returnToTech, scanSampleNotices, perms } from '../services/sampleFlowService.js';
import { approveStudy, listStudies, repriceStudy, returnStudyToTech, saveDraftStudy } from '../services/sampleStudyService.js';
import { scanDmLate } from '../services/directMfgService.js';
import { EXPORT_DOCS, exportSampleXlsx } from '../services/sampleExportService.js';
import { setRequestSpec, techRequestQueue } from '../services/orderRequestService.js';
import { libraryList, profitabilityReport, profitabilityXlsx, reuseTechnicalSpec } from '../services/sampleLibraryService.js';
import { DECISIONS, canEnter, kpiDrill, listDecisions, overview, whereabouts, recordDecision, workspaceQueue } from '../services/sampleWorkspaceService.js';

const uuid = z.string().uuid();
const date = z.string().date();
const studyBody = z.object({
  versionId: uuid.nullable().optional(), branchId: uuid.nullable().optional(), costBasis: z.enum(['RAW', 'FINISHED']).optional(),
  costAmount: z.number().nonnegative().nullable().optional(), costCurrency: z.string().max(10).nullable().optional(), sellCurrency: z.string().max(10).nullable().optional(),
  fxRate: z.number().positive().nullable().optional(), method: z.enum(['MARKUP', 'MARGIN', 'MANUAL']).optional(), markupPct: z.number().nullable().optional(),
  marginPct: z.number().nullable().optional(), sellPrice: z.number().nonnegative().nullable().optional(), notes: z.string().max(2000).nullable().optional(), belowCostConfirmed: z.boolean().optional(),
}).strict();

/** مساحات العمل: صلاحيات مستقلة لكل مساحة (لا تشترط صلاحية إدارة العملاء). */
export const sampleWorkRoutes: FastifyPluginAsync = async (app) => {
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
  const bad = (reply: FastifyReply, m = 'بيانات غير صالحة') => sendError(reply, 400, m, 'VALIDATION');
  const sid = (req: { params: unknown }) => (req.params as { id: string }).id;
  const ok = (v: string) => uuid.safeParse(v).success;
  const anyWs = (req: { user?: any }) => canEnter(req.user, 'overview');

  app.get('/access', async (req) => ({ ok: true, data: Object.fromEntries((['overview', 'orders', 'murash', 'registry', 'tech', 'costing', 'execution', 'library', 'reports'] as const).map((w) => [w, canEnter(req.user!, w)])) }));
  app.get('/overview', async (req, reply) => run(reply, (db) => overview(db, req.user!), false));
  app.get('/whereabouts', async (req, reply) => run(reply, (db) => whereabouts(db, req.user!, { search: (req.query as { q?: string }).q }), false));
  app.get('/kpi/:key', async (req, reply) => run(reply, (db) => kpiDrill(db, req.user!, (req.params as { key: string }).key), false));

  app.get('/queue/:ws', async (req, reply) => {
    const ws = z.enum(['tech', 'costing', 'execution', 'murash']).safeParse((req.params as { ws: string }).ws);
    const q = z.object({ state: z.enum(['PENDING_RECEIPT', 'IN_PROGRESS', 'COMPLETED', 'NEEDS_REVISION', 'ON_HOLD']).optional(), assigneeUserId: uuid.optional(), priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']).optional(),
      overdue: z.preprocess((v) => v === 'true' || v === '1', z.boolean()).optional(), mine: z.preprocess((v) => v === 'true' || v === '1', z.boolean()).optional(), customerId: uuid.optional(), q: z.string().max(100).optional(),
      dueFrom: date.optional(), dueTo: date.optional(), limit: z.coerce.number().int().min(1).max(500).optional(), offset: z.coerce.number().int().min(0).optional() }).safeParse(req.query);
    if (!ws.success || !q.success) return bad(reply, 'مرشحات غير صالحة');
    return run(reply, (db) => workspaceQueue(db, req.user!, { workspace: ws.data, ...q.data }), false);
  });

  app.get('/inbox', async (req, reply) => run(reply, async (db) => { await scanSampleNotices(db, req.user!); await scanDmLate(db, req.user!); return listSampleInbox(db, req.user!, (req.query as { unread?: string }).unread === 'true'); }));
  app.post('/inbox/:id/read', async (req, reply) => {
    const b = z.object({ read: z.boolean().default(true) }).safeParse(req.body ?? {});
    if (!ok(sid(req)) || !b.success) return bad(reply);
    return run(reply, async (db) => ({ updated: await markSampleNoticeRead(db, req.user!, sid(req), b.data.read) }));
  });

  // إنهاء المهمة وإرسالها للقسم التالي بإجراء واحد
  app.post('/samples/:id/tasks/:tid/complete', async (req, reply) => {
    const { tid } = req.params as { tid: string };
    const b = z.object({ note: z.string().max(2000).nullable().optional(), result: z.enum(['SUCCESS', 'NEEDS_CHANGES', 'FAILED']).optional(), startedAt: date.nullable().optional(), actualDate: date.nullable().optional(), actualQty: z.number().nonnegative().nullable().optional(), actualUnit: z.string().max(20).nullable().optional(), actualSpecNote: z.string().max(2000).nullable().optional() }).strict().safeParse(req.body ?? {});
    if (!ok(sid(req)) || !ok(tid) || !b.success) return bad(reply);
    return run(reply, (db) => completeTask(db, req.user!, sid(req), tid, b.data));
  });
  app.post('/samples/:id/tasks/:tid/reassign', async (req, reply) => {
    const { tid } = req.params as { tid: string };
    const b = z.object({ toUserId: uuid.nullable(), reason: z.string().min(1).max(1000) }).strict().safeParse(req.body ?? {});
    if (!ok(sid(req)) || !ok(tid) || !b.success) return bad(reply);
    return run(reply, async (db) => { await reassignTask(db, req.user!, sid(req), tid, b.data.toUserId, b.data.reason); return { updated: true }; });
  });
  app.post('/samples/:id/return-to-tech', async (req, reply) => {
    const b = z.object({ reason: z.string().min(1).max(2000), from: z.enum(['COSTING', 'TRIAL', 'CUSTOMER_FOLLOWUP']).default('COSTING') }).strict().safeParse(req.body ?? {});
    if (!ok(sid(req)) || !b.success) return bad(reply);
    const u = req.user!;
    const allowed = b.data.from === 'COSTING' ? (perms.costEdit(u) || perms.costApprove(u) || u.role === 'admin') : b.data.from === 'TRIAL' ? (perms.execute(u) || u.role === 'admin') : anyWs(req);
    if (!allowed) return sendError(reply, 403, 'لا تملك صلاحية الإرجاع', 'FORBIDDEN');
    return run(reply, (db) => b.data.from === 'COSTING' ? returnStudyToTech(db, u, sid(req), b.data.reason) : returnToTech(db, u, sid(req), b.data.reason, b.data.from));
  });

  app.post('/samples/:id/stage-order', async (req, reply) => {
    const b = z.object({ order: z.array(z.enum(['TECH_REVIEW', 'TRIAL', 'COSTING'])).min(1).max(3) }).strict().safeParse(req.body ?? {});
    if (!ok(sid(req)) || !b.success) return bad(reply);
    const u = req.user!;
    if (!(u.role === 'admin' || u.permissions.includes('customers.manage') || perms.techApprove(u) || perms.costApprove(u))) return sendError(reply, 403, 'لا تملك صلاحية تغيير مسار العينة', 'FORBIDDEN');
    return run(reply, (db) => setStageOrder(db, u, sid(req), b.data.order));
  });

  // التكلفة والتسعير
  const costGuard = (req: any, reply: FastifyReply) => { if (!canEnter(req.user, 'costing')) { sendError(reply, 403, 'لا تملك صلاحية التكلفة والتسعير', 'FORBIDDEN'); return false; } return true; };
  app.get('/samples/:id/studies', async (req, reply) => {
    if (!ok(sid(req))) return bad(reply);
    if (!anyWs(req)) return sendError(reply, 403, 'غير مصرح', 'FORBIDDEN');
    return run(reply, (db) => listStudies(db, req.user!, sid(req)), false);
  });
  app.post('/samples/:id/studies', async (req, reply) => {
    const b = studyBody.safeParse(req.body ?? {});
    if (!ok(sid(req)) || !b.success) return bad(reply);
    if (!costGuard(req, reply)) return reply;
    return run(reply, (db) => saveDraftStudy(db, req.user!, sid(req), b.data));
  });
  app.put('/samples/:id/studies/:sid', async (req, reply) => {
    const { sid: stid } = req.params as { sid: string };
    const b = studyBody.safeParse(req.body ?? {});
    if (!ok(sid(req)) || !ok(stid) || !b.success) return bad(reply);
    if (!costGuard(req, reply)) return reply;
    return run(reply, (db) => saveDraftStudy(db, req.user!, sid(req), b.data, stid));
  });
  app.post('/samples/:id/studies/:sid/approve', async (req, reply) => {
    const { sid: stid } = req.params as { sid: string };
    const b = studyBody.safeParse(req.body ?? {});
    if (!ok(sid(req)) || !ok(stid) || !b.success) return bad(reply);
    if (!costGuard(req, reply)) return reply;
    return run(reply, (db) => approveStudy(db, req.user!, sid(req), stid, b.data));
  });
  app.post('/samples/:id/studies/:sid/reprice', async (req, reply) => {
    const { sid: stid } = req.params as { sid: string };
    const b = z.object({ reason: z.string().min(1).max(1000) }).strict().safeParse(req.body ?? {});
    if (!ok(sid(req)) || !ok(stid) || !b.success) return bad(reply);
    if (!costGuard(req, reply)) return reply;
    return run(reply, (db) => repriceStudy(db, req.user!, sid(req), stid, b.data.reason));
  });

  // تصدير Excel أصلي (xlsx): فني داخلي، عرض سعر للعميل (بلا تكلفة/هامش/مواصفات)، تقرير تكلفة داخلي
  app.get('/samples/:id/export', async (req, reply) => {
    const q = z.object({ doc: z.enum(EXPORT_DOCS) }).safeParse(req.query);
    if (!ok(sid(req)) || !q.success) return bad(reply);
    if (!anyWs(req)) return sendError(reply, 403, 'غير مصرح', 'FORBIDDEN');
    const r = await run(reply, (db) => exportSampleXlsx(db, req.user!, sid(req), q.data.doc), false);
    if (!r || !(r as { ok?: boolean }).ok) return r;
    const { buffer, fileName } = (r as unknown as { data: { buffer: Buffer; fileName: string } }).data;
    return reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').header('Content-Disposition', `attachment; filename="${fileName}"`).send(buffer);
  });

  // مكتبة العينات (بحث متقدم) وإعادة استخدام الدراسة الفنية
  app.get('/library', async (req, reply) => {
    const q = z.object({ q: z.string().max(100).optional(), customerId: uuid.optional(), status: z.string().max(30).optional(), from: date.optional(), to: date.optional(), limit: z.coerce.number().optional() }).safeParse(req.query);
    if (!q.success) return bad(reply);
    if (!anyWs(req)) return sendError(reply, 403, 'غير مصرح', 'FORBIDDEN');
    return run(reply, (db) => libraryList(db, req.user!, q.data), false);
  });
  app.post('/samples/:id/reuse-spec', async (req, reply) => {
    const b = z.object({ sourceSampleId: uuid }).strict().safeParse(req.body ?? {});
    if (!ok(sid(req)) || !b.success) return bad(reply);
    return run(reply, (db) => reuseTechnicalSpec(db, req.user!, sid(req), b.data.sourceSampleId));
  });
  // ربحية العينات (لمن يملك صلاحية الهامش)
  const profitQuery = z.object({ from: date.optional(), to: date.optional(), customerId: uuid.optional() });
  app.get('/profitability', async (req, reply) => {
    const q = profitQuery.safeParse(req.query);
    if (!q.success) return bad(reply);
    return run(reply, (db) => profitabilityReport(db, req.user!, q.data), false);
  });
  app.get('/profitability/export', async (req, reply) => {
    const q = profitQuery.safeParse(req.query);
    if (!q.success) return bad(reply);
    const r = await run(reply, (db) => profitabilityXlsx(db, req.user!, q.data), false);
    if (!r || !(r as { ok?: boolean }).ok) return r;
    const { buffer, fileName } = (r as unknown as { data: { buffer: Buffer; fileName: string } }).data;
    return reply.header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').header('Content-Disposition', `attachment; filename="${fileName}"`).send(buffer);
  });

  // طلبات التصنيع/التجهيز الواردة من الطلبيات إلى المكتب الفني (صلاحيات فنية مستقلة؛ لا بيانات مالية)
  app.get('/order-requests', async (req, reply) => {
    if (!canEnter(req.user!, 'tech')) return sendError(reply, 403, 'غير مصرح', 'FORBIDDEN');
    return run(reply, (db) => techRequestQueue(db, req.user!.companyId), false);
  });
  app.post('/order-requests/:id/spec', async (req, reply) => {
    const b = z.object({ specCardId: uuid.nullable().optional(), techNote: z.string().max(3000).nullable().optional() }).strict().safeParse(req.body ?? {});
    if (!ok(sid(req)) || !b.success) return bad(reply);
    if (!(perms.techApprove(req.user!) || req.user!.role === 'admin')) return sendError(reply, 403, 'تحديد المواصفات للمكتب الفني فقط', 'FORBIDDEN');
    return run(reply, (db) => setRequestSpec(db, req.user!, sid(req), b.data));
  });

  // قرارات العميل
  app.get('/samples/:id/decisions', async (req, reply) => (ok(sid(req)) && anyWs(req) ? run(reply, (db) => listDecisions(db, req.user!, sid(req)), false) : bad(reply)));
  app.post('/samples/:id/decisions', async (req, reply) => {
    const b = z.object({ decision: z.enum(DECISIONS), branchId: uuid.nullable().optional(), note: z.string().max(2000).nullable().optional(), nextFollowUp: date.nullable().optional() }).strict().safeParse(req.body ?? {});
    if (!ok(sid(req)) || !b.success) return bad(reply);
    const u = req.user!;
    if (!(u.role === 'admin' || u.permissions.includes('customers.manage'))) return sendError(reply, 403, 'لا تملك صلاحية تسجيل قرار العميل', 'FORBIDDEN');
    return run(reply, (db) => recordDecision(db, u, sid(req), b.data));
  });
};
