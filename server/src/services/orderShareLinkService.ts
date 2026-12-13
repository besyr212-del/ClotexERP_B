import { createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { JwtPayload } from '../middleware/auth.js';
import { listOrderLineTracking } from './customerOrderTrackingService.js';

const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };
const hash = (t: string) => createHash('sha256').update(t).digest('hex');
const MAX_DAYS = 30;

/** المعلومات التي يختار المنشئ إظهارها للعميل. غير المذكور يأخذ الافتراضي. أسعار التكلفة والهوامش والملاحظات الداخلية لا تُعرض أبداً. */
export const SHARE_FIELDS = ['customerName', 'orderNo', 'items', 'quantities', 'status', 'expectedDate', 'prices'] as const;
export type ShareFields = Record<(typeof SHARE_FIELDS)[number], boolean>;
const DEFAULT_FIELDS: ShareFields = { customerName: false, orderNo: true, items: true, quantities: true, status: true, expectedDate: true, prices: false };
export const normalizeShareFields = (raw: unknown): ShareFields => {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const out = { ...DEFAULT_FIELDS };
  for (const k of SHARE_FIELDS) if (typeof o[k] === 'boolean') out[k] = o[k] as boolean;
  return out;
};
const can = (u: JwtPayload, perm: string) => u.role === 'admin' || u.permissions.includes(perm);

/** ينشئ رابط مشاركة لحالة طلبية. الرمز يُعاد مرة واحدة فقط ولا يُخزَّن. */
export async function createShareLink(db: PoolClient, u: JwtPayload, orderId: string, days = 14, rawFields?: unknown) {
  const fields = normalizeShareFields(rawFields);
  if (fields.prices && !can(u, 'orders.price')) fail('لا تملك صلاحية إظهار الأسعار في الرابط', 'FORBIDDEN');
  if (fields.customerName && !can(u, 'customers.view')) fail('لا تملك صلاحية إظهار اسم العميل في الرابط', 'FORBIDDEN');
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) fail(`مدة الرابط من 1 إلى ${MAX_DAYS} يوماً`);
  const o = (await db.query('SELECT id,status FROM customer_orders WHERE company_id=$1 AND id=$2', [u.companyId, orderId])).rows[0];
  if (!o) return fail('الطلبية غير موجودة', 'NOT_FOUND');
  if (o.status === 'draft') fail('لا يُشارك مسودة طلبية', 'CONFLICT');
  const token = randomBytes(32).toString('base64url');
  const r = await db.query(`INSERT INTO order_share_links(company_id,order_id,token_hash,created_by_user_id,expires_at,visible_fields) VALUES($1,$2,$3,$4,now()+($5||' days')::interval,$6::jsonb) RETURNING id,expires_at`,
    [u.companyId, orderId, hash(token), u.sub, String(days), JSON.stringify(fields)]);
  await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details) VALUES($1,$2,'ORDER_SHARE_LINK_CREATED','customer_order',$3,$4::jsonb)`, [u.companyId, u.sub, orderId, JSON.stringify({ days, fields })]);
  return { id: r.rows[0].id as string, token, expiresAt: r.rows[0].expires_at as string };
}

export async function listShareLinks(db: PoolClient, u: JwtPayload, orderId: string) {
  return (await db.query(`SELECT id,created_at AS "createdAt",expires_at AS "expiresAt",revoked_at IS NOT NULL AS revoked,(expires_at<now()) AS expired,view_count AS "viewCount",last_viewed_at AS "lastViewedAt",visible_fields AS "fields"
      FROM order_share_links WHERE company_id=$1 AND order_id=$2 ORDER BY created_at DESC LIMIT 50`, [u.companyId, orderId])).rows;
}

export async function revokeShareLink(db: PoolClient, u: JwtPayload, id: string) {
  const r = await db.query(`UPDATE order_share_links SET revoked_at=now(),revoked_by_user_id=$3 WHERE company_id=$1 AND id=$2 AND revoked_at IS NULL RETURNING order_id`, [u.companyId, id, u.sub]);
  if (!r.rows.length) return fail('الرابط غير موجود أو أُلغي مسبقاً', 'NOT_FOUND');
  await db.query(`INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details) VALUES($1,$2,'ORDER_SHARE_LINK_REVOKED','customer_order',$3,'{}'::jsonb)`, [u.companyId, u.sub, r.rows[0].order_id]);
}

/** القراءة العامة: تُفلتر على الخادم حسب حقول الرابط. لا تكلفة ولا هوامش ولا ملاحظات داخلية ولا عملاء آخرين أبداً. null = رابط غير صالح/منتهٍ/ملغى. */
export async function publicOrderStatus(db: PoolClient, token: string) {
  if (!/^[A-Za-z0-9_-]{40,60}$/.test(token)) return null;
  const l = (await db.query(`UPDATE order_share_links SET view_count=view_count+1,last_viewed_at=now() WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>now() RETURNING company_id,order_id,expires_at,visible_fields`, [hash(token)])).rows[0];
  if (!l) return null;
  const f = normalizeShareFields(l.visible_fields);
  const sys = { sub: '00000000-0000-0000-0000-000000000000', companyId: l.company_id, username: 'public-share', role: 'viewer', permissions: [], isPlatformAdmin: false } as JwtPayload;
  const t = await listOrderLineTracking(db, sys, { orderId: l.order_id, includeClosed: true, limit: 200 });
  if (!t.rows.length) return null;
  const first = t.rows[0] as Record<string, unknown>;
  const prices = new Map<string, { price: number; currency: string }>();
  if (f.prices) {
    for (const r of (await db.query(`SELECT l.id,l.price::float AS price,o.currency_code AS currency FROM customer_order_lines l JOIN customer_orders o ON o.id=l.order_id AND o.company_id=l.company_id WHERE l.company_id=$1 AND l.order_id=$2`, [l.company_id, l.order_id])).rows) prices.set(r.id, { price: r.price, currency: r.currency });
  }
  let grand = 0; let currency: string | null = null;
  const lines = t.rows.map((r: Record<string, unknown>) => {
    const o: Record<string, unknown> = { unit: r.unit };
    if (f.items) Object.assign(o, { materialName: r.materialName, designCode: r.designCode, colorName: r.colorName, colorCode: r.colorCode });
    if (f.quantities) Object.assign(o, { ordered: Math.max(0, Number(r.ordered) - Number(r.cancelledQty ?? 0)), ready: r.reserved, delivered: r.delivered, remainingDelivery: r.remainingDelivery });
    if (f.status) o.stage = r.stage;
    if (f.expectedDate) Object.assign(o, { agreedDeliveryDate: r.agreedDeliveryDate, expectedReadyDate: r.expectedReadyDate });
    if (f.prices) {
      const p = prices.get(r.lineId as string);
      if (p) {
        // السعر للمتر: الإجمالي يُحسب فقط لبنود الأمتار/الياردات
        const total = ['meter', 'yard'].includes(String(r.unit)) ? Math.round(p.price * Number(r.ordered) * 100) / 100 : null;
        o.unitPrice = p.price; o.lineTotal = total; currency = p.currency; if (total != null) grand += total;
      }
    }
    return o;
  });
  const out: Record<string, unknown> = { orderDate: first.orderDate, expiresAt: l.expires_at, fields: f, lines };
  if (f.orderNo) out.orderNo = first.orderNo;
  if (f.customerName) out.customerName = (await db.query('SELECT c.name FROM customer_orders o JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id WHERE o.company_id=$1 AND o.id=$2', [l.company_id, l.order_id])).rows[0]?.name ?? null;
  if (f.prices) Object.assign(out, { currency, grandTotal: Math.round(grand * 100) / 100 });
  return out;
}
