import { displayItemCode } from '../../lib/importDisplay';
import { fmtDateTime } from '../../lib/dateFormat';
import { ClassificationFilter, classFilterParams, EMPTY_CLASS_FILTER, type ClassFilter } from '../../components/inventory/ClassificationFilter';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useDateSort } from '../../lib/useDateSort';
import { DateSortToggle } from '../../components/common/DateSortToggle';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { BarcodeScanButton } from '../../components/common/BarcodeScanner';
import { ArrowRight, ClipboardCheck, FileSpreadsheet, Loader2, Lock, ScanLine } from 'lucide-react';
import {
  closeStocktake, createStocktake, getStocktake, getStocktakeReport, listStocktakes, scanStocktake,
  type ScanResultKind, type StocktakeReport, type StocktakeScanResult, type StocktakeSummary,
} from '../../lib/api/stocktakeApi';
import { listWarehouses, type ApiWarehouse } from '../../lib/api/warehousesApi';
import { useScreenState } from '../../lib/navState';

const nf = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });
const when = (s: string) => fmtDateTime(new Date(s));
const RESULT_LABEL: Record<ScanResultKind, { text: string; cls: string }> = {
  COUNTED: { text: 'تم جرده ✓', cls: 'bg-emerald-100 text-emerald-800' },
  DUPLICATE: { text: 'ممسوح سابقاً', cls: 'bg-slate-100 text-slate-700' },
  OTHER_WAREHOUSE: { text: 'مسجّل بمستودع آخر', cls: 'bg-amber-100 text-amber-800' },
  NOT_IN_STOCK: { text: 'خارج المخزون (مباع/مستهلك)', cls: 'bg-rose-100 text-rose-800' },
  UNKNOWN: { text: 'باركود غير معروف', cls: 'bg-rose-100 text-rose-800' },
};

/** الجرد: قائمة الجلسات + جلسة جديدة. */
export const StocktakeList = () => {
  const nav = useNavigate();
  const [rows, setRows] = useState<StocktakeSummary[]>([]);
  const [whs, setWhs] = useState<ApiWarehouse[]>([]);
  const [wh, setWh] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [dateSort, setDateSort] = useDateSort('stocktake');
  useEffect(() => {
    void listStocktakes(dateSort).then(setRows).catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر التحميل'));
  }, [dateSort]);
  useEffect(() => { void listWarehouses().then(setWhs).catch(() => setWhs([])); }, []);
  const start = async () => {
    if (!wh) { setErr('اختر المستودع المراد جرده'); return; }
    setBusy(true); setErr('');
    try { const r = await createStocktake(wh); nav(`/inventory/stocktake/${r.id}`); }
    catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر إنشاء الجرد'); setBusy(false); }
  };
  return (
    <div className="mx-auto max-w-5xl space-y-5" dir="rtl">
      <h1 className="flex items-center gap-2 text-2xl font-black text-slate-900"><ClipboardCheck className="h-6 w-6 text-indigo-600" /> جرد المخزن</h1>
      <p className="text-sm text-slate-600">اختر مستودعاً وابدأ جلسة جرد، ثم اقرأ باركودات الأتواب فيُعلَّم كل توب «مجرود». في النهاية يظهر الناقص (موجود بالنظام ولم يُقرأ) والزائد. الجرد لا يغيّر أي رصيد.</p>
      <div className="flex flex-wrap items-end gap-3 rounded-xl border bg-white p-4">
        <label className="text-sm font-bold">المستودع
          <select className="mt-1 block min-w-56 rounded-lg border p-2" value={wh} onChange={(e) => setWh(e.target.value)}>
            <option value="">— اختر —</option>
            {whs.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </select>
        </label>
        <button type="button" disabled={busy} onClick={() => void start()} className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-black text-white hover:bg-indigo-700 disabled:opacity-50">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ScanLine className="h-4 w-4" />} بدء جرد جديد
        </button>
        {err && <span className="text-sm font-bold text-rose-700">{err}</span>}
        <DateSortToggle value={dateSort} onChange={setDateSort} className="ms-auto" />
      </div>
      <div className="overflow-hidden rounded-xl border bg-white">
        <table className="w-full text-sm">
          <thead className="bg-slate-50"><tr><th className="p-2 text-right">رقم الجرد</th><th className="p-2 text-right">المستودع</th><th className="p-2">التاريخ</th><th className="p-2">المجرود</th><th className="p-2">الحالة</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-t hover:bg-slate-50">
                <td className="p-2"><Link className="font-mono font-bold text-indigo-700" to={`/inventory/stocktake/${r.id}`}>{r.sessionNo}</Link></td>
                <td className="p-2">{r.warehouseName}</td>
                <td className="p-2 text-center">{when(r.createdAt)}</td>
                <td className="p-2 text-center font-mono">{r.counted ?? 0}</td>
                <td className="p-2 text-center">{r.status === 'OPEN' ? <span className="rounded bg-amber-100 px-2 py-0.5 text-xs font-bold text-amber-800">مفتوح</span> : <span className="rounded bg-slate-200 px-2 py-0.5 text-xs font-bold">مغلق</span>}</td>
              </tr>
            ))}
            {!rows.length && <tr><td colSpan={5} className="p-6 text-center text-slate-500">لا توجد جلسات جرد بعد.</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  );
};

/** جلسة جرد: مسح الأتواب + عدّادات + تقرير الناقص/الزائد. */
export const StocktakeDetailPage = () => {
  const { id = '' } = useParams();
  const [s, setS] = useState<StocktakeSummary | null>(null);
  const [feed, setFeed] = useState<StocktakeScanResult[]>([]);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [report, setReport] = useState<StocktakeReport | null>(null);
  const [availableOnly, setAvailableOnly] = useState(false);
  const [classFilter, setClassFilter] = useState<ClassFilter>(EMPTY_CLASS_FILTER);
  const [tab, setTab] = useScreenState<'missing' | 'extras' | 'counted'>('tab', 'missing');
  const inputRef = useRef<HTMLInputElement>(null);

  const refresh = useCallback(() => { void getStocktake(id).then(setS).catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر التحميل')); }, [id]);
  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => { if (s?.status === 'OPEN') inputRef.current?.focus(); }, [s?.status, busy]);

  const scan = async (raw: string) => {
    const barcodes = raw.split(/[\s,;]+/).map((b) => b.trim()).filter(Boolean);
    if (!barcodes.length) return;
    setBusy(true); setErr('');
    try {
      const r = await scanStocktake(id, barcodes);
      setFeed((f) => [...r.results.slice().reverse(), ...f].slice(0, 60));
      setS(r.summary); setCode('');
    } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر المسح'); }
    finally { setBusy(false); }
  };
  const camQueue = useRef<Promise<void>>(Promise.resolve());
  /** قراءة بالكاميرا: تسجيل الجرد لكل باركود فوراً؛ غير المعروف/المكرر/من مستودع آخر ينبَّه عليه دون إيقاف القراءة. */
  const scanCam = (raw: string): Promise<{ ok: boolean; message?: string }> => {
    const job = camQueue.current.then(async (): Promise<{ ok: boolean; message?: string }> => {
      const c = raw.trim(); if (!c) return { ok: false, message: 'باركود فارغ' };
      try {
        const r = await scanStocktake(id, [c]);
        setFeed((f) => [...r.results.slice().reverse(), ...f].slice(0, 60));
        setS(r.summary);
        const kind = r.results[0]?.result as ScanResultKind | undefined;
        return kind === 'COUNTED' ? { ok: true } : { ok: false, message: kind ? RESULT_LABEL[kind]?.text ?? kind : 'غير معروف' };
      } catch (e) { return { ok: false, message: e instanceof Error ? e.message : 'تعذّر المسح' }; }
    });
    camQueue.current = job.then(() => undefined, () => undefined);
    return job;
  };
  const loadReport = async (avail = availableOnly) => { setBusy(true); try { setReport(await getStocktakeReport(id, { season: classFilterParams(classFilter).season, patternId: classFilterParams(classFilter).patternId, availableOnly: avail })); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر التقرير'); } finally { setBusy(false); } };
  const close = async () => {
    if (!window.confirm('إغلاق الجرد؟ لن يمكن المسح بعد الإغلاق.')) return;
    setBusy(true);
    try { await closeStocktake(id); refresh(); await loadReport(); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر الإغلاق'); } finally { setBusy(false); }
  };
  const exportXlsx = async () => {
    if (!report) return;
    const XLSX = await import('xlsx');
    const wb = XLSX.utils.book_new();
    const sumLen = (rows: StocktakeReport['missing']) => Math.round(rows.reduce((a, r) => a + (Number(r.length_m) || 0), 0) * 1000) / 1000;
    const sumWt = (rows: Array<{ weight_kg?: number | null }>) => Math.round(rows.reduce((a, r) => a + (Number(r.weight_kg) || 0), 0) * 1000) / 1000;
    const headerBlock = (title: string, rows: Array<unknown>, len?: number, wt?: number): Array<Array<string | number>> => [
      [`محضر جرد مخزون — ${title}`],
      ['رقم الجرد', report.session.sessionNo, 'المستودع', report.session.warehouseName ?? ''],
      ['تاريخ الفتح', report.session.createdAt ? when(report.session.createdAt) : '', 'تاريخ الإغلاق', report.session.closedAt ? when(report.session.closedAt) : 'مفتوح'],
      ['عدد الأتواب', rows.length, 'إجمالي الأمتار (م)', len ?? 0, 'إجمالي الوزن (كغ)', wt ?? 0],
      [],
    ];
    const rollHeaders = ['الباركود', 'الخامة', 'الكود', 'اللون', 'الطول (م)', 'الوزن (كغ)', 'الحالة'];
    const rollRow = (r: StocktakeReport['missing'][number] & { weight_kg?: number | null }) => [
      r.barcode,
      r.item_name ?? '',
      displayItemCode(r.internal_code),
      r.color_name ?? '',
      Number(r.length_m) || 0,
      Number(r.weight_kg) || 0,
      r.status,
    ];
    const makeRollSheet = (title: string, list: StocktakeReport['missing']) =>
      XLSX.utils.aoa_to_sheet([...headerBlock(title, list, sumLen(list), sumWt(list as Array<{ weight_kg?: number | null }>)), rollHeaders, ...list.map(rollRow)]);
    const extraHeaders = ['الباركود', 'النتيجة', 'الخامة', 'المستودع'];
    const extraRows = report.extras.map((e) => [e.barcode, RESULT_LABEL[e.result as ScanResultKind]?.text ?? e.result, e.item_name ?? '', e.warehouse_name ?? '']);
    const extrasSheet = XLSX.utils.aoa_to_sheet([...headerBlock('الزائد', report.extras), extraHeaders, ...extraRows]);
    XLSX.utils.book_append_sheet(wb, makeRollSheet('الناقص', report.missing), 'الناقص');
    XLSX.utils.book_append_sheet(wb, extrasSheet, 'الزائد');
    XLSX.utils.book_append_sheet(wb, makeRollSheet('المجرود', report.counted), 'المجرود');
    XLSX.writeFile(wb, `${report.session.sessionNo}.xlsx`);
  };

  if (!s) return <div className="p-8 text-center text-slate-500" dir="rtl">{err || 'جارٍ التحميل…'}</div>;
  const open = s.status === 'OPEN';
  const pct = s.expected ? Math.min(100, Math.round(((s.counted ?? 0) / s.expected) * 100)) : 0;
  return (
    <div className="mx-auto max-w-5xl space-y-4" dir="rtl">
      <Link to="/inventory/stocktake" className="inline-flex items-center gap-1 text-sm font-bold text-indigo-700"><ArrowRight className="h-4 w-4" /> كل عمليات الجرد</Link>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-xl font-black">جرد <span className="font-mono">{s.sessionNo}</span> — {s.warehouseName}</h1>
        {open ? <span className="rounded bg-amber-100 px-2 py-1 text-xs font-bold text-amber-800">مفتوح</span> : <span className="flex items-center gap-1 rounded bg-slate-200 px-2 py-1 text-xs font-bold"><Lock className="h-3 w-3" /> مغلق {s.closedAt ? when(s.closedAt) : ''}</span>}
      </div>
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {[['المتوقع بالنظام', s.expected ?? 0, 'text-slate-900'], ['تم جرده', s.counted ?? 0, 'text-emerald-700'], ['الناقص حتى الآن', s.missing ?? 0, 'text-rose-700'], ['زائد/غير مطابق', s.extras ?? 0, 'text-amber-700']].map(([l, v, c]) => (
          <div key={String(l)} className="rounded-xl border bg-white p-3 text-center"><div className="text-xs font-bold text-slate-500">{l}</div><div className={`font-mono text-2xl font-black ${c}`}>{v}</div></div>
        ))}
      </div>
      <div className="h-2 overflow-hidden rounded bg-slate-200"><div className="h-full bg-emerald-500" style={{ width: `${pct}%` }} /></div>

      {open && (
        <form className="flex flex-wrap items-center gap-2 rounded-xl border border-indigo-200 bg-indigo-50 p-3" onSubmit={(e) => { e.preventDefault(); void scan(code); }}>
          <ScanLine className="h-5 w-5 text-indigo-700" />
          <input ref={inputRef} autoFocus dir="ltr" value={code} onChange={(e) => setCode(e.target.value)} placeholder="اقرأ باركود التوب (أو الصق عدة باركودات) ثم Enter"
            className="min-w-64 flex-1 rounded-lg border p-2 font-mono" disabled={busy} />
          <BarcodeScanButton mode="batch" onDetect={(c) => scanCam(c)} className="inline-flex items-center rounded-lg border border-indigo-300 bg-white p-2 text-indigo-700" />
          <button type="submit" disabled={busy || !code.trim()} className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-black text-white disabled:opacity-50">تعليم كمجرود</button>
        </form>
      )}
      {err && <div className="rounded-lg bg-rose-50 p-2 text-sm font-bold text-rose-700">{err}</div>}

      {feed.length > 0 && (
        <div className="rounded-xl border bg-white p-3">
          <div className="mb-2 text-sm font-black">آخر القراءات</div>
          <ul className="max-h-64 space-y-1 overflow-auto text-sm">
            {feed.map((f, i) => (
              <li key={`${f.barcode}-${i}`} className="flex items-center justify-between gap-2 rounded bg-slate-50 px-2 py-1">
                <span className="font-mono">{f.barcode}</span>
                <span className="flex-1 truncate text-slate-600">{f.itemName ?? ''}{f.lengthM != null ? ` · ${nf(f.lengthM)} م` : ''}</span>
                <span className={`rounded px-2 py-0.5 text-xs font-bold ${RESULT_LABEL[f.result].cls}`}>{RESULT_LABEL[f.result].text}</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex flex-wrap gap-2">
        <button type="button" disabled={busy} onClick={() => void loadReport()} className="rounded-lg border bg-white px-4 py-2 text-sm font-black hover:bg-slate-50">عرض تقرير الناقص والزائد</button>
        {report && <label className="inline-flex items-center gap-2 rounded-lg border bg-white px-3 py-2 text-sm font-bold"><input type="checkbox" checked={availableOnly} onChange={(e) => { setAvailableOnly(e.target.checked); void loadReport(e.target.checked); }} /> المتاح للبيع فقط (استبعاد المحجوز)</label>}
        {report && <button type="button" onClick={() => void exportXlsx()} className="inline-flex items-center gap-2 rounded-lg border bg-white px-4 py-2 text-sm font-black hover:bg-slate-50"><FileSpreadsheet className="h-4 w-4" /> تصدير Excel</button>}
        {open && <button type="button" disabled={busy} onClick={() => void close()} className="rounded-lg bg-slate-800 px-4 py-2 text-sm font-black text-white hover:bg-slate-900">إغلاق الجرد</button>}
      </div>

      {report && <ClassificationFilter value={classFilter} onChange={(v) => { setClassFilter(v); void getStocktakeReport(id, { season: classFilterParams(v).season, patternId: classFilterParams(v).patternId, availableOnly }).then(setReport).catch(() => undefined); }} />}
      {report && (
        <div className="rounded-xl border bg-white">
          <div className="flex gap-1 border-b p-2">
            {([['missing', `الناقص (${report.missing.length})`], ['extras', `الزائد (${report.extras.length})`], ['counted', `المجرود (${report.counted.length})`]] as const).map(([k, l]) => (
              <button key={k} type="button" onClick={() => setTab(k)} className={`rounded-lg px-3 py-1.5 text-sm font-bold ${tab === k ? 'bg-indigo-600 text-white' : 'hover:bg-slate-100'}`}>{l}</button>
            ))}
          </div>
          <div className="max-h-[28rem] overflow-auto">
            <table className="w-full text-sm">
              {tab === 'extras' ? (
                <>
                  <thead className="sticky top-0 bg-slate-50"><tr><th className="p-2 text-right">الباركود</th><th className="p-2 text-right">النتيجة</th><th className="p-2 text-right">الخامة</th><th className="p-2 text-right">مستودعه الحالي</th></tr></thead>
                  <tbody>{report.extras.map((e) => <tr key={e.barcode} className="border-t"><td className="p-2 font-mono">{e.barcode}</td><td className="p-2">{RESULT_LABEL[e.result as ScanResultKind]?.text ?? e.result}</td><td className="p-2">{e.item_name ?? '—'}</td><td className="p-2">{e.warehouse_name ?? '—'}</td></tr>)}</tbody>
                </>
              ) : (
                <>
                  <thead className="sticky top-0 bg-slate-50"><tr><th className="p-2 text-right">الباركود</th><th className="p-2 text-right">الخامة</th><th className="p-2 text-right">اللون</th><th className="p-2">الطول (م)</th></tr></thead>
                  <tbody>{(tab === 'missing' ? report.missing : report.counted).map((r) => <tr key={r.barcode} className={`border-t ${r.status === 'RESERVED' ? 'bg-violet-50' : ''}`}><td className="p-2 font-mono">{r.barcode}{r.status === 'RESERVED' && <span className="ms-2 rounded bg-violet-200 px-1.5 text-[10px] font-bold text-violet-900">محجوز{r.reservation_no ? ` ${r.reservation_no}` : ''}</span>}</td><td className="p-2">{r.item_name ?? '—'}</td><td className="p-2">{r.color_name ?? '—'}</td><td className="p-2 text-center font-mono">{nf(r.length_m)}</td></tr>)}</tbody>
                </>
              )}
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
