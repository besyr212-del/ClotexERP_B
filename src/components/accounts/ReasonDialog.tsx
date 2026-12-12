import { useState } from 'react';

/** نافذة تأكيد مع سبب إلزامي (بديل window.prompt) — لعكس الحركات وإلغاء التسويات وإيقاف الحسابات… */
export function ReasonDialog({ title, message, confirmLabel = 'تأكيد', requireReason = true, danger = true, onConfirm, onClose }: {
  title: string; message?: string; confirmLabel?: string; requireReason?: boolean; danger?: boolean; onConfirm: (reason: string) => void | Promise<void>; onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const valid = !requireReason || reason.trim().length >= 3;
  return (
    <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-[60] p-4" role="dialog" aria-modal="true" data-testid="reason-dialog">
      <div className="bg-white rounded-xl p-5 w-full max-w-md space-y-3 shadow-xl">
        <h3 className="font-bold text-lg">{title}</h3>
        {message && <p className="text-sm text-slate-600">{message}</p>}
        {requireReason && <textarea autoFocus value={reason} onChange={(e) => setReason(e.target.value)} placeholder="السبب (إلزامي — ٣ أحرف على الأقل)" className="w-full p-2.5 border border-slate-200 rounded-lg min-h-20" data-testid="reason-input" />}
        <div className="flex gap-2 justify-end">
          <button type="button" onClick={onClose} className="px-3 py-2 bg-slate-100 rounded-lg">تراجع</button>
          <button type="button" disabled={!valid || busy} onClick={async () => { setBusy(true); try { await onConfirm(reason.trim()); } finally { setBusy(false); } }}
            className={`px-3 py-2 text-white rounded-lg disabled:opacity-50 ${danger ? 'bg-rose-600' : 'bg-indigo-600'}`} data-testid="reason-confirm">{confirmLabel}</button>
        </div>
      </div>
    </div>
  );
}
