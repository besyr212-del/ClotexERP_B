import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { todayYmd } from '../utils/businessDate.js';
import { insertAuditLog } from '../services/auditLogService.js';
import { nativeLedgerCurrency } from '../services/nativeLedgerPolicy.js';
import { assertMonthsOpen, fail, loadMonthRules, monthEnd, monthStart } from '../services/hr/egyptRules.js';
import { addEgyptShifts, recomputeLate } from '../services/hr/shiftRules.js';

const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const hhmm = z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/);
const ids = z.array(z.string().uuid()).min(1).max(1000);

type Ctx = { client: PoolClient; companyId: string; userId: string };

/** معاملة واحدة بصلاحية محددة، ورفض بقاعدة عمل يصل برسالته. */
export function inTransaction<T>(permission: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>, run: (c: Ctx, body: T, req: FastifyRequest) => Promise<unknown>) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const user = req.user as { role: string; permissions: string[]; companyId: string; sub: string } | undefined;
    if (!user || (user.role !== 'admin' && !user.permissions.includes(permission))) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const parsed = schema.safeParse(req.body ?? {});
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const data = await run({ client, companyId: user.companyId, userId: user.sub }, parsed.data, req);
      await client.query('COMMIT');
      return reply.send({ ok: true, data });
    } catch (e) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message!, 'NOT_FOUND');
      if (err.code === 'VALIDATION') return sendError(reply, 400, err.message!, 'VALIDATION');
      throw e;
    } finally { client.release(); }
  };
}

async function assertEgypt({ client, companyId }: Ctx) {
  if (!(await nativeLedgerCurrency(client as never, companyId))) fail('هذه الورديات لفرع مصر فقط');
}
async function shiftName({ client, companyId }: Ctx, id: string): Promise<string> {
  const r = await client.query(`SELECT name FROM attendance_shift_types WHERE id=$1 AND company_id=$2`, [id, companyId]);
  return r.rows[0]?.name ?? fail('الوردية غير موجودة', 'NOT_FOUND');
}
/** سجلات الأيام المختارة، بشرط أن لا يكون شهرها معتمداً. */
async function openRecords({ client, companyId }: Ctx, recordIds: string[]) {
  const r = await client.query<{ id: string; employee_id: string; date: string; approved: boolean }>(
    `SELECT d.id, d.employee_id, d.attendance_date::text AS date,
            EXISTS (SELECT 1 FROM monthly_attendance_reviews m WHERE m.company_id=d.company_id AND m.employee_id=d.employee_id AND m.status='APPROVED'
              AND m.period_year=EXTRACT(YEAR FROM d.attendance_date) AND m.period_month=EXTRACT(MONTH FROM d.attendance_date)) AS approved
       FROM attendance_daily_records d WHERE d.company_id=$1 AND d.id = ANY($2::uuid[]) FOR UPDATE OF d`, [companyId, recordIds]);
  if (r.rows.length !== new Set(recordIds).size) fail('سجل الحضور غير موجود', 'NOT_FOUND');
  if (r.rows.some((x) => x.approved)) fail('في الأيام المختارة شهر معتمد. أعد فتحه أولاً');
  return r.rows;
}
async function clearReviews({ client, companyId }: Ctx, rows: Array<{ employee_id: string; date: string }>) {
  for (const key of new Set(rows.map((r) => `${r.employee_id}|${r.date.slice(0, 7)}`))) {
    const [employeeId, month] = key.split('|') as [string, string];
    await client.query(
      `UPDATE monthly_attendance_reviews SET reviewed_at=NULL, reviewed_by_user_id=NULL, updated_at=now()
        WHERE company_id=$1 AND employee_id=$2 AND period_year=$3 AND period_month=$4 AND status='DRAFT' AND reviewed_at IS NOT NULL`,
      [companyId, employeeId, Number(month.slice(0, 4)), Number(month.slice(5))]);
  }
}

/** C-099 إلى C-101: ورديات مصر، مواعيدها بتاريخ سريان، تعيينها لمجموعة، وأيام بدها قرار. */
export function registerEgyptAttendanceRoutes(app: FastifyInstance) {
  const auth = { preHandler: authenticateRequest };

  app.post('/shift-types/egypt-defaults', auth, inTransaction('attendance.manage', z.object({}), async (c) => {
    await assertEgypt(c);
    const r = await addEgyptShifts(c.client, c.companyId);
    if (r.added.length) {
      await recomputeLate(c.client, c.companyId, { from: '2000-01-01', to: todayYmd() });
      await insertAuditLog(c.client, { companyId: c.companyId, userId: c.userId, action: 'ATTENDANCE_EGYPT_SHIFTS_ADDED', entityType: 'attendance_shift_type', entityId: null, details: r });
    }
    return r;
  }));

  app.get('/shift-types/schedules', auth, async (req, reply) => {
    const user = req.user as { role: string; permissions: string[]; companyId: string };
    if (user.role !== 'admin' && !user.permissions.includes('attendance.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const rows = await getPool().query(
      `SELECT shift_type_id, effective_from::text AS effective_from, start_time::text AS start_time, end_time::text AS end_time
         FROM attendance_shift_schedules WHERE company_id=$1 ORDER BY effective_from`, [user.companyId]);
    return reply.send({ ok: true, data: { egypt: Boolean(await nativeLedgerCurrency(getPool() as never, user.companyId)), schedules: rows.rows } });
  });

  // تغيير دوام الوردية من تاريخ: الأيام قبله تبقى على مواعيدها.
  app.post('/shift-types/:id/schedule', auth, inTransaction('attendance.manage', z.object({ effectiveFrom: ymd, startTime: hhmm, endTime: hhmm }), async (c, d, req) => {
    const { id } = req.params as { id: string };
    await assertEgypt(c);
    const name = await shiftName(c, id);
    if (d.startTime.slice(0, 5) === d.endTime.slice(0, 5)) fail('بداية الوردية ونهايتها متساويتان');
    await assertMonthsOpen(c.client, c.companyId, d.effectiveFrom);
    await c.client.query(
      `INSERT INTO attendance_shift_schedules (company_id, shift_type_id, effective_from, start_time, end_time, crosses_midnight, created_by_user_id)
       VALUES ($1,$2,$3::date,$4::time,$5::time,$5::time < $4::time,$6)
       ON CONFLICT (shift_type_id, effective_from) DO UPDATE SET start_time=EXCLUDED.start_time, end_time=EXCLUDED.end_time, crosses_midnight=EXCLUDED.crosses_midnight, created_by_user_id=EXCLUDED.created_by_user_id, created_at=now()`,
      [c.companyId, id, d.effectiveFrom, d.startTime, d.endTime, c.userId]);
    await insertAuditLog(c.client, { companyId: c.companyId, userId: c.userId, action: 'ATTENDANCE_SHIFT_SCHEDULE_CHANGED', entityType: 'attendance_shift_type', entityId: id, details: { name, ...d } });
    return { recomputed: await recomputeLate(c.client, c.companyId, { from: d.effectiveFrom, to: '2100-12-31' }) };
  }));

  app.post('/shift-assignments', auth, inTransaction('attendance.manage', z.object({ employeeIds: ids, shiftTypeId: z.string().uuid(), from: ymd, to: ymd }), async (c, d) => {
    await assertEgypt(c);
    const name = await shiftName(c, d.shiftTypeId);
    if (d.to < d.from) fail('تاريخ النهاية قبل البداية');
    const known = await c.client.query(`SELECT id FROM payroll_employees WHERE company_id=$1 AND id = ANY($2::uuid[])`, [c.companyId, d.employeeIds]);
    if (known.rows.length !== new Set(d.employeeIds).size) fail('الموظف غير موجود', 'NOT_FOUND');
    const locked = await c.client.query(
      `SELECT DISTINCT e.full_name FROM monthly_attendance_reviews m JOIN payroll_employees e ON e.id=m.employee_id AND e.company_id=m.company_id
        WHERE m.company_id=$1 AND m.employee_id = ANY($2::uuid[]) AND m.status='APPROVED'
          AND make_date(m.period_year, m.period_month, 1) BETWEEN date_trunc('month', $3::date) AND $4::date`, [c.companyId, d.employeeIds, d.from, d.to]);
    if (locked.rows.length) fail(`في هذه الفترة شهر معتمد لـ: ${locked.rows.map((r) => r.full_name).join('، ')}`);
    await c.client.query(
      `INSERT INTO attendance_shift_assignments (company_id, employee_id, shift_type_id, date_from, date_to, created_by_user_id)
       SELECT $1, x, $3, $4::date, $5::date, $6 FROM unnest($2::uuid[]) AS x`, [c.companyId, [...new Set(d.employeeIds)], d.shiftTypeId, d.from, d.to, c.userId]);
    await insertAuditLog(c.client, { companyId: c.companyId, userId: c.userId, action: 'ATTENDANCE_SHIFT_ASSIGNED', entityType: 'attendance_shift_type', entityId: d.shiftTypeId, details: { name, from: d.from, to: d.to, employees: d.employeeIds.length } });
    await recomputeLate(c.client, c.companyId, { from: d.from, to: d.to, employeeIds: d.employeeIds });
    return { assigned: new Set(d.employeeIds).size };
  }));

  /** «أيام بدها قرار»: وردية غير واضحة، أو بصمة واحدة لموظف له بدل انتقال لليوم. */
  app.get('/decisions', auth, async (req, reply) => {
    const user = req.user as { role: string; permissions: string[]; companyId: string };
    if (user.role !== 'admin' && !user.permissions.includes('attendance.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const q = z.object({ year: z.coerce.number().int().min(2000).max(2100), month: z.coerce.number().int().min(1).max(12) }).safeParse(req.query);
    if (!q.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const { year, month } = q.data;
    const rules = await loadMonthRules(getPool(), user.companyId, year, month);
    if (!rules.server) return reply.send({ ok: true, data: { active: false, shifts: [], singlePunches: [] } });
    const rows = await getPool().query(
      `SELECT d.id, e.employee_code, e.full_name, d.attendance_date::text AS date, left(d.check_in_time::text,5) AS check_in, left(d.check_out_time::text,5) AS check_out,
              d.needs_shift_decision, b.name AS base_shift, d.suggested_shift_type_id, s.name AS suggested_shift,
              (d.status_code IS NULL AND NOT d.single_punch_confirmed AND (d.check_in_time IS NULL) <> (d.check_out_time IS NULL)
                AND COALESCE((SELECT a.amount FROM employee_dated_amounts a WHERE a.company_id=d.company_id AND a.employee_id=d.employee_id AND a.kind='DAILY_TRANSPORT'
                                AND a.effective_from <= d.attendance_date ORDER BY a.effective_from DESC, a.seq DESC LIMIT 1),0) > 0) AS single_punch
         FROM attendance_daily_records d JOIN payroll_employees e ON e.id=d.employee_id AND e.company_id=d.company_id
         LEFT JOIN attendance_shift_types b ON b.id=e.shift_type_id AND b.company_id=d.company_id
         LEFT JOIN attendance_shift_types s ON s.id=d.suggested_shift_type_id AND s.company_id=d.company_id
        WHERE d.company_id=$1 AND d.attendance_date BETWEEN $2::date AND $3::date
          AND NOT EXISTS (SELECT 1 FROM monthly_attendance_reviews m WHERE m.company_id=d.company_id AND m.employee_id=d.employee_id AND m.status='APPROVED' AND m.period_year=$4 AND m.period_month=$5)
        ORDER BY d.attendance_date, e.full_name`, [user.companyId, monthStart(year, month), monthEnd(year, month), year, month]);
    return reply.send({ ok: true, data: { active: true, shifts: rows.rows.filter((r) => r.needs_shift_decision), singlePunches: rows.rows.filter((r) => r.single_punch) } });
  });

  app.put('/day-shift', auth, inTransaction('attendance.manage', z.object({ recordIds: ids, shiftTypeId: z.string().uuid().nullable() }), async (c, d) => {
    await assertEgypt(c);
    if (d.shiftTypeId) await shiftName(c, d.shiftTypeId);
    const rows = await openRecords(c, d.recordIds);
    await c.client.query(`UPDATE attendance_daily_records SET shift_type_id=$3, edited_by_user_id=$4, edited_at=now(), updated_at=now() WHERE company_id=$1 AND id = ANY($2::uuid[])`, [c.companyId, d.recordIds, d.shiftTypeId, c.userId]);
    const dates = rows.map((r) => r.date).sort();
    await recomputeLate(c.client, c.companyId, { from: dates[0]!, to: dates.at(-1)!, employeeIds: [...new Set(rows.map((r) => r.employee_id))] });
    await clearReviews(c, rows);
    await insertAuditLog(c.client, { companyId: c.companyId, userId: c.userId, action: 'ATTENDANCE_DAY_SHIFT_SET', entityType: 'attendance_daily_record', entityId: d.recordIds.length === 1 ? d.recordIds[0]! : null, details: { ...d } });
    return { updated: rows.length };
  }));

  app.put('/single-punch', auth, inTransaction('attendance.manage', z.object({ recordIds: ids, confirmed: z.boolean() }), async (c, d) => {
    await assertEgypt(c);
    const rows = await openRecords(c, d.recordIds);
    await c.client.query(`UPDATE attendance_daily_records SET single_punch_confirmed=$3, edited_by_user_id=$4, edited_at=now(), updated_at=now() WHERE company_id=$1 AND id = ANY($2::uuid[])`, [c.companyId, d.recordIds, d.confirmed, c.userId]);
    await clearReviews(c, rows);
    await insertAuditLog(c.client, { companyId: c.companyId, userId: c.userId, action: 'ATTENDANCE_SINGLE_PUNCH_CONFIRMED', entityType: 'attendance_daily_record', entityId: d.recordIds.length === 1 ? d.recordIds[0]! : null, details: { ...d } });
    return { updated: rows.length };
  }));
}
