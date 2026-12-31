import { listFabricRolls, type FabricRollDto, type FabricRollListFilters } from '../api/fabricRollsApi';

const PAGE_SIZE = 2000;
const PARALLEL = 4;

/** كل صفحات القائمة. يتوقف ويعيد null إن صار هناك طلب أحدث. */
export async function loadAllRolls(filters: FabricRollListFilters, isLatest: () => boolean): Promise<FabricRollDto[] | null> {
  const first = await listFabricRolls({ ...filters, page: 1, pageSize: PAGE_SIZE });
  const size = Math.max(1, first.pageSize || first.data.length);
  const pages = Array.from({ length: Math.max(0, Math.ceil(first.total / size) - 1) }, (_, i) => i + 2);
  const rows = [...first.data];
  for (let i = 0; i < pages.length; i += PARALLEL) {
    if (!isLatest()) return null;
    const batch = await Promise.all(pages.slice(i, i + PARALLEL).map((page) => listFabricRolls({ ...filters, page, pageSize: PAGE_SIZE })));
    rows.push(...batch.flatMap((res) => res.data));
  }
  return isLatest() ? rows : null;
}
