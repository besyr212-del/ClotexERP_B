import { useCallback, useEffect, useState } from 'react';
import { getStockImportStatus, listStockImportErrorRows, retryStockImportErrors, type StockImportErrorRow, type StockImportResult } from '../../lib/api/stockImportApi';

/** صفوف الاستيراد المتعارضة تبقى محفوظة: صحّح اللون/الكود ثم «استكمال الصفوف» — لا تكرار لما استُورد سابقاً. */
export function StockImportErrorRows({ batchId, onUpdated }: { batchId: string; onUpdated: (r: StockImportResult) => void }) {
  const [rows, setRows] = useState<StockImportErrorRow[]>([]);
  const [fix, setFix] = useState<Record<string, { colorName: string; colorCode: string }>>({});
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    try { const r = await listStockImportErrorRows(batchId); setRows(r); setFix(Object.fromEntries(r.map((x) => [x.rowId, { colorName: x.colorName, colorCode: x.colorCode }]))); }
    catch (e) { setMsg(e instanceof Error ? e.message : 'تعذّر تحميل الصفوف'); }
  }, [batchId]);
  useEffect(() => { void load(); }, [load]);

  const retry = async () => {
    setBusy(true); setMsg(null);
    try {
      const fixes = rows.map((r) => ({ rowId: r.rowId, colorName: fix[r.rowId]?.colorName, colorCode: fix[r.rowId]?.colorCode }));
      await retryStockImportErrors(batchId, fixes);
      for (let i = 0; i < 120; i += 1) {
        await new Promise((res) => setTimeout(res, 1500));
        const st = await getStockImportStatus(batchId);
        if (['CONFIRMED', 'PARTIALLY_CONFIRMED', 'FAILED', 'CANCELLED'].includes(String(st.status))) { onUpdated(st); break; }
      }
      await load();
      setMsg('انتهت إعادة المعالجة — الصفوف التي ما زالت متعارضة تبقى هنا للتصحيح.');
    } catch (e) { setMsg(e instanceof Error ? e.message : 'تعذّر الاستكمال'); } finally { setBusy(false); }
  };
  if (!rows.length && !msg) return null;
  return (
    <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm" data-testid="import-error-rows" dir="rtl">
      <p className="mb-2 font-bold text-amber-900">صفوف محفوظة للتصحيح ({rows.length})</p>
      <div className="max-h-64 overflow-auto">
        <table className="w-full text-xs">
          <thead><tr className="text-right text-slate-600"><th>الصف</th><th>الخامة</th><th>اللون</th><th>الكود</th><th>الكمية</th><th>السبب</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.rowId} className="border-t">
                <td>{r.rowNo}</td><td>{r.itemName} {r.itemCode}</td>
                <td><input className="w-24 rounded border px-1" value={fix[r.rowId]?.colorName ?? ''} onChange={(e) => setFix((f) => ({ ...f, [r.rowId]: { ...f[r.rowId], colorName: e.target.value } }))} /></td>
                <td><input className="w-20 rounded border px-1" dir="ltr" value={fix[r.rowId]?.colorCode ?? ''} onChange={(e) => setFix((f) => ({ ...f, [r.rowId]: { ...f[r.rowId], colorCode: e.target.value } }))} /></td>
                <td>{r.quantity}</td><td className="text-rose-700">{Array.isArray(r.errors) ? String(r.errors[0] ?? '') : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="mt-2 flex items-center gap-3">
        <button type="button" disabled={busy || !rows.length} onClick={() => void retry()} className="rounded bg-amber-600 px-3 py-1 text-white disabled:opacity-40">{busy ? 'جارٍ المعالجة…' : 'استكمال الصفوف'}</button>
        {msg && <span className="text-slate-700">{msg}</span>}
      </div>
    </div>
  );
}
