import type { Pool, PoolClient } from 'pg';
import { z } from 'zod';
import { applyLateProductionCost, lateCostEntryDate } from './lateManufacturingCostService.js';
import { buildSalesLineCostSnapshot } from './salesInvoiceService.js';
import { postCostAdjustmentToGl, postReclassifiedJobFeeToGl } from './glPostingService.js';
import { getExchangeRateToUsdTx } from './exchangeRateService.js';
import { insertAuditLog } from './auditLogService.js';
import { productionOrdersOfRolls, ROLL_ANCESTORS_CTE } from './uncostedProductionService.js';
import { resolveCompanyDefaultCurrency } from '../utils/defaultCurrency.js';

/**
 * C-046: تكلفة عامة لكل خامة.
 * تكلفة التوب = السعر العام للخامة (general_cost_base) + أجرة المصنعية المحمّلة عليه وحده. تعديل السعر يصل إلى الباقي والمباع والمرتجع،
 * وسعر فاتورة الشراء أو الإدخال اليدوي أو تكلفة الإنتاج المعتمدة يحل محله نهائياً على توبه (releaseGeneralCost).
 * التوب الذي له تكلفة خاصة به لا يمسه السعر العام أبداً.
 */
type Reason = 'GENERAL_PRICE' | 'OWN_PRICE' | 'PRODUCTION_COST';
type Ctx = { companyId: string; userId: string | null; reason: Reason };
/** تغيّر تكلفة توب كانت معروفة. `since`: وقت دخول السعر العام على التوب، فلا يُمس بيع سبقه بتكلفة خاصة. */
type Delta = { rollId: string; oldUnit: number; oldCcy: string; newUnit: number; newCcy: string; since: Date };

const EPS = 5e-5;
const round2 = (n: number) => Math.round((n + Number.EPSILON * Math.sign(n)) * 100) / 100;
const round4 = (n: number) => Math.round(n * 10000) / 10000;
const num = (v: unknown) => (v == null ? 0 : Number(v));
const ccyOf = (v: unknown) => String(v || 'USD').trim().toUpperCase();
const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };

async function unitsPerUsd(client: PoolClient, companyId: string, ccy: string): Promise<number | null> {
  if (ccy === 'USD') return 1;
  const r = Number(await getExchangeRateToUsdTx(client, companyId, ccy));
  return r > 0 ? r : null;
}
/** مضاعف التحويل من عملة إلى أخرى؛ null = لا سعر صرف. */
async function convertFactor(client: PoolClient, companyId: string, from: string, to: string): Promise<number | null> {
  if (from === to) return 1;
  const [a, b] = [await unitsPerUsd(client, companyId, from), await unitsPerUsd(client, companyId, to)];
  return a && b ? b / a : null;
}

/** مبلغ بعملة التوب إلى عملة أخرى؛ يُرفض بلا سعر صرف كي لا تُخلط عملتان. */
export async function convertCost(client: PoolClient, companyId: string, amount: number, from: string | null, to: string): Promise<number> {
  if (!(amount > 0)) return 0;
  const f = await convertFactor(client, companyId, ccyOf(from), ccyOf(to));
  if (!f) fail(`لا يوجد سعر صرف بين ${ccyOf(from)} و${ccyOf(to)}`);
  return amount * f!;
}

/** تكلفة التوب المرسل للمصبغة المحفوظة على سطر الإرسال تتبع تكلفته، فيرجع التوب المصبوغ بالسعر الحالي. */
async function syncSentCost(client: PoolClient, companyId: string, rollId: string, unit: number, ccy: string) {
  await client.query(
    `UPDATE external_job_lines SET sent_unit_cost=CASE WHEN sent_unit_cost IS NULL THEN NULL ELSE $3::numeric END, sent_currency_code=$4
      WHERE company_id=$1 AND roll_id=$2 AND line_status<>'CANCELLED'`, [companyId, rollId, unit, ccy]);
}

/** فرق التكلفة على ما بيع أو أُرجع من هذه الأتواب: لقطة السطر، وقيد واحد بالفرق فقط بتاريخ المستند أو اليوم إن كان شهره مقفلاً. */
async function adjustSoldCost(client: PoolClient, ctx: Ctx, deltas: Delta[]): Promise<number> {
  const { companyId, userId, reason } = ctx;
  const changed = new Map(deltas.filter((d) => Math.abs(d.newUnit - d.oldUnit) > EPS || d.newCcy !== d.oldCcy).map((d) => [d.rollId, d]));
  if (!changed.size) return 0;
  const rollIds = [...changed.keys()];
  const entryDate = await lateCostEntryDate(client, companyId);
  let posted = 0;
  const post = async (a: { rollId: string; lineId?: string; movementId?: string; docNo: string; docDate: unknown; qty: number; amountUsd: number; updated: boolean }) => {
    const id = (await client.query<{ id: string }>(
      `INSERT INTO sales_cost_adjustments(company_id,roll_id,sales_invoice_line_id,return_movement_id,reason,quantity,amount_usd,snapshot_updated,created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
      [companyId, a.rollId, a.lineId ?? null, a.movementId ?? null, reason, a.qty, a.amountUsd, a.updated, userId])).rows[0].id;
    await postCostAdjustmentToGl(client, { companyId, userId, adjustmentId: id, documentNo: a.docNo, isReturn: !!a.movementId, entryDate: entryDate(a.docDate).date, amountUsd: a.amountUsd });
    posted += 1;
  };

  const lines = (await client.query(
    `SELECT l.id, l.unit, l.quantity, l.metadata, l.cost_unit_price::float AS unit_price, l.cost_total::float AS total, l.cost_total_usd::float AS total_usd,
            l.cost_currency_code, l.cost_exchange_rate_to_usd::float AS rate, l.cost_snapshot_at, i.invoice_no, i.invoice_date, i.currency_code, i.exchange_rate_to_usd,
            r.id AS roll_id, r.entry_basis,
            (SELECT COALESCE(SUM(a.amount_usd),0)::float FROM sales_cost_adjustments a WHERE a.company_id=l.company_id AND a.sales_invoice_line_id=l.id AND NOT a.snapshot_updated) AS carried,
            EXISTS(SELECT 1 FROM journal_entries j WHERE j.company_id=i.company_id AND j.source_type='SALES_INVOICE' AND j.source_id=i.id) AS has_gl
       FROM sales_invoice_lines l
       JOIN sales_invoices i ON i.id=l.invoice_id AND i.company_id=l.company_id
       JOIN fabric_rolls r ON r.company_id=l.company_id
        AND r.id=COALESCE(NULLIF(l.metadata->'rollCutPrededucted'->>'originalRollId','')::uuid, NULLIF(l.metadata->'inventory'->>'fabric_roll_id','')::uuid, l.fabric_roll_id)
      WHERE l.company_id=$1 AND i.document_status='CONFIRMED' AND l.cost_missing IS NOT TRUE AND l.cost_unit_price IS NOT NULL AND r.id=ANY($2::uuid[])
      ORDER BY i.id, l.line_no FOR UPDATE OF l`, [companyId, rollIds])).rows;
  const adjusted: string[] = [];
  for (const l of lines) {
    const d = changed.get(String(l.roll_id))!;
    if (!l.cost_snapshot_at || new Date(l.cost_snapshot_at) < d.since) continue;
    const meters = Number(l.metadata?.inventory?.qty_sold_m);
    if (!(meters > 0)) continue;
    // سطر بالكيلو من رول طول: تكلفة الوحدة المحفوظة للكيلو
    const kg = l.unit === 'kg' && l.entry_basis !== 'WEIGHT' ? Number(l.quantity) : 0;
    const lineCcy = ccyOf(l.cost_currency_code);
    const rate = Number(l.rate);
    const { locked } = entryDate(l.invoice_date);
    // فروق سُجّلت وشهر الفاتورة مقفل: تدخل في رقم السطر إن فُتح الشهر
    const oldPerM = (kg > 0 ? l.total / meters : l.unit_price) + (locked ? 0 : (l.carried * rate) / meters);
    let snap: { unit: number; total: number; ccy: string; rate: number; unitUsd: number; totalUsd: number };
    if (lineCcy === d.newCcy && d.oldCcy === d.newCcy && rate > 0) {
      const unit = Math.max(0, oldPerM + d.newUnit - d.oldUnit), total = round2(meters * unit);
      snap = { unit, total, ccy: lineCcy, rate, unitUsd: round4(unit / rate), totalUsd: round2(total / rate) };
    } else {
      const s = await buildSalesLineCostSnapshot(client, companyId, meters, d.newUnit, d.newCcy, String(l.currency_code || 'USD'), Number(l.exchange_rate_to_usd));
      if (s.costMissing) continue;
      snap = { unit: d.newUnit, total: s.costTotal!, ccy: d.newCcy, rate: s.costExchangeRateToUsd!, unitUsd: s.costUnitPriceUsd!, totalUsd: s.costTotalUsd! };
    }
    const sameCcyLocked = locked && lineCcy === d.newCcy && d.oldCcy === d.newCcy;
    // فاتورة بشهر مقفل: رقمها لا يتغير، فالفرق يُحسب من فرق التكلفة وحده
    const amountUsd = sameCcyLocked ? round2((meters * (d.newUnit - d.oldUnit)) / rate) : round2(snap.totalUsd - l.total_usd - l.carried);
    adjusted.push(String(l.id));
    if (!locked) await client.query(
      `UPDATE sales_invoice_lines SET cost_unit_price=$3, cost_total=$4, cost_currency_code=$5, cost_exchange_rate_to_usd=$6, cost_unit_price_usd=$7, cost_total_usd=$8 WHERE id=$1 AND company_id=$2`,
      [l.id, companyId, round4(kg > 0 ? snap.total / kg : snap.unit), snap.total, snap.ccy, snap.rate, kg > 0 ? round4(snap.totalUsd / kg) : snap.unitUsd, snap.totalUsd]);
    if (!locked && l.carried !== 0) await client.query('UPDATE sales_cost_adjustments SET snapshot_updated=true WHERE company_id=$1 AND sales_invoice_line_id=$2', [companyId, l.id]);
    if (amountUsd !== 0 && l.has_gl) await post({ rollId: l.roll_id, lineId: l.id, docNo: l.invoice_no, docDate: l.invoice_date, qty: meters, amountUsd, updated: !locked });
  }

  // المرتجع عكس تكلفة البيع وقته، فيُعكس معه الفرق بكميته. المربوط بسطر لم يُعدَّل لا يُعدَّل.
  const returns = (await client.query(
    `SELECT m.id, m.roll_id, m.length_delta_m::float AS qty, m.created_at, i.return_no, i.return_date,
            EXISTS(SELECT 1 FROM journal_entries j WHERE j.company_id=m.company_id AND j.source_type='LATE_COGS' AND j.source_id=m.id) AS late
       FROM inventory_movements m
       JOIN return_invoices i ON i.id=m.reference_id AND i.company_id=m.company_id AND i.return_type='SALES_RETURN' AND i.status='CONFIRMED'
      WHERE m.company_id=$1 AND m.roll_id=ANY($2::uuid[]) AND m.reference_type='RETURN_INVOICE' AND m.movement_type='RETURN' AND m.length_delta_m>0
        AND EXISTS(SELECT 1 FROM journal_entries j WHERE j.company_id=i.company_id AND j.source_type='RETURN_INVOICE' AND j.source_id=i.id)
        AND NOT EXISTS(SELECT 1 FROM return_invoice_lines x WHERE x.company_id=i.company_id AND x.return_invoice_id=i.id AND x.fabric_roll_id=m.roll_id
          AND x.original_sales_invoice_line_id IS NOT NULL AND NOT (x.original_sales_invoice_line_id=ANY($3::uuid[])))
      ORDER BY m.created_at, m.id`, [companyId, rollIds, adjusted])).rows;
  for (const m of returns) {
    const d = changed.get(String(m.roll_id))!;
    if (!m.late && new Date(m.created_at) < d.since) continue;
    const [ro, rn] = [await unitsPerUsd(client, companyId, d.oldCcy), await unitsPerUsd(client, companyId, d.newCcy)];
    if (!ro || !rn) continue;
    const amountUsd = -round2(m.qty * (d.newUnit / rn - d.oldUnit / ro));
    if (amountUsd !== 0) await post({ rollId: m.roll_id, movementId: m.id, docNo: m.return_no, docDate: m.return_date, qty: m.qty, amountUsd, updated: true });
  }
  return posted;
}

/** أجرة مصنعية نزلت مصروفاً لأن التوب (أو أصله) كان بلا تكلفة: نصيب المتر منها بعملة السعر لكل توب، ونقلها من المصروف إلى المخزون مرة واحدة. */
async function claimExpensedFees(client: PoolClient, ctx: Ctx, rollIds: string[], ccy: string): Promise<Map<string, number>> {
  const { companyId, userId } = ctx;
  const out = new Map<string, number>();
  if (!rollIds.length) return out;
  const loads = (await client.query(
    `WITH RECURSIVE ${ROLL_ANCESTORS_CTE}
     SELECT DISTINCT a.seed, l.id, l.roll_id, l.invoice_currency, l.reclassified_at, i.invoice_no, i.supplier_invoice_date,
            (l.share_amount + COALESCE((SELECT SUM(x.delta_share) FROM external_service_cost_load_adjustments x WHERE x.load_id=l.id AND x.reversed_at IS NULL),0))::float AS share,
            (SELECT SUM(q.length_m)::float FROM external_job_return_lines q WHERE q.company_id=l.company_id AND q.result_roll_id=l.roll_id) AS qty
       FROM ancestors a JOIN external_service_cost_loads l ON l.company_id=$1 AND l.roll_id=a.id AND l.reversed_at IS NULL
        AND (l.expense_reason='NO_BASE_COST' OR l.reclassified_at IS NOT NULL)
       JOIN external_service_invoices i ON i.id=l.invoice_id AND i.company_id=l.company_id
      ORDER BY l.id, a.seed`, [companyId, rollIds])).rows;
  const entryDate = await lateCostEntryDate(client, companyId);
  const claimed = new Set<string>();
  for (const l of loads) {
    const from = ccyOf(l.invoice_currency), factor = await convertFactor(client, companyId, from, ccy);
    if (!factor || !(l.qty > 0) || !(l.share > 0)) continue;
    const perUnit = (l.share * factor) / l.qty;
    out.set(String(l.seed), num(out.get(String(l.seed))) + perUnit);
    if (l.reclassified_at || claimed.has(l.id)) continue;
    claimed.add(l.id);
    await client.query(
      `UPDATE external_service_cost_loads SET capitalized_amount=share_amount, expensed_amount=0, cogs_amount=0, expense_reason=NULL, roll_currency=$3, rate_used=$4,
              remaining_len_m=$5, delta_per_m=$6, reclassified_at=now() WHERE id=$1 AND company_id=$2`, [l.id, companyId, ccy, factor, l.qty, perUnit]);
    await postReclassifiedJobFeeToGl(client, { companyId, userId, loadId: l.id, invoiceNo: String(l.invoice_no), entryDate: entryDate(l.supplier_invoice_date).date, amount: round2(l.share), currencyCode: from });
  }
  return out;
}

/**
 * توب راجع من مصنعية قديمة حُمّلت أجرتها عليه وهو بلا سعر خامة: الرقم المكتوب عليه أجرة فقط، لا تكلفة.
 * يُعرف بأن كل مصادره بلا تكلفة وأن رقمه يساوي نصيب المتر من أجرة المهمة.
 */
const FEE_ONLY_SQL = `EXISTS (
  SELECT 1 FROM external_job_return_lines q JOIN external_jobs j ON j.id=q.job_id AND j.company_id=q.company_id
   WHERE q.company_id=r.company_id AND q.result_roll_id=r.id AND j.fee_posted_at IS NOT NULL AND j.fee_amount>0
     AND ABS(r.unit_cost - j.fee_amount/NULLIF((SELECT SUM(x.length_m) FROM external_job_return_lines x WHERE x.company_id=q.company_id AND x.job_id=q.job_id),0)) <= 0.0002 + r.unit_cost*0.01)
  AND EXISTS (SELECT 1 FROM external_job_return_sources s WHERE s.company_id=r.company_id AND s.result_roll_id=r.id)
  AND NOT EXISTS (SELECT 1 FROM external_job_return_sources s JOIN external_job_lines l ON l.id=s.source_line_id AND l.company_id=s.company_id JOIN fabric_rolls p ON p.id=s.source_roll_id AND p.company_id=s.company_id
                   WHERE s.company_id=r.company_id AND s.result_roll_id=r.id AND COALESCE(NULLIF(l.sent_unit_cost,0),p.unit_cost,0)>0)
  AND r.purchase_invoice_line_id IS NULL AND r.import_batch_id IS NULL`;

export const generalCostInput = z.object({
  itemId: z.string().uuid('الخامة غير صالحة'),
  basis: z.enum(['METER', 'KG']),
  unitCost: z.coerce.number().positive('السعر يجب أن يكون أكبر من صفر').max(1e9),
  notes: z.string().trim().max(500).optional(),
}).strict();

export type GeneralCostResult = { itemId: string; basis: 'METER' | 'KG'; unitCost: number; previous: number | null; currencyCode: string; rolls: number; soldDocuments: number };

/** يحفظ السعر العام لخامة ويوصله إلى كل أتوابها المشمولة وما بيع منها، في معاملة واحدة. */
export async function setGeneralFabricCost(client: PoolClient, companyId: string, userId: string | null, raw: unknown): Promise<GeneralCostResult> {
  const input = generalCostInput.parse(raw);
  const { itemId, basis } = input;
  const price = round4(input.unitCost);
  if (!(price > 0)) fail('السعر يجب أن يكون أكبر من صفر');
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`general-cost:${companyId}:${itemId}`]);
  if (!(await client.query('SELECT 1 FROM fabric_items WHERE id=$1 AND company_id=$2', [itemId, companyId])).rows.length) fail('الخامة غير موجودة', 'NOT_FOUND');
  // كل فرع يسعّر بعملته
  const ccy = await resolveCompanyDefaultCurrency(client, companyId);
  if (!(await unitsPerUsd(client, companyId, ccy))) fail(`أدخل سعر صرف ${ccy} أولاً`);
  const prev = (await client.query<{ unit_cost: string; currency_code: string }>(
    'SELECT unit_cost, currency_code FROM fabric_general_costs WHERE company_id=$1 AND item_id=$2 AND basis=$3 ORDER BY id DESC LIMIT 1', [companyId, itemId, basis])).rows[0];
  await client.query('INSERT INTO fabric_general_costs(company_id,item_id,basis,unit_cost,currency_code,notes,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [companyId, itemId, basis, price, ccy, input.notes || null, userId]);

  const ctx: Ctx = { companyId, userId, reason: 'GENERAL_PRICE' };
  // الخامة نفسها، وما خرج منها من المصبغة أو القص ولو صار خامة أخرى
  const rolls = (await client.query(
    `WITH RECURSIVE fam(id) AS (
       SELECT id FROM fabric_rolls WHERE company_id=$1 AND (item_id=$2 OR general_cost_item_id=$2)
       UNION SELECT c.id FROM fam JOIN LATERAL (
         SELECT s.result_roll_id AS id FROM external_job_return_sources s WHERE s.company_id=$1 AND s.source_roll_id=fam.id
         UNION ALL SELECT f.id FROM fabric_rolls f WHERE f.company_id=$1 AND f.cut_from_roll_id=fam.id) c ON true)
     SELECT r.id, r.unit_cost::float AS unit, r.currency_code AS ccy, r.general_cost_item_id AS gitem, r.general_cost_base::float AS base, r.general_cost_share::float AS share, r.general_cost_at AS since, r.created_at,
            (COALESCE(r.unit_cost,0)>0 AND r.general_cost_item_id IS NULL AND ${FEE_ONLY_SQL}) AS fee_only
       FROM fabric_rolls r WHERE r.company_id=$1 AND r.id IN (SELECT id FROM fam)
        AND r.entry_basis = CASE WHEN $3='KG' THEN 'WEIGHT' ELSE 'LENGTH' END
      ORDER BY r.id FOR UPDATE OF r`, [companyId, itemId, basis])).rows;
  // رول إنتاج لم تُعتمد تكلفته: أي رقم عليه أجرة ناقصة، والسعر العام مؤقت حتى الاعتماد
  const pending = new Set((await productionOrdersOfRolls(client, companyId, rolls.filter((r) => !r.gitem && r.unit > 0 && !r.fee_only).map((r) => r.id)))
    .filter((o) => !o.closed).map((o) => o.seed));

  const updates: Array<{ id: string; unit: number; base: number; share: number; since: Date | null }> = [];
  const first: string[] = [], unchanged: string[] = [], deltas: Delta[] = [], fresh: typeof rolls = [];
  for (const r of rolls) {
    if (r.gitem && r.base > 0) {
      if (r.gitem !== itemId) continue;
      const base = round4(price * r.share), oldCcy = ccyOf(r.ccy);
      const f = await convertFactor(client, companyId, oldCcy, ccy);
      if (!f) continue;
      const unit = round4(Math.max(0, num(r.unit) - r.base) * f + base);
      if (Math.abs(unit - r.unit) <= EPS && Math.abs(base - r.base) <= EPS && oldCcy === ccy) { unchanged.push(r.id); continue; }
      updates.push({ id: r.id, unit, base, share: r.share, since: r.since });
      deltas.push({ rollId: r.id, oldUnit: r.unit, oldCcy, newUnit: unit, newCcy: ccy, since: r.since });
    } else if (r.gitem || !(r.unit > 0) || r.fee_only || pending.has(r.id)) fresh.push(r);
  }
  const fees = await claimExpensedFees(client, ctx, fresh.map((r) => r.id), ccy);
  for (const r of fresh) {
    const f = r.unit > 0 ? await convertFactor(client, companyId, ccyOf(r.ccy), ccy) : 1;
    if (!f) continue;
    const unit = round4(num(r.unit) * f + num(fees.get(r.id)) + price);
    // أجرة قديمة سُجّلت كأنها تكلفة: ما بيع بها يأخذ الفرق. غيرها بيع «بلا تكلفة بعد» فيأخذ تكلفته كاملة
    if (r.fee_only) deltas.push({ rollId: r.id, oldUnit: r.unit, oldCcy: ccyOf(r.ccy), newUnit: unit, newCcy: ccy, since: r.created_at });
    else first.push(r.id);
    updates.push({ id: r.id, unit, base: price, share: 1, since: r.fee_only ? r.created_at : null });
  }
  if (updates.length) await client.query(
    `UPDATE fabric_rolls r SET unit_cost=u.unit, currency_code=$3, general_cost_item_id=$2, general_cost_base=u.base, general_cost_share=u.share, general_cost_at=COALESCE(u.since, now()), updated_at=now()
       FROM unnest($4::uuid[],$5::numeric[],$6::numeric[],$7::numeric[],$8::timestamptz[]) AS u(id,unit,base,share,since) WHERE r.company_id=$1 AND r.id=u.id`,
    [companyId, itemId, ccy, updates.map((u) => u.id), updates.map((u) => u.unit), updates.map((u) => u.base), updates.map((u) => u.share), updates.map((u) => u.since)]);
  for (const u of updates) await syncSentCost(client, companyId, u.id, u.unit, ccy);

  const late = await applyLateProductionCost(client, { companyId, userId, rollIds: first });
  const adjusted = await adjustSoldCost(client, ctx, deltas);
  // بيع «بلا تكلفة بعد» على توب صار له سعر (كخامة صُحّحت بعد البيع) يأخذ تكلفته هنا
  const lateOnly = await applyLateProductionCost(client, { companyId, userId, rollIds: [...unchanged, ...deltas.map((d) => d.rollId)], skipReturns: true });
  const result: GeneralCostResult = { itemId, basis, unitCost: price, previous: prev ? Number(prev.unit_cost) : null, currencyCode: ccy, rolls: updates.length,
    soldDocuments: late.saleLines + late.returns + adjusted + lateOnly.saleLines };
  await insertAuditLog(client, { companyId, userId, action: 'FABRIC_GENERAL_COST_SET', entityType: 'fabric_item', entityId: itemId, details: { ...result, notes: input.notes ?? null } });
  return result;
}

/**
 * سعر حقيقي وصل إلى توب يحمل السعر العام (فاتورة شراء، إدخال يدوي، تكلفة إنتاج معتمدة): يحل محله نهائياً، ويصل الفرق إلى ما بيع منه
 * وإلى ما خرج منه من المصبغة أو القص. `newUnit` تكلفة التوب كاملة بما عليها من أجرة. التوب الذي لا يحمل سعراً عاماً يُتجاهل.
 * يُستدعى قبل أي كتابة أخرى على تكلفة هذه الأتواب.
 */
export async function releaseGeneralCost(
  client: PoolClient, companyId: string, userId: string | null,
  items: Array<{ rollId: string; newUnit: number; currency: string | null }>, reason: 'OWN_PRICE' | 'PRODUCTION_COST' = 'OWN_PRICE',
): Promise<string[]> {
  const wanted = new Map(items.filter((i) => i.newUnit > 0).map((i) => [i.rollId, i]));
  if (!wanted.size) return [];
  const SELECT = `SELECT id, unit_cost::float AS unit, currency_code AS ccy, general_cost_item_id AS gitem, general_cost_base::float AS base, general_cost_share::float AS share, general_cost_at AS since
    FROM fabric_rolls WHERE company_id=$1 AND id=ANY($2::uuid[]) AND general_cost_item_id IS NOT NULL ORDER BY id FOR UPDATE`;
  const roots = (await client.query(SELECT, [companyId, [...wanted.keys()]])).rows;
  const deltas: Delta[] = [], first: string[] = [], done = new Set<string>(wanted.keys());
  // rel: ما تحرّر من السعر العام في التوب (1 = كله)
  let queue: Array<{ id: string; change: number; ccy: string; rel: number; gitem: string }> = [];
  const save = async (r: { id: string; unit: number | null; ccy: string | null; base: number; since: Date }, unit: number, ccy: string, left: { base: number; share: number } | null) => {
    await client.query(
      `UPDATE fabric_rolls SET unit_cost=$3, currency_code=$4, general_cost_item_id=CASE WHEN $5::numeric IS NULL THEN NULL ELSE general_cost_item_id END,
              general_cost_base=$5, general_cost_share=COALESCE($6::numeric,1), general_cost_at=CASE WHEN $5::numeric IS NULL THEN NULL ELSE general_cost_at END, updated_at=now()
        WHERE id=$1 AND company_id=$2`, [r.id, companyId, unit, ccy, left?.base ?? null, left?.share ?? null]);
    await syncSentCost(client, companyId, r.id, unit, ccy);
    if (r.base > 0 && num(r.unit) > 0) deltas.push({ rollId: r.id, oldUnit: num(r.unit), oldCcy: ccyOf(r.ccy), newUnit: unit, newCcy: ccy, since: r.since });
    else first.push(r.id);
  };
  for (const r of roots) {
    const w = wanted.get(r.id)!, oldCcy = ccyOf(r.ccy), ccy = ccyOf(w.currency ?? r.ccy), unit = round4(w.newUnit);
    await save(r, unit, ccy, null);
    const back = await convertFactor(client, companyId, ccy, oldCcy);
    if (back && reason === 'OWN_PRICE') queue.push({ id: r.id, change: unit * back - num(r.unit), ccy: oldCcy, rel: 1, gitem: r.gitem });
  }
  while (queue.length) {
    const parents = new Map(queue.map((p) => [p.id, p]));
    queue = [];
    const links = (await client.query<{ parent: string; child: string; part: number }>(
      `SELECT s.source_roll_id AS parent, s.result_roll_id AS child,
              (SUM(s.length_m)/NULLIF((SELECT SUM(a.length_m) FROM external_job_return_sources a WHERE a.company_id=$1 AND a.result_roll_id=s.result_roll_id),0))::float AS part
         FROM external_job_return_sources s WHERE s.company_id=$1 AND s.source_roll_id=ANY($2::uuid[]) GROUP BY 1,2
       UNION ALL SELECT cut_from_roll_id, id, 1 FROM fabric_rolls WHERE company_id=$1 AND cut_from_roll_id=ANY($2::uuid[])`, [companyId, [...parents.keys()]])).rows
      .filter((l) => !done.has(l.child));
    const byChild = new Map<string, typeof links>();
    for (const l of links) byChild.set(l.child, [...(byChild.get(l.child) ?? []), l]);
    for (const r of (await client.query(SELECT, [companyId, [...byChild.keys()]])).rows) {
      done.add(r.id);
      let change = 0, rel = 0;
      for (const l of byChild.get(r.id)!) {
        const p = parents.get(l.parent)!, f = await convertFactor(client, companyId, p.ccy, ccyOf(r.ccy));
        if (p.gitem !== r.gitem || !f) continue;
        change += p.change * f * num(l.part); rel += p.rel * num(l.part);
      }
      if (!(rel > 0)) continue;
      const kept = Math.max(0, num(r.share) - rel), keep = kept > 1e-6 && r.share > 0;
      await save(r, round4(Math.max(0, num(r.unit) + change)), ccyOf(r.ccy), keep ? { base: round4((r.base * kept) / r.share), share: kept } : null);
      queue.push({ id: r.id, change, ccy: ccyOf(r.ccy), rel: Math.min(1, rel), gitem: r.gitem });
    }
  }
  const ctx: Ctx = { companyId, userId, reason };
  await adjustSoldCost(client, ctx, deltas);
  // اعتماد تكلفة الإنتاج يوصل ما بيع «بلا تكلفة بعد» بنفسه لكل رولات الأمر
  if (reason === 'OWN_PRICE') {
    await applyLateProductionCost(client, { companyId, userId, rollIds: first });
    await applyLateProductionCost(client, { companyId, userId, rollIds: deltas.map((d) => d.rollId), skipReturns: true });
  }
  return deltas.map((d) => d.rollId);
}

/** التوب الراجع من المصبغة يرث الجزء العام من أتوابه الأصلية (متوسط مرجّح عند تعدد المصادر)، فيتبع سعر خامته الخام بعد الصباغة. */
export async function inheritGeneralCost(db: Pick<PoolClient, 'query'>, companyId: string, rollId: string, sources: Array<{ rollId: string; qty: number }>, averaged: boolean): Promise<void> {
  const rows = (await db.query('SELECT id, general_cost_item_id AS gitem, general_cost_base::float AS base, general_cost_share::float AS share FROM fabric_rolls WHERE company_id=$1 AND id=ANY($2::uuid[]) AND general_cost_item_id IS NOT NULL',
    [companyId, sources.map((s) => s.rollId)])).rows;
  const used = averaged ? sources : sources.slice(0, 1);
  const gitem = used.map((s) => rows.find((r) => r.id === s.rollId)?.gitem).find(Boolean);
  if (!gitem) return;
  const total = used.reduce((n, s) => n + s.qty, 0);
  let base = 0, share = 0;
  for (const s of used) {
    const r = rows.find((x) => x.id === s.rollId && x.gitem === gitem);
    if (r) { base += (r.base * s.qty) / total; share += (r.share * s.qty) / total; }
  }
  await db.query('UPDATE fabric_rolls SET general_cost_item_id=$3, general_cost_base=$4, general_cost_share=$5, general_cost_at=now() WHERE id=$1 AND company_id=$2 AND COALESCE(unit_cost,0)>0',
    [rollId, companyId, gitem, round4(base), share]);
}

/** قائمة الخامات بأسعارها العامة وما ينتظر تكلفة. سطر لكل خامة ووحدة لها أتواب أو سعر. */
export async function listGeneralFabricCosts(db: Pool | PoolClient, companyId: string, search: string, onlyMissing: boolean) {
  const rows = (await db.query(
    `WITH rolls AS (
       SELECT item_id, CASE WHEN entry_basis='WEIGHT' THEN 'KG' ELSE 'METER' END AS basis, count(*) FILTER (WHERE status<>'INACTIVE')::int AS rolls,
              COALESCE(SUM(length_m) FILTER (WHERE status IN ('AVAILABLE','RESERVED')),0)::float AS stock_qty,
              count(*) FILTER (WHERE status<>'INACTIVE' AND COALESCE(unit_cost,0)=0)::int AS uncosted_rolls,
              count(*) FILTER (WHERE status<>'INACTIVE' AND general_cost_base>0)::int AS general_rolls
         FROM fabric_rolls WHERE company_id=$1 GROUP BY 1,2),
     sold AS (
       SELECT r.item_id, CASE WHEN r.entry_basis='WEIGHT' THEN 'KG' ELSE 'METER' END AS basis, count(*)::int AS uncosted_sales
         FROM sales_invoice_lines l JOIN sales_invoices i ON i.id=l.invoice_id AND i.company_id=l.company_id AND i.document_status='CONFIRMED'
         JOIN fabric_rolls r ON r.id=l.fabric_roll_id AND r.company_id=l.company_id
        WHERE l.company_id=$1 AND l.cost_missing IS TRUE GROUP BY 1,2),
     price AS (
       SELECT DISTINCT ON (item_id,basis) item_id, basis, unit_cost::float AS unit_cost, currency_code, created_at, created_by
         FROM fabric_general_costs WHERE company_id=$1 ORDER BY item_id, basis, id DESC),
     keys AS (SELECT item_id,basis FROM rolls UNION SELECT item_id,basis FROM price)
     SELECT k.item_id, k.basis, fi.name AS item_name, fi.internal_code, fi.fabric_stage, COALESCE(r.rolls,0) AS rolls, COALESCE(r.stock_qty,0) AS stock_qty,
            COALESCE(r.uncosted_rolls,0) AS uncosted_rolls, COALESCE(r.general_rolls,0) AS general_rolls, COALESCE(s.uncosted_sales,0) AS uncosted_sales,
            p.unit_cost, p.currency_code, p.created_at::text AS updated_at, COALESCE(u.full_name,u.username) AS updated_by
       FROM keys k JOIN fabric_items fi ON fi.id=k.item_id AND fi.company_id=$1
       LEFT JOIN rolls r ON r.item_id=k.item_id AND r.basis=k.basis LEFT JOIN sold s ON s.item_id=k.item_id AND s.basis=k.basis
       LEFT JOIN price p ON p.item_id=k.item_id AND p.basis=k.basis LEFT JOIN users u ON u.id=p.created_by
      WHERE ($2='' OR fi.name ILIKE '%'||$2||'%' OR fi.internal_code ILIKE '%'||$2||'%')
        AND (NOT $3::boolean OR (p.unit_cost IS NULL AND (COALESCE(r.uncosted_rolls,0)>0 OR COALESCE(s.uncosted_sales,0)>0)))
      ORDER BY (p.unit_cost IS NULL) DESC, COALESCE(s.uncosted_sales,0) DESC, COALESCE(r.uncosted_rolls,0) DESC, fi.name, k.basis LIMIT 500`, [companyId, search.trim(), onlyMissing])).rows;
  return { currencyCode: await resolveCompanyDefaultCurrency(db as PoolClient, companyId), rows };
}

export async function generalFabricCostHistory(db: Pool | PoolClient, companyId: string, itemId: string) {
  return (await db.query(
    `SELECT g.basis, g.unit_cost::float AS unit_cost, g.currency_code, g.notes, g.created_at::text AS created_at, COALESCE(u.full_name,u.username) AS created_by
       FROM fabric_general_costs g LEFT JOIN users u ON u.id=g.created_by WHERE g.company_id=$1 AND g.item_id=$2 ORDER BY g.id DESC LIMIT 100`, [companyId, itemId])).rows;
}
