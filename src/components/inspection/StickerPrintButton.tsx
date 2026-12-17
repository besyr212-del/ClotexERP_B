import { useState } from 'react';
import { previewRollLabels } from '../../lib/api/labelsApi';
import { printRollLabels } from '../../lib/printing/printRollLabels';
import { useToast } from '../NonBlockingToast';

/** طباعة ستيكرات أتواب بالباركودات القائمة (لا يولّد باركوداً جديداً)؛ بعدها يُسجَّل حدث الطباعة/إعادة الطباعة بالسجل. */
export function StickerPrintButton({ rollIds, onPrinted, label = 'طباعة الستيكرات', className = '' }: { rollIds: string[]; onPrinted?: () => Promise<unknown> | void; label?: string; className?: string }) {
  const { showToast } = useToast();
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (!rollIds.length) return;
    setBusy(true);
    try {
      const { data, template } = await previewRollLabels(rollIds);
      const r = await printRollLabels(data, { log: { source: 'INSPECTION' }, template });
      if (!r.ok) { showToast({ type: 'error', message: r.error || 'تعذّرت الطباعة' }); return; }
      await onPrinted?.();
      showToast({ type: 'success', message: `طُبع ${data.length} ستيكر` });
    } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : 'تعذّرت الطباعة' }); } finally { setBusy(false); }
  };
  return <button type="button" disabled={busy || !rollIds.length} onClick={() => void run()} className={`rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-40 ${className}`}>{busy ? '…' : label}</button>;
}
