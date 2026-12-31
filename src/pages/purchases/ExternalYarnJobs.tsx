import { SmartPartySearch } from '../../components/SmartPartySearch';
import { useCallback, useEffect, useState } from 'react';
import { pickList, useFreshPickLists } from '../../lib/pickLists';
import {
  createYarnJobApi, getYarnJobApi, listSupplierServicesApi, listYarnJobsApi, PROCESS_LABEL, receiveYarnJobApi,
  type SupplierServiceLink, type YarnJobDetail, type YarnJobRow, type YarnProcessKind, type YarnReceiveLine,
} from '../../lib/api/externalMfgApi';
import { listSuppliers, type ApiSupplier } from '../../lib/api/suppliersApi';
import { listWarehouses, type ApiWarehouse } from '../../lib/api/warehousesApi';
import { listYarnLots, type YarnLotDto } from '../../lib/api/yarnLotsApi';
import { listFabricItems, type ApiFabricItem } from '../../lib/api/fabricItemsApi';

const nf = (n: number | null | undefined, d = 2) => (n == null ? '—' : Number(n).toLocaleString('en-US', { maximumFractionDigits: d }));
const num = (v: string) => (v.trim() === '' ? 0 : Number(v));

/** اختيار خامة بالبحث النصي (اسم/كود). */
const ItemPick = ({ value, onPick }: { value: { id: string; name: string } | null; onPick: (i: { id: string; name: string } | null) => void }) => {
  const [q, setQ] = useState(''); const [hits, setHits] = useState<ApiFabricItem[]>([]);
  useEffect(() => {
    if (value || q.trim().length < 2) { setHits([]); return; }
    const h = setTimeout(() => { void listFabricItems({ search: q.trim(), status: 'active', pageSize: 12 }).then((r) => setHits(r.data)).catch(() => setHits([])); }, 250);
    return () => clearTimeout(h);
  }, [q, value]);
  return (
    <div className="relative">
      <input className="w-52 rounded border p-1 text-sm" placeholder="ابحث عن الخامة الناتجة" value={value ? value.name : q} onChange={(e) => { onPick(null); setQ(e.target.value); }} />
      {hits.length > 0 && (
        <ul className="absolute z-30 mt-1 max-h-48 w-64 overflow-auto rounded border bg-white text-sm shadow">
          {hits.map((h) => <li key={h.id} className="cursor-pointer px-2 py-1 hover:bg-blue-50" onMouseDown={() => { onPick({ id: h.id, name: h.name }); setHits([]); }}>{h.name} <span className="text-xs text-slate-400">{h.supplier_code || h.internal_code}</span></li>)}
        </ul>
      )}
    </div>
  );
};

type NewLine = { item: { id: string; name: string } | null; colorName: string; colorCode: string; qty: string; weightKg: string; widthCm: string; gsm: string };
const emptyLine = (): NewLine => ({ item: null, colorName: '', colorCode: '', qty: '', weightKg: '', widthCm: '', gsm: '' });

/**
 * مصنعية النسيج والدائري: إرسال خيوط من اللوتات القائمة لجهة تصنيع، ثم استلام قماش ناتج (باسم/كود/لون مختلف) على دفعات،
 * مع تسجيل الخيط المستهلك فعلاً والراجع والهدر. تكلفة الناتج = قيمة الخيط المستهلك؛ والأجرة تُضاف مرة واحدة من فاتورة الخدمات.
 */
export const ExternalYarnJobs = () => {
  const [jobs, setJobs] = useState<YarnJobRow[]>([]);
  const [detail, setDetail] = useState<YarnJobDetail | null>(null);
  const [err, setErr] = useState(''); const [ok, setOk] = useState(''); const [busy, setBusy] = useState(false);
  const [suppliers, setSuppliers] = useState<ApiSupplier[]>([]); const [whs, setWhs] = useState<ApiWarehouse[]>([]);
  // إرسالية جديدة
  const [supplierId, setSupplierId] = useState(''); const [svcs, setSvcs] = useState<SupplierServiceLink[]>([]); const [svcSel, setSvcSel] = useState<Set<string>>(new Set());
  const [kind, setKind] = useState<YarnProcessKind>('CIRCULAR'); const [unit, setUnit] = useState<'M' | 'KG'>('M'); const [notes, setNotes] = useState('');
  const [lotQ, setLotQ] = useState(''); const [lotHits, setLotHits] = useState<YarnLotDto[]>([]); const [issues, setIssues] = useState<Array<{ lot: YarnLotDto; kg: string }>>([]);
  // استلام
  const [rcptNo, setRcptNo] = useState(''); const [wh, setWh] = useState('');
  const [yarnIn, setYarnIn] = useState<Record<string, { c: string; r: string; w: string }>>({}); const [lines, setLines] = useState<NewLine[]>([emptyLine()]);

  const loadJobs = useCallback(async () => { try { setJobs(await listYarnJobsApi()); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر التحميل'); } }, []);
  useEffect(() => { void loadJobs(); void listSuppliers({ status: 'active', isProcessingParty: true }).then((r) => setSuppliers(r.data)).catch(() => undefined); void listWarehouses({ status: 'active' }).then(setWhs).catch(() => undefined); }, [loadJobs]);
  useFreshPickLists(['inventory', 'suppliers'], [
    pickList({ rows: suppliers, load: async () => (await listSuppliers({ status: 'active', isProcessingParty: true })).data, apply: setSuppliers, selected: [supplierId] }),
    pickList({ rows: whs, load: () => listWarehouses({ status: 'active' }), apply: setWhs, selected: [wh] }),
  ]);
  useEffect(() => { if (!supplierId) { setSvcs([]); return; } void listSupplierServicesApi(supplierId, true).then((r) => setSvcs(r.filter((s) => s.domain !== 'YARN'))).catch(() => setSvcs([])); setSvcSel(new Set()); }, [supplierId]);
  useEffect(() => {
    if (lotQ.trim().length < 1) { setLotHits([]); return; }
    const h = setTimeout(() => { void listYarnLots({ search: lotQ.trim(), onlyAvailable: true, pageSize: 10 }).then((r) => setLotHits(r.data)).catch(() => setLotHits([])); }, 250);
    return () => clearTimeout(h);
  }, [lotQ]);
  const open = async (id: string) => { setErr(''); try { const d = await getYarnJobApi(id); setDetail(d); setYarnIn({}); setLines([emptyLine()]); setRcptNo(''); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر الفتح'); } };
  const run = async (fn: () => Promise<void>) => { setBusy(true); setErr(''); setOk(''); try { await fn(); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر التنفيذ'); } finally { setBusy(false); } };

  const create = () => run(async () => {
    const r = await createYarnJobApi({ requestKey: crypto.randomUUID(), supplierId, processKind: kind, qtyUnit: unit, serviceIds: [...svcSel], notes: notes.trim() || undefined, issues: issues.map((i) => ({ lotId: i.lot.id, weightKg: num(i.kg) })) });
    setOk(`أُنشئت المهمة ${r.jobNo} وخرج الخيط من اللوتات`); setIssues([]); setNotes(''); await loadJobs(); await open(r.jobId);
  });
  const receive = () => run(async () => {
    if (!detail) return;
    const kgJob = detail.job.qty_unit === 'KG';
    const outLines: YarnReceiveLine[] = lines.filter((l) => l.item && num(l.qty) > 0).map((l) => ({
      itemId: l.item!.id, lengthM: num(l.qty), entryBasis: kgJob ? 'WEIGHT' : 'LENGTH', colorName: l.colorName.trim() || undefined, colorCode: l.colorCode.trim() || undefined,
      widthCm: num(l.widthCm) || null, gsm: num(l.gsm) || null,
      ...(!kgJob && num(l.weightKg) > 0 ? { weightKg: num(l.weightKg) } : {}),
    }));
    const yarn = detail.dispatches.map((d) => ({ dispatchId: d.id, consumedKg: num(yarnIn[d.id]?.c ?? ''), returnedKg: num(yarnIn[d.id]?.r ?? ''), wasteKg: num(yarnIn[d.id]?.w ?? '') })).filter((y) => y.consumedKg + y.returnedKg + y.wasteKg > 0);
    const r = await receiveYarnJobApi(detail.job.id, { requestId: crypto.randomUUID(), supplierReceiptNo: rcptNo.trim(), destinationWarehouseId: wh, yarn, lines: outLines });
    setOk(`سُجّلت الدفعة: ${r.rollIds.length} توب${r.unitCost != null ? ` — تكلفة الوحدة من الخيط ${nf(r.unitCost, 4)} ${r.costCurrency}` : ''}`);
    await loadJobs(); await open(detail.job.id);
  });

  const sel = 'rounded border p-1.5 text-sm';
  return (
    <div className="mx-auto max-w-6xl space-y-4 p-4" dir="rtl">
      <h2 className="text-xl font-black">مصنعية النسيج والدائري (إرسال خيوط واستلام قماش)</h2>
      <p className="text-xs text-slate-500">يُرسل الخيط من اللوتات الموجودة، ويُستلم القماش على دفعات باسم وكود ولون مختلفين. تُسجَّل كمية الخيط المستهلكة فعلاً والراجعة والهدر دون نسبة ثابتة. تكلفة القماش = قيمة الخيط المستهلك، وأجرة التصنيع تُضاف مرة واحدة من فاتورة الخدمات.</p>
      {err && <div role="alert" className="rounded-lg bg-rose-50 p-2 text-sm font-bold text-rose-700">{err}</div>}
      {ok && <div role="status" className="rounded-lg bg-emerald-50 p-2 text-sm font-bold text-emerald-700">{ok}</div>}

      <section className="rounded-xl border bg-white p-3">
        <h3 className="mb-2 font-black">إرسالية جديدة</h3>
        <div className="flex flex-wrap items-center gap-2">
          <SmartPartySearch options={suppliers} selectedId={supplierId} onSelect={(id: string) => { setSupplierId(id); }} placeholder={"— جهة التصنيع —"} className="min-w-[180px]" />
          <select className={sel} aria-label="نوع التصنيع" value={kind} onChange={(e) => setKind(e.target.value as YarnProcessKind)}>{(Object.keys(PROCESS_LABEL) as YarnProcessKind[]).map((k) => <option key={k} value={k}>{PROCESS_LABEL[k]}</option>)}</select>
          <select className={sel} aria-label="وحدة الناتج" value={unit} onChange={(e) => setUnit(e.target.value as 'M' | 'KG')}><option value="M">الناتج بالمتر</option><option value="KG">الناتج بالكيلو (دائري)</option></select>
          <input className={`${sel} w-56`} placeholder="ملاحظات" value={notes} onChange={(e) => setNotes(e.target.value)} />
        </div>
        {supplierId && (
          <div className="mt-2 flex flex-wrap gap-3 text-sm">
            {svcs.length === 0 && <span className="text-amber-700">لا خدمات مرتبطة بهذه الجهة؛ أضفها من «دليل الخدمات» (مثل: تدوير دائري، نسيج).</span>}
            {svcs.map((s) => <label key={s.service_id}><input type="checkbox" checked={svcSel.has(s.service_id)} onChange={() => setSvcSel((p) => { const n = new Set(p); if (n.has(s.service_id)) n.delete(s.service_id); else n.add(s.service_id); return n; })} /> {s.name}</label>)}
          </div>
        )}
        <div className="mt-3">
          <input className={`${sel} w-72`} placeholder="ابحث عن لوت خيط (باركود/رقم/خامة) لإضافته" value={lotQ} onChange={(e) => setLotQ(e.target.value)} />
          {lotHits.length > 0 && (
            <ul className="mt-1 max-h-44 w-[28rem] overflow-auto rounded border bg-white text-sm shadow">
              {lotHits.map((l) => <li key={l.id} className="cursor-pointer px-2 py-1 hover:bg-blue-50" onClick={() => { if (!issues.some((i) => i.lot.id === l.id)) setIssues((p) => [...p, { lot: l, kg: '' }]); setLotQ(''); setLotHits([]); }}>
                <b>{l.item_name}</b> <span className="font-mono text-xs">{l.barcode}</span> — متاح {nf(Number(l.weight_kg), 3)} كغ {l.owner_type === 'CUSTOMER' ? '(خيط عميل)' : ''}</li>)}
            </ul>
          )}
          {issues.length > 0 && (
            <table className="mt-2 w-full text-sm"><thead><tr className="text-right text-slate-500"><th>اللوت</th><th>المتاح كغ</th><th>المُرسَل كغ</th><th /></tr></thead>
              <tbody>{issues.map((i) => <tr key={i.lot.id} className="border-t"><td>{i.lot.item_name} <span className="font-mono text-xs">{i.lot.barcode}</span></td><td className="font-mono">{nf(Number(i.lot.weight_kg), 3)}</td>
                <td><input type="number" min="0" step="0.001" className="w-28 rounded border p-1 font-mono" value={i.kg} onChange={(e) => setIssues((p) => p.map((x) => (x.lot.id === i.lot.id ? { ...x, kg: e.target.value } : x)))} /></td>
                <td><button type="button" className="text-xs text-rose-700" onClick={() => setIssues((p) => p.filter((x) => x.lot.id !== i.lot.id))}>إزالة</button></td></tr>)}</tbody></table>
          )}
        </div>
        <button type="button" disabled={busy || !supplierId || !svcSel.size || !issues.length || issues.some((i) => !(num(i.kg) > 0 && num(i.kg) <= Number(i.lot.weight_kg)))}
          className="mt-3 rounded bg-indigo-700 px-4 py-1.5 text-sm font-bold text-white disabled:opacity-40" onClick={() => void create()}>إنشاء وإرسال الخيط</button>
      </section>

      <section className="rounded-xl border bg-white p-3">
        <h3 className="mb-2 font-black">المهام</h3>
        {!jobs.length && <p className="text-sm text-slate-500">لا توجد مهام نسيج/دائري بعد.</p>}
        <div className="flex flex-wrap gap-2">
          {jobs.map((j) => <button key={j.id} type="button" onClick={() => void open(j.id)} className={`rounded border px-3 py-1 text-sm ${detail?.job.id === j.id ? 'bg-indigo-50 font-bold' : 'bg-white'}`}>{j.job_no} — {j.supplier_name} {j.process_kind ? `(${PROCESS_LABEL[j.process_kind]})` : ''} · متبقٍ {nf(j.remaining_kg, 3)} كغ</button>)}
        </div>
      </section>

      {detail && (
        <section className="space-y-3 rounded-xl border bg-white p-3">
          <h3 className="font-black">{detail.job.job_no} — {detail.job.supplier_name} <span className="text-xs font-normal text-slate-500">({detail.job.qty_unit === 'KG' ? 'الناتج بالكيلو' : 'الناتج بالمتر'})</span></h3>
          <table className="w-full text-sm">
            <thead><tr className="border-b text-right text-slate-500"><th>لوت الخيط</th><th>مُرسَل</th><th>مستهلك</th><th>راجع</th><th>هدر</th><th>متبقٍ لدى المصنّع</th><th>استهلاك الآن</th><th>راجع الآن</th><th>هدر الآن</th></tr></thead>
            <tbody>{detail.dispatches.map((d) => { const y = yarnIn[d.id] ?? { c: '', r: '', w: '' }; const set = (p: Partial<typeof y>) => setYarnIn((s) => ({ ...s, [d.id]: { ...y, ...p } }));
              return <tr key={d.id} className="border-b"><td>{d.item_name} <span className="font-mono text-xs">{d.barcode}</span></td><td className="font-mono">{nf(d.dispatched_kg, 3)}</td><td className="font-mono">{nf(d.consumed_kg, 3)}</td><td className="font-mono">{nf(d.returned_kg, 3)}</td><td className="font-mono">{nf(d.waste_kg, 3)}</td><td className="font-mono font-bold">{nf(d.remaining_kg, 3)}</td>
                {(['c', 'r', 'w'] as const).map((k) => <td key={k}><input type="number" min="0" step="0.001" aria-label={k === 'c' ? 'مستهلك' : k === 'r' ? 'راجع' : 'هدر'} className="w-20 rounded border p-1 font-mono" value={y[k]} onChange={(e) => set({ [k]: e.target.value })} /></td>)}</tr>; })}</tbody>
          </table>
          <div>
            <div className="mb-1 text-sm font-bold">القماش الناتج في هذه الدفعة (اختياري: يمكن تسجيل الخيط فقط)</div>
            {lines.map((l, i) => (
              <div key={i} className="mb-1 flex flex-wrap items-center gap-2">
                <ItemPick value={l.item} onPick={(it) => setLines((p) => p.map((x, j) => (j === i ? { ...x, item: it } : x)))} />
                <input className="w-28 rounded border p-1 text-sm" placeholder="اسم اللون" value={l.colorName} onChange={(e) => setLines((p) => p.map((x, j) => (j === i ? { ...x, colorName: e.target.value } : x)))} />
                <input className="w-24 rounded border p-1 text-sm" placeholder="كود اللون" value={l.colorCode} onChange={(e) => setLines((p) => p.map((x, j) => (j === i ? { ...x, colorCode: e.target.value } : x)))} />
                <input type="number" min="0" step="0.001" className="w-28 rounded border p-1 font-mono text-sm" placeholder={detail.job.qty_unit === 'KG' ? 'الوزن كغ' : 'الطول م'} value={l.qty} onChange={(e) => setLines((p) => p.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x)))} />
                {detail.job.qty_unit !== 'KG' && <input type="number" min="0" step="0.001" className="w-28 rounded border p-1 font-mono text-sm" placeholder="الوزن الفعلي كغ" value={l.weightKg} onChange={(e) => setLines((p) => p.map((x, j) => (j === i ? { ...x, weightKg: e.target.value } : x)))} />}
                <input type="number" min="0" className="w-20 rounded border p-1 font-mono text-sm" placeholder="العرض سم" value={l.widthCm} onChange={(e) => setLines((p) => p.map((x, j) => (j === i ? { ...x, widthCm: e.target.value } : x)))} />
                <input type="number" min="0" className="w-20 rounded border p-1 font-mono text-sm" placeholder="GSM" value={l.gsm} onChange={(e) => setLines((p) => p.map((x, j) => (j === i ? { ...x, gsm: e.target.value } : x)))} />
                <button type="button" className="text-xs text-rose-700" onClick={() => setLines((p) => (p.length > 1 ? p.filter((_, j) => j !== i) : [emptyLine()]))}>إزالة</button>
              </div>
            ))}
            <button type="button" className="text-xs font-bold text-indigo-700" onClick={() => setLines((p) => [...p, emptyLine()])}>+ توب آخر</button>
            <div className="mt-1 text-xs text-slate-600">المجموع: {nf(lines.reduce((a, l) => a + num(l.qty), 0), 3)} {detail.job.qty_unit === 'KG' ? 'كغ' : 'م'} — {lines.filter((l) => l.item && num(l.qty) > 0).length} توب</div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <input className={`${sel} w-44`} placeholder="رقم ورقة المصنّع" value={rcptNo} onChange={(e) => setRcptNo(e.target.value)} />
            <select className={sel} aria-label="مستودع الاستلام" value={wh} onChange={(e) => setWh(e.target.value)}><option value="">— مستودع الاستلام —</option>{whs.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}</select>
            <button type="button" disabled={busy || !rcptNo.trim() || !wh} className="rounded bg-emerald-700 px-4 py-1.5 text-sm font-bold text-white disabled:opacity-40" onClick={() => void receive()}>تسجيل دفعة استلام</button>
          </div>
          {detail.batches.length > 0 && (
            <table className="w-full text-sm"><thead><tr className="border-b text-right text-slate-500"><th>الدفعة</th><th>ورقة المصنّع</th><th>أتواب</th><th>الكمية</th><th>كلفة الخيط المحمّلة</th></tr></thead>
              <tbody>{detail.batches.map((b, i) => <tr key={b.id} className="border-b"><td>{i + 1}</td><td>{b.dye_paper_no}</td><td>{b.rolls}</td><td className="font-mono">{nf(b.qty, 3)}</td><td className="font-mono">{b.yarn_cost == null ? '—' : `${nf(b.yarn_cost, 2)} ${b.cost_currency ?? ''}`}</td></tr>)}</tbody></table>
          )}
        </section>
      )}
    </div>
  );
};
