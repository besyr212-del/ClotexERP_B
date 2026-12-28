import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, ArrowRightLeft, ChevronDown, Loader2, Plus, Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link, Navigate, useSearchParams } from 'react-router-dom';
import { useToast } from '../../components/NonBlockingToast';
import { ConfirmDialog } from '../../components/common/ClotexModal';
import { DateSortToggle } from '../../components/common/DateSortToggle';
import { RowActionsMenu } from '../../components/common/RowActionsMenu';
import { SideDrawer } from '../../components/common/SideDrawer';
import { TransferAmount, TransferQuantity, useTransferPick } from '../../components/inventory/TransferParts';
import { entryFieldClass } from '../../components/invoices/SalesEntryLayout';
import { ApiRequestError } from '../../lib/api/client';
import {
  cancelInventoryTransfer,
  confirmInventoryTransfer,
  getInventoryTransfer,
  listInventoryTransfers,
  type InventoryTransferDetail,
  type InventoryTransferRow,
  type TransferStatus,
} from '../../lib/api/inventoryTransfersApi';
import { listWarehouses, type ApiWarehouse } from '../../lib/api/warehousesApi';
import { fmtDate, fmtDateTime } from '../../lib/dateFormat';
import { eligibleTransferRoll, groupTransferRolls } from '../../lib/inventory/transferSelection';
import { useLiveRefresh } from '../../lib/liveSync';
import { useScreenState } from '../../lib/navState';
import { useDateSort } from '../../lib/useDateSort';

const PAGE_SIZE = 50;
const STATUSES: TransferStatus[] = ['DRAFT', 'CONFIRMED', 'CANCELLED'];
const STATUS_CLASS: Record<TransferStatus, string> = {
  DRAFT: 'bg-amber-100 text-amber-800',
  CONFIRMED: 'bg-emerald-100 text-emerald-800',
  CANCELLED: 'bg-[#EEEDF2] text-[#68657A]',
};
const PRIMARY = 'inline-flex min-h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] bg-[#54349A] px-4 text-sm font-bold text-white transition hover:bg-[#462A84] disabled:opacity-50';

const messageOf = (e: unknown, fallback: string) => (e instanceof ApiRequestError ? e.message : fallback);

const StatusBadge = ({ status }: { status: TransferStatus }) => {
  const { t } = useTranslation('transfers');
  return <span className={`whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-bold ${STATUS_CLASS[status]}`}>{t(`status.${status}`)}</span>;
};

const Route = ({ row }: { row: InventoryTransferRow }) => (
  <span className="inline-flex flex-wrap items-center gap-x-1.5 font-bold text-[#242333]">
    <bdi>{row.from_warehouse_name}</bdi>
    <ArrowLeft className="h-4 w-4 shrink-0 text-[#54349A] ltr:rotate-180" />
    <bdi>{row.to_warehouse_name}</bdi>
  </span>
);

/** مراجعة المناقلة: المسودة تُؤكَّد أو تُلغى من هنا بعد رؤية أتوابها، وغيرها للاطلاع. */
const TransferDrawer = ({ id, onClose, onChanged, onCancel }: {
  id: string;
  onClose: () => void;
  onChanged: () => void;
  onCancel: (row: InventoryTransferRow) => void;
}) => {
  const { t } = useTranslation('transfers');
  const { showToast } = useToast();
  const pick = useTransferPick();
  const [detail, setDetail] = useState<InventoryTransferDetail | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set());

  const load = useCallback(async () => {
    try {
      setDetail((await getInventoryTransfer(id)).data);
    } catch (e) {
      setError(messageOf(e, t('errors.loadDetail')));
    }
  }, [id, t]);
  useEffect(() => { void load(); }, [load]);

  const draft = detail?.status === 'DRAFT';
  const rolls = useMemo(() => (detail?.lines ?? []).map((l) => l.roll), [detail]);
  const groups = useMemo(() => groupTransferRolls(rolls), [rolls]);
  const unavailable = draft ? rolls.filter((r) => !eligibleTransferRoll(r, detail.from_warehouse_id, detail.from_location_id ?? undefined)) : [];

  const confirm = async () => {
    if (busyRef.current || !detail) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    try {
      // updated_at: الخادم يرفض التأكيد إن تغيّرت المناقلة بعد عرضها هنا
      await confirmInventoryTransfer(detail.id, detail.updated_at);
      showToast({ type: 'success', message: t('detail.confirmed', { no: detail.transfer_no }) });
      onChanged();
      onClose();
    } catch (e) {
      setError(messageOf(e, t('errors.confirmFailed')));
      await load();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <SideDrawer
      title={<bdi>{t('detail.title', { no: detail?.transfer_no ?? '' })}</bdi>}
      closeLabel={t('close')}
      testId="transfer-detail"
      widthClass="max-w-xl"
      onClose={onClose}
      footer={draft ? (
        <>
          <button type="button" data-testid="transfer-confirm-reviewed" disabled={busy || unavailable.length > 0} onClick={() => void confirm()} className={`${PRIMARY} min-h-12 flex-1`}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />} {t(busy ? 'detail.confirming' : 'detail.confirm')}
          </button>
          <button type="button" data-testid="transfer-cancel" disabled={busy} onClick={() => onCancel(detail)} className="min-h-12 rounded-[9px] border border-rose-200 px-4 text-sm font-bold text-rose-700 hover:bg-rose-50 disabled:opacity-50">{t('detail.cancel')}</button>
        </>
      ) : undefined}
    >
      {error && <p role="alert" className="mb-3 rounded-lg bg-rose-50 px-3 py-2.5 text-sm font-bold text-rose-800">{error}</p>}
      {!detail && !error && <Loader2 className="mx-auto my-12 h-6 w-6 animate-spin text-[#54349A]" />}
      {detail && (
        <>
          <div className="space-y-1.5 rounded-xl bg-[#F8F8FA] p-3.5">
            <div className="flex items-start justify-between gap-3"><span className="text-lg"><Route row={detail} /></span><StatusBadge status={detail.status} /></div>
            <p className="font-bold text-[#54349A]" data-testid="transfer-detail-total"><TransferAmount rolls={rolls.map(pick)} /></p>
            <p className="text-sm text-[#68657A]">
              {[
                fmtDateTime(detail.created_at),
                detail.confirmed_at && t('detail.confirmedAt', { date: fmtDateTime(detail.confirmed_at) }),
                detail.cancelled_at && t('detail.cancelledAt', { date: fmtDateTime(detail.cancelled_at) }),
              ].filter(Boolean).join(' · ')}
            </p>
            {detail.notes && <p className="break-words text-sm">{detail.notes}</p>}
          </div>
          {unavailable.length > 0 && <p role="alert" data-testid="transfer-blocked" className="mt-3 rounded-lg bg-rose-50 px-3 py-2.5 text-sm font-bold text-rose-800">{t('detail.blocked', { n: unavailable.length })} <bdi dir="ltr" className="block font-semibold">{unavailable.slice(0, 10).map((r) => r.barcode).join(', ')}{unavailable.length > 10 && ' …'}</bdi></p>}
          <ul className="mt-2 divide-y divide-[#E5E3EB]">
            {groups.map((group) => {
              const first = pick(group[0]);
              const key = `${group[0].item_id}:${group[0].color_id}`;
              const stale = group.some((r) => unavailable.includes(r));
              const open = opened.has(key) !== (stale || groups.length === 1);
              return (
                <li key={key} data-testid="transfer-detail-group">
                  <button type="button" aria-expanded={open} onClick={() => setOpened((prev) => { const next = new Set(prev); if (!next.delete(key)) next.add(key); return next; })} className="flex min-h-14 w-full items-center gap-2 py-2 text-start">
                    <span className="min-w-0 flex-1">
                      <span className="block break-words font-bold text-[#242333]"><bdi>{first.name} <bdi dir="ltr">{first.code}</bdi></bdi></span>
                      <span className="block break-words text-sm text-[#68657A]"><bdi>{first.color || t('noColor')}</bdi> <bdi dir="ltr">{first.colorCode}</bdi></span>
                    </span>
                    <span className="shrink-0 text-sm font-bold text-[#242333]"><TransferAmount rolls={group.map(pick)} /></span>
                    <ChevronDown className={`h-5 w-5 shrink-0 text-[#54349A] transition-transform ${open ? 'rotate-180' : ''}`} />
                  </button>
                  {open && (
                    <ul className="mb-2 rounded-lg bg-[#F8F8FA] px-3 text-sm">
                      {group.map((r) => {
                        const roll = pick(r);
                        return (
                          <li key={r.id} className="flex items-center justify-between gap-3 border-t border-[#E5E3EB] py-1.5 first:border-t-0">
                            <span className="min-w-0"><bdi dir="ltr" className="font-semibold">{r.barcode}</bdi>
                              <span className="block text-xs text-[#68657A]">{[roll.lot && `${t('lot')} ${roll.lot}`, r.location_name].filter(Boolean).join(' · ')}</span>
                              {unavailable.includes(r) && <span className="block text-xs font-bold text-rose-700">{t('detail.nowElsewhere')}</span>}
                            </span>
                            <TransferQuantity roll={roll} />
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
          {!draft && <p className="mt-2 text-xs text-[#68657A]">{t('detail.currentState')}</p>}
        </>
      )}
    </SideDrawer>
  );
};

/** سجل المناقلات بين المستودعات. */
export const Transfers = () => {
  const { t } = useTranslation('transfers');
  const { showToast } = useToast();
  const [params, setParams] = useSearchParams();
  const openId = params.get('open');
  const [warehouses, setWarehouses] = useState<ApiWarehouse[]>([]);
  const [search, setSearch] = useScreenState('search', '');
  const [query, setQuery] = useState(search);
  const [status, setStatus] = useScreenState<TransferStatus | ''>('status', '');
  const [fromId, setFromId] = useScreenState('from', '');
  const [toId, setToId] = useScreenState('to', '');
  const [dateSort, setDateSort] = useDateSort('inventory-transfers');
  const [pages, setPages] = useState(1);
  const [rows, setRows] = useState<InventoryTransferRow[] | null>(null);
  const [total, setTotal] = useState(0);
  const [error, setError] = useState('');
  const [cancelTarget, setCancelTarget] = useState<InventoryTransferRow | null>(null);
  const [cancelling, setCancelling] = useState(false);
  const request = useRef(0);

  useEffect(() => { void listWarehouses({ status: 'active' }).then(setWarehouses).catch(() => undefined); }, []);
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [search]);
  useEffect(() => { setPages(1); }, [query, status, fromId, toId, dateSort]);

  const load = useCallback(async () => {
    const seq = ++request.current;
    try {
      const results = await Promise.all(Array.from({ length: pages }, (_, i) => listInventoryTransfers({
        search: query || undefined, status: status || undefined, fromWarehouseId: fromId || undefined, toWarehouseId: toId || undefined,
        page: i + 1, pageSize: PAGE_SIZE, sort: dateSort,
      })));
      if (seq !== request.current) return;
      setRows([...new Map(results.flatMap((r) => r.data).map((row) => [row.id, row])).values()]);
      setTotal(results[0].total);
      setError('');
    } catch (e) {
      if (seq === request.current) setError(messageOf(e, t('errors.loadList')));
    }
  }, [query, status, fromId, toId, dateSort, pages, t]);
  useEffect(() => { void load(); }, [load]);
  useLiveRefresh(['inventory'], () => void load());

  if (params.get('barcodes')) return <Navigate to={`/inventory/transfers/new?${params}`} replace />;

  const show = (id: string | null) => setParams((prev) => {
    const next = new URLSearchParams(prev);
    if (id) next.set('open', id); else next.delete('open');
    return next;
  }, { replace: true });

  const cancel = async () => {
    if (!cancelTarget || cancelling) return;
    setCancelling(true);
    try {
      await cancelInventoryTransfer(cancelTarget.id);
      showToast({ type: 'success', message: t('detail.cancelled', { no: cancelTarget.transfer_no }) });
      show(null);
    } catch (e) {
      showToast({ type: 'error', message: messageOf(e, t('errors.cancelFailed')) });
    } finally {
      setCancelTarget(null);
      setCancelling(false);
      void load();
    }
  };

  const filtered = Boolean(query || status || fromId || toId);
  const actions = (row: InventoryTransferRow) => (
    <div className="flex items-center justify-end gap-2">
      {row.status === 'DRAFT' && (
        <button type="button" data-testid="transfer-review" onClick={(e) => { e.stopPropagation(); show(row.id); }} className="min-h-9 whitespace-nowrap rounded-lg bg-[#F1EDFA] px-3 text-sm font-bold text-[#54349A] hover:bg-[#E4DCF5]">{t('detail.review')}</button>
      )}
      <RowActionsMenu ariaLabel={t('list.actions', { no: row.transfer_no })} items={[
        { key: 'open', label: t('detail.open'), onClick: () => show(row.id) },
        ...(row.status === 'DRAFT' ? [{ key: 'cancel', label: t('detail.cancel'), danger: true, onClick: () => setCancelTarget(row) }] : []),
      ]} />
    </div>
  );
  const warehouseFilter = (value: string, onChange: (id: string) => void, label: string, testId: string) => (
    <select data-testid={testId} aria-label={label} className={`${entryFieldClass()} min-w-0`} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{label}</option>
      {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
    </select>
  );

  return (
    <div className="mx-auto max-w-7xl space-y-3.5">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-xl font-bold text-[#242333] sm:text-2xl">{t('list.title')}</h2>
        <Link to="/inventory/transfers/new" data-testid="transfer-new" className={PRIMARY}><Plus className="h-4 w-4" /> {t('list.new')}</Link>
      </div>

      <section className="space-y-2.5 rounded-xl border border-[#E5E3EB] bg-white p-3.5">
        <div className="grid grid-cols-2 gap-2 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
          <label className="relative col-span-2 lg:col-span-1">
            <Search className="pointer-events-none absolute start-3 top-3.5 h-4 w-4 text-[#68657A]" />
            <input type="search" data-testid="transfer-list-search" aria-label={t('list.search')} placeholder={t('list.search')} value={search} onChange={(e) => setSearch(e.target.value)} className={`${entryFieldClass()} ps-9`} />
          </label>
          {warehouseFilter(fromId, setFromId, t('list.from'), 'transfer-list-source')}
          {warehouseFilter(toId, setToId, t('list.to'), 'transfer-list-destination')}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {(['', ...STATUSES] as const).map((s) => (
            <button key={s || 'all'} type="button" data-testid={`transfer-status-${s || 'all'}`} aria-pressed={status === s} onClick={() => setStatus(s)}
              className={`min-h-9 rounded-full border px-3.5 text-sm font-bold ${status === s ? 'border-[#54349A] bg-[#54349A] text-white' : 'border-[#E5E3EB] bg-white text-[#68657A] hover:bg-[#F8F8FA]'}`}>
              {s ? t(`status.${s}`) : t('list.all')}
            </button>
          ))}
          <DateSortToggle value={dateSort} onChange={setDateSort} className="sm:ms-auto" />
        </div>
      </section>

      {error && <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm font-bold text-rose-800">{error}</p>}

      <section className="overflow-hidden rounded-xl border border-[#E5E3EB] bg-white">
        {!rows && !error && <Loader2 className="mx-auto my-12 h-6 w-6 animate-spin text-[#54349A]" />}
        {rows?.length === 0 && (
          <p className="flex flex-col items-center gap-2 py-12 text-center text-sm font-semibold text-[#68657A]"><ArrowRightLeft className="h-7 w-7" /> {t(filtered ? 'list.noMatch' : 'list.empty')}</p>
        )}
        {rows && rows.length > 0 && (
          <>
            <ul className="divide-y divide-[#E5E3EB] lg:hidden">
              {rows.map((row) => (
                <li key={row.id} data-testid="transfer-card" className="space-y-1.5 p-3.5" onClick={() => show(row.id)}>
                  <div className="flex items-center justify-between gap-2"><bdi dir="ltr" className="font-bold text-[#54349A]">{row.transfer_no}</bdi><StatusBadge status={row.status} /></div>
                  <Route row={row} />
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm text-[#68657A]">{fmtDate(row.transfer_date)} · {t('rollsN', { n: row.line_count ?? 0 })}</span>
                    <span onClick={(e) => e.stopPropagation()}>{actions(row)}</span>
                  </div>
                </li>
              ))}
            </ul>
            <table className="hidden w-full border-collapse text-start text-sm lg:table">
              <thead>
                <tr className="text-[13px] text-[#68657A] [&>th]:bg-[#F8F8FA] [&>th]:px-3.5 [&>th]:py-2.5 [&>th]:text-start [&>th]:font-bold">
                  <th>{t('list.colNo')}</th><th>{t('list.colDate')}</th><th>{t('list.colRoute')}</th><th>{t('list.colRolls')}</th><th>{t('list.colStatus')}</th><th />
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.id} data-testid="transfer-row" onClick={() => show(row.id)} className="cursor-pointer border-t border-[#E5E3EB] hover:bg-[#F8F8FA] [&>td]:px-3.5 [&>td]:py-2.5">
                    <td><button type="button" className="font-bold text-[#54349A] hover:underline"><bdi dir="ltr">{row.transfer_no}</bdi></button></td>
                    <td className="whitespace-nowrap">{fmtDate(row.transfer_date)}</td>
                    <td><Route row={row} /></td>
                    <td className="font-bold"><bdi dir="ltr">{row.line_count ?? 0}</bdi></td>
                    <td><StatusBadge status={row.status} /></td>
                    <td onClick={(e) => e.stopPropagation()}>{actions(row)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {rows.length < total && (
              <div className="flex items-center justify-center gap-3 border-t border-[#E5E3EB] p-3 text-sm text-[#68657A]">
                {t('list.count', { shown: rows.length, total })}
                <button type="button" onClick={() => setPages((n) => n + 1)} className="min-h-10 font-bold text-[#54349A] underline underline-offset-4">{t('list.more')}</button>
              </div>
            )}
          </>
        )}
      </section>

      {openId && <TransferDrawer key={openId} id={openId} onClose={() => show(null)} onChanged={() => void load()} onCancel={setCancelTarget} />}
      {cancelTarget && (
        <ConfirmDialog danger busy={cancelling} title={t('detail.cancelTitle', { no: cancelTarget.transfer_no })} message={t('detail.cancelText')}
          confirmLabel={t('detail.cancel')} cancelLabel={t('detail.keep')} onConfirm={() => void cancel()} onCancel={() => setCancelTarget(null)} />
      )}
    </div>
  );
};
