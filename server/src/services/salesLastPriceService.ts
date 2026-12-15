import type { Pool } from 'pg';

export interface LastPriceInfo {
  price: number; unit: string; date: string; invoiceNo: string;
  /** 1 = نفس الخامة والدسان واللون، 2 = نفس الخامة والدسان، 3 = نفس الخامة فقط (دسان/لون مختلف) */
  level: 1 | 2 | 3;
  materialName: string; dsanName: string; dsanCode: string; colorName: string; colorCode: string;
}

interface Keyed { matKey: string; dsanKey: string; colorKey: string | null }

const CHAIN_SQL = `
  LATERAL (
    WITH RECURSIVE up AS (
      SELECT fc.id, fc.parent_id, fc.name, fc.code, 0 AS depth FROM fabric_categories fc WHERE fc.id = fi.category_id AND fc.company_id = fi.company_id
      UNION ALL
      SELECT p.id, p.parent_id, p.name, p.code, up.depth + 1 FROM fabric_categories p JOIN up ON p.id = up.parent_id WHERE up.depth < 6)
    SELECT COALESCE(json_agg(json_build_object('id', id, 'name', name, 'code', code) ORDER BY depth DESC), '[]'::json) AS chain FROM up
  ) ch`;

type Chain = Array<{ id: string; name: string; code: string | null }>;

/** مفاتيح المطابقة: الخامة = جذر التصنيف (أو اسم الصنف إن لم يوجد تصنيف)، الدسان = المستوى الثاني (أو الصنف نفسه)، اللون = لون التوب. */
function keysOf(chain: Chain, itemId: string | null, itemName: string | null, colorId: string | null): Keyed {
  const matKey = chain.length >= 1 ? `c:${chain[0].id}` : `n:${String(itemName ?? '').trim().toLowerCase()}`;
  const dsanKey = chain.length >= 3 ? `c:${chain[1].id}` : `i:${itemId ?? ''}`;
  const colorKey = colorId ?? (chain.length >= 3 ? `c:${chain[2].id}` : null);
  return { matKey, dsanKey, colorKey };
}

/**
 * آخر سعر بيع «معتمد» لنفس العميل بنفس العملة ووحدة البيع (المسودات والملغاة مستثناة)، بالأولوية:
 * نفس الخامة+الدسان+اللون ← نفس الخامة+الدسان ← نفس الخامة (ولو اختلف الدسان/اللون). لا يطبَّق تلقائياً.
 */
export async function findLastPrices(
  pool: Pool, companyId: string, customerId: string, invoiceId: string, currency: string,
  current: Array<{ lineId: string; itemId: string | null; itemName: string | null; colorId: string | null; unit: string }>,
  kind: 'sales' | 'purchase' = 'sales',
): Promise<Record<string, LastPriceInfo>> {
  // المشتريات: آخر سعر شراء لنفس المورد (بنود الشراء تحمل السعر في unit_cost)
  const T = kind === 'purchase'
    ? { lines: 'purchase_invoice_lines', head: 'purchase_invoices', party: 'supplier_id', price: 'unit_cost' }
    : { lines: 'sales_invoice_lines', head: 'sales_invoices', party: 'customer_id', price: 'unit_price' };
  const out: Record<string, LastPriceInfo> = {};
  const itemIds = [...new Set(current.map((c) => c.itemId).filter(Boolean))] as string[];
  if (!itemIds.length) return out;
  const cur = (await pool.query(
    `SELECT fi.id AS item_id, ch.chain FROM fabric_items fi, ${CHAIN_SQL} WHERE fi.company_id=$1 AND fi.id = ANY($2::uuid[])`,
    [companyId, itemIds])).rows;
  const chainByItem = new Map<string, Chain>(cur.map((r) => [String(r.item_id), r.chain as Chain]));

  const cand = (await pool.query(
    `SELECT l.${T.price} AS unit_price, l.unit, si.invoice_no, si.invoice_date::text AS d, fi.id AS item_id, fi.name AS item_name, fi.internal_code,
            fr.color_id, rfc.name_ar AS color_name, rfc.color_code, ch.chain
       FROM ${T.lines} l
       JOIN ${T.head} si ON si.id = l.invoice_id AND si.company_id = l.company_id
       LEFT JOIN fabric_rolls fr ON fr.id = l.fabric_roll_id AND fr.company_id = l.company_id
       JOIN fabric_items fi ON fi.id = COALESCE(l.fabric_item_id, fr.item_id) AND fi.company_id = l.company_id
       LEFT JOIN fabric_colors rfc ON rfc.id = fr.color_id,
       ${CHAIN_SQL}
      WHERE l.company_id=$1 AND si.${T.party}=$2 AND si.id <> $3 AND si.document_status='CONFIRMED'
        AND si.currency_code=$4 AND l.${T.price} > 0
      ORDER BY si.invoice_date DESC, si.created_at DESC, l.line_no
      LIMIT 4000`,
    [companyId, customerId, invoiceId, currency])).rows;
  const cands = cand.map((r) => {
    const chain = r.chain as Chain;
    return { r, chain, k: keysOf(chain, String(r.item_id), r.item_name, r.color_id ?? null) };
  });

  for (const c of current) {
    const chain = (c.itemId && chainByItem.get(c.itemId)) || [];
    const k = keysOf(chain, c.itemId, c.itemName, c.colorId);
    const sameUnit = cands.filter((x) => String(x.r.unit) === c.unit);
    // الأحدث أولاً أصلاً؛ نأخذ أول تطابق بكل مستوى
    const hit =
      (() => { const x = sameUnit.find((y) => y.k.dsanKey === k.dsanKey && k.colorKey != null && y.k.colorKey === k.colorKey); return x ? { x, level: 1 as const } : null; })()
      ?? (() => { const x = sameUnit.find((y) => y.k.dsanKey === k.dsanKey); return x ? { x, level: 2 as const } : null; })()
      ?? (() => { const x = sameUnit.find((y) => y.k.matKey === k.matKey); return x ? { x, level: 3 as const } : null; })();
    if (!hit) continue;
    const { r, chain: pc } = hit.x;
    out[c.lineId] = {
      price: Number(r.unit_price), unit: String(r.unit), date: String(r.d), invoiceNo: String(r.invoice_no), level: hit.level,
      materialName: pc[0]?.name || String(r.item_name ?? ''),
      dsanName: pc.length >= 3 ? pc[1].name : '',
      dsanCode: pc.length >= 3 ? String(pc[1].code ?? '') : String(r.internal_code ?? ''),
      colorName: String(r.color_name ?? (pc.length >= 3 ? pc[2].name : '') ?? ''),
      colorCode: String(r.color_code ?? (pc.length >= 3 ? pc[2].code ?? '' : '') ?? ''),
    };
  }
  return out;
}
