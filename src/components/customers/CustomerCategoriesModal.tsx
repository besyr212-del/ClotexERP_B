import React, { useCallback, useEffect, useState } from 'react';
import { Check, Loader2, Plus, X } from 'lucide-react';
import {
  createCustomerCategory, listCustomerCategories, updateCustomerCategory, type CustomerCategoriesResult,
} from '../../lib/api/customersApi';
import { listCategories, saveCategory } from '../../lib/api/externalMfgApi';

/** نفس نافذة إدارة التصنيفات للعملاء والموردين: الفرق فقط في المصدر (تصنيفات الموردين لا تحمل عدّاداً ولا «غير مصنف»). */
const adapters = {
  customer: {
    title: 'تصنيفات العملاء', one: 'عميل',
    list: listCustomerCategories,
    create: (name: string) => createCustomerCategory(name),
    update: (id: string, patch: { name?: string; isActive?: boolean }, cur?: { name: string; isActive: boolean }) => { void cur; return updateCustomerCategory(id, patch); },
  },
  supplier: {
    title: 'تصنيفات الموردين', one: 'مورد',
    list: async (): Promise<CustomerCategoriesResult> => { const r = await listCategories(); return { categories: r.map((c) => ({ id: c.id, name: c.name, isActive: c.is_active, count: -1 })) as never, unclassified: -1, total: -1 }; },
    create: async (name: string) => { await saveCategory({ name }); },
    update: async (id: string, patch: { name?: string; isActive?: boolean }, cur?: { name: string; isActive: boolean }) => { await saveCategory({ id, name: patch.name ?? cur!.name, isActive: patch.isActive ?? cur!.isActive }); },
  },
} as const;

/** إدارة تصنيفات العملاء: إضافة/إعادة تسمية/إخفاء. «غير مصنف» ثابت نظامياً (كل عميل بلا ربط). */
export const CustomerCategoriesModal: React.FC<{ open: boolean; onClose: () => void; onChanged: () => void; kind?: 'customer' | 'supplier' }> = ({ open, onClose, onChanged, kind = 'customer' }) => {
  const ad = adapters[kind];
  const [data, setData] = useState<CustomerCategoriesResult | null>(null);
  const [names, setNames] = useState<Record<string, string>>({});
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await ad.list();
    setData(r);
    setNames(Object.fromEntries(r.categories.map((c) => [c.id, c.name])));
  }, []);
  useEffect(() => { if (open) { setErr(null); void load().catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر التحميل')); } }, [open, load, kind]);
  if (!open) return null;

  const run = async (fn: () => Promise<void>) => {
    setBusy(true); setErr(null);
    try { await fn(); await load(); onChanged(); }
    catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر الحفظ'); }
    finally { setBusy(false); }
  };

  return (
    <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-slate-900/55 p-4" dir="rtl" data-testid="categories-modal">
      <div className="w-full max-w-md overflow-hidden rounded-2xl bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3">
          <h3 className="text-base font-black text-slate-900">{ad.title}</h3>
          <button onClick={onClose} className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100"><X className="h-5 w-5" /></button>
        </div>
        <div className="max-h-[60vh] space-y-2 overflow-auto p-5">
          {err && <p className="rounded-lg bg-rose-50 p-2 text-sm text-rose-700">{err}</p>}
          {!data ? <Loader2 className="mx-auto h-5 w-5 animate-spin text-slate-400" /> : (
            <>
              {data.categories.map((c) => (
                <div key={c.id} className="flex items-center gap-2">
                  <input
                    value={names[c.id] ?? ''}
                    onChange={(e) => setNames((p) => ({ ...p, [c.id]: e.target.value }))}
                    className={`min-w-0 flex-1 rounded-lg border px-3 py-1.5 text-sm ${c.isActive ? 'border-slate-300' : 'border-slate-200 bg-slate-50 text-slate-400'}`}
                  />
                  <span className="w-10 text-center text-xs font-bold text-slate-500">{c.count >= 0 ? c.count : ''}</span>
                  <button disabled={busy || (names[c.id] ?? '').trim() === c.name} title="حفظ الاسم"
                    onClick={() => void run(() => ad.update(c.id, { name: names[c.id] }, c))}
                    className="rounded-lg bg-indigo-600 p-1.5 text-white disabled:opacity-30"><Check className="h-4 w-4" /></button>
                  <button disabled={busy} onClick={() => void run(() => ad.update(c.id, { isActive: !c.isActive }, c))}
                    className={`rounded-lg px-2 py-1 text-xs font-bold ${c.isActive ? 'bg-amber-50 text-amber-700' : 'bg-emerald-50 text-emerald-700'}`}>
                    {c.isActive ? 'إخفاء' : 'إظهار'}
                  </button>
                </div>
              ))}
              {data.unclassified >= 0 && (
                <div className="flex items-center gap-2 rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600">
                  <span className="flex-1 font-bold">غير مصنف <span className="text-xs font-normal">(تلقائي — كل {ad.one} بلا تصنيف)</span></span>
                  <span className="w-10 text-center text-xs font-bold">{data.unclassified}</span>
                </div>
              )}
            </>
          )}
          <form className="flex gap-2 pt-2" onSubmit={(e) => { e.preventDefault(); const n = newName.trim(); if (!n) return; void run(async () => { await ad.create(n); setNewName(''); }); }}>
            <input value={newName} onChange={(e) => setNewName(e.target.value)} placeholder="تصنيف جديد…" data-testid="category-new-name"
              className="min-w-0 flex-1 rounded-lg border border-slate-300 px-3 py-1.5 text-sm" />
            <button type="submit" disabled={busy || !newName.trim()} data-testid="category-add"
              className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-bold text-white disabled:opacity-40">
              <Plus className="h-4 w-4" /> إضافة
            </button>
          </form>
          <p className="text-[11px] text-slate-500">تغيير اسم التصنيف أو إخفاؤه لا يمسّ حسابات العملاء ولا أرصدتهم. التصنيفات المخفية لا تظهر للاختيار الجديد.</p>
        </div>
      </div>
    </div>
  );
};
