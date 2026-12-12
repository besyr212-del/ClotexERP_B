import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest, userCan } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import {
  PURPOSES, SOURCE_KINDS, STATUSES, convertToOrder, createSample, reopenSample, submitSample, createVersion, decideVersion, getSample, listSamples, moveCustody,
  requestTrialFromOrderLine, transitionSample, updateSample, updateVersion,
} from '../services/sampleService.js';
import { TASK_STAGES, TASK_STATES, createBranch, createTask, listBranches, listTasks, myTasks, sampleReport, setBranchStatus, setCustomCode, setTaskState } from '../services/sampleWorkService.js';
import { CONTACT_CHANNELS, CONTACT_OUTCOMES, addContact, listContacts, rescheduleFollowUp } from '../services/sampleContactService.js';

const uuid = z.string().uuid();
const date = z.string().date();
const color = z.object({ name: z.string().max(100).default(''), code: z.string().max(40).optional(), qty: z.number().nonnegative().optional() });
const attachment = z.object({ url: z.string().max(2_000_000), name: z.string().max(200).optional(), kind: z.enum(['IMAGE', 'DRAWING']).optional() });
const baseFields = {
  customerId: uuid.nullable().optional(), prospectName: z.string().max(200).nullable().optional(), salesUserId: uuid.nullable().optional(),
  followUpUserId: uuid.nullable().optional(), purposes: z.array(z.enum(PURPOSES)).optional(), purposeNote: z.string().max(1000).nullable().optional(),
  materialName: z.string().max(200).optional(), fabricItemId: uuid.nullable().optional(), cartelaId: uuid.nullable().optional(),
  description: z.string().max(4000).nullable().optional(), expectedDate: date.nullable().optional(), storageLocation: z.string().max(200).nullable().optional(),
  ownerName: z.string().max(200).nullable().optional(), mustReturn: z.boolean().optional(),
};
const createSchema = z.object({
  ...baseFields, sourceKind: z.enum(SOURCE_KINDS), draft: z.boolean().optional(), colors: z.array(color).max(100).optional(), spec: z.record(z.unknown()).optional(), attachments: z.array(attachment).max(20).optional(),
}).strict();
const updateSchema = z.object({ ...baseFields, followUpDate: date.nullable().optional() }).strict();
const versionPatch = z.object({
  colors: z.array(color).max(100).optional(), spec: z.record(z.unknown()).optional(), attachments: z.array(attachment).max(20).optional(),
  qaResult: z.enum(['PASS', 'FAIL', 'CONDITIONAL']).nullable().optional(), qaNotes: z.string().max(2000).nullable().optional(), executedAt: date.nullable().optional(),
  costAmount: z.number().nonnegative().nullable().optional(), costCurrency: z.string().max(10).nullable().optional(),
  priceAmount: z.number().nonnegative().nullable().optional(), priceCurrency: z.string().max(10).nullable().optional(),
}).strict();

export const sampleRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', async (req, reply) => {
    await authenticateRequest(req, reply); if (reply.sent) return;
    const u = req.user!, has = (c: string) => u.permissions.includes(c);
    // مستخدمو مساحات العمل (فني/تكلفة/تنفيذ) يقرؤون العينات دون صلاحية العملاء؛ والفني يعدّل الملف الفني (نسخ العينة) فقط.
    const workspaceUser = ['samples.tech_view', 'samples.tech_approve', 'samples.cost', 'samples.cost_edit', 'samples.cost_approve', 'samples.execute'].some(has);
    const isVersionEdit = req.method === 'PUT' && /^\/api\/samples\/[0-9a-f-]{36}\/versions\/[0-9a-f-]{36}$/i.test(req.url.split('?')[0]);
    const perm = req.method === 'GET' ? 'customers.view' : 'customers.manage';
    const allowed = u.role === 'admin' || has(perm) || (workspaceUser && req.method === 'GET') || ((has('samples.tech_approve') || has('samples.execute')) && isVersionEdit);
    if (!allowed) return sendError(reply, 403, 'ليست لديك صلاحية إدارة العينات', 'FORBIDDEN');
  });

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
  const id = (req: { params: unknown }) => (req.params as { id: string }).id;
  const bad = (reply: FastifyReply, m = 'بيانات غير صالحة') => sendError(reply, 400, m, 'VALIDATION');
  const ok = (v: string) => uuid.safeParse(v).success;

  app.get('/', async (req, reply) => {
    const q = z.object({ q: z.string().max(100).optional(), status: z.enum(STATUSES).optional(), customerId: uuid.optional(), followUpUserId: uuid.optional(),
      source: z.enum(SOURCE_KINDS).optional(), overdueFollowUp: z.preprocess((v) => v === 'true' || v === '1', z.boolean()).optional(), openOnly: z.preprocess((v) => v === 'true' || v === '1', z.boolean()).optional(),
      limit: z.coerce.number().int().min(1).max(500).optional(), offset: z.coerce.number().int().min(0).optional() }).safeParse(req.query);
    if (!q.success) return bad(reply, 'مرشحات غير صالحة');
    return run(reply, (db) => listSamples(db, req.user!, q.data), false);
  });
  app.get('/report', async (req, reply) => run(reply, (db) => sampleReport(db, req.user!), false));
  app.get('/my-tasks', async (req, reply) => run(reply, (db) => myTasks(db, req.user!, { all: (req.query as { all?: string }).all === 'true' }), false));
  app.get('/:id', async (req, reply) => (ok(id(req)) ? run(reply, (db) => getSample(db, req.user!, id(req)), false) : bad(reply)));
  app.post('/', async (req, reply) => {
    const b = createSchema.safeParse(req.body ?? {}); if (!b.success) return bad(reply);
    const reply2 = await run(reply, (db) => createSample(db, req.user!, b.data));
    if ((reply2 as { ok?: boolean }).ok) reply.code(201);
    return reply2;
  });
  app.put('/:id', async (req, reply) => {
    const b = updateSchema.safeParse(req.body ?? {}); if (!b.success || !ok(id(req))) return bad(reply);
    return run(reply, (db) => updateSample(db, req.user!, id(req), b.data));
  });
  app.post('/:id/status', async (req, reply) => {
    const b = z.object({ status: z.enum(STATUSES), note: z.string().max(1000).optional(), skip: z.array(z.string()).max(4).optional(), followUpDate: date.nullable().optional() }).safeParse(req.body ?? {});
    if (!b.success || !ok(id(req))) return bad(reply);
    return run(reply, (db) => transitionSample(db, req.user!, id(req), b.data, userCan(req.user, 'samples', 'approve')));
  });
  app.post('/:id/submit', async (req, reply) => (ok(id(req)) ? run(reply, (db) => submitSample(db, req.user!, id(req))) : bad(reply)));
  app.post('/:id/reopen', async (req, reply) => {
    const b = z.object({ reason: z.string().trim().min(3).max(1000) }).safeParse(req.body ?? {});
    if (!b.success || !ok(id(req))) return bad(reply, 'سبب إعادة الفتح إلزامي');
    return run(reply, (db) => reopenSample(db, req.user!, id(req), b.data.reason, userCan(req.user, 'samples', 'approve')));
  });
  app.post('/:id/versions', async (req, reply) => {
    const b = z.object({ reason: z.string().trim().min(3).max(1000) }).safeParse(req.body ?? {});
    if (!b.success || !ok(id(req))) return bad(reply, 'سبب التعديل إلزامي');
    return run(reply, (db) => createVersion(db, req.user!, id(req), b.data.reason));
  });
  app.put('/:id/versions/:vid', async (req, reply) => {
    const { vid } = req.params as { vid: string };
    const b = versionPatch.safeParse(req.body ?? {}); if (!b.success || !ok(id(req)) || !ok(vid)) return bad(reply);
    // مسؤول التنفيذ (بلا صلاحية العملاء/الفني) يسجّل نتيجة التجربة فقط، لا المواصفات
    const u = req.user!;
    if (u.role !== 'admin' && !u.permissions.includes('customers.manage') && !u.permissions.includes('samples.tech_approve')) {
      if (Object.keys(b.data).some((k) => !['qaResult', 'qaNotes', 'executedAt'].includes(k))) return sendError(reply, 403, 'تسجيل نتيجة التجربة فقط', 'FORBIDDEN');
    }
    return run(reply, (db) => updateVersion(db, u, id(req), vid, b.data));
  });
  app.post('/:id/versions/:vid/approve', async (req, reply) => {
    const { vid } = req.params as { vid: string };
    const b = z.object({ decision: z.enum(['APPROVED', 'REJECTED', 'REVISION']), note: z.string().max(1000).optional() }).safeParse(req.body ?? {});
    if (!b.success || !ok(id(req)) || !ok(vid)) return bad(reply);
    return run(reply, (db) => decideVersion(db, req.user!, id(req), vid, b.data));
  });
  app.post('/:id/custody', async (req, reply) => {
    const b = z.object({ toUserId: uuid.nullable().optional(), toDepartment: z.string().max(100).nullable().optional(), toLocation: z.string().max(200).nullable().optional(),
      note: z.string().max(500).nullable().optional(), returned: z.boolean().optional() }).safeParse(req.body ?? {});
    if (!b.success || !ok(id(req))) return bad(reply);
    return run(reply, (db) => moveCustody(db, req.user!, id(req), b.data));
  });
  app.post('/:id/convert', async (req, reply) => {
    const b = z.object({ items: z.array(z.object({ colorIndex: z.number().int().min(0), qty: z.number().positive() })).max(100).optional(), expectedDate: date.nullable().optional(),
      idempotencyKey: z.string().min(8).max(100).optional(), notes: z.string().max(1000).nullable().optional(), partial: z.boolean().optional() }).safeParse(req.body ?? {});
    if (!b.success || !ok(id(req))) return bad(reply);
    return run(reply, (db) => convertToOrder(db, req.user!, id(req), b.data));
  });
  app.put('/:id/custom-code', async (req, reply) => {
    const b = z.object({ code: z.string().max(40).nullable() }).strict().safeParse(req.body ?? {});
    if (!b.success || !ok(id(req))) return bad(reply);
    return run(reply, (db) => setCustomCode(db, req.user!, id(req), b.data.code));
  });
  app.get('/:id/branches', async (req, reply) => (ok(id(req)) ? run(reply, (db) => listBranches(db, req.user!, id(req)), false) : bad(reply)));
  app.post('/:id/branches', async (req, reply) => {
    const b = z.object({ name: z.string().trim().min(1).max(120), baseVersionId: uuid.nullable().optional(), colors: z.array(color).max(100).optional(), spec: z.record(z.unknown()).optional(), notes: z.string().max(1000).nullable().optional() }).strict().safeParse(req.body ?? {});
    if (!b.success || !ok(id(req))) return bad(reply);
    return run(reply, (db) => createBranch(db, req.user!, id(req), b.data));
  });
  app.post('/:id/branches/:bid/status', async (req, reply) => {
    const { bid } = req.params as { bid: string };
    const b = z.object({ status: z.enum(['ACTIVE', 'APPROVED', 'DROPPED']) }).strict().safeParse(req.body ?? {});
    if (!b.success || !ok(id(req)) || !ok(bid)) return bad(reply);
    return run(reply, (db) => setBranchStatus(db, req.user!, id(req), bid, b.data.status, userCan(req.user, 'samples', 'approve')));
  });
  app.get('/:id/tasks', async (req, reply) => (ok(id(req)) ? run(reply, (db) => listTasks(db, req.user!, id(req)), false) : bad(reply)));
  app.post('/:id/tasks', async (req, reply) => {
    const b = z.object({ stage: z.enum(TASK_STAGES), title: z.string().max(200).optional(), assigneeUserId: uuid.nullable().optional(), dueDate: date.nullable().optional(), note: z.string().max(1000).nullable().optional() }).strict().safeParse(req.body ?? {});
    if (!b.success || !ok(id(req))) return bad(reply);
    return run(reply, (db) => createTask(db, req.user!, id(req), b.data));
  });
  app.post('/:id/tasks/:tid/state', async (req, reply) => {
    const { tid } = req.params as { tid: string };
    const b = z.object({ state: z.enum(TASK_STATES), note: z.string().max(1000).optional() }).strict().safeParse(req.body ?? {});
    if (!b.success || !ok(id(req)) || !ok(tid)) return bad(reply);
    return run(reply, (db) => setTaskState(db, req.user!, id(req), tid, b.data.state, b.data.note, userCan(req.user, 'samples', 'approve')));
  });
  app.get('/:id/contacts', async (req, reply) => (ok(id(req)) ? run(reply, (db) => listContacts(db, req.user!, id(req)), false) : bad(reply)));
  app.post('/:id/contacts', async (req, reply) => {
    const b = z.object({ contactedOn: date.optional(), channel: z.enum(CONTACT_CHANNELS).nullable().optional(), outcome: z.enum(CONTACT_OUTCOMES), note: z.string().max(2000).nullable().optional(),
      nextFollowUpDate: date.nullable().optional(), contactUserId: uuid.nullable().optional(), versionId: uuid.nullable().optional() }).strict().safeParse(req.body ?? {});
    if (!ok(id(req)) || !b.success) return bad(reply);
    const out = await run(reply, (db) => addContact(db, req.user!, id(req), b.data));
    if ((out as { ok?: boolean }).ok) reply.code(201);
    return out;
  });
  app.post('/:id/follow-up/reschedule', async (req, reply) => {
    const b = z.object({ nextFollowUpDate: date, reason: z.string().min(1).max(1000) }).strict().safeParse(req.body ?? {});
    if (!ok(id(req)) || !b.success) return bad(reply);
    return run(reply, (db) => rescheduleFollowUp(db, req.user!, id(req), b.data));
  });
  app.post('/from-order-line', async (req, reply) => {
    const b = z.object({ lineId: uuid, note: z.string().max(1000).optional() }).safeParse(req.body ?? {});
    if (!b.success) return bad(reply);
    return run(reply, (db) => requestTrialFromOrderLine(db, req.user!, b.data.lineId, b.data.note));
  });
};
