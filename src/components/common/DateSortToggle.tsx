import React from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDownWideNarrow, ArrowUpNarrowWide } from 'lucide-react';
import type { DateSortDir } from '../../lib/useDateSort';

/** زر ترتيب موحّد حسب التاريخ لكل شاشات الإرساليات (يعمل على الجوال وسطح المكتب). */
export const DateSortToggle: React.FC<{ value: DateSortDir; onChange: (d: DateSortDir) => void; className?: string }> = ({ value, onChange, className = '' }) => {
  const { t } = useTranslation('common');
  return (
    <label className={`inline-flex items-center gap-1.5 text-xs text-slate-600 ${className}`}>
      {value === 'desc' ? <ArrowDownWideNarrow size={16} /> : <ArrowUpNarrowWide size={16} />}
      <span className="whitespace-nowrap font-bold">{t('dateSort.label')}</span>
      <select value={value} onChange={(e) => onChange(e.target.value === 'asc' ? 'asc' : 'desc')}
        className="border border-slate-300 rounded-lg px-2 py-1.5 bg-white text-xs font-semibold min-w-[8.5rem]">
        <option value="desc">{t('dateSort.desc')}</option>
        <option value="asc">{t('dateSort.asc')}</option>
      </select>
    </label>
  );
};
