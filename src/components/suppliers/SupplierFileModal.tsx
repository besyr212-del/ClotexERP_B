import React, { useEffect, useState } from 'react';
import { Check, FileText, Loader2, Truck, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { ApiSupplier } from '../../lib/api/suppliersApi';
import { listCategories, putSupplierCategories, type SupplierCategory } from '../../lib/api/externalMfgApi';
import { listPartyLocations } from '../../lib/api/partyMetaApi';
import { getPartyBalances, type CurrencyBalance } from '../../lib/api/partyBalancesApi';
import { renderCustomerFileA4Html, type CustomerFileMode } from '../../lib/printing/renderCustomerFileA4';
import { A4PreviewModal } from '../printing/A4PreviewModal';
import { WhatsAppButton } from '../customers/WhatsAppButton';
import { PartyLocations } from '../parties/PartyLocations';
import { PartyProfileExtras } from '../parties/PartyProfileExtras';

const money = (n: number) => (Math.round((Number(n) || 0) * 100) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * ملف المورد (بنفس فكرة ملف العميل): البيانات + التصنيفات القابلة للتعديل + المواقع + الأرصدة لكل عملة (للمخوَّل مالياً فقط)
 * + طباعة «الملف الكامل» أو «بيانات التسليم» (بلا أي معلومة مالية). الأرصدة لا تُجلب أصلاً لغير المخوَّل.
 */
export const SupplierFileModal: React.FC<{
  supplier: ApiSupplier | null; canSeeFinance: boolean; canEdit: boolean; branchName: string;
  initialLocationCount?: number; onClose: () => void; onSaved: () => void;
}> = ({ supplier, canSeeFinance, canEdit, branchName, initialLocationCount = 0, onClose, onSaved }) => {
  const [cats, setCats] = useState<SupplierCategory[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [saved, setSaved] = useState<string>('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [balances, setBalances] = useState<CurrencyBalance[]>([]);
  const [printHtml, setPrintHtml] = useState<{ html: string; title: string } | null>(null);

  useEffect(() => {
    if (!supplier) return;
    let cancelled = false; setErr(null); setBalances([]);
    void (async () => {
      try {
        const { apiFetch } = await import('../../lib/api/client');
        const file = await apiFetch<{ ok: boolean; data: { categoryIds: string[] } }>(`/api/supplier-external/suppliers/${supplier.id}/file`);
        const all = await listCategories();
        if (cancelled) return;
        setCats(all); setPicked(new Set(file.data.categoryIds)); setSaved([...file.data.categoryIds].sort().join('|'));
      } catch { if (!cancelled) setCats([]); }
      if (canSeeFinance) {
        try { const r = await getPartyBalances('suppliers', { search: supplier.code }); const row = r.rows.find((x) => x.id === supplier.id); if (!cancelled) setBalances(row?.currencies ?? []); } catch { /* بلا أرصدة */ }
      }
    })();
    return () => { cancelled = true; };
  }, [supplier, canSeeFinance]);

  if (!supplier) return null;
  const dirty = [...picked].sort().join('|') !== saved;
  const save = async () => {
    setBusy(true); setErr(null);
    try { await putSupplierCategories(supplier.id, [...picked]); setSaved([...picked].sort().join('|')); onSaved(); }
    catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر الحفظ'); }
    finally { setBusy(false); }
  };
  const print = async (mode: CustomerFileMode) => {
    const locs = (await listPartyLocations('suppliers', supplier.id).catch(() => [])).map((l) => ({ name: l.name, url: l.maps_url }));
    const d = new Date();
    const dateText = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const row = {
      id: supplier.id, code: supplier.code, name: supplier.name, phone: supplier.phone, address: supplier.address, notes: supplier.notes, email: supplier.email,
      isActive: supplier.is_active, salesRepName: null, categories: cats.filter((c) => picked.has(c.id)).map((c) => ({ id: c.id, name: c.name })),
    };
    const html = renderCustomerFileA4Html(mode, {
      partyKind: 'SUPPLIER', customer: row, branchName, dateText, locations: locs,
      // الأرصدة فقط في الملف الكامل ولمن يملك صلاحية المالية
      ...(mode === 'full' && canSeeFinance ? { supplierBalances: balances.map((b) => ({ currency: b.currency, amount: b.balance, side: b.side })) } : {}),
    });
    setPrintHtml({ html, title: mode === 'full' ? 'ملف المورد' : 'بيانات التسليم' });
  };

  return (
    <>
      <div className="fixed inset-0 z-[1100] flex items-end justify-center bg-slate-900/55 sm:items-center sm:p-4" dir="rtl" data-testid="supplier-file-modal">
        <div className="max-h-[92vh] w-full max-w-2xl overflow-auto rounded-t-2xl bg-white shadow-2xl sm:rounded-2xl">
          <div className="sticky top-0 z-10 flex items-start justify-between gap-3 border-b border-slate-200 bg-white px-5 py-3">
            <div>
              <h3 className="text-lg font-black text-slate-900">{supplier.name}</h3>
              <p className="font-mono text-xs text-slate-500">{supplier.code}{supplier.is_active ? '' : ' • موقوف'}</p>
            </div>
            <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100" aria-label="إغلاق"><X className="h-5 w-5" /></button>
          </div>
          <div className="space-y-4 p-5 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <WhatsAppButton phone={supplier.phone} />
              <button onClick={() => void print('full')} data-testid="sfile-print-full" className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-indigo-700"><FileText className="h-4 w-4" />طباعة الملف الكامل</button>
              <button onClick={() => void print('delivery')} data-testid="sfile-print-delivery" className="inline-flex items-center gap-1.5 rounded-lg border border-indigo-300 bg-white px-3 py-1.5 text-xs font-bold text-indigo-700 hover:bg-indigo-50"><Truck className="h-4 w-4" />طباعة بيانات التسليم</button>
              {canSeeFinance && <Link to={`/suppliers/statement?supplierId=${supplier.id}`} className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50">كشف الحساب</Link>}
            </div>
            <dl className="grid grid-cols-1 gap-3 rounded-xl border border-slate-200 p-4 sm:grid-cols-2">
              <div><dt className="text-xs text-slate-500">الهاتف</dt><dd className="font-bold" dir="ltr" style={{ textAlign: 'right' }}>{supplier.phone || '—'}</dd></div>
              <div><dt className="text-xs text-slate-500">البريد</dt><dd className="font-bold" dir="ltr" style={{ textAlign: 'right' }}>{supplier.email || '—'}</dd></div>
              <div className="sm:col-span-2"><dt className="text-xs text-slate-500">العنوان</dt><dd className="font-bold">{supplier.address || '—'}</dd></div>
              <div><dt className="text-xs text-slate-500">الدولة</dt><dd className="font-bold">{supplier.country || '—'}</dd></div>
              <div><dt className="text-xs text-slate-500">المواقع</dt><dd><PartyLocations kind="suppliers" partyId={supplier.id} initialCount={initialLocationCount} canEdit={canEdit} onChanged={onSaved} /></dd></div>
              <div className="sm:col-span-2"><dt className="text-xs text-slate-500">ملاحظات</dt><dd className="whitespace-pre-wrap">{supplier.notes || '—'}</dd></div>
            </dl>
            <div className="space-y-2 rounded-xl border border-slate-200 p-4">
              <p className="font-bold text-slate-700">التصنيفات</p>
              <div className="flex flex-wrap gap-2">
                {cats.filter((c) => c.is_active || picked.has(c.id)).map((c) => (
                  <label key={c.id} className={`rounded-full border px-3 py-1 text-xs font-bold ${canEdit ? 'cursor-pointer' : 'cursor-default'} ${picked.has(c.id) ? 'border-indigo-600 bg-indigo-600 text-white' : 'border-slate-300 bg-white text-slate-600'}`}>
                    <input type="checkbox" className="hidden" disabled={!canEdit} checked={picked.has(c.id)}
                      onChange={() => setPicked((p) => { const n = new Set(p); if (n.has(c.id)) n.delete(c.id); else n.add(c.id); return n; })} />
                    {c.name}
                  </label>
                ))}
                {picked.size === 0 && <span className="rounded-full bg-slate-100 px-3 py-1 text-xs font-bold text-slate-500">غير مصنف</span>}
              </div>
              {err && <p className="text-xs text-rose-700">{err}</p>}
              {canEdit && dirty && (
                <button onClick={() => void save()} disabled={busy} data-testid="sfile-save-categories" className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50">
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4" />} حفظ التصنيفات
                </button>
              )}
            </div>
            <PartyProfileExtras kind="suppliers" partyId={supplier.id} />
            {canSeeFinance && (
              <div className="rounded-xl border border-slate-200 p-4" data-testid="sfile-finance">
                <p className="mb-2 font-bold text-slate-700">الأرصدة (لكل عملة على حدة)</p>
                {balances.length === 0 ? <p className="text-xs text-slate-400">لا أرصدة</p> : (
                  <ul className="space-y-1 text-xs font-semibold">
                    {balances.map((b) => (
                      <li key={b.currency} className="flex justify-between border-t border-slate-100 pt-1">
                        <span className="font-mono">{b.currency}</span>
                        <span className={b.side === 'WE_OWE' ? 'text-rose-700' : 'text-emerald-700'}>{money(Math.abs(b.balance))} {b.side === 'WE_OWE' ? 'علينا' : b.side === 'OWES_US' ? 'لنا' : ''}</span>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
      <A4PreviewModal
        open={Boolean(printHtml)} title={printHtml?.title ?? ''} html={printHtml?.html ?? ''} pageSize="A4"
        defaultFileName={`${printHtml?.title ?? 'ملف'}_${supplier.name}.pdf`}
        onClose={() => setPrintHtml(null)} onPrinted={() => setPrintHtml(null)} onExported={() => setPrintHtml(null)}
      />
    </>
  );
};
