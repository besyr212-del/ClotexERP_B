import { DateInput } from '../../components/common/DateInput';
import { fmtDate } from '../../lib/dateFormat';
import React, { useEffect, useMemo, useState } from 'react';
import {
  distinctValues,
  filterAndSortEmployees,
  type EmployeeFilters,
} from '../../lib/hr/employeeFilters';
import { useTranslation } from 'react-i18next';
import { History, Loader2, Pencil, Plus, Search, X } from 'lucide-react';
import {
  createPayrollEmployee,
  updatePayrollEmployee,
  listPayrollEmployees,
  listEmployeeWageHistory,
  type PayrollEmployeeDto,
  type PayrollEmployeeUpsertPayload,
  type EmployeeWageHistoryDto,
} from '../../lib/api/payrollApi';
import { ApiRequestError } from '../../lib/api/client';
import { listShiftTypes, type ShiftTypeDto } from '../../lib/api/attendanceApi';
import { useDefaultCurrency } from '../../hooks/useDefaultCurrency';
import { usePermissions } from '../../hooks/usePermissions';
import { EmployeeFinanceFields, emptyFinance, type FinanceFormState } from '../../components/hr/EmployeeFinanceFields';
import { EmployeeLeaveLedgerPanel } from '../../components/hr/EmployeeLeaveLedgerModal';
import { EmployeeRestDay } from '../../components/hr/EmployeeRestDay';
import { EmployeeDatedAmounts } from '../../components/hr/EmployeeDatedAmounts';
import { ShiftTypeDialog, useShiftHours } from '../../components/hr/ShiftTypeForm';
import { WageChangeModal } from '../../components/hr/WageChangeModal';

type EmployeeFormState = {
  employeeCode: string;
  fullName: string;
  fingerprintCode: string;
  factory: string;
  department: string;
  jobTitle: string;
  category: string;
  phone: string;
  address: string;
  paymentMethod: string;
  hireDate: string;
  birthDate: string;
  gender: '' | 'MALE' | 'FEMALE';
  insuranceStartDate: string;
  baseSharePercent: string;
  workdayHours: string;
  terminationDate: string;
  status: 'ACTIVE' | 'TERMINATED' | 'SUSPENDED';
  baseSalary: string;
  /** فارغة = عملة الفرع، إلى أن يختار المستخدم غيرها. */
  currencyCode: string;
  salaryPeriod: 'weekly' | 'monthly';
  notes: string;
  wageChangeNotes: string;
  shiftTypeId: string;
};

function genEmployeeCode(): string {
  return `EMP-${Date.now().toString(36).toUpperCase().slice(-6)}`;
}

function emptyForm(): EmployeeFormState {
  return {
    employeeCode: genEmployeeCode(),
    fullName: '',
    fingerprintCode: '',
    factory: '',
    department: '',
    jobTitle: '',
    category: '',
    phone: '',
    address: '',
    paymentMethod: '',
    hireDate: '',
    birthDate: '',
    gender: '',
    insuranceStartDate: '',
    baseSharePercent: '',
    workdayHours: '',
    terminationDate: '',
    status: 'ACTIVE',
    baseSalary: '',
    currencyCode: '',
    salaryPeriod: 'monthly',
    notes: '',
    wageChangeNotes: '',
    shiftTypeId: '',
  };
}

function formFromEmployee(emp: PayrollEmployeeDto): EmployeeFormState {
  return {
    employeeCode: emp.employee_code,
    fullName: emp.full_name,
    fingerprintCode: emp.fingerprint_code || '',
    factory: emp.factory || '',
    department: emp.department || '',
    jobTitle: emp.job_title || '',
    category: emp.category || '',
    phone: emp.phone || '',
    address: emp.address || '',
    paymentMethod: emp.payment_method || '',
    hireDate: emp.hire_date ? emp.hire_date.slice(0, 10) : '',
    birthDate: emp.birth_date ? emp.birth_date.slice(0, 10) : '',
    gender: emp.gender ?? '',
    insuranceStartDate: emp.insurance_start_date ? emp.insurance_start_date.slice(0, 10) : '',
    baseSharePercent: emp.base_share_percent != null ? String(Number(emp.base_share_percent)) : '',
    workdayHours: emp.workday_hours != null ? String(Number(emp.workday_hours)) : '',
    terminationDate: emp.termination_date ? emp.termination_date.slice(0, 10) : '',
    status: emp.status,
    baseSalary: String(emp.base_salary ?? ''),
    currencyCode: emp.currency_code,
    salaryPeriod: emp.salary_period,
    notes: emp.notes || '',
    wageChangeNotes: '',
    shiftTypeId: emp.shift_type_id || '',
  };
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="block text-xs font-bold text-slate-600">{label}</label>
      <div className="mt-1">{children}</div>
    </div>
  );
}

const inputCls = 'w-full rounded-lg border border-slate-200 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500';

export function Employees() {
  const { t } = useTranslation('hrEmployees');
  const { has: hasPermission } = usePermissions();
  const canManage = hasPermission('payroll.manage');
  const canManageShifts = hasPermission('attendance.manage');
  const branchCurrency = useDefaultCurrency();
  const [employees, setEmployees] = useState<PayrollEmployeeDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  // ملاحظة مدير بشير: فلترة متقدمة (موظفو النسيج فقط، الأقدم/الأجدد…) على القائمة المحمَّلة.
  const [filters, setFilters] = useState<EmployeeFilters>({ sort: 'NAME' });
  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [profileTab, setProfileTab] = useState<'data' | 'leave'>('data');
  const [form, setForm] = useState<EmployeeFormState>(() => emptyForm());
  const formCurrency = form.currencyCode || (branchCurrency.loaded ? branchCurrency.defaultCurrency : '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [historyEmployee, setHistoryEmployee] = useState<PayrollEmployeeDto | null>(null);
  const [history, setHistory] = useState<EmployeeWageHistoryDto[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [shiftTypes, setShiftTypes] = useState<ShiftTypeDto[]>([]);
  const [fin, setFin] = useState<FinanceFormState>(() => emptyFinance());
  const [wageChangeFor, setWageChangeFor] = useState<PayrollEmployeeDto | null>(null);

  const [shiftDialogOpen, setShiftDialogOpen] = useState(false);
  const shiftHours = useShiftHours();

  // C-072: تُقرأ الورديات كلما فُتح ملف موظف، فتظهر الوردية الجديدة بلا تحديث الصفحة.
  async function loadShiftTypes() {
    try {
      setShiftTypes((await listShiftTypes()).data);
    } catch {
      // تعذرت القراءة: تبقى القائمة السابقة
    }
  }
  useEffect(() => {
    if (modalOpen) void loadShiftTypes();
  }, [modalOpen]);

  async function load() {
    setLoading(true);
    try {
      const res = await listPayrollEmployees({ search: search || undefined });
      setEmployees(res.data);
    } catch {
      setEmployees([]);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  const filtered = useMemo(() => filterAndSortEmployees(employees, filters), [employees, filters]);
  const factoryOptions = useMemo(() => distinctValues(employees, 'factory'), [employees]);
  const departmentOptions = useMemo(() => distinctValues(employees, 'department'), [employees]);
  const jobTitleOptions = useMemo(() => distinctValues(employees, 'job_title'), [employees]);
  const categoryOptions = useMemo(() => distinctValues(employees, 'category'), [employees]);
  const hasActiveFilters = Object.entries(filters).some(([k, v]) => k !== 'sort' && Boolean(v));

  function openCreate() {
    setEditingId(null);
    setProfileTab('data');
    setForm(emptyForm());
    setFin(emptyFinance());
    setError(null);
    setModalOpen(true);
  }

  function openEdit(emp: PayrollEmployeeDto) {
    setEditingId(emp.id);
    setProfileTab('data');
    setForm(formFromEmployee(emp));
    setFin({
      nationalId: emp.national_id ?? '', insuranceNo: emp.insurance_no ?? '', nationality: emp.nationality ?? '',
      payMode: emp.pay_mode ?? 'CASH', bankCashboxId: emp.bank_cashbox_id ?? '', bankAccountNo: emp.bank_account_no ?? '',
      splitBankAmount: emp.split_bank_amount != null ? String(Number(emp.split_bank_amount)) : '',
      wageMode: emp.wage_mode ?? 'COMPREHENSIVE', basicWage: emp.basic_wage != null ? String(Number(emp.basic_wage)) : '',
      transportAllowance: emp.transport_allowance != null ? String(Number(emp.transport_allowance)) : '',
      otherAllowances: emp.other_allowances != null ? String(Number(emp.other_allowances)) : '',
      regularityIncentive: emp.regularity_incentive != null ? String(Number(emp.regularity_incentive)) : '',
      qualityIncentive: emp.quality_incentive != null ? String(Number(emp.quality_incentive)) : '',
    });
    setError(null);
    setModalOpen(true);
  }

  async function openHistory(emp: PayrollEmployeeDto) {
    setHistoryEmployee(emp);
    setHistoryLoading(true);
    try {
      const res = await listEmployeeWageHistory(emp.id);
      setHistory(res.data);
    } catch {
      setHistory([]);
    } finally {
      setHistoryLoading(false);
    }
  }

  async function handleSave() {
    if (!form.fullName.trim()) {
      setError(t('errors.fullNameRequired'));
      return;
    }
    setSaving(true);
    setError(null);
    const payload: PayrollEmployeeUpsertPayload = {
      employeeCode: form.employeeCode.trim() || genEmployeeCode(),
      fullName: form.fullName.trim(),
      fingerprintCode: form.fingerprintCode.trim() || null,
      factory: form.factory.trim() || null,
      department: form.department.trim() || null,
      jobTitle: form.jobTitle.trim() || null,
      category: form.category.trim() || null,
      phone: form.phone.trim() || null,
      address: form.address.trim() || null,
      paymentMethod: form.paymentMethod.trim() || null,
      hireDate: form.hireDate || null,
      birthDate: form.birthDate || null,
      gender: form.gender || null,
      insuranceStartDate: form.insuranceStartDate || null,
      baseSharePercent: form.baseSharePercent ? Number(form.baseSharePercent) : null,
      workdayHours: form.workdayHours ? Number(form.workdayHours) : null,
      terminationDate: form.terminationDate || null,
      status: form.status,
      baseSalary: Number(form.baseSalary) || 0,
      currencyCode: formCurrency || undefined,
      salaryPeriod: form.salaryPeriod,
      notes: form.notes.trim() || null,
      wageChangeNotes: form.wageChangeNotes.trim() || null,
      shiftTypeId: form.shiftTypeId || null,
      nationalId: fin.nationalId.trim() || null,
      insuranceNo: fin.insuranceNo.trim() || null,
      nationality: fin.nationality.trim() || null,
      payMode: fin.payMode,
      bankCashboxId: fin.payMode === 'CASH' ? null : fin.bankCashboxId || null,
      bankAccountNo: fin.payMode === 'CASH' ? null : fin.bankAccountNo.trim() || null,
      splitBankAmount: fin.payMode === 'SPLIT' ? Number(fin.splitBankAmount) || null : null,
      wageMode: fin.wageMode,
      basicWage: fin.wageMode === 'COMPONENTS' ? Number(fin.basicWage) || 0 : null,
      transportAllowance: Number(fin.transportAllowance) || 0,
      otherAllowances: Number(fin.otherAllowances) || 0,
      regularityIncentive: fin.wageMode === 'COMPONENTS' ? Number(fin.regularityIncentive) || 0 : null,
      qualityIncentive: fin.wageMode === 'COMPONENTS' ? Number(fin.qualityIncentive) || 0 : null,
    };
    try {
      if (editingId) {
        await updatePayrollEmployee(editingId, payload);
      } else {
        await createPayrollEmployee(payload);
      }
      setModalOpen(false);
      void load();
    } catch (err) {
      if (err instanceof ApiRequestError && err.statusCode === 409) {
        setError(t('errors.duplicateCode'));
      } else {
        setError(err instanceof Error ? err.message : t('errors.saveFailed'));
      }
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6 p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-2xl font-bold text-slate-900">{t('page.title')}</h2>
          <p className="mt-1 text-slate-500">{t('page.subtitle')}</p>
        </div>
        {canManage && (
          <button
            type="button"
            onClick={openCreate}
            className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 font-bold text-white hover:bg-indigo-700"
          >
            <Plus className="h-4 w-4" />
            {t('toolbar.addEmployee')}
          </button>
        )}
      </div>

      <div className="relative max-w-md">
        <Search className="absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder={t('toolbar.search')}
          className="w-full rounded-lg border border-slate-200 py-2 pe-10 ps-3 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
        />
      </div>

      <div className="space-y-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {([
            ['factory', 'filters.factory', factoryOptions],
            ['department', 'filters.department', departmentOptions],
            ['jobTitle', 'filters.jobTitle', jobTitleOptions],
            ['category', 'filters.category', categoryOptions],
          ] as const).map(([field, label, options]) => (
            <label key={field} className="block text-xs font-bold text-slate-600">
              {t(label)}
              <select
                value={(filters[field] as string | undefined) ?? ''}
                onChange={(e) => setFilters((f) => ({ ...f, [field]: e.target.value }))}
                className={`mt-1 ${inputCls} bg-white`}
              >
                <option value="">{t('filters.all')}</option>
                {options.map((o) => (
                  <option key={o} value={o}>{o}</option>
                ))}
              </select>
            </label>
          ))}
          <label className="block text-xs font-bold text-slate-600">
            {t('filters.status')}
            <select value={filters.status ?? ''} onChange={(e) => setFilters((f) => ({ ...f, status: e.target.value }))} className={`mt-1 ${inputCls} bg-white`}>
              <option value="">{t('filters.all')}</option>
              <option value="ACTIVE">{t('status.ACTIVE')}</option>
              <option value="SUSPENDED">{t('status.SUSPENDED')}</option>
              <option value="TERMINATED">{t('status.TERMINATED')}</option>
            </select>
          </label>
          <label className="block text-xs font-bold text-slate-600">
            {t('filters.fingerprint')}
            <select value={filters.fingerprint ?? ''} onChange={(e) => setFilters((f) => ({ ...f, fingerprint: e.target.value as EmployeeFilters['fingerprint'] }))} className={`mt-1 ${inputCls} bg-white`}>
              <option value="">{t('filters.all')}</option>
              <option value="with">{t('filters.fpWith')}</option>
              <option value="without">{t('filters.fpWithout')}</option>
            </select>
          </label>
          <label className="block text-xs font-bold text-slate-600">
            {t('filters.wage')}
            <select value={filters.wage ?? ''} onChange={(e) => setFilters((f) => ({ ...f, wage: e.target.value as EmployeeFilters['wage'] }))} className={`mt-1 ${inputCls} bg-white`}>
              <option value="">{t('filters.all')}</option>
              <option value="zero">{t('filters.wageZero')}</option>
              <option value="set">{t('filters.wageSet')}</option>
            </select>
          </label>
          <label className="block text-xs font-bold text-slate-600">
            {t('filters.sort')}
            <select value={filters.sort ?? 'NAME'} onChange={(e) => setFilters((f) => ({ ...f, sort: e.target.value as EmployeeFilters['sort'] }))} className={`mt-1 ${inputCls} bg-white`}>
              <option value="NAME">{t('filters.sortName')}</option>
              <option value="CODE">{t('filters.sortCode')}</option>
              <option value="HIRE_OLDEST">{t('filters.sortOldest')}</option>
              <option value="HIRE_NEWEST">{t('filters.sortNewest')}</option>
              <option value="WAGE_HIGH">{t('filters.sortWageHigh')}</option>
              <option value="WAGE_LOW">{t('filters.sortWageLow')}</option>
            </select>
          </label>
          <label className="block text-xs font-bold text-slate-600">
            {t('filters.hiredFrom')}
            <DateInput value={filters.hiredFrom ?? ''} onChange={(e) => setFilters((f) => ({ ...f, hiredFrom: e.target.value }))} className={`mt-1 ${inputCls}`} />
          </label>
          <label className="block text-xs font-bold text-slate-600">
            {t('filters.hiredTo')}
            <DateInput value={filters.hiredTo ?? ''} onChange={(e) => setFilters((f) => ({ ...f, hiredTo: e.target.value }))} className={`mt-1 ${inputCls}`} />
          </label>
        </div>
        <div className="flex items-center justify-between text-xs text-slate-500">
          <span>{t('filters.count', { shown: filtered.length, total: employees.length })}</span>
          {hasActiveFilters && (
            <button type="button" onClick={() => setFilters((f) => ({ sort: f.sort }))} className="font-bold text-indigo-700 hover:underline">
              {t('filters.reset')}
            </button>
          )}
        </div>
      </div>

      <div className="overflow-x-auto rounded-xl border border-slate-200 bg-white shadow-sm">
        {loading ? (
          <div className="flex items-center gap-2 p-6 text-sm text-slate-500">
            <Loader2 className="h-4 w-4 animate-spin" />
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-xs font-bold text-slate-500">
              <tr>
                <th className="p-3 text-start">{t('table.employeeCode')}</th>
                <th className="p-3 text-start">{t('table.fullName')}</th>
                <th className="p-3 text-start">{t('table.factory')}</th>
                <th className="p-3 text-start">{t('table.department')}</th>
                <th className="p-3 text-start">{t('table.jobTitle')}</th>
                <th className="p-3 text-start">{t('table.gender')}</th>
                <th className="p-3 text-start">{t('table.category')}</th>
                <th className="p-3 text-start">{t('table.hireDate')}</th>
                <th className="p-3 text-start">{t('table.fingerprintCode')}</th>
                <th className="p-3 text-start">{t('table.baseSalary')}</th>
                <th className="p-3 text-start">{t('table.status')}</th>
                <th className="p-3"></th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((emp) => (
                <tr key={emp.id} className="border-t border-slate-100">
                  <td className="p-3 font-mono text-xs">{emp.employee_code}</td>
                  <td className="p-3 font-bold text-slate-800">{emp.full_name}</td>
                  <td className="p-3">{emp.factory || '—'}</td>
                  <td className="p-3">{emp.department || '—'}</td>
                  <td className="p-3">{emp.job_title || '—'}</td>
                  <td className="p-3">{emp.gender === 'MALE' ? t('gender.MALE') : emp.gender === 'FEMALE' ? t('gender.FEMALE') : '—'}</td>
                  <td className="p-3">{emp.category || '—'}</td>
                  <td className="p-3 text-xs" dir="ltr">{emp.hire_date ? emp.hire_date.slice(0, 10) : '—'}</td>
                  <td className="p-3 font-mono text-xs">{emp.fingerprint_code || '—'}</td>
                  <td className="p-3">{Number(emp.base_salary).toLocaleString()} {emp.currency_code}</td>
                  <td className="p-3">
                    <span
                      className={`rounded-full px-2 py-0.5 text-xs font-bold ${
                        emp.status === 'ACTIVE'
                          ? 'bg-emerald-100 text-emerald-700'
                          : emp.status === 'SUSPENDED'
                            ? 'bg-amber-100 text-amber-700'
                            : 'bg-rose-100 text-rose-700'
                      }`}
                    >
                      {t(`status.${emp.status}`)}
                    </span>
                  </td>
                  <td className="p-3">
                    <div className="flex items-center gap-2">
                      {canManage && (
                        <button type="button" onClick={() => openEdit(emp)} className="rounded-lg border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50" title={t('actions.edit')}>
                          <Pencil className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button type="button" onClick={() => void openHistory(emp)} className="rounded-lg border border-slate-200 p-1.5 text-slate-600 hover:bg-slate-50" title={t('actions.wageHistory')}>
                        <History className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {modalOpen && (
        <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-slate-950/55 p-4">
          <div className="max-h-[92vh] w-full max-w-3xl overflow-y-auto rounded-xl bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <h3 className="text-lg font-black text-slate-900">{editingId ? t('modal.titleEdit') : t('modal.titleCreate')}</h3>
              <button type="button" onClick={() => setModalOpen(false)} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100">
                <X className="h-5 w-5" />
              </button>
            </div>
            {editingId && (
              <div className="flex gap-1 border-b border-slate-200 px-5 pt-2">
                {([['data', t('modal.tabs.data')], ['leave', t('modal.tabs.leave')]] as const).map(([k, label]) => (
                  <button key={k} type="button" onClick={() => setProfileTab(k)} className={`rounded-t-lg px-4 py-2 text-sm font-bold ${profileTab === k ? 'border-b-2 border-indigo-600 text-indigo-700' : 'text-slate-500'}`}>{label}</button>
                ))}
              </div>
            )}
            {editingId && profileTab === 'leave' && (
              <div className="space-y-4 p-5" dir="rtl">
                <EmployeeRestDay employeeId={editingId} />
                <EmployeeLeaveLedgerPanel employeeId={editingId} year={new Date().getFullYear()} />
              </div>
            )}
            <div className={`space-y-4 p-5 ${editingId && profileTab === 'leave' ? 'hidden' : ''}`}>
              {error && <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">{error}</div>}
              <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                <Field label={t('modal.fields.employeeCode')}>
                  <input value={form.employeeCode} onChange={(e) => setForm({ ...form, employeeCode: e.target.value })} className={inputCls} />
                </Field>
                <Field label={t('modal.fields.fullName')}>
                  <input value={form.fullName} onChange={(e) => setForm({ ...form, fullName: e.target.value })} className={inputCls} />
                </Field>
                <Field label={t('modal.fields.fingerprintCode')}>
                  <input value={form.fingerprintCode} onChange={(e) => setForm({ ...form, fingerprintCode: e.target.value })} className={inputCls} />
                </Field>
                <Field label={t('modal.fields.factory')}>
                  <input value={form.factory} onChange={(e) => setForm({ ...form, factory: e.target.value })} className={inputCls} />
                </Field>
                <Field label={t('modal.fields.department')}>
                  <input value={form.department} onChange={(e) => setForm({ ...form, department: e.target.value })} className={inputCls} />
                </Field>
                <Field label={t('modal.fields.jobTitle')}>
                  <input value={form.jobTitle} onChange={(e) => setForm({ ...form, jobTitle: e.target.value })} className={inputCls} />
                </Field>
                <Field label={t('modal.fields.category')}>
                  <input value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })} className={inputCls} />
                </Field>
                <Field label={t('modal.fields.phone')}>
                  <input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} className={inputCls} />
                </Field>
                <Field label={t('modal.fields.paymentMethod')}>
                  <input value={form.paymentMethod} onChange={(e) => setForm({ ...form, paymentMethod: e.target.value })} className={inputCls} />
                </Field>
                <Field label={t('modal.fields.address')}>
                  <input value={form.address} onChange={(e) => setForm({ ...form, address: e.target.value })} className={inputCls} />
                </Field>
                <Field label={t('modal.fields.hireDate')}>
                  <DateInput value={form.hireDate} onChange={(e) => setForm({ ...form, hireDate: e.target.value })} className={inputCls} />
                </Field>
                <Field label={t('modal.fields.gender')}>
                  <select value={form.gender} onChange={(e) => setForm({ ...form, gender: e.target.value as '' | 'MALE' | 'FEMALE' })} className={inputCls}>
                    <option value="">—</option>
                    <option value="MALE">{t('gender.MALE')}</option>
                    <option value="FEMALE">{t('gender.FEMALE')}</option>
                  </select>
                </Field>
                <Field label={t('modal.fields.birthDate')}>
                  <DateInput value={form.birthDate} onChange={(e) => setForm({ ...form, birthDate: e.target.value })} className={inputCls} />
                </Field>
                <Field label={t('modal.fields.insuranceStartDate')}>
                  <DateInput value={form.insuranceStartDate} onChange={(e) => setForm({ ...form, insuranceStartDate: e.target.value })} className={inputCls} />
                </Field>
                <Field label={t('modal.fields.baseSharePercent')}>
                  <input type="number" min={1} max={100} step={0.5} value={form.baseSharePercent} onChange={(e) => setForm({ ...form, baseSharePercent: e.target.value })} className={inputCls} dir="ltr" placeholder="75 / 80" />
                </Field>
                <Field label={t('modal.fields.workdayHours')}>
                  <input type="number" min={1} max={24} step={0.5} value={form.workdayHours} onChange={(e) => setForm({ ...form, workdayHours: e.target.value })} className={inputCls} dir="ltr" placeholder="8 / 9" />
                </Field>
                <Field label={t('modal.fields.terminationDate')}>
                  <DateInput value={form.terminationDate} onChange={(e) => setForm({ ...form, terminationDate: e.target.value })} className={inputCls} />
                </Field>
                <Field label={t('modal.fields.status')}>
                  <select value={form.status} onChange={(e) => setForm({ ...form, status: e.target.value as EmployeeFormState['status'] })} className={`${inputCls} bg-white`}>
                    <option value="ACTIVE">{t('status.ACTIVE')}</option>
                    <option value="SUSPENDED">{t('status.SUSPENDED')}</option>
                    <option value="TERMINATED">{t('status.TERMINATED')}</option>
                  </select>
                </Field>
                <Field label={t('modal.fields.currencyCode')}>
                  <select value={formCurrency} onChange={(e) => setForm({ ...form, currencyCode: e.target.value })} className={`${inputCls} bg-white`}>
                    {!formCurrency && <option value="">…</option>}
                    <option value="USD">USD</option>
                    <option value="SYP">SYP</option>
                    <option value="TRY">TRY</option>
                    <option value="EGP">EGP</option>
                  </select>
                </Field>
                <Field label={t('modal.fields.salaryPeriod')}>
                  <select value={form.salaryPeriod} onChange={(e) => setForm({ ...form, salaryPeriod: e.target.value as EmployeeFormState['salaryPeriod'] })} className={`${inputCls} bg-white`}>
                    <option value="monthly">{t('modal.salaryPeriod.monthly')}</option>
                    <option value="weekly">{t('modal.salaryPeriod.weekly')}</option>
                  </select>
                </Field>
                <Field label={t('modal.fields.shiftType')}>
                  <select value={form.shiftTypeId} onChange={(e) => setForm({ ...form, shiftTypeId: e.target.value })} className={`${inputCls} bg-white`}>
                    <option value="">—</option>
                    {shiftTypes.map((s) => (
                      <option key={s.id} value={s.id}>{s.name} ({shiftHours(s)})</option>
                    ))}
                  </select>
                  {canManageShifts && (
                    <button type="button" data-testid="new-shift" onClick={() => setShiftDialogOpen(true)} className="mt-1 inline-flex min-h-9 items-center gap-1 rounded-lg px-2 text-xs font-bold text-indigo-700 hover:bg-indigo-50">
                      <Plus className="h-3.5 w-3.5" />{t('modal.newShift')}
                    </button>
                  )}
                </Field>
                <div className="md:col-span-3">
                  <EmployeeFinanceFields
                    value={fin}
                    onChange={setFin}
                    baseSalary={form.baseSalary}
                    onBaseSalary={(v) => setForm({ ...form, baseSalary: v })}
                    baseSharePercent={form.baseSharePercent}
                    birthDate={form.birthDate}
                    editing={Boolean(editingId)}
                    currency={formCurrency}
                  />
                  {editingId && (
                    <button
                      type="button"
                      onClick={() => { const emp = employees.find((x) => x.id === editingId); if (emp) setWageChangeFor(emp); }}
                      className="mt-2 rounded-lg border border-indigo-200 bg-indigo-50 px-3 py-2 text-sm font-bold text-indigo-700 hover:bg-indigo-100"
                    >
                      {t('modal.recordWageChange')}
                    </button>
                  )}
                  {editingId && <EmployeeDatedAmounts employeeId={editingId} currency={formCurrency} />}
                </div>
                <div className="md:col-span-3">
                  <Field label={t('modal.fields.notes')}>
                    <textarea value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} className={inputCls} rows={2} />
                  </Field>
                </div>
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button type="button" onClick={() => setModalOpen(false)} className="rounded-lg border border-slate-200 px-4 py-2 font-bold text-slate-600 hover:bg-slate-50">
                  {t('modal.cancel')}
                </button>
                <button
                  type="button"
                  onClick={() => void handleSave()}
                  disabled={saving}
                  className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-4 py-2 font-bold text-white hover:bg-emerald-700 disabled:opacity-60"
                >
                  {saving && <Loader2 className="h-4 w-4 animate-spin" />}
                  {saving ? t('modal.saving') : t('modal.save')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {wageChangeFor && (
        <WageChangeModal
          employee={wageChangeFor}
          onClose={() => setWageChangeFor(null)}
          onSaved={() => { setWageChangeFor(null); setModalOpen(false); void load(); }}
        />
      )}

      {historyEmployee && (
        <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-slate-950/55 p-4">
          <div className="max-h-[80vh] w-full max-w-lg overflow-y-auto rounded-xl bg-white shadow-2xl">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-4">
              <h3 className="text-base font-black text-slate-900">{t('modal.wageHistoryTitle', { name: historyEmployee.full_name })}</h3>
              <button type="button" onClick={() => setHistoryEmployee(null)} className="rounded-lg p-2 text-slate-400 hover:bg-slate-100">
                <X className="h-5 w-5" />
              </button>
            </div>
            <div className="p-5">
              {historyLoading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : history.length === 0 ? (
                <div className="text-sm text-slate-500">{t('modal.wageHistoryEmpty')}</div>
              ) : (
                <ul className="space-y-3">
                  {history.map((h) => (
                    <li key={h.id} className="rounded-lg border border-slate-200 p-3 text-sm">
                      <div className="flex justify-between font-bold text-slate-800">
                        <span>{t('modal.wageHistoryEffectiveFrom')}: {fmtDate(h.effective_from)}</span>
                        <span>{h.previous_wage != null ? `${Number(h.previous_wage).toLocaleString()} ← ` : ''}{Number(h.base_salary).toLocaleString()}</span>
                      </div>
                      <div className="mt-1 text-xs font-bold text-indigo-700">
                        {t(`wageChangeType.${h.change_type ?? 'OTHER'}`, { defaultValue: t('wageChangeType.OTHER') })}
                        {h.applied_at == null && (h.change_type === 'ANNUAL_INCREASE' || h.change_type === 'ADJUSTMENT') && <span className="ms-2 rounded bg-amber-100 px-1.5 text-amber-800">{t('modal.wageNotYetApplied')}</span>}
                      </div>
                      {h.notes && <div className="mt-1 text-xs text-slate-500">{h.notes}</div>}
                      {h.created_by && <div className="mt-1 text-xs text-slate-400">{t('modal.wageHistoryBy')}: {h.created_by}</div>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}
      {shiftDialogOpen && (
        <ShiftTypeDialog
          onClose={() => setShiftDialogOpen(false)}
          onCreated={(shift) => {
            setForm((f) => ({ ...f, shiftTypeId: shift.id }));
            setShiftTypes((list) => [...list.filter((s) => s.id !== shift.id), shift]);
            setShiftDialogOpen(false);
          }}
        />
      )}
    </div>
  );
}
