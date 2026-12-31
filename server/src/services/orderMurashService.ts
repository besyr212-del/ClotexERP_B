import { orderDeliveredSql } from './customerOrderFulfillmentService.js';
import type { PoolClient } from 'pg';
import type { JwtPayload } from '../middleware/auth.js';
import { changeCustomerOrderStatus } from './customerOrderLifecycleService.js';

const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };
export type MurashAction = 'accept' | 'hold' | 'resume' | 'close_agreed' | 'meta';

const log = (db: PoolClient, u: JwtPayload, orderId: string, action: string, details: unknown) =>
  db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details) VALUES($1,$2,$3,'customer_order',$4,$5::jsonb)`, [u.companyId, u.sub, `MURASH_${action.toUpperCase()}`, orderId, JSON.stringify(details)]);

/** حالة متابعة المرش. close_agreed يُلغي المتبقي غير المسلّم بسبب ويغلق الطلبية؛ البضاعة المحجوزة تُفك بآلية الحجز الحالية وما صُنع يبقى بالمخزون. */
export async function murashAction(db: PoolClient, u: JwtPayload, orderId: string, a: { action: MurashAction; reason?: string; deliveryMode?: string; priority?: string; tolerancePct?: number | null }) {
  const o = (await db.query('SELECT * FROM customer_orders WHERE company_id=$1 AND id=$2 FOR UPDATE', [u.companyId, orderId])).rows[0];
  if (!o) return fail('الطلبية غير موجودة', 'NOT_FOUND');
  if (['draft', 'cancelled', 'completed'].includes(o.status)) fail('الطلبية ليست مفتوحة للمتابعة', 'CONFLICT');
  const reason = (a.reason ?? '').trim();
  const set = (state: string | null, reason: string | null) => db.query(
    `UPDATE customer_orders SET murash_state=$3,murash_reason=$4,murash_state_at=clock_timestamp(),murash_state_by=$5,updated_at=clock_timestamp() WHERE company_id=$1 AND id=$2`, [u.companyId, orderId, state, reason, u.sub]);
  if (a.action === 'accept') {
    if (o.murash_state && o.murash_state !== 'AWAITING_REVIEW') fail('الطلبية ليست بانتظار المراجعة', 'CONFLICT');
    await set('IN_FOLLOWUP', null);
    if (!o.follow_up_user_id) await db.query(`UPDATE customer_orders SET follow_up_user_id=$3,follow_up_user_name=(SELECT COALESCE(full_name,username) FROM users WHERE id=$3) WHERE company_id=$1 AND id=$2`, [u.companyId, orderId, u.sub]);
  } else if (a.action === 'hold') {
    if (!reason) fail('سبب التعليق إلزامي');
    if (o.murash_state === 'ON_HOLD') fail('الطلبية معلّقة أصلاً', 'CONFLICT');
    await set('ON_HOLD', reason);
  } else if (a.action === 'resume') {
    if (o.murash_state !== 'ON_HOLD') fail('الطلبية ليست معلّقة', 'CONFLICT');
    await set('IN_FOLLOWUP', null);
  } else if (a.action === 'meta') {
    if (a.deliveryMode && !['PARTIAL_OK', 'FULL_ONLY'].includes(a.deliveryMode)) fail('نمط التسليم غير صالح');
    if (a.priority && !['LOW', 'NORMAL', 'HIGH', 'URGENT'].includes(a.priority)) fail('أولوية غير صالحة');
    if (a.tolerancePct != null && (!Number.isFinite(a.tolerancePct) || a.tolerancePct < 0 || a.tolerancePct > 50)) fail('السماحية بين 0 و50%');
    await db.query(`UPDATE customer_orders SET delivery_mode=COALESCE($3,delivery_mode),order_priority=COALESCE($4,order_priority),tolerance_pct=CASE WHEN $6 THEN $7::numeric ELSE tolerance_pct END,updated_at=clock_timestamp(),updated_by_user_id=$5 WHERE company_id=$1 AND id=$2`,
      [u.companyId, orderId, a.deliveryMode ?? null, a.priority ?? null, u.sub, a.tolerancePct !== undefined, a.tolerancePct ?? null]);
  } else {
    if (!reason) fail('سبب الإغلاق باتفاق إلزامي');
    // المتبقي غير المسلّم يصبح «ملغى» بالبند (محفوظ بالسجل) ثم تُغلق الطلبية بآلية الحالة الحالية
    const lines = (await db.query(
      `SELECT l.id,(CASE WHEN l.unit_type='yard' THEN l.length*0.9144 ELSE l.length END)::float AS ordered,COALESCE(t.cancelled_qty,0)::float AS cancelled,
              COALESCE((SELECT SUM(${orderDeliveredSql('l','sil')})
                 FROM sales_invoice_lines sil JOIN sales_invoices si ON si.id=sil.invoice_id AND si.company_id=sil.company_id WHERE sil.company_id=l.company_id AND sil.customer_order_line_id=l.id AND si.document_status='CONFIRMED'),0)::float AS delivered
         FROM customer_order_lines l LEFT JOIN customer_order_line_tracking t ON t.line_id=l.id WHERE l.company_id=$1 AND l.order_id=$2`, [u.companyId, orderId])).rows;
    const draftInv = (await db.query(`SELECT 1 FROM sales_invoices WHERE company_id=$1 AND customer_order_id=$2 AND document_status='DRAFT' LIMIT 1`, [u.companyId, orderId])).rows.length;
    if (draftInv) fail('توجد مسودة فاتورة مرتبطة؛ اعتمدها أو احذفها أولاً', 'CONFLICT');
    let closed = 0;
    for (const l of lines) {
      const rem = Math.max(0, l.ordered - l.cancelled - l.delivered);
      if (rem <= 0.0005) continue;
      closed += rem;
      await db.query(`INSERT INTO customer_order_line_tracking(line_id,company_id,order_id,cancelled_qty,closed_remainder_reason,closed_remainder_by,closed_remainder_at,updated_by_user_id) VALUES($1,$2,$3,$4,$5,$6,clock_timestamp(),$6)
        ON CONFLICT (line_id) DO UPDATE SET cancelled_qty=customer_order_line_tracking.cancelled_qty+$4,closed_remainder_reason=$5,closed_remainder_by=$6,closed_remainder_at=clock_timestamp(),updated_at=clock_timestamp()`,
        [l.id, u.companyId, orderId, rem, reason, u.sub]);
      await db.query(`INSERT INTO customer_order_line_tracking_log(company_id,order_id,line_id,field,old_value,new_value,reason,user_id) VALUES($1,$2,$3,'closed_remainder',$4,$5,$6,$7)`,
        [u.companyId, orderId, l.id, String(l.cancelled), String(l.cancelled + rem), reason, u.sub]);
    }
    await set('CLOSED_AGREED', reason);
    await changeCustomerOrderStatus(db, u, orderId, 'completed', reason);
    await log(db, u, orderId, a.action, { closedQty: closed, reason });
    return { closedQty: closed };
  }
  await log(db, u, orderId, a.action, a);
  return {};
}

/** قائمة الطلبيات المفتوحة بحالة المرش والجاهزية المشتقة من الكميات (لا حالة مخزّنة للجاهزية). */
export async function murashOrders(db: PoolClient, u: JwtPayload, state?: string) {
  const rows = (await db.query(
    `SELECT o.id,o.order_no,o.order_date::text,o.status,o.murash_state,o.murash_reason,o.delivery_mode,o.order_priority,c.name AS customer_name,
            COALESCE(o.follow_up_user_name,o.follow_up_employee_name) AS follow_up_name,
            (SELECT COUNT(*)::int FROM customer_order_lines l WHERE l.order_id=o.id) AS lines
       FROM customer_orders o JOIN customers c ON c.id=o.customer_id
      WHERE o.company_id=$1 AND o.status NOT IN ('draft','cancelled','completed') AND ($2::text IS NULL OR o.murash_state=$2)
      ORDER BY o.order_date DESC LIMIT 500`, [u.companyId, state ?? null])).rows;
  return rows;
}
