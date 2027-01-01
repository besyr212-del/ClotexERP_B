import { DateInput } from '../components/common/DateInput';
import { useLiveRefresh } from '../lib/liveSync';
import React, { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { format } from 'date-fns';
import { ar, tr } from 'date-fns/locale';
import { useTranslation } from 'react-i18next';
import { ArrowRight, Briefcase, Filter, Loader2, RotateCcw, Search } from 'lucide-react';
import { listPayrollSalaryLog, reversePayrollRun, type PayrollSalaryLogRow } from '../lib/api/payrollApi';
import { ApiRequestError } from '../lib/api/client';
import { ReasonDialog } from '../components/hr/ReasonDialog';

function money(value: string | number, currency = 'USD'): string {
  return `${Number(value || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;
}

export const PayrollSalaryLog = () => {
  const { t, i18n } = useTranslation('payrollSalaryLog');
  const dateLocale = i18n.language === 'ar' ? ar : tr;
  const paymentTypeLabel = (type: PayrollSalaryLogRow['payment_type']): string =>
    type === 'ADVANCE' ? t('paymentType.advance') : t('paymentType.salary');
  const [searchParams] = useSearchParams();
  const [rows, setRows] = useState<PayrollSalaryLogRow[]>([]);
  const [totalsByCurrency, setTotalsByCurrency] = useState<Record<string, number>>({});
  const [activeTotal, setActiveTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState(() => searchParams.get('search') || '');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [sortBy, setSortBy] = useState<'date' | 'name'>('date');
  const [paymentType, setPaymentType] = useState<'ALL' | 'SALARY' | 'ADVANCE'>('ALL');
  const [reversing, setReversing] = useState<PayrollSalaryLogRow | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await listPayrollSalaryLog({
        search: search.trim() || undefined,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        sortBy,
        paymentType,
        pageSize: 200,
      });
      setRows(res.data);
      setActiveTotal(res.activeTotal);
      setTotalsByCurrency(res.totalsByCurrency ?? {});
    } catch (e) {
      setError(e instanceof ApiRequestError ? e.message : t('loadError'));
    } finally {
      setLoading(false);
    }
  }, [search, dateFrom, dateTo, sortBy, paymentType]);
  useLiveRefresh(['hr', 'treasury'], () => void load());

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div>
          <Link
            to="/salaries"
            className="inline-flex items-center gap-1 text-sm text-indigo-600 hover:text-indigo-800 mb-2"
          >
            <ArrowRight className="ltr:rotate-180 w-4 h-4" />
            {t('backToEmployees')}
          </Link>
          <h2 className="text-2xl font-bold text-slate-900">{t('pageTitle')}</h2>
          <p className="text-slate-500 mt-1">
            {t('pageSubtitle')}
          </p>
        </div>
        <Link
          to="/salaries"
          className="inline-flex items-center gap-2 bg-indigo-600 text-white px-4 py-2 rounded-lg hover:bg-indigo-700 transition text-sm font-medium"
        >
          <Briefcase className="w-4 h-4" />
          {t('employeesAndDelivery')}
        </Link>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 text-rose-800 px-4 py-3 text-sm">{error}</div>
      )}

      {Object.keys(totalsByCurrency).length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          {Object.entries(totalsByCurrency).map(([currency, sum]) => (
            <div key={currency} className="rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
              <p className="text-xs text-slate-500 font-bold">{t('totalPaidLabel', { currency })}</p>
              <p className="mt-1 text-xl font-black text-emerald-700">{money(sum, currency)}</p>
              <p className="text-xs text-slate-400 mt-1">{t('operationsInLog', { count: activeTotal })}</p>
            </div>
          ))}
        </div>
      )}

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        <div className="p-4 border-b border-slate-200 flex flex-wrap gap-3 items-end bg-slate-50">
          <div className="relative flex-1 min-w-[200px] max-w-md">
            <Search className="w-5 h-5 text-slate-400 absolute start-3 top-2.5" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t('searchPlaceholder')}
              className="w-full ps-10 pe-4 py-2 bg-white border border-slate-200 rounded-lg shadow-sm focus:outline-none focus:ring-2 focus:ring-indigo-500"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-500 mb-1">{t('dateFromLabel')}</label>
            <DateInput
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              className="px-3 py-2 border border-slate-200 rounded-lg bg-white text-sm"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-500 mb-1">{t('dateToLabel')}</label>
            <DateInput
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className="px-3 py-2 border border-slate-200 rounded-lg bg-white text-sm"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-500 mb-1">{t('paymentTypeLabel')}</label>
            <select
              value={paymentType}
              onChange={(e) => setPaymentType(e.target.value as 'ALL' | 'SALARY' | 'ADVANCE')}
              className="px-3 py-2 border border-slate-200 rounded-lg bg-white text-sm"
            >
              <option value="ALL">{t('paymentTypeOptions.all')}</option>
              <option value="SALARY">{t('paymentTypeOptions.salaryOnly')}</option>
              <option value="ADVANCE">{t('paymentTypeOptions.advanceOnly')}</option>
            </select>
          </div>
          <div>
            <label className="block text-xs text-slate-500 mb-1">{t('sortLabel')}</label>
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as 'date' | 'name')}
              className="px-3 py-2 border border-slate-200 rounded-lg bg-white text-sm"
            >
              <option value="date">{t('sortOptions.date')}</option>
              <option value="name">{t('sortOptions.name')}</option>
            </select>
          </div>
          <button
            type="button"
            onClick={() => void load()}
            className="flex items-center gap-2 bg-indigo-600 text-white px-4 py-2 rounded-lg hover:bg-indigo-700 text-sm"
          >
            <Filter className="w-4 h-4" />
            {t('applyButton')}
          </button>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-start text-sm">
            <thead className="bg-slate-800 text-slate-100 font-medium">
              <tr>
                <th className="px-5 py-4">{t('table.employeeName')}</th>
                <th className="px-5 py-4">{t('table.type')}</th>
                <th className="px-5 py-4">{t('table.paymentDate')}</th>
                <th className="px-5 py-4">{t('table.period')}</th>
                <th className="px-5 py-4">{t('table.documentNo')}</th>
                <th className="px-5 py-4">{t('table.amount')}</th>
                <th className="px-5 py-4">{t('table.cashbox')}</th>
                <th className="px-5 py-4">{t('table.notes')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {loading ? (
                <tr>
                  <td colSpan={8} className="px-6 py-12 text-center text-slate-500">
                    <Loader2 className="w-6 h-6 animate-spin inline me-2" />
                    {t('loading')}
                  </td>
                </tr>
              ) : rows.length === 0 ? (
                <tr>
                  <td colSpan={8} className="px-6 py-12 text-center text-slate-500">
                    {t('noPaymentsInLog')}
                  </td>
                </tr>
              ) : (
                rows.map((row) => (
                  <tr key={`${row.payment_type}-${row.id}`} data-reversed={row.reversed_at ? 'true' : undefined} className={row.reversed_at ? 'bg-slate-50 text-slate-400 [&_.strike]:line-through' : 'hover:bg-slate-50'}>
                    <td className="px-5 py-4">
                      <div className={`strike font-bold ${row.reversed_at ? 'text-slate-500' : 'text-slate-900'}`}>{row.full_name}</div>
                      <div className="text-xs text-slate-400 font-mono">{row.employee_code}</div>
                    </td>
                    <td className="px-5 py-4">
                      <span
                        className={`px-2 py-1 rounded text-xs font-bold ${
                          row.payment_type === 'ADVANCE'
                            ? 'bg-amber-100 text-amber-800'
                            : 'bg-emerald-100 text-emerald-800'
                        }`}
                      >
                        {paymentTypeLabel(row.payment_type)}
                      </span>
                      {row.reversed_at && <span className="ms-1 rounded bg-rose-100 px-2 py-1 text-xs font-bold text-rose-700">{t('reverse.cancelled')}</span>}
                    </td>
                    <td className="strike px-5 py-4 whitespace-nowrap">
                      {format(new Date(row.payment_date), 'PP', { locale: dateLocale })}
                    </td>
                    <td className="strike px-5 py-4 whitespace-nowrap">
                      {row.period_month}/{row.period_year}
                    </td>
                    <td className="strike px-5 py-4 font-mono text-xs">
                      {row.document_no || row.payroll_no}
                    </td>
                    <td className={`strike px-5 py-4 font-bold whitespace-nowrap ${row.reversed_at ? 'text-slate-400' : 'text-emerald-700'}`}>
                      {money(row.net_salary, row.currency_code)}
                    </td>
                    <td className="strike px-5 py-4">{row.cashbox_name ?? '—'}</td>
                    <td className="px-5 py-4 text-slate-600 max-w-xs" title={row.line_notes || row.run_notes || ''}>
                      {row.reversed_at && (
                        <p className="mb-1 whitespace-normal text-xs font-bold text-rose-700">
                          {t('reverse.info', { reason: row.reversal_reason || '—', by: row.reversed_by || '—', at: format(new Date(row.reversed_at), 'PPp', { locale: dateLocale }) })}
                        </p>
                      )}
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate">{row.line_notes || row.run_notes || '—'}</span>
                        {row.payment_type === 'SALARY' && row.payroll_run_id && !row.reversed_at && (
                          <button
                            type="button"
                            data-testid="reverse-salary"
                            onClick={() => setReversing(row)}
                            title={t('reverse.hint')}
                            className="shrink-0 inline-flex min-h-9 items-center gap-1 rounded border border-rose-200 bg-rose-50 px-2 text-[11px] font-bold text-rose-700 hover:bg-rose-100"
                          >
                            <RotateCcw className="w-3 h-3" />
                            {t('reverse.button')}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
            {!loading && rows.length > 0 && (
              <tfoot className="bg-slate-50 font-bold border-t-2 border-slate-200">
                <tr>
                  <td colSpan={5} className="px-5 py-4 text-slate-700">
                    {t('totalRecords', { count: activeTotal })}
                  </td>
                  <td colSpan={3} className="px-5 py-4">
                    {Object.entries(totalsByCurrency).map(([currency, sum]) => (
                      <span key={currency} className="inline-block me-4 text-emerald-800">
                        {money(sum, currency)}
                      </span>
                    ))}
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>

      {reversing && (
        <ReasonDialog
          danger
          title={t('reverse.title')}
          confirmLabel={t('reverse.confirm')}
          onClose={() => setReversing(null)}
          onConfirm={async (reason) => {
            await reversePayrollRun(reversing.payroll_run_id!, reason);
            setReversing(null);
            await load();
          }}
        >
          <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-lg bg-slate-50 p-3">
            <dt className="text-slate-500">{t('table.employeeName')}</dt><dd className="font-bold">{reversing.full_name}</dd>
            <dt className="text-slate-500">{t('table.amount')}</dt><dd className="font-bold">{money(reversing.net_salary, reversing.currency_code)}</dd>
            <dt className="text-slate-500">{t('table.cashbox')}</dt><dd className="font-bold">{reversing.cashbox_name ?? '—'}</dd>
            <dt className="text-slate-500">{t('table.documentNo')}</dt><dd className="font-mono">{reversing.document_no}</dd>
          </dl>
          {(reversing.run_employees ?? 1) > 1 && (
            <p role="note" className="rounded-lg bg-amber-50 p-3 font-bold text-amber-900">
              {t('reverse.wholeRun', { count: reversing.run_employees ?? 0, total: money(reversing.run_total ?? 0, reversing.currency_code) })}
            </p>
          )}
          <p className="text-slate-600">{t('reverse.effect')}</p>
        </ReasonDialog>
      )}
    </div>
  );
};
