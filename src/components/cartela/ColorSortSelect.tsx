import React from 'react';
import { ArrowUpDown } from 'lucide-react';
import { COLOR_SORT_OPTIONS, type ColorSortMode } from '../../lib/cartela/colorCodeSort';

export const ColorSortSelect: React.FC<{
  value: ColorSortMode;
  onChange: (mode: ColorSortMode) => void;
  className?: string;
  compact?: boolean;
}> = ({ value, onChange, className = '', compact = false }) => (
  <label className={`inline-flex items-center gap-1.5 text-xs font-bold text-slate-600 ${className}`}>
    <ArrowUpDown className="h-3.5 w-3.5 shrink-0 text-slate-500" />
    {!compact && <span className="whitespace-nowrap">الترتيب:</span>}
    <select
      value={value}
      onChange={(e) => onChange(e.target.value as ColorSortMode)}
      aria-label="ترتيب الألوان"
      data-testid="color-sort-select"
      className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs font-bold text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-500"
    >
      {COLOR_SORT_OPTIONS.map((opt) => (
        <option key={opt.value} value={opt.value}>
          {opt.label}
        </option>
      ))}
    </select>
  </label>
);
