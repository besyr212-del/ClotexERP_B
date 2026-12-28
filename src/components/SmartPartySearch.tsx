import React, { useEffect, useMemo, useRef, useState } from 'react';
import i18n from '../i18n/config';
import { matchRank, normalizeSearch } from '../lib/searchNormalize';

const t = (key: string, options?: Record<string, unknown>) => i18n.t(key, { ns: 'terminology', ...options });

export interface SmartPartyOption {
  id: string;
  name?: string;
  company?: string;
  phone?: string | null;
  mobile?: string | null;
  email?: string | null;
  contactEmail?: string | null;
  code?: string | null;
  address?: string | null;
  balance?: number | string | null;
}

interface SmartPartySearchProps<T extends SmartPartyOption> {
  options: T[];
  selectedId: string;
  onSelect: (id: string) => void;
  placeholder: string;
  emptyLabel?: string;
  className?: string;
  onEnterFallback?: (event: React.KeyboardEvent<HTMLInputElement>) => void;
  /** بحث من الخادم للبيانات الكبيرة: يُستدعى بعد debounce ويُلغى الطلب السابق. يعيد الخيارات المطابقة. */
  fetchOptions?: (query: string, signal: AbortSignal) => Promise<T[]>;
  disabled?: boolean;
  /** بلا سطر «تم اختيار» تحت الحقل: الاسم ظاهر في عنوان الشاشة. */
  hideStatus?: boolean;
  /** عدد النتائج المعروضة قبل «عرض المزيد» */
  pageSize?: number;
}

function partyName(option: SmartPartyOption): string {
  return String(option.name || option.company || '').trim();
}

const normalize = normalizeSearch;

export function SmartPartySearch<T extends SmartPartyOption>({
  options,
  selectedId,
  onSelect,
  placeholder,
  emptyLabel,
  className = '',
  onEnterFallback,
  fetchOptions,
  disabled,
  hideStatus,
  pageSize = 12,
}: SmartPartySearchProps<T>) {
  const [remote, setRemote] = useState<T[]>([]);
  const [loading, setLoading] = useState(false);
  const [limit, setLimit] = useState(pageSize);
  const selected = options.find((option) => option.id === selectedId) ?? remote.find((option) => option.id === selectedId);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setQuery(selected ? partyName(selected) : '');
  }, [selectedId, selected]);

  useEffect(() => {
    if (!fetchOptions || !open) return;
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => {
      setLoading(true);
      fetchOptions(query, ctrl.signal)
        .then((rows) => { if (!ctrl.signal.aborted) setRemote(rows); })
        .catch(() => undefined)
        .finally(() => { if (!ctrl.signal.aborted) setLoading(false); });
    }, 250);
    return () => { ctrl.abort(); window.clearTimeout(timer); };
  }, [fetchOptions, query, open]);

  useEffect(() => { setLimit(pageSize); }, [query, pageSize]);

  const ranked = useMemo(() => {
    const source = fetchOptions ? [...remote, ...options.filter((o) => !remote.some((r) => r.id === o.id))] : options;
    const q = normalize(query);
    return source
      .map((option) => {
        const name = partyName(option);
        const rank = matchRank(q, [name, option.phone, option.mobile, option.email, option.contactEmail, option.code, option.address]);
        if (rank === null) return null;
        return { option, rank, name };
      })
      .filter((item): item is { option: T; rank: number; name: string } => Boolean(item))
      .sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name, i18n.language === 'ar' ? 'ar' : 'tr'));
  }, [options, remote, query, fetchOptions]);
  const filtered = useMemo(() => ranked.slice(0, limit).map((item) => item.option), [ranked, limit]);
  const hasMore = ranked.length > limit;

  useEffect(() => {
    setActiveIndex(0);
  }, [query, open]);

  useEffect(() => {
    const onMouseDown = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onMouseDown);
    return () => document.removeEventListener('mousedown', onMouseDown);
  }, []);

  const choose = (option: T) => {
    setQuery(partyName(option));
    setOpen(false);
    onSelect(option.id);
  };

  return (
    <div ref={rootRef} className={`relative ${className}`}>
      <input
        type="text"
        disabled={disabled}
        role="combobox"
        aria-expanded={open}
        value={query}
        onFocus={() => setOpen(true)}
        onChange={(event) => {
          const next = event.target.value;
          setQuery(next);
          setOpen(true);
          if (selected && normalize(next) !== normalize(partyName(selected))) onSelect('');
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setOpen(true);
            setActiveIndex((index) => Math.min(index + 1, Math.max(0, filtered.length - 1)));
            return;
          }
          if (event.key === 'ArrowUp') {
            event.preventDefault();
            setActiveIndex((index) => Math.max(0, index - 1));
            return;
          }
          if (event.key === 'Enter') {
            if (open && filtered[activeIndex]) {
              event.preventDefault();
              choose(filtered[activeIndex]);
              return;
            }
            onEnterFallback?.(event);
          }
          if (event.key === 'Escape') setOpen(false);
        }}
        placeholder={placeholder}
        className="w-full bg-white border border-slate-200 rounded-lg ps-4 pe-9 py-2 text-slate-900 focus:outline-none focus:border-indigo-500 focus:ring-2 focus:ring-indigo-100 shadow-sm"
        autoComplete="off"
      />
      {(selected || query) && !disabled ? (
        <button
          type="button"
          aria-label={t('smartPartySearch.clear')}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => { setQuery(''); onSelect(''); setOpen(true); }}
          className="absolute end-2 top-2 h-6 w-6 rounded-full text-slate-400 hover:bg-slate-100 hover:text-slate-700"
        >×</button>
      ) : null}

      {hideStatus ? null : selected ? (
        <div className="mt-1 text-[11px] font-bold text-emerald-700">
          {t('smartPartySearch.selected', { name: partyName(selected) })}
        </div>
      ) : emptyLabel ? (
        <div className="mt-1 text-[11px] font-bold text-slate-500">{emptyLabel}</div>
      ) : null}

      {open && (
        <div className="absolute z-50 mt-1 max-h-72 w-full overflow-auto rounded-xl border border-slate-200 bg-white shadow-2xl">
          {filtered.length ? (
            filtered.map((option, index) => {
              const name = partyName(option) || t('smartPartySearch.noNameFallback');
              const meta = [option.phone || option.mobile, option.code, option.address].filter(Boolean).join(' | ');
              return (
                <button
                  key={option.id}
                  type="button"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(option)}
                  className={`block w-full px-3 py-2 text-start hover:bg-indigo-50 ${
                    index === activeIndex ? 'bg-indigo-50' : 'bg-white'
                  }`}
                >
                  <div className="font-bold text-slate-900">{name}</div>
                  {meta ? <div className="mt-0.5 text-xs text-slate-500">{meta}</div> : null}
                </button>
              );
            })
          ) : (
            <div className="px-3 py-3 text-sm font-semibold text-slate-500">{loading ? t('smartPartySearch.searching') : t('smartPartySearch.noMatchingResults')}</div>
          )}
          {hasMore ? (
            <button type="button" onMouseDown={(event) => event.preventDefault()} onClick={() => setLimit((n) => n + pageSize)} className="block w-full border-t border-slate-100 px-3 py-2 text-center text-xs font-bold text-indigo-700 hover:bg-indigo-50">{t('smartPartySearch.more')} ({ranked.length - limit})</button>
          ) : null}
        </div>
      )}
    </div>
  );
}
