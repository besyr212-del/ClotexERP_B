import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Info, X } from 'lucide-react';

export interface PartyScreenHeaderProps {
  title: string;
  subtitle?: string;
  badges?: React.ReactNode;
  infoTitle?: string;
  infoBody?: React.ReactNode;
  infoButtonTestId?: string;
  actions?: React.ReactNode;
}

export const PartyScreenHeader: React.FC<PartyScreenHeaderProps> = ({
  title,
  subtitle,
  badges,
  infoTitle,
  infoBody,
  infoButtonTestId = 'screen-info-btn',
  actions,
}) => {
  const { t } = useTranslation('partyBalances');
  const [infoOpen, setInfoOpen] = useState(false);
  const popRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!infoOpen) return;
    const onDown = (e: MouseEvent) => {
      if (popRef.current && !popRef.current.contains(e.target as Node)) {
        setInfoOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setInfoOpen(false);
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey, true);
    };
  }, [infoOpen]);

  return (
    <div className="flex flex-wrap items-start justify-between gap-3 rounded-2xl border border-slate-200/80 bg-white px-4 py-3.5 shadow-sm">
      <div className="min-w-0 flex-1 basis-[14rem] space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <h1 className="text-xl font-black tracking-tight text-slate-900 sm:text-2xl">{title}</h1>
          {badges}
          {infoBody && (
            <div className="relative inline-flex" ref={popRef}>
              <button
                type="button"
                data-testid={infoButtonTestId}
                onClick={() => setInfoOpen((v) => !v)}
                title={infoTitle ?? t('kit.info')}
                aria-label={infoTitle ?? t('kit.info')}
                aria-expanded={infoOpen}
                className={`inline-flex h-7 w-7 items-center justify-center rounded-full border text-xs font-bold transition ${
                  infoOpen
                    ? 'border-[#54349A] bg-[#54349A] text-white'
                    : 'border-slate-200 bg-slate-50 text-slate-600 hover:border-[#54349A]/40 hover:bg-[#54349A]/10 hover:text-[#54349A]'
                }`}
              >
                <Info className="h-3.5 w-3.5" />
              </button>
              {infoOpen && (
                <div
                  role="dialog"
                  aria-label={infoTitle ?? t('kit.info')}
                  className="fixed inset-x-3 top-20 z-[1150] rounded-2xl border border-[#54349A]/20 bg-white p-4 text-xs leading-relaxed text-slate-700 shadow-2xl sm:absolute sm:inset-x-auto sm:start-0 sm:top-9 sm:w-96"
                >
                  <div className="mb-2 flex items-center justify-between gap-2 border-b border-slate-100 pb-2">
                    <span className="font-black text-[#54349A]">{infoTitle ?? t('kit.infoTitle')}</span>
                    <button
                      type="button"
                      onClick={() => setInfoOpen(false)}
                      aria-label={t('close')}
                      className="rounded-md p-0.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                  <div className="space-y-1.5 text-slate-600">{infoBody}</div>
                </div>
              )}
            </div>
          )}
        </div>
        {subtitle && <p className="text-xs leading-relaxed text-slate-500 sm:text-sm">{subtitle}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">{actions}</div>}
    </div>
  );
};
