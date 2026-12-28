import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { listChecks, type CheckDto } from '../../lib/api/checksApi';
import { toYmd } from '../../lib/businessDate';
import { matchRank } from '../../lib/searchNormalize';

const SHOWN = 30;

const holderOf = (c: CheckDto) => c.party_name || c.account_holder_name || c.beneficiary_name || '';
const amountText = (c: CheckDto) => Number(c.amount).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const amountOf = (c: CheckDto) => `${amountText(c)} ${c.currency_code}`;

interface CheckPickerProps {
  /** الشيكات المستلمة المحمّلة مع الشاشة (أول دفعة)؛ ما يزيد عنها يُجلب من الخادم عند البحث. */
  checks: CheckDto[];
  value: string;
  /** شيكات مختارة في بنود أخرى من السند نفسه: تظهر ولا تُختار مرتين. */
  usedIds: string[];
  onPick: (check: CheckDto | null) => void;
}

/** اختيار شيك مستلم بالبحث: رقم الشيك أو الاسم (العميل، صاحب الحساب، المستفيد) أو البنك أو المبلغ أو رقم سند القبض. */
export function CheckPicker({ checks, value, usedIds, onPick }: CheckPickerProps) {
  const { t } = useTranslation('paymentBonds');
  const listId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [found, setFound] = useState<CheckDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);

  const all = useMemo(() => [...checks, ...found.filter((f) => !checks.some((c) => c.id === f.id))], [checks, found]);
  const selected = value ? all.find((c) => c.id === value) : undefined;

  useEffect(() => {
    const q = query.trim();
    setFailed(false);
    if (!open || !q) { setLoading(false); return; }
    let stale = false;
    setLoading(true);
    const timer = window.setTimeout(() => {
      listChecks({ status: 'RECEIVED', search: q, sortBy: 'dueDate', pageSize: 50 })
        .then((r) => { if (!stale) setFound((prev) => [...r.rows, ...prev.filter((p) => !r.rows.some((x) => x.id === p.id))]); })
        .catch(() => { if (!stale) setFailed(true); })
        .finally(() => { if (!stale) setLoading(false); });
    }, 250);
    return () => { stale = true; window.clearTimeout(timer); };
  }, [query, open]);

  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => { if (!rootRef.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);

  // على الجوال تفتح القائمة تحت حدّ الشاشة: نُظهرها.
  useEffect(() => { if (open) popupRef.current?.scrollIntoView({ block: 'nearest' }); }, [open]);

  const matches = useMemo(() => all
    .map((c) => ({
      c,
      rank: matchRank(query, [c.check_no, c.party_name, c.account_holder_name, c.beneficiary_name, c.bank_name, Number(c.amount).toFixed(2), amountText(c), c.voucher_no]),
    }))
    .filter((x): x is { c: CheckDto; rank: number } => x.rank !== null)
    .sort((a, b) => a.rank - b.rank || toYmd(a.c.due_date).localeCompare(toYmd(b.c.due_date)))
    .map((x) => x.c), [all, query]);
  const shown = matches.slice(0, SHOWN);

  useEffect(() => { setActive(0); }, [query, open]);

  const choose = (c: CheckDto) => {
    if (usedIds.includes(c.id)) return;
    onPick(c);
    setOpen(false);
    setQuery('');
  };

  if (selected) {
    return (
      <div className="flex items-start gap-2 rounded-lg border border-[#E5E3EB] bg-white p-2 text-sm" data-testid="check-picked">
        <div className="min-w-0 flex-1">
          <div className="font-bold text-[#242333]"><bdi className="font-mono">{selected.check_no}</bdi> · {selected.bank_name}</div>
          <div className="text-xs text-[#68657A]">
            {holderOf(selected) && <>{holderOf(selected)} · </>}{t('split.checkPicker.due', { date: toYmd(selected.due_date) })}
          </div>
        </div>
        <button
          type="button"
          title={t('split.checkPicker.clear')}
          aria-label={t('split.checkPicker.clear')}
          onClick={() => { onPick(null); setOpen(true); window.setTimeout(() => inputRef.current?.focus(), 0); }}
          className="shrink-0 rounded-md p-1.5 text-[#68657A] hover:bg-[#F8F8FA] hover:text-[#242333]"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="relative">
      <Search className="pointer-events-none absolute start-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-[#68657A]" />
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && shown[active] ? `${listId}-${active}` : undefined}
        aria-label={t('split.checkPicker.search')}
        autoComplete="off"
        value={query}
        placeholder={t('split.checkPicker.search')}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onChange={(e) => { setQuery(e.target.value); setOpen(true); }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setActive((i) => Math.min(i + 1, Math.max(0, shown.length - 1))); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => Math.max(0, i - 1)); }
          else if (e.key === 'Enter') { e.preventDefault(); if (open && shown[active]) choose(shown[active]); }
          else if (e.key === 'Escape' && open) { e.stopPropagation(); setOpen(false); }
          else if (e.key === 'Tab') setOpen(false);
        }}
        className="w-full rounded-lg border border-slate-200 bg-white py-2 pe-3 ps-9 text-sm focus:border-[#54349A] focus:outline-none focus:ring-2 focus:ring-[#54349A]/15"
      />
      {open && (
        <div ref={popupRef} className="absolute inset-x-0 z-50 mt-1 max-h-72 overflow-auto rounded-xl border border-[#E5E3EB] bg-white shadow-xl">
          <div id={listId} role="listbox" aria-label={t('split.chooseCheckPlaceholder')}>
            {shown.map((c, i) => {
              const used = usedIds.includes(c.id);
              return (
                <button
                  key={c.id}
                  id={`${listId}-${i}`}
                  type="button"
                  role="option"
                  aria-selected={i === active}
                  aria-disabled={used}
                  tabIndex={-1}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => choose(c)}
                  className={`flex w-full items-start justify-between gap-3 px-3 py-2 text-start text-sm ${used ? 'cursor-not-allowed opacity-50' : 'hover:bg-[#F8F8FA]'} ${i === active ? 'bg-[#F8F8FA]' : ''}`}
                >
                  <span className="min-w-0">
                    <span className="block font-bold text-[#242333]"><bdi className="font-mono">{c.check_no}</bdi> · {c.bank_name}</span>
                    <span className="block truncate text-xs text-[#68657A]">{used ? t('split.checkPicker.used') : holderOf(c)}</span>
                  </span>
                  <span className="shrink-0 text-end">
                    <bdi className="block font-mono font-bold text-[#242333]">{amountOf(c)}</bdi>
                    <span className="block text-xs text-[#68657A]">{t('split.checkPicker.due', { date: toYmd(c.due_date) })}</span>
                  </span>
                </button>
              );
            })}
          </div>
          {loading && <div className="px-3 py-2 text-xs text-[#68657A]">{t('split.checkPicker.loading')}</div>}
          {failed && <div role="alert" className="px-3 py-2 text-xs font-bold text-rose-700">{t('split.checkPicker.failed')}</div>}
          {!loading && !failed && !shown.length && <div className="px-3 py-3 text-sm text-[#68657A]">{t('split.checkPicker.none')}</div>}
          {(matches.length > SHOWN || (!query.trim() && checks.length >= 200)) && <div className="border-t border-[#E5E3EB] px-3 py-2 text-xs text-[#68657A]">{t('split.checkPicker.more', { count: SHOWN })}</div>}
        </div>
      )}
    </div>
  );
}
