import type { FastifyInstance } from 'fastify';
import { resetPool } from './db/pool.js';

/** أقصى انتظار لطلب جارٍ قبل الإنهاء القسري. */
const SHUTDOWN_LIMIT_MS = 20_000;

/**
 * إيقاف هادئ عند SIGTERM/SIGINT: لا طلبات جديدة، والطلبات الجارية تكتمل، ثم تُغلق القاعدة وينتهي البرنامج.
 * إن تأخر طلب أكثر من الحد يُنهى قسراً (PostgreSQL يتراجع عن معاملته كاملة)، والإشارة الثانية تنهي فوراً.
 */
export function installGracefulShutdown(app: FastifyInstance): void {
  let stopping = false;
  const stop = (signal: string) => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log(`[fabric-api] ${signal}: إيقاف هادئ`);
    setTimeout(() => {
      console.error('[fabric-api] انتهت مهلة الإيقاف؛ إنهاء قسري');
      process.exit(1);
    }, SHUTDOWN_LIMIT_MS).unref();
    app.close()
      .then(() => resetPool())
      .then(() => { console.log('[fabric-api] توقف الخادم'); process.exit(0); })
      .catch((err) => { console.error('[fabric-api] خطأ أثناء الإيقاف:', err instanceof Error ? err.message : err); process.exit(1); });
  };
  process.on('SIGTERM', () => stop('SIGTERM'));
  process.on('SIGINT', () => stop('SIGINT'));
}
