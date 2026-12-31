import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeftRight, Ban, Loader2, Plus } from 'lucide-react';
import { useLiveRefresh } from '../../lib/liveSync';
import { fmtDate } from '../../lib/dateFormat';
import { cashboxMovementText } from '../../lib/serverTextTr';
import { normalizeSearch } from '../../lib/searchNormalize';
import { roundMoney2 } from '../../lib/statements/moneyRound';
import { SUPPORTED_CURRENCIES, getCurrencyName } from '../../lib/currency';
import { listAllCashboxMovements, listCashboxes, toggleCashboxStatus, type CashboxDto, type CashboxMovementRow } from '../../lib/api/cashboxesApi';
import { listCashboxTransfers, type CashboxTransferDto, type CashboxTransferStatus } from '../../lib/api/cashboxTransfersApi';
import { canMatrix } from '../../lib/api/checkImagesApi';
import { usePermissions } from '../../hooks/usePermissions';
import { useDefaultCurrency } from '../../hooks/useDefaultCurrency';
import { useToast } from '../../components/NonBlockingToast';
import { RowActionsMenu, type RowActionItem } from '../../components/common/RowActionsMenu';
import { FilterChip } from '../../components/parties/registerUi';
import { ExchangeRatePopupButton } from '../../components/treasury/ExchangeRatePopupButton';
import { CashboxDrawer } from '../../components/treasury/CashboxDrawer';
import { CashboxFormDialog, ToggleBoxDialog, TransferActionDialog, TransferDialog } from '../../components/treasury/CashboxDialogs';
import { BTN_PLAIN, BTN_PRIMARY, BTN_SOFT, CARD, canSeeCashTotals, FIELD, Money, Tag } from '../../components/treasury/treasuryUi';

const STATUSES: CashboxTransferStatus[] = ['DRAFT', 'CONFIRMED', 'VOID'];
const PAGE = 50;
const RECENT_MOVEMENTS = 200;

type Dialog =
  | { kind: 'transfer'; from?: string }
  | { kind: 'form'; box?: CashboxDto }
  | { kind: 'stop'; box: CashboxDto }
  | { kind: 'action'; transfer: CashboxTransferDto; action: 'confirm' | 'void' };

export const Safes = () => {
  const { t } = useTranslation('safes');
  const { showToast } = useToast();
  const { user } = usePermissions();
  const { defaultCurrency } = useDefaultCurrency();
  const [boxes, setBoxes] = useState<CashboxDto[]>([]);
  const [transfers, setTransfers] = useState<Record<CashboxTransferStatus, CashboxTransferDto[]>>({ DRAFT: [], CONFIRMED: [], VOID: [] });
  const [counts, setCounts] = useState<Record<CashboxTransferStatus, number>>({ DRAFT: 0, CONFIRMED: 0, VOID: 0 });
  const [pages, setPages] = useState(1);
  /** أحدث حركة لكل صندوق ضمن آخر الحركات؛ `complete` تعني أن غيابها يعني فعلاً بلا حركات. */
  const [last, setLast] = useState<{ byBox: Map<string, CashboxMovementRow>; complete: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [openId, setOpenId] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [toggling, setToggling] = useState(false);
  const [chip, setChip] = useState<'' | CashboxTransferStatus>('');
  const [search, setSearch] = useState('');
  const [ratesOpen, setRatesOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      const [boxRes, ...parts] = await Promise.all([
        listCashboxes(),
        ...STATUSES.map((status) => Promise.all(Array.from({ length: pages }, (_, i) => listCashboxTransfers({ status, page: i + 1, pageSize: PAGE })))),
      ]);
      setBoxes(boxRes.data);
      setTransfers(Object.fromEntries(STATUSES.map((s, i) => [s, parts[i].flatMap((p) => p.data)])) as Record<CashboxTransferStatus, CashboxTransferDto[]>);
      setCounts(Object.fromEntries(STATUSES.map((s, i) => [s, parts[i][0].total])) as Record<CashboxTransferStatus, number>);
      setError(null);
      setVersion((v) => v + 1);
      void listAllCashboxMovements({ pageSize: RECENT_MOVEMENTS }).then((res) => {
        const byBox = new Map<string, CashboxMovementRow>();
        for (const m of res.data) if (m.cashbox_id && !byBox.has(m.cashbox_id)) byBox.set(m.cashbox_id, m);
        setLast({ byBox, complete: res.total <= res.data.length });
      }).catch(() => setLast(null));
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : t('loadError'));
    } finally {
      setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pages]);
  useEffect(() => { void load(); }, [load]);
  useLiveRefresh(['treasury', 'accounts'], () => void load());

  const canCreate = canMatrix(user, 'treasury.cashboxes', 'create');
  const canEdit = canMatrix(user, 'treasury.cashboxes', 'edit');
  const canVoid = canMatrix(user, 'treasury.cashboxes', 'delete');
  const canVoucher = canMatrix(user, 'treasury.vouchers', 'create');
  const showTotals = canSeeCashTotals(user);

  /** كل عملة قسم وحدها: لا يُجمع مبلغان بعملتين مختلفتين. الفرعي يأتي بعد رئيسيه. */
  const sections = useMemo(() => {
    const order = [defaultCurrency, ...SUPPORTED_CURRENCIES.map((c) => c.code as string)];
    const rank = (c: string) => { const i = order.indexOf(c); return i < 0 ? order.length : i; };
    return [...new Set(boxes.map((b) => b.currency_code))].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b)).map((currency) => {
      const list = boxes.filter((b) => b.currency_code === currency);
      const isChild = (b: CashboxDto) => list.some((p) => p.id === b.parent_cashbox_id);
      const tree = list.filter((b) => !isChild(b)).flatMap((b) => [b, ...list.filter((c) => c.parent_cashbox_id === b.id)]);
      const sorted = [...tree, ...list.filter((b) => !tree.includes(b))].sort((a, b) => Number(b.is_active) - Number(a.is_active));
      const total = roundMoney2(list.filter((b) => b.account_kind !== 'CHECKS').reduce((sum, b) => sum + (Number(b.current_balance) || 0), 0));
      return { currency, list: sorted, total, hasCash: list.some((b) => b.account_kind !== 'CHECKS') };
    });
  }, [boxes, defaultCurrency]);

  const rows = useMemo(() => {
    const q = normalizeSearch(search);
    return (chip ? transfers[chip] : STATUSES.flatMap((s) => transfers[s]))
      .filter((x) => !q || normalizeSearch(`${x.transfer_no} ${x.from_cashbox_name} ${x.to_cashbox_name}`).includes(q))
      .sort((a, b) => String(b.transfer_date).localeCompare(String(a.transfer_date)) || b.created_at.localeCompare(a.created_at));
  }, [transfers, chip, search]);
  const hasMore = (chip ? [chip] : STATUSES).some((s) => counts[s] > transfers[s].length);
  const allCount = counts.DRAFT + counts.CONFIRMED + counts.VOID;

  const open = boxes.find((b) => b.id === openId);
  const done = () => { setDialog(null); void load(); };
  const toggle = async (box: CashboxDto) => {
    setToggling(true);
    try {
      await toggleCashboxStatus(box.id);
      showToast({ type: 'success', message: box.is_active ? t('box.stopped') : t('box.reopened') });
      done();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error && e.message ? e.message : t('box.saveError') });
    } finally {
      setToggling(false);
    }
  };

  const menu: RowActionItem[] = [
    ...(canCreate ? [{ key: 'new', label: t('modal.newBoxTitle'), icon: Plus, onClick: () => setDialog({ kind: 'form' }), testId: 'new-box' }] : []),
    { key: 'rates', label: t('rates'), icon: ArrowLeftRight, onClick: () => setRatesOpen(true), testId: 'rates' },
  ];

  return (
    <div className="mx-auto max-w-[1240px] space-y-4 text-[#242333]">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="min-w-max flex-1 text-[25px] font-bold leading-tight">{t('pageTitle')}</h2>
        {canCreate && <button type="button" className={BTN_PRIMARY} data-testid="new-transfer" onClick={() => setDialog({ kind: 'transfer' })}>{t('newTransfer')}</button>}
        <RowActionsMenu secondary label="⋯" ariaLabel={t('options')} testId="safes-menu" items={menu} />
      </div>

      {error && <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm font-bold text-rose-800">{error}<button type="button" className={BTN_PLAIN} onClick={() => void load()}>{t('retry')}</button></div>}

      {loading ? <div className="flex justify-center py-20 text-[#68657A]"><Loader2 className="h-7 w-7 animate-spin" /></div>
        : boxes.length === 0 ? !error && <div className={`${CARD} px-4 py-12 text-center text-[#68657A]`}>{t('noBoxesYet')}</div>
          : sections.map((section) => (
            <section key={section.currency} className="space-y-2.5" data-testid={`boxes-${section.currency}`}>
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h3 className="text-lg font-bold">{getCurrencyName(section.currency)}</h3>
                {showTotals && section.hasCash && <span className="text-[#68657A]" data-testid={`cash-total-${section.currency}`}>{t('cashAndBank')}: <Money value={section.total} currency={section.currency} className="font-bold text-[#242333]" /></span>}
              </div>
              <div className="grid gap-2.5 sm:grid-cols-[repeat(auto-fill,minmax(255px,1fr))]">
                {section.list.map((b) => {
                  const m = last?.byBox.get(b.id);
                  return (
                    <button key={b.id} type="button" data-testid={`box-card-${b.code}`} onClick={() => setOpenId(b.id)}
                      className={`grid min-w-0 content-start gap-0.5 rounded-xl border border-[#E5E3EB] p-3.5 text-start transition hover:border-[#B9A9DC] focus-visible:outline-2 focus-visible:outline-[#54349A] max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:items-center ${b.is_active ? 'bg-white' : 'bg-transparent'}`}>
                      <span className="flex min-w-0 items-start justify-between gap-2 max-sm:block">
                        <b className="min-w-0 break-words text-base"><bdi>{b.name}</bdi></b> <Tag kind={b.is_active ? b.account_kind : undefined}>{b.is_active ? t(`kindShort.${b.account_kind}`) : t('suspended')}</Tag>
                      </span>
                      <span className={`text-[26px] font-extrabold leading-snug max-sm:text-end max-sm:text-[21px] ${Number(b.current_balance) < 0 ? 'text-rose-700' : b.is_active ? '' : 'text-[#68657A]'}`}><Money value={b.current_balance} currency={b.currency_code} /></span>
                      {last && (m || last.complete) && (
                        <span className="min-w-0 truncate text-[13px] text-[#68657A] max-sm:col-span-2">
                          {m ? <>{t('box.last')} <bdi dir="ltr">{fmtDate(m.movement_at)}</bdi>: <bdi>{cashboxMovementText(m.description, m.source_no)}</bdi></> : t('box.noMovements')}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            </section>
          ))}

      {!loading && (
        <section className={`${CARD} overflow-hidden`} data-testid="transfers">
          <div className="space-y-2.5 p-3">
            <h3 className="text-lg font-bold">{t('transfersTable.short')}</h3>
            <input className={FIELD} value={search} onChange={(e) => setSearch(e.target.value)} placeholder={t('transfersTable.search')} aria-label={t('transfersTable.search')} />
            <div className="flex gap-1.5 overflow-x-auto p-0.5 [scrollbar-width:none] [&>button]:shrink-0">
              <FilterChip on={chip === ''} count={allCount} onClick={() => setChip('')}>{t('chips.all')}</FilterChip>
              {STATUSES.map((s) => <FilterChip key={s} on={chip === s} count={counts[s]} onClick={() => setChip(s)} testId={`transfers-${s}`}>{t(`chips.${s}`)}</FilterChip>)}
            </div>
          </div>
          {rows.length === 0 ? <p className="border-t border-[#E5E3EB] px-4 py-9 text-center text-[#68657A]">{allCount === 0 ? t('noTransfersYet') : t('transfersTable.noMatch')}</p> : (
            <table className="w-full border-collapse max-md:block">
              <thead className="max-md:hidden">
                <tr className="border-y border-[#E5E3EB] bg-[#F8F8FA] text-[13px] text-[#68657A] [&>th]:px-3 [&>th]:py-2 [&>th]:text-start">
                  <th>{t('table.fromTo')}</th><th>{t('table.transferNo')}</th><th>{t('table.date')}</th><th>{t('table.amount')}</th><th>{t('table.status')}</th><th aria-label={t('table.actions')} />
                </tr>
              </thead>
              <tbody className="max-md:block">
                {rows.map((x) => (
                  <tr key={x.id} data-testid={`transfer-${x.transfer_no}`} className="border-t border-[#E5E3EB] max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:gap-x-3 max-md:gap-y-1 max-md:px-3.5 max-md:py-3 md:first:border-t-0 md:[&>td]:px-3 md:[&>td]:py-2">
                    <td className="font-bold max-md:[grid-area:1/1]"><bdi>{x.from_cashbox_name}</bdi> {t('arrow')} <bdi>{x.to_cashbox_name}</bdi>{x.notes && <span className="block text-[13px] font-normal text-[#68657A]"><bdi>{x.notes}</bdi></span>}</td>
                    <td className="whitespace-nowrap max-md:text-[13px] max-md:text-[#68657A] max-md:[grid-area:2/1]"><bdi dir="ltr">{x.transfer_no}</bdi></td>
                    <td className="whitespace-nowrap max-md:text-[13px] max-md:text-[#68657A] max-md:[grid-area:3/1]"><bdi dir="ltr">{fmtDate(x.transfer_date)}</bdi></td>
                    <td className="text-lg font-extrabold max-md:text-end max-md:[grid-area:1/2]"><Money value={x.amount} currency={x.currency_code} /></td>
                    <td className="max-md:text-end max-md:[grid-area:2/2]"><Tag kind={x.status}>{t(`transferStatus.${x.status}`)}</Tag></td>
                    <td className="text-end max-md:[grid-area:3/2]">
                      {x.status === 'DRAFT' && canEdit && <button type="button" className={BTN_SOFT} data-testid="transfer-confirm" onClick={() => setDialog({ kind: 'action', transfer: x, action: 'confirm' })}>{t('confirmAction')}</button>}
                      {x.status === 'CONFIRMED' && canVoid && <RowActionsMenu secondary label="⋯" ariaLabel={`${t('options')} ${x.transfer_no}`} testId="transfer-menu" items={[{ key: 'void', label: t('transfer.voidTitle'), icon: Ban, danger: true, testId: 'transfer-void', onClick: () => setDialog({ kind: 'action', transfer: x, action: 'void' }) }]} />}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {hasMore && <div className="border-t border-[#E5E3EB] p-3 text-center"><button type="button" className={BTN_PLAIN} onClick={() => setPages((p) => p + 1)}>{t('more')}</button></div>}
        </section>
      )}

      {open && (
        <CashboxDrawer key={open.id} box={open} parentName={boxes.find((b) => b.id === open.parent_cashbox_id)?.name} refreshKey={version}
          canTransfer={canCreate} canEdit={canEdit} canReceive={canVoucher} canPay={canVoucher}
          onClose={() => setOpenId(null)} onTransfer={() => setDialog({ kind: 'transfer', from: open.id })} onEdit={() => setDialog({ kind: 'form', box: open })}
          onToggle={() => { if (open.is_active) setDialog({ kind: 'stop', box: open }); else if (!toggling) void toggle(open); }} />
      )}
      <ExchangeRatePopupButton controlled={{ open: ratesOpen, onClose: () => setRatesOpen(false) }} />
      {dialog?.kind === 'transfer' && <TransferDialog boxes={boxes} fromId={dialog.from} onClose={() => { setDialog(null); void load(); }} onDone={done} onStale={() => void load()} />}
      {dialog?.kind === 'action' && <TransferActionDialog transfer={dialog.transfer} action={dialog.action} boxes={boxes} onClose={() => setDialog(null)} onDone={done} onStale={() => void load()} />}
      {dialog?.kind === 'form' && <CashboxFormDialog box={dialog.box} boxes={boxes} onClose={() => setDialog(null)} onDone={done} />}
      {dialog?.kind === 'stop' && <ToggleBoxDialog box={dialog.box} busy={toggling} onClose={() => setDialog(null)} onConfirm={() => void toggle(dialog.box)} />}
    </div>
  );
};
