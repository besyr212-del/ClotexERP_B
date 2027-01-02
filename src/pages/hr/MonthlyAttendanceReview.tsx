import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { CheckCircle2, Eye, Loader2, LockOpen, ShieldCheck } from 'lucide-react';
import {
  listMonthlyAttendanceSummaries,
  approveMonthlyAttendanceReview,
  reviewMonthlyAttendance,
  reopenMonthlyAttendance,
  type MonthlyAttendanceSummaryDto,
} from '../../lib/api/attendanceApi';
import { ReasonDialog } from '../../components/hr/ReasonDialog';
import { MonthDetailModal } from '../../components/hr/MonthDetailModal';
import { usePermissions } from '../../hooks/usePermissions';

function currentMonth(): number {
  return new Date().getMonth() + 1;
}
function currentYear(): number {
  return new Date().getFullYear();
}

/** التواريخ يوم/شهر، فالسنة معروفة من الكشف. */
function MissingDates({ dates }: { dates: string[] }) {
  return <div className="mt-1 flex flex-wrap gap-x-2 text-xs" dir="ltr">{dates.map((d) => <span key={d}>{d.slice(8)}/{d.slice(5, 7)}</span>)}</div>;
}

export function MonthlyAttendanceReview() {
  const { t } = useTranslation('hrAttendance');
  const { has: hasPermission } = usePermissions();
  const canApprove = hasPermission('attendance.approve');
  const canReview = hasPermission('attendance.review');
  const [dialog, setDialog] = useState<{ kind: 'missing' | 'reopen'; row: MonthlyAttendanceSummaryDto } | null>(null);
  const [detailFor, setDetailFor] = useState<string | null>(null);
  const [reviewingId, setReviewingId] = useState<string | null>(null);
  const [periodMonth, setPeriodMonth] = useState(currentMonth());
  const [periodYear, setPeriodYear] = useState(currentYear());
  const [rows, setRows] = useState<MonthlyAttendanceSummaryDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function load() {
    setLoading(true);
    try {
      const res = await listMonthlyAttendanceSummaries(periodMonth, periodYear);
      setRows(res.data);
    } catch {
      setRows([]);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [periodMonth, periodYear]);

  async function handleApprove(row: MonthlyAttendanceSummaryDto) {
    if (row.pendingDecisions && !window.confirm(t('monthlyReview.approvePendingDecisions', { name: row.fullName, count: row.pendingDecisions }))) return;
    if (row.missingDates.length) {
      setDialog({ kind: 'missing', row });
      return;
    }
    setApprovingId(row.employeeId);
    setError(null);
    try {
      await approveMonthlyAttendanceReview({ employeeId: row.employeeId, periodMonth, periodYear });
      void load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('errors.saveFailed'));
    } finally {
      setApprovingId(null);
    }
  }

  async function handleReview(row: MonthlyAttendanceSummaryDto) {
    setReviewingId(row.employeeId);
    setError(null);
    try {
      await reviewMonthlyAttendance({ employeeId: row.employeeId, periodMonth, periodYear });
      void load();
    } catch (err) {
      setError(err instanceof Error ? err.message : t('errors.saveFailed'));
    } finally {
      setReviewingId(null);
    }
  }

  const months = useMemo(() => Array.from({ length: 12 }, (_, i) => i + 1), []);
  const years = useMemo(() => {
    const y = currentYear();
    return [y - 1, y, y + 1];
  }, []);

  return (
    <div className="space-y-6 p-6">
      <div>
        <h2 className="text-2xl font-bold text-slate-900">{t('monthlyReview.title')}</h2>
        <p className="mt-1 text-slate-500">{t('monthlyReview.subtitle')}</p>
      </div>

      <div className="flex flex-wrap items-end gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div>
          <label className="block text-xs font-bold text-slate-600">{t('monthlyReview.month')}</label>
          <select value={periodMonth} onChange={(e) => setPeriodMonth(Number(e.target.value))} className="mt-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
            {months.map((m) => (
              <option key={m} value={m}>{m}</option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-xs font-bold text-slate-600">{t('monthlyReview.year')}</label>
          <select value={periodYear} onChange={(e) => setPeriodYear(Number(e.target.value))} className="mt-1 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm">
            {years.map((y) => (
              <option key={y} value={y}>{y}</option>
            ))}
          </select>
        </div>
      </div>

      {error && <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-700">{error}</div>}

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
                <th className="p-3 text-end">{t('monthlyReview.daysPresent')}</th>
                <th className="p-3 text-end">{t('table.totalHours')}</th>
                <th className="p-3 text-end">{t('monthlyReview.totalLate')}</th>
                <th className="p-3 text-end">{t('monthlyReview.totalPermission')}</th>
                <th className="p-3 text-start">{t('monthlyReview.status')}</th>
                <th className="p-3"></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.employeeId} className="border-t border-slate-100">
                  <td className="p-3 font-mono text-xs">{r.employeeCode}</td>
                  <td className="p-3 font-bold text-slate-800">{r.fullName}</td>
                  <td className="p-3 text-end">{r.daysPresent}</td>
                  <td className="p-3 text-end">{r.totalHours.toFixed(2)}</td>
                  <td className="p-3 text-end">{r.totalLateMinutes.toFixed(0)}</td>
                  <td className="p-3 text-end">{r.totalPermissionMinutes.toFixed(0)}</td>
                  <td className="p-3">
                    <span className={`rounded-full px-2 py-0.5 text-xs font-bold ${r.status === 'APPROVED' ? 'bg-emerald-100 text-emerald-700' : r.reviewedAt ? 'bg-sky-100 text-sky-800' : 'bg-slate-100 text-slate-600'}`}>
                      {t(`monthlyReview.status${r.status === 'DRAFT' && r.reviewedAt ? 'REVIEWED' : r.status}`)}
                    </span>
                    {r.reviewedBy && <div className="mt-1 text-xs text-slate-500">{t('monthlyReview.reviewedBy', { name: r.reviewedBy })}</div>}
                    {r.missingDates.length > 0 && (
                      <details className="mt-1 max-w-xs text-xs text-amber-800">
                        <summary className="cursor-pointer font-bold" title={t('monthlyReview.missingDatesHint')}>{t('monthlyReview.missing', { count: r.missingDates.length })}</summary>
                        <MissingDates dates={r.missingDates} />
                      </details>
                    )}
                    {!r.monthEnded && <div className="mt-1 text-xs font-bold text-slate-500">{t('monthlyReview.monthOpen')}</div>}
                  </td>
                  <td className="flex flex-wrap gap-1 p-3">
                    <button type="button" onClick={() => setDetailFor(r.employeeId)} className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50">
                      <Eye className="h-3.5 w-3.5" />{t('monthlyReview.detail')}
                    </button>
                    {r.status === 'DRAFT' && canReview && (
                      <button type="button" onClick={() => void handleReview(r)} disabled={reviewingId === r.employeeId}
                        className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-xs font-bold text-indigo-700 hover:bg-indigo-100 disabled:opacity-60">
                        {reviewingId === r.employeeId ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
                        {t('monthlyReview.review')}
                      </button>
                    )}
                    {r.status === 'DRAFT' && canApprove && (
                      <button
                        type="button"
                        onClick={() => void handleApprove(r)}
                        disabled={approvingId === r.employeeId}
                        className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-60"
                      >
                        {approvingId === r.employeeId ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
                        {t('monthlyReview.approve')}
                      </button>
                    )}
                    {r.status === 'APPROVED' && canApprove && (
                      <button type="button" onClick={() => setDialog({ kind: 'reopen', row: r })} className="inline-flex items-center gap-1 rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-xs font-bold text-amber-900 hover:bg-amber-100">
                        <LockOpen className="h-3.5 w-3.5" />{t('monthlyReview.reopen')}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {dialog?.kind === 'missing' && (
        <ReasonDialog
          title={t('monthlyReview.approveMissingTitle')}
          confirmLabel={t('monthlyReview.approve')}
          acknowledge={t('monthlyReview.approveMissingAck')}
          onClose={() => setDialog(null)}
          onConfirm={async (missingReason) => {
            await approveMonthlyAttendanceReview({ employeeId: dialog.row.employeeId, periodMonth, periodYear, confirmMissing: true, missingReason });
            setDialog(null);
            void load();
          }}
        >
          <p className="text-slate-700">{t('monthlyReview.approveMissingBody', { name: dialog.row.fullName, month: periodMonth, year: periodYear, count: dialog.row.missingDates.length })}</p>
          <div className="text-amber-800"><MissingDates dates={dialog.row.missingDates} /></div>
          {!dialog.row.monthEnded && <p className="font-bold text-rose-700">{t('monthlyReview.monthOpen')}</p>}
        </ReasonDialog>
      )}
      {dialog?.kind === 'reopen' && (
        <ReasonDialog
          title={t('monthlyReview.reopenTitle', { month: periodMonth, year: periodYear })}
          confirmLabel={t('monthlyReview.reopen')}
          onClose={() => setDialog(null)}
          onConfirm={async (reason) => {
            await reopenMonthlyAttendance({ employeeId: dialog.row.employeeId, periodMonth, periodYear, reason });
            setDialog(null);
            void load();
          }}
        >
          <p className="text-slate-700">{t('monthlyReview.reopenBody', { name: dialog.row.fullName })}</p>
        </ReasonDialog>
      )}
      {detailFor && <MonthDetailModal employeeId={detailFor} year={periodYear} month={periodMonth} onClose={() => setDetailFor(null)} />}
    </div>
  );
}
