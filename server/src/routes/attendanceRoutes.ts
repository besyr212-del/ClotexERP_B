import type { FastifyPluginAsync } from 'fastify';
import { sqlIsWeeklyRest } from '../services/hr/weeklyRest.js';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import {
  importAttendanceRows,
  listAttendanceRecords,
  updateAttendanceRecordManual,
  listShiftTypes,
  createShiftType,
  computeMonthlyAttendanceSummaries,
  approveMonthlyAttendanceReview,
  reviewMonthlyAttendance,
  reopenMonthlyAttendanceReview,
  setAttendanceStatus,
  computeMonthlyStatusEffects,
  createEmployeesFromFingerprints,
} from '../services/attendanceService.js';
import { computeDailyAlerts, computeAnnualReport } from '../services/hr/hrInsights.js';
import { ATTENDANCE_STATUS_CODES } from '../services/hr/attendanceStatus.js';
import { insertAuditLog } from '../services/auditLogService.js';
import { todayYmd } from '../utils/businessDate.js';
import { registerEgyptAttendanceRoutes } from './egyptAttendanceRoutes.js';
import { registerLeaveRequestRoutes } from './leaveRequestRoutes.js';
import { computeEmployeePeriodSummary, computeMonthDetail } from '../services/hr/hrReportService.js';

function requirePermission(user: { role: string; permissions: string[] } | undefined, code: string): boolean {
  if (!user) return false;
  return user.role === 'admin' || user.permissions.includes(code);
}

/** C-067: الاستثناء لمن يملك الاعتماد فقط؛ غيره يُرفض ولو أرسل سبباً. */
function earlyLeaveOf(user: { role: string; permissions: string[] } | undefined, reason: string | null | undefined): { reason: string | null } | null {
  return requirePermission(user, 'attendance.approve') ? { reason: reason ?? null } : null;
}

const timeRegex = /^\d{2}:\d{2}(:\d{2})?$/;

const importRowSchema = z.object({
  fingerprintCode: z.string().min(1),
  nameInFile: z.string().optional().default(''),
  attendanceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  checkInTime: z.string().regex(timeRegex).optional().nullable(),
  checkOutTime: z.string().regex(timeRegex).optional().nullable(),
  totalHours: z.coerce.number().nonnegative().default(0),
});

const importBody = z.object({
  fileName: z.string().min(1),
  rows: z.array(importRowSchema).min(1),
});

const BREAK_RANGE = 'مدة الاستراحة يجب أن تكون بين 0 و480 دقيقة';
const shiftTypeBody = z.object({
  code: z.string().min(1),
  name: z.string().min(1),
  startTime: z.string().regex(timeRegex),
  endTime: z.string().regex(timeRegex),
  crossesMidnight: z.boolean().optional().default(false),
  // C-072: للعرض فقط، لا تدخل في حساب الساعات أو الإضافي.
  breakMinutes: z.number().int(BREAK_RANGE).min(0, BREAK_RANGE).max(480, BREAK_RANGE).optional().default(0),
});

const approveReviewBody = z.object({
  employeeId: z.string().uuid(),
  periodMonth: z.coerce.number().int().min(1).max(12),
  periodYear: z.coerce.number().int().min(2000).max(2100),
  notes: z.string().optional().nullable(),
  // C-068: تأكيد صريح لاعتماد شهر فيه أيام غير مسجلة، ومعه سبب إلزامي
  confirmMissing: z.boolean().optional(),
  missingReason: z.string().trim().max(500).optional().nullable(),
});

const manualUpdateBody = z.object({
  checkInTime: z.string().regex(timeRegex).optional().nullable(),
  checkOutTime: z.string().regex(timeRegex).optional().nullable(),
  clearCheckIn: z.boolean().optional(),
  clearCheckOut: z.boolean().optional(),
  // null = يرجع التأخير لحساب البرنامج (فرع مصر). لا coerce: تحويل null إلى صفر يجعله قيمة يدوية.
  lateMinutes: z.union([z.null(), z.coerce.number().nonnegative()]).optional(),
  permissionMinutes: z.coerce.number().nonnegative().optional(),
  dayType: z.enum(['WORK', 'REST', 'HOLIDAY']).optional(),
  // TASK 018: ساعات الإضافي اليومية بفئات ورقة الانتظام (0–24).
  otDayHours: z.coerce.number().min(0).max(24).optional(),
  otNightHours: z.coerce.number().min(0).max(24).optional(),
  otHoliday1Hours: z.coerce.number().min(0).max(24).optional(),
  otHoliday2Hours: z.coerce.number().min(0).max(24).optional(),
  reason: z.string().trim().max(500).optional().nullable(),
});

const setStatusBody = z.object({
  employeeId: z.string().uuid(),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  // null = مسح الحالة
  statusCode: z.enum(ATTENDANCE_STATUS_CODES as [string, ...string[]]).nullable(),
  reason: z.string().trim().max(500).optional().nullable(),
  // موافقة المدير المباشر على الإجازة (تُشترط للسنوية وبإذن والزواج، قبل موعدها بيوم على الأقل)
  approvedBy: z.string().trim().max(120).optional().nullable(),
  approvedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().nullable(),
  // C-067: سبب الاستثناء لسنوية قبل تاريخ إتاحتها (يُقبل فقط ممن يملك attendance.approve)
  earlyLeaveReason: z.string().trim().max(500).optional().nullable(),
});

const createEmployeesBody = z.object({
  employees: z
    .array(z.object({ fingerprintCode: z.string().trim().min(1), nameInFile: z.string().optional().default('') }))
    .min(1)
    .max(300),
});

export const attendanceRoutes: FastifyPluginAsync = async (app) => {
  // TASK 019: إنشاء موظفين من أرقام بصمة غير مرتبطة يختارها المحاسب بعد الاستيراد (أجر 0، اسم + رقم بصمة).
  app.post('/create-employees', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'payroll.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const parsed = createEmployeesBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || ArabicErrors.validation, 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const result = await createEmployeesFromFingerprints(client, { companyId, employees: parsed.data.employees });
      await insertAuditLog(client, {
        companyId,
        userId,
        action: 'EMPLOYEES_CREATED_FROM_FINGERPRINT_IMPORT',
        entityType: 'payroll_employee',
        entityId: null,
        details: { count: result.created, codes: parsed.data.employees.map((e) => e.fingerprintCode).slice(0, 100) },
      });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: result });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });

  // TASK 013: ضبط/مسح حالة يوم (غ، س، ع، م، ز، ج…) — ينشئ سجل اليوم إن لم يوجد. لا يمسّ الرواتب.
  app.put('/status', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'attendance.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const parsed = setStatusBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const row = await setAttendanceStatus(client, {
        companyId, userId, employeeId: d.employeeId, date: d.date, statusCode: d.statusCode, reason: d.reason ?? null,
        approvedBy: d.approvedBy ?? null, approvedOn: d.approvedOn ?? null, earlyLeave: earlyLeaveOf(req.user, d.earlyLeaveReason),
      });
      await insertAuditLog(client, {
        companyId,
        userId,
        action: 'ATTENDANCE_STATUS_SET',
        entityType: 'attendance_daily_record',
        entityId: row.id,
        details: { employeeId: d.employeeId, date: d.date, statusCode: d.statusCode, reason: d.reason ?? null, approvedBy: d.approvedBy ?? null, approvedOn: d.approvedOn ?? null,
          ...(row.earlyLeaveUsableFrom ? { earlyLeave: { usableFrom: row.earlyLeaveUsableFrom, reason: d.earlyLeaveReason, allowedBy: req.user!.username } } : {}) },
      });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: row });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'EARLY_LEAVE_REASON_REQUIRED') return sendError(reply, 400, err.message!, err.code);
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });

  // إجازة ممتدة لعدة أيام: أيام الراحة الأسبوعية تُستبعد تلقائياً (لا يُرفض الطلب كاملاً) ولا تُحتسب ولا تُخصم.
  app.put('/status-range', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'attendance.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const parsed = setStatusBody.omit({ date: true }).extend({ from: setStatusBody.shape.date, to: setStatusBody.shape.date }).safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    if (d.to < d.from) return sendError(reply, 400, 'تاريخ النهاية قبل البداية', 'VALIDATION');
    const days: string[] = [];
    for (let t = new Date(d.from + 'T00:00:00Z').getTime(); t <= new Date(d.to + 'T00:00:00Z').getTime(); t += 86400000) days.push(new Date(t).toISOString().slice(0, 10));
    if (days.length > 62) return sendError(reply, 400, 'الفترة أطول من 62 يوماً', 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const restRows = await client.query<{ r: boolean }>(
        `SELECT ${sqlIsWeeklyRest('x.d::date')} AS r FROM unnest($3::text[]) WITH ORDINALITY AS x(d, n) CROSS JOIN payroll_employees e WHERE e.id=$1 AND e.company_id=$2 ORDER BY x.n`, [d.employeeId, companyId, days]);
      if (!restRows.rows.length) { await client.query('ROLLBACK'); return sendError(reply, 404, 'الموظف غير موجود', 'NOT_FOUND'); }
      const skippedRest: string[] = []; const applied: string[] = []; let earlyFrom: string | null = null;
      for (let i = 0; i < days.length; i++) {
        if (d.statusCode && restRows.rows[i]?.r && ['ANNUAL', 'CASUAL', 'PERMITTED_ABSENCE', 'UNAUTH_ABSENCE'].includes(d.statusCode)) { skippedRest.push(days[i]!); continue; }
        const saved = await setAttendanceStatus(client, { companyId, userId, employeeId: d.employeeId, date: days[i]!, statusCode: d.statusCode, reason: d.reason ?? null, approvedBy: d.approvedBy ?? null, approvedOn: d.approvedOn ?? null, earlyLeave: earlyLeaveOf(req.user, d.earlyLeaveReason) });
        earlyFrom ??= saved.earlyLeaveUsableFrom;
        applied.push(days[i]!);
      }
      await insertAuditLog(client, { companyId, userId, action: 'ATTENDANCE_STATUS_RANGE_SET', entityType: 'payroll_employee', entityId: d.employeeId, details: { from: d.from, to: d.to, statusCode: d.statusCode, applied: applied.length, skippedRest, reason: d.reason ?? null,
        ...(earlyFrom ? { earlyLeave: { usableFrom: earlyFrom, reason: d.earlyLeaveReason, allowedBy: req.user!.username } } : {}) } });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { applied: applied.length, skippedRest } });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'EARLY_LEAVE_REASON_REQUIRED') return sendError(reply, 400, err.message!, err.code);
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });

  // شاشة HR: تنبيهات يوم محدد (لم يُسجَّل/غياب/نسيان انصراف/تأخر) — قراءة فقط.
  app.get('/alerts', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'attendance.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const q = req.query as Record<string, string>;
    const date = q.date && /^\d{4}-\d{2}-\d{2}$/.test(q.date) ? q.date : todayYmd();
    return reply.send({ ok: true, data: await computeDailyAlerts(req.user!.companyId, date) });
  });

  // تقرير سنوي: إجمالي لكل موظف + تفصيل شهري — قراءة فقط.
  app.get('/annual-report', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'attendance.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const q = req.query as Record<string, string>;
    const year = Number.parseInt(q.year ?? '', 10) || new Date().getFullYear();
    if (year < 2000 || year > 2100) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    return reply.send({ ok: true, data: await computeAnnualReport(req.user!.companyId, year, q.employeeId || undefined) });
  });

  // TASK 013: معاينة أثر حالات شهر على الراتب ورصيد الإجازات (قراءة فقط).
  app.get('/monthly-effects', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'attendance.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const year = Number.parseInt(q.year ?? '', 10);
    const month = Number.parseInt(q.month ?? '', 10);
    if (!Number.isInteger(year) || year < 2000 || year > 2100 || !Number.isInteger(month) || month < 1 || month > 12) {
      return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    }
    const rows = await computeMonthlyStatusEffects(companyId, year, month, q.employeeId || undefined);
    return reply.send({ ok: true, data: { year, month, rows } });
  });

  // ملخص موظف لفترة: بطاقات + تفصيل شهري + السجل اليومي (للعرض والتصدير والطباعة).
  app.get('/employee-summary', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'attendance.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const q = req.query as Record<string, string>;
    const ymd = /^\d{4}-\d{2}-\d{2}$/;
    if (!z.string().uuid().safeParse(q.employeeId).success || !ymd.test(q.from ?? '') || !ymd.test(q.to ?? '') || q.from > q.to) {
      return sendError(reply, 400, 'اختر الموظف وفترة صالحة', 'VALIDATION');
    }
    if ((Date.parse(q.to) - Date.parse(q.from)) / 86400000 > 400) return sendError(reply, 400, 'الفترة أطول من المسموح (400 يوم)', 'VALIDATION');
    const data = await computeEmployeePeriodSummary(getPool(), req.user!.companyId, q.employeeId, q.from, q.to);
    if (!data) return sendError(reply, 404, 'الموظف غير موجود', 'NOT_FOUND');
    return reply.send({ ok: true, data });
  });

  // تفصيل شهر موظف (الكشف الشهري): حيّ، أو اللقطة المجمّدة إن كان الشهر معتمداً.
  app.get('/monthly-detail', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'attendance.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const q = req.query as Record<string, string>;
    const year = Number.parseInt(q.year ?? '', 10);
    const month = Number.parseInt(q.month ?? '', 10);
    if (!z.string().uuid().safeParse(q.employeeId).success || !(year >= 2000 && year <= 2100) || !(month >= 1 && month <= 12)) {
      return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    }
    const { companyId } = req.user!;
    const frozen = await getPool().query<{ snapshot: unknown; approved_at: string; approved_by: string | null; reviewed_at: string | null; reviewed_by: string | null }>(
      `SELECT m.snapshot, m.approved_at::text AS approved_at, ua.username AS approved_by, m.reviewed_at::text AS reviewed_at, ur.username AS reviewed_by
         FROM monthly_attendance_reviews m
         LEFT JOIN users ua ON ua.id = m.approved_by_user_id LEFT JOIN users ur ON ur.id = m.reviewed_by_user_id
        WHERE m.company_id=$1 AND m.employee_id=$2 AND m.period_year=$3 AND m.period_month=$4`,
      [companyId, q.employeeId, year, month],
    );
    const fr = frozen.rows[0];
    if (fr?.snapshot) {
      return reply.send({ ok: true, data: { detail: fr.snapshot, frozen: true, approvedAt: fr.approved_at, approvedBy: fr.approved_by, reviewedAt: fr.reviewed_at, reviewedBy: fr.reviewed_by } });
    }
    const detail = await computeMonthDetail(getPool(), companyId, q.employeeId, year, month);
    if (!detail) return sendError(reply, 404, 'الموظف غير موجود', 'NOT_FOUND');
    return reply.send({ ok: true, data: { detail, frozen: false, approvedAt: null, approvedBy: null, reviewedAt: fr?.reviewed_at ?? null, reviewedBy: fr?.reviewed_by ?? null } });
  });

  // مراجعة كشف شهر موظف قبل الاعتماد (صلاحية «مراجعة»).
  app.post('/monthly-review/review', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'attendance.review')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const parsed = approveReviewBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const row = await reviewMonthlyAttendance(client, { companyId, userId, employeeId: d.employeeId, periodMonth: d.periodMonth, periodYear: d.periodYear });
      await insertAuditLog(client, {
        companyId, userId, action: 'ATTENDANCE_MONTHLY_REVIEW_REVIEWED', entityType: 'monthly_attendance_review',
        entityId: (row as { id?: string }).id ?? null, details: { employeeId: d.employeeId, periodMonth: d.periodMonth, periodYear: d.periodYear },
      });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: row });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });

  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'attendance.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const rows = await listAttendanceRecords(companyId, {
      employeeId: q.employeeId || undefined,
      dateFrom: q.dateFrom || undefined,
      dateTo: q.dateTo || undefined,
    });
    return reply.send({ ok: true, data: rows });
  });

  app.post('/import', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'attendance.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId } = req.user!;
    const parsed = importBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await importAttendanceRows(client, { companyId, fileName: d.fileName, rows: d.rows });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: result });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });

  app.put('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'attendance.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = manualUpdateBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = await updateAttendanceRecordManual(client, {
        companyId,
        userId,
        id,
        checkInTime: d.checkInTime,
        checkOutTime: d.checkOutTime,
        clearCheckIn: d.clearCheckIn,
        clearCheckOut: d.clearCheckOut,
        lateMinutes: d.lateMinutes,
        permissionMinutes: d.permissionMinutes,
        dayType: d.dayType,
        otDayHours: d.otDayHours,
        otNightHours: d.otNightHours,
        otHoliday1Hours: d.otHoliday1Hours,
        otHoliday2Hours: d.otHoliday2Hours,
        reason: d.reason ?? null,
      });
      await insertAuditLog(client, {
        companyId,
        userId,
        action: 'ATTENDANCE_RECORD_MANUALLY_EDITED',
        entityType: 'attendance_daily_record',
        entityId: id,
        details: { reason: d.reason ?? null, checkInTime: d.checkInTime, checkOutTime: d.checkOutTime, clearCheckIn: d.clearCheckIn, clearCheckOut: d.clearCheckOut, lateMinutes: d.lateMinutes, permissionMinutes: d.permissionMinutes, dayType: d.dayType, otDayHours: d.otDayHours, otNightHours: d.otNightHours, otHoliday1Hours: d.otHoliday1Hours, otHoliday2Hours: d.otHoliday2Hours },
      });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: row });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });

  registerEgyptAttendanceRoutes(app);
  registerLeaveRequestRoutes(app);

  app.get('/shift-types', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'attendance.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId } = req.user!;
    const rows = await listShiftTypes(companyId);
    return reply.send({ ok: true, data: rows });
  });

  app.post('/shift-types', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'attendance.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId } = req.user!;
    const parsed = shiftTypeBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = await createShiftType(client, { companyId, ...d });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: row });
    } catch (error) {
      await client.query('ROLLBACK');
      if ((error as { code?: string }).code === '23505') return sendError(reply, 409, 'كود الشفت مستخدم مسبقاً', 'DUPLICATE');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });

  app.get('/monthly-review', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'attendance.manage')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const periodMonth = Number(q.periodMonth);
    const periodYear = Number(q.periodYear);
    if (!periodMonth || !periodYear) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const rows = await computeMonthlyAttendanceSummaries(companyId, periodMonth, periodYear, q.employeeId || undefined);
    return reply.send({ ok: true, data: rows });
  });

  // C-068: إعادة فتح شهر معتمد بسبب إلزامي. اللقطة القديمة تُحفظ في سجل التدقيق.
  app.post('/monthly-review/reopen', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'attendance.approve')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const parsed = approveReviewBody.pick({ employeeId: true, periodMonth: true, periodYear: true }).extend({ reason: z.string().trim().max(500).optional().nullable() }).safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    if ((d.reason?.length ?? 0) < 3) return sendError(reply, 400, 'سبب إعادة فتح الشهر إلزامي (3 أحرف على الأقل)', 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const r = await reopenMonthlyAttendanceReview(client, { companyId, employeeId: d.employeeId, periodMonth: d.periodMonth, periodYear: d.periodYear });
      await insertAuditLog(client, {
        companyId, userId, action: 'ATTENDANCE_MONTHLY_REVIEW_REOPENED', entityType: 'monthly_attendance_review', entityId: r.id,
        details: { employeeId: d.employeeId, periodMonth: d.periodMonth, periodYear: d.periodYear, reason: d.reason, previous: r.previous },
      });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { id: r.id, status: 'DRAFT' } });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'PAID_MONTH') return sendError(reply, 409, err.message!, 'PAID_MONTH');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });

  app.post('/monthly-review/approve', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'attendance.approve')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { companyId, sub: userId } = req.user!;
    const parsed = approveReviewBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, parsed.error.issues[0]?.message || ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = await approveMonthlyAttendanceReview(client, {
        companyId,
        userId,
        employeeId: d.employeeId,
        periodMonth: d.periodMonth,
        periodYear: d.periodYear,
        notes: d.notes,
        confirmMissing: d.confirmMissing ? { reason: d.missingReason ?? null } : null,
      });
      await insertAuditLog(client, {
        companyId,
        userId,
        action: 'ATTENDANCE_MONTHLY_REVIEW_APPROVED',
        entityType: 'monthly_attendance_review',
        entityId: (row as { id?: string }).id ?? null,
        details: { employeeId: d.employeeId, periodMonth: d.periodMonth, periodYear: d.periodYear, notes: d.notes ?? null,
          ...(row.missingDates.length ? { missingDays: row.missingDates.length, missingDates: row.missingDates, missingReason: d.missingReason } : {}) },
      });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: row });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'MISSING_DAYS') return sendError(reply, 409, err.message!, 'MISSING_DAYS');
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      return sendError(reply, 500, ArabicErrors.server, 'SERVER');
    } finally {
      client.release();
    }
  });
};
