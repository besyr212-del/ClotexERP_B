import { useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { pickedState, type MaterialGroup, type Picked, type RollTotals } from '../../lib/inventory/rollGroups';
import { Num } from '../invoices/SalesEntryLayout';

const fmt = (value: number) => value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** «3 أتواب · 120.00 م · 40.00 كغ»: المتر والكيلو منفصلان ولا يظهر الصفر منهما. */
export const RollTotalsText = ({ totals, className = '' }: { totals: RollTotals; className?: string }) => {
  const { t } = useTranslation('createItem');
  return (
    <span className={`whitespace-nowrap tabular-nums ${className}`}>
      <Num>{totals.count}</Num> {t('groups.rolls')}
      {totals.meters > 0 && <> · <Num>{fmt(totals.meters)}</Num> {t('groups.meter')}</>}
      {totals.kg > 0 && <> · <Num>{fmt(totals.kg)}</Num> {t('entry.kgShort')}</>}
    </span>
  );
};

const PickBox = ({ state, label, onChange }: { state: Picked; label: string; onChange: (on: boolean) => void }) => {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { if (ref.current) ref.current.indeterminate = state === 'some'; }, [state]);
  return (
    <label className="flex h-11 w-9 shrink-0 cursor-pointer items-center justify-center">
      <input ref={ref} type="checkbox" checked={state === 'all'} onChange={(e) => onChange(e.target.checked)} aria-label={label} className="h-5 w-5 accent-emerald-600" />
    </label>
  );
};

/** خامة ودسان، ثم الألوان، ثم الأتواب (إن طُلبت). مع `onPick` يُختار للبيع أي مستوى منها. */
export const RollGroupList = ({ groups, picked, onPick, showRolls = false }: {
  groups: MaterialGroup[];
  picked?: ReadonlySet<string>;
  onPick?: (ids: string[], on: boolean) => void;
  showRolls?: boolean;
}) => {
  const { t } = useTranslation('createItem');
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const toggle = (key: string) => setOpen((prev) => { const next = new Set(prev); if (!next.delete(key)) next.add(key); return next; });
  // خامة واحدة: ألوانها هي الملخص، فلا تختفي خلف ضغطة
  const isOpen = (key: string) => open.has(key) !== (groups.length === 1 && key === groups[0].key);
  const box = (ids: string[], name: string) => picked && onPick && <PickBox state={pickedState(ids, picked)} label={t('groups.sell', { name })} onChange={(on) => onPick(ids, on)} />;
  const line = (key: string, title: React.ReactNode, totals: RollTotals, expandable: boolean, strong: boolean) => (
    <button type="button" disabled={!expandable} aria-expanded={expandable ? isOpen(key) : undefined} onClick={() => toggle(key)} className="flex min-h-11 min-w-0 flex-1 items-center gap-2 py-1 text-start text-[#242333]">
      <span className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-3">
        <span className={`min-w-0 break-words ${strong ? 'font-bold' : 'text-sm font-semibold'}`}>{title}</span>
        <RollTotalsText totals={totals} className={strong ? 'text-sm font-bold' : 'text-sm text-[#68657A]'} />
      </span>
      <ChevronDown className={`h-4 w-4 shrink-0 text-[#68657A] transition-transform ${expandable ? '' : 'invisible'} ${isOpen(key) ? 'rotate-180' : ''}`} />
    </button>
  );

  return (
    <ul className="divide-y divide-[#E5E3EB]" data-testid="roll-groups">
      {groups.map((g) => (
        <li key={g.key} data-testid="roll-group">
          <div className="flex items-center">
            {box(g.ids, `${g.material} ${g.design}`)}
            {line(g.key, <bdi>{g.material || '—'} <bdi dir="ltr">{g.design}</bdi></bdi>, g, true, true)}
          </div>
          {isOpen(g.key) && (
            <ul className="mb-2 ms-3 border-s-2 border-[#E5E3EB] ps-2">
              {g.colors.map((c) => (
                <li key={c.key} data-testid="roll-group-color">
                  <div className="flex items-center">
                    {box(c.ids, `${g.material} ${c.color || t('entry.noColor')}`)}
                    {line(c.key, <>{c.color ? <bdi>{c.color}</bdi> : t('entry.noColor')}{c.colorCode && c.colorCode !== c.color && <> <bdi dir="ltr">{c.colorCode}</bdi></>}</>, c, showRolls, false)}
                  </div>
                  {showRolls && isOpen(c.key) && (
                    <ul className="mb-1 ms-3">
                      {c.rolls.map((r) => (
                        <li key={r.id} className="flex items-center justify-between gap-2 text-sm">
                          <span className="flex min-w-0 items-center">{box([r.id], r.barcode)}<Num className="font-semibold">{r.barcode}</Num></span>
                          <span className="shrink-0 text-[#68657A]"><Num>{fmt(r.quantity)}</Num> {r.unit === 'kg' ? t('entry.kgShort') : t('groups.meter')}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          )}
        </li>
      ))}
    </ul>
  );
};
