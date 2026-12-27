import { useId, useMemo, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Search } from 'lucide-react';
import type { ApiCategory } from '../../lib/api/fabricCategoriesApi';
import { searchMaterials, type MaterialMatch } from '../../lib/inventory/materialSearch';
import { selectOnFocus } from '../../lib/selectOnFocus';
import { entryFieldClass } from '../invoices/SalesEntryLayout';

/** حقل واحد يبحث باسم الخامة أو كود الدسان، ويختار الاثنين معاً حين يطابق دساناً. */
export const MaterialSearchField = ({ id, inputRef, tree, value, linked, hasError, onType, onPick, onNext }: {
  id: string;
  inputRef: RefObject<HTMLInputElement | null>;
  tree: ApiCategory[];
  value: string;
  /** الاسم المكتوب مرتبط بخامة من الشجرة. */
  linked: boolean;
  hasError: boolean;
  onType: (value: string) => void;
  onPick: (match: MaterialMatch) => void;
  onNext: () => void;
}) => {
  const { t } = useTranslation('createItem');
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  /** كُتب شيء منذ فتح القائمة؛ دون كتابة تُعرض كل الخامات لا المطابقة للاسم المختار وحده. */
  const typed = useRef(false);
  const matches = useMemo(() => (open ? searchMaterials(tree, typed.current ? value : '', 30) : []), [open, tree, value]);

  const pick = (match: MaterialMatch) => {
    setOpen(false);
    typed.current = false;
    onPick(match);
  };

  return (
    <div className="relative">
      <Search className="pointer-events-none absolute inset-y-0 start-3 my-auto h-4 w-4 text-[#68657A]" />
      <input
        id={id}
        ref={inputRef}
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-controls={listId}
        aria-autocomplete="list"
        autoComplete="off"
        value={value}
        placeholder={t('entry.materialPlaceholder')}
        {...selectOnFocus}
        onFocus={(e) => { typed.current = false; setActive(0); setOpen(!linked); selectOnFocus.onFocus(e); }}
        onClick={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onChange={(e) => { typed.current = true; setActive(0); setOpen(true); onType(e.target.value); }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            setOpen(true);
            setActive((cur) => Math.min(Math.max(cur + (e.key === 'ArrowDown' ? 1 : -1), 0), Math.max(matches.length - 1, 0)));
          } else if (e.key === 'Enter') {
            e.preventDefault();
            if (open && matches[active]) pick(matches[active]);
            else onNext();
          } else if (e.key === 'Escape' && open) {
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
          }
        }}
        className={`${entryFieldClass(hasError)} ps-9 font-bold`}
      />
      {open && (
        <ul id={listId} role="listbox" data-testid="material-suggestions" className="absolute inset-x-0 top-full z-40 mt-1 max-h-64 overflow-auto rounded-[9px] border border-[#E5E3EB] bg-white py-1 shadow-xl">
          {matches.length === 0 && <li className="px-3 py-2 text-sm font-semibold text-[#68657A]">{t('entry.materialNoMatch')}</li>}
          {matches.map((match, index) => (
            <li key={match.design?.id ?? match.root.id} role="option" aria-selected={index === active}>
              <button
                type="button"
                tabIndex={-1}
                // يسبق blur الحقل، فلا تُغلق القائمة قبل الاختيار
                onMouseDown={(e) => { e.preventDefault(); pick(match); }}
                className={`flex min-h-11 w-full items-center gap-2 px-3 text-start text-sm lg:min-h-9 ${index === active ? 'bg-[#F1EDFA]' : 'hover:bg-[#F8F8FA]'}`}
              >
                <bdi className="font-bold text-[#242333]">{match.root.name}</bdi>
                {match.design && <bdi dir="ltr" className="font-bold text-[#54349A]">{match.design.code}</bdi>}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};
