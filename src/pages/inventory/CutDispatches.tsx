import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLiveRefresh } from '../../lib/liveSync';
import { fmtDateTime } from '../../lib/dateFormat';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowRight, Download, FileSpreadsheet, FileText, Loader2, Printer, Scissors, Tag } from 'lucide-react';
import {
  getCutDispatch,
  listCutDispatches,
  priceCutDispatch,
  type CutDispatchDetail,
  type CutDispatchListRow,
} from '../../lib/api/rollCutApi';
import { previewCutLabels, type LabelTemplateDto, type RollLabelPreviewDto } from '../../lib/api/labelsApi';
import { printRollLabels } from '../../lib/printing/printRollLabels';
import { openDocumentPrintWindow, exportPrintHtmlToPdf } from '../../lib/printing/documentPrint';
import { groupDispatchLines, renderCutDispatchA4Html } from '../../lib/printing/renderCutDispatchA4';
import { appendDeliveryPageToDocument } from '../../lib/printing/renderCustomerFileA4';
import { getCustomer } from '../../lib/api/customersApi';
import { DeliveryLocationField } from '../../components/parties/DeliveryLocationField';
import { ShareLocationButton } from '../../components/parties/ShareLocationButton';
import { generateQrSvg } from '../../lib/printing/qrGenerator';
import { setCutDispatchLocation } from '../../lib/api/rollCutApi';
import { fetchMe } from '../../lib/api/authApi';
import { useToast } from '../../components/NonBlockingToast';
import { usePermissions } from '../../hooks/usePermissions';
import { useDateSort } from '../../lib/useDateSort';
import { DateSortToggle } from '../../components/common/DateSortToggle';

const nf = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const badge = (status: 'UNPRICED' | 'PRICED') =>
  status === 'PRICED'
    ? <span className="rounded bg-emerald-100 px-2 py-0.5 text-xs font-bold text-emerald-800">مسعَّرة — فاتورة بيع</span>
    : <span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-bold text-amber-800">بانتظار التسعير</span>;

/** فواتير وإرساليات القص: قائمة. */
export const CutDispatchesList = () => {
  const [rows, setRows] = useState<CutDispatchListRow[]>([]);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [dateSort, setDateSort] = useDateSort('cut-dispatches');

  // الترتيب يُطبَّق في الخادم على كامل النتائج (قبل حدّ العدد) ويتوافق مع البحث
  const load = useCallback(async (s?: string) => {
    setLoading(true); setErr('');
    try { setRows(await listCutDispatches({ search: s, limit: 200, sort: dateSort })); }
    catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر التحميل'); }
    finally { setLoading(false); }
  }, [dateSort]);
  useEffect(() => { void load(search); // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dateSort]);

  return (
    <div className="space-y-5 p-6" dir="rtl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-violet-100 text-violet-700"><Scissors className="h-6 w-6" /></div>
          <div>
            <h1 className="text-2xl font-bold text-slate-900">فواتير وإرساليات القص</h1>
            <p className="text-sm text-slate-500">إرسالية واحدة لعدة خامات مقصوصة لنفس الزبون، تُسعَّر من داخلها بفاتورة بيع واحدة.</p>
          </div>
        </div>
        <Link to="/inventory/roll-cut" className="inline-flex items-center gap-2 rounded-lg bg-violet-600 px-4 py-2.5 text-sm font-bold text-white hover:bg-violet-700"><Scissors className="h-4 w-4" />قص جديد</Link>
      </div>
      <div className="flex gap-2">
        <input value={search} onChange={(e) => setSearch(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && void load(search)}
          placeholder="بحث برقم الإرسالية أو الفاتورة أو اسم الزبون..." className="w-full max-w-md rounded-lg border border-slate-300 px-3 py-2 text-sm" />
        <button type="button" onClick={() => void load(search)} className="rounded-lg border border-slate-200 px-3 py-2 text-sm font-bold hover:bg-slate-50">بحث</button>
        <DateSortToggle value={dateSort} onChange={setDateSort} />
      </div>
      {err && <p className="rounded-lg bg-rose-50 p-3 text-sm font-bold text-rose-700">{err}</p>}
      <div className="overflow-x-auto rounded-xl border bg-white">
        <table className="w-full text-sm">
          <thead className="bg-slate-50 text-slate-600">
            <tr>{['رقم الإرسالية', 'التاريخ', 'الزبون', 'القصات', 'الأمتار', 'الحالة', 'فاتورة البيع', ''].map((h) => <th key={h} className="p-3 text-right font-bold">{h}</th>)}</tr>
          </thead>
          <tbody>
            {loading && <tr><td colSpan={8} className="p-6 text-center text-slate-500"><Loader2 className="mx-auto h-5 w-5 animate-spin" /></td></tr>}
            {!loading && rows.length === 0 && <tr><td colSpan={8} className="p-6 text-center text-slate-500">لا إرساليات قص بعد.</td></tr>}
            {rows.map((r) => (
              <tr key={r.id} className="border-t hover:bg-slate-50/70">
                <td className="p-3 font-mono font-bold" dir="ltr">{r.dispatchNo}</td>
                <td className="p-3 text-xs text-slate-500">{fmtDateTime(new Date(r.createdAt))}</td>
                <td className="p-3 font-bold">{r.customerName ?? '—'}</td>
                <td className="p-3 font-mono">{r.rolls}</td>
                <td className="p-3 font-mono">{nf(r.totalMeters)} م</td>
                <td className="p-3">{badge(r.status)}</td>
                <td className="p-3 font-mono" dir="ltr">{r.salesInvoiceNo ?? '—'}</td>
                <td className="p-3"><Link to={`/inventory/cut-dispatches/${r.id}`} className="rounded-lg border px-3 py-1.5 text-xs font-bold text-violet-700 hover:bg-violet-50">فتح</Link></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
};

/** إرسالية قص: التفاصيل + التسعير بالمجموعة (كفاتورة البيع) + طباعة وتصدير وتحميل وستيكرات. */
export const CutDispatchDetailPage = () => {
  const { id = '' } = useParams<{ id: string }>();
  const nav = useNavigate();
  const { showToast } = useToast();
  const { has } = usePermissions();
  const canPrice = has('invoices.price');
  const [d, setD] = useState<CutDispatchDetail | null>(null);
  const [err, setErr] = useState('');
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState<'print' | 'pdf' | 'xlsx' | 'labels' | null>(null);

  const load = useCallback(async () => {
    setErr('');
    try { setD(await getCutDispatch(id)); }
    catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر تحميل الإرسالية'); }
  }, [id]);
  useLiveRefresh(['inventory', 'sales', 'external'], () => void load());
  useEffect(() => { void load(); }, [load]);

  const groups = useMemo(() => (d ? groupDispatchLines(d) : []), [d]);
  const unpriced = d?.status === 'UNPRICED';
  const priceOf = (key: string, fallback: number | null) => (unpriced ? Number(prices[key]) || 0 : fallback ?? 0);
  const totalMeters = groups.reduce((a, g) => a + g.meters, 0);
  const totalAmount = groups.reduce((a, g) => a + g.meters * priceOf(g.key, g.unitPrice), 0);
  const allPriced = groups.length > 0 && groups.every((g) => Number(prices[g.key]) > 0);

  const submitPrice = async () => {
    if (!d || !allPriced || saving) return;
    setSaving(true);
    try {
      const r = await priceCutDispatch(d.id, { groups: groups.map((g) => ({ itemId: g.itemId, colorId: g.colorId, unitPrice: Number(prices[g.key]) })) });
      showToast({ type: 'success', message: `سُعِّرت الإرسالية — فاتورة البيع ${r.invoice.invoiceNo}` });
      await load();
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر التسعير' });
    } finally { setSaving(false); }
  };

  /** إرسالية + (اختيارياً) صفحة «بيانات التسليم» للزبون كصفحة إضافية خلف الإرسالية — بلا أي أرقام مالية. */
  const [withDeliveryPage, setWithDeliveryPage] = useState(false);
  const [withQr, setWithQr] = useState(false);
  const changeLocation = async (locId: string | null) => {
    if (!d) return;
    try { await setCutDispatchLocation(d.id, locId); showToast({ type: 'success', message: 'تم تحديث موقع التسليم' }); await load(); }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تحديث الموقع' }); }
  };
  const buildDispatchHtml = async (): Promise<string> => {
    const base = renderCutDispatchA4Html(d!, { locationQrSvg: withQr && d!.deliveryLocation?.url ? await generateQrSvg(d!.deliveryLocation.url, { size: 90, margin: 1 }) : undefined });
    if (!withDeliveryPage || !d!.customerId) return base;
    try {
      const [c, me] = await Promise.all([getCustomer(d!.customerId), fetchMe().catch(() => null)]);
      const t = new Date();
      const dateText = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
      return appendDeliveryPageToDocument(base, {
        customer: { id: c.id, code: c.code, name: c.name, phone: c.phone, address: c.address, notes: c.notes, email: c.email, isActive: c.is_active, salesRepName: c.sales_rep_name ?? null, categories: [] },
        branchName: me?.companyName ?? '', dateText,
      });
    } catch { return base; }
  };
  const doPrint = async () => {
    if (!d) return;
    if (!openDocumentPrintWindow(await buildDispatchHtml(), `إرسالية قص ${d.dispatchNo}`)) showToast({ type: 'warning', message: 'المتصفح منع نافذة الطباعة — اسمح بالنوافذ المنبثقة.' });
  };
  const doPdf = async () => {
    if (!d) return;
    setBusy('pdf');
    try { await exportPrintHtmlToPdf(await buildDispatchHtml(), `cut-dispatch-${d.dispatchNo}`); }
    catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّر تصدير PDF' }); }
    finally { setBusy(null); }
  };
  const doXlsx = async () => {
    if (!d) return;
    setBusy('xlsx');
    try {
      const XLSX = await import('xlsx');
      const rows = d.lines.map((l, i) => ({
        '#': i + 1, 'رقم الإرسالية': d.dispatchNo, 'الزبون': d.customerName ?? '', 'باركود القطعة': l.cutBarcode, 'باركود الأصل': l.originalBarcode,
        'الخامة': l.itemName ?? '', 'كود الخامة': l.materialCode ?? '', 'اللون': l.colorName ?? '', 'كود اللون': l.colorCode ?? '', 'اللوط': l.lotNo ?? '',
        'الطول (م)': l.cutLengthM, 'المتبقي من الأصل (م)': l.remainingLengthM,
        'سعر المتر': d.groupPrices.find((p) => p.itemId === l.itemId && (p.colorId ?? '') === (l.colorId ?? ''))?.unitPrice ?? '',
        'فاتورة البيع': d.salesInvoiceNo ?? '',
      }));
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'إرسالية القص');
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
      if (!all.length) { showToast({ type: 'warning', message: 'لا لصاقات للطباعة.' }); return; }
      const out = await printRollLabels(all, { log: { source: 'ROLL_CUT' }, template });
      showToast({ type: out.ok ? 'success' : 'error', message: out.ok ? 'أُرسلت اللصاقات للطباعة.' : out.error || 'تعذّرت الطباعة' });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّرت الطباعة' });
    } finally { setBusy(null); }
  };

  if (err) return <div className="p-6" dir="rtl"><p className="rounded-lg bg-rose-50 p-3 font-bold text-rose-700">{err}</p><Link to="/inventory/cut-dispatches" className="mt-3 inline-block text-violet-700 underline">رجوع للقائمة</Link></div>;
  if (!d) return <div className="p-10 text-center" dir="rtl"><Loader2 className="mx-auto h-6 w-6 animate-spin" /></div>;

  const btn = 'inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50';
  return (
    <div className="space-y-5 p-6" dir="rtl">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <button type="button" onClick={() => nav('/inventory/cut-dispatches')} className="rounded-lg border p-2 hover:bg-slate-50" aria-label="رجوع"><ArrowRight className="h-4 w-4" /></button>
          <div>
            <h1 className="text-2xl font-bold text-slate-900">إرسالية قص <span className="font-mono" dir="ltr">{d.dispatchNo}</span></h1>
            <p className="text-sm text-slate-500">{badge(d.status)} · {fmtDateTime(new Date(d.createdAt))}</p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={btn} onClick={() => void doPrint()}><Printer className="h-4 w-4" />طباعة</button>
          <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-bold text-slate-700" title="تُطبع بيانات التسليم (الاسم/الهاتف/العنوان/الملاحظات) كصفحة إضافية خلف الإرسالية، بلا أي أرقام مالية">
            <input type="checkbox" checked={withDeliveryPage} onChange={(e) => setWithDeliveryPage(e.target.checked)} data-testid="dispatch-delivery-page" className="accent-indigo-600" />
            صفحة بيانات التسليم خلف الإرسالية
          </label>
          <button type="button" className={btn} disabled={busy !== null} onClick={() => void doPdf()}>{busy === 'pdf' ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileText className="h-4 w-4" />}تحميل PDF</button>
          <button type="button" className={btn} disabled={busy !== null} onClick={() => void doXlsx()}>{busy === 'xlsx' ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileSpreadsheet className="h-4 w-4" />}تصدير Excel</button>
          <button type="button" className={btn} disabled={busy !== null} onClick={() => void doLabels()}>{busy === 'labels' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Tag className="h-4 w-4" />}طباعة الستيكرات</button>
          {d.salesInvoiceId && <Link to={`/invoices/statement/${d.salesInvoiceId}`} className={btn}><Download className="h-4 w-4" />فتح فاتورة البيع {d.salesInvoiceNo}</Link>}
        </div>
      </div>

      <div className="grid grid-cols-1 gap-3 rounded-xl border bg-white p-4 text-sm sm:grid-cols-3">
        <div><span className="text-slate-500">الزبون: </span><b>{d.customerName ?? '—'}</b></div>
        <div><span className="text-slate-500">المستودع: </span><b>{d.warehouseName ?? '—'}</b></div>
        <div><span className="text-slate-500">العملة: </span><b>{d.currencyCode}</b></div>
        <div><span className="text-slate-500">المُدخِل: </span><b>{d.createdBy ?? '—'}</b></div>
        <div><span className="text-slate-500">عدد القصات: </span><b>{d.lines.length}</b></div>
        <div><span className="text-slate-500">فاتورة البيع: </span>{d.salesInvoiceNo ? <b className="font-mono" dir="ltr">{d.salesInvoiceNo}</b> : <b>بانتظار التسعير</b>}</div>
        {d.notes && <div className="sm:col-span-3"><span className="text-slate-500">ملاحظات: </span>{d.notes}</div>}
        <div className="sm:col-span-3 flex flex-wrap items-end gap-2 rounded-lg border border-emerald-200 bg-emerald-50/50 p-2" data-testid="cut-location-box">
          <DeliveryLocationField customerId={d.customerId} value={d.deliveryLocation?.id ?? null} snapshot={d.deliveryLocation ? { name: d.deliveryLocation.name, url: d.deliveryLocation.url } : null} onChange={(id) => void changeLocation(id)} testId="cut-detail-location" className="w-64" />
          <ShareLocationButton name={d.deliveryLocation?.name} url={d.deliveryLocation?.url} partyName={d.customerName ?? undefined} docNo={d.dispatchNo} docLabel="إرسالية قص" />
          {d.deliveryLocation?.url && <label className="inline-flex items-center gap-1 text-xs"><input type="checkbox" data-testid="cut-print-qr" checked={withQr} onChange={(e) => setWithQr(e.target.checked)} />QR الموقع على الإرسالية المطبوعة</label>}
        </div>
      </div>

      <section className="rounded-xl border bg-white">
        <div className="border-b px-4 py-2 font-black">القصات</div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-xs text-slate-600"><tr>{['#', 'باركود القطعة', 'باركود الأصل', 'الخامة', 'كودها', 'اللون', 'كود اللون', 'اللوط', 'الطول (م)', 'المتبقي (م)'].map((h) => <th key={h} className="p-2 text-right">{h}</th>)}</tr></thead>
            <tbody>
              {d.lines.map((l, i) => (
                <tr key={l.cutId} className="border-t">
                  <td className="p-2 text-slate-500">{i + 1}</td>
                  <td className="p-2 font-mono text-violet-700" dir="ltr">{l.cutBarcode}</td>
                  <td className="p-2 font-mono" dir="ltr">{l.originalBarcode}</td>
                  <td className="p-2">{l.itemName ?? ''}</td><td className="p-2 font-mono">{l.materialCode ?? ''}</td>
                  <td className="p-2">{l.colorName ?? ''}</td><td className="p-2 font-mono">{l.colorCode ?? ''}</td><td className="p-2 font-mono">{l.lotNo ?? ''}</td>
                  <td className="p-2 font-mono">{nf(l.cutLengthM)}</td><td className="p-2 font-mono">{nf(l.remainingLengthM)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="rounded-xl border bg-white">
        <div className="border-b px-4 py-2 font-black">{unpriced ? 'التسعير بالمجموعة (كفاتورة البيع)' : 'المجموعات والأسعار'}</div>
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-slate-50 text-xs text-slate-600"><tr>{['الخامة', 'كودها', 'اللون', 'كود اللون', 'القصات', 'الأمتار', `سعر المتر (${d.currencyCode})`, 'الإجمالي'].map((h) => <th key={h} className="p-2 text-right">{h}</th>)}</tr></thead>
            <tbody>
              {groups.map((g) => (
                <tr key={g.key} className="border-t">
                  <td className="p-2">{g.material}</td><td className="p-2 font-mono">{g.materialCode}</td><td className="p-2">{g.colour}</td><td className="p-2 font-mono">{g.colourCode}</td>
                  <td className="p-2 font-mono">{g.rolls}</td><td className="p-2 font-mono">{nf(g.meters)}</td>
                  <td className="p-2">
                    {unpriced && canPrice
                      ? <input type="number" min={0} step={0.01} value={prices[g.key] ?? ''} onChange={(e) => setPrices((p) => ({ ...p, [g.key]: e.target.value }))} className="w-28 rounded-lg border border-slate-300 px-2 py-1 font-mono" dir="ltr" />
                      : <span className="font-mono">{g.unitPrice != null ? nf(g.unitPrice) : '—'}</span>}
                  </td>
                  <td className="p-2 font-mono">{unpriced ? (Number(prices[g.key]) > 0 ? nf(g.meters * Number(prices[g.key])) : '—') : (g.unitPrice != null ? nf(g.meters * g.unitPrice) : '—')}</td>
                </tr>
              ))}
              <tr className="border-t-2 bg-slate-100 font-black">
                <td className="p-2" colSpan={5}>الإجمالي العام</td>
                <td className="p-2 font-mono">{nf(totalMeters)} م</td>
                <td className="p-2" />
                <td className="p-2 font-mono">{totalAmount > 0 ? `${nf(totalAmount)} ${d.currencyCode}` : '—'}</td>
              </tr>
            </tbody>
          </table>
        </div>
        {unpriced && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t bg-slate-50 px-4 py-3">
            <p className="text-xs text-slate-500">{canPrice ? 'أدخل سعر المتر لكل مجموعة ثم أنشئ فاتورة البيع؛ سجل القص يبقى بلا تسعير.' : 'التسعير من صلاحية المحاسب (التسعير) — تبقى الإرسالية بانتظار التسعير.'}</p>
            {canPrice && (
              <button type="button" onClick={() => void submitPrice()} disabled={!allPriced || saving}
                className="inline-flex items-center gap-2 rounded-lg bg-emerald-600 px-5 py-2.5 text-sm font-black text-white hover:bg-emerald-700 disabled:opacity-50">
                {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Scissors className="h-4 w-4" />}تسعير وإنشاء فاتورة البيع
              </button>
            )}
          </div>
        )}
      </section>
    </div>
  );
};
