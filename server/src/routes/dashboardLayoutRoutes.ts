import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { UI_SCREENS, getUiLayouts, saveUiLayout } from '../services/uiLayoutService.js';
import { canSeeHrHome, getHrHome } from '../services/hr/hrHomeService.js';
import { canSeeWarehouseHome, getWarehouseHome } from '../services/warehouseHomeService.js';

/** معرّفات مؤشرات اللوحة المعروفة (القائمة المرجعية الوحيدة؛ الواجهة تعرّف شكل كل مؤشر وصلاحيته). */
export const DASHBOARD_WIDGET_IDS = [
  'card.customers', 'card.suppliers', 'card.totalRolls', 'card.activeRolls', 'card.totalMeters', 'card.totalWeightKg',
  'card.receiptVouchers', 'card.paymentVouchers', 'card.reservationsActive', 'card.reservationsOverdue', 'card.draftSales',
  'op.warehouses', 'op.importBatches', 'op.inventoryMovements', 'op.vouchers', 'op.returns', 'op.transfers',
  'panel.cashboxes', 'panel.damaged',
  'card.hrEmployees', 'card.hrPresentToday', 'card.hrLateToday',
] as const;

const putBody = z.object({
  widgets: z.array(z.object({ id: z.enum(DASHBOARD_WIDGET_IDS), visible: z.boolean() }).strict()).max(DASHBOARD_WIDGET_IDS.length),
}).strict().refine((b) => new Set(b.widgets.map((w) => w.id)).size === b.widgets.length, 'مؤشر مكرر');

/** تخطيط لوحة التحكم الشخصي (ترتيب + إخفاء). بيانات المستخدم نفسه فقط. */
export const dashboardLayoutRoutes: FastifyPluginAsync = async (app) => {
  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub } = req.user!;
    const r = await getPool().query('SELECT widgets FROM user_dashboard_layout WHERE company_id=$1 AND user_id=$2', [companyId, sub]);
    return reply.send({ ok: true, data: { customized: r.rows.length > 0, widgets: r.rows[0]?.widgets ?? [], knownIds: DASHBOARD_WIDGET_IDS } });
  });
  app.put('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub } = req.user!;
    const b = putBody.safeParse(req.body);
    if (!b.success) return sendError(reply, 400, b.error.issues[0]?.message || 'بيانات غير صالحة', 'VALIDATION');
    await getPool().query(
      `INSERT INTO user_dashboard_layout(user_id,company_id,widgets) VALUES ($1,$2,$3::jsonb)
       ON CONFLICT (user_id) DO UPDATE SET widgets=EXCLUDED.widgets, updated_at=now()`, [sub, companyId, JSON.stringify(b.data.widgets)]);
    return reply.send({ ok: true });
  });
  // C-107: الشكل الجديد أو القديم لكل شاشة. بلا معرّف مستخدم في الطلب: كل واحد يقرأ ويكتب اختياره هو.
  app.get('/ui', { preHandler: authenticateRequest }, async (req, reply) => reply.send({ ok: true, data: await getUiLayouts(getPool(), req.user!.sub) }));
  app.put('/ui/:screen', { preHandler: authenticateRequest }, async (req, reply) => {
    const screen = z.enum(UI_SCREENS).safeParse((req.params as { screen: string }).screen);
    const body = z.object({ layout: z.enum(['new', 'old']) }).strict().safeParse(req.body);
    if (!screen.success || !body.success) return sendError(reply, 400, 'اختيار الشكل غير صالح', 'VALIDATION');
    await saveUiLayout(getPool(), req.user!.sub, screen.data, body.data.layout);
    return reply.send({ ok: true });
  });
  // C-112: هذا الجذر مفتوح للحساب المخصّص، فكل قسم يفحص صلاحية وحدته داخل الخدمة.
  app.get('/warehouse', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canSeeWarehouseHome(req.user!)) return sendError(reply, 403, 'ليست لديك صلاحية على المخزون', 'FORBIDDEN');
    reply.header('Cache-Control', 'no-store');
    return reply.send({ ok: true, data: await getWarehouseHome(getPool(), req.user!) });
  });
  // C-109: فرع مصر. enabled=false لغيره، وشاشته من /api/payroll/home-table.
  app.get('/hr', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canSeeHrHome(req.user!)) return sendError(reply, 403, 'ليست لديك صلاحية على الموارد البشرية', 'FORBIDDEN');
    reply.header('Cache-Control', 'no-store');
    return reply.send({ ok: true, data: await getHrHome(getPool(), req.user!) });
  });
  app.post('/reset', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub } = req.user!;
    await getPool().query('DELETE FROM user_dashboard_layout WHERE company_id=$1 AND user_id=$2', [companyId, sub]);
    return reply.send({ ok: true });
  });
};
