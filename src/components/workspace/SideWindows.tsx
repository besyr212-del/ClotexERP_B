import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Maximize2, Minimize2, Minus, PackageSearch, WalletCards, X } from 'lucide-react';
import { canAccessRoute } from '../../lib/permissionNav';
import { closeTopModal, findTopModal } from '../../lib/smartBack';
import { sideWindows, type SideWindow } from '../../lib/workspace/sideWindows';
import { usePermissions } from '../../hooks/usePermissions';
import { InquiryPanel } from '../inquiry/InquiryPanel';
import { PartyStatementPanel } from './PartyStatementPanel';
import { useWorkspace } from './WorkspaceRouter';

const DESKTOP = '(min-width: 1024px)';
const watchDesktop = (l: () => void) => { const mq = window.matchMedia(DESKTOP); mq.addEventListener('change', l); return () => mq.removeEventListener('change', l); };
const useDesktop = () => useSyncExternalStore(watchDesktop, () => window.matchMedia(DESKTOP).matches);
const useSideWindows = () => useSyncExternalStore(sideWindows.subscribe, sideWindows.get);
const ICON = { inquiry: PackageSearch, statement: WalletCards };

const useTitle = () => {
  const { t } = useTranslation('workspace');
  return (win: SideWindow) => (win.kind === 'statement' && win.name ? `${t('side.statement')} · ${win.name}` : t(`side.${win.kind}`));
};

/** الاستعلام متاح لمن يرى المخزون أو الكارتيلات. */
export const useCanInquire = () => {
  const { user } = usePermissions();
  return Boolean(user) && (canAccessRoute(user!, '/inventory/rolls') || canAccessRoute(user!, '/cartela'));
};

/** زر الاستعلام في رأس البرنامج، ومعه Alt+Q من أي شاشة. */
export const InquiryTrigger = () => {
  const { t } = useTranslation('workspace');
  const can = useCanInquire();
  useEffect(() => {
    if (!can) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey || e.code !== 'KeyQ') return;
      e.preventDefault();
      if (sideWindows.get().shown === 'inquiry') sideWindows.minimize(); else sideWindows.openInquiry();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [can]);
  if (!can) return null;
  return (
    <button type="button" data-testid="inquiry-trigger" onClick={() => sideWindows.openInquiry()} title={`${t('side.inquiry')} (Alt+Q)`} aria-label={t('side.inquiry')} className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[9px] border border-[#D9CEF0] bg-[#F4F1FA] px-2.5 text-xs font-bold text-[#54349A] transition hover:bg-[#EAE3F6] sm:px-3">
      <PackageSearch className="h-4 w-4 shrink-0" />
      <span className="hidden lg:inline">{t('side.inquiry')}</span>
    </button>
  );
};

/** النوافذ المصغّرة في آخر شريط التبويبات. */
export const MinimizedWindows = () => {
  const { t } = useTranslation('workspace');
  const { windows, shown } = useSideWindows();
  const title = useTitle();
  return (
    <div className="ms-auto flex h-full shrink-0 items-center gap-1.5 ps-2">
      {windows.filter((w) => w.kind !== shown).map((w) => {
        const Icon = ICON[w.kind];
        return (
          <span key={w.kind} className="inline-flex h-7 items-center rounded-lg border border-[#D9CEF0] bg-white text-[12.5px] font-bold text-[#54349A]">
            <button type="button" data-testid={`side-chip-${w.kind}`} onClick={() => sideWindows.show(w.kind)} title={t('side.reopen', { title: title(w) })} className="inline-flex h-full items-center gap-1.5 ps-2.5 pe-1"><Icon className="h-3.5 w-3.5 shrink-0" /><span className="max-w-[170px] truncate">{title(w)}</span></button>
            <button type="button" aria-label={t('close', { title: title(w) })} onClick={() => sideWindows.close(w.kind)} className="me-1 rounded p-1 text-[#68657A] hover:bg-[#EAE3F6]"><X className="h-3.5 w-3.5" /></button>
          </span>
        );
      })}
    </div>
  );
};

/** ارتفاع رأس البرنامج المتغيّر (شريط الفرع والتبويبات)، لتبدأ النافذة تحته تماماً. */
const useHeaderBottom = () => {
  const [bottom, setBottom] = useState(100);
  useEffect(() => {
    const header = document.querySelector<HTMLElement>('[data-testid="unified-topbar"]');
    if (!header) return undefined;
    const ro = new ResizeObserver(() => setBottom(header.offsetHeight));
    ro.observe(header);
    return () => ro.disconnect();
  }, []);
  return bottom;
};

const TOOL = 'inline-flex h-10 w-10 items-center justify-center rounded-lg text-[#4C495E] hover:bg-[#F4F1FA] hover:text-[#54349A]';

/** نافذة جانبية فوق أي شاشة: الشاشة تحتها تبقى كما هي وتُستعمل معها على الكمبيوتر، وعلى الهاتف تملأ العرض. */
export const SideWindows = () => {
  const { t } = useTranslation('workspace');
  const { windows, shown, wide } = useSideWindows();
  const { scope } = useWorkspace();
  const title = useTitle();
  const desktop = useDesktop();
  const top = useHeaderBottom();
  const [above, setAbove] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const current = windows.find((w) => w.kind === shown);
  const open = Boolean(current);

  const firstScope = useRef(scope);
  useEffect(() => { if (firstScope.current !== scope) { firstScope.current = scope; sideWindows.closeAll(); } }, [scope]);

  useEffect(() => {
    if (!open) return undefined;
    // فُتحت ونافذة من الشاشة ظاهرة (مثل نموذج الطلبية): تظهر فوقها؛ وإلا فقوائم الرأس والنوافذ اللاحقة فوقها
    const modal = findTopModal();
    setAbove(Boolean(modal && !modal.closest('[data-side-window-panel]')));
    document.body.dataset.sideWindow = '1';
    const header = document.querySelector('[data-testid="unified-topbar"]');
    const lower = () => setAbove(false);
    header?.addEventListener('pointerdown', lower, true);
    return () => { delete document.body.dataset.sideWindow; header?.removeEventListener('pointerdown', lower, true); };
  }, [open, current]);

  // أحداث النوافذ المنبثقة منها (طباعة، كاميرا) تصل عبر React ولا تخصّها: المستمع على العنصر نفسه
  useEffect(() => {
    const el = panelRef.current;
    if (!el || !open) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault(); e.stopPropagation();
      const modal = findTopModal();
      // نافذة فُتحت من هنا (طباعة، استعلام جماعي) والتركيز بقي على زرها: تُغلق هي أولاً
      if (modal && el.compareDocumentPosition(modal) & Node.DOCUMENT_POSITION_FOLLOWING && !el.contains(modal)) closeTopModal();
      else sideWindows.minimize();
    };
    el.addEventListener('keydown', onKey);
    return () => el.removeEventListener('keydown', onKey);
  }, [open]);

  if (!windows.length) return null;
  const leave = () => { if (!desktop) sideWindows.minimize(); };
  const Icon = current ? ICON[current.kind] : PackageSearch;

  return createPortal(
    <div data-ws-global="" className="print:hidden">
      <div
        ref={panelRef}
        data-side-window-panel=""
        data-testid="side-window"
        role={desktop ? 'region' : 'dialog'}
        aria-modal={desktop ? undefined : true}
        aria-label={current ? title(current) : undefined}
        hidden={!open}
        className={desktop
          ? `fixed bottom-0 end-0 flex max-w-full flex-col border-s border-[#D9CEF0] bg-white shadow-[0_0_28px_rgba(36,35,51,0.16)] ${above ? 'z-[1190]' : 'z-[45]'}`
          : 'fixed inset-0 z-[1140] flex flex-col bg-white pt-[env(safe-area-inset-top)]'}
        style={{ ...(open ? {} : { display: 'none' }), ...(desktop ? { top, width: wide ? 'min(1120px, calc(100vw - 48px))' : 480 } : {}) }}
      >
        <div className="flex min-h-12 items-center gap-2 border-b border-[#E5E3EB] bg-white ps-3 pe-1.5">
          <Icon className="h-[18px] w-[18px] shrink-0 text-[#54349A]" />
          <h2 className="min-w-0 flex-1 truncate text-[15px] font-bold text-[#242333]">{current && title(current)}</h2>
          {current && (
            <>
              <button type="button" data-nav-close="" data-testid="side-minimize" onClick={sideWindows.minimize} title={t('side.minimize')} aria-label={t('side.minimize')} className={TOOL}><Minus className="h-5 w-5" /></button>
              {desktop && <button type="button" data-testid="side-wide" onClick={sideWindows.toggleWide} title={t(wide ? 'side.restore' : 'side.widen')} aria-label={t(wide ? 'side.restore' : 'side.widen')} className={TOOL}>{wide ? <Minimize2 className="h-[18px] w-[18px]" /> : <Maximize2 className="h-[18px] w-[18px]" />}</button>}
              <button type="button" data-testid="side-close" onClick={() => sideWindows.close(current.kind)} title={t('side.close')} aria-label={t('side.close')} className={TOOL}><X className="h-5 w-5" /></button>
            </>
          )}
        </div>
        {windows.map((w) => (
          <div key={w.kind === 'inquiry' ? `inquiry-${w.nonce}` : `statement-${w.side}-${w.partyId}`} className={`min-h-0 flex-1 flex-col ${w.kind === shown ? 'flex' : 'hidden'}`}>
            {w.kind === 'inquiry'
              ? <InquiryPanel initialQuery={w.query} active={w.kind === shown} onLeave={leave} />
              : <PartyStatementPanel side={w.side} partyId={w.partyId} onLeave={leave} />}
          </div>
        ))}
      </div>
      {!open && !desktop && (
        <div className="fixed bottom-3 right-3 z-[60] mb-[var(--page-bottom-bar,0px)] flex flex-col items-end gap-2">
          {windows.map((w) => {
            const Chip = ICON[w.kind];
            return <button key={w.kind} type="button" data-testid={`side-pill-${w.kind}`} onClick={() => sideWindows.show(w.kind)} className="inline-flex min-h-11 max-w-[70vw] items-center gap-2 rounded-full border border-[#D9CEF0] bg-white px-4 text-[13px] font-bold text-[#54349A] shadow-lg"><Chip className="h-4 w-4 shrink-0" /><span className="truncate">{title(w)}</span></button>;
          })}
        </div>
      )}
    </div>,
    document.body,
  );
};
