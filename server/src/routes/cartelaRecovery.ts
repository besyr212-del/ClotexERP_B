import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { insertAuditLog } from '../services/auditLogService.js';
import { normalizeCartelaScanInput } from '../services/cartelaColorService.js';

const request = z.discriminatedUnion('operation', [
  z
    .object({ operation: z.literal('reserve'), token: z.string(), evidence: z.string().trim().min(1).max(500) })
    .strict(),
  z
    .object({
      operation: z.literal('approve'),
      token: z.string(),
      targetId: z.string().uuid(),
      colorId: z.string().uuid().optional(),
      reason: z.string().trim().min(1).max(500),
    })
    .strict(),
]);

export function registerCartelaRecovery(app: FastifyInstance) {
  app.post('/recovered-identities', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId, role } = req.user!;
    if (role !== 'admin') return sendError(reply, 403, 'الاسترداد لمدير الفرع فقط', 'FORBIDDEN');
    const parsed = request.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, 'بيانات الاسترداد غير مكتملة', 'VALIDATION');
    const d = parsed.data;
    const raw = normalizeCartelaScanInput(d.token);
    if (!/^\d{1,10}(-[A-Z0-9-]{1,48})?$/.test(raw)) return sendError(reply, 400, 'هوية غير صالحة', 'VALIDATION');
    const db = await getPool().connect();
    try {
      await db.query('BEGIN');
      const args = [companyId, raw];
      const load = async () =>
        (
          await db.query(
            'SELECT * FROM cartela_recovered_tokens WHERE company_id=$1 AND token=cartela_token($2) FOR UPDATE',
            args,
          )
        ).rows[0];
      if (d.operation === 'reserve') {
        await db.query(
          `INSERT INTO cartela_issued_tokens(company_id,token) VALUES ($1,cartela_token($2)) ON CONFLICT DO NOTHING`,
          args,
        );
      }
      const before = await load();
      if (d.operation === 'reserve') {
        // A reused serial can have a historical claimant. Never shadow a printed swatch.
        const protectedToken = await db.query(
          `SELECT 1 FROM cartela_scan_candidates
           WHERE company_id=$1 AND token=cartela_token($2) AND (color_id IS NOT NULL OR strpos($2,'-')>0)
           UNION ALL SELECT 1 FROM cartela_withdrawn_swatches
           WHERE company_id=$1 AND token=cartela_token($2) LIMIT 1`,
          args,
        );
        if (before || protectedToken.rowCount) throw new Error('RECOVERY_CONFLICT');
        await db.query(
          `INSERT INTO cartela_recovered_tokens(company_id,token,original,evidence,recovered_by)
          VALUES ($1,cartela_token($2),$2,$3,$4)`,
          [...args, d.evidence, userId],
        );
      } else {
        if (!before || before.target_id || Boolean(d.colorId) !== raw.includes('-'))
          throw new Error('RECOVERY_CONFLICT');
        const target = (
          await db.query(
            `SELECT id FROM cartela_labels WHERE company_id=$1 AND id=$2 AND lifecycle='active'
          AND trim(serial_no)<>'' FOR UPDATE`,
            [companyId, d.targetId],
          )
        ).rows[0];
        if (!target) throw new Error('RECOVERY_CONFLICT');
        if (d.colorId) {
          // A color alias cannot silently redirect the recovered serial to another label.
          const parent = (
            await db.query(
              `SELECT target_id FROM cartela_recovered_tokens
            WHERE company_id=$1 AND token=cartela_token(split_part($2,'-',1)) FOR SHARE`,
              args,
            )
          ).rows[0];
          const color = await db.query(
            `SELECT id FROM cartela_label_colors
            WHERE company_id=$1 AND cartela_label_id=$2 AND id=$3 FOR UPDATE`,
            [companyId, d.targetId, d.colorId],
          );
          if (parent?.target_id !== target.id || !color.rowCount) throw new Error('RECOVERY_CONFLICT');
        }
        await db.query(
          `UPDATE cartela_recovered_tokens SET target_id=$3,color_id=$4,approved_by=$5,approved_at=now(),reason=$6
          WHERE company_id=$1 AND token=cartela_token($2)`,
          [...args, d.targetId, d.colorId ?? null, userId, d.reason],
        );
      }
      const after = await load();
      await insertAuditLog(db, {
        companyId,
        userId,
        action: 'recover_' + d.operation,
        entityType: 'cartela',
        entityId: after.target_id,
        details: { before: before ?? null, after, reason: after.reason || after.evidence },
      });
      await db.query('COMMIT');
      return { ok: true, data: after };
    } catch (e) {
      await db.query('ROLLBACK');
      if (e instanceof Error && e.message === 'RECOVERY_CONFLICT')
        return sendError(reply, 409, 'راجع الحجز والفرع واعتماد السيريال قبل ربط اللون', 'CONFLICT');
      throw e;
    } finally {
      db.release();
    }
  });
}
