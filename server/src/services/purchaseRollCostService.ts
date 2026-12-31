import type { PoolClient } from 'pg';

const YARD = 0.9144;
const round4 = (n: number) => Math.round(n * 10000) / 10000;
const near = (a: number, b: number) => Math.abs(a - b) < 0.00051;

export type RollMeasure = { entry_basis: string | null; length_m: string | number; weight_kg: string | number | null };

/** تكلفة وحدة التوب (كيلو للتوب بالوزن، متر لغيره) من سعر سطر الشراء بوحدته. null = لا تُحسب (كيلو لتوب متر بلا وزن). */
export function rollUnitCostFromLinePrice(roll: RollMeasure, lineUnit: string, price: number): number | null {
  const unit = lineUnit.toLowerCase();
  if (roll.entry_basis === 'WEIGHT') return unit === 'kg' ? round4(price) : null;
  if (unit === 'yard') return round4(price / YARD);
  if (unit !== 'kg') return round4(price);
  const len = Number(roll.length_m), kg = Number(roll.weight_kg ?? 0);
  return len > 0 && kg > 0 ? round4((price * kg) / len) : null;
}

/**
 * التكلفة الجديدة للتوب بعد اعتماد الشراء أو تعديل سعره؛ null = لا تغيير.
 * - بلا تكلفة: تأخذ سعر الشراء.
 * - تساوي سعراً سابقاً لنفس السطر: تتبع السعر الجديد.
 * - غير ذلك (حُمّلت عليها مصنعية أو مصاريف شحن): لا تُمسح؛ يُضاف فرق السعر فقط عند التعديل، ولا يتغير شيء عند الاعتماد.
 */
export function nextRollCost(input: { current: number | null; now: number; previous: number[]; editedFrom?: number | null }): number | null {
  const cur = input.current ?? 0;
  if (!(cur > 0)) return input.now > 0 ? input.now : null;
  if (near(cur, input.now)) return null;
  if (input.previous.some((p) => p > 0 && near(cur, p))) return input.now;
  if (input.editedFrom == null) return null;
  return round4(Math.max(0, cur + input.now - input.editedFrom));
}

/**
 * يكتب سعر سطر الشراء على تكلفة توبه: التوب المربوط بالسطر، وأتواب استلامه من المخزن، والقطع المقصوصة منها.
 * قيمة فقط: لا كمية ولا حركة ولا قيد. لقطة تكلفة البيع المؤكد سابقاً لا تتغير.
 */
export async function syncPurchaseLineRollCost(
  client: PoolClient, companyId: string, lineId: string, currency: string, editedFromPrice?: number,
): Promise<void> {
  const line = (await client.query<{ unit: string; unit_cost: string; fabric_roll_id: string | null; edits: Array<{ from?: number; to?: number }> | null }>(
    `SELECT unit, unit_cost::text, fabric_roll_id, metadata->'priceEdits' AS edits FROM purchase_invoice_lines WHERE id=$1 AND company_id=$2`, [lineId, companyId])).rows[0];
  if (!line) return;
  const price = Number(line.unit_cost);
  const previousPrices = [...(Array.isArray(line.edits) ? line.edits.flatMap((e) => [Number(e.from), Number(e.to)]) : []), Number(editedFromPrice ?? 0)].filter((p) => p > 0);
  const rolls = (await client.query<RollMeasure & { id: string; unit_cost: string | null; currency_code: string | null }>(
    `WITH RECURSIVE linked AS (
       (SELECT $3::uuid AS id WHERE $3::uuid IS NOT NULL
        UNION SELECT id FROM fabric_rolls WHERE company_id=$1 AND purchase_invoice_line_id=$2
        UNION SELECT unnest(rl.roll_ids) FROM purchase_receipt_lines rl WHERE rl.company_id=$1 AND rl.invoice_line_id=$2)
       UNION
       SELECT child.id FROM fabric_rolls child JOIN linked ON child.cut_from_roll_id=linked.id WHERE child.company_id=$1)
     SELECT fr.id, fr.entry_basis, fr.length_m::text, COALESCE(NULLIF(fr.actual_weight_kg,0), fr.calculated_weight_kg)::text AS weight_kg, fr.unit_cost::text, fr.currency_code
       FROM fabric_rolls fr JOIN linked ON linked.id=fr.id WHERE fr.company_id=$1 ORDER BY fr.id FOR UPDATE OF fr`,
    [companyId, lineId, line.fabric_roll_id])).rows;
  for (const r of rolls) {
    const now = rollUnitCostFromLinePrice(r, line.unit, price);
    if (now == null) continue;
    const at = (p: number) => rollUnitCostFromLinePrice(r, line.unit, p) ?? 0;
    const current = r.unit_cost == null ? null : Number(r.unit_cost);
    const next = nextRollCost({ current, now, previous: previousPrices.map(at), editedFrom: editedFromPrice == null ? null : at(editedFromPrice) });
    if (next == null) continue;
    // تكلفة بعملة أخرى: لا يُخلط بها فرق بعملة الفاتورة
    const sameCurrency = !r.currency_code || r.currency_code.trim().toUpperCase() === currency.trim().toUpperCase();
    if ((current ?? 0) > 0 && !sameCurrency) continue;
    await client.query('UPDATE fabric_rolls SET unit_cost=$3, currency_code=$4, updated_at=now() WHERE id=$1 AND company_id=$2', [r.id, companyId, next, currency]);
  }
}
