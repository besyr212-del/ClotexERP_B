import type { PoolClient } from 'pg';
import type { JwtPayload } from '../middleware/auth.js';
import { notifySample, usersWithAnyPermission } from './sampleFlowService.js';

const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };
export const REQUEST_KINDS = ['MANUFACTURE', 'FINISHING'] as const;
export const REQUEST_STATES = ['PENDING_TECH', 'SPEC_READY', 'IN_PROGRESS', 'DONE', 'CANCELLED'] as const;
const KIND_AR = { MANUFACTURE: 'طلب تصنيع', FINISHING: 'طلب تجهيز' } as const;
const OPEN = "('PENDING_TECH','SPEC_READY','IN_PROGRESS')";

/** إرسال طلب تصنيع/تجهيز من بند الطلبية للمكتب الفني. لا يشترط بطاقة مواصفات؛ طلب مفتوح واحد لكل (بند، نوع). */
export async function createLineRequest(db: PoolClient, u: JwtPayload, lineId: string, i: { kind: (typeof REQUEST_KINDS)[number]; qtyM: number; note?: string | null; finishingServices?: Array<{ service: string; notes?: string }> }) {
  if (!REQUEST_KINDS.includes(i.kind)) fail('نوع الطلب غير صالح');
  if (!Number.isFinite(i.qtyM) || i.qtyM <= 0) fail('الكمية يجب أن تكون رقماً موجباً');
  const l = (await db.query(`SELECT l.id,l.order_id,l.length,l.unit_type,l.material_name,l.color_name,o.order_no,o.status AS order_status,COALESCE(t.cancelled_qty,0)::float AS cancelled
      FROM customer_order_lines l JOIN customer_orders o ON o.id=l.order_id AND o.company_id=l.company_id LEFT JOIN customer_order_line_tracking t ON t.line_id=l.id
     WHERE l.company_id=$1 AND l.id=$2 FOR UPDATE OF l`, [u.companyId, lineId])).rows[0];
  if (!l) return fail('البند غير موجود', 'NOT_FOUND');
  if (['cancelled', 'completed'].includes(l.order_status)) fail('الطلبية مغلقة', 'CONFLICT');
  const orderedM = Number(l.length) * (l.unit_type === 'yard' ? 0.9144 : 1) - l.cancelled;
  if (i.qtyM > orderedM + 0.0005) fail('كمية الطلب تتجاوز الكمية المطلوبة للبند');
  for (const s of i.finishingServices ?? []) if (!s.service?.trim()) fail('خدمة تجهيز بلا اسم');
  const dup = (await db.query(`SELECT id FROM customer_order_line_requests WHERE line_id=$1 AND kind=$2 AND state IN ${OPEN}`, [lineId, i.kind])).rows[0];
  if (dup) return { id: dup.id as string, duplicate: true };
  const r = (await db.query(
    `INSERT INTO customer_order_line_requests(company_id,order_id,line_id,kind,qty_m,note,finishing_services,requested_by_user_id) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8) RETURNING id`,
    [u.companyId, l.order_id, lineId, i.kind, i.qtyM, i.note ?? null, JSON.stringify(i.finishingServices ?? []), u.sub])).rows[0];
  const recipients = await usersWithAnyPermission(db, u.companyId, ['samples.tech_approve']);
  await notifySample(db, u.companyId, { key: `order_request:${r.id}`, sampleId: l.order_id, kind: 'ORDER_REQUEST', source: 'order_request',
    title: `${KIND_AR[i.kind]} — طلبية ${l.order_no}`, detail: `${l.material_name ?? ''} ${l.color_name ?? ''} — ${i.qtyM} م${i.note ? ` — ${i.note}` : ''}`, href: '/samples/work/tech', userIds: recipients } as never);
  await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details) VALUES($1,$2,'ORDER_LINE_REQUEST','customer_order',$3,$4::jsonb)`,
    [u.companyId, u.sub, l.order_id, JSON.stringify({ lineId, requestId: r.id, kind: i.kind, qtyM: i.qtyM })]);
  return { id: r.id as string, duplicate: false };
}

const SEL = `SELECT r.id,r.order_id AS "orderId",r.line_id AS "lineId",r.kind,r.qty_m::float AS "qtyM",r.state,r.note,r.finishing_services AS "finishingServices",r.spec_card_id AS "specCardId",r.tech_note AS "techNote",
    r.created_at::text AS "createdAt",o.order_no AS "orderNo",l.material_name AS "materialName",l.color_name AS "colorName",COALESCE(c.name,'') AS "customerName",us.full_name AS "requestedBy"
  FROM customer_order_line_requests r JOIN customer_orders o ON o.id=r.order_id JOIN customer_order_lines l ON l.id=r.line_id LEFT JOIN customers c ON c.id=o.customer_id LEFT JOIN users us ON us.id=r.requested_by_user_id`;

export async function listLineRequests(db: PoolClient, companyId: string, lineId: string) {
  return (await db.query(`${SEL} WHERE r.company_id=$1 AND r.line_id=$2 ORDER BY r.created_at DESC`, [companyId, lineId])).rows;
}
/** طابور المكتب الفني: الطلبات المفتوحة بلا بيانات مالية. */
export async function techRequestQueue(db: PoolClient, companyId: string) {
  return (await db.query(`${SEL} WHERE r.company_id=$1 AND r.state IN ${OPEN} ORDER BY r.created_at`, [companyId])).rows;
}

/** المكتب الفني يحدد المواصفات: بطاقة معتمدة أو ملاحظات فنية، فتصبح الحالة «المواصفات جاهزة». */
export async function setRequestSpec(db: PoolClient, u: JwtPayload, requestId: string, i: { specCardId?: string | null; techNote?: string | null }) {
  const r = (await db.query('SELECT * FROM customer_order_line_requests WHERE company_id=$1 AND id=$2 FOR UPDATE', [u.companyId, requestId])).rows[0];
  if (!r) return fail('الطلب غير موجود', 'NOT_FOUND');
  if (!['PENDING_TECH', 'SPEC_READY'].includes(r.state)) fail('الطلب ليس بانتظار المواصفات', 'CONFLICT');
  if (!i.specCardId && !i.techNote?.trim()) fail('اختر بطاقة مواصفات أو اكتب المواصفات الفنية');
  if (i.specCardId && !(await db.query('SELECT 1 FROM spec_cards WHERE company_id=$1 AND id=$2', [u.companyId, i.specCardId])).rows.length) fail('بطاقة المواصفات غير موجودة');
  await db.query(`UPDATE customer_order_line_requests SET state='SPEC_READY',spec_card_id=$3,tech_note=$4,spec_by_user_id=$5,spec_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1 AND company_id=$2`,
    [requestId, u.companyId, i.specCardId ?? null, i.techNote ?? null, u.sub]);
  await db.query(`UPDATE app_notification_events SET resolved_at=clock_timestamp() WHERE company_id=$1 AND dedupe_key=$2 AND resolved_at IS NULL`, [u.companyId, `order_request:${requestId}`]);
  const staff = r.requested_by_user_id ? [r.requested_by_user_id as string] : [];
  await notifySample(db, u.companyId, { key: `order_request_spec:${requestId}`, sampleId: r.order_id, kind: 'ORDER_REQUEST_SPEC_READY', source: 'order_request', title: 'اكتملت المواصفات الفنية لطلبك', detail: i.techNote ?? '', href: '/orders', userIds: staff } as never);
  return { id: requestId, state: 'SPEC_READY' as const };
}

/** متابعة حالة الطلب (قيد التنفيذ / منجز / ملغى) بسبب مسجّل. لا تنتج مخزوناً ولا تعتبر الكمية جاهزة للتسليم. */
export async function setRequestState(db: PoolClient, u: JwtPayload, requestId: string, state: 'IN_PROGRESS' | 'DONE' | 'CANCELLED', reason?: string | null) {
  const r = (await db.query('SELECT state FROM customer_order_line_requests WHERE company_id=$1 AND id=$2 FOR UPDATE', [u.companyId, requestId])).rows[0];
  if (!r) return fail('الطلب غير موجود', 'NOT_FOUND');
  if (['DONE', 'CANCELLED'].includes(r.state)) fail('الطلب مغلق', 'CONFLICT');
  if (state === 'IN_PROGRESS' && r.state !== 'SPEC_READY') fail('لا يبدأ التنفيذ قبل اكتمال المواصفات الفنية', 'CONFLICT');
  if (state === 'CANCELLED' && !reason?.trim()) fail('سبب الإلغاء إلزامي');
  await db.query('UPDATE customer_order_line_requests SET state=$3,state_reason=$4,updated_at=clock_timestamp() WHERE id=$1 AND company_id=$2', [requestId, u.companyId, state, reason ?? null]);
  return { id: requestId, state };
}
