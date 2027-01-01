import type { PoolClient } from 'pg';
import { createSalesInvoice } from './salesInvoiceService.js';
import { todayYmd } from '../utils/businessDate.js';
import { effectiveDefaultCurrency } from '../utils/defaultCurrency.js';
import { draftRollSale } from '../utils/saleUnit.js';

const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };

/**
 * «بيع جماعي» من أي شاشة إدخال: ينشئ فاتورة بيع **مسودة** (غير مُرحَّلة) للعميل المختار بالأتواب المحدَّدة.
 * الأسعار اختيارية (0 = بانتظار التسعير): تظهر المسودة تلقائياً في إشعارات «فواتير بحاجة إلى تسعير» لمن لديه صلاحية الفوترة والتسعير،
 * ويحجز النظام الأتواب للمسودة. لا قيد محاسبي ولا اعتماد هنا؛ التسعير والاعتماد من المحاسب/المدير.
 * الأتواب المُدخلة بالوزن تُباع بالكيلو (قماش بالكيلو)، وغيرها بالمتر.
 */
export async function createDraftSalesInvoiceForRolls(
  client: PoolClient, companyId: string, userId: string | null,
  input: { customerId: string; rolls: Array<{ rollId: string; unitPrice?: number; customerOrderLineId?: string | null }>; notes: string; customerOrderId?: string | null; stockReservationId?: string },
): Promise<{ id: string; invoiceNo: string; unlinkedRollBarcodes: string[]; warning: string | null }> {
  if (!input.rolls.length) fail('لا أتواب للبيع');
  if (new Set(input.rolls.map((r) => r.rollId)).size !== input.rolls.length) fail('توب مكرر في البيع');
  const cust = await client.query('SELECT 1 FROM customers WHERE id=$1 AND company_id=$2', [input.customerId, companyId]);
  if (!cust.rows.length) fail('العميل غير موجود', 'NOT_FOUND');
  const rows = (await client.query(
    `SELECT fr.id, fr.barcode, fr.status, fr.warehouse_id, fr.entry_basis, fr.length_m::float AS length_m, COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg)::float AS kg,
            fi.unit AS item_unit,
            COALESCE(NULLIF(BTRIM(fi.supplier_code), ''), fi.internal_code) AS design_code
       FROM fabric_rolls fr
       LEFT JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
      WHERE fr.company_id=$1 AND fr.id = ANY($2::uuid[]) FOR UPDATE OF fr`, [companyId, input.rolls.map((r) => r.rollId)])).rows;
  if (rows.length !== input.rolls.length) fail('أحد الأتواب غير موجود', 'NOT_FOUND');
  const ownHeld = new Map<string, boolean>();
  if (input.stockReservationId) {
    for (const h of (await client.query(`SELECT roll_id FROM inventory_roll_reservations WHERE company_id=$1 AND reference_type='STOCK_RESERVATION' AND reference_id=$2 AND released_at IS NULL`, [companyId, input.stockReservationId])).rows) ownHeld.set(h.roll_id, true);
  }
  const orderLineIds = Array.from(new Set(input.rolls.map((r) => r.customerOrderLineId).filter((x): x is string => Boolean(x))));
  const orderLinePrice = new Map<string, number>();
  if (orderLineIds.length) {
    const olRows = await client.query<{ id: string; price: string | null; dsam_number: string | null }>(
      `SELECT id, price::text AS price, dsam_number FROM customer_order_lines WHERE company_id=$1 AND id = ANY($2::uuid[])`,
      [companyId, orderLineIds],
    );
    for (const ol of olRows.rows) {
      const p = Number(ol.price);
      if (Number.isFinite(p) && p > 0) orderLinePrice.set(String(ol.id), p);
    }
  }
  const lineOf = new Map(input.rolls.map((r) => [r.rollId, r.customerOrderLineId ?? null]));
  const price = new Map(input.rolls.map((r) => [r.rollId, Math.max(0, Number(r.unitPrice) || 0)]));
  const lines = input.rolls.map((x) => {
    const r = rows.find((y) => y.id === x.rollId)!;
    const heldByOwnReservation = r.status === 'RESERVED' && !!input.stockReservationId && !!ownHeld.get(r.id);
    if (r.status !== 'AVAILABLE' && !heldByOwnReservation) fail(`التوب ${r.barcode} غير متاح للبيع (الحالة: ${r.status})`, 'INVALID_STATE');
    // وحدة وكمية السطر من تعريف الخامة (لا تبديل تلقائي؛ التعارض/نقص الوزن = خطأ واضح)
    const sale = draftRollSale(r);
    const kg = sale.unit === 'kg';
    const quantity = sale.quantity;
    const olId = lineOf.get(r.id) ?? null;
    const explicitPrice = price.get(r.id) ?? 0;
    const unitPrice = explicitPrice > 0 ? explicitPrice : (olId ? (orderLinePrice.get(olId) ?? 0) : 0);
    const designCode = r.design_code ? String(r.design_code).trim() : '';
    return {
      fabricRollId: r.id,
      ...(olId ? { customerOrderLineId: olId } : {}),
      quantity,
      unit: (kg ? 'kg' : 'meter') as 'kg' | 'meter',
      ...(kg ? { commodityType: 'FABRIC' as const } : {}),
      unitPrice,
      lineTotal: Math.round(quantity * unitPrice * 100) / 100,
      ...(designCode ? { metadata: { designCode } } : {}),
    };
  });
  const unlinkedRollBarcodes = input.customerOrderId
    ? input.rolls
        .filter((x) => !lineOf.get(x.rollId))
        .map((x) => String(rows.find((y) => y.id === x.rollId)?.barcode ?? '').trim())
        .filter(Boolean)
    : [];
  const warning = unlinkedRollBarcodes.length
    ? `تنبيه: لم يتطابق التوب مع سطر مؤكد في الطلبية وبقي بسعر 0 بانتظار التسعير (${unlinkedRollBarcodes.join('، ')})`
    : null;
  const subtotal = Math.round(lines.reduce((a, l) => a + l.lineTotal, 0) * 100) / 100;
  const cur = effectiveDefaultCurrency((await client.query('SELECT default_currency_code FROM companies WHERE id=$1', [companyId])).rows[0]?.default_currency_code);
  const inv = await createSalesInvoice(client, companyId, userId, {
    invoiceNo: 'AUTO', invoiceDate: todayYmd(), customerId: input.customerId, warehouseId: rows[0].warehouse_id, currencyCode: cur,
    subtotal, discountTotal: 0, taxTotal: 0, totalAmount: subtotal, paidAmount: 0, remainingAmount: subtotal,
    notes: input.notes, lines, confirm: false, ...(input.customerOrderId ? { customerOrderId: input.customerOrderId } : {}),
  }, input.stockReservationId ? { stockReservationId: input.stockReservationId } : {});
  return { id: inv.id, invoiceNo: inv.invoiceNo, unlinkedRollBarcodes, warning };
}
