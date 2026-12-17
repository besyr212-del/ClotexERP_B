import { useEffect, useMemo, useState } from 'react';
import { Loader2, Printer, X } from 'lucide-react';
import { getIntakeDispatchSlip, type ApiIntakeDispatchSlip, type ApiIntakeDispatchSlipLine } from '../../lib/api/intakeDispatchSlipsApi';
import { previewRollLabels } from '../../lib/api/labelsApi';
import { printRollLabels } from '../../lib/printing/printRollLabels';

/**
 * طباعة ستيكرات أتواب إرسالية/مرتجع مباشرة من المستند: كل الأتواب أو أتواب محددة، في أي وقت (حتى بعد الترحيل/التسعير/البيع).
 * تعيد طباعة الباركود الأصلي بالقالب المعتمد الحالي؛ لا باركود جديد ولا حركة مخزون.
 */
export const SlipStickersModal = ({ slip, onClose }: { slip: ApiIntakeDispatchSlip; onClose: () => void }) => {
  const [lines, setLines] = useState<ApiIntakeDispatchSlipLine[] | null>(null);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [err, setErr] = useState(''); const [msg, setMsg] = useState(''); const [busy, setBusy] = useState(false);
  useEffect(() => {
    void getIntakeDispatchSlip(slip.id).then((r) => {
      const ls = r.lines.filter((l) => l.fabric_roll_id);
      setLines(ls); setSel(new Set(ls.map((l) => l.fabric_roll_id)));
    }).catch((e) => setErr(e instanceof Error ? e.message : 'تعذّر التحميل'));
  }, [slip.id]);
  const rollIds = useMemo(() => (lines ?? []).filter((l) => sel.has(l.fabric_roll_id)).map((l) => l.fabric_roll_id), [lines, sel]);
  const toggle = (id: string) => setSel((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const print = async () => {
    setBusy(true); setErr(''); setMsg('');
    try {
      const pv = await previewRollLabels(rollIds, undefined, { reprint: true });
      if (!pv.data.length) { setErr('لا أتواب للطباعة.'); return; }
      const r = await printRollLabels(pv.data, { log: { source: 'DISPATCH_SLIP' }, template: pv.template });
      if (r.ok) setMsg(`أُرسلت ${pv.data.length} لصاقة للطباعة.`); else setErr(r.error || 'تعذّرت الطباعة');
    } catch (e) { setErr(e instanceof Error ? e.message : 'تعذّرت الطباعة'); } finally { setBusy(false); }
  };
  const all = lines && lines.length > 0 && lines.every((l) => sel.has(l.fabric_roll_id));
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" dir="rtl">
      <div className="max-h-[90vh] w-full max-w-2xl space-y-3 overflow-auto rounded-2xl bg-white p-5 shadow-xl">
        <div className="flex items-center justify-between">
          <h3 className="text-lg font-black">ستيكرات أتواب {slip.slip_no}</h3>
          <button type="button" onClick={onClose} aria-label="إغلاق"><X className="h-5 w-5" /></button>
        </div>
        <p className="text-[11px] text-slate-500">إعادة طباعة بالباركود الأصلي لكل توب وبالقالب المعتمد؛ لا باركود جديد ولا حركة مخزون.</p>
        {err && <div role="alert" className="rounded bg-rose-50 p-2 text-sm font-bold text-rose-700">{err}</div>}
        {msg && <div className="rounded bg-emerald-50 p-2 text-sm font-bold text-emerald-700">{msg}</div>}
        {!lines ? <div className="p-6 text-center text-slate-500"><Loader2 className="mx-auto h-5 w-5 animate-spin" /></div> : (
          <table className="w-full text-xs">
            <thead><tr className="text-right text-slate-500">
              <th className="w-8"><input type="checkbox" aria-label="تحديد الكل" checked={!!all} onChange={() => setSel(all ? new Set() : new Set(lines.map((l) => l.fabric_roll_id)))} /></th>
              <th>الباركود</th><th>الخامة</th><th>اللون</th><th>الكمية</th>
            </tr></thead>
            <tbody>{lines.map((l) => (
              <tr key={l.id} className="border-t">
                <td><input type="checkbox" aria-label={`تحديد ${l.barcode}`} checked={sel.has(l.fabric_roll_id)} onChange={() => toggle(l.fabric_roll_id)} /></td>
                <td className="py-1 font-mono font-bold">{l.barcode}</td><td>{l.item_name}</td><td>{l.color_name_ar ?? '—'}</td>
                <td className="font-mono">{l.entry_basis === 'WEIGHT' ? `${Number(l.weight_kg)} كغ` : `${Number(l.length_m)} م`}</td>
              </tr>))}
            </tbody>
          </table>
        )}
        {lines && lines.length === 0 && <p className="text-sm text-slate-500">لا أتواب في هذا المستند.</p>}
        <div className="flex gap-2">
          <button type="button" disabled={busy || rollIds.length === 0} onClick={() => void print()}
            className="inline-flex items-center gap-2 rounded-lg bg-indigo-700 px-4 py-2 text-sm font-bold text-white disabled:opacity-40">
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Printer className="h-4 w-4" />} طباعة الستيكرات ({rollIds.length})
          </button>
          <button type="button" className="rounded-lg border px-4 py-2 text-sm" onClick={onClose}>إغلاق</button>
        </div>
      </div>
    </div>
  );
};
