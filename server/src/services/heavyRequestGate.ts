import type { FastifyInstance } from 'fastify';

/**
 * بوابة الطلبات الثقيلة: كشوف الحساب والأرصدة والتقارير تُنفَّذ بتزامن محدود (HEAVY_MAX، افتراضياً 5 من مجمّع 20 اتصالاً)،
 * والزائد يُصَفّ بالدور (حتى 25ث) بدل أن يستهلك كل الاتصالات. فيبقى للعمل اليومي (إدخال/بيع/تسعير) اتصالات حرّة دائماً.
 * لا تمسّ بيانات ولا نتائج: تؤخّر التنفيذ فقط. غير مفعّلة بالاختبارات.
 */
const HEAVY: RegExp[] = [
  /^\/api\/customers\/[^/]+\/statement/, /^\/api\/suppliers\/[^/]+\/statement/, /^\/api\/party-balances/, /^\/api\/accounting-reports/,
  /^\/api\/accounts-tree\/statement/, /^\/api\/accounts-tree\/balances/, /^\/api\/reports\//, /^\/api\/partner-accounts\/[^/]*\/?statement/,
  /^\/api\/finance\/(trial|balance|ledger|reports)/,
];
const MAX = Math.max(1, Number(process.env.HEAVY_MAX ?? 5));
const MAX_WAIT_MS = 25_000;
let active = 0;
const queue: Array<{ go: () => void; timer: ReturnType<typeof setTimeout> }> = [];
export const heavyStats = () => ({ active, queued: queue.length, max: MAX });

function acquire(): Promise<(() => void) | null> {
  const release = () => { active--; const next = queue.shift(); if (next) { clearTimeout(next.timer); active++; next.go(); } };
  if (active < MAX) { active++; return Promise.resolve(release); }
  return new Promise((resolve) => {
    const item = { go: () => resolve(release), timer: setTimeout(() => { const i = queue.indexOf(item); if (i >= 0) queue.splice(i, 1); resolve(null); }, MAX_WAIT_MS) };
    queue.push(item);
  });
}

export function registerHeavyGate(app: FastifyInstance) {
  if (process.env.CLOTEX_MANUFACTURING_LOCAL_TESTS === '1' || process.env.HEAVY_GATE === 'off') return;
  app.addHook('onRequest', async (request, reply) => {
    if (request.method !== 'GET' || !HEAVY.some((r) => r.test(request.url.split('?')[0]))) return;
    const release = await acquire();
    if (!release) return reply.status(503).header('retry-after', '5').send({ ok: false, code: 'BUSY', message: 'الخادم مشغول بتقارير ثقيلة الآن؛ أعد المحاولة بعد لحظات (العمل اليومي لم يتأثر).' });
    let done = false; const once = () => { if (!done) { done = true; release(); } };
    reply.raw.once('close', once); reply.raw.once('finish', once);
  });
}
