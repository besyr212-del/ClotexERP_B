import React from 'react';
import { formatMoney2 } from '../../lib/statements/moneyRound';

/** قطع مشتركة لقائمتي العملاء والموردين: اسم وكود بسطرين، رصيد بجهته، وملخص بثلاث بطاقات. */
export interface PartyBalanceLine { currency: string; amount: number; side: string }

export const PartyNameCell = ({ name, code, onOpen, badge, children }: { name: string; code?: string | null; onOpen: () => void; badge?: string; children?: React.ReactNode }) => (
  <>
    <button type="button" onClick={onOpen} className="block text-start text-[15px] font-bold text-[#242333] hover:text-[#54349A] hover:underline max-md:text-[17px]"><bdi>{name}</bdi></button>
    <div className="flex flex-wrap items-center gap-x-2 text-xs text-[#68657A]">
      {code && <bdi dir="ltr" className="break-all">{code}</bdi>}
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

export interface SummaryCard { key: string; label: string; value?: React.ReactNode; money?: Array<{ currency: string; amount: number }>; note?: React.ReactNode }
export const SummaryCards = ({ cards, testId }: { cards: SummaryCard[]; testId: string }) => (
  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3" data-testid={testId}>
    {cards.map((card, index) => (
      <div key={card.key} data-testid={`${testId}-${card.key}`} className={`rounded-xl border border-[#E5E3EB] bg-white px-3.5 py-2.5 ${index === 0 && cards.length === 3 ? 'max-sm:col-span-2' : ''}`}>
        <div className="text-[13px] text-[#68657A]">{card.label}</div>
        {card.money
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
