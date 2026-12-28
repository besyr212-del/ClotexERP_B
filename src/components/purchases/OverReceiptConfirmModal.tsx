import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { entryFieldClass, entryLabelClass, SalesLineSheet } from '../invoices/SalesEntryLayout';
import { Qty } from '../inventory/Qty';
import {
  EXTERNAL_OVER_RECEIPT_WAREHOUSE_MAX_PCT,
  OVER_RECEIPT_REASON_CODES,
  type OverReceiptConfirmation,
  type OverReceiptDetails,
  type OverReceiptReasonCode,
} from '../../lib/externalOverReceiptPolicy';

export interface OverReceiptConfirmModalProps {
  details: OverReceiptDetails;
  userRole?: string | null;
  busy?: boolean;
  errorMessage?: string | null;
  onConfirm: (confirmation: OverReceiptConfirmation) => void;
  onCancel: () => void;
}

export const OverReceiptConfirmModal: React.FC<OverReceiptConfirmModalProps> = ({
  details,
  userRole,
  busy = false,
  errorMessage = null,
  onConfirm,
  onCancel,
}) => {
  const [reasonCode, setReasonCode] = useState<OverReceiptReasonCode>('STRETCH');
  const [note, setNote] = useState('');
  const { t } = useTranslation('intakeOperations');
  const unit = details.unit === 'KG' ? 'kg' : 'm';
  const pct = details.excessPct.toFixed(2);
  const isPrivileged = userRole === 'admin' || userRole === 'accountant';
  const blockedByRole = details.requiresPrivilegedApproval && !isPrivileged;
  const noteMissing = reasonCode === 'OTHER' && !note.trim();

  const locked = busy || blockedByRole;

  return (
    <SalesLineSheet
      testId="over-receipt-confirm-modal"
      title={t('overReceipt.title')}
      onClose={() => { if (!busy) onCancel(); }}
      onDone={() => onConfirm({ confirmed: true, amountM: Number(details.excessM.toFixed(3)), reasonCode, note: note.trim() || null })}
      doneLabel={busy ? t('slipEdit.saving') : t('overReceipt.confirm')}
      doneDisabled={locked || noteMissing}
    >
      <div className="space-y-4">
        <dl className="space-y-1.5 text-sm">
          {([['sent', details.sentM], ['previous', details.previouslyReceivedM], ['batch', details.batchM]] as const).map(([key, value]) => (
            <div key={key} className="flex justify-between gap-3"><dt className="text-[#68657A]">{t(`overReceipt.${key}`)}</dt><dd className="font-bold tabular-nums"><Qty value={value} unit={unit} /></dd></div>
          ))}
          <div className="flex justify-between gap-3 border-t border-[#E5E3EB] pt-2 text-base font-bold text-amber-800" data-testid="over-receipt-excess"><dt>{t('overReceipt.excess')}</dt><dd className="tabular-nums"><Qty value={details.excessM} unit={unit} /> <bdi dir="ltr">({pct}%)</bdi></dd></div>
          {details.totalExcessM > details.excessM + 0.0005 && <div className="flex justify-between gap-3"><dt className="text-[#68657A]">{t('overReceipt.totalExcess')}</dt><dd className="font-bold tabular-nums"><Qty value={details.totalExcessM} unit={unit} /></dd></div>}
        </dl>
        {blockedByRole && <p role="alert" className="text-sm font-bold text-rose-700">{t('overReceipt.blocked', { pct, max: EXTERNAL_OVER_RECEIPT_WAREHOUSE_MAX_PCT })}</p>}
        {errorMessage && <p role="alert" className="text-sm font-bold text-rose-700">{errorMessage}</p>}
        <label className="block">
          <span className={entryLabelClass}>{t('overReceipt.reason')}</span>
          <select data-testid="over-receipt-reason-select" className={entryFieldClass()} value={reasonCode} disabled={locked} onChange={(e) => setReasonCode(e.target.value as OverReceiptReasonCode)}>
            {OVER_RECEIPT_REASON_CODES.map((code) => <option key={code} value={code}>{t(`overReceipt.reason.${code}`)}</option>)}
          </select>
        </label>
        <label className="block">
          <span className={entryLabelClass}>{t(reasonCode === 'OTHER' ? 'overReceipt.noteRequired' : 'overReceipt.note')}</span>
          <textarea data-testid="over-receipt-note-input" rows={2} className={entryFieldClass()} value={note} disabled={locked} onChange={(e) => setNote(e.target.value)} />
        </label>
      </div>
    </SalesLineSheet>
  );
};
