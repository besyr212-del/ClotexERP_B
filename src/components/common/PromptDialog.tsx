import { useCallback, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { PRIMARY, SECONDARY } from '../inventory/screenUi';

/** بديل window.prompt (غير مدعوم في Electron): يعيد وعداً بالنص أو null عند الإلغاء. `dialog` يُعرض ضمن الصفحة. */
export function usePromptDialog() {
  const { t } = useTranslation('common');
  const [state, setState] = useState<{ label: string; value: string; multiline: boolean } | null>(null);
  const resolver = useRef<((v: string | null) => void) | null>(null);
  const ask = useCallback((label: string, defaultValue = '', multiline = true) => new Promise<string | null>((resolve) => {
    resolver.current = resolve; setState({ label, value: defaultValue, multiline });
  }), []);
  const close = (v: string | null) => { resolver.current?.(v); resolver.current = null; setState(null); };
  const field = 'mt-2 block w-full rounded-lg border border-[#E5E3EB] bg-white px-3 py-2 text-base font-normal text-[#242333] outline-none focus:border-[#54349A] focus:ring-2 focus:ring-[#54349A]/20';
  const dialog: ReactNode = state ? createPortal(
    <div className="fixed inset-0 z-[1300] flex items-end justify-center bg-slate-950/45 sm:items-center sm:p-4" onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(null); } }}>
      <div role="dialog" aria-modal="true" aria-label={state.label} data-testid="prompt-dialog" className="w-full max-w-md space-y-3.5 rounded-t-xl bg-white p-4 pb-[calc(16px+env(safe-area-inset-bottom))] shadow-2xl sm:rounded-xl">
        <label className="block text-base font-bold text-[#242333]"><bdi>{state.label}</bdi>
          {state.multiline
            ? <textarea autoFocus rows={3} value={state.value} onChange={(e) => setState({ ...state, value: e.target.value })} className={field} />
            : <input autoFocus value={state.value} onChange={(e) => setState({ ...state, value: e.target.value })} onKeyDown={(e) => { if (e.key === 'Enter') close(state.value); }} className={`${field} min-h-11`} />}
        </label>
        <div className="flex gap-2">
          <button type="button" data-testid="prompt-confirm" className={`${PRIMARY} flex-1`} onClick={() => close(state.value)}>{t('prompt.confirm')}</button>
          <button type="button" className={`${SECONDARY} flex-1`} onClick={() => close(null)}>{t('cancel')}</button>
        </div>
      </div>
    </div>,
    document.body,
  ) : null;
  return { ask, dialog };
}
