import { activePane } from '../../lib/workspace/tabContext';
import React, { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';
import { Star } from 'lucide-react';
import { useToast } from '../NonBlockingToast';
import { getQuickAccess, saveQuickAccess } from '../../lib/api/quickAccessApi';
import { defaultItems, pathOnly } from '../../lib/quickAccessCatalog';
import { usePermissions } from '../../hooks/usePermissions';
import { QUICK_ACCESS_CHANGED_EVENT, useQuickAccess } from '../../hooks/useQuickAccess';
import { ShortcutDialog } from '../common/ClotexModal';

/** يثبّت أو يلغي تثبيت الشاشة الحالية (بما فيها فلاترها) في الوصول السريع الشخصي مع مزامنة فورية للشريط العلوي. */
export const PinScreenButton: React.FC = () => {
  const { t } = useTranslation('common');
  const { pathname, search } = useLocation();
  const { showToast } = useToast();
  const { user } = usePermissions();
  const { items, isBarPinned, unpinFromBar } = useQuickAccess();
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const [suggested, setSuggested] = useState('');

  const path = `${pathname}${search}`;
  const pinnedOnBar = useMemo(() => isBarPinned(path), [isBarPinned, path]);
  const existsInList = useMemo(
    () => items.some((i) => i.path === path || pathOnly(i.path) === pathname),
    [items, path, pathname]
  );

  // يجب أن يبقى هذا الشرط بعد جميع استدعاءات Hooks لتجنّب انهيار React #310 عند التنقل من الرئيسية
  if (pathname === '/') return null;

  const openDialog = () => {
    setSuggested(activePane()?.querySelector<HTMLElement>('h1, h2')?.innerText?.trim().slice(0, 60) || pathname);
    setOpen(true);
  };

  const emitChange = () => {
    try { window.dispatchEvent(new CustomEvent(QUICK_ACCESS_CHANGED_EVENT)); } catch { /* لا شيء */ }
  };

  const add = async (label: string, group: string) => {
    setBusy(true);
    try {
      const s = await getQuickAccess();
      const base = s.initialized ? s.items : defaultItems(user);
      const hasExplicitPinState = s.initialized && base.some((i) => typeof i.pinned === 'boolean');
      const normalizedBase = hasExplicitPinState
        ? base
        : base.map((entry, idx) => ({ ...entry, pinned: idx < 6 }));
      const idx = normalizedBase.findIndex((i) => i.path === path);
      if (idx >= 0) {
        const next = normalizedBase.map((entry, i) =>
          i === idx ? { ...entry, pinned: true, label: entry.label || label } : entry
        );
        await saveQuickAccess(next);
        emitChange();
        showToast({ type: 'success', message: t('pinScreen.pinned') });
        setOpen(false);
        return;
      }
      await saveQuickAccess([...normalizedBase, { label, path, icon: 'star', group: group || null, pinned: true }]);
      emitChange();
      showToast({ type: 'success', message: t('pinScreen.added') });
      setOpen(false);
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('pinScreen.addFailed') });
    } finally {
      setBusy(false);
    }
  };

  const handleUnpin = async () => {
    setBusy(true);
    try {
      await unpinFromBar(path);
      showToast({ type: 'info', message: t('pinScreen.unpinned') });
    } catch (e) {
      showToast({ type: 'error', message: e instanceof Error ? e.message : t('pinScreen.unpinFailed') });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {pinnedOnBar ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleUnpin()}
          data-testid="pin-screen"
          title={t('pinScreen.unpinHint')}
          className="mb-3 me-2 inline-flex items-center gap-1.5 rounded-[9px] border border-[#E5E3EB] bg-white px-3 py-1.5 text-xs font-semibold text-[#54349A] shadow-xs transition hover:bg-[#F4F1FA] print:hidden"
        >
          <Star className="h-3.5 w-3.5 fill-current text-[#B48B43]" />
          {t('pinScreen.unpin')}
        </button>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={openDialog}
          data-testid="pin-screen"
          title={t('pinScreen.pinHint')}
          className="mb-3 me-2 inline-flex items-center gap-1.5 rounded-[9px] border border-[#D9CEF0] bg-[#F4F1FA] px-3 py-1.5 text-xs font-semibold text-[#54349A] transition hover:bg-[#EAE3F6] print:hidden"
        >
          <Star className="h-3.5 w-3.5" />
          {existsInList ? t('pinScreen.pin') : t('pinScreen.add')}
        </button>
      )}
      {open && (
        <ShortcutDialog
          suggested={suggested}
          path={path}
          busy={busy}
          onSave={(l, g) => void add(l, g)}
          onCancel={() => setOpen(false)}
        />
      )}
    </>
  );
};
