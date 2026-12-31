import type { PoolClient } from 'pg';

/**
 * موقع تسليم العميل على مستندات البيع (حجز / فاتورة بيع / إرسالية قص).
 * يُخزَّن المعرّف مع لقطة (اسم + رابط) فيبقى الموقع التاريخي على المستند كما اختير.
 * الانتقال بين المستندات المرتبطة يتم بنسخ اللقطة نفسها (لا إعادة قراءة من موقع العميل الحالي).
 * لا بيانات مالية هنا إطلاقاً: المشاركة مع السائق تحمل الاسم والرابط فقط.
 */
export type DeliveryLocation = { id: string; name: string; url: string };
export type DeliveryDocKind = 'reservation' | 'invoice' | 'cutDispatch';

const TABLE: Record<DeliveryDocKind, string> = { reservation: 'stock_reservations', invoice: 'sales_invoices', cutDispatch: 'roll_cut_dispatches' };
const fail = (m: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(m), { code }); };

/** يتحقق أن الموقع فعّال ويخص هذا العميل ثم يعيد اللقطة. */
export async function resolveCustomerLocation(db: PoolClient, company: string, customerId: string, locationId: string): Promise<DeliveryLocation> {
  const r = (await db.query(
    `SELECT id, name, maps_url FROM party_locations WHERE company_id=$1 AND party_kind='CUSTOMER' AND party_id=$2 AND id=$3 AND is_active`,
    [company, customerId, locationId])).rows[0];
  if (!r) fail('موقع العميل غير موجود أو غير فعّال');
  return { id: r.id, name: r.name, url: r.maps_url };
}

const SELECT_DOC: Record<DeliveryDocKind, string> = {
  reservation: `SELECT customer_id, status AS st, delivery_location_id, sales_invoice_id AS linked_invoice_id FROM stock_reservations WHERE company_id=$1 AND id=$2 FOR UPDATE`,
  invoice: `SELECT customer_id, document_status AS st, delivery_location_id, NULL::uuid AS linked_invoice_id FROM sales_invoices WHERE company_id=$1 AND id=$2 FOR UPDATE`,
  cutDispatch: `SELECT customer_id, status AS st, delivery_location_id, sales_invoice_id AS linked_invoice_id FROM roll_cut_dispatches WHERE company_id=$1 AND id=$2 FOR UPDATE`,
};
const CLOSED: Record<DeliveryDocKind, string[]> = { reservation: ['CANCELLED', 'SOLD'], invoice: ['VOIDED'], cutDispatch: ['CANCELLED'] };

/**
 * يضبط أو يمسح موقع التسليم لمستند. الفاتورة المسودة المرتبطة تتبع تلقائياً إن كانت بلا موقع أو على الموقع السابق نفسه
 * (فلا يُستبدل موقع اختاره المحاسب يدوياً). الفاتورة المعتمدة المرتبطة لا تُمس.
 */
export async function setDocumentDeliveryLocation(
  db: PoolClient, company: string, kind: DeliveryDocKind, id: string, locationId: string | null,
): Promise<{ location: DeliveryLocation | null; propagatedInvoiceId: string | null }> {
  const doc = (await db.query(SELECT_DOC[kind], [company, id])).rows[0];
  if (!doc) fail('المستند غير موجود', 'NOT_FOUND');
  if (CLOSED[kind].includes(doc.st)) fail('المستند مغلق؛ لا يمكن تغيير موقع التسليم', 'INVALID_STATE');
  const loc = locationId ? await resolveCustomerLocation(db, company, doc.customer_id, locationId) : null;
  await db.query(
    `UPDATE ${TABLE[kind]} SET delivery_location_id=$3, delivery_location_name=$4, delivery_location_url=$5 WHERE company_id=$1 AND id=$2`,
    [company, id, loc?.id ?? null, loc?.name ?? null, loc?.url ?? null]);
  let propagatedInvoiceId: string | null = null;
  if (doc.linked_invoice_id) {
    const r = await db.query(
      `UPDATE sales_invoices SET delivery_location_id=$3, delivery_location_name=$4, delivery_location_url=$5
        WHERE company_id=$1 AND id=$2 AND document_status='DRAFT' AND (delivery_location_id IS NULL OR delivery_location_id IS NOT DISTINCT FROM $6::uuid)`,
      [company, doc.linked_invoice_id, loc?.id ?? null, loc?.name ?? null, loc?.url ?? null, doc.delivery_location_id]);
    if (r.rowCount) propagatedInvoiceId = doc.linked_invoice_id;
  }
  return { location: loc, propagatedInvoiceId };
}

/** نسخ لقطة موقع مستند إلى فاتورة جديدة (عند إنشائها من حجز أو إرسالية قص). لا تفعل شيئاً إن لم يكن للمستند موقع. */
export async function copyLocationToInvoice(db: PoolClient, company: string, kind: 'reservation' | 'cutDispatch', docId: string, invoiceId: string): Promise<void> {
  await db.query(
    `UPDATE sales_invoices si SET delivery_location_id=d.delivery_location_id, delivery_location_name=d.delivery_location_name, delivery_location_url=d.delivery_location_url
       FROM ${TABLE[kind]} d WHERE d.company_id=$1 AND d.id=$2 AND si.company_id=$1 AND si.id=$3 AND d.delivery_location_id IS NOT NULL AND si.delivery_location_id IS NULL`,
    [company, docId, invoiceId]);
}
