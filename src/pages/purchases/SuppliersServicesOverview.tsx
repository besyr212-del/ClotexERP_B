import { useBranchPricingCurrency } from '../../hooks/useDefaultCurrency';
import { useLiveRefresh } from '../../lib/liveSync';
import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { listFabricItems, type ApiFabricItem } from '../../lib/api/fabricItemsApi';
import {
  addSupplierPriceApi, BASIS_LABEL, listCatalogServices, listSuppliersOverview, putSupplierServices, saveCatalogService, PRICE_UNIT_LABEL, UNIT_LABEL,
  type BillingBasis, type CatalogService, type PriceUnit, type SupplierOverview,
} from '../../lib/api/externalMfgApi';

type Draft = { price: string; currency: string; unit: PriceUnit; basis: BillingBasis };
const emptyDraft = (currency: string): Draft => ({ price: '', currency, unit: 'METER', basis: 'RECEIVED' });

/** سعر خاص بخامة معينة لخدمة عند مصبغة: يتقدّم على سعر الخدمة العام عند اقتراح سعر الإرسالية. */
const ItemPriceRow = ({ onSave, existing, currency, locked }: {
  currency: string; locked: boolean;
  existing: Array<{ fabric_item_id: string; item_name: string; unit_price: number; currency_code: string; pricing_unit: PriceUnit; billing_basis: BillingBasis; effective_from: string }>;
  onSave: (item: { id: string; name: string }, d: Draft) => Promise<void>;
}) => {
  const [q, setQ] = useState(''); const [hits, setHits] = useState<ApiFabricItem[]>([]); const [item, setItem] = useState<{ id: string; name: string } | null>(null);
  const [d, setD] = useState<Draft>(emptyDraft(currency));
  useEffect(() => { setD((x) => ({ ...x, currency })); }, [currency]);
  useEffect(() => {
    if (item || q.trim().length < 2) { setHits([]); return; }
    const h = setTimeout(() => { void listFabricItems({ search: q.trim(), status: 'active', pageSize: 12 }).then((r) => setHits(r.data)).catch(() => setHits([])); }, 250);
    return () => clearTimeout(h);
  }, [q, item]);
  return (
    <div className="mt-2 rounded border border-dashed border-indigo-300 bg-white p-2">
      <div className="mb-1 text-xs font-bold text-indigo-800">سعر خاص بخامة معينة (يتقدّم على السعر العام)</div>
      {existing.map((x) => (
        <div key={`${x.fabric_item_id}${x.effective_from}`} className="text-xs text-slate-700">• {x.item_name}: {x.unit_price} {x.currency_code} / {PRICE_UNIT_LABEL[x.pricing_unit]} — {BASIS_LABEL[x.billing_basis]}</div>
      ))}
      <div className="mt-1 flex flex-wrap items-start gap-2">
        <div className="relative">
          <input className="w-52 rounded border p-1 text-sm" placeholder="ابحث عن الخامة بالاسم أو الكود" value={item ? item.name : q} onChange={(e) => { setItem(null); setQ(e.target.value); }} />
          {hits.length > 0 && (
            <ul className="absolute z-30 mt-1 max-h-48 w-64 overflow-auto rounded border bg-white text-sm shadow">
              {hits.map((h) => <li key={h.id} className="cursor-pointer px-2 py-1 hover:bg-blue-50" onMouseDown={() => { setItem({ id: h.id, name: h.name }); setHits([]); }}>{h.name} <span className="text-xs text-slate-400">{h.supplier_code || h.internal_code}</span></li>)}
            </ul>
          )}
        </div>
        <input type="number" min="0" step="any" className="w-24 rounded border p-1 text-sm" placeholder="السعر" value={d.price} onChange={(e) => setD({ ...d, price: e.target.value })} />
        <input className="w-16 rounded border p-1 text-sm uppercase disabled:bg-slate-100" disabled={locked} title={locked ? 'التسعير في هذا الفرع بهذه العملة فقط' : undefined} value={d.currency} onChange={(e) => setD({ ...d, currency: e.target.value })} />
        <select className="rounded border p-1 text-sm" value={d.unit} onChange={(e) => setD({ ...d, unit: e.target.value as PriceUnit })}>{(['METER', 'KG', 'TOOTH'] as PriceUnit[]).map((u) => <option key={u} value={u}>{PRICE_UNIT_LABEL[u]}</option>)}</select>
        <button type="button" disabled={!item || d.price === '' || !(Number(d.price) >= 0)} className="rounded bg-indigo-700 px-3 py-1 text-xs font-bold text-white disabled:opacity-40"
          onClick={() => { if (!item) return; void onSave(item, d).then(() => { setItem(null); setQ(''); setD(emptyDraft(currency)); }); }}>حفظ سعر الخامة</button>
      </div>
    </div>
  );
};

/**
 * كل المصابغ (جهات التجهيز) بخدماتها المرتبطة وسعر كل خدمة عند كل مصبغة على حدة:
 * إضافة خدمة لمصبغة، إيقافها (لا حذف: العمليات التاريخية تبقى)، وتسعيرها بالمتر أو الكيلو أو التوب أو مبلغ ثابت.
 * السعر سجل جديد بتاريخ سريان (لا يعدّل فواتير أو بنوداً سابقة). الأسعار تظهر فقط لمن يملك صلاحيتها.
 */
export const SuppliersServicesOverview = () => {
  const branch = useBranchPricingCurrency();
  const [rows, setRows] = useState<SupplierOverview[]>([]);
  const [catalog, setCatalog] = useState<CatalogService[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [open, setOpen] = useState<string | null>(null);
  const [pick, setPick] = useState<Record<string, string>>({});
  const [typed, setTyped] = useState<Record<string, string>>({});
  /** خدمة جديدة بالكتابة: تُقيَّد في دليل الخدمات (أو تُستعمل إن وُجدت بالاسم) وتُربط بهذه المصبغة فقط. */
  const addTyped = async (supplierId: string) => {
    const name = (typed[supplierId] ?? '').trim();
    if (!name) return;
    let all = await listCatalogServices();
    let svc = all.find((x) => x.name.trim().toLowerCase() === name.toLowerCase());
    if (svc && svc.domain === 'YARN') throw new Error(`الخدمة «${name}» خاصة بالخيوط`);
    if (!svc) { await saveCatalogService({ name, code: null, domain: 'FABRIC' }); all = await listCatalogServices(); svc = all.find((x) => x.name.trim().toLowerCase() === name.toLowerCase()); }
    if (!svc) throw new Error('تعذّر قيد الخدمة في الدليل');
    if (!svc.is_active) await saveCatalogService({ id: svc.id, isActive: true });
    await putSupplierServices(supplierId, [{ serviceId: svc.id, isActive: true }]);
    setTyped((p) => ({ ...p, [supplierId]: '' }));
  };
  const [err, setErr] = useState(''); const [ok, setOk] = useState('');
  const load = useCallback(async () => { try { const [r, c] = await Promise.all([listSuppliersOverview(), listCatalogServices()]); setRows(r); setCatalog(c.filter((x) => x.is_active && x.domain !== 'YARN')); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر التحميل'); } }, []);
  useLiveRefresh(['external', 'suppliers'], () => void load());
  useEffect(() => { void load(); }, [load]);
  const act = async (fn: () => Promise<unknown>, msg: string) => { setErr(''); setOk(''); try { await fn(); setOk(msg); await load(); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر التنفيذ'); } };
  const dk = (sid: string, svc: string) => `${sid}|${svc}`;
  const draft = (k: string): Draft => (drafts[k] ? { ...drafts[k], currency: branch.locked ? branch.currency : drafts[k].currency } : emptyDraft(branch.currency));
  const setDraft = (k: string, p: Partial<Draft>) => setDrafts((d) => ({ ...d, [k]: { ...(d[k] ?? emptyDraft(branch.currency)), ...p } }));
  return (
    <section className="rounded-xl border bg-white p-4" dir="rtl" data-testid="suppliers-services-overview">
      <h2 className="mb-1 font-black">المصابغ وخدماتها وأسعارها</h2>
      <p className="mb-3 text-xs text-slate-500">لكل مصبغة خدماتها وأسعارها الخاصة؛ قد تختلف أسعار نفس الخدمة بين مصبغتين. السعر هو قيمة تحضير/مصنعية المتر (أو الكيلو) وليس قيمة القماش. الإيقاف لا يحذف شيئاً من العمليات السابقة.</p>
      {err && <div role="alert" className="mb-2 rounded-lg bg-rose-50 p-2 text-sm font-bold text-rose-700">{err}</div>}
      {ok && <div role="status" className="mb-2 rounded-lg bg-emerald-50 p-2 text-sm font-bold text-emerald-700">{ok}</div>}
      {!rows.length && <p className="text-sm text-slate-500">لا توجد مصابغ مسجّلة كجهات تجهيز.</p>}
      <div className="space-y-2">
        {rows.map((s) => {
          const linkedIds = new Set(s.services.map((x) => x.service_id));
          const free = catalog.filter((c) => !linkedIds.has(c.id));
          return (
            <div key={s.id} className="rounded-lg border">
              <button type="button" className="flex w-full items-center justify-between p-3 text-right" onClick={() => setOpen(open === s.id ? null : s.id)}>
                <span className={`font-bold ${s.is_active ? '' : 'text-slate-400'}`}>{s.name} <span className="text-xs font-normal text-slate-500">({s.services.filter((x) => x.linked_active).length} خدمة فعّالة)</span></span>
                <span className="text-xs text-slate-500">{open === s.id ? 'إخفاء' : 'عرض / تعديل'}</span>
              </button>
              {open === s.id && (
                <div className="space-y-2 border-t p-3">
                  {!s.services.length && <p className="text-sm text-amber-700">لا خدمات مرتبطة بهذه المصبغة بعد.</p>}
                  {s.services.map((v) => {
                    const k = dk(s.id, v.service_id); const d = draft(k);
                    return (
                      <div key={v.service_id} className="rounded bg-slate-50 p-2 text-sm">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className={v.linked_active ? 'font-bold' : 'text-slate-400 line-through'}>{v.name}</span>
                          <span className="text-xs text-slate-600">
                            {v.price === undefined ? 'الأسعار بصلاحية المحاسب' : v.price ? `${v.price.unit_price} ${v.price.currency_code} / ${PRICE_UNIT_LABEL[v.price.pricing_unit]} — ${BASIS_LABEL[v.price.billing_basis]} (من ${v.price.effective_from})` : 'بلا سعر'}
                          </span>
                          <button type="button" className="rounded border bg-white px-2 py-0.5 text-xs font-bold"
                            onClick={() => void act(() => putSupplierServices(s.id, [{ serviceId: v.service_id, isActive: !v.linked_active }]), v.linked_active ? 'أُوقفت الخدمة لهذه المصبغة' : 'فُعّلت الخدمة')}>
                            {v.linked_active ? 'إيقاف' : 'تفعيل'}</button>
                        </div>
                        {v.linked_active && v.price !== undefined && (
                          <div className="mt-2 flex flex-wrap items-center gap-2">
                            <input type="number" min="0" step="any" className="w-24 rounded border p-1" placeholder="السعر" value={d.price} onChange={(e) => setDraft(k, { price: e.target.value })} />
                            <input className="w-16 rounded border p-1 uppercase disabled:bg-slate-100" disabled={branch.locked} title={branch.locked ? 'التسعير في هذا الفرع بهذه العملة فقط' : undefined} value={d.currency} onChange={(e) => setDraft(k, { currency: e.target.value })} />
                            <select className="rounded border p-1" value={d.unit} onChange={(e) => setDraft(k, { unit: e.target.value as PriceUnit })}>{(Object.keys(PRICE_UNIT_LABEL) as PriceUnit[]).map((u) => <option key={u} value={u}>{PRICE_UNIT_LABEL[u]}</option>)}</select>
                            <select className="rounded border p-1" value={d.basis} onChange={(e) => setDraft(k, { basis: e.target.value as BillingBasis })}>{(Object.keys(BASIS_LABEL) as BillingBasis[]).map((b) => <option key={b} value={b}>{BASIS_LABEL[b]}</option>)}</select>
                            <button type="button" disabled={!(Number(d.price) >= 0) || d.price === ''} className="rounded bg-indigo-700 px-3 py-1 text-xs font-bold text-white disabled:opacity-40"
                              onClick={() => void act(async () => { await addSupplierPriceApi(s.id, { serviceId: v.service_id, unitPrice: Number(d.price), currencyCode: d.currency.trim().toUpperCase(), pricingUnit: d.unit, billingBasis: d.basis }); setDrafts((x) => ({ ...x, [k]: emptyDraft(branch.currency) })); }, 'حُفظ السعر لهذه المصبغة')}>حفظ السعر</button>
                          </div>
                        )}
                        {v.linked_active && v.price !== undefined && (
                          <ItemPriceRow currency={branch.currency} locked={branch.locked} existing={v.item_prices ?? []}
                            onSave={async (it, dd) => { await act(async () => { await addSupplierPriceApi(s.id, { serviceId: v.service_id, fabricItemId: it.id, unitPrice: Number(dd.price), currencyCode: dd.currency.trim().toUpperCase(), pricingUnit: dd.unit, billingBasis: dd.basis }); }, `حُفظ سعر «${it.name}» لهذه الخدمة`); }} />
                        )}
                      </div>
                    );
                  })}
                  <div className="flex flex-wrap items-center gap-2 pt-1">
                    <select className="rounded border p-1 text-sm" value={pick[s.id] ?? ''} onChange={(e) => setPick((p) => ({ ...p, [s.id]: e.target.value }))}>
                      <option value="">— أضف خدمة من الدليل —</option>
                      {free.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                    <button type="button" disabled={!pick[s.id]} className="rounded bg-emerald-700 px-3 py-1 text-xs font-bold text-white disabled:opacity-40"
                      onClick={() => void act(async () => { await putSupplierServices(s.id, [{ serviceId: pick[s.id], isActive: true }]); setPick((p) => ({ ...p, [s.id]: '' })); }, 'أُضيفت الخدمة للمصبغة')}>إضافة للمصبغة</button>
                    <input className="w-44 rounded border p-1 text-sm" placeholder="أو اكتب خدمة جديدة يدوياً" value={typed[s.id] ?? ''} onChange={(e) => setTyped((p) => ({ ...p, [s.id]: e.target.value }))} />
                    <button type="button" disabled={!(typed[s.id] ?? '').trim()} className="rounded bg-indigo-700 px-3 py-1 text-xs font-bold text-white disabled:opacity-40"
                      onClick={() => void act(() => addTyped(s.id), 'قُيّدت الخدمة في دليل الخدمات وربطت بهذه المصبغة')}>قيد وربط</button>
                    <Link className="text-xs underline" to={`/suppliers/${s.id}/external`}>ملف المورد</Link>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
};
