import { useWorkspaceTabActive } from '../../lib/workspace/tabContext';
import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';

/**
 * إطار نافذة CLOTEX الموحّد: على الشاشات الصغيرة يظهر كورقة سفلية بعرض كامل وأزرار كبيرة قابلة للمس،
 * وعلى المكتب نافذة مركزية. يغلق بـ Esc ويعيد التركيز لأول حقل. بديل window.prompt / window.confirm.
 */
export const ClotexModal: React.FC<{
  title: string; onClose: () => void; children: React.ReactNode; footer?: React.ReactNode; maxWidth?: string; testId?: string;
}> = ({ title, onClose, children, footer, maxWidth = 'max-w-md', testId }) => {
  const tabActive = useWorkspaceTabActive();
  useEffect(() => {
    if (!tabActive) return;
    const h = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', h, true);
    return () => window.removeEventListener('keydown', h, true);
  }, [onClose, tabActive]);
  return (
    <div className="fixed inset-0 z-[1300] flex items-end justify-center bg-slate-950/50 backdrop-blur-sm sm:items-center sm:p-4" dir="rtl" data-testid={testId} role="dialog" aria-modal="true" aria-label={title}
      onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className={`flex max-h-[92dvh] w-full ${maxWidth} flex-col overflow-hidden rounded-t-3xl bg-white shadow-2xl sm:rounded-2xl`}>
        <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3" style={{ background: 'linear-gradient(120deg, #1d0e45 0%, #2e1856 60%, #5b34a3 100%)' }}>
          <h3 className="text-base font-black text-white sm:text-lg">{title}</h3>
          <button type="button" onClick={onClose} aria-label="إغلاق" className="rounded-lg p-1.5 text-white/70 hover:bg-white/10 hover:text-white"><X className="h-6 w-6" /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-4">{children}</div>
        {footer && <div className="flex flex-col-reverse gap-2 border-t border-slate-100 bg-slate-50 p-3 sm:flex-row sm:justify-end">{footer}</div>}
      </div>
    </div>
  );
};

const btnBase = 'rounded-xl px-5 py-3 text-sm font-black transition disabled:opacity-60 sm:py-2.5';

/** تأكيد بتصميم CLOTEX (بديل window.confirm). */
export const ConfirmDialog: React.FC<{
  title: string; message: string; confirmLabel?: string; cancelLabel?: string; danger?: boolean; busy?: boolean;
  onConfirm: () => void; onCancel: () => void;
}> = ({ title, message, confirmLabel = 'تأكيد', cancelLabel = 'إلغاء', danger, busy, onConfirm, onCancel }) => (
  <ClotexModal title={title} onClose={onCancel} testId="clotex-confirm"
    footer={<>
      <button type="button" onClick={onCancel} className={`${btnBase} border border-slate-300 bg-white text-slate-700 hover:bg-slate-50`}>{cancelLabel}</button>
      <button type="button" disabled={busy} data-testid="clotex-confirm-ok" onClick={onConfirm} className={`${btnBase} text-white ${danger ? 'bg-rose-600 hover:bg-rose-700' : 'bg-indigo-600 hover:bg-indigo-700'}`}>{confirmLabel}</button>
    </>}>
    <p className="text-sm font-bold leading-7 text-slate-700">{message}</p>
  </ClotexModal>
);

/** إضافة شاشة إلى الوصول السريع: اسم الاختصار + مجموعة اختيارية (بديل window.prompt). */
export const ShortcutDialog: React.FC<{
  suggested: string; path: string; busy?: boolean; onSave: (label: string, group: string) => void; onCancel: () => void;
}> = ({ suggested, path, busy, onSave, onCancel }) => {
  const [label, setLabel] = useState(suggested);
  const [group, setGroup] = useState('');
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { ref.current?.focus(); ref.current?.select(); }, []);
  const ok = label.trim().length > 0;
  const submit = () => { if (ok && !busy) onSave(label.trim().slice(0, 60), group.trim().slice(0, 60)); };
  return (
    <ClotexModal title="إضافة إلى الوصول السريع" onClose={onCancel} testId="clotex-shortcut"
      footer={<>
        <button type="button" onClick={onCancel} className={`${btnBase} border border-slate-300 bg-white text-slate-700 hover:bg-slate-50`}>إلغاء</button>
        <button type="button" disabled={!ok || busy} data-testid="clotex-shortcut-ok" onClick={submit} className={`${btnBase} bg-indigo-600 text-white hover:bg-indigo-700`}>إضافة</button>
      </>}>
      <div className="space-y-3">
        <label className="block text-sm font-bold text-slate-700">اسم الاختصار
          <input ref={ref} value={label} maxLength={60} data-testid="clotex-shortcut-label" onChange={(e) => setLabel(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') submit(); }}
            className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-3 text-base sm:py-2 sm:text-sm" />
        </label>
        <label className="block text-sm font-bold text-slate-700">المجموعة <span className="font-normal text-slate-400">(اختياري)</span>
          <input value={group} maxLength={60} data-testid="clotex-shortcut-group" onChange={(e) => setGroup(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') submit(); }}
            className="mt-1 w-full rounded-xl border border-slate-300 px-3 py-3 text-base sm:py-2 sm:text-sm" />
        </label>
        <p dir="ltr" className="truncate rounded-lg bg-slate-50 px-3 py-2 text-left text-xs text-slate-500">{path}</p>
      </div>
    </ClotexModal>
  );
};
