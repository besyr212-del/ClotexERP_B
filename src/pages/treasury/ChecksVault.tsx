import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router-dom';
import { FilePlus2, LayoutGrid, Loader2, Printer, Send, Settings2, SlidersHorizontal, Table2, Undo2 } from 'lucide-react';
import { useLiveRefresh } from '../../lib/liveSync';
import { useScreenState } from '../../lib/navState';
import { todayYmd } from '../../lib/businessDate';
import { fmtDate } from '../../lib/dateFormat';
import { roundMoney2 } from '../../lib/statements/moneyRound';
import { SUPPORTED_CURRENCIES, getCurrencyName } from '../../lib/currency';
import { getChecksPortfolioSummary, listChecks, type CheckDto, type ChecksPortfolioSummary, type CheckSortBy, type CheckStatus } from '../../lib/api/checksApi';
import { listCashboxes, type CashboxDto } from '../../lib/api/cashboxesApi';
import { canMatrix } from '../../lib/api/checkImagesApi';
import { usePermissions } from '../../hooks/usePermissions';
import { useToast } from '../../components/NonBlockingToast';
import { RowActionsMenu, type RowActionItem } from '../../components/common/RowActionsMenu';
import { FilterChip } from '../../components/parties/registerUi';
import { CheckImage } from '../../components/treasury/CheckEntryFields';
import { ChecksPrintDialog } from '../../components/treasury/ChecksPrintDialog';
import { CheckDrawer } from '../../components/treasury/CheckDrawer';
import { AddCheckDialog, CheckSettingsDialog, CollectDialog, DepositDialog, EndorseDialog, partyLabel, ReplaceDialog, ReturnDialog } from '../../components/treasury/CheckDialogs';
import { daysLeft, isOpening, nextAction, otherActions, type CheckAction, type CheckPermissions } from '../../components/treasury/checkModel';
import { BTN_PLAIN, BTN_PRIMARY, BTN_SOFT, CARD, Field, FIELD, Money, Tag } from '../../components/treasury/treasuryUi';

type Chip = '' | 'RECEIVED' | 'today' | 'late' | 'DEPOSITED' | 'PAID_OUT' | 'CLEARED' | 'RETURNED';
const CHIPS: Chip[] = ['', 'RECEIVED', 'today', 'late', 'DEPOSITED', 'PAID_OUT', 'CLEARED', 'RETURNED'];
const PAGE = 100;
const SORTS: CheckSortBy[] = ['openFirst', 'amountDesc', 'amountAsc', 'receivedDesc', 'receivedAsc'];
const COMPARE: Record<string, (a: CheckDto, b: CheckDto) => number> = {
  openFirst: (a, b) => a.due_date.localeCompare(b.due_date),
  amountDesc: (a, b) => Number(b.amount) - Number(a.amount),
  amountAsc: (a, b) => Number(a.amount) - Number(b.amount),
  receivedDesc: (a, b) => b.received_date.localeCompare(a.received_date),
  receivedAsc: (a, b) => a.received_date.localeCompare(b.received_date),
};
const ACTION_DIALOGS = { deposit: DepositDialog, collect: CollectDialog, endorse: EndorseDialog, return: ReturnDialog, replace: ReplaceDialog };

const dayBefore = (ymd: string) => new Date(Date.parse(`${ymd}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
const byCurrency = (rows: Array<{ currency: string; count: number; total: number }>) => {
  const out = new Map<string, { currency: string; count: number; total: number }>();
  for (const r of rows) {
    const cur = out.get(r.currency) ?? { currency: r.currency, count: 0, total: 0 };
    out.set(r.currency, { currency: r.currency, count: cur.count + r.count, total: roundMoney2(cur.total + r.total) });
  }
  return [...out.values()];
};

export const ChecksVault: React.FC = () => {
  const { t } = useTranslation('checksVault');
  const { showToast } = useToast();
  const { user } = usePermissions();
  const [urlParams] = useSearchParams();
  const wantedId = urlParams.get('check');
  const urlSearch = urlParams.get('search') ?? '';

  const [rows, setRows] = useState<CheckDto[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const [summary, setSummary] = useState<ChecksPortfolioSummary | null>(null);
  const [boxes, setBoxes] = useState<CashboxDto[]>([]);
  const [version, setVersion] = useState(0);

  const [chip, setChip] = useState<Chip>('');
  const [searchText, setSearchText] = useState(urlSearch);
  const [search, setSearch] = useState(urlSearch);
  const [sortBy, setSortBy] = useState<CheckSortBy>('openFirst');
  const [currency, setCurrency] = useState('');
  const [kind, setKind] = useState<'' | 'NORMAL' | 'OPENING'>('');
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [pages, setPages] = useState(1);
  const [viewMode, setViewMode] = useScreenState<'table' | 'gallery'>('viewMode', 'table');

  const [viewing, setViewing] = useState<CheckDto | null>(null);
  const [action, setAction] = useState<{ kind: CheckAction; check: CheckDto } | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** بترتيب الاختيار: الطباعة تتبعه. */
  const [selected, setSelected] = useState<CheckDto[]>([]);
  const [printing, setPrinting] = useState<CheckDto[] | null>(null);

  const isAccountant = user?.role === 'admin' || user?.role === 'accountant';
  const can = (what: string) => canMatrix(user, 'treasury.checks', what);
  const canVoucher = canMatrix(user, 'treasury.vouchers', 'create');
  const perms: CheckPermissions = { deposit: can('deposit'), collect: can('collect'), endorse: can('endorse') && canVoucher, recordReturn: can('recordReturn'), replace: can('replace'), accountant: isAccountant };

  useEffect(() => { setSearchText(urlSearch); setSearch(urlSearch); }, [urlSearch, wantedId]);
  useEffect(() => {
    const timer = window.setTimeout(() => { setSearch(searchText.trim()); }, 300);
    return () => window.clearTimeout(timer);
  }, [searchText]);
  useEffect(() => { setPages(1); }, [chip, search, sortBy, currency, kind]);

  const request = useRef(0);
  const load = useCallback(async () => {
    const mine = ++request.current;
    const common = { search: search || undefined, kind: kind || undefined, currency: currency || undefined, sortBy, pageSize: PAGE };
    const today = todayYmd();
    // «اليوم» و«المتأخرة» تشملان ما بحوزتنا والمظهّر لمورد: حالتان، والخادم يقبل حالة واحدة بالطلب
    const queries = chip === 'today' || chip === 'late'
      ? (['RECEIVED', 'PAID_OUT'] as CheckStatus[]).map((status) => ({ ...common, status, ...(chip === 'today' ? { dueFrom: today, dueTo: today } : { dueTo: dayBefore(today) }) }))
      : [{ ...common, status: chip || undefined }];
    try {
      const parts = await Promise.all(queries.map((q) => Promise.all(Array.from({ length: pages }, (_, i) => listChecks({ ...q, page: i + 1 })))));
      if (mine !== request.current) return;
      const merged = parts.flatMap((p) => p.flatMap((r) => r.rows));
      if (parts.length > 1) merged.sort(COMPARE[sortBy]);
      setRows(merged);
      setTotal(parts.reduce((sum, p) => sum + p[0].total, 0));
      setFailed(false);
      setVersion((v) => v + 1);
      setViewing((v) => (v ? merged.find((r) => r.id === v.id) ?? v : v));
    } catch (e) {
      if (mine !== request.current) return;
      setFailed(true);
      showToast({ type: 'error', message: e instanceof Error && e.message ? e.message : t('loadFailed') });
    } finally {
      if (mine === request.current) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chip, search, sortBy, currency, kind, pages]);
  const loadSide = useCallback(() => {
    void getChecksPortfolioSummary().then(setSummary).catch(() => undefined);
    void listCashboxes().then((r) => setBoxes(r.data)).catch(() => undefined);
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { loadSide(); }, [loadSide]);

  /** نسخة طازجة من شيك واحد: قد يخرج من الفلتر الحالي بعد تغيّر حالته. */
  const fetchOne = useCallback(async (id: string, hint?: string) => {
    const res = await listChecks({ search: hint, pageSize: 200 });
    return res.rows.find((r) => r.id === id) ?? null;
  }, []);
  const refresh = useCallback(() => {
    void load();
    loadSide();
    setViewing((v) => {
      if (v) void fetchOne(v.id, v.check_no).then((fresh) => { if (fresh) setViewing((cur) => (cur?.id === fresh.id ? fresh : cur)); }).catch(() => undefined);
      return v;
    });
  }, [load, loadSide, fetchOne]);
  useLiveRefresh(['treasury', 'accounts', 'customers', 'suppliers'], refresh);

  // وصول من إشعار الجرس: يُفتح الشيك المعني مرة واحدة لكل رابط
  useEffect(() => {
    if (!wantedId) return;
    void fetchOne(wantedId, urlSearch || undefined).then((hit) => { if (hit) setViewing(hit); }).catch(() => undefined);
  }, [wantedId, urlSearch, fetchOne]);

  const summaryOf = (key: Chip) => {
    if (!summary) return null;
    if (key === 'today') return byCurrency(summary.dueToday);
    if (key === 'late') return byCurrency(summary.late);
    return byCurrency(summary.byStatus.filter((x) => (key ? x.status === key : true)));
  };
  const countOf = (key: Chip) => summaryOf(key)?.reduce((n, x) => n + x.count, 0);

  const dueText = (c: CheckDto) => {
    const d = daysLeft(c);
    if (d === null) return null;
    if (d === 0) return <b className="text-[#B4232F]">{t('due.today')}</b>;
    if (d < 0) return <b className="text-[#B4232F]">{t('due.late', { count: -d })}</b>;
    return <span className={`font-normal ${d <= 7 ? 'text-[#242333]' : 'text-[#68657A]'}`}>{t('due.in', { count: d })}</span>;
  };

  const isSelected = (id: string) => selected.some((c) => c.id === id);
  const toggleSelect = (check: CheckDto) => setSelected((prev) => (prev.some((c) => c.id === check.id) ? prev.filter((c) => c.id !== check.id) : [...prev, check]));
  const run = (kindOf: CheckAction, check: CheckDto) => setAction({ kind: kindOf, check });
  const nextOf = (c: CheckDto) => {
    const next = nextAction(c, perms);
    if (!next) return null;
    return { label: next === 'collect' && c.status === 'PAID_OUT' ? t('next.collectSupplier') : t(`next.${next}`), onClick: () => run(next, c), testId: next === 'replace' ? 'replace-btn' : `next-${next}` };
  };
  const menuOf = (c: CheckDto, testId: string) => {
    const others = otherActions(c, perms);
    const items: RowActionItem[] = [
      ...(others.includes('endorse') ? [{ key: 'endorse', label: t('menu.endorse'), icon: Send, testId: 'endorse-btn', onClick: () => run('endorse', c) }] : []),
      ...(can('print') ? [
        { key: 'print', label: t('print.button'), icon: Printer, testId: 'check-print', onClick: () => setPrinting([c]) },
        { key: 'select', label: isSelected(c.id) ? t('menu.unselect') : t('menu.select'), icon: Printer, testId: 'check-select', onClick: () => toggleSelect(c) },
      ] : []),
      ...(others.includes('return') ? [{ key: 'return', label: c.status === 'CLEARED' ? t('returnAfterClear.button') : c.status === 'PAID_OUT' ? t('closeReturn.button') : t('menu.return'), icon: Undo2, danger: true, testId: c.status === 'CLEARED' ? 'return-after-clear' : 'return-btn', onClick: () => run('return', c) }] : []),
    ];
    return <RowActionsMenu secondary label="⋯" ariaLabel={`${t('options')} ${c.check_no}`} testId={testId} items={items} />;
  };
  const pageMenu: RowActionItem[] = [
    viewMode === 'table'
      ? { key: 'gallery', label: t('menu.gallery'), icon: LayoutGrid, testId: 'view-gallery', onClick: () => setViewMode('gallery') }
      : { key: 'table', label: t('menu.table'), icon: Table2, testId: 'view-table', onClick: () => setViewMode('table') },
    ...(can('create') ? [{ key: 'add', label: t('addWithoutVoucher'), icon: FilePlus2, testId: 'check-add-btn', onClick: () => setAddOpen(true) }] : []),
    ...(can('settings') ? [{ key: 'settings', label: t('settings.title'), icon: Settings2, testId: 'check-settings-btn', onClick: () => setSettingsOpen(true) }] : []),
  ];

  const totals = useMemo(() => byCurrency(rows.map((r) => ({ currency: r.currency_code, count: 1, total: Number(r.amount) || 0 }))), [rows]);
  const kpi = (key: Chip, label: string, first = false) => {
    const lines = summaryOf(key);
    const count = lines?.reduce((n, x) => n + x.count, 0) ?? 0;
    const alarm = key === 'late' && count > 0;
    return (
      <button type="button" aria-pressed={chip === key} data-testid={`kpi-${key}`} onClick={() => setChip(chip === key ? '' : key)}
        className={`flex min-w-0 flex-col items-stretch justify-start rounded-xl border bg-white px-3.5 py-3 text-start transition hover:border-[#B9A9DC] ${chip === key ? 'border-[#54349A] ring-1 ring-[#54349A]' : 'border-[#E5E3EB]'} ${first ? 'max-md:col-span-2' : ''}`}>
        <span className="flex flex-wrap justify-between gap-x-1.5 text-sm font-bold"><span>{label}</span>{lines && <span className="font-semibold text-[#68657A]">{t('count', { count })}</span>}</span>
        {lines?.length ? lines.map((x) => <span key={x.currency} className={`text-[21px] font-extrabold leading-snug max-md:text-lg ${alarm ? 'text-[#B4232F]' : ''}`}><Money value={x.total} currency={x.currency} /></span>) : <span className="text-[21px] font-extrabold leading-snug text-[#68657A]">—</span>}
      </button>
    );
  };
  const ActionDialog = action ? ACTION_DIALOGS[action.kind] : null;
  const hasFilter = !!currency || !!kind || sortBy !== 'openFirst';

  return (
    <div className="mx-auto max-w-[1240px] space-y-4 text-[#242333]">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="min-w-max flex-1 text-[25px] font-bold leading-tight">{t('pageTitle')}</h2>
        {canVoucher && <Link to="/bonds/collection?method=check" className={BTN_PRIMARY} data-testid="receive-check">{t('receive')}</Link>}
        <RowActionsMenu secondary label="⋯" ariaLabel={t('options')} testId="checks-menu" items={pageMenu} />
      </div>

      <div className="grid grid-cols-2 gap-2.5 md:grid-cols-3" data-testid="checks-portfolio-summary">
        {kpi('RECEIVED', t('kpi.RECEIVED'), true)}{kpi('DEPOSITED', t('kpi.DEPOSITED'))}{kpi('late', t('kpi.late'))}
      </div>

      <section className={CARD}>
        <div className="space-y-2.5 p-3">
          <div className="flex gap-2">
            <input className={FIELD} value={searchText} onChange={(e) => setSearchText(e.target.value)} placeholder={t('searchHint')} aria-label={t('searchHint')} data-testid="checks-search" />
            <button type="button" className={`${hasFilter ? BTN_SOFT : BTN_PLAIN} shrink-0`} aria-expanded={filtersOpen} onClick={() => setFiltersOpen((v) => !v)} data-testid="checks-filter"><SlidersHorizontal className="h-4 w-4" />{t('filter')}</button>
          </div>
          <div className="flex gap-1.5 overflow-x-auto p-0.5 [scrollbar-width:none] [&>button]:shrink-0">
            {CHIPS.map((key) => <FilterChip key={key || 'all'} on={chip === key} count={countOf(key)} onClick={() => setChip(key)} testId={`chip-${key || 'all'}`}>{t(`chip.${key || 'all'}`)}</FilterChip>)}
          </div>
          {filtersOpen && (
            <div className="grid gap-2.5 border-t border-[#E5E3EB] pt-2.5 md:grid-cols-3">
              <Field label={t('filters.sortBy')}><select className={FIELD} value={sortBy} onChange={(e) => setSortBy(e.target.value as CheckSortBy)}>{SORTS.map((s) => <option key={s} value={s}>{t(s === 'openFirst' ? 'sort.dueDate' : `sort.${s}`)}</option>)}</select></Field>
              <Field label={t('form.currency')}><select className={FIELD} value={currency} data-testid="checks-currency-filter" onChange={(e) => setCurrency(e.target.value)}><option value="">{t('allCurrencies')}</option>{SUPPORTED_CURRENCIES.map((c) => <option key={c.code} value={c.code}>{getCurrencyName(c.code)}</option>)}</select></Field>
              <Field label={t('kind.label')}><select className={FIELD} value={kind} data-testid="checks-kind-filter" onChange={(e) => setKind(e.target.value as typeof kind)}><option value="">{t('chip.all')}</option><option value="NORMAL">{t('kind.NORMAL')}</option><option value="OPENING">{t('kind.openingShort')}</option></select></Field>
            </div>
          )}
        </div>

        {loading ? <div className="flex justify-center border-t border-[#E5E3EB] py-12 text-[#68657A]"><Loader2 className="h-6 w-6 animate-spin" /></div>
          : failed && !rows.length ? <div className="space-y-3 border-t border-[#E5E3EB] py-9 text-center font-bold text-rose-700"><p>{t('loadFailed')}</p><button type="button" className={BTN_PLAIN} onClick={() => void load()}>{t('retry')}</button></div>
            : !rows.length ? <p className="border-t border-[#E5E3EB] px-4 py-9 text-center text-[#68657A]">{t('emptyState')}</p>
              : viewMode === 'gallery' ? (
                <div className="grid gap-2.5 border-t border-[#E5E3EB] p-3 sm:grid-cols-[repeat(auto-fill,minmax(240px,1fr))]">
                  {rows.map((c) => (
                    <button key={c.id} type="button" onClick={() => setViewing(c)} className="min-w-0 overflow-hidden rounded-xl border border-[#E5E3EB] bg-white text-start hover:border-[#B9A9DC]">
                      {c.has_image ? <CheckImage checkId={c.id} className="h-32 w-full object-cover" /> : <span className="flex h-32 items-center justify-center bg-[#F8F8FA] text-sm text-[#68657A]">{t('gallery.noImage')}</span>}
                      <span className="block space-y-0.5 px-3 py-2.5">
                        <b className="block break-words"><bdi>{partyLabel(c)}</bdi></b>
                        <span className="block text-lg font-extrabold"><Money value={c.amount} currency={c.currency_code} /></span>
                        <span className="flex flex-wrap items-center gap-1.5 text-[13px]"><Tag kind={c.status}>{t(`st.${c.status}`)}</Tag>{dueText(c)}</span>
                      </span>
                    </button>
                  ))}
                </div>
              ) : (
                <table className="w-full border-collapse max-lg:block">
                  <thead className="max-lg:hidden">
                    <tr className="border-y border-[#E5E3EB] bg-[#F8F8FA] text-[13px] text-[#68657A] [&>th]:px-3 [&>th]:py-2 [&>th]:text-start">
                      <th className="w-11" aria-label={t('menu.select')} /><th>{t('table.from')}</th><th>{t('table.check')}</th><th>{t('col.amount')}</th><th>{t('col.dueDate')}</th><th>{t('col.status')}</th><th aria-label={t('col.actions')} />
                    </tr>
                  </thead>
                  <tbody className="max-lg:block">
                    {rows.map((c) => {
                      const next = nextOf(c);
                      return (
                        <tr key={c.id} data-testid={`check-row-${c.check_no}`} onClick={(e) => { if (!(e.target as HTMLElement).closest('button,a,input')) setViewing(c); }}
                          className={`cursor-pointer border-t border-[#E5E3EB] hover:bg-[#FCFBFE] max-lg:grid max-lg:grid-cols-[minmax(0,1fr)_auto] max-lg:gap-x-3 max-lg:gap-y-1 max-lg:px-3.5 max-lg:py-3 lg:first:border-t-0 lg:[&>td]:px-3 lg:[&>td]:py-2 ${isSelected(c.id) ? 'bg-[#F1EDFA]' : ''}`}>
                          <td className="max-lg:hidden"><input type="checkbox" className="h-5 w-5 align-middle accent-[#54349A]" checked={isSelected(c.id)} onChange={() => toggleSelect(c)} aria-label={`${t('menu.select')} ${c.check_no}`} /></td>
                          <td className="min-w-0 max-lg:[grid-area:1/1]">
                            <button type="button" data-testid="check-details-btn" onClick={() => setViewing(c)} className="block break-words text-start text-base font-bold text-[#54349A] hover:underline"><bdi>{partyLabel(c)}</bdi></button>
                            {c.status === 'PAID_OUT' && c.endorsed_to_name && <span className="block text-[13px] text-[#68657A]">{t('detail.endorsed')}: <bdi>{c.endorsed_to_name}</bdi></span>}
                          </td>
                          <td className="min-w-0 max-lg:[grid-area:2/1]"><bdi dir="ltr" className="whitespace-nowrap tabular-nums">{c.check_no}</bdi> <span className="text-[#68657A]"><bdi>{c.bank_name}</bdi></span>{isOpening(c) && <> <span className="inline-block whitespace-nowrap rounded-md bg-[#FEF3C7] px-2 py-0.5 text-[13px] font-bold text-[#8A3D0C]">{t('kind.openingShort')}</span></>}</td>
                          <td className="text-lg font-extrabold max-lg:text-end max-lg:[grid-area:1/2]"><Money value={c.amount} currency={c.currency_code} /></td>
                          <td className="max-lg:[grid-area:3/1/4/3]"><bdi dir="ltr" className="whitespace-nowrap tabular-nums">{fmtDate(c.due_date)}</bdi> <span className="whitespace-nowrap text-[13px] lg:block">{dueText(c)}</span></td>
                          <td className="max-lg:text-end max-lg:[grid-area:2/2]"><Tag kind={c.status}>{t(`st.${c.status}`)}</Tag></td>
                          <td className="max-lg:[grid-area:4/1/5/3]">
                            <div className="flex items-center justify-end gap-1.5 max-lg:mt-1">
                              {next && <button type="button" className={`${BTN_SOFT} max-lg:flex-1`} data-testid={next.testId} onClick={next.onClick}>{next.label}</button>}
                              {menuOf(c, 'check-menu')}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
        {rows.length > 0 && !loading && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-[#E5E3EB] px-3.5 py-2.5 text-sm text-[#68657A]" data-testid="checks-footer">
            <span>{rows.length < total ? t('shownOf', { shown: rows.length, total }) : t('count', { count: total })}</span>
            {totals.map((x) => <Money key={x.currency} value={x.total} currency={x.currency} className="font-bold text-[#242333]" />)}
            {rows.length < total && <button type="button" className={`${BTN_PLAIN} ms-auto`} onClick={() => setPages((p) => p + 1)}>{t('more')}</button>}
          </div>
        )}
      </section>

      {selected.length > 0 && (
        <div className="h-20 sm:h-14"><div className="fixed bottom-[76px] left-1/2 z-30 flex w-[min(92vw,560px)] -translate-x-1/2 items-center gap-2 rounded-xl bg-[#242333] px-3.5 py-2.5 text-white shadow-xl sm:bottom-5" data-testid="print-bar">
          <span className="flex-1 font-bold">{t('selectedCount', { count: selected.length })}</span>
          <button type="button" className={`${BTN_PLAIN} border-white`} data-testid="print-selected" onClick={() => setPrinting(selected)}>{t('print.button')}</button>
          <button type="button" className="min-h-11 rounded-[9px] px-3 text-sm font-bold text-white hover:bg-white/10" onClick={() => setSelected([])}>{t('cancel')}</button>
        </div></div>
      )}

      {viewing && (
        <CheckDrawer key={viewing.id} check={viewing} boxes={boxes} due={dueText(viewing)} version={version} canEditBeneficiary={isAccountant && can('edit')}
          next={nextOf(viewing)} menu={menuOf(viewing, 'check-drawer-menu')} onChanged={refresh} onClose={() => setViewing(null)} />
      )}
      {action && ActionDialog && <ActionDialog check={action.check} boxes={boxes} onClose={() => setAction(null)} onDone={() => { setAction(null); refresh(); }} onStale={refresh} />}
      {addOpen && <AddCheckDialog canOpening={isAccountant} onClose={() => setAddOpen(false)} onDone={() => { setAddOpen(false); refresh(); }} />}
      {settingsOpen && <CheckSettingsDialog onClose={() => setSettingsOpen(false)} />}
      {printing && (
        <ChecksPrintDialog checks={printing} onReorder={setPrinting}
          onRemove={(id) => setPrinting((prev) => { const next = (prev ?? []).filter((c) => c.id !== id); return next.length ? next : null; })} onClose={() => setPrinting(null)} />
      )}
    </div>
  );
};

export default ChecksVault;
