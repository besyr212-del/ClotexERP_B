import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import i18n from '../i18n/config';
import { useUnsavedChanges } from './smartBack';
import { isUnloadApproved } from './workspace/dirtyTabs';
import { WINDOW_ID } from './liveSync';
import {
  completeEntryDraft, discardEntryDraft, getEntryDraft, listEntryDrafts, saveEntryDraft,
  type EntryDraftKind, type EntryDraftSummary,
} from './api/entryDraftsApi';
import { localizeServerDraftTitle } from './serverDraftI18n';

export { localizeServerDraftTitle };

/**
 * حفظ تلقائي عام للمسودات (محلي + خادم) لأي نموذج إدخال طويل:
 *  - نسخة محلية بمفتاح خاص بكل مسودة (نافذتان بالمتصفح نفسه لا تكتب إحداهما فوق الأخرى).
 *  - نسخة على الخادم تُستعاد من أي جهاز؛ لا تُستبدل نسخة أحدث بأقدم؛ نافذة واحدة فعّالة للمسودة.
 *  - عند انقطاع الاتصال يستمر المحلي وتُزامَن النسخة بعد عودته.
 *  - المسودة لا تمسّ المخزون ولا المحاسبة، واستعادتها لا تنشئ مستنداً (المستند لا يُنشأ إلا بحفظ المستخدم).
 * النموذج يعطي snapshot (كائن JSON) و hasContent، ويستقبل onRestore(snapshot)، ويستدعي finish() بعد نجاح حفظ المستند.
 */
export type DraftSyncState = 'idle' | 'saving' | 'ok' | 'offline' | 'elsewhere' | 'stale' | 'failed';
type Stored<T> = { draftId: string; baseVersion: number; openWindow: string; openAt: number; savedAt: number; data: T };
export interface DraftOffer<T> { id: string; rollCount: number; at: number; title: string | null; local?: Stored<T>; server?: EntryDraftSummary; elsewhere: boolean }

export function useServerDraft<T extends Record<string, unknown>>(opts: {
  kind: EntryDraftKind; scope: string; enabled: boolean; hasContent: boolean; snapshot: T; countOf?: (s: T) => number;
  title?: string; onRestore: (s: T) => void;
}) {
  const { kind, scope, enabled, hasContent } = opts;
  const prefix = `clotex.draft.v1:${kind}:${scope}:`;
  const [draftId, setDraftId] = useState<string>(() => crypto.randomUUID());
  const idRef = useRef(draftId); idRef.current = draftId;
  const versionRef = useRef(0);
  const snapRef = useRef(opts.snapshot); snapRef.current = opts.snapshot;
  const optsRef = useRef(opts); optsRef.current = opts;
  const [state, setState] = useState<DraftSyncState>('idle');
  const [lastSavedAt, setLastSavedAt] = useState<number | null>(null);
  const [justSynced, setJustSynced] = useState(false);
  const [localOffers, setLocalOffers] = useState<Array<Stored<T>>>([]);
  const [serverOffers, setServerOffers] = useState<EntryDraftSummary[]>([]);
  const hadRef = useRef(false), wasOfflineRef = useRef(false), forceRef = useRef(false), pushingRef = useRef(false), againRef = useRef(false);
  const stateRef = useRef(state); stateRef.current = state;
  const serialized = useMemo(() => (enabled && hasContent ? JSON.stringify(opts.snapshot) : ''), [enabled, hasContent, opts.snapshot]);

  const clearLocal = useCallback(() => { try { localStorage.removeItem(prefix + idRef.current); } catch { /* */ } }, [prefix]);

  // عروض الاستعادة عند الفتح (محلية + خادم)
  useEffect(() => {
    if (!enabled) return;
    try {
      const found: Array<Stored<T>> = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i); if (!k || !k.startsWith(prefix)) continue;
        try { const st = JSON.parse(localStorage.getItem(k) ?? '') as Stored<T>; if (st?.draftId && st.draftId !== idRef.current && st.data) found.push(st); } catch { /* تالفة */ }
      }
      setLocalOffers(found.sort((a, b) => b.savedAt - a.savedAt));
    } catch { /* */ }
    void listEntryDrafts(kind).then((l) => setServerOffers(l.filter((x) => x.id !== idRef.current))).catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  const push = useCallback(async (force = false): Promise<void> => {
    if (pushingRef.current) { againRef.current = true; if (force) forceRef.current = true; return; }
    const o = optsRef.current; if (!o.enabled || !o.hasContent) return;
    pushingRef.current = true; setState('saving');
    try {
      const snap = snapRef.current;
      const r = await saveEntryDraft(idRef.current, {
        kind: o.kind, title: o.title, payload: { data: snap } as unknown as Record<string, unknown>, rollCount: o.countOf ? o.countOf(snap) : 0,
        baseVersion: versionRef.current, windowId: WINDOW_ID, force: force || forceRef.current || undefined,
      });
      forceRef.current = false; versionRef.current = r.version; setState('ok'); setLastSavedAt(Date.now());
      if (wasOfflineRef.current) { wasOfflineRef.current = false; setJustSynced(true); window.setTimeout(() => setJustSynced(false), 6000); }
    } catch (e) {
      const body = (e as { body?: { code?: string; serverVersion?: number; lastWindow?: string } }).body; const code = body?.code;
      if (code === 'DRAFT_STALE' && body?.lastWindow === WINDOW_ID && typeof body.serverVersion === 'number') { versionRef.current = body.serverVersion; againRef.current = true; }
      else {
        const status = (e as { statusCode?: number }).statusCode ?? 0;
        const next: DraftSyncState = code === 'DRAFT_OPEN_ELSEWHERE' ? 'elsewhere' : code === 'DRAFT_STALE' ? 'stale' : status === 0 ? 'offline' : 'failed';
        if (next === 'offline') wasOfflineRef.current = true;
        setState(next);
      }
    } finally {
      pushingRef.current = false;
      if (againRef.current) { againRef.current = false; void push(); }
    }
  }, []);

  // حفظ محلي فوري + خادم بعد 2.5ث من آخر تغيير
  useEffect(() => {
    if (!enabled) return;
    if (!hasContent) { if (hadRef.current) { hadRef.current = false; clearLocal(); void discardEntryDraft(idRef.current).catch(() => undefined); } return; }
    hadRef.current = true;
    try {
      const st: Stored<T> = { draftId: idRef.current, baseVersion: versionRef.current, openWindow: WINDOW_ID, openAt: Date.now(), savedAt: Date.now(), data: snapRef.current };
      localStorage.setItem(prefix + idRef.current, JSON.stringify(st));
    } catch { /* امتلاء التخزين */ }
    if (stateRef.current === 'elsewhere' || stateRef.current === 'stale') return;
    const t = window.setTimeout(() => void push(), 2500);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serialized, enabled, hasContent]);

  // نبض (45ث) + عودة الاتصال + تحذير قبل الإغلاق
  useEffect(() => {
    if (!enabled) return;
    const beat = window.setInterval(() => { if (optsRef.current.hasContent && ['ok', 'offline', 'failed'].includes(stateRef.current)) void push(); }, 45_000);
    const online = () => { if (optsRef.current.hasContent && !['elsewhere', 'stale'].includes(stateRef.current)) void push(); };
    const unload = (e: BeforeUnloadEvent) => { if (!isUnloadApproved() && optsRef.current.hasContent) { e.preventDefault(); e.returnValue = ''; } };
    window.addEventListener('online', online); window.addEventListener('beforeunload', unload);
    return () => { window.clearInterval(beat); window.removeEventListener('online', online); window.removeEventListener('beforeunload', unload); };
  }, [enabled, push]);

  const applyRestore = useCallback((id: string, base: number, data: T) => {
    idRef.current = id; setDraftId(id); versionRef.current = base; forceRef.current = true; hadRef.current = true;
    setLocalOffers([]); setServerOffers([]); setState('idle');
    optsRef.current.onRestore(data);
  }, []);

  const offers: Array<DraftOffer<T>> = useMemo(() => {
    const m = new Map<string, DraftOffer<T>>();
    for (const l of localOffers) m.set(l.draftId, { id: l.draftId, rollCount: optsRef.current.countOf ? optsRef.current.countOf(l.data) : 0, at: l.savedAt, title: null, local: l, elsewhere: !!l.openWindow && l.openWindow !== WINDOW_ID && Date.now() - (l.openAt ?? 0) < 60_000 });
    for (const sv of serverOffers) {
      const o = m.get(sv.id); const elsewhere = sv.openElsewhere && sv.openWindow !== WINDOW_ID;
      if (o) { o.server = sv; o.elsewhere = o.elsewhere || elsewhere; if ((o.local?.baseVersion ?? 0) < sv.version) { o.rollCount = sv.rollCount; o.at = new Date(sv.updatedAt).getTime(); } }
      else m.set(sv.id, { id: sv.id, rollCount: sv.rollCount, at: new Date(sv.updatedAt).getTime(), title: sv.title, server: sv, elsewhere });
    }
    return [...m.values()].sort((a, b) => b.at - a.at);
  }, [localOffers, serverOffers]);

  const restoreOffer = useCallback(async (o: DraftOffer<T>) => {
    if (o.elsewhere && !window.confirm(i18n.t('serverDraft.confirmTakeOver', { ns: 'common' }))) return;
    const localNewer = o.local && (!o.server || (o.local.baseVersion ?? 0) >= o.server.version);
    if (localNewer && o.local) { applyRestore(o.local.draftId, o.local.baseVersion ?? 0, o.local.data); return; }
    if (o.server) { const d = await getEntryDraft(o.server.id); const payload = d.payload as unknown as { data?: T }; if (payload?.data) applyRestore(o.server.id, d.version, payload.data); }
  }, [applyRestore]);

  const discardOffer = useCallback((o: DraftOffer<T>) => {
    try { localStorage.removeItem(prefix + o.id); } catch { /* */ }
    void discardEntryDraft(o.id).catch(() => undefined);
    setLocalOffers((l) => l.filter((x) => x.draftId !== o.id)); setServerOffers((l) => l.filter((x) => x.id !== o.id));
  }, [prefix]);

  /** بعد نجاح حفظ المستند الفعلي فقط: تُغلق المسودة (لا تُستعاد ولا تتكرر). */
  const finish = useCallback(() => {
    clearLocal(); void completeEntryDraft(idRef.current).catch(() => undefined);
    const nid = crypto.randomUUID(); idRef.current = nid; setDraftId(nid); versionRef.current = 0; hadRef.current = false; setState('idle');
  }, [clearLocal]);

  const takeOver = useCallback(() => void push(true), [push]);
  const loadServerCopy = useCallback(async () => {
    try { const d = await getEntryDraft(idRef.current); const p = d.payload as unknown as { data?: T }; if (p?.data) applyRestore(idRef.current, d.version, p.data); } catch { /* */ }
  }, [applyRestore]);

  const { t } = useTranslation('common');
  // رجوع/مغادرة بينما المسودة لم تُحفظ على الخادم بعد: تحذير موحّد.
  useUnsavedChanges(enabled && hasContent && ['saving', 'offline', 'failed', 'stale', 'elsewhere'].includes(state), t('serverDraft.unsavedLeaveConfirm'));
  return { state, lastSavedAt, justSynced, offers, restoreOffer, discardOffer, finish, takeOver, loadServerCopy, draftId };
}

type Draft<T extends Record<string, unknown>> = ReturnType<typeof useServerDraft<T>>;

/** زر علوي اختياري يظهر فقط عند وجود مسودات غير مكتملة، ويفتح قائمة هادئة للاستكمال أو الإلغاء. */
export function DraftOffersMenuButton<T extends Record<string, unknown>>({
  draft,
  hasContent,
  label,
}: {
  draft: Draft<T>;
  hasContent: boolean;
  label?: string;
}) {
  const { t, i18n: activeI18n } = useTranslation('common');
  const isTr = (activeI18n.language ?? '').startsWith('tr');
  const resolvedLabel = label ?? t('serverDraft.defaultLabel');
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open]);

  if (hasContent || draft.offers.length === 0) return null;

  return (
    <div className="relative inline-flex" dir={isTr ? 'ltr' : 'rtl'}>
      <button
        type="button"
        data-testid="draft-offers-trigger"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="dialog"
        className="inline-flex items-center gap-1.5 rounded-[9px] border border-[#D9CEF0] bg-[#F4F1FA] px-3 py-2 text-xs font-semibold text-[#54349A] transition hover:bg-[#EAE3F6]"
      >
        <span>{t('serverDraft.incompleteDrafts')}</span>
        <span className="rounded-full bg-[#54349A] px-1.5 py-0.5 text-[10px] font-bold text-white cx-tabular">
          {draft.offers.length}
        </span>
      </button>

      {open && (
        <>
          <div className="fixed inset-0 z-[90]" onMouseDown={() => setOpen(false)} />
          <div
            role="dialog"
            aria-modal="true"
            aria-label={t('serverDraft.incompleteDrafts')}
            data-testid="draft-offers-popover"
            className={`absolute ${isTr ? 'right-0' : 'left-0'} top-[calc(100%+8px)] z-[100] w-[360px] max-w-[90vw] rounded-[12px] border border-[#E5E3EB] bg-white p-3 shadow-xl`}
          >
            <div className="mb-2 flex items-center justify-between border-b border-[#EFEDF4] pb-2">
              <p className="text-xs font-bold text-[#242333]">{t('serverDraft.incompleteDraftsCount', { count: draft.offers.length })}</p>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="rounded-md px-1.5 py-0.5 text-xs text-[#68657A] hover:bg-[#F4F3F8]"
              >
                {t('serverDraft.close')}
              </button>
            </div>
            <div className="max-h-64 space-y-2 overflow-y-auto custom-scrollbar">
              {draft.offers.map((o) => (
                <div
                  key={o.id}
                  data-testid="draft-offer"
                  className="rounded-[9px] border border-[#E5E3EB] bg-[#F8F8FA] p-2.5 text-xs"
                >
                  <p className="font-semibold text-[#242333]">{localizeServerDraftTitle(o.title, resolvedLabel, activeI18n.language)}</p>
                  <p className="mt-0.5 text-[11px] text-[#68657A] cx-tabular">
                    {o.rollCount ? `${t('serverDraft.linesCount', { count: o.rollCount })} · ` : ''}
                    {new Date(o.at).toLocaleString(isTr ? 'tr-TR' : 'ar')}
                    {o.elsewhere ? ` · ${t('serverDraft.openElsewhereShort')}` : ''}
                  </p>
                  <div className="mt-2 flex items-center gap-1.5">
                    <button
                      type="button"
                      data-testid="restore-draft-yes"
                      onClick={() => {
                        setOpen(false);
                        void draft.restoreOffer(o);
                      }}
                      className="rounded-[7px] bg-[#54349A] px-3 py-1 text-[11px] font-semibold text-white transition hover:bg-[#462A84]"
                    >
                      {t('serverDraft.resume')}
                    </button>
                    <button
                      type="button"
                      data-testid="discard-draft"
                      onClick={() => draft.discardOffer(o)}
                      className="rounded-[7px] border border-[#E5E3EB] bg-white px-3 py-1 text-[11px] font-semibold text-[#4C495E] transition hover:bg-[#F4F3F8]"
                    >
                      {t('serverDraft.discard')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

/** المؤشر الصغير + تنبيهات التعارض فقط (تم إلغاء الصندوق الأصفر المنبثق تلقائياً واستبداله بزر DraftOffersMenuButton). */
export function DraftSyncUI<T extends Record<string, unknown>>({ draft, hasContent, texts, inline = false }: {
  draft: Draft<T>; hasContent: boolean; label?: string;
  /** نصوص بديلة لحالة الحفظ التلقائي (كي لا تُفهم كأن المستند نفسه حُفظ). */
  texts?: Record<'saving' | 'ok' | 'idle' | 'offline' | 'failed', string>;
  /** داخل الصفحة بدل العائم أسفل الشاشة (حيث يوجد شريط سفلي ثابت). */
  inline?: boolean;
}) {
  const { t, i18n: activeI18n } = useTranslation('common');
  const isTr = (activeI18n.language ?? '').startsWith('tr');
  const at = draft.lastSavedAt ? new Date(draft.lastSavedAt).toLocaleTimeString(isTr ? 'tr-TR' : 'ar', { hour: '2-digit', minute: '2-digit' }) : '';
  const custom = texts && draft.state in texts ? texts[draft.state as keyof typeof texts] : '';
  const text = custom ? `${custom}${draft.state === 'ok' ? ` ${at}` : ''}`
    : draft.state === 'saving' ? t('serverDraft.saving')
    : draft.state === 'offline' ? t('serverDraft.offline')
    : draft.state === 'failed' ? t('serverDraft.failed')
    : draft.state === 'ok' ? (draft.justSynced ? t('serverDraft.syncedAt', { at }) : t('serverDraft.savedAt', { at }))
    : draft.state === 'idle' ? t('serverDraft.localIdle') : '';
  return (
    <>
      {hasContent && text && (
        <div data-testid="sync-state" data-state={draft.state} className={`${inline ? '' : 'fixed bottom-4 left-4 z-[55] shadow-sm '}rounded-full border border-[#E5E3EB] bg-white px-3 py-1 text-xs font-semibold text-[#4C495E]`} dir={inline ? undefined : (isTr ? 'ltr' : 'rtl')}>{text}</div>
      )}
      {(draft.state === 'elsewhere' || draft.state === 'stale') && (
        <div role="dialog" aria-modal="true" data-testid="sync-conflict" className="fixed top-20 inset-x-0 mx-auto max-w-xl z-[60] bg-white text-[#242333] p-4 rounded-[12px] border border-amber-300 font-semibold text-center shadow-xl space-y-2" dir={isTr ? 'ltr' : 'rtl'}>
          <div className="text-sm">{draft.state === 'elsewhere' ? t('serverDraft.elsewhereConflict') : t('serverDraft.staleConflict')}</div>
          <div className="flex justify-center gap-2">
            <button type="button" data-testid="sync-take-over" onClick={draft.takeOver} className="rounded-[9px] bg-[#54349A] px-4 py-1.5 text-xs font-semibold text-white">{draft.state === 'elsewhere' ? t('serverDraft.takeOverHere') : t('serverDraft.keepMineReplaceServer')}</button>
            {draft.state === 'stale' && <button type="button" onClick={() => void draft.loadServerCopy()} className="rounded-[9px] border border-[#E5E3EB] bg-white px-4 py-1.5 text-xs font-semibold text-[#242333]">{t('serverDraft.loadServerCopy')}</button>}
          </div>
        </div>
      )}
    </>
  );
}
