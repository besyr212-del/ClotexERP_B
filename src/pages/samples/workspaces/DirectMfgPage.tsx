import React, { useCallback, useEffect, useState } from 'react';
import { useLiveRefresh, useLiveRefreshUnlessEditing } from '../../../lib/liveSync';
import { Link } from 'react-router-dom';
import { X } from 'lucide-react';
import { fmtDate } from '../../../lib/dateFormat';
import { useToast } from '../../../components/NonBlockingToast';
import { listCustomers } from '../../../lib/api/customersApi';
import {
  DM_STATUS_AR, advanceDirectMfg, createDirectMfg, getDirectMfg, listDirectMfg, reasonActionDirectMfg, resubmitDirectMfg, resumeDirectMfg, setDirectMfgProgress, setDirectMfgSpec,
  type DmColor, type DmDetail, type DmRow,
} from '../../../lib/api/directMfgApi';

const inputCls = 'w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm';
const msg = (e: unknown) => (e instanceof Error ? e.message : 'تعذر التنفيذ');
const n3 = (n: number) => (Math.round(n * 1000) / 1000).toLocaleString('en-US');
const UNIT_AR: Record<string, string> = { meter: 'متر', yard: 'ياردة', kg: 'كجم' };
const tone = (s: string) => (s === 'READY_IN_STOCK' ? 'bg-emerald-100 text-emerald-700' : s === 'CANCELLED' ? 'bg-slate-200 text-slate-600' : s === 'ON_HOLD' || s === 'RETURNED_FOR_EDIT' ? 'bg-amber-100 text-amber-800' : 'bg-indigo-100 text-indigo-700');
const SPEC_FIELDS: Array<[string, string]> = [['composition', 'التركيب'], ['weave', 'النسيج'], ['gsm', 'الوزن (جم/م²)'], ['width', 'العرض (سم)'], ['yarns', 'الخيوط/النمر'], ['finishing', 'التجهيز المطلوب'], ['notes', 'ملاحظات فنية']];

const Modal: React.FC<{ title: string; onClose: () => void; children: React.ReactNode }> = ({ title, onClose, children }) => (
  <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-black/40 p-2 sm:p-6" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
    <div className="w-full max-w-2xl rounded-2xl bg-white p-4 shadow-xl" role="dialog">
      <div className="mb-3 flex items-center justify-between"><h3 className="text-base font-bold">{title}</h3><button type="button" onClick={onClose} aria-label="close"><X size={18} /></button></div>
      {children}
    </div>
  </div>
);

const CreateDialog: React.FC<{ onClose: () => void; onDone: () => void }> = ({ onClose, onDone }) => {
  const { showToast } = useToast();
  const [prospect, setProspect] = useState(''); const [customerId, setCustomerId] = useState<string | null>(null); const [found, setFound] = useState<Array<{ id: string; name: string }>>([]);
  const [material, setMaterial] = useState(''); const [total, setTotal] = useState(''); const [unit, setUnit] = useState<'meter' | 'yard' | 'kg'>('meter');
  const [colors, setColors] = useState<DmColor[]>([]); const [needsTech, setNeedsTech] = useState(true); const [needsFinishing, setNeedsFinishing] = useState(true);
  const [ready, setReady] = useState(''); const [desc, setDesc] = useState(''); const [busy, setBusy] = useState(false);
  const sum = colors.reduce((a, c) => a + (Number(c.qty) || 0), 0); const totalN = Number(total) || 0; const undist = Math.max(0, totalN - sum);
  useEffect(() => {
    if (prospect.trim().length < 2 || customerId) { setFound([]); return; }
    const t = setTimeout(() => { void listCustomers({ search: prospect.trim(), pageSize: 8 }).then((r) => setFound(r.data.map((c) => ({ id: String(c.id), name: String(c.name) })))).catch(() => setFound([])); }, 250);
    return () => clearTimeout(t);
  }, [prospect, customerId]);
  const submit = async () => {
    if (busy) return; setBusy(true);
    try {
      const r = await createDirectMfg({ customerId, prospectName: customerId ? null : prospect.trim(), materialName: material.trim(), description: desc || null, totalQty: totalN, unitType: unit,
        colors: colors.filter((c) => c.name.trim() && Number(c.qty) > 0).map((c) => ({ name: c.name.trim(), code: c.code?.trim() || undefined, qty: Number(c.qty) })), needsTech, needsFinishing, expectedReadyDate: ready || null });
      showToast({ type: 'success', message: `تم تسجيل ${r.orderNo}` }); onDone();
    } catch (e) { showToast({ type: 'error', message: msg(e) }); } finally { setBusy(false); }
  };
  return (
    <Modal title="طلبية تصنيع مباشر لخامة جديدة" onClose={onClose}>
      <p className="mb-2 rounded-lg bg-slate-50 p-2 text-xs text-slate-600">متابعة إدارية فقط: لا تُنشئ أمر إنتاج ولا تخصم خيوطاً ولا تُحدث المخزون أو الحسابات. لا تحتاج عينة أو كارتيلة أو كود خامة سابقاً.</p>
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="relative text-sm">العميل / العميل المحتمل
          <input data-testid="dm-customer" className={inputCls} value={prospect} onChange={(e) => { setProspect(e.target.value); setCustomerId(null); }} />
          {found.length > 0 && <ul className="absolute z-10 mt-1 max-h-40 w-full overflow-auto rounded-lg border bg-white shadow">{found.map((c) => <li key={c.id}><button type="button" className="w-full px-2 py-1 text-right text-sm hover:bg-slate-100" onClick={() => { setCustomerId(c.id); setProspect(c.name); setFound([]); }}>{c.name}</button></li>)}</ul>}
          {customerId && <span className="text-xs text-emerald-700">عميل مسجّل</span>}
        </label>
        <label className="text-sm">اسم الخامة الجديدة<input data-testid="dm-material" className={inputCls} value={material} onChange={(e) => setMaterial(e.target.value)} /></label>
        <label className="text-sm">الكمية الإجمالية<input data-testid="dm-total" type="number" min="0" className={inputCls} value={total} onChange={(e) => setTotal(e.target.value)} /></label>
        <label className="text-sm">الوحدة<select className={inputCls} value={unit} onChange={(e) => setUnit(e.target.value as 'meter' | 'yard' | 'kg')}>{Object.entries(UNIT_AR).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></label>
        <label className="text-sm">الجاهزية المتوقعة<input type="date" className={inputCls} value={ready} onChange={(e) => setReady(e.target.value)} /></label>
        <label className="text-sm sm:col-span-2">وصف / ملاحظات<textarea rows={2} className={inputCls} value={desc} onChange={(e) => setDesc(e.target.value)} /></label>
      </div>
      <div className="mt-3 flex flex-wrap gap-4 text-sm">
        <label className="flex items-center gap-1"><input type="checkbox" checked={needsTech} onChange={(e) => setNeedsTech(e.target.checked)} />تحتاج دراسة فنية</label>
        <label className="flex items-center gap-1"><input type="checkbox" checked={needsFinishing} onChange={(e) => setNeedsFinishing(e.target.checked)} />تحتاج تجهيزاً</label>
      </div>
      <div className="mt-3">
        <div className="mb-1 flex items-center justify-between text-sm font-semibold">الألوان (اختياري)<button type="button" className="rounded border px-2 py-0.5 text-xs" onClick={() => setColors([...colors, { name: '', code: '', qty: 0 }])}>+ لون</button></div>
        {colors.map((c, i) => (
          <div key={i} className="mb-1 grid grid-cols-[1fr_6rem_6rem_2rem] gap-1">
            <input placeholder="اللون" className={inputCls} value={c.name} onChange={(e) => setColors(colors.map((x, k) => (k === i ? { ...x, name: e.target.value } : x)))} />
            <input placeholder="الكود" className={inputCls} value={c.code ?? ''} onChange={(e) => setColors(colors.map((x, k) => (k === i ? { ...x, code: e.target.value } : x)))} />
            <input placeholder="الكمية" type="number" className={inputCls} value={c.qty || ''} onChange={(e) => setColors(colors.map((x, k) => (k === i ? { ...x, qty: Number(e.target.value) } : x)))} />
            <button type="button" aria-label="حذف" onClick={() => setColors(colors.filter((_, k) => k !== i))}><X size={14} /></button>
          </div>
        ))}
        <div className={`mt-1 rounded-lg p-2 text-sm ${sum > totalN ? 'bg-rose-50 text-rose-700' : 'bg-amber-50 text-amber-800'}`} data-testid="dm-undistributed">
          كمية غير موزعة على الألوان: <b>{n3(undist)}</b> {UNIT_AR[unit]} {sum > totalN && '— مجموع الألوان يتجاوز الإجمالي'}
        </div>
      </div>
      <div className="mt-3 flex justify-end gap-2">
        <button type="button" className="rounded-lg border px-3 py-1.5" onClick={onClose}>إلغاء</button>
        <button type="button" data-testid="dm-create" disabled={busy || !material.trim() || !prospect.trim() || totalN <= 0 || sum > totalN} className="rounded-lg bg-indigo-600 px-4 py-1.5 text-white disabled:opacity-50" onClick={() => void submit()}>تسجيل</button>
      </div>
    </Modal>
  );
};

const ReasonDialog: React.FC<{ title: string; onClose: () => void; onSubmit: (r: string) => Promise<void> }> = ({ title, onClose, onSubmit }) => {
  const [r, setR] = useState(''); const [busy, setBusy] = useState(false);
  return (
    <Modal title={title} onClose={onClose}>
      <label className="block text-sm">السبب (إلزامي)<textarea data-testid="dm-reason" rows={3} className={inputCls} value={r} onChange={(e) => setR(e.target.value)} /></label>
      <div className="mt-3 flex justify-end gap-2"><button type="button" className="rounded-lg border px-3 py-1.5" onClick={onClose}>إلغاء</button>
        <button type="button" data-testid="dm-reason-ok" disabled={busy || !r.trim()} className="rounded-lg bg-indigo-600 px-4 py-1.5 text-white disabled:opacity-50" onClick={async () => { setBusy(true); try { await onSubmit(r.trim()); } finally { setBusy(false); } }}>تأكيد</button></div>
    </Modal>
  );
};

const DetailDialog: React.FC<{ id: string; onClose: () => void; onChanged: () => void }> = ({ id, onClose, onChanged }) => {
  const { showToast } = useToast();
  const [d, setD] = useState<DmDetail | null>(null); const [reason, setReason] = useState<'hold' | 'cancel' | 'return' | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [spec, setSpec] = useState<Record<string, string>>({}); const [ready, setReady] = useState(''); const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    setLoadError(null);
    const x = await getDirectMfg(id);
    setD(x);
    setSpec(Object.fromEntries(Object.entries((x.order.spec as Record<string, unknown>) ?? {}).map(([k, v]) => [k, String(v ?? '')])));
    setReady(String(x.order.expectedReadyDate ?? x.order.expected_ready_date ?? '').slice(0, 10));
  }, [id]);
  useLiveRefreshUnlessEditing(['samples', 'production'], () => void load().catch(() => {}));
  useEffect(() => { void load().catch((e) => { const m = msg(e); setLoadError(m); showToast({ type: 'error', message: m }); }); }, [load, showToast]);
  const act = async (fn: () => Promise<unknown>, ok: string) => { if (busy) return; setBusy(true); try { await fn(); showToast({ type: 'success', message: ok }); await load(); onChanged(); } catch (e) { showToast({ type: 'error', message: msg(e) }); } finally { setBusy(false); } };
  if (loadError) return <Modal title="تعذر تحميل التفاصيل" onClose={onClose}><p className="text-sm text-rose-600">{loadError}</p></Modal>;
  if (!d) return <Modal title="تحميل…" onClose={onClose}><p className="text-sm text-slate-500">…</p></Modal>;
  const o = d.order as DmRow & Record<string, unknown>;
  const route = Array.isArray(o.route) ? (o.route as string[]) : [];
  const colors = Array.isArray(o.colors) ? (o.colors as DmColor[]) : [];
  const events = Array.isArray(d.events) ? d.events : [];
  const idx = route.indexOf(o.status); const next = idx >= 0 && idx < route.length - 1 ? route[idx + 1] : null;
  const closed = ['READY_IN_STOCK', 'CANCELLED'].includes(o.status);
  return (
    <Modal title={`${o.orderNo || o.order_no || ''} — ${o.materialName || o.material_name || ''}`} onClose={onClose}>
      <div className="mb-2 flex flex-wrap items-center gap-2 text-sm"><span className={`rounded-full px-2 py-0.5 text-xs ${tone(o.status)}`}>{DM_STATUS_AR[o.status] ?? o.status}</span><span>{o.customer || '—'}</span><span>{n3(Number(o.totalQty ?? o.total_qty ?? 0))} {UNIT_AR[o.unitType] ?? ''}</span>{o.statusReason && <span className="text-xs text-slate-500">السبب: {o.statusReason}</span>}</div>
      <ol className="mb-3 flex flex-wrap gap-1 text-xs" data-testid="dm-route">{route.map((s) => <li key={s} className={`rounded px-2 py-0.5 ${s === o.status ? 'bg-indigo-600 text-white' : route.indexOf(s) < idx ? 'bg-emerald-100 text-emerald-700' : 'bg-slate-100 text-slate-600'}`}>{DM_STATUS_AR[s] ?? s}</li>)}</ol>
      <div className="mb-3 rounded-lg border p-2 text-sm"><b>الألوان:</b> {colors.map((c) => `${c.name}${c.code ? ` (${c.code})` : ''}: ${n3(c.qty)}`).join('، ') || '—'}
        <div className="mt-1 rounded bg-amber-50 px-2 py-1 text-amber-800" data-testid="dm-detail-undistributed">كمية غير موزعة على الألوان: <b>{n3(o.undistributedQty ?? 0)}</b></div></div>
      <details className="mb-3 rounded-lg border p-2" open={o.status === 'AWAITING_TECH'}><summary className="cursor-pointer text-sm font-semibold">المواصفات الفنية</summary>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">{SPEC_FIELDS.map(([k, l]) => <label key={k} className="text-sm">{l}<input className={inputCls} value={spec[k] ?? ''} onChange={(e) => setSpec({ ...spec, [k]: e.target.value })} /></label>)}</div>
        <button type="button" className="mt-2 rounded border px-3 py-1 text-sm" disabled={busy} onClick={() => void act(() => setDirectMfgSpec(id, spec), 'حُفظت المواصفات')}>حفظ المواصفات</button></details>
      {!closed && <div className="mb-3 flex items-end gap-2 text-sm"><label>الجاهزية المتوقعة<input type="date" className={inputCls} value={ready} onChange={(e) => setReady(e.target.value)} /></label>
        <button type="button" className="rounded border px-3 py-1.5" disabled={busy || !ready} onClick={() => void act(() => setDirectMfgProgress(id, ready), 'حُدّث التاريخ')}>تحديث</button></div>}
      <div className="mb-3 flex flex-wrap gap-2">
        {!closed && o.status !== 'ON_HOLD' && o.status !== 'RETURNED_FOR_EDIT' && next && <button type="button" data-testid="dm-advance" disabled={busy} className="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm text-white" onClick={() => void act(() => advanceDirectMfg(id, o.status), `انتقلت إلى: ${DM_STATUS_AR[next]}`)}>{next === 'READY_IN_STOCK' ? 'تأكيد الاستلام الفعلي (المخزن)' : `نقل إلى: ${DM_STATUS_AR[next]}`}</button>}
        {o.status === 'ON_HOLD' && <button type="button" className="rounded-lg border px-3 py-1.5 text-sm" disabled={busy} onClick={() => void act(() => resumeDirectMfg(id), 'استُؤنفت')}>استئناف</button>}
        {o.status === 'RETURNED_FOR_EDIT' && <button type="button" className="rounded-lg border px-3 py-1.5 text-sm" disabled={busy} onClick={() => void act(() => resubmitDirectMfg(id, {}), 'أُعيد الإرسال')}>إعادة الإرسال بعد التعديل</button>}
        {!closed && o.status !== 'ON_HOLD' && o.status !== 'RETURNED_FOR_EDIT' && <><button type="button" data-testid="dm-hold" className="rounded-lg border px-3 py-1.5 text-sm" onClick={() => setReason('hold')}>تعليق</button><button type="button" className="rounded-lg border px-3 py-1.5 text-sm" onClick={() => setReason('return')}>إرجاع للتعديل</button></>}
        {o.status !== 'READY_IN_STOCK' && o.status !== 'CANCELLED' && <button type="button" className="rounded-lg border border-rose-300 px-3 py-1.5 text-sm text-rose-700" onClick={() => setReason('cancel')}>إلغاء</button>}
      </div>
      <div className="max-h-48 overflow-auto rounded-lg border text-xs"><table className="w-full"><tbody>{events.map((e) => <tr key={e.id} className="border-b last:border-0"><td className="p-1.5 text-slate-500">{fmtDate(e.created_at)}</td><td className="p-1.5">{e.event_type}{e.to_status ? ` → ${DM_STATUS_AR[e.to_status] ?? e.to_status}` : ''}</td><td className="p-1.5">{e.note}</td><td className="p-1.5 text-slate-500">{e.user_name}</td></tr>)}</tbody></table></div>
      {reason && <ReasonDialog title={reason === 'hold' ? 'تعليق الطلبية' : reason === 'cancel' ? 'إلغاء الطلبية' : 'إرجاع للتعديل'} onClose={() => setReason(null)}
        onSubmit={async (r) => { await act(() => reasonActionDirectMfg(id, reason, r), 'تم'); setReason(null); }} />}
    </Modal>
  );
};

export const DirectMfgPage: React.FC = () => {
  const { showToast } = useToast();
  const [rows, setRows] = useState<DmRow[]>([]); const [status, setStatus] = useState(''); const [q, setQ] = useState(''); const [overdue, setOverdue] = useState(false);
  const [create, setCreate] = useState(false); const [open, setOpen] = useState<string | null>(null); const [loading, setLoading] = useState(true);
  const load = useCallback(async () => { setLoading(true); try { setRows(await listDirectMfg({ status, q, overdue })); } catch (e) { showToast({ type: 'error', message: msg(e) }); } finally { setLoading(false); } }, [status, q, overdue, showToast]);
  useLiveRefresh(['samples', 'production'], () => void load());
  useEffect(() => { void load(); }, [load]);
  return (
    <div className="space-y-3 p-2 sm:p-4" dir="rtl">
      <div className="flex flex-wrap items-center justify-between gap-2"><div><h1 className="text-lg font-bold">التصنيع المباشر لخامة جديدة</h1><Link to="/samples/work" className="text-xs text-indigo-600">← مساحات عمل العينات</Link></div>
        <button type="button" data-testid="dm-new" className="rounded-lg bg-indigo-600 px-4 py-1.5 text-sm text-white" onClick={() => setCreate(true)}>+ طلبية جديدة</button></div>
      <div className="flex flex-wrap gap-2 text-sm">
        <input placeholder="بحث: رقم/خامة/عميل" className="rounded-lg border px-2 py-1.5" value={q} onChange={(e) => setQ(e.target.value)} />
        <select className="rounded-lg border px-2 py-1.5" value={status} onChange={(e) => setStatus(e.target.value)}><option value="">كل الحالات</option>{Object.entries(DM_STATUS_AR).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        <label className="flex items-center gap-1"><input type="checkbox" checked={overdue} onChange={(e) => setOverdue(e.target.checked)} />المتأخرة فقط</label>
      </div>
      <div className="overflow-x-auto rounded-xl border bg-white"><table className="w-full text-right text-sm" data-testid="dm-table">
        <thead className="bg-slate-50 text-xs text-slate-600"><tr><th className="p-2">الرقم</th><th className="p-2">الخامة</th><th className="p-2">العميل</th><th className="p-2">الكمية</th><th className="p-2">غير موزعة</th><th className="p-2">الحالة</th><th className="p-2">الجاهزية</th><th className="p-2"></th></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.id} className="cursor-pointer border-t hover:bg-slate-50" data-testid="dm-row" onClick={() => setOpen(r.id)}>
          <td className="p-2 font-mono text-xs"><button type="button" className="cursor-pointer font-mono text-xs font-bold text-indigo-700 hover:underline" onClick={(e) => { e.stopPropagation(); setOpen(r.id); }}>{r.orderNo}</button></td><td className="p-2">{r.materialName}</td><td className="p-2">{r.customer}</td><td className="p-2">{n3(r.totalQty)} {UNIT_AR[r.unitType]}</td><td className="p-2">{r.undistributedQty > 0 ? n3(r.undistributedQty) : '—'}</td>
          <td className="p-2"><span className={`rounded-full px-2 py-0.5 text-xs ${tone(r.status)}`}>{DM_STATUS_AR[r.status] ?? r.status}</span></td><td className={`p-2 ${r.overdue ? 'font-semibold text-rose-600' : ''}`}>{r.expectedReadyDate ? fmtDate(r.expectedReadyDate) : '—'}</td>
          <td className="p-2"><button type="button" className="cursor-pointer rounded px-2 py-1 text-xs font-bold text-indigo-700 hover:bg-indigo-50" onClick={(e) => { e.stopPropagation(); setOpen(r.id); }}>فتح</button></td></tr>)}
          {!rows.length && <tr><td colSpan={8} className="p-6 text-center text-slate-400">{loading ? '…' : 'لا توجد طلبيات'}</td></tr>}</tbody></table></div>
      {create && <CreateDialog onClose={() => setCreate(false)} onDone={() => { setCreate(false); void load(); }} />}
      {open && <DetailDialog id={open} onClose={() => setOpen(null)} onChanged={() => void load()} />}
    </div>
  );
};
