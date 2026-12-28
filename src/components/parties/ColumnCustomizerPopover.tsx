import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { createPortal } from 'react-dom';
import { Columns3, RotateCcw, X } from 'lucide-react';

export interface CustomizableColumnDef {
  key: string;
  label: string;
  locked?: boolean;
}

export interface ColumnCustomizerPopoverProps {
  columns: CustomizableColumnDef[];
  visibleKeys: string[];
  onChange: (nextKeys: string[]) => void;
  onReset: () => void;
  buttonLabel?: string;
  testId?: string;
}

export const ColumnCustomizerPopover: React.FC<ColumnCustomizerPopoverProps> = ({
  columns,
  visibleKeys,
  onChange,
  onReset,
  buttonLabel,
  testId = 'column-customizer-btn',
}) => {
  const { t } = useTranslation('partyBalances');
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);

  const visibleSet = new Set(visibleKeys);

  const position = () => {
    const btn = btnRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const width = 264;
    const height = Math.min(360, columns.length * 34 + 92);
    const pad = 10;

    let top = rect.bottom + 6;
    if (top + height > window.innerHeight - pad && rect.top - height - 6 >= pad) {
      top = rect.top - height - 6;
    } else {
      top = Math.max(pad, Math.min(top, window.innerHeight - height - pad));
    }

    let left = rect.left;
    if (left + width > window.innerWidth - pad) {
      left = rect.right - width;
    }
    left = Math.max(pad, Math.min(left, window.innerWidth - width - pad));
    setCoords({ top, left });
  };

  useLayoutEffect(() => {
    if (!open) return;
    position();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, columns.length]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (btnRef.current?.contains(target) || popRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const toggleKey = (key: string, locked?: boolean) => {
    if (locked) return;
    const nextSet = new Set(visibleSet);
    if (nextSet.has(key)) nextSet.delete(key);
    else nextSet.add(key);
    const ordered = columns.map((c) => c.key).filter((k) => nextSet.has(k));
    onChange(ordered);
  };

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        data-testid={testId}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-bold transition ${
          open
            ? 'border-[#54349A] bg-[#F1EDFA] text-[#54349A]'
            : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
        }`}
      >
        <Columns3 className="h-3.5 w-3.5 text-[#54349A]" />
        <span>{buttonLabel ?? t('kit.columns')}</span>
        <span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs text-slate-600">
          {visibleKeys.length}/{columns.length}
        </span>
      </button>

      {open &&
        createPortal(
          <div
            ref={popRef}
            role="dialog"
            aria-label={t('kit.columnsTitle')}
           
            style={{ top: `${coords.top}px`, left: `${coords.left}px` }}
            className="fixed z-[1200] w-[264px] rounded-2xl border border-slate-200 bg-white p-3 shadow-2xl"
          >
            <div className="mb-2 flex items-center justify-between border-b border-slate-100 pb-2">
              <span className="text-xs font-black text-[#54349A]">{t('kit.columnsVisible')}</span>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label={t('close')}
                className="rounded p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="max-h-60 space-y-1 overflow-y-auto pe-1">
              {columns.map((col) => {
                const checked = col.locked || visibleSet.has(col.key);
                return (
                  <label
                    key={col.key}
                    className={`flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs ${
                      col.locked ? 'cursor-not-allowed text-slate-400' : 'cursor-pointer text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    <span className="flex items-center gap-2 font-medium">
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={col.locked}
                        onChange={() => toggleKey(col.key, col.locked)}
                        className="accent-[#54349A]"
                      />
                      <span>{col.label}</span>
                    </span>
                    {col.locked && <span className="text-xs text-slate-400">{t('kit.locked')}</span>}
                  </label>
                );
              })}
            </div>
            <div className="mt-2.5 flex items-center justify-between border-t border-slate-100 pt-2">
              <button
                type="button"
                onClick={() => {
                  onReset();
                  setOpen(false);
                }}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-xs font-bold text-slate-700 hover:bg-slate-100"
              >
                <RotateCcw className="h-3 w-3" />
                {t('kit.resetDefault')}
              </button>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="rounded-lg bg-[#54349A] px-3 py-1 text-xs font-bold text-white hover:bg-[#45297F]"
              >
                {t('kit.done')}
              </button>
            </div>
          </div>,
          document.body,
        )}
    </>
  );
};
