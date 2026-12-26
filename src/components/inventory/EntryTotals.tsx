/**
 * مجموع الأتواب والأمتار والأوزان المُدخلة في الجلسة الحالية.
 * - افتراضياً (permanent=false) يُخفى عندما تكون الجلسة فارغة للحفاظ على توافق الشاشات القديمة.
 * - عند permanent=true (بوابة الإدخال الموحدة IN) يبقى ظاهراً ومستقلاً دائماً مع فصل وحدة البيع (م / كغ) عن الوزن الفعلي وGSM.
 */
export interface EntryTotalsProps {
  rolls: number;
  meters: number;
  kg: number;
  label?: string;
  permanent?: boolean;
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
  meterRolls,
  kgRolls,
  actualKg,
  gsmNote,
  className = '',
}: EntryTotalsProps) {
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

  return (
    <div
      data-testid="entry-totals"
      data-permanent="1"
      dir="rtl"
      className={`rounded-xl border border-[#E5E3EB] bg-white px-4 py-3 shadow-xs ${className}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 mb-2.5">
        <div className="flex items-center gap-2">
          <span className="inline-block h-2 w-2 rounded-full bg-[#54349A]" aria-hidden="true" />
          <span className="text-xs font-bold text-[#242333]">{label}</span>
          {rolls === 0 && (
            <span className="rounded-md bg-[#F8F8FA] border border-[#E5E3EB] px-2 py-0.5 text-[11px] font-medium text-slate-500">
              جاهز لاستقبال الأتواب
            </span>
          )}
        </div>
        {gsmNote && (
          <span className="text-[11px] font-medium text-slate-500 tabular-nums">
            GSM معلوماتي: <bdi dir="ltr" className="font-semibold text-[#242333]">{gsmNote}</bdi>
          </span>
        )}
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
        <div className="rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-2">
          <div className="text-[11px] font-medium text-slate-500">إجمالي الأتواب</div>
          <div className="mt-0.5 text-base font-black text-[#242333] tabular-nums">
            <bdi dir="ltr">{f(rolls, 0)}</bdi> <span className="text-xs font-semibold text-slate-500">توب</span>
          </div>
        </div>

        <div className="rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-2">
          <div className="flex items-center justify-between gap-1 text-[11px] font-medium text-slate-500">
            <span>بوحدة المتر</span>
            {typeof meterRolls === 'number' && (
              <span className="rounded bg-white border border-[#E5E3EB] px-1.5 text-[10px] font-bold text-[#54349A] tabular-nums">
                <bdi dir="ltr">{meterRolls}</bdi>
              </span>
            )}
          </div>
          <div className="mt-0.5 text-base font-black text-[#54349A] tabular-nums">
            <bdi dir="ltr">{f(meters)}</bdi> <span className="text-xs font-semibold text-slate-500">م</span>
          </div>
        </div>

        <div className="rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-2">
          <div className="flex items-center justify-between gap-1 text-[11px] font-medium text-slate-500">
            <span>بوحدة الكيلو</span>
            {typeof kgRolls === 'number' && (
              <span className="rounded bg-white border border-[#E5E3EB] px-1.5 text-[10px] font-bold text-emerald-700 tabular-nums">
                <bdi dir="ltr">{kgRolls}</bdi>
              </span>
            )}
          </div>
          <div className="mt-0.5 text-base font-black text-emerald-700 tabular-nums">
            <bdi dir="ltr">{f(typeof kgRolls === 'number' ? kg : 0)}</bdi>{' '}
            <span className="text-xs font-semibold text-slate-500">كغ</span>
          </div>
        </div>

        <div className="rounded-lg border border-[#E5E3EB] bg-[#F8F8FA] px-3 py-2">
          <div className="text-[11px] font-medium text-slate-500">الوزن الفعلي (مستقل)</div>
          <div className="mt-0.5 text-base font-black text-[#242333] tabular-nums">
            <bdi dir="ltr">{f(displayActualKg)}</bdi> <span className="text-xs font-semibold text-slate-500">كغ</span>
          </div>
        </div>
      </div>
    </div>
  );
}
