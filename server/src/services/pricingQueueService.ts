import type { Pool, PoolClient } from 'pg';
import { memoCompany } from './realtimeSync.js';
import { canPriceCuts, type JwtPayload } from '../middleware/auth.js';
import { listPendingCutPricing } from './cutPricingQueueService.js';

type Db = Pick<Pool | PoolClient, 'query'>;

/** حالة الحجز المُدار المرتبط بالفاتورة وهو لدى المحاسب (بانتظار التسعير / قيد المعالجة) — لا علاقة للسعر أو الإجمالي. */
const SALES_RES_ACC_STATUS = `(SELECT sr.status FROM stock_reservations sr WHERE sr.company_id = si.company_id AND sr.sales_invoice_id = si.id
    AND sr.status IN ('PENDING_PRICING','IN_PROCESS') LIMIT 1)`;
const SALES_UNPRICED_LINE = `EXISTS (SELECT 1 FROM sales_invoice_lines l WHERE l.invoice_id = si.id AND l.company_id = si.company_id AND l.unit_price = 0)`;
/** بيع مباشر/جماعي بلا حجز: لا يمر بـ«إرسال للمحاسب»، فسطر بلا سعر يكفي ليكون بانتظار التسعير. مسودة بلا أسطر تبقى عادية. */
const SALES_DIRECT_UNPRICED = `(si.stock_reservation_id IS NULL AND ${SALES_RES_ACC_STATUS} IS NULL AND ${SALES_UNPRICED_LINE})`;

/**
 * حالة سير فاتورة البيع، متزامنة مع حالة الحجز المرتبط (لا حالات مكررة):
 * DRAFT مسودة عادية · RESERVED محجوزة (مرتبطة بحجز لم يُرسل) · SENT بانتظار التسعير · PROCESSING قيد المعالجة ·
 * PRICED مسعّرة بانتظار الاعتماد · APPROVED معتمدة. DELIVERED علامة تسليم مستقلة لها أولوية العرض. (الملغاة بلا حالة)
 */
export const SALES_WORKFLOW_STATE_SQL = `(CASE
  WHEN si.document_status = 'CONFIRMED' THEN 'APPROVED'
  WHEN si.document_status <> 'DRAFT' THEN NULL
  WHEN si.goods_delivered_at IS NOT NULL THEN 'DELIVERED'
  WHEN ${SALES_RES_ACC_STATUS} = 'PENDING_PRICING' THEN 'SENT'
  WHEN ${SALES_RES_ACC_STATUS} = 'IN_PROCESS' AND ${SALES_UNPRICED_LINE} THEN 'PROCESSING'
  WHEN ${SALES_RES_ACC_STATUS} = 'IN_PROCESS' THEN 'PRICED'
  WHEN si.stock_reservation_id IS NOT NULL THEN 'RESERVED'
  WHEN ${SALES_DIRECT_UNPRICED} THEN 'SENT'
  ELSE 'DRAFT' END)`;

/** مسودة فاتورة بيع مطلوبة للتسعير = أُرسلت فعلاً للمحاسب (بانتظار التسعير أو قيد المعالجة بسطور غير مسعّرة)، أو بيع مباشر بلا حجز فيه سطر بلا سعر؛ ولم تُسلَّم بعد. */
export const SALES_NEEDS_PRICING_SQL = `(si.document_status = 'DRAFT' AND si.goods_delivered_at IS NULL
  AND (${SALES_RES_ACC_STATUS} = 'PENDING_PRICING' OR (${SALES_RES_ACC_STATUS} = 'IN_PROCESS' AND ${SALES_UNPRICED_LINE}) OR ${SALES_DIRECT_UNPRICED}))`;

/** مسودة لم يبقَ عليها إلا الاعتماد: مسعّرة، أو سُلّمت البضاعة قبل اعتمادها. */
export const SALES_AWAITING_APPROVAL_SQL = `${SALES_WORKFLOW_STATE_SQL} IN ('PRICED', 'DELIVERED')`;

/** حالة التسعير الموحّدة: WAITING / PARTIAL / FULL للمسودات، APPROVED للمعتمدة (الملغاة بلا حالة). */
const pricingStateSql = (h: string, l: string, priceCol: string) => `(CASE
  WHEN ${h}.document_status = 'CONFIRMED' THEN 'APPROVED'
  WHEN ${h}.document_status <> 'DRAFT' THEN NULL
  WHEN NOT EXISTS (SELECT 1 FROM ${l} x WHERE x.invoice_id = ${h}.id AND x.company_id = ${h}.company_id AND x.${priceCol} > 0) THEN 'WAITING'
  WHEN EXISTS (SELECT 1 FROM ${l} x WHERE x.invoice_id = ${h}.id AND x.company_id = ${h}.company_id AND x.${priceCol} = 0) THEN 'PARTIAL'
  ELSE 'FULL' END)`;
export const SALES_PRICING_STATE_SQL = pricingStateSql('si', 'sales_invoice_lines', 'unit_price');
export const PURCHASE_PRICING_STATE_SQL = pricingStateSql('pi', 'purchase_invoice_lines', 'unit_cost');

/** مسودة فاتورة شراء بحاجة إلى تسعير. */
export const PURCHASE_NEEDS_PRICING_SQL = `(pi.document_status = 'DRAFT' AND (pi.total_amount = 0 OR EXISTS (
    SELECT 1 FROM purchase_invoice_lines l WHERE l.invoice_id = pi.id AND l.company_id = pi.company_id AND l.unit_cost = 0)))`;

const HEADER_MONEY = [
  'subtotal', 'discount_total', 'tax_total', 'total_amount', 'paid_amount', 'remaining_amount', 'returned_amount',
  'subtotal_usd', 'discount_total_usd', 'tax_total_usd', 'total_amount_usd', 'paid_amount_usd', 'remaining_amount_usd', 'returned_amount_usd',
  'exchange_rate_to_usd',
];
const LINE_MONEY = [
  'unit_price', 'unit_price_usd', 'unit_cost', 'unit_cost_usd', 'line_discount', 'line_tax', 'line_total',
  'line_discount_usd', 'line_tax_usd', 'line_total_usd',
];

/** مفاتيح المبالغ داخل metadata (مثل orderReferencePrice وsuggestedUnitPrice). taxonomySnapshotAt وdeclaredTotalLength ليست مبالغ. */
const METADATA_MONEY = /price|cost|total_?(before|after)|amount|discount|paid|exchange_?rate|goodsvalue|line_?tax|tax_?total|line_?total/i;

export function withoutMoneyKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutMoneyKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([k]) => !METADATA_MONEY.test(k))
    .map(([k, v]) => [k, withoutMoneyKeys(v)]));
}

/** يحذف لقطة تكلفة البضاعة (كل cost_*) من السطر: لا تخرج إلا لمن يرى تكلفة الأتواب (canSeeInventoryCost)، ولو كان يسعّر البيع. */
export function stripCostFields<T extends Record<string, unknown>>(row: T): T {
  return Object.fromEntries(Object.entries(row).filter(([k]) => !k.startsWith('cost_'))) as T;
}


/** يخفي الحقول المالية عن من لا يملك صلاحية التسعير (الصفوف تبقى بكمياتها وأسمائها): المبالغ صفر، والتكلفة ومبالغ metadata تُحذف. */
export function maskMoneyRow<T extends Record<string, unknown>>(row: T, kind: 'header' | 'line'): T {
  const out: Record<string, unknown> = stripCostFields(row);
  if (out.metadata && typeof out.metadata === 'object') out.metadata = withoutMoneyKeys(out.metadata);
  for (const k of kind === 'header' ? HEADER_MONEY : LINE_MONEY) {
    if (k in out) out[k] = k === 'exchange_rate_to_usd' ? 1 : 0;
  }
  if (kind === 'header' && 'payment_status' in out) out.payment_status = 'unpaid';
  out.money_hidden = true;
  return out as T;
}


export interface PricingQueueItem {
  /** CUT وCUT_DISPATCH: بضاعة قُصّت بلا سعر، ولا فاتورة لها بعد. */
  kind: 'SALES' | 'PURCHASE' | 'EXTERNAL' | 'RETURN' | 'CUT' | 'CUT_DISPATCH';
  id: string;
  invoiceNo: string;
  invoiceDate: string;
  partyName: string;
  /** مصنعية: رابط مباشر لمستند الاستلام ضمن شاشة التسعير والفوترة + نوع الإشعار وعدد البنود المطلوب معالجتها */
  href?: string;
  label?: string;
  count?: number;
  /** مفتاح التجميع المطابق لـ docKey في ExternalBilling.tsx + عدد البنود بانتظار التسعير والمسعّرة */
  docKey?: string;
  pendingCount?: number;
  pricedCount?: number;
  /** CUT وCUT_DISPATCH: الكمية المقصوصة، والأمتار والكيلو منفصلان. */
  meters?: number;
  kg?: number;
  /** مستودع بند البيع أو القص، لتقييد القائمة بمستودعات المستخدم. لا يخرج في الرد. */
  warehouseId?: string | null;
}

/** مسودات الشراء والبيع المنتظرة تسعير المحاسب (لإشعارات الجرس). */
export function listPricingQueue(db: Db, companyId: string): Promise<{ total: number; items: PricingQueueItem[] }> {
  return memoCompany(companyId, 'pricing-queue', 3000, () => listPricingQueueUncached(db, companyId));
}

/** قائمة التسعير كما يراها هذا المستخدم: البيع والقص من مستودعاته فقط، والقص لمن يستطيع تسعيره. all = بلا حد لكل مصدر. */
export async function listPricingQueueFor(db: Db, user: JwtPayload, all = false): Promise<{ total: number; items: PricingQueueItem[] }> {
  const queue = all ? await memoCompany(user.companyId, 'pricing-queue-all', 3000, () => listPricingQueueUncached(db, user.companyId, null)) : await listPricingQueue(db, user.companyId);
  const seesCuts = canPriceCuts(user);
  const scope = user.warehouseIds;
  const items = queue.items
    .filter((it) => seesCuts || (it.kind !== 'CUT' && it.kind !== 'CUT_DISPATCH'))
    .filter((it) => !scope || it.warehouseId === undefined || (it.warehouseId !== null && scope.includes(it.warehouseId.toLowerCase())))
    .map(({ warehouseId: _hidden, ...it }) => it);
  return { total: items.length, items };
}

async function listPricingQueueUncached(db: Db, companyId: string, limit: number | null = 50): Promise<{ total: number; items: PricingQueueItem[] }> {
  const sales = await db.query(
    `SELECT si.id, si.invoice_no, si.invoice_date::text AS invoice_date, si.warehouse_id, c.name AS party
       FROM sales_invoices si JOIN customers c ON c.id = si.customer_id AND c.company_id = si.company_id
      WHERE si.company_id = $1 AND ${SALES_NEEDS_PRICING_SQL}
      ORDER BY si.invoice_date DESC, si.created_at DESC LIMIT $2::int`,
    [companyId, limit],
  );
  const purchases = await db.query(
    `SELECT pi.id, pi.invoice_no, pi.invoice_date::text AS invoice_date, s.name AS party
       FROM purchase_invoices pi JOIN suppliers s ON s.id = pi.supplier_id AND s.company_id = pi.company_id
      WHERE pi.company_id = $1 AND ${PURCHASE_NEEDS_PRICING_SQL}
      ORDER BY pi.invoice_date DESC, pi.created_at DESC LIMIT $2::int`,
    [companyId, limit],
  );
  // مسودات مرتجع مبيعات (مثلاً من إنهاء عملية إدخال مخزن) بحاجة إلى تسعير ثم اعتماد المحاسب.
  const returns = await db.query(
    `SELECT ri.id, ri.return_no, ri.return_date::text AS return_date, c.name AS party
       FROM return_invoices ri JOIN customers c ON c.id = ri.customer_id AND c.company_id = ri.company_id
      WHERE ri.company_id = $1 AND ri.return_type = 'SALES_RETURN' AND ri.status = 'DRAFT'
        AND EXISTS (SELECT 1 FROM return_invoice_lines l WHERE l.return_invoice_id = ri.id AND l.company_id = ri.company_id AND l.unit_price = 0)
      ORDER BY ri.created_at DESC LIMIT $2::int`,
    [companyId, limit],
  );
  // مصنعيات مستلمة تحتاج تسعيراً/فوترة: مبنية على بنود الخدمات المستلمة فعلياً (لا على الإرسالية) ومجمّعة بمستند الاستلام.
  // مراجع LX الأرشيفية لا تظهر كمرجع بحدّ ذاته — تظهر فقط خدمات استلامها.
  // استيراد ديناميكي لتفادي دورة استيراد مع خدمات الفواتير.
  let externalDocs: Awaited<ReturnType<typeof import('./externalMfgService.js').listExternalBillingAlertDocs>> = [];
  try { externalDocs = await (await import('./externalMfgService.js')).listExternalBillingAlertDocs(db, companyId, limit === null ? null : undefined); } catch { externalDocs = []; }
  const cuts = await listPendingCutPricing(db, companyId, limit === null ? { limit } : {});
  const items: PricingQueueItem[] = [
    // مسودات المرتجع أولاً كي لا تُدفن خلف مصنعيات قديمة (الجرس يعرض أول 8 فقط)
    ...returns.rows.map((r) => ({ kind: 'RETURN' as const, id: r.id, invoiceNo: r.return_no, invoiceDate: r.return_date, partyName: r.party, label: 'مسودة مرتجع بانتظار المراجعة والتسعير', href: `/invoices/returns?search=${encodeURIComponent(r.return_no)}` })),
    ...cuts.items.map((c) => ({ kind: c.kind, id: c.id, invoiceNo: c.no, invoiceDate: c.date, partyName: c.partyName, label: c.kind === 'CUT' ? 'قص بلا سعر' : 'إرسالية قص بلا سعر', href: c.href, meters: c.meters, kg: c.kg, warehouseId: c.warehouseId })),
    ...externalDocs.map((d) => {
      const n = d.pending > 0 ? d.pending : d.priced;
      const label = d.pending > 0 ? (d.partial ? 'مصنعية مستلمة جزئياً بحاجة إلى تسعير' : 'مصنعية مستلمة بحاجة إلى تسعير') : 'مصنعية مسعّرة بانتظار الفوترة';
      return {
        kind: 'EXTERNAL' as const,
        id: d.batch_id ?? d.job_id,
        docKey: d.doc_key,
        pendingCount: d.pending,
        pricedCount: d.priced,
        invoiceNo: d.doc_no,
        invoiceDate: '',
        partyName: `${d.supplier} — ${n} بند`,
        label,
        count: n,
        href: `/purchases/external-billing?job=${d.job_id}${d.batch_id ? `&batch=${d.batch_id}` : ''}`,
      };
    }),
    ...sales.rows.map((r) => ({ kind: 'SALES' as const, id: r.id, invoiceNo: r.invoice_no, invoiceDate: r.invoice_date, partyName: r.party, warehouseId: r.warehouse_id })),
    ...purchases.rows.map((r) => ({ kind: 'PURCHASE' as const, id: r.id, invoiceNo: r.invoice_no, invoiceDate: r.invoice_date, partyName: r.party })),
  ];
  return { total: items.length, items };
}

/** يصفّر الأسعار والإجماليات: فاتورة أولية (عميل + بضاعة) يسعّرها المحاسب لاحقاً. */
export function unpricedInvoiceBody(body: unknown): unknown {
  if (!body || typeof body !== 'object') return body;
  const b = { ...(body as Record<string, unknown>) };
  const lines = Array.isArray(b.lines) ? (b.lines as Record<string, unknown>[]).map((l) => ({
    ...l, unitPrice: 0, unitPriceUsd: 0, lineDiscount: 0, lineTax: 0, lineTotal: 0, lineDiscountUsd: 0, lineTaxUsd: 0, lineTotalUsd: 0,
  })) : b.lines;
  return { ...b, lines, subtotal: 0, discountTotal: 0, taxTotal: 0, totalAmount: 0, paidAmount: 0, remainingAmount: 0,
    subtotalUsd: 0, discountTotalUsd: 0, taxTotalUsd: 0, totalAmountUsd: 0, paidAmountUsd: 0, remainingAmountUsd: 0, paymentStatus: 'unpaid' };
}

/**
 * من لا يسعّر لا تصله مبالغ metadata (سعر الطلبية المرجعي مثلاً)، فلا تصل مع حفظه أيضاً.
 * تُعاد من السطر المخزَّن لنفس التوب أو لنفس بند الطلبية، حتى لا يضيع السعر المرجعي على المحاسب.
 */
export function keepHiddenLineMoney(body: unknown, storedLines: { fabric_roll_id: unknown; customer_order_line_id?: unknown; metadata: unknown }[]): unknown {
  if (!body || typeof body !== 'object' || !Array.isArray((body as { lines?: unknown }).lines)) return body;
  const money = (m: unknown) => Object.entries(m && typeof m === 'object' ? m as Record<string, unknown> : {}).filter(([k]) => METADATA_MONEY.test(k));
  const byRoll = new Map<string, [string, unknown][]>();
  const byOrderLine = new Map<string, [string, unknown][]>();
  for (const l of storedLines) {
    if (l.fabric_roll_id) byRoll.set(String(l.fabric_roll_id), money(l.metadata));
    if (l.customer_order_line_id) byOrderLine.set(String(l.customer_order_line_id), money(l.metadata));
  }
  const lines = (body as { lines: Record<string, unknown>[] }).lines.map((l) => {
    const sent = l?.metadata && typeof l.metadata === 'object' ? l.metadata as Record<string, unknown> : {};
    const hidden = byRoll.get(String(l?.fabricRollId ?? '')) ?? byOrderLine.get(String(l?.customerOrderLineId ?? ''));
    return hidden?.length ? { ...l, metadata: { ...sent, ...Object.fromEntries(hidden) } } : l;
  });
  return { ...body, lines };
}

