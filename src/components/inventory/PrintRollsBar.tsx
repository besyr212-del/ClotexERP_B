import { useState } from 'react';
import { Loader2, Printer, X } from 'lucide-react';
import { previewRollLabels } from '../../lib/api/labelsApi';
import { printRollLabels } from '../../lib/printing/printRollLabels';

interface Props {
  rollIds: string[];
  /** عنوان الشريط (مثلاً «الأتواب المُدخلة»). */
  title?: string;
  onDismiss?: () => void;
}

/** شريط «طباعة ستيكرات الأتواب التي أُدخلت»: يظهر بعد الحفظ ويبقى حتى يُغلق (لا يختفي تلقائياً). */
export function PrintRollsBar({ rollIds, title = 'الأتواب المُدخلة', onDismiss }: Props) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  if (rollIds.length === 0) return null;

  const print = async () => {
    setBusy(true); setMsg('');
    try {
      const pv = await previewRollLabels(rollIds);
      if (!pv.data.length) { setMsg('لا أتواب متاحة للطباعة.'); return; }
      const r = await printRollLabels(pv.data, { log: { source: 'AFTER_SAVE' }, template: pv.template });
      setMsg(r.ok ? `أُرسلت ${pv.data.length} لصاقة للطباعة.` : r.error || 'تعذّرت الطباعة');
    } catch (e) {
      setMsg(e instanceof Error ? e.message : 'تعذّرت الطباعة');
    } finally { setBusy(false); }
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-indigo-200 bg-indigo-50 p-3" dir="rtl">
      <div className="text-sm font-bold text-indigo-900">
        {title}: <span className="font-mono">{rollIds.length}</span> توب
        {msg && <span className="ms-3 text-xs font-bold text-slate-700">{msg}</span>}
      </div>
      <div className="flex items-center gap-2">
        <button type="button" disabled={busy} onClick={() => void print()}
          className="inline-flex items-center gap-2 rounded-lg bg-indigo-600 px-4 py-2 text-sm font-black text-white hover:bg-indigo-700 disabled:opacity-50">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Printer className="h-4 w-4" />}
          طباعة ستيكرات الأتواب المُدخلة ({rollIds.length})
        </button>
        {onDismiss && <button type="button" onClick={onDismiss} className="rounded-lg border bg-white p-2 hover:bg-slate-50" aria-label="إخفاء"><X className="h-4 w-4" /></button>}
      </div>
    </div>
  );
}
