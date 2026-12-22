import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { apiFetch } from '../../../lib/api/client';
import { approveStockReconcile, fetchReconcileSummary, type ReconcileSummaryRow } from '../../../lib/api/cartelaApi';
import { CartelaStockReconcileModal, REVIEW_META } from '../../../components/cartela/CartelaStockReconcileModal';

/** مراجعة جماعية لتعارضات الشجرة/المخزون/الكارتيلة: فتح كل كارتيلة في نافذة المطابقة (معاينة ثم تنفيذ + تراجع)،
 *  واعتماد المحدد دفعة واحدة فقط للكارتيلات التي لا اختلافات متبقية فيها. لا تنفيذ تلقائي لأي تصحيح. */
export function ReconcileReviewTab({ active, onMsg }: { active: boolean; onMsg: (m: string) => void }) {
  const [rows, setRows] = useState<ReconcileSummaryRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState<'open' | 'all'>('open');
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [openId, setOpenId] = useState<string | null>(null);
  type Draft = { id: string; method: string; path: string; body?: unknown; attempts?: number; last_error?: string | null; message: string; note: string | null; created_at: string; user_name: string | null; conflict: { colorName?: string; colorCode?: string; treeCodes?: string } | null };
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const msgRef = useRef(onMsg);
  msgRef.current = onMsg;

  const load = useCallback(async () => {
    setBusy(true);
    try {
      // المسودات تُجلب بالتوازي: ملخص الكارتيلات بطيء ولا يجوز أن يؤخّر ظهور المسودات أو اختفاءها.
      const draftsReq = apiFetch<{ data: Draft[] }>('/api/entry-conflicts/drafts?status=PENDING').then((r) => setDrafts(r.data));
      const rowsReq = fetchReconcileSummary().then((r) => setRows(r));
      await Promise.all([draftsReq, rowsReq]);
    } catch (e) { msgRef.current(e instanceof Error ? e.message : 'تعذّر تحميل المراجعة'); } finally { setBusy(false); }
  }, []);
  useEffect(() => { if (active) void load(); }, [active, load]);

  const shown = useMemo(() => rows.filter((r) => filter === 'all' || r.remaining > 0 || r.state === 'NEW_DIFFERENCES'), [rows, filter]);
  const approvable = (r: ReconcileSummaryRow) => r.remaining === 0 && r.state !== 'APPROVED';
  const toggle = (id: string) => setSel((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const [edit, setEdit] = useState<{ id: string; method: string; path: string; text: string; err: string | null; busy: boolean } | null>(null);
  const openDraft = async (id: string) => {
    try {
      const r = (await apiFetch<{ data: { method: string; path: string; body: unknown } }>(`/api/entry-conflicts/drafts/${id}/claim`, { method: 'POST', body: '{}' })).data;
      setEdit({ id, method: r.method, path: r.path, text: JSON.stringify(r.body, null, 2), err: null, busy: false });
    } catch (e) { msgRef.current(e instanceof Error ? e.message : 'تعذّر فتح المسودة'); }
  };
  const release = async (body: { error?: string; body?: unknown; resolved?: boolean }) => {
    if (!edit) return;
    await apiFetch(`/api/entry-conflicts/drafts/${edit.id}/release`, { method: 'POST', body: JSON.stringify(body) });
  };
  const parseText = () => { try { return { ok: true as const, v: JSON.parse(edit!.text) as unknown }; } catch { return { ok: false as const }; } };
  const saveEdit = async () => {
    const p = parseText(); if (!p.ok) { setEdit((e) => e && { ...e, err: 'صيغة JSON غير صالحة' }); return; }
    try { await release({ body: p.v }); setEdit(null); await load(); } catch (e) { setEdit((x) => x && { ...x, err: e instanceof Error ? e.message : 'تعذّر الحفظ' }); }
  };
  const closeEdit = async () => { try { await release({}); } catch { /* ignore */ } setEdit(null); await load(); };
  const resubmit = async () => {
    const p = parseText(); if (!p.ok) { setEdit((e) => e && { ...e, err: 'صيغة JSON غير صالحة' }); return; }
    setEdit((e) => e && { ...e, busy: true, err: null });
    try {
      await apiFetch(edit!.path, { method: edit!.method, body: JSON.stringify(p.v) });
      await release({ resolved: true, body: p.v });
      const doneId = edit!.id;
      setDrafts((d) => d.filter((x) => x.id !== doneId));
      setEdit(null); msgRef.current('اعتُمدت المسودة ونُفِّذت العملية'); await load();
    } catch (e) {
      const m = e instanceof Error ? e.message : 'فشل التنفيذ';
      try { await release({ error: m, body: p.v }); await apiFetch(`/api/entry-conflicts/drafts/${edit!.id}/claim`, { method: 'POST', body: '{}' }); } catch { /* ignore */ }
      setEdit((x) => x && { ...x, busy: false, err: m });
    }
  };
  const closeDraft = async (id: string, status: 'RESOLVED' | 'DISCARDED') => {
    const why = window.prompt(status === 'RESOLVED' ? 'سبب الاعتماد (مطلوب لمسودات الآخرين)' : 'سبب الرفض/الإلغاء (مطلوب لمسودات الآخرين)', '');
    if (why === null) return;
    try { await apiFetch(`/api/entry-conflicts/drafts/${id}/status`, { method: 'POST', body: JSON.stringify({ status, reason: why.trim() || undefined }) }); await load(); }
    catch (e) { msgRef.current(e instanceof Error ? e.message : 'تعذّر التنفيذ'); }
  };
  const approveSelected = async () => {
    const ids = shown.filter((r) => sel.has(r.cartelaId) && approvable(r)).map((r) => r.cartelaId);
    if (!ids.length) return;
    if (!window.confirm(`اعتماد ${ids.length} كارتيلة لا اختلافات متبقية فيها؟ (لا يغيّر أي بيانات مخزون أو شجرة)`)) return;
    setBusy(true);
    let ok = 0; const failed: string[] = [];
    for (const id of ids) { try { await approveStockReconcile(id); ok += 1; } catch { failed.push(id); } }
    setSel(new Set());
    msgRef.current(`تم اعتماد ${ok}${failed.length ? ` — تعذّر ${failed.length}` : ''}`);
    await load();
  };

  return (
    <div className="space-y-3" data-testid="reconcile-review-tab">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <select value={filter} onChange={(e) => setFilter(e.target.value as 'open' | 'all')} className="rounded border px-2 py-1">
          <option value="open">التي تحتاج مراجعة</option><option value="all">الكل</option>
        </select>
        <button type="button" className="rounded border px-3 py-1" onClick={() => void load()}>تحديث</button>
        <button type="button" className="rounded bg-emerald-600 px-3 py-1 text-white disabled:opacity-40" disabled={busy || !shown.some((r) => sel.has(r.cartelaId) && approvable(r))} onClick={() => void approveSelected()}>اعتماد المحدد (بلا اختلافات)</button>
        {busy && <Loader2 className="h-4 w-4 animate-spin" />}
        <span className="text-slate-500">{shown.length} كارتيلة</span>
      </div>
      <p className="text-xs text-slate-500">كل قرار يُنفَّذ من نافذة المطابقة بمعاينة قبل التنفيذ وقابل للتراجع؛ هذه الشاشة لا تصحّح شيئاً تلقائياً.</p>
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr className="border-b text-right text-slate-500"><th></th><th>الكارتيلة</th><th>الحالة</th><th>اختلافات متبقية</th><th>اختلافات جديدة</th><th></th></tr></thead>
          <tbody>
            {shown.map((r) => (
              <tr key={r.cartelaId} className="border-b">
                <td><input type="checkbox" disabled={!approvable(r)} checked={sel.has(r.cartelaId)} onChange={() => toggle(r.cartelaId)} aria-label="تحديد" /></td>
                <td className="font-mono">{r.serialNo ?? r.cartelaId.slice(0, 8)}</td>
                <td><span className={`rounded px-2 py-0.5 text-xs ${REVIEW_META[r.state].cls}`}>{REVIEW_META[r.state].label}</span></td>
                <td>{r.remaining}</td><td>{r.newKeys}</td>
                <td><button type="button" className="rounded border px-2 py-0.5" onClick={() => setOpenId(r.cartelaId)}>مراجعة</button></td>
              </tr>
            ))}
            {!shown.length && !busy && <tr><td colSpan={6} className="py-6 text-center text-slate-400">لا توجد كارتيلات تحتاج مراجعة</td></tr>}
          </tbody>
        </table>
      </div>
      <section className="space-y-2" data-testid="entry-conflict-drafts">
        <h4 className="font-bold">مسودات التعارض عند الإدخال ({drafts.length})</h4>
        <p className="text-xs text-slate-500">عمليات إدخال رُفضت لتعارضها مع الشجرة وحُفظت كما أُدخلت. صحّح التصنيف أو أضف الدرجة، ثم أعد إدخال العملية من شاشتها الأصلية وأغلق المسودة.</p>
        {drafts.map((x) => (
          <div key={x.id} className="rounded border p-2 text-sm">
            <div className="font-mono text-xs text-slate-500">{x.method} {x.path} — {x.user_name ?? ''} — {new Date(x.created_at).toLocaleString('ar')}</div>
            <div>{x.conflict?.colorName ? `اللون «${x.conflict.colorName} / ${x.conflict.colorCode}» — الشجرة: ${x.conflict.treeCodes ?? ''}` : x.message}</div>
            {x.last_error && <div className="text-red-700">آخر محاولة فشلت: {x.last_error} ({x.attempts ?? 0})</div>}
            {x.note && <div className="text-slate-600">ملاحظة: {x.note}</div>}
            <div className="mt-1 flex gap-2">
              <button type="button" className="rounded bg-blue-600 px-2 py-0.5 text-white" onClick={() => void openDraft(x.id)}>فتح واستكمال</button>
              <button type="button" className="rounded border px-2 py-0.5" onClick={() => void closeDraft(x.id, 'RESOLVED')}>تمت المعالجة</button>
              <button type="button" className="rounded border px-2 py-0.5 text-red-700" onClick={() => void closeDraft(x.id, 'DISCARDED')}>تجاهل</button>
            </div>
          </div>
        ))}
        {!drafts.length && <p className="text-sm text-slate-400">لا مسودات معلّقة</p>}
      </section>
      {edit && (
        <div className="fixed inset-0 z-[1200] flex items-center justify-center bg-black/40 p-3" role="dialog" data-testid="draft-editor" dir="rtl">
          <div className="max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-xl bg-white p-4 shadow-xl">
            <h4 className="mb-1 font-bold">استكمال مسودة تعارض</h4>
            <p className="mb-2 font-mono text-xs text-slate-500">{edit.method} {edit.path}</p>
            <p className="mb-2 text-xs text-slate-600">عدّل البيانات (مثلاً اللون أو الكود) ثم «اعتماد وإعادة التنفيذ». تُنفَّذ العملية بصلاحياتك أنت، والمسودة محجوزة لك فلا تُنفَّذ مرتين.</p>
            <textarea value={edit.text} onChange={(e) => setEdit({ ...edit, text: e.target.value })} dir="ltr" className="h-64 w-full rounded border p-2 font-mono text-xs" />
            {edit.err && <p className="mt-2 rounded bg-red-50 p-2 text-sm text-red-800">{edit.err}</p>}
            <div className="mt-3 flex flex-wrap gap-2">
              <button type="button" disabled={edit.busy} className="rounded bg-emerald-600 px-3 py-1 text-white disabled:opacity-40" onClick={() => void resubmit()}>اعتماد وإعادة التنفيذ</button>
              <button type="button" disabled={edit.busy} className="rounded border px-3 py-1" onClick={() => void saveEdit()}>حفظ التعديل فقط</button>
              <button type="button" disabled={edit.busy} className="rounded border px-3 py-1" onClick={() => void closeEdit()}>إغلاق</button>
            </div>
          </div>
        </div>
      )}
      {openId && <CartelaStockReconcileModal cartelaId={openId} onClose={() => setOpenId(null)} onChanged={() => void load()} />}
    </div>
  );
}
