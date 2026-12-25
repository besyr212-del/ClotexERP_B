import type { PoolClient } from 'pg';
import { z } from 'zod';
import { generateSequentialDocumentNo } from '../utils/documentNumbers.js';
import { assertSupplier } from './externalMfgService.js';

/**
 * بيع المواد لجهة التصنيع ثم شراء الناتج: أمر ربط يجمع فواتير البيع (خروج المواد فعلياً وقيدها على حساب الجهة بمسار
 * فواتير البيع الحالي) وفواتير الشراء (دخول الناتج بسعر الشراء). الربط مرجعي فقط: لا يولّد قيوداً ولا حركات مخزون
 * ولا يعدّل تكلفة أي توب — فتكلفة الناتج تأتي من فاتورة الشراء وحدها ولا تُضاف إليها قيمة المواد المباعة.
 */
type Db = PoolClient;
const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };
const uuid = z.string().uuid();

export async function createSellBuyOrder(db: Db, companyId: string, userId: string, raw: unknown) {
  const i = z.object({ supplierId: uuid, processKind: z.enum(['WEAVING', 'CIRCULAR', 'DYEING', 'OTHER']).default('OTHER'), notes: z.string().trim().max(2000).optional() }).strict().parse(raw);
  const sup = await assertSupplier(db, companyId, i.supplierId);
  if (!sup.is_active) fail('المورد غير نشط');
  const orderNo = await generateSequentialDocumentNo(db, companyId, 'SELL_BUY_ORDER');
  const r = (await db.query(`INSERT INTO external_sell_buy_orders(company_id, order_no, supplier_id, process_kind, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
    [companyId, orderNo, i.supplierId, i.processKind, i.notes || null, userId])).rows[0];
  return { id: r.id as string, orderNo };
}

export async function linkSellBuyDoc(db: Db, companyId: string, userId: string, orderId: string, raw: unknown) {
  const parsed = z.object({ docType: z.enum(['SALES', 'PURCHASE']), invoiceId: uuid.optional(), invoiceNo: z.string().trim().min(1).max(100).optional() }).strict()
    .refine((d) => !!d.invoiceId || !!d.invoiceNo, 'حدّد رقم الفاتورة').parse(raw);
  let invoiceId = parsed.invoiceId;
  if (!invoiceId) {
    const t = parsed.docType === 'SALES' ? 'sales_invoices' : 'purchase_invoices';
    const f = (await db.query(`SELECT id FROM ${t} WHERE company_id=$1 AND invoice_no=$2`, [companyId, parsed.invoiceNo])).rows[0];
    if (!f) fail(parsed.docType === 'SALES' ? 'فاتورة البيع غير موجودة' : 'فاتورة الشراء غير موجودة', 'NOT_FOUND');
    invoiceId = f.id as string;
  }
  const i = { docType: parsed.docType, invoiceId: invoiceId as string };
  const order = (await db.query('SELECT id, supplier_id, status FROM external_sell_buy_orders WHERE id=$1 AND company_id=$2 FOR UPDATE', [orderId, companyId])).rows[0];
  if (!order) fail('الأمر غير موجود', 'NOT_FOUND');
  if (order.status !== 'OPEN') fail('الأمر مغلق');
  if (i.docType === 'PURCHASE') {
    const inv = (await db.query('SELECT supplier_id, document_status FROM purchase_invoices WHERE id=$1 AND company_id=$2', [i.invoiceId, companyId])).rows[0];
    if (!inv) fail('فاتورة الشراء غير موجودة', 'NOT_FOUND');
    if (inv.document_status === 'VOIDED') fail('فاتورة الشراء ملغاة');
    if (inv.supplier_id !== order.supplier_id) fail('فاتورة الشراء ليست لنفس جهة التصنيع');
  } else {
    const inv = (await db.query<{ document_status: string; customer_id: string; customer_name: string | null; customer_code: string | null; customer_phone: string | null }>(
      `SELECT si.document_status, si.customer_id, c.name AS customer_name, c.code AS customer_code, c.phone AS customer_phone
         FROM sales_invoices si
         JOIN customers c ON c.id = si.customer_id AND c.company_id = si.company_id
        WHERE si.id = $1 AND si.company_id = $2`,
      [i.invoiceId, companyId],
    )).rows[0];
    if (!inv) fail('فاتورة البيع غير موجودة', 'NOT_FOUND');
    if (inv.document_status === 'VOIDED') fail('فاتورة البيع ملغاة');
    const sup = (await db.query<{ name: string | null; code: string | null; phone: string | null }>(
      `SELECT name, code, phone FROM suppliers WHERE id = $1 AND company_id = $2`,
      [order.supplier_id, companyId],
    )).rows[0];
    const norm = (v: string | null | undefined) => String(v ?? '').trim().toLocaleLowerCase();
    const normPhone = (v: string | null | undefined) => String(v ?? '').replace(/\D+/g, '');
    const sameName = Boolean(norm(inv.customer_name) && norm(sup?.name) && norm(inv.customer_name) === norm(sup?.name));
    const sameCode = Boolean(norm(inv.customer_code) && norm(sup?.code) && norm(inv.customer_code) === norm(sup?.code));
    const samePhone = Boolean(normPhone(inv.customer_phone) && normPhone(sup?.phone) && normPhone(inv.customer_phone) === normPhone(sup?.phone));
    if (!sameName && !sameCode && !samePhone) {
      fail('فاتورة البيع مرتبطة بعميل لا يطابق جهة التصنيع المحددة في أمر البيع/الشراء (SB)');
    }
  }
  try {
    await db.query('SAVEPOINT sb_link');
    await db.query('INSERT INTO external_sell_buy_docs(company_id, order_id, doc_type, invoice_id, created_by) VALUES ($1,$2,$3,$4,$5)', [companyId, orderId, i.docType, i.invoiceId, userId]);
    await db.query('RELEASE SAVEPOINT sb_link');
  } catch (e) {
    await db.query('ROLLBACK TO SAVEPOINT sb_link');
    if ((e as { code?: string }).code === '23505') fail('الفاتورة مرتبطة بأمر آخر بالفعل', 'DUPLICATE');
    throw e;
  }
  return { ok: true };
}

export async function unlinkSellBuyDoc(db: Db, companyId: string, orderId: string, docId: string) {
  const order = (await db.query('SELECT status FROM external_sell_buy_orders WHERE id=$1 AND company_id=$2', [orderId, companyId])).rows[0];
  if (!order) fail('الأمر غير موجود', 'NOT_FOUND');
  if (order.status !== 'OPEN') fail('الأمر مغلق');
  await db.query('DELETE FROM external_sell_buy_docs WHERE id=$1 AND order_id=$2 AND company_id=$3', [docId, orderId, companyId]);
}

export async function closeSellBuyOrder(db: Db, companyId: string, orderId: string) {
  const r = await db.query(`UPDATE external_sell_buy_orders SET status='CLOSED' WHERE id=$1 AND company_id=$2 AND status='OPEN' RETURNING id`, [orderId, companyId]);
  if (!r.rows.length) fail('الأمر غير موجود أو مغلق', 'NOT_FOUND');
}

export async function listSellBuyOrders(db: Pick<PoolClient, 'query'>, companyId: string) {
  return (await db.query(
    `SELECT o.id, o.order_no, o.status, o.process_kind, s.name AS supplier_name, o.created_at::text AS created_at,
            (SELECT count(*)::int FROM external_sell_buy_docs d WHERE d.order_id=o.id AND d.doc_type='SALES') AS sales_docs,
            (SELECT count(*)::int FROM external_sell_buy_docs d WHERE d.order_id=o.id AND d.doc_type='PURCHASE') AS purchase_docs
       FROM external_sell_buy_orders o JOIN suppliers s ON s.id=o.supplier_id WHERE o.company_id=$1 ORDER BY o.created_at DESC LIMIT 200`, [companyId])).rows;
}

/** تفصيل الأمر: المواد المباعة (قماش بالمتر/خيط بالكيلو) مقابل الناتج المشترى، مع الإجماليات والفرق للمراجعة. */
export async function getSellBuyOrder(db: Pick<PoolClient, 'query'>, companyId: string, orderId: string) {
  const order = (await db.query(`SELECT o.id, o.order_no, o.status, o.process_kind, o.notes, o.supplier_id, s.name AS supplier_name FROM external_sell_buy_orders o JOIN suppliers s ON s.id=o.supplier_id WHERE o.id=$1 AND o.company_id=$2`, [orderId, companyId])).rows[0];
  if (!order) fail('الأمر غير موجود', 'NOT_FOUND');
  const docs = (await db.query(
    `SELECT d.id, d.doc_type, d.invoice_id,
            COALESCE(si.invoice_no, pi.invoice_no) AS invoice_no, COALESCE(si.invoice_date, pi.invoice_date)::text AS invoice_date,
            COALESCE(si.currency_code, pi.currency_code) AS currency_code, COALESCE(si.total_amount, pi.total_amount)::float AS total_amount,
            COALESCE(si.document_status, pi.document_status) AS document_status, c.name AS customer_name
       FROM external_sell_buy_docs d
       LEFT JOIN sales_invoices si ON d.doc_type='SALES' AND si.id=d.invoice_id
       LEFT JOIN customers c ON c.id=si.customer_id
       LEFT JOIN purchase_invoices pi ON d.doc_type='PURCHASE' AND pi.id=d.invoice_id
      WHERE d.order_id=$1 AND d.company_id=$2 ORDER BY d.created_at`, [orderId, companyId])).rows;
  const sold = (await db.query(
    `SELECT l.fabric_item_id, COALESCE(fi.name, yi.name, l.description) AS name, (l.yarn_lot_id IS NOT NULL) AS is_yarn,
            sum(l.quantity)::float AS qty, max(l.unit) AS unit, sum(l.line_total)::float AS amount
       FROM sales_invoice_lines l
       JOIN external_sell_buy_docs d ON d.invoice_id=l.invoice_id AND d.doc_type='SALES' AND d.order_id=$1
       LEFT JOIN fabric_items fi ON fi.id=l.fabric_item_id LEFT JOIN yarn_lots yl ON yl.id=l.yarn_lot_id LEFT JOIN fabric_items yi ON yi.id=yl.item_id
      WHERE l.company_id=$2 GROUP BY 1,2,3 ORDER BY 2`, [orderId, companyId])).rows;
  const bought = (await db.query(
    `SELECT l.fabric_item_id, COALESCE(fi.name, l.description) AS name, sum(l.quantity)::float AS qty, max(l.unit) AS unit, sum(l.line_total)::float AS amount
       FROM purchase_invoice_lines l
       JOIN external_sell_buy_docs d ON d.invoice_id=l.invoice_id AND d.doc_type='PURCHASE' AND d.order_id=$1
       LEFT JOIN fabric_items fi ON fi.id=l.fabric_item_id
      WHERE l.company_id=$2 GROUP BY 1,2 ORDER BY 2`, [orderId, companyId])).rows;
  const sum = (a: Array<{ qty: number; amount: number }>, k: 'qty' | 'amount') => Math.round(a.reduce((n, x) => n + (x[k] || 0), 0) * 100) / 100;
  return { order, docs, sold, bought, totals: { soldQty: sum(sold, 'qty'), soldAmount: sum(sold, 'amount'), boughtQty: sum(bought, 'qty'), boughtAmount: sum(bought, 'amount') } };
}
