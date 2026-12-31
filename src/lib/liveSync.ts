import { useEffect, useRef } from 'react';
import { halfKey } from './workspace/sideHalf';
import { useWorkspaceTabActive } from './workspace/tabContext';
import { topicsForWrite } from './liveTopics';
import { apiFetch, getApiBaseUrl, getStoredToken } from './api/client';

/**
 * التحديث الحيّ بين النوافذ والأجهزة: اتصال SSE واحد لكل تبويب. الخادم يبثّ «مواضيع تغيّرت» فقط (بلا بيانات)،
 * وكل شاشة تعيد جلب ما تعرضه بطلباتها المعتادة (صلاحيات وعزل فرع محفوظان). لا يُعاد جلب أي شيء لتبويب مخفي حتى يظهر،
 * وأحداث النافذة نفسها لا تُعاد على الشاشة الظاهرة (حدّثت نفسها) لكنها تصل لتبويبات العمل الأخرى فيها. الحقول قيد الإدخال لا تُمسّ: الشاشات تحدّث القوائم/القراءات لا النماذج.
 */
export const WINDOW_ID: string = (() => {
  const key = halfKey('clotex.windowId');
  try {
    let w = sessionStorage.getItem(key);
    if (!w) { w = crypto.randomUUID(); sessionStorage.setItem(key, w); }
    return w;
  } catch { return crypto.randomUUID(); }
})();

let started = false;
let es: EventSource | null = null;
let retry = 5000;
let connectedOnce = false;
const dirty = new Set<string>();
// قناة بين تبويبات المتصفح نفسه: تبويب «قائد» واحد يفتح SSE (عبر Web Locks) ويعيد بثّ الأحداث لبقية التبويبات
// فلا يتضاعف الاتصال ولا الطلبات بعدد التبويبات المفتوحة.
const chan: BroadcastChannel | null = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('clotex-live') : null;

function deliver(topics: string[], sources?: string[]) {
  const own = sources?.length === 1 && sources[0] === WINDOW_ID;           // أجرت هذه النافذة العملية وحدّثت شاشتها الظاهرة
  if (document.hidden && !own) { topics.forEach((x) => dirty.add(x)); return; }   // التبويب المخفي لا يجلب شيئاً حتى يظهر
  window.dispatchEvent(new CustomEvent('clotex:live', { detail: { topics, own } }));
}
chan?.addEventListener('message', (e) => { const d = e.data as { topics?: string[]; sources?: string[] }; if (d?.topics) deliver(d.topics, d.sources); });

function announce(topics: string[], sources?: string[]) {
  chan?.postMessage({ topics, sources });
  deliver(topics, sources);
}

async function connect(leaderAlive: () => boolean) {
  if (!leaderAlive()) return;
  const base = getApiBaseUrl();
  if (!base || !getStoredToken()) { window.setTimeout(() => void connect(leaderAlive), 10_000); return; }
  try {
    const t = await apiFetch<{ ok: boolean; data: { ticket: string } }>('/api/live/ticket', { method: 'POST', body: '{}' });
    es = new EventSource(`${base}/api/live/stream?ticket=${encodeURIComponent(t.data.ticket)}&w=${encodeURIComponent(WINDOW_ID)}`);
    es.addEventListener('hello', () => {
      retry = 5000;
      // بعد انقطاع/إعادة تشغيل الخادم قد فاتتنا تحديثات: نعتبر كل المواضيع متغيّرة مرة واحدة
      if (connectedOnce) announce(['*']);
      connectedOnce = true;
    });
    es.addEventListener('change', (e) => {
      try { const d = JSON.parse((e as MessageEvent).data) as { topics: string[]; sources?: string[] }; announce(d.topics, d.sources); } catch { /* تجاهل */ }
    });
    es.onerror = () => { es?.close(); es = null; window.setTimeout(() => void connect(leaderAlive), retry + Math.random() * 1500); retry = Math.min(retry * 2, 60_000); };
  } catch (e) {
    // 401/403: لن يتغيّر بالتكرار — لا نُغرق الخادم بمحاولات؛ نعيد بعد 10 دقائق فقط
    const code = (e as { statusCode?: number }).statusCode;
    if (code === 401 || code === 403) { window.setTimeout(() => void connect(leaderAlive), 10 * 60_000); return; }
    window.setTimeout(() => void connect(leaderAlive), retry + Math.random() * 1500); retry = Math.min(retry * 2, 60_000);
  }
}

export function startLiveSync() {
  if (started || typeof window === 'undefined') return;
  started = true;
  let leader = false;
  if (typeof navigator !== 'undefined' && 'locks' in navigator) {
    // القائد: من يحصل على القفل يبقى ممسكاً به ما دام تبويبه مفتوحاً؛ إن أُغلق يتولى تبويب آخر
    void navigator.locks.request('clotex-live-leader', () => new Promise<void>(() => { leader = true; void connect(() => leader); }));
  } else { leader = true; void connect(() => leader); }
  // كتابة ناجحة من هذه النافذة تصل لتبويباتها ولنوافذ المتصفح نفسه مباشرة: لا تنتظر البثّ (قد يكون منقطعاً أو بلغ المستخدم حدّ الاتصالات)
  window.addEventListener('clotex:api-write', (e) => {
    const d = (e as CustomEvent<{ ok: boolean; path: string; method: string }>).detail;
    const topics = d?.ok ? topicsForWrite(d.method, d.path) : [];
    if (topics.length) announce(topics, [WINDOW_ID]);
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && dirty.size) { const t = [...dirty]; dirty.clear(); deliver(t); }
  });
  // انتظار بوابة الطلبات الثقيلة: لافتة صغيرة غير مزعجة (لا شيء يُفقد؛ إعادة المحاولة تلقائية)
  window.addEventListener('clotex:busy', (e) => {
    const d = (e as CustomEvent<{ attempt: number; of: number; message: string }>).detail; if (!d) return;
    let el = document.querySelector('[data-testid=busy-banner]') as HTMLElement | null;
    if (!el) { el = document.createElement('div'); el.setAttribute('data-testid', 'busy-banner'); el.setAttribute('role', 'status'); el.dir = 'rtl'; el.style.cssText = 'position:fixed;bottom:56px;left:16px;z-index:90;background:#eff6ff;border:1px solid #60a5fa;color:#1e3a8a;padding:8px 12px;border-radius:10px;font-weight:700;font-size:12px;box-shadow:0 6px 20px rgba(0,0,0,.15)'; document.body.appendChild(el); }
    el.textContent = `${d.message} (${d.attempt}/${d.of})`; window.setTimeout(() => el?.remove(), 12_000);
  });
  // تعارض نسخة مستند (409 STALE_DOCUMENT): لافتة واضحة لا تمسح ما أدخله المستخدم
  window.addEventListener('clotex:stale', (e) => {
    const msg = (e as CustomEvent<{ message: string }>).detail?.message; if (!msg) return;
    const el = document.createElement('div');
    el.setAttribute('role', 'alert'); el.setAttribute('data-testid', 'stale-banner'); el.dir = 'rtl';
    el.style.cssText = 'position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:100;max-width:640px;background:#fffbeb;border:1px solid #f59e0b;color:#78350f;padding:12px 16px;border-radius:12px;font-weight:700;box-shadow:0 10px 30px rgba(0,0,0,.2)';
    el.textContent = msg;
    const x = document.createElement('button'); x.textContent = '×'; x.style.cssText = 'margin-inline-start:12px;font-size:18px'; x.onclick = () => el.remove(); el.appendChild(x);
    document.body.appendChild(el); window.setTimeout(() => el.remove(), 20_000);
  });
}

/** يصل حدث العملية بعدها بلحظات؛ خلالها قد يكون المستخدم انتقل إلى تبويب آخر في النافذة نفسها. */
const OWN_CHANGE_WINDOW_MS = 10_000;
/** مهلة قصيرة تدمج عمليات حفظ متتالية من النافذة نفسها في جلب واحد. */
const OWN_REFRESH_MS = 300;

/** تُعيد استدعاء cb عند تغيّر أي موضوع من topics (مع حدّ أدنى بين استدعاءين كي لا تتراكم الطلبات). */
export function useLiveRefresh(topics: string[], cb: () => void, minGapMs = 6000) {
  useLive(topics, cb, minGapMs, false);
}

/**
 * لما هو خارج الشاشات (الجرس وعدّادات الشريط): الشاشة التي حفظت لا تحدّثه، فيصله أيضاً ما كتبته هذه النافذة نفسها،
 * ومباشرة بعد الحفظ لا بعد مهلة التحديثات القادمة من الأجهزة الأخرى.
 */
export function useLiveRefreshWithOwn(topics: string[], cb: () => void, minGapMs = 6000) {
  useLive(topics, cb, minGapMs, false, true);
}

/**
 * لشاشة أو نافذة تفصيل فيها حقول يعيد الجلب كتابتها: ما كتبه المستخدم ولم يحفظه لا يُمسّ.
 * يتوقف التحديث الحي من أول كتابة حتى يحفظ المستخدم من الشاشة نفسها (وعندها تجلب الشاشة بياناتها بنفسها).
 * تُعيد دالة تُستدعى حين يتغيّر النموذج بزر لا بكتابة (إضافة سطر أو حذفه).
 */
export function useLiveRefreshUnlessEditing(topics: string[], cb: () => void): () => void {
  return useLive(topics, cb, 6000, true);
}

function useLive(topics: string[], cb: () => void, minGapMs: number, holdWhileEditing: boolean, withOwn = false): () => void {
  const cbRef = useRef(cb); cbRef.current = cb;
  const key = topics.join(',');
  // تبويب عمل مخفي لا يجلب شيئاً؛ يُحدَّث مرة واحدة عند العودة إليه إن فاته تغيير
  const active = useWorkspaceTabActive();
  const activeRef = useRef(active); activeRef.current = active;
  const missed = useRef(false);
  const editing = useRef(false);
  useEffect(() => {
    if (!holdWhileEditing) return undefined;
    const mark = () => { if (activeRef.current) editing.current = true; };
    window.addEventListener('input', mark, true);
    return () => window.removeEventListener('input', mark, true);
  }, [holdWhileEditing]);
  /** متى عاد المستخدم إلى هذا التبويب (0 = لم يغادره منذ فتحه). */
  const activatedAt = useRef(0);
  const wasActive = useRef(active);
  useEffect(() => {
    if (active && !wasActive.current) activatedAt.current = Date.now();
    wasActive.current = active;
    if (!active || !missed.current || editing.current) return;
    missed.current = false; cbRef.current();
  }, [active]);
  useEffect(() => {
    let last = 0; let timer: number | undefined;
    const h = (e: Event) => {
      const { topics: got, own } = (e as CustomEvent<{ topics: string[]; own?: boolean }>).detail;
      if (!got.includes('*') && !got.some((t) => topics.includes(t))) return;
      if (!activeRef.current) { missed.current = true; return; }
      if (own && withOwn) {
        window.clearTimeout(timer);
        timer = window.setTimeout(() => { timer = undefined; last = Date.now(); cbRef.current(); }, OWN_REFRESH_MS);
        return;
      }
      // عملية من هذه النافذة: الشاشة التي نفّذتها حدّثت نفسها، إلا إذا انتقل إليها المستخدم للتو بعد الحفظ في تبويب آخر
      if (own && Date.now() - activatedAt.current > OWN_CHANGE_WINDOW_MS) { editing.current = false; return; }
      if (editing.current) return;
      if (timer !== undefined) return;                                   // جلب مجدول بالفعل: الأحداث الإضافية تُدمج فيه
      // أول حدث بعد هدوء: بعد 0.3–1.5ث عشوائياً (لا تتزامن عشرات الشاشات)، وما بعده لا يتجاوز مرة كل minGapMs
      const wait = Math.max(300 + Math.random() * 1200, last + minGapMs - Date.now());
      timer = window.setTimeout(() => { timer = undefined; last = Date.now(); if (editing.current) return; if (activeRef.current) cbRef.current(); else missed.current = true; }, wait);
    };
    window.addEventListener('clotex:live', h);
    return () => { window.removeEventListener('clotex:live', h); window.clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, minGapMs, withOwn]);
  return useRef(() => { editing.current = true; }).current;
}
