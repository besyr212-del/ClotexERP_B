import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { formatMoney2, roundMoney2 } from '../../lib/statements/moneyRound';
import { useWorkspaceTabActive } from '../../lib/workspace/tabContext';
import type { AuthUser } from '../../lib/api/authApi';

/** قطع مشتركة لشاشتي الصناديق والشيكات ونوافذهما. عرض فقط: الأرصدة والقيود يحسبها الخادم. */

export const BTN = 'inline-flex min-h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] px-4 text-sm font-bold transition disabled:cursor-not-allowed disabled:opacity-50';
export const BTN_PRIMARY = `${BTN} bg-[#54349A] text-white hover:bg-[#462A84]`;
export const BTN_SOFT = `${BTN} border border-[#DDD3F1] bg-[#F1EDFA] text-[#54349A] hover:border-[#54349A]`;
export const BTN_PLAIN = `${BTN} border border-[#E5E3EB] bg-white text-[#242333] hover:border-[#B9A9DC]`;
export const BTN_DANGER = `${BTN} bg-rose-700 text-white hover:bg-rose-800`;
export const CARD = 'rounded-xl border border-[#E5E3EB] bg-white';
export const FIELD = 'h-[46px] w-full min-w-0 rounded-[9px] border border-[#E5E3EB] bg-white px-3 text-base text-[#242333] focus:border-[#54349A] focus:outline-none focus:ring-1 focus:ring-[#54349A]';
export const LABEL = 'mb-1 block text-[13px] font-bold text-[#68657A]';
export const LINK = 'font-bold text-[#54349A] hover:underline';

export const Money = ({ value, currency, className = '' }: { value: number | string; currency?: string; className?: string }) => (
  <bdi dir="ltr" className={`whitespace-nowrap tabular-nums ${className}`}>
    {formatMoney2(Number(value) || 0, 'en-US')}
    {currency && <span className="ms-1 text-[max(12px,0.68em)] font-semibold text-[#68657A]">{currency}</span>}
  </bdi>
);

const TONES: Record<string, string> = {
  green: 'bg-[#E3F5EB] text-[#12613C]', blue: 'bg-[#E0F2FE] text-[#075985]', amber: 'bg-[#FEF3C7] text-[#8A3D0C]',
  violet: 'bg-[#F1EDFA] text-[#54349A]', red: 'bg-[#FDE8EA] text-[#9F1C28]', gray: 'bg-[#F1F0F4] text-[#514E63]',
};
export const KIND_TONE: Record<string, string> = {
  CASH: 'green', BANK: 'blue', WALLET: 'amber', CHECKS: 'violet',
  RECEIVED: 'gray', DEPOSITED: 'blue', PAID_OUT: 'violet', CLEARED: 'green', RETURNED: 'red', CANCELLED: 'gray',
  DRAFT: 'amber', CONFIRMED: 'green', VOID: 'gray',
};
export const Tag = ({ kind, children }: { kind?: string; children: React.ReactNode }) => (
  <span className={`inline-block whitespace-nowrap rounded-md px-2 py-0.5 text-[13px] font-bold ${TONES[KIND_TONE[kind ?? ''] ?? 'gray']}`}>{children}</span>
);

export const Field = ({ label, children, className = '' }: { label: React.ReactNode; children: React.ReactNode; className?: string }) => (
  <label className={`block min-w-0 ${className}`}><span className={LABEL}>{label}</span>{children}</label>
);

/** «ماذا سيتغير»: كل سطر رصيد قبل ← بعد، بعملته وحدها. */
export interface EffectRow { key: string; label: React.ReactNode; before: number; after: number; currency: string }
export const Effects = ({ rows = [], note, testId }: { rows?: EffectRow[]; note?: React.ReactNode; testId?: string }) => {
  const { t } = useTranslation('safes');
  if (!rows.length && !note) return null;
  return (
    <div className="space-y-2 rounded-[10px] bg-[#F8F8FA] px-3.5 py-3" data-testid={testId}>
      {rows.length > 0 && <h4 className="text-[15px] font-bold text-[#242333]">{t('effect.title')}</h4>}
      {rows.map((r) => (
        <div key={r.key} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
          <span className="text-[15px]"><bdi>{r.label}</bdi></span>
          <span className="inline-flex items-baseline gap-1.5 text-[17px] font-bold">
            <Money value={roundMoney2(r.before)} /><span aria-hidden>{t('arrow')}</span><Money value={roundMoney2(r.after)} currency={r.currency} className={r.after < 0 ? 'text-rose-700' : ''} />
          </span>
        </div>
      ))}
      {note && <p className="text-sm leading-6 text-[#4C495E]">{note}</p>}
    </div>
  );
};

/** نافذة إدخال: وسط الشاشة على الكمبيوتر، وورقة سفلية على الموبايل. تعمل فوق الدرج الجانبي. */
export const FormDialog = ({ title, testId, onClose, onSubmit, submitLabel, submitTestId, danger, busy, disabled, secondary, error, wide, cancelLabel, children }: {
  title: string; testId: string; onClose: () => void; onSubmit: () => void; submitLabel: string; submitTestId?: string;
  danger?: boolean; busy?: boolean; disabled?: boolean; secondary?: { label: string; onClick: () => void; testId?: string };
  error?: string | null; wide?: boolean; cancelLabel?: string; children: React.ReactNode;
}) => {
  const { t } = useTranslation('safes');
  const panel = useRef<HTMLFormElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const tabActive = useWorkspaceTabActive();
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const target = window.matchMedia('(pointer: fine)').matches ? panel.current?.querySelector<HTMLElement>('[data-autofocus]') : null;
    (target ?? panel.current)?.focus();
  }, []);
  useEffect(() => { if (error) errorRef.current?.scrollIntoView({ block: 'nearest' }); }, [error]);
  useEffect(() => {
    if (!tabActive) return undefined;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close.current(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [tabActive]);
  return createPortal(
    <div className="fixed inset-0 z-[1250] flex items-end justify-center bg-slate-950/45 sm:items-center sm:p-4">
      <form
        ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-label={title} data-testid={testId} noValidate
        onSubmit={(e) => { e.preventDefault(); e.stopPropagation(); if (!busy && !disabled) onSubmit(); }}
        className={`flex max-h-[92dvh] w-full flex-col overflow-hidden rounded-t-2xl bg-white text-[#242333] shadow-2xl outline-none sm:rounded-[14px] ${wide ? 'sm:max-w-2xl' : 'sm:max-w-[560px]'}`}
      >
        <div className="flex items-center justify-between gap-3 border-b border-[#E5E3EB] px-4 py-2.5">
          <h3 className="min-w-0 break-words text-lg font-bold">{title}</h3>
          <button type="button" onClick={onClose} aria-label={t('close')} className="inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-[#68657A] hover:bg-[#F8F8FA]"><X className="h-5 w-5" /></button>
        </div>
        <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto p-4">
          {children}
          {error && <p ref={errorRef} role="alert" className="text-sm font-bold text-rose-700">{error}</p>}
        </div>
        <div className="flex gap-2 border-t border-[#E5E3EB] px-4 pb-[calc(12px+env(safe-area-inset-bottom))] pt-3">
          <button type="submit" disabled={busy || disabled} data-testid={submitTestId} className={`${danger ? BTN_DANGER : BTN_PRIMARY} min-h-[50px] flex-[2] text-base`}>{busy ? t('saving') : submitLabel}</button>
          {secondary && <button type="button" disabled={busy} data-testid={secondary.testId} onClick={secondary.onClick} className={`${BTN_PLAIN} min-h-[50px] flex-1`}>{secondary.label}</button>}
          <button type="button" onClick={onClose} className={`${BTN_PLAIN} min-h-[50px] flex-1`}>{cancelLabel ?? t('cancel')}</button>
        </div>
      </form>
    </div>,
    document.body,
  );
};

/** نص من نوافذ الشاشة فيه مبلغ مكتوب: رقم موجب بخانتين، أو صفر. */
export const amountOf = (text: string) => { const n = Number(text); return Number.isFinite(n) && n > 0 ? roundMoney2(n) : 0; };

/** المجاميع النقدية بنفس صلاحية مجاميع الشاشة الرئيسية (dashboard.cash_totals). */
export function canSeeCashTotals(user: Pick<AuthUser, 'role' | 'permMode' | 'permMatrix' | 'permissions'> | null): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.permMode === 'CUSTOM') return (user.permMatrix ?? []).includes('p:dashboard.cash_totals.view');
  return (user.permissions ?? []).includes('dashboard.cash_totals');
}
