import { useState } from 'react';
import { Loader2, Tag } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { previewRollLabels } from '../../lib/api/labelsApi';
import { printRollLabels } from '../../lib/printing/printRollLabels';
import { SECONDARY } from '../inventory/screenUi';
import { useToast } from '../NonBlockingToast';

/** طباعة ستيكرات أتواب بالباركودات القائمة (لا يولّد باركوداً جديداً)؛ بعدها يُسجَّل حدث الطباعة/إعادة الطباعة بالسجل. */
export function StickerPrintButton({ rollIds, onPrinted, label, className = '' }: { rollIds: string[]; onPrinted?: () => Promise<unknown> | void; label?: string; className?: string }) {
  const { t } = useTranslation('common');
  const { showToast } = useToast();
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (!rollIds.length) return;
    setBusy(true);
    try {
      const { data, template } = await previewRollLabels(rollIds);
      const r = await printRollLabels(data, { log: { source: 'INSPECTION' }, template });
      if (!r.ok) { showToast({ type: 'error', message: r.error || t('stickers.failed') }); return; }
      await onPrinted?.();
      showToast({ type: 'success', message: t('stickers.printed', { n: data.length }) });
    } catch (e) { showToast({ type: 'error', message: e instanceof Error ? e.message : t('stickers.failed') }); } finally { setBusy(false); }
  };
  return (
    <button type="button" data-testid="print-stickers" disabled={busy || !rollIds.length} onClick={() => void run()} className={`${SECONDARY} ${className}`}>
      {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Tag className="h-4 w-4" />} {label ?? t('stickers.print')}
    </button>
  );
}
