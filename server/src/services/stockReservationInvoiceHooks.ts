import type { PoolClient } from 'pg';
import { assertFreshVersion } from './realtimeSync.js';
import { reserveRoll } from './rollReservationService.js';

/**
 * خطّافات فاتورة البيع ← الحجز (ملف مستقل كي لا تتشابك الاستيرادات مع salesInvoiceService).
 * - اعتماد الفاتورة: الأتواب المباعة تُوسَم مباعة بالحجز، ويصير «محولاً جزئياً/كلياً»، ويصل إشعار لموظف المخزن. لا خصم مخزون هنا: الخصم من آلية البيع نفسها.
 * - حذف مسودة الفاتورة: يُفك الارتباط ويعود الحجز «معاد للمخزن» وتبقى الأتواب محجوزة.
 */
/**
 * ترتيب أقفال موحّد (الحجز ثم الفاتورة) لكل عملية تمسّ فاتورة مرتبطة بحجز: يمنع الجمود والتداخل بين المخزن والمحاسب.
 * يقفل صف الحجز المرتبط بالفاتورة (إن وُجد) ويعيده. forPricing: يرفض التسعير إن استرجع المخزن الحجز بعد إرساله
 * (يبقى للمخزن للتعديل حتى إعادة الإرسال) برسالة واضحة، فينجح أحد الطرفين فقط.
 */
export async function lockInvoiceReservation(db: PoolClient, company: string, invoiceId: string, opts: { forPricing?: boolean } = {}): Promise<Record<string, any> | null> {
  const invHead = (await db.query('SELECT stock_reservation_id, row_version FROM sales_invoices WHERE company_id=$1 AND id=$2', [company, invoiceId])).rows[0];
  const ref = invHead?.stock_reservation_id;
  if (!ref) { if (invHead) await assertFreshVersion(db, 'sales_invoices', company, invoiceId, null, true); return null; }
  const res = (await db.query('SELECT * FROM stock_reservations WHERE company_id=$1 AND id=$2 FOR UPDATE', [company, ref])).rows[0] ?? null;
  await assertFreshVersion(db, 'sales_invoices', company, invoiceId); // الحجز مقفول: لا تعديل متزامن عبر مساره
  if (res && opts.forPricing && ['RESERVED', 'RETURNED'].includes(res.status) && res.sent_to_accounting_at) {
    throw Object.assign(new Error(`الحجز ${res.reservation_no} أُعيد/استُرجع للمخزن للتعديل — لا يمكن التسعير الآن حتى يُعاد إرساله للمحاسبة`), { code: 'INVALID_STATE' });
  }
  return res;
}

export async function notifyReservation(db: PoolClient, company: string, reservationId: string, kind: string, audience: 'ACCOUNTING' | 'USER', targetUserId: string | null, title: string, detail: string | null) {
  await db.query(`INSERT INTO stock_reservation_notifications(company_id,reservation_id,kind,audience,target_user_id,title,detail) VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [company, reservationId, kind, audience, targetUserId, title, detail]);
}

export async function onSalesInvoiceConfirmedForReservation(db: PoolClient, company: string, user: string | null, invoiceId: string): Promise<void> {
  const inv = (await db.query('SELECT stock_reservation_id,invoice_no FROM sales_invoices WHERE company_id=$1 AND id=$2', [company, invoiceId])).rows[0];
  if (!inv?.stock_reservation_id) return;
  const res = (await db.query('SELECT * FROM stock_reservations WHERE company_id=$1 AND id=$2 FOR UPDATE', [company, inv.stock_reservation_id])).rows[0];
  if (!res) return;
  const sold = await db.query(
    `UPDATE stock_reservation_rolls rr SET sold_at=clock_timestamp()
      WHERE rr.company_id=$1 AND rr.reservation_id=$2 AND rr.removed_at IS NULL AND rr.sold_at IS NULL
        AND EXISTS(SELECT 1 FROM sales_invoice_lines l WHERE l.company_id=rr.company_id AND l.invoice_id=$3 AND l.fabric_roll_id=rr.roll_id)`, [company, res.id, invoiceId]);
  const left = Number((await db.query('SELECT count(*)::int n FROM stock_reservation_rolls WHERE reservation_id=$1 AND removed_at IS NULL AND sold_at IS NULL', [res.id])).rows[0].n);
  const status = left === 0 ? 'SOLD' : 'PARTIALLY_SOLD';
  await db.query(`UPDATE stock_reservations SET status=$3,updated_at=clock_timestamp(),updated_by_user_id=$4 WHERE company_id=$1 AND id=$2`, [company, res.id, status, user]);
  await db.query(`INSERT INTO stock_reservation_events(company_id,reservation_id,event_type,details,user_id) VALUES($1,$2,'INVOICE_APPROVED',$3::jsonb,$4)`,
    [company, res.id, JSON.stringify({ invoiceId, invoiceNo: inv.invoice_no, rolls: sold.rowCount, status }), user]);
  await notifyReservation(db, company, res.id, 'SOLD', 'USER', res.created_by_user_id,
    `تم اعتماد فاتورة البيع ${inv.invoice_no} — الحجز ${res.reservation_no}`,
    left === 0 ? 'تحوّل الحجز بالكامل إلى بيع وأصبح جاهزاً للتسليم' : `تحوّل جزء من الحجز إلى بيع وبقي ${left} توب محجوزاً`);
}

export async function onSalesInvoiceDraftDeletedForReservation(db: PoolClient, company: string, invoiceId: string): Promise<void> {
  const inv = (await db.query('SELECT stock_reservation_id,invoice_no FROM sales_invoices WHERE company_id=$1 AND id=$2', [company, invoiceId])).rows[0];
  if (!inv?.stock_reservation_id) return;
  await db.query(`UPDATE stock_reservations SET sales_invoice_id=NULL,
      status=CASE WHEN status IN ('PENDING_PRICING','IN_PROCESS') THEN 'RETURNED' ELSE status END, updated_at=clock_timestamp()
    WHERE company_id=$1 AND id=$2 AND sales_invoice_id=$3`, [company, inv.stock_reservation_id, invoiceId]);
  await db.query(`INSERT INTO stock_reservation_events(company_id,reservation_id,event_type,details) VALUES($1,$2,'INVOICE_DRAFT_DELETED',$3::jsonb)`,
    [company, inv.stock_reservation_id, JSON.stringify({ invoiceNo: inv.invoice_no })]);
  await db.query('UPDATE sales_invoices SET stock_reservation_id=NULL WHERE company_id=$1 AND id=$2', [company, invoiceId]);
}

/**
 * إلغاء (عكس) فاتورة بيع مؤكدة مرتبطة بحجز: الأتواب المُرجَعة للمخزون من الإلغاء تعود لحجزها إن كان الحجز حياً
 * (غير ملغى) ولم يُحجز التوب/يُنقل لشيء آخر؛ وإلا يبقى متاحاً ويُسجَّل السبب. الأوردر يُعاد احتسابه من الدالة المستدعية.
 */
export async function onSalesInvoiceVoidedForReservation(db: PoolClient, company: string, user: string | null, invoiceId: string): Promise<void> {
  const inv = (await db.query('SELECT stock_reservation_id,invoice_no FROM sales_invoices WHERE company_id=$1 AND id=$2', [company, invoiceId])).rows[0];
  if (!inv?.stock_reservation_id) return;
  const res = (await db.query('SELECT * FROM stock_reservations WHERE company_id=$1 AND id=$2 FOR UPDATE', [company, inv.stock_reservation_id])).rows[0];
  if (!res) return;
  const ev = (type: string, details: Record<string, unknown>) => db.query(
    `INSERT INTO stock_reservation_events(company_id,reservation_id,event_type,details,user_id) VALUES($1,$2,$3,$4::jsonb,$5)`, [company, res.id, type, JSON.stringify(details), user]);
  const sold = (await db.query(
    `SELECT rr.id,rr.roll_id,fr.barcode,fr.status FROM stock_reservation_rolls rr JOIN fabric_rolls fr ON fr.id=rr.roll_id
      WHERE rr.company_id=$1 AND rr.reservation_id=$2 AND rr.removed_at IS NULL AND rr.sold_at IS NOT NULL
        AND EXISTS(SELECT 1 FROM sales_invoice_lines l WHERE l.company_id=rr.company_id AND l.invoice_id=$3 AND l.fabric_roll_id=rr.roll_id)
      ORDER BY rr.roll_id`, [company, res.id, invoiceId])).rows;
  const returned: string[] = []; const conflicts: Array<{ barcode: string; reason: string }> = [];
  const cancelled = res.status === 'CANCELLED';
  for (const r of sold) {
    if (cancelled) { conflicts.push({ barcode: r.barcode, reason: 'الحجز ملغى' }); continue; }
    const held = (await db.query('SELECT 1 FROM inventory_roll_reservations WHERE company_id=$1 AND roll_id=$2 AND released_at IS NULL', [company, r.roll_id])).rows.length;
    if (r.status !== 'AVAILABLE' || held) {
      conflicts.push({ barcode: r.barcode, reason: held ? 'محجوز لمرجع آخر' : `حالة التوب ${r.status}` });
      await db.query('UPDATE stock_reservation_rolls SET removed_at=clock_timestamp(),removed_by_user_id=$3 WHERE id=$1 AND company_id=$2', [r.id, company, user]);
      continue;
    }
    await reserveRoll(db, company, user, r.roll_id, { type: 'STOCK_RESERVATION', id: res.id, number: res.reservation_no });
    await db.query('UPDATE stock_reservation_rolls SET sold_at=NULL WHERE id=$1 AND company_id=$2', [r.id, company]);
    returned.push(r.barcode);
  }
  if (cancelled) { await ev('INVOICE_VOIDED', { invoiceNo: inv.invoice_no, returnedToReservation: [], conflicts }); return; }
  const left = (await db.query(
    `SELECT count(*) FILTER (WHERE sold_at IS NULL)::int AS open, count(*) FILTER (WHERE sold_at IS NOT NULL)::int AS sold
       FROM stock_reservation_rolls WHERE reservation_id=$1 AND removed_at IS NULL`, [res.id])).rows[0];
  const status = left.open === 0 && left.sold === 0 ? 'RETURNED' : left.sold > 0 ? (left.open > 0 ? 'PARTIALLY_SOLD' : 'SOLD') : 'RESERVED';
  await db.query(`UPDATE stock_reservations SET status=$3, sales_invoice_id=CASE WHEN sales_invoice_id=$4 THEN NULL ELSE sales_invoice_id END,
      updated_at=clock_timestamp(),updated_by_user_id=$5 WHERE company_id=$1 AND id=$2`, [company, res.id, status, invoiceId, user]);
  await ev('INVOICE_VOIDED', { invoiceNo: inv.invoice_no, returnedToReservation: returned, conflicts, status });
  await notifyReservation(db, company, res.id, 'INVOICE_VOIDED', 'USER', res.created_by_user_id,
    `أُلغيت فاتورة البيع ${inv.invoice_no} — الحجز ${res.reservation_no}`,
    returned.length ? `عاد ${returned.length} توب إلى الحجز${conflicts.length ? ` وتعذّر ${conflicts.length}` : ''}` : (conflicts.length ? 'تعذّر إرجاع الأتواب للحجز' : null));
}
