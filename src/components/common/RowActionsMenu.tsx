import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import { MoreHorizontal } from 'lucide-react';

export interface RowActionItem {
  key: string;
  label: string;
  icon?: React.ComponentType<{ className?: string }>;
  to?: string;
  onClick?: () => void;
  danger?: boolean;
  disabled?: boolean;
  testId?: string;
}

/** قائمة إجراءات ثانوية هادئة (⋯) تُرسم عبر portal لتجنّب القصّ داخل الجداول وتُغلق بـ Escape أو النقر خارجاً. */
export const RowActionsMenu: React.FC<{
  items: RowActionItem[];
  ariaLabel?: string;
  testId?: string;
  /** زر بعنوان ظاهر بدل ⋯ (قائمة رئيسية أعلى الصفحة، بعناصر أكبر للمس). */
  label?: React.ReactNode;
  /** زر بعنوان لكنه ثانوي (إطار بلا تعبئة) بجانب إجراء أساسي. */
  secondary?: boolean;
  /** شكل خاص للزر، كأيقونة في رأس البرنامج. */
  triggerClassName?: string;
  /** سطر تعريفي أعلى القائمة. */
  header?: React.ReactNode;
}> = ({ items, ariaLabel = 'المزيد من الإجراءات', testId, label, header, secondary, triggerClassName }) => {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const visibleItems = items.filter(Boolean);

  useEffect(() => {
    if (!open) return;
    let placedAt = { top: 0, left: 0 };
    const place = () => {
      const el = triggerRef.current;
      if (!el) return;
      const r = el.getBoundingClientRect();
      placedAt = { top: r.top, left: r.left };
      const menuWidth = label ? 248 : 208;
      const left = Math.max(8, Math.min(r.left, window.innerWidth - menuWidth - 8));
      const estHeight = Math.min(label ? 420 : 320, visibleItems.length * (label ? 46 : 36) + 16 + (header ? 52 : 0));
      const top =
        r.bottom + estHeight > window.innerHeight - 8 && r.top > estHeight
          ? Math.max(8, r.top - estHeight - 6)
          : r.bottom + 6;
      setPos({ top, left });
    };
    place();
    const onDoc = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    const close = () => setOpen(false);
    // حدث تمرير متأخر من قبل الضغطة لا يحرّك الزر، فلا يغلق القائمة التي فُتحت للتو
    const onScroll = () => {
      const r = triggerRef.current?.getBoundingClientRect();
      if (!r || Math.abs(r.top - placedAt.top) > 2 || Math.abs(r.left - placedAt.left) > 2) close();
    };
    document.addEventListener('mousedown', onDoc);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('mousedown', onDoc);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
    };
  }, [open, visibleItems.length]);

  if (visibleItems.length === 0) return null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        data-testid={testId || 'row-actions-trigger'}
        aria-label={ariaLabel}
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        className={triggerClassName ?? (label && secondary ? 'inline-flex min-h-11 min-w-11 items-center justify-center gap-2 whitespace-nowrap rounded-[9px] border border-[#E5E3EB] bg-white px-3 text-sm font-bold text-[#4C495E] transition hover:bg-[#F4F1FA] hover:text-[#54349A]' : label ? 'inline-flex min-h-11 items-center gap-2 whitespace-nowrap rounded-[9px] bg-[#54349A] px-4 text-sm font-bold text-white transition hover:bg-[#462A84]' : `inline-flex h-8 w-8 items-center justify-center rounded-[8px] border transition ${
          open
            ? 'border-[#D9CEF0] bg-[#F4F1FA] text-[#54349A]'
            : 'border-[#E5E3EB] bg-white text-[#68657A] hover:bg-[#F4F3F8] hover:text-[#242333]'
        }`)}
      >
        {label ?? <MoreHorizontal className="h-4 w-4" />}
      </button>

      {open && pos && createPortal(
        <div
          ref={menuRef}
          role="dialog"
          aria-modal="true"
          aria-label={ariaLabel}
          data-testid="row-actions-menu"
          style={{ position: 'fixed', top: pos.top, left: pos.left, width: label ? 248 : 208, zIndex: 1250 }}
          className="rounded-[11px] border border-[#E5E3EB] bg-white p-1.5 shadow-xl"
        >
          {header && <div className="mb-1 break-words border-b border-[#E5E3EB] px-2.5 pb-2 pt-1 text-xs text-[#68657A]">{header}</div>}
          {visibleItems.map((item) => {
            const Icon = item.icon;
            const cls = `flex w-full items-center gap-2 rounded-[8px] px-2.5 text-start font-semibold transition ${label ? 'min-h-11 text-sm' : 'py-2 text-xs'} ${
              item.disabled
                ? 'cursor-not-allowed opacity-45'
                : item.danger
                  ? 'text-rose-700 hover:bg-rose-50'
                  : 'text-[#242333] hover:bg-[#F4F1FA] hover:text-[#54349A]'
            }`;
            if (item.to && !item.disabled) {
              return (
                <Link
                  key={item.key}
                  to={item.to}
                  data-testid={item.testId}
                  onClick={() => setOpen(false)}
                  className={cls}
                >
                  {Icon && <Icon className="h-3.5 w-3.5 shrink-0" />}
                  <span className="truncate">{item.label}</span>
                </Link>
              );
            }
            return (
              <button
                key={item.key}
                type="button"
                disabled={item.disabled}
                data-testid={item.testId}
                onClick={() => {
                  setOpen(false);
                  item.onClick?.();
                }}
                className={cls}
              >
                {Icon && <Icon className="h-3.5 w-3.5 shrink-0" />}
                <span className="truncate">{item.label}</span>
              </button>
            );
          })}
        </div>,
        document.body
      )}
    </>
  );
};
