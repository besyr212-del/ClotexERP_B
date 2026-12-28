import { useCallback, useEffect, useState } from 'react';
import { Gavel, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { usePermissions } from '../../hooks/usePermissions';
import { approveScrap, decidePiece, pendingDefectPieces, type PendingPiece } from '../../lib/api/stockCutInspectionApi';
import { Qty } from '../inventory/Qty';
import { CARD, H3, messageOf, SECONDARY } from '../inventory/screenUi';
import { entryFieldClass, entryLabelClass, SalesLineSheet } from '../invoices/SalesEntryLayout';
import { useToast } from '../NonBlockingToast';
import { ListState, type Ask } from './inspectionUi';
import { FATES } from './ResultSheet';

/** قرارات المعيب بعد اعتماد الاستلام، واعتماد الإتلاف. */
export const DisposalTab = ({ ask }: { ask: Ask }) => {
  const { t } = useTranslation('inspection');
  const { showToast } = useToast();
  const { has } = usePermissions();
  const [list, setList] = useState<PendingPiece[] | null>(null);
  const [error, setError] = useState('');
  const [deciding, setDeciding] = useState<{ piece: PendingPiece; fate: string; reason: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { setList(await pendingDefectPieces()); setError(''); } catch (e) { setError(messageOf(e, t('loadFailed'))); }
  }, [t]);
  useEffect(() => { void load(); }, [load]);
  const run = async (fn: () => Promise<unknown>, done: string) => {
    if (busy) return;
    setBusy(true);
    try { await fn(); showToast({ type: 'success', message: done }); setDeciding(null); void load(); } catch (e) { showToast({ type: 'error', message: messageOf(e, t('failed')) }); } finally { setBusy(false); }
  };
  const scrap = async (p: PendingPiece) => {
    const why = await ask(t('disposal.scrapAsk', { barcode: p.barcode }));
    if (why) await run(() => approveScrap(p.id, why), t('disposal.scrapped'));
  };
  return (
    <section className={`${CARD} !p-0`} data-testid="inspection-disposal">
      <h3 className={`${H3} border-b border-[#E5E3EB] p-3.5`}>{t('disposal.title')}</h3>
      <ListState rows={list} error={error} empty={t('disposal.empty')}>
        <ul className="divide-y divide-[#E5E3EB]">
          {list?.map((p) => (
            <li key={p.id} className="flex flex-col gap-2 px-3.5 py-3 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1 text-sm text-[#68657A]">
                <p className="flex items-baseline justify-between gap-3 text-base"><bdi className="min-w-0 break-words font-bold text-[#242333]">{p.item_name} {p.color_name}</bdi><strong className="shrink-0 text-[#242333]"><Qty value={p.length_m} unit={p.unit} /></strong></p>
                <p className="break-words"><bdi dir="ltr" className="font-bold">{p.barcode}</bdi> · <span className="font-bold text-amber-800">{t(`fate_${p.fate}`, { defaultValue: p.fate_label })}</span></p>
                <p className="break-words"><bdi dir="ltr">{p.dispatch_no}</bdi>{p.defect_type && <> · <bdi>{p.defect_type}</bdi></>}{p.responsible_party && p.responsible_party !== 'UNSPECIFIED' && <> · {t(`responsible_${p.responsible_party}`, { defaultValue: p.responsible_name ?? '' })}</>}</p>
              </div>
              <div className="flex gap-2">
                {has('inspection.disposal.edit') && <button type="button" data-testid="disposal-decide" disabled={busy} onClick={() => setDeciding({ piece: p, fate: p.fate || 'SECOND_GRADE', reason: '' })} className={`${SECONDARY} flex-1`}><Gavel className="h-4 w-4" /> {t('disposal.decide')}</button>}
                {p.fate === 'SCRAP_PENDING' && has('inspection.disposal.approve') && <button type="button" data-testid="disposal-scrap" disabled={busy} onClick={() => void scrap(p)} className={`${SECONDARY} flex-1 !border-rose-200 !text-rose-700`}><Trash2 className="h-4 w-4" /> {t('disposal.scrap')}</button>}
              </div>
            </li>
          ))}
        </ul>
      </ListState>
      {deciding && (
        <SalesLineSheet title={t('disposal.decideTitle', { barcode: deciding.piece.barcode })} testId="disposal-sheet" doneLabel={t('disposal.save')} doneDisabled={busy || deciding.reason.trim().length < 3} onDone={() => void run(() => decidePiece(deciding.piece.id, deciding.fate, deciding.reason.trim()), t('disposal.saved'))} onClose={() => setDeciding(null)}>
          <div className="space-y-3.5">
            <label className="block"><span className={entryLabelClass}>{t('result.fate')}</span><select value={deciding.fate} onChange={(e) => setDeciding({ ...deciding, fate: e.target.value })} className={entryFieldClass()}>{FATES.map((f) => <option key={f} value={f}>{t(`fate_${f}`)}</option>)}</select></label>
            <label className="block"><span className={entryLabelClass}>{t('disposal.reason')}</span><input data-testid="disposal-reason" value={deciding.reason} onChange={(e) => setDeciding({ ...deciding, reason: e.target.value })} className={entryFieldClass()} /></label>
          </div>
        </SalesLineSheet>
      )}
    </section>
  );
};
