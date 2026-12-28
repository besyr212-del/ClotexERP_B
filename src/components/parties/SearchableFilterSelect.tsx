import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, Search, X } from 'lucide-react';
import { matchRank } from '../../lib/searchNormalize';

export interface SearchableFilterOption {
  value: string;
  label: string;
  sublabel?: string | null;
  keywords?: Array<string | null | undefined>;
}

export interface SearchableFilterSelectProps {
  value: string;
  onChange: (value: string) => void;
  options: SearchableFilterOption[];
  placeholder: string;
  allLabel?: string;
  emptyLabel?: string;
  disabled?: boolean;
  testId?: string;
  ariaLabel?: string;
  className?: string;
  maxVisible?: number;
}

export const SearchableFilterSelect: React.FC<SearchableFilterSelectProps> = ({
  value,
  onChange,
  options,
  placeholder,
  allLabel,
  emptyLabel,
  disabled = false,
  testId,
  ariaLabel,
  className = '',
  maxVisible = 80,
}) => {
  const { t } = useTranslation('partyBalances');
  const selected = useMemo(
    () => options.find((opt) => opt.value === value) ?? null,
    [options, value],
  );
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(maxVisible);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setLimit(maxVisible);
  }, [query, maxVisible]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
        setQuery('');
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        setQuery('');
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const ranked = useMemo(() => {
    const q = query.trim();
    if (!q) return options;
    return options
      .map((opt) => {
        const rank = matchRank(q, [opt.label, opt.sublabel, ...(opt.keywords ?? [])]);
        if (rank === null) return null;
        return { opt, rank };
      })
      .filter((x): x is { opt: SearchableFilterOption; rank: number } => Boolean(x))
      .sort((a, b) => a.rank - b.rank || a.opt.label.localeCompare(b.opt.label, 'ar'))
      .map((x) => x.opt);
  }, [options, query]);

  const visible = useMemo(() => ranked.slice(0, limit), [ranked, limit]);
  const hasMore = ranked.length > limit;

  const displayValue = open ? query : (selected ? selected.label : '');

  return (
    <div ref={rootRef} className={`relative ${className}`}>
      <div
        className={`min-h-9 flex items-center gap-1 rounded-lg border bg-white px-2 py-1.5 text-xs transition ${
          open
            ? 'border-[#54349A] ring-2 ring-[#54349A]/20'
            : 'border-slate-200 hover:border-slate-300'
        } ${disabled ? 'cursor-not-allowed bg-slate-50 opacity-60' : ''}`}
      >
        <Search className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        <input
          ref={inputRef}
          type="text"
          role="combobox"
          aria-expanded={open}
          aria-label={ariaLabel || placeholder}
          data-testid={testId}
          disabled={disabled}
          value={displayValue}
          placeholder={selected ? selected.label : placeholder}
          onFocus={() => {
            if (!disabled) setOpen(true);
          }}
          onChange={(e) => {
            setQuery(e.target.value);
            if (!open) setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && open && visible.length > 0 && query.trim()) {
              e.preventDefault();
              onChange(visible[0].value);
              setOpen(false);
              setQuery('');
            }
          }}
          className="min-w-0 flex-1 bg-transparent text-xs font-medium text-slate-800 outline-none placeholder:text-slate-400"
        />
        {value && !disabled && (
          <button
            type="button"
            onClick={() => {
              onChange('');
              setQuery('');
              setOpen(false);
            }}
            aria-label={t('kit.clear', { label: ariaLabel || placeholder })}
            className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-rose-600"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
        <button
          type="button"
          disabled={disabled}
          onClick={() => {
            if (disabled) return;
            setOpen((prev) => {
              const next = !prev;
              if (next) window.setTimeout(() => inputRef.current?.focus(), 0);
              else setQuery('');
              return next;
            });
          }}
          aria-label={t('kit.openList', { label: ariaLabel || placeholder })}
          className="rounded p-0.5 text-slate-400 hover:text-slate-700"
        >
          <ChevronDown className={`h-3.5 w-3.5 transition-transform ${open ? 'rotate-180 text-[#54349A]' : ''}`} />
        </button>
      </div>

      {open && !disabled && (
        <div
          role="listbox"
          className="absolute start-0 top-full z-[1150] mt-1 max-h-64 w-full min-w-[230px] max-w-[92vw] overflow-y-auto rounded-xl border border-slate-200 bg-white p-1 shadow-xl"
        >
          <button
            type="button"
            role="option"
            aria-selected={value === ''}
            onClick={() => {
              onChange('');
              setQuery('');
              setOpen(false);
            }}
            className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-start text-xs transition ${
              value === ''
                ? 'bg-[#F1EDFA] font-bold text-[#54349A]'
                : 'text-slate-600 hover:bg-slate-50'
            }`}
          >
            <span>{allLabel ?? t('kit.all')}</span>
            {value === '' && <Check className="h-3.5 w-3.5 shrink-0 text-[#54349A]" />}
          </button>

          {visible.length === 0 ? (
            <div className="px-3 py-3 text-center text-xs text-slate-400">{emptyLabel ?? t('kit.noMatch')}</div>
          ) : (
            visible.map((opt) => {
              const isSelected = opt.value === value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="option"
                  aria-selected={isSelected}
                  onClick={() => {
                    onChange(opt.value);
                    setQuery('');
                    setOpen(false);
                  }}
                  className={`flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-start text-xs transition ${
                    isSelected
                      ? 'bg-[#F1EDFA] font-bold text-[#54349A]'
                      : 'text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-semibold">{opt.label}</div>
                    {opt.sublabel && (
                      <div className="truncate text-xs text-slate-400">{opt.sublabel}</div>
                    )}
                  </div>
                  {isSelected && <Check className="h-3.5 w-3.5 shrink-0 text-[#54349A]" />}
                </button>
              );
            })
          )}

          {hasMore && (
            <button
              type="button"
              onClick={() => setLimit((n) => n + maxVisible)}
              className="mt-1 w-full rounded-lg border border-slate-200 bg-slate-50 px-2 py-1 text-xs font-bold text-[#54349A] hover:bg-slate-100"
            >
              {t('kit.more', { count: ranked.length - limit })}
            </button>
          )}
        </div>
      )}
    </div>
  );
};
