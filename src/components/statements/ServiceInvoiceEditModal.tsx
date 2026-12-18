import React, { useEffect, useMemo, useState } from 'react';
import { Loader2, X } from 'lucide-react';
import { editServiceInvoiceApi, getServiceInvoiceDetail, type ServiceInvoiceDetail } from '../../lib/api/externalMfgApi';

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;
const fmt = (n: number) => r2(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
type Adj = { type: 'FIXED' | 'PERCENT'; value: string };

/**
 * تعديل فاتورة مصنعية (خدمات) من كشف المورد. التنفيذ: إلغاء الفاتورة القديمة بقيد عكسي ظاهر في الكشف ثم إصدار فاتورة جديدة بالقيم المعدّلة،
 * كله في عملية واحدة؛ فلا يُعدَّل قيد قائم بصمت، ويُسجَّل السبب والقيم قبل/بعد. الكمية لا تتغير.
 */
export const ServiceInvoiceEditModal: React.FC<{
  open: boolean; invoiceId: string | null; onClose: () => void; onSaved: (msg: string) => void;
}> = ({ open, invoiceId, onClose, onSaved }) => {
  const [d, setD] = useState<ServiceInvoiceDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [no, setNo] = useState('');
  const [date, setDate] = useState('');
  const [notes, setNotes] = useState('');
  const [reason, setReason] = useState('');
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [disc, setDisc] = useState<Adj>({ type: 'FIXED', value: '' });
  const [tax, setTax] = useState<Adj>({ type: 'PERCENT', value: '' });

  useEffect(() => {
    if (!open || !invoiceId) return;
    setD(null); setErr(null); setReason(''); setPrices({}); setBusy(true);
    void getServiceInvoiceDetail(invoiceId).then((x) => {
      setD(x);
      setNo(x.invoice.supplier_invoice_no); setDate(x.invoice.supplier_invoice_date); setNotes(x.invoice.notes ?? '');
      setDisc({ type: x.invoice.discount_type ?? 'FIXED', value: x.invoice.discount_type && x.invoice.discount_value ? String(x.invoice.discount_value) : '' });
      setTax({ type: x.invoice.tax_type ?? 'PERCENT', value: x.invoice.tax_type && x.invoice.tax_value ? String(x.invoice.tax_value) : '' });
    }).catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر تحميل الفاتورة')).finally(() => setBusy(false));
  }, [open, invoiceId]);

  const isDirect = d?.invoice.source === 'DIRECT';
  const calc = useMemo(() => {
    if (!d) return null;
    const sub = isDirect
      ? d.direct.reduce((n, l) => n + l.total, 0)
      : d.lines.reduce((n, l) => n + (prices[l.id] !== undefined && prices[l.id] !== '' ? r2(l.billable_qty * Number(prices[l.id])) : l.total), 0);
    const dv = Number(disc.value) || 0, tv = Number(tax.value) || 0;
    const dAmt = dv > 0 ? r2(disc.type === 'PERCENT' ? (sub * dv) / 100 : dv) : 0;
    const after = r2(sub - dAmt);
    const tAmt = tv > 0 ? r2(tax.type === 'PERCENT' ? (after * tv) / 100 : tv) : 0;
    return { sub: r2(sub), net: r2(after + tAmt) };
  }, [d, prices, disc, tax, isDirect]);

  if (!open || !invoiceId) return null;
  const changedPrices = (d?.lines ?? []).filter((l) => prices[l.id] !== undefined && prices[l.id] !== '' && Math.abs(Number(prices[l.id]) - l.unit_price) > 1e-6)
    .map((l) => ({ lineId: l.id, unitPrice: Number(prices[l.id]) }));

  const save = async () => {
    if (!d || !calc) return;
    if (reason.trim().length < 3) { setErr('سبب التعديل مطلوب'); return; }
    const cur = d.invoice.currency_code;
    if (!window.confirm(`تأكيد تعديل الفاتورة ${d.invoice.invoice_no}؟\nسيتم إلغاؤها بقيد عكسي ظاهر في الكشف وإصدار فاتورة جديدة برقم جديد.\nالصافي: ${fmt(d.invoice.total)} ← ${fmt(calc.net)} ${cur}\nالكمية ومراجع الاستلام لا تتغير.`)) return;
    setSaving(true); setErr(null);
    try {
      const dv = Number(disc.value) || 0, tv = Number(tax.value) || 0;
      const r = await editServiceInvoiceApi(invoiceId, {
        reason: reason.trim(), supplierInvoiceNo: no.trim(), supplierInvoiceDate: date, notes: notes.trim() || undefined,
        discount: dv > 0 ? { type: disc.type, value: dv } : null, tax: tv > 0 ? { type: tax.type, value: tv } : null,
        prices: changedPrices,
      });
      onSaved(`تم تعديل الفاتورة: ${r.replacedInvoiceNo} ← ${r.invoiceNo} (${fmt(r.totalBefore)} ← ${fmt(r.total)} ${r.currency})`);
    } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر الحفظ'); } finally { setSaving(false); }
  };

  const inp = 'w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500';
  const AdjRow = ({ label, v, set }: { label: string; v: Adj; set: (a: Adj) => void }) => (
    <label className="block text-xs font-bold text-slate-600">{label}
      <div className="mt-1 flex gap-1">
        <select value={v.type} onChange={(e) => set({ ...v, type: e.target.value as Adj['type'] })} className="rounded-lg border border-slate-300 px-1 py-1.5 text-sm">
          <option value="FIXED">مبلغ</option><option value="PERCENT">%</option>
        </select>
        <input type="number" min="0" step="0.01" dir="ltr" value={v.value} onChange={(e) => set({ ...v, value: e.target.value })} className={inp} />
      </div>
    </label>
  );

  return (
    <div className="fixed inset-0 z-[1250] flex items-center justify-center bg-slate-900/55 p-3" dir="rtl" data-testid="svc-edit-modal">
      <div className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-slate-200 px-5 py-3">
          <div>
            <h3 className="text-base font-black text-slate-900">تعديل فاتورة مصنعية — {d?.invoice.invoice_no ?? '…'}</h3>
            <p className="text-xs text-slate-500">{d?.invoice.supplier_name} — {d?.invoice.currency_code}{isDirect ? ' — فاتورة مباشرة' : ''}</p>
          </div>
          <button type="button" onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100"><X className="h-5 w-5" /></button>
        </div>
        <div className="flex-1 space-y-3 overflow-auto p-4">
          {err && <p className="rounded-lg bg-rose-50 p-2 text-sm text-rose-700" data-testid="svc-edit-error">{err}</p>}
          {!d && busy && <p className="py-8 text-center text-slate-500"><Loader2 className="ml-1 inline h-4 w-4 animate-spin" />جارٍ التحميل…</p>}
          {d && (
            <>
              <div className="grid gap-2 sm:grid-cols-3">
                <label className="block text-xs font-bold text-slate-600">مرجع المورد/ورقة المصبغة<input value={no} onChange={(e) => setNo(e.target.value)} maxLength={100} className={`mt-1 ${inp}`} /></label>
                <label className="block text-xs font-bold text-slate-600">تاريخ فاتورة المورد<input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={`mt-1 ${inp}`} /></label>
                <label className="block text-xs font-bold text-slate-600">ملاحظات<input value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={1000} className={`mt-1 ${inp}`} /></label>
              </div>
              {!isDirect && (
                <div className="overflow-x-auto rounded-xl border border-slate-200">
                  <table className="w-full min-w-[640px] text-right text-sm">
                    <thead className="bg-slate-50 text-xs text-slate-600"><tr><th className="p-2">الاستلام</th><th className="p-2">الخامة / الخدمة</th><th className="p-2">الكمية</th><th className="p-2">السعر الحالي</th><th className="p-2">السعر الجديد</th><th className="p-2">الإجمالي</th></tr></thead>
                    <tbody>
                      {d.lines.map((l) => {
                        const nv = prices[l.id]; const ch = nv !== undefined && nv !== '' && Math.abs(Number(nv) - l.unit_price) > 1e-6;
                        return (
                          <tr key={l.id} className={`border-t border-slate-100 ${ch ? 'bg-amber-50/60' : ''}`} data-testid="svc-edit-line">
                            <td className="p-2 text-xs">{l.job_no}{l.supplier_paper_no ? ` · ${l.supplier_paper_no}` : ''}</td>
                            <td className="p-2 text-xs">{l.item_name || '—'} — {l.billed_service_name}</td>
                            <td className="p-2 font-mono" dir="ltr">{fmt(l.billable_qty)}</td>
                            <td className="p-2 font-mono text-slate-500" dir="ltr">{fmt(l.unit_price)}</td>
                            <td className="p-2"><input type="number" min="0" step="0.0001" dir="ltr" value={nv ?? ''} placeholder={String(l.unit_price)} data-testid="svc-edit-price"
                              onChange={(e) => setPrices((p) => ({ ...p, [l.id]: e.target.value }))} className="w-28 rounded-lg border border-slate-300 px-2 py-1 text-sm" /></td>
                            <td className="p-2 font-mono" dir="ltr">{ch ? <><span className="text-slate-400 line-through">{fmt(l.total)}</span> <b className="text-amber-800">{fmt(l.billable_qty * Number(nv))}</b></> : fmt(l.total)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              {isDirect && <p className="rounded-lg bg-slate-50 p-2 text-xs text-slate-600">فاتورة مباشرة: يمكن تعديل المرجع والتاريخ والحسم والضريبة والملاحظات؛ بنودها وأسعارها تبقى كما هي.</p>}
              <div className="grid gap-2 sm:grid-cols-2">
                <AdjRow label="الحسم" v={disc} set={setDisc} />
                <AdjRow label="الضريبة" v={tax} set={setTax} />
              </div>
              {calc && (
                <div className="grid gap-2 rounded-xl border border-indigo-100 bg-indigo-50/50 p-3 text-sm sm:grid-cols-3" data-testid="svc-edit-summary">
                  <div><div className="text-xs text-slate-500">إجمالي الخدمات</div><div className="font-mono font-bold" dir="ltr">{fmt(calc.sub)} {d.invoice.currency_code}</div></div>
                  <div><div className="text-xs text-slate-500">الصافي (قبل → بعد)</div><div className="font-mono font-bold" dir="ltr">{fmt(d.invoice.total)} → <span className="text-indigo-800">{fmt(calc.net)}</span></div></div>
                  <div><div className="text-xs text-slate-500">الفرق على رصيد المورد</div><div className={`font-mono font-black ${calc.net - d.invoice.total > 0 ? 'text-rose-700' : 'text-emerald-700'}`} dir="ltr">{calc.net - d.invoice.total > 0 ? '+' : ''}{fmt(calc.net - d.invoice.total)}</div></div>
                </div>
              )}
              <label className="block text-xs font-bold text-slate-600">سبب التعديل (مطلوب)
                <input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} data-testid="svc-edit-reason" className={`mt-1 ${inp}`} />
              </label>
              <p className="text-[11px] text-slate-500">تُلغى الفاتورة القديمة بقيد عكسي يظهر في الكشف وتصدر فاتورة جديدة برقم جديد، ويُسجَّل السبب والمستخدم والقيم قبل/بعد. إن كانت البضاعة المحمَّل عليها التكلفة قد بيعت جزئياً يرفض النظام التعديل ولا يتغير شيء.</p>
            </>
          )}
        </div>
        <div className="flex items-center justify-end gap-2 border-t border-slate-200 px-5 py-3">
          <button type="button" onClick={onClose} className="rounded-lg border border-slate-300 px-4 py-2 text-sm">إلغاء</button>
          <button type="button" onClick={() => void save()} disabled={saving || !d} data-testid="svc-edit-save"
            className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-5 py-2 text-sm font-bold text-white disabled:opacity-40">
            {saving && <Loader2 className="h-4 w-4 animate-spin" />} حفظ التعديل
          </button>
        </div>
      </div>
    </div>
  );
};
