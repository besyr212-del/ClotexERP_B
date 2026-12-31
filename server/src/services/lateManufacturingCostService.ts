import type { PoolClient } from 'pg';
import { buildSalesLineCostSnapshot } from './salesInvoiceService.js';
import { postLateCogsToGl } from './glPostingService.js';
import { getPeriodLock } from './accountingPeriodLockService.js';
import { todayYmd } from '../utils/businessDate.js';

const EPS = 1e-4;
const round4 = (n: number) => Math.round(n * 10000) / 10000;
const ymd = (d: unknown) => (d instanceof Date ? d.toISOString() : String(d)).slice(0, 10);

/** تاريخ قيد الفرق: تاريخ المستند إن كانت فترته مفتوحة، وإلا فاليوم. */
export async function lateCostEntryDate(client: PoolClient, companyId: string): Promise<(docDate: unknown) => { date: string; locked: boolean }> {
  const { lockedThrough } = await getPeriodLock(client, companyId);
  return (docDate) => {
    const d = ymd(docDate), locked = !!lockedThrough && d <= lockedThrough;
    return { date: locked ? todayYmd() : d, locked };
  };
}

/**
 * وصول التكلفة إلى ما بيع قبل اعتمادها (C-045). يُستدعى مرة واحدة داخل معاملة اعتماد تكلفة أمر الإنتاج، بعد قفل الرولات
 * وكتابة تكلفتها:
 *  - كل سطر بيع مؤكد «بلا تكلفة بعد» على هذه الرولات يأخذ لقطة تكلفته، وقيد تكلفة واحداً (مدين تكلفة المبيعات / دائن المخزون).
 *  - كل مرتجع مبيعات سبق الاعتماد يأخذ القيد المعاكس بكميته.
 * تاريخ القيد هو تاريخ المستند إن كانت فترته مفتوحة، وإلا فتاريخ اليوم. المستند الذي لا قيد إيراد له لا يُنشأ له قيد تكلفة.
 */
export async function applyLateProductionCost(
  client: PoolClient,
  input: { companyId: string; userId: string | null; rollIds: string[]; /** أتواب كانت لها تكلفة: مرتجعاتها لها قيدها، فلا يُنشأ لها قيد كامل ثانٍ. */ skipReturns?: boolean | string[] },
): Promise<{ saleLines: number; returns: number }> {
  const { companyId, userId, rollIds } = input;
  if (!rollIds.length) return { saleLines: 0, returns: 0 };
  const dateOf = await lateCostEntryDate(client, companyId);
  const entryDate = (docDate: unknown) => dateOf(docDate).date;
  const returnRollIds = input.skipReturns === true ? [] : rollIds.filter((id) => !(Array.isArray(input.skipReturns) && input.skipReturns.includes(id)));

  const sales = (await client.query(
    `SELECT l.id, l.quantity, l.unit, l.metadata, i.invoice_no, i.invoice_date, i.currency_code, i.exchange_rate_to_usd,
            r.unit_cost, r.currency_code AS roll_currency, r.entry_basis,
            EXISTS(SELECT 1 FROM journal_entries j WHERE j.company_id=i.company_id AND j.source_type='SALES_INVOICE' AND j.source_id=i.id) AS has_gl
       FROM sales_invoice_lines l
       JOIN sales_invoices i ON i.id=l.invoice_id AND i.company_id=l.company_id
       JOIN fabric_rolls r ON r.company_id=l.company_id
        AND r.id=COALESCE(NULLIF(l.metadata->'rollCutPrededucted'->>'originalRollId','')::uuid, NULLIF(l.metadata->'inventory'->>'fabric_roll_id','')::uuid, l.fabric_roll_id)
      WHERE l.company_id=$1 AND i.document_status='CONFIRMED' AND l.cost_missing IS TRUE AND r.id=ANY($2::uuid[])
      ORDER BY i.id, l.line_no FOR UPDATE OF l`, [companyId, rollIds])).rows;

  const costed: string[] = [];
  for (const l of sales) {
    const meters = Number(l.metadata?.inventory?.qty_sold_m);
    if (!(meters > EPS)) continue;
    const snap = await buildSalesLineCostSnapshot(client, companyId, meters, l.unit_cost == null ? null : Number(l.unit_cost),
      l.roll_currency, String(l.currency_code || 'USD'), Number(l.exchange_rate_to_usd));
    if (snap.costMissing) continue;
    // سطر بالكيلو من رول طول: تكلفة الوحدة المحفوظة للكيلو، كما في تأكيد الفاتورة
    const kg = l.unit === 'kg' && l.entry_basis !== 'WEIGHT' ? Number(l.quantity) : 0;
    const perUnit = kg > EPS ? round4(snap.costTotal! / kg) : snap.costUnitPrice;
    const perUnitUsd = kg > EPS ? round4(snap.costTotalUsd! / kg) : snap.costUnitPriceUsd;
    await client.query(
      `UPDATE sales_invoice_lines SET cost_unit_price=$3, cost_total=$4, cost_currency_code=$5, cost_exchange_rate_to_usd=$6,
              cost_unit_price_usd=$7, cost_total_usd=$8, cost_source=$9, cost_snapshot_at=now(), cost_missing=false,
              metadata=jsonb_set(COALESCE(metadata,'{}'::jsonb),'{lateCost}',$10::jsonb)
        WHERE id=$1 AND company_id=$2`,
      [l.id, companyId, perUnit, snap.costTotal, snap.costCurrencyCode, snap.costExchangeRateToUsd, perUnitUsd, snap.costTotalUsd, snap.costSource,
        JSON.stringify({ at: new Date().toISOString(), qtyM: meters })]);
    costed.push(String(l.id));
    if (l.has_gl) await postLateCogsToGl(client, { companyId, userId, sourceId: String(l.id), documentNo: String(l.invoice_no),
      entryDate: entryDate(l.invoice_date), quantity: meters, unitCostUsd: snap.costUnitPriceUsd!, direction: 'SALE' });
  }

  // مرتجعات سبقت الاعتماد. المرتجع المربوط بسطر كانت تكلفته معروفة وقت بيعه عُكست تكلفته في قيده الأصلي، فلا يُكرَّر.
  const returns = (await client.query(
    `SELECT m.id, m.length_delta_m, i.return_no, i.return_date, r.unit_cost, r.currency_code AS roll_currency
       FROM inventory_movements m
       JOIN return_invoices i ON i.id=m.reference_id AND i.company_id=m.company_id AND i.return_type='SALES_RETURN' AND i.status='CONFIRMED'
       JOIN fabric_rolls r ON r.id=m.roll_id AND r.company_id=m.company_id
      WHERE m.company_id=$1 AND m.roll_id=ANY($2::uuid[]) AND m.reference_type='RETURN_INVOICE' AND m.movement_type='RETURN' AND m.length_delta_m>0
        AND EXISTS(SELECT 1 FROM journal_entries j WHERE j.company_id=i.company_id AND j.source_type='RETURN_INVOICE' AND j.source_id=i.id)
        AND NOT EXISTS(SELECT 1 FROM return_invoice_lines x WHERE x.company_id=i.company_id AND x.return_invoice_id=i.id AND x.fabric_roll_id=m.roll_id
          AND x.original_sales_invoice_line_id IS NOT NULL AND NOT (x.original_sales_invoice_line_id=ANY($3::uuid[])))
      ORDER BY m.created_at, m.id`, [companyId, returnRollIds, costed])).rows;
  let returned = 0;
  for (const m of returns) {
    const qty = Number(m.length_delta_m);
    const snap = await buildSalesLineCostSnapshot(client, companyId, qty, m.unit_cost == null ? null : Number(m.unit_cost), m.roll_currency, 'USD', 1);
    if (snap.costMissing) continue;
    await postLateCogsToGl(client, { companyId, userId, sourceId: String(m.id), documentNo: String(m.return_no),
      entryDate: entryDate(m.return_date), quantity: qty, unitCostUsd: snap.costUnitPriceUsd!, direction: 'RETURN' });
    returned++;
  }
  return { saleLines: costed.length, returns: returned };
}
