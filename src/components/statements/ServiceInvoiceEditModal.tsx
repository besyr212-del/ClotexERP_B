import React, { useEffect, useMemo, useState } from 'react';
import { History, Loader2, Plus, RotateCcw, Trash2, X } from 'lucide-react';
import {
  getInvoiceEditContext, listInvoiceRevisionsApi, reviseServiceInvoiceApi, UNIT_LABEL,
  type InvoiceEditContext, type InvoiceEditLine, type InvoiceRevisionRow, type PricingUnit, type ReviseInvoiceBody, type ReviseInvoiceResult,
} from '../../lib/api/externalMfgApi';

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const fmt = (n: number) => r2(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dmy = (s?: string | null) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s ?? ''); return m ? `${m[3]}/${m[2]}/${m[1]}` : (s ?? '—'); };
const sideLabel = (s: string) => (s === 'CREDIT_TO_SUPPLIER' ? 'دائن للمورد (علينا)' : s === 'DEBIT_TO_US' ? 'مدين لنا' : 'متوازن');
const KIND_LABEL: Record<string, string> = { BILLING: 'استلام', DIRECT: 'مباشرة', EXTRA: 'مضافة' };
const inp = 'rounded-lg border border-slate-300 px-2 py-1 text-sm w-full';
const UNITS: PricingUnit[] = ['METER', 'KG', 'ROLL', 'FIXED'];

type Adj = { type: 'FIXED' | 'PERCENT'; value: string };
type LineEdit = { price?: string; qty?: string; unit?: PricingUnit; serviceId?: string; cancel?: boolean; restore?: boolean; reason?: string };
type NewSvc = { key: number; serviceId: string; qty: string; unit: PricingUnit; price: string };

/**
 * تعديل فاتورة مصنعية معتمدة مع بقاء رقمها: قيد تسوية مستقل بتاريخ التعديل، والقيد الأصلي لا يُمسّ.
 * المعاينة (dryRun) تُظهر الأثر على الإجمالي ورصيد المورد والمخزون وتكلفة المبيعات قبل التأكيد.
 */
export const ServiceInvoiceEditModal: React.FC<{
  open: boolean; invoiceId: string | null; onClose: () => void; onSaved: (msg: string) => void;
}> = ({ open, invoiceId, onClose, onSaved }) => {
  const [ctx, setCtx] = useState<InvoiceEditContext | null>(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [refNo, setRefNo] = useState('');
  const [notes, setNotes] = useState('');
  const [reason, setReason] = useState('');
  const [edits, setEdits] = useState<Record<string, LineEdit>>({});
  const [adds, setAdds] = useState<NewSvc[]>([]);
  const [showAdj, setShowAdj] = useState(false);
  const [disc, setDisc] = useState<Adj>({ type: 'FIXED', value: '' });
  const [tax, setTax] = useState<Adj>({ type: 'PERCENT', value: '' });
  const [preview, setPreview] = useState<ReviseInvoiceResult | null>(null);
  const [showLog, setShowLog] = useState(false);
  const [log, setLog] = useState<{ revisions: InvoiceRevisionRow[]; entries: Array<{ entry_no: string; entry_date: string; source_type: string; description: string | null; supplier_credit: number }> } | null>(null);

  useEffect(() => {
    if (!open || !invoiceId) return;
    setCtx(null); setErr(null); setReason(''); setEdits({}); setAdds([]); setPreview(null); setShowAdj(false); setShowLog(false); setLog(null); setBusy(true);
    void getInvoiceEditContext(invoiceId).then((x) => {
      setCtx(x);
      setRefNo(x.invoice.supplier_invoice_no ?? ''); setNotes(x.invoice.notes ?? '');
      setDisc({ type: x.invoice.discount_type ?? 'FIXED', value: x.invoice.discount_type && x.invoice.discount_value ? String(x.invoice.discount_value) : '' });
      setTax({ type: x.invoice.tax_type ?? 'PERCENT', value: x.invoice.tax_type && x.invoice.tax_value ? String(x.invoice.tax_value) : '' });
    }).catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر تحميل الفاتورة')).finally(() => setBusy(false));
  }, [open, invoiceId]);

  const patch = (id: string, p: Partial<LineEdit>) => { setEdits((m) => ({ ...m, [id]: { ...m[id], ...p } })); setPreview(null); };

  /** جسم الطلب من التغييرات الفعلية فقط. */
  const built = useMemo(() => {
    if (!ctx) return null;
    const lines: ReviseInvoiceBody['lines'] = [];
    const problems: string[] = [];
    for (const l of ctx.lines) {
      const e = edits[l.id]; if (!e) continue;
      const o: ReviseInvoiceBody['lines'][number] = { kind: l.kind, id: l.id };
      let changed = false;
      if (e.price !== undefined && e.price !== '' && Math.abs(Number(e.price) - l.unit_price) > 1e-9) { o.unitPrice = Number(e.price); changed = true; }
      if (e.qty !== undefined && e.qty !== '' && Math.abs(Number(e.qty) - l.billable_qty) > 1e-9) { o.qty = Number(e.qty); changed = true; if (l.kind === 'BILLING') o.lineReason = e.reason; }
      if (e.unit && e.unit !== l.pricing_unit) { o.pricingUnit = e.unit; changed = true; }
      if (e.serviceId && e.serviceId !== l.service_id) { o.serviceId = e.serviceId; changed = true; }
      if (e.cancel && l.active) { o.cancel = true; o.lineReason = e.reason; changed = true; }
      if (e.restore && !l.active) { o.restore = true; o.lineReason = e.reason; changed = true; }
      if (changed) {
        if ((o.cancel || o.restore || (o.qty !== undefined && l.kind === 'BILLING')) && (e.reason ?? '').trim().length < 3) problems.push(`سبب مطلوب للخدمة «${l.service_name}»`);
        lines.push(o);
      }
    }
    const addServices = adds.filter((a) => a.serviceId && Number(a.qty) > 0 && a.price !== '' && Number(a.price) >= 0)
      .map((a) => ({ serviceId: a.serviceId, quantity: Number(a.qty), pricingUnit: a.unit, unitPrice: Number(a.price) }));
    const i = ctx.invoice;
    const body: ReviseInvoiceBody = { expectedRevision: i.revision_no, reason: reason.trim(), lines, addServices };
    if (refNo !== (i.supplier_invoice_no ?? '')) body.supplierInvoiceNo = refNo;
    if (notes !== (i.notes ?? '')) body.notes = notes;
    const dv = Number(disc.value) || 0, tv = Number(tax.value) || 0;
    const od = i.discount_type ? i.discount_value ?? 0 : 0, ot = i.tax_type ? i.tax_value ?? 0 : 0;
    if (dv !== od || (dv > 0 && disc.type !== i.discount_type)) body.discount = dv > 0 ? { type: disc.type, value: dv } : null;
    if (tv !== ot || (tv > 0 && tax.type !== i.tax_type)) body.tax = tv > 0 ? { type: tax.type, value: tv } : null;
    const any = lines.length > 0 || addServices.length > 0 || body.supplierInvoiceNo !== undefined || body.notes !== undefined || body.discount !== undefined || body.tax !== undefined;
    return { body, any, problems };
  }, [ctx, edits, adds, reason, refNo, notes, disc, tax]);

  if (!open || !invoiceId) return null;
  const cur = ctx?.invoice.currency_code ?? '';
  const canCancel = ctx?.canCancelService !== false;

  const doPreview = async () => {
    if (!ctx || !built) return;
    setErr(null);
    if (!built.any) { setErr('لا توجد تغييرات'); return; }
    if (built.body.reason.length < 3) { setErr('سبب التعديل مطلوب'); return; }
    if (built.problems.length) { setErr(built.problems[0]); return; }
    setBusy(true);
    try { setPreview(await reviseServiceInvoiceApi(ctx.invoice.id, built.body, true)); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّرت المعاينة'); } finally { setBusy(false); }
  };

  const save = async () => {
    if (!ctx || !built || !preview) return;
    setSaving(true); setErr(null);
    try {
      const r = await reviseServiceInvoiceApi(ctx.invoice.id, { ...built.body, requestId: crypto.randomUUID() }, false);
      onSaved(`تم تعديل الفاتورة ${r.invoiceNo} (تعديل رقم ${r.revisionNo})${r.entryNo ? ` — قيد التسوية ${r.entryNo}` : ''}\nالصافي: ${fmt(r.before.total)} ← ${fmt(r.after.total)} ${r.currency}`);
    } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر الحفظ'); } finally { setSaving(false); }
  };

  const toggleLog = async () => {
    const next = !showLog; setShowLog(next);
    if (next && !log && ctx) { try { setLog(await listInvoiceRevisionsApi(ctx.invoice.id)); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر تحميل السجل'); } }
  };

  const renderLine = (l: InvoiceEditLine) => {
    const e = edits[l.id] ?? {};
    const inactive = !l.active;
    const cancelling = Boolean(e.cancel && l.active), restoring = Boolean(e.restore && !l.active);
    const needsReason = cancelling || restoring || (l.kind === 'BILLING' && e.qty !== undefined && e.qty !== '' && Math.abs(Number(e.qty) - l.billable_qty) > 1e-9);
    const qty = e.qty !== undefined && e.qty !== '' ? Number(e.qty) : l.billable_qty;
    const price = e.price !== undefined && e.price !== '' ? Number(e.price) : l.unit_price;
    const effActive = inactive ? restoring : !cancelling;
    return (
      <div key={`${l.kind}-${l.id}`} data-testid="svc-edit-line" className={`rounded-xl border p-3 ${inactive && !restoring ? 'border-slate-200 bg-slate-50 opacity-80' : cancelling ? 'border-rose-300 bg-rose-50/60' : 'border-slate-200 bg-white'}`}>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 text-xs text-slate-600">
            <div className="text-sm font-black text-slate-900">{l.fabric_name || l.description || l.service_name}
              {l.design_code ? <span className="mr-1 font-mono text-xs text-slate-500">({l.design_code})</span> : null}
              <span className="mr-2 rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-bold text-slate-600">{KIND_LABEL[l.kind]}</span>
              {inactive && <span className="mr-1 rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-bold text-rose-700">ملغاة</span>}
            </div>
            {(l.colors || l.color_codes) && <div>اللون: {l.colors || '—'}{l.color_codes ? ` — كود اللون: ${l.color_codes}` : ''}</div>}
            {l.job_no && <div>الاستلام: {l.job_no}{l.dye_paper_no ? ` · ورقة ${l.dye_paper_no}` : ''}</div>}
            {l.kind === 'BILLING' && l.origin === 'BILLING_ADDED' && <div className="mt-0.5 text-[11px] font-bold text-indigo-800">أُضيفت بعد الاستلام ({l.roll_count_selected ?? 0} توب){l.selected_barcodes ? <span className="ms-1 font-mono font-normal text-slate-600" dir="ltr">[{l.selected_barcodes}]</span> : null}{l.added_reason ? <span className="ms-1 font-normal text-slate-500">— {l.added_reason}</span> : null}</div>}
            {l.kind === 'BILLING' && <div>الفعلي: {l.physical_rolls ?? 0} توب — {fmt(l.physical_meters ?? 0)} م{l.physical_kg ? ` — ${fmt(l.physical_kg)} كغ` : ''} · المستلم {fmt(l.received_qty ?? 0)} · المقبول {fmt(l.accepted_qty ?? 0)}</div>}
            {inactive && l.cancel_reason && <div className="text-rose-700">سبب الإلغاء: {l.cancel_reason}</div>}
          </div>
          <div className="font-mono text-sm font-black" dir="ltr">
            {effActive ? <>{(e.price !== undefined || e.qty !== undefined || e.unit) && <span className="ml-1 text-slate-400 line-through">{fmt(l.total)}</span>}{fmt(qty * price)}</> : <span className="text-slate-400 line-through">{fmt(l.total)}</span>}
          </div>
        </div>
        <div className="mt-2 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
          <label className="block text-[11px] font-bold text-slate-600 lg:col-span-2">الخدمة
            <select disabled={inactive && !restoring} value={e.serviceId ?? l.service_id} onChange={(ev) => patch(l.id, { serviceId: ev.target.value })} className={inp} data-testid="svc-edit-service">
              {ctx!.services.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </label>
          <label className="block text-[11px] font-bold text-slate-600">الكمية المحتسبة
            <div className="flex gap-1">
              <input type="number" min="0" step="0.01" dir="ltr" disabled={inactive && !restoring} value={e.qty ?? ''} placeholder={String(l.billable_qty)} onChange={(ev) => patch(l.id, { qty: ev.target.value })} className={inp} data-testid="svc-edit-qty" />
              <select disabled={inactive && !restoring} value={e.unit ?? l.pricing_unit} onChange={(ev) => patch(l.id, { unit: ev.target.value as PricingUnit })} className="rounded-lg border border-slate-300 px-1 py-1 text-xs" data-testid="svc-edit-unit">
                {UNITS.map((u) => <option key={u} value={u}>{UNIT_LABEL[u]}</option>)}
              </select>
            </div>
          </label>
          <label className="block text-[11px] font-bold text-slate-600">السعر
            <input type="number" min="0" step="0.0001" dir="ltr" disabled={inactive && !restoring} value={e.price ?? ''} placeholder={String(l.unit_price)} onChange={(ev) => patch(l.id, { price: ev.target.value })} className={inp} data-testid="svc-edit-price" />
          </label>
          <div className="flex items-end">
            {l.active ? (
              <button type="button" disabled={!canCancel} title={canCancel ? '' : 'لا تملك صلاحية إلغاء الخدمات'} onClick={() => patch(l.id, { cancel: !cancelling })} data-testid="svc-edit-cancel"
                className={`inline-flex w-full items-center justify-center gap-1 rounded-lg px-2 py-1.5 text-xs font-bold ${cancelling ? 'bg-slate-200 text-slate-700' : 'bg-rose-50 text-rose-700 hover:bg-rose-100'} disabled:opacity-40`}>
                <Trash2 className="h-3.5 w-3.5" />{cancelling ? 'تراجع عن الإلغاء' : 'إلغاء الخدمة'}
              </button>
            ) : (
              <button type="button" disabled={!canCancel} onClick={() => patch(l.id, { restore: !restoring })} data-testid="svc-edit-restore"
                className="inline-flex w-full items-center justify-center gap-1 rounded-lg bg-emerald-50 px-2 py-1.5 text-xs font-bold text-emerald-700 hover:bg-emerald-100 disabled:opacity-40">
                <RotateCcw className="h-3.5 w-3.5" />{restoring ? 'تراجع عن الاستعادة' : 'استعادة الخدمة'}
              </button>
            )}
          </div>
        </div>
        {needsReason && (
          <input value={e.reason ?? ''} onChange={(ev) => patch(l.id, { reason: ev.target.value })} maxLength={300} placeholder="سبب هذا التغيير (إلزامي)" data-testid="svc-edit-line-reason" className={`mt-2 ${inp}`} />
        )}
      </div>
    );
  };

  return (
    <div className="fixed inset-0 z-[1200] flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-4" dir="rtl" data-testid="svc-edit-modal">
      <div className="flex max-h-[96vh] w-full max-w-4xl flex-col rounded-t-2xl bg-white shadow-xl sm:rounded-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-4 py-3">
          <div>
            <h3 className="text-base font-black text-slate-900">تعديل فاتورة مصنعية — {ctx?.invoice.invoice_no ?? '…'}{ctx && ctx.invoice.revision_no > 0 ? <span className="mr-2 rounded bg-amber-100 px-1.5 py-0.5 text-[11px] text-amber-800">معدّلة × {ctx.invoice.revision_no}</span> : null}</h3>
            <p className="text-xs text-slate-500">{ctx?.invoice.supplier_name} — {cur} — تاريخ الفاتورة {dmy(ctx?.invoice.supplier_invoice_date)} (لا يتغيّر)</p>
          </div>
          <div className="flex items-center gap-1">
            <button type="button" onClick={() => void toggleLog()} data-testid="svc-edit-log-btn" className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-200"><History className="h-4 w-4" />سجل العمليات</button>
            <button type="button" onClick={onClose} aria-label="إغلاق" className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100"><X className="h-5 w-5" /></button>
          </div>
        </div>

        <div className="flex-1 space-y-3 overflow-auto p-4">
          {err && <p className="whitespace-pre-line rounded-lg bg-rose-50 p-2 text-sm text-rose-700" data-testid="svc-edit-error">{err}</p>}
          {!ctx && busy && <p className="py-8 text-center text-slate-500"><Loader2 className="ml-1 inline h-4 w-4 animate-spin" />جارٍ التحميل…</p>}
          {ctx && (
            <>
              {showLog && (
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs" data-testid="svc-edit-log">
                  {!log ? <Loader2 className="inline h-4 w-4 animate-spin" /> : log.revisions.length === 0 ? <p className="text-slate-500">لا تعديلات على هذه الفاتورة.</p> : (
                    <div className="space-y-2">
                      {log.revisions.map((r) => (
                        <div key={r.id} className="rounded-lg border border-slate-200 bg-white p-2">
                          <div className="font-bold">تعديل {r.revision_no} — {dmy(r.created_at)} — {r.by_user ?? '—'} — {fmt(r.total_before)} ← {fmt(r.total_after)} {cur}{r.entry_no ? ` — قيد ${r.entry_no}` : ''}</div>
                          <div className="text-slate-600">السبب: {r.reason}</div>
                          {r.effects?.lines?.filter((x) => x.totalBefore !== x.totalAfter || x.activeBefore !== x.activeAfter).map((x) => (
                            <div key={`${x.kind}-${x.id}`} className="text-slate-500">• {x.service}: {fmt(x.totalBefore)} ← {fmt(x.totalAfter)}{x.activeBefore !== x.activeAfter ? (x.activeAfter ? ' (استعادة)' : ' (إلغاء)') : ''}</div>
                          ))}
                        </div>
                      ))}
                      <div className="text-slate-600">القيود: {log.entries.map((x) => `${x.entry_no} (${dmy(x.entry_date)})`).join(' · ')}</div>
                    </div>
                  )}
                </div>
              )}

              <div className="grid gap-2 sm:grid-cols-2">
                <label className="block text-xs font-bold text-slate-600">مرجع المورد / ورقة المصبغة<input value={refNo} onChange={(e) => { setRefNo(e.target.value); setPreview(null); }} maxLength={100} className={`mt-1 ${inp}`} /></label>
                <label className="block text-xs font-bold text-slate-600">ملاحظات<input value={notes} onChange={(e) => { setNotes(e.target.value); setPreview(null); }} maxLength={1000} className={`mt-1 ${inp}`} /></label>
              </div>

              <div className="space-y-2">{ctx.lines.map(renderLine)}</div>

              <div className="rounded-xl border border-dashed border-slate-300 p-3">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-xs font-black text-slate-700">إضافة خدمة للفاتورة</span>
                  <button type="button" data-testid="svc-edit-add" onClick={() => { setAdds((a) => [...a, { key: Date.now(), serviceId: ctx.services[0]?.id ?? '', qty: '', unit: 'METER', price: '' }]); setPreview(null); }}
                    className="inline-flex items-center gap-1 rounded-lg bg-indigo-50 px-2 py-1 text-xs font-bold text-indigo-700"><Plus className="h-3.5 w-3.5" />إضافة</button>
                </div>
                {adds.map((a) => (
                  <div key={a.key} className="mb-2 grid gap-2 sm:grid-cols-5">
                    <select value={a.serviceId} onChange={(e) => { setAdds((x) => x.map((r) => r.key === a.key ? { ...r, serviceId: e.target.value } : r)); setPreview(null); }} className={`${inp} sm:col-span-2`}>{ctx.services.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select>
                    <div className="flex gap-1">
                      <input type="number" min="0" step="0.01" dir="ltr" placeholder="الكمية" value={a.qty} onChange={(e) => { setAdds((x) => x.map((r) => r.key === a.key ? { ...r, qty: e.target.value } : r)); setPreview(null); }} className={inp} />
                      <select value={a.unit} onChange={(e) => { setAdds((x) => x.map((r) => r.key === a.key ? { ...r, unit: e.target.value as PricingUnit } : r)); setPreview(null); }} className="rounded-lg border border-slate-300 px-1 text-xs">{UNITS.map((u) => <option key={u} value={u}>{UNIT_LABEL[u]}</option>)}</select>
                    </div>
                    <input type="number" min="0" step="0.0001" dir="ltr" placeholder="السعر" value={a.price} onChange={(e) => { setAdds((x) => x.map((r) => r.key === a.key ? { ...r, price: e.target.value } : r)); setPreview(null); }} className={inp} />
                    <button type="button" onClick={() => { setAdds((x) => x.filter((r) => r.key !== a.key)); setPreview(null); }} className="rounded-lg bg-slate-100 px-2 py-1 text-xs font-bold text-slate-600">حذف السطر</button>
                  </div>
                ))}
              </div>

              <div className="rounded-xl border border-slate-200">
                <button type="button" onClick={() => setShowAdj((v) => !v)} data-testid="svc-edit-adj-toggle" className="flex w-full items-center justify-between px-3 py-2 text-xs font-black text-slate-700">
                  <span>الخصم والضريبة {disc.value || tax.value ? '(مُعيّنان)' : ''}</span><span>{showAdj ? '▲' : '▼'}</span>
                </button>
                {showAdj && (
                  <div className="grid gap-2 border-t border-slate-100 p-3 sm:grid-cols-2">
                    {([['خصم', disc, setDisc], ['ضريبة', tax, setTax]] as const).map(([label, v, set]) => (
                      <div key={label} className="flex items-end gap-1">
                        <label className="block flex-1 text-[11px] font-bold text-slate-600">{label}
                          <input type="number" min="0" step="0.01" dir="ltr" value={v.value} onChange={(e) => { set({ ...v, value: e.target.value }); setPreview(null); }} className={inp} />
                        </label>
                        <select value={v.type} onChange={(e) => { set({ ...v, type: e.target.value as 'FIXED' | 'PERCENT' }); setPreview(null); }} className="rounded-lg border border-slate-300 px-1 py-1 text-xs"><option value="FIXED">مبلغ</option><option value="PERCENT">%</option></select>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <label className="block text-xs font-bold text-slate-600">سبب التعديل (إلزامي)
                <input value={reason} onChange={(e) => { setReason(e.target.value); setPreview(null); }} maxLength={500} data-testid="svc-edit-reason" className={`mt-1 ${inp}`} />
              </label>

              {preview && (
                <div className="space-y-1 rounded-xl border border-indigo-200 bg-indigo-50/60 p-3 text-xs" data-testid="svc-edit-preview">
                  <div className="text-sm font-black text-indigo-900">معاينة الأثر (لم يُحفظ شيء بعد)</div>
                  <div>إجمالي الفاتورة: <b className="font-mono">{fmt(preview.before.total)} ← {fmt(preview.after.total)} {preview.currency}</b> (الفرق {preview.delta > 0 ? '+' : ''}{fmt(preview.delta)})</div>
                  <div>رصيد المورد: <b className="font-mono">{fmt(preview.balance.before)} ← {fmt(preview.balance.after)}</b> — {sideLabel(preview.balance.side)}</div>
                  <div>قيد التسوية: ذمة المورد {fmt(preview.gl.ap)} = مخزون {fmt(preview.gl.inventory)} + تكلفة مبيعات {fmt(preview.gl.cogs)} + مصروف مصنعية {fmt(preview.gl.expense)}</div>
                  {preview.rolls.length > 0 && <div className="text-slate-600">تتأثر تكلفة {preview.rolls.length} توب (للمتبقي في المخزون فقط؛ لا تغيير بالكميات أو الباركودات).</div>}
                  <div className="text-slate-600">رقم الفاتورة وتاريخها يبقيان؛ قيد التسوية بتاريخ اليوم.</div>
                </div>
              )}
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-slate-200 px-4 py-3">
          <button type="button" onClick={onClose} className="rounded-lg bg-slate-100 px-4 py-2 text-sm font-bold text-slate-700">إغلاق</button>
          <button type="button" disabled={!ctx || busy || saving} onClick={() => void doPreview()} data-testid="svc-edit-preview-btn" className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-bold text-white disabled:opacity-50">{busy && ctx ? 'جارٍ…' : 'معاينة الأثر'}</button>
          <button type="button" disabled={!preview || saving} onClick={() => void save()} data-testid="svc-edit-save" className="rounded-lg bg-emerald-600 px-4 py-2 text-sm font-bold text-white disabled:opacity-40">{saving ? 'جارٍ الحفظ…' : 'تأكيد التعديل'}</button>
        </div>
      </div>
    </div>
  );
};
