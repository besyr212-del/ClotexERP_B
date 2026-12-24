import React from 'react';
import { RotateCcw, X } from 'lucide-react';

export interface ActiveFilterChip {
  key: string;
  label: string;
  value: string;
  onClear: () => void;
}

export interface ActiveFilterBarProps {
  chips: ActiveFilterChip[];
  onClearAll: () => void;
  clearLabel?: string;
}

export const ActiveFilterBar: React.FC<ActiveFilterBarProps> = ({
  chips,
  onClearAll,
  clearLabel = 'مسح الفلاتر',
}) => {
  if (chips.length === 0) return null;

  return (
    <div
      data-testid="active-filter-bar"
      className="flex flex-wrap items-center gap-1.5 rounded-xl border border-[#4C3890]/20 bg-[#f6f3fc]/70 px-3 py-2 text-xs"
    >
      <span className="font-bold text-[#4C3890]">الفلاتر النشطة ({chips.length}):</span>
      {chips.map((c) => (
        <span
          key={c.key}
          className="inline-flex items-center gap-1 rounded-full border border-[#4C3890]/25 bg-white px-2.5 py-0.5 font-semibold text-slate-800 shadow-xs"
        >
          <span className="text-slate-500">{c.label}:</span>
          <span className="font-bold text-[#4C3890]">{c.value}</span>
          <button
            type="button"
            onClick={c.onClear}
            aria-label={`إلغاء فلتر ${c.label}`}
            className="mr-0.5 rounded-full p-0.5 text-slate-400 hover:bg-rose-50 hover:text-rose-600"
          >
            <X className="h-3 w-3" />
          </button>
        </span>
      ))}
      <button
        type="button"
        data-testid="active-filters-clear-all"
        onClick={onClearAll}
        className="mr-auto inline-flex items-center gap-1 rounded-lg border border-rose-200 bg-white px-2.5 py-1 text-[11px] font-bold text-rose-700 hover:bg-rose-50"
      >
        <RotateCcw className="h-3 w-3" />
        {clearLabel}
      </button>
    </div>
  );
};
