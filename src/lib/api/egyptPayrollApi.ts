import { apiFetch } from './client';

/** C-099 إلى C-106: قواعد رواتب فرع مصر. لبقية الفروع يرجع الخادم egypt=false فلا تظهر أي شاشة. */
export type EgyptRuleVersion = {
  effectiveFrom: string; lateEnabled: boolean; lateGraceMinutes: number; roundingStep: number | null; advanceCapPercent: number | null; minWageAmount: number | null; freePermissionMinutes: number | null;
};
export type EgyptRules = {
  egypt: boolean; versions: EgyptRuleVersion[]; paydayDay: number | null; trialFrom: string | null; trialTo: string | null;
  reminder: { period: string; dueDate: string; daysLeft: number } | null;
};
export type DatedAmountKind = 'DAILY_TRANSPORT' | 'SOCIAL_INSURANCE' | 'INCOME_TAX';
export type DatedAmountRow = { kind: DatedAmountKind; effective_from: string; amount: number; notes: string | null; created_at: string; created_by: string | null };

type Ok<T> = Promise<{ ok: boolean; data: T }>;
const send = <T>(method: 'POST' | 'PUT', url: string, body: unknown): Ok<T> => apiFetch(url, { method, body: JSON.stringify(body) });

export const getEgyptRules = (): Ok<EgyptRules> => apiFetch('/api/payroll/egypt/rules');
export const saveEgyptRules = (b: { effectiveFrom: string; lateEnabled: boolean; lateGraceMinutes: number; roundingStep: number | null; freePermissionMinutes: number | null }) => send<{ recomputed: number }>('PUT', '/api/payroll/egypt/rules', b);
export const savePayday = (day: number | null) => send('PUT', '/api/payroll/egypt/payday', { day });
export const saveTrialPeriod = (from: string | null, to: string | null) => send('PUT', '/api/payroll/egypt/trial', { from, to });

export const listDatedAmounts = (employeeId: string): Ok<DatedAmountRow[]> => apiFetch(`/api/payroll/employees/${employeeId}/dated-amounts`);
export const setDatedAmount = (employeeId: string, b: { kind: DatedAmountKind; effectiveFrom: string; amount: number; notes?: string | null }) => send('POST', `/api/payroll/employees/${employeeId}/dated-amounts`, b);

// ───── الورديات وأيام بدها قرار ─────
export type ShiftSchedule = { shift_type_id: string; effective_from: string; start_time: string; end_time: string };
export type DecisionDay = {
  id: string; employee_code: string; full_name: string; date: string; check_in: string | null; check_out: string | null;
  base_shift: string | null; suggested_shift_type_id: string | null; suggested_shift: string | null;
};
export const getShiftSchedules = (): Ok<{ egypt: boolean; schedules: ShiftSchedule[] }> => apiFetch('/api/attendance/shift-types/schedules');
export const addEgyptShifts = () => send<{ added: string[] }>('POST', '/api/attendance/shift-types/egypt-defaults', {});
export const changeShiftSchedule = (id: string, b: { effectiveFrom: string; startTime: string; endTime: string }) => send('POST', `/api/attendance/shift-types/${id}/schedule`, b);
export const assignShift = (b: { employeeIds: string[]; shiftTypeId: string; from: string; to: string }) => send<{ assigned: number }>('POST', '/api/attendance/shift-assignments', b);
export const getAttendanceDecisions = (year: number, month: number): Ok<{ active: boolean; shifts: DecisionDay[]; singlePunches: DecisionDay[] }> => apiFetch(`/api/attendance/decisions?year=${year}&month=${month}`);
export const setDayShift = (recordIds: string[], shiftTypeId: string | null) => send('PUT', '/api/attendance/day-shift', { recordIds, shiftTypeId });
export const confirmSinglePunch = (recordIds: string[], confirmed: boolean) => send('PUT', '/api/attendance/single-punch', { recordIds, confirmed });

export const recalculateRun = (runId: string) => send<{ id: string }>('POST', `/api/payroll/runs/${runId}/recalculate`, {});

// ───── الفترة التجريبية ─────
export type TrialItem = { id?: string; advance_id: string; advance_no: string; advance_date: string; employee_code: string; full_name: string; amount: number; installment_no?: number; due?: number };
export type TrialMonth = {
  closed: { closed_at: string; closed_by: string | null } | null; trialFrom: string; trialTo: string;
  installments: TrialItem[]; overdue: TrialItem[]; instant: TrialItem[]; disbursedFromClotex: TrialItem[];
};
export type ComparePart = 'absence' | 'late' | 'overtime' | 'transport' | 'advances' | 'insurance' | 'tax' | 'rounding' | 'other';
export type CompareRow = {
  employeeId: string; employeeCode: string; fullName: string; excelNet: number; clotexNet: number; difference: number; wageDifference: number;
  breakdown: Array<{ part: ComparePart; clotex: number; excel: number | null; difference: number | null; columns: string[] }>;
  unexplained: number; note: { reason: string | null; understood: boolean; stale: boolean } | null; pendingDecisions: number;
};
export type CompareResult = {
  rows: CompareRow[]; unmatched: Array<{ employeeCode: string; fullName: string; excelNet: number }>;
  counters: { matching: number; understood: number; unexplained: number }; totals: { bank: number; cash: number; excelNet: number; clotexNet: number };
};
export type CompareInput = { employeeCode: string; fullName: string; paymentMethod: string | null; finalNet: number; comprehensiveWage: number; rawDetail: unknown };
export const getTrialMonth = (year: number, month: number): Ok<TrialMonth> => apiFetch(`/api/payroll/trial/month?year=${year}&month=${month}`);
export const closeTrialMonth = (b: { year: number; month: number; overdueInstallmentIds: string[]; instantAdvanceIds: string[] }) => send<{ installments: number; instantAdvances: number; total: number }>('POST', '/api/payroll/trial/close', b);
export const compareTrialMonth = (year: number, month: number, rows: CompareInput[]) => send<CompareResult>('POST', '/api/payroll/trial/compare', { year, month, rows });
export const saveTrialNote = (b: { year: number; month: number; employeeId: string; difference: number; reason: string | null; understood: boolean }) => send('PUT', '/api/payroll/trial/notes', b);
export const cancelTrialAdvance = (id: string) => send('POST', `/api/payroll/advances/${id}/cancel-trial`, {});

const first = (year: number, month: number) => `${year}-${String(month).padStart(2, '0')}-01`;
export const isTrialMonth = (r: EgyptRules | null, year: number, month: number) =>
  Boolean(r?.egypt && r.trialFrom && r.trialTo && r.trialFrom <= first(year, month) && first(year, month) <= r.trialTo);
