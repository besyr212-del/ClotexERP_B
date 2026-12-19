import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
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
  const msgRef = useRef(onMsg);
  msgRef.current = onMsg;

  const load = useCallback(async () => {
    setBusy(true);
    try { setRows(await fetchReconcileSummary()); } catch (e) { msgRef.current(e instanceof Error ? e.message : 'تعذّر تحميل المراجعة'); } finally { setBusy(false); }
  }, []);
  useEffect(() => { if (active) void load(); }, [active, load]);

  const shown = useMemo(() => rows.filter((r) => filter === 'all' || r.remaining > 0 || r.state === 'NEW_DIFFERENCES'), [rows, filter]);
  const approvable = (r: ReconcileSummaryRow) => r.remaining === 0 && r.state !== 'APPROVED';
  const toggle = (id: string) => setSel((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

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
      {openId && <CartelaStockReconcileModal cartelaId={openId} onClose={() => setOpenId(null)} onChanged={() => void load()} />}
    </div>
  );
}
