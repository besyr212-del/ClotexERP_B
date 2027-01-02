import type { Pool, PoolClient } from 'pg';

type Db = Pick<Pool | PoolClient, 'query'>;

export interface PendingCutPricing {
  /** CUT = قصّ مفرد (تسعيره من سجل القص) · CUT_DISPATCH = إرسالية قص كاملة، سطر واحد مهما كان عدد قطعها. */
  kind: 'CUT' | 'CUT_DISPATCH';
  id: string;
  /** رقم الإرسالية، أو باركود القطعة المقصوصة للقص المفرد. */
  no: string;
  date: string;
  partyName: string;
  materials: string;
  pieces: number;
  meters: number;
  kg: number;
  /** مستودع الفاتورة التي ستنتج عن التسعير (نفس اختيار priceRollCut وpriceCutDispatch): عليه يُقيَّد المستخدم. */
  warehouseId: string;
  /** شاشة تسعير القص الموجودة. */
  href: string;
}

export interface PendingCutFilter {
  warehouseScope?: string[] | null;
  search?: string;
  dateFrom?: string;
  dateTo?: string;
  customerId?: string;
  /** الافتراضي 500. null = بلا حد. */
  limit?: number | null;
}

/** بضاعة قُصّت وخرجت من المخزون وما زالت بلا سعر، فلا فاتورة لها بعد. قراءة فقط. */
export async function listPendingCutPricing(db: Db, companyId: string, f: PendingCutFilter = {}): Promise<{ total: number; items: PendingCutPricing[] }> {
  const params: unknown[] = [companyId];
  const conds: string[] = ['TRUE'];
  const where = (value: unknown, cond: (p: string) => string) => { params.push(value); conds.push(cond('$' + params.length)); };
  if (f.warehouseScope) where(f.warehouseScope, (p) => `u.warehouse_id = ANY(${p}::uuid[])`);
  if (f.search?.trim()) where(`%${f.search.trim()}%`, (p) => `(u.no ILIKE ${p} OR u.barcodes ILIKE ${p} OR c.name ILIKE ${p})`);
  if (f.dateFrom) where(f.dateFrom, (p) => `u.created_at::date >= ${p}::date`);
  if (f.dateTo) where(f.dateTo, (p) => `u.created_at::date <= ${p}::date`);
  if (f.customerId) where(f.customerId, (p) => `u.customer_id = ${p}::uuid`);
  params.push(f.limit === undefined ? 500 : f.limit);
  const res = await db.query(
    `SELECT u.*, u.created_at::date::text AS day, c.name AS party, COUNT(*) OVER ()::int AS total
       FROM (
         SELECT CASE WHEN d.id IS NULL THEN 'CUT' ELSE 'CUT_DISPATCH' END AS kind,
                COALESCE(d.id, (array_agg(rc.id))[1]) AS id,
                COALESCE(d.dispatch_no, MIN(rc.cut_barcode)) AS no,
                COALESCE(d.created_at, MIN(rc.created_at)) AS created_at,
                COALESCE(d.customer_id, (array_agg(rc.customer_id))[1]) AS customer_id,
                COALESCE(d.warehouse_id, (array_agg(r.warehouse_id ORDER BY rc.created_at, rc.id))[1]) AS warehouse_id,
                string_agg(DISTINCT i.name, '، ') AS materials,
                string_agg(rc.cut_barcode || ' ' || rc.original_barcode, ' ') AS barcodes,
                COUNT(*)::int AS pieces,
                COALESCE(SUM(rc.cut_length_m) FILTER (WHERE r.entry_basis IS DISTINCT FROM 'WEIGHT'), 0)::float AS meters,
                COALESCE(SUM(rc.cut_length_m) FILTER (WHERE r.entry_basis = 'WEIGHT'), 0)::float AS kg
           FROM fabric_roll_cuts rc
           JOIN fabric_rolls r ON r.id = rc.original_roll_id AND r.company_id = rc.company_id
           LEFT JOIN fabric_items i ON i.id = r.item_id AND i.company_id = r.company_id
           LEFT JOIN roll_cut_dispatches d ON d.id = rc.dispatch_id AND d.company_id = rc.company_id
          WHERE rc.company_id = $1 AND rc.pricing_status = 'PENDING' AND (d.id IS NULL OR d.status = 'UNPRICED')
          GROUP BY d.id, CASE WHEN d.id IS NULL THEN rc.id END) u
       LEFT JOIN customers c ON c.id = u.customer_id AND c.company_id = $1
      WHERE ${conds.join(' AND ')}
      ORDER BY u.created_at DESC, u.id
      LIMIT $${params.length}::int`,
    params,
  );
  const rows = res.rows as Array<Record<string, unknown>>;
  const items = rows.map((r): PendingCutPricing => ({
    kind: r.kind as PendingCutPricing['kind'],
    id: String(r.id),
    no: String(r.no),
    date: String(r.day),
    partyName: String(r.party ?? ''),
    materials: String(r.materials ?? ''),
    pieces: Number(r.pieces),
    meters: Number(r.meters),
    kg: Number(r.kg),
    warehouseId: String(r.warehouse_id),
    href: r.kind === 'CUT'
      ? `/inventory/roll-cut?price=${r.id}&barcode=${encodeURIComponent(String(r.no))}`
      : `/inventory/cut-dispatches/${r.id}`,
  }));
  return { total: Number(rows[0]?.total ?? 0), items };
}
