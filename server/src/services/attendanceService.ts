import type { PoolClient } from 'pg';
import { todayYmd } from '../utils/businessDate.js';
import { isWeeklyRestDate, resolveRestDay, sqlIsWeeklyRest } from './hr/weeklyRest.js';
import { summarizeMonthlyStatuses, type MonthlyStatusSummary } from './hr/attendanceStatus.js';
import { computeMonthlyOvertime, type OvertimeMonthResult } from './hr/overtime.js';
import { getPool } from '../db/pool.js';
import { isWithinService } from './hr/servicePeriod.js';
import { computeAnnualLeaveBalance } from './hr/leaveBalance.js';
import { leaveNeedsApproval, validateLeaveApproval } from './hr/leaveApproval.js';
import { effectiveWageOn, loadWageHistories, applyDueWageChanges } from './hr/employeeWageService.js';
import { computeMonthDetail } from './hr/hrReportService.js';
import { isReviewRequired } from './hr/hrSettings.js';
import { loadMonthRules } from './hr/egyptRules.js';
import { isLateDay, isSalaryPaid, pendingDecisionDays, recomputeLate } from './hr/shiftRules.js';

type ServiceErrorCode = 'VALIDATION' | 'NOT_FOUND' | 'EARLY_LEAVE_REASON_REQUIRED' | 'MISSING_DAYS' | 'PAID_MONTH';

function fail(message: string, code: ServiceErrorCode): never {
  throw Object.assign(new Error(message), { code });
}

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export type AttendanceImportRowInput = {
  fingerprintCode: string;
  nameInFile: string;
  attendanceDate: string;
  checkInTime?: string | null;
  checkOutTime?: string | null;
  totalHours: number;
};

export type AttendanceImportResult = {
  imported: number;
  updated: number;
  protectedSkipped: number;
  /** صفوف ناقصة (حضور بلا انصراف أو العكس) لم تُستبدَل بها سجلات كاملة مستوردة سابقاً. */
  incompleteKept: number;
  /** صفوف خارج مدة خدمة الموظف (قبل التعيين أو بعد انتهاء الخدمة) لم تُستورد. */
  outsideService: number;
  /** أيام شهر خرج راتبه (فرع مصر): لم تُضف ولم تُعدَّل. */
  paidSkipped: number;
  unmatched: Array<{ fingerprintCode: string; nameInFile: string; count: number }>;
};

/** يستورد صفوف حضور يومية (مُحلَّلة مسبقاً بالمتصفح من ملف بصمة متعدد الأوراق)
 * — يربط كل صف برقم بصمة الموظف (لا بالاسم)، يتجاوز أي سجل يوم تم تعديله يدوياً
 * من قبل (source='MANUAL') بدل استبداله صمتاً، ويُرجع قائمة أرقام بصمة غير
 * مرتبطة بأي موظف لمراجعتها. */
export async function importAttendanceRows(
  client: PoolClient,
  input: { companyId: string; fileName: string; rows: AttendanceImportRowInput[] },
): Promise<AttendanceImportResult> {
  if (!input.rows.length) fail('لا توجد صفوف للاستيراد', 'VALIDATION');

  const employees = await client.query<{ id: string; fingerprint_code: string; hire_date: string | null; termination_date: string | null }>(
    `SELECT id, fingerprint_code, hire_date::text AS hire_date, termination_date::text AS termination_date
       FROM payroll_employees WHERE company_id = $1 AND fingerprint_code IS NOT NULL`,
    [input.companyId],
  );
  const employeeByFingerprint = new Map(employees.rows.map((e) => [e.fingerprint_code, e.id]));
  const serviceByEmployee = new Map(employees.rows.map((e) => [e.id, { hire: e.hire_date, term: e.termination_date }]));
  let outsideService = 0;
  let paidSkipped = 0;
  const paidMonths = new Map<string, boolean>();

  let imported = 0;
  let updated = 0;
  let protectedSkipped = 0;
  let incompleteKept = 0;
  const touchedMonths = new Map<string, [string, string]>();
  const unmatchedCounts = new Map<string, { nameInFile: string; count: number }>();

  for (const row of input.rows) {
    const employeeId = employeeByFingerprint.get(row.fingerprintCode);
    if (!employeeId) {
      const existing = unmatchedCounts.get(row.fingerprintCode);
      if (existing) existing.count++;
      else unmatchedCounts.set(row.fingerprintCode, { nameInFile: row.nameInFile, count: 1 });
      continue;
    }

    // لا يُحتسب حضور خارج مدة خدمة الموظف (قبل التعيين أو بعد انتهاء الخدمة).
    const svc = serviceByEmployee.get(employeeId);
    if (svc && !isWithinService(row.attendanceDate, svc.hire, svc.term)) {
      outsideService++;
      continue;
    }

    const monthKey = `${employeeId}|${row.attendanceDate.slice(0, 7)}`;
    if (!paidMonths.has(monthKey)) paidMonths.set(monthKey, await isSalaryPaid(client, input.companyId, employeeId, row.attendanceDate));
    if (paidMonths.get(monthKey)) {
      paidSkipped++;
      continue;
    }

    const existingRecord = await client.query<{ id: string; source: string; check_in_time: string | null; check_out_time: string | null }>(
      `SELECT id, source, check_in_time, check_out_time FROM attendance_daily_records WHERE company_id=$1 AND employee_id=$2 AND attendance_date=$3::date`,
      [input.companyId, employeeId, row.attendanceDate],
    );
    if (existingRecord.rows.length && existingRecord.rows[0].source === 'MANUAL') {
      protectedSkipped++;
      continue;
    }

    // ملف جزئي/ناقص لا يستبدل سجلاً كاملاً مستورداً سابقاً (حضور وانصراف معاً) بسجل ناقص.
    const incomingIncomplete = !(row.checkInTime && row.checkOutTime);
    const existingComplete = existingRecord.rows.length
      && existingRecord.rows[0].check_in_time && existingRecord.rows[0].check_out_time;
    if (incomingIncomplete && existingComplete) {
      incompleteKept++;
      continue;
    }

    if (existingRecord.rows.length) {
      await client.query(
        `UPDATE attendance_daily_records
         SET check_in_time=$1, check_out_time=$2, total_hours=$3, source='IMPORTED', source_file=$4, updated_at=now()
         WHERE id=$5`,
        [row.checkInTime ?? null, row.checkOutTime ?? null, round2(row.totalHours), input.fileName, existingRecord.rows[0].id],
      );
      updated++;
    } else {
      await client.query(
        `INSERT INTO attendance_daily_records (company_id, employee_id, attendance_date, check_in_time, check_out_time, total_hours, source, source_file)
         VALUES ($1,$2,$3::date,$4,$5,$6,'IMPORTED',$7)`,
        [input.companyId, employeeId, row.attendanceDate, row.checkInTime ?? null, row.checkOutTime ?? null, round2(row.totalHours), input.fileName],
      );
      imported++;
    }
    touchedMonths.set(monthKey, [employeeId, row.attendanceDate]);
  }
  for (const [employeeId, date] of touchedMonths.values()) await clearAttendanceReview(client, input.companyId, employeeId, date);
  // C-100: التأخير من وردية اليوم (فرع مصر، شهر له قاعدة تأخير).
  if (touchedMonths.size) {
    const dates = input.rows.map((r) => r.attendanceDate).sort();
    await recomputeLate(client, input.companyId, { from: dates[0]!, to: dates.at(-1)!, employeeIds: [...new Set([...touchedMonths.values()].map(([id]) => id))] });
  }

  return {
    imported,
    updated,
    protectedSkipped,
    incompleteKept,
    outsideService,
    paidSkipped,
    unmatched: Array.from(unmatchedCounts.entries()).map(([fingerprintCode, v]) => ({
      fingerprintCode,
      nameInFile: v.nameInFile,
      count: v.count,
    })),
  };
}

export async function listAttendanceRecords(
  companyId: string,
  filters: { employeeId?: string; dateFrom?: string; dateTo?: string },
) {
  const pool = getPool();
  const conditions = ['ar.company_id = $1'];
  const params: unknown[] = [companyId];
  if (filters.employeeId) {
    params.push(filters.employeeId);
    conditions.push(`ar.employee_id = $${params.length}`);
  }
  if (filters.dateFrom) {
    params.push(filters.dateFrom);
    conditions.push(`ar.attendance_date >= $${params.length}::date`);
  }
  if (filters.dateTo) {
    params.push(filters.dateTo);
    conditions.push(`ar.attendance_date <= $${params.length}::date`);
  }
  const res = await pool.query(
    `SELECT ar.id, ar.employee_id, e.employee_code, e.full_name, ar.attendance_date,
            ar.check_in_time, ar.check_out_time, ar.late_minutes, ar.permission_minutes,
            ar.total_hours, ar.day_type, ar.status_code, ${sqlIsWeeklyRest('ar.attendance_date')} AS is_weekly_rest,
            ar.ot_day_hours, ar.ot_night_hours, ar.ot_holiday1_hours, ar.ot_holiday2_hours, ar.source, ar.source_file, ar.edited_at, ar.edit_reason,
            ar.late_source, ar.needs_shift_decision, ar.shift_type_id, ar.single_punch_confirmed, st.name AS shift_name, sg.name AS suggested_shift_name,
            u.username AS edited_by
     FROM attendance_daily_records ar
     JOIN payroll_employees e ON e.id = ar.employee_id
     LEFT JOIN users u ON u.id = ar.edited_by_user_id
     LEFT JOIN attendance_shift_types st ON st.id = ar.shift_type_id AND st.company_id = ar.company_id
     LEFT JOIN attendance_shift_types sg ON sg.id = ar.suggested_shift_type_id AND sg.company_id = ar.company_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY ar.attendance_date DESC, e.full_name ASC
     LIMIT 2000`,
    params,
  );
  return res.rows;
}

export async function updateAttendanceRecordManual(
  client: PoolClient,
  input: {
    companyId: string;
    userId: string | null;
    id: string;
    checkInTime?: string | null;
    checkOutTime?: string | null;
    /** C-100: مسح دخول أو خروج خاطئ، بسبب إلزامي. الوقت الفارغ وحده لا يمسح شيئاً. */
    clearCheckIn?: boolean;
    clearCheckOut?: boolean;
    /** في فرع مصر: null = ارجع لحساب البرنامج. */
    lateMinutes?: number | null;
    permissionMinutes?: number;
    dayType?: 'WORK' | 'REST' | 'HOLIDAY';
    /** TASK 018: ساعات الإضافي اليومية (undefined = بلا تغيير). */
    otDayHours?: number;
    otNightHours?: number;
    otHoliday1Hours?: number;
    otHoliday2Hours?: number;
    /** اختياري: يُسجَّل المستخدم والتاريخ والتعديل في سجل التدقيق في كل الأحوال. */
    reason?: string | null;
  },
) {
  const existing = await client.query<{ check_in_time: string | null; check_out_time: string | null; employee_id: string; attendance_date: string; late_minutes: string; late_source: string | null }>(
    `SELECT check_in_time, check_out_time, employee_id, attendance_date::text AS attendance_date, late_minutes::text AS late_minutes, late_source FROM attendance_daily_records WHERE id=$1 AND company_id=$2`,
    [input.id, input.companyId],
  );
  if (!existing.rows.length) fail('سجل الحضور غير موجود', 'NOT_FOUND');

  const cur = existing.rows[0];
  const hasReason = (input.reason?.trim().length ?? 0) >= 3;
  if ((input.clearCheckIn || input.clearCheckOut) && !hasReason) fail('اكتب سبب مسح الوقت (3 أحرف على الأقل)', 'VALIDATION');
  const rules = await loadMonthRules(client, input.companyId, Number(cur.attendance_date.slice(0, 4)), Number(cur.attendance_date.slice(5, 7)));
  let lateMinutes = input.lateMinutes ?? null;
  let lateSource = cur.late_source;
  if (rules.server) {
    const approved = await client.query(
      `SELECT 1 FROM monthly_attendance_reviews WHERE company_id=$1 AND employee_id=$2 AND period_year=$3 AND period_month=$4 AND status='APPROVED'`,
      [input.companyId, cur.employee_id, Number(cur.attendance_date.slice(0, 4)), Number(cur.attendance_date.slice(5, 7))]);
    if (approved.rows.length) fail('هذا الشهر معتمد. أعد فتحه قبل تعديل الحضور', 'VALIDATION');
    if (await isSalaryPaid(client, input.companyId, cur.employee_id, cur.attendance_date)) fail('راتب هذا الشهر مؤكد أو مدفوع. اعكس المسير قبل تعديل الحضور', 'VALIDATION');
  }
  if (rules.late) {
    if (input.lateMinutes === null) { lateMinutes = 0; lateSource = 'AUTO'; }
    else if (input.lateMinutes !== undefined && Math.abs(input.lateMinutes - Number(cur.late_minutes)) > 0.005) {
      if (!hasReason) fail('التأخير يحسبه البرنامج من الوردية. لتغييره يدوياً اكتب السبب (3 أحرف على الأقل)', 'VALIDATION');
      lateSource = 'MANUAL';
    }
  }
  const checkInTime = input.clearCheckIn ? null : input.checkInTime !== undefined ? input.checkInTime : cur.check_in_time;
  const checkOutTime = input.clearCheckOut ? null : input.checkOutTime !== undefined ? input.checkOutTime : cur.check_out_time;
  let totalHours = 0;
  if (checkInTime && checkOutTime) {
    const [ih, im] = String(checkInTime).split(':').map(Number);
    const [oh, om] = String(checkOutTime).split(':').map(Number);
    let diff = (oh * 60 + om) - (ih * 60 + im);
    if (diff < 0) diff += 24 * 60;
    totalHours = round2(diff / 60);
  }

  const row = await client.query(
    `UPDATE attendance_daily_records SET
       check_in_time = CASE WHEN $15 THEN NULL ELSE COALESCE($3, check_in_time) END,
       check_out_time = CASE WHEN $16 THEN NULL ELSE COALESCE($4, check_out_time) END,
       late_source = $17,
       late_minutes = COALESCE($5, late_minutes),
       permission_minutes = COALESCE($6, permission_minutes),
       total_hours = $7,
       day_type = COALESCE($8, day_type),
       ot_day_hours = COALESCE($11, ot_day_hours),
       ot_night_hours = COALESCE($12, ot_night_hours),
       ot_holiday1_hours = COALESCE($13, ot_holiday1_hours),
       ot_holiday2_hours = COALESCE($14, ot_holiday2_hours),
       source = 'MANUAL',
       edited_by_user_id = $9,
       edited_at = now(),
       edit_reason = $10,
       updated_at = now()
     WHERE id=$1 AND company_id=$2
     RETURNING *`,
    [
      input.id,
      input.companyId,
      input.checkInTime ?? null,
      input.checkOutTime ?? null,
      lateMinutes,
      input.permissionMinutes ?? null,
      totalHours,
      input.dayType ?? null,
      input.userId,
      input.reason?.trim() || null,
      input.otDayHours ?? null,
      input.otNightHours ?? null,
      input.otHoliday1Hours ?? null,
      input.otHoliday2Hours ?? null,
      input.clearCheckIn === true,
      input.clearCheckOut === true,
      lateSource,
    ],
  );
  await clearAttendanceReview(client, input.companyId, existing.rows[0].employee_id, existing.rows[0].attendance_date);
  if (rules.late) {
    await recomputeLate(client, input.companyId, { from: cur.attendance_date, to: cur.attendance_date, employeeIds: [cur.employee_id] });
    return (await client.query(`SELECT * FROM attendance_daily_records WHERE id=$1 AND company_id=$2`, [input.id, input.companyId])).rows[0];
  }
  return row.rows[0];
}

// ─── أنواع الشفتات ──────────────────────────────────────────────────────────

export async function listShiftTypes(companyId: string) {
  const pool = getPool();
  const res = await pool.query(
    `SELECT id, code, name, start_time, end_time, crosses_midnight, break_minutes FROM attendance_shift_types
     WHERE company_id=$1 ORDER BY name ASC`,
    [companyId],
  );
  return res.rows;
}

export async function createShiftType(
  client: PoolClient,
  input: { companyId: string; code: string; name: string; startTime: string; endTime: string; crossesMidnight: boolean; breakMinutes: number },
) {
  const row = await client.query(
    `INSERT INTO attendance_shift_types (company_id, code, name, start_time, end_time, crosses_midnight, break_minutes)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id, code, name, start_time, end_time, crosses_midnight, break_minutes`,
    [input.companyId, input.code.trim(), input.name.trim(), input.startTime, input.endTime, input.crossesMidnight, input.breakMinutes],
  );
  return row.rows[0];
}

// ─── كشف الانتظام الشهري ────────────────────────────────────────────────────

function minutesBetween(a: string, b: string): number {
  const [ah, am] = a.split(':').map(Number);
  const [bh, bm] = b.split(':').map(Number);
  return bh * 60 + bm - (ah * 60 + am);
}

export type MonthlyAttendanceSummary = {
  employeeId: string;
  employeeCode: string;
  fullName: string;
  periodMonth: number;
  periodYear: number;
  status: 'DRAFT' | 'APPROVED';
  daysPresent: number;
  totalHours: number;
  totalLateMinutes: number;
  totalPermissionMinutes: number;
  approvedAt: string | null;
  approvedBy: string | null;
  notes: string | null;
  /** C-068: مراجعة قبل الاعتماد (الحالة في القاعدة تبقى DRAFT). */
  reviewedAt: string | null;
  reviewedBy: string | null;
  /** أيام ضمن الخدمة، ليست راحة أسبوعية، بلا بصمة ولا حالة. وإن لم ينتهِ الشهر فمنها أيام لم تأتِ بعد. */
  missingDates: string[];
  monthEnded: boolean;
  /** C-100: أيام بدها قرار (وردية أو بصمة واحدة): لا يُحسب تأخيرها أو بدلها، وبعد الاعتماد لا تُعدَّل. */
  pendingDecisions: number;
};

const lastDayOf = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);

/** C-068: الأيام غير المسجلة لكل موظف في شهر. يوم معلَّم عطلة أو راحة في سجله يُعدّ مسجلاً. */
export async function missingAttendanceDates(
  db: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }, companyId: string, year: number, month: number, employeeId?: string,
): Promise<Map<string, string[]>> {
  const last = lastDayOf(year, month);
  const first = `${last.slice(0, 7)}-01`;
  const emps = await db.query(
    `SELECT e.id, e.hire_date::text AS hire_date, e.termination_date::text AS termination_date, e.weekly_rest_day,
            (SELECT hs.default_weekly_rest_day FROM hr_settings hs WHERE hs.company_id = e.company_id) AS branch_rest_day
       FROM payroll_employees e WHERE e.company_id=$1 ${employeeId ? 'AND e.id=$2' : ''}`,
    employeeId ? [companyId, employeeId] : [companyId],
  );
  const recs = await db.query(
    `SELECT employee_id, attendance_date::text AS d FROM attendance_daily_records
      WHERE company_id=$1 AND attendance_date BETWEEN $2::date AND $3::date ${employeeId ? 'AND employee_id=$4' : ''}
        AND (check_in_time IS NOT NULL OR check_out_time IS NOT NULL OR status_code IS NOT NULL OR day_type <> 'WORK')`,
    employeeId ? [companyId, first, last, employeeId] : [companyId, first, last],
  );
  const recorded = new Set(recs.rows.map((r) => `${r.employee_id}|${r.d.slice(0, 10)}`));
  const out = new Map<string, string[]>();
  for (const e of emps.rows) {
    const rest = resolveRestDay(e.weekly_rest_day, e.branch_rest_day);
    const missing: string[] = [];
    for (let n = 1; n <= Number(last.slice(8)); n++) {
      const d = `${last.slice(0, 8)}${String(n).padStart(2, '0')}`;
      if (isWithinService(d, e.hire_date, e.termination_date) && !isWeeklyRestDate(d, rest) && !recorded.has(`${e.id}|${d}`)) missing.push(d);
    }
    out.set(e.id, missing);
  }
  return out;
}

/** C-068: أي تعديل حضور بعد المراجعة يمسحها، فما رآه المراجع تغيّر. الشهر المعتمد لا يُمسّ. */
export async function clearAttendanceReview(client: PoolClient, companyId: string, employeeId: string, date: string): Promise<void> {
  await client.query(
    `UPDATE monthly_attendance_reviews SET reviewed_at=NULL, reviewed_by_user_id=NULL, updated_at=now()
      WHERE company_id=$1 AND employee_id=$2 AND period_year=$3 AND period_month=$4 AND status='DRAFT' AND reviewed_at IS NOT NULL`,
    [companyId, employeeId, Number(date.slice(0, 4)), Number(date.slice(5, 7))],
  );
}

/** يحسب كشف انتظام شهري حيّاً من attendance_daily_records + الشفت المُعيَّن
 * للموظف (تأخير = دخول بعد بداية الشفت، إذن = خروج قبل نهاية الشفت) — أو يُعيد
 * السجل المُجمَّد إن كان الشهر معتمَداً مسبقاً لهذا الموظف. */
export async function computeMonthlyAttendanceSummaries(
  companyId: string,
  periodMonth: number,
  periodYear: number,
  employeeId?: string,
): Promise<MonthlyAttendanceSummary[]> {
  const pool = getPool();
  const employeesRes = await pool.query<{
    id: string;
    employee_code: string;
    full_name: string;
    shift_start: string | null;
    shift_end: string | null;
    shift_crosses_midnight: boolean | null;
  }>(
    `SELECT e.id, e.employee_code, e.full_name, s.start_time AS shift_start, s.end_time AS shift_end, s.crosses_midnight AS shift_crosses_midnight
     FROM payroll_employees e
     LEFT JOIN attendance_shift_types s ON s.id = e.shift_type_id
     WHERE e.company_id = $1 AND e.status = 'ACTIVE' ${employeeId ? 'AND e.id = $2' : ''}
     ORDER BY e.full_name ASC`,
    employeeId ? [companyId, employeeId] : [companyId],
  );

  const approvedRes = await pool.query<{
    employee_id: string;
    status: string;
    days_present: number;
    total_hours: string;
    total_late_minutes: string;
    total_permission_minutes: string;
    approved_at: string | null;
    notes: string | null;
    approved_by: string | null;
    reviewed_at: string | null;
    reviewed_by: string | null;
  }>(
    `SELECT m.employee_id, m.status, m.days_present, m.total_hours, m.total_late_minutes, m.total_permission_minutes,
            m.approved_at, m.notes, u.username AS approved_by, m.reviewed_at, COALESCE(NULLIF(ur.full_name, ''), ur.username) AS reviewed_by
     FROM monthly_attendance_reviews m
     LEFT JOIN users u ON u.id = m.approved_by_user_id
     LEFT JOIN users ur ON ur.id = m.reviewed_by_user_id
     WHERE m.company_id=$1 AND m.period_month=$2 AND m.period_year=$3`,
    [companyId, periodMonth, periodYear],
  );
  const approvedByEmployee = new Map(approvedRes.rows.filter((r) => r.status === 'APPROVED').map((r) => [r.employee_id, r]));
  const reviewByEmployee = new Map(approvedRes.rows.map((r) => [r.employee_id, r]));
  const missing = await missingAttendanceDates(pool, companyId, periodYear, periodMonth, employeeId);
  const monthEnded = todayYmd() > lastDayOf(periodYear, periodMonth);
  const reviewInfo = (id: string) => ({
    reviewedAt: reviewByEmployee.get(id)?.reviewed_at ?? null,
    reviewedBy: reviewByEmployee.get(id)?.reviewed_by ?? null,
    missingDates: missing.get(id) ?? [],
    monthEnded,
  });

  // C-100: مع قاعدة التأخير، المجموع من القيم اليومية نفسها التي يُخصم منها، والانصراف المبكر ليس إذناً.
  const monthRules = await loadMonthRules(pool, companyId, periodYear, periodMonth);
  const lateRule = monthRules.late;

  const results: MonthlyAttendanceSummary[] = [];
  for (const emp of employeesRes.rows) {
    const approved = approvedByEmployee.get(emp.id);
    if (approved) {
      const actualPresentRes = await pool.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM attendance_daily_records
          WHERE company_id=$1 AND employee_id=$2
            AND EXTRACT(MONTH FROM attendance_date) = $3 AND EXTRACT(YEAR FROM attendance_date) = $4
            AND (check_in_time IS NOT NULL OR check_out_time IS NOT NULL)`,
        [companyId, emp.id, periodMonth, periodYear],
      );
      results.push({
        employeeId: emp.id,
        employeeCode: emp.employee_code,
        fullName: emp.full_name,
        periodMonth,
        periodYear,
        status: 'APPROVED',
        daysPresent: actualPresentRes.rows[0]?.cnt ?? 0,
        totalHours: Number(approved.total_hours),
        totalLateMinutes: Number(approved.total_late_minutes),
        totalPermissionMinutes: Number(approved.total_permission_minutes),
        approvedAt: approved.approved_at,
        approvedBy: approved.approved_by,
        notes: approved.notes,
        ...reviewInfo(emp.id),
        pendingDecisions: 0,
      });
      continue;
    }

    const daily = await pool.query<{
      check_in_time: string | null; check_out_time: string | null; total_hours: string; late_minutes: string; permission_minutes: string;
      day_type: string; status_code: string | null; date: string; weekly_rest_day: number | null; branch_rest_day: number | null;
    }>(
      `SELECT check_in_time, check_out_time, total_hours, late_minutes, permission_minutes, day_type, status_code, attendance_date::text AS date,
              (SELECT e.weekly_rest_day FROM payroll_employees e WHERE e.id = employee_id) AS weekly_rest_day,
              (SELECT hs.default_weekly_rest_day FROM hr_settings hs WHERE hs.company_id = $1) AS branch_rest_day
         FROM attendance_daily_records
       WHERE company_id=$1 AND employee_id=$2
         AND EXTRACT(MONTH FROM attendance_date) = $3 AND EXTRACT(YEAR FROM attendance_date) = $4`,
      [companyId, emp.id, periodMonth, periodYear],
    );

    let totalHours = 0;
    let totalLate = 0;
    let totalPermission = 0;
    let daysPresent = 0;
    for (const d of daily.rows) {
      if (d.check_in_time || d.check_out_time) daysPresent += 1;
      totalHours += Number(d.total_hours) || 0;
      if (lateRule) {
        if (isLateDay({ dayType: d.day_type, statusCode: d.status_code, date: d.date }, resolveRestDay(d.weekly_rest_day, d.branch_rest_day))) {
          totalLate += Number(d.late_minutes) || 0;
          totalPermission += Number(d.permission_minutes) || 0;
        }
        continue;
      }
      if (emp.shift_start && d.check_in_time) {
        const lateMin = minutesBetween(emp.shift_start, d.check_in_time.slice(0, 5));
        if (lateMin > 0) totalLate += lateMin;
      }
      if (emp.shift_end && d.check_out_time) {
        const earlyMin = minutesBetween(d.check_out_time.slice(0, 5), emp.shift_end);
        if (earlyMin > 0) totalPermission += earlyMin;
      }
    }

    results.push({
      employeeId: emp.id,
      employeeCode: emp.employee_code,
      fullName: emp.full_name,
      periodMonth,
      periodYear,
      status: 'DRAFT',
      daysPresent,
      totalHours: round2(totalHours),
      totalLateMinutes: round2(totalLate),
      totalPermissionMinutes: round2(totalPermission),
      approvedAt: null,
      approvedBy: null,
      notes: null,
      ...reviewInfo(emp.id),
      pendingDecisions: monthRules.server ? await pendingDecisionDays(pool, companyId, periodYear, periodMonth, [emp.id]) : 0,
    });
  }

  return results;
}

/** يعتمد كشف الانتظام الشهري لموظف — يُحسَب الآن ويُجمَّد (لا يُعاد حسابه
 * تلقائياً بعد ذلك حتى لو عُدِّل حضوره لاحقاً)، فيصبح أساساً موثوقاً لحساب
 * الراتب (المرحلة 4). محاولة اعتماد شهر مُعتمَد مسبقاً تُرفَض بوضوح. */
export async function approveMonthlyAttendanceReview(
  client: PoolClient,
  input: { companyId: string; userId: string | null; employeeId: string; periodMonth: number; periodYear: number; notes?: string | null; confirmMissing?: { reason: string | null } | null },
) {
  const existing = await client.query(
    `SELECT id FROM monthly_attendance_reviews WHERE company_id=$1 AND employee_id=$2 AND period_month=$3 AND period_year=$4 AND status='APPROVED'`,
    [input.companyId, input.employeeId, input.periodMonth, input.periodYear],
  );
  if (existing.rows.length) fail('هذا الشهر مُعتمَد مسبقاً لهذا الموظف', 'VALIDATION');

  const summaries = await computeMonthlyAttendanceSummaries(input.companyId, input.periodMonth, input.periodYear, input.employeeId);
  const summary = summaries[0];
  if (!summary) fail('الموظف غير موجود أو غير نشط', 'NOT_FOUND');
  // خطوة المراجعة شرط قبل الاعتماد إن فعّلها المالك من إعدادات الموارد البشرية.
  if (await isReviewRequired(client, input.companyId)) {
    const rv = await client.query(
      `SELECT 1 FROM monthly_attendance_reviews WHERE company_id=$1 AND employee_id=$2 AND period_month=$3 AND period_year=$4 AND reviewed_at IS NOT NULL`,
      [input.companyId, input.employeeId, input.periodMonth, input.periodYear],
    );
    if (!rv.rows.length) fail('يجب مراجعة الكشف الشهري قبل اعتماده', 'VALIDATION');
  }
  // C-068: شهر فيه أيام غير مسجلة لا يُعتمد إلا بتأكيد صريح وسبب.
  const missingDates = (await missingAttendanceDates(client, input.companyId, input.periodYear, input.periodMonth, input.employeeId)).get(input.employeeId) ?? [];
  if (missingDates.length && (input.confirmMissing?.reason?.trim().length ?? 0) < 3) {
    fail(`لا يُعتمد الشهر: أيام غير مسجلة عددها ${missingDates.length} (${missingDates.join('، ')})${summary.monthEnded ? '' : '، والشهر لم ينتهِ بعد'}. للمتابعة أكّد واكتب السبب (3 أحرف على الأقل)`, 'MISSING_DAYS');
  }
  // لقطة كاملة تُجمَّد مع الاعتماد: الأجر الساري، الحضور، الإضافي، الإجازات والرصيد، الغياب والجزاءات، والصافي.
  const detail = await computeMonthDetail(client, input.companyId, input.employeeId, input.periodYear, input.periodMonth);

  const row = await client.query(
    `INSERT INTO monthly_attendance_reviews (
       company_id, employee_id, period_month, period_year, status,
       days_present, total_hours, total_late_minutes, total_permission_minutes,
       notes, approved_by_user_id, approved_at, snapshot
     ) VALUES ($1,$2,$3,$4,'APPROVED',$5,$6,$7,$8,$9,$10,now(),$11::jsonb)
     ON CONFLICT (company_id, employee_id, period_month, period_year)
     DO UPDATE SET status='APPROVED', days_present=$5, total_hours=$6, total_late_minutes=$7,
       total_permission_minutes=$8, notes=$9, approved_by_user_id=$10, approved_at=now(), snapshot=$11::jsonb, updated_at=now()
     RETURNING *`,
    [
      input.companyId,
      input.employeeId,
      input.periodMonth,
      input.periodYear,
      summary.daysPresent,
      summary.totalHours,
      summary.totalLateMinutes,
      summary.totalPermissionMinutes,
      input.notes ?? null,
      input.userId,
      detail ? JSON.stringify(detail) : null,
    ],
  );
  return { ...row.rows[0], missingDates };
}

/**
 * C-068: إعادة فتح شهر معتمد ليُعدَّل ثم يُراجَع ويُعتمد من جديد.
 * ممنوعة إن دخل الشهر في مسير مؤكد أو مدفوع لهذا الموظف. تعيد اللقطة القديمة لتُحفظ في سجل التدقيق قبل مسحها.
 */
export async function reopenMonthlyAttendanceReview(
  client: PoolClient,
  input: { companyId: string; employeeId: string; periodMonth: number; periodYear: number },
): Promise<{ id: string; previous: Record<string, unknown> }> {
  const cur = await client.query(
    `SELECT id, snapshot, days_present, total_hours, total_late_minutes, total_permission_minutes, notes, approved_at, approved_by_user_id, reviewed_at, reviewed_by_user_id
       FROM monthly_attendance_reviews
      WHERE company_id=$1 AND employee_id=$2 AND period_month=$3 AND period_year=$4 AND status='APPROVED' FOR UPDATE`,
    [input.companyId, input.employeeId, input.periodMonth, input.periodYear],
  );
  if (!cur.rows.length) fail('هذا الشهر غير معتمد لهذا الموظف', 'VALIDATION');
  const run = await client.query<{ payroll_no: string }>(
    `SELECT r.payroll_no FROM payroll_runs r JOIN payroll_run_lines l ON l.payroll_run_id = r.id AND l.company_id = r.company_id
      WHERE r.company_id=$1 AND l.employee_id=$2 AND r.period_month=$3 AND r.period_year=$4 AND r.status IN ('CONFIRMED','PAID')
      ORDER BY r.created_at LIMIT 1`,
    [input.companyId, input.employeeId, input.periodMonth, input.periodYear],
  );
  if (run.rows.length) fail(`لا يُعاد فتح الشهر: راتبه في المسير ${run.rows[0].payroll_no} المؤكد أو المدفوع. اعكس المسير أولاً`, 'PAID_MONTH');
  const { id, ...previous } = cur.rows[0];
  await client.query(
    `UPDATE monthly_attendance_reviews SET status='DRAFT', snapshot=NULL, approved_at=NULL, approved_by_user_id=NULL,
            reviewed_at=NULL, reviewed_by_user_id=NULL, updated_at=now() WHERE id=$1 AND company_id=$2`,
    [id, input.companyId],
  );
  return { id, previous };
}

/** مراجعة كشف شهر موظف (قبل الاعتماد). تُسجَّل باسم المراجع ووقتها، ولا تجمّد الكشف. */
export async function reviewMonthlyAttendance(
  client: PoolClient,
  input: { companyId: string; userId: string | null; employeeId: string; periodMonth: number; periodYear: number },
) {
  const approved = await client.query(
    `SELECT 1 FROM monthly_attendance_reviews WHERE company_id=$1 AND employee_id=$2 AND period_month=$3 AND period_year=$4 AND status='APPROVED'`,
    [input.companyId, input.employeeId, input.periodMonth, input.periodYear],
  );
  if (approved.rows.length) fail('هذا الشهر مُعتمَد مسبقاً', 'VALIDATION');
  const emp = await client.query(`SELECT 1 FROM payroll_employees WHERE id=$1 AND company_id=$2`, [input.employeeId, input.companyId]);
  if (!emp.rows.length) fail('الموظف غير موجود', 'NOT_FOUND');
  const row = await client.query(
    `INSERT INTO monthly_attendance_reviews (company_id, employee_id, period_month, period_year, status, reviewed_by_user_id, reviewed_at)
     VALUES ($1,$2,$3,$4,'DRAFT',$5,now())
     ON CONFLICT (company_id, employee_id, period_month, period_year)
     DO UPDATE SET reviewed_by_user_id=$5, reviewed_at=now(), updated_at=now()
     RETURNING *`,
    [input.companyId, input.employeeId, input.periodMonth, input.periodYear, input.userId],
  );
  return row.rows[0];
}

// ─── TASK 013: رموز حالات الحضور وأثرها (معاينة) ─────────────────────────────

/**
 * يضبط (أو يمسح) حالة يوم لموظف؛ وينشئ سجل اليوم إن لم يوجد (الغائب لا سجل بصمة له).
 * يرفض التعديل إن كان شهر هذا الموظف معتمداً بالمراجعة الشهرية حتى لا يتقادم ما اعتُمد.
 * لا يمسّ الرواتب إطلاقاً.
 */
export async function setAttendanceStatus(
  client: PoolClient,
  input: {
    companyId: string;
    userId: string | null;
    employeeId: string;
    date: string;
    statusCode: string | null;
    reason?: string | null;
    /** موافقة المدير المباشر على الإجازة (تُشترط للسنوية وبإذن والزواج: قبل موعدها بيوم على الأقل). */
    approvedBy?: string | null;
    approvedOn?: string | null;
    /** C-067: لمن يملك attendance.approve فقط: السماح بسنوية قبل تاريخ إتاحتها، بسبب إلزامي. null = لا صلاحية. */
    earlyLeave?: { reason: string | null } | null;
    /** C-108: الطلب الموافق عليه الذي يكتب هذا اليوم. أي طريق آخر يتركه فارغاً، فينقطع ارتباط اليوم بالطلب. */
    leaveRequestId?: string | null;
  },
): Promise<Record<string, unknown> & { id: string; earlyLeaveUsableFrom: string | null }> {
  const emp = await client.query<{ hire_date: string | null; termination_date: string | null }>(
    `SELECT hire_date::text AS hire_date, termination_date::text AS termination_date FROM payroll_employees WHERE id=$1 AND company_id=$2`,
    [input.employeeId, input.companyId],
  );
  if (!emp.rows.length) fail('الموظف غير موجود', 'NOT_FOUND');
  if (!isWithinService(input.date, emp.rows[0].hire_date, emp.rows[0].termination_date)) {
    fail('هذا التاريخ خارج مدة خدمة الموظف (قبل التعيين أو بعد انتهاء الخدمة)', 'VALIDATION');
  }
  // موافقة من حساب المدير على طلب إجازة تُقبل لليوم نفسه وبعده. التسجيل المباشر يبقى بشرط اليوم السابق.
  const approvalError = input.leaveRequestId ? null : validateLeaveApproval({ statusCode: input.statusCode, date: input.date, approvedBy: input.approvedBy, approvedOn: input.approvedOn });
  if (approvalError) fail(approvalError, 'VALIDATION');
  const hire = emp.rows[0].hire_date?.slice(0, 10);
  const usableFrom = input.statusCode === 'ANNUAL' && hire && hire >= '1990-01-01'
    ? computeAnnualLeaveBalance({ hireDate: hire, year: Number(input.date.slice(0, 4)) }).usableFrom
    : null;
  const early = usableFrom != null && input.date < usableFrom;
  if (early && (input.earlyLeave?.reason?.trim().length ?? 0) < 3) {
    const why = `الإجازة السنوية لهذا الموظف متاحة من ${usableFrom}، والتاريخ ${input.date} قبلها`;
    if (input.earlyLeave) fail(`${why}. للمتابعة اكتب سبب الاستثناء (3 أحرف على الأقل)`, 'EARLY_LEAVE_REASON_REQUIRED');
    fail(why, 'VALIDATION');
  }

  // الراحة الأسبوعية لا تُحتسب إجازة ولا غياباً ولا تُخصم من الرصيد
  if (input.statusCode && ['ANNUAL', 'CASUAL', 'PERMITTED_ABSENCE', 'UNAUTH_ABSENCE'].includes(input.statusCode)) {
    const rest = await client.query<{ r: boolean }>(`SELECT ${sqlIsWeeklyRest('$3::date')} AS r FROM payroll_employees e WHERE e.id=$1 AND e.company_id=$2`, [input.employeeId, input.companyId, input.date]);
    if (rest.rows[0]?.r) fail('هذا اليوم راحة أسبوعية للموظف — لا يُحتسب إجازة ولا غياباً ولا يُخصم من الرصيد', 'VALIDATION');
  }
  const d = new Date(`${input.date}T00:00:00Z`);
  const month = d.getUTCMonth() + 1;
  const year = d.getUTCFullYear();
  const approved = await client.query(
    `SELECT 1 FROM monthly_attendance_reviews
      WHERE company_id=$1 AND employee_id=$2 AND period_month=$3 AND period_year=$4 AND status='APPROVED'`,
    [input.companyId, input.employeeId, month, year],
  );
  if (approved.rows.length) fail('هذا الشهر معتمد بالمراجعة الشهرية — لا يمكن تعديل الحالة', 'VALIDATION');
  if (await isSalaryPaid(client, input.companyId, input.employeeId, input.date)) fail('راتب هذا الشهر مؤكد أو مدفوع. اعكس المسير قبل تعديل الحالة', 'VALIDATION');

  const row = await client.query(
    `INSERT INTO attendance_daily_records
       (company_id, employee_id, attendance_date, status_code, source, edited_by_user_id, edited_at, edit_reason,
        leave_approved_by, leave_approved_on, leave_reason, leave_request_id)
     VALUES ($1,$2,$3::date,$4,'MANUAL',$5,now(),$6,$7,$8::date,$9,$10)
     ON CONFLICT (company_id, employee_id, attendance_date) DO UPDATE SET
       status_code = EXCLUDED.status_code,
       source = 'MANUAL',
       edited_by_user_id = EXCLUDED.edited_by_user_id,
       edited_at = now(),
       edit_reason = EXCLUDED.edit_reason,
       leave_approved_by = EXCLUDED.leave_approved_by,
       leave_approved_on = EXCLUDED.leave_approved_on,
       leave_reason = EXCLUDED.leave_reason,
       leave_request_id = EXCLUDED.leave_request_id,
       updated_at = now()
     RETURNING *`,
    [input.companyId, input.employeeId, input.date, input.statusCode, input.userId, input.reason?.trim() || null,
      leaveNeedsApproval(input.statusCode) ? input.approvedBy?.trim() || null : null,
      leaveNeedsApproval(input.statusCode) ? input.approvedOn?.slice(0, 10) || null : null,
      input.statusCode && input.statusCode !== 'UNAUTH_ABSENCE' ? input.reason?.trim() || null : null,
      input.leaveRequestId ?? null],
  );
  await clearAttendanceReview(client, input.companyId, input.employeeId, input.date);
  await recomputeLate(client, input.companyId, { from: input.date, to: input.date, employeeIds: [input.employeeId] });
  return { ...row.rows[0], earlyLeaveUsableFrom: early ? usableFrom : null };
}

export type MonthlyEffectsRow = {
  employeeId: string;
  employeeCode: string;
  fullName: string;
  salaryPeriod: string;
  /** الأجر الشامل المُدخل للموظف (أجر اليوم = ÷30 للشهري فقط). */
  comprehensiveWage: number;
  /** TASK 016: ساعات يوم العمل لأجر الساعة (8 افتراضياً إن لم تُحدَّد) ونسبة الأساسي إن حُدّدت. */
  workdayHours: number;
  baseSharePercent: number | null;
  /** أسبوعي: لا قاعدة HR لأجر اليوم له — تُعرض العدّادات دون مبالغ. */
  moneyComputed: boolean;
  summary: MonthlyStatusSummary;
  /** TASK 018: إضافي الشهر من الساعات اليومية المُدخَلة (بفئات الملف الأربع). */
  overtime: OvertimeMonthResult & { hours: { day: number; night: number; holiday1: number; holiday2: number } };
};

/** معاينة أثر حالات شهر على الراتب والرصيد لكل موظف نشط (قراءة فقط، لا ترحيل). */
export async function computeMonthlyStatusEffects(
  companyId: string,
  year: number,
  month: number,
  employeeId?: string,
): Promise<MonthlyEffectsRow[]> {
  const pool = getPool();
  await applyDueWageChanges(pool, companyId);
  const emps = await pool.query<{ id: string; employee_code: string; full_name: string; salary_period: string; base_salary: string; workday_hours: string | null; base_share_percent: string | null; hire_date: string | null; termination_date: string | null }>(
    `SELECT id, employee_code, full_name, salary_period, base_salary, workday_hours, base_share_percent,
            hire_date::text AS hire_date, termination_date::text AS termination_date
       FROM payroll_employees
      WHERE company_id=$1 AND is_active = true ${employeeId ? 'AND id=$2' : ''}
      ORDER BY employee_code`,
    employeeId ? [companyId, employeeId] : [companyId],
  );
  const from = `${year}-${String(month).padStart(2, '0')}-01`;
  const to = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
  const histories = await loadWageHistories(pool, companyId, employeeId ? [employeeId] : undefined);
  const serviceOf = new Map(emps.rows.map((x) => [x.id, x]));
  const recs = await pool.query<{ employee_id: string; attendance_date: string; status_code: string | null }>(
    `SELECT employee_id, attendance_date::text AS attendance_date, status_code
       FROM attendance_daily_records
      WHERE company_id=$1 AND status_code IS NOT NULL
        AND attendance_date BETWEEN $2::date AND $3::date
      ORDER BY attendance_date`,
    [companyId, from, to],
  );
  // ساعات الإضافي اليومية المُدخَلة للشهر مجمّعة لكل موظف.
  const ot = await pool.query<{ employee_id: string; d: string; n: string; h1: string; h2: string }>(
    `SELECT employee_id,
            COALESCE(SUM(ot_day_hours),0)::text AS d, COALESCE(SUM(ot_night_hours),0)::text AS n,
            COALESCE(SUM(ot_holiday1_hours),0)::text AS h1, COALESCE(SUM(ot_holiday2_hours),0)::text AS h2
       FROM attendance_daily_records
      WHERE company_id=$1 AND attendance_date BETWEEN $2::date AND $3::date
      GROUP BY employee_id`,
    [companyId, from, to],
  );
  const otByEmp = new Map(
    ot.rows.map((r) => [r.employee_id, { day: Number(r.d), night: Number(r.n), holiday1: Number(r.h1), holiday2: Number(r.h2) }]),
  );
  const byEmp = new Map<string, { date: string; status: string | null }[]>();
  for (const r of recs.rows) {
    const sv = serviceOf.get(r.employee_id);
    if (sv && !isWithinService(r.attendance_date.slice(0, 10), sv.hire_date, sv.termination_date)) continue;
    const arr = byEmp.get(r.employee_id) ?? [];
    arr.push({ date: r.attendance_date.slice(0, 10), status: r.status_code });
    byEmp.set(r.employee_id, arr);
  }
  return emps.rows.map((e) => {
    const monthly = e.salary_period === 'monthly';
    // الأجر الساري في أول يوم من الشهر (التغيير المؤرخ يسري من تاريخه فقط ولا يغيّر الأشهر السابقة).
    const wage = effectiveWageOn(histories, e.id, Number(e.base_salary), from);
    const hrs = otByEmp.get(e.id) ?? { day: 0, night: 0, holiday1: 0, holiday2: 0 };
    const workday = e.workday_hours != null ? Number(e.workday_hours) : 8;
    return {
      employeeId: e.id,
      employeeCode: e.employee_code,
      fullName: e.full_name,
      salaryPeriod: e.salary_period,
      comprehensiveWage: wage,
      workdayHours: e.workday_hours != null ? Number(e.workday_hours) : 8,
      baseSharePercent: e.base_share_percent != null ? Number(e.base_share_percent) : null,
      moneyComputed: monthly,
      summary: summarizeMonthlyStatuses(byEmp.get(e.id) ?? [], monthly ? wage : 0, year, month),
      overtime: {
        ...computeMonthlyOvertime(
          { DAY: hrs.day, NIGHT: hrs.night, HOLIDAY_X1: hrs.holiday1, HOLIDAY_X2: hrs.holiday2 },
          monthly ? wage : 0,
          workday,
        ),
        hours: hrs,
      },
    };
  });
}

// ─── TASK 019: إنشاء موظفين من أرقام بصمة غير مرتبطة ─────────────────────────────

export type FingerprintEmployeeInput = { fingerprintCode: string; nameInFile: string };

/**
 * ينشئ موظفين بالاسم ورقم البصمة فقط (أجر 0، نشطون) من قائمة يختارها المحاسب بعد الاستيراد،
 * ليُكملوا بياناتهم لاحقاً (الأجر، القسم…) أو بمطابقتهم مع ملف المرتبات. اختياري بالكامل: الاستيراد
 * لا ينشئ شيئاً من تلقاء نفسه لأن الملفات قد تحتوي رموزاً ليست موظفين.
 * الموجود برقم البصمة نفسه لا يُكرَّر ولا يُعدَّل.
 */
export async function createEmployeesFromFingerprints(
  client: PoolClient,
  input: { companyId: string; employees: FingerprintEmployeeInput[] },
): Promise<{ created: number; alreadyExisted: number }> {
  if (!input.employees.length) fail('لا موظفين للإنشاء', 'VALIDATION');
  // عملة الموظفين الأكثر استعمالاً بالشركة (الأجر 0 فلا أثر مالي)، وإلا USD.
  const cur = await client.query<{ currency_code: string }>(
    `SELECT currency_code FROM payroll_employees WHERE company_id=$1
      GROUP BY currency_code ORDER BY COUNT(*) DESC LIMIT 1`,
    [input.companyId],
  );
  const currency = cur.rows[0]?.currency_code ?? 'USD';

  let created = 0;
  let alreadyExisted = 0;
  for (const e of input.employees) {
    const code = e.fingerprintCode.trim();
    if (!code) continue;
    const exists = await client.query(
      `SELECT 1 FROM payroll_employees WHERE company_id=$1 AND fingerprint_code=$2`,
      [input.companyId, code],
    );
    if (exists.rows.length) {
      alreadyExisted++;
      continue;
    }
    const ins = await client.query(
      `INSERT INTO payroll_employees
         (company_id, employee_code, full_name, fingerprint_code, base_salary, currency_code, status, notes)
       VALUES ($1,$2,$3,$4,0,$5,'ACTIVE',$6)
       ON CONFLICT (company_id, employee_code) DO NOTHING
       RETURNING id`,
      [
        input.companyId,
        `EMP-${code}`,
        (e.nameInFile || '').trim() || code,
        code,
        currency,
        'أُنشئ من استيراد ملف بصمة — أكمل الأجر والبيانات (أو استورد ملف المرتبات)',
      ],
    );
    if (ins.rows.length) created++;
    else alreadyExisted++;
  }
  return { created, alreadyExisted };
}
