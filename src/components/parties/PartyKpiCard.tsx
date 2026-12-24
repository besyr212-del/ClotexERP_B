import React from 'react';

export type KpiTone = 'neutral' | 'debit' | 'credit' | 'net' | 'pending' | 'danger' | 'purple';

export interface PartyKpiCardProps {
  testId?: string;
  label: string;
  value: React.ReactNode;
  hint?: string;
  tone?: KpiTone;
  active?: boolean;
  onClick?: () => void;
  icon?: React.ReactNode;
  compact?: boolean;
}

const TONE_MAP: Record<KpiTone, { base: string; active: string; label: string; value: string; dot: string }> = {
  neutral: {
    base: 'border-slate-200/90 bg-white hover:border-slate-300',
    active: 'border-[#4C3890] bg-[#f4f1fb] ring-2 ring-[#4C3890]/25',
    label: 'text-slate-500',
    value: 'text-slate-900',
    dot: 'bg-[#4C3890]',
  },
  debit: {
    base: 'border-rose-200/90 bg-rose-50/45 hover:border-rose-300',
    active: 'border-rose-600 bg-rose-50 ring-2 ring-rose-500/25',
    label: 'text-rose-700',
    value: 'text-rose-800',
    dot: 'bg-rose-600',
  },
  credit: {
    base: 'border-emerald-200/90 bg-emerald-50/45 hover:border-emerald-300',
    active: 'border-emerald-600 bg-emerald-50 ring-2 ring-emerald-500/25',
    label: 'text-emerald-700',
    value: 'text-emerald-800',
    dot: 'bg-emerald-600',
  },
  net: {
    base: 'border-[#4C3890]/30 bg-[#f6f3fc] hover:border-[#4C3890]/55',
    active: 'border-[#4C3890] bg-[#ede8f9] ring-2 ring-[#4C3890]/30',
    label: 'text-[#4C3890]',
    value: 'text-[#392870]',
    dot: 'bg-[#4C3890]',
  },
  purple: {
    base: 'border-purple-200/90 bg-purple-50/50 hover:border-purple-300',
    active: 'border-[#4C3890] bg-purple-100/70 ring-2 ring-[#4C3890]/25',
    label: 'text-[#4C3890]',
    value: 'text-[#392870]',
    dot: 'bg-[#4C3890]',
  },
  pending: {
    base: 'border-amber-200/90 bg-amber-50/55 hover:border-amber-300',
    active: 'border-amber-600 bg-amber-50 ring-2 ring-amber-500/25',
    label: 'text-amber-800',
    value: 'text-amber-900',
    dot: 'bg-amber-600',
  },
  danger: {
    base: 'border-red-200/90 bg-red-50/55 hover:border-red-300',
    active: 'border-red-600 bg-red-50 ring-2 ring-red-500/25',
    label: 'text-red-700',
    value: 'text-red-800',
    dot: 'bg-red-600',
  },
};

export const PartyKpiCard: React.FC<PartyKpiCardProps> = ({
  testId,
  label,
  value,
  hint,
  tone = 'neutral',
  active = false,
  onClick,
  icon,
  compact = false,
}) => {
  const cls = TONE_MAP[tone] ?? TONE_MAP.neutral;
  const interactive = Boolean(onClick);
  const common = `group relative flex flex-col justify-between rounded-xl border text-right shadow-sm transition-all ${
    compact ? 'px-3 py-2' : 'px-3.5 py-2.5'
  } ${active ? cls.active : cls.base} ${interactive ? 'cursor-pointer active:scale-[0.99]' : ''}`;

  const inner = (
    <>
      <div className="flex items-start justify-between gap-1.5">
        <span className={`text-[11px] font-bold leading-snug ${cls.label}`}>{label}</span>
        <div className="flex shrink-0 items-center gap-1">
          {active && <span className={`h-2 w-2 rounded-full ${cls.dot}`} aria-hidden="true" />}
          {icon && <span className={`${cls.label} opacity-75`}>{icon}</span>}
        </div>
      </div>
      <div
        className={`mt-1 font-mono font-black tracking-tight tabular-nums ${compact ? 'text-base sm:text-lg' : 'text-lg sm:text-xl'} ${cls.value}`}
        dir="ltr"
        style={{ textAlign: 'right' }}
      >
        {value}
      </div>
      {hint && <div className="mt-0.5 text-[10px] font-medium text-slate-500">{hint}</div>}
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        data-testid={testId}
        aria-pressed={active}
        onClick={onClick}
        className={common}
      >
        {inner}
      </button>
    );
  }

  return (
    <div data-testid={testId} className={common}>
      {inner}
    </div>
  );
};
