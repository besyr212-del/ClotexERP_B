import { apiFetch } from './client';
import type { AttendanceParsedRow } from '../hrAttendanceExcelParser';

export interface AttendanceRecordDto {
  id: string;
  employee_id: string;
  employee_code: string;
  full_name: string;
  attendance_date: string;
  check_in_time: string | null;
  check_out_time: string | null;
  late_minutes: string;
  permission_minutes: string;
  total_hours: string;
  day_type: 'WORK' | 'REST' | 'HOLIDAY';
  is_weekly_rest?: boolean;
  /** TASK 013: رمز حالة اليوم (غ، س، ع…) إن سُجّل. */
  status_code: string | null;
  /** TASK 018: ساعات الإضافي اليومية بفئات ورقة الانتظام. */
  ot_day_hours: string;
  ot_night_hours: string;
  ot_holiday1_hours: string;
  ot_holiday2_hours: string;
  source: 'IMPORTED' | 'MANUAL';
  source_file: string | null;
  edited_at: string | null;
  edit_reason: string | null;
  edited_by: string | null;
  /** فرع مصر: التأخير محسوب من الوردية (AUTO) أو مكتوب يدوياً (MANUAL). */
  late_source?: 'AUTO' | 'MANUAL' | null;
  needs_shift_decision?: boolean;
  shift_name?: string | null;
  suggested_shift_name?: string | null;
}

export interface AttendanceImportResultDto {
  imported: number;
  updated: number;
  protectedSkipped: number;
  incompleteKept?: number;
  paidSkipped?: number;
  unmatched: Array<{ fingerprintCode: string; nameInFile: string; count: number }>;
}

export async function listAttendanceRecords(params: { employeeId?: string; dateFrom?: string; dateTo?: string } = {}) {
  const q = new URLSearchParams();
  if (params.employeeId) q.set('employeeId', params.employeeId);
  if (params.dateFrom) q.set('dateFrom', params.dateFrom);
  if (params.dateTo) q.set('dateTo', params.dateTo);
  const qs = q.toString() ? `?${q}` : '';
  return apiFetch<{ ok: boolean; data: AttendanceRecordDto[] }>(`/api/attendance${qs}`);
}

export async function importAttendanceFile(fileName: string, rows: AttendanceParsedRow[]) {
  return apiFetch<{ ok: boolean; data: AttendanceImportResultDto }>('/api/attendance/import', {
    method: 'POST',
    body: JSON.stringify({ fileName, rows }),
  });
}

export interface ShiftTypeDto {
  id: string;
  code: string;
  name: string;
  start_time: string;
  end_time: string;
  crosses_midnight: boolean;
  /** للعرض فقط، لا تدخل في حساب الساعات. */
  break_minutes: number;
}

export async function listShiftTypes() {
  return apiFetch<{ ok: boolean; data: ShiftTypeDto[] }>('/api/attendance/shift-types');
}

export async function createShiftType(payload: { code: string; name: string; startTime: string; endTime: string; crossesMidnight?: boolean; breakMinutes?: number }) {
  return apiFetch<{ ok: boolean; data: ShiftTypeDto }>('/api/attendance/shift-types', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export interface MonthlyAttendanceSummaryDto {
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
  reviewedAt: string | null;
  reviewedBy: string | null;
  missingDates: string[];
  monthEnded: boolean;
  pendingDecisions?: number;
}

export async function listMonthlyAttendanceSummaries(periodMonth: number, periodYear: number, employeeId?: string) {
  const q = new URLSearchParams({ periodMonth: String(periodMonth), periodYear: String(periodYear) });
  if (employeeId) q.set('employeeId', employeeId);
  return apiFetch<{ ok: boolean; data: MonthlyAttendanceSummaryDto[] }>(`/api/attendance/monthly-review?${q}`);
}

export async function approveMonthlyAttendanceReview(payload: { employeeId: string; periodMonth: number; periodYear: number; notes?: string | null; confirmMissing?: boolean; missingReason?: string }) {
  return apiFetch<{ ok: boolean; data: unknown }>('/api/attendance/monthly-review/approve', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updateAttendanceRecord(
  id: string,
  payload: {
    checkInTime?: string | null;
    checkOutTime?: string | null;
    /** مسح وقت مسجّل يحتاج سبباً. */
    clearCheckIn?: boolean;
    clearCheckOut?: boolean;
    /** null = أعد التأخير إلى حساب البرنامج. */
    lateMinutes?: number | null;
    permissionMinutes?: number;
    dayType?: 'WORK' | 'REST' | 'HOLIDAY';
    otDayHours?: number;
    otNightHours?: number;
    otHoliday1Hours?: number;
    otHoliday2Hours?: number;
    reason?: string | null;
  },
) {
  return apiFetch<{ ok: boolean; data: AttendanceRecordDto }>(`/api/attendance/${id}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

// ─── TASK 013: حالات الحضور وأثرها (معاينة، لا ترحيل للرواتب) ─────────────────

export interface MonthlyStatusSummaryDto {
  year: number;
  month: number;
  dayWage: number;
  counts: Record<string, number>;
  leaveDaysUsed: number;
  halfPayDays: number;
  halfPayDeduction: number;
  unauthorizedAbsenceDays: number;
  absenceRule: 'GRADUATED' | 'LEGACY_FLAT_2';
  absenceWageDeduction: number;
  absencePenaltyDeduction: number;
  absenceDeduction: number;
  totalPayrollDeduction: number;
  unknownStatuses: string[];
}

export interface MonthlyEffectsRowDto {
  employeeId: string;
  employeeCode: string;
  fullName: string;
  salaryPeriod: string;
  comprehensiveWage: number;
  workdayHours: number;
  baseSharePercent: number | null;
  moneyComputed: boolean;
  summary: MonthlyStatusSummaryDto;
  overtime: {
    hourlyRate: number;
    totalActualHours: number;
    totalPaidHours: number;
    totalAmount: number;
    amountByCategory: { DAY: number; NIGHT: number; HOLIDAY_X1: number; HOLIDAY_X2: number };
    hours: { day: number; night: number; holiday1: number; holiday2: number };
  };
}

export async function setAttendanceStatus(payload: {
  employeeId: string;
  date: string;
  statusCode: string | null;
  reason?: string | null;
  approvedBy?: string | null;
  approvedOn?: string | null;
  earlyLeaveReason?: string | null;
}) {
  return apiFetch<{ ok: boolean; data: AttendanceRecordDto }>('/api/attendance/status', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function getMonthlyStatusEffects(year: number, month: number, employeeId?: string) {
  const q = new URLSearchParams({ year: String(year), month: String(month) });
  if (employeeId) q.set('employeeId', employeeId);
  return apiFetch<{ ok: boolean; data: { year: number; month: number; rows: MonthlyEffectsRowDto[] } }>(
    `/api/attendance/monthly-effects?${q}`,
  );
}

export async function createEmployeesFromFingerprints(employees: Array<{ fingerprintCode: string; nameInFile: string }>) {
  return apiFetch<{ ok: boolean; data: { created: number; alreadyExisted: number } }>('/api/attendance/create-employees', {
    method: 'POST',
    body: JSON.stringify({ employees }),
  });
}

// ───── ملخص موظف لفترة + تفصيل شهر + المراجعة ─────
export interface EmployeePeriodSummaryDto {
  employee: { id: string; code: string; name: string; department: string | null; age: number | null; nationalId: string | null; hireDate: string | null; terminationDate: string | null };
  currency?: string;
  from: string;
  to: string;
  cards: {
    daysPresent: number; totalHours: number; overtimeHours: number; overtimeAmount: number; lateMinutes: number; permissionMinutes: number;
    leaveUsed: number; leaveRemaining: number | null; unauthorizedAbsenceDays: number; absenceWageDeduction: number; penaltyDeduction: number; halfPayDeduction: number;
  };
  months: Array<{ year: number; month: number; daysPresent: number; unauthorizedDays: number; absenceWage: number; penalty: number; overtimeAmount: number }>;
  daily: Array<{ date: string; checkIn: string | null; checkOut: string | null; hours: number; late: number; permission: number; dayType: string; status: string | null; overtimeHours: number; note: string | null }>;
}

export async function getEmployeePeriodSummary(employeeId: string, from: string, to: string) {
  const q = new URLSearchParams({ employeeId, from, to });
  return apiFetch<{ ok: boolean; data: EmployeePeriodSummaryDto }>(`/api/attendance/employee-summary?${q}`);
}

export interface MonthDetailDto {
  employeeId: string; employeeCode: string; fullName: string; year: number; month: number; currency: string; salaryPeriod: string; moneyComputed: boolean;
  service: { from: string; to: string; serviceDays: number; daysInMonth: number; fullMonth: boolean; hireDate: string | null; terminationDate: string | null };
  wage: { effectiveComprehensive: number; proratedComprehensive: number; basic: number; transport: number; other: number; regularity: number; quality: number; incentives: number; allowancesSource?: 'RECORD' | 'CURRENT_FILE' | 'UNKNOWN' };
  attendance: { daysPresent: number; totalHours: number; lateMinutes: number; permissionMinutes: number; outsideServiceRecords: number };
  overtime: { hours: { day: number; night: number; holiday1: number; holiday2: number }; hourlyRate: number; workdayHours: number; amountByCategory: Record<string, number>; totalAmount: number };
  leaves: Array<{ date: string; code: string; reason: string | null; approvedBy: string | null; approvedOn: string | null }>;
  absence: { unauthorizedDays: number; dates: string[]; rule: string; wageDeduction: number; penaltyDeduction: number; totalDeduction: number };
  halfPay: { days: number; deduction: number };
  leaveBalance: { annualEntitlement: number | null; usedBefore: number; usedThisMonth: number; remainingBefore: number | null; remainingAfter: number | null };
  totals: { totalDeductions: number; additions: number; remainingComprehensive: number; netEntitlement: number };
  /** فرع مصر في شهر له قاعدة فقط. */
  egypt?: {
    trial: boolean; late: { graceMinutes: number; countedMinutes: number; deduction: number }; permission: { usedMinutes?: number; freeMinutes?: number; countedMinutes: number; deduction: number };
    shiftDecisions: string[]; transport: { days: number; amount: number; unconfirmedSinglePunch: string[] }; socialInsurance: number; incomeTax: number;
  };
}

export async function getMonthDetail(employeeId: string, year: number, month: number) {
  const q = new URLSearchParams({ employeeId, year: String(year), month: String(month) });
  return apiFetch<{ ok: boolean; data: { detail: MonthDetailDto; frozen: boolean; approvedAt: string | null; approvedBy: string | null; reviewedAt: string | null; reviewedBy: string | null } }>(
    `/api/attendance/monthly-detail?${q}`,
  );
}

export async function reviewMonthlyAttendance(payload: { employeeId: string; periodMonth: number; periodYear: number }) {
  return apiFetch<{ ok: boolean }>('/api/attendance/monthly-review/review', { method: 'POST', body: JSON.stringify(payload) });
}

export async function reopenMonthlyAttendance(payload: { employeeId: string; periodMonth: number; periodYear: number; reason: string }) {
  return apiFetch<{ ok: boolean }>('/api/attendance/monthly-review/reopen', { method: 'POST', body: JSON.stringify(payload) });
}

export async function setAttendanceStatusRange(payload: {
  employeeId: string; from: string; to: string; statusCode: string | null;
  reason?: string | null; approvedBy?: string | null; approvedOn?: string | null; earlyLeaveReason?: string | null;
}) {
  return apiFetch<{ ok: boolean; data: { applied: number; skippedRest: string[] } }>('/api/attendance/status-range', { method: 'PUT', body: JSON.stringify(payload) });
}
