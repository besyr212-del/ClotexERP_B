import React, { useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Sparkles } from 'lucide-react';
import { getAiSettings } from '../../lib/api/aiApi';
import { useLauncherDock } from '../../lib/launcherDock';
import { ClotexAssistantPanel } from './ClotexAssistantPanel';

export const AI_SETTINGS_CHANGED_EVENT = 'clotex-ai-settings-changed';
export const CHAT_CLOSE_EVENT = 'clotex:close-chat';
export const AI_CLOSE_EVENT = 'clotex:close-ai';

/** زر عائم للمساعد الذكي (أسفل يسار الشاشة بجانب زر الدردشة)؛ يظهر فقط حين يكون المساعد مفعَّلاً من الإعدادات (يحلّ محل زر الشريط العلوي). */
export const AiAssistantLauncher: React.FC = () => {
  const [available, setAvailable] = useState(false);
  const [open, setOpen] = useState(false);
  const dock = useLauncherDock();

  const refresh = useCallback(() => {
    void getAiSettings()
      .then((s) => setAvailable(Boolean(s.enabled)))
      .catch(() => setAvailable(false));
  }, []);

  useEffect(() => {
    refresh();
    window.addEventListener(AI_SETTINGS_CHANGED_EVENT, refresh);
    window.addEventListener('focus', refresh);
    const closeMe = () => setOpen(false);
    window.addEventListener(AI_CLOSE_EVENT, closeMe);
    return () => {
      window.removeEventListener(AI_SETTINGS_CHANGED_EVENT, refresh);
      window.removeEventListener('focus', refresh);
      window.removeEventListener(AI_CLOSE_EVENT, closeMe);
    };
  }, [refresh]);

  if (!available) return null;

  const launcher = (
    <button
      type="button"
      data-floating-overlay-widget=""
      onClick={() => {
        if (!open) window.dispatchEvent(new Event(CHAT_CLOSE_EVENT));
        setOpen((v) => !v);
      }}
      aria-label="مساعد CLOTEX الذكي"
      title="مساعد CLOTEX الذكي"
      className={dock
        ? 'flex h-10 w-10 items-center justify-center rounded-full bg-gradient-to-br from-violet-600 to-fuchsia-600 text-white transition hover:brightness-110'
        : 'fixed bottom-14 left-1.5 z-[1100] mb-[var(--page-bottom-bar,0px)] flex h-9 w-9 items-center justify-center rounded-full bg-gradient-to-br from-violet-600 to-fuchsia-600 text-white shadow-lg transition hover:brightness-110 print:hidden md:bottom-4 md:left-[5.25rem] md:h-14 md:w-14 md:shadow-xl'}
    >
      <Sparkles className={dock ? 'h-5 w-5' : 'h-4 w-4 md:h-6 md:w-6'} />
    </button>
  );

  return (
    <>
      <ClotexAssistantPanel open={open} onClose={() => setOpen(false)} />
      {dock ? createPortal(launcher, dock) : launcher}
    </>
  );
};
