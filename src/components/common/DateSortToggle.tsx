import React from 'react';
import { ArrowDownWideNarrow, ArrowUpNarrowWide } from 'lucide-react';
import type { DateSortDir } from '../../lib/useDateSort';

/** زر ترتيب موحّد حسب التاريخ لكل شاشات الإرساليات (يعمل على الجوال وسطح المكتب). */
export const DateSortToggle: React.FC<{ value: DateSortDir; onChange: (d: DateSortDir) => void; className?: string }> = ({ value, onChange, className = '' }) => (
  <label className={`inline-flex items-center gap-1.5 text-xs text-slate-600 ${className}`}>
    {value === 'desc' ? <ArrowDownWideNarrow size={16} /> : <ArrowUpNarrowWide size={16} />}
    <span className="whitespace-nowrap font-bold">ترتيب حسب التاريخ</span>
    <select value={value} onChange={(e) => onChange(e.target.value === 'asc' ? 'asc' : 'desc')}
      className="border border-slate-300 rounded-lg px-2 py-1.5 bg-white text-xs font-semibold min-w-[8.5rem]">
      <option value="desc">من الأحدث إلى الأقدم</option>
      <option value="asc">من الأقدم إلى الأحدث</option>
    </select>
  </label>
);
