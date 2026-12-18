import { PartyProfileExtras } from '../parties/PartyProfileExtras';
import React, { useEffect, useState } from 'react';
import { Check, FileText, Loader2, Truck, X } from 'lucide-react';
import { setCustomerCategories, type ApiCustomer, type CustomerCategory } from '../../lib/api/customersApi';
import { renderCustomerFileA4Html, type CustomerFileMode } from '../../lib/printing/renderCustomerFileA4';
import { A4PreviewModal } from '../printing/A4PreviewModal';
import { WhatsAppButton } from './WhatsAppButton';

const money = (n: number) => (Math.round((Number(n) || 0) * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** ملف العميل: البيانات + التصنيفات (قابلة للتعديل) + المعلومات المالية لكل عملة (للمخوَّل) + واتساب + طباعة (الملف الكامل / بيانات التسليم). */
export const CustomerFileModal: React.FC<{
  customer: ApiCustomer | null;
  categories: CustomerCategory[];
  canSeeFinance: boolean;
  canEdit: boolean;
  branchName: string;
  onClose: () => void;
  onSaved: () => void;
}> = ({ customer, categories, canSeeFinance, canEdit, branchName, onClose, onSaved }) => {
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [printHtml, setPrintHtml] = useState<{ html: string; title: string } | null>(null);
  useEffect(() => { setPicked(new Set((customer?.categories ?? []).map((c) => c.id))); setErr(null); }, [customer]);
  if (!customer) return null;
  const dirty = [...picked].sort().join('|') !== (customer.categories ?? []).map((c) => c.id).sort().join('|');

  const save = async () => {
    setBusy(true); setErr(null);
    try { await setCustomerCategories(customer.id, [...picked]); onSaved(); }
    catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر الحفظ'); }
    finally { setBusy(false); }
  };
  const print = (mode: CustomerFileMode) => {
    const row = {
      id: customer.id, code: customer.code, name: customer.name, phone: customer.phone, address: customer.address, notes: customer.notes,
      email: customer.email, isActive: customer.is_active, salesRepName: customer.sales_rep_name ?? null,
      categories: customer.categories ?? [],
      // المالية تُضمَّن فقط بالملف الكامل ولمن يملك الصلاحية (الخادم لم يرسلها لغيره أصلاً)
      ...(mode === 'full' && canSeeFinance && customer.finance ? { finance: customer.finance } : {}),
    };
    const d = new Date();
    const dateText = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    setPrintHtml({ html: renderCustomerFileA4Html(mode, { customer: row, branchName, dateText }), title: mode === 'full' ? 'ملف العميل' : 'بيانات التسليم' });
  };

  return (
    <>
      <div className="fixed inset-0 z-[1100] flex items-end justify-center bg-slate-900/55 sm:items-center sm:p-4" dir="rtl" data-testid="customer-file-modal">
        <div className="max-h-[92vh] w-full max-w-2xl overflow-auto rounded-t-2xl bg-white shadow-2xl sm:rounded-2xl">
          <div className="sticky top-0 flex items-start justify-between gap-3 border-b border-slate-200 bg-white px-5 py-3">
            <div>
              <h3 className="text-lg font-black text-slate-900">{customer.name}</h3>
              <p className="font-mono text-xs text-slate-500">{customer.code}{customer.is_active ? '' : ' • موقوف'}</p>
            </div>
            <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100"><X className="h-5 w-5" /></button>
          </div>
          <div className="space-y-4 p-5 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <WhatsAppButton phone={customer.phone} />
              <button onClick={() => print('full')} data-testid="file-print-full" className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-indigo-700"><FileText className="h-4 w-4" /> طباعة الملف الكامل</button>
              <button onClick={() => print('delivery')} data-testid="file-print-delivery" className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-300 bg-white px-3 py-1.5 text-xs font-bold text-indigo-700 hover:bg-indigo-50"><Truck className="h-4 w-4" /> طباعة بيانات التسليم</button>
            </div>
            <dl className="grid grid-cols-1 gap-3 rounded-xl border border-slate-200 p-4 sm:grid-cols-2">
              <div><dt className="text-xs text-slate-500">الهاتف</dt><dd className="font-bold" dir="ltr" style={{ textAlign: 'right' }}>{customer.phone || '—'}</dd></div>
              <div><dt className="text-xs text-slate-500">البريد</dt><dd className="font-bold" dir="ltr" style={{ textAlign: 'right' }}>{customer.email || '—'}</dd></div>
              <div className="sm:col-span-2"><dt className="text-xs text-slate-500">العنوان</dt><dd className="font-bold">{customer.address || '—'}</dd></div>
              <div><dt className="text-xs text-slate-500">مندوب المبيعات</dt><dd className="font-bold">{customer.sales_rep_name || '—'}</dd></div>
              <div className="sm:col-span-2"><dt className="text-xs text-slate-500">ملاحظات</dt><dd className="whitespace-pre-wrap">{customer.notes || '—'}</dd></div>
            </dl>
            <div className="space-y-2 rounded-xl border border-slate-200 p-4">
              <p className="font-bold text-slate-700">التصنيف</p>
              <div className="flex flex-wrap gap-2">
                {categories.filter((c) => c.isActive || picked.has(c.id)).map((c) => (
                  <label key={c.id} className={`rounded-full border px-3 py-1 text-xs font-bold ${canEdit ? 'cursor-pointer' : 'cursor-default'} ${picked.has(c.id) ? 'border-indigo-600 bg-indigo-600 text-white' : 'border-slate-300 bg-white text-slate-700'}`}>
                    <input type="checkbox" className="hidden" disabled={!canEdit} checked={picked.has(c.id)}
                      onChange={() => setPicked((p) => { const n = new Set(p); if (n.has(c.id)) n.delete(c.id); else n.add(c.id); return n; })} />
                    {c.name}
                  </label>
                ))}
                {picked.size === 0 && <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-bold text-slate-500">غير مصنف</span>}
              </div>
              {err && <p className="text-xs text-rose-700">{err}</p>}
              {canEdit && dirty && (
                <button onClick={() => void save()} disabled={busy} data-testid="file-save-categories"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50">
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} حفظ التصنيف
                </button>
              )}
            </div>
            <PartyProfileExtras kind="customers" partyId={customer.id} />
            {canSeeFinance && (
              <div className="rounded-xl border border-slate-200 p-4" data-testid="file-finance">
                <p className="mb-2 font-bold text-slate-700">المعلومات المالية (لكل عملة على حدة)</p>
                <div className="overflow-x-auto">
                  <table className="w-full text-center text-xs">
                    <thead className="bg-slate-50 text-slate-600"><tr><th className="p-2">العملة</th><th>الرصيد السابق</th><th>قيمة الطلبات</th><th>المدفوعات</th><th>الرصيد المتبقي</th></tr></thead>
                    <tbody dir="ltr">
                      {(customer.finance ?? []).length ? (customer.finance ?? []).map((f) => (
                        <tr key={f.currency} className="border-t border-slate-100 font-semibold">
                          <td className="p-2 font-mono">{f.currency}</td><td>{money(f.previousBalance)}</td><td>{money(f.ordersValue)}</td><td>{money(f.payments)}</td><td className="text-rose-700">{money(f.remaining)}</td>
                        </tr>
                      )) : <tr><td colSpan={5} className="p-3 text-slate-400">لا توجد حركات مالية</td></tr>}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
      <A4PreviewModal
        open={Boolean(printHtml)}
        title={printHtml?.title ?? ''}
        html={printHtml?.html ?? ''}
        pageSize="A4"
        defaultFileName={`${printHtml?.title ?? 'ملف'}_${customer.name}.pdf`}
        onClose={() => setPrintHtml(null)}
        onPrinted={() => setPrintHtml(null)}
        onExported={() => setPrintHtml(null)}
      />
    </>
  );
};


