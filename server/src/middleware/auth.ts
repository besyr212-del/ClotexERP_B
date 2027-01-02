import type { FastifyReply, FastifyRequest } from 'fastify';
import jwt, { type Secret, type SignOptions } from 'jsonwebtoken';
import { getEnv } from '../config/env.js';
import { getPool } from '../db/pool.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { sendError } from './errorHandler.js';
import { touchActiveSession, isSessionRevoked } from '../services/activeSessionsService.js';
import { clientIp } from '../utils/clientIp.js';
import { effectivePermissionsForUser } from '../services/userPermissionService.js';
import { ACTION_LABELS, resolveRoutePolicy } from '../services/permissionCatalog.js';
import { loadUserWarehouseScope } from '../services/warehouseAccess.js';
import { findApprovedGrant } from '../services/editRequestService.js';

/** جذور API التي لا تتبع وحدة صلاحيات وتبقى متاحة لكل مستخدم مسجَّل (لها فحوصاتها الداخلية). */
export const CUSTOM_OPEN_API_ROOTS = [
  '/api/auth', '/api/health', '/api/public', '/api/chat', '/api/edit-requests', '/api/documents',
  '/api/telegram', '/api/companies', '/api/activation', '/api/system', '/api/platform',
  // مسارات تحمي نفسها بصلاحيات صريحة (taxonomy.* / inventory.change_roll_unit) لا بمصفوفة الوحدات
  '/api/inventory/taxonomy', '/api/inventory/import-audit', '/api/inventory/roll-unit',
  // مساحات عمل العينات: لكل مسار فحص صلاحيات داخلي (samples.tech_approve / cost_edit / cost_approve / execute / customers.*)
  '/api/sample-work', '/api/direct-mfg',
  // البث الحيّ (مواضيع بلا بيانات) ومسودات الإدخال (تخص صاحبها فقط): لكل مستخدم مسجَّل، وإلا رُفض الموظفون بصلاحيات مخصّصة (403)
  '/api/live', '/api/entry-drafts',
  // الوصول السريع الشخصي: بيانات المستخدم نفسه فقط (روابط شاشات بلا بيانات مالية)
  '/api/quick-access',
  // تخطيط لوحة التحكم الشخصي: ترتيب/إخفاء مؤشرات فقط؛ البيانات نفسها تُحجب من ملخص اللوحة بحسب الصلاحية
  '/api/dashboard-layout',
];

export type JwtPayload = {
  sub: string;
  companyId: string;
  username: string;
  role: string;
  permissions: string[];
  /** مدير منصة حقيقي (مالك نظام clotex) — منفصل عن "أدمن" أي شركة عميل. */
  isPlatformAdmin: boolean;
  /** يُملأ بالحارس فقط (غير موقَّع بالتوكن): صلاحيات المصفوفة الفعلية لمن بوضع «مخصّص». */
  matrix?: string[];
  customPerms?: boolean;
  /** يُملأ بالحارس: المستودعات المسموحة للمستخدم (null = بلا تقييد). */
  warehouseIds?: string[] | null;
};

export function signAuthToken(payload: JwtPayload): string {
  const env = getEnv();
  const secret: Secret = env.JWT_SECRET;
  const signOpts = { expiresIn: env.JWT_EXPIRES_IN } as SignOptions;
  return jwt.sign(
    {
      sub: payload.sub,
      companyId: payload.companyId,
      username: payload.username,
      role: payload.role,
      permissions: payload.permissions,
      isPlatformAdmin: payload.isPlatformAdmin,
    },
    secret,
    signOpts,
  );
}

export function verifyAuthToken(token: string): JwtPayload {
  const env = getEnv();
  const secret: Secret = env.JWT_SECRET;
  const decoded = jwt.verify(token, secret);
  const p = decoded as unknown as JwtPayload;
  if (
    typeof p.sub !== 'string' ||
    typeof p.companyId !== 'string' ||
    typeof p.username !== 'string' ||
    typeof p.role !== 'string' ||
    !Array.isArray(p.permissions)
  ) {
    throw new Error('invalid_token_payload');
  }
  // متساهل عمداً: توكنات صادرة قبل إضافة هذا الحقل لا تحمله — تُعامل كـ false
  // (أضيق صلاحية) بدل رفض الجلسة بالكامل.
  p.isPlatformAdmin = p.isPlatformAdmin === true;
  return p;
}

export async function authenticateRequest(request: FastifyRequest, reply: FastifyReply) {
  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) {
    return sendError(reply, 401, ArabicErrors.unauthorized, 'UNAUTHORIZED');
  }

  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    return sendError(reply, 401, ArabicErrors.unauthorized, 'UNAUTHORIZED');
  }

  try {
    const payload = verifyAuthToken(token);
    const pool = getPool();
    // بحث واحد بمفتاح id (PK، مفهرس أصلاً) يجلب كل ما يلزم: الحالة، الاسم،
    // الشركة الأصلية، وحالة "مدير المنصة" — تُقرأ من قاعدة البيانات مباشرة
    // بكل طلب، لا تُؤخذ من التوكن.
    const userCheck = await pool.query<{
      is_active: boolean;
      full_name: string | null;
      company_id: string;
      is_platform_admin: boolean;
      role: string;
      perm_mode: string;
      blocked_at: string | null;
      deleted_at: string | null;
    }>(
      'SELECT is_active, full_name, company_id, is_platform_admin, role, perm_mode, blocked_at, deleted_at FROM users WHERE id = $1',
      [payload.sub],
    );
    if (userCheck.rows.length === 0 || userCheck.rows[0].deleted_at) {
      return sendError(reply, 401, ArabicErrors.userInactive, 'UNAUTHORIZED');
    }
    if (userCheck.rows[0].blocked_at) {
      return sendError(reply, 401, 'هذا الحساب محظور. راجع مدير النظام.', 'USER_BLOCKED');
    }
    if (!userCheck.rows[0].is_active) {
      return sendError(reply, 401, ArabicErrors.userInactive, 'UNAUTHORIZED');
    }

    // التوكن يمثّل شركة غير الشركة الأصلية للمستخدم (بعد switch-company) —
    // هذا لا يُسمح به إلا لمدير منصة ما زال فعّالاً *الآن*، وليس وقت إصدار
    // التوكن. مدير منصة أُلغيت صلاحيته يفقد الوصول لحسابات الآخرين فوراً،
    // بدل انتظار انتهاء صلاحية التوكن.
    if (payload.companyId !== userCheck.rows[0].company_id && !userCheck.rows[0].is_platform_admin) {
      return sendError(reply, 403, ArabicErrors.forbidden, 'FORBIDDEN');
    }

    if (isSessionRevoked(payload.sub, token)) {
      return sendError(reply, 401, 'تم إنهاء الجلسة من قبل المدير', 'SESSION_REVOKED');
    }

    // وضع الصلاحيات «مخصّص»: تُقرأ المصفوفة من القاعدة بكل طلب (فيسري أي تعديل فوراً) وتُطبَّق مركزياً على كل المسارات.
    if (userCheck.rows[0].perm_mode === 'CUSTOM' && payload.role !== 'admin') {
      const eff = await effectivePermissionsForUser(pool, { id: payload.sub, role: payload.role, perm_mode: 'CUSTOM' });
      payload.permissions = eff.permissions;
      payload.matrix = eff.matrix;
      payload.customPerms = true;
      const policy = resolveRoutePolicy(request.routeOptions?.url ?? request.url.split('?')[0], request.method);
      // استثناء واحد: إذن تعديل معتمد (x-edit-request) لهذا العنصر بالذات يسمح بمرة تعديل بلا صلاحية «تعديل» بالمصفوفة.
      let grantOk = false;
      const grantHeader = String(request.headers['x-edit-request'] ?? '').trim();
      const m = request.method.toUpperCase();
      if (policy && !policy.open && !eff.matrix.includes(policy.code) && grantHeader && (m === 'PUT' || m === 'PATCH')) {
        const entityId = String((request.params as { id?: string } | undefined)?.id ?? '');
        if (await findApprovedGrant(pool, payload.companyId, payload.sub, grantHeader, entityId)) {
          grantOk = true;
          request.editGrantId = grantHeader;
        }
      }
      // رفض افتراضي: مسار لا يتبع أي وحدة صلاحيات ولا يقع ضمن الجذور المفتوحة يُرفض لمن بوضع «مخصّص»،
      // حتى لا يتسرب أي مسار جديد (أو بيانات حساسة بمسار غير مُصنَّف) إلى مستخدم مقيَّد.
      if (!policy) {
        const routeUrl = request.routeOptions?.url ?? request.url.split('?')[0];
        if (!CUSTOM_OPEN_API_ROOTS.some((root) => routeUrl === root || routeUrl.startsWith(root + '/'))) {
          return sendError(reply, 403, 'هذا المسار غير متاح لحسابك', 'FORBIDDEN');
        }
      }
      // مستخدمو مساحات عمل العينات (فني/تكلفة/تنفيذ/مكتبة) يفتحون الملف اللازم لمهمتهم دون صلاحية وحدة «العينات» العامة:
      // قراءة العينة، وتعديل نسخة العينة فقط (الفني: كل حقول الملف الفني؛ التنفيذ: نتيجة التجربة، والخادم يقيّد الحقول).
      const samplesUrl = (request.routeOptions?.url ?? request.url.split('?')[0]) as string;
      const workspaceSamplesOk = Boolean(policy && policy.module.code === 'samples' && (
        (m === 'GET' && ['p:samples.tech.view', 'p:samples.costing.view', 'p:samples.execution.view', 'p:samples.library.view'].some((c) => eff.matrix.includes(c)))
        || (m === 'PUT' && /versions/.test(samplesUrl) && ['p:samples.tech.approve', 'p:samples.execution.view'].some((c) => eff.matrix.includes(c)))));
      if (policy && !policy.open && !eff.matrix.includes(policy.code) && !grantOk && !workspaceSamplesOk) {
        return sendError(reply, 403, `ليست لديك صلاحية «${ACTION_LABELS[policy.action]}» في «${policy.module.name}»`, 'FORBIDDEN');
      }
    }

    // حارس شامل لدور «المشاهد» (ROLE mode): قراءة فقط، يمنع أي تعديل كتابي (POST/PUT/PATCH/DELETE)
    // باستثناء تسجيل الخروج، تفضيلات العرض الشخصية، تغيير كلمة المرور، طلب إذن تعديل، أو تنفيذ إذن تعديل معتمد لمرة واحدة.
    const reqMethod = request.method.toUpperCase();
    const rawRouteUrl = (request.routeOptions?.url ?? request.url.split('?')[0]) as string;
    if (
      userCheck.rows[0].role === 'viewer'
      && userCheck.rows[0].perm_mode !== 'CUSTOM'
      && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(reqMethod)
    ) {
      const safeViewerWrite =
        rawRouteUrl === '/api/auth/logout'
        || rawRouteUrl === '/api/auth/change-password'
        || rawRouteUrl === '/api/users/me/preferences'
        || rawRouteUrl === '/api/preferences'
        || rawRouteUrl === '/api/dashboard-layout/ui/:screen' // C-107: اختيار شكل الشاشة لنفسه
        || (rawRouteUrl === '/api/edit-requests' && reqMethod === 'POST');
      let grantOk = false;
      const grantHeader = String(request.headers['x-edit-request'] ?? '').trim();
      if (!safeViewerWrite && grantHeader && (reqMethod === 'PUT' || reqMethod === 'PATCH')) {
        const entityId = String((request.params as { id?: string } | undefined)?.id ?? '');
        if (await findApprovedGrant(pool, payload.companyId, payload.sub, grantHeader, entityId)) {
          grantOk = true;
          request.editGrantId = grantHeader;
        }
      }
      if (!safeViewerWrite && !grantOk) {
        return sendError(reply, 403, 'دور المشاهد للقراءة فقط ولا يملك صلاحية التعديل', 'FORBIDDEN');
      }
    }

    payload.warehouseIds = payload.companyId === userCheck.rows[0].company_id
      ? await loadUserWarehouseScope(pool, payload.sub, userCheck.rows[0].role)
      : null;

    request.user = payload;
    request.authToken = token;
    touchActiveSession({
      payload,
      token,
      ip: clientIp(request),
      userAgent: String(request.headers['user-agent'] || '—'),
      clientPlatformHeader: request.headers['x-client-platform'],
      fullName: userCheck.rows[0].full_name,
    });
  } catch {
    return sendError(reply, 401, ArabicErrors.tokenInvalid, 'UNAUTHORIZED');
  }
}

/**
 * إدارة الحسابات (companies) وتراخيص كل الحسابات تخص مالك منصة clotex فقط
 * — وليست صلاحية "أدمن" عادية، لأن "أدمن" موجود بكل حساب على حدة ولا يجوز
 * أن يرى أو يتحكم بحسابات/تراخيص حسابات أخرى.
 */
/** هل يملك المستخدم إجراءً بوحدة؟ المدير ومن بوضع الدور (الافتراضي) غير مقيَّدين بالمصفوفة. */
export function userCan(user: JwtPayload | undefined, moduleCode: string, action: string): boolean {
  if (!user) return false;
  if (user.role === 'admin' || !user.customPerms) return true;
  return (user.matrix ?? []).includes(`p:${moduleCode}.${action}`);
}

/** هل يُسمح للمستخدم برؤية تكاليف وأسعار شراء الأتواب؟ */
export function canSeeInventoryCost(user: JwtPayload | undefined): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.role === 'viewer') return false;
  if (!user.customPerms) return user.role === 'accountant' || user.role === 'manager';
  const m = user.matrix ?? [];
  return m.some((code) =>
    code.startsWith('p:accounting.')
    || code.startsWith('p:treasury.')
    || code === 'p:purchases.invoices.price'
    || code === 'p:purchases.invoices.approve'
    || code === 'p:reports.finance.view'
    || code === 'p:inventory.cost.view',
  );
}

/**
 * حق التسعير/الترحيل المالي بوحدة (فواتير بيع/شراء…): المدير دائماً؛ بوضع «مخصّص» من مُنح «تسعير» (أو «اعتماد» إن لم تُعرَّف «تسعير» للوحدة)؛
 * وبوضع الدور: المحاسب والمدير التشغيلي فقط. الباقون (مخزون/مشاهد…) يحفظون مسودات بلا أسعار يسعّرها المحاسب لاحقاً.
 */
export function canPrice(user: JwtPayload | undefined, moduleCode: string): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.customPerms) {
    const m = user.matrix ?? [];
    return m.includes(`p:${moduleCode}.price`) || m.includes(`p:${moduleCode}.approve`);
  }
  return user.role === 'accountant' || user.role === 'manager';
}

/** من يستطيع فعلاً تسعير قص معلّق: يسعّر البيع، ومعه invoices.price التي يفحصها مسار التسعير، والكتابة على مسارات الأتواب. */
export function canPriceCuts(user: JwtPayload | undefined): boolean {
  if (!user || !canPrice(user, 'sales.invoices')) return false;
  return user.role === 'admin' || (Boolean(user.permissions?.includes('invoices.price')) && userCan(user, 'inventory.rolls', 'create'));
}

/**
 * اعتماد عملية تمسّ المخزون/المال (مثل الإهلاك المادي): المدير؛ بوضع «مخصّص» من مُنح «اعتماد» للوحدة؛ وبالدور المحاسب والمدير التشغيلي.
 * غيرهم يحفظون مسودة فقط وتنتظر اعتماد الطرف المناسب.
 */
export function canApprove(user: JwtPayload | undefined, moduleCode: string): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.customPerms) return (user.matrix ?? []).includes(`p:${moduleCode}.approve`);
  return user.role === 'accountant' || user.role === 'manager';
}

/** تعديل مباشر بلا إذن: المدير/المحاسب/المدير التشغيلي بالدور؛ وبالمصفوفة من مُنح «تعديل» للوحدة. */
export function canEditDirect(user: JwtPayload | undefined, moduleCode: string): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.customPerms) return (user.matrix ?? []).includes(`p:${moduleCode}.edit`);
  return user.role === 'accountant' || user.role === 'manager';
}

/** الاطلاع على الأمور المالية لطرف (كشف حساب/أرصدة): المدير؛ بالمصفوفة من مُنح «عرض المالية» (costView)؛ وبالدور المحاسب والمدير التشغيلي. */
export function canSeeFinance(user: JwtPayload | undefined, moduleCode: string): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.customPerms) return (user.matrix ?? []).includes(`p:${moduleCode}.costView`);
  return user.role === 'accountant' || user.role === 'manager';
}

/**
 * «عرض المعلومات المالية للعملاء» (الأرصدة/المدفوعات بالسجل وملف العميل والطباعة والتصدير): المدير دائماً؛ بوضع «مخصّص» من مُنح الصلاحية صراحةً؛
 * وبوضع الدور المحاسب والمدير التشغيلي فقط (أمين المستودع وغيره بلا رؤية). مستقلة عن «رؤية الأمور المالية» العامة للعملاء.
 */
export function canSeeCustomerFinance(user: JwtPayload | undefined): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (user.customPerms) return (user.matrix ?? []).includes('p:customers.finance.view');
  return user.role === 'accountant' || user.role === 'manager';
}

/**
 * حارس مسارات التعديل: مسموح لمن يملك التعديل المباشر، أو لمن معه إذن معتمد (ترويسة x-edit-request) لهذا العنصر.
 * الإذن يُستهلك تلقائياً بعد نجاح الطلب (hook بالتطبيق). يرجع false بعد إرسال 403 برمز EDIT_APPROVAL_REQUIRED.
 */
export async function requireEditOrGrant(request: FastifyRequest, reply: FastifyReply, moduleCode: string, entityId: string): Promise<boolean> {
  const user = request.user;
  if (canEditDirect(user, moduleCode)) return true;
  const grant = String(request.headers['x-edit-request'] ?? '').trim();
  if (user && grant && (await findApprovedGrant(getPool(), user.companyId, user.sub, grant, entityId))) {
    request.editGrantId = grant;
    return true;
  }
  sendError(reply, 403, 'التعديل يحتاج إذن المسؤول — اطلب الإذن أولاً', 'EDIT_APPROVAL_REQUIRED');
  return false;
}

export function requirePlatformAdmin(user: JwtPayload | undefined): boolean {
  return Boolean(user?.isPlatformAdmin);
}

declare module 'fastify' {
  interface FastifyRequest {
    user?: JwtPayload;
    authToken?: string;
    /** إذن تعديل معتمد استُعمل بهذا الطلب (يُستهلك عند النجاح). */
    editGrantId?: string;
  }
}
