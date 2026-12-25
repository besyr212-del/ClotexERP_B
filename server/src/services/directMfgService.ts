import type { PoolClient } from 'pg';
import type { JwtPayload } from '../middleware/auth.js';
import { notifySample, usersWithAnyPermission } from './sampleFlowService.js';

/**
 * التصنيع المباشر لخامة جديدة بلا عينة/كارتيلة/كود سابق: متابعة إدارية فقط.
 * لا ينشئ أوامر إنتاج ولا يخصم خيوطاً ولا يُنشئ حركات مخزنية أو مالية من أي حالة.
 */
const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };

export const ALL_STAGES = ['AWAITING_TECH', 'AWAITING_MFG', 'WEAVING', 'AWAITING_FINISHING', 'FINISHING', 'AWAITING_QC_RECEIPT', 'READY_IN_STOCK'] as const;
export const STATUS_AR: Record<string, string> = {
  AWAITING_TECH: 'بانتظار الدراسة الفنية', AWAITING_MFG: 'بانتظار التصنيع', WEAVING: 'قيد الحياكة', AWAITING_FINISHING: 'بانتظار التجهيز', FINISHING: 'قيد التجهيز',
  AWAITING_QC_RECEIPT: 'بانتظار الفحص والاستلام', READY_IN_STOCK: 'جاهزة في المخزون', ON_HOLD: 'معلّقة', CANCELLED: 'ملغاة', RETURNED_FOR_EDIT: 'أُعيدت للتعديل',
};
const CLOSED = ['READY_IN_STOCK', 'CANCELLED'];
const has = (u: JwtPayload, c: string) => u.role === 'admin' || u.permissions.includes(c);
export const dm = {
  view: (u: JwtPayload) => ['directmfg.view', 'directmfg.register', 'directmfg.tech', 'directmfg.progress', 'directmfg.receive', 'directmfg.manage'].some((c) => has(u, c)),
  register: (u: JwtPayload) => has(u, 'directmfg.register'), tech: (u: JwtPayload) => has(u, 'directmfg.tech'), progress: (u: JwtPayload) => has(u, 'directmfg.progress'),
  receive: (u: JwtPayload) => has(u, 'directmfg.receive'), manage: (u: JwtPayload) => has(u, 'directmfg.manage'),
};

export interface DmInput {
  customerId?: string | null; prospectName?: string | null; materialName: string; description?: string | null; spec?: Record<string, unknown>;
  totalQty: number; unitType?: 'meter' | 'yard' | 'kg'; colors?: Array<{ name: string; code?: string; qty: number }>;
  needsTech?: boolean; needsFinishing?: boolean; route?: string[]; priority?: string; expectedReadyDate?: string | null; deliveryDate?: string | null; notes?: string | null;
  salesUserId?: string | null; techUserId?: string | null; mfgUserId?: string | null; sampleId?: string | null; customerOrderId?: string | null; customerOrderLineId?: string | null; fabricItemId?: string | null;
}

const ev = (db: PoolClient, u: JwtPayload, id: string, type: string, note?: string | null, details: unknown = {}, from?: string, to?: string) =>
  db.query(`INSERT INTO direct_mfg_events(company_id,order_id,event_type,from_status,to_status,note,details,user_id) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8)`, [u.companyId, id, type, from ?? null, to ?? null, note ?? null, JSON.stringify(details), u.sub]);

export function buildRoute(i: { needsTech?: boolean; needsFinishing?: boolean; route?: string[] }): string[] {
  if (i.route?.length) {
    const idx = i.route.map((x) => ALL_STAGES.indexOf(x as never));
    if (idx.some((x) => x < 0) || idx.some((x, k) => k > 0 && x <= idx[k - 1])) fail('مسار غير صالح: مراحل معروفة بالترتيب بلا تكرار');
    if (i.route[i.route.length - 1] !== 'READY_IN_STOCK') fail('يجب أن ينتهي المسار بـ «جاهزة في المخزون»');
    return i.route;
  }
  return [...(i.needsTech ? ['AWAITING_TECH'] : []), 'AWAITING_MFG', 'WEAVING', ...(i.needsFinishing ? ['AWAITING_FINISHING', 'FINISHING'] : []), 'AWAITING_QC_RECEIPT', 'READY_IN_STOCK'];
}

async function recipients(db: PoolClient, companyId: string, status: string, o: { sales_user_id?: string | null; created_by_user_id: string; tech_user_id?: string | null; mfg_user_id?: string | null }) {
  const by = (c: string[]) => usersWithAnyPermission(db, companyId, c);
  if (status === 'AWAITING_TECH') return o.tech_user_id ? [o.tech_user_id] : by(['directmfg.tech']);
  if (['AWAITING_MFG', 'WEAVING', 'AWAITING_FINISHING', 'FINISHING'].includes(status)) return o.mfg_user_id ? [o.mfg_user_id] : by(['directmfg.progress']);
  if (status === 'AWAITING_QC_RECEIPT') return by(['directmfg.receive']);
  if (status === 'READY_IN_STOCK') return [o.sales_user_id ?? o.created_by_user_id];
  if (status === 'RETURNED_FOR_EDIT') return [o.sales_user_id ?? o.created_by_user_id];
  if (status === 'ON_HOLD' || status === 'CANCELLED') return by(['directmfg.manage']);
  return [];
}
async function notify(db: PoolClient, companyId: string, o: any, kind: string, title: string, eventKey: string) {
  const to = await recipients(db, companyId, o.status, o);
  await notifySample(db, companyId, { source: 'direct_mfg', key: `dm:${kind}:${o.id}:${eventKey}`, sampleId: o.id, kind, title: `${title} — ${o.order_no}`, detail: `${o.material_name} · ${STATUS_AR[o.status] ?? o.status}`, href: `/samples/work/direct?id=${o.id}`, userIds: to });
}

async function checkRefs(db: PoolClient, u: JwtPayload, i: DmInput) {
  const chk = async (table: string, id?: string | null) => { if (id && !(await db.query(`SELECT 1 FROM ${table} WHERE id=$1 AND company_id=$2`, [id, u.companyId])).rows.length) fail('مرجع غير صالح'); };
  await chk('customers', i.customerId); await chk('sample_requests', i.sampleId); await chk('customer_orders', i.customerOrderId); await chk('customer_order_lines', i.customerOrderLineId); await chk('fabric_items', i.fabricItemId);
}

export async function createDm(db: PoolClient, u: JwtPayload, i: DmInput) {
  if (!dm.register(u)) fail('لا تملك صلاحية تسجيل طلبيات التصنيع المباشر', 'FORBIDDEN');
  if (!i.materialName?.trim()) fail('اسم الخامة مطلوب');
  if (!i.customerId && !i.prospectName?.trim()) fail('حدد العميل أو اسم العميل المحتمل');
  if (!(i.totalQty > 0)) fail('الكمية الإجمالية يجب أن تكون أكبر من صفر');
  const colors = (i.colors ?? []).filter((c) => c.name?.trim());
  if (colors.some((c) => !(c.qty > 0))) fail('كمية كل لون يجب أن تكون أكبر من صفر');
  if (colors.reduce((a, c) => a + c.qty, 0) > i.totalQty + 1e-9) fail('مجموع كميات الألوان يتجاوز الكمية الإجمالية');
  await checkRefs(db, u, i);
  const route = buildRoute(i);
  await db.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext('DM_SEQ'))`, [u.companyId]);
  const seq = Number((await db.query('SELECT COALESCE(MAX(seq),0)+1 AS n FROM direct_mfg_orders WHERE company_id=$1', [u.companyId])).rows[0].n);
  const orderNo = `DM-${String(seq).padStart(5, '0')}`;
  const row = (await db.query(
    `INSERT INTO direct_mfg_orders(company_id,seq,order_no,customer_id,prospect_name,material_name,description,spec,total_qty,unit_type,colors,route,status,priority,expected_ready_date,delivery_date,sales_user_id,tech_user_id,mfg_user_id,sample_id,customer_order_id,customer_order_line_id,fabric_item_id,notes,created_by_user_id)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11::jsonb,$12,$13,$14,$15::date,$16::date,$17,$18,$19,$20,$21,$22,$23,$24,$25) RETURNING *`,
    [u.companyId, seq, orderNo, i.customerId ?? null, i.prospectName?.trim() || null, i.materialName.trim(), i.description ?? null, JSON.stringify(i.spec ?? {}), i.totalQty, i.unitType ?? 'meter', JSON.stringify(colors), route, route[0],
      i.priority ?? 'NORMAL', i.expectedReadyDate ?? null, i.deliveryDate ?? null, i.salesUserId ?? u.sub, i.techUserId ?? null, i.mfgUserId ?? null, i.sampleId ?? null, i.customerOrderId ?? null, i.customerOrderLineId ?? null, i.fabricItemId ?? null, i.notes ?? null, u.sub])).rows[0];
  await ev(db, u, row.id, 'CREATED', null, { route, totalQty: i.totalQty }, undefined, route[0]);
  await notify(db, u.companyId, row, 'DM_NEW', 'طلبية تصنيع مباشر جديدة', 'created');
  return { id: row.id as string, orderNo };
}

const lock = async (db: PoolClient, u: JwtPayload, id: string) => {
  const o = (await db.query('SELECT * FROM direct_mfg_orders WHERE id=$1 AND company_id=$2 FOR UPDATE', [id, u.companyId])).rows[0];
  if (!o) return fail('الطلبية غير موجودة', 'NOT_FOUND');
  return o;
};
const setStatus = async (db: PoolClient, u: JwtPayload, o: any, to: string, type: string, note?: string | null, extra: Record<string, unknown> = {}) => {
  const from = o.status;
  await db.query(`UPDATE direct_mfg_orders SET status=$2,status_reason=$3,updated_at=clock_timestamp() WHERE id=$1`, [o.id, to, note ?? null]);
  o.status = to;
  await ev(db, u, o.id, type, note, extra, from, to);
};

/** من يملك الانتقال من المرحلة الحالية: الفني للدراسة، التنفيذ للتصنيع والتجهيز، المخزن للاستلام، والمدير لكل شيء. */
const canMoveFrom = (u: JwtPayload, status: string) => dm.manage(u) || (status === 'AWAITING_TECH' ? dm.tech(u) : status === 'AWAITING_QC_RECEIPT' ? dm.receive(u) : dm.progress(u));

/** التقدم للمرحلة التالية في مسار هذه الطلبية. الضغط المتكرر لا يقفز مرحلتين (يتطلب المرحلة المتوقعة). */
export async function advanceDm(db: PoolClient, u: JwtPayload, id: string, expectedFrom: string, note?: string | null) {
  const o = await lock(db, u, id);
  if (o.status !== expectedFrom) return { duplicate: true, status: o.status };
  if (CLOSED.includes(o.status) || ['ON_HOLD', 'RETURNED_FOR_EDIT'].includes(o.status)) fail('الطلبية متوقفة أو مغلقة؛ استأنفها أو أعد إرسالها أولاً', 'CONFLICT');
  if (!canMoveFrom(u, o.status)) fail('لا تملك صلاحية نقل الطلبية من هذه المرحلة', 'FORBIDDEN');
  const route: string[] = o.route; const i = route.indexOf(o.status);
  if (i < 0 || i >= route.length - 1) fail('لا مرحلة تالية', 'CONFLICT');
  const to = route[i + 1];
  if (o.status === 'AWAITING_TECH' && !Object.values(o.spec ?? {}).some((v) => v !== null && v !== undefined && String(v).trim() !== '')) fail('حدد المواصفات الفنية أولاً', 'CONFLICT');
  if (to === 'READY_IN_STOCK' && !(dm.receive(u) || dm.manage(u))) fail('تأكيد الاستلام الفعلي صلاحية المخزن', 'FORBIDDEN');
  await setStatus(db, u, o, to, 'ADVANCED', note);
  if (to === 'READY_IN_STOCK') await db.query('UPDATE direct_mfg_orders SET receipt_confirmed_at=clock_timestamp(), receipt_confirmed_by=$2 WHERE id=$1', [id, u.sub]);
  await notify(db, u.companyId, o, to === 'READY_IN_STOCK' ? 'DM_READY' : 'DM_STAGE', to === 'READY_IN_STOCK' ? 'جاهزة في المخزون' : 'مرحلة جديدة', `${expectedFrom}>${to}`);
  return { duplicate: false, status: to };
}

export async function setSpec(db: PoolClient, u: JwtPayload, id: string, p: { spec?: Record<string, unknown>; description?: string | null }) {
  const o = await lock(db, u, id);
  if (!(dm.tech(u) || dm.manage(u) || (dm.register(u) && o.status === 'RETURNED_FOR_EDIT'))) fail('لا تملك صلاحية تحديد المواصفات', 'FORBIDDEN');
  if (CLOSED.includes(o.status)) fail('الطلبية مغلقة', 'CONFLICT');
  await db.query('UPDATE direct_mfg_orders SET spec=$2::jsonb, description=COALESCE($3,description), updated_at=clock_timestamp() WHERE id=$1', [id, JSON.stringify(p.spec ?? o.spec), p.description ?? null]);
  await ev(db, u, id, 'SPEC_UPDATED', null, { old: o.spec, new: p.spec });
}

export async function setProgress(db: PoolClient, u: JwtPayload, id: string, p: { expectedReadyDate?: string | null; mfgUserId?: string | null; note?: string | null }) {
  const o = await lock(db, u, id);
  if (!(dm.progress(u) || dm.manage(u))) fail('لا تملك صلاحية تحديث الجاهزية المتوقعة', 'FORBIDDEN');
  if (CLOSED.includes(o.status)) fail('الطلبية مغلقة', 'CONFLICT');
  await db.query('UPDATE direct_mfg_orders SET expected_ready_date=COALESCE($2::date,expected_ready_date), mfg_user_id=COALESCE($3,mfg_user_id), updated_at=clock_timestamp() WHERE id=$1', [id, p.expectedReadyDate ?? null, p.mfgUserId ?? null]);
  await ev(db, u, id, 'PROGRESS_UPDATED', p.note, { expectedReadyDate: p.expectedReadyDate, old: o.expected_ready_date });
}

export async function holdDm(db: PoolClient, u: JwtPayload, id: string, reason: string) {
  if (!reason?.trim()) fail('سبب التعليق إلزامي');
  const o = await lock(db, u, id);
  if (o.status === 'ON_HOLD') return { duplicate: true };
  if (CLOSED.includes(o.status) || o.status === 'RETURNED_FOR_EDIT') fail('لا يمكن تعليق هذه الحالة', 'CONFLICT');
  if (!(dm.manage(u) || dm.register(u) || dm.progress(u))) fail('لا تملك صلاحية التعليق', 'FORBIDDEN');
  await db.query('UPDATE direct_mfg_orders SET resume_status=$2 WHERE id=$1', [id, o.status]);
  await setStatus(db, u, o, 'ON_HOLD', 'HELD', reason.trim());
  await notify(db, u.companyId, o, 'DM_HOLD', 'تعليق طلبية تصنيع', `hold:${Date.now()}`);
  return { duplicate: false };
}
export async function resumeDm(db: PoolClient, u: JwtPayload, id: string) {
  const o = await lock(db, u, id);
  if (o.status !== 'ON_HOLD') return { duplicate: true };
  if (!(dm.manage(u) || dm.register(u) || dm.progress(u))) fail('لا تملك صلاحية الاستئناف', 'FORBIDDEN');
  await setStatus(db, u, o, o.resume_status ?? o.route[0], 'RESUMED');
  return { duplicate: false };
}
export async function cancelDm(db: PoolClient, u: JwtPayload, id: string, reason: string) {
  if (!reason?.trim()) fail('سبب الإلغاء إلزامي');
  const o = await lock(db, u, id);
  if (o.status === 'CANCELLED') return { duplicate: true };
  if (o.status === 'READY_IN_STOCK') fail('الطلبية جاهزة في المخزون ولا تُلغى', 'CONFLICT');
  if (!(dm.manage(u) || (dm.register(u) && (o.created_by_user_id === u.sub || o.sales_user_id === u.sub)))) fail('لا تملك صلاحية الإلغاء', 'FORBIDDEN');
  await setStatus(db, u, o, 'CANCELLED', 'CANCELLED', reason.trim());
  await notify(db, u.companyId, o, 'DM_CANCELLED', 'إلغاء طلبية تصنيع', 'cancel');
  return { duplicate: false };
}
export async function returnDm(db: PoolClient, u: JwtPayload, id: string, reason: string) {
  if (!reason?.trim()) fail('سبب الإرجاع للتعديل إلزامي');
  const o = await lock(db, u, id);
  if (o.status === 'RETURNED_FOR_EDIT') return { duplicate: true };
  if (CLOSED.includes(o.status) || o.status === 'ON_HOLD') fail('لا يمكن الإرجاع من هذه الحالة', 'CONFLICT');
  if (!canMoveFrom(u, o.status)) fail('لا تملك صلاحية الإرجاع', 'FORBIDDEN');
  await db.query('UPDATE direct_mfg_orders SET resume_status=$2 WHERE id=$1', [id, o.status]);
  await setStatus(db, u, o, 'RETURNED_FOR_EDIT', 'RETURNED', reason.trim());
  await notify(db, u.companyId, o, 'DM_RETURNED', 'إرجاع طلبية للتعديل', `ret:${Date.now()}`);
  return { duplicate: false };
}
/** إعادة الإرسال بعد التعديل (المبيعات/المرش). */
export async function resubmitDm(db: PoolClient, u: JwtPayload, id: string, p: { description?: string | null; spec?: Record<string, unknown>; totalQty?: number; colors?: Array<{ name: string; code?: string; qty: number }>; notes?: string | null }) {
  const o = await lock(db, u, id);
  if (o.status !== 'RETURNED_FOR_EDIT') return { duplicate: true };
  if (!(dm.manage(u) || (dm.register(u) && (o.created_by_user_id === u.sub || o.sales_user_id === u.sub)))) fail('لا تملك صلاحية إعادة الإرسال', 'FORBIDDEN');
  const total = p.totalQty ?? Number(o.total_qty); const colors = p.colors ?? o.colors;
  if (!(total > 0)) fail('الكمية الإجمالية يجب أن تكون أكبر من صفر');
  if ((colors as Array<{ qty: number }>).reduce((a, c) => a + Number(c.qty), 0) > total + 1e-9) fail('مجموع كميات الألوان يتجاوز الكمية الإجمالية');
  await db.query(`UPDATE direct_mfg_orders SET total_qty=$2, colors=$3::jsonb, spec=COALESCE($4::jsonb,spec), description=COALESCE($5,description), notes=COALESCE($6,notes), updated_at=clock_timestamp() WHERE id=$1`,
    [id, total, JSON.stringify(colors), p.spec ? JSON.stringify(p.spec) : null, p.description ?? null, p.notes ?? null]);
  await setStatus(db, u, o, o.resume_status ?? o.route[0], 'RESUBMITTED', 'أُعيد الإرسال بعد التعديل');
  await notify(db, u.companyId, o, 'DM_STAGE', 'أُعيد إرسال طلبية بعد التعديل', `resub:${Date.now()}`);
  return { duplicate: false };
}
export async function reassignDm(db: PoolClient, u: JwtPayload, id: string, p: { salesUserId?: string | null; techUserId?: string | null; mfgUserId?: string | null }, reason: string) {
  if (!reason?.trim()) fail('سبب إعادة التعيين إلزامي');
  if (!dm.manage(u)) fail('إعادة التعيين للمدير العام', 'FORBIDDEN');
  const o = await lock(db, u, id);
  for (const k of ['salesUserId', 'techUserId', 'mfgUserId'] as const) if (p[k] && !(await db.query('SELECT 1 FROM users WHERE id=$1 AND company_id=$2 AND is_active', [p[k], u.companyId])).rows.length) fail('مستخدم غير صالح');
  await db.query(`UPDATE direct_mfg_orders SET sales_user_id=COALESCE($2,sales_user_id),tech_user_id=COALESCE($3,tech_user_id),mfg_user_id=COALESCE($4,mfg_user_id),updated_at=clock_timestamp() WHERE id=$1`, [id, p.salesUserId ?? null, p.techUserId ?? null, p.mfgUserId ?? null]);
  await ev(db, u, id, 'REASSIGNED', reason.trim(), { old: { sales: o.sales_user_id, tech: o.tech_user_id, mfg: o.mfg_user_id }, new: p });
}

export interface DmFilter { status?: string; q?: string; mine?: boolean; overdue?: boolean; customerId?: string; limit?: number; offset?: number }
export async function listDm(db: PoolClient, u: JwtPayload, f: DmFilter) {
  if (!dm.view(u)) fail('لا تملك صلاحية عرض التصنيع المباشر', 'FORBIDDEN');
  const p: unknown[] = [u.companyId]; const w = ['o.company_id=$1'];
  if (f.status) { p.push(f.status); w.push(`o.status=$${p.length}`); }
  if (f.customerId) { p.push(f.customerId); w.push(`o.customer_id=$${p.length}`); }
  if (f.mine) { p.push(u.sub); w.push(`(o.sales_user_id=$${p.length} OR o.tech_user_id=$${p.length} OR o.mfg_user_id=$${p.length} OR o.created_by_user_id=$${p.length})`); }
  if (f.overdue) w.push(`o.expected_ready_date < current_date AND o.status NOT IN ('READY_IN_STOCK','CANCELLED')`);
  if (f.q?.trim()) { p.push(`%${f.q.trim().replace(/[%_]/g, '')}%`); w.push(`(o.order_no ILIKE $${p.length} OR o.material_name ILIKE $${p.length} OR COALESCE(c.name,o.prospect_name,'') ILIKE $${p.length})`); }
  const rows = (await db.query(
    `SELECT o.id,o.order_no AS "orderNo",o.material_name AS "materialName",COALESCE(c.name,o.prospect_name) AS customer,o.status,o.priority,o.total_qty::float AS "totalQty",o.unit_type AS "unitType",o.colors,
            o.expected_ready_date::text AS "expectedReadyDate",(o.expected_ready_date < current_date AND o.status NOT IN ('READY_IN_STOCK','CANCELLED')) AS overdue,o.status_reason AS "statusReason",o.route,o.created_at::text AS "createdAt"
       FROM direct_mfg_orders o LEFT JOIN customers c ON c.id=o.customer_id WHERE ${w.join(' AND ')} ORDER BY o.created_at DESC LIMIT ${Math.min(f.limit ?? 100, 500)} OFFSET ${f.offset ?? 0}`, p)).rows;
  return rows.map((r) => ({ ...r, ...qtySummary(r.totalQty, r.colors) }));
}
/** الكمية غير الموزعة = الإجمالي − مجموع الألوان (كمية غير مخصصة وليست لوناً). */
export const qtySummary = (total: number, colors: Array<{ qty: number }>) => {
  const distributed = (colors ?? []).reduce((a, c) => a + Number(c.qty || 0), 0);
  return { distributedQty: distributed, undistributedQty: Math.max(0, Math.round((Number(total) - distributed) * 1000) / 1000) };
};
export async function getDm(db: PoolClient, u: JwtPayload, id: string) {
  if (!dm.view(u)) fail('لا تملك صلاحية عرض التصنيع المباشر', 'FORBIDDEN');
  const o = (await db.query(`SELECT o.*,COALESCE(c.name,o.prospect_name) AS customer FROM direct_mfg_orders o LEFT JOIN customers c ON c.id=o.customer_id WHERE o.id=$1 AND o.company_id=$2`, [id, u.companyId])).rows[0];
  if (!o) return fail('الطلبية غير موجودة', 'NOT_FOUND');
  const events = (await db.query(`SELECT e.*,COALESCE(us.full_name,us.username) AS user_name FROM direct_mfg_events e LEFT JOIN users us ON us.id=e.user_id WHERE e.order_id=$1 ORDER BY e.created_at DESC`, [id])).rows;
  const totalQty = Number(o.total_qty ?? 0);
  return {
    order: {
      ...o,
      orderNo: o.order_no,
      materialName: o.material_name,
      totalQty,
      unitType: o.unit_type,
      expectedReadyDate: o.expected_ready_date ? String(o.expected_ready_date).slice(0, 10) : null,
      statusReason: o.status_reason,
      createdAt: o.created_at,
      ...qtySummary(totalQty, o.colors),
    },
    events,
    statusLabels: STATUS_AR,
  };
}

/** إشعارات التأخر: مرة لكل (طلبية + تاريخ الجاهزية المتوقع). */
export async function scanDmLate(db: PoolClient, u: JwtPayload) {
  const late = (await db.query(`SELECT * FROM direct_mfg_orders WHERE company_id=$1 AND expected_ready_date < current_date AND status NOT IN ('READY_IN_STOCK','CANCELLED') LIMIT 200`, [u.companyId])).rows;
  for (const o of late) {
    const to = [...(await usersWithAnyPermission(db, u.companyId, ['directmfg.manage'])), ...(o.sales_user_id ? [o.sales_user_id] : [])];
    await notifySample(db, u.companyId, { source: 'direct_mfg', key: `dm:late:${o.id}:${String(o.expected_ready_date).slice(0, 10)}`, sampleId: o.id, kind: 'DM_LATE', title: `تأخر طلبية تصنيع — ${o.order_no}`, detail: `${o.material_name} · ${STATUS_AR[o.status]}`, href: `/samples/work/direct?id=${o.id}`, userIds: to });
  }
}
export async function dmKpis(db: PoolClient, u: JwtPayload) {
  return (await db.query(`SELECT status, count(*)::int n FROM direct_mfg_orders WHERE company_id=$1 GROUP BY status`, [u.companyId])).rows;
}
