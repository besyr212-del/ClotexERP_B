import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Search, X } from 'lucide-react';

export interface PickerItem { id: string; title: string; subtitle?: string; badge?: string }

/**
 * حقل بحث واختيار تفاعلي موحّد (بديل القوائم المنسدلة الطويلة): يكتب المستخدم فتظهر النتائج فوراً.
 * إما بقائمة جاهزة (items) أو ببحث عن بُعد (onQuery).
 */
export function SearchPicker({ items, value, onChange, placeholder, onQuery, emptyText, disabled = false, testId, className = '' }: {
  items?: PickerItem[]; value: string; onChange: (id: string, item: PickerItem | null) => void; placeholder?: string;
  onQuery?: (q: string) => Promise<PickerItem[]>; emptyText?: string; disabled?: boolean; testId?: string; className?: string;
}) {
  const { t } = useTranslation('voucherForm');
  const resolvedPlaceholder = placeholder ?? t('searchPickerPlaceholder');
  const resolvedEmptyText = emptyText ?? t('searchPickerEmpty');
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const [remote, setRemote] = useState<PickerItem[]>([]);
  const [chosen, setChosen] = useState<PickerItem | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!onQuery || !open) return;
    const timer = setTimeout(() => { onQuery(q).then(setRemote).catch(() => setRemote([])); }, 200);
    return () => clearTimeout(timer);
  }, [q, open, onQuery]);
  useEffect(() => {
    const h = (e: MouseEvent) => { if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', h); return () => document.removeEventListener('mousedown', h);
  }, []);

  const list = useMemo(() => {
    const base = onQuery ? remote : (items ?? []);
    const s = q.trim().toLowerCase();
    const f = onQuery || !s ? base : base.filter((i) => `${i.title} ${i.subtitle ?? ''}`.toLowerCase().includes(s));
    return f.slice(0, 60);
  }, [items, remote, q, onQuery]);
  const selected = chosen && chosen.id === value ? chosen : (items ?? []).find((i) => i.id === value) ?? null;

  return (
    <div ref={boxRef} className={`relative ${className}`} data-testid={testId}>
      {selected ? (
        <div className="flex items-center justify-between gap-2 p-2.5 bg-indigo-50 border border-indigo-200 rounded-lg text-sm">
          <div className="min-w-0"><div className="font-semibold truncate">{selected.title}</div>{selected.subtitle && <div className="text-xs text-slate-500 truncate">{selected.subtitle}</div>}</div>
          {!disabled && <button type="button" onClick={() => { setChosen(null); onChange('', null); setQ(''); setOpen(true); }} className="p-1 text-slate-500 hover:text-rose-600" aria-label={t('searchPickerClearAria')}><X size={16} /></button>}
        </div>
      ) : (
        <div className="relative">
          <Search size={16} className="absolute top-3 start-3 text-slate-400" />
          <input value={q} disabled={disabled} onFocus={() => setOpen(true)} onChange={(e) => { setQ(e.target.value); setOpen(true); }} placeholder={resolvedPlaceholder}
            className="w-full ps-9 p-2.5 bg-slate-50 border border-slate-200 rounded-lg" data-testid={testId ? `${testId}-input` : undefined} />
        </div>
      )}
      {open && !selected && (
        <div className="absolute z-30 mt-1 w-full max-h-64 overflow-auto bg-white border border-slate-200 rounded-lg shadow-lg" role="listbox">
          {list.length === 0 && <div className="p-3 text-sm text-slate-500">{resolvedEmptyText}</div>}
          {list.map((i) => (
            <button type="button" key={i.id} role="option" onClick={() => { setChosen(i); onChange(i.id, i); setOpen(false); setQ(''); }} className="block w-full text-right p-2.5 hover:bg-indigo-50 border-b last:border-0" data-testid={testId ? `${testId}-opt` : undefined}>
              <div className="flex items-center justify-between gap-2"><span className="font-medium text-sm">{i.title}</span>{i.badge && <span className="text-[10px] bg-slate-100 rounded px-1.5 py-0.5">{i.badge}</span>}</div>
              {i.subtitle && <div className="text-xs text-slate-500">{i.subtitle}</div>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
