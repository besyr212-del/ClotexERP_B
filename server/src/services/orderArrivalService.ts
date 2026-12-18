import { orderKgSql, orderMetersSql } from '../utils/saleUnit.js';
import type { PoolClient } from 'pg';
import type { JwtPayload } from '../middleware/auth.js';
import { listOrderLineTracking } from './customerOrderTrackingService.js';

const EPS = 0.0005;
const PRIORITY_RANK: Record<string, number> = { URGENT: 0, HIGH: 1, NORMAL: 2, LOW: 3 };

export interface ArrivalLine {
  lineId: string; orderId: string; orderNo: string; customerName: string; orderDate: string; agreedDeliveryDate: string | null; priority: string;
  remainingSupply: number; suggested: number;
}
export interface ArrivalGroup {
  key: string; materialName: string; designCode: string; colorCode: string; colorName: string; unit: 'meter' | 'kg';
  availableQty: number; availableRolls: number; newRolls: number; newQty: number; needQty: number; lines: ArrivalLine[];
}

/**
 * وصول بضاعة مطابقة لطلبيات مفتوحة: مطابقة بالأكواد (دسان/كود لون) وليس بالاسم وحده إلا حين تغيب الأكواد والاسم فريد.
 * التوزيع المقترح: العاجل ثم موعد التسليم ثم أقدمية الطلبية. اقتراح فقط — لا حجز ولا تخصيص تلقائي.
 */
export async function orderArrivals(db: PoolClient, companyId: string, sinceDays = 7): Promise<ArrivalGroup[]> {
  const sys = { companyId, role: 'admin', permissions: [], sub: '' } as unknown as JwtPayload;
  const open = (await listOrderLineTracking(db, sys, { limit: 1000 })).rows
    .filter((r) => (r.remainingSupply as number) > EPS && !(r.awaitingSample));
  const groups = new Map<string, ArrivalGroup>();
  for (const r of open) {
    const code = String(r.designCode ?? ''); const key = [r.unit, code, r.materialName, r.colorCode, r.colorName].join('|').toLowerCase();
    let g = groups.get(key);
    if (!g) {
      g = { key, materialName: String(r.materialName), designCode: code, colorCode: String(r.colorCode), colorName: String(r.colorName), unit: r.unit as 'meter' | 'kg',
        availableQty: 0, availableRolls: 0, newRolls: 0, newQty: 0, needQty: 0, lines: [] };
      groups.set(key, g);
    }
    g.needQty += r.remainingSupply as number;
    g.lines.push({ lineId: String(r.lineId), orderId: String(r.orderId), orderNo: String(r.orderNo), customerName: String(r.customerName), orderDate: String(r.orderDate),
      agreedDeliveryDate: (r.agreedDeliveryDate as string | null) ?? null, priority: String(r.priority), remainingSupply: r.remainingSupply as number, suggested: 0 });
  }
  const out: ArrivalGroup[] = [];
  for (const g of groups.values()) {
    const code = g.designCode;
    const rows = (await db.query(
      `SELECT COALESCE(SUM(q),0)::float AS qty, COUNT(*)::int AS rolls,
              COALESCE(SUM(q) FILTER (WHERE created_at >= now() - ($7::int * interval '1 day')),0)::float AS new_qty,
              COUNT(*) FILTER (WHERE created_at >= now() - ($7::int * interval '1 day'))::int AS new_rolls
         FROM (SELECT r.created_at,
                 CASE WHEN $2='kg' THEN (${orderKgSql('r')})
                      ELSE (${orderMetersSql('r')}) END AS q
                 FROM fabric_rolls r JOIN fabric_items f ON f.company_id=r.company_id AND f.id=r.item_id
                 JOIN warehouses w ON w.company_id=r.company_id AND w.id=r.warehouse_id
                 LEFT JOIN fabric_colors c ON c.id=r.color_id AND c.company_id=r.company_id
                WHERE r.company_id=$1 AND r.status='AVAILABLE' AND r.length_m>0 AND w.fabric_stage='FINISHED'
                  AND NOT EXISTS(SELECT 1 FROM inventory_roll_reservations ir WHERE ir.company_id=r.company_id AND ir.roll_id=r.id AND ir.released_at IS NULL)
                  AND NOT EXISTS(SELECT 1 FROM external_job_return_lines x WHERE x.company_id=r.company_id AND x.result_roll_id=r.id AND x.defective AND x.resolution IS NULL)
                  AND NOT EXISTS(SELECT 1 FROM external_job_lines e WHERE e.company_id=r.company_id AND e.roll_id=r.id AND e.line_status='SENT')
                  AND ((NULLIF($3,'') IS NOT NULL AND f.internal_code=$3)
                    OR (NULLIF($3,'') IS NULL AND f.name=$4 AND (SELECT COUNT(*) FROM fabric_items fi WHERE fi.company_id=$1 AND fi.name=$4)=1))
                  AND ((NULLIF($5,'') IS NOT NULL AND c.color_code=$5) OR (NULLIF($5,'') IS NULL AND NULLIF($6,'') IS NOT NULL AND c.name_ar=$6)
                    OR (NULLIF($5,'') IS NULL AND NULLIF($6,'') IS NULL AND r.color_id IS NULL))) x
`,
      [companyId, g.unit, code, g.materialName, g.colorCode, g.colorName, sinceDays])).rows[0];
    if (!(rows.qty > EPS)) continue;
    g.availableQty = rows.qty; g.availableRolls = rows.rolls; g.newQty = rows.new_qty; g.newRolls = rows.new_rolls;
    let left = g.availableQty;
    g.lines.sort((a, b) => (PRIORITY_RANK[a.priority] ?? 2) - (PRIORITY_RANK[b.priority] ?? 2)
      || (a.agreedDeliveryDate ?? '9999').localeCompare(b.agreedDeliveryDate ?? '9999') || a.orderDate.localeCompare(b.orderDate));
    for (const l of g.lines) { const s = Math.min(l.remainingSupply, left); l.suggested = Math.round(s * 1000) / 1000; left -= s; }
    out.push(g);
  }
  return out.sort((a, b) => b.newQty - a.newQty || b.availableQty - a.availableQty);
}
