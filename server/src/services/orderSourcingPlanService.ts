import type { PoolClient } from 'pg';
import type { JwtPayload } from '../middleware/auth.js';
import { lineExternalJobs, listOrderLineTracking, updateOrderLineTracking } from './customerOrderTrackingService.js';
import { summarizeFinishing } from './orderFinishingSummary.js';

const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };
const EPS = 0.0005;
export const SOURCE_METHODS = ['READY_STOCK', 'RAW_STOCK', 'MANUFACTURE', 'EXTERNAL_PURCHASE'] as const;
export type SourceMethod = (typeof SOURCE_METHODS)[number];
export const SOURCE_LABEL_AR: Record<SourceMethod, string> = {
  READY_STOCK: 'من المخزون الجاهز', RAW_STOCK: 'من المخزون الخام (يحتاج تجهيزاً)', MANUFACTURE: 'تصنيع جديد', EXTERNAL_PURCHASE: 'شراء خارجي',
};

export interface SourcePlanItem { method: SourceMethod; qty: number; expectedDate?: string | null; supplierId?: string | null; arrivalForm?: 'RAW' | 'READY' | null; note?: string | null }

/** كمية البند بالمتر (الياردة تُحوَّل) — نفس قاعدة متابعة الطلبيات. */
async function lineInfo(db: PoolClient, company: string, lineId: string) {
  const line = (await db.query(`SELECT l.id,l.order_id,l.unit_type,l.length,o.status AS order_status,COALESCE(t.cancelled_qty,0)::float AS cancelled
      FROM customer_order_lines l JOIN customer_orders o ON o.id=l.order_id AND o.company_id=l.company_id
      LEFT JOIN customer_order_line_tracking t ON t.line_id=l.id WHERE l.company_id=$1 AND l.id=$2`, [company, lineId])).rows[0];
  if (!line) return fail('البند غير موجود', 'NOT_FOUND');
  return { ...line, orderedM: Number(line.length) * (line.unit_type === 'yard' ? 0.9144 : 1) } as { id: string; order_id: string; order_status: string; cancelled: number; orderedM: number; unit_type: string };
}

export async function getSourcingPlan(db: PoolClient, company: string, lineId: string) {
  const info = await lineInfo(db, company, lineId);
  const rows = (await db.query(
    `SELECT s.method,s.planned_qty::float AS qty,s.expected_date::text AS "expectedDate",s.supplier_id AS "supplierId",su.name AS "supplierName",s.arrival_form AS "arrivalForm",s.note
       FROM customer_order_line_sources s LEFT JOIN suppliers su ON su.id=s.supplier_id WHERE s.company_id=$1 AND s.line_id=$2 ORDER BY s.method`, [company, lineId])).rows;
  const planned = rows.reduce((a, r) => a + Number(r.qty), 0);
  const target = Math.max(0, info.orderedM - info.cancelled);
  return { lineId, orderedM: info.orderedM, cancelledM: info.cancelled, planned: { total: planned, items: rows }, unplannedM: Math.max(0, Math.round((target - planned) * 1000) / 1000),
    note: 'الخطة مستهدفة وليست كميات جاهزة؛ الجاهزية الفعلية تعتمد على الاستلام والحجز.' };
}

/**
 * حفظ خطة تأمين البند (استبدال كامل للخطة). لا حجز ولا حركة مخزنية. تزامن الحقلين القديمين:
 * «من المخزون» = الجاهز، و«للتصنيع» = الخام + التصنيع + الشراء الخارجي (كلها كميات لم تصبح جاهزة بعد).
 */
export async function setSourcingPlan(db: PoolClient, user: JwtPayload, lineId: string, items: SourcePlanItem[], reason?: string) {
  const company = user.companyId;
  const info = await lineInfo(db, company, lineId);
  await db.query('SELECT id FROM customer_orders WHERE company_id=$1 AND id=$2 FOR UPDATE', [company, info.order_id]);
  if (['cancelled', 'completed'].includes(info.order_status)) fail('الطلبية مغلقة؛ أعد فتحها قبل تعديل خطة التأمين', 'CONFLICT');
  const seen = new Set<string>();
  for (const it of items) {
    if (!SOURCE_METHODS.includes(it.method)) fail('طريقة تأمين غير صالحة');
    if (seen.has(it.method)) fail('طريقة التأمين مكررة؛ اجمع كميتها في سطر واحد');
    seen.add(it.method);
    if (!Number.isFinite(it.qty) || it.qty <= 0) fail('كمية كل طريقة يجب أن تكون رقماً موجباً');
    if (it.expectedDate && !/^\d{4}-\d{2}-\d{2}$/.test(it.expectedDate)) fail('تاريخ غير صالح');
    if (it.method !== 'EXTERNAL_PURCHASE' && (it.supplierId || it.arrivalForm)) fail('المورد وشكل الوصول للشراء الخارجي فقط');
    if (it.supplierId && !(await db.query('SELECT 1 FROM suppliers WHERE company_id=$1 AND id=$2', [company, it.supplierId])).rows.length) fail('المورد غير موجود');
  }
  const total = items.reduce((a, x) => a + x.qty, 0);
  const target = info.orderedM - info.cancelled;
  if (total > target + EPS) fail('مجموع طرق التأمين يتجاوز الكمية المطلوبة للبند');
  const before = (await db.query('SELECT method,planned_qty::float AS qty FROM customer_order_line_sources WHERE company_id=$1 AND line_id=$2 ORDER BY method', [company, lineId])).rows;
  await db.query('DELETE FROM customer_order_line_sources WHERE company_id=$1 AND line_id=$2', [company, lineId]);
  for (const it of items) {
    await db.query(`INSERT INTO customer_order_line_sources(company_id,line_id,method,planned_qty,expected_date,supplier_id,arrival_form,note,created_by_user_id,updated_by_user_id)
        VALUES($1,$2,$3,$4,$5::date,$6,$7,$8,$9,$9)`, [company, lineId, it.method, it.qty, it.expectedDate ?? null, it.supplierId ?? null, it.arrivalForm ?? null, it.note ?? null, user.sub]);
  }
  const qtyOf = (m: SourceMethod) => items.find((x) => x.method === m)?.qty ?? 0;
  const stock = qtyOf('READY_STOCK'), manu = qtyOf('RAW_STOCK') + qtyOf('MANUFACTURE') + qtyOf('EXTERNAL_PURCHASE');
  await updateOrderLineTracking(db, user, lineId, { stockQty: stock, manufactureQty: manu, reason });
  await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details) VALUES($1,$2,'ORDER_SOURCING_PLAN','customer_order',$3,$4::jsonb)`,
    [company, user.sub, info.order_id, JSON.stringify({ lineId, before, after: items.map((x) => ({ method: x.method, qty: x.qty })), reason: reason ?? null })]);
  return getSourcingPlan(db, company, lineId);
}

/** مسار «يحتاج تجهيز» للبند: الخام المرسل للمصنعية الخارجية مقابل الجاهز المستلم والفرق الفعلي والمتبقي للتأمين. */
export async function getLineFinishing(db: PoolClient, user: JwtPayload, lineId: string) {
  const info = await lineInfo(db, user.companyId, lineId);
  const jobs = await lineExternalJobs(db, user, lineId);
  const plan = await getSourcingPlan(db, user.companyId, lineId);
  const row = (await listOrderLineTracking(db, { ...user, role: 'admin' } as JwtPayload, { includeClosed: true, limit: 1000 })).rows.find((r) => r.lineId === lineId);
  const summary = summarizeFinishing(jobs.rows as Array<{ lineStatus: string; sentM: number | null; receivedM: number | null }>, {
    plannedRawM: plan.planned.items.find((x) => x.method === 'RAW_STOCK')?.qty ?? 0, targetM: Math.max(0, info.orderedM - info.cancelled),
    reservedM: Number(row?.reserved ?? 0), deliveredM: Number(row?.delivered ?? 0) });
  return { lineId, summary, jobs: jobs.rows };
}
