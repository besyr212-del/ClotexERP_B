import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { MoreVertical } from 'lucide-react';
import i18n from '../../i18n/config';

export interface RowActionItem {
  key: string;
  label: string;
  icon?: React.ReactNode;
  onClick?: () => void;
  to?: string;
  disabled?: boolean;
  title?: string;
  tone?: 'default' | 'primary' | 'danger' | 'purple';
  testId?: string;
}

export interface RowActionsMenuProps {
  items: RowActionItem[];
  buttonTestId?: string;
  /** خانة تسبق البنود داخل القائمة (تاريخ تعتمد عليه البنود مثلاً). */
  header?: React.ReactNode;
  ariaLabel?: string;
  compact?: boolean;
  /** نص ظاهر على الزر (قائمة إجراءات الشاشة بدل قائمة الصف). */
  label?: string;
}

const TONE_CLS: Record<NonNullable<RowActionItem['tone']>, string> = {
  default: 'text-slate-700 hover:bg-slate-50 hover:text-slate-900',
  primary: 'text-emerald-700 hover:bg-emerald-50',
  danger: 'text-rose-700 hover:bg-rose-50',
  purple: 'text-[#4C3890] hover:bg-[#f4f1fb]',
};

export const RowActionsMenu: React.FC<RowActionsMenuProps> = ({
  items,
  buttonTestId,
  ariaLabel,
  compact = false,
  label,
  header,
}) => {
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  const visibleItems = items.filter((item) => Boolean(item.label));

  const reposition = () => {
    const btn = btnRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const menuWidth = menuRef.current?.offsetWidth || 204;
    const menuHeight = menuRef.current?.offsetHeight || Math.max(44, visibleItems.length * 36 + 12);
    const pad = 8;

    let top = rect.bottom + 4;
    if (top + menuHeight > window.innerHeight - pad && rect.top - menuHeight - 4 >= pad) {
      top = rect.top - menuHeight - 4;
    } else if (top + menuHeight > window.innerHeight - pad) {
      top = Math.max(pad, window.innerHeight - menuHeight - pad);
    }

    let left = rect.left;
    if (left + menuWidth > window.innerWidth - pad) {
      left = Math.max(pad, rect.right - menuWidth);
    }
    left = Math.max(pad, Math.min(left, window.innerWidth - menuWidth - pad));
    setCoords({ top, left });
  };

  useLayoutEffect(() => {
    if (!open) return;
    reposition();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, visibleItems.length]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent | TouchEvent) => {
      const target = e.target as Node;
      if (btnRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    // تمرير يحرّك الزر فقط يغلق القائمة، لا تمرير نص داخل حقل بحث عند خروج المؤشر منه
    const onScroll = (e: Event) => {
      if (e.type === 'scroll' && !(e.target as Node).contains(btnRef.current)) return;
      setOpen(false);
    };

    document.addEventListener('mousedown', onDown);
    document.addEventListener('touchstart', onDown);
    document.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('touchstart', onDown);
      document.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
    };
  }, [open]);

  if (visibleItems.length === 0) return null;

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        data-testid={buttonTestId}
        aria-label={ariaLabel ?? label ?? i18n.t('rowActions')}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition hover:border-[#4C3890]/40 hover:bg-[#f4f1fb] hover:text-[#4C3890] ${
          label ? 'min-h-11 gap-1.5 px-3.5 text-sm font-bold' : compact ? 'h-7 w-7' : 'h-10 w-10 md:h-8 md:w-8'
        }`}
      >
        <MoreVertical className="h-4 w-4" />{label}
      </button>

      {open &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            style={{ top: `${coords.top}px`, left: `${coords.left}px` }}
            className="fixed z-[1200] min-w-[196px] max-w-[260px] rounded-xl border border-slate-200 bg-white p-1.5 shadow-2xl"
          >
            {header && <div className="mb-1 border-b border-slate-100 p-2">{header}</div>}
            {visibleItems.map((item) => {
              const toneCls = TONE_CLS[item.tone ?? 'default'];
              const baseCls = `flex w-full items-center gap-2 rounded-lg px-2.5 py-2.5 text-start text-[13px] md:py-2 md:text-xs font-bold transition ${
                item.disabled ? 'cursor-not-allowed text-slate-300' : toneCls
              }`;

              if (item.to && !item.disabled) {
                return (
                  <Link
                    key={item.key}
                    to={item.to}
                    role="menuitem"
                    data-testid={item.testId}
                    title={item.title}
                    onClick={() => setOpen(false)}
                    className={baseCls}
                  >
                    {item.icon && <span className="shrink-0 opacity-85">{item.icon}</span>}
                    <span className="flex-1 truncate">{item.label}</span>
                  </Link>
                );
              }

              return (
                <button
                  key={item.key}
                  type="button"
                  role="menuitem"
                  data-testid={item.testId}
                  disabled={item.disabled}
                  title={item.title}
                  onClick={() => {
                    if (item.disabled) return;
                    setOpen(false);
                    item.onClick?.();
                  }}
                  className={baseCls}
                >
                  {item.icon && <span className="shrink-0 opacity-85">{item.icon}</span>}
                  <span className="flex-1 truncate">{item.label}</span>
                </button>
              );
            })}
          </div>,
          document.body,
        )}
    </>
  );
};
