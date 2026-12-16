import { useCallback, useEffect, useState } from 'react';
import { useLiveRefresh } from '../../lib/liveSync';
import {
  DISPOSITION_LABEL, decideCompensationApi, getJobRollsApi, listCompensationRollsApi, releaseCompensationHoldApi, listCompensationsApi, lookupJobApi, proposeCompensationApi, suggestCompensationApi,
  type CompensationRoll, type CompensationRow, type Disposition, type JobMeta, type JobRoll,
} from '../../lib/api/externalMfgApi';

const nf = (n: number) => Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 });
const ST: Record<string, string> = { PROPOSED: 'بانتظار الاعتماد', APPROVED: 'معتمد (مخصوم من مستحقات الجهة)', REJECTED: 'مرفوض', CANCELLED: 'ملغى' };

/** تحميل جهة المصنعية قيمة قماش تالف: المبلغ يدوي بالكامل (تكلفة أو قيمة متفق عليها)، ولا قيد إلا بعد اعتماد المحاسب/المدير. */
export const ExternalCompensations = () => {
  const [rows, setRows] = useState<CompensationRow[]>([]); const [err, setErr] = useState(''); const [ok, setOk] = useState('');
  const [jobNo, setJobNo] = useState(''); const [job, setJob] = useState<JobMeta | null>(null); const [rolls, setRolls] = useState<JobRoll[]>([]); const [pick, setPick] = useState<Set<string>>(new Set());
  const [basis, setBasis] = useState<'COST' | 'AGREED'>('COST'); const [coverage, setCoverage] = useState<'FULL' | 'PARTIAL'>('FULL');
  const [amount, setAmount] = useState(''); const [cur, setCur] = useState('USD'); const [reason, setReason] = useState(''); const [hint, setHint] = useState('');
  const [appr, setAppr] = useState<{ id: string; rolls: CompensationRoll[]; sel: Record<string, Disposition> } | null>(null);
  const load = useCallback(async () => { try { setRows(await listCompensationsApi()); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر التحميل'); } }, []);
  useLiveRefresh(['external'], () => void load());
  useEffect(() => { void load(); }, [load]);
  const run = async (fn: () => Promise<void>, msg: string) => { setErr(''); setOk(''); try { await fn(); setOk(msg); } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّر التنفيذ'); } };
  const find = () => run(async () => { const j = await lookupJobApi(jobNo.trim()); const r = await getJobRollsApi(j.id); setJob(r.job); setRolls(r.rolls); setPick(new Set()); setHint(''); }, 'تم تحميل أتواب الإرسالية');
  const toggle = (id: string) => setPick((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const suggest = () => run(async () => {
    if (!job) return; const s = await suggestCompensationApi(job.id, [...pick]);
    setHint(s.byCurrency.map((b) => `${nf(b.amount)} ${b.currency}`).join(' + ') + (s.rollsWithoutCost ? ` (${s.rollsWithoutCost} توب بلا تكلفة)` : ''));
    if (s.byCurrency.length === 1) { setCur(s.byCurrency[0].currency); if (basis === 'COST') setAmount(String(s.byCurrency[0].amount)); }
  }, 'الاقتراح للعرض فقط؛ عدّل المبلغ كما تشاء');
  const sel = 'rounded border p-1.5 text-sm';
  return (
    <div className="mx-auto max-w-5xl space-y-4 p-4" dir="rtl">
      <h2 className="text-xl font-black">تحميل جهة المصنعية قيمة قماش تالف</h2>
      <p className="text-xs text-slate-500">لا يُحتسب أي تعويض تلقائياً. تُدخل المبلغ بنفسك (بقيمة التكلفة أو بقيمة متفق عليها)، ويُخصم من مستحقات الجهة بعد اعتماد المحاسب/المدير. حالة الأتواب وتكلفتها لا تتغيّر.</p>
      {err && <div role="alert" className="rounded-lg bg-rose-50 p-2 text-sm font-bold text-rose-700">{err}</div>}
      {ok && <div role="status" className="rounded-lg bg-emerald-50 p-2 text-sm font-bold text-emerald-700">{ok}</div>}
      <section className="space-y-3 rounded-xl border bg-white p-3">
        <div className="flex gap-2"><input className={`${sel} w-56`} placeholder="رقم الإرسالية الأصلية" value={jobNo} onChange={(e) => setJobNo(e.target.value)} />
          <button type="button" disabled={!jobNo.trim()} className="rounded bg-slate-800 px-3 py-1.5 text-sm font-bold text-white disabled:opacity-40" onClick={() => void find()}>بحث</button></div>
        {job && <>
          <div className="text-sm font-bold">الجهة: {job.supplier_name} — الإرسالية {job.job_no}</div>
          <div className="grid max-h-56 gap-1 overflow-auto sm:grid-cols-2">{rolls.map((r) => <label key={r.id} className="flex items-center gap-2 rounded border px-2 py-1 text-xs"><input type="checkbox" checked={pick.has(r.id)} onChange={() => toggle(r.id)} /><span className="font-mono font-bold">{r.barcode}</span><span>{r.item_name}</span><span className="font-mono text-slate-500">{nf(r.length_m)} م</span>{r.unit_cost != null && <span className="text-slate-500">{nf(r.unit_cost)} {r.currency_code}</span>}</label>)}</div>
          <div className="flex flex-wrap items-center gap-2">
            <select className={sel} value={basis} onChange={(e) => setBasis(e.target.value as 'COST' | 'AGREED')}><option value="COST">بقيمة التكلفة</option><option value="AGREED">بقيمة متفق عليها</option></select>
            <select className={sel} value={coverage} onChange={(e) => setCoverage(e.target.value as 'FULL' | 'PARTIAL')}><option value="FULL">تحميل كلي</option><option value="PARTIAL">تحميل جزئي</option></select>
            <input className={`${sel} w-32`} type="number" min="0" step="0.01" placeholder="المبلغ" value={amount} onChange={(e) => setAmount(e.target.value)} />
            <input className={`${sel} w-20`} maxLength={3} value={cur} onChange={(e) => setCur(e.target.value.toUpperCase())} aria-label="العملة" />
            <button type="button" disabled={!pick.size} className="rounded border px-2 py-1 text-xs font-bold disabled:opacity-40" onClick={() => void suggest()}>اقتراح بقيمة التكلفة</button>
            {hint && <span className="text-xs font-bold text-indigo-700">المقترح: {hint}</span>}
          </div>
          <textarea className="w-full rounded border p-2 text-sm" rows={2} placeholder="السبب / الاتفاق مع الجهة (مطلوب)" value={reason} onChange={(e) => setReason(e.target.value)} />
          <button type="button" disabled={!pick.size || !(Number(amount) > 0) || cur.length !== 3 || reason.trim().length < 3} className="rounded bg-rose-700 px-3 py-1.5 text-sm font-bold text-white disabled:opacity-40"
            onClick={() => void run(async () => { await proposeCompensationApi({ jobId: job.id, rollIds: [...pick], basis, coverage, amount: Number(amount), currencyCode: cur, reason: reason.trim() }); setReason(''); setAmount(''); setPick(new Set()); await load(); }, 'سُجّل الطلب بانتظار الاعتماد')}>تسجيل طلب تعويض</button>
        </>}
      </section>
      {appr && (
        <section className="space-y-2 rounded-xl border-2 border-emerald-300 bg-emerald-50/50 p-3">
          <h3 className="font-black">مصير الأتواب عند الاعتماد (مستقل عن مبلغ التعويض)</h3>
          {appr.rolls.map((r) => <div key={r.id} className="flex flex-wrap items-center gap-2 text-xs"><span className="w-24 font-mono font-bold">{r.barcode}</span><span className="text-slate-500">{r.status}</span>
            <select className={sel} aria-label={`مصير ${r.barcode}`} value={appr.sel[r.id] ?? 'KEEP'} onChange={(e) => setAppr({ ...appr, sel: { ...appr.sel, [r.id]: e.target.value as Disposition } })}>{(Object.keys(DISPOSITION_LABEL) as Disposition[]).map((d) => <option key={d} value={d}>{DISPOSITION_LABEL[d]}</option>)}</select></div>)}
          <div className="flex gap-2"><button type="button" className="rounded bg-emerald-700 px-3 py-1 text-sm font-bold text-white" onClick={() => void run(async () => { await decideCompensationApi(appr.id, 'approve', '', appr.sel); setAppr(null); await load(); }, 'اعتُمد وقُيّد على حساب الجهة')}>تأكيد الاعتماد</button>
            <button type="button" className="rounded border px-3 py-1 text-sm" onClick={() => setAppr(null)}>رجوع</button></div>
        </section>
      )}
      <section className="rounded-xl border bg-white p-3">
        <table className="w-full text-xs"><thead><tr className="text-right text-slate-500"><th>الرقم</th><th>الجهة</th><th>الإرسالية</th><th>الأتواب</th><th>المبلغ</th><th>الحالة</th><th /></tr></thead>
          <tbody>{rows.map((c) => <tr key={c.id} className="border-t"><td className="font-mono">{c.comp_no}</td><td>{c.supplier_name}</td><td className="font-mono">{c.job_no}</td><td title={c.barcodes ?? ''}>{c.rolls}</td><td className="font-mono font-bold">{nf(c.amount)} {c.currency_code}</td><td>{ST[c.status]}</td>
            <td className="space-x-1 space-x-reverse">{c.status === 'PROPOSED' && <>
              <button type="button" className="rounded bg-emerald-700 px-2 py-0.5 font-bold text-white" onClick={() => void run(async () => { setAppr({ id: c.id, rolls: await listCompensationRollsApi(c.id), sel: {} }); }, 'اختر مصير كل توب ثم أكّد الاعتماد')}>اعتماد…</button>
              <button type="button" className="rounded bg-slate-600 px-2 py-0.5 font-bold text-white" onClick={() => { const n = window.prompt('سبب الرفض'); if (n) void run(async () => { await decideCompensationApi(c.id, 'reject', n); await load(); }, 'رُفض'); }}>رفض</button></>}
              {c.status === 'APPROVED' && <button type="button" className="rounded border px-2 py-0.5 font-bold" onClick={() => { const n = window.prompt('نتيجة الفحص / سبب فك الحجز'); if (n) void run(async () => { const r = await releaseCompensationHoldApi(c.id, n); await load(); setOk(`فُكّ حجز ${r.released} توب`); }, 'تمت المعالجة'); }}>فك حجز الفحص</button>}
              {(c.status === 'PROPOSED' || c.status === 'APPROVED') && <button type="button" className="rounded border px-2 py-0.5 font-bold" onClick={() => { const n = window.prompt('سبب الإلغاء' + (c.status === 'APPROVED' ? ' (سيُسجَّل قيد عكسي)' : '')); if (n) void run(async () => { await decideCompensationApi(c.id, 'cancel', n); await load(); }, 'أُلغي'); }}>إلغاء</button>}</td></tr>)}</tbody></table>
        {!rows.length && <p className="p-2 text-xs text-slate-500">لا طلبات تعويض.</p>}
      </section>
    </div>
  );
};
