import type { Pool, PoolClient } from 'pg';
import { userCan, type JwtPayload } from '../middleware/auth.js';
import { businessDayStart, todayYmd } from '../utils/businessDate.js';
import { orderKgSql, orderMetersSql } from '../utils/saleUnit.js';
import { getAlertSettings } from './alertCenterService.js';
import { MOVEMENT_KIND_CASE_SQL } from './inventoryMovementsLogService.js';
import { getAvailability } from './inventoryAvailabilityService.js';

/**
 * C-112: لوحة المستودع. بلا أي سعر أو تكلفة أو رصيد عميل.
 * كل رقم ضمن مستودعات المستخدم، عدا طلبات الحجز: الطلب بلا مستودع، وأي مستودع قد يلبّيه.
 * القسم الذي لا يملك المستخدم صلاحيته لا يدخل الرد.
 */
type Db = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;
type Queue<T> = { total: number; items: T[] };
const IN_STOCK = `('AVAILABLE','RESERVED')`;
const ITEMS = 5;
const EXPIRING_DAYS = 7;

/** وضع الدور: من يقرأ المخزون. الوضع المخصّص: كل قسم بصلاحية وحدته. */
export const canSeeWarehouseHome = (u: JwtPayload) =>
  u.role === 'admin' || Boolean(u.customPerms) || ['accountant', 'manager'].includes(u.role) || u.permissions.includes('inventory.view') || u.permissions.includes('inventory.manage');

export async function getWarehouseHome(db: Db, u: JwtPayload) {
  const scope = u.warehouseIds ?? null, today = todayYmd(), dayStart = businessDayStart(today);
  const writes = u.role !== 'viewer' || Boolean(u.customPerms);
  const can = (module: string, action = 'view') => userCan(u, module, action) && (action === 'view' || writes);
  // $1 الشركة، $2 المستودعات (null = كلها)
  const rows = async <T = Record<string, any>>(sql: string, params: unknown[] = []) => (await db.query(sql, [u.companyId, scope, ...params])).rows as T[];
  const queue = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<Queue<T>> => {
    const r = await rows<T & { total: number }>(`SELECT x.*, count(*) OVER ()::int AS total FROM (${sql}) x ORDER BY x.at LIMIT ${ITEMS}`, params);
    return { total: r[0]?.total ?? 0, items: r.map(({ total: _n, ...x }) => x as unknown as T) };
  };
  const inScope = (col: string) => `($2::uuid[] IS NULL OR ${col} = ANY($2))`;
  const settings = await getAlertSettings(db, u.companyId);

  const waiting = {
    // بلا فلتر مستودع عن قصد. يُستعمل $2 شكلياً ليبقى ترقيم المعاملات واحداً.
    reservationRequests: can('inventory.reservations') ? await queue(
      `SELECT r.id, r.qty::float AS qty, r.note, r.requested_at::text AS at, o.id AS "orderId", o.order_no AS "orderNo", c.id AS "customerId", c.name AS "customerName", l.id AS "lineId",
              l.material_name AS "materialName", l.color_name AS "colorName", l.unit_type AS unit, COALESCE(us.full_name, us.username) AS by
         FROM order_reservation_requests r JOIN customer_orders o ON o.id=r.order_id AND o.company_id=r.company_id JOIN customers c ON c.id=o.customer_id AND c.company_id=r.company_id
         JOIN customer_order_lines l ON l.id=r.line_id AND l.company_id=r.company_id LEFT JOIN users us ON us.id=r.requested_by
        WHERE r.company_id=$1 AND r.status='PENDING' AND ($2::uuid[] IS NULL OR true)`) : undefined,
    intake: can('inventory.rolls') ? await queue(
      `SELECT o.id, o.order_no AS no, o.action_type AS "actionType", o.created_at::text AS at, w.name AS "warehouseName", COALESCE(us.full_name, us.username) AS by,
              (SELECT count(*)::int FROM fabric_rolls r WHERE r.intake_operation_id=o.id AND r.company_id=o.company_id) AS rolls
         FROM intake_operations o JOIN warehouses w ON w.id=o.warehouse_id LEFT JOIN users us ON us.id=o.created_by_user_id
        WHERE o.company_id=$1 AND o.status='DRAFT' AND ${inScope('o.warehouse_id')}
          AND EXISTS (SELECT 1 FROM fabric_rolls r WHERE r.intake_operation_id=o.id AND r.company_id=o.company_id)`) : undefined,
    transfers: can('inventory.transfers') ? await queue(
      `SELECT t.id, t.transfer_no AS no, t.created_at::text AS at, f.name AS "fromName", w.name AS "toName",
              (SELECT count(*)::int FROM inventory_transfer_lines l WHERE l.transfer_id=t.id AND l.company_id=t.company_id) AS rolls
         FROM inventory_transfers t JOIN warehouses f ON f.id=t.from_warehouse_id JOIN warehouses w ON w.id=t.to_warehouse_id
        WHERE t.company_id=$1 AND t.status='DRAFT' AND (${inScope('t.from_warehouse_id')} OR ${inScope('t.to_warehouse_id')})`) : undefined,
    inspections: can('inspection.approve', 'approve') ? await queue(
      `SELECT r.id, r.receipt_no AS no, r.submitted_at::text AS at, COALESCE(us.full_name, us.username) AS by,
              (SELECT count(*)::int FROM inspection_receipt_lines l JOIN inspection_dispatch_lines d ON d.id=l.dispatch_line_id JOIN fabric_rolls fr ON fr.id=d.roll_id AND fr.company_id=r.company_id
                WHERE l.receipt_id=r.id AND l.company_id=r.company_id AND ${inScope('COALESCE(l.warehouse_id, fr.warehouse_id)')}) AS rolls
         FROM inspection_receipts r LEFT JOIN users us ON us.id=r.submitted_by_user_id
        WHERE r.company_id=$1 AND r.status='SUBMITTED'
          AND ($2::uuid[] IS NULL OR EXISTS (SELECT 1 FROM inspection_receipt_lines l JOIN inspection_dispatch_lines d ON d.id=l.dispatch_line_id JOIN fabric_rolls fr ON fr.id=d.roll_id AND fr.company_id=r.company_id
                WHERE l.receipt_id=r.id AND COALESCE(l.warehouse_id, fr.warehouse_id) = ANY($2)))`) : undefined,
  };

  const attention: Record<string, unknown> = {};
  if (can('inventory.reservations')) {
    attention.expiringReservations = { days: EXPIRING_DAYS, ...(await queue(
      `SELECT sr.id, sr.reservation_no AS no, c.name AS "customerName", sr.expires_on::text AS at, sr.expires_on < $3::date AS overdue
         FROM stock_reservations sr JOIN customers c ON c.id=sr.customer_id AND c.company_id=sr.company_id
        WHERE sr.company_id=$1 AND sr.status NOT IN ('SOLD','CANCELLED') AND sr.expires_on <= $3::date + ${EXPIRING_DAYS}
          AND (${inScope('sr.warehouse_id')} OR EXISTS (SELECT 1 FROM stock_reservation_rolls rr JOIN fabric_rolls fr ON fr.id=rr.roll_id AND fr.company_id=sr.company_id
                WHERE rr.reservation_id=sr.id AND rr.removed_at IS NULL AND rr.sold_at IS NULL AND fr.warehouse_id = ANY($2)))`, [today])) };
  }
  if (can('external.jobs')) {
    // شرط EXTERNAL_LATE نفسه في مركز التنبيهات، ومعه مستودع الأتواب المرسلة.
    attention.externalLate = { days: settings.externalLateDays, ...(await queue(
      `SELECT j.id, j.job_no AS no, s.name AS "supplierName", j.sent_date::text AS at, ($3::date - j.sent_date)::int AS age
         FROM external_jobs j LEFT JOIN suppliers s ON s.id=j.supplier_id AND s.company_id=j.company_id
        WHERE j.company_id=$1 AND j.document_status='CONFIRMED' AND j.job_kind<>'LEGACY_RECEIPT' AND j.lifecycle_closed_at IS NULL AND j.sent_date < $3::date - ${Number(settings.externalLateDays)}
          AND ($2::uuid[] IS NULL OR EXISTS (SELECT 1 FROM external_job_lines l JOIN fabric_rolls fr ON fr.id=l.roll_id AND fr.company_id=j.company_id WHERE l.job_id=j.id AND fr.warehouse_id = ANY($2)))`, [today])) };
  }

  let stock: Record<string, unknown> | undefined, stocktakes: unknown, movements: unknown, warehouses: unknown;
  if (can('inventory.rolls')) {
    const a = await getAvailability(db as Pool, u.companyId, { warehouseIds: scope });
    const s = (Array.isArray(a) ? a[0] : a) as { rolls: { physical: number; reserved: number }; meters: { physical: number; reserved: number }; kg: { physical: number; reserved: number } };
    // دخل = توب أُنشئ اليوم (عدا القطع الناتجة عن قص أو فحص)، أو عاد للمخزون، أو وصل بمناقلة من خارج مستودعات المستخدم. طلع = العكس.
    const flow = (await rows<{ rolls_in: number; rolls_out: number; cut: number }>(
      `WITH m AS (
         SELECT im.*, fr.warehouse_id AS wh, im.old_status IN ${IN_STOCK} AS was, im.new_status IN ${IN_STOCK} AS now_in
           FROM inventory_movements im JOIN fabric_rolls fr ON fr.id=im.roll_id AND fr.company_id=im.company_id
          WHERE im.company_id=$1 AND im.created_at >= $3::timestamptz),
       entered AS (
         SELECT fr.id FROM fabric_rolls fr WHERE fr.company_id=$1 AND fr.created_at >= $3::timestamptz AND fr.status <> 'INACTIVE' AND ${inScope('fr.warehouse_id')}
            AND NOT EXISTS (SELECT 1 FROM inventory_movements c WHERE c.company_id=$1 AND c.roll_id=fr.id AND c.movement_type='CUT' AND c.old_status IS NULL)
         UNION SELECT roll_id FROM m WHERE was = false AND now_in AND ${inScope('wh')}
         UNION SELECT roll_id FROM m WHERE $2::uuid[] IS NOT NULL AND movement_type='TRANSFER_IN' AND to_warehouse_id = ANY($2) AND NOT from_warehouse_id = ANY($2)),
       gone AS (
         SELECT roll_id FROM m WHERE was AND now_in = false AND ${inScope('wh')}
         UNION SELECT roll_id FROM m WHERE $2::uuid[] IS NOT NULL AND movement_type='TRANSFER_OUT' AND from_warehouse_id = ANY($2) AND NOT to_warehouse_id = ANY($2))
       SELECT (SELECT count(*)::int FROM entered) AS rolls_in, (SELECT count(*)::int FROM gone) AS rolls_out,
              (SELECT count(DISTINCT roll_id)::int FROM m WHERE was AND now_in AND ${inScope('wh')} AND (movement_type='SALE' OR reference_type IN ('ROLL_CUT','STOCK_CUT'))) AS cut`, [dayStart]))[0]!;
    stock = {
      rolls: s.rolls.physical, meters: s.meters.physical, kg: s.kg.physical,
      reserved: { rolls: s.rolls.reserved, meters: s.meters.reserved, kg: s.kg.reserved },
      // cutToday: توب قُصّ منه وبقي باقيه في المستودع.
      inToday: flow.rolls_in, outToday: flow.rolls_out, cutToday: flow.cut,
    };
    const extra = (await rows<{ noloc: number; slow: number }>(
      `SELECT count(*) FILTER (WHERE fr.location_id IS NULL)::int AS noloc,
              count(*) FILTER (WHERE fr.status='AVAILABLE' AND GREATEST(fr.created_at, COALESCE((SELECT max(im.created_at) FROM inventory_movements im WHERE im.roll_id=fr.id AND im.company_id=fr.company_id), fr.created_at)) < now() - make_interval(days => $3::int))::int AS slow
         FROM fabric_rolls fr WHERE fr.company_id=$1 AND fr.status IN ${IN_STOCK} AND fr.length_m > 0 AND ${inScope('fr.warehouse_id')}`, [settings.slowStockDays]))[0]!;
    attention.withoutLocation = { total: extra.noloc };
    attention.slowStock = { days: settings.slowStockDays, total: extra.slow };
    // النسبة من الموجود الآن، كما في شاشة الجرد: الناقص يُعدّ توباً توباً.
    stocktakes = (await rows(
      `SELECT s.id, s.session_no AS no, w.name AS "warehouseName", s.created_at::text AS at, x.expected, x.missing
         FROM stocktake_sessions s JOIN warehouses w ON w.id=s.warehouse_id
         CROSS JOIN LATERAL (SELECT count(*)::int AS expected, count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM stocktake_scans k WHERE k.session_id=s.id AND k.roll_id=fr.id))::int AS missing
            FROM fabric_rolls fr WHERE fr.company_id=s.company_id AND fr.warehouse_id=s.warehouse_id AND fr.status IN ${IN_STOCK}) x
        WHERE s.company_id=$1 AND s.status='OPEN' AND ${inScope('s.warehouse_id')} ORDER BY s.created_at`))
      .map((x) => ({ ...x, percent: x.expected ? Math.floor(((x.expected - x.missing) / x.expected) * 100) : 0 }));
    if (can('inventory.warehouses')) {
      warehouses = await rows(
        `SELECT w.id, w.name, count(fr.id)::int AS rolls, COALESCE(sum(${orderMetersSql('fr')}) FILTER (WHERE fr.id IS NOT NULL),0)::float AS meters, COALESCE(sum(${orderKgSql('fr')}) FILTER (WHERE fr.id IS NOT NULL),0)::float AS kg
           FROM warehouses w LEFT JOIN fabric_rolls fr ON fr.warehouse_id=w.id AND fr.company_id=w.company_id AND fr.status IN ${IN_STOCK} AND fr.length_m > 0
          WHERE w.company_id=$1 AND w.is_active AND ${inScope('w.id')} GROUP BY w.id, w.name ORDER BY count(fr.id) DESC, w.name`);
    }
  }
  if (can('inventory.movements')) {
    // سطر لكل مستند. الملاحظات لا تخرج: نص حر.
    movements = await rows(
      `SELECT ${MOVEMENT_KIND_CASE_SQL} AS kind, im.reference_type AS "referenceType", im.reference_id AS "referenceId", im.reference_no AS no,
              count(DISTINCT im.roll_id)::int AS rolls, max(im.created_at)::text AS at, max(COALESCE(us.full_name, us.username)) AS by
         FROM inventory_movements im JOIN fabric_rolls fr ON fr.id=im.roll_id AND fr.company_id=im.company_id LEFT JOIN users us ON us.id=im.created_by_user_id
        WHERE im.company_id=$1 AND im.created_at >= $3::timestamptz
          AND ($2::uuid[] IS NULL OR im.from_warehouse_id = ANY($2) OR im.to_warehouse_id = ANY($2) OR (im.from_warehouse_id IS NULL AND im.to_warehouse_id IS NULL AND fr.warehouse_id = ANY($2)))
        GROUP BY 1,2,3,4 ORDER BY max(im.created_at) DESC LIMIT 10`, [dayStart]);
  }

  return {
    date: today,
    // أزرار الشاشات الموجودة: الواجهة تخفي ما كان false.
    actions: {
      scan: can('inventory.rolls'), intake: can('inventory.rolls', 'create'), cut: can('inventory.rolls', 'create'), transfer: can('inventory.transfers', 'create'),
      reserve: can('inventory.reservations', 'create'), closeRequest: can('inventory.reservations', 'edit'), stocktake: can('inventory.rolls', 'create'),
    },
    waiting, stock, attention, stocktakes, warehouses, movements,
  };
}
