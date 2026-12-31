import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { cancelRollCut } from '../../lib/api/rollCutApi';
import { entryFieldClass, entryLabelClass, SalesLineSheet } from '../invoices/SalesEntryLayout';
import { useToast } from '../NonBlockingToast';
import { messageOf } from './screenUi';

/** إلغاء قص لم يُسعَّر بعد: سبب إلزامي، وما الذي سيرجع للمخزون مكتوب قبل التأكيد. */
export const CancelCutSheet = ({ cut, onClose, onCancelled }: {
  cut: { id: string; barcode: string; originalBarcode: string; quantity: string };
  onClose: () => void;
  onCancelled: () => void;
}) => {
  const { t } = useTranslation('rollCut');
  const { showToast } = useToast();
  const [reason, setReason] = useState('');
  const [saving, setSaving] = useState(false);
  const submit = async () => {
    if (saving || reason.trim().length < 3) return;
    setSaving(true);
    try {
      await cancelRollCut(cut.id, reason.trim());
      window.dispatchEvent(new Event('clotex:pricing-queue-changed'));
      showToast({ type: 'success', message: t('cancelDone', { barcode: cut.barcode }) });
      onClose();
      onCancelled();
    } catch (e) {
      showToast({ type: 'error', message: messageOf(e, t('cancelFailed')) });
      setSaving(false);
    }
  };
  return (
    <SalesLineSheet title={t('cancelTitle', { barcode: cut.barcode })} testId="cut-cancel" onClose={onClose} onDone={() => void submit()} doneDisabled={saving || reason.trim().length < 3} doneLabel={t('cancelConfirm')}>
      <ul className="mb-3 list-disc space-y-1 ps-5 text-sm text-[#242333]">
        <li>{t('cancelPieceBack', { barcode: cut.barcode, qty: cut.quantity })}</li>
        <li>{t('cancelOriginalStays', { barcode: cut.originalBarcode })}</li>
        <li className="font-bold text-rose-700">{t('cancelOnlyIfHere')}</li>
      </ul>
      <label className="block"><span className={entryLabelClass}>{t('cancelReason')}</span><input data-autofocus type="text" dir="auto" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} className={entryFieldClass()} /></label>
    </SalesLineSheet>
  );
};
