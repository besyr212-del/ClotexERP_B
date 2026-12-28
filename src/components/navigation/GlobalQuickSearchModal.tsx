import React, { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { CornerDownLeft, Pin, Search, X } from 'lucide-react';
import type { AuthUser } from '../../lib/api/authApi';
import { canAccessRoute } from '../../lib/permissionNav';
import { FILTER_PRESETS, iconOf, pathOnly, SCREEN_CATALOG } from '../../lib/quickAccessCatalog';
import { navText } from './navText';
import { filterNavGroupsForUser, navIconOf } from './navCatalogGroups';

type SearchEntry = {
  path: string;
  label: string;
  desc: string;
  section: string;
  icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
  iconKey: string;
};

interface GlobalQuickSearchModalProps {
  open: boolean;
  onClose: () => void;
  user: AuthUser | null;
  isBarPinned: (path: string) => boolean;
  onTogglePin: (item: { path: string; label: string; icon: string; group?: string | null }) => void;
}

export const GlobalQuickSearchModal: React.FC<GlobalQuickSearchModalProps> = ({
  open,
  onClose,
  user,
  isBarPinned,
  onTogglePin,
}) => {
  const { t, i18n } = useTranslation('nav');
  const lang = i18n.language;
  const navigate = useNavigate();
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);

  const entries = useMemo<SearchEntry[]>(() => {
    const out: SearchEntry[] = [];
    const seen = new Set<string>();
    const groups = filterNavGroupsForUser(user);
    for (const g of groups) {
      for (const it of g.items) {
        if (seen.has(it.to)) continue;
        seen.add(it.to);
        out.push({
          path: it.to,
          label: navText(it.labelAr, lang),
          desc: navText(it.descAr, lang),
          section: navText(g.labelAr, lang),
          icon: navIconOf(it.iconKey),
          iconKey: it.iconKey,
        });
      }
    }
    if (user) {
      for (const preset of FILTER_PRESETS) {
        if (seen.has(preset.path) || !canAccessRoute(user, pathOnly(preset.path))) continue;
        seen.add(preset.path);
        out.push({
          path: preset.path,
          label: navText(preset.label ?? preset.path, lang),
          desc: '',
          section: t('shell.quickFilters'),
          icon: iconOf(preset.icon),
          iconKey: preset.icon,
        });
      }
      for (const item of SCREEN_CATALOG) {
        if (!item.label || seen.has(item.path) || !canAccessRoute(user, pathOnly(item.path))) continue;
        seen.add(item.path);
        out.push({
          path: item.path,
          label: navText(item.label, lang),
          desc: item.path,
          section: t('shell.moreScreens'),
          icon: iconOf(item.icon),
          iconKey: item.icon,
        });
      }
    }
    return out;
  }, [user, lang, t]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return entries.slice(0, 14);
    return entries
      .filter(
        (e) =>
          e.label.toLowerCase().includes(q) ||
          e.desc.toLowerCase().includes(q) ||
          e.section.toLowerCase().includes(q) ||
          e.path.toLowerCase().includes(q)
      )
      .slice(0, 20);
  }, [entries, query]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIdx(0);
    const id = window.setTimeout(() => inputRef.current?.focus(), 20);
    return () => window.clearTimeout(id);
  }, [open]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIdx((i) => (filtered.length ? (i + 1) % filtered.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIdx((i) => (filtered.length ? (i - 1 + filtered.length) % filtered.length : 0));
      } else if (e.key === 'Enter' && filtered[activeIdx]) {
        e.preventDefault();
        navigate(filtered[activeIdx].path);
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, filtered, activeIdx, navigate, onClose]);

  if (!open) return null;

  return createPortal(
    <div
      className="fixed inset-0 z-[120] flex items-start justify-center bg-[#242333]/35 px-4 pt-[12vh] backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('shell.searchTitle')}
        data-testid="global-quick-search-modal"
        className="w-full max-w-xl overflow-hidden rounded-[12px] border border-[#E5E3EB] bg-white shadow-2xl"
      >
        <div className="flex items-center gap-2.5 border-b border-[#E5E3EB] px-4 py-3">
          <Search className="h-4.5 w-4.5 shrink-0 text-[#54349A]" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('shell.searchPlaceholder')}
            className="w-full bg-transparent text-sm text-[#242333] placeholder:text-[#8E8A9E] focus:outline-none"
          />
          <button
            type="button"
            onClick={onClose}
            aria-label={t('shell.closeSearch')}
            className="rounded-lg p-1 text-[#68657A] transition hover:bg-[#F4F3F8] hover:text-[#242333]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="max-h-[55vh] overflow-y-auto p-2 custom-scrollbar">
          {filtered.length === 0 ? (
            <p className="px-4 py-10 text-center text-sm text-[#68657A]">{t('shell.searchEmpty')}</p>
          ) : (
            <ul className="space-y-0.5">
              {filtered.map((entry, idx) => {
                const Icon = entry.icon;
                const active = idx === activeIdx;
                const pinned = isBarPinned(entry.path);
                return (
                  <li key={entry.path} className="flex items-center gap-1">
                    <button
                      type="button"
                      onMouseEnter={() => setActiveIdx(idx)}
                      onClick={() => {
                        navigate(entry.path);
                        onClose();
                      }}
                      className={`flex min-w-0 flex-1 items-center gap-3 rounded-[9px] px-3 py-2 text-start transition ${
                        active ? 'bg-[#F4F1FA] text-[#54349A]' : 'text-[#242333] hover:bg-[#F8F8FA]'
                      }`}
                    >
                      <span
                        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border ${
                          active
                            ? 'border-[#D9CEF0] bg-white text-[#54349A]'
                            : 'border-[#E5E3EB] bg-[#F8F8FA] text-[#68657A]'
                        }`}
                      >
                        <Icon className="h-4 w-4" strokeWidth={1.9} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-2">
                          <span className="truncate text-sm font-semibold">{entry.label}</span>
                          <span className="shrink-0 rounded-full bg-[#F4F3F8] px-2 py-0.5 text-[10px] font-medium text-[#68657A]">
                            {entry.section}
                          </span>
                        </span>
                        <span className="block truncate text-xs text-[#68657A]">{entry.desc}</span>
                      </span>
                      {active && <CornerDownLeft className="h-3.5 w-3.5 shrink-0 text-[#54349A]" />}
                    </button>
                    <button
                      type="button"
                      title={t(pinned ? 'shell.unpin' : 'shell.pin')}
                      onClick={(e) => {
                        e.stopPropagation();
                        onTogglePin({
                          path: entry.path,
                          label: entry.label,
                          icon: entry.iconKey,
                          group: null,
                        });
                      }}
                      className={`shrink-0 rounded-lg p-2 transition ${
                        pinned
                          ? 'bg-[#F4F1FA] text-[#54349A] hover:bg-[#EAE3F6]'
                          : 'text-[#9B97AC] hover:bg-[#F4F3F8] hover:text-[#54349A]'
                      }`}
                    >
                      <Pin className={`h-3.5 w-3.5 ${pinned ? 'fill-current' : ''}`} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-[#E5E3EB] bg-[#F8F8FA] px-4 py-2 text-[11px] text-[#68657A]">
          <span>{t('shell.searchKeys')}</span>
          <kbd className="rounded border border-[#E5E3EB] bg-white px-1.5 py-0.5 font-mono text-[10px]" dir="ltr">
            Ctrl+K
          </kbd>
        </div>
      </div>
    </div>,
    document.body
  );
};
