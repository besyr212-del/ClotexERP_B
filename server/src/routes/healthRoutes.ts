import type { FastifyPluginAsync } from 'fastify';
import { heavyStats } from '../services/heavyRequestGate.js';
import { getPool } from '../db/pool.js';
const poolStats = () => { const p = getPool(); return { total: p.totalCount, idle: p.idleCount, waiting: p.waitingCount }; };
import { dbHealthCheck } from '../db/pool.js';

export const healthRoutes: FastifyPluginAsync = async (app) => {
  /** فقط أن الخاد يستمع على HTTP — يُستخدم لمُطلق التطوير قبل أن يكون النفق/Postgres جاهزين */
  app.get('/health/live', async (_request, reply) =>
    reply.status(200).send({
      ok: true,
      live: true,
      service: 'fabric-warehouse-api',
      time: new Date().toISOString(),
    }),
  );

  app.get('/health', async (_request, reply) => {
    let database: 'connected' | 'disconnected' = 'disconnected';
    try {
      const ok = await dbHealthCheck();
      database = ok ? 'connected' : 'disconnected';
    } catch {
      database = 'disconnected';
    }

    const healthy = database === 'connected';

    return reply.status(healthy ? 200 : 503).send({
      ok: healthy,
      service: 'fabric-warehouse-api',
      database,
      // مراقبة البوابة والمجمّع (أعداد فقط، بلا بيانات): الطلبات النشطة/المنتظرة/المرفوضة ومدة الانتظار
      heavyGate: heavyStats(),
      dbPool: poolStats(),
      time: new Date().toISOString(),
    });
  });
};
