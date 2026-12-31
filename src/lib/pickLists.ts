import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useToast } from '../components/NonBlockingToast';
import { useLiveRefresh } from './liveSync';
import { mergePickList } from './mergePickList';

type Row = { id: string };

export interface PickList<T extends Row> {
  rows: T[];
  load: () => Promise<T[]>;
  apply: (rows: T[]) => void;
  /** المختار الآن في النموذج من هذه القائمة. */
  selected?: Array<string | null | undefined>;
  label?: (row: T) => string;
}

/** يحفظ نوع كل قائمة على حدة داخل مصفوفة واحدة. */
export const pickList = <T extends Row>(list: PickList<T>): PickList<Row> => list as unknown as PickList<Row>;

/**
 * يجدّد قوائم الاختيار (صناديق، أطراف، مستودعات) حين تتغير من تبويب أو جهاز آخر، والنموذج مفتوح.
 * القوائم فقط: لا يمس ما كُتب أو اختير، ولا يُظهر تحميلاً. فشل الجلب يُبقي القائمة السابقة.
 */
export function useFreshPickLists(topics: string[], lists: Array<PickList<Row>>): void {
  const { t } = useTranslation('common');
  const { showToast } = useToast();
  const latest = useRef(lists); latest.current = lists;
  const warned = useRef(new Set<string>());
  useLiveRefresh(topics, () => {
    lists.forEach((list, index) => {
      void list.load().then((fresh) => {
        const now = latest.current[index];
        const { rows, gone } = mergePickList(now.rows, fresh, (now.selected ?? []).map((id) => id ?? ''));
        now.apply(rows);
        for (const r of fresh) warned.current.delete(r.id);
        const news = gone.filter((r) => !warned.current.has(r.id));
        news.forEach((r) => warned.current.add(r.id));
        if (news.length) showToast({ type: 'warning', message: t('pickList.gone', { name: news.map((r) => now.label?.(r) ?? (r as { name?: string }).name ?? '').join('، ') }) });
      }).catch(() => undefined);
    });
  }, 15_000);
}
