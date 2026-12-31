import React, { useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { formatMoney2 } from '../../lib/statements/moneyRound';

/** قطع مشتركة لقائمتي العملاء والموردين: اسم وكود بسطرين، رصيد بجهته، وملخص بثلاث بطاقات. */
export interface PartyBalanceLine { currency: string; amount: number; side: string }

export const PartyNameCell = ({ name, code, onOpen, badge, children }: { name: string; code?: string | null; onOpen: () => void; badge?: string; children?: React.ReactNode }) => (
  <>
    <button type="button" onClick={onOpen} className="block py-0.5 leading-snug text-start text-[15px] font-bold text-[#242333] hover:text-[#54349A] hover:underline max-md:text-[17px]"><bdi>{name}</bdi></button>
    <div className="flex flex-wrap items-center gap-x-2 text-xs text-[#68657A]">
      {code && <bdi dir="ltr" className="break-words">{code}</bdi>}
      {badge && <span className="rounded-full bg-[#F1F0F4] px-2 py-0.5 font-bold">{badge}</span>}
    </div>
    {children}
  </>
);

export const PartyBalance = ({ lines }: { lines: PartyBalanceLine[] }) => lines.length ? (
  <div className="space-y-0.5">
    {lines.map((x) => (
      <div key={x.currency} className="whitespace-nowrap">
        <bdi dir="ltr" className="text-[17px] font-bold tabular-nums text-[#242333]">{formatMoney2(Math.abs(x.amount))} <span className="text-xs font-normal text-[#68657A]">{x.currency}</span></bdi>{' '}
        <span className="text-[13px] font-bold text-[#54349A]">{x.side}</span>
      </div>
    ))}
  </div>
) : <span className="text-[#68657A]">—</span>;

export interface SummaryCard { key: string; label: string; value?: React.ReactNode; /** بلا قيمة: لم تصل الأرصدة بعد (أو تعذّرت)، فلا يُعرض صفر كاذب. */ money?: Array<{ currency: string; amount: number }> | null; note?: React.ReactNode }
export const SummaryCards = ({ cards, testId }: { cards: SummaryCard[]; testId: string }) => (
  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3" data-testid={testId}>
    {cards.map((card, index) => (
      <div key={card.key} data-testid={`${testId}-${card.key}`} className={`rounded-xl border border-[#E5E3EB] bg-white px-3.5 py-2.5 ${index === 0 && cards.length === 3 ? 'max-sm:col-span-2' : ''}`}>
        <div className="text-[13px] text-[#68657A]">{card.label}</div>
        {'money' in card && !card.money ? <div className="text-[17px] font-bold text-[#68657A]">—</div> : card.money
          ? (card.money.length ? card.money : [{ currency: '', amount: 0 }]).map((m) => (
            <div key={m.currency}><bdi dir="ltr" className="whitespace-nowrap text-[17px] font-bold tabular-nums text-[#242333]">{formatMoney2(m.amount)} <span className="text-xs font-normal text-[#68657A]">{m.currency}</span></bdi></div>
          ))
          : <div className="text-[19px] font-bold text-[#242333]">{card.value}</div>}
        {card.note && <div className="mt-0.5 text-xs text-[#68657A]">{card.note}</div>}
      </div>
    ))}
  </div>
);

export const chipClass = (on: boolean) => `min-h-9 rounded-full border px-3.5 text-[13px] font-bold transition ${on ? 'border-[#54349A] bg-[#54349A] text-white' : 'border-[#E5E3EB] bg-white text-[#242333] hover:border-[#54349A]'}`;
export const FilterChip = ({ on, onClick, count, testId, children }: { on: boolean; onClick: () => void; count?: React.ReactNode; testId?: string; children: React.ReactNode }) => (
  <button type="button" onClick={onClick} aria-pressed={on} data-testid={testId} className={chipClass(on)}>
    {children}{count !== undefined && <span className="ms-1.5 opacity-80">{count}</span>}
  </button>
);

/** التصنيف داخل شريط الفلاتر: قائمة بأعدادها، واختيار أكثر من واحد يجمعها بلا تكرار. */
export const CategoryFilter = ({ label, allLabel, options, value, onChange, testId }: {
  label: string; allLabel: string; options: Array<{ id: string; name: string; count?: number }>; value: string[]; onChange: (ids: string[]) => void; testId: string;
}) => {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => { if (!root.current?.contains(e.target as Node)) setOpen(false); };
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    document.addEventListener('mousedown', outside);
    document.addEventListener('keydown', escape);
    return () => { document.removeEventListener('mousedown', outside); document.removeEventListener('keydown', escape); };
  }, [open]);
  const chosen = options.filter((o) => value.includes(o.id)).map((o) => o.name).join('، ');
  return (
    <div ref={root} className="relative">
      <button type="button" data-testid={testId} aria-expanded={open} aria-label={label} onClick={() => setOpen(!open)}
        className={`inline-flex min-h-11 max-w-60 items-center gap-2 rounded-[9px] border px-3 text-sm ${chosen ? 'border-[#54349A] bg-[#F1EDFA] font-bold text-[#54349A]' : 'border-[#E5E3EB] bg-white text-[#242333]'}`}>
        <span className="truncate"><bdi>{chosen || allLabel}</bdi></span><ChevronDown className="h-4 w-4 shrink-0" />
      </button>
      {open && (
        <div className="absolute start-0 top-full z-40 mt-1 max-h-80 w-64 max-w-[80vw] overflow-y-auto rounded-xl border border-[#E5E3EB] bg-white p-1.5 shadow-lg" data-testid={`${testId}-menu`}>
          {[{ id: '', name: allLabel, count: undefined as number | undefined }, ...options].map((o) => (
            <label key={o.id || 'all'} className="flex min-h-10 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-sm text-[#242333] hover:bg-[#F8F8FA]">
              <input type="checkbox" className="h-4 w-4 accent-[#54349A]" checked={o.id ? value.includes(o.id) : value.length === 0} data-testid={`${testId}-${o.id || 'all'}`}
                onChange={() => onChange(!o.id ? [] : value.includes(o.id) ? value.filter((x) => x !== o.id) : [...value, o.id])} />
              <span className="min-w-0 flex-1 break-words"><bdi>{o.name}</bdi></span>
              {o.count !== undefined && <span className="text-xs text-[#68657A]">{o.count}</span>}
            </label>
          ))}
        </div>
      )}
    </div>
  );
};
