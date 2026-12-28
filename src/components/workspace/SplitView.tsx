import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Columns2, Loader2, X } from 'lucide-react';
import { IS_SIDE, SIDE_NAME, otherHalf } from '../../lib/workspace/sideHalf';
import { SPLIT_MIN_WIDTH, applyHalfWidth, splitView } from '../../lib/workspace/splitView';
import { useWorkspace } from './WorkspaceRouter';

const useSplitUrl = () => useSyncExternalStore(splitView.subscribe, splitView.get);

const ICON_BUTTON = 'inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-[9px] border border-[#E5E3EB] bg-white text-[#4C495E] transition hover:bg-[#F4F3F8] hover:text-[#242333]';

/** في رأس الشاشة الأساسية: يفتح شاشة ثانية بجانبها. وفي رأس الثانية: يغلقها. */
export const SplitButton = () => {
  const { t } = useTranslation('workspace');
  const url = useSplitUrl();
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
  if (url !== null || !wide) return null;
  return (
    <button type="button" data-testid="split-open" onClick={splitView.open} title={t('split.open')} aria-label={t('split.open')} className={ICON_BUTTON}>
      <Columns2 className="h-4 w-4" />
    </button>
  );
};

/** النصف الثاني: البرنامج كاملاً في إطار، فتعمل كل شاشة فيه كما تعمل وحدها. */
const SideHalf = ({ url }: { url: string }) => {
  const { t } = useTranslation('workspace');
  const [src] = useState(url);
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed'>('loading');

  useLayoutEffect(applyHalfWidth, []);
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
    <section data-ws-global="" data-testid="split-side" aria-label={t('split.second')} className="fixed inset-y-0 left-full w-full border-l-2 border-[#D9CEF0] bg-[#F8F8FA] print:hidden">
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
