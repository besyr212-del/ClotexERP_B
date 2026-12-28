import { normCode, normText } from '../services/fabricImportAuditCore.js';
import { DUPLICATE_HINT, findColorDuplicate } from '../utils/taxonomyDuplicateGuard.js';
import { assertColorEditNoConflict, assertColorEditNoConflictWithinItem, norm } from '../services/fabricTaxonomyService.js';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { sendError } from '../middleware/errorHandler.js';
import { commercialColorCode } from '../utils/colorIdentity.js';
import { ColorCodeError, assignColorCode, revertColorCodeAssignment } from '../services/colorCodeAssignmentService.js';
import { canTaxonomy } from './fabricTaxonomyRoutes.js';
import { acquireTaxonomyLock, checkColorActiveUsage, listColorSharingItems, snapshotHistoricalInvoiceLinesForColor } from '../services/taxonomyHistorySnapshot.js';
import { retargetItemColors } from '../services/syncCategoryToMasterData.js';

const hexRegex = /^#([0-9A-Fa-f]{3}|[0-9A-Fa-f]{6})$/;

const colorBody = z.object({
  name_ar: z.string().min(1, 'الاسم العربي مطلوب'),
  name_tr: z.string().optional().default(''),
  color_code: z.string().optional().default(''),
  supplier_color_code: z.string().optional().default(''),
  hex_color: z
    .string()
    .optional()
    .refine((v) => !v || hexRegex.test(v), { message: 'صيغة اللون السداسي غير صحيحة (#RGB أو #RRGGBB)' }),
  notes: z.string().optional().default(''),
});

export const fabricColorRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const search = q.search?.trim() || '';
    const colorCode = q.colorCode?.trim() || '';
    const supplierCode = q.supplierColorCode?.trim() || '';
    const status = q.status;
    const page = Math.max(1, parseInt(q.page) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(q.pageSize) || 20));
    const offset = (page - 1) * pageSize;

    const conditions: string[] = ['(company_id=$1 OR company_id IS NULL)'];
    const params: unknown[] = [companyId];
    let p = 2;

    if (search) {
      conditions.push(`(name_ar ILIKE $${p} OR name_tr ILIKE $${p} OR color_code ILIKE $${p})`);
      params.push(`%${search}%`); p++;
    }
    if (colorCode) { conditions.push(`color_code ILIKE $${p}`); params.push(`%${colorCode}%`); p++; }
    if (supplierCode) { conditions.push(`supplier_color_code ILIKE $${p}`); params.push(`%${supplierCode}%`); p++; }
    if (status === 'active') conditions.push('is_active=true');
    else if (status === 'inactive') conditions.push('is_active=false');

    const where = conditions.join(' AND ');
    const pool = getPool();
    const [rows, countRow] = await Promise.all([
      pool.query(
        `SELECT id,name_ar,name_tr,color_code,supplier_color_code,hex_color,notes,is_active,created_at,updated_at
         FROM fabric_colors WHERE ${where} ORDER BY name_ar ASC, id LIMIT $${p} OFFSET $${p + 1}`,
        [...params, pageSize, offset],
      ),
      pool.query(`SELECT COUNT(*)::int AS total FROM fabric_colors WHERE ${where}`, params),
    ]);

    return reply.send({ ok: true, data: rows.rows, total: countRow.rows[0].total, page, pageSize });
  });

  app.get('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const row = await pool.query(
      `SELECT id,name_ar,name_tr,color_code,supplier_color_code,hex_color,notes,is_active,created_at,updated_at
       FROM fabric_colors WHERE id=$1 AND (company_id=$2 OR company_id IS NULL)`,
      [id, companyId],
    );
    if (!row.rows.length) return sendError(reply, 404, 'اللون غير موجود', 'NOT_FOUND');
    return reply.send({ ok: true, data: row.rows[0] });
  });

  app.post('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    if (!canTaxonomy(req.user, 'edit')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const parsed = colorBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    d.color_code = commercialColorCode(d.color_code, d.name_ar, d.name_tr);
    const pool = getPool();
    const dupC = await findColorDuplicate(pool, companyId, null, d.name_ar, d.name_tr ?? '', d.color_code ?? '');
    if (dupC) return reply.status(409).send({ ok: false, message: DUPLICATE_HINT, code: 'DUPLICATE_DEFINITION', duplicateId: dupC.id });
    const row = await pool.query(
      `INSERT INTO fabric_colors(company_id,name_ar,name_tr,color_code,supplier_color_code,hex_color,notes)
       VALUES($1,$2,$3,$4,$5,$6,$7)
       RETURNING id,name_ar,name_tr,color_code,supplier_color_code,hex_color,notes,is_active,created_at`,
      [companyId, d.name_ar, d.name_tr, d.color_code, d.supplier_color_code, d.hex_color || null, d.notes],
    );
    return reply.status(201).send({ ok: true, data: row.rows[0] });
  });

  app.put('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    if (!canTaxonomy(req.user, 'edit')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const parsed = colorBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const rawExtra = (req.body ?? {}) as { withinItemId?: string | null; reason?: string };
    const withinItemId = rawExtra.withinItemId && z.string().uuid().safeParse(rawExtra.withinItemId).success ? rawExtra.withinItemId : null;
    const d = parsed.data;
    d.color_code = commercialColorCode(d.color_code, d.name_ar, d.name_tr);
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const curC = (await client.query('SELECT id, company_id, name_ar, name_tr, color_code, supplier_color_code, hex_color, notes, is_active FROM fabric_colors WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, companyId])).rows[0];
      if (!curC) { await client.query('ROLLBACK'); return sendError(reply, 404, 'اللون غير موجود', 'NOT_FOUND'); }
      const identityChanged = curC.name_ar !== d.name_ar || (curC.name_tr ?? '') !== (d.name_tr ?? '') || (curC.color_code ?? '') !== (d.color_code ?? '') || (curC.supplier_color_code ?? '') !== (d.supplier_color_code ?? '');
      const metaChanged = (curC.hex_color ?? null) !== (d.hex_color || null) || (curC.notes ?? '') !== (d.notes ?? '');
      if (identityChanged || metaChanged) {
        await acquireTaxonomyLock(client, `color|${companyId}|${normText(d.name_ar || d.name_tr)}|${normCode(d.color_code || d.supplier_color_code)}`);
        const unlinkedCc = Number((await client.query<{ n: string }>(
          `SELECT count(*)::text n FROM cartela_label_colors c
             JOIN cartela_labels cl ON cl.id=c.cartela_label_id AND cl.company_id=c.company_id
            WHERE c.company_id=$1 AND c.fabric_color_id=$2 AND cl.fabric_item_id IS NULL`,
          [companyId, id],
        )).rows[0]?.n ?? 0);
        const sharing = await listColorSharingItems(client, companyId, id);
        const sameCoItems = sharing.filter((x) => !x.otherCompany);
        const outsideItem = Boolean(withinItemId) && sameCoItems.some((x) => x.itemId !== withinItemId);
        const isShared = unlinkedCc > 0 || sharing.some((x) => x.otherCompany) || sameCoItems.length > 1 || outsideItem;
        if (isShared && !withinItemId) {
          await client.query('ROLLBACK');
          const names = sameCoItems.map((x) => `${x.name}${x.code ? ` (${x.code})` : ''} — ${x.rolls} توب`).join('، ');
          return reply.status(409).send({ ok: false, message: `اللون مشترك بين عدة خامات (${names || 'عدة شركات'}) — لا يُعدَّل السجل المشترك مباشرةً. حدّد الخامة المطلوبة لعزله لها وحدها.`, code: 'SHARED_COLOR', affectedItems: sharing });
        }
        if (isShared && withinItemId && !identityChanged && metaChanged) {
          await client.query('ROLLBACK');
          const names = sameCoItems.map((x) => `${x.name}${x.code ? ` (${x.code})` : ''} — ${x.rolls} توب`).join('، ');
          return reply.status(409).send({ ok: false, message: `اللون مشترك بين عدة خامات (${names || 'عدة شركات'}) — لا يُعدَّل اللون أو الملاحظات على السجل المشترك مباشرةً.`, code: 'SHARED_COLOR', affectedItems: sharing });
        }
        if (isShared && withinItemId) {
          await assertColorEditNoConflictWithinItem(client, companyId, withinItemId, id, {
            name: norm(d.name_ar || d.name_tr),
            code: norm(d.color_code || d.supplier_color_code),
            label: `${d.name_ar || d.name_tr} / ${d.color_code || d.supplier_color_code}`,
          });
          const nameChanged = norm(d.name_ar) !== norm(curC.name_ar);
          const rt = await retargetItemColors(
            client, companyId, [withinItemId], [id],
            { name: nameChanged ? d.name_ar.trim() : undefined, code: (d.color_code ?? '').trim() },
            rawExtra.reason || 'تعديل لون مشترك لخامة محددة',
            { preserveBarcodes: true, updateCartelaText: true, userId: userId ?? null, deactivateEmptySourceVariants: true },
          );
          const nextId = rt.targetColorIds[0] ?? id;
          const out = (await client.query('SELECT id,name_ar,name_tr,color_code,supplier_color_code,hex_color,notes,is_active,updated_at FROM fabric_colors WHERE id=$1 AND company_id=$2', [nextId, companyId])).rows[0];
          await client.query('COMMIT');
          return reply.send({ ok: true, data: out, isolated: true, operationIds: rt.operationIds });
        }
        if (identityChanged) {
          const dupC = await findColorDuplicate(client, companyId, id, d.name_ar, d.name_tr ?? '', d.color_code ?? '');
          if (dupC) { await client.query('ROLLBACK'); return reply.status(409).send({ ok: false, message: DUPLICATE_HINT, code: 'DUPLICATE_DEFINITION', duplicateId: dupC.id }); }
          await assertColorEditNoConflict(client, companyId, id, {
            name: normText(d.name_ar || d.name_tr), code: normCode(d.color_code || d.supplier_color_code), label: `${d.name_ar || d.name_tr} / ${d.color_code || d.supplier_color_code}` });
          await snapshotHistoricalInvoiceLinesForColor(client, companyId, id);
        }
      }
      const row = await client.query(
        `UPDATE fabric_colors SET name_ar=$3,name_tr=$4,color_code=$5,supplier_color_code=$6,hex_color=$7,notes=$8,updated_at=now() WHERE id=$1 AND company_id=$2 RETURNING id,name_ar,name_tr,color_code,supplier_color_code,hex_color,notes,is_active,updated_at`,
        [id, companyId, d.name_ar, d.name_tr, d.color_code, d.supplier_color_code, d.hex_color || null, d.notes],
      );
      await client.query('COMMIT');
      return reply.send({ ok: true, data: row.rows[0] });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      const x = e as { code?: string; message?: string };
      if (x.code === 'CONFLICT' || x.code === '23505') return reply.status(409).send({ ok: false, message: x.message || 'تعارض تصنيف', code: 'CLASSIFICATION_CONFLICT' });
      if (x.code === 'VALIDATION') return sendError(reply, 400, x.message || ArabicErrors.validation, 'VALIDATION');
      return reply.status(409).send({ ok: false, message: (e as Error).message, code: 'CLASSIFICATION_CONFLICT' });
    } finally { client.release(); }
  });

  app.patch('/:id/toggle-status', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    if (!canTaxonomy(req.user, 'delete')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { id } = req.params as { id: string };
    if (!z.string().uuid().safeParse(id).success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const cur = await client.query<{ is_active: boolean }>('SELECT is_active FROM fabric_colors WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, companyId]);
      if (!cur.rows.length) { await client.query('ROLLBACK'); return sendError(reply, 404, 'اللون غير موجود', 'NOT_FOUND'); }
      if (cur.rows[0].is_active) {
        const usage = await checkColorActiveUsage(client, companyId, id);
        if (usage.used) {
          await client.query('ROLLBACK');
          return reply.status(409).send({ ok: false, message: `لا يمكن تعطيل اللون: ${usage.blockers.join('؛ ')}`, code: 'CONFLICT', blockers: usage.blockers });
        }
      }
      const row = await client.query(`UPDATE fabric_colors SET is_active=NOT is_active,updated_at=now() WHERE id=$1 AND company_id=$2 RETURNING id,is_active`, [id, companyId]);
      await client.query('COMMIT');
      return reply.send({ ok: true, data: row.rows[0] });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally { client.release(); }
  });
  /** إضافة كود تجاري للون موجود (حتى لو مستعمل) على السجل نفسه — مع تدقيق وتراجع. */
  const codeErr = (reply: import('fastify').FastifyReply, e: unknown) => {
    if (e instanceof ColorCodeError) {
      const extra = e as ColorCodeError & { conflictKind?: string; affectedItems?: unknown[] };
      const status = e.code === 'NOT_FOUND' ? 404 : e.code === 'CONFLICT' ? 409 : 400;
      if (extra.conflictKind) {
        reply.status(status).send({ ok: false, message: e.message, code: extra.conflictKind, affectedItems: extra.affectedItems });
        return true;
      }
      sendError(reply, status, e.message, e.code);
      return true;
    }
    return false;
  };
  app.post('/:id/assign-code', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    if (!canTaxonomy(req.user, 'edit')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const body = z.object({ code: z.string().min(1).max(60) }).safeParse(req.body);
    if (!body.success || !z.string().uuid().safeParse(id).success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const withinItemId = (req.body as { withinItemId?: string | null } | undefined)?.withinItemId ?? null;
      const data = await assignColorCode(client, { companyId, userId: userId ?? null, colorId: id, code: body.data.code, withinItemId });
      await client.query('COMMIT');
      return reply.send({ ok: true, data });
    } catch (e) { await client.query('ROLLBACK'); if (codeErr(reply, e)) return reply; throw e; } finally { client.release(); }
  });
  app.post('/assign-code/:auditId/revert', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    if (!canTaxonomy(req.user, 'undo')) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { auditId } = req.params as { auditId: string };
    if (!z.string().uuid().safeParse(auditId).success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const data = await revertColorCodeAssignment(client, { companyId, userId: userId ?? null, auditId });
      await client.query('COMMIT');
      return reply.send({ ok: true, data });
    } catch (e) { await client.query('ROLLBACK'); if (codeErr(reply, e)) return reply; throw e; } finally { client.release(); }
  });
};
