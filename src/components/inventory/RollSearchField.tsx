import { useEffect, useId, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Search, X } from 'lucide-react';
import type { MaterialOption } from '../../lib/inventory/rollSearchView';

/**
 * بحث «قائمة الأتواب» واقتراحات الخامات تحته. القائمة لا تأخذ التركيز، ولا تظهر إلا إذا طابق البحث أكثر من خامة وكود.
 * Enter يبحث فوراً (قارئ الباركود)، ولا يختار اقتراحاً إلا إذا وصل إليه المستخدم بالأسهم.
 */
export const RollSearchField = ({ inputRef, value, options, open, onOpenChange, onType, onSubmit, onClear, onPick }: {
  inputRef: RefObject<HTMLInputElement | null>;
  value: string;
  options: MaterialOption[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onType: (value: string) => void;
  onSubmit: () => void;
  onClear: () => void;
  onPick: (option: MaterialOption) => void;
}) => {
  const { t } = useTranslation('inventory');
  const listId = useId();
  const [active, setActive] = useState(-1);
  useEffect(() => { setActive(-1); }, [options]);
  const shown = open && options.length > 1;
  const optionId = (index: number) => `${listId}-${index}`;
  useEffect(() => {
    if (shown && active >= 0) document.getElementById(`${listId}-${active}`)?.scrollIntoView({ block: 'nearest' });
  }, [shown, active, listId]);

  return (
    <div className="relative min-w-[220px] flex-1">
      <Search className="pointer-events-none absolute right-2.5 top-2 h-3.5 w-3.5 text-[#7A768F]" />
      <input
        ref={inputRef}
        type="text"
        role="combobox"
        aria-expanded={shown}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={shown && active >= 0 ? optionId(active) : undefined}
        autoComplete="off"
        data-testid="rolls-search"
        value={value}
        onClick={() => onOpenChange(true)}
        onBlur={() => onOpenChange(false)}
        onChange={(e) => { setActive(-1); onOpenChange(true); onType(e.target.value); }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            if (options.length < 2) return;
            e.preventDefault();
            if (!open) { onOpenChange(true); return; }
            setActive((cur) => Math.min(Math.max(cur + (e.key === 'ArrowDown' ? 1 : -1), -1), options.length - 1));
          } else if (e.key === 'Enter') {
            e.preventDefault();
            if (shown && options[active]) onPick(options[active]);
            else { onOpenChange(false); onSubmit(); }
            setActive(-1);
          } else if (e.key === 'Escape' && shown) {
            e.preventDefault();
            e.stopPropagation();
            onOpenChange(false);
          }
        }}
        placeholder="بحث شامل بالباركود، الخامة، الكود، اللون، اللوط..."
        className="h-8 w-full rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] pl-8 pr-8 text-xs text-[#242333] placeholder:text-[#8E8AA3] focus:border-[#54349A] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#54349A]/10"
      />
      {value && (
        <button
          type="button"
          aria-label="مسح البحث"
          onClick={onClear}
          className="absolute left-2 top-1.5 rounded p-0.5 text-[#7A768F] hover:bg-slate-200/60 hover:text-[#242333]"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      )}
      {shown && (
        <ul id={listId} role="listbox" aria-label={t('main.materialSuggestions')} data-testid="roll-search-suggestions" className="absolute inset-x-0 top-full z-40 mt-1 max-h-52 overflow-auto rounded-[9px] border border-[#E5E3EB] bg-white py-1 shadow-xl lg:max-h-64">
          {options.map((option, index) => (
            <li key={`${option.materialName}\u0001${option.code}`} id={optionId(index)} role="option" aria-selected={index === active}>
              <button
                type="button"
                tabIndex={-1}
                // يسبق blur الحقل، فلا تُغلق القائمة قبل الاختيار
                onMouseDown={(e) => { e.preventDefault(); onPick(option); }}
                className={`flex min-h-11 w-full items-center gap-x-3 px-3 py-1 text-start text-sm lg:min-h-9 ${index === active ? 'bg-[#F1EDFA]' : 'hover:bg-[#F8F8FA]'}`}
              >
                <span className="min-w-0 flex-1 break-words">
                  <bdi className="font-bold text-[#242333]">{option.materialName}</bdi>{' '}
                  {option.code ? <bdi dir="ltr" className="font-bold text-[#54349A]">{option.code}</bdi> : <span className="text-[#68657A]">{t('main.noMaterialCode')}</span>}
                </span>
                <bdi className="shrink-0 text-end text-xs tabular-nums text-[#68657A]">
                  {[
                    t('main.suggestionRolls', { count: option.rollCount }),
                    option.meterRollCount > 0 && t('main.suggestionMeters', { value: option.totalMeters.toFixed(2) }),
                    option.kgRollCount > 0 && t('main.suggestionKg', { value: option.totalKg.toFixed(2) }),
                  ].filter(Boolean).join(' · ')}
                </bdi>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};
