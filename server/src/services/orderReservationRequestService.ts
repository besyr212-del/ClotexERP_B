import type { PoolClient } from 'pg';
import type { JwtPayload } from '../middleware/auth.js';
import { listOrderLineTracking } from './customerOrderTrackingService.js';

const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };
const EPS = 0.0005;

/** المرش يطلب حجز كمية لبند. لا حجز فعلي: المخزن يختار الأتواب بالباركود من شاشة الحجوزات الحالية. */
export async function createReservationRequest(db: PoolClient, u: JwtPayload, input: { lineId: string; qty: number; note?: string }) {
  if (!(input.qty > 0)) fail('الكمية يجب أن تكون أكبر من صفر');
  const line = (await db.query(`SELECT l.id,l.order_id,o.status FROM customer_order_lines l JOIN customer_orders o ON o.id=l.order_id AND o.company_id=l.company_id WHERE l.company_id=$1 AND l.id=$2`, [u.companyId, input.lineId])).rows[0];
  if (!line) return fail('البند غير موجود', 'NOT_FOUND');
  await db.query('SELECT id FROM customer_orders WHERE id=$1 FOR UPDATE', [line.order_id]);
  if (['draft', 'completed', 'cancelled'].includes(line.status)) fail('يجب أن تكون الطلبية مؤكدة ومفتوحة', 'CONFLICT');
  const row = (await listOrderLineTracking(db, { ...u, role: 'admin' } as JwtPayload, { q: undefined, limit: 1000 })).rows.find((r) => r.lineId === input.lineId);
  if (!row) fail('البند غير مفتوح للمتابعة', 'CONFLICT');
  if (input.qty > (row!.remainingSupply as number) + EPS) fail('الكمية المطلوبة تتجاوز المتبقي للتأمين', 'CONFLICT');
  try {
    const r = (await db.query(`INSERT INTO order_reservation_requests(company_id,order_id,line_id,qty,note,requested_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING id`,
      [u.companyId, line.order_id, input.lineId, input.qty, input.note ?? null, u.sub])).rows[0];
    await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details) VALUES($1,$2,'RESERVATION_REQUESTED','customer_order',$3,$4::jsonb)`, [u.companyId, u.sub, line.order_id, JSON.stringify(input)]);
    return { id: r.id as string };
  } catch (e) {
    if ((e as { code?: string }).code === '23505') fail('يوجد طلب حجز معلّق لهذا البند', 'CONFLICT');
    throw e;
  }
}

export async function listReservationRequests(db: PoolClient, u: JwtPayload, status: 'PENDING' | 'ALL' = 'PENDING') {
  return (await db.query(
    `SELECT r.id,r.qty::float,r.note,r.status,r.reject_reason,r.requested_at,r.handled_at,o.id AS order_id,o.order_no,c.name AS customer_name,
            l.id AS line_id,l.material_name,l.roll_no,l.dsam_number,l.color_name,l.color_code,l.unit_type,COALESCE(us.full_name,us.username) AS requested_by_name
       FROM order_reservation_requests r JOIN customer_orders o ON o.id=r.order_id JOIN customers c ON c.id=o.customer_id JOIN customer_order_lines l ON l.id=r.line_id
       LEFT JOIN users us ON us.id=r.requested_by
      WHERE r.company_id=$1 AND ($2='ALL' OR r.status='PENDING') ORDER BY r.requested_at DESC LIMIT 300`, [u.companyId, status])).rows;
}

/** رفض أو إلغاء الطلب. الرفض بسبب إلزامي؛ الإلغاء لصاحب الطلب. «تم» تُسجَّل عند اكتمال الحجز الفعلي من شاشة الحجوزات (إغلاق يدوي أيضاً ممكن). */
export async function resolveReservationRequest(db: PoolClient, u: JwtPayload, id: string, action: 'REJECT' | 'CANCEL' | 'DONE', reason?: string) {
  const r = (await db.query('SELECT * FROM order_reservation_requests WHERE company_id=$1 AND id=$2 FOR UPDATE', [u.companyId, id])).rows[0];
  if (!r) return fail('الطلب غير موجود', 'NOT_FOUND');
  if (r.status !== 'PENDING') fail('الطلب مُعالَج مسبقاً', 'CONFLICT');
  if (action === 'REJECT' && !reason?.trim()) fail('سبب الرفض إلزامي');
  if (action === 'CANCEL' && r.requested_by !== u.sub && u.role !== 'admin') fail('الإلغاء لصاحب الطلب أو المدير', 'FORBIDDEN');
  // C-112: «تم» لا تُقبل إلا بعد حجز فعلي للبند نفسه بعد تاريخ الطلب (حجز، أو توب على البند، أو مسودة بيع مربوطة به).
  if (action === 'DONE') {
    const reserved = (await db.query(
      `SELECT 1 FROM stock_reservation_rolls rr JOIN stock_reservations sr ON sr.id=rr.reservation_id AND sr.company_id=rr.company_id
        WHERE rr.company_id=$1 AND rr.order_line_id=$2 AND rr.removed_at IS NULL AND sr.status<>'CANCELLED' AND rr.added_at >= $3
       UNION ALL
       SELECT 1 FROM inventory_roll_reservations ir JOIN fabric_rolls fr ON fr.id=ir.roll_id AND fr.company_id=ir.company_id
        WHERE ir.company_id=$1 AND ir.reference_type='CUSTOMER_ORDER_LINE' AND ir.reference_id=$2 AND ir.created_at >= $3 AND (ir.released_at IS NULL OR fr.status='SOLD')
       UNION ALL
       SELECT 1 FROM inventory_roll_reservations ir JOIN sales_invoice_lines sl ON sl.company_id=ir.company_id AND sl.invoice_id=ir.reference_id AND sl.fabric_roll_id=ir.roll_id JOIN fabric_rolls fr ON fr.id=ir.roll_id AND fr.company_id=ir.company_id
        WHERE ir.company_id=$1 AND ir.reference_type='DRAFT_SALE' AND sl.customer_order_line_id=$2 AND ir.created_at >= $3 AND (ir.released_at IS NULL OR fr.status='SOLD')
       LIMIT 1`, [u.companyId, r.line_id, r.requested_at])).rows.length > 0;
    if (!reserved) fail('لا يوجد حجز لهذا البند بعد تاريخ الطلب. احجز الأتواب أولاً، ثم أغلق الطلب', 'CONFLICT');
  }
  const status = action === 'REJECT' ? 'REJECTED' : action === 'CANCEL' ? 'CANCELLED' : 'DONE';
  await db.query(`UPDATE order_reservation_requests SET status=$3,reject_reason=$4,handled_by=$5,handled_at=clock_timestamp() WHERE id=$1 AND company_id=$2`, [id, u.companyId, status, reason ?? null, u.sub]);
  await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details) VALUES($1,$2,$3,'customer_order',$4,$5::jsonb)`, [u.companyId, u.sub, `RESERVATION_REQUEST_${status}`, r.order_id, JSON.stringify({ requestId: id, reason: reason ?? null })]);
}
