import { useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';

/**
 * مجموع الأتواب والأمتار والأوزان المُدخلة في الجلسة الحالية.
 * - افتراضياً (permanent=false) يُخفى عندما تكون الجلسة فارغة للحفاظ على توافق الشاشات القديمة.
 * - عند permanent=true (بوابة الإدخال الموحدة IN) يبقى ظاهراً ومستقلاً دائماً مع فصل وحدة البيع (م / كغ) عن الوزن الفعلي وGSM.
 * - يدعم الطيّ والتوسيع (collapsible) لاختصار المساحة خصوصاً على الموبايل دون فقدان أي رقم.
 */
export interface EntryTotalsProps {
  rolls: number;
  meters: number;
  kg: number;
  label?: string;
  permanent?: boolean;
  collapsible?: boolean;
  defaultExpanded?: boolean;
  meterRolls?: number;
  kgRolls?: number;
  actualKg?: number;
  /** ملاحظة أو نطاق GSM للعرض المعلوماتي المنفصل عن وحدة البيع. */
  gsmNote?: string;
  className?: string;
}

export function EntryTotals({
  rolls,
  meters,
  kg,
  label = 'مجموع ما أُدخل',
  permanent = false,
  collapsible = false,
  defaultExpanded = true,
  meterRolls,
  kgRolls,
  actualKg,
  gsmNote,
  className = '',
}: EntryTotalsProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  if (!permanent && rolls <= 0) return null;
  const f = (n: number, digits = 2) =>
    Number.isFinite(n)
      ? n.toLocaleString('en-US', { minimumFractionDigits: digits === 0 ? 0 : 2, maximumFractionDigits: digits })
      : '0';

  if (!permanent) {
    return (
      <div
        data-testid="entry-totals"
        dir="rtl"
        className={`flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-2 text-sm font-bold text-[#242333] tabular-nums ${className}`}
      >
        <span className="text-[#54349A]">{label}:</span>
        <span>
          <bdi dir="ltr">{f(rolls, 0)}</bdi> توب
        </span>
        <span>
          <bdi dir="ltr">{f(meters)}</bdi> متر
        </span>
        <span>
          <bdi dir="ltr">{f(kg)}</bdi> كغ
        </span>
      </div>
    );
  }

  const displayActualKg = actualKg ?? kg;
  const kgDisplayVal = typeof kgRolls === 'number' ? kg : 0;

  return (
    <div
      data-testid="entry-totals"
      data-permanent="1"
      data-expanded={expanded ? '1' : '0'}
      dir="rtl"
      className={`rounded-xl border border-[#E5E3EB] bg-white px-3.5 py-2.5 shadow-xs ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 min-w-0">
          <span className="inline-flex items-center gap-1.5 text-xs font-bold text-[#242333]">
            <span className="inline-block h-2 w-2 rounded-full bg-[#54349A] shrink-0" aria-hidden="true" />
            <span>{label}</span>
          </span>

          {!expanded ? (
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] font-bold text-slate-600 tabular-nums">
              <span>
                <bdi dir="ltr" className="text-[#242333]">{f(rolls, 0)}</bdi> توب
              </span>
              <span className="text-slate-300">·</span>
              <span className="text-[#54349A]">
                <bdi dir="ltr">{f(meters)}</bdi> م
              </span>
              <span className="text-slate-300">·</span>
              <span className="text-emerald-700">
                <bdi dir="ltr">{f(kgDisplayVal)}</bdi> كغ
              </span>
              <span className="text-slate-300">·</span>
              <span className="text-slate-600">
                فعلي: <bdi dir="ltr" className="text-[#242333]">{f(displayActualKg)}</bdi> كغ
              </span>
            </span>
          ) : (
            rolls === 0 && (
              <span className="rounded-md bg-[#F8F8FA] border border-[#E5E3EB] px-2 py-0.5 text-[11px] font-medium text-slate-500">
                جاهز لاستقبال الأتواب
              </span>
            )
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {expanded && gsmNote && (
            <span className="hidden sm:inline text-[11px] font-medium text-slate-500 tabular-nums">
              GSM معلوماتي: <bdi dir="ltr" className="font-semibold text-[#242333]">{gsmNote}</bdi>
            </span>
          )}
          {collapsible && (
            <button
              type="button"
              data-testid="toggle-entry-totals"
              aria-expanded={expanded}
              onClick={() => setExpanded((v) => !v)}
              className="inline-flex items-center gap-1 rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-2 py-1 text-[11px] font-bold text-[#54349A] hover:bg-[#54349A]/[0.06] transition"
            >
              <span>{expanded ? 'طيّ' : 'تفاصيل'}</span>
              {expanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="mt-2.5 space-y-2">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <div className="rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-1.5">
              <div className="text-[11px] font-medium text-slate-500">إجمالي الأتواب</div>
              <div className="mt-0.5 text-sm sm:text-base font-black text-[#242333] tabular-nums">
                <bdi dir="ltr">{f(rolls, 0)}</bdi> <span className="text-xs font-semibold text-slate-500">توب</span>
              </div>
            </div>

            <div className="rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-1.5">
              <div className="flex items-center justify-between gap-1 text-[11px] font-medium text-slate-500">
                <span>بوحدة المتر</span>
                {typeof meterRolls === 'number' && (
                  <span className="rounded bg-white border border-[#E5E3EB] px-1.5 text-[10px] font-bold text-[#54349A] tabular-nums">
                    <bdi dir="ltr">{meterRolls}</bdi>
                  </span>
                )}
              </div>
              <div className="mt-0.5 text-sm sm:text-base font-black text-[#54349A] tabular-nums">
                <bdi dir="ltr">{f(meters)}</bdi> <span className="text-xs font-semibold text-slate-500">م</span>
              </div>
            </div>

            <div className="rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-1.5">
              <div className="flex items-center justify-between gap-1 text-[11px] font-medium text-slate-500">
                <span>بوحدة الكيلو</span>
                {typeof kgRolls === 'number' && (
                  <span className="rounded bg-white border border-[#E5E3EB] px-1.5 text-[10px] font-bold text-emerald-700 tabular-nums">
                    <bdi dir="ltr">{kgRolls}</bdi>
                  </span>
                )}
              </div>
              <div className="mt-0.5 text-sm sm:text-base font-black text-emerald-700 tabular-nums">
                <bdi dir="ltr">{f(kgDisplayVal)}</bdi>{' '}
                <span className="text-xs font-semibold text-slate-500">كغ</span>
              </div>
            </div>

            <div className="rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-1.5">
              <div className="text-[11px] font-medium text-slate-500">الوزن الفعلي (مستقل)</div>
              <div className="mt-0.5 text-sm sm:text-base font-black text-[#242333] tabular-nums">
                <bdi dir="ltr">{f(displayActualKg)}</bdi> <span className="text-xs font-semibold text-slate-500">كغ</span>
              </div>
            </div>
          </div>

          {gsmNote && (
            <div className="sm:hidden text-[11px] font-medium text-slate-500 tabular-nums">
              GSM معلوماتي: <bdi dir="ltr" className="font-semibold text-[#242333]">{gsmNote}</bdi>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
