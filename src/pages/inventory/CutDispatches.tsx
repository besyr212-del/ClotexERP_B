import { useCallback, useEffect, useMemo, useState } from 'react';
import { FileSpreadsheet, FileText, Loader2, Printer, Scissors, Tag, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { DateSortToggle } from '../../components/common/DateSortToggle';
import { RowActionsMenu } from '../../components/common/RowActionsMenu';
import { CancelCutSheet } from '../../components/inventory/CancelCutSheet';
import { fmtQty as nf, useUnitLabels } from '../../components/inventory/RollEntry';
import { CARD, H3, messageOf, PRIMARY, SECONDARY } from '../../components/inventory/screenUi';
import { entryFieldClass } from '../../components/invoices/SalesEntryLayout';
import { useToast } from '../../components/NonBlockingToast';
import { DeliveryLocationField } from '../../components/parties/DeliveryLocationField';
import { ShareLocationButton } from '../../components/parties/ShareLocationButton';
import { usePermissions } from '../../hooks/usePermissions';
import { fetchMe } from '../../lib/api/authApi';
import { getCustomer } from '../../lib/api/customersApi';
import { previewCutLabels, type LabelTemplateDto, type RollLabelPreviewDto } from '../../lib/api/labelsApi';
import {
  getCutDispatch,
  listCutDispatches,
  priceCutDispatch,
  setCutDispatchLocation,
  type CutDispatchDetail,
  type CutDispatchLine,
  type CutDispatchListRow,
} from '../../lib/api/rollCutApi';
import { fmtDateTime } from '../../lib/dateFormat';
import { useLiveRefresh } from '../../lib/liveSync';
import { openDocumentPrintWindow, exportPrintHtmlToPdf } from '../../lib/printing/documentPrint';
import { printRollLabels } from '../../lib/printing/printRollLabels';
import { generateQrSvg } from '../../lib/printing/qrGenerator';
import { appendDeliveryPageToDocument } from '../../lib/printing/renderCustomerFileA4';
import { dispatchLinePrice, groupAmount, groupDispatchLines, renderCutDispatchA4Html } from '../../lib/printing/renderCutDispatchA4';
import { useDateSort } from '../../lib/useDateSort';

const StatusBadge = ({ status }: { status: CutDispatchDetail['status'] }) => {
  const { t } = useTranslation('rollCut');
  return <span className={`inline-block whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-bold ${status === 'PRICED' ? 'bg-emerald-100 text-emerald-800' : status === 'CANCELLED' ? 'bg-rose-100 text-rose-800' : 'bg-amber-100 text-amber-800'}`}>{t(status === 'PRICED' ? 'pricedBadge' : status === 'CANCELLED' ? 'cancelledBadge' : 'pendingBadge')}</span>;
};

/** أمتار وكيلو منفصلان دائماً. */
const Qty = ({ meters, kg }: { meters: number; kg: number }) => {
  const units = useUnitLabels();
  return (
    <span className="whitespace-nowrap">
      {(meters > 0 || !kg) && <><bdi dir="ltr">{nf(meters)}</bdi> {units[0]}</>}
      {meters > 0 && kg > 0 && ' + '}
      {kg > 0 && <><bdi dir="ltr">{nf(kg)}</bdi> {units[1]}</>}
    </span>
  );
};

/** إرساليات القص: قائمة. */
export const CutDispatchesList = () => {
  const { t } = useTranslation('rollCut');
  const nav = useNavigate();
  const [rows, setRows] = useState<CutDispatchListRow[] | null>(null);
  const [search, setSearch] = useState('');
  const [err, setErr] = useState('');
  const [dateSort, setDateSort] = useDateSort('cut-dispatches');

  // الترتيب يُطبَّق في الخادم على كامل النتائج (قبل حدّ العدد) ويتوافق مع البحث
  useEffect(() => {
    let live = true;
    const timer = window.setTimeout(() => {
      void listCutDispatches({ search: search.trim() || undefined, limit: 200, sort: dateSort })
        .then((list) => { if (live) { setRows(list); setErr(''); } })
        .catch((e) => { if (live) setErr(messageOf(e, t('loadFailed'))); });
    }, search ? 300 : 0);
    return () => { live = false; window.clearTimeout(timer); };
  }, [search, dateSort, t]);

  return (
    <div className="mx-auto max-w-5xl space-y-3.5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-xl font-bold text-[#242333] sm:text-2xl">{t('dispatches')}</h2>
          <p className="text-sm text-[#68657A]">{t('dispatchesHint')}</p>
        </div>
        <Link to="/inventory/roll-cut" className={`${PRIMARY} shrink-0`}><Scissors className="h-4 w-4" /> {t('newCut')}</Link>
      </div>
      <section className={`${CARD} !p-0`}>
        <div className="flex flex-wrap items-center gap-2 border-b border-[#E5E3EB] p-3.5">
          <input type="search" data-testid="dispatch-search" value={search} onChange={(e) => setSearch(e.target.value)} aria-label={t('dispatchSearch')} placeholder={t('dispatchSearch')} className={`${entryFieldClass()} sm:!w-80`} />
          <span className="ms-auto"><DateSortToggle value={dateSort} onChange={setDateSort} /></span>
        </div>
        {err && <p role="alert" className="m-3.5 rounded-lg bg-rose-50 p-3 text-sm font-bold text-rose-700">{err}</p>}
        {!rows && !err && <Loader2 className="mx-auto my-12 h-6 w-6 animate-spin text-[#54349A]" />}
        {rows?.length === 0 && <p className="py-12 text-center text-sm font-semibold text-[#68657A]">{t(search.trim() ? 'noMatch' : 'dispatchesEmpty')}</p>}
        {rows && rows.length > 0 && (
          <>
            <ul className="divide-y divide-[#E5E3EB] sm:hidden">
              {rows.map((r) => (
                <li key={r.id}>
                  <Link data-testid="dispatch-card" to={`/inventory/cut-dispatches/${r.id}`} className="block space-y-1 p-3.5">
                    <span className="flex items-center justify-between gap-2"><bdi dir="ltr" className="font-bold text-[#54349A]">{r.dispatchNo}</bdi><StatusBadge status={r.status} /></span>
                    <span className="flex items-baseline justify-between gap-3"><bdi className="min-w-0 break-words font-bold text-[#242333]">{r.customerName}</bdi><strong className="shrink-0 text-base font-extrabold text-[#242333]"><Qty meters={r.totalMeters} kg={r.totalKg ?? 0} /></strong></span>
                    <span className="block text-sm text-[#68657A]"><bdi dir="ltr">{fmtDateTime(new Date(r.createdAt))}</bdi> · {t('cutsN', { n: r.rolls })}{r.salesInvoiceNo && <> · <bdi dir="ltr">{r.salesInvoiceNo}</bdi></>}</span>
                  </Link>
                </li>
              ))}
            </ul>
            <table className="hidden w-full border-collapse text-sm sm:table">
              <thead><tr className="bg-[#F8F8FA] text-[13px] text-[#68657A] [&>th]:px-3.5 [&>th]:py-2.5 [&>th]:text-start [&>th]:font-bold"><th>{t('colDispatch')}</th><th>{t('colDate')}</th><th>{t('customer')}</th><th>{t('cuts')}</th><th>{t('quantity')}</th><th>{t('status')}</th><th>{t('colInvoice')}</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} data-testid="dispatch-row" onClick={() => nav(`/inventory/cut-dispatches/${r.id}`)} className="cursor-pointer border-t border-[#E5E3EB] hover:bg-[#F8F8FA] [&>td]:px-3.5 [&>td]:py-2.5">
                    <td><Link to={`/inventory/cut-dispatches/${r.id}`} onClick={(e) => e.stopPropagation()} className="font-bold text-[#54349A] hover:underline"><bdi dir="ltr">{r.dispatchNo}</bdi></Link></td>
                    <td className="whitespace-nowrap"><bdi dir="ltr">{fmtDateTime(new Date(r.createdAt))}</bdi></td>
                    <td className="font-bold"><bdi>{r.customerName}</bdi></td>
                    <td>{r.rolls}</td>
                    <td className="text-base font-extrabold"><Qty meters={r.totalMeters} kg={r.totalKg ?? 0} /></td>
                    <td><StatusBadge status={r.status} /></td>
                    <td><bdi dir="ltr">{r.salesInvoiceNo}</bdi></td>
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

/** إرسالية قص: التفاصيل + التسعير بالمجموعة (كفاتورة البيع) + طباعة وتصدير وتحميل وستيكرات. */
export const CutDispatchDetailPage = () => {
  const { id = '' } = useParams<{ id: string }>();
  const { t } = useTranslation('rollCut');
  const units = useUnitLabels();
  const { showToast } = useToast();
  const { has } = usePermissions();
  const [cancelling, setCancelling] = useState<CutDispatchLine | null>(null);
  const canPrice = has('invoices.price');
  const canCancelCut = has('inventory.cut_cancel');
  const [d, setD] = useState<CutDispatchDetail | null>(null);
  const [err, setErr] = useState('');
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState<'print' | 'pdf' | 'xlsx' | 'labels' | null>(null);

  const load = useCallback(async () => {
    setErr('');
    try { setD(await getCutDispatch(id)); }
    catch (e) { setErr(messageOf(e, t('loadFailed'))); }
  }, [id, t]);
  useLiveRefresh(['inventory', 'sales', 'external'], () => void load());
  useEffect(() => { void load(); }, [load]);

  const groups = useMemo(() => (d ? groupDispatchLines(d) : []), [d]);
  const unpriced = d?.status === 'UNPRICED';
  const priceOf = (key: string, fallback: number | null) => (unpriced ? Number(prices[key]) || 0 : fallback ?? 0);
  const total = groups.reduce((a, g) => ({ meters: a.meters + g.meters, kg: a.kg + g.kg }), { meters: 0, kg: 0 });
  const totalAmount = groups.reduce((a, g) => a + groupAmount(g, priceOf(g.key, g.unitPrice)), 0);
  const allPriced = groups.length > 0 && groups.every((g) => Number(prices[g.key]) > 0);

  const submitPrice = async () => {
    if (!d || !allPriced || saving) return;
    setSaving(true);
    try {
      const r = await priceCutDispatch(d.id, { groups: groups.map((g) => ({ itemId: g.itemId, colorId: g.colorId, unit: g.unit, unitPrice: Number(prices[g.key]) })) });
      showToast({ type: 'success', message: t('priced', { invoice: r.invoice.invoiceNo }) });
      window.dispatchEvent(new Event('clotex:pricing-queue-changed'));
      await load();
    } catch (e) {
      showToast({ type: 'error', message: messageOf(e, t('priceFailed')) });
    } finally { setSaving(false); }
  };

  /** إرسالية + (اختيارياً) صفحة «بيانات التسليم» للزبون كصفحة إضافية خلف الإرسالية — بلا أي أرقام مالية. */
  const [withDeliveryPage, setWithDeliveryPage] = useState(false);
  const [withQr, setWithQr] = useState(false);
  const changeLocation = async (locId: string | null) => {
    if (!d) return;
    try { await setCutDispatchLocation(d.id, locId); showToast({ type: 'success', message: t('locationSaved') }); await load(); }
    catch (e) { showToast({ type: 'error', message: messageOf(e, t('locationFailed')) }); }
  };
  const buildDispatchHtml = async (): Promise<string> => {
    const base = renderCutDispatchA4Html(d!, { locationQrSvg: withQr && d!.deliveryLocation?.url ? await generateQrSvg(d!.deliveryLocation.url, { size: 90, margin: 1 }) : undefined });
    if (!withDeliveryPage || !d!.customerId) return base;
    try {
      const [c, me] = await Promise.all([getCustomer(d!.customerId), fetchMe().catch(() => null)]);
      const now = new Date();
      const dateText = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
      return appendDeliveryPageToDocument(base, {
        customer: { id: c.id, code: c.code, name: c.name, phone: c.phone, address: c.address, notes: c.notes, email: c.email, isActive: c.is_active, salesRepName: c.sales_rep_name ?? null, categories: [] },
        branchName: me?.companyName ?? '', dateText,
      });
    } catch { return base; }
  };
  const doPrint = async () => {
    if (!d) return;
    if (!openDocumentPrintWindow(await buildDispatchHtml(), `إرسالية قص ${d.dispatchNo}`)) showToast({ type: 'warning', message: t('popupBlocked') });
  };
  const doPdf = async () => {
    if (!d) return;
    setBusy('pdf');
    try { await exportPrintHtmlToPdf(await buildDispatchHtml(), `cut-dispatch-${d.dispatchNo}`); }
    catch (e) { showToast({ type: 'error', message: messageOf(e, t('pdfFailed')) }); }
    finally { setBusy(null); }
  };
  const doXlsx = async () => {
    if (!d) return;
    setBusy('xlsx');
    try {
      const XLSX = await import('xlsx');
      const rows = d.lines.map((l, i) => ({
        '#': i + 1, [t('colDispatch')]: d.dispatchNo, [t('customer')]: d.customerName ?? '', [t('colCut')]: l.cutBarcode, [t('colOriginal')]: l.originalBarcode,
        [t('item')]: l.itemName ?? '', [t('itemCode')]: l.materialCode ?? '', [t('color')]: l.colorName ?? '', [t('colorCode')]: l.colorCode ?? '', [t('lot')]: l.lotNo ?? '',
        [t('quantity')]: l.cutLengthM, [t('unit')]: units[l.unit === 'kg' ? 1 : 0], [t('remainingLabel')]: l.remainingLengthM,
        [t('unitPriceAny')]: dispatchLinePrice(d, l) ?? '',
        [t('colInvoice')]: d.salesInvoiceNo ?? '',
      }));
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), t('dispatch'));
      XLSX.writeFile(wb, `cut-dispatch-${d.dispatchNo}.xlsx`);
    } finally { setBusy(null); }
  };
  const doLabels = async () => {
    if (!d) return;
    setBusy('labels');
    try {
      const all: RollLabelPreviewDto[] = [];
      let template: LabelTemplateDto | null = null;
      for (const l of d.lines) {
        const res = await previewCutLabels(l.originalRollId, l.cutPieceRollId);
        template = template ?? res.template;
        const cut = res.data.find((x) => x.rollId === l.cutPieceRollId);
        if (cut) all.push({ ...cut, destination: d.customerName ?? null });
      }
      if (!all.length) { showToast({ type: 'warning', message: t('noStickers') }); return; }
      const out = await printRollLabels(all, { log: { source: 'ROLL_CUT' }, template });
      showToast({ type: out.ok ? 'success' : 'error', message: out.ok ? t('printSent') : out.error || t('printFailed') });
    } catch (e) {
      showToast({ type: 'error', message: messageOf(e, t('printFailed')) });
    } finally { setBusy(null); }
  };

  if (!d) return err
    ? <div className="mx-auto max-w-5xl space-y-3"><p role="alert" className="rounded-lg bg-rose-50 p-3 font-bold text-rose-700">{err}</p><Link to="/inventory/cut-dispatches" className={SECONDARY}>{t('backToList')}</Link></div>
    : <Loader2 className="mx-auto my-24 h-6 w-6 animate-spin text-[#54349A]" />;

  const info: Array<[string, string | null]> = [[t('warehouse'), d.warehouseName], [t('createdBy'), d.createdBy], [t('cuts'), String(d.lines.length)], [t('currency'), d.currencyCode]];
  const check = 'flex min-h-10 items-center gap-2 text-sm font-semibold text-[#242333]';
  return (
    <div className="mx-auto max-w-5xl space-y-3.5" data-nav-skip="">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1"><h2 className="text-xl font-bold text-[#242333] sm:text-2xl">{t('dispatch')} <bdi dir="ltr">{d.dispatchNo}</bdi></h2><StatusBadge status={d.status} /></div>
          <p className="text-sm text-[#68657A]"><bdi className="font-bold text-[#242333]">{d.customerName}</bdi> · <bdi dir="ltr">{fmtDateTime(new Date(d.createdAt))}</bdi></p>
        </div>
        {d.status !== 'CANCELLED' && <div className="flex items-center gap-2">
          {d.salesInvoiceId && <Link to={`/invoices/statement/${d.salesInvoiceId}`} className={SECONDARY}><FileText className="h-4 w-4" /> {t('colInvoice')} <bdi dir="ltr">{d.salesInvoiceNo}</bdi></Link>}
          <button type="button" data-testid="dispatch-print" className={SECONDARY} onClick={() => void doPrint()}><Printer className="h-4 w-4" /> {t('print')}</button>
          {busy ? <Loader2 className="h-5 w-5 animate-spin text-[#54349A]" /> : (
            <RowActionsMenu ariaLabel={t('colActions')} items={[
              { key: 'labels', label: t('printStickers'), icon: Tag, onClick: () => void doLabels() },
              { key: 'pdf', label: t('pdf'), icon: FileText, onClick: () => void doPdf() },
              { key: 'xlsx', label: t('excel'), icon: FileSpreadsheet, onClick: () => void doXlsx() },
            ]} />
          )}
        </div>}
      </div>

      {d.status !== 'CANCELLED' && <section className={CARD} data-testid="dispatch-groups">
        <h3 className={H3}>{t(unpriced ? 'groupsPricing' : 'groupsPriced')}</h3>
        <ul className="divide-y divide-[#E5E3EB]">
          {groups.map((g) => {
            const price = priceOf(g.key, g.unitPrice);
            const unit = units[g.unit === 'kg' ? 1 : 0];
            return (
              <li key={g.key} data-testid="dispatch-group" className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2.5 text-sm">
                <div className="min-w-0 flex-1 basis-48"><p className="break-words font-bold text-[#242333]"><bdi>{g.material} <bdi dir="ltr">{g.materialCode}</bdi></bdi></p><p className="text-[#68657A]"><bdi>{g.colour} <bdi dir="ltr">{g.colourCode}</bdi></bdi> · {t('cutsN', { n: g.rolls })}</p></div>
                <strong className="text-base font-extrabold text-[#242333]"><Qty meters={g.meters} kg={g.kg} /></strong>
                <div className="flex w-full items-center justify-between gap-3 sm:w-72">
                  {unpriced && canPrice
                    ? <label className="flex items-center gap-2 font-bold text-[#68657A]">{t('priceOf', { unit })}<input type="number" inputMode="decimal" min={0} step="any" value={prices[g.key] ?? ''} onChange={(e) => setPrices((p) => ({ ...p, [g.key]: e.target.value }))} dir="ltr" className={`${entryFieldClass()} !w-28`} /></label>
                    : <span className="font-bold text-[#68657A]">{g.unitPrice != null && <>{t('priceOf', { unit })} <bdi dir="ltr">{nf(g.unitPrice)}</bdi></>}</span>}
                  {price > 0 && <bdi dir="ltr" className="font-extrabold text-[#54349A]">{nf(groupAmount(g, price))}</bdi>}
                </div>
              </li>
            );
          })}
        </ul>
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#E5E3EB] pt-3 text-lg font-extrabold text-[#242333]">
          <span>{t('grandTotal')} <Qty meters={total.meters} kg={total.kg} /></span>
          {totalAmount > 0 && <bdi dir="ltr" data-testid="dispatch-amount" className="text-[#54349A]">{nf(totalAmount)} {d.currencyCode}</bdi>}
        </div>
        {unpriced && (canPrice
          ? <button type="button" data-testid="dispatch-price" onClick={() => void submitPrice()} disabled={!allPriced || saving} className={`${PRIMARY} mt-3 !min-h-12 w-full`}>{saving && <Loader2 className="h-4 w-4 animate-spin" />} {t('priceDispatch')}</button>
          : <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900">{t('awaitingAccountant')}</p>)}
      </section>}

      <section className={CARD}>
        <h3 className={H3}>{t('cuts')}</h3>
        <ul className="divide-y divide-[#E5E3EB]">
          {d.lines.map((l) => (
            <li key={l.cutId} className="flex items-center gap-3 py-2.5 text-sm">
              <div className="min-w-0 flex-1 sm:grid sm:grid-cols-2 sm:gap-3">
                <p className="break-words"><bdi className="font-bold text-[#242333]">{l.itemName} <bdi dir="ltr">{l.materialCode}</bdi></bdi><span className="block text-[#68657A]"><bdi>{l.colorName} <bdi dir="ltr">{l.colorCode}</bdi></bdi>{l.lotNo && <> · {t('lot')} <bdi dir="ltr">{l.lotNo}</bdi></>}</span></p>
                <p className="text-[#68657A]">{t('piece')} <bdi dir="ltr" className="font-bold text-[#54349A]">{l.cutBarcode}</bdi><span className="block">{t('originalRoll')} <bdi dir="ltr">{l.originalBarcode}</bdi></span></p>
              </div>
              <div className="shrink-0 text-end"><strong className="text-base font-extrabold text-[#242333]">{nf(l.cutLengthM)} {units[l.unit === 'kg' ? 1 : 0]}</strong><span className="block text-xs text-[#68657A]">{t('remainingLabel')} <bdi dir="ltr">{nf(l.remainingLengthM)}</bdi></span></div>
              {unpriced && canCancelCut && !l.otherWarehouse && <button type="button" data-testid="dispatch-cancel-cut" aria-label={`${t('cancelCut')} ${l.cutBarcode}`} title={t('cancelCut')} onClick={() => setCancelling(l)} className={`${SECONDARY} shrink-0 !px-3`}><Trash2 className="h-4 w-4" /></button>}
            </li>
          ))}
          {(d.cancelledLines ?? []).map((l) => (
            <li key={l.cutId} data-testid="dispatch-cancelled-cut" className="flex items-center gap-3 py-2.5 text-sm text-[#68657A]">
              <p className="min-w-0 flex-1 break-words"><bdi>{l.itemName}</bdi> · {t('piece')} <bdi dir="ltr">{l.cutBarcode}</bdi><span className="block">{t('cancelReason')}: <bdi>{l.cancelReason}</bdi></span></p>
              <div className="shrink-0 text-end"><s>{nf(l.cutLengthM)} {units[l.unit === 'kg' ? 1 : 0]}</s><span className="block text-xs font-bold text-rose-700">{t('cancelledBadge')}</span></div>
            </li>
          ))}
        </ul>
      </section>
      {cancelling && <CancelCutSheet cut={{ id: cancelling.cutId, barcode: cancelling.cutBarcode, originalBarcode: cancelling.originalBarcode, quantity: `${nf(cancelling.cutLengthM)} ${units[cancelling.unit === 'kg' ? 1 : 0]}` }} onClose={() => setCancelling(null)} onCancelled={() => void load()} />}

      <section className={`${CARD} space-y-3`}>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-4">
          {info.map(([label, value]) => value && <div key={label} className="min-w-0"><dt className="text-xs font-bold text-[#68657A]">{label}</dt><dd className="break-words font-bold text-[#242333]"><bdi>{value}</bdi></dd></div>)}
        </dl>
        {d.notes && <p className="text-sm"><span className="font-bold text-[#68657A]">{t('notes')}: </span><bdi>{d.notes}</bdi></p>}
        <div className="flex flex-wrap items-end gap-2" data-testid="cut-location-box">
          <DeliveryLocationField customerId={d.customerId} value={d.deliveryLocation?.id ?? null} snapshot={d.deliveryLocation ? { name: d.deliveryLocation.name, url: d.deliveryLocation.url } : null} onChange={(locId) => void changeLocation(locId)} testId="cut-detail-location" className="w-64" />
          <ShareLocationButton name={d.deliveryLocation?.name} url={d.deliveryLocation?.url} partyName={d.customerName ?? undefined} docNo={d.dispatchNo} docLabel="إرسالية قص" />
        </div>
        <div className="flex flex-wrap gap-x-5">
          <label className={check}><input type="checkbox" checked={withDeliveryPage} onChange={(e) => setWithDeliveryPage(e.target.checked)} data-testid="dispatch-delivery-page" className="h-5 w-5 accent-[#54349A]" /> {t('deliveryPage')}</label>
          {d.deliveryLocation?.url && <label className={check}><input type="checkbox" data-testid="cut-print-qr" checked={withQr} onChange={(e) => setWithQr(e.target.checked)} className="h-5 w-5 accent-[#54349A]" /> {t('printQr')}</label>}
        </div>
      </section>
    </div>
  );
};
