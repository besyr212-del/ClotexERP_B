import type { Pool, PoolClient } from 'pg';
import { effectiveCustomPermissions, expandImplied, isMatrixCode } from './permissionCatalog.js';

type Db = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

export type PermMode = 'ROLE' | 'CUSTOM';

export async function rolePermissionCodes(db: Db, roleCode: string): Promise<string[]> {
  const r = await db.query<{ code: string }>(
    `SELECT p.code FROM permissions p
       JOIN role_permissions rp ON rp.permission_id = p.id
       JOIN roles r ON r.id = rp.role_id
      WHERE r.code = $1 ORDER BY p.code`,
    [roleCode],
  );
  return r.rows.map((x) => x.code);
}

export async function grantedMatrixCodes(db: Db, userId: string): Promise<string[]> {
  const r = await db.query<{ permission_code: string }>('SELECT permission_code FROM user_permission_grants WHERE user_id=$1 ORDER BY permission_code', [userId]);
  return r.rows.map((x) => x.permission_code);
}

/**
 * الصلاحيات الفعلية: المدير admin والوضع ROLE ← صلاحيات الدور كما كانت.
 * الوضع CUSTOM ← المصفوفة بعد الاستكمال + الأكواد القديمة المقابلة فقط.
 */
export async function effectivePermissionsForUser(db: Db, user: { id: string; role: string; perm_mode?: string | null }): Promise<{ mode: PermMode; permissions: string[]; matrix: string[] }> {
  if (user.role === 'admin' || user.perm_mode !== 'CUSTOM') {
    return { mode: 'ROLE', permissions: await rolePermissionCodes(db, user.role), matrix: [] };
  }
  const selected = await grantedMatrixCodes(db, user.id);
  return { mode: 'CUSTOM', permissions: effectiveCustomPermissions(selected), matrix: [...expandImplied(selected)] };
}

export function sanitizeMatrix(codes: string[]): string[] {
  return [...new Set(codes.filter(isMatrixCode))].sort();
}

/** يحفظ مصفوفة مستخدم ويسجّل التغيير. المدير لا يُحوَّل لوضع مخصّص (منعاً لقفل النظام). */
export async function saveUserPermissions(
  client: PoolClient,
  input: { companyId: string; targetUserId: string; changedBy: string; mode: PermMode; codes: string[]; /** null/غير معرّف = المالك بلا قيد؛ مصفوفة = مفوَّض: لا يمنح إلا ما يملكه */ actorMatrix?: string[] | null },
): Promise<{ mode: PermMode; granted: number }> {
  const target = await client.query<{ id: string; role: string; company_id: string }>('SELECT id, role, company_id FROM users WHERE id=$1 FOR UPDATE', [input.targetUserId]);
  const row = target.rows[0];
  if (!row || row.company_id !== input.companyId) throw Object.assign(new Error('المستخدم غير موجود'), { code: 'NOT_FOUND' });
  const delegated = Array.isArray(input.actorMatrix);
  if (delegated) {
    const pu = await client.query<{ is_platform_admin: boolean }>('SELECT is_platform_admin FROM users WHERE id=$1', [input.targetUserId]);
    if (row.role === 'admin' || pu.rows[0]?.is_platform_admin) throw Object.assign(new Error('لا يجوز تعديل صلاحيات مدير النظام'), { code: 'FORBIDDEN' });
    if (PRIVILEGED_ROLES.includes(row.role)) throw Object.assign(new Error('لا يجوز تعديل صلاحيات هذا الدور؛ المالك فقط'), { code: 'FORBIDDEN' });
    if (input.mode === 'ROLE') throw Object.assign(new Error('المفوَّض يضبط صلاحيات مخصّصة فقط؛ وضع «الدور» للمالك'), { code: 'FORBIDDEN' });
  }
  if (row.role === 'admin' && input.mode === 'CUSTOM') throw Object.assign(new Error('لا يمكن تقييد صلاحيات مدير النظام'), { code: 'VALIDATION' });
  const before = new Set(await grantedMatrixCodes(client, input.targetUserId));
  const beforeMode = (await client.query<{ perm_mode: string; username: string }>('SELECT perm_mode, username FROM users WHERE id=$1', [input.targetUserId])).rows[0];
  const after = new Set(input.mode === 'CUSTOM' ? sanitizeMatrix(input.codes) : []);
  if (delegated) {
    const own = new Set(input.actorMatrix);
    const over = [...after].filter((c) => !before.has(c) && !own.has(c));
    if (over.length) throw Object.assign(new Error('لا يمكنك منح صلاحيات لا تملكها: ' + over.slice(0, 5).join('، ')), { code: 'FORBIDDEN' });
    // ما يملكه الهدف فوق صلاحيات المفوَّض يبقى كما هو (لا يستطيع سحبه ولا استبداله)
    for (const c of before) if (!own.has(c)) after.add(c);
    if (after.has(USERS_ADMIN_CODE) && !before.has(USERS_ADMIN_CODE)) throw Object.assign(new Error('تفويض إدارة المستخدمين للمالك فقط'), { code: 'FORBIDDEN' });
  }
  await client.query('DELETE FROM user_permission_grants WHERE user_id=$1', [input.targetUserId]);
  for (const code of after) {
    await client.query('INSERT INTO user_permission_grants(user_id, company_id, permission_code, granted_by) VALUES($1,$2,$3,$4)', [input.targetUserId, input.companyId, code, input.changedBy]);
  }
  await client.query('UPDATE users SET perm_mode=$2, updated_at=now() WHERE id=$1', [input.targetUserId, input.mode]);
  await client.query(
    'INSERT INTO user_permission_audit(company_id, user_id, changed_by, mode, granted_count, added, removed) VALUES($1,$2,$3,$4,$5,$6,$7)',
    [input.companyId, input.targetUserId, input.changedBy, input.mode, after.size, [...after].filter((c) => !before.has(c)), [...before].filter((c) => !after.has(c))],
  );
  await client.query(
    `INSERT INTO audit_logs(company_id, user_id, action, entity_type, entity_id, details) VALUES($1,$2,'USER_PERMISSIONS_CHANGED','user',$3,$4)`,
    [input.companyId, input.changedBy, input.targetUserId, JSON.stringify({ target: beforeMode?.username ?? null, delegated, mode_before: beforeMode?.perm_mode ?? null, mode_after: input.mode, before: [...before].sort(), after: [...after].sort() })],
  );
  return { mode: input.mode, granted: after.size };
}

type Actor = { role: string; isPlatformAdmin?: boolean; customPerms?: boolean; matrix?: string[]; permissions?: string[] };
/** الأدوار الواسعة التي لا يجوز لمفوَّض صراحةً (غير المالك) أن يمنحها أو يعدّل أصحابها. */
export const PRIVILEGED_ROLES = ['admin', 'manager', 'accountant'];
/** كود المصفوفة الذي يعني تفويضاً صريحاً بإدارة المستخدمين والصلاحيات. */
export const USERS_ADMIN_CODE = 'p:system.users.edit';

/**
 * سلطة إدارة المستخدمين والصلاحيات: المالك (مدير النظام/المنصة) أو مفوَّض صراحةً فقط.
 * لا تُستمد من الدور (مدير عمليات/محاسب…) إطلاقاً: مستخدم بوضع «مخصّص» لا يملكها إلا بمنحه «المستخدمون والصلاحيات — تعديل» صراحةً.
 */
export function accessAuthority(user: Actor | undefined | null): 'OWNER' | 'EXPLICIT' | null {
  if (!user) return null;
  if (user.role === 'admin' || user.isPlatformAdmin) return 'OWNER';
  if (user.customPerms) return (user.matrix ?? []).includes(USERS_ADMIN_CODE) ? 'EXPLICIT' : null;
  // وضع «الدور»: لا سلطة لغير المدير حتى لو حمل الدور كود users.manage (يُمنح التفويض بالمصفوفة المخصّصة فقط)
  return null;
}

/** من يحق له منح الصلاحيات وإدارة القوالب: المالك أو المفوَّض صراحةً فقط (قرار الأمان العاجل 2026-12-15). */
export function canGrantPermissions(user: Actor | undefined | null): boolean {
  return accessAuthority(user) !== null;
}

export type PermissionTemplate = { id: string; name: string; codes: string[]; updatedAt: string };

export async function listPermissionTemplates(db: Db, companyId: string): Promise<PermissionTemplate[]> {
  const r = await db.query<{ id: string; name: string; codes: string[]; updated_at: string }>(
    'SELECT id, name, codes, updated_at FROM permission_templates WHERE company_id=$1 ORDER BY name', [companyId]);
  return r.rows.map((x) => ({ id: x.id, name: x.name, codes: x.codes, updatedAt: String(x.updated_at) }));
}

/** إنشاء/تحديث قالب بالاسم (نفس الاسم يستبدل أكواده). */
export async function savePermissionTemplate(db: Db, input: { companyId: string; userId: string; name: string; codes: string[] }): Promise<PermissionTemplate> {
  const name = input.name.trim();
  if (!name || name.length > 80) throw Object.assign(new Error('اسم القالب مطلوب (حتى 80 حرفاً)'), { code: 'VALIDATION' });
  const codes = sanitizeMatrix(input.codes);
  const r = await db.query<{ id: string; updated_at: string }>(
    `INSERT INTO permission_templates(company_id, name, codes, created_by) VALUES($1,$2,$3,$4)
     ON CONFLICT (company_id, name) DO UPDATE SET codes=EXCLUDED.codes, updated_at=now()
     RETURNING id, updated_at`, [input.companyId, name, codes, input.userId]);
  return { id: r.rows[0].id, name, codes, updatedAt: String(r.rows[0].updated_at) };
}

export async function deletePermissionTemplate(db: Db, companyId: string, id: string): Promise<boolean> {
  const r = await db.query('DELETE FROM permission_templates WHERE id=$1 AND company_id=$2', [id, companyId]);
  return (r.rowCount ?? 0) > 0;
}
