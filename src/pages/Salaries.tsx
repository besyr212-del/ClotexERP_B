import { renderEmployeesListA4Html } from '../lib/printing/renderEmployeesListA4';
import { useLiveRefresh } from '../lib/liveSync';
import { auditSentence } from '../lib/hr/auditSentence';
import { fmtDateTime } from '../lib/dateFormat';
import { DateInput } from '../components/common/DateInput';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ReasonDialog } from '../components/hr/ReasonDialog';
import { PayrollLineItemsModal } from '../components/hr/PayrollLineItemsModal';
import { RunDisbursementModal } from '../components/hr/RunDisbursementModal';
import { AdvanceScheduleModal } from '../components/hr/AdvanceScheduleModal';
import { HrReviewSetting } from '../components/hr/HrReviewSetting';
import { EgyptPayrollSettings } from '../components/hr/EgyptPayrollSettings';
import { useEgyptRules } from '../hooks/useEgyptRules';
import { isTrialMonth, recalculateRun } from '../lib/api/egyptPayrollApi';
import { AdvancesPanel } from '../components/hr/AdvancesPanel';
import { LeaveBalancesModal } from '../components/hr/LeaveBalancesModal';
import {
  Briefcase,
  BanknoteArrowDown,
  Download,
  FileSpreadsheet,
  History,
  Loader2,
  Plus,
  Printer,
  ReceiptText,
  Search,
  Upload,
  UserCheck,
  Wallet,
} from 'lucide-react';
import { applyDueInstallmentsToRun,
  createPayrollEmployee,
  createEmployeeAdvance,
  listPayrollEmployees,
  listPayrollRuns,
  markPayrollRunPaid,
  confirmPayrollRun,
  cancelPayrollRun,
  reviewPayrollRun,
  payEmployeeSalary,
  getEmployeePayrollSummary,
  listAdvanceInstallments,
  markAdvanceInstallmentPaid,
  getPayrollRunDetail,
  listPayrollAuditLog,
  type PayrollEmployeeDto,
  type EmployeePayrollSummaryDto,
  type PayrollRunDto,
  type AdvanceInstallmentDto,
  type PayrollRunLineDto,
  type PayrollAuditLogEntry,
} from '../lib/api/payrollApi';
import { PayrollExcelImportModal } from '../components/hr/PayrollExcelImportModal';
import { AdvancesExcelImportModal } from '../components/hr/AdvancesExcelImportModal';
import { renderPayslipA4Html } from '../lib/printing/renderPayslipA4';
import { renderPayrollSignatureSheetA4Html } from '../lib/printing/renderPayrollSignatureSheetA4';
import { openDocumentPrintWindow } from '../lib/printing/documentPrint';
import { listCashboxes, type CashboxDto } from '../lib/api/cashboxesApi';
import { ApiRequestError } from '../lib/api/client';
import type { ExchangeRateDto } from '../lib/api/exchangeRatesApi';
import { listExchangeRates } from '../lib/api/exchangeRatesApi';
import { ExchangeRatePopupButton } from '../components/treasury/ExchangeRatePopupButton';
import { convertToUsd, formatUsd, normalizeExchangeRate, round2 } from '../lib/currency';
import { usePermissions } from '../hooks/usePermissions';
import { useDefaultCurrency } from '../hooks/useDefaultCurrency';
import { payrollBoxes, payrollRateNeeded } from '../lib/hr/payrollBoxes';

type EmployeeForm = {
  employeeCode: string;
  fullName: string;
  address: string;
  phone: string;
  baseSalary: string;
  /** فارغة = عملة الفرع، إلى أن يختار المستخدم غيرها. */
  currencyCode: '' | 'SYP' | 'TRY' | 'USD' | 'EGP';
  salaryPeriod: 'weekly' | 'monthly';
};

function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function genEmployeeCode(): string {
  return `EMP-${Date.now().toString(36).toUpperCase().slice(-6)}`;
}

function money(value: string | number, currency = 'USD'): string {
  return `${Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

const emptyForm = (): EmployeeForm => ({
  employeeCode: genEmployeeCode(),
  fullName: '',
  address: '',
  phone: '',
  baseSalary: '',
  currencyCode: '',
  salaryPeriod: 'monthly',
});

export const Salaries = () => {
  const { t } = useTranslation('salaries');
  const salaryPeriodLabel = (value: PayrollEmployeeDto['salary_period']): string =>
    value === 'weekly' ? t('salaryPeriod.weekly') : t('salaryPeriod.monthly');
  const statusLabel = (isActive: boolean): string => (isActive ? t('status.active') : t('status.suspended'));
  const { has: hasPermission } = usePermissions();
  const branchCurrency = useDefaultCurrency();
  const [employees, setEmployees] = useState<PayrollEmployeeDto[]>([]);
  const [runs, setRuns] = useState<PayrollRunDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [form, setForm] = useState<EmployeeForm>(() => emptyForm());
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState('');

  const [payRun, setPayRun] = useState<PayrollRunDto | null>(null);
  const [disbRun, setDisbRun] = useState<PayrollRunDto | null>(null);
  const [scheduleFor, setScheduleFor] = useState<{ advanceId: string; advanceNo: string } | null>(null);
  const [reviewingRunId, setReviewingRunId] = useState<string | null>(null);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [advancesImportOpen, setAdvancesImportOpen] = useState(false);
  const [confirmingRunId, setConfirmingRunId] = useState<string | null>(null);
  const [installmentsOpen, setInstallmentsOpen] = useState(false);
  const [pendingInstallments, setPendingInstallments] = useState<AdvanceInstallmentDto[]>([]);
  const [installmentsLoading, setInstallmentsLoading] = useState(false);
  const [showAllInstallments, setShowAllInstallments] = useState(false);
  const [auditLogOpen, setAuditLogOpen] = useState(false);
  const [auditLogEntries, setAuditLogEntries] = useState<PayrollAuditLogEntry[]>([]);
  const [auditLogLoading, setAuditLogLoading] = useState(false);
  const [payingInstallmentId, setPayingInstallmentId] = useState<string | null>(null);
  const [printRun, setPrintRun] = useState<PayrollRunDto | null>(null);
  const [printRunLines, setPrintRunLines] = useState<PayrollRunLineDto[]>([]);
  const [itemsEditLine, setItemsEditLine] = useState<PayrollRunLineDto | null>(null);
  const [leaveBalancesOpen, setLeaveBalancesOpen] = useState(false);
  const [printRunServer, setPrintRunServer] = useState(false);
  const [printRunLoading, setPrintRunLoading] = useState(false);
  const [groupByField, setGroupByField] = useState<'department' | 'factory' | 'category'>('department');
  const [compareOpen, setCompareOpen] = useState(false);
  const [compareRunAId, setCompareRunAId] = useState('');
  const [compareRunBId, setCompareRunBId] = useState('');
  const [compareLoading, setCompareLoading] = useState(false);
  const [compareError, setCompareError] = useState<string | null>(null);
  const [compareRows, setCompareRows] = useState<
    Array<{ employeeId: string; employeeCode: string; employeeName: string; netA: number; netB: number; diff: number; status: 'ADDED' | 'REMOVED' | 'CHANGED' | 'SAME' }>
  >([]);

  async function loadAuditLog() {
    setAuditLogLoading(true);
    try {
      const res = await listPayrollAuditLog();
      setAuditLogEntries(res.data);
    } catch {
      setAuditLogEntries([]);
    } finally {
      setAuditLogLoading(false);
    }
  }

  async function runCompare() {
    if (!compareRunAId || !compareRunBId) return;
    setCompareLoading(true);
    setCompareError(null);
    try {
      const [resA, resB] = await Promise.all([getPayrollRunDetail(compareRunAId), getPayrollRunDetail(compareRunBId)]);
      const mapA = new Map(resA.data.lines.map((l) => [l.employee_id, l]));
      const mapB = new Map(resB.data.lines.map((l) => [l.employee_id, l]));
      const employeeIds = new Set([...mapA.keys(), ...mapB.keys()]);
      const rows = Array.from(employeeIds).map((employeeId) => {
        const lineA = mapA.get(employeeId);
        const lineB = mapB.get(employeeId);
        const netA = lineA ? Number(lineA.net_salary) : 0;
        const netB = lineB ? Number(lineB.net_salary) : 0;
        const diff = netB - netA;
        const status: 'ADDED' | 'REMOVED' | 'CHANGED' | 'SAME' = !lineA ? 'ADDED' : !lineB ? 'REMOVED' : diff !== 0 ? 'CHANGED' : 'SAME';
        return {
          employeeId,
          employeeCode: (lineB ?? lineA)!.employee_code,
          employeeName: (lineB ?? lineA)!.employee_name,
          netA,
          netB,
          diff,
          status,
        };
      });
      rows.sort((a, b) => Math.abs(b.diff) - Math.abs(a.diff));
      setCompareRows(rows);
    } catch (e) {
      setCompareError(e instanceof Error ? e.message : t('errors.loadFailed'));
      setCompareRows([]);
    } finally {
      setCompareLoading(false);
    }
  }

  async function openPrintRunModal(run: PayrollRunDto) {
    setPrintRun(run);
    setPrintRunLoading(true);
    try {
      const res = await getPayrollRunDetail(run.id);
      setPrintRunLines(res.data.lines);
      setPrintRunServer(Boolean(res.data.server_computed));
    } catch {
      setPrintRunLines([]);
    } finally {
      setPrintRunLoading(false);
    }
  }

  function printIndividualPayslip(run: PayrollRunDto, line: PayrollRunLineDto) {
    const html = renderPayslipA4Html({
      payrollNo: run.payroll_no,
      periodMonth: run.period_month,
      periodYear: run.period_year,
      employeeCode: line.employee_code,
      fullName: line.employee_name,
      jobTitle: line.job_title,
      department: line.department,
      factory: line.factory,
      baseSalary: Number(line.base_salary),
      allowances: Number(line.allowances),
      deductions: Number(line.deductions),
      netSalary: Number(line.net_salary),
      currencyCode: run.currency_code,
      detail: line.excel_detail,
      items: (line.items ?? []).map((it) => ({ kind: it.kind, amount: Number(it.amount), note: it.note })),
      trial: runIsTrial(run),
    });
    openDocumentPrintWindow(html, `كشف راتب - ${line.employee_name}`);
  }

  function printSignatureSheet(run: PayrollRunDto, lines: PayrollRunLineDto[]) {
    const html = renderPayrollSignatureSheetA4Html({
      payrollNo: run.payroll_no,
      periodMonth: run.period_month,
      periodYear: run.period_year,
      department: run.department,
      currencyCode: run.currency_code,
      lines: lines.map((l) => ({ employeeCode: l.employee_code, fullName: l.employee_name, netSalary: Number(l.net_salary) })),
    });
    openDocumentPrintWindow(html, `كشف قبض رواتب - ${run.payroll_no}`);
  }

  const loadPendingInstallments = useCallback(async () => {
    setInstallmentsLoading(true);
    try {
      const res = await listAdvanceInstallments();
      setPendingInstallments(showAllInstallments ? res.data : res.data.filter((i) => i.status === 'PENDING'));
    } catch {
      setPendingInstallments([]);
    } finally {
      setInstallmentsLoading(false);
    }
  }, [showAllInstallments]);

  useEffect(() => {
    if (installmentsOpen) void loadPendingInstallments();
  }, [installmentsOpen, loadPendingInstallments]);

  async function handleMarkInstallmentPaid(id: string) {
    setPayingInstallmentId(id);
    try {
      await markAdvanceInstallmentPaid(id);
      void loadPendingInstallments();
    } catch (e) {
      setError(e instanceof Error ? e.message : t('errors.loadFailed'));
    } finally {
      setPayingInstallmentId(null);
    }
  }
  const [payEmployee, setPayEmployee] = useState<PayrollEmployeeDto | null>(null);
  const [advanceEmployee, setAdvanceEmployee] = useState<PayrollEmployeeDto | null>(null);
  const [payCashboxes, setPayCashboxes] = useState<CashboxDto[]>([]);
  const [payCashboxId, setPayCashboxId] = useState('');
  const [payDate, setPayDate] = useState(todayIso());
  const [payAmount, setPayAmount] = useState('');
  const [installmentCount, setInstallmentCount] = useState('1');
  const [payModalLoading, setPayModalLoading] = useState(false);
  const [payErr, setPayErr] = useState<string | null>(null);
  const [exchangeRates, setExchangeRates] = useState<ExchangeRateDto[]>([]);
  const [payExchangeRateToUsd, setPayExchangeRateToUsd] = useState('1');

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [e, r] = await Promise.all([listPayrollEmployees({}), listPayrollRuns()]);
      setEmployees(e.data);
      setRuns(r.data);
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : t('errors.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, []);
  useLiveRefresh(['hr', 'treasury'], () => void load());

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    void listExchangeRates()
      .then((res) => setExchangeRates(res.data))
      .catch(() => setExchangeRates([]));
  }, []);

  const filteredEmployees = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return employees;
    return employees.filter((emp) => {
      return (
        emp.employee_code.toLowerCase().includes(q) ||
        emp.full_name.toLowerCase().includes(q) ||
        (emp.phone || '').toLowerCase().includes(q) ||
        (emp.address || '').toLowerCase().includes(q)
      );
    });
  }, [employees, search]);

  const totalsByCurrency = useMemo(() => {
    return employees.reduce<Record<string, number>>((acc, emp) => {
      acc[emp.currency_code] = (acc[emp.currency_code] || 0) + Number(emp.base_salary || 0);
      return acc;
    }, {});
  }, [employees]);

  const formCurrency = form.currencyCode || (branchCurrency.loaded ? branchCurrency.defaultCurrency : '');
  const patchForm = (patch: Partial<EmployeeForm>) => setForm((prev) => ({ ...prev, ...patch }));

  const resetForm = () => {
    setForm(emptyForm());
    setError(null);
  };

  const openNewEmployee = () => {
    resetForm();
    setModalOpen(true);
  };

  const submitEmployee = async (afterSave: 'close' | 'pay') => {
    if (!form.fullName.trim()) {
      setError(t('errors.nameRequired'));
      return;
    }
    if (!form.phone.trim()) {
      setError(t('errors.phoneRequired'));
      return;
    }
    const salary = Number(form.baseSalary);
    if (!Number.isFinite(salary) || salary <= 0) {
      setError(t('errors.salaryInvalid'));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const created = await createPayrollEmployee({
        employeeCode: form.employeeCode.trim() || genEmployeeCode(),
        fullName: form.fullName.trim(),
        address: form.address.trim() || null,
        phone: form.phone.trim(),
        baseSalary: salary,
        currencyCode: formCurrency || undefined,
        salaryPeriod: form.salaryPeriod,
      });
      setEmployees((rows) => [created.data, ...rows]);
      setModalOpen(false);
      resetForm();
      if (afterSave === 'pay') {
        await openEmployeePayModal(created.data);
      }
    } catch (err) {
      setError(err instanceof ApiRequestError ? err.message : t('errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const loadPayModalData = async (paymentCurrency: string) => {
    const [cashRes, rateRes] = await Promise.all([listCashboxes({ active: true }), listExchangeRates()]);
    const allowed = payrollBoxes(cashRes.data ?? []);
    const boxes = [...allowed.cash, ...allowed.bank];
    const rates = rateRes.data ?? [];
    setPayCashboxes(boxes);
    setExchangeRates(rates);
    const preferred =
      boxes.find((b) => b.is_default) ||
      boxes.find((b) => b.code === `EMP-${paymentCurrency}` || b.code.startsWith('EMP-')) ||
      boxes[0];
    setPayCashboxId(preferred?.id ?? '');
    const code = String(paymentCurrency || 'USD').trim().toUpperCase();
    const rateRow = rates.find((r) => r.currency_code === code);
    // C-065: بلا سعر محفوظ يبقى الحقل فارغاً ويُرفض الحفظ، ولا يُستعمل رقم بديل.
    setPayExchangeRateToUsd(code === 'USD' ? '1' : String(rateRow?.exchange_rate_to_usd ?? ''));
  };

  const [payPeriod, setPayPeriod] = useState<string>(() => todayIso().slice(0, 7));
  const [paySummary, setPaySummary] = useState<EmployeePayrollSummaryDto | null>(null);
  const [paySummaryLoading, setPaySummaryLoading] = useState(false);

  const loadEmployeePaySummary = async (employee: PayrollEmployeeDto, period: string) => {
    const [y, m] = period.split('-').map(Number);
    if (!y || !m) return;
    setPaySummaryLoading(true);
    try {
      const res = await getEmployeePayrollSummary(employee.id, y, m);
      setPaySummary(res.data);
      setPayAmount(String(res.data.remainingPayable));
    } catch {
      setPaySummary(null);
      setPayAmount(String(Number(employee.base_salary || 0)));
    } finally {
      setPaySummaryLoading(false);
    }
  };

  const openEmployeePayModal = async (employee: PayrollEmployeeDto) => {
    const initialPeriod = todayIso().slice(0, 7);
    setPayRun(null);
    setPayEmployee(employee);
    setAdvanceEmployee(null);
    setPayErr(null);
    setPayDate(todayIso());
    setPayPeriod(initialPeriod);
    setPaySummary(null);
    setPayAmount(String(Number(employee.base_salary || 0)));
    setPayModalLoading(true);
    try {
      await Promise.all([
        loadPayModalData(employee.currency_code),
        loadEmployeePaySummary(employee, initialPeriod),
      ]);
    } catch (e) {
      setPayCashboxes([]);
      setPayErr(e instanceof ApiRequestError ? e.message : t('errors.cashboxesLoadFailed'));
    } finally {
      setPayModalLoading(false);
    }
  };

  const { rules: egyptRules, reload: reloadEgyptRules } = useEgyptRules();
  const runIsTrial = (run: PayrollRunDto) => isTrialMonth(egyptRules, run.period_year, run.period_month);
  const handleRecalculate = async (run: PayrollRunDto) => {
    try { await recalculateRun(run.id); setError(null); await load(); }
    catch (e) { setError(e instanceof Error ? e.message : 'تعذّرت إعادة الحساب'); }
  };

  const [cancelRun, setCancelRun] = useState<PayrollRunDto | null>(null);

  const handleConfirmRun = useCallback(async (run: PayrollRunDto) => {
    setConfirmingRunId(run.id);
    try {
      const pending = (await getPayrollRunDetail(run.id)).data.pending_decisions ?? 0;
      if (pending > 0 && !window.confirm(`في هذا الشهر ${pending} يوم بده قرار من صفحة الحضور، ولا يُحسب تأخيره أو بدل انتقاله. بعد التأكيد لا تُعدَّل هذه الأيام. هل تريد التأكيد؟`)) return;
      await confirmPayrollRun(run.id);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : t('runs.confirmFailed'));
    } finally {
      setConfirmingRunId(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  const handleApplyInstallments = useCallback(async (run: PayrollRunDto) => {
    if (!window.confirm('خصم كل أقساط السلف المستحقة حتى شهر هذا المسير من رواتب موظفيه؟ (لا يُخصم أي قسط مرتين، ويمكن تعديل البنود بعدها).')) return;
    try {
      const res = await applyDueInstallmentsToRun(run.id);
      const d = res.data;
      window.alert(d.installments ? `أُضيف ${d.installments} قسط لـ ${d.linesTouched} موظف بإجمالي ${d.totalAmount}` : 'لا أقساط مستحقة جديدة لهذا المسير');
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذّر خصم الأقساط');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  const handleReviewRun = useCallback(async (run: PayrollRunDto) => {
    setReviewingRunId(run.id);
    try {
      await reviewPayrollRun(run.id);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'تعذّرت المراجعة');
    } finally {
      setReviewingRunId(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [load]);

  const openRunPayModal = useCallback(async (run: PayrollRunDto) => {
    setAdvanceEmployee(null);
    setPayEmployee(null);
    setPayRun(run);
    setPayErr(null);
    setPayDate(todayIso());
    setPayAmount(String(Number(run.total_net || 0)));
    setPayModalLoading(true);
    try {
      await loadPayModalData(run.currency_code);
    } catch (e) {
      setPayCashboxes([]);
      setPayErr(e instanceof ApiRequestError ? e.message : t('errors.cashboxesLoadFailed'));
    } finally {
      setPayModalLoading(false);
    }
  }, [t]);

  const openAdvanceModal = async (employee: PayrollEmployeeDto) => {
    setPayRun(null);
    setPayEmployee(null);
    setAdvanceEmployee(employee);
    setPayErr(null);
    setPayDate(todayIso());
    setPayAmount('');
    setInstallmentCount('1');
    setPayModalLoading(true);
    try {
      await loadPayModalData(employee.currency_code);
    } catch (e) {
      setPayCashboxes([]);
      setPayErr(e instanceof ApiRequestError ? e.message : t('errors.employeeCashboxesLoadFailed'));
    } finally {
      setPayModalLoading(false);
    }
  };

  const closePayModal = () => {
    setPayRun(null);
    setPayEmployee(null);
    setAdvanceEmployee(null);
    setPayErr(null);
    setPayCashboxes([]);
    setPayCashboxId('');
    setPayModalLoading(false);
  };

  const submitCashOut = async () => {
    if (!payRun && !payEmployee && !advanceEmployee) return;
    if (!advanceRequestOnly && !payCashboxId) {
      setPayErr(t('errors.chooseCashbox'));
      return;
    }
    const payRate =
      payTargetCurrency === 'USD' ? 1 : normalizeExchangeRate(payExchangeRateToUsd);
    if (!advanceRequestOnly && payRateNeeded && !payRate) {
      setPayErr(t('errors.exchangeRateInvalid'));
      return;
    }
    setPayErr(null);
    setPayModalLoading(true);
    try {
      const exchangePayload =
        payRateNeeded && payRate ? { exchangeRateToUsd: payRate } : undefined;
      if (advanceEmployee) {
        const amount = Number(payAmount);
        if (!Number.isFinite(amount) || amount <= 0) {
          setPayErr(t('errors.advanceAmountInvalid'));
          return;
        }
        const installments = Number(installmentCount) || 1;
        await createEmployeeAdvance(advanceEmployee.id, {
          cashboxId: advanceRequestOnly ? undefined : payCashboxId,
          advanceDate: payDate,
          amount,
          notes: t('notes.advance', { name: advanceEmployee.full_name }),
          ...(installments > 1 ? { installmentCount: installments } : {}),
          ...exchangePayload,
        });
      } else if (payEmployee) {
        const [pYear, pMonth] = payPeriod.split('-').map(Number);
        await payEmployeeSalary(payEmployee.id, {
          cashboxId: payCashboxId,
          paymentDate: payDate,
          period: payPeriod,
          periodYear: pYear || undefined,
          periodMonth: pMonth || undefined,
          amount: Number(payAmount),
          settleAdvances: true,
          notes: t('notes.payment', { name: payEmployee.full_name }),
          ...exchangePayload,
        });
      } else if (payRun) {
        await markPayrollRunPaid(payRun.id, {
          cashboxId: payCashboxId,
          paymentDate: payDate,
          ...exchangePayload,
        });
      }
      closePayModal();
      await load();
    } catch (e) {
      setPayErr(e instanceof ApiRequestError ? e.message : t('errors.cashOutFailed'));
    } finally {
      setPayModalLoading(false);
    }
  };

  const exportEmployeesExcel = async () => {
    const XLSX = await import('xlsx');
    const rows = filteredEmployees.map((emp) => ({
      [t('export.employeeCode')]: emp.employee_code,
      [t('export.fullName')]: emp.full_name,
      [t('export.address')]: emp.address || '',
      [t('export.phone')]: emp.phone || '',
      [t('export.salary')]: Number(emp.base_salary || 0),
      [t('export.currency')]: emp.currency_code,
      [t('export.salaryPeriod')]: salaryPeriodLabel(emp.salary_period),
      [t('export.status')]: statusLabel(emp.is_active),
    }));
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Employees');
    XLSX.writeFile(wb, `employees-${todayIso()}.xlsx`);
  };

  const printEmployeesA4 = () => {
    const html = renderEmployeesListA4Html(
      filteredEmployees.map((emp) => ({ code: emp.employee_code, fullName: emp.full_name, address: emp.address || '', phone: emp.phone || '', salary: money(emp.base_salary, emp.currency_code), period: salaryPeriodLabel(emp.salary_period), status: statusLabel(emp.is_active) })),
      {
        title: t('print.heading'), printDate: t('print.printDate', { date: todayIso() }), count: t('print.employeesCount', { count: filteredEmployees.length }), index: t('print.colIndex'), code: t('print.colEmployeeCode'), fullName: t('print.colFullName'),
        address: t('print.colAddress'), phone: t('print.colPhone'), salary: t('print.colSalary'), period: t('print.colSalaryPeriod'), status: t('print.colStatus'), noData: t('print.noData'),
      },
    );
    const win = window.open('', '_blank', 'width=1100,height=800');
    if (!win) return;
    win.document.open();
    win.document.write(html);
    win.document.close();
    win.focus();
    setTimeout(() => win.print(), 300);
  };

  // من لا يملك صلاحية «صرف السلف» يقدّم طلباً فقط (بلا صندوق ولا حركة نقدية)؛ المالك يعتمد ويصرف.
  // C-106: سلفة في شهر تجريبي تُسجَّل للحساب فقط، بلا صندوق.
  const advanceTrial = Boolean(advanceEmployee) && isTrialMonth(egyptRules, Number(payDate.slice(0, 4)), Number(payDate.slice(5, 7)));
  const advanceRequestOnly = Boolean(advanceEmployee) && (advanceTrial || !hasPermission('advances.disburse'));
  const payTrial = Boolean(payEmployee) && Boolean(paySummary?.egypt?.trial);
  const payTargetCurrency = advanceEmployee?.currency_code || payEmployee?.currency_code || payRun?.currency_code || 'USD';
  const payTargetAmount = payEmployee ? Number(payEmployee.base_salary) : Number(payRun?.total_net || 0);
  const payTargetTitle = advanceEmployee ? t('payModal.titleAdvance') : payEmployee ? t('payModal.titleDeliver') : t('payModal.titleRun');
  const payTargetName = advanceEmployee?.full_name || payEmployee?.full_name || payRun?.payroll_no;

  const selectedPayCashbox = payCashboxes.find((b) => b.id === payCashboxId);
  const payRateNeeded = payrollRateNeeded(payTargetCurrency, [selectedPayCashbox], branchCurrency.defaultCurrency);
  const payAmountNum = Number(payAmount) || payTargetAmount;
  const payRateNum = payTargetCurrency === 'USD' ? 1 : normalizeExchangeRate(payExchangeRateToUsd);
  const payAmountUsd =
    payTargetCurrency === 'USD' ? payAmountNum : payRateNum > 0 ? round2(convertToUsd(payAmountNum, payRateNum)) : 0;
  const cashboxCurrency = selectedPayCashbox?.currency_code || 'USD';
  const cashboxRate =
    cashboxCurrency === 'USD'
      ? 1
      : normalizeExchangeRate(exchangeRates.find((r) => r.currency_code === cashboxCurrency)?.exchange_rate_to_usd);
  const cashboxDeduction =
    !selectedPayCashbox || payAmountNum <= 0
      ? 0
      : cashboxCurrency === payTargetCurrency
        ? payAmountNum
        : cashboxCurrency === 'USD'
          ? payAmountUsd
          : cashboxRate > 0
            ? round2(payAmountUsd * cashboxRate)
            : 0;

  const formSalaryUsd = useMemo(() => {
    const salary = Number(form.baseSalary);
    if (!Number.isFinite(salary) || salary <= 0) return null;
    if (formCurrency === 'USD') return salary;
    const rate = normalizeExchangeRate(
      exchangeRates.find((r) => r.currency_code === formCurrency)?.exchange_rate_to_usd,
    );
    if (!rate) return null;
    return round2(convertToUsd(salary, rate));
  }, [form.baseSalary, formCurrency, exchangeRates]);

  return (
    <div className="max-w-7xl mx-auto space-y-6" dir="rtl">
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold text-slate-900">{t('pageTitle')}</h2>
          <p className="text-slate-500 mt-1">{t('pageSubtitle')}</p>
          <HrReviewSetting canEdit={hasPermission('payroll.approve')} />
        </div>
        <div className="flex flex-wrap gap-2">
          <Link
            to="/salaries/log"
            className="bg-white border border-slate-200 text-slate-700 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-slate-50"
          >
            <History className="w-4 h-4" />
            {t('buttons.payrollLog')}
          </Link>
          <ExchangeRatePopupButton onRatesChange={setExchangeRates} />
          <button type="button" onClick={() => setLeaveBalancesOpen(true)} className="bg-white border border-slate-200 text-slate-700 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-slate-50">
            <Briefcase className="w-4 h-4" />
            {t('leaveBalances.open')}
          </button>
          {hasPermission('payroll.manage') && (
            <button type="button" onClick={() => setImportModalOpen(true)} className="bg-white border border-slate-200 text-slate-700 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-slate-50">
              <Upload className="w-4 h-4" />
              {t('buttons.importExcel')}
            </button>
          )}
          {hasPermission('advances.create') && (
            <button type="button" onClick={() => setAdvancesImportOpen(true)} className="bg-white border border-slate-200 text-slate-700 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-slate-50">
              <Upload className="w-4 h-4" />
              استيراد سلف من Excel
            </button>
          )}
          <button type="button" onClick={printEmployeesA4} className="bg-white border border-slate-200 text-slate-700 px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-slate-50">
            <Printer className="w-4 h-4" />
            {t('buttons.printA4')}
          </button>
          <button type="button" onClick={() => void exportEmployeesExcel()} className="bg-emerald-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-emerald-700">
            <FileSpreadsheet className="w-4 h-4" />
            {t('buttons.exportExcel')}
          </button>
          <button type="button" className="bg-white border border-slate-200 text-slate-700 px-4 py-2 rounded-lg flex items-center gap-2">
            <Briefcase className="w-4 h-4" />
            {t('buttons.manageEmployees')}
          </button>
          {hasPermission('payroll.manage') && (
            <button type="button" onClick={openNewEmployee} className="bg-indigo-600 text-white px-4 py-2 rounded-lg flex items-center gap-2 hover:bg-indigo-700 transition shadow-sm font-medium">
              <Plus className="w-4 h-4" />
              {t('buttons.addEmployee')}
            </button>
          )}
        </div>
      </div>

      {error && <div className="rounded-lg border border-rose-200 bg-rose-50 text-rose-800 px-4 py-3 text-sm">{error}</div>}

      <EgyptPayrollSettings canEdit={hasPermission('payroll.approve')} onChanged={() => void reloadEgyptRules()} />

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        {(Object.entries(totalsByCurrency) as Array<[string, number]>).map(([currency, total]) => (
          <div key={currency} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
            <p className="text-xs text-slate-500 font-bold">{t('totals.totalByCurrency', { currency })}</p>
            <p className="mt-1 text-xl font-black text-slate-900">{money(total, currency)}</p>
          </div>
        ))}
      </div>

      {runs.length > 0 && (
        <div className="bg-white rounded-xl border border-slate-200 p-4 shadow-sm">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h3 className="font-bold text-slate-900 flex items-center gap-2">
              <ReceiptText className="w-5 h-5 text-indigo-600" />
              {t('runs.title')}
            </h3>
            {runs.length > 1 && (
              <button
                type="button"
                onClick={() => {
                  setCompareOpen(true);
                  setCompareRows([]);
                  setCompareError(null);
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
              >
                {t('runs.compareTwoRuns')}
              </button>
            )}
          </div>
          <ul className="text-sm space-y-2">
            {runs.slice(0, 5).map((run) => (
              <li key={run.id} className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 py-3 last:border-0">
                <div className="space-y-1">
                  <span className="font-mono font-semibold text-slate-800">{run.payroll_no}</span>
                  <div className="text-slate-600 text-xs">
                    {run.period_month}/{run.period_year} - {t('runs.net')} <strong className="text-slate-900">{money(run.total_net, run.currency_code)}</strong>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className={`px-2 py-1 rounded text-xs font-bold ${run.status === 'PAID' ? 'bg-emerald-100 text-emerald-800' : run.status === 'CONFIRMED' ? 'bg-indigo-100 text-indigo-800' : run.status === 'DRAFT' ? 'bg-amber-100 text-amber-900' : 'bg-slate-100 text-slate-600'}`}>
                    {t(`runs.status.${run.status === 'DRAFT' && run.reviewed_at ? 'REVIEWED' : run.status}`)}
                  </span>
                  {run.status === 'DRAFT' && run.reviewed_at && run.reviewed_by && (
                    <span className="text-xs text-slate-500">{t('runs.reviewedBy', { name: run.reviewed_by })}</span>
                  )}
                  {run.status === 'DRAFT' && !run.reviewed_at && hasPermission('payroll.review') && (
                    <button
                      type="button"
                      onClick={() => void handleReviewRun(run)}
                      disabled={reviewingRunId === run.id}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs font-semibold text-sky-800 hover:bg-sky-100 disabled:opacity-60"
                    >
                      {reviewingRunId === run.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                      مراجعة المسير
                    </button>
                  )}
                  {run.status === 'DRAFT' && hasPermission('payroll.manage') && (
                    <button
                      type="button"
                      onClick={() => void handleApplyInstallments(run)}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-amber-200 bg-amber-50 px-3 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100"
                      title="يخصم كل الأقساط المستحقة حتى شهر المسير دفعة واحدة"
                    >
                      خصم أقساط السلف المستحقة
                    </button>
                  )}
                  {run.status === 'DRAFT' && egyptRules && hasPermission('payroll.manage') && (
                    <button type="button" onClick={() => void handleRecalculate(run)} title="يعيد حساب الرواتب من الحضور والسلف الآن" className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50">
                      إعادة الحساب
                    </button>
                  )}
                  {runIsTrial(run) && <span className="rounded bg-violet-100 px-2 py-1 text-xs font-bold text-violet-800">تجريبي، للمقارنة فقط</span>}
                  {run.status === 'DRAFT' && !runIsTrial(run) && hasPermission('payroll.approve') && (
                    <button
                      type="button"
                      onClick={() => void handleConfirmRun(run)}
                      disabled={confirmingRunId === run.id}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
                    >
                      {confirmingRunId === run.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : null}
                      {t('runs.confirm')}
                    </button>
                  )}
                  {(run.status === 'DRAFT' || run.status === 'CONFIRMED') && hasPermission('payroll.approve') && (
                    <button type="button" data-testid="payroll-run-cancel" onClick={() => setCancelRun(run)} className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-100">
                      {t('runs.cancel')}
                    </button>
                  )}
                  {(run.status === 'CONFIRMED' || run.status === 'PAID') && (
                    <button type="button" onClick={() => setDisbRun(run)} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50">
                      كشف الصرف
                    </button>
                  )}
                  <button type="button" onClick={() => void openPrintRunModal(run)} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50">
                    <Printer className="w-3.5 h-3.5" />
                    {t('runs.printSlips')}
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm">
        <button type="button" onClick={() => setInstallmentsOpen((v) => !v)} className="w-full flex items-center justify-between p-4 text-start font-bold text-slate-900">
          <span>{t('installments.title')}</span>
          <span className="text-xs font-bold text-slate-400">{installmentsOpen ? '▲' : '▼'}</span>
        </button>
        {installmentsOpen && (
          <div className="border-t border-slate-200 p-4">
            <label className="mb-3 flex items-center gap-2 text-xs font-semibold text-slate-600">
              <input
                type="checkbox"
                checked={showAllInstallments}
                onChange={(e) => setShowAllInstallments(e.target.checked)}
              />
              {t('installments.showAll')}
            </label>
            {installmentsLoading ? (
              <Loader2 className="h-4 w-4 animate-spin text-slate-400" />
            ) : pendingInstallments.length === 0 ? (
              <p className="text-sm text-slate-400">{t('installments.empty')}</p>
            ) : (
              <ul className="space-y-2 text-sm">
                {pendingInstallments.map((inst) => (
                  <li key={inst.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-100 px-3 py-2">
                    <div>
                      <span className="font-bold text-slate-800">{inst.full_name}</span>
                      <span className="text-xs text-slate-500">
                        {' '}
                        — {t('installments.installmentOf', { no: inst.installment_no, total: inst.installment_count })} —{' '}
                        {inst.due_month}/{inst.due_year} — {money(inst.amount, inst.currency_code)}
                        {inst.status === 'PAID' ? ` — ${t('installments.paidLabel')}` : ''}
                      </span>
                    </div>
                    {inst.status === 'PENDING' && hasPermission('advances.edit') && (
                      <button
                        type="button"
                        onClick={() => setScheduleFor({ advanceId: inst.advance_id, advanceNo: inst.advance_no })}
                        className="rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100"
                      >
                        تعديل الجدول
                      </button>
                    )}
                    {inst.status === 'PENDING' && hasPermission('advances.approve') && (
                      <button
                        type="button"
                        onClick={() => void handleMarkInstallmentPaid(inst.id)}
                        disabled={payingInstallmentId === inst.id}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-60"
                      >
                        {payingInstallmentId === inst.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                        {t('installments.markPaid')}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm">
        <button
          type="button"
          onClick={() => {
            setAuditLogOpen((v) => !v);
            if (!auditLogOpen) void loadAuditLog();
          }}
          className="w-full flex items-center justify-between p-4 text-start font-bold text-slate-900"
        >
          <span>{t('auditLog.title')}</span>
          <span className="text-xs font-bold text-slate-400">{auditLogOpen ? '▲' : '▼'}</span>
        </button>
        {auditLogOpen && (
          <div className="border-t border-slate-200 p-4">
            {auditLogLoading ? (
              <Loader2 className="h-4 w-4 animate-spin text-slate-400" />
            ) : auditLogEntries.length === 0 ? (
              <p className="text-sm text-slate-400">{t('auditLog.empty')}</p>
            ) : (
              <ul className="space-y-2 text-sm">
                {auditLogEntries.map((entry) => (
                  <li key={entry.id} className="rounded-lg border border-slate-100 px-3 py-2">
                    <p className="break-words font-bold text-slate-800">{auditSentence(entry, t)}</p>
                    <p className="mt-1 text-xs text-slate-500">{t('auditLog.by', { name: entry.userName || '—', at: fmtDateTime(new Date(entry.createdAt)) })}</p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex flex-wrap gap-4 items-center justify-between bg-slate-50">
          <div className="relative flex-1 max-w-md">
            <Search className="w-5 h-5 text-slate-400 absolute right-3 top-2.5" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('search.placeholder')}
              className="w-full pr-10 pl-4 py-2 bg-white border border-slate-200 rounded-lg shadow-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-right text-sm">
            <thead className="bg-slate-800 text-slate-100 font-medium">
              <tr>
                <th className="px-5 py-4">{t('table.employeeCode')}</th>
                <th className="px-5 py-4">{t('table.fullName')}</th>
                <th className="px-5 py-4">{t('table.address')}</th>
                <th className="px-5 py-4">{t('table.phone')}</th>
                <th className="px-5 py-4">{t('table.salary')}</th>
                <th className="px-5 py-4">{t('table.paidSalaries')}</th>
                <th className="px-5 py-4">{t('table.advances')}</th>
                <th className="px-5 py-4">{t('table.salaryPeriod')}</th>
                <th className="px-5 py-4">{t('table.status')}</th>
                <th className="px-5 py-4">{t('table.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={10} className="px-6 py-12 text-center text-slate-500">
                    <Loader2 className="w-6 h-6 animate-spin inline ml-2" />
                    {t('table.loading')}
                  </td>
                </tr>
              ) : filteredEmployees.length === 0 ? (
                <tr>
                  <td colSpan={10} className="px-6 py-12 text-center text-slate-500">{t('table.noData')}</td>
                </tr>
              ) : (
                filteredEmployees.map((emp) => (
                  <tr key={emp.id} className="hover:bg-slate-50 bg-white">
                    <td className="px-5 py-4 font-mono text-slate-500">{emp.employee_code}</td>
                    <td className="px-5 py-4 font-bold text-slate-900">{emp.full_name}</td>
                    <td className="px-5 py-4 text-slate-600">{emp.address || '-'}</td>
                    <td className="px-5 py-4 font-mono">{emp.phone || '-'}</td>
                    <td className="px-5 py-4 font-bold">{money(emp.base_salary, emp.currency_code)}</td>
                    <td className="px-5 py-4">
                      <div className="font-bold text-emerald-700">{money(emp.total_salary_paid || 0, emp.currency_code)}</div>
                      {Number(emp.payment_count || 0) > 0 && (
                        <Link to={`/salaries/log?search=${encodeURIComponent(emp.full_name)}`} className="text-xs text-indigo-600 hover:underline">
                          {t('table.paymentCount', { count: emp.payment_count })}
                        </Link>
                      )}
                    </td>
                    <td className="px-5 py-4 font-bold text-amber-700">{money(emp.total_advances || 0, emp.currency_code)}</td>
                    <td className="px-5 py-4">{salaryPeriodLabel(emp.salary_period)}</td>
                    <td className="px-5 py-4">
                      <span className={`px-2 py-1 rounded text-xs font-bold ${emp.is_active ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-100 text-slate-600'}`}>
                        {statusLabel(emp.is_active)}
                      </span>
                    </td>
                    <td className="px-5 py-4">
                      <div className="flex flex-wrap gap-1.5">
                        {hasPermission('payroll.disburse') && (
                          <button type="button" onClick={() => void openEmployeePayModal(emp)} disabled={!emp.is_active} className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-40">
                            <Download className="w-3.5 h-3.5" />
                            {t('table.deliver')}
                          </button>
                        )}
                        {hasPermission('advances.create') && (
                          <button type="button" onClick={() => void openAdvanceModal(emp)} disabled={!emp.is_active} className="inline-flex items-center gap-1.5 rounded-lg bg-amber-500 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-600 disabled:opacity-40">
                            <BanknoteArrowDown className="w-3.5 h-3.5" />
                            {t('table.advance')}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
            {!loading && filteredEmployees.length > 0 && (
              <tfoot className="bg-slate-50 font-bold border-t-2 border-slate-200">
                <tr>
                  <td colSpan={7} className="px-6 py-4 text-center">{t('table.footerSummary')}</td>
                  <td colSpan={2} className="px-6 py-4 text-slate-700">{t('table.employeeCount', { count: filteredEmployees.length })}</td>
                  <td className="px-6 py-4"><UserCheck className="w-4 h-4 text-slate-300 inline" /></td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>

      {modalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" dir="rtl">
          <div className="bg-white rounded-2xl shadow-xl max-w-2xl w-full border border-slate-200 overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 bg-gradient-to-l from-indigo-50 to-white">
              <h3 className="font-bold text-xl text-slate-900">{t('modal.addEmployeeTitle')}</h3>
              <p className="text-sm text-slate-500 mt-1">{t('modal.addEmployeeSubtitle')}</p>
            </div>
            <div className="p-6 grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label={t('modal.fields.employeeCode')}>
                <input value={form.employeeCode} onChange={(e) => patchForm({ employeeCode: e.target.value })} className="w-full border border-slate-200 rounded-lg px-3 py-2" />
              </Field>
              <Field label={t('modal.fields.fullName')}>
                <input value={form.fullName} onChange={(e) => patchForm({ fullName: e.target.value })} className="w-full border border-slate-200 rounded-lg px-3 py-2" />
              </Field>
              <Field label={t('modal.fields.address')}>
                <input value={form.address} onChange={(e) => patchForm({ address: e.target.value })} className="w-full border border-slate-200 rounded-lg px-3 py-2" />
              </Field>
              <Field label={t('modal.fields.phone')}>
                <input value={form.phone} onChange={(e) => patchForm({ phone: e.target.value })} className="w-full border border-slate-200 rounded-lg px-3 py-2" dir="ltr" />
              </Field>
              <Field label={t('modal.fields.salary')}>
                <input type="number" min="0" value={form.baseSalary} onChange={(e) => patchForm({ baseSalary: e.target.value })} className="w-full border border-slate-200 rounded-lg px-3 py-2" dir="ltr" />
                {formSalaryUsd != null && formCurrency !== 'USD' && formCurrency !== branchCurrency.defaultCurrency ? (
                  <p className="text-xs text-indigo-700 mt-1 font-semibold">{t('modal.equivalentApprox', { amount: formatUsd(formSalaryUsd) })}</p>
                ) : null}
              </Field>
              <Field label={t('modal.fields.salaryCurrency')}>
                <select value={formCurrency} onChange={(e) => patchForm({ currencyCode: e.target.value as EmployeeForm['currencyCode'] })} className="w-full border border-slate-200 rounded-lg px-3 py-2 bg-white">
                  {!formCurrency && <option value="">…</option>}
                  <option value="EGP">{t('modal.currency.egp')}</option>
                  <option value="SYP">{t('modal.currency.syp')}</option>
                  <option value="TRY">{t('modal.currency.try')}</option>
                  <option value="USD">{t('modal.currency.usd')}</option>
                </select>
              </Field>
              <Field label={t('modal.fields.salaryPeriod')}>
                <select value={form.salaryPeriod} onChange={(e) => patchForm({ salaryPeriod: e.target.value as EmployeeForm['salaryPeriod'] })} className="w-full border border-slate-200 rounded-lg px-3 py-2 bg-white">
                  <option value="monthly">{t('modal.period.monthly')}</option>
                  <option value="weekly">{t('modal.period.weekly')}</option>
                </select>
              </Field>
            </div>
            <div className="px-6 py-4 bg-slate-50 border-t border-slate-200 flex flex-wrap justify-end gap-2">
              <button type="button" onClick={() => setModalOpen(false)} className="px-4 py-2 border border-slate-200 rounded-lg bg-white">{t('modal.cancel')}</button>
              <button type="button" disabled={saving} onClick={() => void submitEmployee('pay')} className="px-4 py-2 bg-emerald-600 text-white rounded-lg disabled:opacity-50">
                {t('modal.saveThenDeliver')}
              </button>
              <button type="button" disabled={saving} onClick={() => void submitEmployee('close')} className="px-4 py-2 bg-indigo-600 text-white rounded-lg disabled:opacity-50">
                {saving ? t('modal.saving') : t('modal.saveEmployee')}
              </button>
            </div>
          </div>
        </div>
      )}

      {(payRun || payEmployee || advanceEmployee) && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" dir="rtl">
          <div className="bg-white rounded-xl shadow-xl max-w-md w-full border border-slate-200 overflow-hidden">
            <div className="border-b border-slate-200 px-5 py-4 bg-slate-50">
              <h3 className="font-bold text-lg text-slate-900">{payTargetTitle}</h3>
              <p className="text-sm text-slate-600 mt-1">{payTargetName}</p>
            </div>
            <div className="p-5 space-y-4">
              {payErr && <div className="text-sm text-rose-800 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2">{payErr}</div>}
              {payEmployee && (
                <div className="rounded-lg bg-indigo-50/60 border border-indigo-200 px-3 py-2.5 text-xs space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label className="font-bold text-indigo-900">فترة الراتب (شهر / سنة)</label>
                    <input
                      type="month"
                      value={payPeriod}
                      onChange={(e) => {
                        const next = e.target.value;
                        setPayPeriod(next);
                        if (next && payEmployee) void loadEmployeePaySummary(payEmployee, next);
                      }}
                      className="rounded border border-indigo-200 bg-white px-2 py-1 font-mono text-xs"
                      dir="ltr"
                    />
                  </div>
                  {paySummaryLoading ? (
                    <div className="text-indigo-700 flex items-center gap-1"><Loader2 className="w-3.5 h-3.5 animate-spin" /> جاري حساب استحقاق الفترة...</div>
                  ) : paySummary ? (
                    <div className="grid grid-cols-2 gap-x-4 gap-y-1 pt-1 text-slate-700">
                      <div>الشامل/الأساسي: <strong className="font-mono">{paySummary.baseOrComprehensive.toFixed(2)} {paySummary.currencyCode}</strong></div>
                      <div>الخصومات: <strong className="font-mono text-rose-700">{paySummary.totalDeductions.toFixed(2)}</strong></div>
                      <div>الإضافي: <strong className="font-mono text-emerald-700">{paySummary.overtimeAmount.toFixed(2)}</strong></div>
                      {(paySummary.transportAmount ?? 0) > 0 && <div>بدل الانتقال: <strong className="font-mono text-emerald-700">{paySummary.transportAmount!.toFixed(2)}</strong></div>}
                      {(paySummary.roundingDiff ?? 0) > 0 && <div>فرق التقريب: <strong className="font-mono">{paySummary.roundingDiff!.toFixed(2)}</strong></div>}
                      <div>السلف المستحقة: <strong className="font-mono text-amber-700">{paySummary.dueAdvancesTotal.toFixed(2)}</strong></div>
                      {(paySummary.skippedAdvancesTotal ?? 0) > 0 && <div className="col-span-2 font-bold text-amber-800">سلف أكبر من الباقي، تبقى مستحقة: <span className="font-mono">{paySummary.skippedAdvancesTotal!.toFixed(2)}</span></div>}
                      <div>المدفوع سابقاً: <strong className="font-mono">{paySummary.alreadyPaid.toFixed(2)}</strong></div>
                      <div>الصافي المتبقي: <strong className="font-mono text-indigo-900">{paySummary.remainingPayable.toFixed(2)} {paySummary.currencyCode}</strong></div>
                    </div>
                  ) : null}
                  {payTrial && <p role="alert" className="font-bold text-violet-800">شهر تجريبي: الراتب يُدفع من الإكسل، ولا يُدفع من هنا.</p>}
                  {paySummary?.egypt && paySummary.egypt.shiftDecisions.length + paySummary.egypt.transport.unconfirmedSinglePunch.length > 0 && (
                    <p role="alert" className="font-bold text-amber-800">في هذا الشهر {paySummary.egypt.shiftDecisions.length + paySummary.egypt.transport.unconfirmedSinglePunch.length} يوم بده قرار من صفحة الحضور.</p>
                  )}
                </div>
              )}
              <div className="rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-sm">
                <p className="text-slate-500 text-xs mb-1">{advanceEmployee ? t('payModal.advanceAmountLabel') : t('payModal.deliveryAmountLabel')}</p>
                <input type="number" value={payAmount} onChange={(e) => setPayAmount(e.target.value)} className="w-full border border-slate-200 rounded-lg px-3 py-2 font-mono" dir="ltr" />
                <p className="text-xs text-slate-500 mt-1">
                  {t('payModal.amountInCurrency', { currency: payTargetCurrency })}
                  {payRateNeeded && payAmountUsd > 0 ? (
                    <span className="text-indigo-700 font-semibold"> {t('payModal.equivalent', { amount: formatUsd(payAmountUsd) })}</span>
                  ) : null}
                </p>
              </div>
              {advanceEmployee && (
                <div className="rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-sm">
                  <p className="text-slate-500 text-xs mb-1">{t('payModal.installmentCountLabel')}</p>
                  <input
                    type="number"
                    min="1"
                    max="60"
                    value={installmentCount}
                    onChange={(e) => setInstallmentCount(e.target.value)}
                    className="w-full border border-slate-200 rounded-lg px-3 py-2 font-mono"
                    dir="ltr"
                  />
                  <p className="text-xs text-slate-500 mt-1">{t('payModal.installmentCountHint')}</p>
                </div>
              )}
              {payRateNeeded && !advanceRequestOnly ? (
                <Field label={t('payModal.exchangeRateLabel', { currency: payTargetCurrency })}>
                  <input
                    type="number"
                    min={0}
                    step="0.000001"
                    value={payExchangeRateToUsd}
                    onChange={(e) => setPayExchangeRateToUsd(e.target.value)}
                    disabled={payModalLoading}
                    className="w-full border border-slate-200 rounded-lg px-3 py-2 font-mono text-sm"
                    dir="ltr"
                  />
                </Field>
              ) : null}
              {advanceRequestOnly ? (
                <p className="rounded-lg border border-sky-200 bg-sky-50 p-2 text-xs font-bold text-sky-800">{advanceTrial ? 'شهر تجريبي: تُسجَّل السلفة للحساب فقط، بلا صندوق ولا قيد. سجّل دفعها من شاشة المصروفات.' : 'سيُسجَّل طلب سلفة فقط، ولن تُنفَّذ أي حركة صندوق. يراجعه المراقب ويعتمده المالك ثم يصرفه.'}</p>
              ) : (
              <Field label={t('payModal.cashboxLabel')}>
                <select value={payCashboxId} onChange={(e) => setPayCashboxId(e.target.value)} disabled={payModalLoading} className="w-full border border-slate-200 rounded-lg px-3 py-2.5 bg-white text-sm">
                  <option value="">{t('payModal.chooseCashboxOption')}</option>
                  {payCashboxes.map((b) => (
                    <option key={b.id} value={b.id}>
                      {t('payModal.cashboxOption', { name: b.name, code: b.code, currency: b.currency_code, balance: Number(b.current_balance).toLocaleString() })}
                    </option>
                  ))}
                </select>
                {payCashboxes.length === 0 ? (
                  <p className="text-xs text-amber-700 mt-1">{t('payModal.noActiveCashboxes')}</p>
                ) : null}
                {selectedPayCashbox && cashboxCurrency !== payTargetCurrency && cashboxDeduction > 0 ? (
                  <p className="text-xs text-amber-800 mt-1 font-semibold">
                    {t('payModal.deductionNote', { amount: cashboxDeduction.toLocaleString(undefined, { maximumFractionDigits: 2 }), currency: cashboxCurrency })}
                  </p>
                ) : null}
              </Field>
              )}
              <Field label={t('payModal.dateLabel')}>
                <DateInput value={payDate} onChange={(e) => setPayDate(e.target.value)} disabled={payModalLoading} className="w-full border border-slate-200 rounded-lg px-3 py-2.5 text-sm" />
              </Field>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={closePayModal} disabled={payModalLoading} className="px-4 py-2 border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50">{t('payModal.cancel')}</button>
                <button type="button" disabled={payModalLoading || payTrial || (!advanceRequestOnly && !payCashboxId)} onClick={() => void submitCashOut()} className="px-4 py-2 bg-emerald-600 text-white rounded-lg font-medium hover:bg-emerald-700 disabled:opacity-50">
                  {payModalLoading ? t('payModal.registering') : advanceEmployee ? (advanceTrial ? 'تسجيل سلفة تجريبية' : advanceRequestOnly ? 'تقديم طلب سلفة' : t('payModal.confirmAdvance')) : t('payModal.confirmDelivery')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <AdvancesExcelImportModal open={advancesImportOpen} onClose={() => setAdvancesImportOpen(false)} onImported={() => void load()} />
      <PayrollExcelImportModal open={importModalOpen} onClose={() => setImportModalOpen(false)} onImported={() => void load()} />

      {printRun && (
        <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-slate-950/55 p-4">
          <div className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-xl bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <h3 className="text-base font-black text-slate-900">{t('runs.printModalTitle', { payrollNo: printRun.payroll_no })}</h3>
              <button type="button" onClick={() => setPrintRun(null)} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100">✕</button>
            </div>
            <div className="p-5 space-y-3">
              <button
                type="button"
                onClick={() => printSignatureSheet(printRun, printRunLines)}
                disabled={printRunLoading || !printRunLines.length}
                className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-bold text-white hover:bg-indigo-700 disabled:opacity-60"
              >
                <Printer className="h-4 w-4" />
                {t('runs.printSignatureSheet')}
              </button>
              {!printRunLoading && printRunLines.length > 0 && (
                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <span className="text-xs font-bold text-slate-500">{t('runs.groupTotalsTitle')}</span>
                    <select value={groupByField} onChange={(e) => setGroupByField(e.target.value as typeof groupByField)} className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-xs">
                      <option value="department">{t('runs.groupByDepartment')}</option>
                      <option value="factory">{t('runs.groupByFactory')}</option>
                      <option value="category">{t('runs.groupByCategory')}</option>
                    </select>
                  </div>
                  <table className="w-full text-xs rounded-lg border border-slate-200 overflow-hidden mb-3">
                    <thead className="bg-slate-50 font-bold">
                      <tr>
                        <td className="px-3 py-1.5">{t('runs.groupName')}</td>
                        <td className="px-3 py-1.5 text-end">{t('runs.groupCount')}</td>
                        <td className="px-3 py-1.5 text-end">{t('runs.groupNet')}</td>
                      </tr>
                    </thead>
                    <tbody>
                      {groupTotals(printRunLines, groupByField).map((g) => (
                        <tr key={g.key} className="border-t border-slate-100">
                          <td className="px-3 py-1.5">{g.key}</td>
                          <td className="px-3 py-1.5 text-end">{g.count}</td>
                          <td className="px-3 py-1.5 text-end font-bold">{g.net.toLocaleString()}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {printRunLoading ? (
                <Loader2 className="h-4 w-4 animate-spin text-slate-400" />
              ) : (
                <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200">
                  {printRunLines.map((line) => (
                    <li key={line.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                      <span>
                        <span className="font-mono text-xs text-slate-500">{line.employee_code}</span>{' '}
                        <span className="font-bold text-slate-800">{line.employee_name}</span>
                        {line.bank_amount_effective != null && Number(line.bank_amount_effective) > 0 && (
                          <span className="ms-2 rounded bg-indigo-50 px-1.5 text-[10px] font-bold text-indigo-700">
                            نقد {Number(line.cash_amount_effective).toLocaleString()} / تحويل {Number(line.bank_amount_effective).toLocaleString()}
                          </span>
                        )}
                        <span className="mt-0.5 block text-[10px] font-normal text-slate-500">
                          شامل {Number(line.employee_comprehensive ?? 0).toLocaleString()}
                          {line.basic_wage != null ? ` | أساسي ${Number(line.basic_wage).toLocaleString()}` : ''}
                          {Number(line.transport_allowance ?? 0) > 0 ? ` | انتقال ${Number(line.transport_allowance).toLocaleString()}` : ''}
                          {Number(line.other_allowances ?? 0) > 0 ? ` | بدلات ${Number(line.other_allowances).toLocaleString()}` : ''}
                          {line.regularity_incentive != null ? ` | انتظام ${Number(line.regularity_incentive).toLocaleString()}` : ''}
                          {line.quality_incentive != null ? ` | جودة ${Number(line.quality_incentive).toLocaleString()}` : ''}
                          {` | استحقاقات ${Number(line.allowances).toLocaleString()} | خصومات ${Number(line.deductions).toLocaleString()} | صافي ${Number(line.net_salary).toLocaleString()}`}
                        </span>
                      </span>
                      {printRun.status === 'DRAFT' && hasPermission('payroll.manage') && (
                        <button
                          type="button"
                          onClick={() => setItemsEditLine(line)}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 hover:bg-indigo-100"
                        >
                          {t('lineItems.openButton')}
                          {(line.items?.length ?? 0) > 0 && (
                            <span className="rounded-full bg-indigo-600 px-1.5 text-[10px] text-white">{line.items?.length}</span>
                          )}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => printIndividualPayslip(printRun, line)}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                      >
                        <Printer className="h-3.5 w-3.5" />
                        {t('runs.printPayslip')}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}

      <AdvancesPanel onChanged={() => void loadPendingInstallments()} />

      {leaveBalancesOpen && <LeaveBalancesModal onClose={() => setLeaveBalancesOpen(false)} />}

      {scheduleFor && (
        <AdvanceScheduleModal
          advanceId={scheduleFor.advanceId}
          advanceNo={scheduleFor.advanceNo}
          pending={pendingInstallments.filter((i) => i.advance_id === scheduleFor.advanceId && i.status === 'PENDING').map((i) => ({ due_month: i.due_month, due_year: i.due_year, amount: i.amount }))}
          onClose={() => setScheduleFor(null)}
          onSaved={() => { setScheduleFor(null); void loadPendingInstallments(); }}
        />
      )}

      {cancelRun && (
        <ReasonDialog danger title={t('runs.cancelTitle', { payrollNo: cancelRun.payroll_no })} confirmLabel={t('runs.cancel')} onClose={() => setCancelRun(null)}
          onConfirm={async (reason) => { await cancelPayrollRun(cancelRun.id, reason); setCancelRun(null); await load(); }}>
          <p className="font-bold">{cancelRun.period_month}/{cancelRun.period_year} · {money(cancelRun.total_net, cancelRun.currency_code)}</p>
          <p className="text-slate-600">{t('runs.cancelEffect')}</p>
        </ReasonDialog>
      )}

      {disbRun && (
        <RunDisbursementModal
          run={disbRun}
          canDisburse={hasPermission('payroll.disburse')}
          onClose={() => setDisbRun(null)}
          onPaid={() => { setDisbRun(null); void load(); }}
        />
      )}

      {printRun && itemsEditLine && (
        <PayrollLineItemsModal
          runId={printRun.id}
          periodMonth={printRun.period_month}
          periodYear={printRun.period_year}
          serverComputed={printRunServer}
          line={itemsEditLine}
          onClose={() => setItemsEditLine(null)}
          onSaved={() => {
            void openPrintRunModal(printRun);
            void load();
          }}
        />
      )}

      {compareOpen && (
        <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-slate-950/55 p-4">
          <div className="max-h-[85vh] w-full max-w-3xl overflow-y-auto rounded-xl bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <h3 className="text-base font-black text-slate-900">{t('runs.compareTwoRuns')}</h3>
              <button type="button" onClick={() => setCompareOpen(false)} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100">✕</button>
            </div>
            <div className="p-5 space-y-3">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label={t('runs.compareRunA')}>
                  <select value={compareRunAId} onChange={(e) => setCompareRunAId(e.target.value)} className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm">
                    <option value="">—</option>
                    {runs.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.payroll_no} ({r.period_month}/{r.period_year})
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label={t('runs.compareRunB')}>
                  <select value={compareRunBId} onChange={(e) => setCompareRunBId(e.target.value)} className="w-full rounded-lg border border-slate-200 px-3 py-2 text-sm">
                    <option value="">—</option>
                    {runs.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.payroll_no} ({r.period_month}/{r.period_year})
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              <button
                type="button"
                onClick={() => void runCompare()}
                disabled={!compareRunAId || !compareRunBId || compareLoading}
                className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-bold text-white hover:bg-indigo-700 disabled:opacity-60"
              >
                {compareLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                {t('runs.compareRun')}
              </button>
              {compareError && <p className="text-sm text-rose-600">{compareError}</p>}
              {compareRows.length > 0 && (
                <table className="w-full text-xs rounded-lg border border-slate-200 overflow-hidden">
                  <thead className="bg-slate-50 font-bold">
                    <tr>
                      <td className="px-3 py-1.5">{t('runs.compareEmployee')}</td>
                      <td className="px-3 py-1.5 text-end">{t('runs.compareNetA')}</td>
                      <td className="px-3 py-1.5 text-end">{t('runs.compareNetB')}</td>
                      <td className="px-3 py-1.5 text-end">{t('runs.compareDiff')}</td>
                      <td className="px-3 py-1.5 text-end">{t('runs.compareStatus')}</td>
                    </tr>
                  </thead>
                  <tbody>
                    {compareRows.map((row) => (
                      <tr key={row.employeeId} className={`border-t border-slate-100 ${row.status !== 'SAME' ? 'bg-amber-50' : ''}`}>
                        <td className="px-3 py-1.5">
                          <span className="font-mono text-slate-500">{row.employeeCode}</span> {row.employeeName}
                        </td>
                        <td className="px-3 py-1.5 text-end">{row.netA.toLocaleString()}</td>
                        <td className="px-3 py-1.5 text-end">{row.netB.toLocaleString()}</td>
                        <td className={`px-3 py-1.5 text-end font-bold ${row.diff > 0 ? 'text-emerald-700' : row.diff < 0 ? 'text-rose-700' : ''}`}>
                          {row.diff > 0 ? '+' : ''}
                          {row.diff.toLocaleString()}
                        </td>
                        <td className="px-3 py-1.5 text-end">{t(`runs.compareStatus${row.status}`)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

function groupTotals(lines: PayrollRunLineDto[], field: 'department' | 'factory' | 'category') {
  const map = new Map<string, { key: string; count: number; net: number }>();
  for (const line of lines) {
    const key = line[field] || '—';
    const existing = map.get(key) ?? { key, count: 0, net: 0 };
    existing.count += 1;
    existing.net += Number(line.net_salary) || 0;
    map.set(key, existing);
  }
  return Array.from(map.values()).sort((a, b) => b.net - a.net);
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-xs font-bold text-slate-700">{label}</span>
      {children}
    </label>
  );
}
