import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { insertAuditLog } from '../services/auditLogService.js';
import { computeAnnualLeaveBalance, tenYearsInsuranceDateFrom } from '../services/hr/leaveBalance.js';
import { computeEmployeeLeaveSummary, parseLeaveSheet, previewLeaveImport } from '../services/hr/leaveBalanceImport.js';
import { recomputeLate } from '../services/hr/shiftRules.js';
import { todayYmd } from '../utils/businessDate.js';

type LbAction = 'view' | 'create' | 'edit' | 'approve' | 'delete';
const LEGACY: Record<LbAction, string> = { view: 'payroll.view', create: 'payroll.manage', edit: 'payroll.manage', approve: 'payroll.approve', delete: 'payroll.manage' };
function can(user: { role: string; permissions: string[]; customPerms?: boolean } | undefined, a: LbAction): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.permissions.includes(`leave_balances.${a}`)) return true;
  return !user.customPerms && user.permissions.includes(LEGACY[a]);
}
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const monthlyUsedSchema = z.record(z.string().regex(/^(?:[1-9]|1[0-2])$/), z.object({ a: z.coerce.number().min(0).max(31).default(0), c: z.coerce.number().min(0).max(31).default(0) }));
const normMonthly = (m: Record<string, { a: number; c: number }>) => { const o: Record<string, { a: number; c: number }> = {}; for (let i = 1; i <= 12; i++) o[String(i)] = { a: m[String(i)]?.a ?? 0, c: m[String(i)]?.c ?? 0 }; return o; };
const aoaSchema = z.array(z.array(z.any()).max(60)).min(3).max(2000);

export const leaveBalanceRoutes: FastifyPluginAsync = async (app) => {
  const pool = () => getPool();
  const deny = (reply: Parameters<typeof sendError>[0]) => sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');

  // معاينة الاستيراد: لا تكتب أي شيء
  app.post('/preview', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!can(req.user, 'create')) return deny(reply);
    const p = z.object({ year: z.coerce.number().int().min(2000).max(2100), historyThrough: ymd, aoa: aoaSchema }).safeParse(req.body);
    if (!p.success) return sendError(reply, 400, p.error.issues[0]?.message || ArabicErrors.validation, 'VALIDATION');
    const rows = parseLeaveSheet(p.data.aoa);
    const prev = await previewLeaveImport(pool(), req.user!.companyId, p.data.year, rows, p.data.historyThrough);
    const count = (s: string) => prev.filter((x) => x.status === s).length;
    return reply.send({ ok: true, data: { summary: { total: prev.length, valid: count('VALID'), discrepancy: count('DISCREPANCY'), conflict: count('CONFLICT'), unmatched: count('UNMATCHED') }, rows: prev } });
  });

  // الاستيراد: دفعة PENDING (لا تؤثر بالحسبة حتى الاعتماد). الصفوف ذات الفروقات لا تُستورد إلا إن ذُكر رقم صفها صراحةً.
  app.post('/import', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!can(req.user, 'create')) return deny(reply);
    const p = z.object({ year: z.coerce.number().int().min(2000).max(2100), historyThrough: ymd, aoa: aoaSchema, fileName: z.string().max(200).optional(),
      acceptDiscrepancyRows: z.array(z.number().int()).max(500).default([]), note: z.string().max(500).optional() }).safeParse(req.body);
    if (!p.success) return sendError(reply, 400, p.error.issues[0]?.message || ArabicErrors.validation, 'VALIDATION');
    const d = p.data; const { companyId, sub: userId } = req.user!;
    const rows = parseLeaveSheet(d.aoa);
    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      const prev = await previewLeaveImport(client, companyId, d.year, rows, d.historyThrough);
      const accept = new Set(d.acceptDiscrepancyRows);
      const toImport = prev.filter((x) => x.employeeId && (x.status === 'VALID' || (x.status === 'DISCREPANCY' && accept.has(x.row.rowNo))));
      const b = await client.query<{ id: string }>(
        `INSERT INTO leave_balance_import_batches (company_id, year, file_name, history_through, rows_total, rows_imported, note, created_by_user_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
        [companyId, d.year, d.fileName ?? null, d.historyThrough, prev.length, toImport.length, d.note ?? null, userId]);
      const batchId = b.rows[0]!.id;
      for (const x of toImport) {
        const r = x.row;
        const monthly: Record<string, { a: number; c: number }> = {};
        r.monthly.forEach((m, i) => { monthly[String(i + 1)] = m; });
        await client.query(
          `INSERT INTO employee_leave_balances (company_id, employee_id, year, carried_annual, entitlement_annual, entitlement_casual, monthly_used, declared_remaining, history_through, status, source, batch_id, discrepancy_note, created_by_user_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,'PENDING','IMPORT',$10,$11,$12)`,
          [companyId, x.employeeId, d.year, r.carried, r.entAnnual, r.entCasual, JSON.stringify(monthly), r.final, d.historyThrough, batchId, x.issues.length ? x.issues.join(' ; ') : null, userId]);
        await client.query(`INSERT INTO leave_balance_audit (company_id, employee_id, year, action, batch_id, previous_balance, new_balance, reason, user_id) VALUES ($1,$2,$3,'IMPORT',$4,NULL,$5,$6,$7)`,
          [companyId, x.employeeId, d.year, batchId, r.final, d.note ?? 'استيراد أرصدة إجازات', userId]);
      }
      await insertAuditLog(client, { companyId, userId, action: 'LEAVE_BALANCE_IMPORTED', entityType: 'leave_balance_batch', entityId: batchId, details: { year: d.year, imported: toImport.length, total: prev.length } });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: { batchId, imported: toImport.length, skipped: prev.length - toImport.length } });
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  });

  app.get('/batches', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!can(req.user, 'view')) return deny(reply);
    const r = await pool().query(
      `SELECT b.*, u.username AS created_by, a.username AS approved_by FROM leave_balance_import_batches b
         LEFT JOIN users u ON u.id=b.created_by_user_id LEFT JOIN users a ON a.id=b.approved_by_user_id WHERE b.company_id=$1 ORDER BY b.created_at DESC LIMIT 100`, [req.user!.companyId]);
    return reply.send({ ok: true, data: r.rows });
  });

  app.post('/batches/:id/approve', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!can(req.user, 'approve')) return deny(reply);
    const p = z.object({ approvalDate: ymd }).safeParse(req.body);
    if (!p.success) return sendError(reply, 400, 'تاريخ الاعتماد مطلوب', 'VALIDATION');
    const { id } = req.params as { id: string };
    const { companyId, sub: userId } = req.user!;
    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      const b = await client.query(`SELECT status FROM leave_balance_import_batches WHERE id=$1 AND company_id=$2 FOR UPDATE`, [id, companyId]);
      if (!b.rows.length) { await client.query('ROLLBACK'); return sendError(reply, 404, 'الدفعة غير موجودة', 'NOT_FOUND'); }
      if (b.rows[0].status !== 'PENDING') { await client.query('ROLLBACK'); return sendError(reply, 409, 'الدفعة ليست بانتظار الاعتماد', 'CONFLICT'); }
      const u = await client.query(`UPDATE employee_leave_balances SET status='APPROVED', approval_date=$3, approved_by_user_id=$4, approved_at=now(), updated_at=now() WHERE batch_id=$1 AND company_id=$2 AND status='PENDING' RETURNING employee_id, year, declared_remaining`, [id, companyId, p.data.approvalDate, userId]);
      await client.query(`UPDATE leave_balance_import_batches SET status='APPROVED', approval_date=$3, approved_by_user_id=$4, approved_at=now() WHERE id=$1 AND company_id=$2`, [id, companyId, p.data.approvalDate, userId]);
      for (const x of u.rows) await client.query(`INSERT INTO leave_balance_audit (company_id, employee_id, year, action, batch_id, new_balance, reason, user_id) VALUES ($1,$2,$3,'APPROVE',$4,$5,$6,$7)`, [companyId, x.employee_id, x.year, id, x.declared_remaining, `اعتماد بتاريخ ${p.data.approvalDate}`, userId]);
      await insertAuditLog(client, { companyId, userId, action: 'LEAVE_BALANCE_APPROVED', entityType: 'leave_balance_batch', entityId: id, details: { approvalDate: p.data.approvalDate, rows: u.rowCount } });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { approved: u.rowCount } });
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  });

  app.post('/batches/:id/rollback', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!can(req.user, 'delete')) return deny(reply);
    const p = z.object({ reason: z.string().trim().min(3).max(500) }).safeParse(req.body);
    if (!p.success) return sendError(reply, 400, 'سبب التراجع مطلوب', 'VALIDATION');
    const { id } = req.params as { id: string };
    const { companyId, sub: userId } = req.user!;
    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      const b = await client.query<{ status: string; year: number }>(`SELECT status, year FROM leave_balance_import_batches WHERE id=$1 AND company_id=$2 FOR UPDATE`, [id, companyId]);
      if (!b.rows.length) { await client.query('ROLLBACK'); return sendError(reply, 404, 'الدفعة غير موجودة', 'NOT_FOUND'); }
      if (b.rows[0].status === 'ROLLED_BACK') { await client.query('ROLLBACK'); return sendError(reply, 409, 'الدفعة متراجَع عنها مسبقاً', 'CONFLICT'); }
      // ارتباط لاحق: ترحيل رصيد لسنة تالية مبني على هذه الدفعة
      const dep = await client.query(`SELECT 1 FROM employee_leave_balances n JOIN employee_leave_balances o ON o.employee_id=n.employee_id AND o.company_id=n.company_id AND n.year=o.year+1
          WHERE o.batch_id=$1 AND n.source='CARRY_FORWARD' AND n.status<>'ROLLED_BACK' LIMIT 1`, [id]);
      if (dep.rows.length) { await client.query('ROLLBACK'); return sendError(reply, 409, 'لا يمكن التراجع: يوجد ترحيل رصيد لسنة لاحقة مبني على هذه الدفعة. تراجَع عنه أولاً.', 'CONFLICT'); }
      const u = await client.query(`UPDATE employee_leave_balances SET status='ROLLED_BACK', updated_at=now() WHERE batch_id=$1 AND company_id=$2 AND status<>'ROLLED_BACK' RETURNING employee_id, year, declared_remaining`, [id, companyId]);
      await client.query(`UPDATE leave_balance_import_batches SET status='ROLLED_BACK', rolled_back_by_user_id=$3, rolled_back_at=now(), rollback_reason=$4 WHERE id=$1 AND company_id=$2`, [id, companyId, userId, p.data.reason]);
      for (const x of u.rows) await client.query(`INSERT INTO leave_balance_audit (company_id, employee_id, year, action, batch_id, previous_balance, reason, user_id) VALUES ($1,$2,$3,'ROLLBACK',$4,$5,$6,$7)`, [companyId, x.employee_id, x.year, id, x.declared_remaining, p.data.reason, userId]);
      await insertAuditLog(client, { companyId, userId, action: 'LEAVE_BALANCE_ROLLED_BACK', entityType: 'leave_balance_batch', entityId: id, details: { reason: p.data.reason, rows: u.rowCount } });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { rolledBack: u.rowCount } });
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  });

  // تبويب «رصيد وسجل الإجازات» للموظف
  app.get('/employee/:employeeId', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!can(req.user, 'view')) return deny(reply);
    const { employeeId } = req.params as { employeeId: string };
    if (!z.string().uuid().safeParse(employeeId).success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const year = Number.parseInt((req.query as Record<string, string>).year ?? '', 10) || new Date().getUTCFullYear();
    const { companyId } = req.user!;
    const summary = await computeEmployeeLeaveSummary(pool(), companyId, employeeId, year);
    const after = summary.historyThrough ?? `${year - 1}-12-31`;
    const leaves = await pool().query(
      `SELECT ar.attendance_date::text AS date, ar.status_code AS code, COALESCE(ar.leave_reason, ar.edit_reason) AS reason, ar.leave_approved_by::text AS approved_by, ar.leave_approved_on::text AS approved_on, u.username AS entered_by
         FROM attendance_daily_records ar LEFT JOIN users u ON u.id=ar.edited_by_user_id
        WHERE ar.company_id=$1 AND ar.employee_id=$2 AND ar.status_code IN ('ANNUAL','CASUAL','PERMITTED_ABSENCE','SICK','MARRIAGE','COMP_LEAVE','MISSION_LEAVE')
          AND ar.attendance_date > $3::date AND ar.attendance_date >= make_date($4,1,1) AND ar.attendance_date <= make_date($4,12,31) ORDER BY ar.attendance_date`, [companyId, employeeId, after, year]);
    const audit = await pool().query(`SELECT a.action, a.previous_balance::text, a.new_balance::text, a.reason, a.created_at, u.username AS by_user FROM leave_balance_audit a LEFT JOIN users u ON u.id=a.user_id WHERE a.company_id=$1 AND a.employee_id=$2 AND a.year=$3 ORDER BY a.created_at DESC LIMIT 100`, [companyId, employeeId, year]);
    return reply.send({ ok: true, data: { summary, newLeaves: leaves.rows, audit: audit.rows } });
  });

  // إضافة رصيد يدوياً لموظف (استحقاق + مرحَّل + مستخدم سابقاً حسب الشهر). من يملك «اعتماد» يُعتمد رصيده فوراً، وغيره يبقى بانتظار الاعتماد.
  app.post('/employee/:employeeId/:year', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!can(req.user, 'create')) return deny(reply);
    const { employeeId, year: y } = req.params as { employeeId: string; year: string };
    const p = z.object({ carriedAnnual: z.coerce.number().min(-1000).max(1000).default(0), entitlementAnnual: z.coerce.number().min(0).max(1000).default(0), entitlementCasual: z.coerce.number().min(0).max(1000).default(0),
      monthlyUsed: monthlyUsedSchema.default({}), historyThrough: ymd, reason: z.string().trim().min(3).max(500) }).safeParse(req.body);
    const year = Number.parseInt(y, 10);
    if (!p.success || !z.string().uuid().safeParse(employeeId).success || !(year >= 2000 && year <= 2100)) return sendError(reply, 400, p.success ? ArabicErrors.validation : (p.error.issues[0]?.message || ArabicErrors.validation), 'VALIDATION');
    const { companyId, sub: userId } = req.user!;
    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      const emp = await client.query(`SELECT 1 FROM payroll_employees WHERE id=$1 AND company_id=$2`, [employeeId, companyId]);
      if (!emp.rows.length) { await client.query('ROLLBACK'); return sendError(reply, 404, 'الموظف غير موجود', 'NOT_FOUND'); }
      const ex = await client.query(`SELECT 1 FROM employee_leave_balances WHERE company_id=$1 AND employee_id=$2 AND year=$3 AND status<>'ROLLED_BACK'`, [companyId, employeeId, year]);
      if (ex.rows.length) { await client.query('ROLLBACK'); return sendError(reply, 409, 'يوجد رصيد مسجَّل لهذا الموظف في هذه السنة — استخدم التعديل', 'CONFLICT'); }
      const approveNow = can(req.user, 'approve');
      await client.query(
        `INSERT INTO employee_leave_balances (company_id, employee_id, year, carried_annual, entitlement_annual, entitlement_casual, monthly_used, history_through, status, source, approval_date, approved_by_user_id, approved_at, discrepancy_note, created_by_user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,'MANUAL',$10,$11,$12,$13,$14)`,
        [companyId, employeeId, year, p.data.carriedAnnual, p.data.entitlementAnnual, p.data.entitlementCasual, JSON.stringify(normMonthly(p.data.monthlyUsed)), p.data.historyThrough,
          approveNow ? 'APPROVED' : 'PENDING', approveNow ? todayYmd() : null, approveNow ? userId : null, approveNow ? new Date().toISOString() : null, p.data.reason, userId]);
      const after = await computeEmployeeLeaveSummary(client, companyId, employeeId, year);
      await client.query(`INSERT INTO leave_balance_audit (company_id, employee_id, year, action, new_balance, reason, user_id) VALUES ($1,$2,$3,'MANUAL_ADD',$4,$5,$6)`, [companyId, employeeId, year, after.remaining, p.data.reason, userId]);
      await insertAuditLog(client, { companyId, userId, action: 'LEAVE_BALANCE_MANUAL_ADDED', entityType: 'payroll_employee', entityId: employeeId, details: { year, remaining: after.remaining, approved: approveNow } });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: after });
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  });

  // تعديل رصيد معتمد/معلّق (سبب إلزامي؛ يُسجَّل الرصيد قبل/بعد)
  app.put('/employee/:employeeId/:year', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!can(req.user, 'edit')) return deny(reply);
    const { employeeId, year: y } = req.params as { employeeId: string; year: string };
    const p = z.object({ carriedAnnual: z.coerce.number().min(-1000).max(1000), entitlementAnnual: z.coerce.number().min(0).max(1000), entitlementCasual: z.coerce.number().min(0).max(1000), monthlyUsed: monthlyUsedSchema.optional(), historyThrough: ymd.optional(), reason: z.string().trim().min(3).max(500) }).safeParse(req.body);
    const year = Number.parseInt(y, 10);
    if (!p.success || !z.string().uuid().safeParse(employeeId).success || !(year >= 2000)) return sendError(reply, 400, p.success ? ArabicErrors.validation : (p.error.issues[0]?.message || ArabicErrors.validation), 'VALIDATION');
    const { companyId, sub: userId } = req.user!;
    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      const before = await computeEmployeeLeaveSummary(client, companyId, employeeId, year);
      if (!before.status) { await client.query('ROLLBACK'); return sendError(reply, 404, 'لا يوجد رصيد مسجَّل لهذا الموظف في هذه السنة', 'NOT_FOUND'); }
      await client.query(`UPDATE employee_leave_balances SET carried_annual=$4, entitlement_annual=$5, entitlement_casual=$6, monthly_used=COALESCE($7::jsonb, monthly_used), history_through=COALESCE($8::date, history_through), updated_at=now() WHERE company_id=$1 AND employee_id=$2 AND year=$3 AND status<>'ROLLED_BACK'`,
        [companyId, employeeId, year, p.data.carriedAnnual, p.data.entitlementAnnual, p.data.entitlementCasual, p.data.monthlyUsed ? JSON.stringify(normMonthly(p.data.monthlyUsed)) : null, p.data.historyThrough ?? null]);
      const after = await computeEmployeeLeaveSummary(client, companyId, employeeId, year);
      await client.query(`INSERT INTO leave_balance_audit (company_id, employee_id, year, action, previous_balance, new_balance, reason, user_id) VALUES ($1,$2,$3,'EDIT',$4,$5,$6,$7)`, [companyId, employeeId, year, before.remaining, after.remaining, p.data.reason, userId]);
      await insertAuditLog(client, { companyId, userId, action: 'LEAVE_BALANCE_EDITED', entityType: 'payroll_employee', entityId: employeeId, details: { year, before: before.remaining, after: after.remaining, reason: p.data.reason } });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: after });
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  });

  // ترحيل رصيد سنة إلى التالية: معاينة (preview) ثم إنشاء دفعة PENDING بقيم قابلة للتعديل (overrides) قبل الاعتماد.
  // المقترح: المرحَّل = المتبقي السنوي (لا يقل عن صفر)، والاستحقاق السنوي من قاعدة الاستحقاق النظامية (تاريخ التعيين) — كلاهما مقترح ويُعدَّل.
  app.post('/carry-forward', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!can(req.user, 'create')) return deny(reply);
    const p = z.object({ fromYear: z.coerce.number().int().min(2000).max(2099), preview: z.boolean().default(false),
      overrides: z.record(z.string().uuid(), z.object({ carriedAnnual: z.coerce.number().min(-1000).max(1000).optional(), entitlementAnnual: z.coerce.number().min(0).max(1000).optional(), entitlementCasual: z.coerce.number().min(0).max(1000).optional() })).default({}) }).safeParse(req.body);
    if (!p.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const { companyId, sub: userId } = req.user!; const from = p.data.fromYear; const to = from + 1;
    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      const src = await client.query<{ employee_id: string; employee_code: string; full_name: string; hire_date: string | null; birth_date: string | null; insurance_start_date: string | null }>(
        `SELECT b.employee_id, e.employee_code, e.full_name, e.hire_date::text AS hire_date, e.birth_date::text AS birth_date, e.insurance_start_date::text AS insurance_start_date
            FROM employee_leave_balances b JOIN payroll_employees e ON e.id=b.employee_id WHERE b.company_id=$1 AND b.year=$2 AND b.status='APPROVED' ORDER BY e.employee_code`, [companyId, from]);
      const rows: Array<{ employeeId: string; code: string; name: string; remainingPrev: number; carriedAnnual: number; entitlementAnnual: number; entitlementCasual: number; exists: boolean }> = [];
      for (const s of src.rows) {
        const exists = (await client.query(`SELECT 1 FROM employee_leave_balances WHERE company_id=$1 AND employee_id=$2 AND year=$3 AND status<>'ROLLED_BACK'`, [companyId, s.employee_id, to])).rows.length > 0;
        const sm = await computeEmployeeLeaveSummary(client, companyId, s.employee_id, from);
        const hire = s.hire_date && s.hire_date >= '1990-01-01' ? s.hire_date.slice(0, 10) : null;
        const ent = hire ? computeAnnualLeaveBalance({ hireDate: hire, year: to, birthDate: s.birth_date?.slice(0, 10) ?? null, tenYearsInsuranceDate: tenYearsInsuranceDateFrom(s.insurance_start_date?.slice(0, 10) ?? null) }).days : 0;
        const o = p.data.overrides[s.employee_id] ?? {};
        rows.push({ employeeId: s.employee_id, code: s.employee_code, name: s.full_name, remainingPrev: sm.remaining,
          carriedAnnual: o.carriedAnnual ?? Math.max(0, sm.entitlementAnnual + sm.carriedAnnual + sm.adjustments - sm.usedAnnual), entitlementAnnual: o.entitlementAnnual ?? ent, entitlementCasual: o.entitlementCasual ?? 0, exists });
      }
      if (p.data.preview) { await client.query('ROLLBACK'); return reply.send({ ok: true, data: { fromYear: from, toYear: to, rows } }); }
      const todo = rows.filter((r) => !r.exists);
      const b = await client.query<{ id: string }>(`INSERT INTO leave_balance_import_batches (company_id, year, file_name, history_through, rows_total, rows_imported, note, created_by_user_id) VALUES ($1,$2,'ترحيل رصيد',make_date($3,1,1) - 1,$4,$4,$5,$6) RETURNING id`, [companyId, to, to, todo.length, `ترحيل من ${from}`, userId]);
      for (const r of todo) {
        await client.query(`INSERT INTO employee_leave_balances (company_id, employee_id, year, carried_annual, entitlement_annual, entitlement_casual, history_through, status, source, batch_id, created_by_user_id) VALUES ($1,$2,$3,$4,$5,$6,make_date($3,1,1) - 1,'PENDING','CARRY_FORWARD',$7,$8)`, [companyId, r.employeeId, to, r.carriedAnnual, r.entitlementAnnual, r.entitlementCasual, b.rows[0]!.id, userId]);
        await client.query(`INSERT INTO leave_balance_audit (company_id, employee_id, year, action, batch_id, previous_balance, new_balance, reason, user_id) VALUES ($1,$2,$3,'CARRY_FORWARD',$4,$5,$6,$7,$8)`, [companyId, r.employeeId, to, b.rows[0]!.id, r.remainingPrev, r.carriedAnnual + r.entitlementAnnual + r.entitlementCasual, `ترحيل من ${from}`, userId]);
      }
      await insertAuditLog(client, { companyId, userId, action: 'LEAVE_BALANCE_CARRY_FORWARD', entityType: 'leave_balance_batch', entityId: b.rows[0]!.id, details: { from, to, rows: todo.length } });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: { batchId: b.rows[0]!.id, rows: todo.length } });
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  });

  // الراحة الأسبوعية: افتراضي الفرع + استثناء لكل موظف
  app.get('/weekly-rest', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!can(req.user, 'view')) return deny(reply);
    const s = await pool().query(`SELECT default_weekly_rest_day FROM hr_settings WHERE company_id=$1`, [req.user!.companyId]);
    const e = await pool().query(`SELECT id, employee_code, full_name, weekly_rest_day FROM payroll_employees WHERE company_id=$1 AND weekly_rest_day IS NOT NULL ORDER BY employee_code`, [req.user!.companyId]);
    return reply.send({ ok: true, data: { defaultDay: s.rows[0]?.default_weekly_rest_day ?? null, overrides: e.rows } });
  });
  app.put('/weekly-rest', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!can(req.user, 'edit')) return deny(reply);
    const p = z.object({ defaultDay: z.number().int().min(0).max(6).nullable().optional(), employeeId: z.string().uuid().optional(), employeeDay: z.number().int().min(-1).max(6).nullable().optional() }).safeParse(req.body);
    if (!p.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const { companyId, sub: userId } = req.user!;
    const client = await pool().connect();
    try {
      await client.query('BEGIN');
      if (p.data.defaultDay !== undefined) {
        await client.query(`INSERT INTO hr_settings (company_id, require_review, default_weekly_rest_day, updated_by_user_id, updated_at) VALUES ($1,false,$2,$3,now()) ON CONFLICT (company_id) DO UPDATE SET default_weekly_rest_day=EXCLUDED.default_weekly_rest_day, updated_by_user_id=EXCLUDED.updated_by_user_id, updated_at=now()`, [companyId, p.data.defaultDay, userId]);
        await insertAuditLog(client, { companyId, userId, action: 'WEEKLY_REST_DEFAULT_CHANGED', entityType: 'hr_settings', entityId: companyId, details: { day: p.data.defaultDay } });
      }
      if (p.data.employeeId && p.data.employeeDay !== undefined) {
        const r = await client.query(`UPDATE payroll_employees SET weekly_rest_day=$3 WHERE id=$1 AND company_id=$2`, [p.data.employeeId, companyId, p.data.employeeDay]);
        if (!r.rowCount) { await client.query('ROLLBACK'); return sendError(reply, 404, 'الموظف غير موجود', 'NOT_FOUND'); }
        await insertAuditLog(client, { companyId, userId, action: 'WEEKLY_REST_EMPLOYEE_CHANGED', entityType: 'payroll_employee', entityId: p.data.employeeId, details: { day: p.data.employeeDay } });
      }
      // تأخير يوم الراحة لا يُخصم: الأيام المفتوحة يُعاد حسابها (فرع مصر وحده).
      await recomputeLate(client, companyId, { from: '2000-01-01', to: '2100-12-31', employeeIds: p.data.defaultDay === undefined && p.data.employeeId ? [p.data.employeeId] : undefined });
      await client.query('COMMIT');
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
    return reply.send({ ok: true });
  });
};
