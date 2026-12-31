import { ACTION_LABELS, PERMISSION_GROUPS, PERMISSION_MODULES } from '../services/permissionCatalog.js';
import { listUserWarehouses, saveUserWarehouses } from '../services/warehouseAccess.js';
import { accessAuthority, PRIVILEGED_ROLES, canGrantPermissions, deletePermissionTemplate, grantedMatrixCodes, listPermissionTemplates, savePermissionTemplate, saveUserPermissions } from '../services/userPermissionService.js';
import bcrypt from 'bcryptjs';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import https from 'node:https';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest, requirePlatformAdmin } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { purgeBusinessData } from '../services/purgeBusinessDataService.js';
import { listActiveSessions, revokeActiveSession, revokeUserSessions, buildSessionKey } from '../services/activeSessionsService.js';
import { endUserSessions, listPresence, listSessionLog } from '../services/sessionLogService.js';
import {
  createDatabaseBackupFile,
  safeUnlink,
} from '../services/databaseBackupDownloadService.js';
import { createReadStream } from 'node:fs';

const settingBody = z.object({
  key: z.string().min(1),
  value: z.record(z.unknown()).default({}),
});

const userBody = z.object({
  username: z.string().min(2),
  fullName: z.string().optional().default(''),
  password: z.string().min(6).optional(),
  role: z.string().min(1).default('viewer'),
  isActive: z.boolean().default(true),
  notes: z.string().optional().default(''),
  // يُقبَل فقط من مدير المنصة (isPlatformAdmin) — غير ذلك يُتجاهَل ويُستخدم
  // company_id المستخدم المُنشئ نفسه دائماً، كما كان الحال قبل هذا الحقل.
  companyId: z.string().uuid().optional(),
});

/** رسالة واضحة بدل «البيانات المرسلة غير صالحة» عند فشل إنشاء/تعديل مستخدم. */
function userValidationMessage(error: z.ZodError): string {
  const first = error.issues[0];
  const field = String(first?.path?.[0] ?? '');
  if (field === 'password') return 'كلمة المرور يجب ألا تقل عن 6 أحرف';
  if (field === 'username') return 'اسم المستخدم يجب ألا يقل عن حرفين';
  if (field === 'role') return 'اختر دور المستخدم';
  return ArabicErrors.validation;
}

const roleBody = z.object({
  name: z.string().min(1),
  permissionCodes: z.array(z.string()).default([]),
});

const telegramTestBody = z.object({
  botToken: z.string().trim().optional().default(''),
  chatId: z.string().trim().optional().default(''),
});

const purgeBusinessDataBody = z.object({
  confirmPhrase: z.literal('مسح البيانات'),
  password: z.string().min(1),
});

function requirePermission(user: { role: string; permissions: string[] } | undefined, code: string) {
  if (!user) return false;
  return user.role === 'admin' || user.permissions.includes(code);
}

function maskToken(token: unknown): string {
  const value = String(token || '').trim();
  if (!value) return '';
  if (value.length <= 12) return '********';
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

function sanitizeSettings(key: string, value: unknown): unknown {
  if (key !== 'mail' || !value || typeof value !== 'object' || Array.isArray(value)) return value;
  const mail = { ...(value as Record<string, unknown>) };
  const token = String(mail.telegramBotToken || '');
  delete mail.telegramBotToken;
  mail.telegramBotTokenMasked = maskToken(token);
  mail.telegramBotTokenConfigured = Boolean(token.trim());
  return mail;
}

async function getSavedTelegramToken(companyId: string): Promise<string> {
  const row = await getPool().query<{ value: Record<string, unknown> }>(
    `SELECT value FROM system_settings WHERE company_id=$1 AND key='mail'`,
    [companyId],
  );
  return String(row.rows[0]?.value?.telegramBotToken || '').trim();
}

function telegramRequest<T>(botToken: string, method: string, payload?: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    const body = payload ? JSON.stringify(payload) : '';
    const req = https.request(
      {
        method: body ? 'POST' : 'GET',
        hostname: 'api.telegram.org',
        path: `/bot${encodeURIComponent(botToken)}/${method}`,
        headers: body
          ? { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) }
          : undefined,
        timeout: 15_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          try {
            const json = JSON.parse(text) as T & { ok?: boolean; description?: string };
            if (res.statusCode && res.statusCode >= 400) {
              reject(new Error(json.description || `Telegram HTTP ${res.statusCode}`));
              return;
            }
            resolve(json);
          } catch {
            reject(new Error(text || 'Telegram returned an invalid response'));
          }
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('Telegram request timeout')));
    if (body) req.write(body);
    req.end();
  });
}

export const systemRoutes: FastifyPluginAsync = async (app) => {
  app.get('/info', async () => ({
    ok: true,
    name: 'fabric-warehouse-api',
    version: '0.1.0',
    phase: 1,
  }));

  app.get('/settings', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    if (!requirePermission(req.user, 'settings.view')) {
      return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    }

    const rows = await getPool().query(
      `SELECT key, value FROM system_settings WHERE company_id=$1 ORDER BY key ASC`,
      [companyId],
    );
    return reply.send({
      ok: true,
      data: Object.fromEntries(rows.rows.map((row) => [row.key, sanitizeSettings(row.key, row.value)])),
    });
  });

  app.put('/settings/:key', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    if (!requirePermission(req.user, 'settings.manage')) {
      return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    }

    const { key } = req.params as { key: string };
    const parsed = settingBody.safeParse({ ...(req.body as object), key });
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');

    let valueToSave = parsed.data.value;
    if (parsed.data.key === 'mail') {
      const current = await getPool().query<{ value: Record<string, unknown> }>(
        `SELECT value FROM system_settings WHERE company_id=$1 AND key='mail'`,
        [companyId],
      );
      const next = { ...(current.rows[0]?.value ?? {}), ...valueToSave };
      if (!String(next.telegramBotToken || '').trim() && current.rows[0]?.value?.telegramBotToken) {
        next.telegramBotToken = current.rows[0].value.telegramBotToken;
      }
      delete next.telegramBotTokenMasked;
      delete next.telegramBotTokenConfigured;
      valueToSave = next;
    }

    const row = await getPool().query(
      `INSERT INTO system_settings(company_id, key, value)
       VALUES($1,$2,$3::jsonb)
       ON CONFLICT (company_id, key) DO UPDATE SET value=EXCLUDED.value
       RETURNING key, value`,
      [companyId, parsed.data.key, JSON.stringify(valueToSave)],
    );
    return reply.send({ ok: true, data: { key: row.rows[0].key, value: sanitizeSettings(row.rows[0].key, row.rows[0].value) } });
  });

  app.post('/telegram/test', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    if (!requirePermission(req.user, 'settings.manage')) {
      return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    }

    const parsed = telegramTestBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const token = parsed.data.botToken || await getSavedTelegramToken(companyId);
    if (!token) return sendError(reply, 400, 'توكن بوت تيليغرام غير محفوظ', 'TELEGRAM_TOKEN_MISSING');

    try {
      const me = await telegramRequest<{ ok: boolean; result: { id: number; username?: string; first_name?: string } }>(token, 'getMe');
      if (parsed.data.chatId) {
        await telegramRequest(token, 'sendMessage', {
          chat_id: parsed.data.chatId,
          text: 'رسالة اختبار من نظام CLOTEX. تم ربط تيليغرام بنجاح.',
        });
      }
      return reply.send({ ok: true, data: me.result });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return sendError(reply, 502, `فشل اختبار تيليغرام: ${message}`, 'TELEGRAM_FAILED');
    }
  });

  app.get('/telegram/updates', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    if (!requirePermission(req.user, 'settings.manage')) {
      return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    }

    const token = await getSavedTelegramToken(companyId);
    if (!token) return sendError(reply, 400, 'احفظ توكن بوت تيليغرام أولا', 'TELEGRAM_TOKEN_MISSING');

    try {
      const data = await telegramRequest<{
        ok: boolean;
        result: Array<{
          update_id: number;
          message?: {
            date?: number;
            text?: string;
            chat?: { id: number; type: string; first_name?: string; last_name?: string; username?: string; title?: string };
            from?: { first_name?: string; last_name?: string; username?: string };
          };
        }>;
      }>(token, 'getUpdates');

      const byChat = new Map<string, {
        chatId: string;
        chatType: string;
        name: string;
        username: string;
        lastMessage: string;
        lastUpdateId: number;
        lastMessageAt: string;
      }>();

      for (const item of data.result) {
        const chat = item.message?.chat;
        if (!chat) continue;
        const chatId = String(chat.id);
        const name = [chat.first_name, chat.last_name].filter(Boolean).join(' ') || chat.title || item.message?.from?.first_name || chatId;
        byChat.set(chatId, {
          chatId,
          chatType: chat.type,
          name,
          username: chat.username || item.message?.from?.username || '',
          lastMessage: item.message?.text || '',
          lastUpdateId: item.update_id,
          lastMessageAt: item.message?.date ? new Date(item.message.date * 1000).toISOString() : '',
        });
      }

      return reply.send({
        ok: true,
        data: Array.from(byChat.values()).sort((a, b) => b.lastUpdateId - a.lastUpdateId).slice(0, 50),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return sendError(reply, 502, `فشل جلب محادثات تيليغرام: ${message}`, 'TELEGRAM_FAILED');
    }
  });

  app.get('/permissions', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canGrantPermissions(req.user)) {
      return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    }

    const pool = getPool();
    const [roles, permissions, rolePermissions] = await Promise.all([
      pool.query(`SELECT id, code, name FROM roles ORDER BY code ASC`),
      pool.query(`SELECT id, code, name, category FROM permissions ORDER BY category ASC, code ASC`),
      pool.query(
        `SELECT r.code AS role_code, p.code AS permission_code
         FROM role_permissions rp
         JOIN roles r ON r.id=rp.role_id
         JOIN permissions p ON p.id=rp.permission_id
         ORDER BY r.code, p.code`,
      ),
    ]);

    return reply.send({
      ok: true,
      roles: roles.rows,
      permissions: permissions.rows,
      rolePermissions: rolePermissions.rows,
    });
  });

  app.put('/roles/:code', { preHandler: authenticateRequest }, async (req, reply) => {
    // الأدوار/الصلاحيات (roles/permissions/role_permissions) عالمية بلا
    // company_id — تعديلها يؤثر على كل الحسابات دفعة واحدة، فيُسمح لمدير
    // المنصة فقط، وليس أي "أدمن" شركة عادية.
    if (!requirePlatformAdmin(req.user)) {
      return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    }

    const { code } = req.params as { code: string };
    const parsed = roleBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const roleRow = await client.query(
        `INSERT INTO roles(code, name) VALUES($1,$2)
         ON CONFLICT (code) DO UPDATE SET name=EXCLUDED.name
         RETURNING id, code, name`,
        [code, parsed.data.name],
      );

      await client.query('DELETE FROM role_permissions WHERE role_id=$1', [roleRow.rows[0].id]);
      for (const permissionCode of parsed.data.permissionCodes) {
        await client.query(
          `INSERT INTO role_permissions(role_id, permission_id)
           SELECT $1, id FROM permissions WHERE code=$2
           ON CONFLICT DO NOTHING`,
          [roleRow.rows[0].id, permissionCode],
        );
      }

      await client.query('COMMIT');
      return reply.send({ ok: true, data: roleRow.rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  app.get('/users', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    if (!canGrantPermissions(req.user)) {
      return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    }

    const q = req.query as { companyId?: string };
    // لمدير المنصة فقط: عرض مستخدمي حساب آخر (فرع) دون تبديل الجلسة النشطة فعلياً.
    const targetCompanyId = requirePlatformAdmin(req.user) && q.companyId ? q.companyId : companyId;

    // الافتراضي: كل النشط والموقوف والمحظور؛ المحذوفون (حذف منطقي) يظهرون عند طلبهم فقط.
    const includeDeleted = (req.query as { includeDeleted?: string }).includeDeleted === '1';
    const rows = await getPool().query(
      `SELECT id, username, full_name, role, is_active, notes, perm_mode, created_at, updated_at,
              (blocked_at IS NOT NULL) AS blocked, blocked_at, block_reason, (deleted_at IS NOT NULL) AS deleted, deleted_at
       FROM users WHERE company_id=$1 AND ($2 OR deleted_at IS NULL) ORDER BY deleted_at NULLS FIRST, created_at DESC`,
      [targetCompanyId, includeDeleted],
    );
    return reply.send({ ok: true, data: rows.rows });
  });

  // ───────── حظر/إلغاء حظر/حذف/استعادة المستخدمين + حالة الاتصال وسجل الجلسات ─────────
  const guardTarget = async (req: FastifyRequest, reply: FastifyReply, allowSelf = false) => {
    if (!canGrantPermissions(req.user)) { sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN'); return null; }
    const { id } = req.params as { id: string };
    if (!z.string().uuid().safeParse(id).success) { sendError(reply, 400, ArabicErrors.validation, 'VALIDATION'); return null; }
    const isPlatform = requirePlatformAdmin(req.user);
    const row = (await getPool().query<{ id: string; company_id: string; role: string; is_platform_admin: boolean; deleted_at: string | null }>(
      'SELECT id, company_id, role, is_platform_admin, deleted_at FROM users WHERE id=$1 AND ($2 OR company_id=$3)', [id, isPlatform, req.user!.companyId])).rows[0];
    if (!row) { sendError(reply, 404, 'المستخدم غير موجود', 'NOT_FOUND'); return null; }
    if (!allowSelf && row.id === req.user!.sub) { sendError(reply, 400, 'لا يمكنك تنفيذ هذا الإجراء على حسابك أنت', 'VALIDATION'); return null; }
    // مدير المنصة وحسابات «مدير النظام» لا يُحظر/يُحذف إلا بيد مدير نظام (أو مالك المنصة للأول)
    if (row.is_platform_admin && !isPlatform) { sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN'); return null; }
    if (row.role === 'admin' && req.user!.role !== 'admin' && !isPlatform) { sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN'); return null; }
    if (accessAuthority(req.user) === 'EXPLICIT' && PRIVILEGED_ROLES.includes(row.role)) { sendError(reply, 403, 'لا يجوز لك إدارة هذا الدور؛ للمالك فقط', 'FORBIDDEN'); return null; }
    return row;
  };
  app.post('/users/:id/block', { preHandler: authenticateRequest }, async (req, reply) => {
    const row = await guardTarget(req, reply); if (!row) return reply;
    const parsed = z.object({ reason: z.string().trim().max(300).optional() }).strict().safeParse(req.body ?? {});
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    await getPool().query('UPDATE users SET blocked_at=now(), blocked_by_user_id=$2, block_reason=$3, updated_at=now() WHERE id=$1', [row.id, req.user!.sub, parsed.data.reason || null]);
    revokeUserSessions(row.id, row.company_id);
    await endUserSessions(getPool(), row.company_id, row.id, 'BLOCKED');
    return reply.send({ ok: true });
  });
  app.post('/users/:id/unblock', { preHandler: authenticateRequest }, async (req, reply) => {
    const row = await guardTarget(req, reply); if (!row) return reply;
    await getPool().query('UPDATE users SET blocked_at=NULL, blocked_by_user_id=NULL, block_reason=NULL, updated_at=now() WHERE id=$1', [row.id]);
    return reply.send({ ok: true });
  });
  // «حذف» = حذف منطقي: يخفي المستخدم ويمنع دخوله ويحفظ كل تاريخه (فواتير/سندات/سجلات) سليماً، ويمكن استعادته.
  app.delete('/users/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const row = await guardTarget(req, reply); if (!row) return reply;
    await getPool().query('UPDATE users SET deleted_at=now(), deleted_by_user_id=$2, is_active=false, updated_at=now() WHERE id=$1', [row.id, req.user!.sub]);
    revokeUserSessions(row.id, row.company_id);
    await endUserSessions(getPool(), row.company_id, row.id, 'DELETED');
    return reply.send({ ok: true });
  });
  app.post('/users/:id/restore', { preHandler: authenticateRequest }, async (req, reply) => {
    const row = await guardTarget(req, reply); if (!row) return reply;
    if (!row.deleted_at) return sendError(reply, 400, 'المستخدم غير محذوف', 'VALIDATION');
    const clash = await getPool().query('SELECT 1 FROM users u WHERE u.deleted_at IS NULL AND u.username = (SELECT username FROM users WHERE id=$1)', [row.id]);
    if (clash.rows.length) return sendError(reply, 409, 'اسم المستخدم صار مستخدماً لحساب آخر؛ غيّره أولاً', 'DUPLICATE');
    await getPool().query('UPDATE users SET deleted_at=NULL, deleted_by_user_id=NULL, is_active=true, updated_at=now() WHERE id=$1', [row.id]);
    return reply.send({ ok: true });
  });
  const dateOnly = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional();
  app.get('/users-presence', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'settings.manage') && !canGrantPermissions(req.user)) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const q = z.object({ from: dateOnly, to: dateOnly, includeDeleted: z.enum(['0', '1']).optional() }).safeParse(req.query);
    if (!q.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    return reply.send({ ok: true, data: await listPresence(getPool(), req.user!.companyId, { from: q.data.from, to: q.data.to, includeDeleted: q.data.includeDeleted === '1' }) });
  });
  app.get('/session-log', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'settings.manage') && !canGrantPermissions(req.user)) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const q = z.object({ userId: z.string().uuid().optional(), from: dateOnly, to: dateOnly, limit: z.coerce.number().int().min(1).max(1000).optional() }).safeParse(req.query);
    if (!q.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    return reply.send({ ok: true, data: await listSessionLog(getPool(), req.user!.companyId, q.data) });
  });

  app.post('/users', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const authority = accessAuthority(req.user);
    if (!authority) {
      return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    }

    const parsed = userBody.required({ password: true }).safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, userValidationMessage(parsed.error), 'VALIDATION');
    if (authority === 'EXPLICIT' && PRIVILEGED_ROLES.includes(parsed.data.role)) return sendError(reply, 403, 'لا يجوز لك إنشاء حساب بهذا الدور؛ للمالك فقط', 'FORBIDDEN');

    const targetCompanyId =
      requirePlatformAdmin(req.user) && parsed.data.companyId ? parsed.data.companyId : companyId;

    const passwordHash = await bcrypt.hash(parsed.data.password, 12);
    try {
      const row = await getPool().query(
        `INSERT INTO users(company_id, username, full_name, password_hash, role, is_active, notes)
         VALUES($1,$2,$3,$4,$5,$6,$7)
         RETURNING id, username, full_name, role, is_active, notes, created_at`,
        [
          targetCompanyId,
          parsed.data.username.trim(),
          parsed.data.fullName || null,
          passwordHash,
          parsed.data.role,
          parsed.data.isActive,
          parsed.data.notes || null,
        ],
      );
      // حساب أنشأه مفوَّض يبدأ بوضع «مخصّص» بلا أي صلاحية (لا صلاحيات افتراضية من الدور)
      if (authority === 'EXPLICIT') await getPool().query("UPDATE users SET perm_mode='CUSTOM' WHERE id=$1", [row.rows[0].id]);
      await getPool().query(`INSERT INTO audit_logs(company_id, user_id, action, entity_type, entity_id, details) VALUES($1,$2,'USER_CREATED','user',$3,$4)`, [targetCompanyId, req.user!.sub, row.rows[0].id, JSON.stringify({ username: row.rows[0].username, role: row.rows[0].role, by: req.user!.username, delegated: authority === 'EXPLICIT' })]);
      return reply.status(201).send({ ok: true, data: row.rows[0] });
    } catch (error: unknown) {
      const code = (error as { code?: string }).code;
      if (code === '23505') {
        return sendError(reply, 409, 'اسم المستخدم مستخدم مسبقا', 'DUPLICATE');
      }
      if (code === '23503') {
        return sendError(reply, 400, 'الحساب المحدد غير موجود', 'COMPANY_NOT_FOUND');
      }
      throw error;
    }
  });

  app.put('/users/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const authority = accessAuthority(req.user);
    if (!authority) {
      return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    }

    const { id } = req.params as { id: string };
    const parsed = userBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, userValidationMessage(parsed.error), 'VALIDATION');
    const targetRow = (await getPool().query<{ role: string; is_platform_admin: boolean; username: string }>('SELECT role, is_platform_admin, username FROM users WHERE id=$1 AND (company_id=$2 OR $3)', [id, companyId, requirePlatformAdmin(req.user)])).rows[0];
    if (!targetRow) return sendError(reply, 404, 'المستخدم غير موجود', 'NOT_FOUND');
    if (authority === 'EXPLICIT') {
      // المفوَّض: لا يعدّل نفسه ولا مدير نظام ولا الأدوار الواسعة، ولا يرفع أحداً إلى دور واسع
      if (id === req.user!.sub) return sendError(reply, 400, 'لا يمكنك تعديل حسابك بنفسك', 'VALIDATION');
      if (targetRow.is_platform_admin || PRIVILEGED_ROLES.includes(targetRow.role) || PRIVILEGED_ROLES.includes(parsed.data.role)) return sendError(reply, 403, 'لا يجوز لك تعديل هذا الدور؛ للمالك فقط', 'FORBIDDEN');
    }
    if (targetRow.role !== parsed.data.role) {
      await getPool().query(`INSERT INTO audit_logs(company_id, user_id, action, entity_type, entity_id, details) VALUES($1,$2,'USER_ROLE_CHANGED','user',$3,$4)`, [companyId, req.user!.sub, id, JSON.stringify({ target: targetRow.username, from: targetRow.role, to: parsed.data.role, by: req.user!.username, delegated: authority === 'EXPLICIT' })]);
    }

    // مدير المنصة يقدر يعدّل مستخدماً بأي فرع (يعرضه أصلاً عبر ?companyId=)،
    // غيره مقيَّد بحسابه فقط — نفس حد الأمان المتبع بباقي المسارات.
    const isPlatformAdmin = requirePlatformAdmin(req.user);
    const passwordHash = parsed.data.password ? await bcrypt.hash(parsed.data.password, 12) : null;
    const row = await getPool().query(
      `UPDATE users
       SET username=$3,
           full_name=$4,
           role=$5,
           is_active=$6,
           password_hash=COALESCE($7, password_hash),
           notes=$8,
           updated_at=now()
       WHERE id=$1 AND ($9 OR company_id=$2)
       RETURNING id, username, full_name, role, is_active, notes, updated_at`,
      [
        id,
        companyId,
        parsed.data.username.trim(),
        parsed.data.fullName || null,
        parsed.data.role,
        parsed.data.isActive,
        passwordHash,
        parsed.data.notes || null,
        isPlatformAdmin,
      ],
    );

    if (!row.rows.length) return sendError(reply, 404, 'المستخدم غير موجود', 'NOT_FOUND');
    return reply.send({ ok: true, data: row.rows[0] });
  });

  // ───────── مصفوفة الصلاحيات التفصيلية لكل مستخدم ─────────
  app.get('/permission-catalog', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canGrantPermissions(req.user)) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    return reply.send({ ok: true, data: { groups: PERMISSION_GROUPS, modules: PERMISSION_MODULES, actionLabels: ACTION_LABELS } });
  });

  app.get('/users/:id/permissions', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canGrantPermissions(req.user)) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const pool = getPool();
    const u = await pool.query<{ id: string; role: string; perm_mode: string; company_id: string; username: string }>('SELECT id, role, perm_mode, company_id, username FROM users WHERE id=$1', [id]);
    const row = u.rows[0];
    if (!row || (row.company_id !== req.user!.companyId && !requirePlatformAdmin(req.user))) return sendError(reply, 404, 'المستخدم غير موجود', 'NOT_FOUND');
    const audit = await pool.query(
      `SELECT a.changed_at, a.mode, a.granted_count, a.added, a.removed, cu.username AS changed_by_name
         FROM user_permission_audit a LEFT JOIN users cu ON cu.id = a.changed_by WHERE a.user_id=$1 ORDER BY a.changed_at DESC LIMIT 20`, [id]);
    return reply.send({ ok: true, data: { userId: row.id, username: row.username, role: row.role, mode: row.perm_mode, codes: await grantedMatrixCodes(pool, id), audit: audit.rows } });
  });

  app.put('/users/:id/permissions', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canGrantPermissions(req.user)) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const parsed = z.object({ mode: z.enum(['ROLE', 'CUSTOM']), codes: z.array(z.string().max(120)).max(500).default([]) }).safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    if (id === req.user!.sub) return sendError(reply, 400, 'لا يمكنك تعديل صلاحياتك بنفسك', 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const res = await saveUserPermissions(client, { companyId: req.user!.companyId, targetUserId: id, changedBy: req.user!.sub, mode: parsed.data.mode, codes: parsed.data.codes, actorMatrix: accessAuthority(req.user) === 'EXPLICIT' ? (req.user!.matrix ?? []) : null });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: res });
    } catch (e) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message ?? 'غير موجود', 'NOT_FOUND');
      if (err.code === 'FORBIDDEN') {
        await getPool().query(`INSERT INTO audit_logs(company_id, user_id, action, entity_type, entity_id, details) VALUES($1,$2,'USER_PERMISSIONS_DENIED','user',$3,$4)`, [req.user!.companyId, req.user!.sub, id, JSON.stringify({ reason: err.message, by: req.user!.username })]).catch(() => undefined);
        return sendError(reply, 403, err.message ?? ArabicErrors.forbidden, 'FORBIDDEN');
      }
      if (err.code === 'VALIDATION') return sendError(reply, 400, err.message ?? ArabicErrors.validation, 'VALIDATION');
      throw e;
    } finally {
      client.release();
    }
  });

  // N-0034: مستودعات المستخدم المسموحة (لا صفوف = بلا تقييد). المدير والمحاسب فقط.
  app.get('/users/:id/warehouses', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canGrantPermissions(req.user)) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const u = await getPool().query<{ company_id: string }>('SELECT company_id FROM users WHERE id=$1', [id]);
    if (!u.rows[0] || u.rows[0].company_id !== req.user!.companyId) return sendError(reply, 404, 'المستخدم غير موجود', 'NOT_FOUND');
    return reply.send({ ok: true, data: { warehouseIds: await listUserWarehouses(getPool(), id) } });
  });
  app.put('/users/:id/warehouses', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canGrantPermissions(req.user)) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const parsed = z.object({ warehouseIds: z.array(z.string().uuid()).max(200) }).safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const { id } = req.params as { id: string };
    if (accessAuthority(req.user) === 'EXPLICIT') {
      if (id === req.user!.sub) return sendError(reply, 400, 'لا يمكنك تعديل صلاحياتك بنفسك', 'VALIDATION');
      const t = (await getPool().query<{ role: string; is_platform_admin: boolean }>('SELECT role, is_platform_admin FROM users WHERE id=$1 AND company_id=$2', [id, req.user!.companyId])).rows[0];
      if (!t || t.is_platform_admin || PRIVILEGED_ROLES.includes(t.role)) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    }
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const ids = await saveUserWarehouses(client, { companyId: req.user!.companyId, userId: id, warehouseIds: parsed.data.warehouseIds, changedBy: req.user!.sub });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { warehouseIds: ids } });
    } catch (e) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message ?? 'غير موجود', 'NOT_FOUND');
      if (err.code === 'VALIDATION') return sendError(reply, 400, err.message ?? ArabicErrors.validation, 'VALIDATION');
      throw e;
    } finally {
      client.release();
    }
  });

  // قوالب الصلاحيات المسمّاة — المدير والمحاسب فقط.
  app.get('/permission-templates', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canGrantPermissions(req.user)) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    return reply.send({ ok: true, data: await listPermissionTemplates(getPool(), req.user!.companyId) });
  });
  app.put('/permission-templates', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canGrantPermissions(req.user)) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const parsed = z.object({ name: z.string().max(80), codes: z.array(z.string().max(120)).max(500) }).safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    try {
      const data = await savePermissionTemplate(getPool(), { companyId: req.user!.companyId, userId: req.user!.sub, ...parsed.data });
      return reply.send({ ok: true, data });
    } catch (e) {
      const err = e as { code?: string; message?: string };
      if (err.code === 'VALIDATION') return sendError(reply, 400, err.message ?? ArabicErrors.validation, 'VALIDATION');
      throw e;
    }
  });
  app.delete('/permission-templates/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canGrantPermissions(req.user)) return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    const ok = await deletePermissionTemplate(getPool(), req.user!.companyId, (req.params as { id: string }).id);
    return ok ? reply.send({ ok: true }) : sendError(reply, 404, 'القالب غير موجود', 'NOT_FOUND');
  });

  app.get('/active-sessions', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'settings.manage')) {
      return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    }
    const data = listActiveSessions(req.user!.companyId);
    const currentSessionKey =
      req.user && req.authToken ? buildSessionKey(req.user.sub, req.authToken) : null;
    return reply.send({ ok: true, data, currentSessionKey });
  });

  app.delete('/active-sessions/:sessionKey', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!requirePermission(req.user, 'settings.manage')) {
      return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    }
    const sessionKeyValue = String((req.params as { sessionKey?: string }).sessionKey || '').trim();
    if (!sessionKeyValue) {
      return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    }
    const ok = revokeActiveSession(sessionKeyValue, req.user!.companyId);
    if (!ok) {
      return sendError(reply, 404, 'الجلسة غير موجودة أو انتهت', 'NOT_FOUND');
    }
    return reply.send({ ok: true });
  });

  app.get('/backup/download', { preHandler: authenticateRequest }, async (req, reply) => {
    const user = req.user!;
    if (user.role !== 'admin' && !requirePermission(user, 'settings.manage')) {
      return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    }

    let backup: Awaited<ReturnType<typeof createDatabaseBackupFile>> | null = null;
    try {
      backup = await createDatabaseBackupFile();
      const stream = createReadStream(backup.filePath);
      stream.on('close', () => {
        if (backup) safeUnlink(backup.filePath);
      });
      stream.on('error', () => {
        if (backup) safeUnlink(backup.filePath);
      });

      return reply
        .header('Content-Type', 'application/octet-stream')
        .header('Content-Disposition', `attachment; filename="${backup.fileName}"`)
        .header('Content-Length', String(backup.sizeBytes))
        .header('Cache-Control', 'no-store')
        .send(stream);
    } catch (error) {
      if (backup?.filePath) safeUnlink(backup.filePath);
      req.log.error({ err: error }, 'backup-download failed');
      const message =
        error instanceof Error && error.message
          ? error.message
          : 'تعذر إنشاء النسخة الاحتياطية للتنزيل';
      const statusCode =
        typeof (error as { statusCode?: number }).statusCode === 'number'
          ? (error as { statusCode: number }).statusCode
          : 500;
      return sendError(reply, statusCode, message, 'BACKUP_FAILED');
    }
  });

  app.post('/purge-business-data', { preHandler: authenticateRequest }, async (req, reply) => {
    const user = req.user!;
    if (user.role !== 'admin') {
      return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    }

    const parsed = purgeBusinessDataBody.safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, 'يجب كتابة «مسح البيانات» وتأكيد كلمة المرور', 'VALIDATION');
    }

    const passwordRow = await getPool().query<{ password_hash: string }>(
      `SELECT password_hash FROM users WHERE id = $1 AND company_id = $2`,
      [user.sub, user.companyId],
    );
    if (!passwordRow.rows.length) {
      return sendError(reply, 401, ArabicErrors.unauthorized, 'UNAUTHORIZED');
    }

    const passwordOk = await bcrypt.compare(parsed.data.password, passwordRow.rows[0].password_hash);
    if (!passwordOk) {
      return sendError(reply, 401, 'كلمة المرور غير صحيحة', 'INVALID_PASSWORD');
    }

    try {
      const summary = await purgeBusinessData(user.companyId, user.sub);
      return reply.send({ ok: true, data: summary });
    } catch (error) {
      req.log.error({ err: error }, 'purge-business-data failed');
      return sendError(reply, 500, 'تعذر مسح بيانات الأعمال. حاول بعد أخذ نسخة احتياطية.', 'PURGE_FAILED');
    }
  });
};
