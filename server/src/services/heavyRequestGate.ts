import type { FastifyInstance } from 'fastify';

/**
 * بوابة الطلبات الثقيلة: كشوف الحساب والأرصدة والتقارير تُنفَّذ بتزامن محدود (HEAVY_MAX، افتراضياً 5 من مجمّع 20 اتصالاً)،
 * والزائد يُصَفّ بالدور (حتى 25ث) بدل أن يستهلك كل الاتصالات. فيبقى للعمل اليومي (إدخال/بيع/تسعير) اتصالات حرّة دائماً.
 * لا تمسّ بيانات ولا نتائج: تؤخّر التنفيذ فقط. غير مفعّلة بالاختبارات.
 */
const PARTY_LOG_EXPORT_RE = /^\/api\/party-logs\/(?:customers|suppliers)\/(?:export|print)/;
const HEAVY: RegExp[] = [
  /^\/api\/customers\/[^/]+\/statement/, /^\/api\/suppliers\/[^/]+\/statement/, /^\/api\/party-balances/, /^\/api\/accounting-reports/,
  /^\/api\/accounts-tree\/statement/, /^\/api\/accounts-tree\/balances/, /^\/api\/reports\//, /^\/api\/partner-accounts\/[^/]*\/?statement/,
  /^\/api\/finance\/(trial|balance|ledger|reports)/,
  PARTY_LOG_EXPORT_RE,
];
/** N-0244: طلبات POST ثقيلة القراءة (نطاقات كشوف الحساب الجماعية) تمر بنفس البوابة. */
const HEAVY_POST: RegExp[] = [/^\/api\/(?:customers|suppliers)\/statement-ranges$/];
const MAX = Math.max(1, Number(process.env.HEAVY_MAX ?? 5));
const MAX_PARTY_EXPORT = Math.max(1, Number(process.env.PARTY_LOG_EXPORT_MAX ?? (MAX >= 5 ? MAX - 2 : MAX - 1)));
const MAX_WAIT_MS = Math.max(100, Number(process.env.HEAVY_MAX_WAIT_MS ?? 25_000));
let active = 0;
let exportActive = 0;
const stat = { total: 0, queuedEver: 0, rejected: 0, waitMsSum: 0, waitMsMax: 0, maxQueue: 0, since: Date.now() };
const queue: Array<{ isPartyExport: boolean; go: () => void; timer: ReturnType<typeof setTimeout> }> = [];
export const heavyStats = () => ({ active, exportActive, queued: queue.length, max: MAX, maxPartyExport: MAX_PARTY_EXPORT, maxWaitMs: MAX_WAIT_MS, total: stat.total, queuedEver: stat.queuedEver, rejected: stat.rejected, avgWaitMs: stat.queuedEver ? Math.round(stat.waitMsSum / stat.queuedEver) : 0, maxObservedWaitMs: stat.waitMsMax, maxQueueLength: stat.maxQueue });

function canStart(isPartyExport: boolean): boolean {
  return active < MAX && (!isPartyExport || exportActive < MAX_PARTY_EXPORT);
}

function acquire(isPartyExport: boolean): Promise<(() => void) | null> {
  const release = () => {
    active--;
    if (isPartyExport) exportActive--;
    const idx = queue.findIndex((item) => canStart(item.isPartyExport));
    if (idx >= 0) {
      const [next] = queue.splice(idx, 1);
      clearTimeout(next.timer);
      active++;
      if (next.isPartyExport) exportActive++;
      next.go();
    }
  };
  if (canStart(isPartyExport)) {
    active++;
    if (isPartyExport) exportActive++;
    return Promise.resolve(release);
  }
  return new Promise((resolve) => {
    const item = {
      isPartyExport,
      go: () => resolve(release),
      timer: setTimeout(() => {
        const i = queue.indexOf(item);
        if (i >= 0) queue.splice(i, 1);
        resolve(null);
      }, MAX_WAIT_MS),
    };
    queue.push(item); stat.queuedEver++; stat.maxQueue = Math.max(stat.maxQueue, queue.length);
  });
}

export function registerHeavyGate(app: FastifyInstance) {
  if ((process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS === '1' && process.env.HEAVY_GATE_FORCE !== '1') || process.env.HEAVY_GATE === 'off') return;
  // مراقبة: سطر JSON كل دقيقة عند وجود نشاط بالبوابة (للمطابقة مع أداء الخادم)
  setInterval(() => { const s = heavyStats(); if (s.queuedEver || s.rejected) console.log('[heavy-gate]', JSON.stringify(s)); }, 60_000).unref();
  app.addHook('onRequest', async (request, reply) => {
    const cleanUrl = request.url.split('?')[0];
    const heavyGet = request.method === 'GET' && HEAVY.some((r) => r.test(cleanUrl));
    const heavyPost = request.method === 'POST' && HEAVY_POST.some((r) => r.test(cleanUrl));
    if (!heavyGet && !heavyPost) return;
    const isPartyExport = PARTY_LOG_EXPORT_RE.test(cleanUrl);
    const t0 = Date.now(); stat.total++;
    const release = await acquire(isPartyExport);
    const waited = Date.now() - t0; if (waited > 5) { stat.waitMsSum += waited; stat.waitMsMax = Math.max(stat.waitMsMax, waited); }
    if (waited > 1000) reply.header('x-queue-wait-ms', String(waited));
    if (!release) stat.rejected++;
    if (!release) return reply.status(503).header('retry-after', '5').send({ ok: false, code: 'BUSY', message: 'الخادم مشغول بتقارير ثقيلة الآن؛ أعد المحاولة بعد لحظات (العمل اليومي لم يتأثر).' });
    let done = false; const once = () => { if (!done) { done = true; release(); } };
    reply.raw.once('close', once); reply.raw.once('finish', once);
  });
}
