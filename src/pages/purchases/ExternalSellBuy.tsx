import { SmartPartySearch } from '../../components/SmartPartySearch';
import { useLiveRefresh } from '../../lib/liveSync';
import { useCallback, useEffect, useState } from 'react';
import { fmtDate } from '../../lib/dateFormat';
import {
  closeSellBuyApi, createSellBuy, getSellBuy, linkSellBuyDocApi, listSellBuy, unlinkSellBuyDocApi,
  type SellBuyDetail, type SellBuyRow,
} from '../../lib/api/externalMfgApi';
import { listSuppliers, type ApiSupplier } from '../../lib/api/suppliersApi';

const nf = (n: number, d = 2) => Number(n).toLocaleString('en-US', { maximumFractionDigits: d });
const KINDS: Record<string, string> = { WEAVING: 'نسيج', CIRCULAR: 'دائري', DYEING: 'صباغة', OTHER: 'أخرى' };

/**
 * بيع المواد لجهة التصنيع ثم شراء القماش الناتج: يجمع هذا الأمر فاتورة البيع (خروج المواد فعلياً وقيدها على حساب الجهة)
 * وفاتورة الشراء (دخول الناتج بسعر الشراء). الربط مرجعي ولا يولّد قيوداً ولا يغيّر التكلفة: تكلفة الناتج من فاتورة الشراء وحدها.
 */
export const ExternalSellBuy = () => {
  const [rows, setRows] = useState<SellBuyRow[]>([]); const [d, setD] = useState<SellBuyDetail | null>(null);
  const [err, setErr] = useState(''); const [ok, setOk] = useState('');
  const [suppliers, setSuppliers] = useState<ApiSupplier[]>([]); const [sid, setSid] = useState(''); const [kind, setKind] = useState('CIRCULAR'); const [notes, setNotes] = useState('');
  const [salesNo, setSalesNo] = useState(''); const [buyNo, setBuyNo] = useState('');
  const load = useCallback(async () => { try { setRows(await listSellBuy()); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر التحميل'); } }, []);
  useLiveRefresh(['external', 'purchases'], () => void load());
  useEffect(() => { void load(); void listSuppliers({ status: 'active' }).then((r) => setSuppliers(r.data)).catch(() => undefined); }, [load]);
  const open = async (id: string) => { try { setD(await getSellBuy(id)); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر الفتح'); } };
  const run = async (fn: () => Promise<void>, msg: string) => { setErr(''); setOk(''); try { await fn(); setOk(msg); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر التنفيذ'); } };
  const sel = 'rounded border p-1.5 text-sm';
  const diff = d ? d.totals.boughtQty - d.totals.soldQty : 0;
  return (
    <div className="mx-auto max-w-5xl space-y-4 p-4" dir="rtl">
      <h2 className="text-xl font-black">بيع المواد لجهة التصنيع ثم شراء الناتج</h2>
      <p className="text-xs text-slate-500">أنشئ أمراً ثم اربط به فاتورة البيع (بحسب رقمها) وفاتورة الشراء. لا يُنشئ الربط قيوداً ولا يضيف قيمة المواد المباعة إلى تكلفة الناتج؛ تكلفة الناتج تأتي من فاتورة الشراء.</p>
      {err && <div role="alert" className="rounded-lg bg-rose-50 p-2 text-sm font-bold text-rose-700">{err}</div>}
      {ok && <div role="status" className="rounded-lg bg-emerald-50 p-2 text-sm font-bold text-emerald-700">{ok}</div>}
      <section className="rounded-xl border bg-white p-3">
        <div className="flex flex-wrap items-center gap-2">
          <SmartPartySearch options={suppliers} selectedId={sid} onSelect={(id: string) => { setSid(id); }} placeholder={"— جهة التصنيع —"} className="min-w-[180px]" />
          <select className={sel} aria-label="نوع التصنيع" value={kind} onChange={(e) => setKind(e.target.value)}>{Object.entries(KINDS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
          <input className={`${sel} w-56`} placeholder="ملاحظات" value={notes} onChange={(e) => setNotes(e.target.value)} />
          <button type="button" disabled={!sid} className="rounded bg-indigo-700 px-3 py-1.5 text-sm font-bold text-white disabled:opacity-40"
            onClick={() => void run(async () => { const r = await createSellBuy({ supplierId: sid, processKind: kind, notes: notes.trim() || undefined }); setNotes(''); await load(); await open(r.id); }, 'أُنشئ الأمر')}>إنشاء أمر</button>
        </div>
      </section>
      <section className="rounded-xl border bg-white p-3">
        <h3 className="mb-2 font-black">الأوامر</h3>
        {!rows.length && <p className="text-sm text-slate-500">لا توجد أوامر.</p>}
        <div className="flex flex-wrap gap-2">{rows.map((r) => <button key={r.id} type="button" onClick={() => void open(r.id)} className={`rounded border px-3 py-1 text-sm ${d?.order.id === r.id ? 'bg-indigo-50 font-bold' : ''}`}>{r.order_no} — {r.supplier_name} ({r.sales_docs} بيع / {r.purchase_docs} شراء){r.status === 'CLOSED' ? ' — مغلق' : ''}</button>)}</div>
      </section>
      {d && (
        <section className="space-y-3 rounded-xl border bg-white p-3">
          <h3 className="font-black">{d.order.order_no} — {d.order.supplier_name} {d.order.process_kind ? `(${KINDS[d.order.process_kind] ?? d.order.process_kind})` : ''} {d.order.status === 'CLOSED' && <span className="text-xs text-slate-500">— مغلق</span>}</h3>
          {d.order.status === 'OPEN' && (
            <div className="flex flex-wrap items-center gap-2">
              <input className={`${sel} w-40`} placeholder="رقم فاتورة البيع" value={salesNo} onChange={(e) => setSalesNo(e.target.value)} />
              <button type="button" disabled={!salesNo.trim()} className="rounded border bg-white px-3 py-1 text-xs font-bold disabled:opacity-40" onClick={() => void run(async () => { await linkSellBuyDocApi(d.order.id, { docType: 'SALES', invoiceNo: salesNo.trim() }); setSalesNo(''); await open(d.order.id); await load(); }, 'رُبطت فاتورة البيع')}>ربط فاتورة بيع</button>
              <input className={`${sel} w-40`} placeholder="رقم فاتورة الشراء" value={buyNo} onChange={(e) => setBuyNo(e.target.value)} />
              <button type="button" disabled={!buyNo.trim()} className="rounded border bg-white px-3 py-1 text-xs font-bold disabled:opacity-40" onClick={() => void run(async () => { await linkSellBuyDocApi(d.order.id, { docType: 'PURCHASE', invoiceNo: buyNo.trim() }); setBuyNo(''); await open(d.order.id); await load(); }, 'رُبطت فاتورة الشراء')}>ربط فاتورة شراء</button>
              <button type="button" className="rounded border border-rose-300 bg-white px-3 py-1 text-xs font-bold text-rose-700" onClick={() => void run(async () => { await closeSellBuyApi(d.order.id); await open(d.order.id); await load(); }, 'أُغلق الأمر')}>إغلاق الأمر</button>
            </div>
          )}
          <table className="w-full text-sm"><thead><tr className="border-b text-right text-slate-500"><th>النوع</th><th>الفاتورة</th><th>التاريخ</th><th>الطرف</th><th>الإجمالي</th><th /></tr></thead>
            <tbody>{d.docs.map((x) => <tr key={x.id} className="border-b"><td>{x.doc_type === 'SALES' ? 'بيع مواد' : 'شراء ناتج'}</td><td className="font-mono">{x.invoice_no}{x.document_status === 'VOIDED' && <span className="text-rose-700"> (ملغاة)</span>}</td><td>{fmtDate(x.invoice_date)}</td><td>{x.customer_name ?? d.order.supplier_name}</td><td className="font-mono">{nf(x.total_amount)} {x.currency_code}</td>
              <td>{d.order.status === 'OPEN' && <button type="button" className="text-xs text-rose-700" onClick={() => void run(async () => { await unlinkSellBuyDocApi(d.order.id, x.id); await open(d.order.id); await load(); }, 'فُكّ الربط')}>فك الربط</button>}</td></tr>)}</tbody></table>
          <div className="grid gap-3 md:grid-cols-2">
            <div><div className="mb-1 font-bold">المواد المباعة</div>{d.sold.map((x, i) => <div key={i} className="text-sm">{x.name}{x.is_yarn ? ' (خيط)' : ''}: <b className="font-mono">{nf(x.qty, 3)}</b> {x.unit} — {nf(x.amount)}</div>)}<div className="mt-1 text-sm font-black">الإجمالي: {nf(d.totals.soldQty, 3)} — {nf(d.totals.soldAmount)}</div></div>
            <div><div className="mb-1 font-bold">الناتج المشترى</div>{d.bought.map((x, i) => <div key={i} className="text-sm">{x.name}: <b className="font-mono">{nf(x.qty, 3)}</b> {x.unit} — {nf(x.amount)}</div>)}<div className="mt-1 text-sm font-black">الإجمالي: {nf(d.totals.boughtQty, 3)} — {nf(d.totals.boughtAmount)}</div></div>
          </div>
          <p className="text-xs text-slate-500">فرق الكميات (مشترى − مباع) للمراجعة فقط: {nf(diff, 3)} — قد يكون طبيعياً لاختلاف الوحدات (كيلو خيط ↔ متر قماش).</p>
        </section>
      )}
    </div>
  );
};
