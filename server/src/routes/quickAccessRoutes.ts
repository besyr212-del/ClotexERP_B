import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';

/** مسار داخلي للتطبيق فقط (يبدأ بـ / ولا يحمل بروتوكولاً ولا مضيفاً)، وقد يحمل فلاتر في الاستعلام. */
export function isSafeAppPath(p: string): boolean {
  if (!p.startsWith('/') || p.startsWith('//') || p.length > 400) return false;
  if (/[\\\u0000-\u001f]/.test(p) || /^\/(login|api)(\/|\?|$)/i.test(p)) return false;
  try { const u = new URL(p, 'http://x.invalid'); return u.host === 'x.invalid'; } catch { return false; }
}
const itemSchema = z.object({
  label: z.string().trim().min(1).max(80).nullish(),
  labelKey: z.string().trim().min(1).max(120).nullish(),
  path: z.string().trim().refine(isSafeAppPath, 'مسار غير صالح'),
  icon: z.string().trim().max(40).nullish(),
  group: z.string().trim().max(60).nullish(),
  pinned: z.boolean().default(false),
}).strict().refine((v) => Boolean(v.label || v.labelKey), 'اسم الاختصار مطلوب');
const putBody = z.object({ items: z.array(itemSchema).max(60), source: z.enum(['USER', 'LOCAL_MIGRATION']).default('USER') }).strict();

/**
 * الوصول السريع الشخصي: بيانات المستخدم نفسه فقط (لا يقرأ ولا يكتب اختصارات غيره). لا بيانات مالية؛ الاختصار رابط لشاشة،
 * ويُخفى عند العرض إن لم يملك المستخدم صلاحية الشاشة، وفتحها نفسه محكوم بصلاحيات واجهات البيانات في الخادم.
 */
export const quickAccessRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub } = req.user!;
    const pool = getPool();
    const prefs = await pool.query('SELECT source FROM user_quick_access_prefs WHERE company_id=$1 AND user_id=$2', [companyId, sub]);
    const rows = await pool.query(
      `SELECT id, label, label_key, path, icon, group_name, pinned, sort_order FROM user_quick_access WHERE company_id=$1 AND user_id=$2 ORDER BY sort_order, created_at`, [companyId, sub]);
    return reply.send({ ok: true, data: {
      initialized: prefs.rows.length > 0,
      items: rows.rows.map((r) => ({ id: r.id, label: r.label, labelKey: r.label_key, path: r.path, icon: r.icon, group: r.group_name, pinned: r.pinned, sortOrder: r.sort_order })),
    } });
  });

  app.put('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub } = req.user!;
    const b = putBody.safeParse(req.body);
    if (!b.success) return sendError(reply, 400, b.error.issues[0]?.message || 'بيانات غير صالحة', 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM user_quick_access WHERE company_id=$1 AND user_id=$2', [companyId, sub]);
      let i = 0;
      for (const it of b.data.items) {
        await client.query(
          `INSERT INTO user_quick_access(company_id,user_id,label,label_key,path,icon,group_name,pinned,sort_order) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [companyId, sub, it.label || null, it.labelKey || null, it.path, it.icon || null, it.group || null, it.pinned, i++]);
      }
      await client.query(
        `INSERT INTO user_quick_access_prefs(user_id,company_id,source) VALUES ($1,$2,$3)
         ON CONFLICT (user_id) DO UPDATE SET source=EXCLUDED.source, updated_at=now()`, [sub, companyId, b.data.source]);
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { count: b.data.items.length } });
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  });

  /** استعادة الافتراضي: يعود المستخدم لقائمة النظام الافتراضية (لا شيء محفوظ له). */
  app.post('/reset', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub } = req.user!;
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM user_quick_access WHERE company_id=$1 AND user_id=$2', [companyId, sub]);
      await client.query('DELETE FROM user_quick_access_prefs WHERE company_id=$1 AND user_id=$2', [companyId, sub]);
      await client.query('COMMIT');
      return reply.send({ ok: true });
    } catch (e) { await client.query('ROLLBACK').catch(() => {}); throw e; } finally { client.release(); }
  });
};
