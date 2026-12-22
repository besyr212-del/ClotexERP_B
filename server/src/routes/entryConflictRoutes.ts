import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { canTaxonomy } from './fabricTaxonomyRoutes.js';
import type { JwtPayload } from '../middleware/auth.js';

type ConflictAction = 'view' | 'create' | 'edit' | 'approve' | 'review' | 'delete';
/**
 * صلاحية تعارضات التصنيفات من الخادم. المدير دائماً؛ غيره بصلاحية المصفوفة المستقلة، أو (للاعتماد/المراجعة/الحذف فقط) بصلاحية
 * تعديل التصنيف القديمة حتى لا يفقد المراجعون الحاليون شيئاً. لا تُمنح صلاحية إدارية لأحد تلقائياً.
 */
export function canConflict(u: JwtPayload | undefined, action: ConflictAction): boolean {
  if (!u) return false;
  if (u.role === 'admin') return true;
  if ((u.matrix ?? []).includes(`p:inventory.entry_conflicts.${action}`)) return true;
  return (action === 'approve' || action === 'review' || action === 'delete') && canTaxonomy(u, 'edit');
}

async function audit(req: { user?: JwtPayload }, action: string, entityId: string | null, details: unknown) {
  const u = req.user!;
  await getPool().query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details) VALUES ($1,$2,$3,'entry_conflict',$4,$5::jsonb)`,
    [u.companyId, u.sub, action, entityId, JSON.stringify(details)]);
}

const MAX_BODY_BYTES = 2_000_000;

/** خيارات معالجة تعارض الإدخال: درجة جديدة (بصلاحية التصنيف فقط) + مسودات العمليات الفاشلة للمراجعة. لا تعديل لأي مخزون. */
export const entryConflictRoutes: FastifyPluginAsync = async (app) => {
  // إضافة درجة لونية جديدة معتمدة لخامة محددة (قرار صريح مسجَّل). المتابعة تتم بإعادة الحفظ من نفس الشاشة.
  app.post('/shade', { preHandler: authenticateRequest }, async (req, reply) => {
    const u = req.user!;
    if (!canConflict(u, 'approve')) return sendError(reply, 403, 'إضافة درجة لونية جديدة تحتاج صلاحية اعتماد تعارضات التصنيفات. احفظ العملية كمسودة للمراجعة أو صحّح البيانات.', 'FORBIDDEN');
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
    await audit(req, 'ENTRY_CONFLICT_SHADE_ADDED', p.itemId, { itemId: p.itemId, colorName: p.colorName, colorCode: p.colorCode, reason: p.reason, added: (r.rowCount ?? 0) > 0, before: null });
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
    await audit(req, 'ENTRY_CONFLICT_DRAFT_CREATED', r.rows[0].id, { method: p.method, path: p.path, message: p.message, note: p.note ?? null });
    return reply.send({ ok: true, data: { id: r.rows[0].id } });
  });

  // المراجع يرى مسودات الشركة؛ غيره يرى مسوداته فقط.
  app.get('/drafts', { preHandler: authenticateRequest }, async (req, reply) => {
    const u = req.user!;
    const status = z.enum(['PENDING', 'RESUBMITTING', 'RESOLVED', 'DISCARDED']).default('PENDING').parse((req.query as Record<string, string>).status ?? 'PENDING');
    const all = canConflict(u, 'review');
    const r = await getPool().query(
      `SELECT d.id, d.method, d.path, d.body, d.message, d.conflict, d.note, d.status, d.created_at, d.resolved_at, d.attempts, d.last_error,
              coalesce(nullif(us.full_name,''), us.username) AS user_name
         FROM entry_conflict_drafts d LEFT JOIN users us ON us.id = d.user_id
        WHERE d.company_id=$1 AND d.status=$2 AND ($3::boolean OR d.user_id=$4) ORDER BY d.created_at DESC LIMIT 300`,
      [u.companyId, status, all, u.sub]);
    return reply.send({ ok: true, data: r.rows, canReview: all });
  });

  // استكمال مسودة: حجز حصري (يمنع التنفيذ المزدوج) ثم يعيد العميل الطلب بصلاحيات المستخدم نفسه، فينجح أو تُحرَّر المسودة مع سبب الفشل.
  const canTouch = (u: JwtPayload, ownerId: string | null) => canConflict(u, 'approve') || ownerId === u.sub;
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
    await audit(req, 'ENTRY_CONFLICT_DRAFT_CLAIMED', id, { owner: cur.rows[0].user_id, attempts: r.rows[0].attempts });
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
    await audit(req, p.resolved ? 'ENTRY_CONFLICT_DRAFT_EXECUTED' : 'ENTRY_CONFLICT_DRAFT_RELEASED', id, { resolved: p.resolved === true, error: p.error ?? null, bodyChanged: p.body !== undefined });
    return reply.send({ ok: true });
  });

  // اعتماد (RESOLVED) أو رفض/إلغاء (DISCARDED). صاحب المسودة يغلق مسودته؛ مسودة غيره: اعتماد يحتاج «اعتماد» ورفض يحتاج «حذف»، وكلاهما بسبب مسجَّل.
  app.post('/drafts/:id/status', { preHandler: authenticateRequest }, async (req, reply) => {
    const u = req.user!;
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    const { status, reason: why } = z.object({ status: z.enum(['RESOLVED', 'DISCARDED']), reason: z.string().trim().min(3).max(500).optional() }).parse(req.body);
    const cur = await getPool().query<{ user_id: string | null; status: string }>(`SELECT user_id, status FROM entry_conflict_drafts WHERE id=$1 AND company_id=$2`, [id, u.companyId]);
    if (!cur.rowCount || cur.rows[0].status !== 'PENDING') return sendError(reply, 404, 'المسودة غير موجودة أو أُغلقت', 'NOT_FOUND');
    const own = cur.rows[0].user_id === u.sub;
    if (!own) {
      if (!canConflict(u, status === 'RESOLVED' ? 'approve' : 'delete')) return sendError(reply, 403, status === 'RESOLVED' ? 'اعتماد مسودة موظف آخر يحتاج صلاحية اعتماد تعارضات التصنيفات' : 'رفض مسودة موظف آخر يحتاج صلاحية حذف/إلغاء تعارضات التصنيفات', 'FORBIDDEN');
      if (!why) return sendError(reply, 400, 'اذكر سبب القرار (3 أحرف على الأقل)', 'VALIDATION');
    }
    const r = await getPool().query(
      `UPDATE entry_conflict_drafts SET status=$3, resolved_at=now(), resolved_by=$4, decision_reason=$5, decision=$6 WHERE id=$1 AND company_id=$2 AND status='PENDING'`,
      [id, u.companyId, status, u.sub, why ?? null, status === 'RESOLVED' ? 'APPROVED' : 'REJECTED']);
    if (!r.rowCount) return sendError(reply, 404, 'المسودة غير موجودة أو أُغلقت', 'NOT_FOUND');
    await audit(req, status === 'RESOLVED' ? 'ENTRY_CONFLICT_DRAFT_APPROVED' : 'ENTRY_CONFLICT_DRAFT_REJECTED', id, { before: 'PENDING', after: status, reason: why ?? null, ownDraft: own, draftOwner: cur.rows[0].user_id });
    return reply.send({ ok: true });
  });

  // سجل عمليات التعارضات (للمراجعين فقط).
  app.get('/log', { preHandler: authenticateRequest }, async (req, reply) => {
    const u = req.user!;
    if (!canConflict(u, 'review')) return sendError(reply, 403, 'مشاهدة سجل تعارضات التصنيفات تحتاج صلاحية المراجعة', 'FORBIDDEN');
    const r = await getPool().query(
      `SELECT a.id, a.action, a.entity_id, a.details, a.created_at, coalesce(nullif(us.full_name,''), us.username) AS user_name
         FROM audit_logs a LEFT JOIN users us ON us.id=a.user_id WHERE a.company_id=$1 AND a.entity_type='entry_conflict' ORDER BY a.created_at DESC LIMIT 300`, [u.companyId]);
    return reply.send({ ok: true, data: r.rows });
  });
};
