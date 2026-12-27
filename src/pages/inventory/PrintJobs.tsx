import React, { useState, useEffect, useCallback } from 'react';
import { fmtDate } from '../../lib/dateFormat';
import { useTranslation } from 'react-i18next';
import {
  Printer, RefreshCw, ArrowRight, Tags, CheckCircle2, XCircle, Clock,
} from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';
import { listPrintJobs, type PrintJobDto } from '../../lib/api/labelsApi';
import { useScreenPage } from '../../lib/navState';

const JOB_STATUS_COLOR: Record<string, string> = {
  CREATED:   'bg-blue-100 text-blue-700 border-blue-200',
  PREVIEWED: 'bg-indigo-100 text-indigo-700 border-indigo-200',
  PRINTED:   'bg-emerald-100 text-emerald-700 border-emerald-200',
  FAILED:    'bg-rose-100 text-rose-700 border-rose-200',
  CANCELLED: 'bg-slate-100 text-slate-500 border-slate-200',
};

const JOB_TYPE_LABEL: Record<string, string> = {
  ROLL_LABELS: 'ملصقات أتواب',
  CUSTOM_LABEL: 'ملصق مخصّص',
};

export const PrintJobs: React.FC<{ embedded?: boolean }> = ({ embedded = false }) => {
  const { t } = useTranslation('printJobs');
  const JOB_STATUS_LABEL: Record<string, string> = {
    CREATED:   t('status.created'),
    PREVIEWED: t('status.previewed'),
    PRINTED:   t('status.printed'),
    FAILED:    t('status.failed'),
    CANCELLED: t('status.cancelled'),
  };
  const SOURCE_LABEL: Record<string, string> = {
    ROLL_SELECTION: t('source.rollSelection'),
    IMPORT_BATCH:   t('source.importBatch'),
    SINGLE_ROLL:    t('source.singleRoll'),
  };
  const StatusBadge = ({ status }: { status: string }) => (
    <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-bold border ${JOB_STATUS_COLOR[status] ?? ''}`}>
      {JOB_STATUS_LABEL[status] ?? status}
    </span>
  );

  const navigate = useNavigate();
  const [jobs, setJobs] = useState<PrintJobDto[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useScreenPage('page', 1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const PAGE_SIZE = 20;

  const load = useCallback(async (p: number) => {
    setLoading(true); setError('');
    try {
      const res = await listPrintJobs({ page: p, pageSize: PAGE_SIZE });
      setJobs(res.data);
      setTotal(res.total);
    } catch {
      setError(t('loadError'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => { load(1); }, [load]);

  const totalPages = Math.ceil(total / PAGE_SIZE);

  return (
    <div className={embedded ? 'space-y-4' : 'max-w-7xl mx-auto space-y-5'} dir="rtl" data-testid="print-jobs-view">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div className="flex items-center gap-3">
          {!embedded && (
            <button onClick={() => navigate(-1)} className="p-2 bg-white border border-slate-200 rounded-lg text-slate-600 hover:bg-slate-50 transition">
              <ArrowRight className="w-5 h-5" />
            </button>
          )}
          <div>
            <h2 className={`${embedded ? 'text-lg' : 'text-2xl'} font-bold text-slate-900 flex items-center gap-2`}>
              <Printer className="w-5 h-5 text-indigo-600" /> {t('pageTitle')}
            </h2>
            <p className="text-slate-500 mt-0.5 text-xs sm:text-sm">{t('jobsCount', { count: total })}</p>
          </div>
        </div>
        <div className="flex gap-2">
          <button onClick={() => load(page)} disabled={loading} className="flex items-center gap-2 px-3.5 py-2 bg-white border border-slate-200 rounded-lg text-slate-700 hover:bg-slate-50 transition text-sm">
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} /> {t('refresh')}
          </button>
          {!embedded && (
            <Link to="/inventory/labels" className="flex items-center gap-2 bg-indigo-600 text-white px-4 py-2 rounded-lg text-sm font-bold hover:bg-indigo-700 transition">
              <Tags className="w-4 h-4" /> {t('newPrint')}
            </Link>
          )}
        </div>
      </div>

      {error && <div className="bg-rose-50 border border-rose-200 text-rose-700 rounded-xl p-4 text-sm font-bold">{error}</div>}

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
        {/* Mobile cards (< md) */}
        <div className="md:hidden divide-y divide-slate-100">
          {loading && (
            <div className="py-10 text-center text-slate-400"><RefreshCw className="w-5 h-5 animate-spin mx-auto" /></div>
          )}
          {!loading && jobs.length === 0 && (
            <div className="py-12 text-center px-4">
              <Printer className="w-9 h-9 text-slate-300 mx-auto mb-2" />
              <p className="text-slate-400 font-bold text-sm">{t('noJobsYet')}</p>
            </div>
          )}
          {!loading && jobs.map((job) => {
            const isCustom = job.job_type === 'CUSTOM_LABEL';
            const copies = isCustom && job.status === 'CREATED'
              ? '—'
              : (job.copies_per_label ?? (isCustom ? Math.max(job.printed_count, job.failed_count, 1) : 1));
            return (
              <div key={job.id} className="p-3.5 space-y-2 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-bold text-slate-900">{JOB_TYPE_LABEL[job.job_type] ?? job.job_type}</span>
                  <StatusBadge status={job.status} />
                </div>
                <div className="grid grid-cols-2 gap-1.5 text-slate-600">
                  <div>المستخدم: <strong className="text-slate-800">{job.created_by_name ?? '—'}</strong></div>
                  <div>المقاس: <strong className="font-mono text-slate-800" dir="ltr">{job.page_size ?? '—'}</strong></div>
                  <div>الأتواب: <strong className="font-mono text-slate-800">{isCustom ? '—' : job.roll_count}</strong></div>
                  <div>النسخ: <strong className="font-mono text-slate-800">{copies}</strong></div>
                  <div className="col-span-2 text-slate-400">{fmtDate(new Date(job.created_at))}</div>
                </div>
                {(job.error_message || job.notes) && (
                  <p className={`rounded-lg px-2 py-1 ${job.error_message ? 'bg-rose-50 text-rose-700' : 'bg-slate-50 text-slate-600'}`}>
                    {job.error_message || job.notes}
                  </p>
                )}
              </div>
            );
          })}
        </div>

        {/* Desktop table (>= md) */}
        <div className="hidden md:block overflow-x-auto">
          <table className="w-full text-sm" data-testid="print-jobs-table">
            <thead>
              <tr className="bg-slate-50 border-b border-slate-200">
                <th className="text-right py-3 px-4 font-bold text-slate-600">{t('colDate')}</th>
                <th className="text-right py-3 px-4 font-bold text-slate-600">{t('colType')}</th>
                <th className="text-right py-3 px-4 font-bold text-slate-600">{t('colSource')}</th>
                <th className="text-right py-3 px-4 font-bold text-slate-600">المستخدم</th>
                <th className="text-right py-3 px-4 font-bold text-slate-600">{t('colStatus')}</th>
                <th className="text-right py-3 px-4 font-bold text-slate-600 whitespace-nowrap">{t('colLabelCount')}</th>
                <th className="text-right py-3 px-4 font-bold text-slate-600 whitespace-nowrap">النسخ</th>
                <th className="text-right py-3 px-4 font-bold text-slate-600 whitespace-nowrap">{t('colPrinted')}</th>
                <th className="text-right py-3 px-4 font-bold text-slate-600">{t('colPageSize')}</th>
                <th className="text-right py-3 px-4 font-bold text-slate-600">{t('colNotes')}</th>
              </tr>
            </thead>
            <tbody>
              {loading && (
                <tr><td colSpan={10} className="py-10 text-center text-slate-400"><RefreshCw className="w-5 h-5 animate-spin mx-auto" /></td></tr>
              )}
              {!loading && jobs.length === 0 && (
                <tr>
                  <td colSpan={10} className="py-16 text-center">
                    <Printer className="w-10 h-10 text-slate-300 mx-auto mb-3" />
                    <p className="text-slate-400 font-bold">{t('noJobsYet')}</p>
                    <Link to="/inventory/labels" className="mt-3 inline-flex items-center gap-2 bg-indigo-600 text-white px-4 py-2 rounded-lg text-sm font-bold hover:bg-indigo-700 transition">
                      <Tags className="w-4 h-4" /> {t('startPrinting')}
                    </Link>
                  </td>
                </tr>
              )}
              {!loading && jobs.map(job => {
                const isCustom = job.job_type === 'CUSTOM_LABEL';
                const copies = isCustom && job.status === 'CREATED'
                  ? '—'
                  : (job.copies_per_label ?? (isCustom ? Math.max(job.printed_count, job.failed_count, 1) : 1));
                return (
                  <tr key={job.id} className="border-b border-slate-100 hover:bg-slate-50/50 transition">
                    <td className="py-3 px-4 text-xs text-slate-500 whitespace-nowrap">
                      {fmtDate(new Date(job.created_at))}
                    </td>
                    <td className="py-3 px-4">
                      <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-bold ${isCustom ? 'bg-violet-50 text-violet-700 border border-violet-200' : 'bg-slate-100 text-slate-700'}`}>
                        {JOB_TYPE_LABEL[job.job_type] ?? job.job_type}
                      </span>
                    </td>
                    <td className="py-3 px-4 text-slate-600 text-xs">
                      {isCustom ? 'بلا أتواب' : (job.source_type ? SOURCE_LABEL[job.source_type] ?? job.source_type : '—')}
                    </td>
                    <td className="py-3 px-4 text-slate-700 text-xs font-medium">{job.created_by_name ?? '—'}</td>
                    <td className="py-3 px-4"><StatusBadge status={job.status} /></td>
                    <td className="py-3 px-4 font-mono font-bold text-slate-800 text-center">{isCustom ? '—' : job.roll_count}</td>
                    <td className="py-3 px-4 font-mono font-bold text-indigo-700 text-center">{copies}</td>
                    <td className="py-3 px-4 text-center">
                      {job.status === 'PRINTED'
                        ? <span className="text-emerald-700 font-bold flex items-center gap-1 justify-center"><CheckCircle2 className="w-3.5 h-3.5" />{job.printed_count}</span>
                        : job.status === 'FAILED'
                        ? <span className="text-rose-600 flex items-center gap-1 justify-center" title={job.error_message ?? ''}><XCircle className="w-3.5 h-3.5" />{t('failed')}</span>
                        : <span className="text-slate-400 flex items-center gap-1 justify-center"><Clock className="w-3.5 h-3.5" />—</span>}
                    </td>
                    <td className="py-3 px-4 text-slate-600 text-xs font-mono" dir="ltr">{job.page_size ?? '—'}</td>
                    <td className="py-3 px-4 text-xs text-slate-500">
                      {job.error_message ? <span className="text-rose-600 font-bold">{job.error_message}</span> : (job.notes ?? '—')}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        {totalPages > 1 && (
          <div className="p-4 border-t border-slate-200 flex items-center justify-between text-sm text-slate-600">
            <span>{t('totalJobs', { count: total })}</span>
            <div className="flex gap-2">
              <button onClick={() => { setPage(p => p - 1); load(page - 1); }} disabled={page <= 1} className="px-3 py-1.5 border rounded-lg hover:bg-slate-50 disabled:opacity-40 transition">{t('previous')}</button>
              <span className="px-3 py-1.5 bg-indigo-50 text-indigo-700 font-bold rounded-lg">{page}/{totalPages}</span>
              <button onClick={() => { setPage(p => p + 1); load(page + 1); }} disabled={page >= totalPages} className="px-3 py-1.5 border rounded-lg hover:bg-slate-50 disabled:opacity-40 transition">{t('next')}</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
