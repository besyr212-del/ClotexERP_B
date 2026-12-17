import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest, userCan } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';

/**
 * مسودات الإدخال على الخادم (استلام/إدخال أتواب…): تُحفظ تلقائياً من الشاشة وتُستعاد من أي جهاز بالحساب نفسه.
 * لا تمسّ المخزون ولا المحاسبة. أمان التزامن:
 *  - baseVersion: لا تُستبدل نسخة أحدث بنسخة أقدم (409 DRAFT_STALE مع النسخة الأحدث).
 *  - نافذة واحدة فعّالة لكل مسودة (90 ثانية نبض): نافذة أخرى تُرفض 409 DRAFT_OPEN_ELSEWHERE إلا بإعلان استلام صريح (claim).
 * المسودة تخص صاحبها فقط (user_id).
 */
const uuid = z.string().uuid();
const KINDS = z.enum(['LEGACY_RECEIPT', 'JOB_RECEIPT', 'ROLL_INTAKE', 'SALES_INVOICE', 'PURCHASE_INVOICE', 'DISPATCH_SLIP', 'CUSTOMER_ORDER', 'RETURN_INVOICE', 'MANUFACTURING']);
const putBody = z.object({
  kind: KINDS, title: z.string().max(200).optional(), payload: z.record(z.any()), rollCount: z.number().int().min(0).max(5000).default(0),
  baseVersion: z.number().int().min(0).default(0), windowId: z.string().min(8).max(80), force: z.boolean().optional(),
});
/** نوع المسودة → (وحدة، إجراء) يلزم امتلاكه بوضع «مخصّص» لإنشاء/تعديل مسودة من هذا النوع. وحسابات الدور: ما عدا «مشاهد». */
const KIND_PERM: Record<string, [string, string]> = {
  LEGACY_RECEIPT: ['external.entry', 'create'], JOB_RECEIPT: ['external.entry', 'create'], ROLL_INTAKE: ['inventory.rolls', 'create'],
  SALES_INVOICE: ['sales.invoices', 'create'], PURCHASE_INVOICE: ['purchases.invoices', 'create'], CUSTOMER_ORDER: ['orders', 'create'],
  RETURN_INVOICE: ['sales.returns', 'create'], DISPATCH_SLIP: ['inventory.rolls', 'create'], MANUFACTURING: ['manufacturing.workorders', 'create'],
};
const WINDOW_TTL = "interval '90 seconds'";

export const entryDraftRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', authenticateRequest);

  app.get('/', async (req, reply) => {
    const { companyId, sub } = req.user!; const kind = (req.query as { kind?: string }).kind;
    const r = await getPool().query(
      `SELECT id, kind, title, roll_count AS "rollCount", version, updated_at AS "updatedAt", status,
              (open_window IS NOT NULL AND open_at > now() - ${WINDOW_TTL}) AS "openElsewhere", open_window AS "openWindow"
         FROM entry_drafts WHERE company_id=$1 AND user_id=$2 AND status='OPEN' AND ($3::text IS NULL OR kind=$3) ORDER BY updated_at DESC LIMIT 50`, [companyId, sub, kind ?? null]);
    return reply.send({ ok: true, data: r.rows });
  });

  app.get('/:id', async (req, reply) => {
    const { companyId, sub } = req.user!; const id = (req.params as { id: string }).id;
    if (!uuid.safeParse(id).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    const r = await getPool().query(`SELECT id, kind, title, payload, roll_count AS "rollCount", version, updated_at AS "updatedAt", status FROM entry_drafts WHERE id=$1 AND company_id=$2 AND user_id=$3`, [id, companyId, sub]);
    if (!r.rows[0]) return sendError(reply, 404, 'المسودة غير موجودة', 'NOT_FOUND');
    return reply.send({ ok: true, data: r.rows[0] });
  });

  app.put('/:id', async (req, reply) => {
    const { companyId, sub } = req.user!; const id = (req.params as { id: string }).id;
    if (!uuid.safeParse(id).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    const p = putBody.safeParse(req.body);
    if (!p.success) return sendError(reply, 400, 'بيانات المسودة غير صالحة', 'VALIDATION');
    const d = p.data;
    const need = KIND_PERM[d.kind];
    if (req.user!.role === 'viewer' || (need && !userCan(req.user, need[0], need[1]))) return sendError(reply, 403, 'ليست لديك صلاحية حفظ مسودة من هذا النوع', 'FORBIDDEN');
    const c = await getPool().connect();
    try {
      await c.query('BEGIN');
      const cur = (await c.query(`SELECT user_id, status, version, open_window, (open_at > now() - ${WINDOW_TTL}) AS live, updated_at FROM entry_drafts WHERE id=$1 AND company_id=$2 FOR UPDATE`, [id, companyId])).rows[0];
      if (!cur) {
        await c.query(`INSERT INTO entry_drafts(id,company_id,user_id,kind,title,payload,roll_count,version,open_window,open_at) VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,1,$8,now())`, [id, companyId, sub, d.kind, d.title ?? null, JSON.stringify(d.payload), d.rollCount, d.windowId]);
        await c.query('COMMIT');
        return reply.send({ ok: true, data: { id, version: 1 } });
      }
      if (cur.user_id !== sub) { await c.query('ROLLBACK'); return sendError(reply, 403, 'هذه المسودة لمستخدم آخر', 'FORBIDDEN'); }
      if (cur.status !== 'OPEN') { await c.query('ROLLBACK'); return sendError(reply, 409, cur.status === 'COMPLETED' ? 'هذه المسودة اكتملت وحُفظ مستندها' : 'هذه المسودة أُلغيت', 'DRAFT_CLOSED'); }
      if (cur.open_window && cur.open_window !== d.windowId && cur.live && !d.force) {
        await c.query('ROLLBACK'); return sendError(reply, 409, 'هذه المسودة مفتوحة الآن في نافذة/جهاز آخر؛ لا يمكن تحريرها من نافذتين معاً. أغلقها هناك أو اختر «استلام التحرير هنا».', 'DRAFT_OPEN_ELSEWHERE');
      }
      if (cur.version !== d.baseVersion && !d.force) {
        await c.query('ROLLBACK');
        return reply.status(409).send({ ok: false, code: 'DRAFT_STALE', message: 'توجد نسخة أحدث من هذه المسودة على الخادم؛ لم تُستبدل بنسخة أقدم.', serverVersion: cur.version, updatedAt: cur.updated_at, lastWindow: cur.open_window });
      }
      const nv = cur.version + 1;
      await c.query(`UPDATE entry_drafts SET payload=$3::jsonb, title=COALESCE($4,title), roll_count=$5, version=$6, open_window=$7, open_at=now(), updated_at=now() WHERE id=$1 AND company_id=$2`, [id, companyId, JSON.stringify(d.payload), d.title ?? null, d.rollCount, nv, d.windowId]);
      await c.query('COMMIT');
      return reply.send({ ok: true, data: { id, version: nv } });
    } catch (e) { await c.query('ROLLBACK').catch(() => undefined); throw e; } finally { c.release(); }
  });

  const close = (status: 'COMPLETED' | 'DISCARDED') => async (req: any, reply: any) => {
    const { companyId, sub } = req.user!; const id = (req.params as { id: string }).id;
    if (!uuid.safeParse(id).success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
    const r = await getPool().query(`UPDATE entry_drafts SET status=$4, open_window=NULL, updated_at=now() WHERE id=$1 AND company_id=$2 AND user_id=$3 AND status='OPEN' RETURNING id`, [id, companyId, sub, status]);
    return reply.send({ ok: true, data: { id, closed: r.rowCount === 1 } });
  };
  app.post('/:id/complete', close('COMPLETED'));
  app.delete('/:id', close('DISCARDED'));
  app.post('/:id/release', async (req, reply) => { // إغلاق النافذة بلا إنهاء المسودة
    const { companyId, sub } = req.user!; const id = (req.params as { id: string }).id;
    const w = (req.body as { windowId?: string } | undefined)?.windowId;
    await getPool().query(`UPDATE entry_drafts SET open_window=NULL WHERE id=$1 AND company_id=$2 AND user_id=$3 AND open_window=$4`, [id, companyId, sub, w ?? '']);
    return reply.send({ ok: true });
  });
};
