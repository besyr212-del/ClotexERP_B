import type { FastifyPluginAsync } from 'fastify';
import { assertFreshVersion, expectedVersionFor } from '../services/realtimeSync.js';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest, canSeeFinance, requireEditOrGrant } from '../middleware/auth.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { sendError } from '../middleware/errorHandler.js';
import { describePartyChanges, insertPartyActivityLog } from '../services/partyActivityLogService.js';
import { recordPartyAuditEvent } from '../services/partyAuditLogService.js';
import { getSupplierStatement, getSupplierStatementByCurrency, getPartyStatementRange, getPartyStatementRanges } from '../services/partyStatementService.js';
import { getSupplierServiceInvoiceDetails } from '../services/supplierServiceInvoiceDetails.js';
import { formatZodValidationMessage, supplierBodySchema } from '../utils/partyBodySchema.js';

const supplierBody = supplierBodySchema;

function genCode(prefix = 'SUP') {
  return `${prefix}-${Date.now().toString(36).toUpperCase().slice(-6)}`;
}

async function assertTelegramChatAvailable(
  companyId: string,
  chatId: string,
  targetId?: string,
  db: { query: <T = any>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }> } = getPool(),
) {
  const value = chatId.trim();
  if (!value) return;
  const duplicate = await db.query<{ target_name: string }>(
    `SELECT target_name FROM telegram_chat_links
     WHERE company_id=$1 AND chat_id=$2 AND is_active=true
       AND ($3::uuid IS NULL OR target_id IS DISTINCT FROM $3::uuid)
     LIMIT 1`,
    [companyId, value, targetId ?? null],
  );
  if (duplicate.rows.length) {
    throw Object.assign(new Error(`هذا Chat ID مرتبط مسبقاً بـ ${duplicate.rows[0].target_name}.`), { code: 'TELEGRAM_DUPLICATE' });
  }
}

const SUPPLIER_FIELD_LABELS: Record<string, string> = { name: 'الاسم', phone: 'الهاتف', email: 'البريد', address: 'العنوان', country: 'الدولة', notes: 'الملاحظات', is_processing_party: 'جهة تصنيع', telegram_label: 'اسم تيليغرام' };

export const supplierRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const search = q.search?.trim() || '';
    const status = q.status; // 'active' | 'inactive' | undefined
    const country = q.country?.trim() || '';
    const isProcessingParty = q.isProcessingParty;
    const page = Math.max(1, parseInt(q.page) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(q.pageSize) || 20));
    const offset = (page - 1) * pageSize;

    const conditions: string[] = ['company_id = $1'];
    const params: unknown[] = [companyId];
    let p = 2;

    if (search) {
      conditions.push(`(name ILIKE $${p} OR code ILIKE $${p} OR phone ILIKE $${p})`);
      params.push(`%${search}%`);
      p++;
    }
    if (status === 'active') { conditions.push(`is_active = true`); }
    else if (status === 'inactive') { conditions.push(`is_active = false`); }
    if (country) { conditions.push(`country ILIKE $${p}`); params.push(`%${country}%`); p++; }
    if (isProcessingParty === 'true') conditions.push(`is_processing_party = true`);
    // موردون تقنيون ينشئهم استيراد كشف العميل لبنود «مشتريات قديمة» (LEGACY-SUP-…): ليسوا موردين فعليين فلا يظهرون بالسجل ولا بقوائم الاختيار؛ includeSystem=1 لإظهارهم.
    if (q.includeSystem !== '1') conditions.push(`code NOT LIKE 'LEGACY-SUP-%'`);

    const where = conditions.join(' AND ');
    const pool = getPool();
    const [rows, countRow] = await Promise.all([
      pool.query(
        `SELECT id,code,name,phone,email,address,country,notes,is_processing_party,telegram_chat_id,telegram_enabled,telegram_label,is_active,created_at,updated_at
         FROM suppliers WHERE ${where} ORDER BY name ASC, id LIMIT $${p} OFFSET $${p + 1}`,
        [...params, pageSize, offset],
      ),
      pool.query(`SELECT COUNT(*)::int AS total FROM suppliers WHERE ${where}`, params),
    ]);

    return reply.send({ ok: true, data: rows.rows, total: countRow.rows[0].total, page, pageSize });
  });

  /** N-0244: نطاق «كامل الفترة» للطرف (أقدم حركة بتاريخها الأصلي حتى اليوم) والعملات الفعلية. */
  app.get('/:id/statement-range', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canSeeFinance(req.user, 'suppliers')) return sendError(reply, 403, 'كشف الحساب والأمور المالية ليست ضمن صلاحياتك', 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const q = req.query as Record<string, string>;
    try {
      return reply.send({ ok: true, data: await getPartyStatementRange('SUPPLIER', req.user!.companyId, id, { currency: q.currency?.trim() || undefined }) });
    } catch (e) {
      if ((e as { code?: string }).code === 'NOT_FOUND') return sendError(reply, 404, 'المورد غير موجود', 'NOT_FOUND');
      throw e;
    }
  });

  /** N-0244: نطاقات «كامل الفترة» لعدة أطراف دفعة واحدة (التصدير الجماعي) — بوابة الطلبات الثقيلة تحدّ التزامن. */
  app.post('/statement-ranges', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canSeeFinance(req.user, 'suppliers')) return sendError(reply, 403, 'كشف الحساب والأمور المالية ليست ضمن صلاحياتك', 'FORBIDDEN');
    const body = (req.body ?? {}) as { ids?: unknown };
    const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === 'string') : [];
    if (ids.length > 1000) return sendError(reply, 400, 'الحد الأقصى 1000 طرف في الطلب الواحد', 'VALIDATION');
    return reply.send({ ok: true, data: await getPartyStatementRanges('SUPPLIER', req.user!.companyId, ids) });
  });

  app.get('/:id/statement', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canSeeFinance(req.user, 'suppliers')) return sendError(reply, 403, 'كشف الحساب والأمور المالية ليست ضمن صلاحياتك', 'FORBIDDEN');
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const q = req.query as Record<string, string>;
    try {
      const data = await getSupplierStatement(companyId, id, {
        fromDate: q.fromDate?.trim() || undefined,
        toDate: q.toDate?.trim() || undefined,
        currency: q.currency?.trim() || undefined,
        periodMode: q.period === 'full' ? 'full' : undefined,
      });
      return reply.send({ ok: true, data });
    } catch (e) {
      if ((e as { code?: string }).code === 'NOT_FOUND') {
        return sendError(reply, 404, e instanceof Error ? e.message : 'المورد غير موجود', 'NOT_FOUND');
      }
      throw e;
    }
  });

  /** تفاصيل فواتير الخدمات المصنعية المرحّلة داخل كشف المورد (قراءة فقط، مالية). */
  app.get('/:id/service-invoice-details', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canSeeFinance(req.user, 'suppliers')) return sendError(reply, 403, 'كشف الحساب والأمور المالية ليست ضمن صلاحياتك', 'FORBIDDEN');
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const q = req.query as Record<string, string>;
    const data = await getSupplierServiceInvoiceDetails(companyId, id, { fromDate: q.fromDate?.trim() || undefined, toDate: q.toDate?.trim() || undefined });
    return reply.send({ ok: true, data });
  });

  /** سياسة العملات (بشير) — البند 2، بنفس منطق مسار العميل المقابل. */
  app.get('/:id/statement-by-currency', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canSeeFinance(req.user, 'suppliers')) return sendError(reply, 403, 'كشف الحساب والأمور المالية ليست ضمن صلاحياتك', 'FORBIDDEN');
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const q = req.query as Record<string, string>;
    try {
      const data = await getSupplierStatementByCurrency(companyId, id, {
        fromDate: q.fromDate?.trim() || undefined,
        toDate: q.toDate?.trim() || undefined,
        periodMode: q.period === 'full' ? 'full' : undefined,
      });
      return reply.send({ ok: true, data });
    } catch (e) {
      if ((e as { code?: string }).code === 'NOT_FOUND') {
        return sendError(reply, 404, e instanceof Error ? e.message : 'المورد غير موجود', 'NOT_FOUND');
      }
      throw e;
    }
  });

  app.get('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const row = await pool.query(
      `SELECT id,code,name,phone,email,address,country,notes,is_processing_party,telegram_chat_id,telegram_enabled,telegram_label,is_active,created_at,updated_at
       FROM suppliers WHERE id=$1 AND company_id=$2`,
      [id, companyId],
    );
    if (!row.rows.length) { await assertFreshVersion(pool, 'suppliers', companyId, id); return sendError(reply, 404, 'المورد غير موجود', 'NOT_FOUND'); }
    return reply.send({ ok: true, data: row.rows[0] });
  });

  app.post('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const parsed = supplierBody.safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, formatZodValidationMessage(parsed.error), 'VALIDATION');
    }
    const d = parsed.data;
    const code = d.code?.trim() || genCode();
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await assertTelegramChatAvailable(companyId, d.telegramChatId, undefined, client);
      const row = await client.query(
        `INSERT INTO suppliers(company_id,code,name,phone,email,address,country,notes,is_processing_party,telegram_chat_id,telegram_enabled,telegram_label)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         RETURNING id,code,name,phone,email,address,country,notes,is_processing_party,telegram_chat_id,telegram_enabled,telegram_label,is_active,created_at`,
        [companyId, code, d.name, d.phone, d.email || null, d.address, d.country, d.notes, d.isProcessingParty, d.telegramChatId || null, d.telegramEnabled, d.telegramLabel || null],
      );
      const partyLogId = await insertPartyActivityLog(client, {
        companyId,
        partyType: 'SUPPLIER',
        partyId: row.rows[0].id,
        partyName: row.rows[0].name,
        activityType: 'CREATED',
        description: 'إنشاء مورد جديد',
        userId: req.user!.sub,
      });
      await recordPartyAuditEvent(client, {
        companyId,
        userId: req.user!.sub,
        partyType: 'SUPPLIER',
        partyId: row.rows[0].id,
        partyName: row.rows[0].name,
        partyCode: row.rows[0].code,
        partyPhone: row.rows[0].phone,
        action: 'PARTY_CREATED',
        categoryGroup: 'ADMIN',
        entityType: 'supplier',
        entityId: row.rows[0].id,
        referenceType: 'SUPPLIER',
        referenceId: row.rows[0].id,
        referenceNo: row.rows[0].code,
        status: 'ACTIVE',
        description: `إنشاء حساب مورد: ${row.rows[0].name}`,
        after: { name: row.rows[0].name, code: row.rows[0].code, phone: row.rows[0].phone, isProcessingParty: row.rows[0].is_processing_party },
        eventKey: `PTY_CR:${row.rows[0].id}`,
        partyLogId,
      });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: row.rows[0] });
    } catch (e: unknown) {
      await client.query('ROLLBACK').catch(() => undefined);
      if ((e as { code?: string }).code === '23505')
        return sendError(reply, 409, 'كود المورد مستخدم مسبقاً', 'DUPLICATE');
      if ((e as { code?: string }).code === 'TELEGRAM_DUPLICATE')
        return sendError(reply, 409, e instanceof Error ? e.message : 'Chat ID مستخدم مسبقاً', 'TELEGRAM_DUPLICATE_CHAT');
      throw e;
    } finally {
      client.release();
    }
  });

  app.put('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    if (!(await requireEditOrGrant(req, reply, 'suppliers', id))) return reply;
    const parsed = supplierBody.safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, formatZodValidationMessage(parsed.error), 'VALIDATION');
    }
    const d = parsed.data;
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await assertTelegramChatAvailable(companyId, d.telegramChatId, id, client);
      const before = (await client.query('SELECT name,phone,email,address,country,notes,is_processing_party,telegram_label FROM suppliers WHERE id=$1 AND company_id=$2', [id, companyId])).rows[0];
      const row = await client.query(
        `UPDATE suppliers SET name=$3,phone=$4,email=$5,address=$6,country=$7,notes=$8,is_processing_party=$9,
           telegram_chat_id=$10,telegram_enabled=$11,telegram_label=$12,updated_at=now()
         WHERE id=$1 AND company_id=$2 AND ($13::int IS NULL OR row_version=$13)
         RETURNING id,code,name,phone,email,address,country,notes,is_processing_party,telegram_chat_id,telegram_enabled,telegram_label,is_active,updated_at`,
        [id, companyId, d.name, d.phone, d.email || null, d.address, d.country, d.notes, d.isProcessingParty, d.telegramChatId || null, d.telegramEnabled, d.telegramLabel || null, expectedVersionFor('suppliers', id)],
      );
      if (!row.rows.length) {
        await assertFreshVersion(client, 'suppliers', companyId, id);
        await client.query('ROLLBACK').catch(() => undefined);
        return sendError(reply, 404, 'المورد غير موجود', 'NOT_FOUND');
      }
      const desc = ((diff) => (diff ? `تحديث بيانات المورد — ${diff}` : 'تحديث بيانات المورد'))(describePartyChanges(before, row.rows[0], SUPPLIER_FIELD_LABELS));
      const partyLogId = await insertPartyActivityLog(client, {
        companyId,
        partyType: 'SUPPLIER',
        partyId: id,
        partyName: row.rows[0].name,
        activityType: 'UPDATED',
        description: desc,
        userId: req.user!.sub,
      });
      await recordPartyAuditEvent(client, {
        companyId,
        userId: req.user!.sub,
        partyType: 'SUPPLIER',
        partyId: id,
        partyName: row.rows[0].name,
        partyCode: row.rows[0].code,
        partyPhone: row.rows[0].phone,
        action: 'PARTY_UPDATED',
        categoryGroup: 'ADMIN',
        entityType: 'supplier',
        entityId: id,
        referenceType: 'SUPPLIER',
        referenceId: id,
        referenceNo: row.rows[0].code,
        status: row.rows[0].is_active ? 'ACTIVE' : 'INACTIVE',
        description: desc,
        before: before ? { name: before.name, phone: before.phone, email: before.email, address: before.address, country: before.country, notes: before.notes, isProcessingParty: before.is_processing_party } : null,
        after: { name: row.rows[0].name, phone: row.rows[0].phone, email: row.rows[0].email, address: row.rows[0].address, country: row.rows[0].country, notes: row.rows[0].notes, isProcessingParty: row.rows[0].is_processing_party },
        partyLogId,
      });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: row.rows[0] });
    } catch (e: unknown) {
      await client.query('ROLLBACK').catch(() => undefined);
      if ((e as { code?: string }).code === '23505')
        return sendError(reply, 409, 'كود المورد مستخدم مسبقاً', 'DUPLICATE');
      if ((e as { code?: string }).code === 'TELEGRAM_DUPLICATE')
        return sendError(reply, 409, e instanceof Error ? e.message : 'Chat ID مستخدم مسبقاً', 'TELEGRAM_DUPLICATE_CHAT');
      throw e;
    } finally {
      client.release();
    }
  });

  app.patch('/:id/toggle-status', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    if (!(await requireEditOrGrant(req, reply, 'suppliers', id))) return reply;
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = await client.query(
        `UPDATE suppliers SET is_active = NOT is_active, updated_at=now()
         WHERE id=$1 AND company_id=$2 RETURNING id,is_active`,
        [id, companyId],
      );
      if (!row.rows.length) {
        await client.query('ROLLBACK').catch(() => undefined);
        return sendError(reply, 404, 'المورد غير موجود', 'NOT_FOUND');
      }
      const sup = (await client.query<{ name: string; code: string | null; phone: string | null }>('SELECT name, code, phone FROM suppliers WHERE id=$1 AND company_id=$2', [id, companyId])).rows[0];
      const nm = sup?.name ?? '';
      const active = Boolean(row.rows[0].is_active);
      const partyLogId = await insertPartyActivityLog(client, { companyId, partyType: 'SUPPLIER', partyId: id, partyName: nm, activityType: active ? 'ACTIVATED' : 'DEACTIVATED', description: active ? 'تفعيل المورد' : 'إيقاف المورد', userId: req.user!.sub });
      await recordPartyAuditEvent(client, {
        companyId,
        userId: req.user!.sub,
        partyType: 'SUPPLIER',
        partyId: id,
        partyName: nm,
        partyCode: sup?.code ?? null,
        partyPhone: sup?.phone ?? null,
        action: active ? 'PARTY_ACTIVATED' : 'PARTY_DEACTIVATED',
        categoryGroup: 'ADMIN',
        entityType: 'supplier',
        entityId: id,
        referenceType: 'SUPPLIER',
        referenceId: id,
        referenceNo: sup?.code ?? null,
        status: active ? 'ACTIVE' : 'INACTIVE',
        description: active ? 'تفعيل حساب المورد' : 'تعطيل حساب المورد',
        before: { isActive: !active },
        after: { isActive: active },
        partyLogId,
      });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: row.rows[0] });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  });
};
