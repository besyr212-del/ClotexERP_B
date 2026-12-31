import type { PoolClient } from 'pg';
import { convertCost, releaseGeneralCost } from './generalFabricCostService.js';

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

/** تكلفة توب جديد يُنشأ من سطر شراء (الطول يُحفظ بالمتر ولو كان السطر بالياردة). */
export function newRollUnitCost(lineUnit: string | null | undefined, price: number): number | null {
  if (!(price > 0)) return null;
  return String(lineUnit ?? '').toLowerCase() === 'yard' ? round4(price / YARD) : price;
}

/**
 * التكلفة الجديدة للتوب بعد اعتماد الشراء أو تعديل سعره؛ null = لا تغيير.
 * - بلا تكلفة: تأخذ سعر الشراء.
 * - متأخرة: تساوي سعراً سابقاً لم يصل تعديله إلى التوب (`missed`): تأخذ السعر الجديد.
 * - غير ذلك: يُضاف فرق السعر فقط، فيبقى ما حُمّل عليها من مصنعية أو شحن. وعند الاعتماد لا يوجد سعر سابق فلا تتغير.
 */
export function nextRollCost(input: { current: number | null; now: number; editedFrom?: number | null; missed?: number[] }): number | null {
  const cur = input.current ?? 0;
  if (!(cur > 0)) return input.now > 0 ? input.now : null;
  const next = input.now > 0 && input.missed?.some((p) => p > 0 && near(cur, p)) ? input.now
    : input.editedFrom == null ? cur
      : near(cur, input.editedFrom) ? input.now : round4(Math.max(0, cur + input.now - input.editedFrom));
  return near(next, cur) ? null : next;
}

/**
 * تكلفة قديمة لا تساوي سعر السطر رغم أن التوب بلا مصنعية ولا شحن: سعر الياردة أو الكيلو كُتب كما هو على أنه سعر المتر،
 * أو كُتبت التكلفة يدوياً والسطر بلا سعر. تأخذ السعر الجديد كاملاً.
 */
export function legacyCosts(current: number | null, linePrice: number, lineCost: number): number[] {
  if (!(linePrice > 0)) return current ? [current] : [];
  return near(linePrice, lineCost) ? [] : [linePrice];
}

/** سعر الفاتورة يحل محل السعر العام على التوب، ويبقى ما حُمّل عليه من أجرة مصنعية (C-046). لا أثر على توب بلا سعر عام. */
export async function replaceGeneralBase(client: PoolClient, companyId: string, rollId: string, price: number, currency: string, userId: string | null = null): Promise<boolean> {
  const r = (await client.query<{ unit: number | null; base: number; ccy: string | null }>(
    'SELECT unit_cost::float AS unit, general_cost_base::float AS base, currency_code AS ccy FROM fabric_rolls WHERE id=$1 AND company_id=$2 AND general_cost_item_id IS NOT NULL FOR UPDATE', [rollId, companyId])).rows[0];
  if (!r || !(price > 0)) return false;
  const fees = Math.max(0, (r.unit ?? 0) - r.base);
  await releaseGeneralCost(client, companyId, userId, [{ rollId, newUnit: price + (await convertCost(client, companyId, fees, r.ccy, currency)), currency }]);
  return true;
}

type PriceEdit = { at?: string; from?: number; to?: number; rollCost?: boolean };

/** أسعار سابقة لم يصل تعديلها إلى تكلفة التوب: تعديلات المسودة، أو تعديل قبل إصلاح الربط. تتوقف عند آخر تعديل وصل. */
function missedPrices(edits: PriceEdit[]): number[] {
  const out: number[] = [];
  for (let i = edits.length - 1; i >= 0 && !edits[i].rollCost; i -= 1) out.push(Number(edits[i].from), Number(edits[i].to));
  return out.filter((p) => p > 0);
}

/** التوب نتج عن مصنعية أو حُمّلت عليه أجرتها أو جاء باستيراد (شحن وجمرك): تكلفته ليست سعر الشراء وحده. */
export const rollCostLoadedSql = (roll: string) => `(${roll}.import_batch_id IS NOT NULL
  OR EXISTS (SELECT 1 FROM external_service_cost_loads cl WHERE cl.roll_id=${roll}.id AND cl.company_id=${roll}.company_id AND cl.reversed_at IS NULL)
  OR EXISTS (SELECT 1 FROM external_job_return_lines jl WHERE jl.result_roll_id=${roll}.id AND jl.company_id=${roll}.company_id))`;

/**
 * يكتب سعر سطر الشراء المعتمد على تكلفة توبه: التوب المربوط بالسطر، وأتواب استلامه من المخزن، والقطع المقصوصة منها.
 * قيمة فقط: لا كمية ولا حركة ولا قيد. لقطة تكلفة البيع المؤكد سابقاً لا تتغير.
 * `editedFrom`: سعر السطر قبل التعديل. `cutPiecesOnly`: التوب نفسه حُدّث من شاشته، والباقي قطعه.
 */
export async function syncPurchaseLineRollCost(
  client: PoolClient, companyId: string, lineId: string, currency: string,
  opts: { editedFrom?: { price: number; unit: string }; cutPiecesOnly?: boolean } = {},
): Promise<void> {
  const line = (await client.query<{ unit: string; unit_cost: string; fabric_roll_id: string | null; edits: PriceEdit[] | null; confirmed_at: Date | null }>(
    `SELECT l.unit, l.unit_cost::text, l.fabric_roll_id, l.metadata->'priceEdits' AS edits, pi.confirmed_at
       FROM purchase_invoice_lines l JOIN purchase_invoices pi ON pi.id=l.invoice_id AND pi.company_id=l.company_id
      WHERE l.id=$1 AND l.company_id=$2`, [lineId, companyId])).rows[0];
  if (!line) return;
  const price = Number(line.unit_cost), from = opts.editedFrom;
  const edits = Array.isArray(line.edits) ? line.edits : [];
  // بعد الاعتماد: تعديلات المسودة وصلت معه (يُعلَّم آخرها، والفواتير الأقدم بوقت اعتمادها)، وآخر قيد من شاشة الأسعار هو التعديل الجاري نفسه: لا يُحسبان «لم يصل»
  const confirmedAt = line.confirmed_at?.getTime() ?? 0;
  const missed = missedPrices(from ? (opts.cutPiecesOnly ? edits : edits.slice(0, -1)).filter((e) => Date.parse(e.at ?? '') > confirmedAt) : edits);
  if (!from && edits.length) {
    await client.query(
      `UPDATE purchase_invoice_lines SET metadata = jsonb_set(metadata, '{priceEdits,-1,rollCost}', 'true'::jsonb, true) WHERE id=$1 AND company_id=$2`, [lineId, companyId]);
  }
  const rolls = (await client.query<RollMeasure & { id: string; unit_cost: string | null; currency_code: string | null; general_base: number | null; loaded: boolean }>(
    `WITH RECURSIVE linked AS (
       (SELECT $3::uuid AS id WHERE $3::uuid IS NOT NULL
        UNION SELECT id FROM fabric_rolls WHERE company_id=$1 AND purchase_invoice_line_id=$2
        UNION SELECT unnest(rl.roll_ids) FROM purchase_receipt_lines rl WHERE rl.company_id=$1 AND rl.invoice_line_id=$2)
       UNION
       SELECT child.id FROM fabric_rolls child JOIN linked ON child.cut_from_roll_id=linked.id WHERE child.company_id=$1)
     SELECT fr.id, fr.entry_basis, fr.length_m::text, COALESCE(NULLIF(fr.actual_weight_kg,0), fr.calculated_weight_kg)::text AS weight_kg, fr.unit_cost::text, fr.currency_code, fr.general_cost_base::float AS general_base,
            ${rollCostLoadedSql('fr')} AS loaded
       FROM fabric_rolls fr JOIN linked ON linked.id=fr.id WHERE fr.company_id=$1 ORDER BY fr.id FOR UPDATE OF fr`,
    [companyId, lineId, line.fabric_roll_id])).rows;
  for (const r of rolls) {
    if (opts.cutPiecesOnly && r.id === line.fabric_roll_id) continue;
    const now = rollUnitCostFromLinePrice(r, line.unit, price);
    if (now == null) continue;
    if (r.general_base != null) {
      if (now > 0) await replaceGeneralBase(client, companyId, r.id, now, currency);
      continue;
    }
    const current = r.unit_cost == null ? null : Number(r.unit_cost);
    const at = (p: number, unit: string) => rollUnitCostFromLinePrice(r, unit, p) ?? 0;
    const editedFrom = from ? at(from.price, from.unit) : null;
    const next = nextRollCost({
      current, now, editedFrom,
      missed: r.loaded ? [] : [...missed.map((p) => at(p, line.unit)), ...(from ? legacyCosts(current, from.price, editedFrom!) : [])],
    });
    if (next == null) continue;
    // تكلفة بعملة أخرى: لا يُخلط بها فرق بعملة الفاتورة
    const sameCurrency = !r.currency_code || r.currency_code.trim().toUpperCase() === currency.trim().toUpperCase();
    if ((current ?? 0) > 0 && !sameCurrency) continue;
    await client.query('UPDATE fabric_rolls SET unit_cost=$3, currency_code=$4, updated_at=now() WHERE id=$1 AND company_id=$2', [r.id, companyId, next, currency]);
  }
}
