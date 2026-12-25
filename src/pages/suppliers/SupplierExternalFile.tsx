import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLiveRefresh } from '../../lib/liveSync';
import { fmtDate } from '../../lib/dateFormat';
import { Link, useParams } from 'react-router-dom';
import { ArrowRight, Download, Printer } from 'lucide-react';
import {
  addSupplierPriceApi, BASIS_LABEL, getSupplierFile, getSupplierPrices, getSupplierSummary, listCatalogServices, putSupplierCategories, putSupplierServices, PRICE_UNIT_LABEL, UNIT_LABEL,
  type BillingBasis, type CatalogService, type PriceRow, type PriceUnit, type SupplierFile,
} from '../../lib/api/externalMfgApi';
import { SUPPORTED_CURRENCIES } from '../../lib/currency';
import { listFabricItems, type ApiFabricItem } from '../../lib/api/fabricItemsApi';
import { DateInput } from '../../components/common/DateInput';
import { useScreenState } from '../../lib/navState';
import { useBranchPricingCurrency } from '../../hooks/useDefaultCurrency';

const nf = (n: unknown, d = 2) => (n == null || n === '' ? '—' : Number(n).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }));
type Tab = 'services' | 'prices' | 'external';

/** ملف مورد المصنعية: تصنيفاته وخدماته، أسعار الخدمات (للمخوّلين)، وكشف المصنعية الخارجية. */
export const SupplierExternalFile = () => {
  const { id = '' } = useParams();
  const [file, setFile] = useState<SupplierFile | null>(null), [catalog, setCatalog] = useState<CatalogService[]>([]);
  const [tab, setTab] = useScreenState<Tab>('tab', 'services'), [err, setErr] = useState(''), [ok, setOk] = useState(''), [busy, setBusy] = useState(false);
  const load = useCallback(async () => { try { setFile(await getSupplierFile(id)); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر التحميل'); } }, [id]);
  useLiveRefresh(['external', 'suppliers', 'accounts'], () => void load());
  useEffect(() => { void load(); void listCatalogServices().then(setCatalog).catch(() => setCatalog([])); }, [load]);
  if (!file) return <div className="p-8 text-center text-slate-500" dir="rtl">{err || 'جارٍ التحميل…'}</div>;
  const tabs: Array<[Tab, string]> = [['services', 'التصنيفات وخدمات المصنعية'], ...(file.canPrice ? [['prices', 'أسعار خدمات المصنعية'] as [Tab, string]] : []), ['external', 'المصنعية الخارجية (كشف)']];
  const act = async (fn: () => Promise<unknown>, msg: string) => { setBusy(true); setErr(''); setOk(''); try { await fn(); setOk(msg); await load(); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر التنفيذ'); } finally { setBusy(false); } };
  return <div className="mx-auto max-w-6xl space-y-4" dir="rtl">
    <Link to="/suppliers" className="inline-flex items-center gap-1 text-sm font-bold text-indigo-700"><ArrowRight className="h-4 w-4" /> الموردون</Link>
    <h1 className="text-2xl font-black text-slate-900">{file.supplier.name} <span className="text-base font-bold text-slate-500">— المصنعية الخارجية</span></h1>
    <div className="flex flex-wrap gap-1 border-b">{tabs.map(([k, l]) => <button key={k} type="button" onClick={() => setTab(k)} className={`rounded-t-lg px-4 py-2 text-sm font-black ${tab === k ? 'bg-indigo-600 text-white' : 'hover:bg-slate-100'}`}>{l}</button>)}</div>
    {file.supplier.is_processing_party && !file.services.some((s) => s.linked_active) && <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm font-bold text-amber-900">تنبيه: لم تُربط بهذا المورد أي خدمة مصنعية. تبقى إرسالياته القديمة قابلة للاستكمال، ولكن لا تخضع الإرساليات الجديدة للخدمات المعتمدة حتى تحدّد له خدماته من «التصنيفات وخدمات المصنعية».</div>}
    {err && <div role="alert" className="rounded-lg bg-rose-50 p-2 text-sm font-bold text-rose-700">{err}</div>}
    {ok && <div role="status" className="rounded-lg bg-emerald-50 p-2 text-sm font-bold text-emerald-700">{ok}</div>}

    {tab === 'services' && <div className="grid gap-4 md:grid-cols-2">
      <section className="rounded-xl border bg-white p-4">
        <h2 className="mb-2 font-black">تصنيفات المورد (واحد أو أكثر)</h2>
        <p className="mb-2 text-xs text-slate-500">المورد قد يكون مورد بضائع ومورد خدمات في الوقت نفسه؛ حسابه المحاسبي الحالي لا يتغير.</p>
        <div className="flex flex-wrap gap-2">{file.categories.filter((c) => c.is_active).map((c) => {
          const on = file.categoryIds.includes(c.id);
          return <label key={c.id} className={`flex items-center gap-1 rounded-full border px-3 py-1 text-sm ${on ? 'border-indigo-500 bg-indigo-50 font-bold' : ''}`}>
            <input type="checkbox" disabled={!file.canManage || busy} checked={on} onChange={() => void act(() => putSupplierCategories(id, on ? file.categoryIds.filter((x) => x !== c.id) : [...file.categoryIds, c.id]), 'تم حفظ التصنيفات')} /> {c.name}</label>;
        })}</div>
        {file.supplier.is_processing_party && <p className="mt-2 text-xs font-bold text-emerald-700">هذا المورد جهة تجهيز/مصنعية.</p>}
      </section>
      <section className="rounded-xl border bg-white p-4">
        <h2 className="mb-2 font-black">خدمات المصنعية التي يقدمها</h2>
        <p className="mb-2 text-xs text-slate-500">لا تظهر عند الإرسال أو الاستلام إلا الخدمات الفعّالة المرتبطة هنا. إيقاف خدمة لا يحذف العمليات التاريخية، وإضافة خدمة لا تعدّل إرساليات سابقة.</p>
        <ul className="space-y-1">{catalog.filter((c) => c.is_active || file.services.some((s) => s.service_id === c.id)).map((c) => {
          const link = file.services.find((s) => s.service_id === c.id); const on = !!link?.linked_active;
          return <li key={c.id} className="flex items-center justify-between rounded bg-slate-50 px-2 py-1 text-sm">
            <label className="flex items-center gap-2"><input type="checkbox" disabled={!file.canManage || busy} checked={on} onChange={() => void act(() => putSupplierServices(id, [{ serviceId: c.id, isActive: !on }]), on ? 'أُوقفت الخدمة للمورد' : 'رُبطت الخدمة بالمورد')} />{c.name}{!c.is_active && <span className="text-xs text-rose-600"> (موقوفة بالدليل)</span>}</label>
            {link && !on && <span className="text-xs text-slate-500">موقوفة لهذا المورد</span>}
          </li>;
        })}</ul>
        {!file.canManage && <p className="mt-2 text-xs text-amber-700">تعديل الخدمات بصلاحية خاصة (محاسب/مدير).</p>}
      </section>
    </div>}
    {tab === 'prices' && file.canPrice && <PricesTab supplierId={id} services={file.services.filter((s) => s.linked_active)} />}
    {tab === 'external' && <ExternalTab supplierId={id} />}
  </div>;
};

function PricesTab({ supplierId, services }: { supplierId: string; services: SupplierFile['services'] }) {
  const branch = useBranchPricingCurrency();
  const [data, setData] = useState<{ current: PriceRow[]; history: PriceRow[] } | null>(null), [items, setItems] = useState<ApiFabricItem[]>([]);
  const [curTouched, setCurTouched] = useState(false);
  const [f, setF] = useState<{ serviceId: string; fabricItemId: string; unitPrice: string; currencyCode: string; pricingUnit: PriceUnit; billingBasis: BillingBasis; effectiveFrom: string; notes: string }>({ serviceId: '', fabricItemId: '', unitPrice: '', currencyCode: branch.currency, pricingUnit: 'METER', billingBasis: 'RECEIVED', effectiveFrom: '', notes: '' });
  const [err, setErr] = useState(''), [showHist, setShowHist] = useState(false);
  useEffect(() => {
    if (!branch.loaded) return;
    if (branch.locked || !curTouched) setF((prev) => ({ ...prev, currencyCode: branch.currency }));
  }, [branch.loaded, branch.locked, branch.currency, curTouched]);
  const load = useCallback(() => { void getSupplierPrices(supplierId).then(setData).catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر التحميل')); }, [supplierId]);
  useEffect(() => { load(); void listFabricItems({ pageSize: 300 } as never).then((r) => setItems(r.data)).catch(() => setItems([])); }, [load]);
  const activeCurrency = branch.locked ? branch.currency : f.currencyCode;
  const save = async () => {
    setErr('');
    try { await addSupplierPriceApi(supplierId, { serviceId: f.serviceId, fabricItemId: f.fabricItemId || null, unitPrice: Number(f.unitPrice), currencyCode: activeCurrency, pricingUnit: f.pricingUnit, billingBasis: f.billingBasis, effectiveFrom: f.effectiveFrom || undefined, notes: f.notes || undefined }); setF({ ...f, unitPrice: '', notes: '' }); load(); }
    catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر الحفظ'); }
  };
  const rows = showHist ? data?.history : data?.current;
  return <div className="space-y-3">
    <section className="rounded-xl border bg-white p-4">
      <h2 className="mb-2 font-black">إضافة سعر جديد (سجل لا يُعدَّل: السعر الأحدث بتاريخ سريانه هو الساري)</h2>
      <div className="grid gap-2 md:grid-cols-4">
        <select className="rounded border p-2" aria-label="الخدمة" value={f.serviceId} onChange={(e) => setF({ ...f, serviceId: e.target.value })}><option value="">— الخدمة —</option>{services.map((s) => <option key={s.service_id} value={s.service_id}>{s.name}</option>)}</select>
        <select className="rounded border p-2" aria-label="الخامة" value={f.fabricItemId} onChange={(e) => setF({ ...f, fabricItemId: e.target.value })}><option value="">سعر عام للخدمة</option>{items.map((i) => <option key={i.id} value={i.id}>سعر خاص: {i.name}</option>)}</select>
        <input className="rounded border p-2" type="number" min="0" step="0.0001" aria-label="سعر الوحدة" placeholder="سعر الوحدة" value={f.unitPrice} onChange={(e) => setF({ ...f, unitPrice: e.target.value })} />
        <div>
          <select className="w-full rounded border p-2" aria-label="العملة" disabled={branch.locked} value={activeCurrency} onChange={(e) => { setCurTouched(true); setF({ ...f, currencyCode: e.target.value }); }}>{SUPPORTED_CURRENCIES.filter((c) => !branch.locked || c.code === branch.currency).map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}</select>
          {!branch.locked && activeCurrency !== branch.currency && (
            <span data-testid="currency-mismatch-badge" className="mt-1 inline-flex items-center gap-1 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-800">
              ⚠️ مخالفة لعملة الفرع ({branch.currency})
            </span>
          )}
        </div>
        <select className="rounded border p-2" aria-label="وحدة التسعير" value={f.pricingUnit} onChange={(e) => setF({ ...f, pricingUnit: e.target.value as PriceUnit })}>{(Object.keys(PRICE_UNIT_LABEL) as PriceUnit[]).map((u) => <option key={u} value={u}>{PRICE_UNIT_LABEL[u]}</option>)}</select>
        <select className="rounded border p-2" aria-label="أساس المحاسبة" value={f.billingBasis} onChange={(e) => setF({ ...f, billingBasis: e.target.value as BillingBasis })}>{(Object.keys(BASIS_LABEL) as BillingBasis[]).map((b) => <option key={b} value={b}>{BASIS_LABEL[b]}</option>)}</select>
        <label className="text-xs">تاريخ بداية السريان<DateInput className="mt-1 block w-full rounded border p-2" value={f.effectiveFrom} onChange={(e) => setF({ ...f, effectiveFrom: e.target.value })} /></label>
        <input className="rounded border p-2" placeholder="ملاحظات الاتفاق" value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />
      </div>
      <button type="button" disabled={!f.serviceId || !(Number(f.unitPrice) >= 0) || f.unitPrice === ''} onClick={() => void save()} className="mt-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-black text-white disabled:opacity-50">حفظ السعر</button>
      {err && <span className="ms-3 text-sm font-bold text-rose-700">{err}</span>}
    </section>
    <section className="rounded-xl border bg-white p-4">
      <div className="mb-2 flex items-center justify-between"><h2 className="font-black">{showHist ? 'سجل الأسعار السابقة والحالية' : 'الأسعار الحالية السارية'}</h2><button type="button" className="rounded border px-3 py-1 text-xs font-bold" onClick={() => setShowHist((x) => !x)}>{showHist ? 'عرض السارية فقط' : 'عرض السجل الكامل'}</button></div>
      <div className="overflow-x-auto"><table className="w-full min-w-[720px] text-sm"><thead className="bg-slate-50"><tr><th className="p-2 text-right">الخدمة</th><th className="p-2 text-right">الخامة</th><th className="p-2">السعر</th><th className="p-2">الوحدة</th><th className="p-2">أساس المحاسبة</th><th className="p-2">يسري من</th><th className="p-2 text-right">ملاحظات</th><th className="p-2">بواسطة</th></tr></thead>
        <tbody>{rows?.map((r) => <tr key={r.id} className="border-t"><td className="p-2">{r.service_name}</td><td className="p-2">{r.item_name ?? <span className="text-slate-500">عام</span>}</td><td className="p-2 text-center font-mono">{nf(r.unit_price, 4)} {r.currency_code}</td><td className="p-2 text-center">{PRICE_UNIT_LABEL[r.pricing_unit]}</td><td className="p-2 text-center">{BASIS_LABEL[r.billing_basis]}</td><td className="p-2 text-center">{r.effective_from}</td><td className="p-2 text-xs">{r.notes}</td><td className="p-2 text-center text-xs">{r.by}</td></tr>)}
          {!rows?.length && <tr><td colSpan={8} className="p-4 text-center text-slate-500">لا أسعار.</td></tr>}</tbody></table></div>
    </section>
  </div>;
}

function ExternalTab({ supplierId }: { supplierId: string }) {
  const [from, setFrom] = useState(''), [to, setTo] = useState(''), [search, setSearch] = useState('');
  const [d, setD] = useState<Record<string, any> | null>(null), [canPrice, setCanPrice] = useState(false), [err, setErr] = useState('');
  useEffect(() => { setD(null); getSupplierSummary(supplierId, from || undefined, to || undefined).then((r) => { setD(r.data); setCanPrice(r.canPrice); }).catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر التحميل')); }, [supplierId, from, to]);
  const jobs = useMemo(() => ((d?.jobs as any[]) ?? []).filter((j) => !search || `${j.job_no} ${j.services ?? ''}`.toLowerCase().includes(search.toLowerCase())), [d, search]);
  if (err) return <div role="alert" className="rounded-lg bg-rose-50 p-2 text-sm font-bold text-rose-700">{err}</div>;
  if (!d) return <p className="text-slate-500">جارٍ التحميل…</p>;
  const t = d.totals, q = d.quality, bc = d.billingCounts ?? {};
  const exportXlsx = async () => {
    const XLSX = await import('xlsx');
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(jobs.map((j) => ({ 'رقم الإرسالية': j.job_no, النوع: j.job_kind === 'LEGACY_RECEIPT' ? 'استلام مرحّل' : 'إرسالية', التاريخ: j.sent_date, 'الموعد المتوقع': j.due_date ?? '', الخدمات: j.services ?? '', 'مرسل (م)': j.sent_m, 'مستلم (م)': j.received_m, 'متبقٍ (م)': j.remaining_m ?? '', الحالة: j.closed ? 'مغلقة' : j.late ? 'متأخرة' : 'مفتوحة' }))), 'الإرساليات');
    if (canPrice && d.costByService) XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet((d.costByService as any[]).map((c) => ({ الخدمة: c.service, العملة: c.currency, الوحدة: c.unit, الإجمالي: c.total, الكمية: c.qty, 'متوسط تكلفة الوحدة': c.avg_unit_cost }))), 'تكلفة الخدمات');
    XLSX.writeFile(wb, `supplier-external-${supplierId.slice(0, 8)}.xlsx`);
  };
  const tile = (label: string, value: unknown, tone = '') => <div className={`rounded-xl border bg-white p-3 text-center ${tone}`}><div className="text-xs font-bold text-slate-500">{label}</div><div className="font-mono text-xl font-black">{String(value ?? '—')}</div></div>;
  return <div className="space-y-4">
    <div className="flex flex-wrap items-end gap-2 text-sm">
      <label className="text-xs">من<DateInput className="mt-1 block rounded border p-1" value={from} onChange={(e) => setFrom(e.target.value)} /></label>
      <label className="text-xs">إلى<DateInput className="mt-1 block rounded border p-1" value={to} onChange={(e) => setTo(e.target.value)} /></label>
      <input className="rounded border p-2" placeholder="بحث: رقم/خدمة" value={search} onChange={(e) => setSearch(e.target.value)} />
      <button type="button" className="inline-flex items-center gap-1 rounded border px-3 py-2 font-bold" onClick={() => window.print()}><Printer className="h-4 w-4" /> طباعة</button>
      <button type="button" className="inline-flex items-center gap-1 rounded border px-3 py-2 font-bold" onClick={() => void exportXlsx()}><Download className="h-4 w-4" /> تصدير Excel</button>
      <Link className="rounded border px-3 py-2 font-bold text-indigo-700" to={d.statementPath}>كشف حساب المورد</Link>
    </div>
    <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
      {tile('إرساليات مفتوحة', t.openJobs)}{tile('إرساليات مكتملة', t.closedJobs)}{tile('استلام جزئي', t.partialReceipts)}{tile('استلامات مرحّلة', t.legacyReceipts)}
      {tile('بضاعة متبقية لدى المورد (م)', nf(t.goodsAtSupplierM, 1))}{tile('إرساليات متأخرة', t.lateJobs, t.lateJobs ? 'border-rose-300' : '')}{tile('خيسان متوقع (م)', nf(t.expectedWasteM, 1))}{tile('خيسان فعلي (م)', nf(t.actualShortageM, 1))}
      {tile('خدمات بانتظار التسعير', bc.PENDING ?? 0, (bc.PENDING ?? 0) ? 'border-amber-300' : '')}{tile('مسعّرة غير مفوترة', bc.PRICED ?? 0)}{tile('خدمات مفوترة', bc.INVOICED ?? 0)}{tile('عيوب / إعادة تجهيز', `${q.defective} / ${q.rework}`)}
    </div>
    <p className="text-xs text-slate-500">الخيسان المتوقع من نسبة الهالك الافتراضية لنوع التجهيز عند توفرها؛ والبضاعة المتبقية تُحسب فقط للإرساليات ذات الكميات المعروفة (لا للاستلام المرحّل).</p>
    <div className="overflow-x-auto rounded-xl border bg-white"><table className="w-full min-w-[820px] text-sm"><thead className="bg-slate-50"><tr><th className="p-2 text-right">الإرسالية</th><th className="p-2">التاريخ</th><th className="p-2">الموعد</th><th className="p-2 text-right">الخدمات</th><th className="p-2">مرسل (م)</th><th className="p-2">مستلم (م)</th><th className="p-2">متبقٍ (م)</th><th className="p-2">الحالة</th></tr></thead>
      <tbody>{jobs.map((j) => <tr key={j.id} className="border-t"><td className="p-2"><Link className="font-mono font-bold text-indigo-700" to={`/purchases/external-jobs/${j.id}`}>{j.job_no}</Link>{j.job_kind === 'LEGACY_RECEIPT' && <span className="ms-1 rounded bg-slate-200 px-1 text-[10px]">مرحّل</span>}</td><td className="p-2 text-center">{fmtDate(j.sent_date)}</td><td className="p-2 text-center">{j.due_date?fmtDate(j.due_date):'—'}</td><td className="p-2 text-xs">{j.services}</td><td className="p-2 text-center font-mono">{nf(j.sent_m, 1)}</td><td className="p-2 text-center font-mono">{nf(j.received_m, 1)}</td><td className="p-2 text-center font-mono">{j.remaining_m == null ? '—' : nf(j.remaining_m, 1)}</td><td className="p-2 text-center text-xs font-bold">{j.closed ? 'مغلقة' : j.late ? <span className="text-rose-700">متأخرة</span> : j.job_kind === 'LEGACY_RECEIPT' ? 'مستلمة' : 'مفتوحة'}</td></tr>)}
        {!jobs.length && <tr><td colSpan={8} className="p-4 text-center text-slate-500">لا إرساليات.</td></tr>}</tbody></table></div>
    {canPrice && d.costByService && <div className="grid gap-4 md:grid-cols-2">
      <section className="rounded-xl border bg-white p-3"><h3 className="mb-2 font-black">تكلفة المصنعية حسب الخدمة (بالعملة الأصلية)</h3><table className="w-full text-sm"><thead className="bg-slate-50"><tr><th className="p-1 text-right">الخدمة</th><th className="p-1">الإجمالي</th><th className="p-1">الكمية</th><th className="p-1">متوسط الوحدة</th></tr></thead><tbody>{(d.costByService as any[]).map((c, i) => <tr key={i} className="border-t"><td className="p-1">{c.service}</td><td className="p-1 text-center font-mono">{nf(c.total)} {c.currency}</td><td className="p-1 text-center font-mono">{nf(c.qty, 1)} {UNIT_LABEL[c.unit as PriceUnit]}</td><td className="p-1 text-center font-mono">{c.avg_unit_cost != null ? nf(c.avg_unit_cost, 3) : '—'}</td></tr>)}</tbody></table></section>
      <section className="rounded-xl border bg-white p-3"><h3 className="mb-2 font-black">حسب الخامة وحسب الفترة</h3><table className="w-full text-sm"><tbody>{(d.costByItem as any[]).map((c, i) => <tr key={`i${i}`} className="border-t"><td className="p-1">{c.item}</td><td className="p-1 text-center font-mono">{nf(c.total)} {c.currency}</td></tr>)}{(d.costByMonth as any[]).map((c, i) => <tr key={`m${i}`} className="border-t bg-slate-50"><td className="p-1">شهر {c.month}</td><td className="p-1 text-center font-mono">{nf(c.total)} {c.currency}</td></tr>)}</tbody></table>
        <p className="mt-2 text-xs text-slate-600">مفوتر: {(d.invoiced as any[]).map((x) => `${nf(x.total)} ${x.currency}`).join(' · ') || '—'} — مسعّر غير مفوتر: {(d.pendingAmounts as any[]).map((x) => `${nf(x.total)} ${x.currency}`).join(' · ') || '—'}</p></section>
    </div>}
    {!canPrice && <p className="text-xs text-slate-500">المبالغ والأسعار والتكاليف متاحة للمحاسب والمدير فقط.</p>}
  </div>;
}
