import { sentFabrics } from '../../lib/externalSentFabrics';
import { useDefaultCurrency, useBranchPricingCurrency } from '../../hooks/useDefaultCurrency';
import { fmtDateTime } from '../../lib/dateFormat';
import { manufacturingError } from '../../lib/externalManufacturingI18n';
import {ExternalMixedCostPanel} from './ExternalMixedCostPanel';
import { useTranslation } from 'react-i18next';
import React, { useEffect, useRef, useState } from 'react';
import { Link,useSearchParams } from 'react-router-dom';
import { renderExternalJobPricingA4Html } from '../../lib/printing/renderExternalJobPricingA4';
import { getManufacturing, manufacturingAction, type ManufacturingResponse, type ServiceBasis } from '../../lib/api/externalManufacturingApi';
import { listFabricItems, type ApiFabricItem } from '../../lib/api/fabricItemsApi';
import { listWarehouses, type ApiWarehouse } from '../../lib/api/warehousesApi';
import { listLocations } from '../../lib/api/warehousesApi';
import { postExternalJobFee } from '../../lib/api/externalJobsApi';
import { renderExternalManufacturingBatch } from '../../lib/printing/renderExternalManufacturingBatch';
import { openDocumentPrintWindow } from '../../lib/printing/documentPrint';
import { listSupplierServicesApi, type SupplierServiceLink } from '../../lib/api/externalMfgApi';
import { useScreenState } from '../../lib/navState';
import { todayYmd } from '../../lib/businessDate';

type Row = { resultItemId: string; serviceIds: string[] | null; extraServiceIds: string[]; itemId: string; targetKey: string; lengthM: string; weightKg: string; barcode: string; lotNo: string; colorName: string; colorCode: string; widthCm: string; gsm: string; defective: boolean; defectReason: 'DYE_HOUSE' | 'INTERNAL_KNITTING' | 'OTHER'; responsibleParty: string; notes: string };
const blank = (defaults: { widthCm?: string | null; gsm?: string | null; lotNo?: string } = {}): Row => ({ resultItemId: '', lotNo: defaults.lotNo ?? '', serviceIds: null, extraServiceIds: [], itemId: '', targetKey: '', lengthM: '', weightKg: '', barcode: '', colorName: '', colorCode: '', widthCm: defaults.widthCm ?? '', gsm: defaults.gsm ?? '', defective: false, defectReason: 'DYE_HOUSE', responsibleParty: '', notes: '' });
const inputClass = 'border rounded p-2 w-full text-sm';
const remaining = (l: { sent_length_m: string; returned_m: string; shortage_m: string; excess_m: string }) => Math.max(0, Math.round((Number(l.sent_length_m) + Number(l.excess_m) - Number(l.returned_m) - Number(l.shortage_m)) * 1000) / 1000);

/** مفتاح الربط «أوردر|سطر لون» ← مرجع الخادم (فارغ = تلقائي، «|» = مخزون عام). */
const targetRefOf = (key: string) => {
  if (!key) return undefined;
  const [order, line] = key.split('|');
  return { customerOrderId: order || null, customerOrderLineId: line || null };
};

const fmtFigure = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 });

export function ExternalManufacturingLifecycle({ jobId, receiving = false, initialTab }: { jobId: string; receiving?: boolean; initialTab?: 'quality' }) {
  const { defaultCurrency } = useDefaultCurrency();
  const branchLock = useBranchPricingCurrency();
  const [query]=useSearchParams();
  const manufacturingOrigin=query.get('from')==='manufacturing';
  const { t: lifecycleT, i18n: lifecycleI18n } = useTranslation('externalJobs');
  const [response, setResponse] = useState<ManufacturingResponse | null>(null);
  const [warehouses, setWarehouses] = useState<ApiWarehouse[]>([]);
  const [warehouseId, setWarehouseId] = useState('');
  const [locations, setLocations] = useState<{ id: string; name: string }[]>([]);
  const [locationId, setLocationId] = useState('');
  const [rows, setRows] = useState<Row[]>([blank()]);
  const [paper, setPaper] = useState('');
  const [movementDate, setMovementDate] = useState(() => todayYmd());
  const [notes, setNotes] = useState('');
  const [attachments, setAttachments] = useState('');
  const [completed, setCompleted] = useState<string[]>([]);
  /** خدمات إضافية نُفّذت فعلاً ومعتمدة ضمن خدمات المورد (تُوثَّق كاختلاف عن الإرسالية). */
  const [extraSel, setExtraSel] = useState<Array<{ serviceId: string; reason: string }>>([]);
  const [supplierSvcs, setSupplierSvcs] = useState<SupplierServiceLink[]>([]);
  useEffect(() => {
    const sid = (response?.data.job as unknown as { supplier_id?: string } | undefined)?.supplier_id;
    if (!sid) return;
    listSupplierServicesApi(sid, true).then((r) => setSupplierSvcs(r.filter((x) => x.domain !== 'YARN'))).catch(() => setSupplierSvcs([]));
  }, [response?.data.job]);
  const [receiveStep, setReceiveStep] = useState<1 | 2>(1);
  const [tab, setTab] = useScreenState<'overview'|'receive'|'quality'|'settlements'|'pricing'>('tab', initialTab || (['overview','receive','quality','settlements','pricing'].includes(query.get('tab') ?? '') ? (query.get('tab') as 'overview'|'receive'|'quality'|'settlements'|'pricing') : (query.get('quality')==='1'?'quality':'overview')));
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const retry = useRef<{ payload: string; id: string } | null>(null);
  const [services, setServices] = useState<{ name: string; quantity: string; basis: ServiceBasis }[]>([]);
  const [prices, setPrices] = useState<{ serviceId: string; unitPrice: string; currencyCode: string; basis: ServiceBasis; approvedQuantity: string }[]>([]);
  const [settlement, setSettlement] = useState({ amountM: '', reason: '', category: 'SHORTAGE' as 'SHORTAGE' | 'WASTE' | 'SPOILAGE' | 'EXCESS', sourceLineId: '' });
  const calcPrices = (result: ManufacturingResponse) => {
    const sentKg = result.data.lines.reduce((n, l) => n + Number((l as unknown as { sent_weight_kg?: string | number | null }).sent_weight_kg ?? 0), 0);
    const recvKg = result.data.batches.flatMap((b) => b.lines).reduce((n, l) => n + (Number(l.weight_kg) || 0), 0);
    const kgFallback = (recvKg > 0 ? recvKg : sentKg).toFixed(3);
    return result.data.services.map((s) => ({
      serviceId: s.id,
      unitPrice: s.unit_price ?? '',
      currencyCode: s.currency_code ?? defaultCurrency,
      basis: s.basis,
      approvedQuantity: s.approved_quantity ?? (s.basis === 'FIXED' ? '1' : s.basis === 'KG' ? kgFallback : s.quantity),
    }));
  };
  const load = async () => {
    const result = await getManufacturing(jobId); setResponse(result);
    setServices(result.data.services.map(s => ({ name: s.name, quantity: s.quantity, basis: s.basis })));
    setPrices(calcPrices(result));
  };
  useEffect(() => { let active = true; getManufacturing(jobId).then(result => {
    if (!active) return; setResponse(result);
    setServices(result.data.services.map(s => ({ name: s.name, quantity: s.quantity, basis: s.basis })));
    setPrices(calcPrices(result));
  }).catch(e => { if (active) setError(manufacturingError(e, lifecycleT)); }); listWarehouses({ status: 'active' }).then(r => { if (active) setWarehouses(r); }).catch(e => { if (active) setError(manufacturingError(e, lifecycleT)); }); return () => { active = false; }; }, [jobId]);
  useEffect(() => { setLocationId(''); setLocations([]); if (!warehouseId) return; let active = true;
    listLocations(warehouseId).then(r => { if (active) setLocations(r.filter(l => l.is_active)); }).catch(e => { if (active) setError(manufacturingError(e, lifecycleT)); }); return () => { active = false; };
  }, [warehouseId]);
  const run = async (work: () => Promise<unknown>, success: string) => {
    if (lock.current) return; lock.current = true; setBusy(true); setError(''); setMessage('');
    try { await work(); setMessage(success); await load(); } catch (e) { setError(manufacturingError(e, lifecycleT)); }
    finally { lock.current = false; setBusy(false); }
  };
  const [finishedItems, setFinishedItems] = useState<ApiFabricItem[]>([]);
  useEffect(() => { let active = true; listFabricItems({ stage: 'FINISHED', status: 'active', pageSize: 500 }).then(r => { if (active) setFinishedItems(r.data); }).catch(() => undefined); return () => { active = false; }; }, []);
  const patch = (i: number, next: Partial<Row>) => setRows(old => old.map((r, j) => i === j ? { ...r, ...next } : r));
  const receive = () => run(async () => {
    const jobLines = (response?.data?.lines ?? []) as Array<{ sent_entry_basis?: string; entry_basis?: string }>;
    const kgMode = (response?.data?.job as { qty_unit?: string } | undefined)?.qty_unit === 'KG'
      || (jobLines.length > 0 && jobLines.every((l) => l.sent_entry_basis === 'WEIGHT' || l.entry_basis === 'WEIGHT'));
    const payload = { destinationWarehouseId: warehouseId, destinationLocationId: locationId || null, dyePaperNo: paper.trim(), movementDate: movementDate || null, notes: notes.trim() || undefined,
      attachments: attachments.split('\n').map(v => v.trim()).filter(Boolean), completedServiceIds: completed,
      extraServices: extraSel.map(e => ({ serviceId: e.serviceId, reason: e.reason.trim() })),
      lines: rows.map(r => {
        const effKg = r.weightKg === '' ? Number(r.lengthM) : Number(r.weightKg);
        return { serviceIds: r.serviceIds ?? undefined, extraServiceIds: r.extraServiceIds.length ? r.extraServiceIds : undefined, itemId: r.itemId || undefined, resultItemId: r.resultItemId || undefined, targetRef: targetRefOf(r.targetKey),
          lengthM: kgMode ? effKg : Number(r.lengthM),
          entryBasis: kgMode ? 'WEIGHT' as const : 'LENGTH' as const,
          lotNo: r.lotNo.trim() || undefined,
          weightKg: kgMode ? (effKg > 0 ? effKg : null) : (r.weightKg === '' ? null : Number(r.weightKg)),
          barcode: r.barcode.trim() || undefined, colorName: r.colorName.trim() || undefined, colorCode: r.colorCode.trim() || undefined, widthCm: r.widthCm === '' ? null : Number(r.widthCm), gsm: r.gsm === '' ? null : Number(r.gsm),
          defective: r.defective, defectReason: r.defective ? r.defectReason : undefined, responsibleParty: r.defective ? r.responsibleParty.trim() : undefined, notes: r.notes.trim() || undefined };
      }) };
    const signature = JSON.stringify(payload);
    if (!retry.current || retry.current.payload !== signature) retry.current = { payload: signature, id: crypto.randomUUID() };
    await manufacturingAction(jobId, 'returns', { ...payload, requestId: retry.current.id });
    retry.current = null; setRows([blank()]); setPaper(''); setNotes(''); setAttachments(''); setCompleted([]); setExtraSel([]); setReceiveStep(1); setTab('quality');
  }, lifecycleT('lifecycle.returnSaved'));
  if (!response) return <section className="p-4 border rounded">{error || lifecycleT('lifecycle.loading')}</section>;
  const { data, canPrice, canManage, canReceive } = response;
  const typedLines = data.lines as Array<(typeof data.lines)[number] & { sent_entry_basis?: string; entry_basis?: string }>;
  const isKgJob = (data.job as { qty_unit?: string }).qty_unit === 'KG'
    || (typedLines.length > 0 && typedLines.every((l) => l.sent_entry_basis === 'WEIGHT' || l.entry_basis === 'WEIGHT'));
  const sent = data.lines.reduce((n, l) => n + Number(l.sent_length_m), 0);
  const legacyAggregate = data.legacyMode && data.legacy.length > 0;
  const received = legacyAggregate ? data.legacy.reduce((n, r) => n + Number(r.returned_length_m), 0) : data.lines.reduce((n, l) => n + Number(l.returned_m), 0);
  const shortage = legacyAggregate ? data.legacy.reduce((n, r) => n + Number(r.shortage_approved_length_m), 0) : data.lines.reduce((n, l) => n + Number(l.shortage_m), 0);
  const excess = data.lines.reduce((n, l) => n + Number(l.excess_m), 0);
  const defective = data.batches.flatMap(b => b.lines).filter(l => l.defective).reduce((n, l) => n + Number(l.length_m), 0);
  const open = !data.job.lifecycle_closed_at && data.job.document_status === 'CONFIRMED' && !data.legacyMode;
  /** ما لم يرجع بعد، بعد طرح النقص المعتمد وإضافة الزيادة المعتمدة. */
  const difference = Math.max(0, sent + excess - received - shortage);
  const figureUnit = lifecycleT(isKgJob ? 'figures.kg' : 'meterAbbr');
  const receivedKg = data.batches.flatMap(b => b.lines).reduce((n, l) => n + (Number(l.weight_kg) || 0), 0);
  const remainingTotal = Math.round(data.lines.reduce((n, l) => n + remaining(l), 0) * 1000) / 1000;
  // الاستلام بمرجع الكمية الإجمالية: لا اختيار لبكرة مرسلة. تظهر قوائم الخامة/الأوردر فقط عند تعدّدها في المهمة.
  const openLines = data.lines.filter(l => remaining(l) > 0);
  const itemChoices = sentFabrics(openLines).map((f) => [f.id, f.label] as const);
  const targetChoices = [...new Map(openLines.map(l => [`${l.customer_order_id ?? ''}|${l.customer_order_line_id ?? ''}`,
    l.customer_order_no ? `${l.customer_order_no} / ${l.customer_order_line_no ?? ''}` : lifecycleT('traceability.stock')])).entries()];
  const jobDefaults = { widthCm: data.job.finished_width_cm ?? null, gsm: data.job.finished_gsm ?? null };
  const enteredTotal = rows.reduce((n, r) => n + Number((isKgJob ? (r.weightKg || r.lengthM) : r.lengthM) || 0), 0);
  const missing = [
    ...(!warehouseId ? [lifecycleT('lifecycle.missing.warehouse')] : []),
    ...(!paper.trim() ? [lifecycleT('lifecycle.missing.paper')] : []),
    ...(isKgJob
      ? (rows.some(r => !(Number(r.weightKg || r.lengthM) > 0)) ? ['أدخل الوزن الفعلي المستلم (كغ) لكل رول'] : [])
      : (rows.some(r => !(Number(r.lengthM) > 0)) ? [lifecycleT('lifecycle.missing.lengths')] : [])),
    ...(enteredTotal > remainingTotal + 0.0005 ? [isKgJob ? 'مجموع الأوزان المدخلة يتجاوز المتبقي من المهمة' : lifecycleT('lifecycle.missing.exceeds')] : []),
    ...(rows.some(r => r.defective && !r.responsibleParty.trim()) ? [lifecycleT('lifecycle.missing.responsible')] : []),
  ];
  return <section data-external-lifecycle className="min-w-0 bg-white border rounded-xl p-4 space-y-4" dir={lifecycleI18n.dir()}>
    <h3 className="font-bold">{lifecycleT('lifecycle.title')}{data.job.job_no} — {data.job.supplier_name}</h3>
    {data.job.traceability_only && <p className="rounded bg-amber-50 p-3 text-amber-900">{lifecycleT('traceability.costNotice')}</p>}
    {data.job.previous_job_id && <Link to={`/purchases/external-jobs/${data.job.previous_job_id}${manufacturingOrigin?'?from=manufacturing':''}`} className="text-indigo-600">{lifecycleT('lifecycle.previous')}</Link>}
    {error && <p role="alert" className="text-red-700">{error}</p>}{message && <p role="status" className="text-green-700">{message}</p>}
    {data.legacyMode && <p className="text-amber-800">{lifecycleT('lifecycle.legacyNotice')}</p>}
    {data.legacyMode && <div className="border rounded p-3"><p>{lifecycleT('lifecycle.legacyDisplay')}</p>
      {data.legacy.map(r => <p key={r.id}>{fmtDateTime(new Date(r.received_at))} — {r.result_roll_barcode} — {r.returned_length_m}{lifecycleT('lifecycle.meterWeightSeparator')}{r.returned_weight_kg ?? lifecycleT('lifecycle.unknown')}{lifecycleT('lifecycle.kgSeparator')}{r.destination_warehouse_name} — {r.notes}</p>)}
      {!legacyAggregate && data.lines.filter(l => l.line_status === 'RECEIVED').map(l => <p key={l.id}>{l.sent_barcode} ← {l.new_barcode || l.barcode} — {l.returned_m}{lifecycleT('lifecycle.metersSeparator')}{l.received_at ? fmtDateTime(new Date(l.received_at)) : lifecycleT('lifecycle.unknown')} — {l.receipt_notes}</p>)}
    </div>}
    <dl data-testid="job-figures" className="grid grid-cols-3 gap-2 rounded-xl bg-[#F8F8FA] p-3">
      {([['sent', sent, 'text-[#242333]'], ['received', received, 'text-emerald-700'], ['difference', difference, difference > 0.0005 ? 'text-rose-700' : 'text-[#242333]']] as const).map(([key, value, tone]) => (
        <div key={key} data-testid={`job-figure-${key}`} className="min-w-0">
          <dt className="text-[13px] font-bold text-[#68657A]">{lifecycleT(`figures.${key}`)}</dt>
          <dd className={`break-words text-lg font-extrabold leading-tight sm:text-2xl ${tone}`}><bdi dir="ltr" className="tabular-nums">{fmtFigure(value)}</bdi> <span className="text-sm">{figureUnit}</span></dd>
        </div>
      ))}
      {(shortage > 0 || excess > 0 || defective > 0) && (
        <div className="col-span-3 flex flex-wrap gap-x-4 gap-y-1 border-t border-[#E5E3EB] pt-2 text-sm text-[#68657A]">
          {([['shortage', shortage], ['excess', excess], ['defective', defective]] as const).filter(([, value]) => value > 0).map(([key, value]) => (
            <span key={key}>{lifecycleT(`figures.${key}`)}: <bdi dir="ltr" className="font-bold text-[#242333]">{fmtFigure(value)}</bdi> {figureUnit}</span>
          ))}
        </div>
      )}
    </dl>
    <p>{data.legacyMode ? lifecycleT(`status.${data.job.document_status.toLowerCase()}`) : data.job.lifecycle_closed_at ? lifecycleT('lifecycle.closed') : lifecycleT('lifecycle.open')} — {(() => {
      const bs = data.job.billing_status;
      const inv = data.job.billed_invoice_no;
      const amt = data.job.billed_fee_amount;
      const ccy = data.job.billed_fee_currency_code || data.job.fee_currency_code || '';
      const amtTxt = amt != null ? ` (${Number(amt).toFixed(2)} ${ccy})` : '';
      if (bs === 'POSTED') return inv ? `مفوترة ومُرحّلة — ${inv}${amtTxt}` : `${lifecycleT('lifecycle.posted')}${amtTxt}`;
      if (bs === 'INVOICED_DRAFT') return inv ? `مسودة فاتورة — ${inv}${amtTxt}` : `مسودة فاتورة${amtTxt}`;
      if (bs === 'PRICED_PENDING') return `${lifecycleT('lifecycle.pricedPending')}${amtTxt}`;
      return data.job.fee_posted_at ? lifecycleT('lifecycle.posted') : data.job.fee_amount !== null ? lifecycleT('lifecycle.pricedPending') : lifecycleT('lifecycle.unpriced');
    })()}</p>
    {(data.job.raw_width_cm || data.job.finished_width_cm || data.job.raw_gsm || data.job.finished_gsm) && <p className="text-sm text-slate-700">{lifecycleT('lifecycle.sheetPrefix')}{[
      data.job.raw_width_cm ? `${lifecycleT('print.rawWidth')}: ${Number(data.job.raw_width_cm)}` : '',
      data.job.finished_width_cm ? `${lifecycleT('print.finishedWidth')}: ${Number(data.job.finished_width_cm)}` : '',
      data.job.raw_gsm ? `${lifecycleT('print.rawGsm')}: ${Number(data.job.raw_gsm)}` : '',
      data.job.finished_gsm ? `${lifecycleT('print.finishedGsm')}: ${Number(data.job.finished_gsm)}` : '',
    ].filter(Boolean).join(lifecycleT('lifecycle.separator'))}</p>}
    {open && !data.legacyMode && (data.job.inventory_completed_at ? (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm font-bold text-emerald-900">
        <span>{lifecycleT('lifecycle.inventoryDone')}</span>
        {canManage && !data.job.fee_posted_at && <button type="button" className="rounded border border-emerald-300 bg-white px-3 py-1 text-xs" disabled={busy} onClick={() => { if (window.confirm(lifecycleT('lifecycle.reopenConfirm'))) void run(() => manufacturingAction(jobId, 'inventory-reopen', {}), lifecycleT('lifecycle.reopened')); }}>{lifecycleT('lifecycle.reopenInventory')}</button>}
      </div>
    ) : canReceive ? (
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50 p-3 text-sm">
        <span className="font-bold text-indigo-900">{lifecycleT('lifecycle.inventoryPending')}</span>
        <button type="button" className="rounded-lg bg-indigo-700 px-4 py-2 font-bold text-white disabled:opacity-40" disabled={busy} onClick={() => { if (window.confirm(lifecycleT('lifecycle.inventoryConfirm', { remaining: remainingTotal.toFixed(3) }))) void run(() => manufacturingAction(jobId, 'inventory-complete', {}), lifecycleT('lifecycle.inventoryCompleted')); }}>{lifecycleT('lifecycle.completeInventory')}</button>
      </div>
    ) : null)}
    <nav aria-label={lifecycleT('workflow.label')} className="grid grid-cols-2 gap-2 sm:flex sm:flex-wrap">{([
      ['overview',lifecycleT('workflow.overview')],...(receiving&&canReceive&&open&&!data.job.inventory_completed_at?[['receive',lifecycleT('workflow.receive')]]:[]),['quality',lifecycleT('workflow.quality')],...(canManage?[['settlements',lifecycleT('workflow.settlements')]]:[]),['pricing',lifecycleT('workflow.pricing')]
    ] as Array<[typeof tab,string]>).map(([id,label])=><button key={id} data-external-tab={id} aria-current={tab===id?'page':undefined} className={`rounded-lg border px-3 py-2 text-sm font-bold ${tab===id?'bg-indigo-600 text-white':'bg-white text-slate-700'}`} onClick={()=>setTab(id)}>{label}</button>)}</nav>
    {canReceive&&data.batches.length>0&&<Link data-testid="resend-to-supplier" className="inline-block rounded-lg border border-indigo-300 bg-indigo-50 px-3 py-2 text-sm font-bold text-indigo-800" to={`/purchases/external-jobs/processing/new?previousJobId=${jobId}&rework=1`}>إعادة إرسال أتواب لنفس المصبغة (إعادة تحضير / تبديل)</Link>}
    {tab !== 'pricing' ? <>
      {tab==='overview'&&<>
      <div className="overflow-auto"><table className="w-full text-sm"><thead><tr>{(isKgJob
        ? [lifecycleT('lifecycle.itemColumn'), lifecycleT('lifecycle.rollColumn'), 'المرسل (كغ)', 'المستلم (كغ)', 'المتبقي (كغ)', 'النقص المعتمد (كغ)']
        : [lifecycleT('lifecycle.itemColumn'), lifecycleT('lifecycle.rollColumn'), lifecycleT('lifecycle.sentColumn'), lifecycleT('lifecycle.receivedColumn'), lifecycleT('lifecycle.remainingColumn'), lifecycleT('lifecycle.shortageColumn')]).map(h => <th key={h}>{h}</th>)}</tr></thead>
        <tbody>{data.lines.map(l => {
          const lineIsKg = isKgJob || (l as { entry_basis?: string; sent_entry_basis?: string }).entry_basis === 'WEIGHT' || (l as { sent_entry_basis?: string }).sent_entry_basis === 'WEIGHT';
          return <tr key={l.id}><td>{l.item_name} / {l.internal_code}<p className="text-xs text-indigo-700">{l.customer_order_no ? `${l.customer_order_no} / ${l.customer_order_line_no ?? ''}` : lifecycleT('traceability.stock')}</p></td><td>{l.color_name} / {l.roll_no} / {l.sent_barcode}</td><td>{lineIsKg ? `${l.sent_weight_display ?? l.sent_length_m} كغ` : `${l.sent_length_m} / ${l.sent_weight_display ?? lifecycleT('lifecycle.unknown')}`}</td><td>{legacyAggregate ? lifecycleT('lifecycle.legacyUnallocated') : l.returned_m}</td><td>{legacyAggregate ? lifecycleT('lifecycle.legacyUnallocated') : remaining(l).toFixed(3)}</td><td>{legacyAggregate ? lifecycleT('lifecycle.legacyUnallocated') : l.shortage_m}</td></tr>;
        })}</tbody></table></div>
      <h4 className="font-bold">{lifecycleT('lifecycle.servicesTitle')}</h4>
      {data.services.map((s) => {
        const sentKg = data.lines.reduce((n, l) => n + Number((l as unknown as { sent_weight_kg?: string | number | null }).sent_weight_kg ?? 0), 0);
        const displayQty = s.basis === 'KG'
          ? (s.approved_quantity ?? (receivedKg > 0 ? receivedKg.toFixed(3) : sentKg > 0 ? sentKg.toFixed(3) : s.quantity))
          : (s.approved_quantity ?? s.quantity);
        return (
          <p key={s.id}>
            {s.name} — {displayQty} — {s.basis === 'METER' ? lifecycleT('lifecycle.meter') : s.basis === 'KG' ? lifecycleT('lifecycle.kg') : lifecycleT('lifecycle.fixed')}
          </p>
        );
      })}
      {canReceive && open && !data.batches.length && data.job.fee_amount === null && !data.job.inventory_completed_at && <details><summary>{lifecycleT('lifecycle.editServices')}</summary><fieldset disabled={busy} className="space-y-2">
        {services.map((s, i) => <div key={i} className="flex gap-2"><input aria-label={lifecycleT('lifecycle.serviceName')} className={inputClass} value={s.name} onChange={e => setServices(a => a.map((v,j) => j === i ? {...v,name:e.target.value} : v))}/><input aria-label={lifecycleT('lifecycle.serviceQuantity')} className={inputClass} type="number" min="0.001" step="0.001" value={s.quantity} onChange={e => setServices(a => a.map((v,j) => j === i ? {...v,quantity:e.target.value} : v))}/><select value={s.basis} onChange={e => setServices(a => a.map((v,j) => j === i ? {...v,basis:e.target.value as ServiceBasis} : v))}><option value="METER">{lifecycleT('lifecycle.meter')}</option><option value="KG">{lifecycleT('lifecycle.kg')}</option><option value="FIXED">{lifecycleT('lifecycle.fixed')}</option></select><button onClick={() => setServices(a => a.filter((_,j) => j !== i))}>{lifecycleT('lifecycle.delete')}</button></div>)}
        <button onClick={() => setServices(a => [...a,{ name:'',quantity:'1',basis:isKgJob?'KG':'METER' }])}>{lifecycleT('lifecycle.addService')}</button><button onClick={() => run(() => manufacturingAction(jobId,'services',{ services: services.map(s => ({...s,quantity:Number(s.quantity)})) }),lifecycleT('lifecycle.servicesSaved'))}>{lifecycleT('lifecycle.saveServices')}</button>
      </fieldset></details>}
      {!receiving && open && canReceive && <Link data-testid="lifecycle-receive-unified-link" className="inline-block rounded-lg bg-emerald-600 px-3 py-1.5 text-sm font-bold text-white hover:bg-emerald-700" to={`/purchases/intake-operations/new?mode=external&externalJobId=${jobId}`}>{lifecycleT('lifecycle.receive')}</Link>}
      </>}
      {/* سياسة بشير — "نفس شعور فاتورة الشراء": رأس المستند (مستودع/موقع/
          ورقة الصباغة) أعلاه، ثم جدول أسطر بعمود لكل حقل + زر حذف بكل صف +
          صف إجماليات أسفله، بنفس النمط البصري المُستخدَم بجداول فواتير
          الشراء/البيع والمناقلات بالمشروع — المنطق والنداء الخلفي (receive)
          لم يتغيّرا بحرف واحد، تعديل عرض فقط. */}
      {tab==='receive'&&receiving && canReceive && open && <fieldset disabled={busy} className="space-y-3 border rounded-xl p-4 bg-slate-50">
        <legend className="font-bold px-1">{lifecycleT('lifecycle.receiptLegend')}</legend>
        <div className="grid grid-cols-3 gap-2 rounded-lg border bg-white p-3 text-center text-sm">
          <div><div className="text-xs text-slate-500">{isKgJob ? 'إجمالي المرسل (كغ)' : lifecycleT('lifecycle.totalSent')}</div><b>{(sent + excess).toFixed(3)}</b></div>
          <div><div className="text-xs text-slate-500">{isKgJob ? 'إجمالي المستلم (كغ)' : lifecycleT('lifecycle.totalReceived')}</div><b>{received.toFixed(3)}</b></div>
          <div><div className="text-xs text-slate-500">{isKgJob ? 'المتبقي (كغ)' : lifecycleT('lifecycle.totalRemaining')}</div><b className={remainingTotal > 0 ? 'text-amber-700' : 'text-emerald-700'}>{remainingTotal.toFixed(3)}</b></div>
        </div>
        {receiveStep === 1 ? <>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            <label className="text-sm">{lifecycleT('lifecycle.warehouse')}<select aria-label={lifecycleT('lifecycle.warehouse')} className={inputClass} value={warehouseId} onChange={e => setWarehouseId(e.target.value)}><option value="">{lifecycleT('lifecycle.chooseWarehouse')}</option>{warehouses.map(w => <option key={w.id} value={w.id}>{w.name}</option>)}</select></label>
            <label className="text-sm">{lifecycleT('lifecycle.location')}<select aria-label={lifecycleT('lifecycle.location')} className={inputClass} value={locationId} onChange={e => setLocationId(e.target.value)}><option value="">{lifecycleT('lifecycle.noLocation')}</option>{locations.map(l => <option key={l.id} value={l.id}>{l.name}</option>)}</select></label>
            <label className="text-sm">{lifecycleT('lifecycle.dyePaper')}<input aria-label={lifecycleT('lifecycle.dyePaper')} className={inputClass} required value={paper} onChange={e => setPaper(e.target.value)}/>
              <span className="block text-xs text-slate-500">{lifecycleT('lifecycle.dyePaperHint')}</span>
              {data.batches.some(b => (b.dye_paper_no ?? '').trim().toLowerCase() === paper.trim().toLowerCase()) && paper.trim() && <span role="status" className="block text-xs font-bold text-amber-700">{lifecycleT('lifecycle.dyePaperRepeated')}</span>}</label>
            <label className="text-sm">تاريخ الحركة<input type="date" className={inputClass} value={movementDate} max={todayYmd()} onChange={e => setMovementDate(e.target.value)}/></label>
          </div>
          <button type="button" disabled={!warehouseId || !paper.trim()} onClick={() => { setRows(r => (r.length === 1 && !r[0].lengthM ? [blank(jobDefaults)] : r)); setReceiveStep(2); }} className="bg-indigo-700 text-white px-4 py-2 rounded font-bold disabled:opacity-40">{lifecycleT('lifecycle.continueToRolls')}</button>
          {(!warehouseId || !paper.trim()) && <p className="text-xs text-amber-700">{lifecycleT('lifecycle.step1Hint')}</p>}
        </> : <>
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-white p-2 text-sm">
            <span>{warehouses.find(w => w.id === warehouseId)?.name}{locationId ? ` / ${locations.find(l => l.id === locationId)?.name ?? ''}` : ''} — {lifecycleT('lifecycle.dyePaper')}: <b>{paper}</b></span>
            <button type="button" className="text-indigo-700 font-bold" onClick={() => setReceiveStep(1)}>{lifecycleT('lifecycle.editHeader')}</button>
          </div>
          <h4 className="font-bold text-sm">{lifecycleT('lifecycle.rollsStepTitle')}</h4>
          <div className="overflow-x-auto bg-white border rounded-lg">
            <table className="w-full text-xs">
              <thead className="bg-slate-100 text-slate-600">
                <tr>
                  {itemChoices.length > 1 && <th className="p-2 text-right min-w-[160px]">{lifecycleT('lifecycle.itemColumnShort')}</th>}
                  {targetChoices.length > 1 && <th className="p-2 text-right min-w-[160px]">{lifecycleT('lifecycle.targetColumn')}</th>}
                  <th className="p-2 text-right min-w-[170px]">تصنيف الجاهز الناتج</th>
                  <th className="p-2 text-right">{lifecycleT('lifecycle.actualMeters')}</th>
                  <th className="p-2 text-right">{lifecycleT('lifecycle.actualWeight')}</th>
                  <th className="p-2 text-right">{lifecycleT('lifecycle.newBarcode')}</th>
                  <th className="p-2 text-right">اللوط</th>
                  <th className="p-2 text-right">{lifecycleT('lifecycle.width')}</th>
                  <th className="p-2 text-right">{lifecycleT('lifecycle.gsm')}</th>
                  <th className="p-2 text-right min-w-[140px]">{lifecycleT('lifecycle.returnedColor')}</th>
                  <th className="p-2 text-right">{lifecycleT('lifecycle.defectiveCheck')}</th>
                  <th className="p-2 text-right min-w-[160px]">{lifecycleT('lifecycle.lineNotes')}</th>
                  <th className="p-2"></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r, i) => (
                  <React.Fragment key={i}>
                    <tr className="border-t align-top">
                      {itemChoices.length > 1 && <td className="p-2"><select aria-label={lifecycleT('lifecycle.itemColumnShort')} className={inputClass} value={r.itemId} onChange={e => patch(i, { itemId: e.target.value })}><option value="">{lifecycleT('lifecycle.chooseItem')}</option>{itemChoices.map(([k, name]) => <option key={k} value={k}>{name}</option>)}</select></td>}
                      {targetChoices.length > 1 && <td className="p-2"><select aria-label={lifecycleT('lifecycle.targetColumn')} className={inputClass} value={r.targetKey} onChange={e => patch(i, { targetKey: e.target.value })}><option value="">{lifecycleT('lifecycle.targetAuto')}</option>{targetChoices.map(([k, name]) => <option key={k} value={k}>{name}</option>)}</select></td>}
                      <td className="p-2"><select aria-label="تصنيف الجاهز الناتج" className={inputClass} value={r.resultItemId} onChange={e => patch(i, { resultItemId: e.target.value })}><option value="">نفس خامة الإرسال</option>{finishedItems.map(it => <option key={it.id} value={it.id}>{it.name} / {it.supplier_code || it.internal_code}</option>)}</select></td>
                      <td className="p-2"><input aria-label={lifecycleT('lifecycle.actualMeters')} className={inputClass} type="number" min="0" step="0.001" value={r.lengthM} onChange={e=>patch(i,{lengthM:e.target.value})}/></td>
                      <td className="p-2"><input aria-label={lifecycleT('lifecycle.actualWeight')} className={inputClass} type="number" min="0" step="0.001" value={r.weightKg} onChange={e=>patch(i,{weightKg:e.target.value})}/></td>
                      <td className="p-2"><input aria-label={lifecycleT('lifecycle.newBarcode')} className={inputClass} value={r.barcode} onChange={e=>patch(i,{barcode:e.target.value})}/></td>
                      <td className="p-2"><input aria-label="اللوط" className={inputClass} value={r.lotNo} onChange={e=>patch(i,{lotNo:e.target.value})}/></td>
                      <td className="p-2"><input aria-label={lifecycleT('lifecycle.width')} className={inputClass} type="number" min="0" step="0.001" value={r.widthCm} onChange={e=>patch(i,{widthCm:e.target.value})}/></td>
                      <td className="p-2"><input aria-label={lifecycleT('lifecycle.gsm')} className={inputClass} type="number" min="0" step="0.001" value={r.gsm} onChange={e=>patch(i,{gsm:e.target.value})}/></td>
                      <td className="p-2 space-y-1">
                        <input placeholder={lifecycleT('lifecycle.returnedColor')} className={inputClass} value={r.colorName} onChange={e=>patch(i,{colorName:e.target.value})}/>
                        <input placeholder={lifecycleT('lifecycle.returnedColorCode')} className={inputClass} value={r.colorCode} onChange={e=>patch(i,{colorCode:e.target.value})}/>
                      </td>
                      <td className="p-2 text-center"><input aria-label={lifecycleT('lifecycle.defectiveCheck')} type="checkbox" checked={r.defective} onChange={e=>patch(i,{defective:e.target.checked})}/></td>
                      <td className="p-2"><input aria-label={lifecycleT('lifecycle.lineNotes')} placeholder={lifecycleT('lifecycle.lineNotes')} className={inputClass} value={r.notes} onChange={e=>patch(i,{notes:e.target.value})}/></td>
                      <td className="p-2"><button type="button" onClick={()=>setRows(a=>a.length > 1 ? a.filter((_,j)=>j!==i) : [blank(jobDefaults)])}>{lifecycleT('lifecycle.deleteLine')}</button></td>
                    </tr>
                    {(data.services.length > 1 || extraSel.length > 0) && <tr className="bg-slate-50 border-t">
                      <td className="p-2 text-[11px]" colSpan={11}>
                        <b>الخدمات المنفذة على هذا التوب:</b>{' '}
                        {data.services.map(s => <label key={s.id} className="me-3 inline-flex items-center gap-1"><input type="checkbox" checked={(r.serviceIds ?? completed).includes(s.id)} onChange={e => { const base = r.serviceIds ?? completed; patch(i, { serviceIds: e.target.checked ? [...new Set([...base, s.id])] : base.filter(x => x !== s.id) }); }} />{s.name}</label>)}
                        {extraSel.map(e => <label key={e.serviceId} className="me-3 inline-flex items-center gap-1 text-amber-800"><input type="checkbox" checked={r.extraServiceIds.includes(e.serviceId)} onChange={ev => patch(i, { extraServiceIds: ev.target.checked ? [...r.extraServiceIds, e.serviceId] : r.extraServiceIds.filter(x => x !== e.serviceId) })} />{supplierSvcs.find(x => x.service_id === e.serviceId)?.name} (إضافية)</label>)}
                        {r.serviceIds === null && <span className="text-slate-500">(يرث خدمات الدفعة المحددة أدناه)</span>}
                      </td>
                    </tr>}
                    {r.defective && (
                      <tr className="bg-amber-50 border-t">
                        <td className="p-2 text-amber-800 text-[11px]" colSpan={itemChoices.length > 1 || targetChoices.length > 1 ? 2 : 1}>{lifecycleT('lifecycle.defectiveCheck')}</td>
                        <td className="p-2" colSpan={2}>
                          <select aria-label={lifecycleT('lifecycle.defectReason')} className={inputClass} value={r.defectReason} onChange={e=>patch(i,{defectReason:e.target.value as Row['defectReason']})}>
                            <option value="DYE_HOUSE">{lifecycleT('lifecycle.dyeDefect')}</option>
                            <option value="INTERNAL_KNITTING">{lifecycleT('lifecycle.knittingDefect')}</option>
                            <option value="OTHER">{lifecycleT('lifecycle.otherDefect')}</option>
                          </select>
                        </td>
                        <td className="p-2" colSpan={2}>
                          <input placeholder={lifecycleT('lifecycle.responsible')} className={inputClass} value={r.responsibleParty} onChange={e=>patch(i,{responsibleParty:e.target.value})}/>
                        </td>
                        <td colSpan={5}></td>
                      </tr>
                    )}
                  </React.Fragment>
                ))}
              </tbody>
              <tfoot>
                <tr className="border-t bg-slate-100 font-bold">
                  <td className="p-2" colSpan={(itemChoices.length > 1 ? 1 : 0) + (targetChoices.length > 1 ? 1 : 0) + 1}>{lifecycleT('lifecycle.reviewPrefix')}{rows.length}{lifecycleT('lifecycle.rollsSuffix')}{enteredTotal.toFixed(3)}{isKgJob ? ' كغ' : lifecycleT('lifecycle.metersSeparator')}</td>
                  <td className="p-2">{rows.reduce((n,r)=>n+Number(r.weightKg||0),0).toFixed(3)}{lifecycleT('lifecycle.weightNote')}</td>
                  <td colSpan={7}></td>
                </tr>
              </tfoot>
            </table>
          </div>
          <button type="button" onClick={()=>setRows(a=>[...a,blank(jobDefaults)])} className="text-indigo-700 font-bold">+ {lifecycleT('lifecycle.addRoll')}</button>

          {(() => {
            const jobSvcIds = new Set(data.services.map(s => (s as unknown as { service_id?: string | null }).service_id));
            const candidates = supplierSvcs.filter(x => !jobSvcIds.has(x.service_id));
            if (!candidates.length) return null;
            return <div className="rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm">
              <p className="font-bold mb-1">خدمة إضافية منفذة (من خدمات المورد المعتمدة) — تُوثَّق كاختلاف عن الإرسالية الأصلية</p>
              {candidates.map(c => { const sel = extraSel.find(e => e.serviceId === c.service_id); return <div key={c.service_id} className="flex flex-wrap items-center gap-2 py-0.5">
                <label className="inline-flex items-center gap-1"><input type="checkbox" checked={!!sel} onChange={e => setExtraSel(a => e.target.checked ? [...a, { serviceId: c.service_id, reason: '' }] : a.filter(x => x.serviceId !== c.service_id))} />{c.name}</label>
                {sel && <input placeholder="سبب الخدمة الإضافية (مطلوب)" className="border rounded p-1 text-xs flex-1 min-w-[200px]" value={sel.reason} onChange={e => setExtraSel(a => a.map(x => x.serviceId === c.service_id ? { ...x, reason: e.target.value } : x))} />}
              </div>; })}
            </div>;
          })()}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t">
            <div>
              <p className="text-sm font-bold mb-1">{lifecycleT('lifecycle.completedServices')}</p>
              {data.services.map(s=><label className="block text-sm" key={s.id}><input type="checkbox" checked={completed.includes(s.id)} onChange={e=>setCompleted(a=>e.target.checked?[...new Set([...a,s.id])]:a.filter(id=>id!==s.id))}/> {s.name}</label>)}
            </div>
            <div className="space-y-2">
              <textarea placeholder={lifecycleT('lifecycle.receiptNotes')} className={inputClass} value={notes} onChange={e=>setNotes(e.target.value)}/>
              <textarea placeholder={lifecycleT('lifecycle.attachments')} className={inputClass} value={attachments} onChange={e=>setAttachments(e.target.value)}/>
            </div>
          </div>

          <button disabled={missing.length > 0} onClick={receive} className="bg-emerald-700 text-white px-4 py-2 rounded font-bold disabled:opacity-40">{lifecycleT('lifecycle.confirmReceipt')}</button>
          {missing.length > 0 && <div role="status" className="rounded border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900">
            <p className="font-bold">{lifecycleT('lifecycle.confirmDisabledHint')}</p>
            <ul className="list-disc pr-5">{missing.map(m => <li key={m}>{m}</li>)}</ul>
          </div>}
        </>}
      </fieldset>}
      {(tab==='overview'||tab==='quality')&&data.batches.map(b=><details key={b.id} open><summary>{lifecycleT('lifecycle.batchPrefix')}{b.dye_paper_no} — {fmtDateTime(new Date(b.received_at))}</summary><button type="button" className="my-2 rounded-lg border px-3 py-2 text-sm font-bold text-indigo-700" onClick={()=>{if(!openDocumentPrintWindow(renderExternalManufacturingBatch(data,b),`${data.job.job_no} — ${b.dye_paper_no}`))setError(lifecycleT('workflow.popupBlocked'));}}>{lifecycleT('workflow.printBatch')}</button>{b.slip && <Link data-testid="batch-edit-slip" className="mx-2 inline-block rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm font-bold text-amber-800" to={`/inventory/intake-dispatch-slips?slip=${b.slip.id}&edit=1&job=${jobId}`}>{lifecycleT('lifecycle.editSlip', { no: b.slip.slip_no })}</Link>}<p>{b.notes}</p><p>{lifecycleT('lifecycle.servicesPrefix')}{b.service_ids.map(id=>data.services.find(s=>s.id===id)?.name??id).join(lifecycleT('lifecycle.separator'))}</p>{b.attachments.map(url=><a className="block text-indigo-600" key={url} href={url} target="_blank" rel="noopener noreferrer">{lifecycleT('lifecycle.attachment')}</a>)}
        {b.lines.map(l=><div key={l.id} className="border p-2"><p>{l.original_barcode} ← {l.barcode} — {isKgJob ? `${l.weight_kg ?? l.length_m} كغ — ` : `${l.length_m}${lifecycleT('lifecycle.meterWeightSeparator')}${l.weight_kg??lifecycleT('lifecycle.unknown')}${lifecycleT('lifecycle.kgSeparator')}`}{lifecycleT(`lifecycle.rollStatus.${l.status}`, { defaultValue: l.status })}</p><p>{l.defect_reason ? lifecycleT(`lifecycle.defect.${l.defect_reason}`) : ''} {l.responsible_party} {l.notes} {l.resolution ? lifecycleT(`lifecycle.decision.${l.resolution}`) : ''} {l.resolution_notes}</p>
          {tab==='quality'&&l.defective&&!l.resolution&&canManage&&<div>{(['ACCEPT','REWORK','WRITE_OFF'] as const).map((decision,i)=><button key={decision} className="border rounded p-2 ml-2" disabled={busy} onClick={()=>{ const note=window.prompt(lifecycleT('lifecycle.decisionNotes')); if(note?.trim())void run(()=>manufacturingAction(jobId,'resolve-defect',{returnLineId:l.id,decision,notes:note.trim()}),lifecycleT('lifecycle.decisionSaved')); }}>{[lifecycleT('lifecycle.accept'),lifecycleT('lifecycle.rework'),lifecycleT('lifecycle.writeOff')][i]}</button>)}</div>}
          {l.resolution==='REWORK'&&canReceive&&<Link className="text-indigo-700" to={`/purchases/external-jobs/processing/new?previousJobId=${jobId}${manufacturingOrigin?'&from=manufacturing':''}`}>{lifecycleT('lifecycle.createRework')}</Link>}
        </div>)}</details>)}
      {tab==='quality'&&!data.batches.length&&<p className="rounded bg-slate-50 p-4 text-slate-500">{lifecycleT('workflow.noBatches')}</p>}
      {tab==='settlements'&&<><h4>{lifecycleT('lifecycle.settlements')}</h4>{data.settlements.map(s=><p key={s.id}>{s.reason_category?lifecycleT(`lifecycle.reasonCat.${s.reason_category}`):s.kind==='EXCESS'?lifecycleT('lifecycle.approvedExcess'):lifecycleT('lifecycle.approvedShortage')} — {s.amount_m}{isKgJob ? ' كغ — ' : lifecycleT('lifecycle.metersSeparator')}{s.reason} — {fmtDateTime(new Date(s.approved_at))}</p>)}</>}
      {tab==='settlements'&&canManage&&open&&<fieldset disabled={busy} className="border p-3 space-y-3"><legend>{lifecycleT('lifecycle.settlementLegend')}</legend>
        <div className="grid grid-cols-2 gap-2 rounded-lg border bg-white p-3 text-center text-sm sm:grid-cols-4">
          <div><div className="text-xs text-slate-500">{isKgJob ? 'إجمالي المرسل (كغ)' : lifecycleT('lifecycle.totalSent')}</div><b>{sent.toFixed(3)}</b></div>
          <div><div className="text-xs text-slate-500">{isKgJob ? 'إجمالي المستلم (كغ)' : lifecycleT('lifecycle.totalReceived')}</div><b>{received.toFixed(3)}</b></div>
          <div>
            <div className="text-xs text-slate-500">
              {excess > 0 && shortage <= 0
                ? (isKgJob ? 'زيادة معتمدة (كغ)' : 'زيادة معتمدة (م)')
                : (isKgJob ? 'المسوّى (كغ)' : lifecycleT('lifecycle.totalSettled'))}
            </div>
            <b className={excess > 0 && shortage <= 0 ? 'text-emerald-700' : undefined}>
              {excess > 0 && shortage <= 0
                ? `+${excess.toFixed(3)}`
                : excess > 0
                  ? `${shortage.toFixed(3)} / +${excess.toFixed(3)}`
                  : shortage.toFixed(3)}
            </b>
          </div>
          <div><div className="text-xs text-slate-500">{isKgJob ? 'المتبقي (كغ)' : lifecycleT('lifecycle.totalRemaining')}</div><b className={remainingTotal > 0 ? 'text-amber-700' : 'text-emerald-700'}>{remainingTotal.toFixed(3)}</b></div>
        </div>
        {(() => {
          const excessMaterialOptions = [...new Map(
            data.lines
              .filter((l) => l.line_status !== 'CANCELLED')
              .map((l) => {
                const rawItemId = String((l as unknown as { sent_item_id?: string | null; item_id?: string }).sent_item_id ?? l.item_id ?? '');
                return [rawItemId, { sourceLineId: l.id, label: `${l.item_name} / ${l.internal_code}` }];
              }),
          ).entries()].filter(([k]) => k).map(([, v]) => v);
          const needsExcessMaterial = settlement.category === 'EXCESS' && excessMaterialOptions.length > 1;
          return <>
            <select aria-label={lifecycleT('lifecycle.settlementType')} className={inputClass} value={settlement.category} onChange={e=>setSettlement({...settlement,category:e.target.value as typeof settlement.category,sourceLineId:''})}>
              {(['SHORTAGE','WASTE','SPOILAGE','EXCESS'] as const).map(c=><option key={c} value={c}>{lifecycleT(`lifecycle.reasonCat.${c}`)}</option>)}
            </select>
            {needsExcessMaterial && (
              <select
                aria-label="اختر الخامة للزيادة"
                className={inputClass}
                value={settlement.sourceLineId}
                onChange={e => setSettlement({ ...settlement, sourceLineId: e.target.value })}
              >
                <option value="">اختر الخامة لتسجيل الزيادة (مطلوب)...</option>
                {excessMaterialOptions.map((opt) => (
                  <option key={opt.sourceLineId} value={opt.sourceLineId}>{opt.label}</option>
                ))}
              </select>
            )}
            <div className="flex items-center gap-2">
              <input aria-label={lifecycleT('lifecycle.settlementQuantity')} className={inputClass} type="number" min="0.001" step="0.001" value={settlement.amountM} onChange={e=>setSettlement({...settlement,amountM:e.target.value})}/>
              {settlement.category!=='EXCESS'&&<button type="button" className="shrink-0 rounded border px-2 py-1 text-xs" onClick={()=>setSettlement({...settlement,amountM:remainingTotal.toFixed(3)})}>{lifecycleT('lifecycle.useRemaining')}</button>}
            </div>
            <input placeholder={lifecycleT('lifecycle.settlementReason')} className={inputClass} value={settlement.reason} onChange={e=>setSettlement({...settlement,reason:e.target.value})}/>
            {Number(settlement.amountM)>0&&settlement.category!=='EXCESS'&&<p className="text-xs text-slate-600">{lifecycleT('lifecycle.remainingAfter')}{Math.max(0,remainingTotal-Number(settlement.amountM)).toFixed(3)}</p>}
            {!data.job.inventory_completed_at && <p role="status" className="rounded border border-amber-200 bg-amber-50 p-2 text-xs font-bold text-amber-900">قبل اعتماد تسوية الفروقات، اضغط أولاً على زر «انتهت مخزونياً — تسليم للمحاسب» لإغلاق مرحلة الاستلام المخزني.</p>}
            <button disabled={!data.job.inventory_completed_at||!(Number(settlement.amountM)>0)||!settlement.reason.trim()||(needsExcessMaterial && !settlement.sourceLineId)||(settlement.category!=='EXCESS'&&Number(settlement.amountM)>remainingTotal+0.0005)} onClick={()=>run(async()=>{await manufacturingAction(jobId,'settlements',{reasonCategory:settlement.category,reason:settlement.reason,amountM:Number(settlement.amountM),...(settlement.sourceLineId ? { sourceLineId: settlement.sourceLineId } : {})});setSettlement({amountM:'',reason:'',category:'SHORTAGE',sourceLineId:''});},lifecycleT('lifecycle.settlementSaved'))}>{lifecycleT('lifecycle.approveSettlement')}</button><button className="mr-4" onClick={()=>run(()=>manufacturingAction(jobId,'close',{}),lifecycleT('lifecycle.closedSuccess'))}>{lifecycleT('lifecycle.close')}</button>
          </>;
        })()}
      </fieldset>}
    </> : <div className="space-y-3" data-testid="unified-pricing-summary">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50 p-3 text-sm">
        <div>
          <p className="font-bold text-indigo-900">مركز فواتير وتسعير المصنعية الخارجية الموحّد (XI...)</p>
          <p className="text-xs text-indigo-700">تُدار حالة الأجرة والاعتماد والترحيل ورسملة التكلفة حصراً عبر مركز الفوترة الموحد لضمان عدم تكرار الفوترة.</p>
        </div>
        <Link to="/purchases/external-billing" data-testid="open-external-billing-center" className="rounded-lg bg-indigo-700 px-3 py-1.5 text-xs font-bold text-white hover:bg-indigo-800">
          {data.job.billed_invoice_no ? `عرض الفاتورة (${data.job.billed_invoice_no})` : 'الانتقال لمركز الفوترة والتسعير ←'}
        </Link>
      </div>

      <div className="grid sm:grid-cols-4 gap-3 rounded-xl border border-slate-200 bg-slate-50 p-4 text-sm">
        <div>
          <span className="block text-xs text-slate-500">حالة الأجرة الموحدة</span>
          <strong className={data.job.billing_status === 'POSTED' ? 'text-emerald-700' : data.job.billing_status === 'PRICED_PENDING' || data.job.billing_status === 'INVOICED_DRAFT' ? 'text-amber-700' : 'text-slate-700'}>
            {data.job.billing_status === 'POSTED'
              ? 'مُرحّلة'
              : data.job.billing_status === 'INVOICED_DRAFT'
                ? 'مسودة فاتورة'
                : data.job.billing_status === 'PRICED_PENDING'
                  ? 'مسعّرة بانتظار الفوترة'
                  : 'لم تُسعّر بعد'}
          </strong>
        </div>
        <div>
          <span className="block text-xs text-slate-500">إجمالي الأجرة المعتمدة</span>
          <strong className="font-mono">
            {data.job.billed_fee_amount != null
              ? `${Number(data.job.billed_fee_amount).toFixed(2)} ${data.job.billed_fee_currency_code || data.job.fee_currency_code || ''}`
              : lifecycleT('lifecycle.unpriced')}
          </strong>
        </div>
        <div>
          <span className="block text-xs text-slate-500">رقم فاتورة الخدمة</span>
          <strong className="font-mono">{data.job.billed_invoice_no || '—'}</strong>
        </div>
        <div>
          <span className="block text-xs text-slate-500">تاريخ الترحيل</span>
          <strong className="font-mono">{data.job.billed_fee_posted_at ? fmtDateTime(new Date(data.job.billed_fee_posted_at)) : '—'}</strong>
        </div>
      </div>

      {(data.billingLines?.length ?? 0) > 0 ? (
        <div className="overflow-x-auto rounded-lg border border-slate-200">
          <table className="w-full text-xs text-right">
            <thead className="bg-slate-100 text-slate-700">
              <tr>
                <th className="px-3 py-2">الخدمة</th>
                <th className="px-3 py-2">الوحدة</th>
                <th className="px-3 py-2">الكمية المعتمدة</th>
                <th className="px-3 py-2">سعر الوحدة</th>
                <th className="px-3 py-2">الإجمالي</th>
                <th className="px-3 py-2">الحالة</th>
                <th className="px-3 py-2">الفاتورة</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white">
              {(data.billingLines ?? []).map((bl) => (
                <tr key={bl.id}>
                  <td className="px-3 py-2 font-bold text-slate-800">{bl.service_name}</td>
                  <td className="px-3 py-2">{bl.pricing_unit === 'KG' ? 'كغ' : bl.pricing_unit === 'METER' ? 'م' : bl.pricing_unit === 'ROLL' ? 'توب' : 'مقطوع'}</td>
                  <td className="px-3 py-2 font-mono">{bl.accepted_qty ?? bl.received_qty ?? '—'}</td>
                  <td className="px-3 py-2 font-mono">{bl.unit_price != null ? `${Number(bl.unit_price).toFixed(4)} ${bl.currency_code || ''}` : '—'}</td>
                  <td className="px-3 py-2 font-mono font-bold">{bl.total != null ? `${Number(bl.total).toFixed(2)} ${bl.currency_code || ''}` : '—'}</td>
                  <td className="px-3 py-2">{bl.invoice_status === 'POSTED' ? 'مُرحّلة' : bl.status === 'INVOICED' ? 'مفوترة' : bl.status === 'PRICED' ? 'مسعّرة' : 'بانتظار التسعير'}</td>
                  <td className="px-3 py-2 font-mono">{bl.invoice_no || '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="rounded-lg border border-dashed border-slate-300 bg-white p-3 text-xs text-slate-500">
          لا توجد بنود مفوترة بعد في مركز الفوترة الموحد. اضغط على زر «الانتقال لمركز الفوترة والتسعير» أعلاه لتسعير وترحيل أجرة هذه المهمة.
        </p>
      )}

      {canPrice && <ExternalMixedCostPanel key={JSON.stringify([data.costShares, data.costAllocationTotalUsd])} jobId={jobId} data={data} onSaved={load} />}
      {canPrice && (data.job.billed_fee_amount != null || data.job.fee_amount !== null) && (
        <button
          type="button"
          className="rounded-lg border border-indigo-300 bg-indigo-50 px-4 py-2 text-sm font-bold text-indigo-900"
          onClick={() => {
            const html = renderExternalJobPricingA4Html({ data, lang: lifecycleI18n.language === 'tr' ? 'tr' : 'ar' });
            if (!openDocumentPrintWindow(html, data.job.job_no)) setError(lifecycleT('processingNew.printPopupBlocked'));
          }}
        >
          {lifecycleT('lifecycle.printPricing')}
        </button>
      )}
    </div>}
  </section>;
}
