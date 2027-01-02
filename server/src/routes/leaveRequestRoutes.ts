import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest, userCan, type JwtPayload } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import {
  LEAVE_REQUEST_TYPES, approveLeaveRequest, cancelLeaveRequest, createLeaveRequest, leaveImpact, leaveRequestsEnabled, listLeaveRequests, previewLeaveRequest, rejectLeaveRequest, type LeaveImpact,
} from '../services/hr/leaveRequestService.js';

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => !Number.isNaN(Date.parse(d)) && new Date(d).toISOString().startsWith(d), 'تاريخ غير صالح');
const uuid = z.string().uuid();
const requestBody = z.object({ employeeId: uuid, leaveType: z.enum(LEAVE_REQUEST_TYPES), from: ymd, to: ymd });
const reason = z.string().trim().max(500);

const has = (u: JwtPayload, code: string) => u.role === 'admin' || u.permissions.includes(code);
const canRead = (u: JwtPayload) => has(u, 'attendance.manage') || has(u, 'attendance.approve');
// الحساب المخصّص يحمل attendance.manage مع أي صلاحية بالوحدة، فالمصفوفة هي الفيصل.
const canManage = (u: JwtPayload) => has(u, 'attendance.manage') && userCan(u, 'hr.attendance', 'create');
const canDecide = (u: JwtPayload) => has(u, 'attendance.approve') && userCan(u, 'hr.attendance', 'approve');

const HTTP: Record<string, number> = { VALIDATION: 400, NOT_FOUND: 404, FORBIDDEN: 403, CONFLICT: 409, DAYS_RECORDED: 409, OVERRIDE_REASON_REQUIRED: 409 };

/** معاملة واحدة، والرفض بقاعدة عمل يصل برسالته ومعه ما يلزم الشاشة للتأكيد. */
function guarded<T>(allowed: (u: JwtPayload) => boolean, schema: z.ZodType<T, z.ZodTypeDef, unknown>, run: (db: PoolClient, user: JwtPayload, body: T, id: string) => Promise<unknown>, status = 200) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const user = req.user!;
    if (!allowed(user)) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const body = schema.safeParse(req.body ?? {});
    const id = (req.params as { id?: string }).id ?? '';
    if (!body.success || (id && !uuid.safeParse(id).success)) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const data = await run(client, user, body.data, id);
      await client.query('COMMIT');
      return reply.status(status).send({ ok: true, data });
    } catch (e) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message: string; data?: unknown };
      if (err.code && HTTP[err.code]) return reply.status(HTTP[err.code]!).send({ ok: false, message: err.message, code: err.code, ...(err.data ? { data: err.data } : {}) });
      throw e;
    } finally { client.release(); }
  };
}

/** C-108. ضمن /api/attendance، فيسري عليها حارس وحدة «الحضور والانصراف» للحساب المخصّص. */
export function registerLeaveRequestRoutes(app: FastifyInstance) {
  const auth = { preHandler: authenticateRequest };

  app.get('/leave-requests', auth, async (req, reply) => {
    const user = req.user!;
    if (!canRead(user)) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const q = z.object({ status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED']).optional(), employeeId: uuid.optional(), from: ymd.optional(), to: ymd.optional() }).safeParse(req.query);
    if (!q.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const db = getPool();
    const list = await listLeaveRequests(db, user.companyId, q.data);
    return reply.send({ ok: true, data: { enabled: await leaveRequestsEnabled(db, user.companyId), canCreate: canManage(user), canDecide: canDecide(user), ...list } });
  });

  // تفاصيل قبل القرار: الأيام والرصيد الآن، والأيام المسجلة التي يلزم تأكيدها.
  app.get('/leave-requests/:id', auth, async (req, reply) => {
    const user = req.user!;
    if (!canRead(user)) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { id } = req.params as { id: string };
    if (!uuid.safeParse(id).success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const db = getPool();
    const r = (await db.query(`SELECT employee_id, leave_type, date_from::text AS f, date_to::text AS t, status, requested_by_user_id FROM hr_leave_requests WHERE id=$1 AND company_id=$2`, [id, user.companyId])).rows[0];
    if (!r) return sendError(reply, 404, 'الطلب غير موجود', 'NOT_FOUND');
    let impact: LeaveImpact | null = null, problem: string | null = null;
    if (r.status === 'PENDING') {
      try { impact = await leaveImpact(db, user.companyId, { employeeId: r.employee_id, leaveType: r.leave_type, from: r.f, to: r.t }); }
      catch (e) { if ((e as { code?: string }).code !== 'VALIDATION') throw e; problem = (e as Error).message; }
    }
    return reply.send({ ok: true, data: { id, status: r.status, own: r.requested_by_user_id === user.sub, impact, problem } });
  });

  app.post('/leave-requests/preview', auth, guarded(canManage, requestBody, (db, u, b) => previewLeaveRequest(db, u.companyId, b)));
  app.post('/leave-requests', auth, guarded(canManage, requestBody.extend({ reason: reason.nullish() }), (db, u, b) => createLeaveRequest(db, u.companyId, u.sub, b), 201));
  app.post('/leave-requests/:id/approve', auth, guarded(canDecide, z.object({ confirmedDates: z.array(ymd).max(62).optional(), overrideReason: reason.nullish() }),
    (db, u, b, id) => approveLeaveRequest(db, u.companyId, u.sub, id, b)));
  // «approve» في آخر المسارين: الحارس المركزي يصنّفهما «اعتماد»، لا «إضافة» أو «حذف».
  app.post('/leave-requests/:id/reject/approve', auth, guarded(canDecide, z.object({ reason: reason.min(3) }), (db, u, b, id) => rejectLeaveRequest(db, u.companyId, u.sub, id, b.reason)));
  app.post('/leave-requests/:id/revoke/approve', auth, guarded(canDecide, z.object({ reason: reason.nullish() }), (db, u, b, id) => cancelLeaveRequest(db, u.companyId, u.sub, true, id, b.reason ?? null)));
  // صاحب الطلب يسحب طلباً ينتظر.
  app.post('/leave-requests/:id/withdraw', auth, guarded(canManage, z.object({ reason: reason.nullish() }), (db, u, b, id) => cancelLeaveRequest(db, u.companyId, u.sub, false, id, b.reason ?? null)));
}
