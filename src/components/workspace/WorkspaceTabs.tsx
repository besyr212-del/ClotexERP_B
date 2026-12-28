import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Home, Layers2, Plus, X } from 'lucide-react';
import { dirtyVersion, isTabDirty, subscribeDirty } from '../../lib/workspace/dirtyTabs';
import { confirmLeave } from '../../lib/smartBack';
import { tabLocation, workspace, type WsTab } from '../../lib/workspace/workspaceStore';
import { useWorkspace } from './WorkspaceRouter';
import { MinimizedWindows } from './SideWindows';
import { tabLabel } from './tabTitle';

/** إغلاق تبويب فيه تعديل غير محفوظ: يُعرض أولاً كي يرى المستخدم ما سيفقده. */
const closeTab = (id: string) => {
  if (!isTabDirty(id)) { workspace.close(id); return; }
  workspace.activate(id);
  window.setTimeout(() => { if (confirmLeave(id)) workspace.close(id); }, 60);
};

const useTabs = () => {
  const state = useWorkspace();
  useSyncExternalStore(subscribeDirty, dirtyVersion, dirtyVersion);
  return state;
};

const DirtyDot = ({ label }: { label: string }) => <span role="img" aria-label={label} title={label} data-testid="ws-dirty" className="h-2 w-2 shrink-0 rounded-full bg-amber-500" />;

/** شريط التبويبات الثابت تحت القوائم على الكمبيوتر. */
export const WorkspaceTabStrip: React.FC<{ onAdd: () => void }> = ({ onAdd }) => {
  const { t } = useTranslation('workspace');
  const { tabs, activeId } = useTabs();
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => { listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [activeId]);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const step = (e.key === 'ArrowLeft') === (getComputedStyle(e.currentTarget).direction === 'rtl') ? 1 : -1;
    const next = tabs[(tabs.findIndex((tab) => tab.id === activeId) + step + tabs.length) % tabs.length];
    workspace.activate(next.id);
    window.setTimeout(() => listRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.focus(), 0);
  };

  return (
    <div data-testid="ws-strip" className="hidden h-[38px] border-t border-[#EFEDF4] bg-[#F4F3F8] px-5 lg:block print:hidden">
      <div className="mx-auto flex h-full max-w-[1680px] items-end gap-1">
        <div ref={listRef} role="tablist" aria-label={t('openScreens')} onKeyDown={onKeyDown} className="flex h-full min-w-0 items-end gap-1 overflow-x-auto hide-scrollbar">
          {tabs.map((tab) => {
            const active = tab.id === activeId;
            const label = tabLabel(tab);
            const home = tabLocation(tab).pathname === '/';
            return (
              <div
                key={tab.id}
                data-testid="ws-tab"
                onAuxClick={(e) => { if (e.button === 1) { e.preventDefault(); closeTab(tab.id); } }}
                className={`flex h-8 min-w-0 shrink-0 items-center rounded-t-[9px] border border-b-0 text-[12.5px] ${active ? 'border-[#D9CEF0] bg-white font-bold text-[#54349A]' : 'border-transparent font-semibold text-[#4C495E] hover:bg-white/70 hover:text-[#242333]'}`}
              >
                <button type="button" role="tab" aria-selected={active} tabIndex={active ? 0 : -1} title={label} onClick={() => workspace.activate(tab.id)} className={`flex h-full min-w-0 items-center gap-1.5 ${home ? 'px-3' : 'ps-3 pe-1'}`}>
                  {isTabDirty(tab.id) && <DirtyDot label={t('unsaved')} />}
                  {home && <Home className="h-3.5 w-3.5 shrink-0" />}
                  <span className="max-w-[190px] truncate">{label}</span>
                </button>
                {!home && (
                  <button type="button" data-testid="ws-tab-close" onClick={() => closeTab(tab.id)} aria-label={t('close', { title: label })} className="me-1.5 rounded p-1 text-[#68657A] hover:bg-[#EAE3F6] hover:text-[#54349A]"><X className="h-3.5 w-3.5" /></button>
                )}
              </div>
            );
          })}
        </div>
        <button type="button" data-testid="ws-add" onClick={onAdd} title={t('add')} aria-label={t('add')} className="mb-1 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[#68657A] hover:bg-white hover:text-[#54349A]"><Plus className="h-4 w-4" /></button>
        <MinimizedWindows />
      </div>
    </div>
  );
};

/** على الهاتف: زر بعدد الشاشات المفتوحة يفتح قائمتها؛ كل شاشة تبقى بعرض الجهاز كاملاً. */
export const WorkspaceSwitcher: React.FC<{ onAdd: () => void }> = ({ onAdd }) => {
  const { t } = useTranslation('workspace');
  const { tabs, activeId } = useTabs();
  const [open, setOpen] = useState(false);
  useEffect(() => { setOpen(false); }, [activeId]);
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);

  const row = (tab: WsTab) => {
    const label = tabLabel(tab);
    const active = tab.id === activeId;
    return (
      <div key={tab.id} data-testid="ws-switcher-row" className={`flex items-center rounded-xl border ${active ? 'border-[#54349A] bg-[#F4F1FA]' : 'border-[#E5E3EB] bg-white'}`}>
        <button type="button" aria-current={active || undefined} onClick={() => { setOpen(false); workspace.activate(tab.id); }} className="flex min-h-12 min-w-0 flex-1 items-center gap-2 px-3.5 text-start text-[15px] font-bold text-[#242333]">
          {isTabDirty(tab.id) && <DirtyDot label={t('unsaved')} />}
          <span className="min-w-0 break-words">{label}</span>
        </button>
        {tabLocation(tab).pathname !== '/' && (
          <button type="button" onClick={() => { setOpen(false); closeTab(tab.id); }} aria-label={t('close', { title: label })} className="inline-flex h-12 w-12 shrink-0 items-center justify-center text-[#68657A]"><X className="h-5 w-5" /></button>
        )}
      </div>
    );
  };

  return (
    <>
      <button type="button" data-testid="ws-switcher" onClick={() => setOpen(true)} aria-haspopup="dialog" aria-expanded={open} aria-label={`${t('openScreens')} (${tabs.length})`} className="relative inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[9px] border border-[#E5E3EB] bg-white text-[#4C495E] lg:hidden">
        <Layers2 className="h-4 w-4" />
        <span className="absolute -top-1 -start-1 flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-[#54349A] px-1 text-[10px] font-bold text-white ring-2 ring-white">{tabs.length}</span>
      </button>
      {open && createPortal(
        <div data-ws-global="" className="fixed inset-0 z-[1150] flex items-end bg-[#242333]/35 lg:hidden" onMouseDown={(e) => { if (e.target === e.currentTarget) setOpen(false); }}>
          <div role="dialog" aria-modal="true" aria-label={t('openScreens')} data-testid="ws-switcher-sheet" className="flex max-h-[80dvh] w-full flex-col rounded-t-2xl bg-[#F8F8FA] pb-[env(safe-area-inset-bottom)]">
            <div className="flex items-center justify-between ps-4 pe-2 pt-2">
              <h2 className="text-[17px] font-bold text-[#242333]">{t('openScreens')}</h2>
              <button type="button" aria-label={t('closeList')} onClick={() => setOpen(false)} className="inline-flex h-11 w-11 items-center justify-center text-[#68657A]"><X className="h-5 w-5" /></button>
            </div>
            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-2">{tabs.map(row)}</div>
            <div className="p-4 pt-2">
              <button type="button" onClick={() => { setOpen(false); onAdd(); }} className="inline-flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#54349A] text-[15px] font-bold text-white"><Plus className="h-5 w-5" /> {t('add')}</button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
};
