import { apiFetch, getApiBaseUrl, sessionToken } from './client';

export type SystemSettingsMap = Record<string, Record<string, unknown>>;

export interface ApiPermission {
  id: string;
  code: string;
  name: string;
  category: string | null;
}

export interface ApiRole {
  id: string;
  code: string;
  name: string;
}

export interface ApiRolePermission {
  role_code: string;
  permission_code: string;
}

export interface ApiUser {
  id: string;
  username: string;
  full_name: string | null;
  role: string;
  is_active: boolean;
  notes?: string | null;
  perm_mode?: 'ROLE' | 'CUSTOM';
  created_at: string;
  updated_at?: string;
  blocked?: boolean;
  block_reason?: string | null;
  deleted?: boolean;
}

export async function getSystemSettings(): Promise<SystemSettingsMap> {
  const res = await apiFetch<{ ok: boolean; data: SystemSettingsMap }>('/api/system/settings');
  return res.data;
}

export async function saveSystemSetting(key: string, value: Record<string, unknown>): Promise<void> {
  await apiFetch(`/api/system/settings/${encodeURIComponent(key)}`, {
    method: 'PUT',
    body: JSON.stringify({ value }),
  });
}

export interface TelegramBotInfo {
  id: number;
  username?: string;
  first_name?: string;
}

export interface TelegramChatCandidate {
  chatId: string;
  chatType: string;
  name: string;
  username: string;
  lastMessage: string;
  lastUpdateId: number;
  lastMessageAt: string;
}

export async function testTelegramBot(payload: { botToken?: string; chatId?: string } = {}): Promise<TelegramBotInfo> {
  const res = await apiFetch<{ ok: boolean; data: TelegramBotInfo }>('/api/system/telegram/test', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return res.data;
}

export async function fetchTelegramUpdates(): Promise<TelegramChatCandidate[]> {
  const res = await apiFetch<{ ok: boolean; data: TelegramChatCandidate[] }>('/api/system/telegram/updates');
  return res.data;
}

export async function getPermissionsOverview(): Promise<{
  roles: ApiRole[];
  permissions: ApiPermission[];
  rolePermissions: ApiRolePermission[];
}> {
  const res = await apiFetch<{
    ok: boolean;
    roles: ApiRole[];
    permissions: ApiPermission[];
    rolePermissions: ApiRolePermission[];
  }>('/api/system/permissions');
  return {
    roles: res.roles,
    permissions: res.permissions,
    rolePermissions: res.rolePermissions,
  };
}

export async function saveRolePermissions(
  roleCode: string,
  payload: { name: string; permissionCodes: string[] },
): Promise<void> {
  await apiFetch(`/api/system/roles/${encodeURIComponent(roleCode)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function listSystemUsers(companyId?: string, includeDeleted = false): Promise<ApiUser[]> {
  const p = new URLSearchParams();
  if (companyId) p.set('companyId', companyId);
  if (includeDeleted) p.set('includeDeleted', '1');
  const qs = p.toString() ? `?${p}` : '';
  const res = await apiFetch<{ ok: boolean; data: ApiUser[] }>(`/api/system/users${qs}`);
  return res.data;
}

export async function createSystemUser(payload: {
  username: string;
  fullName: string;
  password: string;
  role: string;
  isActive: boolean;
  notes?: string;
  /** لمدير المنصة فقط: تحديد الحساب الذي يتبع له المستخدم الجديد. */
  companyId?: string;
}): Promise<ApiUser> {
  const res = await apiFetch<{ ok: boolean; data: ApiUser }>('/api/system/users', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return res.data;
}

export async function updateSystemUser(
  id: string,
  payload: { username: string; fullName: string; password?: string; role: string; isActive: boolean; notes?: string },
): Promise<ApiUser> {
  const res = await apiFetch<{ ok: boolean; data: ApiUser }>(`/api/system/users/${id}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
  return res.data;
}

export interface ActiveSessionDto {
  sessionKey: string;
  userId: string;
  username: string;
  fullName: string | null;
  companyId: string;
  ip: string;
  userAgent: string;
  clientPlatform: 'windows-desktop' | 'mobile-browser' | 'desktop-browser';
  clientPlatformLabel: string;
  connectedAt: string;
  lastSeenAt: string;
}

export async function fetchActiveSessions(): Promise<{
  data: ActiveSessionDto[];
  currentSessionKey: string | null;
}> {
  const res = await apiFetch<{ ok: boolean; data: ActiveSessionDto[]; currentSessionKey: string | null }>(
    '/api/system/active-sessions',
  );
  return { data: res.data, currentSessionKey: res.currentSessionKey ?? null };
}

export async function revokeActiveSession(sessionKey: string): Promise<void> {
  await apiFetch(`/api/system/active-sessions/${encodeURIComponent(sessionKey)}`, {
    method: 'DELETE',
  });
}

export type PurgeBusinessDataSummary = {
  purgedAt: string;
  tables: Record<string, number>;
};

export async function purgeBusinessData(payload: {
  confirmPhrase: 'مسح البيانات';
  password: string;
}): Promise<PurgeBusinessDataSummary> {
  const res = await apiFetch<{ ok: boolean; data: PurgeBusinessDataSummary }>('/api/system/purge-business-data', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return res.data;
}

/** Download full DB backup to the current device (phone/desktop browser). Admin / settings.manage. */
export async function downloadDatabaseBackupToDevice(): Promise<{ fileName: string; sizeBytes: number }> {
  const token = sessionToken();
  if (!token) throw new Error('يجب تسجيل الدخول أولاً');

  const res = await fetch(`${getApiBaseUrl()}/api/system/backup/download`, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  if (!res.ok) {
    let message = 'تعذر تنزيل النسخة الاحتياطية';
    try {
      const body = (await res.json()) as { message?: string };
      if (body.message) message = body.message;
    } catch {
      /* ignore */
    }
    throw new Error(message);
  }

  const blob = await res.blob();
  const header = res.headers.get('Content-Disposition') || '';
  const match = /filename="?([^";]+)"?/i.exec(header);
  const fileName = match?.[1]?.trim() || `clotex-backup-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.dump`;

  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = fileName;
    anchor.rel = 'noopener';
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally {
    // Delay revoke so mobile browsers can start the download.
    setTimeout(() => URL.revokeObjectURL(objectUrl), 4000);
  }

  return { fileName, sizeBytes: blob.size };
}

export interface PermissionCatalog {
  groups: { code: string; name: string }[];
  modules: { code: string; name: string; nameTr?: string; group: string; financial?: boolean; actions: ('view' | 'create' | 'edit' | 'delete' | 'approve' | 'print' | 'export' | 'price' | 'costView' | 'margin' | 'disburse' | 'review' | 'deposit' | 'collect' | 'recordReturn' | 'correct' | 'pause' | 'cancel' | 'restore' | 'substitute' | 'history' | 'endorse' | 'replace' | 'settings')[] }[];
  actionLabels: Record<string, string>;
}
export interface UserPermissionsDto {
  userId: string; username: string; role: string; mode: 'ROLE' | 'CUSTOM'; codes: string[];
  audit: { changed_at: string; mode: string; granted_count: number; added: string[]; removed: string[]; changed_by_name: string | null }[];
}
export async function getPermissionCatalog(): Promise<PermissionCatalog> {
  return (await apiFetch<{ ok: boolean; data: PermissionCatalog }>('/api/system/permission-catalog')).data;
}
export async function getUserPermissions(userId: string): Promise<UserPermissionsDto> {
  return (await apiFetch<{ ok: boolean; data: UserPermissionsDto }>(`/api/system/users/${userId}/permissions`)).data;
}
export async function saveUserPermissionMatrix(userId: string, body: { mode: 'ROLE' | 'CUSTOM'; codes: string[] }) {
  return apiFetch<{ ok: boolean; data: { mode: string; granted: number } }>(`/api/system/users/${userId}/permissions`, { method: 'PUT', body: JSON.stringify(body) });
}

export type PermissionTemplateDto = { id: string; name: string; codes: string[]; updatedAt: string };
export async function listPermissionTemplates() {
  return (await apiFetch<{ ok: boolean; data: PermissionTemplateDto[] }>('/api/system/permission-templates')).data;
}
export async function savePermissionTemplate(body: { name: string; codes: string[] }) {
  return (await apiFetch<{ ok: boolean; data: PermissionTemplateDto }>('/api/system/permission-templates', { method: 'PUT', body: JSON.stringify(body) })).data;
}
export async function deletePermissionTemplate(id: string) {
  return apiFetch<{ ok: boolean }>(`/api/system/permission-templates/${id}`, { method: 'DELETE' });
}

/** N-0034: مستودعات المستخدم المسموحة (فارغة = بلا تقييد). */
export async function getUserWarehouses(userId: string) {
  return (await apiFetch<{ ok: boolean; data: { warehouseIds: string[] } }>(`/api/system/users/${userId}/warehouses`)).data.warehouseIds;
}
export async function saveUserWarehouses(userId: string, warehouseIds: string[]) {
  return (await apiFetch<{ ok: boolean; data: { warehouseIds: string[] } }>(`/api/system/users/${userId}/warehouses`, { method: 'PUT', body: JSON.stringify({ warehouseIds }) })).data.warehouseIds;
}

// ── حظر/حذف المستخدمين وحالة الاتصال وسجل الدخول والخروج ──
export const blockSystemUser = (id: string, reason?: string) => apiFetch<{ ok: boolean }>(`/api/system/users/${id}/block`, { method: 'POST', body: JSON.stringify({ reason: reason || undefined }) });
export const unblockSystemUser = (id: string) => apiFetch<{ ok: boolean }>(`/api/system/users/${id}/unblock`, { method: 'POST' });
export const deleteSystemUser = (id: string) => apiFetch<{ ok: boolean }>(`/api/system/users/${id}`, { method: 'DELETE' });
export const restoreSystemUser = (id: string) => apiFetch<{ ok: boolean }>(`/api/system/users/${id}/restore`, { method: 'POST' });

export interface PresenceRowDto { id: string; username: string; fullName: string | null; role: string; isActive: boolean; blocked: boolean; blockReason: string | null; deleted: boolean; online: boolean; lastLoginAt: string | null; lastSeenAt: string | null; sessionsInPeriod: number; secondsInPeriod: number }
export async function fetchUsersPresence(p: { from?: string; to?: string; includeDeleted?: boolean } = {}): Promise<PresenceRowDto[]> {
  const q = new URLSearchParams();
  if (p.from) q.set('from', p.from);
  if (p.to) q.set('to', p.to);
  if (p.includeDeleted) q.set('includeDeleted', '1');
  return (await apiFetch<{ ok: boolean; data: PresenceRowDto[] }>(`/api/system/users-presence${q.toString() ? `?${q}` : ''}`)).data;
}
export interface SessionLogRowDto { id: string; userId: string; username: string; fullName: string | null; ip: string | null; platform: string | null; connectedAt: string; lastSeenAt: string; endedAt: string | null; endReason: string | null; durationSec: number; live: boolean }
export async function fetchSessionLog(p: { userId?: string; from?: string; to?: string; limit?: number } = {}): Promise<SessionLogRowDto[]> {
  const q = new URLSearchParams();
  if (p.userId) q.set('userId', p.userId);
  if (p.from) q.set('from', p.from);
  if (p.to) q.set('to', p.to);
  if (p.limit) q.set('limit', String(p.limit));
  return (await apiFetch<{ ok: boolean; data: SessionLogRowDto[] }>(`/api/system/session-log${q.toString() ? `?${q}` : ''}`)).data;
}
