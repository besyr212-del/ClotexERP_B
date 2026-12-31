import React from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Link } from 'react-router-dom';
import { Calculator, ExternalLink, History, Info, Loader2, Lock } from 'lucide-react';
import { ClotexModal } from './ClotexModal';
import { fmtDateTime } from '../../lib/dateFormat';

export interface NumberExplainBreakdownItem {
  label: string;
  value: string;
  note?: string;
  /** عند true تُحجب هذه القيمة عن المستخدمين غير المخوّلين برؤية التكلفة/الهامش. */
  sensitive?: boolean;
  emphasis?: 'default' | 'positive' | 'warning' | 'accent';
}

export interface NumberExplainMovementItem {
  id: string;
  date: string;
  typeLabel: string;
  deltaLabel: string;
  refNo?: string | null;
  note?: string | null;
}

export interface NumberExplainModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: string;
  valueLabel: string;
  formattedValue: string;
  unitLabel?: string;
  scopeLabel?: string;
  sourceLabel: string;
  formula: string;
  breakdown?: NumberExplainBreakdownItem[];
  movements?: NumberExplainMovementItem[];
  showMovementsSection?: boolean;
  loadingMovements?: boolean;
  movementsError?: string | null;
  /** هل يُسمح للمستخدم برؤية تفاصيل التكلفة والهامش؟ */
  canSeeCost: boolean;
  actionLink?: { to: string; label: string };
  testId?: string;
}

/** اسم حركة التوب بلغة الواجهة؛ النوع غير المعروف يظهر برمزه. */
export function rollMovementTypeLabel(t: TFunction<'inventory'>, type: string | null | undefined): string {
  const key = String(type ?? '').trim().toUpperCase();
  return key ? t(`moveType.${key}`, { defaultValue: key }) : t('moveType.DEFAULT');
}

const VALUE_TONE_CLASS: Record<NonNullable<NumberExplainBreakdownItem['emphasis']>, string> = {
  default: 'text-[#242333]',
  positive: 'text-emerald-700',
  warning: 'text-amber-800',
  accent: 'text-[#54349A]',
};

/**
 * نافذة «تفسير الرقم» للقراءة السريعة — تعيد استخدام ClotexModal الموحّدة.
 * تعرض مصدر الرصيد/المتاح والمعادلة والوحدات والحركات دون مغادرة الجدول،
 * وتحجب البنود الحساسة (التكلفة/الهامش) تلقائياً عن غير المخوّلين.
 */
export const NumberExplainModal: React.FC<NumberExplainModalProps> = ({
  open,
  onClose,
  title,
  subtitle,
  valueLabel,
  formattedValue,
  unitLabel,
  scopeLabel,
  sourceLabel,
  formula,
  breakdown = [],
  movements = [],
  showMovementsSection = false,
  loadingMovements = false,
  movementsError = null,
  canSeeCost,
  actionLink,
  testId = 'number-explain-modal',
}) => {
  const { t } = useTranslation('inventory');
  if (!open) return null;

  const hasHiddenSensitive = !canSeeCost && breakdown.some((b) => b.sensitive);
  const visibleBreakdown = canSeeCost ? breakdown : breakdown.filter((b) => !b.sensitive);

  return (
    <ClotexModal
      title={title}
      onClose={onClose}
      maxWidth="max-w-xl"
      testId={testId}
      footer={
        <>
          <button
            type="button"
            onClick={onClose}
            className="rounded-xl border border-[#E5E3EB] bg-white px-4 py-2 text-sm font-bold text-[#242333] hover:bg-[#F8F8FA]"
          >
            {t('explain.close')}
          </button>
          {actionLink && (
            <Link
              to={actionLink.to}
              onClick={onClose}
              className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-[#54349A] px-4 py-2 text-sm font-bold text-white hover:bg-[#462984]"
            >
              <span>{actionLink.label}</span>
              <ExternalLink className="h-4 w-4" />
            </Link>
          )}
        </>
      }
    >
      <div className="space-y-4 text-start">
        {/* Highlight card */}
        <div className="rounded-2xl border border-[#E5E3EB] bg-[#F8F8FA] p-4">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <p className="text-xs font-semibold text-[#68657A]">{valueLabel}</p>
              {subtitle && <p className="mt-0.5 text-xs text-[#68657A]">{subtitle}</p>}
            </div>
            {scopeLabel && (
              <span className="rounded-full border border-[#D9CEF0] bg-[#F4F1FA] px-2.5 py-0.5 text-[11px] font-bold text-[#54349A]">
                {scopeLabel}
              </span>
            )}
          </div>
          <div className="mt-2 flex flex-wrap items-baseline gap-2">
            <span className="text-2xl font-black text-[#242333] tabular-nums" dir={/[أ-ي]/.test(formattedValue) ? 'rtl' : 'ltr'}>
              {formattedValue}
            </span>
            {unitLabel && <span className="text-sm font-bold text-[#68657A]">{unitLabel}</span>}
          </div>
        </div>

        {/* Source & Formula */}
        <div className="space-y-2 rounded-xl border border-[#E5E3EB] bg-white p-3.5">
          <div className="flex items-center gap-1.5 text-xs font-bold text-[#54349A]">
            <Info className="h-4 w-4 shrink-0" />
            <span>{t('explain.source')}</span>
          </div>
          <p className="text-sm font-medium leading-6 text-[#242333]">{sourceLabel}</p>
          <div className="mt-2 rounded-lg border border-[#EFEDF4] bg-[#F8F8FA] px-3 py-2">
            <div className="flex items-center gap-1.5 text-[11px] font-bold text-[#68657A]">
              <Calculator className="h-3.5 w-3.5 text-[#54349A]" />
              <span>{t('explain.formula')}</span>
            </div>
            <p className="mt-1 font-mono text-xs font-bold text-[#242333] leading-6">{formula}</p>
          </div>
        </div>

        {/* Breakdown rows */}
        {visibleBreakdown.length > 0 && (
          <div className="overflow-hidden rounded-xl border border-[#E5E3EB] bg-white">
            <div className="border-b border-[#EFEDF4] bg-[#F8F8FA] px-3.5 py-2 text-xs font-bold text-[#242333]">
              {t('explain.parts')}
            </div>
            <dl className="divide-y divide-[#EFEDF4]">
              {visibleBreakdown.map((item, idx) => (
                <div key={`${item.label}-${idx}`} className="flex items-start justify-between gap-3 px-3.5 py-2.5 text-sm">
                  <div className="min-w-0">
                    <dt className="font-semibold text-[#4C495E]">{item.label}</dt>
                    {item.note && <p className="mt-0.5 text-[11px] text-[#68657A]">{item.note}</p>}
                  </div>
                  <dd
                    className={`shrink-0 font-bold tabular-nums ${VALUE_TONE_CLASS[item.emphasis ?? 'default']}`}
                    dir={/[أ-ي]/.test(item.value) ? 'rtl' : 'ltr'}
                  >
                    {item.value}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        )}

        {/* Cost redaction notice for non-authorized roles */}
        {hasHiddenSensitive && (
          <div
            data-testid="explain-cost-redacted-note"
            className="flex items-center gap-2 rounded-xl border border-[#E5E3EB] bg-[#F8F8FA] px-3.5 py-2.5 text-xs font-medium text-[#68657A]"
          >
            <Lock className="h-4 w-4 shrink-0 text-[#68657A]" />
            <span>{t('explain.costHidden')}</span>
          </div>
        )}

        {/* Movements */}
        {showMovementsSection && (
          <div className="overflow-hidden rounded-xl border border-[#E5E3EB] bg-white">
            <div className="flex items-center justify-between border-b border-[#EFEDF4] bg-[#F8F8FA] px-3.5 py-2">
              <span className="inline-flex items-center gap-1.5 text-xs font-bold text-[#242333]">
                <History className="h-3.5 w-3.5 text-[#54349A]" />
                <span>{t('explain.moves')}</span>
              </span>
              {!loadingMovements && (
                <span className="text-[11px] font-semibold text-[#68657A] tabular-nums">
                  {t('explain.moveCount', { n: movements.length })}
                </span>
              )}
            </div>
            {loadingMovements ? (
              <div className="flex items-center justify-center gap-2 py-6 text-xs text-[#68657A]">
                <Loader2 className="h-4 w-4 animate-spin text-[#54349A]" />
                <span>{t('explain.loading')}</span>
              </div>
            ) : movementsError ? (
              <div className="px-3.5 py-4 text-xs font-bold text-rose-700">{movementsError}</div>
            ) : movements.length === 0 ? (
              <div className="px-3.5 py-5 text-center text-xs text-[#68657A]">
                {t('explain.noMoves')}
              </div>
            ) : (
              <ul className="max-h-56 divide-y divide-[#EFEDF4] overflow-y-auto">
                {movements.map((mv) => (
                  <li key={mv.id} className="flex items-start justify-between gap-3 px-3.5 py-2.5 text-xs">
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-bold text-[#242333]">{mv.typeLabel}</span>
                        {mv.refNo && (
                          <span className="rounded bg-[#F4F1FA] px-1.5 py-0.5 font-mono text-[10px] font-bold text-[#54349A]">
                            {mv.refNo}
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-[#68657A]">{fmtDateTime(mv.date)}</p>
                      {mv.note && <p className="text-[11px] text-[#4C495E]">{mv.note}</p>}
                    </div>
                    <span className="shrink-0 font-mono text-xs font-bold text-[#242333] tabular-nums" dir={/[أ-ي]/.test(mv.deltaLabel) ? 'rtl' : 'ltr'}>
                      {mv.deltaLabel}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>
    </ClotexModal>
  );
};
