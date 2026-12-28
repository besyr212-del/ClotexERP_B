import React from 'react';
import { useTranslation } from 'react-i18next';
import { CalendarRange, RotateCcw } from 'lucide-react';
import { DateInput } from '../common/DateInput';
import type { StatementPeriodMode } from '../../lib/api/partyStatementsApi';
import { formatShareDate } from '../../lib/statements/statementShareMessage';

/**
 * N-0244 — أداة تحديد فترة كشف الحساب الموحدة (الشاشة/المشاركة/التصدير الجماعي):
 * «كامل الفترة» (افتراضي: من أقدم حركة للطرف حتى اليوم) أو «فترة مخصصة» (من/إلى) مع زر العودة لكامل الفترة.
 */
export interface StatementPeriodControlProps {
  mode: StatementPeriodMode;
  fromDate: string;
  toDate: string;
  /** بداية/نهاية «كامل الفترة» المحسوبة للطرف (تُعرض كتوضيح). */
  fullFrom?: string | null;
  fullTo?: string | null;
  loading?: boolean;
  compact?: boolean;
  /** سطر واحد داخل شريط الفلاتر: التاريخان يظهران مع «فترة مخصصة» فقط. */
  inline?: boolean;
  disabled?: boolean;
  onModeChange: (mode: StatementPeriodMode) => void;
  onRangeChange: (fromDate: string, toDate: string) => void;
  testIdPrefix?: string;
}

export function StatementPeriodControl({
  mode, fromDate, toDate, fullFrom, fullTo, loading, compact, inline, disabled, onModeChange, onRangeChange, testIdPrefix = 'period',
}: StatementPeriodControlProps) {
  const { i18n } = useTranslation();
  const isTr = i18n.language === 'tr';
  const btn = (active: boolean) => `px-3 text-xs font-bold transition ${inline ? 'min-h-10' : 'py-1.5'} ${active ? 'bg-[#54349A] text-white' : 'bg-white text-slate-600 hover:bg-slate-50'}`;
  const input = 'w-full rounded-lg border border-slate-200 px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500';
  const showDates = !inline || mode === 'custom';
  const dateLabel = `text-[11px] font-bold text-slate-500 ${inline ? 'flex min-w-[9.5rem] flex-1 items-center gap-1.5 sm:w-44 sm:flex-none' : 'min-w-[8.5rem] flex-1'}`;
  return (
    <div className={`flex flex-wrap ${inline ? 'items-center' : 'items-end'} gap-2 ${compact || inline ? '' : 'rounded-lg border border-slate-200 bg-slate-50/60 p-2'}`} data-testid={`${testIdPrefix}-control`}>
      <div className="flex overflow-hidden rounded-lg border border-slate-200" role="group" aria-label={isTr ? 'Dönem' : 'الفترة'}>
        <button type="button" disabled={disabled} className={btn(mode === 'full')} onClick={() => onModeChange('full')} data-testid={`${testIdPrefix}-full`}>{isTr ? 'Tüm Dönem' : 'كامل الفترة'}</button>
        <button type="button" disabled={disabled} className={btn(mode === 'custom')} onClick={() => onModeChange('custom')} data-testid={`${testIdPrefix}-custom`}>{isTr ? 'Özel Dönem' : 'فترة مخصصة'}</button>
      </div>
      {showDates && <><label className={dateLabel}>
        {isTr ? 'Başlangıç' : 'من'}
        <DateInput
          value={fromDate}
          disabled={disabled || mode === 'full'}
          onChange={(e) => onRangeChange(e.target.value, toDate)}
          className={input}
        />
      </label>
      <label className={dateLabel}>
        {isTr ? 'Bitiş' : 'إلى'}
        <DateInput
          value={toDate}
          disabled={disabled || mode === 'full'}
          onChange={(e) => onRangeChange(fromDate, e.target.value)}
          className={input}
        />
      </label></>}
      {mode === 'custom' && !inline && (
        <button
          type="button"
          disabled={disabled}
          onClick={() => onModeChange('full')}
          className="inline-flex items-center gap-1 rounded-lg border border-indigo-200 bg-white px-2.5 py-1.5 text-xs font-bold text-indigo-700 hover:bg-indigo-50"
          data-testid={`${testIdPrefix}-reset`}
        >
          <RotateCcw className="h-3.5 w-3.5" /> {isTr ? 'Tüm Döneme Dön' : 'العودة إلى كامل الفترة'}
        </button>
      )}
      {mode === 'full' && (fullFrom || loading) && (
        <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-500" data-testid={`${testIdPrefix}-caption`}>
          <CalendarRange className="h-3.5 w-3.5" />
          {loading
            ? (isTr ? 'Başlangıç tarihi belirleniyor…' : 'جارٍ تحديد بداية الحساب…')
            : (isTr
                ? `${formatShareDate(fullFrom || fromDate)} – ${formatShareDate(fullTo || toDate)}`
                : `من ${formatShareDate(fullFrom || fromDate)} إلى ${formatShareDate(fullTo || toDate)}`)}
        </span>
      )}
    </div>
  );
}
