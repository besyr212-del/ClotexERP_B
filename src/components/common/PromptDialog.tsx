import { useCallback, useRef, useState, type ReactNode } from 'react';

/** بديل window.prompt (غير مدعوم في Electron): يعيد وعداً بالنص أو null عند الإلغاء. `dialog` يُعرض ضمن الصفحة. */
export function usePromptDialog() {
  const [state, setState] = useState<{ label: string; value: string; multiline: boolean } | null>(null);
  const resolver = useRef<((v: string | null) => void) | null>(null);
  const ask = useCallback((label: string, defaultValue = '', multiline = true) => new Promise<string | null>((resolve) => {
    resolver.current = resolve; setState({ label, value: defaultValue, multiline });
  }), []);
  const close = (v: string | null) => { resolver.current?.(v); resolver.current = null; setState(null); };
  const dialog: ReactNode = state ? (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/40 p-4" dir="rtl">
      <div className="w-full max-w-md space-y-3 rounded-2xl bg-white p-5 shadow-xl">
        <label className="block text-sm font-bold text-slate-800">{state.label}
          {state.multiline
            ? <textarea autoFocus rows={3} value={state.value} onChange={(e) => setState({ ...state, value: e.target.value })} className="mt-2 w-full rounded-lg border p-2 text-sm" />
            : <input autoFocus value={state.value} onChange={(e) => setState({ ...state, value: e.target.value })} onKeyDown={(e) => { if (e.key === 'Enter') close(state.value); }} className="mt-2 w-full rounded-lg border p-2 text-sm" />}
        </label>
        <div className="flex gap-2">
          <button type="button" className="rounded-lg bg-indigo-700 px-4 py-2 text-sm font-bold text-white" onClick={() => close(state.value)}>تأكيد</button>
          <button type="button" className="rounded-lg border px-4 py-2 text-sm" onClick={() => close(null)}>إلغاء</button>
        </div>
      </div>
    </div>
  ) : null;
  return { ask, dialog };
}
