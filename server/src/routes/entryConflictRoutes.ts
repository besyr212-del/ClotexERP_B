import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { canTaxonomy } from './fabricTaxonomyRoutes.js';

const MAX_BODY_BYTES = 2_000_000;

/** خيارات معالجة تعارض الإدخال: درجة جديدة (بصلاحية التصنيف فقط) + مسودات العمليات الفاشلة للمراجعة. لا تعديل لأي مخزون. */
export const entryConflictRoutes: FastifyPluginAsync = async (app) => {
  // إضافة درجة لونية جديدة معتمدة لخامة محددة (قرار صريح مسجَّل). المتابعة تتم بإعادة الحفظ من نفس الشاشة.
  app.post('/shade', { preHandler: authenticateRequest }, async (req, reply) => {
    const u = req.user!;
    if (!canTaxonomy(u, 'edit')) return sendError(reply, 403, 'إضافة درجة لونية جديدة تحتاج صلاحية تعديل التصنيف. احفظ العملية كمسودة للمراجعة أو صحّح البيانات.', 'FORBIDDEN');
    const p = z.object({
      itemId: z.string().uuid(), colorName: z.string().trim().min(1).max(200), colorCode: z.string().trim().min(1).max(100),
      reason: z.string().trim().min(3).max(500),
    }).parse(req.body);
    const pool = getPool();
    const item = await pool.query('SELECT 1 FROM fabric_items WHERE id=$1 AND company_id=$2', [p.itemId, u.companyId]);
    if (!item.rowCount) return sendError(reply, 404, 'الخامة غير موجودة', 'NOT_FOUND');
    const r = await pool.query(
      `INSERT INTO fabric_color_shades(company_id,item_id,name_norm,code_norm,reason,created_by) VALUES ($1,$2,lower(btrim($3)),lower(btrim($4)),$5,$6)
       ON CONFLICT (company_id,item_id,name_norm,code_norm) DO NOTHING`, [u.companyId, p.itemId, p.colorName, p.colorCode, p.reason, u.sub]);
    return reply.send({ ok: true, data: { added: (r.rowCount ?? 0) > 0 } });
  });

  // حفظ العملية الفاشلة كما أُدخلت (JSON فقط) لمراجعتها لاحقاً.
  app.post('/drafts', { preHandler: authenticateRequest }, async (req, reply) => {
    const u = req.user!;
    const p = z.object({
      method: z.enum(['POST', 'PUT', 'PATCH']), path: z.string().trim().min(1).max(500).regex(/^\/api\//),
      body: z.unknown(), message: z.string().max(2000), conflict: z.unknown().optional(), note: z.string().trim().max(500).optional(),
    }).parse(req.body);
    const bodyText = JSON.stringify(p.body ?? null);
    if (Buffer.byteLength(bodyText) > MAX_BODY_BYTES) return sendError(reply, 413, 'حجم العملية أكبر من أن تُحفظ كمسودة', 'TOO_LARGE');
    const r = await getPool().query<{ id: string }>(
      `INSERT INTO entry_conflict_drafts(company_id,user_id,method,path,body,message,conflict,note) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb,$8) RETURNING id`,
      [u.companyId, u.sub, p.method, p.path, bodyText, p.message, JSON.stringify(p.conflict ?? null), p.note ?? null]);
    return reply.send({ ok: true, data: { id: r.rows[0].id } });
  });

  // المراجع يرى مسودات الشركة؛ غيره يرى مسوداته فقط.
  app.get('/drafts', { preHandler: authenticateRequest }, async (req, reply) => {
    const u = req.user!;
    const status = z.enum(['PENDING', 'RESUBMITTING', 'RESOLVED', 'DISCARDED']).default('PENDING').parse((req.query as Record<string, string>).status ?? 'PENDING');
    const all = canTaxonomy(u, 'edit');
    const r = await getPool().query(
      `SELECT d.id, d.method, d.path, d.body, d.message, d.conflict, d.note, d.status, d.created_at, d.resolved_at, d.attempts, d.last_error,
              coalesce(nullif(us.full_name,''), us.username) AS user_name
         FROM entry_conflict_drafts d LEFT JOIN users us ON us.id = d.user_id
        WHERE d.company_id=$1 AND d.status=$2 AND ($3::boolean OR d.user_id=$4) ORDER BY d.created_at DESC LIMIT 300`,
      [u.companyId, status, all, u.sub]);
    return reply.send({ ok: true, data: r.rows, canReview: all });
  });

  // استكمال مسودة: حجز حصري (يمنع التنفيذ المزدوج) ثم يعيد العميل الطلب بصلاحيات المستخدم نفسه، فينجح أو تُحرَّر المسودة مع سبب الفشل.
  const canTouch = (u: { sub: string; role?: string; permissions?: string[]; matrix?: string[] }, ownerId: string | null) =>
    canTaxonomy(u as never, 'edit') || ownerId === u.sub;
  app.post('/drafts/:id/claim', { preHandler: authenticateRequest }, async (req, reply) => {
    const u = req.user!;
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const cur = await getPool().query<{ user_id: string | null }>(`SELECT user_id FROM entry_conflict_drafts WHERE id=$1 AND company_id=$2`, [id, u.companyId]);
    if (!cur.rowCount) return sendError(reply, 404, 'المسودة غير موجودة', 'NOT_FOUND');
    if (!canTouch(u, cur.rows[0].user_id)) return sendError(reply, 403, 'لا تملك صلاحية استكمال هذه المسودة', 'FORBIDDEN');
    const r = await getPool().query(
      `UPDATE entry_conflict_drafts SET status='RESUBMITTING', claimed_by=$3, claimed_at=now(), attempts=attempts+1
        WHERE id=$1 AND company_id=$2 AND (status='PENDING' OR (status='RESUBMITTING' AND claimed_at < now() - interval '5 minutes'))
        RETURNING id, method, path, body, message, conflict, note, attempts`, [id, u.companyId, u.sub]);
    if (!r.rowCount) return sendError(reply, 409, 'المسودة قيد التنفيذ من مستخدم آخر أو أُغلقت', 'CONFLICT');
    return reply.send({ ok: true, data: r.rows[0] });
  });
  app.post('/drafts/:id/release', { preHandler: authenticateRequest }, async (req, reply) => {
    const u = req.user!;
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const p = z.object({ error: z.string().max(2000).optional(), body: z.unknown().optional(), resolved: z.boolean().optional() }).parse(req.body ?? {});
    const bodyText = p.body === undefined ? null : JSON.stringify(p.body);
    if (bodyText && Buffer.byteLength(bodyText) > MAX_BODY_BYTES) return sendError(reply, 413, 'حجم العملية كبير', 'TOO_LARGE');
    const r = await getPool().query(
      `UPDATE entry_conflict_drafts SET status=CASE WHEN $6::boolean THEN 'RESOLVED' ELSE 'PENDING' END, last_error=$3,
              body=COALESCE($4::jsonb, body), claimed_by=NULL, resolved_at=CASE WHEN $6::boolean THEN now() END, resolved_by=CASE WHEN $6::boolean THEN $5::uuid END
        WHERE id=$1 AND company_id=$2 AND status='RESUBMITTING' AND claimed_by=$5`, [id, u.companyId, p.error ?? null, bodyText, u.sub, p.resolved === true]);
    if (!r.rowCount) return sendError(reply, 409, 'المسودة ليست محجوزة لك', 'CONFLICT');
    return reply.send({ ok: true });
  });

  app.post('/drafts/:id/status', { preHandler: authenticateRequest }, async (req, reply) => {
    const u = req.user!;
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { status } = z.object({ status: z.enum(['RESOLVED', 'DISCARDED']) }).parse(req.body);
    const r = await getPool().query(
      `UPDATE entry_conflict_drafts SET status=$3, resolved_at=now(), resolved_by=$4 WHERE id=$1 AND company_id=$2 AND status='PENDING' AND ($5::boolean OR user_id=$4)`,
      [id, u.companyId, status, u.sub, canTaxonomy(u, 'edit')]);
    if (!r.rowCount) return sendError(reply, 404, 'المسودة غير موجودة أو أُغلقت', 'NOT_FOUND');
    return reply.send({ ok: true });
  });
};
