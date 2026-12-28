import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, Printer, X } from 'lucide-react';
import { previewRollLabels } from '../../lib/api/labelsApi';
import { printRollLabels } from '../../lib/printing/printRollLabels';
import { ICON_BUTTON, PRIMARY } from './screenUi';

interface Props {
  rollIds: string[];
  /** عنوان الشريط (مثلاً «الأتواب المُدخلة»). */
  title?: string;
  onDismiss?: () => void;
}

/** شريط «طباعة ستيكرات الأتواب التي أُدخلت»: يظهر بعد الحفظ ويبقى حتى يُغلق (لا يختفي تلقائياً). */
export function PrintRollsBar({ rollIds, title, onDismiss }: Props) {
  const { t } = useTranslation('intakeOperations');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  if (rollIds.length === 0) return null;

  const print = async () => {
    setBusy(true); setMsg('');
    try {
      const pv = await previewRollLabels(rollIds);
      if (!pv.data.length) { setMsg(t('printBar.none')); return; }
      const r = await printRollLabels(pv.data, { log: { source: 'AFTER_SAVE' }, template: pv.template });
      setMsg(r.ok ? t('printBar.sent', { count: pv.data.length }) : r.error || t('printBar.failed'));
    } catch (e) {
      setMsg(e instanceof Error ? e.message : t('printBar.failed'));
    } finally { setBusy(false); }
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#E5E3EB] bg-[#F1EDFA] p-3">
      <p className="text-sm font-bold text-[#242333]">{title ?? t('printBar.title')} <bdi className="tabular-nums">{rollIds.length}</bdi>{msg && <span role="status" className="ms-3 text-xs text-[#68657A]">{msg}</span>}</p>
      <div className="flex items-center gap-2">
        <button type="button" data-testid="print-rolls-bar" disabled={busy} onClick={() => void print()} className={PRIMARY}>{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Printer className="h-4 w-4" />} {t('printBar.print')}</button>
        {onDismiss && <button type="button" onClick={onDismiss} className={ICON_BUTTON} aria-label={t('slipEdit.close')}><X className="h-4 w-4" /></button>}
      </div>
    </div>
  );
}
