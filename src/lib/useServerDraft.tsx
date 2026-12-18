import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useUnsavedChanges } from './smartBack';
import { WINDOW_ID } from './liveSync';
import {
  completeEntryDraft, discardEntryDraft, getEntryDraft, listEntryDrafts, saveEntryDraft,
  type EntryDraftKind, type EntryDraftSummary,
} from './api/entryDraftsApi';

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
    const unload = (e: BeforeUnloadEvent) => { if (optsRef.current.hasContent) { e.preventDefault(); e.returnValue = ''; } };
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
    if (o.elsewhere && !window.confirm('هذه المسودة مفتوحة الآن في نافذة/جهاز آخر. الاستكمال هنا ينقل التحرير إليك. متابعة؟')) return;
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

  // رجوع/مغادرة بينما المسودة لم تُحفظ على الخادم بعد: تحذير موحّد.
  useUnsavedChanges(enabled && hasContent && ['saving', 'offline', 'failed', 'stale', 'elsewhere'].includes(state), 'مسودة هذه الشاشة لم تُحفظ على الخادم بعد. هل تريد المغادرة؟');
  return { state, lastSavedAt, justSynced, offers, restoreOffer, discardOffer, finish, takeOver, loadServerCopy, draftId };
}

type Draft<T extends Record<string, unknown>> = ReturnType<typeof useServerDraft<T>>;

/** المؤشر الصغير + عرض المسودات السابقة + تنبيهات التعارض (ثابتة وغير مزعجة). */
export function DraftSyncUI<T extends Record<string, unknown>>({ draft, hasContent, label = 'مسودة' }: { draft: Draft<T>; hasContent: boolean; label?: string }) {
  const at = draft.lastSavedAt ? new Date(draft.lastSavedAt).toLocaleTimeString('ar', { hour: '2-digit', minute: '2-digit' }) : '';
  const text = draft.state === 'saving' ? 'جارٍ الحفظ…'
    : draft.state === 'offline' ? 'محفوظ محلياً بانتظار الاتصال'
    : draft.state === 'failed' ? 'تعذّر الحفظ على الخادم — محفوظ محلياً'
    : draft.state === 'ok' ? (draft.justSynced ? `تمت المزامنة ✓ ${at}` : `تم حفظ المسودة ✓ ${at}`)
    : draft.state === 'idle' ? 'مسودة محلية' : '';
  return (
    <>
      {!hasContent && draft.offers.length > 0 && (
        <div data-testid="restore-draft" className="fixed top-24 inset-x-0 mx-auto max-w-2xl z-[60] bg-amber-50 text-amber-900 p-4 rounded-xl border border-amber-300 font-bold shadow-2xl space-y-2" dir="rtl">
          <div>{label}ات غير مكتملة (محفوظة على هذا الجهاز و/أو على الخادم) — استكمل أو ألغِ:</div>
          {draft.offers.map((o) => (
            <div key={o.id} data-testid="draft-offer" className="flex items-center justify-between gap-2 text-sm">
              <span>{o.title || label} — {o.rollCount ? `${o.rollCount} سطر — ` : ''}{new Date(o.at).toLocaleString('ar')}{o.elsewhere ? ' — ⚠ مفتوحة الآن في نافذة/جهاز آخر' : ''}</span>
              <span className="flex gap-1">
                <button type="button" data-testid="restore-draft-yes" onClick={() => void draft.restoreOffer(o)} className="rounded-lg bg-amber-600 px-3 py-1 text-white">استكمال</button>
                <button type="button" data-testid="discard-draft" onClick={() => draft.discardOffer(o)} className="rounded-lg border border-amber-400 bg-white px-3 py-1">إلغاء</button>
              </span>
            </div>
          ))}
        </div>
      )}
      {hasContent && text && (
        <div data-testid="sync-state" data-state={draft.state} className="fixed bottom-4 left-4 z-[55] rounded-full border bg-white px-3 py-1 text-xs font-bold shadow" dir="rtl">{text}</div>
      )}
      {(draft.state === 'elsewhere' || draft.state === 'stale') && (
        <div data-testid="sync-conflict" className="fixed top-24 inset-x-0 mx-auto max-w-xl z-[60] bg-amber-50 text-amber-900 p-4 rounded-xl border border-amber-300 font-bold text-center shadow-2xl space-y-2" dir="rtl">
          <div>{draft.state === 'elsewhere' ? 'هذه المسودة مفتوحة الآن في نافذة/جهاز آخر؛ لن تُحفظ على الخادم من هنا حتى تستلم التحرير. ما أدخلته هنا محفوظ محلياً.' : 'توجد نسخة أحدث من هذه المسودة على الخادم (عُدّلت من نافذة/جهاز آخر). لم تُستبدل بنسختك الأقدم.'}</div>
          <div className="flex justify-center gap-2">
            <button type="button" data-testid="sync-take-over" onClick={draft.takeOver} className="rounded-lg bg-amber-600 px-4 py-1.5 text-white">{draft.state === 'elsewhere' ? 'استلام التحرير هنا' : 'الاحتفاظ بنسختي واستبدال نسخة الخادم'}</button>
            {draft.state === 'stale' && <button type="button" onClick={() => void draft.loadServerCopy()} className="rounded-lg border border-amber-400 bg-white px-4 py-1.5">تحميل نسخة الخادم</button>}
          </div>
        </div>
      )}
    </>
  );
}
