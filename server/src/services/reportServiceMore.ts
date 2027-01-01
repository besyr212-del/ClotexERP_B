import { saleLineSourceRollSql } from './rollCutLinkHelper.js';
import { itemCodeDisplaySql } from '../utils/displayMaterialCode.js';
import { formatTotalsByCurrency } from './currencyTotals.js';
import { getPool } from '../db/pool.js';
import type { ReportWarning, UnifiedReportPayload } from './reportTypes.js';
import { nowIso } from './reportTypes.js';
import { buildReportPayload, dateCol, emptyReport, moneyCol, numCol, pageParams, textCol } from './reportHelpers.js';
import { reportPartyActivity } from './reportService.js';

// ─── Sales (operational) & C-049 centralized native-currency USD conversion ──

const sqlActiveRateToUsd = (companyIdExpr: string, currencyExpr: string) =>
  `(SELECT er.exchange_rate_to_usd FROM exchange_rates er WHERE er.company_id = ${companyIdExpr} AND UPPER(er.currency_code) = UPPER(${currencyExpr}) AND er.is_active = true AND er.exchange_rate_to_usd > 0 LIMIT 1)`;

const sqlIsUnconvertedNonUsd = (docAlias: string) =>
  `(COALESCE(${docAlias}.usd_converted, true) IS FALSE AND UPPER(COALESCE(${docAlias}.currency_code, 'USD')) <> 'USD')`;

const sqlIsMissingExchangeRate = (docAlias: string) =>
  `(${sqlIsUnconvertedNonUsd(docAlias)} AND ${sqlActiveRateToUsd(`${docAlias}.company_id`, `${docAlias}.currency_code`)} IS NULL)`;

const sqlDocAmountUsd = (docAlias: string, origExpr: string, usdExpr?: string) => `
  (CASE
    WHEN ${sqlIsUnconvertedNonUsd(docAlias)}
      THEN (${origExpr})::numeric / NULLIF(${sqlActiveRateToUsd(`${docAlias}.company_id`, `${docAlias}.currency_code`)}, 0)
    ELSE ${
      usdExpr
        ? `COALESCE(${usdExpr}, CASE WHEN UPPER(${docAlias}.currency_code) = 'USD' THEN (${origExpr})::numeric ELSE (${origExpr})::numeric / NULLIF(${docAlias}.exchange_rate_to_usd, 0) END, 0)`
        : `CASE WHEN UPPER(${docAlias}.currency_code) = 'USD' THEN (${origExpr})::numeric ELSE (${origExpr})::numeric / NULLIF(${docAlias}.exchange_rate_to_usd, 0) END`
    }
  END)::numeric`;

/** Net line revenue in USD — respects line_discount or legacy header discount allocation, and C-049 current active rate for unconverted branch-currency invoices. */
const SQL_NET_LINE_REVENUE_USD = `
  ROUND(
    CASE
      WHEN ${sqlIsUnconvertedNonUsd('si')} THEN
        (CASE
          WHEN COALESCE(sil.line_discount, 0) > 0 THEN sil.line_total
          WHEN si.discount_total > 0 AND si.subtotal > 0 THEN sil.line_total * (si.total_amount / NULLIF(si.subtotal, 0))
          ELSE sil.line_total
        END) / NULLIF(${sqlActiveRateToUsd('si.company_id', 'si.currency_code')}, 0)
      WHEN COALESCE(sil.line_discount, 0) > 0 OR COALESCE(sil.line_discount_usd, 0) > 0
        THEN COALESCE(
          sil.line_total_usd,
          CASE WHEN si.currency_code = 'USD' THEN sil.line_total ELSE sil.line_total / NULLIF(si.exchange_rate_to_usd, 0) END,
          0
        )
      WHEN si.discount_total > 0 AND si.subtotal > 0
        THEN COALESCE(
          sil.line_total_usd,
          CASE WHEN si.currency_code = 'USD' THEN sil.line_total ELSE sil.line_total / NULLIF(si.exchange_rate_to_usd, 0) END,
          0
        ) * (si.total_amount / NULLIF(si.subtotal, 0))
      ELSE COALESCE(
        sil.line_total_usd,
        CASE WHEN si.currency_code = 'USD' THEN sil.line_total ELSE sil.line_total / NULLIF(si.exchange_rate_to_usd, 0) END,
        0
      )
    END,
    4
  )::numeric`;

/** Net return line amount in USD — handles unconverted branch-currency returns and header return discounts. */
const sqlReturnLineNetUsd = (riAlias = 'ri', rilAlias = 'ril') => `
  ROUND(
    CASE
      WHEN COALESCE(${riAlias}.settlement_type, 'CREDIT_BALANCE') = 'NO_FINANCIAL_EFFECT' THEN 0
      WHEN ${sqlIsUnconvertedNonUsd(riAlias)} THEN
        (CASE
          WHEN COALESCE(${riAlias}.subtotal, 0) > 0
            THEN (${rilAlias}.line_total / ${riAlias}.subtotal) * GREATEST(0, COALESCE(${riAlias}.subtotal, 0) - COALESCE(${riAlias}.discount_total, 0))
          ELSE ${rilAlias}.line_total
        END) / NULLIF(${sqlActiveRateToUsd(`${riAlias}.company_id`, `${riAlias}.currency_code`)}, 0)
      WHEN COALESCE(${riAlias}.subtotal, 0) > 0 AND (COALESCE(${riAlias}.subtotal_usd, 0) > 0 OR COALESCE(${rilAlias}.line_total_usd, 0) > 0)
        THEN (COALESCE(NULLIF(${rilAlias}.line_total_usd, 0), CASE WHEN ${riAlias}.currency_code = 'USD' THEN ${rilAlias}.line_total ELSE ${rilAlias}.line_total / NULLIF(${riAlias}.exchange_rate_to_usd, 0) END, 0) / ${riAlias}.subtotal)
             * GREATEST(0, COALESCE(NULLIF(${riAlias}.subtotal_usd, 0), CASE WHEN ${riAlias}.currency_code = 'USD' THEN ${riAlias}.subtotal ELSE ${riAlias}.subtotal / NULLIF(${riAlias}.exchange_rate_to_usd, 0) END, 0) - COALESCE(${riAlias}.discount_total_usd, 0))
      ELSE COALESCE(
        NULLIF(${rilAlias}.line_total_usd, 0),
        CASE WHEN ${riAlias}.currency_code = 'USD' THEN ${rilAlias}.line_total ELSE ${rilAlias}.line_total / NULLIF(${riAlias}.exchange_rate_to_usd, 0) END,
        0
      )
    END,
    4
  )::numeric`;

const SQL_RETURN_LINE_NET_USD = sqlReturnLineNetUsd('ri', 'ril');

/** ربح السطر/الفاتورة: مجهول (NULL) ما دام فيها بضاعة بلا تكلفة بعد أو فاتورة بلا سعر صرف نشط، فلا يظهر صفراً ولا خسارة ولا ربحاً مضللاً. */
const LINE_PROFIT_USD = `(CASE WHEN cost_quality IN ('MISSING_COST', 'MISSING_EXCHANGE_RATE') OR sales_amount IS NULL OR cost_amount IS NULL THEN NULL ELSE sales_amount - cost_amount END)`;
/** الهامش يُحسب على المبيعات المعروفة تكلفتها وسعر صرفها فقط؛ ثمن ما بيع بلا تكلفة بعد يظهر في عمود مستقل. */
const MARGIN_COSTED_REVENUE = `((COALESCE(s.revenue, 0) - COALESCE(s.uncosted, 0)) - (COALESCE(r.ret_revenue, 0) - COALESCE(r.ret_uncosted, 0)))`;
const INVOICE_PROFIT_USD = `(CASE WHEN missing_exchange_rate OR missing_cost_count > 0 OR sales_amount IS NULL OR cost_amount IS NULL THEN NULL ELSE sales_amount - cost_amount END)`;

const sqlLineCostUsd = (siAlias = 'si', silAlias = 'sil', frAlias = 'fr') => `
  CASE
    WHEN ${sqlIsUnconvertedNonUsd(siAlias)} THEN
      CASE
        WHEN ${silAlias}.cost_source = 'MISSING'
             OR (COALESCE(${silAlias}.cost_missing, false) IS TRUE AND (${silAlias}.cost_total IS NULL OR ${silAlias}.cost_total <= 0))
          THEN 0
        WHEN ${silAlias}.cost_source IS NOT NULL AND ${silAlias}.cost_source <> 'MISSING' THEN
          CASE
            WHEN UPPER(COALESCE(${silAlias}.cost_currency_code, '')) = UPPER(COALESCE(${siAlias}.currency_code, ''))
              THEN ${silAlias}.cost_total / NULLIF(${sqlActiveRateToUsd(`${siAlias}.company_id`, `${siAlias}.currency_code`)}, 0)
            WHEN UPPER(COALESCE(${silAlias}.cost_currency_code, 'USD')) = 'USD'
              THEN COALESCE(${silAlias}.cost_total_usd, ${silAlias}.cost_total)
            WHEN ${silAlias}.cost_total_usd IS NOT NULL AND COALESCE(${silAlias}.cost_missing, false) IS FALSE
              THEN ${silAlias}.cost_total_usd
            WHEN ${silAlias}.cost_exchange_rate_to_usd IS NOT NULL AND ${silAlias}.cost_exchange_rate_to_usd > 0
              THEN ${silAlias}.cost_total / ${silAlias}.cost_exchange_rate_to_usd
            ELSE ${silAlias}.cost_total / NULLIF(${sqlActiveRateToUsd(`${siAlias}.company_id`, `${silAlias}.cost_currency_code`)}, 0)
          END
        WHEN ${silAlias}.cost_source IS NULL AND COALESCE(${silAlias}.cost_missing, false) IS FALSE AND ${frAlias}.unit_cost IS NOT NULL AND ${frAlias}.unit_cost > 0 THEN
          (
            (CASE WHEN ${silAlias}.unit = 'yard' THEN ${silAlias}.quantity * 0.9144 WHEN ${silAlias}.unit = 'kg' AND ${frAlias}.entry_basis = 'WEIGHT' THEN ${silAlias}.quantity WHEN ${silAlias}.unit = 'kg' THEN 0 ELSE ${silAlias}.quantity END) * ${frAlias}.unit_cost
            / NULLIF(
              CASE
                WHEN UPPER(COALESCE(${frAlias}.currency_code, 'USD')) = 'USD' THEN 1
                WHEN UPPER(COALESCE(${frAlias}.currency_code, ${siAlias}.currency_code, '')) = UPPER(COALESCE(${siAlias}.currency_code, ''))
                  THEN ${sqlActiveRateToUsd(`${siAlias}.company_id`, `${siAlias}.currency_code`)}
                ELSE ${sqlActiveRateToUsd(`${siAlias}.company_id`, `${frAlias}.currency_code`)}
              END,
              0
            )
          )
        ELSE 0
      END
    WHEN ${silAlias}.cost_source IS NOT NULL
         AND ${silAlias}.cost_source <> 'MISSING'
         AND COALESCE(${silAlias}.cost_missing, false) IS FALSE
         AND ${silAlias}.cost_total_usd IS NOT NULL
      THEN ${silAlias}.cost_total_usd
    WHEN ${silAlias}.cost_source IS NOT NULL
         AND ${silAlias}.cost_source <> 'MISSING'
         AND COALESCE(${silAlias}.cost_missing, false) IS FALSE
         AND ${silAlias}.cost_total IS NOT NULL
         AND ${silAlias}.cost_exchange_rate_to_usd IS NOT NULL
         AND ${silAlias}.cost_exchange_rate_to_usd > 0
      THEN ${silAlias}.cost_total / ${silAlias}.cost_exchange_rate_to_usd
    WHEN ${silAlias}.cost_source IS NULL AND ${frAlias}.unit_cost IS NOT NULL AND ${frAlias}.unit_cost > 0
      THEN (
        (CASE WHEN ${silAlias}.unit = 'yard' THEN ${silAlias}.quantity * 0.9144 WHEN ${silAlias}.unit = 'kg' THEN 0 ELSE ${silAlias}.quantity END) * ${frAlias}.unit_cost
        / NULLIF(
          CASE
            WHEN UPPER(COALESCE(${frAlias}.currency_code, ${siAlias}.currency_code, 'USD')) = 'USD' THEN 1
            WHEN UPPER(COALESCE(${frAlias}.currency_code, '')) = UPPER(COALESCE(${siAlias}.currency_code, ''))
              THEN ${siAlias}.exchange_rate_to_usd
            ELSE NULL
          END,
          0
        )
      )
    ELSE 0
  END::numeric`;

const SQL_LINE_COST_USD = sqlLineCostUsd('si', 'sil', 'fr');

const sqlLineIsMissingCost = (siAlias = 'si', silAlias = 'sil', frAlias = 'fr') => `(
  NOT ${sqlIsMissingExchangeRate(siAlias)}
  AND (
    ${silAlias}.cost_source = 'MISSING'
    OR (COALESCE(${silAlias}.cost_missing, false) IS TRUE AND NOT (${sqlIsUnconvertedNonUsd(siAlias)} AND COALESCE(${silAlias}.cost_total, 0) > 0))
    OR (${silAlias}.cost_source IS NULL AND (${frAlias}.unit_cost IS NULL OR ${frAlias}.unit_cost <= 0))
  )
)`;

const sqlLineCostQuality = (siAlias = 'si', silAlias = 'sil', frAlias = 'fr') => `
  CASE
    WHEN ${sqlIsMissingExchangeRate(siAlias)} THEN 'MISSING_EXCHANGE_RATE'
    WHEN ${silAlias}.cost_source IS NOT NULL
         AND ${silAlias}.cost_source <> 'MISSING'
         AND (
           (NOT ${sqlIsUnconvertedNonUsd(siAlias)}
             AND COALESCE(${silAlias}.cost_missing, false) IS FALSE
             AND (${silAlias}.cost_total_usd IS NOT NULL OR (${silAlias}.cost_total IS NOT NULL AND ${silAlias}.cost_exchange_rate_to_usd IS NOT NULL AND ${silAlias}.cost_exchange_rate_to_usd > 0)))
           OR (${sqlIsUnconvertedNonUsd(siAlias)}
             AND (
               (UPPER(COALESCE(${silAlias}.cost_currency_code, '')) = UPPER(COALESCE(${siAlias}.currency_code, '')) AND COALESCE(${silAlias}.cost_total, 0) > 0)
               OR (UPPER(COALESCE(${silAlias}.cost_currency_code, 'USD')) = 'USD' AND COALESCE(${silAlias}.cost_total_usd, ${silAlias}.cost_total, 0) > 0)
               OR (${silAlias}.cost_total_usd IS NOT NULL AND COALESCE(${silAlias}.cost_missing, false) IS FALSE)
             ))
         )
      THEN 'HISTORICAL_SNAPSHOT'
    WHEN ${silAlias}.cost_source IS NOT NULL
         AND ${silAlias}.cost_source <> 'MISSING'
         AND (COALESCE(${silAlias}.cost_missing, false) IS TRUE OR ${silAlias}.cost_total_usd IS NULL)
         AND COALESCE(${silAlias}.cost_total, 0) > 0
      THEN 'PARTIAL_COST'
    WHEN ${silAlias}.cost_source IS NULL AND COALESCE(${silAlias}.cost_missing, false) IS FALSE AND ${frAlias}.unit_cost IS NOT NULL AND ${frAlias}.unit_cost > 0
      THEN 'CURRENT_COST_FALLBACK'
    WHEN ${silAlias}.cost_source = 'MISSING' OR COALESCE(${silAlias}.cost_missing, false) IS TRUE OR ${frAlias}.unit_cost IS NULL OR ${frAlias}.unit_cost <= 0
      THEN 'MISSING_COST'
    ELSE 'UNKNOWN'
  END`;

function formatRateValue(raw: unknown): string {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return String(raw ?? '');
  return Number(n.toFixed(6)).toString();
}

async function queryNativeRateWarnings(
  pool: ReturnType<typeof getPool>,
  fromAndJoinsSql: string,
  whereSql: string,
  params: unknown[],
): Promise<{ warnings: ReportWarning[]; missingExchangeRateCount: number; currentRateNotice?: string }> {
  const res = await pool.query<{ currency_code: string; active_rate: string | null; invoice_count: number }>(
    `WITH unconverted AS (
       SELECT DISTINCT si.id, si.company_id, UPPER(si.currency_code) AS currency_code
         FROM ${fromAndJoinsSql}
        WHERE (${whereSql}) AND ${sqlIsUnconvertedNonUsd('si')}
     )
     SELECT u.currency_code,
            ${sqlActiveRateToUsd('u.company_id', 'u.currency_code')}::text AS active_rate,
            COUNT(*)::int AS invoice_count
       FROM unconverted u
      GROUP BY u.company_id, u.currency_code
      ORDER BY u.currency_code`,
    params,
  );
  const warnings: ReportWarning[] = [];
  const convertedParts: string[] = [];
  let missingExchangeRateCount = 0;

  for (const row of res.rows) {
    const count = Number(row.invoice_count ?? 0);
    if (count <= 0) continue;
    if (row.active_rate != null && Number(row.active_rate) > 0) {
      convertedParts.push(`${formatRateValue(row.active_rate)} ${row.currency_code}`);
    } else {
      missingExchangeRateCount += count;
    }
  }

  let currentRateNotice: string | undefined;
  if (convertedParts.length > 0) {
    const rateLabel = convertedParts.join('، ');
    currentRateNotice = `فواتير بعملة الفرع محسوبة بسعر الصرف الحالي: ${rateLabel}`;
    warnings.push({
      code: 'BRANCH_CURRENCY_CURRENT_RATE',
      rate: rateLabel,
      message: currentRateNotice,
    });
  }
  if (missingExchangeRateCount > 0) {
    warnings.push({
      code: 'MISSING_EXCHANGE_RATE',
      count: missingExchangeRateCount,
      message: 'توجد فواتير بعملة الفرع بلا سعر صرف نشط: لم تدخل في إجمالي الربح.',
    });
  }
  return { warnings, missingExchangeRateCount, currentRateNotice };
}

/**
 * فلتر التصنيف الداخلي (موسم / نمط القماش) على صف يحمل معرّف الخامة. يؤثر على النتائج والإجماليات من الخادم نفسه.
 * القيم محقَّقة بقائمة بيضاء/UUID فتُضمَّن حرفياً بأمان. داخلي فقط — لا يُستخدم بمستندات العملاء.
 */
export function classFilterSql(q: Record<string, string | undefined>, itemExpr: string): string {
  const conds: string[] = [];
  if (q.season === 'SUMMER' || q.season === 'WINTER' || q.season === 'UNCLASSIFIED') conds.push(`cls.season = '${q.season}'`);
  if (q.patternId === 'none') conds.push('cls.pattern_id IS NULL');
  else if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(q.patternId ?? '')) conds.push(`cls.pattern_id = '${q.patternId}'::uuid`);
  if (!conds.length) return '';
  return ` AND EXISTS (SELECT 1 FROM fabric_items cls WHERE cls.id = ${itemExpr} AND ${conds.join(' AND ')})`;
}

export async function reportSalesSummary(companyId: string): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const si = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE si.document_status = 'CONFIRMED')::int AS confirmed_count,
       COALESCE(SUM(${sqlDocAmountUsd('si', 'si.total_amount', 'si.total_amount_usd')}) FILTER (WHERE si.document_status = 'CONFIRMED'), 0)::numeric AS confirmed_total_usd
     FROM sales_invoices si WHERE si.company_id = $1`,
    [companyId],
  );
  // الإجماليات الأصلية لكل عملة على حدة (لا جمع بين عملات مختلفة)
  const siCur = await pool.query<{ currency_code: string; t: string; paid: string; rem: string }>(
    `SELECT currency_code,
            COALESCE(SUM(total_amount),0)::numeric AS t,
            COALESCE(SUM(paid_amount),0)::numeric AS paid,
            COALESCE(SUM(remaining_amount),0)::numeric AS rem
     FROM sales_invoices WHERE company_id = $1 AND document_status = 'CONFIRMED'
     GROUP BY currency_code ORDER BY currency_code`,
    [companyId],
  );
  const v = await pool.query<{ customer_receipts: number; currency_code: string; receipt_sum: string }>(
    `SELECT currency_code,
       COUNT(*) FILTER (WHERE status='CONFIRMED' AND voucher_type='RECEIPT' AND party_type='CUSTOMER')::int AS customer_receipts,
       COALESCE(SUM(amount) FILTER (WHERE status='CONFIRMED' AND voucher_type='RECEIPT' AND party_type='CUSTOMER'),0)::numeric AS receipt_sum
     FROM vouchers WHERE company_id = $1 GROUP BY currency_code ORDER BY currency_code`,
    [companyId],
  );
  const p = await pool.query<{ n: number; currency_code: string; t: string }>(
    `SELECT currency_code, COUNT(*)::int AS n, COALESCE(SUM(total_amount) FILTER (WHERE status='CONFIRMED'),0)::numeric AS t
     FROM return_invoices WHERE company_id = $1 AND return_type='SALES_RETURN' GROUP BY currency_code ORDER BY currency_code`,
    [companyId],
  );
  const l = await pool.query(
    `SELECT COUNT(*)::int AS n FROM party_activity_logs WHERE company_id = $1 AND party_type='CUSTOMER'`,
    [companyId],
  );
  const nativeUsage = await queryNativeRateWarnings(
    pool,
    'sales_invoices si',
    `si.company_id = $1 AND si.document_status = 'CONFIRMED'`,
    [companyId],
  );
  return buildReportPayload({
    key: 'sa1',
    title: 'ملخص المبيعات (تشغيلي)',
    subtitle: 'فواتير بيع مؤكدة + سندات قبض ومرتجعات (تكميلي)',
    generatedAt: nowIso(),
    filtersApplied: {},
    columns: [textCol('k', 'المؤشر'), textCol('v', 'القيمة')],
    rows: [
      { k: 'فواتير بيع مؤكدة (عدد)', v: si.rows[0].confirmed_count },
      { k: 'إجمالي فواتير بيع مؤكدة', v: formatTotalsByCurrency(siCur.rows.map((r) => ({ currency_code: r.currency_code, total: r.t }))) },
      { k: 'إجمالي فواتير بيع (USD)', v: `USD ${Number(si.rows[0].confirmed_total_usd).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` },
      { k: 'محصل على فواتير البيع', v: formatTotalsByCurrency(siCur.rows.map((r) => ({ currency_code: r.currency_code, total: r.paid }))) },
      { k: 'متبقي ذمم فواتير البيع', v: formatTotalsByCurrency(siCur.rows.map((r) => ({ currency_code: r.currency_code, total: r.rem }))) },
      { k: '— سندات قبض عملاء (عدد مؤكد)', v: v.rows.reduce((a, r) => a + Number(r.customer_receipts), 0) },
      { k: '— إجمالي قبض عملاء (سندات)', v: formatTotalsByCurrency(v.rows.map((r) => ({ currency_code: r.currency_code, total: r.receipt_sum }))) },
      { k: 'مرتجع مبيعات (عدد مؤكد)', v: p.rows.reduce((a, r) => a + Number(r.n), 0) },
      { k: 'إجمالي مرتجع مبيعات', v: formatTotalsByCurrency(p.rows.map((r) => ({ currency_code: r.currency_code, total: r.t }))) },
      { k: 'سجلات نشاط عملاء', v: l.rows[0].n },
    ],
    warnings: nativeUsage.warnings.length ? nativeUsage.warnings : undefined,
    meta: {
      dataCompleteness: nativeUsage.missingExchangeRateCount > 0 ? 'PARTIAL' : 'FULL',
      missingExchangeRateCount: nativeUsage.missingExchangeRateCount || undefined,
    },
  });
}

export async function reportSalesDetails(
  companyId: string,
  q: Record<string, string | undefined>,
): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const { page, pageSize, offset } = pageParams(q);
  const wc = `company_id = $1 AND party_type = 'CUSTOMER'`;
  const cnt = await pool.query<{ c: string }>(
    `SELECT COUNT(*)::int AS c FROM party_activity_logs WHERE ${wc}`,
    [companyId],
  );
  const data = await pool.query(
    `SELECT activity_at::text AS date, reference_type AS source_type, reference_no AS source_no,
            party_name AS customer, amount, currency_code, activity_type AS status
     FROM party_activity_logs WHERE ${wc}
     ORDER BY activity_at DESC LIMIT $2 OFFSET $3`,
    [companyId, pageSize, offset],
  );
  return buildReportPayload({
    key: 'sa2',
    title: 'المبيعات التفصيلية (نشاط عملاء)',
    subtitle: 'من سجل نشاط الأطراف للعملاء',
    generatedAt: nowIso(),
    filtersApplied: { page, pageSize },
    columns: [
      dateCol('date', 'التاريخ'),
      textCol('source_type', 'نوع المصدر'),
      textCol('source_no', 'مرجع'),
      textCol('customer', 'العميل'),
      moneyCol('amount', 'مبلغ'),
      textCol('currency_code', 'عملة'),
      textCol('status', 'النشاط'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { page, pageSize, total: parseInt(cnt.rows[0].c, 10) },
  });
}

const SQL_GROSS_LINE_USD = `
  ROUND(
    CASE
      WHEN ${sqlIsUnconvertedNonUsd('si')}
        THEN (sil.line_total + COALESCE(sil.line_discount, 0)) / NULLIF(${sqlActiveRateToUsd('si.company_id', 'si.currency_code')}, 0)
      ELSE
        (CASE WHEN sil.unit = 'yard' THEN sil.quantity * 0.9144 WHEN sil.unit = 'kg' THEN 0 ELSE sil.quantity END * sil.unit_price)
        / NULLIF(CASE WHEN si.currency_code = 'USD' THEN 1 ELSE si.exchange_rate_to_usd END, 0)
    END,
    4
  )::numeric`;

const SQL_LINE_DISCOUNT_USD = `
  ROUND(
    CASE
      WHEN ${sqlIsUnconvertedNonUsd('si')} THEN
        CASE
          WHEN COALESCE(sil.line_discount, 0) > 0
            THEN sil.line_discount / NULLIF(${sqlActiveRateToUsd('si.company_id', 'si.currency_code')}, 0)
          WHEN si.discount_total > 0 AND si.subtotal > 0
            THEN (${SQL_GROSS_LINE_USD}) * (si.discount_total / NULLIF(si.subtotal, 0))
          ELSE 0
        END
      WHEN COALESCE(sil.line_discount, 0) > 0 OR COALESCE(sil.line_discount_usd, 0) > 0
        THEN COALESCE(
          sil.line_discount_usd,
          CASE WHEN si.currency_code = 'USD' THEN sil.line_discount ELSE sil.line_discount / NULLIF(si.exchange_rate_to_usd, 0) END,
          0
        )
      WHEN si.discount_total > 0 AND si.subtotal > 0
        THEN (${SQL_GROSS_LINE_USD}) * (si.discount_total / NULLIF(si.subtotal, 0))
      ELSE 0
    END,
    4
  )::numeric`;

export type CustomerItemColorSalesRow = {
  material_name: string;
  material_code: string;
  color_name: string;
  color_code: string;
  roll_count: number;
  meters_sold: string;
  kg_sold: string;
  net_sales_amount: string;
  returned_meters: string;
  returned_kg: string;
  returned_amount: string;
  net_meters_after_returns: string;
  net_kg_after_returns: string;
  net_amount_after_returns: string;
  invoice_refs: Array<{ sourceId: string; documentNo: string }>;
};

/** تجميع مبيعات عميل واحد خلال فترة حسب (الصنف، اللون) — لعرض كشف الحساب
 * التفصيلي (شجرة صنف→لون). يعيد استخدام نفس بنية صافي المرتجعات بـCTE
 * الموجودة فعلاً بـ`reportSalesByItem` (return_invoice_lines.
 * original_sales_invoice_line_id)، مع إضافة JOIN فقط لـfabric_colors عبر
 * الطوب الفعلي (fabric_rolls.color_id) وتجميع حسب اللون أيضاً لا الصنف فقط. */
export async function reportSalesByItemColorForCustomer(
  companyId: string,
  customerId: string,
  dateFrom: string,
  dateTo: string,
): Promise<CustomerItemColorSalesRow[]> {
  const pool = getPool();
  const sql = `
    WITH return_agg AS (
      SELECT ril.original_sales_invoice_line_id AS line_id,
             SUM(CASE WHEN ril.unit = 'yard' THEN ril.quantity * 0.9144 WHEN ril.unit = 'kg' THEN 0 ELSE ril.quantity END)::numeric AS returned_meters,
             SUM(CASE WHEN ril.unit = 'kg' THEN ril.quantity ELSE 0 END)::numeric AS returned_kg,
             SUM(${SQL_RETURN_LINE_NET_USD})::numeric AS returned_amount_usd
      FROM return_invoice_lines ril
      INNER JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id
      WHERE ril.company_id = $1
        AND ri.return_type = 'SALES_RETURN'
        AND ri.status = 'CONFIRMED'
        AND ril.original_sales_invoice_line_id IS NOT NULL
      GROUP BY ril.original_sales_invoice_line_id
    ),
    sale_lines AS (
      SELECT
        sil.id AS line_id,
        si.id AS invoice_id,
        si.invoice_no,
        COALESCE(fi.id::text, 'none') AS material_key,
        COALESCE(NULLIF(fi.name, ''), 'بدون خامة') AS material_name,
        ${itemCodeDisplaySql('fi')} AS material_code,
        COALESCE(fc.id::text, 'none') AS color_key,
        COALESCE(fc.name_ar, fc.name_tr, 'بدون لون') AS color_name,
        COALESCE(fc.color_code, '') AS color_code,
        (CASE WHEN sil.unit = 'yard' THEN sil.quantity * 0.9144 WHEN sil.unit = 'kg' THEN 0 ELSE sil.quantity END)::numeric AS quantity_meters,
        (CASE WHEN sil.unit = 'kg' THEN sil.quantity ELSE 0 END)::numeric AS quantity_kg,
        ${SQL_NET_LINE_REVENUE_USD} AS net_sales_usd
      FROM sales_invoice_lines sil
      INNER JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
      LEFT JOIN fabric_rolls fr ON fr.id = ${saleLineSourceRollSql('sil')} AND fr.company_id = sil.company_id
      LEFT JOIN fabric_items fi ON fi.id = COALESCE(sil.fabric_item_id, fr.item_id) AND fi.company_id = sil.company_id
      LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
      WHERE si.company_id = $1
        AND si.customer_id = $2
        AND si.document_status = 'CONFIRMED'
        AND si.invoice_date >= $3::date
        AND si.invoice_date <= $4::date
    )
    SELECT
      material_name,
      material_code,
      color_name,
      color_code,
      COUNT(*)::int AS roll_count,
      ROUND(COALESCE(SUM(sl.quantity_meters), 0), 2)::text AS meters_sold,
      ROUND(COALESCE(SUM(sl.quantity_kg), 0), 2)::text AS kg_sold,
      ROUND(COALESCE(SUM(sl.net_sales_usd), 0), 2)::text AS net_sales_amount,
      ROUND(COALESCE(SUM(ra.returned_meters), 0), 2)::text AS returned_meters,
      ROUND(COALESCE(SUM(ra.returned_kg), 0), 2)::text AS returned_kg,
      ROUND(COALESCE(SUM(ra.returned_amount_usd), 0), 2)::text AS returned_amount,
      ROUND(COALESCE(SUM(sl.quantity_meters), 0) - COALESCE(SUM(ra.returned_meters), 0), 2)::text AS net_meters_after_returns,
      ROUND(COALESCE(SUM(sl.quantity_kg), 0) - COALESCE(SUM(ra.returned_kg), 0), 2)::text AS net_kg_after_returns,
      ROUND(COALESCE(SUM(sl.net_sales_usd), 0) - COALESCE(SUM(ra.returned_amount_usd), 0), 2)::text AS net_amount_after_returns,
      JSONB_AGG(DISTINCT JSONB_BUILD_OBJECT('sourceId', sl.invoice_id::text, 'documentNo', sl.invoice_no)) AS invoice_refs
    FROM sale_lines sl
    LEFT JOIN return_agg ra ON ra.line_id = sl.line_id
    GROUP BY material_key, material_name, material_code, color_key, color_name, color_code
    ORDER BY material_name ASC, color_name ASC
  `;
  const result = await pool.query(sql, [companyId, customerId, dateFrom, dateTo]);
  return result.rows as CustomerItemColorSalesRow[];
}

export async function reportSalesByItem(
  companyId: string,
  q: Record<string, string | undefined> = {},
): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const { page, pageSize, offset } = pageParams(q);
  const statusFilter = (q.documentStatus || q.status || 'CONFIRMED').trim().toUpperCase();
  const includeReturns = q.includeReturns !== 'false';

  const filters: string[] = [`si.company_id = $1`];
  const params: unknown[] = [companyId];
  let p = 2;

  if (statusFilter && statusFilter !== 'ALL') {
    filters.push(`si.document_status = $${p++}`);
    params.push(statusFilter);
  }
  if (q.fromDate ?? q.dateFrom) {
    filters.push(`si.invoice_date >= $${p++}::date`);
    params.push(q.fromDate ?? q.dateFrom);
  }
  if (q.toDate ?? q.dateTo) {
    filters.push(`si.invoice_date <= $${p++}::date`);
    params.push(q.toDate ?? q.dateTo);
  }
  if (isUuidLike(q.customerId)) {
    filters.push(`si.customer_id = $${p++}::uuid`);
    params.push(q.customerId);
  }
  // فلتر المندوب بلقطة الفاتورة: مبيعات المندوب كما نُسبت وقت البيع (حتى لو تغيّر مندوب الزبون لاحقاً)
  if (q.salesRepId === 'none') {
    filters.push(`si.sales_rep_id IS NULL`);
  } else if (isUuidLike(q.salesRepId)) {
    filters.push(`si.sales_rep_id = $${p++}::uuid`);
    params.push(q.salesRepId);
  }
  if (isUuidLike(q.fabricItemId) || isUuidLike(q.itemId)) {
    filters.push(`COALESCE(sil.fabric_item_id, fr.item_id) = $${p++}::uuid`);
    params.push(q.fabricItemId || q.itemId);
  }
  // تصنيف داخلي (موسم / نمط القماش): تقرير داخلي فقط، مستقل أو معاً
  if (q.season === 'SUMMER' || q.season === 'WINTER' || q.season === 'UNCLASSIFIED') {
    filters.push(`fi.season = $${p++}`);
    params.push(q.season);
  }
  if (q.patternId === 'none') {
    filters.push(`fi.pattern_id IS NULL`);
  } else if (isUuidLike(q.patternId)) {
    filters.push(`fi.pattern_id = $${p++}::uuid`);
    params.push(q.patternId);
  }
  if (q.materialCode?.trim()) {
    filters.push(`fi.internal_code ILIKE $${p++}`);
    params.push(`%${q.materialCode.trim()}%`);
  }
  if (q.designCode?.trim()) {
    filters.push(`(fi.internal_code ILIKE $${p++} OR fv.variant_code ILIKE $${p++})`);
    params.push(`%${q.designCode.trim()}%`, `%${q.designCode.trim()}%`);
  }
  if (q.search?.trim()) {
    filters.push(`(fi.internal_code ILIKE $${p++} OR fi.name ILIKE $${p++})`);
    params.push(`%${q.search.trim()}%`, `%${q.search.trim()}%`);
  }

  // When a specific material is targeted (by id, code, design or free-text search),
  // switch from the material-level aggregate view to a full movement/detail view:
  // one row per sale line, showing who bought it and who returned it, with dates.
  const materialFilterActive =
    isUuidLike(q.fabricItemId) ||
    isUuidLike(q.itemId) ||
    Boolean(q.materialCode?.trim()) ||
    Boolean(q.designCode?.trim()) ||
    Boolean(q.search?.trim());

  const where = filters.join(' AND ');
  const salesItemJoins = `sales_invoice_lines sil
    INNER JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
    LEFT JOIN fabric_rolls fr ON fr.id = sil.fabric_roll_id AND fr.company_id = sil.company_id
    LEFT JOIN fabric_items fi ON fi.id = COALESCE(sil.fabric_item_id, fr.item_id) AND fi.company_id = sil.company_id
    LEFT JOIN fabric_item_variants fv ON fv.id = sil.variant_id AND fv.company_id = sil.company_id`;
  const nativeUsage = await queryNativeRateWarnings(pool, salesItemJoins, where, params);

  if (materialFilterActive) {
    const detailBaseSql = `
      WITH return_agg AS (
        SELECT ril.original_sales_invoice_line_id AS line_id,
               SUM(CASE WHEN ril.unit = 'yard' THEN ril.quantity * 0.9144 WHEN ril.unit = 'kg' THEN 0 ELSE ril.quantity END)::numeric AS returned_meters,
               SUM(CASE WHEN ril.unit = 'kg' THEN ril.quantity ELSE 0 END)::numeric AS returned_kg,
               SUM(${SQL_RETURN_LINE_NET_USD})::numeric AS returned_amount_usd,
               STRING_AGG(DISTINCT ri.return_no, ', ' ORDER BY ri.return_no) AS return_nos,
               STRING_AGG(DISTINCT ri.return_date::text, ', ' ORDER BY ri.return_date::text) AS return_dates
        FROM return_invoice_lines ril
        INNER JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id
        WHERE ril.company_id = $1
          AND ri.return_type = 'SALES_RETURN'
          AND ri.status = 'CONFIRMED'
          AND ril.original_sales_invoice_line_id IS NOT NULL
        GROUP BY ril.original_sales_invoice_line_id
      ),
      detail_lines AS (
        SELECT
          si.invoice_no,
          si.invoice_date::text AS sale_date,
          si.invoice_date AS sort_date,
          sil.line_no AS sort_line,
          c.name AS customer_name,
          COALESCE(NULLIF(fi.name, ''), 'بدون خامة') AS material_name,
          ${itemCodeDisplaySql('fi')} AS material_code,
          (CASE WHEN sil.unit = 'yard' THEN sil.quantity * 0.9144 WHEN sil.unit = 'kg' THEN 0 ELSE sil.quantity END)::numeric AS quantity_meters_num,
          (CASE WHEN sil.unit = 'kg' THEN sil.quantity ELSE 0 END)::numeric AS quantity_kg_num,
          ${sqlIsMissingExchangeRate('si')} AS missing_rate,
          ${SQL_NET_LINE_REVENUE_USD} AS net_sales_usd,
          COALESCE(ra.returned_amount_usd, 0)::numeric AS returned_amount_usd,
          COALESCE(ra.returned_meters, 0)::numeric AS returned_meters_num,
          COALESCE(ra.returned_kg, 0)::numeric AS returned_kg_num,
          ra.return_dates,
          ra.return_nos
        FROM sales_invoice_lines sil
        INNER JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
        INNER JOIN customers c ON c.id = si.customer_id AND c.company_id = si.company_id
        LEFT JOIN fabric_rolls fr ON fr.id = sil.fabric_roll_id AND fr.company_id = sil.company_id
        LEFT JOIN fabric_items fi ON fi.id = COALESCE(sil.fabric_item_id, fr.item_id) AND fi.company_id = sil.company_id
        LEFT JOIN fabric_item_variants fv ON fv.id = sil.variant_id AND fv.company_id = sil.company_id
        LEFT JOIN return_agg ra ON ra.line_id = sil.id
        WHERE ${where}
      )
    `;

    const cnt = await pool.query<{ c: string }>(`${detailBaseSql} SELECT COUNT(*)::int AS c FROM detail_lines`, params);
    const data = await pool.query(
      `${detailBaseSql}
       SELECT
         invoice_no,
         sale_date,
         customer_name,
         material_name,
         material_code,
         ROUND(quantity_meters_num, 2)::text AS quantity_meters,
         ROUND(quantity_kg_num, 2)::text AS quantity_kg,
         CASE WHEN missing_rate OR net_sales_usd IS NULL THEN NULL ELSE ROUND(net_sales_usd - returned_amount_usd, 2)::text END AS net_sales_amount,
         ROUND(returned_meters_num, 2)::text AS returned_meters,
         ROUND(returned_kg_num, 2)::text AS returned_kg,
         COALESCE(return_dates, '—') AS return_date,
         COALESCE(return_nos, '—') AS return_no,
         ROUND(quantity_meters_num - returned_meters_num, 2)::text AS net_meters,
         ROUND(quantity_kg_num - returned_kg_num, 2)::text AS net_kg,
         CASE
           WHEN returned_meters_num + returned_kg_num <= 0.0001 THEN 'مباع'
           WHEN returned_meters_num + returned_kg_num >= quantity_meters_num + quantity_kg_num - 0.0001 THEN 'مرتجع كلياً'
           ELSE 'مرتجع جزئياً'
         END AS line_status
       FROM detail_lines
       ORDER BY sort_date DESC, sort_line DESC
       LIMIT $${p++} OFFSET $${p++}`,
      [...params, pageSize, offset],
    );
    const totals = await pool.query(
      `${detailBaseSql}
       SELECT
         ROUND(COALESCE(SUM(quantity_meters_num), 0), 2)::text AS quantity_meters,
         ROUND(COALESCE(SUM(quantity_kg_num), 0), 2)::text AS quantity_kg,
         ROUND(COALESCE(SUM(CASE WHEN missing_rate OR net_sales_usd IS NULL THEN NULL ELSE net_sales_usd - returned_amount_usd END), 0), 2)::text AS net_sales_amount,
         ROUND(COALESCE(SUM(returned_meters_num), 0), 2)::text AS returned_meters,
         ROUND(COALESCE(SUM(returned_kg_num), 0), 2)::text AS returned_kg,
         ROUND(COALESCE(SUM(quantity_meters_num - returned_meters_num), 0), 2)::text AS net_meters,
         ROUND(COALESCE(SUM(quantity_kg_num - returned_kg_num), 0), 2)::text AS net_kg
       FROM detail_lines`,
      params,
    );

    return buildReportPayload({
      key: 'sa_item',
      title: 'حركة الصنف — تفصيلي',
      subtitle: 'كل سطور البيع لهذه الخامة مع المشتري والمرتجع إن وجد — USD',
      generatedAt: nowIso(),
      filtersApplied: { ...q, documentStatus: statusFilter, includeReturns },
      columns: [
        dateCol('sale_date', 'تاريخ البيع'),
        textCol('invoice_no', 'رقم الفاتورة'),
        textCol('customer_name', 'العميل'),
        textCol('material_name', 'الخامة'),
        textCol('material_code', 'كود الخامة'),
        moneyCol('quantity_meters', 'الأمتار المباعة (م)'),
        moneyCol('quantity_kg', 'الكيلوغرامات المباعة (كغ)'),
        moneyCol('net_sales_amount', 'قيمة البيع'),
        moneyCol('returned_meters', 'الأمتار المرتجعة (م)'),
        moneyCol('returned_kg', 'الكيلوغرامات المرتجعة (كغ)'),
        dateCol('return_date', 'تاريخ الإرجاع'),
        textCol('return_no', 'رقم فاتورة المرتجع'),
        moneyCol('net_meters', 'صافي الأمتار (م)'),
        moneyCol('net_kg', 'صافي الكيلوغرامات (كغ)'),
        textCol('line_status', 'حالة السطر'),
      ],
      rows: data.rows as Record<string, unknown>[],
      totals: totals.rows[0] ?? {},
      warnings: nativeUsage.warnings.length ? nativeUsage.warnings : undefined,
      meta: {
        page,
        pageSize,
        total: parseInt(cnt.rows[0]?.c ?? '0', 10),
        dataCompleteness: nativeUsage.missingExchangeRateCount > 0 ? 'PARTIAL' : data.rows.length ? 'FULL' : 'EMPTY_REASON',
        missingExchangeRateCount: nativeUsage.missingExchangeRateCount || undefined,
        note: 'حركة تفصيلية لسطور البيع المطابقة للصنف المحدد، مع تاريخ وفاتورة الإرجاع إن وُجد.',
      },
    });
  }
  const returnCte = includeReturns
    ? `
    return_by_line AS (
      SELECT ril.original_sales_invoice_line_id AS line_id,
             SUM(CASE WHEN ril.unit = 'yard' THEN ril.quantity * 0.9144 WHEN ril.unit = 'kg' THEN 0 ELSE ril.quantity END)::numeric AS returned_meters,
             SUM(CASE WHEN ril.unit = 'kg' THEN ril.quantity ELSE 0 END)::numeric AS returned_kg,
             SUM(${SQL_RETURN_LINE_NET_USD})::numeric AS returned_amount_usd
      FROM return_invoice_lines ril
      INNER JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id
      WHERE ril.company_id = $1
        AND ri.return_type = 'SALES_RETURN'
        AND ri.status = 'CONFIRMED'
        AND ril.original_sales_invoice_line_id IS NOT NULL
      GROUP BY ril.original_sales_invoice_line_id
    ),`
    : `
    return_by_line AS (
      SELECT NULL::uuid AS line_id, 0::numeric AS returned_meters, 0::numeric AS returned_kg, 0::numeric AS returned_amount_usd
      WHERE false
    ),`;

  const netCostMultiplierSql = `CASE WHEN sl.quantity_meters > 0 THEN GREATEST(0, 1 - COALESCE(rbl.returned_meters, 0) / sl.quantity_meters) WHEN sl.quantity_kg > 0 THEN GREATEST(0, 1 - COALESCE(rbl.returned_kg, 0) / sl.quantity_kg) ELSE 1 END`;
  const lineNetRevenueExpr = `(CASE WHEN sl.missing_rate OR sl.net_sales_usd IS NULL THEN NULL ELSE sl.net_sales_usd - COALESCE(rbl.returned_amount_usd, 0) END)`;
  const lineNetCostExpr = `(CASE WHEN sl.missing_rate THEN NULL ELSE sl.cost_usd * (${netCostMultiplierSql}) END)`;
  const lineProfitExpr = `(CASE WHEN sl.missing_rate OR sl.missing_cost OR sl.net_sales_usd IS NULL OR sl.cost_usd IS NULL THEN NULL ELSE (${lineNetRevenueExpr}) - (${lineNetCostExpr}) END)`;

  const baseSql = `
    WITH ${returnCte}
    sales_lines AS (
      SELECT
        COALESCE(fi.id, fr.item_id) AS material_id,
        fi.name AS material_name,
        ${itemCodeDisplaySql('fi')} AS material_code,
        COALESCE(fv.variant_code, ${itemCodeDisplaySql('fi')}) AS design_name,
        sil.id AS line_id,
        (CASE WHEN sil.unit = 'yard' THEN sil.quantity * 0.9144 WHEN sil.unit = 'kg' THEN 0 ELSE sil.quantity END)::numeric AS quantity_meters,
        (CASE WHEN sil.unit = 'kg' THEN sil.quantity ELSE 0 END)::numeric AS quantity_kg,
        sil.quantity,
        ${sqlIsMissingExchangeRate('si')} AS missing_rate,
        ${sqlLineIsMissingCost('si', 'sil', 'fr')} AS missing_cost,
        ${SQL_GROSS_LINE_USD} AS gross_sales_usd,
        ${SQL_LINE_DISCOUNT_USD} AS discount_usd,
        ${SQL_NET_LINE_REVENUE_USD} AS net_sales_usd,
        ${SQL_LINE_COST_USD} AS cost_usd
      FROM sales_invoice_lines sil
      INNER JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
      LEFT JOIN fabric_rolls fr ON fr.id = sil.fabric_roll_id AND fr.company_id = sil.company_id
      LEFT JOIN fabric_items fi ON fi.id = COALESCE(sil.fabric_item_id, fr.item_id) AND fi.company_id = sil.company_id
      LEFT JOIN fabric_item_variants fv ON fv.id = sil.variant_id AND fv.company_id = sil.company_id
      WHERE ${where}
    ),
    item_agg AS (
      SELECT
        COALESCE(material_id::text, material_code, material_name, 'unknown') AS group_key,
        COALESCE(NULLIF(material_name, ''), 'بدون خامة') AS material_name,
        COALESCE(material_code, '') AS material_code,
        COALESCE(NULLIF(design_name, ''), '—') AS design_name,
        ROUND(COALESCE(SUM(sl.quantity), 0), 3)::text AS quantity_sold,
        ROUND(COALESCE(SUM(sl.quantity_meters), 0), 2)::text AS meters_sold,
        ROUND(COALESCE(SUM(sl.quantity_kg), 0), 2)::text AS kg_sold,
        ROUND(COALESCE(SUM(sl.gross_sales_usd), 0), 2)::text AS gross_sales_amount,
        ROUND(COALESCE(SUM(sl.discount_usd), 0), 2)::text AS discount_amount,
        ROUND(COALESCE(SUM(${lineNetRevenueExpr}), 0), 2)::text AS net_sales_amount,
        ROUND(COALESCE(SUM(${lineNetCostExpr}), 0), 2)::text AS cost_amount,
        ROUND(COALESCE(SUM(${lineProfitExpr}), 0), 2)::text AS gross_profit,
        CASE
          WHEN COALESCE(SUM(${lineNetRevenueExpr}) FILTER (WHERE NOT sl.missing_cost), 0) > 0
            THEN ROUND((COALESCE(SUM(${lineProfitExpr}), 0) / SUM(${lineNetRevenueExpr}) FILTER (WHERE NOT sl.missing_cost)) * 100, 2)::text
          ELSE '0.00'
        END AS profit_percent,
        ROUND(COALESCE(SUM(rbl.returned_meters), 0), 2)::text AS returned_quantity,
        ROUND(COALESCE(SUM(rbl.returned_kg), 0), 2)::text AS returned_kg,
        ROUND(COALESCE(SUM(CASE WHEN sl.missing_rate THEN NULL ELSE rbl.returned_amount_usd END), 0), 2)::text AS returned_amount,
        ROUND(COALESCE(SUM(sl.quantity_meters), 0) - COALESCE(SUM(rbl.returned_meters), 0), 2)::text AS net_quantity_after_returns,
        ROUND(COALESCE(SUM(sl.quantity_kg), 0) - COALESCE(SUM(rbl.returned_kg), 0), 2)::text AS net_kg_after_returns,
        ROUND(COALESCE(SUM(${lineNetRevenueExpr}), 0), 2)::text AS net_revenue_after_returns
      FROM sales_lines sl
      LEFT JOIN return_by_line rbl ON rbl.line_id = sl.line_id
      GROUP BY 1, 2, 3, 4
    )
  `;

  const cnt = await pool.query<{ c: string }>(`${baseSql} SELECT COUNT(*)::int AS c FROM item_agg`, params);
  const data = await pool.query(
    `${baseSql}
     SELECT * FROM item_agg
     ORDER BY net_sales_amount::numeric DESC
     LIMIT $${p++} OFFSET $${p++}`,
    [...params, pageSize, offset],
  );
  const totals = await pool.query(
    `${baseSql}
     SELECT
       ROUND(COALESCE(SUM(gross_sales_amount::numeric), 0), 2)::text AS gross_sales_amount,
       ROUND(COALESCE(SUM(discount_amount::numeric), 0), 2)::text AS discount_amount,
       ROUND(COALESCE(SUM(net_sales_amount::numeric), 0), 2)::text AS net_sales_amount,
       ROUND(COALESCE(SUM(cost_amount::numeric), 0), 2)::text AS cost_amount,
       ROUND(COALESCE(SUM(gross_profit::numeric), 0), 2)::text AS gross_profit,
       ROUND(COALESCE(SUM(returned_amount::numeric), 0), 2)::text AS returned_amount,
       ROUND(COALESCE(SUM(net_revenue_after_returns::numeric), 0), 2)::text AS net_revenue_after_returns
     FROM item_agg`,
    params,
  );

  return buildReportPayload({
    key: 'sa_item',
    title: 'المبيعات حسب الصنف',
    subtitle: 'تجميع تشغيلي من أسطر فواتير البيع — USD',
    generatedAt: nowIso(),
    filtersApplied: { ...q, documentStatus: statusFilter, includeReturns },
    columns: [
      textCol('material_name', 'الخامة'),
      textCol('material_code', 'كود الخامة'),
      textCol('design_name', 'التصميم'),
      moneyCol('meters_sold', 'الأمتار المباعة (م)'),
      moneyCol('kg_sold', 'الكيلوغرامات المباعة (كغ)'),
      moneyCol('gross_sales_amount', 'إجمالي البيع'),
      moneyCol('discount_amount', 'الخصم'),
      moneyCol('net_sales_amount', 'صافي البيع'),
      moneyCol('cost_amount', 'التكلفة'),
      moneyCol('gross_profit', 'الربح الإجمالي'),
      textCol('profit_percent', 'نسبة الربح %'),
      moneyCol('returned_quantity', 'كمية مرتجعة (م)'),
      moneyCol('returned_kg', 'كيلوغرامات مرتجعة (كغ)'),
      moneyCol('returned_amount', 'قيمة مرتجعة'),
      moneyCol('net_quantity_after_returns', 'صافي الأمتار بعد المرتجع (م)'),
      moneyCol('net_kg_after_returns', 'صافي الكيلوغرامات بعد المرتجع (كغ)'),
      moneyCol('net_revenue_after_returns', 'صافي الإيراد بعد المرتجع'),
    ],
    rows: data.rows as Record<string, unknown>[],
    totals: totals.rows[0] ?? {},
    warnings: nativeUsage.warnings.length ? nativeUsage.warnings : undefined,
    meta: {
      page,
      pageSize,
      total: parseInt(cnt.rows[0]?.c ?? '0', 10),
      dataCompleteness: nativeUsage.missingExchangeRateCount > 0 ? 'PARTIAL' : data.rows.length ? 'FULL' : 'EMPTY_REASON',
      missingExchangeRateCount: nativeUsage.missingExchangeRateCount || undefined,
      note: includeReturns ? 'يشمل خصم المرتجعات المرتبطة بأسطر البيع' : 'بدون خصم المرتجعات',
    },
  });
}

export async function reportSalesByCustomer(
  companyId: string,
  q: Record<string, string | undefined>,
): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT party_name AS customer,
            COUNT(*)::int AS movements,
            COALESCE(SUM(amount),0)::numeric AS total_amount,
            COALESCE(currency_code,'USD') AS currency_code
     FROM party_activity_logs
     WHERE company_id = $1 AND party_type = 'CUSTOMER'
     GROUP BY party_name, currency_code ORDER BY total_amount DESC`,
    [companyId],
  );
  return buildReportPayload({
    key: 'sa_cust',
    title: 'المبيعات حسب العميل (نشاط)',
    generatedAt: nowIso(),
    filtersApplied: {},
    columns: [
      textCol('customer', 'العميل'),
      numCol('movements', 'حركات'),
      moneyCol('total_amount', 'مجموع مبالغ'),
      textCol('currency_code', 'عملة'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { total: data.rows.length },
  });
}

/**
 * المبيعات حسب المندوب: لكل مندوب وعملة — إجمالي المبيعات والمرتجعات والصافي بالعملة الأصلية (بلا خلط عملات)،
 * وكميات الأمتار والياردات والكيلوغرامات منفصلة. النسبة بلقطة المندوب على الفاتورة، والمرتجع المرتبط بفاتورة يتبع مندوبها.
 * فلاتر: fromDate / toDate / customerId / salesRepId (معرّف أو none لمن بلا مندوب).
 */
export async function reportSalesByAgent(
  companyId: string,
  q: Record<string, string | undefined> = {},
): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const params: unknown[] = [companyId];
  const sFilters = [`si.company_id = $1`, `si.document_status = 'CONFIRMED'`];
  const rFilters = [`ri.company_id = $1`, `ri.return_type = 'SALES_RETURN'`, `ri.status = 'CONFIRMED'`];
  const push = (v: unknown) => { params.push(v); return params.length; };
  const fromD = q.fromDate ?? q.dateFrom;
  const toD = q.toDate ?? q.dateTo;
  if (fromD) { const n = push(fromD); sFilters.push(`si.invoice_date >= $${n}::date`); rFilters.push(`ri.return_date >= $${n}::date`); }
  if (toD) { const n = push(toD); sFilters.push(`si.invoice_date <= $${n}::date`); rFilters.push(`ri.return_date <= $${n}::date`); }
  if (isUuidLike(q.customerId)) { const n = push(q.customerId); sFilters.push(`si.customer_id = $${n}::uuid`); rFilters.push(`ri.customer_id = $${n}::uuid`); }
  const repExprS = `si.sales_rep_id`;
  const repExprR = `CASE WHEN ri.original_sales_invoice_id IS NOT NULL THEN osi.sales_rep_id ELSE ri.sales_rep_id END`;
  if (q.salesRepId === 'none') { sFilters.push(`${repExprS} IS NULL`); rFilters.push(`(${repExprR}) IS NULL`); }
  else if (isUuidLike(q.salesRepId)) { const n = push(q.salesRepId); sFilters.push(`${repExprS} = $${n}::uuid`); rFilters.push(`(${repExprR}) = $${n}::uuid`); }
  const sWhere = sFilters.join(' AND ');
  const rWhere = rFilters.join(' AND ');

  const [sales, salesQty, rets, retQty] = await Promise.all([
    pool.query<{ rep: string | null; cur: string; n: string; amount: string }>(
      `SELECT ${repExprS} AS rep, si.currency_code AS cur, COUNT(*)::text AS n, COALESCE(SUM(si.total_amount),0)::text AS amount
         FROM sales_invoices si WHERE ${sWhere} GROUP BY 1, 2`, params),
    pool.query<{ rep: string | null; cur: string; unit: string; qty: string }>(
      `SELECT ${repExprS} AS rep, si.currency_code AS cur, sil.unit, COALESCE(SUM(sil.quantity),0)::text AS qty
         FROM sales_invoice_lines sil JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
        WHERE ${sWhere} GROUP BY 1, 2, 3`, params),
    pool.query<{ rep: string | null; cur: string; n: string; amount: string }>(
      `SELECT ${repExprR} AS rep, ri.currency_code AS cur, COUNT(*)::text AS n,
              COALESCE(SUM(CASE WHEN COALESCE(ri.settlement_type,'CREDIT_BALANCE') = 'NO_FINANCIAL_EFFECT' THEN 0 ELSE ri.total_amount END),0)::text AS amount
         FROM return_invoices ri LEFT JOIN sales_invoices osi ON osi.id = ri.original_sales_invoice_id AND osi.company_id = ri.company_id
        WHERE ${rWhere} GROUP BY 1, 2`, params),
    pool.query<{ rep: string | null; cur: string; unit: string; qty: string }>(
      `SELECT ${repExprR} AS rep, ri.currency_code AS cur, ril.unit, COALESCE(SUM(ril.quantity),0)::text AS qty
         FROM return_invoice_lines ril JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id
         LEFT JOIN sales_invoices osi ON osi.id = ri.original_sales_invoice_id AND osi.company_id = ri.company_id
        WHERE ${rWhere} GROUP BY 1, 2, 3`, params),
  ]);

  const names = new Map((await pool.query<{ id: string; full_name: string }>(`SELECT id, full_name FROM sales_reps WHERE company_id=$1`, [companyId])).rows.map((r) => [r.id, r.full_name]));
  type Acc = Record<string, number>;
  const acc = new Map<string, { rep: string | null; cur: string; v: Acc }>();
  const cell = (rep: string | null, cur: string) => {
    const k = `${rep ?? 'none'}|${cur}`;
    if (!acc.has(k)) acc.set(k, { rep, cur, v: { invoices: 0, returns: 0, gross: 0, retAmt: 0, m_s: 0, y_s: 0, k_s: 0, m_r: 0, y_r: 0, k_r: 0 } });
    return acc.get(k)!.v;
  };
  const key = (u: string) => (u === 'yard' ? 'y' : u === 'kg' ? 'k' : 'm');
  for (const r of sales.rows) { const c = cell(r.rep, r.cur); c.invoices += Number(r.n); c.gross += Number(r.amount); }
  for (const r of salesQty.rows) { cell(r.rep, r.cur)[`${key(r.unit)}_s`] += Number(r.qty); }
  for (const r of rets.rows) { const c = cell(r.rep, r.cur); c.returns += Number(r.n); c.retAmt += Number(r.amount); }
  for (const r of retQty.rows) { cell(r.rep, r.cur)[`${key(r.unit)}_r`] += Number(r.qty); }
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const rows = [...acc.values()]
    .map(({ rep, cur, v }) => ({
      agent_name: rep ? names.get(rep) ?? 'مندوب محذوف' : 'بلا مندوب',
      currency_code: cur,
      invoices: v.invoices, returns_count: v.returns,
      gross_amount: r2(v.gross), returns_amount: r2(v.retAmt), net_amount: r2(v.gross - v.retAmt),
      meters_sold: r2(v.m_s), meters_returned: r2(v.m_r), net_meters: r2(v.m_s - v.m_r),
      yards_sold: r2(v.y_s), yards_returned: r2(v.y_r), net_yards: r2(v.y_s - v.y_r),
      kg_sold: r2(v.k_s), kg_returned: r2(v.k_r), net_kg: r2(v.k_s - v.k_r),
    }))
    .sort((a, b) => a.agent_name.localeCompare(b.agent_name, 'ar') || a.currency_code.localeCompare(b.currency_code));
  return buildReportPayload({
    key: 'sa_agent',
    title: 'المبيعات حسب المندوب',
    subtitle: 'إجمالي وصافي المبيعات بعد المرتجعات لكل مندوب، بالعملة الأصلية وبوحدات القياس منفصلة (بلا جمع عملات أو وحدات)',
    generatedAt: nowIso(),
    filtersApplied: { fromDate: fromD ?? null, toDate: toD ?? null, customerId: q.customerId ?? null, salesRepId: q.salesRepId ?? null },
    columns: [
      textCol('agent_name', 'المندوب'), textCol('currency_code', 'العملة'),
      numCol('invoices', 'فواتير'), numCol('returns_count', 'مرتجعات'),
      moneyCol('gross_amount', 'إجمالي المبيعات'), moneyCol('returns_amount', 'المرتجعات'), moneyCol('net_amount', 'الصافي'),
      numCol('meters_sold', 'أمتار مباعة'), numCol('meters_returned', 'أمتار مرتجعة'), numCol('net_meters', 'صافي الأمتار'),
      numCol('yards_sold', 'ياردات مباعة'), numCol('yards_returned', 'ياردات مرتجعة'), numCol('net_yards', 'صافي الياردات'),
      numCol('kg_sold', 'كيلوغرام مباع'), numCol('kg_returned', 'كيلوغرام مرتجع'), numCol('net_kg', 'صافي الكيلوغرام'),
    ],
    rows: rows as unknown as Record<string, unknown>[],
    meta: { total: rows.length },
  });
}

export async function reportSalesByColor(companyId: string, q: Record<string, string | undefined> = {}): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const params: unknown[] = [companyId];
  let conds = `si.company_id = $1 AND si.document_status = 'CONFIRMED'`;
  if (q.fromDate) { params.push(q.fromDate); conds += ` AND si.invoice_date >= $${params.length}::date`; }
  if (q.toDate) { params.push(q.toDate); conds += ` AND si.invoice_date <= $${params.length}::date`; }
  const nativeUsage = await queryNativeRateWarnings(
    pool,
    `sales_invoice_lines sil JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id`,
    conds,
    params,
  );
  const data = await pool.query(
    `SELECT COALESCE(fc.name_ar, fc.name_tr, '(بدون لون)') AS color_name,
            COUNT(sil.id)::int AS rolls,
            ROUND(COALESCE(SUM(CASE WHEN sil.unit='yard' THEN sil.quantity*0.9144 WHEN sil.unit='kg' THEN 0 ELSE sil.quantity END), 0), 2)::numeric AS meters,
            ROUND(COALESCE(SUM(${SQL_NET_LINE_REVENUE_USD}), 0), 2)::numeric AS amount
       FROM sales_invoice_lines sil
       JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
       LEFT JOIN fabric_rolls fr ON fr.id = ${saleLineSourceRollSql('sil')} AND fr.company_id = sil.company_id
       LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
      WHERE ${conds}
      GROUP BY 1
      ORDER BY amount DESC`,
    params,
  );
  return buildReportPayload({
    key: 'sa_color',
    title: 'المبيعات حسب اللون',
    generatedAt: nowIso(),
    filtersApplied: { fromDate: q.fromDate ?? null, toDate: q.toDate ?? null },
    columns: [textCol('color_name', 'اللون'), numCol('rolls', 'أتواب/أسطر'), moneyCol('meters', 'أمتار (م)'), moneyCol('amount', 'صافي القيمة (USD)')],
    rows: data.rows as Record<string, unknown>[],
    warnings: nativeUsage.warnings.length ? nativeUsage.warnings : undefined,
    meta: {
      total: data.rows.length,
      dataCompleteness: nativeUsage.missingExchangeRateCount > 0 ? 'PARTIAL' : undefined,
      missingExchangeRateCount: nativeUsage.missingExchangeRateCount || undefined,
    },
  });
}

export async function reportSalesMargins(companyId: string, q: Record<string, string | undefined> = {}): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const params: unknown[] = [companyId];
  let conds = `si.company_id = $1 AND si.document_status = 'CONFIRMED'`;
  let retConds = `ri.company_id = $1 AND ri.status = 'CONFIRMED' AND ri.return_type = 'SALES_RETURN'`;
  if (q.fromDate) {
    params.push(q.fromDate);
    conds += ` AND si.invoice_date >= $${params.length}::date`;
    retConds += ` AND ri.return_date >= $${params.length}::date`;
  }
  if (q.toDate) {
    params.push(q.toDate);
    conds += ` AND si.invoice_date <= $${params.length}::date`;
    retConds += ` AND ri.return_date <= $${params.length}::date`;
  }
  const nativeUsage = await queryNativeRateWarnings(pool, `sales_invoices si`, conds, params);
  const data = await pool.query(
    `WITH sales_agg AS (
       SELECT COALESCE(fi.name, sil.description, 'بدون خامة') AS item,
              COALESCE(SUM(${SQL_NET_LINE_REVENUE_USD}), 0) AS revenue,
              COALESCE(SUM(${SQL_NET_LINE_REVENUE_USD}) FILTER (WHERE ${sqlLineIsMissingCost('si', 'sil', 'fr')}), 0) AS uncosted,
              COALESCE(SUM(CASE WHEN ${sqlIsMissingExchangeRate('si')} THEN NULL ELSE ${SQL_LINE_COST_USD} END), 0) AS cost
         FROM sales_invoice_lines sil
         JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
         LEFT JOIN fabric_rolls fr ON fr.id = sil.fabric_roll_id AND fr.company_id = sil.company_id
         LEFT JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
        WHERE ${conds}
        GROUP BY 1
     ),
     returns_agg AS (
       SELECT COALESCE(fi.name, ril.description, 'بدون خامة') AS item,
              COALESCE(SUM(${SQL_RETURN_LINE_NET_USD}), 0) AS ret_revenue,
              COALESCE(SUM(${SQL_RETURN_LINE_NET_USD}) FILTER (WHERE CASE WHEN osi.id IS NOT NULL THEN ${sqlLineIsMissingCost('osi', 'os', 'fr')} ELSE os.cost_missing IS TRUE END), 0) AS ret_uncosted,
              COALESCE(SUM(
                CASE
                  WHEN ${sqlIsMissingExchangeRate('ri')} OR (osi.id IS NOT NULL AND ${sqlIsMissingExchangeRate('osi')}) THEN NULL
                  WHEN CASE WHEN osi.id IS NOT NULL THEN ${sqlLineIsMissingCost('osi', 'os', 'fr')} ELSE os.cost_missing IS TRUE END THEN 0
                  WHEN osi.id IS NOT NULL AND ${sqlIsUnconvertedNonUsd('osi')} AND COALESCE(os.quantity, 0) > 0
                    THEN (${sqlLineCostUsd('osi', 'os', 'fr')}) * LEAST(1, COALESCE(ril.quantity, 0) / os.quantity)
                  WHEN ril.unit = 'kg' THEN COALESCE(ril.quantity, 0) * COALESCE(fr.unit_cost, 0)
                  WHEN ril.unit = 'yard' THEN COALESCE(ril.quantity, 0) * 0.9144 * COALESCE(fr.unit_cost, 0)
                  ELSE COALESCE(ril.quantity, 0) * COALESCE(fr.unit_cost, 0)
                END
              ), 0) AS ret_cost
         FROM return_invoice_lines ril
         JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id
         LEFT JOIN sales_invoice_lines os ON os.id = ril.original_sales_invoice_line_id AND os.company_id = ril.company_id
         LEFT JOIN sales_invoices osi ON osi.id = os.invoice_id AND osi.company_id = os.company_id
         LEFT JOIN fabric_rolls fr ON fr.id = ril.fabric_roll_id AND fr.company_id = ril.company_id
         LEFT JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
        WHERE ${retConds}
        GROUP BY 1
     )
     SELECT COALESCE(s.item, r.item) AS item,
            ROUND((COALESCE(s.revenue, 0) - COALESCE(r.ret_revenue, 0))::numeric, 2) AS revenue,
            ROUND((COALESCE(s.cost, 0) - COALESCE(r.ret_cost, 0))::numeric, 2) AS cost,
            ROUND((COALESCE(s.uncosted, 0) - COALESCE(r.ret_uncosted, 0))::numeric, 2) AS uncosted,
            ROUND((${MARGIN_COSTED_REVENUE} - (COALESCE(s.cost, 0) - COALESCE(r.ret_cost, 0)))::numeric, 2) AS margin,
            CASE WHEN ${MARGIN_COSTED_REVENUE} > 0
              THEN ROUND(((${MARGIN_COSTED_REVENUE} - (COALESCE(s.cost, 0) - COALESCE(r.ret_cost, 0))) / ${MARGIN_COSTED_REVENUE}) * 100, 2)
              ELSE 0 END AS margin_pct
       FROM sales_agg s
       FULL OUTER JOIN returns_agg r ON r.item = s.item
      ORDER BY margin DESC`,
    params,
  );
  const sum = (k: 'revenue' | 'uncosted' | 'cost' | 'margin') =>
    Math.round(data.rows.reduce((a, row) => a + (Number(row[k]) || 0), 0) * 100) / 100;
  return buildReportPayload({
    key: 'sa_margins',
    title: 'تحليل هوامش الربح',
    generatedAt: nowIso(),
    filtersApplied: { fromDate: q.fromDate ?? null, toDate: q.toDate ?? null },
    columns: [textCol('item', 'الخامة / البند'), moneyCol('revenue', 'الإيراد (USD)'), moneyCol('uncosted', 'مبيعات بلا تكلفة بعد (USD)'), moneyCol('cost', 'التكلفة (USD)'), moneyCol('margin', 'الهامش (USD)'), numCol('margin_pct', 'نسبة الهامش %')],
    rows: data.rows as Record<string, unknown>[],
    totals: {
      revenue: sum('revenue'),
      uncosted: sum('uncosted'),
      cost: sum('cost'),
      margin: sum('margin'),
    },
    warnings: nativeUsage.warnings.length ? nativeUsage.warnings : undefined,
    meta: {
      total: data.rows.length,
      dataCompleteness: nativeUsage.missingExchangeRateCount > 0 ? 'PARTIAL' : undefined,
      missingExchangeRateCount: nativeUsage.missingExchangeRateCount || undefined,
    },
  });
}

// ─── Purchases ──────────────────────────────────────────────────────────────

function buildCostWarnings(input: {
  missingCostCount: number;
  fallbackCostCount: number;
  partialCostCount: number;
  nativeWarnings?: ReportWarning[];
}) {
  const warnings: ReportWarning[] = [...(input.nativeWarnings ?? [])];
  if (input.missingCostCount > 0) {
    warnings.push({
      code: 'MISSING_COST',
      count: input.missingCostCount,
      message: 'توجد فواتير أو بنود بلا تكلفة بعد: لم تدخل في الربح حتى تُعرف تكلفتها.',
    });
  }
  if (input.fallbackCostCount > 0) {
    warnings.push({
      code: 'CURRENT_COST_FALLBACK',
      count: input.fallbackCostCount,
      message: 'بعض الفواتير القديمة تستخدم تكلفة حالية كتقدير لأنها لا تحتوي تكلفة تاريخية محفوظة.',
    });
  }
  if (input.partialCostCount > 0) {
    warnings.push({
      code: 'PARTIAL_COST',
      count: input.partialCostCount,
      message: 'توجد بنود بتكلفة جزئية أو تحويل غير مكتمل إلى العملة الأساسية.',
    });
  }
  warnings.push({
    code: 'VOUCHER_ALLOCATION_LIMITED',
    message: 'المحصل والمتبقي مأخوذان من الفاتورة؛ سندات القبض العامة غير موزعة على الفواتير بدقة في هذا الإصدار.',
  });
  return warnings;
}

function isUuidLike(value: string | undefined): value is string {
  return Boolean(value && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value));
}

type ProfitGroupBy = 'none' | 'customer' | 'material' | 'supplier' | 'date';

function profitGroupBy(value: string | undefined): ProfitGroupBy {
  return value === 'customer' || value === 'material' || value === 'supplier' || value === 'date' ? value : 'none';
}

async function queryProfitTopCustomerInsight(
  companyId: string,
  q: Record<string, string | undefined>,
): Promise<{
  customerId: string;
  customerName: string;
  salesAmount: string;
  costAmount: string;
  grossProfit: string;
  paidAmount: string;
  remainingAmount: string;
  soldMeters: string;
  soldKg: string;
  returnedMeters: string;
  returnedKg: string;
  netMeters: string;
  netKg: string;
  remainingReceivableMeters: string;
  invoiceCount: number;
  lastInvoiceDate: string;
  topMaterialName: string;
  topInvoices: Array<{ invoiceId: string; invoiceNo: string; invoiceDate: string; salesAmount: string; soldMeters: string; soldKg: string; returnedKg: string; netKg: string; remainingAmount: string }>;
} | null> {
  const pool = getPool();
  const filters: string[] = [`si.company_id = $1`, `si.document_status = 'CONFIRMED'`];
  const params: unknown[] = [companyId];
  let p = 2;

  if (q.fromDate) {
    filters.push(`si.invoice_date >= $${p++}::date`);
    params.push(q.fromDate);
  }
  if (q.toDate) {
    filters.push(`si.invoice_date <= $${p++}::date`);
    params.push(q.toDate);
  }
  if (isUuidLike(q.customerId)) {
    filters.push(`si.customer_id = $${p++}::uuid`);
    params.push(q.customerId);
  }
  if (q.paymentStatus && ['paid', 'partial', 'unpaid'].includes(q.paymentStatus)) {
    filters.push(`si.payment_status = $${p++}`);
    params.push(q.paymentStatus);
  }
  if (q.materialCode?.trim()) {
    filters.push(`fi.internal_code ILIKE $${p++}`);
    params.push(`%${q.materialCode.trim()}%`);
  }
  if (isUuidLike(q.supplierId)) {
    filters.push(`COALESCE(fr.supplier_id, fi.supplier_id) = $${p++}::uuid`);
    params.push(q.supplierId);
  }
  if (isUuidLike(q.warehouseId)) {
    filters.push(`COALESCE(sil.warehouse_id, fr.warehouse_id, si.warehouse_id) = $${p++}::uuid`);
    params.push(q.warehouseId);
  }

  const where = filters.join(' AND ');
  const baseSql = `
    WITH line_profit AS (
      SELECT
        si.id AS invoice_id,
        si.invoice_no,
        si.invoice_date,
        si.customer_id,
        c.name AS customer_name,
        COALESCE(fi.id, fr.item_id) AS material_id,
        fi.name AS material_name,
        ${itemCodeDisplaySql('fi')} AS material_code,
        ${SQL_NET_LINE_REVENUE_USD} AS sales_amount,
        ${SQL_LINE_COST_USD} AS cost_amount,
        ${sqlLineCostQuality('si', 'sil', 'fr')} AS cost_quality,
        (CASE WHEN sil.unit = 'yard' THEN sil.quantity * 0.9144 WHEN sil.unit = 'kg' THEN 0 ELSE sil.quantity END)::numeric AS quantity_meters,
        (CASE WHEN sil.unit = 'kg' THEN sil.quantity ELSE 0 END)::numeric AS quantity_kg,
        COALESCE((SELECT SUM(CASE WHEN ril.unit = 'yard' THEN ril.quantity * 0.9144 WHEN ril.unit = 'kg' THEN 0 ELSE ril.quantity END) FROM return_invoice_lines ril JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id WHERE ril.original_sales_invoice_line_id = sil.id AND ri.status = 'CONFIRMED' AND ri.return_type = 'SALES_RETURN'), 0)::numeric AS returned_meters,
        COALESCE((SELECT SUM(CASE WHEN ril.unit = 'kg' THEN ril.quantity ELSE 0 END) FROM return_invoice_lines ril JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id WHERE ril.original_sales_invoice_line_id = sil.id AND ri.status = 'CONFIRMED' AND ri.return_type = 'SALES_RETURN'), 0)::numeric AS returned_kg,
        ${sqlDocAmountUsd('si', 'si.total_amount', 'si.total_amount_usd')} AS total_amount_usd,
        ${sqlDocAmountUsd('si', 'si.paid_amount', 'si.paid_amount_usd')} AS paid_amount_usd,
        ${sqlDocAmountUsd('si', 'si.remaining_amount', 'si.remaining_amount_usd')} AS remaining_amount_usd
      FROM sales_invoice_lines sil
      INNER JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
      INNER JOIN customers c ON c.id = si.customer_id AND c.company_id = si.company_id
      LEFT JOIN fabric_rolls fr ON fr.id = sil.fabric_roll_id AND fr.company_id = sil.company_id
      LEFT JOIN fabric_items fi ON fi.id = COALESCE(sil.fabric_item_id, fr.item_id) AND fi.company_id = sil.company_id
      WHERE ${where}
    )
  `;

  const top = await pool.query(
    `${baseSql}
     SELECT customer_id::text AS customer_id,
            customer_name,
            ROUND(COALESCE(SUM(sales_amount), 0), 2)::text AS sales_amount,
            ROUND(COALESCE(SUM(cost_amount), 0), 2)::text AS cost_amount,
            ROUND(COALESCE(SUM(${LINE_PROFIT_USD}), 0), 2)::text AS gross_profit,
            ROUND(COALESCE(SUM(CASE WHEN COALESCE(total_amount_usd, 0) > 0 THEN (paid_amount_usd / total_amount_usd) * sales_amount ELSE 0 END), 0), 2)::text AS paid_amount,
            ROUND(COALESCE(SUM(CASE WHEN COALESCE(total_amount_usd, 0) > 0 THEN (remaining_amount_usd / total_amount_usd) * sales_amount ELSE 0 END), 0), 2)::text AS remaining_amount,
            ROUND(COALESCE(SUM(quantity_meters), 0), 2)::text AS sold_meters,
            ROUND(COALESCE(SUM(quantity_kg), 0), 2)::text AS sold_kg,
            ROUND(COALESCE(SUM(returned_meters), 0), 2)::text AS returned_meters,
            ROUND(COALESCE(SUM(returned_kg), 0), 2)::text AS returned_kg,
            ROUND(COALESCE(SUM(quantity_meters - returned_meters), 0), 2)::text AS net_meters,
            ROUND(COALESCE(SUM(quantity_kg - returned_kg), 0), 2)::text AS net_kg,
            ROUND(COALESCE(SUM(CASE WHEN COALESCE(total_amount_usd, 0) > 0 THEN (remaining_amount_usd / total_amount_usd) * quantity_meters ELSE 0 END), 0), 2)::text AS remaining_receivable_meters,
            COUNT(DISTINCT invoice_id)::int AS invoice_count,
            MAX(invoice_date)::text AS last_invoice_date
     FROM line_profit
     GROUP BY 1, 2
     ORDER BY COALESCE(SUM(sales_amount), 0) DESC, MAX(invoice_date) DESC
     LIMIT 1`,
    params,
  );
  const topRow = top.rows[0];
  if (!topRow?.customer_id) return null;

  const customerId = String(topRow.customer_id);
  const customerParamIndex = params.length + 1;
  const topMaterial = await pool.query(
    `${baseSql}
     SELECT COALESCE(NULLIF(CONCAT_WS(' - ', material_code, material_name), ''), '—') AS top_material
     FROM line_profit
     WHERE customer_id::text = $${customerParamIndex}
     GROUP BY 1
     ORDER BY COALESCE(SUM(sales_amount), 0) DESC
     LIMIT 1`,
    [...params, customerId],
  );

  const invoices = await pool.query(
    `${baseSql}
     SELECT invoice_id::text AS invoice_id,
            invoice_no,
            invoice_date::text AS invoice_date,
            ROUND(COALESCE(SUM(sales_amount), 0), 2)::text AS sales_amount,
            ROUND(COALESCE(SUM(quantity_meters), 0), 2)::text AS sold_meters,
            ROUND(COALESCE(SUM(quantity_kg), 0), 2)::text AS sold_kg,
            ROUND(COALESCE(SUM(returned_meters), 0), 2)::text AS returned_meters,
            ROUND(COALESCE(SUM(returned_kg), 0), 2)::text AS returned_kg,
            ROUND(COALESCE(SUM(quantity_meters - returned_meters), 0), 2)::text AS net_meters,
            ROUND(COALESCE(SUM(quantity_kg - returned_kg), 0), 2)::text AS net_kg,
            ROUND(COALESCE(SUM(CASE WHEN COALESCE(total_amount_usd, 0) > 0 THEN (remaining_amount_usd / total_amount_usd) * sales_amount ELSE 0 END), 0), 2)::text AS remaining_amount
     FROM line_profit
     WHERE customer_id::text = $${customerParamIndex}
     GROUP BY 1, 2, 3
     ORDER BY COALESCE(SUM(sales_amount), 0) DESC, invoice_date DESC
     LIMIT 5`,
    [...params, customerId],
  );

  return {
    customerId,
    customerName: String(topRow.customer_name ?? '—'),
    salesAmount: String(topRow.sales_amount ?? '0.00'),
    costAmount: String(topRow.cost_amount ?? '0.00'),
    grossProfit: String(topRow.gross_profit ?? '0.00'),
    paidAmount: String(topRow.paid_amount ?? '0.00'),
    remainingAmount: String(topRow.remaining_amount ?? '0.00'),
    soldMeters: String(topRow.sold_meters ?? '0.00'),
    soldKg: String(topRow.sold_kg ?? '0.00'),
    returnedMeters: String(topRow.returned_meters ?? '0.00'),
    returnedKg: String(topRow.returned_kg ?? '0.00'),
    netMeters: String(topRow.net_meters ?? '0.00'),
    netKg: String(topRow.net_kg ?? '0.00'),
    remainingReceivableMeters: String(topRow.remaining_receivable_meters ?? '0.00'),
    invoiceCount: Number(topRow.invoice_count ?? 0),
    lastInvoiceDate: String(topRow.last_invoice_date ?? ''),
    topMaterialName: String(topMaterial.rows[0]?.top_material ?? '—'),
    topInvoices: (invoices.rows ?? []).map((r) => ({
      invoiceId: String(r.invoice_id ?? ''),
      invoiceNo: String(r.invoice_no ?? ''),
      invoiceDate: String(r.invoice_date ?? ''),
      salesAmount: String(r.sales_amount ?? '0.00'),
      soldMeters: String(r.sold_meters ?? '0.00'),
      soldKg: String(r.sold_kg ?? '0.00'),
      returnedKg: String(r.returned_kg ?? '0.00'),
      netKg: String(r.net_kg ?? '0.00'),
      remainingAmount: String(r.remaining_amount ?? '0.00'),
    })),
  };
}

async function reportProfitDetailsByLine(
  companyId: string,
  q: Record<string, string | undefined>,
): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const { page, pageSize, offset } = pageParams(q);
  const filters: string[] = [`si.company_id = $1`, `si.document_status = 'CONFIRMED'`];
  const params: unknown[] = [companyId];
  let p = 2;

  if (q.fromDate) {
    filters.push(`si.invoice_date >= $${p++}::date`);
    params.push(q.fromDate);
  }
  if (q.toDate) {
    filters.push(`si.invoice_date <= $${p++}::date`);
    params.push(q.toDate);
  }
  if (isUuidLike(q.customerId)) {
    filters.push(`si.customer_id = $${p++}::uuid`);
    params.push(q.customerId);
  }
  if (q.paymentStatus && ['paid', 'partial', 'unpaid'].includes(q.paymentStatus)) {
    filters.push(`si.payment_status = $${p++}`);
    params.push(q.paymentStatus);
  }
  if (q.materialCode?.trim()) {
    filters.push(`fi.internal_code ILIKE $${p++}`);
    params.push(`%${q.materialCode.trim()}%`);
  }
  if (isUuidLike(q.supplierId)) {
    filters.push(`COALESCE(fr.supplier_id, fi.supplier_id) = $${p++}::uuid`);
    params.push(q.supplierId);
  }
  if (isUuidLike(q.warehouseId)) {
    filters.push(`COALESCE(sil.warehouse_id, fr.warehouse_id, si.warehouse_id) = $${p++}::uuid`);
    params.push(q.warehouseId);
  }

  const where = filters.join(' AND ');
  const lineProfitJoins = `sales_invoice_lines sil
    INNER JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
    INNER JOIN customers c ON c.id = si.customer_id AND c.company_id = si.company_id
    LEFT JOIN fabric_rolls fr ON fr.id = sil.fabric_roll_id AND fr.company_id = sil.company_id
    LEFT JOIN fabric_items fi ON fi.id = COALESCE(sil.fabric_item_id, fr.item_id) AND fi.company_id = sil.company_id`;
  const nativeUsage = await queryNativeRateWarnings(pool, lineProfitJoins, where, params);

  const groupBy = profitGroupBy(q.groupBy);
  const lineGroupExpr =
    groupBy === 'customer'
      ? { key: `COALESCE(customer_name, '')`, label: `COALESCE(customer_name, 'بدون عميل')` }
      : groupBy === 'material'
        ? {
            key: `COALESCE(material_id::text, material_code, material_name, '')`,
            label: `COALESCE(NULLIF(CONCAT_WS(' - ', material_code, material_name), ''), 'بدون خامة')`,
          }
        : groupBy === 'supplier'
          ? { key: `COALESCE(supplier_id::text, supplier_name, '')`, label: `COALESCE(supplier_name, 'بدون مورد')` }
          : groupBy === 'date'
            ? { key: `invoice_date::date::text`, label: `invoice_date::date::text` }
            : null;
  const baseSql = `
    WITH line_profit AS (
      SELECT
        si.id AS invoice_id,
        si.invoice_no,
        si.invoice_date,
        si.payment_status,
        si.currency_code,
        c.name AS customer_name,
        sil.id AS line_id,
        sil.fabric_roll_id,
        fr.barcode,
        COALESCE(fi.id, fr.item_id) AS material_id,
        fi.name AS material_name,
        ${itemCodeDisplaySql('fi')} AS material_code,
        fc.id AS color_id,
        COALESCE(fc.name_ar, fc.name_tr) AS color_name,
        fc.color_code,
        COALESCE(fr.supplier_id, fi.supplier_id) AS supplier_id,
        s.name AS supplier_name,
        w.name AS warehouse_name,
        sil.quantity,
        sil.unit,
        (CASE WHEN sil.unit = 'yard' THEN sil.quantity * 0.9144 WHEN sil.unit = 'kg' THEN 0 ELSE sil.quantity END)::numeric AS quantity_meters,
        (CASE WHEN sil.unit = 'kg' THEN sil.quantity ELSE 0 END)::numeric AS quantity_kg,
        COALESCE((SELECT SUM(CASE WHEN ril.unit = 'yard' THEN ril.quantity * 0.9144 WHEN ril.unit = 'kg' THEN 0 ELSE ril.quantity END) FROM return_invoice_lines ril JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id WHERE ril.original_sales_invoice_line_id = sil.id AND ri.status = 'CONFIRMED' AND ri.return_type = 'SALES_RETURN'), 0)::numeric AS returned_meters,
        COALESCE((SELECT SUM(CASE WHEN ril.unit = 'kg' THEN ril.quantity ELSE 0 END) FROM return_invoice_lines ril JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id WHERE ril.original_sales_invoice_line_id = sil.id AND ri.status = 'CONFIRMED' AND ri.return_type = 'SALES_RETURN'), 0)::numeric AS returned_kg,
        sil.unit_price,
        CASE
          WHEN ${sqlIsMissingExchangeRate('si')} THEN NULL::numeric
          ELSE GREATEST(0, (${SQL_NET_LINE_REVENUE_USD}) - COALESCE((SELECT SUM(${SQL_RETURN_LINE_NET_USD}) FROM return_invoice_lines ril JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id WHERE ril.original_sales_invoice_line_id = sil.id AND ri.status = 'CONFIRMED' AND ri.return_type = 'SALES_RETURN'), 0))::numeric
        END AS sales_amount,
        CASE
          WHEN (${SQL_LINE_COST_USD}) IS NULL THEN NULL::numeric
          ELSE GREATEST(0, (${SQL_LINE_COST_USD}) * CASE
            WHEN COALESCE(sil.quantity, 0) > 0 THEN GREATEST(0, 1 - COALESCE((SELECT SUM(ril.quantity) FROM return_invoice_lines ril JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id WHERE ril.original_sales_invoice_line_id = sil.id AND ri.status = 'CONFIRMED' AND ri.return_type = 'SALES_RETURN'), 0) / sil.quantity)
            ELSE 1
          END)::numeric
        END AS cost_amount,
        ${sqlLineCostQuality('si', 'sil', 'fr')} AS cost_quality,
        ${sqlDocAmountUsd('si', 'si.total_amount', 'si.total_amount_usd')} AS total_amount_usd,
        ${sqlDocAmountUsd('si', 'si.paid_amount', 'si.paid_amount_usd')} AS paid_amount_usd,
        ${sqlDocAmountUsd('si', 'si.remaining_amount', 'si.remaining_amount_usd')} AS remaining_amount_usd
      FROM sales_invoice_lines sil
      INNER JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
      INNER JOIN customers c ON c.id = si.customer_id AND c.company_id = si.company_id
      LEFT JOIN fabric_rolls fr ON fr.id = sil.fabric_roll_id AND fr.company_id = sil.company_id
      LEFT JOIN fabric_items fi ON fi.id = COALESCE(sil.fabric_item_id, fr.item_id) AND fi.company_id = sil.company_id
      LEFT JOIN fabric_rolls color_src ON color_src.id = ${saleLineSourceRollSql('sil')} AND color_src.company_id = sil.company_id
      LEFT JOIN fabric_colors fc ON fc.id = color_src.color_id
      LEFT JOIN suppliers s ON s.id = COALESCE(fr.supplier_id, fi.supplier_id) AND s.company_id = sil.company_id
      LEFT JOIN warehouses w ON w.id = COALESCE(sil.warehouse_id, fr.warehouse_id, si.warehouse_id) AND w.company_id = sil.company_id
      WHERE ${where}
    )
  `;

  const count = await pool.query<{ total: string }>(`${baseSql} SELECT COUNT(*)::int AS total FROM line_profit`, params);
  const data = await pool.query(
    `${baseSql}
     SELECT invoice_id::text AS invoice_id, invoice_no, invoice_date::text AS invoice_date, customer_name,
            payment_status, currency_code, line_id::text AS line_id, fabric_roll_id::text AS fabric_roll_id,
            barcode, material_id::text AS material_id, material_name, material_code, color_id::text AS color_id,
            color_name, color_code, supplier_name, warehouse_name, quantity::text AS quantity, unit,
            ROUND(quantity_meters, 2)::text AS quantity_meters,
            ROUND(quantity_kg, 2)::text AS quantity_kg,
            ROUND(returned_meters, 2)::text AS returned_meters,
            ROUND(returned_kg, 2)::text AS returned_kg,
            ROUND(unit_price, 4)::text AS unit_price,
            ROUND(sales_amount, 2)::text AS sales_amount,
            ROUND(cost_amount, 2)::text AS cost_amount,
            ROUND(${LINE_PROFIT_USD}, 2)::text AS gross_profit,
            CASE WHEN sales_amount IS NULL THEN NULL WHEN COALESCE(total_amount_usd, 0) > 0 THEN ROUND((paid_amount_usd / total_amount_usd) * sales_amount, 2)::text ELSE '0.00' END AS paid_amount,
            CASE WHEN sales_amount IS NULL THEN NULL WHEN COALESCE(total_amount_usd, 0) > 0 THEN ROUND((remaining_amount_usd / total_amount_usd) * sales_amount, 2)::text ELSE '0.00' END AS remaining_amount,
            cost_quality,
            CASE cost_quality
              WHEN 'HISTORICAL_SNAPSHOT' THEN 'تكلفة مثبتة'
              WHEN 'CURRENT_COST_FALLBACK' THEN 'تكلفة تقديرية'
              WHEN 'MISSING_COST' THEN 'بلا تكلفة بعد'
              WHEN 'MISSING_EXCHANGE_RATE' THEN 'بلا سعر صرف'
              WHEN 'PARTIAL_COST' THEN 'تكلفة جزئية'
              ELSE 'غير معروف'
            END AS cost_quality_label,
            CASE cost_quality
              WHEN 'HISTORICAL_SNAPSHOT' THEN 'تكلفة مثبتة وقت البيع'
              WHEN 'CURRENT_COST_FALLBACK' THEN 'تم استخدام تكلفة حالية كتقدير'
              WHEN 'MISSING_COST' THEN 'لا توجد تكلفة مثبتة لهذا البند/الفاتورة'
              WHEN 'MISSING_EXCHANGE_RATE' THEN 'لا يوجد سعر صرف نشط لعملة الفاتورة'
              WHEN 'PARTIAL_COST' THEN 'تكلفة موجودة لكن التحويل إلى العملة الأساسية غير مكتمل'
              ELSE 'حالة التكلفة غير معروفة'
            END AS cost_warning,
            'PROPORTIONAL_BY_LINE_TOTAL' AS collection_allocation_method
     FROM line_profit
     ORDER BY invoice_date DESC, invoice_no DESC
     LIMIT $${p++} OFFSET $${p++}`,
    [...params, pageSize, offset],
  );
  const totals = await pool.query(
    `${baseSql}
     SELECT ROUND(COALESCE(SUM(sales_amount), 0), 2)::text AS sales_amount,
            ROUND(COALESCE(SUM(CASE WHEN cost_quality = 'MISSING_EXCHANGE_RATE' THEN NULL ELSE cost_amount END), 0), 2)::text AS cost_amount,
            ROUND(COALESCE(SUM${LINE_PROFIT_USD}, 0), 2)::text AS gross_profit,
            ROUND(COALESCE(SUM(CASE WHEN COALESCE(total_amount_usd, 0) > 0 THEN (paid_amount_usd / total_amount_usd) * sales_amount ELSE 0 END), 0), 2)::text AS paid_amount,
            ROUND(COALESCE(SUM(CASE WHEN COALESCE(total_amount_usd, 0) > 0 THEN (remaining_amount_usd / total_amount_usd) * sales_amount ELSE 0 END), 0), 2)::text AS remaining_amount,
            ROUND(COALESCE(SUM(quantity_meters), 0), 2)::text AS sold_meters,
            ROUND(COALESCE(SUM(quantity_kg), 0), 2)::text AS sold_kg,
            ROUND(COALESCE(SUM(returned_meters), 0), 2)::text AS returned_meters,
            ROUND(COALESCE(SUM(returned_kg), 0), 2)::text AS returned_kg,
            ROUND(COALESCE(SUM(quantity_meters - returned_meters), 0), 2)::text AS net_meters,
            ROUND(COALESCE(SUM(quantity_kg - returned_kg), 0), 2)::text AS net_kg,
            ROUND(
              COALESCE(
                SUM(
                  CASE WHEN COALESCE(total_amount_usd, 0) > 0 THEN (remaining_amount_usd / total_amount_usd) * quantity_meters ELSE 0 END
                ),
                0
              ),
              2
            )::text AS remaining_receivable_meters,
            ROUND(COALESCE(SUM(CASE WHEN COALESCE(total_amount_usd, 0) > 0 THEN (paid_amount_usd / total_amount_usd) * ${LINE_PROFIT_USD} ELSE 0 END), 0), 2)::text AS realized_profit,
            ROUND(COALESCE(SUM(CASE WHEN COALESCE(total_amount_usd, 0) > 0 THEN (remaining_amount_usd / total_amount_usd) * ${LINE_PROFIT_USD} ELSE 0 END), 0), 2)::text AS receivable_profit,
            COUNT(*) FILTER (WHERE cost_quality = 'MISSING_COST')::int AS missing_cost_count,
            COUNT(DISTINCT invoice_id) FILTER (WHERE cost_quality = 'MISSING_EXCHANGE_RATE')::int AS missing_exchange_rate_count,
            COUNT(*) FILTER (WHERE cost_quality = 'CURRENT_COST_FALLBACK')::int AS fallback_cost_count,
            COUNT(*) FILTER (WHERE cost_quality = 'HISTORICAL_SNAPSHOT')::int AS historical_snapshot_count,
            COUNT(*) FILTER (WHERE cost_quality = 'PARTIAL_COST')::int AS partial_cost_count
     FROM line_profit`,
    params,
  );
  const totalRow = totals.rows[0] ?? {};
  const groups =
    lineGroupExpr == null
      ? []
      : (
          await pool.query(
            `${baseSql}
             SELECT ${lineGroupExpr.key} AS group_key,
                    ${lineGroupExpr.label} AS group_label,
                    ROUND(COALESCE(SUM(sales_amount), 0), 2)::text AS sales_amount,
                    ROUND(COALESCE(SUM(CASE WHEN cost_quality = 'MISSING_EXCHANGE_RATE' THEN NULL ELSE cost_amount END), 0), 2)::text AS cost_amount,
                    ROUND(COALESCE(SUM${LINE_PROFIT_USD}, 0), 2)::text AS gross_profit,
                    ROUND(COALESCE(SUM(CASE WHEN COALESCE(total_amount_usd, 0) > 0 THEN (paid_amount_usd / total_amount_usd) * sales_amount ELSE 0 END), 0), 2)::text AS paid_amount,
                    ROUND(COALESCE(SUM(CASE WHEN COALESCE(total_amount_usd, 0) > 0 THEN (remaining_amount_usd / total_amount_usd) * sales_amount ELSE 0 END), 0), 2)::text AS remaining_amount,
                    ROUND(COALESCE(SUM(quantity_meters), 0), 2)::text AS sold_meters,
                    ROUND(COALESCE(SUM(quantity_kg), 0), 2)::text AS sold_kg,
                    ROUND(COALESCE(SUM(returned_meters), 0), 2)::text AS returned_meters,
                    ROUND(COALESCE(SUM(returned_kg), 0), 2)::text AS returned_kg,
                    ROUND(COALESCE(SUM(quantity_meters - returned_meters), 0), 2)::text AS net_meters,
                    ROUND(COALESCE(SUM(quantity_kg - returned_kg), 0), 2)::text AS net_kg,
                    ROUND(
                      COALESCE(
                        SUM(
                          CASE WHEN COALESCE(total_amount_usd, 0) > 0 THEN (remaining_amount_usd / total_amount_usd) * quantity_meters ELSE 0 END
                        ),
                        0
                      ),
                      2
                    )::text AS remaining_receivable_meters,
                    ROUND(COALESCE(SUM(CASE WHEN COALESCE(total_amount_usd, 0) > 0 THEN (paid_amount_usd / total_amount_usd) * ${LINE_PROFIT_USD} ELSE 0 END), 0), 2)::text AS realized_profit,
                    ROUND(COALESCE(SUM(CASE WHEN COALESCE(total_amount_usd, 0) > 0 THEN (remaining_amount_usd / total_amount_usd) * ${LINE_PROFIT_USD} ELSE 0 END), 0), 2)::text AS receivable_profit,
                    COUNT(DISTINCT invoice_id)::int AS invoice_count,
                    COUNT(*)::int AS line_count,
                    COUNT(*) FILTER (WHERE cost_quality = 'MISSING_COST')::int AS missing_cost_count,
                    COUNT(DISTINCT invoice_id) FILTER (WHERE cost_quality = 'MISSING_EXCHANGE_RATE')::int AS missing_exchange_rate_count,
                    COUNT(*) FILTER (WHERE cost_quality = 'CURRENT_COST_FALLBACK')::int AS fallback_cost_count,
                    COUNT(*) FILTER (WHERE cost_quality = 'HISTORICAL_SNAPSHOT')::int AS historical_snapshot_count,
                    COUNT(*) FILTER (WHERE cost_quality = 'PARTIAL_COST')::int AS partial_cost_count
             FROM line_profit
             GROUP BY 1, 2
             ORDER BY group_label`,
            params,
          )
        ).rows.map((row) => ({
          groupKey: String(row.group_key ?? ''),
          groupLabel: String(row.group_label ?? '-'),
          totals: {
            sales_amount: row.sales_amount,
            cost_amount: row.cost_amount,
            gross_profit: row.gross_profit,
            paid_amount: row.paid_amount,
            remaining_amount: row.remaining_amount,
            sold_meters: row.sold_meters,
            sold_kg: row.sold_kg,
            returned_meters: row.returned_meters,
            returned_kg: row.returned_kg,
            net_meters: row.net_meters,
            net_kg: row.net_kg,
            remaining_receivable_meters: row.remaining_receivable_meters,
            realized_profit: row.realized_profit,
            receivable_profit: row.receivable_profit,
            invoice_count: row.invoice_count,
            line_count: row.line_count,
            missing_cost_count: row.missing_cost_count,
            missing_exchange_rate_count: row.missing_exchange_rate_count,
            fallback_cost_count: row.fallback_cost_count,
            historical_snapshot_count: row.historical_snapshot_count,
            partial_cost_count: row.partial_cost_count,
          },
        }));
  const missingCostCount = Number(totalRow.missing_cost_count ?? 0);
  const missingExchangeRateCount = Number(totalRow.missing_exchange_rate_count ?? nativeUsage.missingExchangeRateCount ?? 0);
  const fallbackCostCount = Number(totalRow.fallback_cost_count ?? 0);
  const historicalSnapshotCount = Number(totalRow.historical_snapshot_count ?? 0);
  const partialCostCount = Number(totalRow.partial_cost_count ?? 0);
  const warnings = buildCostWarnings({
    missingCostCount,
    fallbackCostCount,
    partialCostCount,
    nativeWarnings: nativeUsage.warnings,
  });
  const topCustomer = await queryProfitTopCustomerInsight(companyId, q);

  return buildReportPayload({
    key: 'profit_details_line',
    title: 'كشف الأرباح التفصيلي',
    subtitle: 'وضع تفصيلي اختياري على مستوى سطر الفاتورة - لا يغير الواجهة الافتراضية',
    generatedAt: nowIso(),
    filtersApplied: { ...q, detailLevel: 'line', groupBy, page, pageSize },
    summaryCards: [
      { label: 'إجمالي البيع', value: `${totalRow.sales_amount ?? '0.00'} USD` },
      { label: 'إجمالي التكلفة', value: `${totalRow.cost_amount ?? '0.00'} USD` },
      { label: 'إجمالي الربح', value: `${totalRow.gross_profit ?? '0.00'} USD` },
      { label: 'إجمالي الأمتار المباعة', value: `${totalRow.sold_meters ?? '0.00'} م` },
      { label: 'إجمالي الكيلوغرامات المباعة', value: `${totalRow.sold_kg ?? '0.00'} كغ` },
      { label: 'الكيلوغرامات المرتجعة', value: `${totalRow.returned_kg ?? '0.00'} كغ` },
      { label: 'صافي الكيلوغرامات', value: `${totalRow.net_kg ?? '0.00'} كغ` },
      { label: 'بنود بلا تكلفة بعد', value: missingCostCount },
    ],
    columns: [
      dateCol('invoice_date', 'التاريخ'),
      textCol('invoice_no', 'رقم الفاتورة'),
      textCol('customer_name', 'العميل'),
      textCol('payment_status', 'حالة الدفع'),
      textCol('material_name', 'الخامة'),
      textCol('material_code', 'كود الخامة'),
      textCol('color_name', 'اللون'),
      textCol('barcode', 'الباركود'),
      textCol('supplier_name', 'المورد'),
      textCol('warehouse_name', 'المستودع'),
      numCol('quantity', 'الكمية'),
      textCol('unit', 'الوحدة'),
      numCol('quantity_meters', 'الكمية بالمتر (م)'),
      numCol('quantity_kg', 'الكمية بالكيلو (كغ)'),
      numCol('returned_meters', 'أمتار مرتجعة (م)'),
      numCol('returned_kg', 'كيلوغرامات مرتجعة (كغ)'),
      moneyCol('sales_amount', 'البيع'),
      moneyCol('cost_amount', 'التكلفة'),
      moneyCol('gross_profit', 'الربح'),
      textCol('cost_quality_label', 'جودة التكلفة'),
    ],
    rows: data.rows as Record<string, unknown>[],
    totals: totalRow,
    groups,
    warnings,
    insights: { topCustomer },
    meta: {
      page,
      pageSize,
      total: Number(count.rows[0]?.total ?? 0),
      dataCompleteness:
        missingExchangeRateCount > 0 || missingCostCount > 0 || fallbackCostCount > 0 || partialCostCount > 0
          ? 'PARTIAL'
          : 'FULL',
      missingCostCount,
      missingExchangeRateCount: missingExchangeRateCount || undefined,
      fallbackCostCount,
      historicalSnapshotCount,
      partialCostCount,
      costMethod: 'LINE_COST_QUALITY_WITH_SNAPSHOT_PRIORITY',
      collectionMethod: 'INVOICE_STORED_AMOUNTS',
      collectionAllocationMethod: 'PROPORTIONAL_BY_LINE_TOTAL',
      groupBy,
      groupingScope: groupBy === 'none' ? undefined : 'FILTERED_FULL_RESULT',
      note: warnings.length > 1 ? warnings.map((w) => w.message).join(' ') : undefined,
    },
  });
}

export async function reportProfitDetails(
  companyId: string,
  q: Record<string, string | undefined>,
): Promise<UnifiedReportPayload> {
  if (q.detailLevel === 'line') {
    return reportProfitDetailsByLine(companyId, q);
  }

  const pool = getPool();
  const { page, pageSize, offset } = pageParams(q);
  const filters: string[] = [`si.company_id = $1`, `si.document_status = 'CONFIRMED'`];
  const params: unknown[] = [companyId];
  let p = 2;
  if (q.fromDate) {
    filters.push(`si.invoice_date >= $${p++}::date`);
    params.push(q.fromDate);
  }
  if (q.toDate) {
    filters.push(`si.invoice_date <= $${p++}::date`);
    params.push(q.toDate);
  }
  if (isUuidLike(q.customerId)) {
    filters.push(`si.customer_id = $${p++}::uuid`);
    params.push(q.customerId);
  }
  if (q.paymentStatus && ['paid', 'partial', 'unpaid'].includes(q.paymentStatus)) {
    filters.push(`si.payment_status = $${p++}`);
    params.push(q.paymentStatus);
  }
  const where = filters.join(' AND ');
  const nativeUsage = await queryNativeRateWarnings(
    pool,
    `sales_invoices si INNER JOIN customers c ON c.id = si.customer_id AND c.company_id = si.company_id`,
    where,
    params,
  );
  const groupBy = profitGroupBy(q.groupBy);
  const invoiceGroupExpr =
    groupBy === 'customer'
      ? { key: `COALESCE(customer_name, '')`, label: `COALESCE(customer_name, 'بدون عميل')` }
      : groupBy === 'date'
        ? { key: `invoice_date::date::text`, label: `invoice_date::date::text` }
        : null;
  const baseSql = `
    WITH line_costs AS (
      SELECT sil.invoice_id,
              SUM(${SQL_LINE_COST_USD})::numeric AS cost_amount,
              BOOL_OR((${SQL_LINE_COST_USD}) IS NULL) AS any_null_cost,
              SUM((CASE WHEN sil.unit = 'yard' THEN sil.quantity * 0.9144 WHEN sil.unit = 'kg' THEN 0 ELSE sil.quantity END))::numeric AS sold_meters,
              SUM(CASE WHEN sil.unit = 'kg' THEN sil.quantity ELSE 0 END)::numeric AS sold_kg,
              SUM(COALESCE((SELECT SUM(CASE WHEN ril.unit = 'yard' THEN ril.quantity * 0.9144 WHEN ril.unit = 'kg' THEN 0 ELSE ril.quantity END) FROM return_invoice_lines ril JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id WHERE ril.original_sales_invoice_line_id = sil.id AND ri.status = 'CONFIRMED' AND ri.return_type = 'SALES_RETURN'), 0)::numeric)::numeric AS returned_meters,
              SUM(COALESCE((SELECT SUM(CASE WHEN ril.unit = 'kg' THEN ril.quantity ELSE 0 END) FROM return_invoice_lines ril JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id WHERE ril.original_sales_invoice_line_id = sil.id AND ri.status = 'CONFIRMED' AND ri.return_type = 'SALES_RETURN'), 0)::numeric)::numeric AS returned_kg,
              SUM(COALESCE((SELECT SUM(${SQL_RETURN_LINE_NET_USD}) FROM return_invoice_lines ril JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id WHERE ril.original_sales_invoice_line_id = sil.id AND ri.status = 'CONFIRMED' AND ri.return_type = 'SALES_RETURN'), 0)::numeric)::numeric AS returned_amount_usd,
              SUM(
                ${SQL_LINE_COST_USD} * CASE
                  WHEN sil.quantity > 0 THEN LEAST(1, COALESCE((SELECT SUM(ril.quantity) FROM return_invoice_lines ril JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id WHERE ril.original_sales_invoice_line_id = sil.id AND ri.status = 'CONFIRMED' AND ri.return_type = 'SALES_RETURN'), 0) / sil.quantity)
                  ELSE 0
                END
              )::numeric AS returned_cost_usd,
             COUNT(*) FILTER (WHERE (${sqlLineCostQuality('si', 'sil', 'fr')}) = 'MISSING_COST')::int AS missing_cost_count,
             COUNT(*) FILTER (WHERE (${sqlLineCostQuality('si', 'sil', 'fr')}) = 'CURRENT_COST_FALLBACK')::int AS fallback_cost_count,
             COUNT(*) FILTER (WHERE (${sqlLineCostQuality('si', 'sil', 'fr')}) = 'HISTORICAL_SNAPSHOT')::int AS historical_snapshot_count,
             COUNT(*) FILTER (WHERE (${sqlLineCostQuality('si', 'sil', 'fr')}) = 'PARTIAL_COST')::int AS partial_cost_count,
             COUNT(*)::int AS line_count
      FROM sales_invoice_lines sil
      INNER JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
      LEFT JOIN fabric_rolls fr ON fr.id = sil.fabric_roll_id AND fr.company_id = sil.company_id
      WHERE sil.company_id = $1
      GROUP BY sil.invoice_id
    ),
    invoice_profit AS (
      SELECT si.id, si.invoice_date, si.invoice_no, c.name AS customer_name, si.currency_code,
             ${sqlIsMissingExchangeRate('si')} AS missing_exchange_rate,
             CASE
               WHEN ${sqlIsMissingExchangeRate('si')} THEN NULL::numeric
               ELSE GREATEST(0, (${sqlDocAmountUsd('si', 'si.total_amount', 'si.total_amount_usd')}) - COALESCE(lc.returned_amount_usd, 0))::numeric
             END AS sales_amount,
             CASE
               WHEN ${sqlIsMissingExchangeRate('si')} THEN NULL::numeric
               ELSE (${sqlDocAmountUsd('si', 'si.paid_amount', 'si.paid_amount_usd')})::numeric
             END AS paid_amount,
             CASE
               WHEN ${sqlIsMissingExchangeRate('si')} THEN NULL::numeric
               ELSE GREATEST(0, (${sqlDocAmountUsd('si', 'si.remaining_amount', 'si.remaining_amount_usd')}) - COALESCE(lc.returned_amount_usd, 0))::numeric
             END AS remaining_amount,
             CASE
               WHEN COALESCE(lc.any_null_cost, false) THEN NULL::numeric
               ELSE GREATEST(0, COALESCE(lc.cost_amount, 0) - COALESCE(lc.returned_cost_usd, 0))::numeric
             END AS cost_amount,
             COALESCE(lc.sold_meters, 0)::numeric AS sold_meters,
             COALESCE(lc.sold_kg, 0)::numeric AS sold_kg,
             COALESCE(lc.returned_meters, 0)::numeric AS returned_meters,
             COALESCE(lc.returned_kg, 0)::numeric AS returned_kg,
             COALESCE(lc.missing_cost_count, 0)::int AS missing_cost_count,
             COALESCE(lc.fallback_cost_count, 0)::int AS fallback_cost_count,
             COALESCE(lc.historical_snapshot_count, 0)::int AS historical_snapshot_count,
             COALESCE(lc.partial_cost_count, 0)::int AS partial_cost_count,
             COALESCE(lc.line_count, 0)::int AS line_count,
             CASE
               WHEN ${sqlIsMissingExchangeRate('si')} THEN 'MISSING_EXCHANGE_RATE'
               WHEN COALESCE(lc.line_count, 0) = 0 THEN 'UNKNOWN'
               WHEN COALESCE(lc.missing_cost_count, 0) >= COALESCE(lc.line_count, 0) THEN 'MISSING_COST'
               WHEN COALESCE(lc.missing_cost_count, 0) > 0 OR COALESCE(lc.partial_cost_count, 0) > 0 THEN 'PARTIAL_COST'
               WHEN COALESCE(lc.fallback_cost_count, 0) > 0 AND COALESCE(lc.historical_snapshot_count, 0) > 0 THEN 'PARTIAL_COST'
               WHEN COALESCE(lc.fallback_cost_count, 0) > 0 THEN 'CURRENT_COST_FALLBACK'
               WHEN COALESCE(lc.historical_snapshot_count, 0) > 0 THEN 'HISTORICAL_SNAPSHOT'
               ELSE 'UNKNOWN'
             END AS cost_quality
      FROM sales_invoices si
      INNER JOIN customers c ON c.id = si.customer_id AND c.company_id = si.company_id
      LEFT JOIN line_costs lc ON lc.invoice_id = si.id
      WHERE ${where}
    )
  `;

  const count = await pool.query<{ total: string }>(`${baseSql} SELECT COUNT(*)::int AS total FROM invoice_profit`, params);
  const data = await pool.query(
    `${baseSql}
     SELECT id::text AS invoice_id, invoice_date::text AS invoice_date, invoice_no, customer_name, currency_code,
            ROUND(sales_amount, 2)::text AS sales_amount,
            ROUND(paid_amount, 2)::text AS paid_amount,
            ROUND(remaining_amount, 2)::text AS remaining_amount,
            ROUND(cost_amount, 2)::text AS cost_amount,
            ROUND(${INVOICE_PROFIT_USD}, 2)::text AS gross_profit,
            ROUND(sold_meters, 2)::text AS sold_meters,
            ROUND(sold_kg, 2)::text AS sold_kg,
            ROUND(returned_meters, 2)::text AS returned_meters,
            ROUND(returned_kg, 2)::text AS returned_kg,
            ROUND(sold_meters - returned_meters, 2)::text AS net_meters,
            ROUND(sold_kg - returned_kg, 2)::text AS net_kg,
            ROUND(CASE WHEN sales_amount > 0 THEN (remaining_amount / sales_amount) * sold_meters ELSE 0 END, 2)::text AS remaining_receivable_meters,
            CASE WHEN (${INVOICE_PROFIT_USD}) IS NULL THEN NULL WHEN sales_amount > 0 THEN ROUND((paid_amount / sales_amount) * (${INVOICE_PROFIT_USD}), 2)::text ELSE '0.00' END AS realized_profit,
            CASE WHEN (${INVOICE_PROFIT_USD}) IS NULL THEN NULL WHEN sales_amount > 0 THEN ROUND((remaining_amount / sales_amount) * (${INVOICE_PROFIT_USD}), 2)::text ELSE '0.00' END AS receivable_profit,
            cost_quality,
            CASE cost_quality
              WHEN 'HISTORICAL_SNAPSHOT' THEN 'تكلفة مثبتة'
              WHEN 'CURRENT_COST_FALLBACK' THEN 'تكلفة تقديرية'
              WHEN 'MISSING_COST' THEN 'بلا تكلفة بعد'
              WHEN 'MISSING_EXCHANGE_RATE' THEN 'بلا سعر صرف'
              WHEN 'PARTIAL_COST' THEN 'تكلفة جزئية'
              ELSE 'غير معروف'
            END AS cost_quality_label,
            CASE cost_quality
              WHEN 'HISTORICAL_SNAPSHOT' THEN 'تكلفة مثبتة وقت البيع'
              WHEN 'CURRENT_COST_FALLBACK' THEN 'تم استخدام تكلفة حالية كتقدير'
              WHEN 'MISSING_COST' THEN 'لا توجد تكلفة مثبتة لهذا البند/الفاتورة'
              WHEN 'MISSING_EXCHANGE_RATE' THEN 'لا يوجد سعر صرف نشط لعملة الفاتورة'
              WHEN 'PARTIAL_COST' THEN 'تكلفة موجودة لكن التحويل إلى العملة الأساسية أو بعض البنود غير مكتمل'
              ELSE 'حالة التكلفة غير معروفة'
            END AS cost_warning
     FROM invoice_profit
     ORDER BY invoice_date DESC, invoice_no DESC
     LIMIT $${p++} OFFSET $${p++}`,
    [...params, pageSize, offset],
  );
  const totals = await pool.query(
    `${baseSql}
     SELECT ROUND(COALESCE(SUM(sales_amount), 0), 2)::text AS sales_amount,
            ROUND(COALESCE(SUM(paid_amount), 0), 2)::text AS paid_amount,
            ROUND(COALESCE(SUM(remaining_amount), 0), 2)::text AS remaining_amount,
            ROUND(COALESCE(SUM(CASE WHEN missing_exchange_rate THEN NULL ELSE cost_amount END), 0), 2)::text AS cost_amount,
            ROUND(COALESCE(SUM${INVOICE_PROFIT_USD}, 0), 2)::text AS gross_profit,
            ROUND(COALESCE(SUM(sold_meters), 0), 2)::text AS sold_meters,
            ROUND(COALESCE(SUM(sold_kg), 0), 2)::text AS sold_kg,
            ROUND(COALESCE(SUM(returned_meters), 0), 2)::text AS returned_meters,
            ROUND(COALESCE(SUM(returned_kg), 0), 2)::text AS returned_kg,
            ROUND(COALESCE(SUM(sold_meters - returned_meters), 0), 2)::text AS net_meters,
            ROUND(COALESCE(SUM(sold_kg - returned_kg), 0), 2)::text AS net_kg,
            ROUND(COALESCE(SUM(CASE WHEN sales_amount > 0 THEN (remaining_amount / sales_amount) * sold_meters ELSE 0 END), 0), 2)::text AS remaining_receivable_meters,
            ROUND(COALESCE(SUM(CASE WHEN sales_amount > 0 THEN (paid_amount / sales_amount) * ${INVOICE_PROFIT_USD} ELSE 0 END), 0), 2)::text AS realized_profit,
            ROUND(COALESCE(SUM(CASE WHEN sales_amount > 0 THEN (remaining_amount / sales_amount) * ${INVOICE_PROFIT_USD} ELSE 0 END), 0), 2)::text AS receivable_profit,
            COALESCE(SUM(missing_cost_count), 0)::int AS missing_cost_count,
            COUNT(*) FILTER (WHERE missing_exchange_rate)::int AS missing_exchange_rate_count,
            COALESCE(SUM(fallback_cost_count), 0)::int AS fallback_cost_count,
            COALESCE(SUM(historical_snapshot_count), 0)::int AS historical_snapshot_count,
            COALESCE(SUM(partial_cost_count), 0)::int AS partial_cost_count
     FROM invoice_profit`,
    params,
  );
  const totalRow = totals.rows[0] ?? {};
  const groups =
    invoiceGroupExpr == null
      ? []
      : (
          await pool.query(
            `${baseSql}
             SELECT ${invoiceGroupExpr.key} AS group_key,
                    ${invoiceGroupExpr.label} AS group_label,
                    ROUND(COALESCE(SUM(sales_amount), 0), 2)::text AS sales_amount,
                    ROUND(COALESCE(SUM(paid_amount), 0), 2)::text AS paid_amount,
                    ROUND(COALESCE(SUM(remaining_amount), 0), 2)::text AS remaining_amount,
                    ROUND(COALESCE(SUM(CASE WHEN missing_exchange_rate THEN NULL ELSE cost_amount END), 0), 2)::text AS cost_amount,
                    ROUND(COALESCE(SUM${INVOICE_PROFIT_USD}, 0), 2)::text AS gross_profit,
                    ROUND(COALESCE(SUM(sold_meters), 0), 2)::text AS sold_meters,
                    ROUND(COALESCE(SUM(sold_kg), 0), 2)::text AS sold_kg,
                    ROUND(COALESCE(SUM(returned_meters), 0), 2)::text AS returned_meters,
                    ROUND(COALESCE(SUM(returned_kg), 0), 2)::text AS returned_kg,
                    ROUND(COALESCE(SUM(sold_meters - returned_meters), 0), 2)::text AS net_meters,
                    ROUND(COALESCE(SUM(sold_kg - returned_kg), 0), 2)::text AS net_kg,
                    ROUND(COALESCE(SUM(CASE WHEN sales_amount > 0 THEN (remaining_amount / sales_amount) * sold_meters ELSE 0 END), 0), 2)::text AS remaining_receivable_meters,
                    ROUND(COALESCE(SUM(CASE WHEN sales_amount > 0 THEN (paid_amount / sales_amount) * ${INVOICE_PROFIT_USD} ELSE 0 END), 0), 2)::text AS realized_profit,
                    ROUND(COALESCE(SUM(CASE WHEN sales_amount > 0 THEN (remaining_amount / sales_amount) * ${INVOICE_PROFIT_USD} ELSE 0 END), 0), 2)::text AS receivable_profit,
                    COUNT(DISTINCT id)::int AS invoice_count,
                    COALESCE(SUM(line_count), 0)::int AS line_count,
                    COALESCE(SUM(missing_cost_count), 0)::int AS missing_cost_count,
                    COUNT(*) FILTER (WHERE missing_exchange_rate)::int AS missing_exchange_rate_count,
                    COALESCE(SUM(fallback_cost_count), 0)::int AS fallback_cost_count,
                    COALESCE(SUM(historical_snapshot_count), 0)::int AS historical_snapshot_count,
                    COALESCE(SUM(partial_cost_count), 0)::int AS partial_cost_count
             FROM invoice_profit
             GROUP BY 1, 2
             ORDER BY group_label`,
            params,
          )
        ).rows.map((row) => ({
          groupKey: String(row.group_key ?? ''),
          groupLabel: String(row.group_label ?? '-'),
          totals: {
            sales_amount: row.sales_amount,
            cost_amount: row.cost_amount,
            gross_profit: row.gross_profit,
            paid_amount: row.paid_amount,
            remaining_amount: row.remaining_amount,
            sold_meters: row.sold_meters,
            sold_kg: row.sold_kg,
            returned_meters: row.returned_meters,
            returned_kg: row.returned_kg,
            net_meters: row.net_meters,
            net_kg: row.net_kg,
            remaining_receivable_meters: row.remaining_receivable_meters,
            realized_profit: row.realized_profit,
            receivable_profit: row.receivable_profit,
            invoice_count: row.invoice_count,
            line_count: row.line_count,
            missing_cost_count: row.missing_cost_count,
            missing_exchange_rate_count: row.missing_exchange_rate_count,
            fallback_cost_count: row.fallback_cost_count,
            historical_snapshot_count: row.historical_snapshot_count,
            partial_cost_count: row.partial_cost_count,
          },
        }));
  const missingCostCount = Number(totalRow.missing_cost_count ?? 0);
  const missingExchangeRateCount = Number(totalRow.missing_exchange_rate_count ?? nativeUsage.missingExchangeRateCount ?? 0);
  const fallbackCostCount = Number(totalRow.fallback_cost_count ?? 0);
  const historicalSnapshotCount = Number(totalRow.historical_snapshot_count ?? 0);
  const partialCostCount = Number(totalRow.partial_cost_count ?? 0);
  const costMethod =
    missingCostCount > 0 || fallbackCostCount > 0 || partialCostCount > 0
      ? 'SALES_LINE_SNAPSHOT_WITH_CURRENT_ROLL_FALLBACK'
      : 'SALES_LINE_SNAPSHOT';
  const warnings = buildCostWarnings({
    missingCostCount,
    fallbackCostCount,
    partialCostCount,
    nativeWarnings: nativeUsage.warnings,
  });
  const topCustomer = await queryProfitTopCustomerInsight(companyId, q);
  return buildReportPayload({
    key: 'profit_details',
    title: 'كشف الأرباح التفصيلي',
    subtitle: 'مبني على فواتير البيع المؤكدة وتكلفة الأثواب في المخزون',
    generatedAt: nowIso(),
    filtersApplied: { fromDate: q.fromDate ?? '', toDate: q.toDate ?? '', groupBy, page, pageSize },
    summaryCards: [
      { label: 'البيع الكلي', value: `${totalRow.sales_amount ?? '0.00'} USD` },
      { label: 'التكلفة الكلية', value: `${totalRow.cost_amount ?? '0.00'} USD` },
      { label: 'الربح الكلي', value: `${totalRow.gross_profit ?? '0.00'} USD` },
      { label: 'ربح متبق مع الذمم', value: `${totalRow.receivable_profit ?? '0.00'} USD` },
      { label: 'إجمالي الأمتار المباعة', value: `${totalRow.sold_meters ?? '0.00'} م` },
      { label: 'إجمالي الكيلوغرامات المباعة', value: `${totalRow.sold_kg ?? '0.00'} كغ` },
      { label: 'الكيلوغرامات المرتجعة', value: `${totalRow.returned_kg ?? '0.00'} كغ` },
      { label: 'صافي الكيلوغرامات', value: `${totalRow.net_kg ?? '0.00'} كغ` },
    ],
    columns: [
      dateCol('invoice_date', 'التاريخ'),
      textCol('invoice_no', 'رقم الفاتورة'),
      textCol('customer_name', 'العميل'),
      moneyCol('sales_amount', 'البيع'),
      moneyCol('paid_amount', 'المحصل'),
      moneyCol('remaining_amount', 'المتبقي ذمم'),
      numCol('sold_meters', 'أمتار مباعة (م)'),
      numCol('sold_kg', 'كيلوغرامات مباعة (كغ)'),
      numCol('returned_meters', 'أمتار مرتجعة (م)'),
      numCol('returned_kg', 'كيلوغرامات مرتجعة (كغ)'),
      numCol('net_meters', 'صافي الأمتار (م)'),
      numCol('net_kg', 'صافي الكيلوغرامات (كغ)'),
      numCol('remaining_receivable_meters', 'أمتار ضمن الذمم'),
      moneyCol('cost_amount', 'التكلفة'),
      moneyCol('gross_profit', 'الربح الكلي'),
      moneyCol('realized_profit', 'ربح محصل'),
      moneyCol('receivable_profit', 'ربح مع الذمم'),
      textCol('cost_quality_label', 'جودة التكلفة'),
    ],
    rows: data.rows as Record<string, unknown>[],
    totals: totalRow,
    groups,
    warnings,
    insights: { topCustomer },
    meta: {
      page,
      pageSize,
      total: Number(count.rows[0]?.total ?? 0),
      dataCompleteness:
        missingExchangeRateCount > 0 || missingCostCount > 0 || fallbackCostCount > 0 || partialCostCount > 0
          ? 'PARTIAL'
          : 'FULL',
      missingCostCount,
      missingExchangeRateCount: missingExchangeRateCount || undefined,
      fallbackCostCount,
      historicalSnapshotCount,
      partialCostCount,
      costMethod,
      collectionMethod: 'INVOICE_STORED_AMOUNTS',
      groupBy,
      groupingScope: groupBy === 'customer' || groupBy === 'date' ? 'FILTERED_FULL_RESULT' : undefined,
      note:
        missingCostCount > 0 || fallbackCostCount > 0
          ? 'بعض فواتير البيع القديمة لا تحتوي تكلفة مثبتة تاريخياً؛ تم استخدام تكلفة الثوب الحالية كحل مؤقت عند توفرها، أو بقيت التكلفة مفقودة.'
          : undefined,
    },
  });
}

export async function reportPurchasesSummary(companyId: string): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const b = await pool.query(
    `SELECT COUNT(*)::int AS batches,
            COALESCE(SUM(created_roll_count),0)::numeric AS rolls
     FROM purchase_import_batches WHERE company_id = $1 AND status = 'CONFIRMED'`,
    [companyId],
  );
  const fr = await pool.query(
    `SELECT COUNT(*)::int AS n, COALESCE(SUM(CASE WHEN entry_basis='WEIGHT' THEN 0 ELSE length_m END),0)::numeric AS m
     FROM fabric_rolls fr WHERE company_id = $1`,
    [companyId],
  );
  return buildReportPayload({
    key: 'pur_sum',
    title: 'ملخص المشتريات',
    subtitle: 'من دفعات استيراد Excel والأتواب',
    generatedAt: nowIso(),
    filtersApplied: {},
    columns: [textCol('k', 'المؤشر'), textCol('v', 'القيمة')],
    rows: [
      { k: 'دفعات استيراد مؤكدة', v: b.rows[0].batches },
      { k: 'أتواب مُنشأة من الاستيراد (مجموع سجل الدفعات)', v: String(b.rows[0].rolls) },
      { k: 'إجمالي أتواب في المخزون', v: fr.rows[0].n },
      { k: 'إجمالي أمتار مخزون', v: String(fr.rows[0].m) },
    ],
    meta: {},
  });
}

export async function reportPurchasesDetails(
  companyId: string,
  q: Record<string, string | undefined>,
): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const { page, pageSize, offset } = pageParams(q);
  const filters: string[] = [`pi.company_id = $1`, `pi.document_status = 'CONFIRMED'`];
  const params: unknown[] = [companyId];
  let p = 2;

  if (q.fromDate) {
    filters.push(`pi.invoice_date >= $${p++}::date`);
    params.push(q.fromDate);
  }
  if (q.toDate) {
    filters.push(`pi.invoice_date <= $${p++}::date`);
    params.push(q.toDate);
  }
  if (isUuidLike(q.warehouseId)) {
    filters.push(`COALESCE(pil.warehouse_id, pi.warehouse_id) = $${p++}::uuid`);
    params.push(q.warehouseId);
  }
  if (isUuidLike(q.supplierId)) {
    filters.push(`pi.supplier_id = $${p++}::uuid`);
    params.push(q.supplierId);
  }
  if (q.search?.trim()) {
    filters.push(`(pi.invoice_no ILIKE $${p} OR COALESCE(fi.name, pil.metadata->>'materialName', pil.description, '') ILIKE $${p} OR COALESCE(fi.internal_code, pil.metadata->>'designCode', '') ILIKE $${p} OR COALESCE(s.name, '') ILIKE $${p})`);
    params.push(`%${q.search.trim()}%`);
    p++;
  }
  const where = `${filters.join(' AND ')}${classFilterSql(q, 'COALESCE(pil.fabric_item_id, fi.id)')}`;

  const cnt = await pool.query<{ c: string }>(
    `SELECT COUNT(*)::int AS c
     FROM purchase_invoice_lines pil
     JOIN purchase_invoices pi ON pi.id = pil.invoice_id AND pi.company_id = pil.company_id
     LEFT JOIN fabric_items fi ON fi.id = pil.fabric_item_id AND fi.company_id = pil.company_id
     LEFT JOIN suppliers s ON s.id = pi.supplier_id AND s.company_id = pi.company_id
     WHERE ${where}`,
    params,
  );
  const data = await pool.query(
    `SELECT pi.invoice_date::date AS date,
            pi.invoice_no AS purchase_invoice_no,
            COALESCE(fi.internal_code, pil.metadata->>'designCode', '') AS internal_code,
            COALESCE(fi.name, pil.metadata->>'materialName', pil.description, '') AS item_name,
            pil.quantity::numeric AS length_m,
            pil.unit,
            pil.unit_cost::numeric AS unit_price,
            pil.line_total::numeric AS line_total,
            pi.currency_code,
            s.name AS supplier_name,
            w.name AS warehouse_name,
            COALESCE(pil.metadata->>'batchNo', pil.metadata->>'lotNo', '') AS batch_no
     FROM purchase_invoice_lines pil
     JOIN purchase_invoices pi ON pi.id = pil.invoice_id AND pi.company_id = pil.company_id
     LEFT JOIN fabric_items fi ON fi.id = pil.fabric_item_id AND fi.company_id = pil.company_id
     LEFT JOIN suppliers s ON s.id = pi.supplier_id AND s.company_id = pi.company_id
     LEFT JOIN warehouses w ON w.id = COALESCE(pil.warehouse_id, pi.warehouse_id) AND w.company_id = pi.company_id
     WHERE ${where}
     ORDER BY pi.invoice_date DESC, pi.invoice_no DESC
     LIMIT $${p} OFFSET $${p + 1}`,
    [...params, pageSize, offset],
  );
  return buildReportPayload({
    key: 'pur_det',
    title: 'المشتريات التفصيلية',
    generatedAt: nowIso(),
    filtersApplied: { page, pageSize, warehouseId: q.warehouseId ?? null, search: q.search ?? null },
    columns: [
      dateCol('date', 'التاريخ'),
      textCol('purchase_invoice_no', 'فاتورة شراء'),
      textCol('internal_code', 'كود الخامة'),
      textCol('item_name', 'الخامة'),
      numCol('length_m', 'الكمية المشتراة'),
      textCol('unit', 'الوحدة'),
      moneyCol('unit_price', 'سعر الوحدة'),
      moneyCol('line_total', 'الإجمالي'),
      textCol('currency_code', 'العملة'),
      textCol('supplier_name', 'المورد'),
      textCol('warehouse_name', 'المستودع'),
      textCol('batch_no', 'دفعة/لوط'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { page, pageSize, total: parseInt(cnt.rows[0].c, 10) },
  });
}

export async function reportPurchasesBySupplier(companyId: string, q: Record<string, string | undefined> = {}): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT COALESCE(s.name, '(بدون مورد)') AS supplier_name,
            COUNT(fr.id)::int AS rolls_count,
            COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN 0 ELSE fr.length_m END),0)::numeric AS total_m,
            COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN fr.length_m ELSE 0 END),0)::numeric AS total_kg
     FROM fabric_rolls fr
     LEFT JOIN suppliers s ON s.id = fr.supplier_id AND s.company_id = fr.company_id
     WHERE fr.company_id = $1${classFilterSql(q, 'fr.item_id')}
     GROUP BY s.name
     ORDER BY rolls_count DESC`,
    [companyId],
  );
  return buildReportPayload({
    key: 'pur_sup',
    title: 'المشتريات حسب المورد',
    generatedAt: nowIso(),
    filtersApplied: { season: q.season ?? null, patternId: q.patternId ?? null },
    columns: [
      textCol('supplier_name', 'المورد'),
      numCol('rolls_count', 'عدد الأتواب'),
      moneyCol('total_m', 'إجمالي أمتار (م)'),
      moneyCol('total_kg', 'كيلوغرامات (كغ)'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { total: data.rows.length },
  });
}

export async function reportPurchasesByItem(companyId: string, q: Record<string, string | undefined> = {}): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT fi.name AS item_name, COUNT(fr.id)::int AS rolls, COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN 0 ELSE fr.length_m END),0)::numeric AS total_m,
            COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN fr.length_m ELSE 0 END),0)::numeric AS total_kg
     FROM fabric_rolls fr
     JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
     WHERE fr.company_id = $1${classFilterSql(q, 'fr.item_id')}
     GROUP BY fi.name ORDER BY rolls DESC`,
    [companyId],
  );
  return buildReportPayload({
    key: 'pur_item',
    title: 'المشتريات حسب الصنف',
    generatedAt: nowIso(),
    filtersApplied: { season: q.season ?? null, patternId: q.patternId ?? null },
    columns: [
      textCol('item_name', 'الخامة'),
      numCol('rolls', 'أتواب'),
      moneyCol('total_m', 'أمتار (م)'),
      moneyCol('total_kg', 'كيلوغرامات (كغ)'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { total: data.rows.length },
  });
}

export async function reportPurchasesByBatch(companyId: string, q: Record<string, string | undefined> = {}): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT COALESCE(fr.batch_no, '(بدون دفعة)') AS batch_no,
            COUNT(*)::int AS rolls,
            COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN 0 ELSE fr.length_m END),0)::numeric AS total_m,
            COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN fr.length_m ELSE 0 END),0)::numeric AS total_kg
     FROM fabric_rolls fr
     WHERE fr.company_id = $1${classFilterSql(q, 'fr.item_id')}
     GROUP BY fr.batch_no
     ORDER BY rolls DESC`,
    [companyId],
  );
  return buildReportPayload({
    key: 'pur_batch',
    title: 'المشتريات حسب الدفعة / اللوط',
    generatedAt: nowIso(),
    filtersApplied: { season: q.season ?? null, patternId: q.patternId ?? null },
    columns: [
      textCol('batch_no', 'الدفعة'),
      numCol('rolls', 'أتواب'),
      moneyCol('total_m', 'أمتار (م)'),
      moneyCol('total_kg', 'كيلوغرامات (كغ)'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { total: data.rows.length },
  });
}

export async function reportPurchasesCostTrend(companyId: string): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT fr.created_at::date AS period,
            COALESCE(AVG(fr.unit_cost) FILTER (WHERE fr.unit_cost IS NOT NULL), 0)::numeric AS avg_unit_cost,
            COUNT(*)::int AS rolls
     FROM fabric_rolls fr WHERE fr.company_id = $1
     GROUP BY fr.created_at::date
     ORDER BY period DESC
     LIMIT 90`,
    [companyId],
  );
  const note =
    data.rows.length === 0
      ? 'لا توجد أتواب بتكلفة وحدة مسجّلة بعد.'
      : 'متوسط تكلفة الوحدة حيث متوفر فقط.';
  return buildReportPayload({
    key: 'pur_cost',
    title: 'اتجاه التكلفة (تقديري)',
    generatedAt: nowIso(),
    filtersApplied: {},
    columns: [
      dateCol('period', 'اليوم'),
      moneyCol('avg_unit_cost', 'متوسط تكلفة وحدة'),
      numCol('rolls', 'أتواب'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { note, dataCompleteness: data.rows.length ? 'PARTIAL' : 'EMPTY_REASON' },
  });
}

// ─── Inventory extended ───────────────────────────────────────────────────────

export async function reportInventoryBalances(companyId: string, q: Record<string, string | undefined> = {}): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT w.name AS warehouse, fi.name AS item_name,
            COALESCE(fc.name_ar, fc.name_tr, '') AS color_name, fr.status,
            COUNT(fr.id)::int AS rolls,
            COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN 0 ELSE fr.length_m END),0)::numeric AS total_m,
            COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN fr.length_m ELSE 0 END),0)::numeric AS total_kg
     FROM fabric_rolls fr
     JOIN warehouses w ON w.id = fr.warehouse_id
     JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
     LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
     WHERE fr.company_id = $1${classFilterSql(q, 'fr.item_id')}
     GROUP BY w.name, fi.name, fc.name_ar, fc.name_tr, fr.status
     ORDER BY w.name, fi.name`,
    [companyId],
  );
  return buildReportPayload({
    key: 'inv_balance',
    title: 'أرصدة المخزون',
    subtitle: 'تجميع حسب مستودع وخامة ولون وحالة',
    generatedAt: nowIso(),
    filtersApplied: { season: q.season ?? null, patternId: q.patternId ?? null },
    columns: [
      textCol('warehouse', 'المستودع'),
      textCol('item_name', 'الخامة'),
      textCol('color_name', 'اللون'),
      textCol('status', 'الحالة'),
      numCol('rolls', 'أتواب'),
      moneyCol('total_m', 'أمتار (م)'),
      moneyCol('total_kg', 'كيلوغرامات (كغ)'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { total: data.rows.length },
  });
}

export async function reportInventoryValuation(companyId: string, q: Record<string, string | undefined> = {}): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const params: unknown[] = [companyId];
  let conds = `fr.company_id = $1${classFilterSql(q, 'fr.item_id')} AND fr.status NOT IN ('SOLD', 'INACTIVE', 'DAMAGED') AND fr.length_m > 0`;
  if (q.warehouseId?.trim()) {
    params.push(q.warehouseId.trim());
    conds += ` AND fr.warehouse_id = $${params.length}`;
  }
  if (q.search?.trim()) {
    params.push(`%${q.search.trim()}%`);
    conds += ` AND (fi.name ILIKE $${params.length} OR fi.internal_code ILIKE $${params.length} OR COALESCE(fi.supplier_code,'') ILIKE $${params.length} OR fr.barcode ILIKE $${params.length})`;
  }
  const data = await pool.query(
    `SELECT fi.name AS item_name,
            COALESCE(NULLIF(UPPER(fr.currency_code), ''), 'USD') AS currency_code,
            COUNT(fr.id)::int AS rolls,
            COALESCE(SUM(fr.length_m * COALESCE(fr.unit_cost, 0)), 0)::numeric AS est_value,
            COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN 0 ELSE fr.length_m END),0)::numeric AS total_m,
            COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN fr.length_m ELSE COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg, 0) END),0)::numeric AS total_kg
     FROM fabric_rolls fr
     JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
     WHERE ${conds}
     GROUP BY fi.name, COALESCE(NULLIF(UPPER(fr.currency_code), ''), 'USD')
     ORDER BY currency_code ASC, est_value DESC`,
    params,
  );
  return buildReportPayload({
    key: 'inv_move_old',
    title: 'تقييم مخزون (تقديري)',
    subtitle: 'طول/وزن × تكلفة وحدة مفصول حسب كل عملة — لا جمع خام بين عملات مختلفة',
    generatedAt: nowIso(),
    filtersApplied: { season: q.season ?? null, patternId: q.patternId ?? null, warehouseId: q.warehouseId ?? null, search: q.search ?? null },
    columns: [
      textCol('item_name', 'الخامة'),
      textCol('currency_code', 'العملة'),
      numCol('rolls', 'أتواب'),
      moneyCol('total_m', 'أمتار (م)'),
      moneyCol('total_kg', 'الوزن الفعلي (كغ)'),
      moneyCol('est_value', 'قيمة تقديرية'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: {
      note: 'القيم مفصولة حسب عملة التكلفة لكل توب. القيمة غير متاحة للأتواب بدون تكلفة وحدة.',
      dataCompleteness: 'PARTIAL',
    },
  });
}

export async function reportInventoryByColor(companyId: string, q: Record<string, string | undefined> = {}): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT COALESCE(fc.name_ar, fc.name_tr, '(بدون لون)') AS color_name,
            COUNT(fr.id)::int AS rolls,
            COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN 0 ELSE fr.length_m END),0)::numeric AS total_m,
            COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN fr.length_m ELSE 0 END),0)::numeric AS total_kg
     FROM fabric_rolls fr
     LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
     WHERE fr.company_id = $1${classFilterSql(q, 'fr.item_id')}
       AND fr.status NOT IN ('SOLD', 'INACTIVE', 'DAMAGED')
       AND fr.length_m > 0
     GROUP BY fc.name_ar, fc.name_tr
     ORDER BY rolls DESC`,
    [companyId],
  );
  return buildReportPayload({
    key: 'inv_by_color',
    title: 'المخزون حسب اللون',
    generatedAt: nowIso(),
    filtersApplied: { season: q.season ?? null, patternId: q.patternId ?? null },
    columns: [
      textCol('color_name', 'اللون'),
      numCol('rolls', 'أتواب'),
      moneyCol('total_m', 'أمتار (م)'),
      moneyCol('total_kg', 'كيلوغرامات (كغ)'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { total: data.rows.length },
  });
}

export async function reportInventoryAging(companyId: string, q: Record<string, string | undefined> = {}): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT CASE
              WHEN fr.created_at >= now() - interval '30 days' THEN '0-30 يوم'
              WHEN fr.created_at >= now() - interval '60 days' THEN '31-60 يوم'
              WHEN fr.created_at >= now() - interval '90 days' THEN '61-90 يوم'
              ELSE 'أكثر من 90 يوم'
            END AS bucket,
            COUNT(*)::int AS rolls,
            COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN 0 ELSE fr.length_m END),0)::numeric AS total_m,
            COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN fr.length_m ELSE 0 END),0)::numeric AS total_kg
     FROM fabric_rolls fr
     WHERE fr.company_id = $1${classFilterSql(q, 'fr.item_id')}
       AND fr.status NOT IN ('SOLD', 'INACTIVE', 'DAMAGED')
       AND fr.length_m > 0
     GROUP BY 1 ORDER BY 1`,
    [companyId],
  );
  return buildReportPayload({
    key: 'inv_aging',
    title: 'أعمار المخزون',
    subtitle: 'حسب تاريخ إنشاء الثوب',
    generatedAt: nowIso(),
    filtersApplied: { season: q.season ?? null, patternId: q.patternId ?? null },
    columns: [
      textCol('bucket', 'الفترة'),
      numCol('rolls', 'أتواب'),
      moneyCol('total_m', 'أمتار (م)'),
      moneyCol('total_kg', 'كيلوغرامات (كغ)'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { total: data.rows.length },
  });
}

export async function reportInventorySlowMoving(
  companyId: string,
  q: Record<string, string | undefined>,
): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const days = Math.max(30, parseInt(q.daysInactive || '90', 10) || 90);
  const data = await pool.query(
    `SELECT fr.barcode, fi.name AS item_name, fr.created_at::date AS roll_created,
            COALESCE(MAX(im.created_at), fr.created_at) AS last_movement_at
     FROM fabric_rolls fr
     JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
     LEFT JOIN inventory_movements im ON im.roll_id = fr.id AND im.company_id = fr.company_id
     WHERE fr.company_id = $1
     GROUP BY fr.id, fr.barcode, fi.name, fr.created_at
     HAVING COALESCE(MAX(im.created_at), fr.created_at) < (CURRENT_TIMESTAMP - ($2::integer * INTERVAL '1 day'))
     ORDER BY last_movement_at ASC
     LIMIT 500`,
    [companyId, days],
  );
  return buildReportPayload({
    key: 'inv_slow',
    title: 'أصناف بطيئة الحركة',
    subtitle: `بدون حركة مخزون منذ أكثر من ${days} يوماً`,
    generatedAt: nowIso(),
    filtersApplied: { daysInactive: days },
    columns: [
      textCol('barcode', 'الباركود'),
      textCol('item_name', 'الخامة'),
      dateCol('roll_created', 'إنشاء الثوب'),
      dateCol('last_movement_at', 'آخر حركة'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: {
      note: data.rows.length === 0 ? 'جميع الأدوات لها حركة حديثة أو لا توجد بيانات كافية.' : undefined,
      total: data.rows.length,
    },
  });
}

export async function reportInventoryNegativeStock(companyId: string): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT fr.barcode, fr.length_m, fr.actual_weight_kg,
            CASE WHEN fr.length_m < 0 THEN 'طول سالب' WHEN fr.actual_weight_kg < 0 THEN 'وزن سالب' ELSE 'سليم' END AS anomaly
     FROM fabric_rolls fr
     WHERE fr.company_id = $1 AND (fr.length_m < 0 OR fr.actual_weight_kg < 0)`,
    [companyId],
  );
  return buildReportPayload({
    key: 'inv_negative',
    title: 'رصد شذوذ سالب (طول/وزن)',
    subtitle: 'الأدواب لا تدعم مخزوناً سالباً منطقياً — كشف أخطاء إدخال',
    generatedAt: nowIso(),
    filtersApplied: {},
    columns: [
      textCol('barcode', 'الباركود'),
      moneyCol('length_m', 'طول'),
      moneyCol('actual_weight_kg', 'وزن'),
      textCol('anomaly', 'ملاحظة'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: {
      note:
        data.rows.length === 0
          ? 'لا توجد قيم سالبة في الأطوال أو الأوزان.'
          : undefined,
      total: data.rows.length,
    },
  });
}

export async function reportInventoryRollLevel(
  companyId: string,
  q: Record<string, string | undefined>,
): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const { page, pageSize, offset } = pageParams(q);
  const cnt = await pool.query<{ c: string }>(
    `SELECT COUNT(*)::int AS c FROM fabric_rolls fr WHERE fr.company_id = $1${classFilterSql(q, 'fr.item_id')}`,
    [companyId],
  );
  const data = await pool.query(
    `SELECT fr.barcode,
            fi.name AS item_name,
            ${itemCodeDisplaySql('fi')} AS internal_code,
            COALESCE(fc.name_ar, fc.name_tr, '') AS color_name,
            fc.color_code,
            fr.length_m,
            COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg, 0)::numeric AS weight_kg,
            w.name AS warehouse_name
     FROM fabric_rolls fr
     JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
     LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
     JOIN warehouses w ON w.id = fr.warehouse_id
     WHERE fr.company_id = $1${classFilterSql(q, 'fr.item_id')}
     ORDER BY fr.created_at DESC, fr.id
     LIMIT $2 OFFSET $3`,
    [companyId, pageSize, offset],
  );
  return buildReportPayload({
    key: 'tx1',
    title: 'المخزون على مستوى الطاقة / الثوب',
    generatedAt: nowIso(),
    filtersApplied: { page, pageSize },
    columns: [
      textCol('barcode', 'الباركود'),
      textCol('item_name', 'اسم خامة'),
      textCol('internal_code', 'كود خامة'),
      textCol('color_name', 'اللون'),
      textCol('color_code', 'كود اللون'),
      numCol('length_m', 'الطول'),
      numCol('weight_kg', 'وزن KG'),
      textCol('warehouse_name', 'المستودع'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { page, pageSize, total: parseInt(cnt.rows[0].c, 10) },
  });
}

export async function reportInventoryBatchTracking(companyId: string): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT b.id::text AS batch_id,
            b.file_name,
            b.status,
            b.created_at::date AS created,
            b.row_count::int AS rows_in_file,
            b.created_roll_count::int AS rolls_created
     FROM purchase_import_batches b
     WHERE b.company_id = $1
     ORDER BY b.created_at DESC
     LIMIT 200`,
    [companyId],
  );
  return buildReportPayload({
    key: 'inv_batch_tr',
    title: 'تتبع الدفعات وتواريخها',
    subtitle: 'دفعات استيراد Excel ومخرجاتها المسجّلة',
    generatedAt: nowIso(),
    filtersApplied: {},
    columns: [
      textCol('batch_id', 'معرف دفعة'),
      textCol('file_name', 'ملف'),
      textCol('status', 'حالة'),
      dateCol('created', 'تاريخ'),
      numCol('rows_in_file', 'صفوف الملف'),
      numCol('rolls_created', 'أدواب مُنشأة'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { total: data.rows.length },
  });
}

export async function reportInventoryFabricTypes(companyId: string): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT COALESCE(fc.name, '(بدون فئة)') AS category_name,
            COUNT(DISTINCT fi.id)::int AS items,
            COUNT(fr.id)::int AS rolls
     FROM fabric_items fi
     LEFT JOIN fabric_categories fc ON fc.id = fi.category_id AND fc.company_id = fi.company_id
     LEFT JOIN fabric_rolls fr ON fr.item_id = fi.id AND fr.company_id = fi.company_id
     WHERE fi.company_id = $1
     GROUP BY fc.id, fc.name
     ORDER BY rolls DESC`,
    [companyId],
  );
  return buildReportPayload({
    key: 'inv_fabric_types',
    title: 'أنواع الأقمشة (فئات)',
    generatedAt: nowIso(),
    filtersApplied: {},
    columns: [
      textCol('category_name', 'الفئة'),
      numCol('items', 'خامات'),
      numCol('rolls', 'أدواب'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { total: data.rows.length },
  });
}

export async function reportInventoryWasteAnalysis(companyId: string): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT wr.waste_no, wr.waste_date::text AS waste_date,
            wr.waste_type,
            COALESCE(SUM(wl.waste_length_m), 0)::numeric AS waste_length_m
     FROM inventory_waste_records wr
     LEFT JOIN inventory_waste_lines wl ON wl.waste_id = wr.id AND wl.company_id = wr.company_id
     WHERE wr.company_id = $1 AND wr.status = 'CONFIRMED'
     GROUP BY wr.id, wr.waste_no, wr.waste_date, wr.waste_type
     ORDER BY wr.waste_date DESC
     LIMIT 500`,
    [companyId],
  );
  const dmg = await pool.query(
    `SELECT COUNT(*)::int AS n FROM inventory_movements im
     WHERE im.company_id = $1 AND im.movement_type = 'DAMAGE'`,
    [companyId],
  );
  return buildReportPayload({
    key: 'inv_waste',
    title: 'ملخص سجلات التوالف',
    subtitle: 'سجلات WST المؤكدة — للتفاصيل على مستوى الثوب استخدم «كشف الهالك»',
    generatedAt: nowIso(),
    filtersApplied: {},
    columns: [
      textCol('waste_no', 'رقم السجل'),
      textCol('waste_date', 'تاريخ'),
      textCol('waste_type', 'نوع'),
      moneyCol('waste_length_m', 'هدر أمتار'),
    ],
    rows: data.rows as Record<string, unknown>[],
    summaryCards: [{ label: 'حركات DAMAGE', value: dmg.rows[0].n }],
    meta: { total: data.rows.length },
  });
}

const WASTE_TYPE_LABELS: Record<string, string> = {
  DAMAGE: 'تلف',
  SHORTAGE: 'نقص',
  CUTTING_WASTE: 'هدر قص',
  QUALITY_REJECT: 'رفض جودة',
  LOST: 'مفقود',
  OTHER: 'أخرى',
};

/** كشف الهالك — أثواب إهلاك كامل (خارج المخزون التشغيلي) */
export async function reportInventoryDamagedStock(
  companyId: string,
  q: Record<string, string | undefined>,
): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const search = q.search?.trim();
  const warehouseId = q.warehouseId?.trim();
  const dateFrom = q.dateFrom?.trim();
  const dateTo = q.dateTo?.trim();

  const conditions = [`fr.company_id = $1`, `fr.status = 'DAMAGED'`];
  const params: unknown[] = [companyId];
  let p = 2;

  if (search) {
    conditions.push(
      `(fr.barcode ILIKE $${p} OR fi.name ILIKE $${p} OR COALESCE(wr.waste_no,'') ILIKE $${p} OR COALESCE(wr.reason,'') ILIKE $${p})`,
    );
    params.push(`%${search}%`);
    p++;
  }
  if (warehouseId) {
    conditions.push(`fr.warehouse_id = $${p}`);
    params.push(warehouseId);
    p++;
  }
  if (dateFrom) {
    conditions.push(`wr.waste_date >= $${p}::date`);
    params.push(dateFrom);
    p++;
  }
  if (dateTo) {
    conditions.push(`wr.waste_date <= $${p}::date`);
    params.push(dateTo);
    p++;
  }

  const where = conditions.join(' AND ');

  const data = await pool.query(
    `SELECT fr.barcode,
            COALESCE(fr.roll_no, '') AS roll_no,
            fi.name AS item_name,
            COALESCE(fc.name_ar, fc.name_tr, '') AS color_name,
            COALESCE(w.name, '') AS warehouse_name,
            COALESCE(wr.waste_no, '') AS waste_no,
            COALESCE(wr.waste_date::text, '') AS waste_date,
            COALESCE(wr.waste_type, '') AS waste_type,
            COALESCE(wr.reason, '') AS reason,
            COALESCE(wl.waste_length_m, im_waste.wasted_m, 0)::numeric AS wasted_length_m,
            COALESCE(wr.confirmed_at::text, fr.updated_at::text, '') AS confirmed_at
     FROM fabric_rolls fr
     JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
     LEFT JOIN fabric_colors fc ON fc.id = fr.color_id
     LEFT JOIN warehouses w ON w.id = fr.warehouse_id AND w.company_id = fr.company_id
     LEFT JOIN LATERAL (
       SELECT wl2.waste_length_m, wl2.waste_id
       FROM inventory_waste_lines wl2
       JOIN inventory_waste_records wr2 ON wr2.id = wl2.waste_id AND wr2.company_id = wl2.company_id
       WHERE wl2.fabric_roll_id = fr.id AND wl2.company_id = fr.company_id AND wr2.status = 'CONFIRMED'
       ORDER BY wr2.confirmed_at DESC NULLS LAST, wr2.waste_date DESC
       LIMIT 1
     ) wl ON true
     LEFT JOIN inventory_waste_records wr ON wr.id = wl.waste_id AND wr.company_id = fr.company_id
     LEFT JOIN LATERAL (
       SELECT ABS(COALESCE(SUM(im.length_delta_m), 0))::numeric AS wasted_m
       FROM inventory_movements im
       WHERE im.roll_id = fr.id AND im.company_id = fr.company_id
         AND im.movement_type = 'DAMAGE'
         AND im.reference_type = 'INVENTORY_WASTE'
     ) im_waste ON true
     WHERE ${where}
     ORDER BY wr.confirmed_at DESC NULLS LAST, fr.updated_at DESC
     LIMIT 2000`,
    params,
  );

  const rows: Record<string, unknown>[] = (data.rows as Record<string, unknown>[]).map((row) => ({
    ...row,
    waste_type: WASTE_TYPE_LABELS[String(row.waste_type ?? '')] ?? row.waste_type,
  }));

  const totalWastedM = rows.reduce((sum, r) => sum + (parseFloat(String(r.wasted_length_m ?? 0)) || 0), 0);

  return buildReportPayload({
    key: 'inv_damaged',
    title: 'كشف الهالك (أثواب تالفة)',
    subtitle: 'أثواب إهلاك كامل — مستبعدة من المخزون التشغيلي والجرد',
    generatedAt: nowIso(),
    filtersApplied: {
      search: search || null,
      warehouseId: warehouseId || null,
      dateFrom: dateFrom || null,
      dateTo: dateTo || null,
    },
    columns: [
      textCol('waste_no', 'رقم التوالف'),
      textCol('waste_date', 'تاريخ'),
      textCol('waste_type', 'نوع'),
      textCol('barcode', 'الباركود'),
      textCol('item_name', 'الخامة'),
      textCol('color_name', 'اللون'),
      textCol('warehouse_name', 'المستودع'),
      moneyCol('wasted_length_m', 'أمتار مهلك'),
      textCol('reason', 'السبب'),
      textCol('confirmed_at', 'تاريخ التأكيد'),
    ],
    rows,
    summaryCards: [
      { label: 'عدد الأثواب التالفة', value: rows.length },
      { label: 'إجمالي الأمتار المهلكة', value: totalWastedM.toFixed(2) },
    ],
    meta: { total: rows.length },
  });
}

export async function reportInventoryCuttingEfficiency(
  companyId: string,
  q: Record<string, string | undefined> = {},
): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT
       'SALE_CUT' AS source_type,
       frc.sales_invoice_no AS job,
       frc.created_at::date AS cut_date,
       frc.original_barcode,
       frc.cut_barcode,
       CASE
         WHEN frc.pricing_status = 'CANCELLED' THEN 'قص ملغى (القطعة رجعت للمخزون)'
         WHEN si.document_status = 'VOIDED' AND cp.status = 'AVAILABLE' AND COALESCE(cp.length_m, 0) > 0.0001 THEN 'فاتورة ملغاة (القطعة بالمخزون)'
         WHEN si.document_status = 'VOIDED' THEN 'فاتورة ملغاة'
         WHEN COALESCE((
           SELECT SUM(CASE WHEN ril.unit = 'yard' THEN ril.quantity * 0.9144 ELSE ril.quantity END)
             FROM return_invoice_lines ril
             JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id
            WHERE ril.company_id = frc.company_id
              AND ri.status = 'CONFIRMED'
              AND frc.sales_invoice_id IS NOT NULL
              AND ri.original_sales_invoice_id = frc.sales_invoice_id
              AND ril.fabric_roll_id = frc.cut_piece_roll_id
         ), 0) >= frc.cut_length_m - 0.0001 AND frc.cut_length_m > 0.0001 THEN 'مرتجع بالكامل'
         WHEN COALESCE((
           SELECT SUM(CASE WHEN ril.unit = 'yard' THEN ril.quantity * 0.9144 ELSE ril.quantity END)
             FROM return_invoice_lines ril
             JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id
            WHERE ril.company_id = frc.company_id
              AND ri.status = 'CONFIRMED'
              AND frc.sales_invoice_id IS NOT NULL
              AND ri.original_sales_invoice_id = frc.sales_invoice_id
              AND ril.fabric_roll_id = frc.cut_piece_roll_id
         ), 0) > 0.0001 THEN 'مرتجع جزئي'
         WHEN frc.pricing_status = 'PENDING' THEN 'بانتظار التسعير'
         ELSE 'مباع'
       END AS cut_status,
       CASE WHEN fr.entry_basis = 'WEIGHT' THEN 'كغ' ELSE 'م' END AS unit_label,
       frc.original_length_before_m::numeric AS length_before_m,
       frc.cut_length_m::numeric AS cut_length_m,
       frc.original_length_after_m::numeric AS remaining_length_m,
       CASE WHEN frc.original_length_before_m > 0
         THEN ROUND(((frc.cut_length_m + frc.original_length_after_m) / frc.original_length_before_m) * 100, 2)
         ELSE 0
       END::numeric AS yield_pct
     FROM fabric_roll_cuts frc
     LEFT JOIN sales_invoices si ON si.id = frc.sales_invoice_id AND si.company_id = frc.company_id
     LEFT JOIN fabric_rolls fr ON fr.id = frc.original_roll_id AND fr.company_id = frc.company_id
     LEFT JOIN fabric_rolls cp ON cp.id = frc.cut_piece_roll_id AND cp.company_id = frc.company_id
     WHERE frc.company_id = $1
     UNION ALL
     SELECT
       'STOCK_CUT' AS source_type,
       scd.dispatch_no AS job,
       scd.movement_date::date AS cut_date,
       scl.original_barcode,
       NULL::text AS cut_barcode,
       'مؤكد'::text AS cut_status,
       CASE WHEN MAX(fr2.entry_basis) = 'WEIGHT' THEN 'كغ' ELSE 'م' END AS unit_label,
       scl.length_before_m::numeric AS length_before_m,
       SUM(CASE WHEN NOT scl.is_original THEN scl.length_after_m ELSE 0 END)::numeric AS cut_length_m,
       SUM(CASE WHEN scl.is_original THEN scl.length_after_m ELSE 0 END)::numeric AS remaining_length_m,
       CASE WHEN scl.length_before_m > 0
         THEN ROUND((SUM(scl.length_after_m) / scl.length_before_m) * 100, 2)
         ELSE 0
       END::numeric AS yield_pct
     FROM stock_cut_lines scl
     JOIN stock_cut_dispatches scd ON scd.id = scl.dispatch_id AND scd.company_id = scl.company_id
     LEFT JOIN fabric_rolls fr2 ON fr2.id = scl.original_roll_id AND fr2.company_id = scl.company_id
     WHERE scl.company_id = $1 AND scd.status = 'CONFIRMED'
     GROUP BY scd.dispatch_no, scd.movement_date, scl.original_barcode, scl.length_before_m
     ORDER BY cut_date DESC, job DESC
     LIMIT 200`,
    [companyId],
  );
  const columns = [
    textCol('source_type', 'نوع القص'),
    textCol('job', 'عملية'),
    dateCol('cut_date', 'التاريخ'),
    textCol('original_barcode', 'الباركود الأصلي'),
    textCol('cut_barcode', 'باركود القطعة'),
    textCol('cut_status', 'حالة القص'),
    textCol('unit_label', 'الوحدة'),
    numCol('length_before_m', 'الكمية قبل'),
    numCol('cut_length_m', 'المقصوص'),
    numCol('remaining_length_m', 'المتبقي'),
    numCol('yield_pct', 'نسبة الاستغلال %'),
  ];
  if (data.rows.length === 0) {
    return emptyReport({
      key: 'inv_cut',
      title: 'كفاءة القص',
      columns,
      metaNote: 'لا توجد عمليات قص مسجلة بعد.',
      dataCompleteness: 'EMPTY_REASON',
    });
  }
  const localizedRows = (data.rows as Record<string, unknown>[]).map((r) => ({
    ...r,
    source_type: r.source_type === 'SALE_CUT' ? 'قص بيع' : r.source_type === 'STOCK_CUT' ? 'قص مخزني' : r.source_type,
  }));
  return buildReportPayload({
    key: 'inv_cut',
    title: 'كفاءة القص',
    generatedAt: nowIso(),
    filtersApplied: { fromDate: q.fromDate ?? null, toDate: q.toDate ?? null },
    columns,
    rows: localizedRows,
    meta: { page: 1, pageSize: localizedRows.length, total: localizedRows.length },
  });
}

export async function reportInventoryRemainingLengths(companyId: string, q: Record<string, string | undefined> = {}): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT
       fi.name AS item_name,
       ${itemCodeDisplaySql('fi')} AS internal_code,
       COUNT(fr.id)::int AS rolls_count,
       COALESCE(SUM(CASE WHEN fr.entry_basis='WEIGHT' THEN 0 ELSE fr.length_m END), 0)::numeric AS remaining_m,
       COALESCE(SUM(COALESCE(fr.actual_weight_kg, fr.calculated_weight_kg, 0)), 0)::numeric AS remaining_weight_kg
     FROM fabric_rolls fr
     JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
     WHERE fr.company_id = $1${classFilterSql(q, 'fr.item_id')} AND fr.status NOT IN ('SOLD','INACTIVE','DAMAGED') AND fr.length_m > 0
     GROUP BY fi.id, fi.name, fi.internal_code
     ORDER BY remaining_m DESC, fi.name
     LIMIT 1000`,
    [companyId],
  );
  const rows = data.rows as Record<string, unknown>[];
  const toNum = (v: unknown) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  };
  const totalRolls = rows.reduce((sum, row) => sum + toNum(row.rolls_count), 0);
  const totalRemaining = rows.reduce((sum, row) => sum + toNum(row.remaining_m), 0);
  const totalWeight = rows.reduce((sum, row) => sum + toNum(row.remaining_weight_kg), 0);
  return buildReportPayload({
    key: 'inv_rem_len',
    title: 'الأطوال المتبقية حسب الخامة',
    subtitle: 'مجموع أطوال الكميات المتبقية لكل خامة غير مباعة',
    generatedAt: nowIso(),
    filtersApplied: { season: q.season ?? null, patternId: q.patternId ?? null },
    columns: [
      textCol('item_name', 'الخامة'),
      textCol('internal_code', 'كود الخامة'),
      numCol('rolls_count', 'عدد الأتواب'),
      moneyCol('remaining_m', 'إجمالي المتبقي م'),
      moneyCol('remaining_weight_kg', 'إجمالي الوزن KG'),
    ],
    rows,
    summaryCards: [
      { label: 'عدد الخامات', value: String(rows.length) },
      { label: 'عدد الأتواب المتبقية', value: String(totalRolls) },
      { label: 'إجمالي الأطوال المتبقية', value: totalRemaining.toFixed(2) },
      { label: 'إجمالي الأوزان المتبقية', value: totalWeight.toFixed(2) },
    ],
    meta: { total: rows.length },
  });
}

// ─── Customers / suppliers ───────────────────────────────────────────────────

export async function reportCustomersActivity(
  companyId: string,
  q: Record<string, string | undefined>,
): Promise<UnifiedReportPayload> {
  const qq = { ...q, partyType: 'CUSTOMER' };
  const r = await reportPartyActivity(companyId, qq);
  return {
    ...r,
    key: 'cust_act',
    title: 'نشاط العملاء',
    subtitle: 'من سجل أنشطة الأطراف — عملاء فقط',
  };
}

export async function reportCustomersStatement(
  companyId: string,
  q: Record<string, string | undefined>,
): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const { page, pageSize, offset } = pageParams(q);
  const dateFrom = q.dateFrom?.trim();
  const dateTo = q.dateTo?.trim();
  const params: unknown[] = [companyId];
  let p = 2;
  let wc = `v.company_id = $1 AND v.party_type = 'CUSTOMER'`;
  if (dateFrom) {
    wc += ` AND v.voucher_date >= $${p}::date`;
    params.push(dateFrom);
    p++;
  }
  if (dateTo) {
    wc += ` AND v.voucher_date <= $${p}::date`;
    params.push(dateTo);
    p++;
  }
  const cnt = await pool.query<{ c: string }>(`SELECT COUNT(*)::int AS c FROM vouchers v WHERE ${wc}`, params);
  const data = await pool.query(
    `SELECT v.voucher_date::text AS dt, v.voucher_no, v.voucher_type, v.amount, v.currency_code,
            v.status, v.party_name, COALESCE(v.description,'') AS description
     FROM vouchers v WHERE ${wc}
     ORDER BY v.voucher_date DESC, v.id LIMIT $${p} OFFSET $${p + 1}`,
    [...params, pageSize, offset],
  );
  return buildReportPayload({
    key: 'c1',
    title: 'كشف حساب عميل (سندات)',
    subtitle: 'سندات مرتبطة بعملاء فقط — ليس دفتر ذمة كامل',
    generatedAt: nowIso(),
    filtersApplied: { dateFrom: dateFrom || null, dateTo: dateTo || null, page, pageSize },
    columns: [
      dateCol('dt', 'التاريخ'),
      textCol('voucher_no', 'رقم'),
      textCol('voucher_type', 'نوع'),
      moneyCol('amount', 'مبلغ'),
      textCol('currency_code', 'عملة'),
      textCol('status', 'حالة'),
      textCol('party_name', 'العميل'),
      textCol('description', 'البيان'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { page, pageSize, total: parseInt(cnt.rows[0].c, 10) },
  });
}

export async function reportCustomersAging(): Promise<UnifiedReportPayload> {
  return emptyReport({
    key: 'c2',
    title: 'أعمار ديون العملاء',
    columns: [textCol('bucket', 'فترة'), moneyCol('amount', 'مبلغ')],
    metaNote: 'يتطلب فواتير ذمم بتواريخ استحقاق.',
    dataCompleteness: 'EMPTY_REASON',
  });
}

export async function reportCustomersByStatus(companyId: string): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT CASE WHEN is_active THEN 'نشط' ELSE 'غير نشط' END AS status_label, COUNT(*)::int AS n
     FROM customers WHERE company_id = $1 GROUP BY is_active`,
    [companyId],
  );
  return buildReportPayload({
    key: 'c_status',
    title: 'العملاء حسب الحالة',
    generatedAt: nowIso(),
    filtersApplied: {},
    columns: [
      textCol('status_label', 'الحالة'),
      numCol('n', 'العدد'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { total: data.rows.length },
  });
}

export async function reportCustomersSummary(companyId: string): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const c = await pool.query(
    `SELECT COUNT(*)::int AS n FROM customers WHERE company_id = $1`,
    [companyId],
  );
  const v = await pool.query(
    `SELECT COALESCE(SUM(amount),0)::numeric AS t FROM vouchers WHERE company_id = $1 AND party_type='CUSTOMER' AND status='CONFIRMED'`,
    [companyId],
  );
  return buildReportPayload({
    key: 'c_sum',
    title: 'ملخص تعاملات العملاء',
    generatedAt: nowIso(),
    filtersApplied: {},
    columns: [textCol('k', 'المؤشر'), textCol('v', 'القيمة')],
    rows: [
      { k: 'عدد العملاء', v: c.rows[0].n },
      { k: 'مجموع سندات مؤكدة (عملاء)', v: String(v.rows[0].t) },
    ],
    meta: {},
  });
}

export async function reportSuppliersActivity(
  companyId: string,
  q: Record<string, string | undefined>,
): Promise<UnifiedReportPayload> {
  const r = await reportPartyActivity(companyId, { ...q, partyType: 'SUPPLIER' });
  return { ...r, key: 'sup_act', title: 'نشاط الموردين', subtitle: 'موردون فقط' };
}

export async function reportSuppliersStatement(
  companyId: string,
  q: Record<string, string | undefined>,
): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const { page, pageSize, offset } = pageParams(q);
  const dateFrom = q.dateFrom?.trim();
  const dateTo = q.dateTo?.trim();
  const params: unknown[] = [companyId];
  let p = 2;
  let wc = `v.company_id = $1 AND v.party_type = 'SUPPLIER'`;
  if (dateFrom) {
    wc += ` AND v.voucher_date >= $${p}::date`;
    params.push(dateFrom);
    p++;
  }
  if (dateTo) {
    wc += ` AND v.voucher_date <= $${p}::date`;
    params.push(dateTo);
    p++;
  }
  const cnt = await pool.query<{ c: string }>(`SELECT COUNT(*)::int AS c FROM vouchers v WHERE ${wc}`, params);
  const data = await pool.query(
    `SELECT v.voucher_date::text AS dt, v.voucher_no, v.voucher_type, v.amount, v.currency_code,
            v.status, v.party_name, COALESCE(v.description,'') AS description
     FROM vouchers v WHERE ${wc}
     ORDER BY v.voucher_date DESC, v.id LIMIT $${p} OFFSET $${p + 1}`,
    [...params, pageSize, offset],
  );
  return buildReportPayload({
    key: 's1',
    title: 'كشف حساب مورد (سندات)',
    subtitle: 'سندات مرتبطة بموردين فقط',
    generatedAt: nowIso(),
    filtersApplied: { dateFrom: dateFrom || null, dateTo: dateTo || null, page, pageSize },
    columns: [
      dateCol('dt', 'التاريخ'),
      textCol('voucher_no', 'رقم'),
      textCol('voucher_type', 'نوع'),
      moneyCol('amount', 'مبلغ'),
      textCol('currency_code', 'عملة'),
      textCol('status', 'حالة'),
      textCol('party_name', 'المورد'),
      textCol('description', 'البيان'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { page, pageSize, total: parseInt(cnt.rows[0].c, 10) },
  });
}

export async function reportSuppliersAging(): Promise<UnifiedReportPayload> {
  return emptyReport({
    key: 's2',
    title: 'أعمار ذمم الموردين',
    columns: [textCol('bucket', 'فترة'), moneyCol('amount', 'مبلغ')],
    metaNote: 'يتطلب مستحقات موردين بتواريخ استحقاق.',
    dataCompleteness: 'EMPTY_REASON',
  });
}

export async function reportSuppliersByStatus(companyId: string): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT CASE WHEN is_active THEN 'نشط' ELSE 'غير نشط' END AS status_label, COUNT(*)::int AS n
     FROM suppliers WHERE company_id = $1 GROUP BY is_active`,
    [companyId],
  );
  return buildReportPayload({
    key: 'sup_status',
    title: 'الموردون حسب الحالة',
    generatedAt: nowIso(),
    filtersApplied: {},
    columns: [
      textCol('status_label', 'الحالة'),
      numCol('n', 'العدد'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { total: data.rows.length },
  });
}

export async function reportSuppliersSummary(companyId: string): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const c = await pool.query(
    `SELECT COUNT(*)::int AS n FROM suppliers WHERE company_id = $1`,
    [companyId],
  );
  const v = await pool.query(
    `SELECT COALESCE(SUM(amount),0)::numeric AS t FROM vouchers WHERE company_id = $1 AND party_type='SUPPLIER' AND status='CONFIRMED'`,
    [companyId],
  );
  return buildReportPayload({
    key: 'sup_sum',
    title: 'ملخص تعاملات الموردين',
    generatedAt: nowIso(),
    filtersApplied: {},
    columns: [textCol('k', 'المؤشر'), textCol('v', 'القيمة')],
    rows: [
      { k: 'عدد الموردين', v: c.rows[0].n },
      { k: 'مجموع سندات مؤكدة (موردين)', v: String(v.rows[0].t) },
    ],
    meta: {},
  });
}

// ─── Payroll ──────────────────────────────────────────────────────────────────

export async function reportPayrollEmployees(companyId: string): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT employee_code, full_name, job_title, department, base_salary, currency_code, is_active
     FROM payroll_employees WHERE company_id = $1 ORDER BY full_name`,
    [companyId],
  );
  return buildReportPayload({
    key: 'pay_emp',
    title: 'قائمة الموظفين',
    generatedAt: nowIso(),
    filtersApplied: {},
    columns: [
      textCol('employee_code', 'الرمز'),
      textCol('full_name', 'الاسم'),
      textCol('job_title', 'المسمى'),
      textCol('department', 'قسم'),
      moneyCol('base_salary', 'راتب أساس'),
      textCol('currency_code', 'عملة'),
      textCol('is_active', 'نشط'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { total: data.rows.length },
  });
}

export async function reportPayrollRunsList(companyId: string): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT payroll_no, period_month, period_year, status, total_net, currency_code, created_at
     FROM payroll_runs WHERE company_id = $1 ORDER BY period_year DESC, period_month DESC`,
    [companyId],
  );
  return buildReportPayload({
    key: 'pay_runs',
    title: 'مسيرات الرواتب',
    generatedAt: nowIso(),
    filtersApplied: {},
    columns: [
      textCol('payroll_no', 'رقم المسير'),
      numCol('period_month', 'شهر'),
      numCol('period_year', 'سنة'),
      textCol('status', 'حالة'),
      moneyCol('total_net', 'صافي'),
      textCol('currency_code', 'عملة'),
      dateCol('created_at', 'تاريخ'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { total: data.rows.length },
  });
}

export async function reportPayrollMonthlySummary(companyId: string): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT period_year, period_month,
            COUNT(*)::int AS runs,
            COALESCE(SUM(total_net) FILTER (WHERE status IN ('CONFIRMED','PAID')),0)::numeric AS net_paid
     FROM payroll_runs
     WHERE company_id = $1
     GROUP BY period_year, period_month
     ORDER BY period_year DESC, period_month DESC`,
    [companyId],
  );
  return buildReportPayload({
    key: 'pay_month',
    title: 'ملخص رواتب شهري',
    generatedAt: nowIso(),
    filtersApplied: {},
    columns: [
      numCol('period_year', 'سنة'),
      numCol('period_month', 'شهر'),
      numCol('runs', 'مسيرات'),
      moneyCol('net_paid', 'صافي مسيرات'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { total: data.rows.length },
  });
}

// ─── Printing ─────────────────────────────────────────────────────────────────

export async function reportPrintingPrintedLabels(
  companyId: string,
  q: Record<string, string | undefined>,
): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const { page, pageSize, offset } = pageParams(q);
  const cnt = await pool.query<{ c: string }>(
    `SELECT COUNT(*)::int AS c FROM printed_labels WHERE company_id = $1`,
    [companyId],
  );
  const data = await pool.query(
    `SELECT pl.barcode, pl.print_count, pl.last_printed_at, pl.print_job_id::text AS job_id
     FROM printed_labels pl
     WHERE pl.company_id = $1
     ORDER BY pl.last_printed_at DESC
     LIMIT $2 OFFSET $3`,
    [companyId, pageSize, offset],
  );
  return buildReportPayload({
    key: 'print_labels',
    title: 'اللصاقات المطبوعة',
    generatedAt: nowIso(),
    filtersApplied: { page, pageSize },
    columns: [
      textCol('barcode', 'الباركود'),
      numCol('print_count', 'مرات الطباعة'),
      dateCol('last_printed_at', 'آخر طباعة'),
      textCol('job_id', 'مهمة'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: { page, pageSize, total: parseInt(cnt.rows[0].c, 10) },
  });
}

export async function reportPrintingUnprintedRolls(companyId: string): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const data = await pool.query(
    `SELECT fr.barcode, fi.name AS item_name, fr.created_at::date AS created
     FROM fabric_rolls fr
     JOIN fabric_items fi ON fi.id = fr.item_id AND fi.company_id = fr.company_id
     WHERE fr.company_id = $1
       AND NOT EXISTS (SELECT 1 FROM printed_labels pl WHERE pl.roll_id = fr.id AND pl.company_id = fr.company_id)
     ORDER BY fr.created_at DESC
     LIMIT 500`,
    [companyId],
  );
  return buildReportPayload({
    key: 'print_unprinted',
    title: 'أدواب بدون لصاقة مطبوعة',
    subtitle: 'بدون سجل في printed_labels',
    generatedAt: nowIso(),
    filtersApplied: {},
    columns: [
      textCol('barcode', 'الباركود'),
      textCol('item_name', 'الخامة'),
      dateCol('created', 'تاريخ الإدخال'),
    ],
    rows: data.rows as Record<string, unknown>[],
    meta: {
      note:
        data.rows.length === 0
          ? 'جميع الأدواب المحددة لديها طباعة مسجلة أو لا توجد أدواب.'
          : undefined,
      total: data.rows.length,
    },
  });
}

/**
 * المبيعات والمرتجعات وصافي المبيعات حسب الموسم ونمط القماش (داخلي): لكل (موسم، نمط، عملة) المبالغ بالعملة الأصلية بلا جمع عملات،
 * وكميات الأمتار والياردات والكيلوغرامات منفصلة. الفلاتر: fromDate/toDate/season/patternId، وتؤثر على الإجماليات من الخادم.
 */
export async function reportSalesByClassification(
  companyId: string,
  q: Record<string, string | undefined> = {},
): Promise<UnifiedReportPayload> {
  const pool = getPool();
  const params: unknown[] = [companyId];
  const sF = [`si.company_id = $1`, `si.document_status = 'CONFIRMED'`];
  const rF = [`ri.company_id = $1`, `ri.return_type = 'SALES_RETURN'`, `ri.status = 'CONFIRMED'`];
  const from = q.fromDate ?? q.dateFrom;
  const to = q.toDate ?? q.dateTo;
  if (from) { params.push(from); sF.push(`si.invoice_date >= $${params.length}::date`); rF.push(`ri.return_date >= $${params.length}::date`); }
  if (to) { params.push(to); sF.push(`si.invoice_date <= $${params.length}::date`); rF.push(`ri.return_date <= $${params.length}::date`); }
  const sItem = 'COALESCE(sil.fabric_item_id, fr.item_id)';
  const rItem = 'COALESCE(ril.fabric_item_id, frr.item_id)';
  const sWhere = sF.join(' AND ') + classFilterSql(q, sItem);
  const rWhere = rF.join(' AND ') + classFilterSql(q, rItem);
  const sales = await pool.query<{ season: string; pattern: string | null; cur: string; unit: string; qty: string; amount: string; n: string }>(
    `SELECT fi.season, fp.name AS pattern, si.currency_code AS cur, sil.unit,
            COALESCE(SUM(sil.quantity),0)::text AS qty, COALESCE(SUM(sil.line_total),0)::text AS amount, COUNT(DISTINCT si.id)::text AS n
       FROM sales_invoice_lines sil
       JOIN sales_invoices si ON si.id = sil.invoice_id AND si.company_id = sil.company_id
       LEFT JOIN fabric_rolls fr ON fr.id = sil.fabric_roll_id AND fr.company_id = sil.company_id
       LEFT JOIN fabric_items fi ON fi.id = ${sItem} AND fi.company_id = sil.company_id
       LEFT JOIN fabric_patterns fp ON fp.id = fi.pattern_id
      WHERE ${sWhere} GROUP BY 1, 2, 3, 4`, params);
  const rets = await pool.query<{ season: string; pattern: string | null; cur: string; unit: string; qty: string; amount: string; n: string }>(
    `SELECT fi.season, fp.name AS pattern, ri.currency_code AS cur, ril.unit,
            COALESCE(SUM(ril.quantity),0)::text AS qty,
            COALESCE(SUM(CASE WHEN COALESCE(ri.settlement_type,'CREDIT_BALANCE') = 'NO_FINANCIAL_EFFECT' THEN 0 ELSE ril.line_total END),0)::text AS amount,
            COUNT(DISTINCT ri.id)::text AS n
       FROM return_invoice_lines ril
       JOIN return_invoices ri ON ri.id = ril.return_invoice_id AND ri.company_id = ril.company_id
       LEFT JOIN fabric_rolls frr ON frr.id = ril.fabric_roll_id AND frr.company_id = ril.company_id
       LEFT JOIN fabric_items fi ON fi.id = ${rItem} AND fi.company_id = ril.company_id
       LEFT JOIN fabric_patterns fp ON fp.id = fi.pattern_id
      WHERE ${rWhere} GROUP BY 1, 2, 3, 4`, params);
  const seasonLabel: Record<string, string> = { SUMMER: 'صيفي', WINTER: 'شتوي', UNCLASSIFIED: 'غير مصنف' };
  const acc = new Map<string, Record<string, number | string>>();
  const cell = (season: string | null, pattern: string | null, cur: string) => {
    const k = `${season ?? 'UNCLASSIFIED'}|${pattern ?? ''}|${cur}`;
    if (!acc.has(k)) acc.set(k, { season: seasonLabel[season ?? 'UNCLASSIFIED'] ?? 'غير مصنف', pattern: pattern ?? 'غير مصنف', currency_code: cur, gross: 0, ret: 0, m_s: 0, y_s: 0, k_s: 0, m_r: 0, y_r: 0, k_r: 0 });
    return acc.get(k)!;
  };
  const key = (u: string) => (u === 'yard' ? 'y' : u === 'kg' ? 'k' : 'm');
  for (const r of sales.rows) { const c = cell(r.season, r.pattern, r.cur); c.gross = Number(c.gross) + Number(r.amount); c[`${key(r.unit)}_s`] = Number(c[`${key(r.unit)}_s`]) + Number(r.qty); }
  for (const r of rets.rows) { const c = cell(r.season, r.pattern, r.cur); c.ret = Number(c.ret) + Number(r.amount); c[`${key(r.unit)}_r`] = Number(c[`${key(r.unit)}_r`]) + Number(r.qty); }
  const r2 = (n: unknown) => Math.round(Number(n) * 100) / 100;
  const rows = [...acc.values()].map((v) => ({
    season: v.season, pattern: v.pattern, currency_code: v.currency_code,
    gross_amount: r2(v.gross), returns_amount: r2(v.ret), net_amount: r2(Number(v.gross) - Number(v.ret)),
    meters_sold: r2(v.m_s), meters_returned: r2(v.m_r), net_meters: r2(Number(v.m_s) - Number(v.m_r)),
    yards_sold: r2(v.y_s), yards_returned: r2(v.y_r), net_yards: r2(Number(v.y_s) - Number(v.y_r)),
    kg_sold: r2(v.k_s), kg_returned: r2(v.k_r), net_kg: r2(Number(v.k_s) - Number(v.k_r)),
  })).sort((a, b) => String(a.season).localeCompare(String(b.season), 'ar') || String(a.pattern).localeCompare(String(b.pattern), 'ar') || String(a.currency_code).localeCompare(String(b.currency_code)));
  return buildReportPayload({
    key: 'sa_class',
    title: 'المبيعات حسب الموسم ونمط القماش (داخلي)',
    subtitle: 'مبيعات ومرتجعات وصافي لكل موسم ونمط، بالعملة الأصلية وبوحدات القياس منفصلة (بلا جمع عملات أو وحدات)',
    generatedAt: nowIso(),
    filtersApplied: { fromDate: from ?? null, toDate: to ?? null, season: q.season ?? null, patternId: q.patternId ?? null },
    columns: [
      textCol('season', 'الموسم'), textCol('pattern', 'النمط'), textCol('currency_code', 'العملة'),
      moneyCol('gross_amount', 'إجمالي المبيعات'), moneyCol('returns_amount', 'المرتجعات'), moneyCol('net_amount', 'الصافي'),
      numCol('meters_sold', 'أمتار مباعة'), numCol('meters_returned', 'أمتار مرتجعة'), numCol('net_meters', 'صافي الأمتار'),
      numCol('yards_sold', 'ياردات مباعة'), numCol('yards_returned', 'ياردات مرتجعة'), numCol('net_yards', 'صافي الياردات'),
      numCol('kg_sold', 'كيلوغرام مباع'), numCol('kg_returned', 'كيلوغرام مرتجع'), numCol('net_kg', 'صافي الكيلوغرام'),
    ],
    rows: rows as unknown as Record<string, unknown>[],
    meta: { total: rows.length },
  });
}
