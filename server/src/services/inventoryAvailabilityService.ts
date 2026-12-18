import { orderKgSql, orderMetersSql } from '../utils/saleUnit.js';
import type { PoolClient, Pool } from 'pg';

/**
 * مصدر واحد للتوفر: «الفعلي» = أتواب في المستودع (AVAILABLE أو RESERVED وطول موجب)،
 * «المحجوز» = RESERVED (أيّاً كان مالك القفل)، «المتاح» = AVAILABLE ولا قفل نشط. المتر لتوب المتر، والكيلو لتوب الوزن (لا خلط).
 * تعكس هذه القاعدة الدالة العميلة summarizeRollAvailability في src/lib/inventory/rollAvailability.ts.
 */
export type AvailabilityFilters = {
  itemId?: string; colorId?: string; warehouseId?: string; barcode?: string; lot?: string;
  warehouseIds?: string[] | null; groupBy?: 'none' | 'item' | 'item_color' | 'item_color_lot';
};

const M = orderMetersSql('fr');
const KG = orderKgSql('fr');

export async function getAvailability(db: PoolClient | Pool, company: string, f: AvailabilityFilters) {
  const params: unknown[] = [company];
  const where = [`fr.company_id=$1`, `fr.status IN ('AVAILABLE','RESERVED')`, `fr.length_m>0`];
  const add = (v: unknown) => { params.push(v); return `$${params.length}`; };
  if (f.itemId) where.push(`fr.item_id=${add(f.itemId)}`);
  if (f.colorId) where.push(`fr.color_id=${add(f.colorId)}`);
  if (f.warehouseId) where.push(`fr.warehouse_id=${add(f.warehouseId)}`);
  if (f.warehouseIds) where.push(`fr.warehouse_id = ANY(${add(f.warehouseIds)}::uuid[])`);
  if (f.barcode) where.push(`fr.barcode=${add(f.barcode)}`);
  if (f.lot) where.push(`COALESCE(fr.lot_no,fr.batch_no)=${add(f.lot)}`);
  const g = f.groupBy ?? 'none';
  const keys = g === 'item' ? ['fr.item_id'] : g === 'item_color' ? ['fr.item_id', 'fr.color_id'] : g === 'item_color_lot' ? ['fr.item_id', 'fr.color_id', `COALESCE(fr.lot_no,fr.batch_no)`] : [];
  const sel = keys.length ? `${keys.map((k, i) => `${k} AS k${i}`).join(',')},` : '';
  const grp = keys.length ? `GROUP BY ${keys.join(',')}` : '';
  const r = await db.query(
    `SELECT ${sel}
       COUNT(*)::int AS physical_rolls, COALESCE(SUM(${M}),0)::float AS physical_m, COALESCE(SUM(${KG}),0)::float AS physical_kg,
       COUNT(*) FILTER (WHERE fr.status='RESERVED')::int AS reserved_rolls, COALESCE(SUM(${M}) FILTER (WHERE fr.status='RESERVED'),0)::float AS reserved_m, COALESCE(SUM(${KG}) FILTER (WHERE fr.status='RESERVED'),0)::float AS reserved_kg,
       COUNT(*) FILTER (WHERE fr.status='AVAILABLE')::int AS available_rolls, COALESCE(SUM(${M}) FILTER (WHERE fr.status='AVAILABLE'),0)::float AS available_m, COALESCE(SUM(${KG}) FILTER (WHERE fr.status='AVAILABLE'),0)::float AS available_kg,
       COUNT(*) FILTER (WHERE fr.status='RESERVED' AND ir.reference_type='STOCK_RESERVATION')::int AS by_reservation,
       COUNT(*) FILTER (WHERE fr.status='RESERVED' AND ir.reference_type='DRAFT_SALE')::int AS by_draft_sale,
       COUNT(*) FILTER (WHERE fr.status='RESERVED' AND ir.reference_type='CUSTOMER_ORDER_LINE')::int AS by_order
     FROM fabric_rolls fr
     LEFT JOIN inventory_roll_reservations ir ON ir.company_id=fr.company_id AND ir.roll_id=fr.id AND ir.released_at IS NULL
    WHERE ${where.join(' AND ')} ${grp}`, params);
  const shape = (x: Record<string, any>) => ({
    key: keys.length ? keys.map((_, i) => x[`k${i}`]) : null,
    rolls: { physical: x.physical_rolls, reserved: x.reserved_rolls, available: x.available_rolls },
    meters: { physical: x.physical_m, reserved: x.reserved_m, available: x.available_m },
    kg: { physical: x.physical_kg, reserved: x.reserved_kg, available: x.available_kg },
    reservedBy: { reservation: x.by_reservation, draftSale: x.by_draft_sale, order: x.by_order },
  });
  return keys.length ? r.rows.map(shape) : shape(r.rows[0]);
}
