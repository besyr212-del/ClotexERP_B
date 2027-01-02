import { apiFetch } from './client';

export interface PayrollEmployeeDto {
  id: string;
  employee_code: string;
  full_name: string;
  address: string | null;
  job_title: string | null;
  department: string | null;
  phone: string | null;
  base_salary: string;
  currency_code: string;
  salary_period: 'weekly' | 'monthly';
  hire_date: string | null;
  /** TASK 015: لتفعيل شريحة الإجازة 30 يوماً. */
  gender?: "MALE" | "FEMALE" | null;
  birth_date?: string | null;
  insurance_start_date?: string | null;
  /** TASK 016: نسبة الأساسي من الشامل وساعات يوم العمل (من صيغ ملفات المرتبات). */
  base_share_percent?: string | null;
  workday_hours?: string | null;
  is_active: boolean;
  notes: string | null;
  fingerprint_code: string | null;
  factory: string | null;
  category: string | null;
  payment_method: string | null;
  termination_date: string | null;
  status: 'ACTIVE' | 'TERMINATED' | 'SUSPENDED';
  shift_type_id: string | null;
  created_at: string;
  updated_at: string;
  /** الهوية والتأمين والجنسية والعمر المحسوب تلقائياً. */
  national_id?: string | null;
  insurance_no?: string | null;
  nationality?: string | null;
  age?: number | null;
  /** طريقة القبض: نقداً / تحويل بنكي / تقسيم، والبنك من الحسابات البنكية المعرّفة بالخزينة. */
  pay_mode?: 'CASH' | 'BANK' | 'SPLIT';
  bank_cashbox_id?: string | null;
  bank_name?: string | null;
  bank_account_no?: string | null;
  split_bank_amount?: string | null;
  /** بنية الأجر: base_salary = الأجر الشامل. */
  wage_mode?: 'COMPREHENSIVE' | 'COMPONENTS';
  basic_wage?: string | null;
  transport_allowance?: string | null;
  other_allowances?: string | null;
  regularity_incentive?: string | null;
  quality_incentive?: string | null;
  total_salary_paid?: string;
  total_advances?: string;
  payment_count?: number;
}

export interface EmployeeWageHistoryDto {
  id: string;
  effective_from: string;
  base_salary: string;
  allowances: Record<string, unknown>;
  notes: string | null;
  created_at: string;
  created_by: string | null;
  change_type?: 'INITIAL' | 'ANNUAL_INCREASE' | 'ADJUSTMENT' | 'IMPORT' | 'OTHER';
  previous_wage?: string | null;
  applied_at?: string | null;
}

export interface PayrollRunDto {
  id: string;
  payroll_no: string;
  period_month: number;
  period_year: number;
  status: string;
  total_base: string;
  total_allowances: string;
  total_deductions: string;
  total_net: string;
  currency_code: string;
  department?: string | null;
  notes: string | null;
  paid_cashbox_id?: string | null;
  paid_at?: string | null;
  reviewed_at?: string | null;
  reviewed_by?: string | null;
  /** C-105: الخادم يحسب سطور هذا المسير، والمحاسب يضيف بنوده فقط (يرجعان مع تفصيل المسير). */
  server_computed?: boolean;
  /** C-106: شهر تجريبي: للمقارنة فقط، لا تأكيد ولا دفع. */
  is_trial?: boolean;
  /** C-100: أيام بدها قرار لموظفي المسير المسودة. */
  pending_decisions?: number;
  paid_cash_amount?: string | null;
  paid_bank_amount?: string | null;
  created_at: string;
  updated_at: string;
}

export async function listPayrollEmployees(params: { search?: string; active?: boolean } = {}) {
  const q = new URLSearchParams();
  if (params.search) q.set('search', params.search);
  if (params.active !== undefined) q.set('active', String(params.active));
  const qs = q.toString() ? `?${q}` : '';
  return apiFetch<{ ok: boolean; data: PayrollEmployeeDto[] }>(`/api/payroll/employees${qs}`);
}

export interface PayrollEmployeeUpsertPayload {
  employeeCode: string;
  fullName: string;
  address?: string | null;
  jobTitle?: string | null;
  department?: string | null;
  phone?: string | null;
  baseSalary: number;
  currencyCode?: string;
  salaryPeriod?: 'weekly' | 'monthly';
  hireDate?: string | null;
  birthDate?: string | null;
  gender?: 'MALE' | 'FEMALE' | null;
  insuranceStartDate?: string | null;
  baseSharePercent?: number | null;
  workdayHours?: number | null;
  notes?: string | null;
  fingerprintCode?: string | null;
  factory?: string | null;
  category?: string | null;
  paymentMethod?: string | null;
  terminationDate?: string | null;
  status?: 'ACTIVE' | 'TERMINATED' | 'SUSPENDED';
  wageChangeNotes?: string | null;
  shiftTypeId?: string | null;
  nationalId?: string | null;
  insuranceNo?: string | null;
  nationality?: string | null;
  payMode?: 'CASH' | 'BANK' | 'SPLIT';
  bankCashboxId?: string | null;
  bankAccountNo?: string | null;
  splitBankAmount?: number | null;
  wageMode?: 'COMPREHENSIVE' | 'COMPONENTS';
  basicWage?: number | null;
  transportAllowance?: number | null;
  otherAllowances?: number | null;
  regularityIncentive?: number | null;
  qualityIncentive?: number | null;
}

export async function createPayrollEmployee(payload: PayrollEmployeeUpsertPayload) {
  return apiFetch<{ ok: boolean; data: PayrollEmployeeDto }>('/api/payroll/employees', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updatePayrollEmployee(employeeId: string, payload: PayrollEmployeeUpsertPayload) {
  return apiFetch<{ ok: boolean; data: PayrollEmployeeDto }>(`/api/payroll/employees/${employeeId}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function listEmployeeWageHistory(employeeId: string) {
  return apiFetch<{ ok: boolean; data: EmployeeWageHistoryDto[] }>(`/api/payroll/employees/${employeeId}/wage-history`);
}

export interface EmployeePayrollSummaryDto {
  periodYear: number;
  periodMonth: number;
  period: string;
  currencyCode: string;
  reviewStatus: string;
  baseOrComprehensive: number;
  totalDeductions: number;
  overtimeAmount: number;
  /** فرع مصر فقط. */
  transportAmount?: number;
  roundingDiff?: number;
  egypt?: { trial: boolean; shiftDecisions: string[]; transport: { unconfirmedSinglePunch: string[] }; socialInsurance: number; incomeTax: number } | null;
  netEntitlement: number;
  dueAdvances: Array<{
    installmentId: string;
    advanceNo: string;
    installmentNo: number;
    dueMonth: number;
    dueYear: number;
    amount: number;
    currencyCode: string;
  }>;
  dueAdvancesTotal: number;
  /** سلف لم يتسع لها صافي الشهر: تبقى مستحقة. */
  skippedAdvancesTotal?: number;
  alreadyPaid: number;
  alreadySettledAdvances: number;
  remainingPayable: number;
}

export async function getEmployeePayrollSummary(employeeId: string, year: number, month: number) {
  const qs = new URLSearchParams({ year: String(year), month: String(month) });
  return apiFetch<{ ok: boolean; data: EmployeePayrollSummaryDto }>(
    `/api/payroll/employees/${encodeURIComponent(employeeId)}/payroll-summary?${qs.toString()}`,
  );
}

/** إلغاء مسير لم يُدفع: يعكس قيد الاستحقاق إن كان معتمداً. */
export async function cancelPayrollRun(runId: string, reason: string) {
  return apiFetch<{ ok: boolean; data: { id: string; status: string } }>(
    `/api/payroll/runs/${encodeURIComponent(runId)}/cancel`,
    { method: 'PATCH', body: JSON.stringify({ reason }) },
  );
}

export async function reversePayrollRun(runId: string, reason: string) {
  return apiFetch<{ ok: boolean; data: { id: string; status: string; reversed: boolean } }>(
    `/api/payroll/runs/${encodeURIComponent(runId)}/reverse`,
    {
      method: 'POST',
      body: JSON.stringify({ reason }),
    },
  );
}

export async function payEmployeeSalary(
  employeeId: string,
  payload: {
    cashboxId: string;
    paymentDate?: string | null;
    periodYear?: number;
    periodMonth?: number;
    period?: string;
    amount?: number;
    bankCashboxId?: string | null;
    bankAmount?: number;
    settleAdvances?: boolean;
    notes?: string | null;
    exchangeRateToUsd?: number;
  },
) {
  return apiFetch<{
    ok: boolean;
    data: {
      id: string;
      payroll_no: string;
      employee_id: string;
      period?: string;
      amount: number;
      cash_amount?: number;
      bank_amount?: number;
      settled_advance_amount?: number;
      accrual_total?: number;
      currency_code: string;
      paid_at: string;
    };
  }>(`/api/payroll/employees/${encodeURIComponent(employeeId)}/pay-salary`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function createEmployeeAdvance(
  employeeId: string,
  payload: {
    cashboxId?: string;
    advanceDate?: string | null;
    amount: number;
    notes?: string | null;
    exchangeRateToUsd?: number;
    installmentCount?: number;
    installmentStartMonth?: number;
    installmentStartYear?: number;
  },
) {
  return apiFetch<{
    ok: boolean;
    data: {
      id: string;
      advance_no: string;
      advance_date: string;
      amount: string;
      currency_code: string;
      voucher_id: string;
      voucher_no: string;
      employee_id: string;
      created_at: string;
    };
  }>(`/api/payroll/employees/${encodeURIComponent(employeeId)}/advance`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function listPayrollRuns() {
  return apiFetch<{ ok: boolean; data: PayrollRunDto[] }>('/api/payroll/runs');
}

export interface PayrollRunLineDto {
  id: string;
  employee_id: string;
  employee_code: string;
  employee_name: string;
  job_title: string | null;
  department: string | null;
  factory: string | null;
  category: string | null;
  base_salary: string;
  allowances: string;
  deductions: string;
  net_salary: string;
  excel_detail: Record<string, unknown> | null;
  notes: string | null;
  /** TASK 011: بنود تفصيل الراتب (مكافأة، مشتريات، تسويات…). */
  items?: PayrollLineItemDto[];
  national_id?: string | null;
  pay_mode?: 'CASH' | 'BANK' | 'SPLIT' | null;
  bank_name?: string | null;
  bank_account_no?: string | null;
  cash_amount_effective?: number;
  bank_amount_effective?: number;
  employee_comprehensive?: string;
  basic_wage?: string | null;
  transport_allowance?: string | null;
  other_allowances?: string | null;
  regularity_incentive?: string | null;
  quality_incentive?: string | null;
}

export type PayrollLineItemKind =
  | 'BONUS'
  | 'TRANSPORT'
  | 'ANNUAL_INCREASE'
  | 'SALARY_ADJUSTMENT'
  | 'SETTLEMENT_ADD'
  | 'OVERTIME'
  | 'ATTENDANCE_OVERTIME'
  | 'PURCHASE_DEDUCTION'
  | 'SETTLEMENT_DEDUCT'
  | 'ATTENDANCE_ABSENCE_DEDUCTION'
  | 'ATTENDANCE_HALF_PAY_DEDUCTION'
  | 'ADVANCE_INSTALLMENT'
  | 'SERVICE_PRORATION_DEDUCTION'
  | 'ATTENDANCE_LATE_DEDUCTION'
  | 'ATTENDANCE_PERMISSION_DEDUCTION'
  | 'SOCIAL_INSURANCE'
  | 'INCOME_TAX'
  | 'ROUNDING_DIFF';

export interface PayrollLineItemDto {
  id?: string;
  kind: PayrollLineItemKind;
  amount: string | number;
  note: string | null;
  installment_id?: string | null;
  /** بند حسبه الخادم: يُعرض ولا يُعدَّل. */
  is_auto?: boolean;
}

export async function savePayrollLineItems(
  runId: string,
  lineId: string,
  items: Array<{ kind: PayrollLineItemKind; amount: number; note?: string | null; installmentId?: string | null }>,
) {
  return apiFetch<{ ok: boolean; data: { lineId: string; allowances: number; deductions: number; net: number } }>(
    `/api/payroll/runs/${runId}/lines/${lineId}/items`,
    { method: 'PUT', body: JSON.stringify({ items }) },
  );
}

export async function getPayrollRunDetail(runId: string) {
  return apiFetch<{ ok: boolean; data: PayrollRunDto & { lines: PayrollRunLineDto[] } }>(`/api/payroll/runs/${runId}`);
}

export async function confirmPayrollRun(runId: string) {
  return apiFetch<{ ok: boolean; data: unknown }>(`/api/payroll/runs/${runId}/confirm`, { method: 'PATCH' });
}

export interface ImportWageMismatch {
  employeeCode: string;
  fullName: string;
  storedWage: number;
  fileComprehensiveWage: number;
  /** MATCHES_BASIC = الأرجح استيراد قديم سجّل الأساسي بدل الشامل. */
  kind: 'MATCHES_BASIC' | 'DIFFERENT';
}

export interface ImportPayrollExcelResult {
  payrollRunId: string | null;
  payrollNo: string | null;
  employeesCreated: number;
  employeesMatched: number;
  wagesFilled?: number;
  totalNet: number;
  employeesOnly?: boolean;
  wageMismatches?: ImportWageMismatch[];
}

export async function importPayrollExcel(payload: {
  departmentLabel: string;
  periodMonth: number;
  periodYear: number;
  currencyCode: string;
  exchangeRateToUsd?: number;
  fileName: string;
  rows: unknown[];
  workdayHours?: number | null;
  employeesOnly?: boolean;
}) {
  return apiFetch<{ ok: boolean; data: ImportPayrollExcelResult }>('/api/payroll/runs/import-excel', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export interface PayrollSalaryLogRow {
  id: string;
  payment_type: 'SALARY' | 'ADVANCE';
  payroll_run_id: string | null;
  document_no: string;
  payroll_no?: string;
  payment_date: string;
  period_month: number;
  period_year: number;
  employee_id: string;
  employee_code: string;
  full_name: string;
  base_salary: string;
  allowances: string;
  deductions: string;
  net_salary: string;
  line_notes: string | null;
  currency_code: string;
  cashbox_name: string | null;
  run_notes: string | null;
  /** C-069: دفعة عُكست: تظهر مشطوبة ولا تدخل في المجاميع. */
  reversed_at: string | null;
  reversal_reason: string | null;
  reversed_by: string | null;
  run_total: string | null;
  run_employees: number | null;
}

export async function listPayrollSalaryLog(params: {
  search?: string;
  dateFrom?: string;
  dateTo?: string;
  sortBy?: 'name' | 'date';
  paymentType?: 'ALL' | 'SALARY' | 'ADVANCE';
  page?: number;
  pageSize?: number;
} = {}) {
  const q = new URLSearchParams();
  if (params.search) q.set('search', params.search);
  if (params.dateFrom) q.set('dateFrom', params.dateFrom);
  if (params.dateTo) q.set('dateTo', params.dateTo);
  if (params.sortBy) q.set('sortBy', params.sortBy);
  if (params.paymentType) q.set('paymentType', params.paymentType);
  if (params.page) q.set('page', String(params.page));
  if (params.pageSize) q.set('pageSize', String(params.pageSize));
  const qs = q.toString() ? `?${q}` : '';
  return apiFetch<{
    ok: boolean;
    data: PayrollSalaryLogRow[];
    total: number;
    activeTotal: number;
    page: number;
    pageSize: number;
    totalsByCurrency: Record<string, number>;
  }>(`/api/payroll/salary-log${qs}`);
}

export async function markPayrollRunPaid(
  runId: string,
  payload: { cashboxId?: string | null; bankCashboxId?: string | null; paymentDate?: string | null; exchangeRateToUsd?: number },
) {
  return apiFetch<{
    ok: boolean;
    data: { id: string; status: string; paid_cashbox_id: string; paid_at: string };
    note?: string;
  }>(`/api/payroll/runs/${encodeURIComponent(runId)}/mark-paid`, {
    method: 'PATCH',
    body: JSON.stringify({
      cashboxId: payload.cashboxId ?? undefined,
      bankCashboxId: payload.bankCashboxId ?? undefined,
      paymentDate: payload.paymentDate ?? undefined,
      exchangeRateToUsd: payload.exchangeRateToUsd,
    }),
  });
}

export interface AdvanceInstallmentDto {
  id: string;
  advance_id: string;
  employee_id: string;
  employee_code: string;
  full_name: string;
  installment_no: number;
  due_month: number;
  due_year: number;
  amount: string;
  paid_amount: string;
  status: 'PENDING' | 'PAID';
  paid_at: string | null;
  advance_no: string;
  currency_code: string;
  installment_count: number;
}

export async function listAdvanceInstallments(params: { employeeId?: string; periodMonth?: number; periodYear?: number } = {}) {
  const q = new URLSearchParams();
  if (params.employeeId) q.set('employeeId', params.employeeId);
  if (params.periodMonth) q.set('periodMonth', String(params.periodMonth));
  if (params.periodYear) q.set('periodYear', String(params.periodYear));
  const qs = q.toString() ? `?${q}` : '';
  return apiFetch<{ ok: boolean; data: AdvanceInstallmentDto[] }>(`/api/payroll/advance-installments${qs}`);
}

export async function markAdvanceInstallmentPaid(installmentId: string) {
  return apiFetch<{ ok: boolean; data: AdvanceInstallmentDto }>(`/api/payroll/advance-installments/${installmentId}/mark-paid`, {
    method: 'PATCH',
  });
}

/** C-071: حقائق جاهزة للعرض بلا معرّفات ولا أسماء حقول؛ الأصل الكامل يبقى في قاعدة البيانات. */
export interface PayrollAuditLogEntry {
  id: string;
  action: string;
  createdAt: string;
  userName: string | null;
  employeeName: string | null;
  employeeCode: string | null;
  documentNo: string | null;
  currency: string | null;
  before: number | null;
  after: number | null;
  amount: number | null;
  days: number | null;
  daysBefore: number | null;
  daysAfter: number | null;
  period: string | null;
  date: string | null;
  from: string | null;
  to: string | null;
  effectiveFrom: string | null;
  statusCode: string | null;
  count: number | null;
  missingDays: number | null;
  reason: string | null;
  exceptionReason: string | null;
}

export async function listPayrollAuditLog(limit = 100) {
  return apiFetch<{ ok: boolean; data: PayrollAuditLogEntry[] }>(`/api/payroll/audit-log?limit=${limit}`);
}

export interface LeaveBalanceRow {
  employeeId: string;
  employeeCode: string;
  fullName: string;
  department: string | null;
  hireDate: string | null;
  days: number | null;
  usedDays: number;
  remainingDays: number | null;
  rawDays: number | null;
  adjustmentDays?: number;
  importedBalance?: boolean;
  balanceStatus?: 'APPROVED' | 'PENDING' | null;
  carriedAnnual?: number;
  entitlementAnnual?: number;
  entitlementCasual?: number;
  usedAnnual?: number;
  usedCasual?: number;
  usableFrom: string | null;
  missingHireDate: boolean;
  seniorTierUnverified: boolean;
}

export async function getLeaveBalances(year: number) {
  return apiFetch<{ ok: boolean; data: { year: number; rows: LeaveBalanceRow[] } }>(
    `/api/payroll/leave-balances?year=${year}`,
  );
}

export interface ImportAdvancesRowPayload {
  rowKey: string;
  code?: string | null;
  name: string;
  amount: number;
  advanceDate: string;
  dateIsEstimated?: boolean;
  notes?: string | null;
  comprehensiveWage?: number | null;
  createIfMissing?: boolean;
  installments?: { month: number; year: number; amount: number }[];
}

export interface ImportAdvancesRowResult {
  rowKey: string;
  name: string;
  amount: number;
  status: 'IMPORTED' | 'DUPLICATE' | 'MISSING' | 'AMBIGUOUS' | 'INVALID';
  matchedBy: 'CODE' | 'NAME_EXACT' | 'NAME_PREFIX' | 'NAME_TOKENS' | 'CREATED' | null;
  employeeCode: string | null;
  employeeName: string | null;
  createdEmployee: boolean;
  installmentsCreated: number;
  installmentsPaid: number;
  scheduleGap: number;
  note: string | null;
}

export interface ImportAdvancesResult {
  dryRun: boolean;
  rows: ImportAdvancesRowResult[];
  advancesCreated: number;
  employeesCreated: number;
  installmentsCreated: number;
  totalAmount: number;
}

export async function importAdvancesExcel(payload: {
  fileName: string;
  kind: 'OCT' | 'SCHED';
  currencyCode: string;
  paidThrough: { month: number; year: number } | null;
  dryRun: boolean;
  rows: ImportAdvancesRowPayload[];
}) {
  return apiFetch<{ ok: boolean; data: ImportAdvancesResult }>('/api/payroll/advances/import', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

// ───── تطوير الموارد البشرية: تغيير الأجر المؤرخ، المراجعة، كشف الصرف، الأقساط، تسوية الإجازات ─────
export async function recordWageChange(
  employeeId: string,
  payload: {
    changeType: 'ANNUAL_INCREASE' | 'ADJUSTMENT';
    effectiveFrom: string;
    newWage?: number;
    basicWage?: number;
    transportAllowance?: number;
    otherAllowances?: number;
    regularityIncentive?: number;
    qualityIncentive?: number;
    reason?: string | null;
  },
) {
  return apiFetch<{ ok: boolean; data: { id: string; previousWage: number; newWage: number; effectiveFrom: string; appliedNow: boolean } }>(
    `/api/payroll/employees/${employeeId}/wage-changes`,
    { method: 'POST', body: JSON.stringify(payload) },
  );
}

export async function reviewPayrollRun(runId: string) {
  return apiFetch<{ ok: boolean }>(`/api/payroll/runs/${encodeURIComponent(runId)}/review`, { method: 'POST', body: JSON.stringify({}) });
}

export async function getHrSettings() {
  return apiFetch<{ ok: boolean; data: { requireReview: boolean } }>('/api/payroll/hr-settings');
}

export async function setHrSettings(requireReview: boolean) {
  return apiFetch<{ ok: boolean; data: { requireReview: boolean } }>('/api/payroll/hr-settings', { method: 'PUT', body: JSON.stringify({ requireReview }) });
}

export interface DisbursementLineDto {
  employeeCode: string;
  fullName: string;
  nationalId: string | null;
  net: number;
  cash: number;
  bank: number;
  bankId: string | null;
  bankName: string | null;
  bankAccountNo: string | null;
  missingBankInfo: boolean;
}

export interface DisbursementDto {
  run: { id: string; payroll_no: string; period_month: number; period_year: number; status: string; currency_code: string; department: string | null; total_net: string };
  lines: DisbursementLineDto[];
  totals: { net: number; cash: number; bank: number };
  byBank: Array<{ bankId: string; bankName: string; total: number; count: number }>;
  warnings: string[];
}

export async function getRunDisbursement(runId: string) {
  return apiFetch<{ ok: boolean; data: DisbursementDto }>(`/api/payroll/runs/${encodeURIComponent(runId)}/disbursement`);
}

export interface DueInstallmentDto {
  id: string;
  installment_no: number;
  due_month: number;
  due_year: number;
  amount: string;
  advance_no: string;
  installment_count: number;
}

export async function listDueInstallments(runId: string, lineId: string) {
  return apiFetch<{ ok: boolean; data: DueInstallmentDto[] }>(`/api/payroll/runs/${encodeURIComponent(runId)}/lines/${encodeURIComponent(lineId)}/due-installments`);
}

export async function adjustLeaveBalance(payload: { employeeId: string; year: number; days: number; reason?: string | null }) {
  return apiFetch<{ ok: boolean }>('/api/payroll/leave-adjustments', { method: 'POST', body: JSON.stringify(payload) });
}

export async function changeAdvanceSchedule(advanceId: string, installments: Array<{ month: number; year: number; amount: number }>, reason?: string | null) {
  return apiFetch<{ ok: boolean }>(`/api/payroll/advances/${encodeURIComponent(advanceId)}/installments`, { method: 'PUT', body: JSON.stringify({ installments, reason }) });
}

// ───── طلبات السلف: طلب ← مراجعة ← اعتماد ← صرف ─────
export interface AdvanceRequestDto {
  id: string;
  advance_no: string;
  advance_date: string;
  amount: string;
  currency_code: string;
  status: 'REQUESTED' | 'REVIEWED' | 'APPROVED' | 'DISBURSED' | 'CANCELLED';
  notes: string | null;
  installment_count: number | null;
  employee_id: string;
  employee_code: string;
  full_name: string;
  requested_by: string | null;
  reviewed_by: string | null;
  approved_by: string | null;
  disbursed_by: string | null;
  pending_installments: number;
  /** سلفة الفترة التجريبية: للحساب فقط، بلا صندوق ولا قيد. */
  is_trial?: boolean;
}

export async function listAdvances(status?: string) {
  const qs = status ? `?status=${encodeURIComponent(status)}` : '';
  return apiFetch<{ ok: boolean; data: AdvanceRequestDto[] }>(`/api/payroll/advances${qs}`);
}

export async function advanceAction(advanceId: string, action: 'review' | 'approve' | 'cancel') {
  return apiFetch<{ ok: boolean }>(`/api/payroll/advances/${encodeURIComponent(advanceId)}/${action}`, { method: 'POST', body: JSON.stringify({}) });
}

export async function disburseAdvance(advanceId: string, payload: { cashboxId: string; paymentDate?: string | null; exchangeRateToUsd?: number }) {
  return apiFetch<{ ok: boolean }>(`/api/payroll/advances/${encodeURIComponent(advanceId)}/disburse`, { method: 'POST', body: JSON.stringify(payload) });
}

export async function reverseAdvanceDisbursement(advanceId: string, reason: string) {
  return apiFetch<{ ok: boolean; data: { id: string; status: string; reversedVoucherId: string } }>(
    `/api/payroll/advances/${encodeURIComponent(advanceId)}/reverse-disbursement`,
    { method: 'POST', body: JSON.stringify({ reason }) },
  );
}

/** خصم كل الأقساط المستحقة حتى شهر المسير لكل موظفيه دفعة واحدة (مسير مسودة). لا يُخصم القسط مرتين. */
export async function applyDueInstallmentsToRun(runId: string) {
  return apiFetch<{ ok: boolean; data: { linesTouched: number; installments: number; totalAmount: number } }>(
    `/api/payroll/runs/${encodeURIComponent(runId)}/apply-due-installments`,
    { method: 'POST', body: JSON.stringify({}) },
  );
}

// ───── أرصدة الإجازات المستوردة (سجل الإجازات) ─────
const LL = '/api/payroll/leave-ledger';
export interface LeaveImportPreviewRow {
  row: { rowNo: number; code: number | null; department: string; name: string; carried: number; entAnnual: number; entCasual: number; total: number; final: number | null; monthly: Array<{ a: number; c: number }> };
  status: 'VALID' | 'DISCREPANCY' | 'CONFLICT' | 'UNMATCHED';
  employeeId: string | null; employeeName: string | null; employeeDepartment: string | null; issues: string[]; warnings: string[];
}
export interface LeaveImportPreview { summary: { total: number; valid: number; discrepancy: number; conflict: number; unmatched: number }; rows: LeaveImportPreviewRow[] }
export interface LeaveBatch { id: string; year: number; file_name: string | null; history_through: string; rows_total: number; rows_imported: number; status: 'PENDING' | 'APPROVED' | 'ROLLED_BACK'; approval_date: string | null; created_at: string; created_by: string | null; approved_by: string | null; note: string | null; rollback_reason: string | null }
export interface EmployeeLeaveSummary {
  year: number; imported: boolean; status: string | null; approvalDate: string | null; historyThrough: string | null;
  carriedAnnual: number; entitlementAnnual: number; entitlementCasual: number; adjustments: number; totalEntitlement: number;
  importedUsedAnnual: number; importedUsedCasual: number; systemUsedAnnual: number; systemUsedCasual: number; usedAnnual: number; usedCasual: number;
  remaining: number; declaredRemaining: number | null; monthlyUsed: Record<string, { a: number; c: number }>;
}
export interface EmployeeLeaveLedger {
  summary: EmployeeLeaveSummary;
  newLeaves: Array<{ date: string; code: string; reason: string | null; approved_by: string | null; approved_on: string | null; entered_by: string | null }>;
  audit: Array<{ action: string; previous_balance: string | null; new_balance: string | null; reason: string | null; created_at: string; by_user: string | null }>;
}
export const previewLeaveImport = (body: { year: number; historyThrough: string; aoa: unknown[][] }) =>
  apiFetch<{ ok: boolean; data: LeaveImportPreview }>(`${LL}/preview`, { method: 'POST', body: JSON.stringify(body) });
export const importLeaveBalances = (body: { year: number; historyThrough: string; aoa: unknown[][]; fileName?: string; acceptDiscrepancyRows: number[]; note?: string }) =>
  apiFetch<{ ok: boolean; data: { batchId: string; imported: number; skipped: number } }>(`${LL}/import`, { method: 'POST', body: JSON.stringify(body) });
export const listLeaveBatches = () => apiFetch<{ ok: boolean; data: LeaveBatch[] }>(`${LL}/batches`);
export const approveLeaveBatch = (id: string, approvalDate: string) => apiFetch<{ ok: boolean }>(`${LL}/batches/${encodeURIComponent(id)}/approve`, { method: 'POST', body: JSON.stringify({ approvalDate }) });
export const rollbackLeaveBatch = (id: string, reason: string) => apiFetch<{ ok: boolean }>(`${LL}/batches/${encodeURIComponent(id)}/rollback`, { method: 'POST', body: JSON.stringify({ reason }) });
export const getEmployeeLeaveLedger = (employeeId: string, year: number) => apiFetch<{ ok: boolean; data: EmployeeLeaveLedger }>(`${LL}/employee/${encodeURIComponent(employeeId)}?year=${year}`);
export const editEmployeeLeaveBalance = (employeeId: string, year: number, body: { carriedAnnual: number; entitlementAnnual: number; entitlementCasual: number; reason: string }) =>
  apiFetch<{ ok: boolean }>(`${LL}/employee/${encodeURIComponent(employeeId)}/${year}`, { method: 'PUT', body: JSON.stringify(body) });
export const getWeeklyRest = () => apiFetch<{ ok: boolean; data: { defaultDay: number | null; overrides: Array<{ id: string; employee_code: string; full_name: string; weekly_rest_day: number }> } }>(`${LL}/weekly-rest`);
export const setWeeklyRest = (body: { defaultDay?: number | null; employeeId?: string; employeeDay?: number | null }) => apiFetch<{ ok: boolean }>(`${LL}/weekly-rest`, { method: 'PUT', body: JSON.stringify(body) });

export interface LeaveBalanceFormBody { carriedAnnual: number; entitlementAnnual: number; entitlementCasual: number; monthlyUsed: Record<string, { a: number; c: number }>; historyThrough: string; reason: string }
export const addEmployeeLeaveBalance = (employeeId: string, year: number, body: LeaveBalanceFormBody) =>
  apiFetch<{ ok: boolean }>(`${LL}/employee/${encodeURIComponent(employeeId)}/${year}`, { method: 'POST', body: JSON.stringify(body) });
export interface CarryForwardRow { employeeId: string; code: string; name: string; remainingPrev: number; carriedAnnual: number; entitlementAnnual: number; entitlementCasual: number; exists: boolean }
export const carryForwardPreview = (fromYear: number, overrides: Record<string, Partial<Pick<CarryForwardRow, 'carriedAnnual' | 'entitlementAnnual' | 'entitlementCasual'>>> = {}) =>
  apiFetch<{ ok: boolean; data: { fromYear: number; toYear: number; rows: CarryForwardRow[] } }>(`${LL}/carry-forward`, { method: 'POST', body: JSON.stringify({ fromYear, preview: true, overrides }) });
export const carryForwardCommit = (fromYear: number, overrides: Record<string, Partial<Pick<CarryForwardRow, 'carriedAnnual' | 'entitlementAnnual' | 'entitlementCasual'>>>) =>
  apiFetch<{ ok: boolean; data: { batchId: string; rows: number } }>(`${LL}/carry-forward`, { method: 'POST', body: JSON.stringify({ fromYear, overrides }) });
