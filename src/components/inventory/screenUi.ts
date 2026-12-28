/** أصناف العرض المشتركة لشاشات القص والفحص: بطاقة، زر أساسي، زر ثانوي. */
export const CARD = 'rounded-xl border border-[#E5E3EB] bg-white p-3.5';
export const PRIMARY = 'inline-flex min-h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] bg-[#54349A] px-4 text-sm font-bold text-white transition hover:bg-[#462A84] disabled:opacity-50';
export const SECONDARY = 'inline-flex min-h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] border border-[#E5E3EB] bg-white px-3.5 text-sm font-bold text-[#242333] transition hover:bg-[#F8F8FA] disabled:opacity-50';
export const H3 = 'text-[17px] font-bold text-[#242333]';
export const messageOf = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);
/** إجراء نصي داخل صف: مساحة لمس كاملة بلا إطار. */
export const ICON_BUTTON = 'flex h-11 w-11 shrink-0 items-center justify-center rounded-lg text-[#68657A] hover:bg-[#F8F8FA]';
export const TABLE_HEAD = 'bg-[#F8F8FA] text-[13px] text-[#68657A] [&>th]:px-3.5 [&>th]:py-2.5 [&>th]:text-start [&>th]:font-bold';
export const TABLE_ROW = 'border-t border-[#E5E3EB] [&>td]:px-3.5 [&>td]:py-2';
