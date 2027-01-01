import { allowedQty, lineToleranceInfo } from './customerOrderToleranceService.js';
import { rollIsKgSql, orderMetersSql, orderKgSql } from '../utils/saleUnit.js';
import { assertFreshVersion } from './realtimeSync.js';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { generateSequentialDocumentNo } from '../utils/documentNumbers.js';
import { todayYmd } from '../utils/businessDate.js';
import { releaseRollReservation, reserveRoll } from './rollReservationService.js';
import { createDraftSalesInvoiceForRolls } from './draftSaleFromRollsService.js';
import { getOrderLineFulfilledMeters } from './customerOrderFulfillmentService.js';
import { cancelSalesInvoiceDraft, reconcileDraftInvoiceWithRolls } from './salesInvoiceService.js';
import { notifyReservation } from './stockReservationInvoiceHooks.js';
import { commercialItemCodeSql } from '../utils/commercialItemCode.js';
import { copyLocationToInvoice, setDocumentDeliveryLocation } from './documentDeliveryLocation.js';

/**
 * حجوزات البضاعة: ترويسة (stock_reservations) فوق قفل الأتواب الحالي (inventory_roll_reservations، مالك STOCK_RESERVATION).
 * لا كميات موازية: الحجز يملك أتواباً فعلية، والتوب المحجوز يبقى status='RESERVED' فلا يُحسب متاحاً للبيع.
 * لا قيود محاسبية ولا إيراد ولا إخراج من المخزون الفعلي.
 */
const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };

export const RESERVATION_STATUSES = ['DRAFT', 'RESERVED', 'PENDING_PRICING', 'IN_PROCESS', 'RETURNED', 'PARTIALLY_SOLD', 'SOLD', 'CANCELLED'] as const;
export type ReservationStatus = (typeof RESERVATION_STATUSES)[number];
/** حالات يُسمح فيها للمخزن بتعديل الأتواب (أثناء التسعير والمعالجة يعدّل المحاسب فقط عبر «إعادة للمخزن»). */
const WAREHOUSE_EDITABLE: ReservationStatus[] = ['DRAFT', 'RESERVED', 'RETURNED', 'PARTIALLY_SOLD'];
const ACTIVE: ReservationStatus[] = ['DRAFT', 'RESERVED', 'PENDING_PRICING', 'IN_PROCESS', 'RETURNED', 'PARTIALLY_SOLD'];

const uuid = z.string().uuid();
const ymd = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const reservationCreateSchema = z.object({
  customerId: uuid,
  customerOrderId: uuid.nullish(),
  externalRef: z.string().trim().max(120).nullish(),
  warehouseId: uuid.nullish(),
  expiresOn: ymd.nullish(),
  notes: z.string().trim().max(1000).nullish(),
  deliveryLocationId: uuid.nullish(),
  rollIds: z.array(uuid).max(500).default([]),
  confirm: z.boolean().default(true),
  allowOverOrder: z.boolean().default(false),
}).strict();

export const reservationUpdateSchema = z.object({
  customerId: uuid.optional(),
  externalRef: z.string().trim().max(120).nullish(),
  warehouseId: uuid.nullish(),
  expiresOn: ymd.nullish(),
  notes: z.string().trim().max(1000).nullish(),
  deliveryLocationId: uuid.nullish(),
  confirm: z.boolean().optional(),
}).strict();

export async function logEvent(db: PoolClient, company: string, user: string | null, reservationId: string, type: string, details: Record<string, unknown> = {}) {
  await db.query(`INSERT INTO stock_reservation_events(company_id,reservation_id,event_type,details,user_id) VALUES($1,$2,$3,$4::jsonb,$5)`,
    [company, reservationId, type, JSON.stringify(details), user]);
}

async function loadForUpdate(db: PoolClient, company: string, id: string) {
  const r = (await db.query('SELECT * FROM stock_reservations WHERE company_id=$1 AND id=$2 FOR UPDATE', [company, id])).rows[0];
  if (!r) fail('الحجز غير موجود', 'NOT_FOUND');
  await assertFreshVersion(db, 'stock_reservations', company, id, r.row_version);
  return r as Record<string, any>;
}

async function touch(db: PoolClient, company: string, user: string | null, id: string, set = '', params: unknown[] = []) {
  await db.query(`UPDATE stock_reservations SET ${set ? set + ',' : ''} updated_by_user_id=$${params.length + 3}, updated_at=clock_timestamp() WHERE company_id=$1 AND id=$2`, [company, id, ...params, user]);
}

/** كمية التوب: متر لتوب المتر، وكيلو لتوب الوزن. */
const QTY_SQL = {
  meters: orderMetersSql('fr'),
  kg: orderKgSql('fr'),
};

// ───────────────────────── ملخص الأوردر (الطلب / المحجوز / المباع / المتبقي) ─────────────────────────
/** أسطر الأوردر المطابقة لتوب: نفس الخامة/الدسم/اللون ونفس الوحدة (كيلو ↔ توب وزن، متر/ياردة ↔ توب متر). */
async function matchingOrderLines(db: PoolClient, company: string, orderId: string, rollId: string): Promise<Array<{ id: string; line_no: number; price: number }>> {
  const commF = commercialItemCodeSql('f');
  const commFi2 = commercialItemCodeSql('fi2');
  return (await db.query(
    `SELECT l.id, l.line_no, COALESCE(l.price, 0)::float AS price
       FROM customer_order_lines l, fabric_rolls r
       JOIN fabric_items f ON f.id=r.item_id AND f.company_id=r.company_id
       LEFT JOIN fabric_colors c ON c.id=r.color_id
      WHERE l.company_id=$1 AND l.order_id=$2 AND r.company_id=$1 AND r.id=$3
        AND NOT COALESCE(l.is_undistributed, false)
        AND ((l.unit_type='kg')=${rollIsKgSql('r')})
        AND (r.entry_basis<>'WEIGHT' OR ${rollIsKgSql('r')})
        AND (r.entry_basis='WEIGHT' OR NOT ${rollIsKgSql('r')} OR COALESCE(r.actual_weight_kg,r.calculated_weight_kg,0)>0)
        AND (
          (NULLIF(btrim(l.roll_no),'') IS NOT NULL AND (
            lower(btrim(f.internal_code))=lower(btrim(l.roll_no))
            OR (NULLIF(btrim(${commF}),'') IS NOT NULL AND lower(btrim(${commF}))=lower(btrim(l.roll_no))
                AND (lower(btrim(f.name))=lower(btrim(COALESCE(l.material_name,'')))
                     OR (SELECT COUNT(*) FROM fabric_items fi2 WHERE fi2.company_id=$1 AND fi2.is_active AND lower(btrim(${commFi2}))=lower(btrim(l.roll_no)))=1))
          ))
          OR (NULLIF(btrim(l.dsam_number),'') IS NOT NULL AND (
            lower(btrim(f.internal_code))=lower(btrim(l.dsam_number))
            OR (NULLIF(btrim(${commF}),'') IS NOT NULL AND lower(btrim(${commF}))=lower(btrim(l.dsam_number))
                AND (lower(btrim(f.name))=lower(btrim(COALESCE(l.material_name,'')))
                     OR (SELECT COUNT(*) FROM fabric_items fi2 WHERE fi2.company_id=$1 AND fi2.is_active AND lower(btrim(${commFi2}))=lower(btrim(l.dsam_number)))=1))
          ))
          OR (COALESCE(btrim(l.roll_no),'')='' AND COALESCE(btrim(l.dsam_number),'')='' AND NULLIF(btrim(l.material_name),'') IS NOT NULL AND lower(btrim(f.name))=lower(btrim(l.material_name)))
        )
        AND (
          (NULLIF(btrim(l.color_code),'') IS NOT NULL AND c.id IS NOT NULL AND lower(btrim(COALESCE(c.color_code,'')))=lower(btrim(l.color_code)))
          OR (COALESCE(btrim(l.color_code),'')='' AND NULLIF(btrim(l.color_name),'') IS NOT NULL AND c.id IS NOT NULL
              AND (lower(btrim(COALESCE(c.name_ar,'')))=lower(btrim(l.color_name)) OR lower(btrim(COALESCE(c.name_tr,'')))=lower(btrim(l.color_name))))
          OR (COALESCE(btrim(l.color_code),'')='' AND COALESCE(btrim(l.color_name),'')='' AND r.color_id IS NULL)
        )
      ORDER BY l.line_no`, [company, orderId, rollId])).rows;
}

/** يُسند أتواب الحجز غير المسندة لأسطر الأوردر المطابقة المؤكدة فقط (لا إسناد ولا تخمين سعر عند عدم التطابق أو التباس السعر). */
async function autoAssignRollsToOrderLines(
  db: PoolClient,
  company: string,
  res: Record<string, any>,
  opts: { skipManuallyUnlinked?: boolean } = {},
) {
  if (!res.customer_order_id) return 0;
  const rolls = (
    await db.query(
      `SELECT rr.roll_id
         FROM stock_reservation_rolls rr
        WHERE rr.company_id=$1
          AND rr.reservation_id=$2
          AND rr.removed_at IS NULL
          AND rr.sold_at IS NULL
          AND rr.order_line_id IS NULL
          AND (
            NOT $3::boolean
            OR COALESCE((
              SELECT e.event_type = 'ROLL_LINE_ASSIGNED' AND (e.details->>'after') IS NULL
                FROM stock_reservation_events e
               WHERE e.company_id=$1
                 AND e.reservation_id=$2
                 AND e.created_at >= rr.added_at
                 AND (
                   (e.event_type = 'ROLL_LINE_ASSIGNED' AND e.details->>'rollId' = rr.roll_id::text)
                   OR (e.event_type IN ('ROLLS_ADDED', 'ROLLS_REMOVED') AND (e.details->'rollIds') @> to_jsonb(rr.roll_id::text))
                   OR e.event_type IN ('ORDER_LINKED', 'ORDER_RELINKED', 'ORDER_UNLINKED')
                 )
               ORDER BY e.created_at DESC, e.id DESC
               LIMIT 1
            ), false) = false
          )
        ORDER BY rr.seq`,
      [company, res.id, Boolean(opts.skipManuallyUnlinked)],
    )
  ).rows;
  let n = 0;
  for (const r of rolls) {
    const m = await matchingOrderLines(db, company, res.customer_order_id, r.roll_id);
    if (!m.length) continue;
    let pick = m[0].id;
    if (m.length > 1) {
      const sum = await getOrderReservationSummary(db, company, res.customer_order_id);
      const withRemaining = m.filter((x) => {
        const pl = sum.perLine.find((l: any) => l.id === x.id);
        return pl && pl.remaining > 0.0005;
      });
      const pool = withRemaining.length ? withRemaining : m;
      if (new Set(pool.map((x) => x.price)).size > 1) continue;
      pick = pool[0].id;
    }
    await db.query('UPDATE stock_reservation_rolls SET order_line_id=$3 WHERE company_id=$1 AND reservation_id=$2 AND roll_id=$4 AND removed_at IS NULL', [company, res.id, pick, r.roll_id]);
    n++;
  }
  return n;
}

/** ربط/تغيير سطر الأوردر لتوب داخل الحجز يدوياً (null = بلا سطر). يشترط تطابق الخامة/اللون/الوحدة. */
export async function assignRollToOrderLine(db: PoolClient, company: string, user: string | null, id: string, rollId: string, orderLineId: string | null) {
  const res = await loadForUpdate(db, company, id);
  if (!ACTIVE.includes(res.status)) fail('الحجز منتهٍ ولا يُعدَّل', 'INVALID_STATE');
  if (!res.customer_order_id) fail('الحجز غير مرتبط بأوردر');
  const row = (await db.query('SELECT id,sold_at,order_line_id FROM stock_reservation_rolls WHERE reservation_id=$1 AND roll_id=$2 AND removed_at IS NULL', [id, rollId])).rows[0];
  if (!row) fail('التوب ليس ضمن هذا الحجز', 'NOT_FOUND');
  if (row.sold_at) fail('التوب مباع؛ لا يُغيَّر ربطه');
  if (orderLineId) {
    const m = await matchingOrderLines(db, company, res.customer_order_id, rollId);
    if (!m.some((x) => x.id === orderLineId)) fail('التوب لا يطابق سطر الأوردر (الخامة/الدسم/اللون/الوحدة)');
  }
  await db.query('UPDATE stock_reservation_rolls SET order_line_id=$2 WHERE id=$1', [row.id, orderLineId]);
  if (res.sales_invoice_id) await db.query(`UPDATE sales_invoice_lines SET customer_order_line_id=$4 WHERE company_id=$1 AND invoice_id=$2 AND fabric_roll_id=$3 AND EXISTS(SELECT 1 FROM sales_invoices si WHERE si.id=$2 AND si.document_status='DRAFT')`, [company, res.sales_invoice_id, rollId, orderLineId]);
  await logEvent(db, company, user, id, 'ROLL_LINE_ASSIGNED', { rollId, before: row.order_line_id, after: orderLineId });
  const ov = await checkOverOrder(db, company, res.customer_order_id, true);
  return { overOrder: ov.over };
}

export async function getOrderReservationSummary(db: PoolClient, company: string, orderId: string) {
  const order = (await db.query(`SELECT o.id,o.order_no,o.status,o.customer_id,c.name AS customer_name FROM customer_orders o JOIN customers c ON c.id=o.customer_id WHERE o.company_id=$1 AND o.id=$2`, [company, orderId])).rows[0];
  if (!order) fail('الأوردر غير موجود', 'NOT_FOUND');
  const lines = (await db.query(`SELECT id,line_no,material_name,dsam_number,color_code,color_name,length::float AS qty,unit_type FROM customer_order_lines WHERE company_id=$1 AND order_id=$2 ORDER BY line_no`, [company, orderId])).rows;
  const ordered = { meters: 0, kg: 0 };
  for (const l of lines) { if (l.unit_type === 'kg') ordered.kg += l.qty; else ordered.meters += l.unit_type === 'yard' ? l.qty * 0.9144 : l.qty; }
  // السماحية: الحد المقبول = (المطلوب − الملغى) × (1 + سماحية%) لكل بند؛ التجاوز المعتمد يبقى عبر allowOverOrder
  const allowed = { meters: 0, kg: 0 };
  for (const l of lines) {
    const ti = await lineToleranceInfo(db, company, l.id);
    const q = l.unit_type === 'kg' ? l.qty : l.unit_type === 'yard' ? l.qty * 0.9144 : l.qty;
    if (l.unit_type === 'kg') allowed.kg += allowedQty(q, ti.cancelledQty, ti.tolerancePct); else allowed.meters += allowedQty(q, ti.cancelledQty, ti.tolerancePct);
  }
  const res = (await db.query(
    `SELECT sr.id,sr.reservation_no,sr.status,sr.sales_invoice_id,si.invoice_no,
            COALESCE(SUM(${QTY_SQL.meters}) FILTER (WHERE rr.removed_at IS NULL AND rr.sold_at IS NULL),0)::float AS held_m,
            COALESCE(SUM(${QTY_SQL.kg}) FILTER (WHERE rr.removed_at IS NULL AND rr.sold_at IS NULL),0)::float AS held_kg,
            COALESCE(SUM(${QTY_SQL.meters}) FILTER (WHERE rr.removed_at IS NULL AND rr.sold_at IS NOT NULL),0)::float AS sold_m,
            COALESCE(SUM(${QTY_SQL.kg}) FILTER (WHERE rr.removed_at IS NULL AND rr.sold_at IS NOT NULL),0)::float AS sold_kg
       FROM stock_reservations sr
       LEFT JOIN stock_reservation_rolls rr ON rr.reservation_id=sr.id
       LEFT JOIN fabric_rolls fr ON fr.id=rr.roll_id
       LEFT JOIN sales_invoices si ON si.id=sr.sales_invoice_id
      WHERE sr.company_id=$1 AND sr.customer_order_id=$2 AND sr.status<>'CANCELLED'
      GROUP BY sr.id,si.invoice_no ORDER BY sr.created_at`, [company, orderId])).rows;
  // حجوزات سطور الأوردر القديمة (آلية الأوردر نفسها): أتواب مختلفة عن حجوزات الترويسة فلا تُعدّ مرتين
  const legacy = (await db.query(
    `SELECT COALESCE(SUM(${QTY_SQL.meters}),0)::float AS m, COALESCE(SUM(${QTY_SQL.kg}),0)::float AS kg
       FROM inventory_roll_reservations ir JOIN customer_order_lines l ON l.id=ir.reference_id AND l.company_id=ir.company_id
       JOIN fabric_rolls fr ON fr.id=ir.roll_id
      WHERE ir.company_id=$1 AND ir.reference_type='CUSTOMER_ORDER_LINE' AND ir.released_at IS NULL AND l.order_id=$2`, [company, orderId])).rows[0];
  // تفصيل لكل سطر: مطلوب/محجوز/مباع/متبقٍ (التوب يُحسب على سطر واحد؛ الحجوزات القديمة لسطر الأوردر تُضاف)
  const heldRows = (await db.query(
    `SELECT line_id, SUM(m)::float AS m, SUM(k)::float AS k, COUNT(*)::int AS rolls FROM (
       SELECT rr.order_line_id AS line_id, ${QTY_SQL.meters} AS m, ${QTY_SQL.kg} AS k
         FROM stock_reservation_rolls rr JOIN stock_reservations sr ON sr.id=rr.reservation_id JOIN fabric_rolls fr ON fr.id=rr.roll_id
        WHERE sr.company_id=$1 AND sr.customer_order_id=$2 AND sr.status<>'CANCELLED' AND rr.removed_at IS NULL AND rr.sold_at IS NULL AND rr.order_line_id IS NOT NULL
       UNION ALL
       SELECT ir.reference_id, ${QTY_SQL.meters}, ${QTY_SQL.kg}
         FROM inventory_roll_reservations ir JOIN customer_order_lines l ON l.id=ir.reference_id AND l.company_id=ir.company_id JOIN fabric_rolls fr ON fr.id=ir.roll_id
        WHERE ir.company_id=$1 AND ir.reference_type='CUSTOMER_ORDER_LINE' AND ir.released_at IS NULL AND l.order_id=$2) u GROUP BY line_id`, [company, orderId])).rows;
  const unassigned = (await db.query(
    `SELECT COUNT(*)::int AS rolls, COALESCE(SUM(${QTY_SQL.meters}),0)::float AS m, COALESCE(SUM(${QTY_SQL.kg}),0)::float AS k
       FROM stock_reservation_rolls rr JOIN stock_reservations sr ON sr.id=rr.reservation_id JOIN fabric_rolls fr ON fr.id=rr.roll_id
      WHERE sr.company_id=$1 AND sr.customer_order_id=$2 AND sr.status<>'CANCELLED' AND rr.removed_at IS NULL AND rr.sold_at IS NULL AND rr.order_line_id IS NULL`, [company, orderId])).rows[0];
  const perLine: Array<Record<string, any>> = [];
  for (const l of lines) {
    const kg = l.unit_type === 'kg';
    const orderedQ = kg ? l.qty : l.unit_type === 'yard' ? l.qty * 0.9144 : l.qty;
    const h = heldRows.find((x) => x.line_id === l.id);
    const reservedQ = h ? (kg ? h.k : h.m) : 0;
    const soldQ = kg
      ? Number((await db.query(`SELECT COALESCE(SUM(sil.quantity),0)::float AS q FROM sales_invoice_lines sil JOIN sales_invoices si ON si.id=sil.invoice_id WHERE sil.company_id=$1 AND sil.customer_order_line_id=$2 AND sil.unit='kg' AND si.document_status='CONFIRMED'`, [company, l.id])).rows[0].q)
      : await getOrderLineFulfilledMeters(db, company, l.id);
    perLine.push({ id: l.id, lineNo: l.line_no, materialName: l.material_name, dsam: l.dsam_number, colorCode: l.color_code, colorName: l.color_name,
      unit: kg ? 'kg' : 'meter', ordered: orderedQ, reserved: reservedQ, reservedRolls: h?.rolls ?? 0, sold: soldQ, remaining: Math.max(0, orderedQ - reservedQ - soldQ) });
  }
  const sum = (k: string) => res.reduce((a, r) => a + Number(r[k] || 0), 0);
  const held = { meters: sum('held_m') + Number(legacy.m), kg: sum('held_kg') + Number(legacy.kg) };
  const sold = { meters: sum('sold_m'), kg: sum('sold_kg') };
  const remaining = { meters: Math.max(0, ordered.meters - held.meters - sold.meters), kg: Math.max(0, ordered.kg - held.kg - sold.kg) };
  return {
    order, lines, perLine, unassigned: { rolls: unassigned.rolls, meters: unassigned.m, kg: unassigned.k }, ordered, reserved: held, sold, remaining,
    over: { meters: held.meters + sold.meters > allowed.meters + 0.0005, kg: held.kg + sold.kg > allowed.kg + 0.0005 },
    allowed, aboveOrdered: { meters: held.meters + sold.meters > ordered.meters + 0.0005, kg: held.kg + sold.kg > ordered.kg + 0.0005 },
    reservations: res.map((r) => ({ id: r.id, reservationNo: r.reservation_no, status: r.status, salesInvoiceId: r.sales_invoice_id, invoiceNo: r.invoice_no })),
  };
}

async function assertOrderForCustomer(db: PoolClient, company: string, orderId: string, customerId: string) {
  const o = (await db.query('SELECT customer_id,status,order_no FROM customer_orders WHERE company_id=$1 AND id=$2', [company, orderId])).rows[0];
  if (!o) fail('الأوردر غير موجود', 'NOT_FOUND');
  if (o.customer_id !== customerId) fail('الأوردر يخص عميلاً آخر');
  if (['cancelled', 'completed'].includes(o.status)) fail('الأوردر مغلق أو ملغى');
  return o as { customer_id: string; status: string; order_no: string };
}

/** تجاوز كمية الأوردر: يُرفض إلا بتصريح (allowOverOrder) يمنحه المسار لصاحب صلاحية الاعتماد. */
async function checkOverOrder(db: PoolClient, company: string, orderId: string | null, allow: boolean) {
  if (!orderId) return { over: false };
  const s = await getOrderReservationSummary(db, company, orderId);
  if ((s.over.meters || s.over.kg) && !allow) {
    fail(`الكمية المحجوزة تتجاوز المطلوب في الأوردر ${s.order.order_no} (المطلوب ${s.ordered.meters.toFixed(2)} م / ${s.ordered.kg.toFixed(2)} كجم، المحجوز ${(s.reserved.meters + s.sold.meters).toFixed(2)} م / ${(s.reserved.kg + s.sold.kg).toFixed(2)} كجم). التجاوز يحتاج صلاحية اعتماد`, 'OVER_ORDER');
  }
  return { over: s.over.meters || s.over.kg };
}

async function nextSeq(db: PoolClient, reservationId: string): Promise<number> {
  return Number((await db.query('SELECT COALESCE(MAX(seq),0)+1 AS n FROM stock_reservation_rolls WHERE reservation_id=$1', [reservationId])).rows[0].n);
}

async function attachRolls(db: PoolClient, company: string, user: string | null, res: Record<string, any>, rollIds: string[], orderLineId?: string | null) {
  const ids = [...new Set(rollIds)];
  if (ids.length !== rollIds.length) fail('توب مكرر في الطلب');
  const base = await nextSeq(db, res.id);
  for (const id of [...ids].sort()) {
    const fr = (await db.query('SELECT id,barcode,warehouse_id FROM fabric_rolls WHERE company_id=$1 AND id=$2', [company, id])).rows[0];
    if (!fr) fail('أحد الأتواب غير موجود', 'NOT_FOUND');
    if (res.warehouse_id && fr.warehouse_id !== res.warehouse_id) fail(`التوب ${fr.barcode} في مستودع آخر غير مستودع الحجز`);
    const already = (await db.query('SELECT 1 FROM stock_reservation_rolls WHERE reservation_id=$1 AND roll_id=$2 AND removed_at IS NULL', [res.id, id])).rows.length;
    if (already) continue;
    try {
      await reserveRoll(db, company, user, id, { type: 'STOCK_RESERVATION', id: res.id, number: res.reservation_no });
    } catch (e) {
      const err = e as { code?: string; message: string };
      if (err.code === 'INVALID_STOCK') fail(`التوب ${fr.barcode}: ${err.message}`, 'INVALID_STATE');
      throw e;
    }
    await db.query(
      `INSERT INTO stock_reservation_rolls(company_id,reservation_id,roll_id,seq,order_line_id,added_by_user_id,reserved_length_m,reserved_actual_weight_kg,reserved_calculated_weight_kg,reserved_entry_basis)
       SELECT $1,$2,$3,$4,$5,$6,fr.length_m,fr.actual_weight_kg,fr.calculated_weight_kg,fr.entry_basis
         FROM fabric_rolls fr WHERE fr.id=$3 AND fr.company_id=$1`,
      [company, res.id, id, base + ids.indexOf(id), orderLineId ?? null, user],
    );
  }
}

export async function createReservation(db: PoolClient, company: string, user: string | null, input: z.infer<typeof reservationCreateSchema>) {
  const cust = (await db.query('SELECT 1 FROM customers WHERE company_id=$1 AND id=$2', [company, input.customerId])).rows.length;
  if (!cust) fail('العميل غير موجود', 'NOT_FOUND');
  if (input.customerOrderId) await assertOrderForCustomer(db, company, input.customerOrderId, input.customerId);
  if (input.warehouseId && !(await db.query('SELECT 1 FROM warehouses WHERE company_id=$1 AND id=$2', [company, input.warehouseId])).rows.length) fail('المستودع غير موجود', 'NOT_FOUND');
  if (input.expiresOn && input.expiresOn < todayYmd()) fail('تاريخ انتهاء الحجز في الماضي');
  const no = await generateSequentialDocumentNo(db, company, 'STOCK_RESERVATION');
  const status: ReservationStatus = input.confirm ? 'RESERVED' : 'DRAFT';
  const row = (await db.query(
    `INSERT INTO stock_reservations(company_id,reservation_no,customer_id,customer_order_id,external_ref,warehouse_id,status,expires_on,notes,created_by_user_id,updated_by_user_id)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10) RETURNING *`,
    [company, no, input.customerId, input.customerOrderId ?? null, input.externalRef || null, input.warehouseId ?? null, status, input.expiresOn ?? null, input.notes || null, user])).rows[0];
  if (input.deliveryLocationId) await setDocumentDeliveryLocation(db, company, 'reservation', row.id, input.deliveryLocationId);
  await attachRolls(db, company, user, row, input.rollIds);
  await autoAssignRollsToOrderLines(db, company, row);
  const ov = await checkOverOrder(db, company, input.customerOrderId ?? null, input.allowOverOrder);
  await logEvent(db, company, user, row.id, 'CREATED', { status, rolls: input.rollIds.length, orderId: input.customerOrderId ?? null, overOrder: ov.over });
  return { id: row.id as string, reservationNo: no, status, overOrder: ov.over };
}

/** يزامن مسودة الفاتورة المرتبطة (إن وُجدت) مع أتواب الحجز الحالية دون حذفها، ويسجّل ملخص تغييرات المخزن. */
async function reconcileLinkedDraft(db: PoolClient, company: string, user: string | null, res: any) {
  if (!res.sales_invoice_id) return null;
  const rows = (await db.query(
    `SELECT roll_id,order_line_id FROM stock_reservation_rolls WHERE reservation_id=$1 AND removed_at IS NULL AND sold_at IS NULL ORDER BY seq`, [res.id])).rows;
  const r = await reconcileDraftInvoiceWithRolls(db, company, user, res.sales_invoice_id, rows.map((x) => x.roll_id), new Map(rows.map((x) => [x.roll_id, x.order_line_id])));
  if (r && (r.removedLines.length || r.addedLines.length)) {
    await logEvent(db, company, user, res.id, 'INVOICE_RECONCILED', {
      removed: r.removedLines.map((x) => x.barcode), added: r.addedLines.map((x) => ({ barcode: x.barcode, suggestedUnitPrice: x.suggestedUnitPrice })),
      totalBefore: r.totalBefore, totalAfter: r.totalAfter,
    });
  }
  return r;
}

export async function addRolls(db: PoolClient, company: string, user: string | null, id: string, rollIds: string[], opts: { orderLineId?: string | null; allowOverOrder?: boolean } = {}) {
  const res = await loadForUpdate(db, company, id);
  if (!WAREHOUSE_EDITABLE.includes(res.status)) fail('لا يمكن إضافة أتواب في هذه الحالة (أعد الطلب للمخزن أولاً)', 'INVALID_STATE');
  if (opts.orderLineId) {
    const ok = res.customer_order_id && (await db.query('SELECT 1 FROM customer_order_lines WHERE company_id=$1 AND id=$2 AND order_id=$3', [company, opts.orderLineId, res.customer_order_id])).rows.length;
    if (!ok) fail('سطر الأوردر لا يتبع الأوردر المرتبط');
  }
  await attachRolls(db, company, user, res, rollIds, opts.orderLineId);
  await autoAssignRollsToOrderLines(db, company, res);
  const ov = await checkOverOrder(db, company, res.customer_order_id, !!opts.allowOverOrder);
  await touch(db, company, user, id);
  await logEvent(db, company, user, id, 'ROLLS_ADDED', { rollIds, overOrder: ov.over });
  await reconcileLinkedDraft(db, company, user, res);
  return { overOrder: ov.over };
}

export async function removeRolls(db: PoolClient, company: string, user: string | null, id: string, rollIds: string[]) {
  const res = await loadForUpdate(db, company, id);
  if (!WAREHOUSE_EDITABLE.includes(res.status)) fail('لا يمكن إزالة أتواب في هذه الحالة (أعد الطلب للمخزن أولاً)', 'INVALID_STATE');
  for (const rid of [...new Set(rollIds)].sort()) {
    const row = (await db.query('SELECT id,sold_at FROM stock_reservation_rolls WHERE reservation_id=$1 AND roll_id=$2 AND removed_at IS NULL', [id, rid])).rows[0];
    if (!row) fail('التوب ليس ضمن هذا الحجز', 'NOT_FOUND');
    if (row.sold_at) fail('لا يمكن إزالة توب تم بيعه');
    await releaseRollReservation(db, company, user, rid, { type: 'STOCK_RESERVATION', id, number: res.reservation_no });
    await db.query('UPDATE stock_reservation_rolls SET removed_at=clock_timestamp(),removed_by_user_id=$3 WHERE id=$1 AND company_id=$2', [row.id, company, user]);
  }
  await touch(db, company, user, id);
  await logEvent(db, company, user, id, 'ROLLS_REMOVED', { rollIds });
  await reconcileLinkedDraft(db, company, user, res);
}

export async function updateReservation(db: PoolClient, company: string, user: string | null, id: string, input: z.infer<typeof reservationUpdateSchema>) {
  const res = await loadForUpdate(db, company, id);
  if (!ACTIVE.includes(res.status)) fail('الحجز منتهٍ ولا يُعدَّل', 'INVALID_STATE');
  const before: Record<string, unknown> = {}; const after: Record<string, unknown> = {};
  const sets: string[] = []; const params: unknown[] = [];
  const set = (col: string, key: string, val: unknown) => { before[key] = res[col]; after[key] = val; params.push(val); sets.push(`${col}=$${params.length + 2}`); };
  if (input.customerId !== undefined && input.customerId !== res.customer_id) {
    if (res.customer_order_id || res.sales_invoice_id) fail('لا يمكن تغيير العميل لحجز مرتبط بأوردر أو فاتورة');
    if (!(await db.query('SELECT 1 FROM customers WHERE company_id=$1 AND id=$2', [company, input.customerId])).rows.length) fail('العميل غير موجود', 'NOT_FOUND');
    set('customer_id', 'customerId', input.customerId);
  }
  if (input.externalRef !== undefined) set('external_ref', 'externalRef', input.externalRef || null);
  if (input.notes !== undefined) set('notes', 'notes', input.notes || null);
  if (input.expiresOn !== undefined) set('expires_on', 'expiresOn', input.expiresOn || null);
  if (input.warehouseId !== undefined) {
    if (input.warehouseId && !(await db.query('SELECT 1 FROM warehouses WHERE company_id=$1 AND id=$2', [company, input.warehouseId])).rows.length) fail('المستودع غير موجود', 'NOT_FOUND');
    set('warehouse_id', 'warehouseId', input.warehouseId ?? null);
  }
  if (input.confirm && res.status === 'DRAFT') set('status', 'status', 'RESERVED');
  if (input.deliveryLocationId !== undefined && (input.deliveryLocationId ?? null) !== (res.delivery_location_id ?? null)) {
    const r = await setDocumentDeliveryLocation(db, company, 'reservation', id, input.deliveryLocationId ?? null);
    before.deliveryLocation = res.delivery_location_name ?? null; after.deliveryLocation = r.location?.name ?? null;
    if (!sets.length) { await logEvent(db, company, user, id, 'UPDATED', { before, after }); return; }
  }
  if (!sets.length) return;
  await touch(db, company, user, id, sets.join(','), params);
  await logEvent(db, company, user, id, 'UPDATED', { before, after });
}

export async function linkOrder(db: PoolClient, company: string, user: string | null, id: string, orderId: string | null, allowOverOrder = false) {
  const res = await loadForUpdate(db, company, id);
  if (!ACTIVE.includes(res.status)) fail('الحجز منتهٍ ولا يُعدَّل', 'INVALID_STATE');
  if (orderId === null) {
    if (res.sales_invoice_id) fail('الحجز مرتبط بمسودة فاتورة؛ لا يُفك الارتباط');
    await touch(db, company, user, id, 'customer_order_id=NULL');
    await db.query('UPDATE stock_reservation_rolls SET order_line_id=NULL WHERE reservation_id=$1', [id]);
    await logEvent(db, company, user, id, 'ORDER_UNLINKED', { previousOrderId: res.customer_order_id });
    return { overOrder: false };
  }
  await assertOrderForCustomer(db, company, orderId, res.customer_id);
  await touch(db, company, user, id, 'customer_order_id=$3', [orderId]);
  await autoAssignRollsToOrderLines(db, company, { ...res, customer_order_id: orderId });
  const ov = await checkOverOrder(db, company, orderId, allowOverOrder);
  await logEvent(db, company, user, id, res.customer_order_id ? 'ORDER_RELINKED' : 'ORDER_LINKED', { orderId, previousOrderId: res.customer_order_id ?? null, overOrder: ov.over });
  return { overOrder: ov.over };
}

export async function extendReservation(db: PoolClient, company: string, user: string | null, id: string, newDate: string, reason?: string) {
  const res = await loadForUpdate(db, company, id);
  if (!ACTIVE.includes(res.status)) fail('الحجز منتهٍ ولا يُمدَّد', 'INVALID_STATE');
  if (newDate < todayYmd()) fail('تاريخ التمديد في الماضي');
  await touch(db, company, user, id, 'expires_on=$3', [newDate]);
  await logEvent(db, company, user, id, 'EXTENDED', { before: res.expires_on, after: newDate, reason: reason ?? null });
}

/** إلغاء الحجز (أو حذف المسودة): يحرّر الأتواب غير المباعة ويُبقي السجل والتاريخ. لا حذف فعلي. */
export async function cancelReservation(db: PoolClient, company: string, user: string | null, id: string, reason: string, opts: { cancelDraftInvoice?: boolean; canAccount?: boolean } = {}) {
  const res = await loadForUpdate(db, company, id);
  if (!ACTIVE.includes(res.status)) fail('الحجز منتهٍ أصلاً', 'INVALID_STATE');
  const withAccounting = ['PENDING_PRICING', 'IN_PROCESS'].includes(res.status);
  if (withAccounting && !opts.canAccount) fail('الطلب لدى المحاسبة؛ الإلغاء يحتاج موافقة المحاسبة — أرسل «طلب إلغاء» أو أعده للمخزن أولاً', 'ACCOUNTING_APPROVAL');
  if (!reason.trim()) fail('سبب الإلغاء مطلوب');
  let draft: { id: string; invoice_no: string } | null = null;
  if (res.sales_invoice_id) {
    const inv = (await db.query('SELECT id,invoice_no,document_status FROM sales_invoices WHERE company_id=$1 AND id=$2', [company, res.sales_invoice_id])).rows[0];
    if (inv?.document_status === 'CONFIRMED') fail('الحجز مرتبط بفاتورة بيع معتمدة؛ لا يُلغى من الحجز — تُلغى الفاتورة من شاشة الفواتير', 'INVOICE_CONFIRMED');
    if (inv?.document_status === 'DRAFT') {
      if (!opts.cancelDraftInvoice) fail(`الحجز مرتبط بمسودة فاتورة ${inv.invoice_no}؛ الإلغاء سيُبقي المسودة كمستند ملغى ويحرر الأتواب غير المباعة. أكّد الإلغاء`, 'DRAFT_INVOICE_LINKED');
      draft = { id: inv.id, invoice_no: inv.invoice_no };
    }
  }
  const rolls = (await db.query('SELECT roll_id FROM stock_reservation_rolls WHERE reservation_id=$1 AND removed_at IS NULL AND sold_at IS NULL', [id])).rows;
  if (draft) await cancelSalesInvoiceDraft(db, company, user, draft.id, `إلغاء الحجز ${res.reservation_no}: ${reason.trim()}`, { keepReservationLink: true }); // تبقى مسودة ملغاة بكامل سطورها ومرتبطة بالحجز
  for (const r of rolls.sort((a, b) => String(a.roll_id).localeCompare(String(b.roll_id)))) {
    await releaseRollReservation(db, company, user, r.roll_id, { type: 'STOCK_RESERVATION', id, number: res.reservation_no });
  }
  await db.query('UPDATE stock_reservation_rolls SET removed_at=clock_timestamp(),removed_by_user_id=$3,cancelled_with_doc=true WHERE reservation_id=$1 AND company_id=$2 AND removed_at IS NULL AND sold_at IS NULL', [id, company, user]);
  const invNoSnap = draft?.invoice_no ?? ((res.sales_invoice_id ? (await db.query('SELECT invoice_no FROM sales_invoices WHERE company_id=$1 AND id=$2', [company, res.sales_invoice_id])).rows[0]?.invoice_no : null) as string | null);
  await touch(db, company, user, id, `status='CANCELLED',cancel_reason=$3,cancelled_at=clock_timestamp(),cancelled_by_user_id=$4,invoice_no_snapshot=COALESCE($5,invoice_no_snapshot)`, [reason.trim(), user, invNoSnap]);
  await logEvent(db, company, user, id, res.status === 'DRAFT' ? 'DRAFT_DELETED' : 'CANCELLED', { reason: reason.trim(), released: rolls.length, previousStatus: res.status, cancelledDraftInvoice: draft?.invoice_no ?? null });
  if (draft) {
    await db.query('INSERT INTO stock_reservation_notes(company_id,reservation_id,body,user_id) VALUES($1,$2,$3,$4)', [company, id, `أُلغيت مسودة الفاتورة ${draft.invoice_no} (محفوظة كمستند ملغى) مع الحجز — السبب: ${reason.trim()}`, user]);
    await notifyReservation(db, company, id, 'CANCELLED', 'ACCOUNTING', null, `أُلغي الحجز ${res.reservation_no} ومسودته ${draft.invoice_no}`, reason.trim());
  }
  if (res.created_by_user_id && res.created_by_user_id !== user) {
    await notifyReservation(db, company, id, 'CANCELLED', 'USER', res.created_by_user_id, `أُلغي الحجز ${res.reservation_no}`, reason.trim());
  }
  return { released: rolls.length, cancelledDraftInvoice: draft?.invoice_no ?? null };
}

/** طلب إلغاء من المخزن لحجز لدى المحاسبة: لا يلغي شيئاً؛ إشعار للمحاسبة + ملاحظة وسجل. */
export async function requestCancellation(db: PoolClient, company: string, user: string | null, id: string, reason: string) {
  const res = await loadForUpdate(db, company, id);
  if (!['PENDING_PRICING', 'IN_PROCESS'].includes(res.status)) fail('الحجز ليس لدى المحاسبة؛ يمكنك إلغاؤه مباشرة', 'INVALID_STATE');
  if (!reason.trim()) fail('سبب طلب الإلغاء مطلوب');
  await db.query('INSERT INTO stock_reservation_notes(company_id,reservation_id,body,user_id) VALUES($1,$2,$3,$4)', [company, id, `طلب إلغاء من المخزن: ${reason.trim()}`, user]);
  await logEvent(db, company, user, id, 'CANCEL_REQUESTED', { reason: reason.trim() });
  await notifyReservation(db, company, id, 'CANCEL_REQUEST', 'ACCOUNTING', null, `طلب إلغاء للحجز ${res.reservation_no}`, reason.trim());
}

// ───────────────────────── القائمة الموحّدة ─────────────────────────
export type ListFilters = {
  search?: string; customerId?: string; warehouseId?: string; userId?: string; statuses?: string[];
  dateFrom?: string; dateTo?: string; minAgeDays?: number; overdue?: boolean; orderLinked?: boolean; pendingAccounting?: boolean;
  materialId?: string; colorId?: string; sort?: 'asc' | 'desc'; ids?: string[]; kind?: string;
};

const ROLL_AGG = (rollsSql: string) => `LEFT JOIN LATERAL (
  SELECT COUNT(*)::int AS rolls, COUNT(DISTINCT fr.item_id || ':' || COALESCE(fr.color_id::text,''))::int AS materials,
         COALESCE(SUM(${QTY_SQL.meters}),0)::float AS meters,
         COALESCE(SUM(COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg, 0)),0)::float AS kg,
         array_agg(fr.id) AS roll_ids, MIN(fr.warehouse_id::text) AS wh
    FROM (${rollsSql}) x JOIN fabric_rolls fr ON fr.id=x.roll_id) agg ON true`;

/** كل الحجوزات: ترويسات الحجز الجديدة + مسودات البيع الحاجزة + حجوزات سطور الأوردر (القديمة تُعرض كما هي بلا تغيير ترقيمها). */
export async function listReservations(db: PoolClient, company: string, f: ListFilters = {}) {
  const today = todayYmd();
  const unionSql = `
    SELECT 'RESERVATION'::text AS kind, sr.id AS key_id, sr.reservation_no AS no, sr.status, sr.customer_id, c.name AS customer_name,
           sr.customer_order_id AS order_id, o.order_no, sr.external_ref, sr.created_at, sr.updated_at, sr.created_by_user_id AS user_id, u.full_name AS user_name,
           sr.warehouse_id AS header_wh, sr.expires_on, sr.notes, sr.sales_invoice_id AS invoice_id, COALESCE(si.invoice_no, sr.invoice_no_snapshot) AS invoice_no, sr.sent_to_accounting_at,
           agg.rolls, agg.materials, agg.meters, agg.kg, agg.roll_ids, agg.wh
      FROM stock_reservations sr JOIN customers c ON c.id=sr.customer_id
      LEFT JOIN customer_orders o ON o.id=sr.customer_order_id LEFT JOIN users u ON u.id=sr.created_by_user_id LEFT JOIN sales_invoices si ON si.id=sr.sales_invoice_id
      ${ROLL_AGG(`SELECT roll_id FROM stock_reservation_rolls WHERE reservation_id=sr.id AND (removed_at IS NULL OR cancelled_with_doc)`)}
     WHERE sr.company_id=$1
    UNION ALL
    SELECT 'DRAFT_SALE', si.id, si.invoice_no, 'RESERVED', si.customer_id, c.name, si.customer_order_id, o.order_no, NULL, si.created_at, si.updated_at, si.created_by_user_id, u.full_name,
           NULL::uuid, NULL::date, si.notes, si.id, si.invoice_no, NULL::timestamptz, agg.rolls, agg.materials, agg.meters, agg.kg, agg.roll_ids, agg.wh
      FROM sales_invoices si JOIN customers c ON c.id=si.customer_id LEFT JOIN customer_orders o ON o.id=si.customer_order_id LEFT JOIN users u ON u.id=si.created_by_user_id
      ${ROLL_AGG(`SELECT roll_id FROM inventory_roll_reservations WHERE company_id=si.company_id AND reference_type='DRAFT_SALE' AND reference_id=si.id AND released_at IS NULL`)}
     WHERE si.company_id=$1 AND agg.rolls>0
    UNION ALL
    SELECT 'ORDER', o.id, o.order_no, 'RESERVED', o.customer_id, c.name, o.id, o.order_no, NULL, o.created_at, o.updated_at, o.created_by_user_id, u.full_name,
           NULL::uuid, o.expected_date, o.notes, NULL::uuid, NULL, NULL::timestamptz, agg.rolls, agg.materials, agg.meters, agg.kg, agg.roll_ids, agg.wh
      FROM customer_orders o JOIN customers c ON c.id=o.customer_id LEFT JOIN users u ON u.id=o.created_by_user_id
      ${ROLL_AGG(`SELECT ir.roll_id FROM inventory_roll_reservations ir JOIN customer_order_lines l ON l.id=ir.reference_id AND l.company_id=ir.company_id WHERE ir.company_id=o.company_id AND ir.reference_type='CUSTOMER_ORDER_LINE' AND ir.released_at IS NULL AND l.order_id=o.id`)}
     WHERE o.company_id=$1 AND agg.rolls>0`;

  const p: unknown[] = [company]; const w: string[] = [];
  const add = (v: unknown) => { p.push(v); return `$${p.length}`; };
  if (f.kind) w.push(`t.kind=${add(f.kind)}`);
  if (f.ids?.length) w.push(`t.key_id=ANY(${add(f.ids)}::uuid[])`);
  if (f.customerId) w.push(`t.customer_id=${add(f.customerId)}`);
  if (f.userId) w.push(`t.user_id=${add(f.userId)}`);
  if (f.warehouseId) w.push(`(t.header_wh=${add(f.warehouseId)} OR t.wh=${p[p.length - 1]}::text)`);
  if (f.statuses?.length) w.push(`t.status=ANY(${add(f.statuses)}::text[])`);
  if (f.dateFrom) w.push(`t.created_at::date>=${add(f.dateFrom)}::date`);
  if (f.dateTo) w.push(`t.created_at::date<=${add(f.dateTo)}::date`);
  if (f.minAgeDays) w.push(`(${add(today)}::date - t.created_at::date)>=${add(f.minAgeDays)}`);
  if (f.overdue) w.push(`t.expires_on IS NOT NULL AND t.expires_on<${add(today)}::date AND t.status NOT IN ('SOLD','CANCELLED')`);
  if (f.orderLinked === true) w.push('t.order_id IS NOT NULL');
  if (f.orderLinked === false) w.push('t.order_id IS NULL');
  if (f.pendingAccounting) w.push(`t.status IN ('PENDING_PRICING','IN_PROCESS')`);
  if (f.materialId) w.push(`EXISTS(SELECT 1 FROM fabric_rolls fr WHERE fr.id=ANY(t.roll_ids) AND fr.item_id=${add(f.materialId)})`);
  if (f.colorId) w.push(`EXISTS(SELECT 1 FROM fabric_rolls fr WHERE fr.id=ANY(t.roll_ids) AND fr.color_id=${add(f.colorId)})`);
  const q = f.search?.trim();
  if (q) {
    const like = add(`%${q.replace(/[%_\\]/g, (m) => '\\' + m)}%`);
    w.push(`(t.no ILIKE ${like} OR t.order_no ILIKE ${like} OR t.external_ref ILIKE ${like} OR t.customer_name ILIKE ${like} OR t.user_name ILIKE ${like} OR t.invoice_no ILIKE ${like}
      OR EXISTS(SELECT 1 FROM fabric_rolls fr LEFT JOIN fabric_items fi ON fi.id=fr.item_id LEFT JOIN fabric_colors fc ON fc.id=fr.color_id
                 WHERE fr.id=ANY(t.roll_ids) AND (fr.barcode ILIKE ${like} OR fr.batch_no ILIKE ${like} OR fr.roll_no ILIKE ${like} OR fi.name ILIKE ${like} OR fi.internal_code ILIKE ${like}
                   OR fc.name_ar ILIKE ${like} OR fc.color_code ILIKE ${like})))`);
  }
  const rows = (await db.query(
    `SELECT t.kind,t.key_id AS id,t.no,t.status,t.customer_id,t.customer_name,t.order_id,t.order_no,t.external_ref,t.created_at,t.updated_at,t.user_id,t.user_name,t.expires_on,t.notes,
            t.invoice_id,t.invoice_no,t.sent_to_accounting_at,COALESCE(t.rolls,0) AS rolls,COALESCE(t.materials,0) AS materials,COALESCE(t.meters,0) AS meters,COALESCE(t.kg,0) AS kg,
            (SELECT string_agg(DISTINCT wh.name, '، ') FROM fabric_rolls fr JOIN warehouses wh ON wh.id=fr.warehouse_id WHERE fr.id=ANY(t.roll_ids)) AS warehouse_names,
            (${add(today)}::date - t.created_at::date) AS age_days
       FROM (${unionSql}) t ${w.length ? 'WHERE ' + w.join(' AND ') : ''}
      ORDER BY t.created_at ${f.sort === 'asc' ? 'ASC' : 'DESC'}, t.no LIMIT 5000`, p)).rows;
  const items = rows.map((r) => ({
    kind: r.kind as 'RESERVATION' | 'DRAFT_SALE' | 'ORDER', id: r.id as string, no: r.no as string, status: r.status as string,
    customerId: r.customer_id as string, customerName: r.customer_name as string, orderId: r.order_id as string | null, orderNo: r.order_no as string | null,
    externalRef: r.external_ref as string | null, createdAt: r.created_at, updatedAt: r.updated_at, userId: r.user_id as string | null, userName: r.user_name as string | null,
    expiresOn: r.expires_on ? new Date(r.expires_on).toISOString().slice(0, 10) : null, notes: r.notes as string | null,
    invoiceId: r.invoice_id as string | null, invoiceNo: r.invoice_no as string | null, sentToAccountingAt: r.sent_to_accounting_at,
    materials: Number(r.materials), rolls: Number(r.rolls), meters: Number(r.meters), kg: Number(r.kg), warehouseNames: r.warehouse_names as string | null, ageDays: Number(r.age_days),
    overdue: !!r.expires_on && new Date(r.expires_on).toISOString().slice(0, 10) < today && !['SOLD', 'CANCELLED'].includes(r.status),
  }));
  const live = items.filter((i) => ACTIVE.includes(i.status as ReservationStatus));
  const summary = {
    activeCount: live.length,
    customers: new Set(live.map((i) => i.customerId)).size,
    rolls: live.reduce((a, i) => a + i.rolls, 0), meters: live.reduce((a, i) => a + i.meters, 0), kg: live.reduce((a, i) => a + i.kg, 0),
    linkedToOrder: live.filter((i) => i.orderId).length, notLinked: live.filter((i) => !i.orderId).length,
    pendingPricing: items.filter((i) => i.status === 'PENDING_PRICING').length, inProcess: items.filter((i) => i.status === 'IN_PROCESS').length,
    overdue: items.filter((i) => i.overdue).length,
  };
  return { items, summary };
}

export async function getReservationDetail(db: PoolClient, company: string, id: string, opts: { events?: boolean } = {}) {
  const h = (await db.query(
    `SELECT sr.*,c.name AS customer_name,o.order_no,w.name AS warehouse_name,u.full_name AS user_name,COALESCE(si.invoice_no, sr.invoice_no_snapshot) AS invoice_no,COALESCE(cu.full_name,cu.username) AS cancelled_by_name,COALESCE(su.full_name,su.username) AS sent_by_name
       FROM stock_reservations sr JOIN customers c ON c.id=sr.customer_id LEFT JOIN customer_orders o ON o.id=sr.customer_order_id
       LEFT JOIN warehouses w ON w.id=sr.warehouse_id LEFT JOIN users u ON u.id=sr.created_by_user_id LEFT JOIN sales_invoices si ON si.id=sr.sales_invoice_id
       LEFT JOIN users cu ON cu.id=sr.cancelled_by_user_id LEFT JOIN users su ON su.id=sr.sent_to_accounting_by
      WHERE sr.company_id=$1 AND sr.id=$2`, [company, id])).rows[0];
  if (!h) fail('الحجز غير موجود', 'NOT_FOUND');
  const rolls = (await db.query(
    `SELECT rr.seq,rr.roll_id,rr.sold_at,rr.removed_at,rr.cancelled_with_doc,rr.order_line_id,fr.barcode,fr.roll_no,fr.batch_no AS lot,fr.entry_basis,fr.length_m::float AS length_m,
            COALESCE(fr.actual_weight_kg,fr.calculated_weight_kg)::float AS weight_kg,${rollIsKgSql('fr')} AS sold_by_kg,fi.id AS item_id,fi.name AS material_name,${commercialItemCodeSql('fi')} AS dsam,
            fc.id AS color_id,fc.name_ar AS color_name,fc.color_code
       FROM stock_reservation_rolls rr JOIN fabric_rolls fr ON fr.id=rr.roll_id LEFT JOIN fabric_items fi ON fi.id=fr.item_id LEFT JOIN fabric_colors fc ON fc.id=fr.color_id
      WHERE rr.company_id=$1 AND rr.reservation_id=$2 ORDER BY rr.seq`, [company, id])).rows;
  const notes = (await db.query(`SELECT n.id,n.body,n.created_at,u.full_name AS user_name FROM stock_reservation_notes n LEFT JOIN users u ON u.id=n.user_id WHERE n.company_id=$1 AND n.reservation_id=$2 ORDER BY n.created_at`, [company, id])).rows;
  const events = opts.events ? (await db.query(`SELECT e.id,e.event_type,e.details,e.created_at,u.full_name AS user_name FROM stock_reservation_events e LEFT JOIN users u ON u.id=e.user_id WHERE e.company_id=$1 AND e.reservation_id=$2 ORDER BY e.created_at`, [company, id])).rows : undefined;
  const active = rolls.filter((r) => !r.removed_at || r.cancelled_with_doc);
  const totals = {
    rolls: active.length,
    meters: active.reduce((a, r) => a + (r.entry_basis === 'WEIGHT' || r.sold_by_kg ? 0 : Number(r.length_m)), 0),
    kg: active.reduce((a, r) => a + (r.entry_basis === 'WEIGHT' ? Number(r.weight_kg ?? r.length_m) : r.sold_by_kg ? Number(r.weight_kg ?? 0) : 0), 0),
  };
  return {
    header: {
      id: h.id, reservationNo: h.reservation_no, status: h.status, customerId: h.customer_id, customerName: h.customer_name, orderId: h.customer_order_id, orderNo: h.order_no,
      externalRef: h.external_ref, warehouseId: h.warehouse_id, warehouseName: h.warehouse_name, expiresOn: h.expires_on ? new Date(h.expires_on).toISOString().slice(0, 10) : null,
      deliveryLocationId: h.delivery_location_id ?? null, deliveryLocationName: h.delivery_location_name ?? null, deliveryLocationUrl: h.delivery_location_url ?? null,
      notes: h.notes, invoiceId: h.sales_invoice_id, invoiceNo: h.invoice_no, sentToAccountingAt: h.sent_to_accounting_at, sentByName: h.sent_by_name ?? null, cancelReason: h.cancel_reason,
      cancelledAt: h.cancelled_at ?? null, cancelledByName: h.cancelled_by_name ?? null,
      createdAt: h.created_at, updatedAt: h.updated_at, userName: h.user_name,
    },
    rolls: rolls.map((r) => ({ seq: r.seq, rollId: r.roll_id, barcode: r.barcode, rollNo: r.roll_no, lot: r.lot, entryBasis: r.entry_basis, soldByKg: !!r.sold_by_kg, lengthM: r.length_m, weightKg: r.weight_kg,
      itemId: r.item_id, materialName: r.material_name, dsam: r.dsam, colorId: r.color_id, colorName: r.color_name, colorCode: r.color_code, sold: !!r.sold_at, removed: !!r.removed_at && !r.cancelled_with_doc, cancelledWithDoc: !!r.cancelled_with_doc, orderLineId: r.order_line_id })),
    totals, notes, events,
  };
}

/** تفاصيل حجز قديم (مسودة بيع حاجزة أو حجز سطور أوردر) بنفس شكل تفاصيل الحجز كي تعمل المعاينة والطباعة والتصدير عليه. */
export async function getLegacyDetail(db: PoolClient, company: string, kind: 'DRAFT_SALE' | 'ORDER', id: string) {
  let header: Record<string, any>; let holdSql: string; let holdParams: unknown[];
  if (kind === 'DRAFT_SALE') {
    const h = (await db.query(
      `SELECT si.id,si.invoice_no,si.customer_id,c.name AS customer_name,si.customer_order_id,o.order_no,si.created_at,si.updated_at,u.full_name AS user_name,si.stock_reservation_id
         FROM sales_invoices si JOIN customers c ON c.id=si.customer_id LEFT JOIN customer_orders o ON o.id=si.customer_order_id LEFT JOIN users u ON u.id=si.created_by_user_id
        WHERE si.company_id=$1 AND si.id=$2 AND si.document_status='DRAFT'`, [company, id])).rows[0];
    if (!h) fail('المسودة غير موجودة', 'NOT_FOUND');
    header = { id: h.id, reservationNo: h.invoice_no, status: 'RESERVED', customerId: h.customer_id, customerName: h.customer_name, orderId: h.customer_order_id, orderNo: h.order_no,
      externalRef: null, warehouseId: null, warehouseName: null, expiresOn: null, notes: 'مسودة بيع حاجزة (حجز قديم)', invoiceId: h.id, invoiceNo: h.invoice_no, createdAt: h.created_at, updatedAt: h.updated_at, userName: h.user_name, legacyKind: kind };
    holdSql = `SELECT ir.roll_id,NULL::uuid AS order_line_id FROM inventory_roll_reservations ir WHERE ir.company_id=$1 AND ir.reference_type='DRAFT_SALE' AND ir.reference_id=$2 AND ir.released_at IS NULL`;
    holdParams = [company, id];
  } else {
    const h = (await db.query(
      `SELECT o.id,o.order_no,o.customer_id,c.name AS customer_name,o.created_at,o.updated_at FROM customer_orders o JOIN customers c ON c.id=o.customer_id WHERE o.company_id=$1 AND o.id=$2`, [company, id])).rows[0];
    if (!h) fail('الأوردر غير موجود', 'NOT_FOUND');
    header = { id: h.id, reservationNo: `أوردر ${h.order_no}`, status: 'RESERVED', customerId: h.customer_id, customerName: h.customer_name, orderId: h.id, orderNo: h.order_no,
      externalRef: null, warehouseId: null, warehouseName: null, expiresOn: null, notes: 'حجز سطور الأوردر (حجز قديم)', invoiceId: null, invoiceNo: null, createdAt: h.created_at, updatedAt: h.updated_at, userName: null, legacyKind: kind };
    holdSql = `SELECT ir.roll_id,ir.reference_id AS order_line_id FROM inventory_roll_reservations ir JOIN customer_order_lines l ON l.id=ir.reference_id AND l.company_id=ir.company_id
                WHERE ir.company_id=$1 AND ir.reference_type='CUSTOMER_ORDER_LINE' AND ir.released_at IS NULL AND l.order_id=$2`;
    holdParams = [company, id];
  }
  const rolls = (await db.query(
    `SELECT h.order_line_id,fr.id AS roll_id,fr.barcode,fr.roll_no,fr.batch_no AS lot,fr.entry_basis,fr.length_m::float AS length_m,
            COALESCE(fr.actual_weight_kg,fr.calculated_weight_kg)::float AS weight_kg,${rollIsKgSql('fr')} AS sold_by_kg,fi.id AS item_id,fi.name AS material_name,${commercialItemCodeSql('fi')} AS dsam,
            fc.id AS color_id,fc.name_ar AS color_name,fc.color_code
       FROM (${holdSql}) h JOIN fabric_rolls fr ON fr.id=h.roll_id LEFT JOIN fabric_items fi ON fi.id=fr.item_id LEFT JOIN fabric_colors fc ON fc.id=fr.color_id
      ORDER BY fr.barcode`, holdParams)).rows;
  const totals = {
    rolls: rolls.length,
    meters: rolls.reduce((a, r) => a + (r.entry_basis === 'WEIGHT' || r.sold_by_kg ? 0 : Number(r.length_m)), 0),
    kg: rolls.reduce((a, r) => a + (r.entry_basis === 'WEIGHT' ? Number(r.weight_kg ?? r.length_m) : r.sold_by_kg ? Number(r.weight_kg ?? 0) : 0), 0),
  };
  return {
    header,
    rolls: rolls.map((r, i) => ({ seq: i + 1, rollId: r.roll_id, barcode: r.barcode, rollNo: r.roll_no, lot: r.lot, entryBasis: r.entry_basis, lengthM: r.length_m, weightKg: r.weight_kg,
      itemId: r.item_id, materialName: r.material_name, dsam: r.dsam, colorId: r.color_id, colorName: r.color_name, colorCode: r.color_code, sold: false, removed: false, orderLineId: r.order_line_id })),
    totals, notes: [], events: undefined,
  };
}

/**
 * تحويل مسودة بيع حاجزة (حجز قديم) إلى حجز مُدار: يُنشأ ترويسة حجز تشير لنفس المسودة (لا نسخ ولا فاتورة جديدة)،
 * ويُنقل مالك قفل كل توب من المسودة إلى الحجز في نفس الصف (لا فجوة تُسمح لغيره بالسطو)، ورقم الفاتورة الأصلي يبقى مرجعاً.
 */
export async function adoptDraftSale(db: PoolClient, company: string, user: string | null, invoiceId: string) {
  const inv = (await db.query(
    `SELECT id,invoice_no,customer_id,customer_order_id,document_status,stock_reservation_id,created_by_user_id FROM sales_invoices WHERE company_id=$1 AND id=$2 FOR UPDATE`, [company, invoiceId])).rows[0];
  if (!inv) fail('المسودة غير موجودة', 'NOT_FOUND');
  if (inv.document_status !== 'DRAFT') fail('الفاتورة ليست مسودة', 'INVALID_STATE');
  if (inv.stock_reservation_id) fail('المسودة مرتبطة بحجز مُدار بالفعل', 'INVALID_STATE');
  const holds = (await db.query(
    `SELECT ir.id,ir.roll_id,l.customer_order_line_id FROM inventory_roll_reservations ir
       LEFT JOIN sales_invoice_lines l ON l.company_id=ir.company_id AND l.invoice_id=$2 AND l.fabric_roll_id=ir.roll_id
      WHERE ir.company_id=$1 AND ir.reference_type='DRAFT_SALE' AND ir.reference_id=$2 AND ir.released_at IS NULL ORDER BY ir.roll_id FOR UPDATE OF ir`, [company, invoiceId])).rows;
  if (!holds.length) fail('لا أتواب محجوزة لهذه المسودة');
  const no = await generateSequentialDocumentNo(db, company, 'STOCK_RESERVATION');
  const res = (await db.query(
    `INSERT INTO stock_reservations(company_id,reservation_no,customer_id,customer_order_id,external_ref,status,notes,sales_invoice_id,created_by_user_id,updated_by_user_id)
     VALUES($1,$2,$3,$4,$5,'RESERVED',$6,$7,$8,$9) RETURNING id`,
    [company, no, inv.customer_id, inv.customer_order_id, inv.invoice_no, `محوّل من مسودة البيع ${inv.invoice_no}`, invoiceId, inv.created_by_user_id ?? user, user])).rows[0];
  let seq = 0;
  for (const h of holds) {
    await db.query(`UPDATE inventory_roll_reservations SET reference_type='STOCK_RESERVATION',reference_id=$3,reference_no=$4 WHERE id=$1 AND company_id=$2`, [h.id, company, res.id, no]);
    await db.query('INSERT INTO stock_reservation_rolls(company_id,reservation_id,roll_id,seq,order_line_id,added_by_user_id) VALUES($1,$2,$3,$4,$5,$6)', [company, res.id, h.roll_id, ++seq, h.customer_order_line_id ?? null, user]);
  }
  await db.query('UPDATE sales_invoices SET stock_reservation_id=$3 WHERE company_id=$1 AND id=$2', [company, invoiceId, res.id]);
  await logEvent(db, company, user, res.id, 'ADOPTED', { from: 'DRAFT_SALE', invoiceNo: inv.invoice_no, rolls: holds.length });
  return { id: res.id as string, reservationNo: no, invoiceNo: inv.invoice_no as string };
}

/**
 * تحويل حجوزات سطور أوردر قديمة (CUSTOMER_ORDER_LINE) إلى حجز مُدار واحد للأوردر:
 * نفس الأتواب ونفس قفل كل توب (يُنقل مالكه في الصف نفسه بلا فجوة)، ويُحفظ سطر الأوردر لكل توب.
 */
export async function adoptOrderHolds(db: PoolClient, company: string, user: string | null, orderId: string) {
  const ord = (await db.query('SELECT id,order_no,customer_id FROM customer_orders WHERE company_id=$1 AND id=$2 FOR UPDATE', [company, orderId])).rows[0];
  if (!ord) fail('الأوردر غير موجود', 'NOT_FOUND');
  const holds = (await db.query(
    `SELECT ir.id,ir.roll_id,ir.reference_id AS order_line_id FROM inventory_roll_reservations ir
       JOIN customer_order_lines l ON l.id=ir.reference_id AND l.company_id=ir.company_id
      WHERE ir.company_id=$1 AND ir.reference_type='CUSTOMER_ORDER_LINE' AND ir.released_at IS NULL AND l.order_id=$2
      ORDER BY ir.roll_id FOR UPDATE OF ir`, [company, orderId])).rows;
  if (!holds.length) fail('لا أتواب محجوزة على سطور هذا الأوردر');
  const no = await generateSequentialDocumentNo(db, company, 'STOCK_RESERVATION');
  const res = (await db.query(
    `INSERT INTO stock_reservations(company_id,reservation_no,customer_id,customer_order_id,external_ref,status,notes,created_by_user_id,updated_by_user_id)
     VALUES($1,$2,$3,$4,$5,'RESERVED',$6,$7,$7) RETURNING id`,
    [company, no, ord.customer_id, orderId, `أوردر ${ord.order_no}`, `محوّل من حجز سطور الأوردر ${ord.order_no}`, user])).rows[0];
  let seq = 0;
  for (const h of holds) {
    await db.query(`UPDATE inventory_roll_reservations SET reference_type='STOCK_RESERVATION',reference_id=$3,reference_no=$4 WHERE id=$1 AND company_id=$2`, [h.id, company, res.id, no]);
    await db.query('INSERT INTO stock_reservation_rolls(company_id,reservation_id,roll_id,seq,order_line_id,added_by_user_id) VALUES($1,$2,$3,$4,$5,$6)', [company, res.id, h.roll_id, ++seq, h.order_line_id, user]);
  }
  await logEvent(db, company, user, res.id, 'ADOPTED', { from: 'ORDER', orderNo: ord.order_no, rolls: holds.length });
  return { id: res.id as string, reservationNo: no, orderNo: ord.order_no as string };
}

/** التوب محجوز لمن؟ (يُعرض في سجل الأتواب/البحث بالباركود حسب الصلاحيات). */
export async function getRollReservationInfo(db: PoolClient, company: string, rollId: string) {
  const r = (await db.query(
    `SELECT ir.reference_type,ir.reference_no,ir.reference_id,
            sr.id AS res_id,sr.reservation_no,c.name AS customer_name,o.order_no
       FROM inventory_roll_reservations ir
       LEFT JOIN stock_reservations sr ON ir.reference_type='STOCK_RESERVATION' AND sr.id=ir.reference_id
       LEFT JOIN customers c ON c.id=sr.customer_id LEFT JOIN customer_orders o ON o.id=sr.customer_order_id
      WHERE ir.company_id=$1 AND ir.roll_id=$2 AND ir.released_at IS NULL`, [company, rollId])).rows[0];
  return r ? { type: r.reference_type as string, no: r.reference_no as string, reservationId: r.res_id as string | null, customerName: r.customer_name as string | null, orderNo: r.order_no as string | null } : null;
}


// ───────────────────────── دورة المخزن ↔ المحاسبة ─────────────────────────
/** إرسال الحجز للتسعير والفوترة: تبقى الأتواب محجوزة، وتُنشأ مسودة بيع واحدة مرتبطة (لا نسخ مكررة). */
export async function sendToAccounting(db: PoolClient, company: string, user: string | null, id: string) {
  const res = await loadForUpdate(db, company, id);
  if (res.status === 'DRAFT') fail('أكّد الحجز أولاً ثم أرسله للمحاسبة', 'INVALID_STATE');
  if (!['RESERVED', 'RETURNED', 'PARTIALLY_SOLD'].includes(res.status)) fail('لا يمكن الإرسال للمحاسبة في هذه الحالة', 'INVALID_STATE');
  let overOrder: boolean | undefined;
  if (res.customer_order_id) {
    const linked = await autoAssignRollsToOrderLines(db, company, res, { skipManuallyUnlinked: true });
    if (linked > 0) {
      overOrder = (await checkOverOrder(db, company, res.customer_order_id, true)).over;
    }
  }
  const rolls = (await db.query(
    `SELECT rr.roll_id, rr.order_line_id, fr.barcode
       FROM stock_reservation_rolls rr
       JOIN fabric_rolls fr ON fr.id=rr.roll_id AND fr.company_id=$2
      WHERE rr.reservation_id=$1 AND rr.company_id=$2 AND rr.removed_at IS NULL AND rr.sold_at IS NULL
      ORDER BY rr.seq`, [id, company])).rows;
  if (!rolls.length) fail('لا توجد أتواب غير مباعة في الحجز');
  const unlinkedRollBarcodes = res.customer_order_id
    ? rolls.filter((r) => !r.order_line_id).map((r) => String(r.barcode ?? '').trim()).filter(Boolean)
    : [];
  const warning = unlinkedRollBarcodes.length
    ? `تنبيه: لم يتطابق التوب مع سطر مؤكد في الطلبية وبقي بسعر 0 بانتظار التسعير (${unlinkedRollBarcodes.join('، ')})`
    : null;
  let invoiceId: string | null = res.sales_invoice_id;
  if (invoiceId) {
    const st = (await db.query('SELECT document_status FROM sales_invoices WHERE company_id=$1 AND id=$2', [company, invoiceId])).rows[0]?.document_status;
    if (st !== 'DRAFT') invoiceId = null; // فاتورة سابقة معتمدة (بيع جزئي): تُنشأ مسودة جديدة للمتبقي
  }
  let invoiceNo: string | null = null;
  if (!invoiceId) {
    const inv = await createDraftSalesInvoiceForRolls(db, company, user, {
      customerId: res.customer_id, customerOrderId: res.customer_order_id, stockReservationId: id,
      notes: `مسودة بيع من حجز البضاعة ${res.reservation_no}`,
      rolls: rolls.map((r) => ({ rollId: r.roll_id, customerOrderLineId: r.order_line_id })),
    });
    invoiceId = inv.id; invoiceNo = inv.invoiceNo;
    await copyLocationToInvoice(db, company, 'reservation', id, inv.id);
  } else {
    await copyLocationToInvoice(db, company, 'reservation', id, invoiceId);
    invoiceNo = (await db.query('SELECT invoice_no FROM sales_invoices WHERE company_id=$1 AND id=$2', [company, invoiceId])).rows[0]?.invoice_no ?? null;
    await reconcileLinkedDraft(db, company, user, res);
  }
  const changes = res.status === 'RETURNED' ? await warehouseChangesSince(db, id) : null;
  await touch(db, company, user, id, `status='PENDING_PRICING',sales_invoice_id=$3,sent_to_accounting_at=clock_timestamp(),sent_to_accounting_by=$4`, [invoiceId, user]);
  await logEvent(db, company, user, id, 'SENT_TO_ACCOUNTING', {
    invoiceId,
    invoiceNo,
    rolls: rolls.length,
    warehouseChanges: changes,
    ...(overOrder !== undefined ? { overOrder } : {}),
    ...(unlinkedRollBarcodes.length ? { unlinkedRollBarcodes } : {}),
  });
  const changeText = changes ? `تعديلات المخزن: أُزيل ${changes.removed.length} · أُضيف ${changes.added.length} (يحتاج تسعيراً)${changes.removed.length ? ` · المُزال: ${changes.removed.join('، ')}` : ''}${changes.added.length ? ` · المُضاف: ${changes.added.join('، ')}` : ''}` : null;
  const noteParts = [changeText, warning].filter(Boolean);
  if (noteParts.length) await db.query('INSERT INTO stock_reservation_notes(company_id,reservation_id,body,user_id) VALUES($1,$2,$3,$4)', [company, id, noteParts.join(' · '), user]);
  await notifyReservation(db, company, id, 'SENT', 'ACCOUNTING', null,
    `طلب بانتظار التسعير — الحجز ${res.reservation_no}`,
    `العميل: ${(await db.query('SELECT name FROM customers WHERE company_id=$1 AND id=$2', [company, res.customer_id])).rows[0]?.name ?? ''}${res.customer_order_id ? ` · أوردر ${(await db.query('SELECT order_no FROM customer_orders WHERE company_id=$1 AND id=$2', [company, res.customer_order_id])).rows[0]?.order_no}` : ''}${changeText ? ` · ${changeText}` : ''}${warning ? ` · ${warning}` : ''}`);
  return { invoiceId, invoiceNo, unlinkedRollBarcodes, warning };
}

export async function startProcessing(db: PoolClient, company: string, user: string | null, id: string) {
  const res = await loadForUpdate(db, company, id);
  if (res.status === 'IN_PROCESS') return; // بدء مكرر لا يضر
  if (res.status !== 'PENDING_PRICING') fail('الطلب ليس بانتظار التسعير', 'INVALID_STATE');
  await touch(db, company, user, id, `status='IN_PROCESS'`);
  await logEvent(db, company, user, id, 'PROCESSING_STARTED', {});
  await notifyReservation(db, company, id, 'PROCESSING', 'USER', res.created_by_user_id, `بدأ المحاسب معالجة الحجز ${res.reservation_no}`, null);
}

/** إعادة الطلب للمخزن للتعديل: الأتواب تبقى محجوزة ومسودة الفاتورة تبقى كما هي (أسعار وعملة وخصومات وملاحظات) ولا تُحذف ولا تُكرَّر. */
export async function sendBackToWarehouse(db: PoolClient, company: string, user: string | null, id: string, reason: string) {
  const res = await loadForUpdate(db, company, id);
  if (!['PENDING_PRICING', 'IN_PROCESS'].includes(res.status)) fail('الطلب ليس لدى المحاسبة', 'INVALID_STATE');
  if (!reason.trim()) fail('سبب الإعادة مطلوب');
  let keptInvoice: string | null = null;
  if (res.sales_invoice_id) {
    const inv = (await db.query('SELECT invoice_no,document_status FROM sales_invoices WHERE company_id=$1 AND id=$2', [company, res.sales_invoice_id])).rows[0];
    if (inv?.document_status === 'DRAFT') keptInvoice = inv.invoice_no;
  }
  await touch(db, company, user, id, keptInvoice ? `status='RETURNED'` : `status='RETURNED',sales_invoice_id=NULL`);
  await db.query('INSERT INTO stock_reservation_notes(company_id,reservation_id,body,user_id) VALUES($1,$2,$3,$4)', [company, id, `إعادة للمخزن: ${reason.trim()}`, user]);
  await logEvent(db, company, user, id, 'RETURNED_TO_WAREHOUSE', { reason: reason.trim(), keptDraftInvoice: keptInvoice });
  await notifyReservation(db, company, id, 'RETURNED', 'USER', res.created_by_user_id, `أُعيد الحجز ${res.reservation_no} للمخزن`, reason.trim());
}

/** ملخص تغييرات المخزن على الحجز منذ آخر إعادة له (للمحاسب عند الإرسال مجدداً). */
async function warehouseChangesSince(db: PoolClient, id: string) {
  const since = (await db.query(`SELECT max(created_at) AS t FROM stock_reservation_events WHERE reservation_id=$1 AND event_type='RETURNED_TO_WAREHOUSE'`, [id])).rows[0]?.t;
  if (!since) return null;
  const ev = (await db.query(`SELECT details FROM stock_reservation_events WHERE reservation_id=$1 AND event_type='INVOICE_RECONCILED' AND created_at>$2 ORDER BY created_at`, [id, since])).rows;
  if (!ev.length) return { removed: [] as string[], added: [] as string[], needsPricing: [] as string[], totalBefore: null as number | null, totalAfter: null as number | null };
  const removed = new Set<string>(); const added = new Map<string, number | null>();
  for (const e of ev) {
    for (const b of e.details?.removed ?? []) { if (added.has(b)) added.delete(b); else removed.add(b); }
    for (const a of e.details?.added ?? []) { if (removed.has(a.barcode)) removed.delete(a.barcode); else added.set(a.barcode, a.suggestedUnitPrice ?? null); }
  }
  return { removed: [...removed], added: [...added.keys()], needsPricing: [...added.keys()], totalBefore: ev[0].details?.totalBefore ?? null, totalAfter: ev[ev.length - 1].details?.totalAfter ?? null };
}

export async function addNote(db: PoolClient, company: string, user: string | null, id: string, body: string) {
  await loadForUpdate(db, company, id);
  const text = body.trim();
  if (!text) fail('نص الملاحظة مطلوب');
  if (text.length > 1000) fail('الملاحظة طويلة');
  const n = (await db.query('INSERT INTO stock_reservation_notes(company_id,reservation_id,body,user_id) VALUES($1,$2,$3,$4) RETURNING id', [company, id, text, user])).rows[0];
  await logEvent(db, company, user, id, 'NOTE_ADDED', {});
  return { id: n.id as string };
}

/**
 * إشعار «حجز متأخر»: مرة واحدة لكل حجز ولكل تاريخ انتهاء (تمديد الحجز ثم تأخره يولّد إشعاراً جديداً).
 * لا تحرير تلقائي للأتواب أبداً. يُستدعى بتحفّظ (مرة كل 5 دقائق للشركة) من جلب الإشعارات.
 */
const lastOverdueScan = new Map<string, number>();
export async function scanOverdueReservations(db: PoolClient, company: string, force = false) {
  const now = Date.now();
  if (!force && now - (lastOverdueScan.get(company) ?? 0) < 5 * 60_000) return 0;
  lastOverdueScan.set(company, now);
  const r = await db.query(
    `INSERT INTO stock_reservation_notifications(company_id,reservation_id,kind,audience,target_user_id,title,detail)
     SELECT sr.company_id, sr.id, 'OVERDUE', CASE WHEN sr.created_by_user_id IS NULL THEN 'ACCOUNTING' ELSE 'USER' END, sr.created_by_user_id,
            'حجز متأخر — ' || sr.reservation_no,
            'انتهى موعد الحجز ' || to_char(sr.expires_on,'YYYY-MM-DD') || ' — مدّد أو ألغِ أو أرسل للمحاسبة (لم تُحرَّر الأتواب تلقائياً)'
       FROM stock_reservations sr
      WHERE sr.company_id=$1 AND sr.expires_on < $2::date AND sr.status = ANY($3::text[])
        AND NOT EXISTS (SELECT 1 FROM stock_reservation_notifications n WHERE n.reservation_id=sr.id AND n.kind='OVERDUE'
                          AND n.detail LIKE '%' || to_char(sr.expires_on,'YYYY-MM-DD') || '%')`,
    [company, todayYmd(), ACTIVE]);
  return r.rowCount ?? 0;
}

export async function listNotifications(db: PoolClient, company: string, user: string, isAccounting: boolean) {
  await scanOverdueReservations(db, company);
  const rows = (await db.query(
    `SELECT n.id,n.reservation_id,n.kind,n.audience,n.title,n.detail,n.created_at,(r.user_id IS NOT NULL) AS read,sr.sales_invoice_id AS invoice_id
       FROM stock_reservation_notifications n LEFT JOIN stock_reservations sr ON sr.id=n.reservation_id LEFT JOIN stock_reservation_notification_reads r ON r.notification_id=n.id AND r.user_id=$2
      WHERE n.company_id=$1 AND ((n.audience='ACCOUNTING' AND $3::boolean) OR (n.audience='USER' AND n.target_user_id=$2))
      ORDER BY n.created_at DESC LIMIT 50`, [company, user, isAccounting])).rows;
  return { items: rows.map((r) => ({ id: r.id, reservationId: r.reservation_id, invoiceId: r.invoice_id ?? null, kind: r.kind, audience: r.audience, title: r.title, detail: r.detail, createdAt: r.created_at, read: r.read })), unread: rows.filter((r) => !r.read).length };
}

export async function markNotificationRead(db: PoolClient, company: string, user: string, id: string) {
  await db.query(`INSERT INTO stock_reservation_notification_reads(notification_id,user_id) SELECT n.id,$3 FROM stock_reservation_notifications n WHERE n.company_id=$1 AND n.id=$2 ON CONFLICT DO NOTHING`, [company, id, user]);
}

/** ملخص مالي لمن يملك التسعير فقط: إجمالي مسودة/فاتورة البيع المرتبطة. */
export async function getInvoiceFinance(db: PoolClient, company: string, invoiceId: string | null) {
  if (!invoiceId) return null;
  const r = (await db.query('SELECT id,invoice_no,document_status,total_amount::float AS total,currency_code FROM sales_invoices WHERE company_id=$1 AND id=$2', [company, invoiceId])).rows[0];
  return r ? { id: r.id, invoiceNo: r.invoice_no, status: r.document_status, total: r.total, currency: r.currency_code } : null;
}

/**
 * استرجاع الحجز من المحاسبة قبل بدء المعالجة (زر «استرجاع للحجز» لموظف المستودع).
 * - لم يبدأ المحاسب ولم يُحفظ تسعير: استرجاع مباشر → «محجوز»، الأتواب تبقى محجوزة، والفاتورة والحجز بنفس الرقم، وتُزال من طلبات التسعير.
 * - بدأت المعالجة أو حُفظ تسعير: لا استرجاع مباشر؛ يُرسل طلب موافقة للمحاسب (ينفّذه بزر «إعادة للمخزن» الحالي).
 */
export async function recallToReservation(db: PoolClient, company: string, user: string | null, id: string, reason?: string) {
  const res = await loadForUpdate(db, company, id);
  if (res.status === 'RESERVED' || res.status === 'RETURNED') return { mode: 'ALREADY' as const };
  if (!['PENDING_PRICING', 'IN_PROCESS'].includes(res.status)) fail('الحجز ليس لدى المحاسبة', 'INVALID_STATE');
  let priced = false;
  if (res.sales_invoice_id) {
    priced = (await db.query('SELECT 1 FROM sales_invoice_lines WHERE company_id=$1 AND invoice_id=$2 AND unit_price>0 LIMIT 1', [company, res.sales_invoice_id])).rows.length > 0;
  }
  const why = (reason ?? '').trim();
  if (res.status === 'IN_PROCESS' || priced) {
    await db.query('INSERT INTO stock_reservation_notes(company_id,reservation_id,body,user_id) VALUES($1,$2,$3,$4)', [company, id, `طلب استرجاع للحجز من المخزن${why ? `: ${why}` : ''}`, user]);
    await logEvent(db, company, user, id, 'RECALL_REQUESTED', { reason: why, status: res.status });
    await notifyReservation(db, company, id, 'RECALL_REQUEST', 'ACCOUNTING', null, `طلب استرجاع الحجز ${res.reservation_no} للتعديل`, why || 'بدأت المعالجة أو حُفظ تسعير — يلزم موافقتك: استخدم «إعادة للمخزن»');
    return { mode: 'REQUESTED' as const };
  }
  await touch(db, company, user, id, `status='RESERVED'`);
  await db.query('INSERT INTO stock_reservation_notes(company_id,reservation_id,body,user_id) VALUES($1,$2,$3,$4)', [company, id, `استرجاع للحجز من المخزن قبل التسعير${why ? `: ${why}` : ''}`, user]);
  await logEvent(db, company, user, id, 'RECALLED_BY_WAREHOUSE', { reason: why, keptInvoiceId: res.sales_invoice_id });
  await notifyReservation(db, company, id, 'RECALLED', 'ACCOUNTING', null, `استرجع المخزن الحجز ${res.reservation_no} للتعديل`, 'أُزيل من طلبات التسعير حتى إعادة إرساله');
  return { mode: 'DIRECT' as const };
}
