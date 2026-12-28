import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ClipboardCheck, Eye, EyeOff, FileSpreadsheet, Loader2, Lock, RefreshCw, ScanLine } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useToast } from '../../components/NonBlockingToast';
import { ConfirmDialog } from '../../components/common/ClotexModal';
import { DateSortToggle } from '../../components/common/DateSortToggle';
import { RowActionsMenu } from '../../components/common/RowActionsMenu';
import { ClassificationFilter, classFilterParams, EMPTY_CLASS_FILTER, type ClassFilter } from '../../components/inventory/ClassificationFilter';
import { fmtQty, useUnitLabels } from '../../components/inventory/RollEntry';
import { entryFieldClass, SalesLineSheet, SalesScanBox } from '../../components/invoices/SalesEntryLayout';
import {
  closeStocktake, createStocktake, getStocktake, getStocktakeReport, listStocktakes, scanStocktake,
  type ScanResultKind, type StocktakeReport, type StocktakeRollRow, type StocktakeScanResult, type StocktakeSummary,
} from '../../lib/api/stocktakeApi';
import { listWarehouses, type ApiWarehouse } from '../../lib/api/warehousesApi';
import { parseBarcodeList } from '../../lib/bulkBarcode';
import { fmtDateTime } from '../../lib/dateFormat';
import { displayItemCode } from '../../lib/importDisplay';
import { useLiveRefresh } from '../../lib/liveSync';
import { useScreenState } from '../../lib/navState';
import { normalizeScannedPayload, parseRollIdentityQrPayload, playWarningBeep } from '../../lib/rollScan';
import { matchRank } from '../../lib/searchNormalize';
import { useDateSort } from '../../lib/useDateSort';
import { useScanQueue, type ScanOutcome } from '../../lib/useScanQueue';

const CARD = 'rounded-xl border border-[#E5E3EB] bg-white';
const PRIMARY = 'inline-flex min-h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] bg-[#54349A] px-4 text-sm font-bold text-white transition hover:bg-[#462A84] disabled:opacity-50';
const SECONDARY = 'inline-flex min-h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-[9px] border border-[#E5E3EB] bg-white px-3.5 text-sm font-bold text-[#242333] transition hover:bg-[#F8F8FA] disabled:opacity-50';
const RESULT_CLASS: Record<ScanResultKind, string> = {
  COUNTED: 'bg-emerald-100 text-emerald-800',
  DUPLICATE: 'bg-[#EEEDF2] text-[#68657A]',
  OTHER_WAREHOUSE: 'bg-amber-100 text-amber-800',
  NOT_IN_STOCK: 'bg-rose-100 text-rose-800',
  UNKNOWN: 'bg-rose-100 text-rose-800',
};
/** حد الباركودات في طلب التسجيل الواحد على الخادم 2000. */
const SCAN_BATCH = 1000;
const FEED_SIZE = 60;
const ROWS_STEP = 100;

/** اسم عربي داخل سطر تركي (وبالعكس) لا يقلب ترتيب الكمية بعده. */
const isolate = (value: string) => (value ? `\u2068${value}\u2069` : '');
const messageOf = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback);

const StatusBadge = ({ status }: { status: StocktakeSummary['status'] }) => {
  const { t } = useTranslation('stocktake');
  return (
    <span className={`inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-bold ${status === 'OPEN' ? 'bg-amber-100 text-amber-800' : 'bg-[#EEEDF2] text-[#68657A]'}`}>
      {status === 'CLOSED' && <Lock className="h-3 w-3" />} {t(`status_${status}`)}
    </span>
  );
};

/** الجرد: قائمة الجلسات + جلسة جديدة. */
export const StocktakeList = () => {
  const { t } = useTranslation('stocktake');
  const { showToast } = useToast();
  const navigate = useNavigate();
  const [rows, setRows] = useState<StocktakeSummary[] | null>(null);
  const [warehouses, setWarehouses] = useState<ApiWarehouse[]>([]);
  const [warehouseId, setWarehouseId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [dateSort, setDateSort] = useDateSort('stocktake');

  const load = useCallback(() => {
    void listStocktakes(dateSort).then((list) => { setRows(list); setError(''); }).catch((e) => setError(messageOf(e, t('err_load'))));
  }, [dateSort, t]);
  useEffect(load, [load]);
  useLiveRefresh(['inventory'], load);
  useEffect(() => { void listWarehouses({ status: 'active' }).then(setWarehouses).catch(() => undefined); }, []);

  const start = async () => {
    if (busy) return;
    setBusy(true);
    try {
      navigate(`/inventory/stocktake/${(await createStocktake(warehouseId)).id}`);
    } catch (e) {
      showToast({ type: 'error', message: messageOf(e, t('err_create')) });
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-5xl space-y-3.5">
      <div>
        <h2 className="text-xl font-bold text-[#242333] sm:text-2xl">{t('title')}</h2>
        <p className="text-sm text-[#68657A]">{t('note')}</p>
      </div>
      <section className={`${CARD} flex gap-2 p-3.5`}>
        <select data-testid="stocktake-warehouse" aria-label={t('choose')} className={`${entryFieldClass()} min-w-0 sm:max-w-sm`} value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
          <option value="">{t('choose')}</option>
          {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
        </select>
        <button type="button" data-testid="stocktake-start" disabled={busy || !warehouseId} onClick={() => void start()} className={PRIMARY}>
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ScanLine className="h-4 w-4" />} {t(busy ? 'starting' : 'start')}
        </button>
      </section>
      {error && <p role="alert" className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm font-bold text-rose-800">{error}</p>}
      <section className={`${CARD} overflow-hidden`}>
        <div className="flex justify-end border-b border-[#E5E3EB] px-3.5 py-2"><DateSortToggle value={dateSort} onChange={setDateSort} /></div>
        {!rows && !error && <Loader2 className="mx-auto my-12 h-6 w-6 animate-spin text-[#54349A]" />}
        {rows?.length === 0 && <p className="flex flex-col items-center gap-2 py-12 text-sm font-semibold text-[#68657A]"><ClipboardCheck className="h-7 w-7" /> {t('listEmpty')}</p>}
        {rows && rows.length > 0 && (
          <>
            <ul className="divide-y divide-[#E5E3EB] sm:hidden">
              {rows.map((r) => (
                <li key={r.id}>
                  <Link data-testid="stocktake-card" to={`/inventory/stocktake/${r.id}`} className="block space-y-1 p-3.5">
                    <span className="flex items-center justify-between gap-2"><bdi dir="ltr" className="font-bold text-[#54349A]">{r.sessionNo}</bdi><StatusBadge status={r.status} /></span>
                    <span className="block font-bold text-[#242333]">{r.warehouseName}</span>
                    <span className="block text-sm text-[#68657A]"><bdi dir="ltr">{fmtDateTime(r.createdAt)}</bdi> · {t('countedN', { n: r.counted ?? 0 })}</span>
                  </Link>
                </li>
              ))}
            </ul>
            <table className="hidden w-full border-collapse text-start text-sm sm:table">
              <thead>
                <tr className="bg-[#F8F8FA] text-[13px] text-[#68657A] [&>th]:px-3.5 [&>th]:py-2.5 [&>th]:text-start [&>th]:font-bold">
                  <th>{t('colNo')}</th><th>{t('colWarehouse')}</th><th>{t('colDate')}</th><th>{t('colCounted')}</th><th>{t('colStatus')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} data-testid="stocktake-row" onClick={() => navigate(`/inventory/stocktake/${r.id}`)} className="cursor-pointer border-t border-[#E5E3EB] hover:bg-[#F8F8FA] [&>td]:px-3.5 [&>td]:py-2.5">
                    <td><Link onClick={(e) => e.stopPropagation()} className="font-bold text-[#54349A] hover:underline" to={`/inventory/stocktake/${r.id}`}><bdi dir="ltr">{r.sessionNo}</bdi></Link></td>
                    <td className="font-bold">{r.warehouseName}</td>
                    <td className="whitespace-nowrap"><bdi dir="ltr">{fmtDateTime(r.createdAt)}</bdi></td>
                    <td className="font-bold"><bdi dir="ltr">{r.counted ?? 0}</bdi></td>
                    <td><StatusBadge status={r.status} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </section>
    </div>
  );
};

type Tab = 'missing' | 'extras' | 'counted';
const byWeight = (r: { entry_basis?: string | null }) => r.entry_basis === 'WEIGHT';
/** أتواب الوزن كميتها بالكيلو فلا تدخل في الأمتار. */
const totalsOf = (rows: StocktakeRollRow[]) => rows.reduce((sum, r) => {
  if (byWeight(r)) sum.kg += Number(r.length_m) || 0; else sum.meters += Number(r.length_m) || 0;
  return sum;
}, { meters: 0, kg: 0 });

/** قائمة باركودات من قارئ أو ملف: تُسجَّل بطلب واحد. */
const ListSheet = ({ onSubmit, onClose }: { onSubmit: (codes: string[]) => Promise<boolean>; onClose: () => void }) => {
  const { t } = useTranslation('stocktake');
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const { unique } = parseBarcodeList(text);
  const submit = async () => {
    setBusy(true);
    if (await onSubmit(unique)) onClose(); else setBusy(false);
  };
  return (
    <SalesLineSheet title={t('listTitle')} testId="stocktake-list" onClose={onClose} onDone={() => void submit()} doneDisabled={busy || !unique.length} doneLabel={t(busy ? 'listBusy' : 'listAdd', { n: unique.length })}>
      <textarea data-autofocus dir="ltr" rows={8} aria-label={t('listTitle')} placeholder={t('listPlaceholder')} className={entryFieldClass()} value={text} onChange={(e) => setText(e.target.value)} />
    </SalesLineSheet>
  );
};

/** جلسة جرد: مسح الأتواب + عدّادات + تقرير الناقص/الزائد. */
export const StocktakeDetailPage = () => {
  const { t } = useTranslation('stocktake');
  const { t: tEntry } = useTranslation('invoices');
  const { showToast } = useToast();
  const [meter, kg] = useUnitLabels();
  const { id = '' } = useParams();
  const [session, setSession] = useState<StocktakeSummary | null>(null);
  const [feed, setFeed] = useState<Array<StocktakeScanResult & { key: number }>>([]);
  const feedKey = useRef(0);
  const [error, setError] = useState('');
  const [listOpen, setListOpen] = useState(false);
  const [hideExpected, setHideExpected] = useScreenState('hideExpected', false);
  const [closing, setClosing] = useState<'ask' | 'busy' | null>(null);
  const [report, setReport] = useState<StocktakeReport | null>(null);
  const [reportBusy, setReportBusy] = useState(false);
  const [availableOnly, setAvailableOnly] = useState(false);
  const [classFilter, setClassFilter] = useState<ClassFilter>(EMPTY_CLASS_FILTER);
  const [tab, setTab] = useScreenState<Tab>('tab', 'missing');
  const [search, setSearch] = useState('');
  const [shown, setShown] = useState(ROWS_STEP);
  const scanRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(async () => {
    try { setSession(await getStocktake(id)); } catch (e) { setError(messageOf(e, t('err_load'))); }
  }, [id, t]);
  useEffect(() => { void refresh(); }, [refresh]);
  // أكثر من شخص يجرد المستودع نفسه: العدّادات تتبع قراءات الجميع
  useLiveRefresh(['inventory'], () => { if (session?.status === 'OPEN') void refresh(); });

  const open = session?.status === 'OPEN';
  const closed = session?.status === 'CLOSED';
  useEffect(() => { if (open && window.matchMedia('(pointer: fine)').matches) scanRef.current?.focus(); }, [open]);

  const record = async (codes: string[]) => {
    const { results, summary } = await scanStocktake(id, codes);
    setFeed((prev) => [...results.map((r) => ({ ...r, key: ++feedKey.current })).reverse(), ...prev].slice(0, FEED_SIZE));
    setSession(summary);
    return results;
  };
  const describe = (r: StocktakeScanResult) => [
    isolate([r.itemName, displayItemCode(r.itemCode), r.colorName].filter(Boolean).join(' ')),
    r.lengthM != null ? isolate(`${fmtQty(r.lengthM)} ${r.entryBasis === 'WEIGHT' ? kg : meter}`) : '',
  ].filter(Boolean).join(' · ');

  /** كل قراءة بدورها: لا تضيع قراءة وصلت والسابقة قيد التسجيل. */
  const scan = useScanQueue(async (rawValue): Promise<ScanOutcome> => {
    const raw = normalizeScannedPayload(rawValue);
    const qr = parseRollIdentityQrPayload(raw);
    const barcode = qr ? qr.barcode : raw;
    if (!barcode) return { ok: false, message: raw ? tEntry('entry.scanUnsupported') : '' };
    try {
      const [result] = await record([barcode]);
      if (result.result === 'COUNTED') return { ok: true, message: [barcode, describe(result)].filter(Boolean).join(' · ') };
      playWarningBeep();
      return { ok: false, message: t('scanMessage', { barcode, reason: t(`result_${result.result}`) }) };
    } catch (e) {
      playWarningBeep();
      return { ok: false, message: t('scanMessage', { barcode, reason: messageOf(e, t('err_scan')) }) };
    }
  }, (raw) => t('scanMessage', { barcode: raw, reason: t('err_scan') }));

  const recordList = async (codes: string[]) => {
    let ok = 0;
    try {
      for (let i = 0; i < codes.length; i += SCAN_BATCH) ok += (await record(codes.slice(i, i + SCAN_BATCH))).filter((r) => r.result === 'COUNTED').length;
      showToast({ type: ok === codes.length ? 'success' : 'warning', message: t('listDone', { ok, n: codes.length }) });
      return true;
    } catch (e) {
      showToast({ type: 'error', message: messageOf(e, t('err_scan')) });
      return false;
    }
  };

  const reportSeq = useRef(0);
  const loadReport = useCallback(async (filter: ClassFilter, onlyAvailable: boolean) => {
    const seq = ++reportSeq.current;
    setReportBusy(true);
    try {
      const params = classFilterParams(filter);
      const next = await getStocktakeReport(id, { season: params.season, patternId: params.patternId, availableOnly: onlyAvailable });
      if (seq === reportSeq.current) { setReport(next); setShown(ROWS_STEP); }
    } catch (e) {
      if (seq === reportSeq.current) showToast({ type: 'error', message: messageOf(e, t('err_report')) });
    } finally {
      if (seq === reportSeq.current) setReportBusy(false);
    }
  }, [id, showToast, t]);
  useEffect(() => { if (closed) void loadReport(EMPTY_CLASS_FILTER, false); }, [closed, loadReport]);

  const close = async () => {
    setClosing('busy');
    try {
      await closeStocktake(id);
      showToast({ type: 'success', message: t('closed', { no: session?.sessionNo }) });
      setReport(null);
      setHideExpected(false);
    } catch (e) {
      showToast({ type: 'error', message: messageOf(e, t('err_close')) });
    } finally {
      setClosing(null);
      void refresh();
    }
  };

  const exportXlsx = async () => {
    if (!report) return;
    const XLSX = await import('xlsx');
    const wb = XLSX.utils.book_new();
    const { session: s } = report;
    const head = (key: Tab, count: number, rows?: StocktakeRollRow[]): Array<Array<string | number>> => {
      const sum = totalsOf(rows ?? []);
      return [
        [t('x_title', { tab: t(`tab_${key}`) })],
        [t('colNo'), s.sessionNo, t('colWarehouse'), s.warehouseName ?? ''],
        [t('x_opened'), s.createdAt ? fmtDateTime(s.createdAt) : '', t('x_closed'), s.closedAt ? fmtDateTime(s.closedAt) : t('x_open')],
        [t('x_rolls'), Math.max(count, Number(s[key]) || 0), ...(rows ? [t('x_meters'), Math.round(sum.meters * 1000) / 1000, t('x_kg'), Math.round(sum.kg * 1000) / 1000] : [])],
        // جرد أُغلق قبل رفع حد الـ5000: لقطته ناقصة الصفوف، فيُذكر ذلك
        (Number(s[key]) || 0) > count ? [t('limited', { shown: count, total: s[key] })] : [],
      ];
    };
    const rollSheet = (key: Tab, rows: StocktakeRollRow[]) => XLSX.utils.aoa_to_sheet([
      ...head(key, rows.length, rows),
      [t('x_barcode'), t('x_material'), t('x_code'), t('x_color'), t('x_meters'), t('x_kg'), t('x_weight'), t('x_status')],
      ...rows.map((r) => [r.barcode, r.item_name ?? '', displayItemCode(r.internal_code), r.color_name ?? '', byWeight(r) ? '' : Number(r.length_m) || 0, byWeight(r) ? Number(r.length_m) || 0 : '', Number(r.weight_kg) || 0,
        r.status === 'AVAILABLE' ? t('x_available') : r.status === 'RESERVED' ? t('x_reserved') : t('result_NOT_IN_STOCK')]),
    ]);
    const extrasSheet = XLSX.utils.aoa_to_sheet([
      ...head('extras', report.extras.length),
      [t('x_barcode'), t('x_result'), t('x_material'), t('colWarehouse')],
      ...report.extras.map((e) => [e.barcode, t(`result_${e.result}`), e.item_name ?? '', e.warehouse_name ?? '']),
    ]);
    XLSX.utils.book_append_sheet(wb, rollSheet('missing', report.missing), t('tab_missing'));
    XLSX.utils.book_append_sheet(wb, extrasSheet, t('tab_extras'));
    XLSX.utils.book_append_sheet(wb, rollSheet('counted', report.counted), t('tab_counted'));
    XLSX.writeFile(wb, `${s.sessionNo}.xlsx`);
  };

  const rolls = useMemo(() => (report && tab !== 'extras' ? report[tab].filter((r) => matchRank(search, [r.item_name, displayItemCode(r.internal_code), r.color_name, r.barcode]) !== null) : []), [report, tab, search]);
  const extras = useMemo(() => (report && tab === 'extras' ? report.extras.filter((r) => matchRank(search, [r.item_name, r.warehouse_name, r.barcode]) !== null) : []), [report, tab, search]);
  const count = tab === 'extras' ? extras.length : rolls.length;
  const total = totalsOf(rolls);

  if (!session) return <p role={error ? 'alert' : 'status'} className="py-24 text-center text-sm font-semibold text-[#68657A]">{error || t('loading')}</p>;

  const blind = open && hideExpected;
  const progress = session.expected ? Math.min(100, Math.round(((session.counted ?? 0) / ((session.counted ?? 0) + (session.missing ?? 0) || 1)) * 100)) : 0;
  const figures: Array<[string, number, string]> = [
    ...(blind ? [] : [['expected', session.expected ?? 0, 'text-[#242333]'] as [string, number, string]]),
    ['counted', session.counted ?? 0, 'text-emerald-700'],
    ...(blind ? [] : [['missing', session.missing ?? 0, 'text-rose-700'] as [string, number, string]]),
    ['extras', session.extras ?? report?.extras.length ?? 0, 'text-amber-700'],
  ];

  return (
    <div className="mx-auto max-w-5xl space-y-3.5" data-nav-skip="">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1"><h2 className="text-xl font-bold text-[#242333] sm:text-2xl">{session.warehouseName}</h2><StatusBadge status={session.status} /></div>
          <p className="text-sm text-[#68657A]"><bdi dir="ltr">{session.sessionNo}</bdi> · {closed && session.closedAt ? t('closedAt', { date: fmtDateTime(session.closedAt) }) : t('openedAt', { date: fmtDateTime(session.createdAt) })}</p>
        </div>
        {open && (
          <div className="flex shrink-0 items-center gap-2">
            <button type="button" data-testid="stocktake-close" onClick={() => setClosing('ask')} className={SECONDARY}><Lock className="h-4 w-4" /> {t('close')}</button>
            <RowActionsMenu ariaLabel={t('actions')} items={[{ key: 'blind', label: t(hideExpected ? 'showExpected' : 'hideExpected'), icon: hideExpected ? Eye : EyeOff, onClick: () => { setHideExpected(!hideExpected); setReport(null); } }]} />
          </div>
        )}
      </div>

      <section className={`${CARD} p-3.5`}>
        <dl className="flex justify-between gap-3 text-center">
          {figures.map(([key, value, tone]) => (
            <div key={key} data-testid={`stocktake-${key}`} className="min-w-0 flex-1">
              <dt className="truncate text-xs font-bold text-[#68657A] sm:text-sm">{t(key)}</dt>
              <dd className={`text-2xl font-extrabold leading-tight sm:text-3xl ${tone}`}><bdi dir="ltr">{value.toLocaleString('en-US')}</bdi></dd>
            </div>
          ))}
        </dl>
        {blind
          ? <p className="mt-2 text-center text-xs font-semibold text-[#68657A]">{t('hiddenHint')}</p>
          : <div role="progressbar" aria-label={t('progress')} aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100} className="mt-3 h-2 overflow-hidden rounded-full bg-[#EEEDF2]"><div className="h-full bg-emerald-500" style={{ width: `${progress}%` }} /></div>}
      </section>

      {open && (
        <>
          <SalesScanBox inputRef={scanRef} onScan={scan.enqueue} pending={scan.pending} stockLoading={false} disabled={closing === 'busy'} onBulk={() => setListOpen(true)} />
          <section className={`${CARD} p-3.5`} data-testid="stocktake-feed">
            <h3 className="mb-1 text-[17px] font-bold text-[#242333]">{t('feed')}</h3>
            {!feed.length && <p className="py-3 text-sm font-semibold text-[#68657A]">{t('feedEmpty')}</p>}
            <ul className="max-h-72 divide-y divide-[#E5E3EB] overflow-auto">
              {feed.map((r) => (
                <li key={r.key} className="flex items-center gap-3 py-2 text-sm">
                  <span className="min-w-0 flex-1"><bdi dir="ltr" className="font-bold text-[#242333]">{r.barcode}</bdi><span className="block break-words text-[#68657A]">{describe(r)}</span></span>
                  <span className={`max-w-[45%] shrink-0 rounded-xl px-2.5 py-0.5 text-center text-xs font-bold ${RESULT_CLASS[r.result]}`}>{t(`result_${r.result}`)}</span>
                </li>
              ))}
            </ul>
          </section>
        </>
      )}

      {!blind && !report && !closed && (
        <button type="button" data-testid="stocktake-report" disabled={reportBusy} onClick={() => void loadReport(classFilter, availableOnly)} className={`${SECONDARY} w-full sm:w-auto`}>
          {reportBusy && <Loader2 className="h-4 w-4 animate-spin" />} {t('report')}
        </button>
      )}
      {closed && !report && reportBusy && <Loader2 className="mx-auto my-8 h-6 w-6 animate-spin text-[#54349A]" />}

      {!blind && report && (
        <section className={`${CARD} overflow-hidden`} data-testid="stocktake-report-panel">
          <div className="space-y-2.5 border-b border-[#E5E3EB] p-3.5">
            <div className="flex flex-wrap items-center gap-2">
              {(['missing', 'extras', 'counted'] as const).map((key) => (
                <button key={key} type="button" data-testid={`stocktake-tab-${key}`} aria-pressed={tab === key} onClick={() => { setTab(key); setShown(ROWS_STEP); }}
                  className={`min-h-9 rounded-full border px-3.5 text-sm font-bold ${tab === key ? 'border-[#54349A] bg-[#54349A] text-white' : 'border-[#E5E3EB] bg-white text-[#68657A] hover:bg-[#F8F8FA]'}`}>
                  {t(`tab_${key}`)} <bdi dir="ltr">{report[key].length}</bdi>
                </button>
              ))}
              <span className="ms-auto flex gap-2">
                {open && <button type="button" aria-label={t('reportRefresh')} title={t('reportRefresh')} disabled={reportBusy} onClick={() => void loadReport(classFilter, availableOnly)} className={`${SECONDARY} px-3`}><RefreshCw className={`h-4 w-4 ${reportBusy ? 'animate-spin' : ''}`} /></button>}
                <button type="button" data-testid="stocktake-excel" onClick={() => void exportXlsx()} className={SECONDARY}><FileSpreadsheet className="h-4 w-4" /> {t('excel')}</button>
              </span>
            </div>
            <input type="search" data-testid="stocktake-search" aria-label={t('search')} placeholder={t('search')} className={entryFieldClass()} value={search} onChange={(e) => { setSearch(e.target.value); setShown(ROWS_STEP); }} />
            {open && (
              <div className="flex flex-wrap items-end gap-x-4 gap-y-2">
                <ClassificationFilter compact value={classFilter} onChange={(v) => { setClassFilter(v); void loadReport(v, availableOnly); }} />
                <label className="flex min-h-10 items-center gap-2 text-sm font-bold text-[#242333]">
                  <input type="checkbox" className="h-5 w-5 accent-[#54349A]" checked={availableOnly} onChange={(e) => { setAvailableOnly(e.target.checked); void loadReport(classFilter, e.target.checked); }} /> {t('availableOnly')}
                </label>
              </div>
            )}
            {tab !== 'extras' && (
              <p data-testid="stocktake-total" className="text-sm font-bold text-[#54349A]">
                {t('rollsN', { n: count })}{(total.meters > 0 || !total.kg) && <> · <bdi dir="ltr">{fmtQty(total.meters)}</bdi> {meter}</>}{total.kg > 0 && <> {total.meters > 0 ? '+' : '·'} <bdi dir="ltr">{fmtQty(total.kg)}</bdi> {kg}</>}
              </p>
            )}
            {tab !== 'extras' && (report.session[tab] ?? 0) > report[tab].length && <p className="text-sm font-semibold text-amber-800">{t('limited', { shown: report[tab].length, total: report.session[tab] })}</p>}
          </div>
          {count === 0 && <p className="py-8 text-center text-sm font-semibold text-[#68657A]">{t(search.trim() ? 'noMatch' : `tabEmpty_${tab}`)}</p>}
          <ul className="divide-y divide-[#E5E3EB]">
            {rolls.slice(0, shown).map((r) => (
              <li key={r.barcode} data-testid="stocktake-report-row" className="flex items-center gap-3 px-3.5 py-2.5 text-sm">
                <span className="min-w-0 flex-1 sm:grid sm:grid-cols-[130px_minmax(0,1fr)_minmax(0,1fr)] sm:items-center sm:gap-3">
                  <bdi dir="ltr" className="block font-bold text-[#242333] sm:text-start">{r.barcode}</bdi>
                  <span className="block break-words font-semibold"><bdi>{r.item_name} <bdi dir="ltr">{displayItemCode(r.internal_code)}</bdi></bdi></span>
                  <span className="block break-words text-[#68657A]"><bdi>{r.color_name}</bdi>{r.status === 'RESERVED' && <span className="ms-2 inline-block rounded-full bg-violet-100 px-2 text-xs font-bold text-violet-900">{t('reserved', { no: r.reservation_no ?? '' })}</span>}</span>
                </span>
                <span className="shrink-0 whitespace-nowrap text-base font-extrabold text-[#242333]"><bdi dir="ltr">{fmtQty(Number(r.length_m) || 0)}</bdi> {byWeight(r) ? kg : meter}</span>
              </li>
            ))}
            {extras.slice(0, shown).map((r) => (
              <li key={r.barcode} data-testid="stocktake-report-row" className="flex items-center gap-3 px-3.5 py-2.5 text-sm">
                <span className="min-w-0 flex-1">
                  <bdi dir="ltr" className="font-bold text-[#242333]">{r.barcode}</bdi>
                  {(r.item_name || r.warehouse_name) && <span className="block break-words text-[#68657A]">{[isolate(r.item_name ?? ''), r.warehouse_name && t('currentWarehouse', { name: isolate(r.warehouse_name) })].filter(Boolean).join(' · ')}</span>}
                </span>
                <span className={`max-w-[45%] shrink-0 rounded-xl px-2.5 py-0.5 text-center text-xs font-bold ${RESULT_CLASS[r.result as ScanResultKind] ?? RESULT_CLASS.UNKNOWN}`}>{t(`result_${r.result}`)}</span>
              </li>
            ))}
          </ul>
          {count > shown && <button type="button" onClick={() => setShown((n) => n + ROWS_STEP)} className="min-h-12 w-full border-t border-[#E5E3EB] text-sm font-bold text-[#54349A]">{t('more')}</button>}
        </section>
      )}

      {listOpen && <ListSheet onSubmit={recordList} onClose={() => setListOpen(false)} />}
      {closing && (
        <ConfirmDialog busy={closing === 'busy'} title={t('closeTitle', { no: session.sessionNo })} message={t(hideExpected ? 'closeTextHidden' : 'closeText', { counted: session.counted ?? 0, missing: session.missing ?? 0 })}
          confirmLabel={t('close')} cancelLabel={t('keepOpen')} onConfirm={() => void close()} onCancel={() => setClosing(null)} />
      )}
    </div>
  );
};
