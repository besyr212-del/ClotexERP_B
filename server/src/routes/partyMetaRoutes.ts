import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest, canEditDirect, canSeeCustomerFinance, canSeeFinance } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { insertPartyActivityLog } from '../services/partyActivityLogService.js';
import { recordPartyAuditEvent } from '../services/partyAuditLogService.js';

type Kind = 'CUSTOMER' | 'SUPPLIER';

/** رابط خرائط مقبول: http(s) من جوجل (maps.google / google.com/maps / goo.gl / maps.app.goo.gl). */
export function isGoogleMapsUrl(raw: string): boolean {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return false; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
  const h = u.hostname.toLowerCase();
  if (h === 'goo.gl' || h === 'maps.app.goo.gl' || h.endsWith('.goo.gl')) return true;
  if (h === 'maps.google.com' || /^maps\.google\.[a-z.]+$/.test(h)) return true;
  if (/^(www\.)?google\.[a-z.]+$/.test(h) && u.pathname.startsWith('/maps')) return true;
  return false;
}

const idP = z.string().uuid();
const locBody = z.object({
  name: z.string().trim().min(1, 'اسم الموقع مطلوب').max(120),
  mapsUrl: z.string().trim().min(1, 'رابط Google Maps مطلوب').max(1000),
  isPrimary: z.boolean().optional(),
}).strict();
const attBody = z.object({
  title: z.string().trim().min(1, 'اسم المرفق مطلوب').max(150),
  url: z.string().trim().min(1, 'رابط المرفق مطلوب').max(1000).refine((v) => /^https:\/\//i.test(v) || /^\/uploads\//.test(v), 'رابط مرفق غير صالح (https أو /uploads/)'),
}).strict();
const noteBody = z.object({ text: z.string().trim().min(1, 'نص الملاحظة مطلوب').max(2000) }).strict();
/** أنواع السجل غير المالية: وحدها تُعرض لمن لا يملك صلاحية المالية. */
const SAFE_LOG_TYPES = ['CREATED', 'UPDATED', 'ACTIVATED', 'DEACTIVATED', 'NOTE', 'LOCATION_ADDED', 'LOCATION_UPDATED', 'LOCATION_REMOVED', 'ATTACHMENT_ADDED', 'ATTACHMENT_REMOVED'];
const locPatch = locBody.partial().extend({ isActive: z.boolean().optional() }).strict();

/**
 * مواقع متعددة لطرف (عميل/مورد؛ التصنيفات المتعددة موجودة أصلاً في مساراتها). تُسجَّل تحت /api/customers و/api/suppliers بنفس الصلاحيات:
 * القراءة لكل مستخدم موثّق ضمن شركته (بيانات اتصال غير مالية — بلا أي رصيد أو سعر)، والكتابة لمن يملك «تعديل» الوحدة.
 */
export function partyMetaRoutes(kind: Kind): FastifyPluginAsync {
  const moduleCode = kind === 'CUSTOMER' ? 'customers' : 'suppliers';
  const partyTable = kind === 'CUSTOMER' ? 'customers' : 'suppliers';
  return async (app) => {
    const canWrite = (req: { user?: Parameters<typeof canEditDirect>[0] }) => canEditDirect(req.user, moduleCode);
    const assertParty = async (companyId: string, id: string) =>
      (await getPool().query(`SELECT id, name FROM ${partyTable} WHERE id=$1 AND company_id=$2`, [id, companyId])).rows[0] as { id: string; name: string } | undefined;

    // ── ملخص للقوائم: عدد مواقع كل طرف والموقع الرئيسي (بيانات غير مالية) ──
    app.get('/meta/summary', { preHandler: authenticateRequest }, async (req, reply) => {
      const { companyId } = req.user!;
      const locs = await getPool().query(
        `SELECT party_id, count(*)::int AS cnt, (array_agg(maps_url ORDER BY is_primary DESC, sort_order, created_at))[1] AS primary_url,
                (array_agg(name ORDER BY is_primary DESC, sort_order, created_at))[1] AS primary_name
           FROM party_locations WHERE company_id=$1 AND party_kind=$2 AND is_active GROUP BY party_id`, [companyId, kind]);
      const out: Record<string, { locationCount: number; primaryUrl: string | null; primaryName: string | null; categories: Array<{ id: string; name: string }> }> = {};
      const slot = (id: string) => (out[id] ??= { locationCount: 0, primaryUrl: null, primaryName: null, categories: [] });
      if (kind === 'SUPPLIER') {
        // تصنيفات الموردين الموجودة أصلاً (supplier_categories) — للعرض فقط في القائمة
        const cats = await getPool().query(
          `SELECT l.supplier_id AS party_id, c.id, c.name FROM supplier_category_links l JOIN supplier_categories c ON c.id=l.category_id
            WHERE l.company_id=$1 AND c.is_active ORDER BY c.sort_order, c.name`, [companyId]);
        for (const r of cats.rows) slot(r.party_id).categories.push({ id: r.id, name: r.name });
      }
      for (const r of locs.rows) { const s = slot(r.party_id); s.locationCount = r.cnt; s.primaryUrl = r.primary_url; s.primaryName = r.primary_name; }
      return reply.send({ ok: true, data: out });
    });

    const canFin = (req: { user?: Parameters<typeof canSeeFinance>[0] }) => (kind === 'CUSTOMER' ? canSeeCustomerFinance(req.user) : canSeeFinance(req.user, 'suppliers'));

    // ── ملف الطرف: ملاحظات ومرفقات وسجل تعديلات (غير مالية؛ سجل الحركات المالية لا يظهر لغير المخوّل) ──
    app.get('/:id/profile-extras', { preHandler: authenticateRequest }, async (req, reply) => {
      const { companyId } = req.user!; const id = idP.safeParse((req.params as { id: string }).id);
      if (!id.success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
      if (!(await assertParty(companyId, id.data))) return sendError(reply, 404, kind === 'CUSTOMER' ? 'العميل غير موجود' : 'المورد غير موجود', 'NOT_FOUND');
      const fin = canFin(req);
      const pool = getPool();
      const [att, log] = await Promise.all([
        pool.query(`SELECT a.id, a.title, a.url, a.created_at::text AS created_at, COALESCE(u.full_name,u.username) AS by_user FROM party_attachments a LEFT JOIN users u ON u.id=a.created_by
                      WHERE a.company_id=$1 AND a.party_kind=$2 AND a.party_id=$3 AND a.removed_at IS NULL ORDER BY a.created_at DESC`, [companyId, kind, id.data]),
        pool.query(`SELECT l.id, l.activity_type, l.description, l.created_at::text AS created_at, COALESCE(u.full_name,u.username) AS by_user${fin ? ', l.amount::float AS amount, l.currency_code' : ''}
                      FROM party_activity_logs l LEFT JOIN users u ON u.id=l.created_by_user_id
                     WHERE l.company_id=$1 AND l.party_type=$2 AND l.party_id=$3 ${fin ? '' : 'AND l.activity_type = ANY($4::text[]) AND l.amount IS NULL'}
                     ORDER BY l.created_at DESC LIMIT 200`, fin ? [companyId, kind, id.data] : [companyId, kind, id.data, SAFE_LOG_TYPES])]);
      return reply.send({ ok: true, data: { attachments: att.rows, history: log.rows, canWrite: canWrite(req), canSeeFinance: fin } });
    });
    app.post('/:id/notes', { preHandler: authenticateRequest }, async (req, reply) => {
      if (!canWrite(req)) return sendError(reply, 403, 'إضافة الملاحظات ليست ضمن صلاحياتك', 'FORBIDDEN');
      const { companyId, sub } = req.user!; const id = idP.safeParse((req.params as { id: string }).id); const p = noteBody.safeParse(req.body);
      if (!id.success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
      if (!p.success) return sendError(reply, 400, p.error.issues[0]?.message ?? 'بيانات غير صالحة', 'VALIDATION');
      const party = await assertParty(companyId, id.data);
      if (!party) return sendError(reply, 404, kind === 'CUSTOMER' ? 'العميل غير موجود' : 'المورد غير موجود', 'NOT_FOUND');
      const client = await getPool().connect();
      try {
        await client.query('BEGIN');
        const partyLogId = await insertPartyActivityLog(client, { companyId, partyType: kind, partyId: id.data, partyName: party.name, activityType: 'NOTE', description: p.data.text, userId: sub });
        await recordPartyAuditEvent(client, {
          companyId, userId: sub, partyType: kind, partyId: id.data, partyName: party.name,
          action: 'NOTE', categoryGroup: 'ADMIN', entityType: kind === 'CUSTOMER' ? 'customer' : 'supplier', entityId: id.data,
          status: 'ACTIVE', description: p.data.text, after: { note: p.data.text }, partyLogId,
        });
        await client.query('COMMIT');
      } catch (e) { await client.query('ROLLBACK').catch(() => undefined); throw e; } finally { client.release(); }
      return reply.code(201).send({ ok: true });
    });
    app.post('/:id/attachments', { preHandler: authenticateRequest }, async (req, reply) => {
      if (!canWrite(req)) return sendError(reply, 403, 'إدارة المرفقات ليست ضمن صلاحياتك', 'FORBIDDEN');
      const { companyId, sub } = req.user!; const id = idP.safeParse((req.params as { id: string }).id); const p = attBody.safeParse(req.body);
      if (!id.success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
      if (!p.success) return sendError(reply, 400, p.error.issues[0]?.message ?? 'بيانات غير صالحة', 'VALIDATION');
      const party = await assertParty(companyId, id.data);
      if (!party) return sendError(reply, 404, kind === 'CUSTOMER' ? 'العميل غير موجود' : 'المورد غير موجود', 'NOT_FOUND');
      const client = await getPool().connect();
      try {
        await client.query('BEGIN');
        const r = await client.query('INSERT INTO party_attachments (company_id, party_kind, party_id, title, url, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id', [companyId, kind, id.data, p.data.title, p.data.url, sub]);
        const partyLogId = await insertPartyActivityLog(client, { companyId, partyType: kind, partyId: id.data, partyName: party.name, activityType: 'ATTACHMENT_ADDED', description: `إضافة مرفق «${p.data.title}»`, userId: sub });
        await recordPartyAuditEvent(client, {
          companyId, userId: sub, partyType: kind, partyId: id.data, partyName: party.name,
          action: 'ATTACHMENT_ADDED', categoryGroup: 'ADMIN', entityType: 'party_attachment', entityId: r.rows[0].id,
          status: 'ACTIVE', description: `إضافة مرفق «${p.data.title}»`, after: { title: p.data.title }, partyLogId,
        });
        await client.query('COMMIT');
        return reply.code(201).send({ ok: true, data: { id: r.rows[0].id } });
      } catch (e) { await client.query('ROLLBACK').catch(() => undefined); throw e; } finally { client.release(); }
    });
    app.post('/:id/attachments/:aid/remove', { preHandler: authenticateRequest }, async (req, reply) => {
      if (!canWrite(req)) return sendError(reply, 403, 'إدارة المرفقات ليست ضمن صلاحياتك', 'FORBIDDEN');
      const { companyId, sub } = req.user!; const pr = req.params as { id: string; aid: string };
      const id = idP.safeParse(pr.id), aid = idP.safeParse(pr.aid);
      if (!id.success || !aid.success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
      const party = await assertParty(companyId, id.data);
      if (!party) return sendError(reply, 404, kind === 'CUSTOMER' ? 'العميل غير موجود' : 'المورد غير موجود', 'NOT_FOUND');
      const client = await getPool().connect();
      try {
        await client.query('BEGIN');
        const r = await client.query('UPDATE party_attachments SET removed_at=now(), removed_by=$5 WHERE id=$1 AND company_id=$2 AND party_kind=$3 AND party_id=$4 AND removed_at IS NULL RETURNING title', [aid.data, companyId, kind, id.data, sub]);
        if (!r.rows.length) { await client.query('ROLLBACK'); return sendError(reply, 404, 'المرفق غير موجود', 'NOT_FOUND'); }
        const partyLogId = await insertPartyActivityLog(client, { companyId, partyType: kind, partyId: id.data, partyName: party.name, activityType: 'ATTACHMENT_REMOVED', description: `إزالة مرفق «${r.rows[0].title}»`, userId: sub });
        await recordPartyAuditEvent(client, {
          companyId, userId: sub, partyType: kind, partyId: id.data, partyName: party.name,
          action: 'ATTACHMENT_REMOVED', categoryGroup: 'ADMIN', entityType: 'party_attachment', entityId: aid.data,
          status: 'DELETED', description: `إزالة مرفق «${r.rows[0].title}»`, before: { title: r.rows[0].title }, after: { removed: true }, partyLogId,
        });
        await client.query('COMMIT');
        return reply.send({ ok: true });
      } catch (e) { await client.query('ROLLBACK').catch(() => undefined); throw e; } finally { client.release(); }
    });

    // ── مواقع طرف محدد ──
    app.get('/:id/locations', { preHandler: authenticateRequest }, async (req, reply) => {
      const { companyId } = req.user!; const id = idP.safeParse((req.params as { id: string }).id);
      if (!id.success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
      const r = await getPool().query(
        `SELECT id, name, maps_url, is_primary, sort_order FROM party_locations
          WHERE company_id=$1 AND party_kind=$2 AND party_id=$3 AND is_active ORDER BY is_primary DESC, sort_order, created_at`, [companyId, kind, id.data]);
      return reply.send({ ok: true, data: r.rows });
    });
    app.post('/:id/locations', { preHandler: authenticateRequest }, async (req, reply) => {
      if (!canWrite(req)) return sendError(reply, 403, 'إدارة المواقع ليست ضمن صلاحياتك', 'FORBIDDEN');
      const { companyId, sub } = req.user!; const id = idP.safeParse((req.params as { id: string }).id);
      const p = locBody.safeParse(req.body);
      if (!id.success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
      if (!p.success) return sendError(reply, 400, p.error.issues[0]?.message ?? 'بيانات غير صالحة', 'VALIDATION');
      if (!isGoogleMapsUrl(p.data.mapsUrl)) return sendError(reply, 400, 'الرابط يجب أن يكون رابط Google Maps صالحاً', 'VALIDATION');
      const party = await assertParty(companyId, id.data);
      if (!party) return sendError(reply, 404, kind === 'CUSTOMER' ? 'العميل غير موجود' : 'المورد غير موجود', 'NOT_FOUND');
      const client = await getPool().connect();
      try {
        await client.query('BEGIN');
        const has = await client.query(`SELECT count(*)::int AS n FROM party_locations WHERE company_id=$1 AND party_kind=$2 AND party_id=$3 AND is_active`, [companyId, kind, id.data]);
        const makePrimary = p.data.isPrimary === true || has.rows[0].n === 0;
        if (makePrimary) await client.query(`UPDATE party_locations SET is_primary=false, updated_at=now() WHERE company_id=$1 AND party_kind=$2 AND party_id=$3 AND is_primary`, [companyId, kind, id.data]);
        const r = await client.query(
          `INSERT INTO party_locations (company_id, party_kind, party_id, name, maps_url, is_primary, sort_order, created_by)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, name, maps_url, is_primary, sort_order`,
          [companyId, kind, id.data, p.data.name, p.data.mapsUrl.trim(), makePrimary, has.rows[0].n + 1, sub]);
        const partyLogId = await insertPartyActivityLog(client, { companyId, partyType: kind, partyId: id.data, partyName: party.name, activityType: 'LOCATION_ADDED', description: `إضافة موقع «${p.data.name}»`, userId: sub });
        await recordPartyAuditEvent(client, {
          companyId, userId: sub, partyType: kind, partyId: id.data, partyName: party.name,
          action: 'LOCATION_ADDED', categoryGroup: 'ADMIN', entityType: 'party_location', entityId: r.rows[0].id,
          status: 'ACTIVE', description: `إضافة موقع «${p.data.name}»`, after: { name: p.data.name, isPrimary: makePrimary }, partyLogId,
        });
        await client.query('COMMIT');
        return reply.code(201).send({ ok: true, data: r.rows[0] });
      } catch (e) { await client.query('ROLLBACK').catch(() => undefined); throw e; } finally { client.release(); }
    });
    app.patch('/:id/locations/:lid', { preHandler: authenticateRequest }, async (req, reply) => {
      if (!canWrite(req)) return sendError(reply, 403, 'إدارة المواقع ليست ضمن صلاحياتك', 'FORBIDDEN');
      const { companyId, sub } = req.user!; const pr = req.params as { id: string; lid: string };
      const id = idP.safeParse(pr.id); const lid = idP.safeParse(pr.lid); const p = locPatch.safeParse(req.body);
      if (!id.success || !lid.success) return sendError(reply, 400, 'معرّف غير صالح', 'VALIDATION');
      if (!p.success) return sendError(reply, 400, p.error.issues[0]?.message ?? 'بيانات غير صالحة', 'VALIDATION');
      if (p.data.mapsUrl !== undefined && !isGoogleMapsUrl(p.data.mapsUrl)) return sendError(reply, 400, 'الرابط يجب أن يكون رابط Google Maps صالحاً', 'VALIDATION');
      const party = await assertParty(companyId, id.data);
      if (!party) return sendError(reply, 404, kind === 'CUSTOMER' ? 'العميل غير موجود' : 'المورد غير موجود', 'NOT_FOUND');
      const client = await getPool().connect();
      try {
        await client.query('BEGIN');
        const cur = await client.query<{ id: string; name: string; maps_url: string; is_primary: boolean }>(
          `SELECT id, name, maps_url, is_primary FROM party_locations WHERE id=$1 AND company_id=$2 AND party_kind=$3 AND party_id=$4 AND is_active FOR UPDATE`,
          [lid.data, companyId, kind, id.data],
        );
        if (!cur.rows.length) { await client.query('ROLLBACK'); return sendError(reply, 404, 'الموقع غير موجود', 'NOT_FOUND'); }
        if (p.data.isPrimary === true) await client.query(`UPDATE party_locations SET is_primary=false, updated_at=now() WHERE company_id=$1 AND party_kind=$2 AND party_id=$3 AND is_primary AND id<>$4`, [companyId, kind, id.data, lid.data]);
        const deactivating = p.data.isActive === false;
        await client.query(
          `UPDATE party_locations SET name=COALESCE($2,name), maps_url=COALESCE($3,maps_url), is_primary=CASE WHEN $5 THEN false WHEN $4::boolean IS NULL THEN is_primary ELSE $4 END, is_active=CASE WHEN $5 THEN false ELSE is_active END, updated_at=now() WHERE id=$1`,
          [lid.data, p.data.name ?? null, p.data.mapsUrl?.trim() ?? null, p.data.isPrimary ?? null, deactivating]);
        if (deactivating && cur.rows[0].is_primary) {
          await client.query(`UPDATE party_locations SET is_primary=true, updated_at=now() WHERE id=(SELECT id FROM party_locations WHERE company_id=$1 AND party_kind=$2 AND party_id=$3 AND is_active ORDER BY sort_order, created_at LIMIT 1)`, [companyId, kind, id.data]);
        }
        const locName = p.data.name ?? cur.rows[0].name;
        const partyLogId = await insertPartyActivityLog(client, { companyId, partyType: kind, partyId: id.data, partyName: party.name, activityType: deactivating ? 'LOCATION_REMOVED' : 'LOCATION_UPDATED', description: deactivating ? `إلغاء موقع «${cur.rows[0].name}»` : `تعديل موقع «${locName}»`, userId: sub });
        await recordPartyAuditEvent(client, {
          companyId, userId: sub, partyType: kind, partyId: id.data, partyName: party.name,
          action: deactivating ? 'LOCATION_REMOVED' : 'LOCATION_UPDATED', categoryGroup: 'ADMIN',
          entityType: 'party_location', entityId: lid.data, status: deactivating ? 'INACTIVE' : 'ACTIVE',
          description: deactivating ? `إلغاء موقع «${cur.rows[0].name}»` : `تعديل موقع «${locName}»`,
          before: { name: cur.rows[0].name, isPrimary: cur.rows[0].is_primary, isActive: true },
          after: { name: locName, isPrimary: deactivating ? false : (p.data.isPrimary ?? cur.rows[0].is_primary), isActive: !deactivating },
          partyLogId,
        });
        await client.query('COMMIT');
      } catch (e) { await client.query('ROLLBACK').catch(() => undefined); throw e; } finally { client.release(); }
      return reply.send({ ok: true });
    });
  };
}
