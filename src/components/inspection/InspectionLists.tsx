import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { InspDispatchRow, InspReceiptRow } from '../../lib/api/stockCutInspectionApi';
import { listInspDispatches } from '../../lib/api/stockCutInspectionApi';
import { fmtDate } from '../../lib/dateFormat';
import { useDateSort } from '../../lib/useDateSort';
import { DateSortToggle } from '../common/DateSortToggle';
import { CARD, H3, messageOf } from '../inventory/screenUi';
import { entryFieldClass } from '../invoices/SalesEntryLayout';
import { ListState, StatusBadge } from './inspectionUi';

export const useDispatchList = (sortKey: string) => {
  const { t } = useTranslation('inspection');
  const [rows, setRows] = useState<InspDispatchRow[] | null>(null);
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');
  const [dateSort, setDateSort] = useDateSort(sortKey);
  const load = useCallback(async (live: () => boolean = () => true) => {
    try {
      const list = await listInspDispatches(search.trim(), '', dateSort);
      if (live()) { setRows(list); setError(''); }
    } catch (e) {
      if (live()) setError(messageOf(e, t('loadFailed')));
    }
  }, [search, dateSort, t]);
  useEffect(() => {
    let live = true;
    const timer = window.setTimeout(() => void load(() => live), search ? 300 : 0);
    return () => { live = false; window.clearTimeout(timer); };
  }, [load, search]);
  return { rows, error, search, setSearch, dateSort, setDateSort, load };
};

const Counts = ({ row }: { row: InspDispatchRow }) => {
  const { t } = useTranslation('inspection');
  const parts = (['awaiting_receive', 'in_inspection', 'awaiting_return', 'returned'] as const).filter((k) => row[k] > 0);
  return <>{parts.map((k, i) => <span key={k}>{i > 0 && ' · '}{t(`count_${k}`, { n: row[k] })}</span>)}</>;
};

export const DispatchList = ({ list, title, hideVoid, onOpen, actions }: {
  list: ReturnType<typeof useDispatchList>;
  title: string;
  hideVoid?: boolean;
  onOpen: (row: InspDispatchRow) => void;
  actions?: (row: InspDispatchRow) => ReactNode;
}) => {
  const { t } = useTranslation('inspection');
  const rows = list.rows && (hideVoid ? list.rows.filter((r) => r.status !== 'VOID') : list.rows);
  return (
    <section className={`${CARD} !p-0`} data-testid="inspection-dispatches">
      <div className="flex flex-wrap items-center gap-2 border-b border-[#E5E3EB] p-3.5">
        <h3 className={H3}>{title}</h3>
        <input type="search" value={list.search} onChange={(e) => list.setSearch(e.target.value)} aria-label={t('searchDispatch')} placeholder={t('searchDispatch')} className={`${entryFieldClass()} ms-auto sm:!w-72`} />
        <DateSortToggle value={list.dateSort} onChange={list.setDateSort} />
      </div>
      <ListState rows={rows} error={list.error} empty={t(list.search.trim() ? 'noMatch' : 'noDispatches')}>
        <ul className="divide-y divide-[#E5E3EB]">
          {rows?.map((r) => (
            <li key={r.id} className="flex items-center gap-1 pe-1.5">
              <button type="button" data-testid="inspection-dispatch" onClick={() => onOpen(r)} className="grid min-w-0 flex-1 gap-x-4 gap-y-0.5 px-3.5 py-2.5 text-start text-sm text-[#68657A] hover:bg-[#F8F8FA] sm:grid-cols-[9rem_1fr_auto] sm:items-center">
                <span className="flex items-center justify-between gap-2"><bdi dir="ltr" className="text-base font-bold text-[#54349A] sm:text-sm">{r.dispatch_no}</bdi><span className="sm:hidden"><StatusBadge status={r.status} /></span></span>
                <span className="min-w-0 break-words"><span className="font-bold text-[#242333]">{t('rollsN', { n: r.rolls })}</span> · <Counts row={r} />
                  <span className="block"><bdi dir="ltr">{fmtDate(r.movement_date)}</bdi>{r.created_by_name && <> · <bdi>{r.created_by_name}</bdi></>}{r.reason && <> · <bdi>{r.reason}</bdi></>}</span>
                </span>
                <span className="hidden sm:block"><StatusBadge status={r.status} /></span>
              </button>
              {actions?.(r)}
            </li>
          ))}
        </ul>
      </ListState>
    </section>
  );
};

export const ReceiptList = ({ rows, error, title, empty, sort, onOpen, actions }: {
  rows: InspReceiptRow[] | null;
  error: string;
  title: string;
  empty: string;
  sort?: ReactNode;
  onOpen: (row: InspReceiptRow) => void;
  actions?: (row: InspReceiptRow) => ReactNode;
}) => {
  const { t } = useTranslation('inspection');
  return (
    <section className={`${CARD} !p-0`} data-testid="inspection-receipts">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E5E3EB] p-3.5"><h3 className={H3}>{title}</h3>{sort}</div>
      <ListState rows={rows} error={error} empty={empty}>
        <ul className="divide-y divide-[#E5E3EB]">
          {rows?.map((r) => (
            <li key={r.id} className="flex items-center gap-1 pe-1.5">
              <button type="button" data-testid="inspection-receipt" onClick={() => onOpen(r)} className="min-w-0 flex-1 px-3.5 py-2.5 text-start text-sm text-[#68657A] hover:bg-[#F8F8FA]">
                <span className="flex items-center justify-between gap-2"><bdi dir="ltr" className="font-bold text-[#54349A]">{r.receipt_no}</bdi><StatusBadge kind="receipt" status={r.status} /></span>
                <span className="block break-words"><span className="font-bold text-[#242333]">{t('rollsN', { n: r.rolls })}</span> · <bdi dir="ltr">{r.dispatch_no}</bdi> · <bdi dir="ltr">{fmtDate(r.movement_date)}</bdi>{r.created_by_name && <> · <bdi>{r.created_by_name}</bdi></>}</span>
                {r.return_reason && r.status === 'RETURNED' && <span className="block break-words font-bold text-rose-700">{t('returnReason')} <bdi>{r.return_reason}</bdi></span>}
              </button>
              {actions?.(r)}
            </li>
          ))}
        </ul>
      </ListState>
    </section>
  );
};
