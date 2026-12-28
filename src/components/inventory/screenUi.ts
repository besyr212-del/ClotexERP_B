/** أصناف العرض المشتركة لشاشات القص والفحص: بطاقة، زر أساسي، زر ثانوي. */
export const CARD = 'rounded-xl border border-[#E5E3EB] bg-white p-3.5';
export const PRIMARY = 'inline-flex min-h-11 items-center justify-center gap-1.5 rounded-[9px] bg-[#54349A] px-4 text-sm font-bold text-white transition hover:bg-[#462A84] disabled:opacity-50';
export const SECONDARY = 'inline-flex min-h-11 items-center justify-center gap-1.5 rounded-[9px] border border-[#E5E3EB] bg-white px-3.5 text-sm font-bold text-[#242333] transition hover:bg-[#F8F8FA] disabled:opacity-50';
export const H3 = 'text-[17px] font-bold text-[#242333]';
export const messageOf = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
