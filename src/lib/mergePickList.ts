type Row = { id: string };

/**
 * القائمة الجديدة، ومعها كل صف مختار اختفى منها (عُطّل مثلاً): يبقى الاختيار ظاهراً كما كتبه الموظف ولا يُستبدل بغيره.
 * `gone` هو ما اختفى الآن، ليُنبَّه إليه.
 */
export function mergePickList<T extends Row>(previous: T[], fresh: T[], selectedIds: string[]): { rows: T[]; gone: T[] } {
  const known = new Set(fresh.map((r) => r.id));
  const picked = new Set(selectedIds.filter(Boolean));
  const gone = previous.filter((r) => picked.has(r.id) && !known.has(r.id));
  return { rows: gone.length ? [...fresh, ...gone] : fresh, gone };
}
