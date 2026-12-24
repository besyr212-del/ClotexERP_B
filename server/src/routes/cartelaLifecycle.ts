import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { insertAuditLog } from '../services/auditLogService.js';
import { commercialItemCodeSql } from '../utils/commercialItemCode.js';

const actions = ['correct', 'pause', 'cancel', 'restore', 'substitute', 'history', 'print'] as const;
type Action = (typeof actions)[number];
export function canManageCartela(req: FastifyRequest, action: Action) {
  const u = req.user!;
  return (
    u.role === 'admin' ||
    (u.customPerms ? u.matrix?.includes('p:cartela.' + action) : action === 'print' || u.role === 'manager')
  );
}
const body = z.object({
  reason: z.string().trim().min(1).max(500),
  serial: z.string().trim().max(50).optional(),
  item: z.string().uuid().optional(),
  material: z.string().trim().min(1).max(150).optional(),
  design: z.string().trim().min(1).max(100).optional(),
});
const norm = (s?: string | null) => s?.trim().toLowerCase() || '';
class Conflict extends Error {}
const items = `SELECT fi.id,fi.name,${commercialItemCodeSql('fi')} AS code,fi.fabric_stage FROM fabric_items fi
 WHERE fi.company_id=$1 AND fi.is_active`;

export function registerLifecycle(app: FastifyInstance) {
  const auth = { preHandler: authenticateRequest };
  app.get('/lifecycle', auth, async (req) => ({ recover:req.user!.role==='admin', actions: actions.filter((a) => canManageCartela(req, a)) }));
  app.get('/lifecycle/items', auth, async (req, reply) => {
    if (!canManageCartela(req, 'correct')) return sendError(reply, 403, 'غير مخول', 'FORBIDDEN');
    const q = String((req.query as { q?: string }).q ?? '').trim();
    return {
      data: (
        await getPool().query(
          items +
            ` AND (fi.name ILIKE $2 OR fi.internal_code ILIKE $2 OR fi.supplier_code ILIKE $2)
      ORDER BY fi.name,fi.id LIMIT 60`,
          [req.user!.companyId, '%' + q + '%'],
        )
      ).rows,
    };
  });
  app.get('/:id/lifecycle/history', auth, async (req, reply) => {
    if (!canManageCartela(req, 'history')) return sendError(reply, 403, 'غير مخول', 'FORBIDDEN');
    const { id } = req.params as { id: string };
    return {
      data: (
        await getPool().query(
          `SELECT a.action,a.created_at,a.details,a.user_id,u.username FROM audit_logs a
      LEFT JOIN users u ON u.id=a.user_id AND u.company_id=a.company_id
      WHERE a.company_id=$1 AND a.entity_type='cartela' AND a.entity_id=$2 ORDER BY a.created_at DESC`,
          [req.user!.companyId, id],
        )
      ).rows,
    };
  });

  for (const action of actions) {
    if (action === 'history') continue;
    app.post('/:id/lifecycle/' + action, auth, async (req, reply) => {
      if (!canManageCartela(req, action)) return sendError(reply, 403, 'غير مخول', 'FORBIDDEN');
      const input = body.safeParse(req.body);
      const { id } = req.params as { id: string };
      if (!input.success || !z.string().uuid().safeParse(id).success)
        return sendError(reply, 400, 'راجع السبب والبيانات', 'VALIDATION');
      const d = input.data;
      const { companyId: co, sub: userId } = req.user!;
      const db = await getPool().connect();
      try {
        await db.query('BEGIN');
        await db.query("SELECT set_config('app.cartela_action',$1,true)", [action]);
        // Lock in UUID order, including the target of a simultaneous reverse request.
        const labels = (
          await db.query(
            `SELECT * FROM cartela_labels WHERE company_id=$1
          AND (id=$2 OR cartela_token(serial_no)=cartela_token($3)) ORDER BY id FOR UPDATE`,
            [co, id, action === 'substitute' ? d.serial || null : null],
          )
        ).rows;
        const src = labels.find((x) => x.id === id);
        if (
          !src ||
          !(action === 'restore' ? ['paused', 'cancelled'].includes(src.lifecycle) : src.lifecycle === 'active')
        )
          throw new Conflict('الحالة لا تسمح بهذه العملية');
        if (!src.serial_no.trim() && (action === 'print' || action === 'substitute'))
          throw new Conflict('لا يوجد رقم تسلسلي صادر لهذه الكارتيلة');
        const colors = async (label: string) =>
          (
            await db.query(
              `SELECT * FROM cartela_label_colors WHERE company_id=$1
          AND cartela_label_id=$2 ORDER BY id FOR UPDATE`,
              [co, label],
            )
          ).rows;
        const old = await colors(id);
        const before = { ...src, colors: old };
        let target = null;
        if (action === 'substitute' || action === 'correct') {
          if (
            (await db.query('SELECT 1 FROM cartela_labels WHERE company_id=$1 AND replacement_id=$2', [co, id]))
              .rowCount
          )
            throw new Conflict('هذه الكارتيلة معتمدة لأرقام سابقة');
          const variant = async (variantId: string) =>
            (
              await db.query(
                `SELECT fc.name_ar,fc.name_tr,fc.color_code
            FROM fabric_item_variants v JOIN fabric_colors fc ON fc.id=v.color_id AND fc.company_id=v.company_id
            WHERE v.company_id=$1 AND v.id=$2`,
                [co, variantId],
              )
            ).rows[0];
          const sourceColor = src.fabric_variant_id ? await variant(src.fabric_variant_id) : null;
          if (src.fabric_variant_id && !sourceColor) throw new Conflict('تعذر تحديد اللون الأصلي');
          const stage = async (itemId: string) =>
            (
              await db.query('SELECT fabric_stage FROM fabric_items WHERE company_id=$1 AND id=$2 FOR SHARE', [
                co,
                itemId,
              ])
            ).rows[0]?.fabric_stage;
          const originalStage = src.fabric_item_id ? await stage(src.fabric_item_id) : null;
          if (action === 'substitute') {
            const owners = await db.query('SELECT label_id FROM cartela_scan_candidates WHERE company_id=$1 AND token=cartela_token($2)',[co,d.serial]);
            if (owners.rowCount !== 1) throw new Conflict('الرقم المعتمد غير موجود أو مكرر تاريخياً');
            target = labels.find((x) => x.id !== id);
            if (!target || target.lifecycle !== 'active') throw new Conflict('اختر كارتيلة فعالة أخرى من الفرع');
            if (originalStage && target.fabric_item_id && originalStage !== (await stage(target.fabric_item_id)))
              throw new Conflict('لا يمكن الاستبدال بين مرحلتين');
            const targetColor = target.fabric_variant_id ? await variant(target.fabric_variant_id) : null;
            if (
              Boolean(sourceColor) !== Boolean(targetColor) ||
              (sourceColor &&
                (!norm(sourceColor.color_code) ||
                  norm(sourceColor.color_code) !== norm(targetColor.color_code) ||
                  norm(sourceColor.name_ar) !== norm(targetColor.name_ar)))
            )
              throw new Conflict('لون الكارتيلة المفردة غير مطابق');
          }
          const item =
            d.item && action === 'correct'
              ? (await db.query(items + ' AND fi.id=$2 FOR UPDATE', [co, d.item])).rows[0]
              : null;
          const options = target
            ? await colors(target.id)
            : item
              ? (
                  await db.query(
                    `SELECT fc.id,fc.name_ar,fc.name_tr,fc.color_code,v.id AS variant_id
             FROM fabric_item_variants v JOIN fabric_colors fc ON fc.id=v.color_id
             WHERE v.company_id=$1 AND v.item_id=$2 AND v.is_active AND fc.is_active
               AND (fc.company_id=$1 OR fc.company_id IS NULL) ORDER BY v.id FOR SHARE OF v,fc`,
                    [co, item.id],
                  )
                ).rows
              : [];
          if (action === 'correct') {
            if (originalStage && item && item.fabric_stage !== originalStage)
              throw new Conflict('لا يمكن تغيير مرحلة الخامة');
            const variants = sourceColor
              ? options.filter(
                  (x) =>
                    norm(x.color_code) === norm(sourceColor.color_code) &&
                    norm(x.name_ar) === norm(sourceColor.name_ar),
                )
              : [];
            if (sourceColor && variants.length !== 1) throw new Conflict('لا يوجد تطابق وحيد للون الكارتيلة');
            if (
              d.item ? !item?.code : !d.material || !d.design || src.fabric_item_id || src.external_kind === 'TREE'
            )
              throw new Conflict('اختر خامة ودساناً صالحين من الفرع');
            await db.query(
              `UPDATE cartela_labels SET fabric_variant_id=$7,fabric_item_id=$3,art_code=$4,design_no=$5,
              external_kind=CASE WHEN $3::uuid IS NULL THEN 'STANDALONE' ELSE 'TREE' END,
              updated_at=now(),updated_by_user_id=$6 WHERE company_id=$1 AND id=$2`,
              [
                co,
                id,
                item?.id ?? null,
                item?.name ?? d.material,
                item?.code ?? d.design,
                userId,
                variants[0]?.variant_id ?? null,
              ],
            );
          }
          const used = new Set<string>();
          for (const c of old) {
            if (!target && !item) break;
            // Never guess between shades. A changed code is safe only with one unique named match.
            const named = options.filter(
              (o) =>
                (!norm(c.name_ar) || norm(c.name_ar) === norm(o.name_ar)) &&
                (!norm(c.name_tr) || norm(c.name_tr) === norm(o.name_tr)),
            );
            const matches = named.filter((o) => norm(o.color_code) === norm(c.color_code));
            if (
              !matches.length &&
              (norm(c.name_ar) || norm(c.name_tr)) &&
              named.length === 1 &&
              !options.some((o) => norm(o.color_code) === norm(c.color_code)) &&
              norm(named[0].color_code)
            )
              matches.push(named[0]);
            if (matches.length !== 1 || used.has(matches[0].id))
              throw new Conflict('تعذرت مطابقة اللون بدقة: ' + c.color_code);
            const match = matches[0];
            used.add(match.id);
            await db.query(
              target
                ? 'UPDATE cartela_label_colors SET replacement_color_id=$3 WHERE company_id=$1 AND id=$2'
                : 'UPDATE cartela_label_colors SET fabric_color_id=$3,name_ar=$4,name_tr=$5,color_code=$6 WHERE company_id=$1 AND id=$2',
              target
                ? [co, c.id, match.id]
                : [co, c.id, match.id, match.name_ar ?? '', match.name_tr ?? '', match.color_code],
            );
          }
        }
        if (action !== 'correct' && action !== 'print') {
          const state = { pause: 'paused', cancel: 'cancelled', restore: 'active', substitute: 'replaced' }[
            action
          ];
          await db.query(
            `UPDATE cartela_labels SET lifecycle=$3,lifecycle_reason=$4,replacement_id=$5,
            updated_at=now(),updated_by_user_id=$6 WHERE company_id=$1 AND id=$2`,
            [co, id, state, state === 'active' ? null : d.reason, target?.id ?? null, userId],
          );
        }
        const after = {
          ...(await db.query('SELECT * FROM cartela_labels WHERE company_id=$1 AND id=$2', [co, id])).rows[0],
          colors: await colors(id),
        };
        await insertAuditLog(db, {
          companyId: co,
          userId,
          action,
          entityType: 'cartela',
          entityId: id,
          details: { before, after, reason: d.reason, targetSerial: target?.serial_no },
        });
        await db.query('COMMIT');
        return { ok: true };
      } catch (e) {
        await db.query('ROLLBACK');
        if (e instanceof Conflict) return sendError(reply, 409, e.message, 'CONFLICT');
        throw e;
      } finally {
        db.release();
      }
    });
  }
}
