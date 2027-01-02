import React, { useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Loader2 } from 'lucide-react';

const MIN_REASON = 3;

/**
 * تأكيد بسبب إلزامي (3 أحرف على الأقل): يعرض ما سيحدث، ولا يُفعَّل زر التنفيذ قبل السبب (والإقرار إن طُلب).
 * الخادم يفرض السبب أيضاً. عند الفشل تبقى النافذة وما كُتب فيها، والرسالة داخلها.
 */
export const ReasonDialog: React.FC<{
  title: string;
  children?: React.ReactNode;
  confirmLabel: string;
  /** إقرار صريح بمربع اختيار قبل التنفيذ. */
  acknowledge?: string;
  danger?: boolean;
  onConfirm: (reason: string) => Promise<void>;
  onClose: () => void;
}> = ({ title, children, confirmLabel, acknowledge, danger, onConfirm, onClose }) => {
  const { t } = useTranslation('common');
  const [reason, setReason] = useState('');
  const [agreed, setAgreed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = reason.trim().length >= MIN_REASON && (!acknowledge || agreed);
  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      await onConfirm(reason.trim());
    } catch (e) {
      setError(e instanceof Error ? e.message : t('reasonDialog.failed'));
      setBusy(false);
    }
  };
  return createPortal(
    <div className="fixed inset-0 z-[1300] flex items-end justify-center bg-slate-950/55 sm:items-center sm:p-4" onKeyDown={(e) => { if (e.key === 'Escape' && !busy) onClose(); }}>
      <div role="dialog" aria-modal="true" aria-label={title} data-testid="reason-dialog" className="max-h-[92vh] w-full max-w-md space-y-3 overflow-y-auto rounded-t-xl bg-white p-4 text-start text-sm shadow-2xl sm:rounded-xl">
        <h3 className="text-base font-black text-slate-900">{title}</h3>
        {children}
        {error && <div role="alert" className="rounded-lg bg-rose-50 p-3 font-bold text-rose-700">{error}</div>}
        {acknowledge && (
          <label className="flex items-start gap-2 font-bold text-slate-800">
            <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} className="mt-1 h-4 w-4 accent-indigo-600" />
            {acknowledge}
          </label>
        )}
        <label className="block text-xs font-bold text-slate-600">{t('reasonDialog.reason')}
          <textarea autoFocus rows={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} className="mt-1 w-full rounded-lg border border-slate-200 px-3 py-2 text-base font-normal focus:outline-none focus:ring-2 focus:ring-indigo-500" />
        </label>
        <div className="flex gap-2">
          <button type="button" data-testid="reason-confirm" disabled={!ready || busy} onClick={() => void run()} className={`inline-flex min-h-11 flex-1 items-center justify-center gap-2 rounded-lg px-4 font-bold text-white disabled:opacity-50 ${danger ? 'bg-rose-600 hover:bg-rose-700' : 'bg-indigo-600 hover:bg-indigo-700'}`}>
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}{confirmLabel}
          </button>
          <button type="button" disabled={busy} onClick={onClose} className="min-h-11 flex-1 rounded-lg border border-slate-200 px-4 font-bold text-slate-600 hover:bg-slate-50">{t('reasonDialog.back')}</button>
        </div>
      </div>
    </div>,
    document.body,
  );
};
