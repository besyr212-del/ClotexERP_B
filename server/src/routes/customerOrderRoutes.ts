import { orderMetersSql } from '../utils/saleUnit.js';
import { customerOrderWorkflowRoutes } from './customerOrderWorkflowRoutes.js';
import {customerOrderNotificationRoutes} from './customerOrderNotificationRoutes.js';
import {customerOrderTrackingRoutes} from './customerOrderTrackingRoutes.js';
import {changeCustomerOrderStatus,deleteUnusedOrderDraft} from '../services/customerOrderLifecycleService.js';
import { distributeUndistributed } from '../services/orderDistributionService.js';
import { customerOrderMetadataSchema, metadataSelect, saveOrderMetadata } from '../services/customerOrderMetadata.js';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest } from '../middleware/auth.js';
import { sendError } from '../middleware/errorHandler.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { generateCustomerOrderNo } from '../utils/documentNumbers.js';
import {
  getOrderLineFulfilledMeters,
} from '../services/customerOrderFulfillmentService.js';
import { ensureCartelaDraftsFromOrderLines } from '../services/cartelaQuickDraftService.js';

const statusSchema = z.enum([
  'draft',
  'pending_supply',
  'partial_ready',
  'ready_pickup',
  'completed',
  'cancelled',
]);

const optionalString = z.preprocess(
  (v) => (v === null || v === undefined || v === '' ? undefined : v),
  z.string().optional(),
);

const orderLineSchema = z.object({
  id: z.string().uuid().optional(),
  materialName: z.string().optional().default(''),
  dsamNumber: z.string().optional().default(''),
  rollNo: z.string().optional().default(''),
  colorCode: z.string().optional().default(''),
  colorName: z.string().optional().default(''),
  length: z.coerce.number().nonnegative().default(0),
  metersPerRoll: z.coerce.number().nonnegative().optional(),
  rollCount: z.coerce.number().int().positive().optional().default(1),
  widthCm: z.coerce.number().nonnegative().default(0),
  gsm: z.coerce.number().nonnegative().default(0),
  weight: z.coerce.number().nonnegative().default(0),
  price: z.coerce.number().nonnegative().default(0),
  note: optionalString,
  imageUrl: optionalString,
  referenceBarcode: optionalString,
  unitType: z.enum(['meter', 'yard', 'kg']).optional().default('meter'),
  /** سطر «كمية غير موزعة على الألوان»: كمية غير مخصصة وليست لوناً فعلياً (لا لون ولا كود، ولا حجز ولا تسليم قبل التوزيع) */
  isUndistributed: z.boolean().optional().default(false),
});

const orderBodySchema = z.object({
  ...customerOrderMetadataSchema.shape,
  orderNumber: optionalString,
  date: z.string().date(),
  customerId: z.string().uuid(),
  currency: z.string().trim().min(1).default('USD'),
  warehouse: optionalString,
  shippingMethod: optionalString,
  notes: optionalString,
  items: z.array(orderLineSchema).min(1).max(1000),
  status: statusSchema.default('draft'),
  templateId: z.preprocess(
    (v) => (v === null || v === undefined || v === '' ? undefined : v),
    z.string().uuid().optional(),
  ),
  expectedDate:z.preprocess(v=>v===null||v===undefined||v===''?undefined:v,z.string().date().optional()),
  advancePayment: z.coerce.number().nonnegative().optional().default(0),
  expectedUpdatedAt: z.string().datetime().optional(),
  changeReason:z.string().trim().max(2000).optional(),
});

function validationErrorMessage(parsed: { success: false; error: z.ZodError }): string {
  const issue = parsed.error.issues[0];
  if (!issue) return ArabicErrors.validation;
  const path = issue.path.length ? issue.path.join('.') : 'body';
  return `${ArabicErrors.validation} (${path})`;
}

const templateLineSchema = z.object({
  materialName: z.string().optional().default(''),
  dsamNumber: z.string().optional().default(''),
  rollNo: z.string().optional().default(''),
  colorCode: z.string().optional().default(''),
  colorName: z.string().optional().default(''),
  isUndistributed: z.boolean().optional().default(false),
  length: z.coerce.number().nonnegative().default(0),
  widthCm: z.coerce.number().nonnegative().default(0),
  gsm: z.coerce.number().nonnegative().default(0),
  price: z.coerce.number().nonnegative().default(0),
  note: z.string().optional(),
});

const templateBodySchema = z.object({
  name: z.string().trim().min(1),
  description: z.string().optional(),
  lines: z.array(templateLineSchema).min(1),
});

function toDateOrNull(value: string | undefined): string | null {
  const v = value?.trim();
  return v ? v.slice(0, 10) : null;
}

function normalizeOrderLineQuantities(line: z.infer<typeof orderLineSchema>) {
  const rollCount = Math.max(1, line.rollCount ?? 1);
  const metersPerRoll =
    line.metersPerRoll != null && line.metersPerRoll > 0
      ? line.metersPerRoll
      : rollCount > 0 && line.length > 0
        ? line.length / rollCount
        : line.length;
  const length = metersPerRoll * rollCount;
  return { rollCount, metersPerRoll, length };
}

function orderNoLookupVariants(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const variants = new Set<string>([trimmed]);
  if (/^\d+$/.test(trimmed)) {
    variants.add(`CO${trimmed.padStart(7, '0')}`);
  }
  const coMatch = trimmed.match(/^CO0*(\d+)$/i);
  if (coMatch) variants.add(coMatch[1]);
  return [...variants];
}

async function findOrderByNumber(client: PoolClient, companyId: string, orderNoRaw: string) {
  const variants = orderNoLookupVariants(orderNoRaw);
  if (!variants.length) return null;
  const row = await client.query(
    `SELECT id FROM customer_orders
     WHERE company_id = $1 AND order_no = ANY($2::text[])
     LIMIT 1`,
    [companyId, variants],
  );
  const id = row.rows[0]?.id as string | undefined;
  if (!id) return null;
  return getOrderById(client, companyId, id);
}

async function assertCustomerExists(client: PoolClient, companyId: string, customerId: string) {
  const row = await client.query('SELECT id FROM customers WHERE id=$1 AND company_id=$2 LIMIT 1', [
    customerId,
    companyId,
  ]);
  if (!row.rows.length) throw Object.assign(new Error('Customer not found'), { code: 'NOT_FOUND' });
}

async function assertTemplateExists(client: PoolClient, companyId: string, templateId?: string) {
  if (!templateId) return;
  const row = await client.query(
    'SELECT id FROM customer_order_templates WHERE id=$1 AND company_id=$2 LIMIT 1',
    [templateId, companyId],
  );
  if (!row.rows.length) throw Object.assign(new Error('Template not found'), { code: 'NOT_FOUND' });
}

/** التسعير في الأوردر صلاحية orders.price (المدير يتجاوز). بدونها: الأسعار الجديدة صفر والقائمة تبقى كما هي. */
function canPriceOrders(req: FastifyRequest): boolean {
  const u = req.user;
  return !!u && (u.role === 'admin' || u.permissions.includes('orders.price'));
}

async function insertOrderLines(
  client: PoolClient,
  companyId: string,
  orderId: string,
  lines: z.infer<typeof orderLineSchema>[],
  canPrice = true,
) {
  const ids = lines.flatMap((line) => line.id ? [line.id] : []);
  if (new Set(ids).size !== ids.length) {
    throw Object.assign(new Error('معرف سطر الطلبية مكرر'), { code: 'VALIDATION' });
  }
  if (ids.length) {
    const foreign = await client.query(
      'SELECT id FROM customer_order_lines WHERE id=ANY($1::uuid[]) AND (company_id<>$2 OR order_id<>$3) LIMIT 1',
      [ids, companyId, orderId],
    );
    if (foreign.rows.length) throw Object.assign(new Error('سطر الطلبية لا يتبع هذا الأوردر'), { code: 'VALIDATION' });
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const qty = normalizeOrderLineQuantities(line);
    await client.query(
      `INSERT INTO customer_order_lines (
         company_id, order_id, line_no, material_name, dsam_number, roll_no,
         color_code, color_name, length, meters_per_roll, roll_count, width_cm, gsm, weight, price,
         note, image_url, reference_barcode, unit_type, id, is_undistributed
       )
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,COALESCE($20::uuid,gen_random_uuid()),$22::boolean)
       ON CONFLICT (id) DO UPDATE SET
         line_no=EXCLUDED.line_no, material_name=EXCLUDED.material_name,
         dsam_number=EXCLUDED.dsam_number, roll_no=EXCLUDED.roll_no,
         color_code=EXCLUDED.color_code, color_name=EXCLUDED.color_name,
         length=EXCLUDED.length, meters_per_roll=EXCLUDED.meters_per_roll,
         roll_count=EXCLUDED.roll_count, width_cm=EXCLUDED.width_cm, gsm=EXCLUDED.gsm,
         weight=EXCLUDED.weight, price=CASE WHEN $21::boolean THEN EXCLUDED.price ELSE customer_order_lines.price END, note=EXCLUDED.note,
         image_url=EXCLUDED.image_url, reference_barcode=EXCLUDED.reference_barcode,
         unit_type=EXCLUDED.unit_type, is_undistributed=EXCLUDED.is_undistributed
       WHERE customer_order_lines.company_id=EXCLUDED.company_id
         AND customer_order_lines.order_id=EXCLUDED.order_id`,
      [
        companyId,
        orderId,
        i + 1,
        line.materialName,
        line.dsamNumber,
        line.rollNo,
        line.isUndistributed ? '' : line.colorCode,
        line.isUndistributed ? '' : line.colorName,
        qty.length,
        qty.metersPerRoll,
        qty.rollCount,
        line.widthCm,
        line.gsm,
        line.weight,
        canPrice ? line.price : 0,
        line.note || null,
        line.imageUrl || null,
        line.referenceBarcode || null,
        line.unitType,
        line.id || null,
        canPrice,
        line.isUndistributed,
      ],
    );
  }
}

async function getOrderById(client: PoolClient, companyId: string, id: string) {
  const row = await client.query(
    `SELECT
       o.id, ${metadataSelect},
       o.order_no AS "orderNumber",
       o.order_date::text AS date,
       o.customer_id AS "customerId",
       o.currency_code AS currency,
       o.warehouse_label AS warehouse,
       o.shipping_method AS "shippingMethod",
       o.notes,
       o.status,
       o.template_id AS "templateId",
       o.expected_date::text AS "expectedDate",
       o.advance_payment::float AS "advancePayment",
       o.created_at AS "createdAt",
       o.updated_at AS "updatedAt",
       COALESCE(
         jsonb_agg(
           jsonb_build_object(
             'id', l.id,
             'materialName', l.material_name,
             'dsamNumber', l.dsam_number,
             'rollNo', l.roll_no,
             'colorCode', l.color_code,
             'colorName', l.color_name,
             'isUndistributed', l.is_undistributed,
             'length', l.length::float,
             'metersPerRoll', l.meters_per_roll::float,
             'rollCount', l.roll_count,
             'widthCm', l.width_cm::float,
             'gsm', l.gsm::float,
             'weight', l.weight::float,
             'price', l.price::float,
             'note', l.note,
             'imageUrl', l.image_url,
             'referenceBarcode', l.reference_barcode,
             'unitType', l.unit_type
           )
           ORDER BY l.line_no
         ) FILTER (WHERE l.id IS NOT NULL),
         '[]'::jsonb
       ) AS items
     FROM customer_orders o
     LEFT JOIN customer_order_lines l ON l.order_id=o.id
     WHERE o.company_id=$1 AND o.id=$2
     GROUP BY o.id`,
    [companyId, id],
  );
  return row.rows[0] ?? null;
}

async function enrichOrderWithFulfillment(
  client: PoolClient,
  companyId: string,
  order: Record<string, unknown> | null,
): Promise<Record<string, unknown> | null> {
  if (!order) return null;
  const items = (order.items as Record<string, unknown>[]) ?? [];
  const enrichedItems: Record<string, unknown>[] = [];
  for (const item of items) {
    const lineId = String(item.id ?? '');
    const unitType = String(item.unitType ?? 'meter');
    const length = Number(item.length ?? 0);
    const orderedMeters = unitType === 'yard' ? Math.round(length * 0.9144 * 1000) / 1000 : length;
    const fulfilledMeters = lineId ? await getOrderLineFulfilledMeters(client, companyId, lineId) : 0;
    enrichedItems.push({
      ...item,
      orderedMeters,
      fulfilledMeters,
      remainingMeters: Math.max(0, Math.round((orderedMeters - fulfilledMeters) * 1000) / 1000),
    });
  }
  // الكمية غير الموزعة منفصلة عن المتبقي للتوريد: المتبقي للتوريد يخص الألوان الفعلية فقط
  const num = (v: unknown) => Number(v ?? 0);
  const undist = enrichedItems.filter((x) => (x as { isUndistributed?: boolean }).isUndistributed);
  const colored = enrichedItems.filter((x) => !(x as { isUndistributed?: boolean }).isUndistributed);
  // المتر والكيلو منفصلان: حقول Meters لسطور المتر، وkg لسطور الكيلو
  const totalsOf = (kg: boolean) => {
    const sum = (list: Record<string, unknown>[], key: string) => Math.round(list.filter((x) => (x.unitType === 'kg') === kg).reduce((a, x) => a + num(x[key]), 0) * 1000) / 1000;
    return { total: sum(enrichedItems, 'orderedMeters'), undistributed: sum(undist, 'orderedMeters'), distributed: sum(colored, 'orderedMeters'), delivered: sum(colored, 'fulfilledMeters'), remainingToSupply: sum(colored, 'remainingMeters') };
  };
  const m = totalsOf(false);
  const quantitySummary = {
    totalMeters: m.total, undistributedMeters: m.undistributed, distributedMeters: m.distributed, deliveredMeters: m.delivered, remainingToSupplyMeters: m.remainingToSupply,
    kg: totalsOf(true),
  };
  return { ...order, items: enrichedItems, quantitySummary };
}

async function prepareOrderLineUpdate(client: PoolClient, companyId: string, orderId: string, lines: z.infer<typeof orderLineSchema>[]) {
  const previous = await client.query(`SELECT l.*,
    EXISTS(SELECT 1 FROM inventory_roll_reservations r WHERE r.company_id=l.company_id AND r.reference_type='CUSTOMER_ORDER_LINE' AND r.reference_id=l.id AND r.released_at IS NULL)
      OR EXISTS(SELECT 1 FROM stock_reservation_rolls x WHERE x.company_id=l.company_id AND x.order_line_id=l.id AND x.removed_at IS NULL AND x.sold_at IS NULL) AS reserved,
    EXISTS(SELECT 1 FROM sales_invoice_lines s WHERE s.company_id=l.company_id AND s.customer_order_line_id=l.id) AS invoiced,
    EXISTS(SELECT 1 FROM manufacturing_work_order_allocations a WHERE a.company_id=l.company_id AND a.customer_order_line_id=l.id) AS allocated,
    COALESCE((SELECT SUM(${orderMetersSql('fr')}) FROM inventory_roll_reservations rr JOIN fabric_rolls fr ON fr.id=rr.roll_id AND fr.company_id=rr.company_id WHERE rr.company_id=l.company_id AND rr.reference_type='CUSTOMER_ORDER_LINE' AND rr.reference_id=l.id AND rr.released_at IS NULL),0)
      + COALESCE((SELECT SUM(${orderMetersSql('fr')}) FROM stock_reservation_rolls x JOIN fabric_rolls fr ON fr.id=x.roll_id AND fr.company_id=x.company_id WHERE x.company_id=l.company_id AND x.order_line_id=l.id AND x.removed_at IS NULL AND x.sold_at IS NULL),0) AS reserved_m,
    COALESCE((SELECT SUM(a.allocated_length_m) FROM manufacturing_work_order_allocations a
      JOIN manufacturing_work_orders w ON w.id=a.work_order_id AND w.company_id=a.company_id
      WHERE a.company_id=l.company_id AND a.customer_order_line_id=l.id AND a.is_active AND w.status<>'CANCELLED'),0) AS allocated_m
    FROM customer_order_lines l WHERE l.company_id=$1 AND l.order_id=$2 FOR UPDATE OF l`, [companyId, orderId]);
  const next = new Map(lines.filter(l => l.id).map(l => [l.id!, l]));
  for (const old of previous.rows) {
    const line = next.get(old.id);
    if (!line) {
      if (old.invoiced || old.allocated || old.reserved) throw Object.assign(new Error('لا يمكن حذف سطر مرتبط بفاتورة أو إنتاج؛ احتفظ بالسطر وسجله التاريخي'), { code: 'CONFLICT' });
      continue;
    }
    if (old.invoiced || old.allocated || old.reserved) {
      const identity = [['material_name','materialName'],['dsam_number','dsamNumber'],['roll_no','rollNo'],['color_code','colorCode'],['color_name','colorName'],['unit_type','unitType']] as const;
      if (identity.some(([db, field]) => String(old[db] ?? '') !== String(line[field] ?? ''))) {
        throw Object.assign(new Error('لا يمكن تغيير هوية خامة أو لون سطر مرتبط بفاتورة أو إنتاج'), { code: 'CONFLICT' });
      }
    }
    const quantity = normalizeOrderLineQuantities(line).length * (line.unitType === 'yard' ? 0.9144 : 1);
    const fulfilled = await getOrderLineFulfilledMeters(client, companyId, old.id);
    if (quantity + 0.0005 < Math.max(fulfilled + Number(old.reserved_m), Number(old.allocated_m))) {
      throw Object.assign(new Error('كمية السطر أقل من المسلّم أو المخصص للإنتاج؛ سوّ المرجع المرتبط أولاً'), { code: 'CONFLICT' });
    }
  }
  // Move existing positions outside the positive range before reordering in place.
  await client.query('UPDATE customer_order_lines SET line_no=-line_no WHERE company_id=$1 AND order_id=$2', [companyId, orderId]);
  await client.query('DELETE FROM customer_order_lines WHERE company_id=$1 AND order_id=$2 AND NOT(id=ANY($3::uuid[]))', [companyId, orderId, [...next.keys()]]);
}

async function listTemplates(client: PoolClient, companyId: string) {
  const rows = await client.query(
    `SELECT
       t.id,
       t.name,
       t.description,
       t.created_at AS "createdAt",
       COALESCE(
         jsonb_agg(
           jsonb_build_object(
             'materialName', l.material_name,
             'dsamNumber', l.dsam_number,
             'rollNo', l.roll_no,
             'colorCode', l.color_code,
             'colorName', l.color_name,
             'isUndistributed', l.is_undistributed,
             'length', l.length::float,
             'widthCm', l.width_cm::float,
             'gsm', l.gsm::float,
             'price', l.price::float,
             'note', l.note
           )
           ORDER BY l.line_no
         ) FILTER (WHERE l.id IS NOT NULL),
         '[]'::jsonb
       ) AS lines
     FROM customer_order_templates t
     LEFT JOIN customer_order_template_lines l ON l.template_id=t.id
     WHERE t.company_id=$1
     GROUP BY t.id
     ORDER BY t.created_at DESC`,
    [companyId],
  );
  return rows.rows;
}

export const customerOrderRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler',async(req,reply)=>{
    await authenticateRequest(req,reply);if(reply.sent)return;
    const permission=req.method==='GET'||req.url.includes('/notifications/')?'customers.view':'customers.manage';
    if(req.user!.role!=='admin'&&!req.user!.permissions.includes(permission))return sendError(reply,403,'ليست لديك صلاحية إدارة أوردرات العملاء','FORBIDDEN');
  });
  await app.register(customerOrderWorkflowRoutes);
  await app.register(customerOrderNotificationRoutes);
  await app.register(customerOrderTrackingRoutes);
  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const search = q.search?.trim() || '';
    const page = Math.max(1, parseInt(q.page || '1', 10) || 1);
    const pageSize = Math.min(200, Math.max(1, parseInt(q.pageSize || '100', 10) || 100));
    const offset = (page - 1) * pageSize;

    const conditions = ['o.company_id=$1'];
    const params: unknown[] = [companyId];
    let p = 2;
    if (search) {
      conditions.push(`(o.order_no ILIKE $${p} OR o.notes ILIKE $${p} OR c.name ILIKE $${p} OR concat_ws(' ',o.received_office_name,o.taken_by_employee_name,o.follow_up_employee_name,o.follow_up_user_name,o.sample_kind,o.sample_status) ILIKE $${p} OR EXISTS (SELECT 1 FROM customer_order_lines sl WHERE sl.order_id=o.id AND sl.company_id=o.company_id AND concat_ws(' ',sl.material_name,sl.color_code,sl.color_name) ILIKE $${p}))`);
      params.push(`%${search}%`);
      p++;
    }
    if (q.status && statusSchema.safeParse(q.status).success) {
      conditions.push(`o.status=$${p}`);
      params.push(q.status);
      p++;
    }

    for (const [key,column] of Object.entries({receivedOfficeId:'received_office_id',takenByEmployeeId:'taken_by_employee_id',followUpEmployeeId:'follow_up_employee_id',followUpUserId:'follow_up_user_id',sampleStatus:'sample_status'})) {
      if (q[key]) { conditions.push(`o.${column}::text=$${p++}`); params.push(q[key]); }
    }
    for (const [key,operator] of [['expectedFrom','>='],['expectedTo','<=']] as const) {
      if (q[key]) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(q[key])) return sendError(reply,400,'Invalid date','VALIDATION');
        conditions.push(`o.expected_date${operator}$${p++}::date`); params.push(q[key]);
      }
    }
    for (const [key,column] of Object.entries({material:'material_name',color:'color_name'})) {
      if (q[key]?.trim()) {
        conditions.push(`EXISTS (SELECT 1 FROM customer_order_lines fl WHERE fl.order_id=o.id AND fl.company_id=o.company_id AND ${key==='color'?`concat_ws(' ',fl.color_name,fl.color_code)`:`fl.${column}`} ILIKE $${p++})`);
        params.push(`%${q[key].trim()}%`);
      }
    }
    const sort = q.sort === 'expectedDate' ? 'o.expected_date ASC NULLS LAST, o.created_at DESC' : 'o.order_date DESC, o.created_at DESC';
    const where = conditions.join(' AND ');
    const pool = getPool();
    const [rows, count] = await Promise.all([
      pool.query(
        `SELECT
           o.id, ${metadataSelect},
           o.order_no AS "orderNumber",
           o.order_date::text AS date,
           o.customer_id AS "customerId",
           o.currency_code AS currency,
           o.warehouse_label AS warehouse,
           o.shipping_method AS "shippingMethod",
           o.notes,
           o.status,
           o.template_id AS "templateId",
           o.expected_date::text AS "expectedDate",
           o.advance_payment::float AS "advancePayment",
           o.created_at AS "createdAt",
           o.updated_at AS "updatedAt",
           COALESCE(
             jsonb_agg(
               jsonb_build_object(
                 'id', l.id,
                 'materialName', l.material_name,
                 'dsamNumber', l.dsam_number,
                 'rollNo', l.roll_no,
                 'colorCode', l.color_code,
                 'colorName', l.color_name,
             'isUndistributed', l.is_undistributed,
                 'length', l.length::float,
                 'metersPerRoll', l.meters_per_roll::float,
                 'rollCount', l.roll_count,
                 'widthCm', l.width_cm::float,
                 'gsm', l.gsm::float,
                 'weight', l.weight::float,
                 'price', l.price::float,
                 'note', l.note,
                 'imageUrl', l.image_url,
                 'referenceBarcode', l.reference_barcode,
                 'unitType', l.unit_type
               )
               ORDER BY l.line_no
             ) FILTER (WHERE l.id IS NOT NULL),
             '[]'::jsonb
           ) AS items
         FROM customer_orders o
         JOIN customers c ON c.id=o.customer_id
         LEFT JOIN customer_order_lines l ON l.order_id=o.id
         WHERE ${where}
         GROUP BY o.id
         ORDER BY ${sort}
         LIMIT $${p} OFFSET $${p + 1}`,
        [...params, pageSize, offset],
      ),
      pool.query(`SELECT COUNT(*)::int AS total FROM customer_orders o JOIN customers c ON c.id=o.customer_id WHERE ${where}`, params),
    ]);

    return reply.send({ ok: true, data: rows.rows, total: count.rows[0].total, page, pageSize });
  });

  app.post('/offices', { preHandler: authenticateRequest }, async (req, reply) => {
    const user = req.user!;
    if (user.role !== 'admin' && !user.permissions.includes('customers.manage')) return sendError(reply,403,'ليس لديك صلاحية إدارة المكاتب','FORBIDDEN');
    const parsed = z.object({code:z.string().trim().min(1).max(40),name:z.string().trim().min(1).max(120)}).safeParse(req.body);
    if (!parsed.success) return sendError(reply,400,validationErrorMessage(parsed),'VALIDATION');
    try {
      const row = await getPool().query('INSERT INTO customer_order_offices(company_id,code,name) VALUES($1,$2,$3) RETURNING id,name,is_active AS "isActive"',[user.companyId,parsed.data.code,parsed.data.name]);
      return reply.status(201).send({ok:true,data:row.rows[0]});
    } catch (error) {
      if ((error as {code?:string}).code==='23505') return sendError(reply,409,'رمز المكتب مستخدم بالفعل','DUPLICATE');
      throw error;
    }
  });

  app.get('/metadata-options', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const pool = getPool();
    const [offices,employees,users,takers] = await Promise.all([
      pool.query('SELECT id,name,is_active AS "isActive" FROM customer_order_offices WHERE company_id=$1 ORDER BY name',[companyId]),
      pool.query('SELECT id,full_name AS name,is_active AS "isActive" FROM payroll_employees WHERE company_id=$1 ORDER BY full_name',[companyId]),
      pool.query('SELECT id,COALESCE(full_name,username) AS name,is_active AS "isActive" FROM users WHERE company_id=$1 ORDER BY username',[companyId]),
      pool.query("SELECT DISTINCT taken_by_employee_name AS name FROM customer_orders WHERE company_id=$1 AND taken_by_employee_name IS NOT NULL AND btrim(taken_by_employee_name)<>'' ORDER BY 1 LIMIT 300",[companyId]),
    ]);
    return reply.send({ok:true,data:{offices:offices.rows,employees:employees.rows,users:users.rows,takers:takers.rows.map((r:{name:string})=>r.name)}});
  });

  app.get('/templates', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const client = await getPool().connect();
    try {
      return reply.send({ ok: true, data: await listTemplates(client, companyId) });
    } finally {
      client.release();
    }
  });

  app.post('/templates', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const parsed = templateBodySchema.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, validationErrorMessage(parsed), 'VALIDATION');
    const d = parsed.data;
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const created = await client.query(
        `INSERT INTO customer_order_templates(company_id, name, description, created_by_user_id)
         VALUES ($1,$2,$3,$4) RETURNING id`,
        [companyId, d.name, d.description || null, userId],
      );
      const templateId = created.rows[0].id as string;
      for (let i = 0; i < d.lines.length; i++) {
        const line = d.lines[i];
        await client.query(
          `INSERT INTO customer_order_template_lines (
             company_id, template_id, line_no, material_name, dsam_number, roll_no,
             color_code, color_name, length, width_cm, gsm, price, note, is_undistributed
           )
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [
            companyId,
            templateId,
            i + 1,
            line.materialName,
            line.dsamNumber,
            line.rollNo || '',
            line.colorCode,
            line.colorName,
            line.length,
            line.widthCm,
            line.gsm,
            line.price,
            line.note || null,
            line.isUndistributed === true,
          ],
        );
      }
      await client.query('COMMIT');
      const data = (await listTemplates(client, companyId)).find((x) => x.id === templateId);
      return reply.status(201).send({ ok: true, data });
    } catch (e) {
      await client.query('ROLLBACK');
      if ((e as { code?: string }).code === '23505') {
        return sendError(reply, 409, 'Duplicate order template', 'DUPLICATE');
      }
      throw e;
    } finally {
      client.release();
    }
  });

  app.delete('/templates/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const row = await getPool().query(
      `DELETE FROM customer_order_templates WHERE id=$1 AND company_id=$2 RETURNING id`,
      [id, companyId],
    );
    if (!row.rows.length) return sendError(reply, 404, 'Template not found', 'NOT_FOUND');
    return reply.send({ ok: true });
  });

  app.get('/import-preview/:orderNo', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { orderNo } = req.params as { orderNo: string };
    const client = await getPool().connect();
    try {
      const order = await findOrderByNumber(client, companyId, orderNo);
      if (!order) return sendError(reply, 404, 'طلبية غير موجودة', 'NOT_FOUND');
      if (order.status === 'cancelled') {
        return sendError(reply, 400, 'لا يمكن استيراد طلبية ملغاة — يمكنك تعديلها وإعادة تفعيلها', 'VALIDATION');
      }

      const enriched = await enrichOrderWithFulfillment(client, companyId, order);
      const importLines = (enriched?.items as Record<string, unknown>[] ?? [])
        .map((line) => ({
          orderLineId: line.id,
          materialName: line.materialName,
          dsamNumber: line.dsamNumber,
          rollNo: line.rollNo,
          colorCode: line.colorCode,
          colorName: line.colorName,
          metersPerRoll: line.metersPerRoll,
          rollCount: line.rollCount,
          orderedMeters: line.orderedMeters,
          fulfilledMeters: line.fulfilledMeters,
          remainingMeters: line.remainingMeters,
          unitType: line.unitType,
          price: line.price,
          referenceBarcode: line.referenceBarcode,
          widthCm: line.widthCm,
          gsm: line.gsm,
          weight: line.weight,
          note: line.note,
        }))
        .filter((line) => Number(line.remainingMeters) > 1e-3);

      if (!importLines.length) {
        return sendError(reply, 400, 'لا يوجد متبقٍ للاستيراد من هذه الطلبية', 'VALIDATION');
      }

      return reply.send({
        ok: true,
        data: {
          orderId: enriched?.id,
          orderNumber: enriched?.orderNumber,
          customerId: enriched?.customerId,
          currency: enriched?.currency,
          warehouse: enriched?.warehouse,
          status: enriched?.status,
          lines: importLines,
        },
      });
    } finally {
      client.release();
    }
  });

  app.get('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const client = await getPool().connect();
    try {
      const data = await getOrderById(client, companyId, id);
      if (!data) return sendError(reply, 404, 'Order not found', 'NOT_FOUND');
      const enriched = await enrichOrderWithFulfillment(client, companyId, data);
      return reply.send({ ok: true, data: enriched });
    } finally {
      client.release();
    }
  });

  app.post('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const parsed = orderBodySchema.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, validationErrorMessage(parsed), 'VALIDATION');
    const d = parsed.data;
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await assertCustomerExists(client, companyId, d.customerId);
      await assertTemplateExists(client, companyId, d.templateId);
      const orderNo =
        d.orderNumber?.trim() ||
        (await generateCustomerOrderNo(client, companyId));
      if (d.orderNumber?.trim() && !/^\d+$/.test(d.orderNumber.trim())) {
        throw Object.assign(new Error('رقم الطلبية يجب أن يكون أرقاماً فقط'),{code:'VALIDATION'});
      }
      const created = await client.query(
        `INSERT INTO customer_orders (
           company_id, order_no, order_date, customer_id, currency_code, warehouse_label,
           shipping_method, notes, status, template_id, expected_date, advance_payment,
           created_by_user_id, updated_by_user_id
         )
         VALUES ($1,$2,$3::date,$4,$5,$6,$7,$8,$9,$10,$11::date,$12,$13,$13)
         RETURNING id`,
        [
          companyId,
          orderNo,
          d.date.slice(0, 10),
          d.customerId,
          d.currency,
          d.warehouse || null,
          d.shippingMethod || null,
          d.notes || null,
          'draft',
          d.templateId || null,
          toDateOrNull(d.expectedDate),
          d.advancePayment,
          userId,
        ],
      );
      const id = created.rows[0].id as string;
      await saveOrderMetadata(client, companyId, id, d);
      const cartelaDraftsCreated = await ensureCartelaDraftsFromOrderLines(client, companyId, userId, d.items);
      await insertOrderLines(client, companyId, id, d.items, canPriceOrders(req));
      await client.query('COMMIT');
      return reply.status(201).send({
        ok: true,
        data: await enrichOrderWithFulfillment(client, companyId, await getOrderById(client, companyId, id)),
        cartelaDraftsCreated,
      });
    } catch (e) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err.code === 'VALIDATION') return sendError(reply, 400, err.message!, 'VALIDATION');
      if (err.code === '23505') return sendError(reply, 409, 'Duplicate order number', 'DUPLICATE');
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'Not found', 'NOT_FOUND');
      throw e;
    } finally {
      client.release();
    }
  });

  // توزيع كمية غير موزعة على ألوان فعلية (الإجمالي ثابت؛ بلا حجز أو تسليم أو حركات)
  app.post('/:id/lines/:lineId/distribute', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id, lineId } = req.params as { id: string; lineId: string };
    const u = req.user!;
    if (!(u.role === 'admin' || (u as { customPerms?: boolean }).customPerms || u.permissions.includes('orders.distribute_colors') || u.permissions.includes('customers.manage'))) return sendError(reply, 403, 'لا تملك صلاحية توزيع الكميات على الألوان', 'FORBIDDEN');
    const b = z.object({ allocations: z.array(z.object({ colorName: z.string().min(1).max(100), colorCode: z.string().max(40).optional(), qty: z.coerce.number().positive() })).min(1).max(50) }).strict().safeParse(req.body ?? {});
    if (!b.success || !z.string().uuid().safeParse(id).success || !z.string().uuid().safeParse(lineId).success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const r = await distributeUndistributed(client, companyId, userId, id, lineId, b.data.allocations);
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { ...r, order: await enrichOrderWithFulfillment(client, companyId, await getOrderById(client, companyId, id)) } });
    } catch (e) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message: string }; const map: Record<string, number> = { NOT_FOUND: 404, CONFLICT: 409, VALIDATION: 400 };
      if (err.code && map[err.code]) return sendError(reply, map[err.code], err.message, err.code);
      throw e;
    } finally { client.release(); }
  });

  app.put('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = orderBodySchema.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, validationErrorMessage(parsed), 'VALIDATION');
    const d = parsed.data;
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query('SELECT * FROM customer_orders WHERE id=$1 AND company_id=$2 FOR UPDATE', [id,companyId]);
      if (!locked.rows.length) throw Object.assign(new Error('Order not found'), { code: 'NOT_FOUND' });
      if (d.expectedUpdatedAt && new Date(d.expectedUpdatedAt).getTime() !== new Date(locked.rows[0].updated_at).getTime()) {
        throw Object.assign(new Error('تم تعديل الطلبية من جلسة أخرى؛ أعد تحميلها قبل الحفظ'), { code: 'CONFLICT' });
      }
      const before = await getOrderById(client,companyId,id);
      const oldItems=(before?.items??[]) as Array<Record<string,unknown>>;
      const changedQuantities=d.items.length!==oldItems.length||d.items.some(line=>{
        const old=oldItems.find(item=>item.id===line.id);
        return !old||Math.abs(Number(old.length)-normalizeOrderLineQuantities(line).length)>0.0005||old.unitType!==line.unitType;
      });
      if(changedQuantities){
        const started=await client.query(`SELECT 1 FROM manufacturing_work_order_allocations a JOIN manufacturing_work_orders w ON w.id=a.work_order_id AND w.company_id=a.company_id WHERE a.company_id=$1 AND a.customer_order_id=$2 AND a.is_active AND w.status NOT IN ('DRAFT','CANCELLED') LIMIT 1`,[companyId,id]);
        if(started.rows.length&&(!(req.user!.role==='admin'||req.user!.permissions.includes('manufacturing.work_orders.release'))||!d.changeReason))throw Object.assign(new Error('تعديل الكمية بعد بدء الإنتاج يتطلب صلاحية اعتماد وسبباً مسجلاً'),{code:'CONFLICT'});
      }
      if (d.status !== locked.rows[0].status) throw Object.assign(new Error('مرجع غير صالح أو إجراء غير مسموح؛ راجع الطلبية والشركة'), {code:'CONFLICT'});
      if (['completed','cancelled'].includes(locked.rows[0].status) && locked.rows[0].customer_id !== d.customerId) {
        throw Object.assign(new Error('مرجع غير صالح أو إجراء غير مسموح؛ راجع الطلبية والشركة'), {code:'CONFLICT'});
      }
      if (locked.rows[0].customer_id !== d.customerId) {
        const references = await client.query('SELECT id FROM sales_invoices WHERE company_id=$1 AND customer_order_id=$2 LIMIT 1',[companyId,id]);
        if (references.rows.length) throw Object.assign(new Error('لا يمكن تغيير عميل طلبية مرتبطة بفاتورة'), {code:'CONFLICT'});
      }
      await assertCustomerExists(client, companyId, d.customerId);
      await assertTemplateExists(client, companyId, d.templateId);
      if (d.orderNumber?.trim() && !/^\d+$/.test(d.orderNumber.trim())) {
        throw Object.assign(new Error('رقم الطلبية يجب أن يكون أرقاماً فقط'), {code:'VALIDATION'});
      }
      const updated = await client.query(
        `UPDATE customer_orders
         SET order_no=COALESCE($3, order_no),
             order_date=$4::date,
             customer_id=$5,
             currency_code=$6,
             warehouse_label=$7,
             shipping_method=$8,
             notes=$9,
             status=$10,
             template_id=$11,
             expected_date=$12::date,
             advance_payment=$13,
             updated_by_user_id=$14,
             updated_at=now()
         WHERE id=$1 AND company_id=$2
         RETURNING id`,
        [
          id,
          companyId,
          d.orderNumber?.trim() || null,
          d.date.slice(0, 10),
          d.customerId,
          d.currency,
          d.warehouse || null,
          d.shippingMethod || null,
          d.notes || null,
          d.status,
          d.templateId || null,
          toDateOrNull(d.expectedDate),
          d.advancePayment,
          userId,
        ],
      );
      if (!updated.rows.length) throw Object.assign(new Error('Order not found'), { code: 'NOT_FOUND' });
      const cartelaDraftsCreated = await ensureCartelaDraftsFromOrderLines(client, companyId, userId, d.items);
      await saveOrderMetadata(client, companyId, id, d);
      await prepareOrderLineUpdate(client, companyId, id, d.items);
      await insertOrderLines(client, companyId, id, d.items, canPriceOrders(req));
      await client.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details)
        VALUES($1,$2,'UPDATE','customer_order',$3,$4::jsonb)`,[companyId,userId,id,JSON.stringify({before,after:await getOrderById(client,companyId,id),reason:d.changeReason??null})]);
      await client.query('COMMIT');
      return reply.send({
        ok: true,
        data: await enrichOrderWithFulfillment(client, companyId, await getOrderById(client, companyId, id)),
        cartelaDraftsCreated,
      });
    } catch (e) {
      await client.query('ROLLBACK');
      const err = e as { code?: string; message?: string };
      if (err.code === 'CONFLICT') return sendError(reply, 409, err.message!, 'CONFLICT');
      if (err.code === 'VALIDATION') return sendError(reply, 400, err.message!, 'VALIDATION');
      if (err.code === '23505') return sendError(reply, 409, 'Duplicate order number', 'DUPLICATE');
      if (err.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'Not found', 'NOT_FOUND');
      throw e;
    } finally {
      client.release();
    }
  });

  app.patch('/:id/status', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    const parsed = z.object({ status: statusSchema,reason:z.string().trim().max(2000).optional() }).safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, validationErrorMessage(parsed), 'VALIDATION');
    const db=await getPool().connect();
    try{await db.query('BEGIN');await changeCustomerOrderStatus(db,req.user!,id,parsed.data.status,parsed.data.reason);await db.query('COMMIT');return reply.send({ok:true});}
    catch(e){await db.query('ROLLBACK');const error=e as {code?:string;message:string};if(['CONFLICT','NOT_FOUND'].includes(error.code??''))return sendError(reply,error.code==='NOT_FOUND'?404:409,error.message,error.code!);throw e;}finally{db.release();}
  });

  app.delete('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const db=await getPool().connect();
    try{await db.query('BEGIN');await deleteUnusedOrderDraft(db,companyId,id);await db.query('COMMIT');return reply.send({ok:true});}
    catch(e){await db.query('ROLLBACK');const error=e as {code?:string;message:string};if(['CONFLICT','NOT_FOUND'].includes(error.code??''))return sendError(reply,error.code==='NOT_FOUND'?404:409,error.message,error.code!);throw e;}finally{db.release();}
  });
};
