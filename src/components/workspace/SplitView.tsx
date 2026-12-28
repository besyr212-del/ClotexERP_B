import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Columns2, Loader2, PanelsTopLeft, X } from 'lucide-react';
import { RowActionsMenu, type RowActionItem } from '../common/RowActionsMenu';
import { IS_SIDE, SIDE_NAME, otherHalf } from '../../lib/workspace/sideHalf';
import { splitPairs } from '../../lib/workspace/splitPairs';
import { SPLIT_MIN_WIDTH, applyShare, applySplitWidth, previewShare, splitView } from '../../lib/workspace/splitView';
import { tabLocation, workspace } from '../../lib/workspace/workspaceStore';
import { useWorkspace } from './WorkspaceRouter';

const useSplitUrl = () => useSyncExternalStore(splitView.subscribe, splitView.get);

const ICON_BUTTON = 'inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[9px] border border-[#E5E3EB] bg-white text-[#4C495E] transition hover:bg-[#F4F3F8] hover:text-[#242333]';

/** في رأس الشاشة الأساسية: شاشة ثانية بجانبها أو أحد اختصارات المحاسب. وفي رأس الثانية: يغلقها. */
export const SplitButton = ({ canOpen = () => true }: { canOpen?: (path: string) => boolean }) => {
  const { t } = useTranslation('workspace');
  const url = useSplitUrl();
  const { tabs, activeId } = useWorkspace();
  const [wide, setWide] = useState(false);
  useEffect(() => {
    if (!splitView.available()) return undefined;
    const mq = window.matchMedia(`(min-width: ${SPLIT_MIN_WIDTH}px)`);
    const read = () => setWide(mq.matches);
    read();
    mq.addEventListener('change', read);
    return () => mq.removeEventListener('change', read);
  }, []);

  if (IS_SIDE) {
    return (
      <button type="button" data-testid="split-close" onClick={() => otherHalf()?.closeSplit()} title={t('split.close')} aria-label={t('split.close')} className="inline-flex h-9 shrink-0 items-center gap-1 rounded-[9px] border border-[#D9CEF0] bg-[#F4F1FA] px-2.5 text-[12.5px] font-bold text-[#54349A] transition hover:bg-[#EAE3F6]">
        <X className="h-4 w-4" /> {t('split.closeShort')}
      </button>
    );
  }
  if (url === null && !wide) return null;
  const tab = tabs.find((x) => x.id === activeId);
  const here = tab ? tabLocation(tab) : { pathname: '/', search: '' };
  const items: RowActionItem[] = [
    url === null
      ? { key: 'open', label: t('split.open'), icon: Columns2, onClick: splitView.open, testId: 'split-open' }
      : { key: 'close', label: t('split.close'), icon: X, onClick: () => { window.dispatchEvent(new Event('clotex:close-split')); }, testId: 'split-close-main' },
    ...splitPairs(here, canOpen).map((pair) => ({
      key: pair.key,
      label: t(`split.pair.${pair.key}`),
      icon: PanelsTopLeft,
      testId: `split-pair-${pair.key}`,
      // الشاشة الظاهرة نفسها تبقى كما هي بفلاترها
      onClick: () => { if (here.pathname !== pair.main && !here.pathname.startsWith(`${pair.main}/`)) workspace.open(pair.main); splitView.openBeside(pair.side); },
    })),
  ];
  return <RowActionsMenu testId="split-menu" ariaLabel={t('split.menu')} label={<Columns2 className="h-4 w-4" />} triggerClassName={ICON_BUTTON} items={items} />;
};

const STEP = 0.05;
/** يُسحب بالفأرة أو اللمس، وبأسهم لوحة المفاتيح؛ ونقرتان تعيدان التساوي. */
const SplitDivider = () => {
  const { t } = useTranslation('workspace');
  const share = useSyncExternalStore(splitView.subscribe, splitView.share);
  const [dragging, setDragging] = useState(false);
  const settle = (next: number) => { splitView.setShare(next); applyShare(); };
  const shareAt = (clientX: number) => clientX / document.documentElement.clientWidth;
  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={t('split.resize')}
      title={t('split.resize')}
      aria-valuenow={Math.round(share * 100)}
      data-testid="split-divider"
      onPointerDown={(e) => { if (e.button !== 0) return; e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId); setDragging(true); }}
      onPointerMove={(e) => { if (dragging) previewShare(shareAt(e.clientX)); }}
      onPointerUp={(e) => { if (!dragging) return; setDragging(false); settle(shareAt(e.clientX)); }}
      onPointerCancel={() => { setDragging(false); applyShare(); }}
      onDoubleClick={() => settle(0.5)}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        settle(share + (e.key === 'ArrowRight' ? STEP : -STEP));
      }}
      className="group absolute inset-y-0 -left-1.5 z-10 flex w-3 cursor-col-resize touch-none items-center justify-center outline-none"
    >
      <span className={`h-full transition-all ${dragging ? 'w-1 bg-[#54349A]' : 'w-0.5 bg-[#D9CEF0] group-hover:w-1 group-hover:bg-[#54349A] group-focus-visible:w-1 group-focus-visible:bg-[#54349A]'}`} />
      <span className="absolute h-10 w-1.5 rounded-full bg-[#54349A]" />
    </div>
  );
};

/** النصف الثاني: البرنامج كاملاً في إطار، فتعمل كل شاشة فيه كما تعمل وحدها. */
const SideHalf = ({ url }: { url: string }) => {
  const { t } = useTranslation('workspace');
  const [src] = useState(url);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');

  useLayoutEffect(applySplitWidth, []);
  useEffect(() => {
    const started = Date.now();
    const timer = window.setInterval(() => {
      if (otherHalf()) { setStatus('ready'); window.clearInterval(timer); }
      else if (Date.now() - started > 20_000) setStatus('failed');
    }, 200);
    return () => window.clearInterval(timer);
  }, []);
  useEffect(() => {
    const close = () => { if (!otherHalf()?.dirty() || window.confirm(t('split.leave'))) splitView.close(); };
    window.addEventListener('clotex:close-split', close);
    return () => window.removeEventListener('clotex:close-split', close);
  }, [t]);

  return createPortal(
    <section data-ws-global="" data-testid="split-side" aria-label={t('split.second')} className="fixed inset-y-0 left-full w-[calc(100vw-var(--split-main))] bg-[#F8F8FA] print:hidden">
      <SplitDivider />
      <iframe name={SIDE_NAME} src={src} title={t('split.second')} allow="camera; clipboard-read; clipboard-write" className="h-full w-full" />
      {status !== 'ready' && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 bg-[#F8F8FA] p-6 text-center">
          {status === 'loading'
            ? <Loader2 className="h-6 w-6 animate-spin text-[#54349A]" aria-label={t('split.loading')} />
            : <p role="alert" className="text-[14px] font-bold text-rose-800">{t('split.failed')}</p>}
          <button type="button" onClick={splitView.close} className="min-h-10 rounded-[9px] border border-[#E5E3EB] bg-white px-4 text-[13px] font-bold text-[#4C495E]">{t('split.close')}</button>
        </div>
      )}
    </section>,
    document.body,
  );
};

export const SplitView = () => {
  const url = useSplitUrl();
  const { scope } = useWorkspace();
  if (IS_SIDE || url === null || !scope) return null;
  return <SideHalf key={scope} url={url} />;
};
