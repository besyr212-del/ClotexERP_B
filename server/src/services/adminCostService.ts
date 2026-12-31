import { saleLineSourceRollSql } from './rollCutLinkHelper.js';
import type { Pool, PoolClient } from 'pg';

type Db = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;
/** نفس تحويل الياردة للمتر المعتمد بالفواتير (محلي لتفادي استيراد دائري). */
const quantityToMeters = (q: number, unit: 'meter' | 'yard') => (unit === 'yard' ? Math.round(q * 0.9144 * 1000) / 1000 : q);
const fail = (m: string, code = 'VALIDATION') => Object.assign(new Error(m), { code });

/**
 * التكلفة الإدارية السرّية وتحليل الربحية — للمالك فقط (أو من فوّضه صراحةً).
 * هذا الملف هو المرجع الوحيد لجداول admin_cost_* و sales_line_admin_cost؛ لا تقرؤها أي تقارير أو تصديرات أخرى
 * (يفرض ذلك اختبار يفحص بقية الشيفرة)، ولا تؤثر على المحاسبة أو الذمم أو تقييم المخزون الرسمي.
 */
export async function canSeeAdminCost(db: Db, user: { sub: string; companyId: string; isPlatformAdmin?: boolean } | undefined): Promise<boolean> {
  if (!user) return false;
  if (user.isPlatformAdmin) return true;
  return (await db.query('SELECT 1 FROM admin_cost_delegates WHERE company_id=$1 AND user_id=$2', [user.companyId, user.sub])).rows.length > 0;
}

export async function listDelegates(db: Db, companyId: string) {
  return (await db.query(`SELECT d.user_id, COALESCE(u.full_name,u.username) AS name, d.granted_at::text AS granted_at FROM admin_cost_delegates d JOIN users u ON u.id=d.user_id WHERE d.company_id=$1 ORDER BY d.granted_at`, [companyId])).rows;
}
export async function setDelegates(db: Db, companyId: string, ownerId: string, userIds: string[]) {
  const ids = [...new Set(userIds)];
  if (ids.length) {
    const ok = await db.query('SELECT id FROM users WHERE company_id=$1 AND is_active AND id = ANY($2::uuid[])', [companyId, ids]);
    if (ok.rows.length !== ids.length) throw fail('مستخدم غير صالح للتفويض');
  }
  await db.query('DELETE FROM admin_cost_delegates WHERE company_id=$1', [companyId]);
  for (const id of ids) await db.query('INSERT INTO admin_cost_delegates (company_id, user_id, granted_by_user_id) VALUES ($1,$2,$3)', [companyId, id, ownerId]);
}

export interface CostGroup { itemId: string; itemName: string; itemCode: string | null; colorId: string | null; colorName: string | null; rolls: number; meters: number; officialPricedRolls: number; adminRate: { scope: string; unitCostPerMeter: number; basis: 'METER' | 'KG'; currency: string; since: string } | null }

/** مجموعات الخامة/اللون في المخزون (بما فيها الأرصدة الافتتاحية غير المسعّرة رسمياً) مع التكلفة الإدارية الحالية. */
export async function listCostGroups(db: Db, companyId: string, opts: { onlyMissing?: boolean; search?: string } = {}): Promise<CostGroup[]> {
  const rows = (await db.query<Record<string, unknown>>(
    `SELECT r.item_id, fi.name AS item_name, fi.internal_code, r.color_id, fc.name_ar AS color_name,
            count(*)::int AS rolls, COALESCE(sum(CASE WHEN r.entry_basis='WEIGHT' THEN 0 ELSE r.length_m END),0)::float AS meters, count(*) FILTER (WHERE r.unit_cost IS NOT NULL AND r.unit_cost > 0)::int AS official,
            (SELECT row_to_json(x) FROM (SELECT a.scope, a.unit_cost_per_meter::float AS cost, a.unit_basis AS basis, a.currency_code AS currency, a.effective_from::text AS since FROM admin_cost_rates a
               WHERE a.company_id=r.company_id AND a.item_id=r.item_id AND ((a.scope='ITEM_COLOR' AND a.color_id IS NOT DISTINCT FROM r.color_id) OR a.scope='ITEM')
               ORDER BY CASE a.scope WHEN 'ITEM_COLOR' THEN 0 ELSE 1 END, a.effective_from DESC LIMIT 1) x) AS rate
       FROM fabric_rolls r JOIN fabric_items fi ON fi.id=r.item_id LEFT JOIN fabric_colors fc ON fc.id=r.color_id
      WHERE r.company_id=$1 AND r.status IN ('AVAILABLE','RESERVED') AND ($2::text IS NULL OR fi.name ILIKE $2 OR fi.internal_code ILIKE $2)
      GROUP BY r.company_id, r.item_id, fi.name, fi.internal_code, r.color_id, fc.name_ar ORDER BY fi.name, fc.name_ar LIMIT 1000`,
    [companyId, opts.search?.trim() ? `%${opts.search.trim()}%` : null])).rows;
  const groups = rows.map((r) => {
    const rate = r.rate as { scope: string; cost: number; basis: 'METER' | 'KG'; currency: string; since: string } | null;
    return { itemId: String(r.item_id), itemName: String(r.item_name), itemCode: (r.internal_code as string | null) ?? null, colorId: (r.color_id as string | null) ?? null, colorName: (r.color_name as string | null) ?? null,
      rolls: Number(r.rolls), meters: Number(r.meters), officialPricedRolls: Number(r.official), adminRate: rate ? { scope: rate.scope, unitCostPerMeter: Number(rate.cost), basis: rate.basis, currency: rate.currency, since: rate.since } : null };
  });
  return opts.onlyMissing ? groups.filter((g) => !g.adminRate) : groups;
}

export interface RateInput { scope: 'ITEM' | 'ITEM_COLOR' | 'ROLL'; itemId?: string | null; colorId?: string | null; rollId?: string | null; unitCostPerMeter: number; basis?: 'METER' | 'KG'; currency: string; note?: string | null }
/** يضيف أسعاراً جديدة (append-only). لا يعدّل ولا يحذف سجلاً قديماً ولا يمسّ unit_cost الرسمي للأتواب. القيمة بالمتر أو بالكيلو حسب basis. */
export async function setRates(db: Db, companyId: string, userId: string, rates: RateInput[]): Promise<number> {
  if (!rates.length || rates.length > 500) throw fail('أدخل بين 1 و500 سعر');
  for (const r of rates) {
    if (!(r.unitCostPerMeter > 0) || !Number.isFinite(r.unitCostPerMeter)) throw fail('التكلفة الإدارية يجب أن تكون أكبر من صفر (لا تُقبل تكلفة صفرية)');
    if (!/^[A-Za-z]{2,8}$/.test(r.currency ?? '')) throw fail('عملة التكلفة مطلوبة');
    if (r.scope === 'ITEM' && !r.itemId) throw fail('الخامة مطلوبة');
    if (r.scope === 'ITEM_COLOR' && (!r.itemId || !r.colorId)) throw fail('الخامة واللون مطلوبان');
    if (r.scope === 'ROLL' && !r.rollId) throw fail('الثوب مطلوب');
    if (r.itemId && !(await db.query('SELECT 1 FROM fabric_items WHERE id=$1 AND company_id=$2', [r.itemId, companyId])).rows.length) throw fail('خامة غير موجودة بالفرع', 'NOT_FOUND');
    if (r.rollId && !(await db.query('SELECT 1 FROM fabric_rolls WHERE id=$1 AND company_id=$2', [r.rollId, companyId])).rows.length) throw fail('ثوب غير موجود بالفرع', 'NOT_FOUND');
    await db.query(
      `INSERT INTO admin_cost_rates (company_id, scope, item_id, color_id, roll_id, unit_cost_per_meter, unit_basis, currency_code, set_by_user_id, note) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [companyId, r.scope, r.scope === 'ROLL' ? null : r.itemId ?? null, r.scope === 'ITEM_COLOR' ? r.colorId ?? null : null, r.scope === 'ROLL' ? r.rollId ?? null : null, r.unitCostPerMeter, r.basis === 'KG' ? 'KG' : 'METER', r.currency.toUpperCase(), userId, r.note ?? null]);
  }
  return rates.length;
}

/** أتواب مفردة (للتسعير الإداري لتوب منفرد، بما فيها الأرصدة الافتتاحية) مع التكلفة الإدارية السارية. */
export async function listCostRolls(db: Db, companyId: string, opts: { itemId: string; colorId?: string | null; onlyMissing?: boolean }) {
  const rows = (await db.query<Record<string, unknown>>(
    `SELECT r.id, r.barcode, r.length_m::float AS meters, COALESCE(r.actual_weight_kg, r.calculated_weight_kg)::float AS kg, (r.unit_cost IS NOT NULL AND r.unit_cost > 0) AS official,
            (SELECT row_to_json(x) FROM (SELECT a.scope, a.unit_cost_per_meter::float AS cost, a.unit_basis AS basis, a.currency_code AS currency FROM admin_cost_rates a
               WHERE a.company_id=r.company_id AND a.scope='ROLL' AND a.roll_id=r.id
               ORDER BY CASE a.scope WHEN 'ROLL' THEN 0 WHEN 'ITEM_COLOR' THEN 1 ELSE 2 END, a.effective_from DESC LIMIT 1) x) AS rate
       FROM fabric_rolls r WHERE r.company_id=$1 AND r.item_id=$2 AND ($3::uuid IS NULL OR r.color_id=$3) AND r.status IN ('AVAILABLE','RESERVED') ORDER BY r.barcode LIMIT 500`,
    [companyId, opts.itemId, opts.colorId ?? null])).rows;
  const out = rows.map((r) => ({ rollId: String(r.id), barcode: String(r.barcode), meters: Number(r.meters), kg: r.kg == null ? null : Number(r.kg), officialPriced: Boolean(r.official), rate: (r.rate as { scope: string; cost: number; basis: 'METER' | 'KG'; currency: string } | null) }));
  return opts.onlyMissing ? out.filter((r) => !r.rate) : out;
}

/** سجل تعديلات التكلفة الإدارية (append-only) لخامة/لون/ثوب. */
export async function rateHistory(db: Db, companyId: string, p: { itemId?: string; rollId?: string }) {
  const rows = (await db.query<Record<string, unknown>>(
    `SELECT a.scope, a.unit_cost_per_meter::float AS cost, a.unit_basis AS basis, a.currency_code AS currency, a.effective_from::text AS since, COALESCE(u.full_name, u.username) AS by, a.note, fc.name_ar AS color, r.barcode
       FROM admin_cost_rates a LEFT JOIN users u ON u.id=a.set_by_user_id LEFT JOIN fabric_colors fc ON fc.id=a.color_id LEFT JOIN fabric_rolls r ON r.id=a.roll_id
      WHERE a.company_id=$1 AND (($2::uuid IS NOT NULL AND a.item_id=$2) OR ($3::uuid IS NOT NULL AND a.roll_id=$3)) ORDER BY a.effective_from DESC LIMIT 200`, [companyId, p.itemId ?? null, p.rollId ?? null])).rows;
  return rows.map((r) => ({ scope: String(r.scope), cost: Number(r.cost), basis: String(r.basis), currency: String(r.currency), since: String(r.since), by: (r.by as string | null) ?? null, note: (r.note as string | null) ?? null, color: (r.color as string | null) ?? null, barcode: (r.barcode as string | null) ?? null }));
}

/** التكلفة السارية لثوب/خامة/لون عند لحظة معيّنة: الثوب ثم الخامة+اللون ثم الخامة. */
export async function resolveRate(db: Db, companyId: string, p: { rollId?: string | null; itemId: string; colorId?: string | null; at?: string }) {
  const r = (await db.query<{ id: string; scope: 'ROLL' | 'ITEM_COLOR' | 'ITEM'; cost: string; basis: 'METER' | 'KG'; currency: string }>(
    `SELECT id, scope, unit_cost_per_meter::text AS cost, unit_basis AS basis, currency_code AS currency FROM admin_cost_rates
      WHERE company_id=$1 AND effective_from <= COALESCE($5::timestamptz, clock_timestamp())
        AND ((scope='ROLL' AND roll_id=$2::uuid) OR ($2::uuid IS NULL AND ((scope='ITEM_COLOR' AND item_id=$3 AND color_id=$4) OR (scope='ITEM' AND item_id=$3))))
      ORDER BY CASE scope WHEN 'ROLL' THEN 0 WHEN 'ITEM_COLOR' THEN 1 ELSE 2 END, effective_from DESC LIMIT 1`,
    [companyId, p.rollId ?? null, p.itemId, p.colorId ?? null, p.at ?? null])).rows[0];
  return r ? { id: r.id, scope: r.scope, unitCostPerMeter: Number(r.cost), basis: r.basis, currency: r.currency } : null;
}

/**
 * عند اعتماد البيع: تُحفظ لقطة التكلفة الإدارية السارية لكل سطر. سطر بلا تكلفة إدارية (أو لا يمكن تحويل وحدته) = بلا لقطة (غير مسعّر)،
 * ولا تُفترض تكلفة صفرية. تغيير التكلفة لاحقاً لا يمسّ اللقطة.
 * سطر القص المسعّر لاحقاً يأخذ تكلفة توبه الأصلي كالمسعّر فوراً، دون ربط السطر بالتوب.
 * - تكلفة بالمتر: سطور المتر/الياردة. - تكلفة بالكيلو: سطور الكيلو مباشرة، وسطور المتر عبر وزن المتر الطولي = العرض × الوزن النوعي (gsm) للثوب (وإلا غير مسعّر؛ لا نستخدم وزن الثوب لأن طوله يتناقص مع البيع الجزئي).
 */
export async function snapshotAdminCostForInvoice(db: Db, companyId: string, invoiceId: string): Promise<number> {
  const lines = (await db.query<{ id: string; item_id: string | null; color_id: string | null; roll_id: string | null; quantity: string; unit: string; kg_per_m: string | null }>(
    `SELECT l.id, COALESCE(l.fabric_item_id, r.item_id) AS item_id, r.color_id, r.id AS roll_id, l.quantity::text, l.unit,
            (r.width_cm / 100.0 * r.gsm / 1000.0)::text AS kg_per_m
       FROM sales_invoice_lines l LEFT JOIN fabric_rolls r ON r.id=${saleLineSourceRollSql('l')} AND r.company_id=l.company_id
      WHERE l.company_id=$1 AND l.invoice_id=$2 AND l.unit IN ('meter','yard','kg')`, [companyId, invoiceId])).rows;
  let n = 0;
  for (const l of lines) {
    if (!l.item_id) continue;
    const rate = await resolveRate(db, companyId, { rollId: l.roll_id, itemId: l.item_id, colorId: l.color_id });
    if (!rate) continue;
    const qty = Number(l.quantity);
    const meters = l.unit === 'kg' ? 0 : quantityToMeters(qty, l.unit as 'meter' | 'yard');
    let basisQty: number;
    if (rate.basis === 'KG') {
      if (l.unit === 'kg') basisQty = qty;
      else if (l.kg_per_m && Number(l.kg_per_m) > 0 && meters > 0) basisQty = meters * Number(l.kg_per_m);
      else continue; // لا عرض/وزن نوعي للثوب: لا يمكن التحويل فلا نختلق تكلفة
    } else {
      if (l.unit === 'kg' || !(meters > 0)) continue; // تكلفة بالمتر لا تنطبق على بيع بالكيلو
      basisQty = meters;
    }
    await db.query(
      `INSERT INTO sales_line_admin_cost (company_id, sales_invoice_line_id, invoice_id, quantity_m, unit_cost_per_meter, unit_basis, basis_quantity, currency_code, total_cost, source, rate_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT (sales_invoice_line_id) DO NOTHING`,
      [companyId, l.id, invoiceId, meters, rate.unitCostPerMeter, rate.basis, Math.round(basisQty * 1000) / 1000, rate.currency, Math.round(basisQty * rate.unitCostPerMeter * 100) / 100, rate.scope, rate.id]);
    n++;
  }
  return n;
}

export interface ProfitRow { currency: string; revenue: number; cost: number; profit: number; marginPct: number | null; markupPct: number | null; pricedLines: number }
export type ProfitDimension = 'item' | 'color' | 'roll' | 'customer' | 'invoice' | 'creator';
export interface ProfitBreakdownRow { label: string; currency: string; revenue: number; cost: number; profit: number; marginPct: number | null; markupPct: number | null; lines: number }
export interface Profitability {
  period: { from: string; to: string };
  /** صافي بعد المرتجعات المعتمدة المطابقة للقطة تكلفة. */
  byCurrency: ProfitRow[];
  /** أسطر بيع بلا تكلفة إدارية وقت البيع: لا تدخل في الربح ولا تُقدَّر بصفر؛ تُعرض مع نسبتها من إجمالي المبيعات. */
  unpriced: Array<{ currency: string; lines: number; revenue: number; totalRevenue: number; sharePct: number | null }>;
  /** أسطر تكلفتها بعملة تخالف عملة الفاتورة: مستبعدة لأننا لا نحوّل بين العملات. */
  currencyMismatch: number;
  returns: { counted: Array<{ currency: string; revenue: number; cost: number }>; excluded: number };
  /** مبيعات بسعر أقل من التكلفة الإدارية. */
  belowCost: Array<{ currency: string; lines: number; loss: number }>;
  by: ProfitDimension;
  breakdown: ProfitBreakdownRow[];
  byItem: Array<{ itemName: string; currency: string; revenue: number; cost: number; profit: number }>;
  notes: string[];
}
const DIM_EXPR: Record<ProfitDimension, { sel: string; join: string }> = {
  item: { sel: `COALESCE(fi.name, l.description, '—')`, join: 'LEFT JOIN fabric_items fi ON fi.id=l.fabric_item_id' },
  color: { sel: `COALESCE(fc.name_ar, fc.color_code, '—')`, join: `LEFT JOIN fabric_rolls fr ON fr.id=${saleLineSourceRollSql('l')} AND fr.company_id=l.company_id LEFT JOIN fabric_colors fc ON fc.id=fr.color_id` },
  roll: { sel: `COALESCE(fr.barcode, '—')`, join: `LEFT JOIN fabric_rolls fr ON fr.id=${saleLineSourceRollSql('l')} AND fr.company_id=l.company_id` },
  customer: { sel: `COALESCE(cu.name, '—')`, join: 'LEFT JOIN customers cu ON cu.id=si.customer_id' },
  invoice: { sel: 'si.invoice_no', join: '' },
  creator: { sel: `COALESCE(us.full_name, us.username, '—')`, join: 'LEFT JOIN users us ON us.id=si.created_by_user_id' },
};
export async function profitability(db: Db, companyId: string, from: string, to: string, by: ProfitDimension = 'item'): Promise<Profitability> {
  if (!DIM_EXPR[by]) throw fail('بُعد تحليل غير معروف');
  const base = `FROM sales_invoice_lines l JOIN sales_invoices si ON si.id=l.invoice_id AND si.company_id=l.company_id AND si.document_status='CONFIRMED' AND si.invoice_date BETWEEN $2::date AND $3::date
                JOIN sales_line_admin_cost c ON c.sales_invoice_line_id=l.id AND c.company_id=l.company_id`;
  const sold = (await db.query<{ currency: string; revenue: string; cost: string; n: string }>(
    `SELECT si.currency_code AS currency, sum(l.line_total)::text AS revenue, sum(c.total_cost)::text AS cost, count(*)::text AS n ${base} WHERE l.company_id=$1 AND c.currency_code = si.currency_code GROUP BY 1 ORDER BY 1`, [companyId, from, to])).rows;
  const mismatch = (await db.query<{ n: string }>(`SELECT count(*)::text AS n ${base} WHERE l.company_id=$1 AND c.currency_code <> si.currency_code`, [companyId, from, to])).rows[0];
  // المرتجعات المعتمدة: تُخصم من الإيراد وتُخصم تكلفتها من لقطة آخر بيع لنفس الثوب (نفس العملة والوحدة وبحدّ أقصى تكلفة السطر).
  const ret = (await db.query<{ currency: string; revenue: string; cost: string | null }>(
    `SELECT ri.currency_code AS currency, rl.line_total::text AS revenue,
            (SELECT LEAST(c2.total_cost, c2.total_cost * rl.quantity / NULLIF(l2.quantity, 0))::text FROM sales_invoice_lines l2 JOIN sales_invoices s2 ON s2.id=l2.invoice_id AND s2.company_id=l2.company_id AND s2.document_status='CONFIRMED'
               JOIN sales_line_admin_cost c2 ON c2.sales_invoice_line_id=l2.id AND c2.company_id=l2.company_id AND c2.currency_code=ri.currency_code
              WHERE l2.company_id=rl.company_id AND l2.fabric_roll_id=rl.fabric_roll_id AND l2.unit=rl.unit AND s2.invoice_date <= ri.return_date ORDER BY s2.invoice_date DESC, s2.created_at DESC LIMIT 1) AS cost
       FROM return_invoice_lines rl JOIN return_invoices ri ON ri.id=rl.return_invoice_id AND ri.company_id=rl.company_id
      WHERE rl.company_id=$1 AND ri.return_type='SALES_RETURN' AND ri.status='CONFIRMED' AND ri.return_date BETWEEN $2::date AND $3::date AND rl.fabric_roll_id IS NOT NULL`, [companyId, from, to])).rows;
  const retBy = new Map<string, { currency: string; revenue: number; cost: number }>();
  let retExcluded = 0;
  for (const r of ret) {
    if (r.cost == null) { retExcluded++; continue; }
    const e = retBy.get(r.currency) ?? { currency: r.currency, revenue: 0, cost: 0 };
    e.revenue += Number(r.revenue); e.cost += Number(r.cost); retBy.set(r.currency, e);
  }
  const unpricedRows = (await db.query<{ currency: string; lines: string; revenue: string }>(
    `SELECT si.currency_code AS currency, count(*)::text AS lines, COALESCE(sum(l.line_total),0)::text AS revenue FROM sales_invoice_lines l JOIN sales_invoices si ON si.id=l.invoice_id AND si.company_id=l.company_id
      WHERE l.company_id=$1 AND si.document_status='CONFIRMED' AND si.invoice_date BETWEEN $2::date AND $3::date AND l.unit IN ('meter','yard','kg')
        AND NOT EXISTS (SELECT 1 FROM sales_line_admin_cost c WHERE c.sales_invoice_line_id=l.id) GROUP BY 1 ORDER BY 1`, [companyId, from, to])).rows;
  const totals = (await db.query<{ currency: string; revenue: string }>(
    `SELECT si.currency_code AS currency, COALESCE(sum(l.line_total),0)::text AS revenue FROM sales_invoice_lines l JOIN sales_invoices si ON si.id=l.invoice_id AND si.company_id=l.company_id
      WHERE l.company_id=$1 AND si.document_status='CONFIRMED' AND si.invoice_date BETWEEN $2::date AND $3::date GROUP BY 1`, [companyId, from, to])).rows;
  const d = DIM_EXPR[by];
  const dim = (await db.query<{ label: string; currency: string; revenue: string; cost: string; n: string }>(
    `SELECT ${d.sel} AS label, si.currency_code AS currency, sum(l.line_total)::text AS revenue, sum(c.total_cost)::text AS cost, count(*)::text AS n ${base} ${d.join}
      WHERE l.company_id=$1 AND c.currency_code = si.currency_code GROUP BY 1, 2 ORDER BY sum(l.line_total) - sum(c.total_cost) DESC LIMIT 50`, [companyId, from, to])).rows;
  const below = (await db.query<{ currency: string; n: string; loss: string }>(
    `SELECT si.currency_code AS currency, count(*)::text AS n, sum(c.total_cost - l.line_total)::text AS loss ${base} WHERE l.company_id=$1 AND c.currency_code = si.currency_code AND l.line_total < c.total_cost GROUP BY 1 ORDER BY 1`, [companyId, from, to])).rows;

  const pct = (p: number, r: number) => (r > 0 ? Math.round((p / r) * 1000) / 10 : null);
  const currencies = new Set([...sold.map((r) => r.currency), ...retBy.keys()]);
  const byCurrency = [...currencies].sort().map((cur) => {
    const sd = sold.find((r) => r.currency === cur); const rt = retBy.get(cur);
    const rev = Number(sd?.revenue ?? 0) - (rt?.revenue ?? 0), cost = Number(sd?.cost ?? 0) - (rt?.cost ?? 0);
    return { currency: cur, revenue: rev, cost, profit: rev - cost, marginPct: pct(rev - cost, rev), markupPct: pct(rev - cost, cost), pricedLines: Number(sd?.n ?? 0) };
  });
  const rows: ProfitBreakdownRow[] = dim.map((r) => { const rev = Number(r.revenue), cost = Number(r.cost); return { label: r.label, currency: r.currency, revenue: rev, cost, profit: rev - cost, marginPct: pct(rev - cost, rev), markupPct: pct(rev - cost, cost), lines: Number(r.n) }; });
  return {
    period: { from, to }, byCurrency,
    unpriced: unpricedRows.map((r) => { const t = Number(totals.find((x) => x.currency === r.currency)?.revenue ?? 0); return { currency: r.currency, lines: Number(r.lines), revenue: Number(r.revenue), totalRevenue: t, sharePct: pct(Number(r.revenue), t) }; }),
    currencyMismatch: Number(mismatch.n),
    returns: { counted: [...retBy.values()], excluded: retExcluded },
    belowCost: below.map((r) => ({ currency: r.currency, lines: Number(r.n), loss: Number(r.loss) })),
    by, breakdown: rows,
    byItem: by === 'item' ? rows.map((r) => ({ itemName: r.label, currency: r.currency, revenue: r.revenue, cost: r.cost, profit: r.profit })) : [],
    notes: [
      'ربحية إدارية تقديرية وليست صافي الربح المحاسبي للشركة.',
      'الربح التقديري = صافي سعر البيع (بعد خصم السطر) − التكلفة الإدارية المحفوظة وقت اعتماد البيع؛ المرتجعات المعتمدة تُخصم بإيرادها وبتكلفتها من لقطة البيع الأصلية للثوب نفسه.',
      'المبيعات قبل تفعيل هذه الميزة، وأي سطر بلا تكلفة إدارية وقت بيعه، لا يدخل في الربح (لا تكلفة صفرية) وتُعرض قيمته ونسبته من المبيعات.',
      'الفواتير الملغاة (غير المعتمدة) مستبعدة تلقائياً. لا تحويل بين العملات؛ ولا تأثير على المحاسبة ولا الذمم ولا تقييم المخزون الرسمي.',
    ],
  };
}

// ═══════════ التسعير الإداري الجماعي وقيمة المخزون (إداري سرّي للمالك) ═══════════
// كل ما يلي لا يمسّ unit_cost الرسمي للأتواب ولا كمياتها ولا حالتها، ولا ينشئ قيوداً محاسبية، ولا يعدّل فواتير سابقة.
// تكلفة التوب = سطر ROLL الخاص به (يُثبَّت عند إدخاله من الافتراضية السارية أو يُطبَّق بالتسعير الجماعي).
// الافتراضيات (خامة/لون) تسري على الأتواب الجديدة فقط؛ تغييرها لا يغيّر تكلفة أتواب قديمة.
// الأتواب بلا تكلفة (أو بلا كمية قابلة للتقييم بوحدة التكلفة) لا تُقيَّم ولا تُحتسب صفراً.

export const ANALYSIS_CURRENCIES = ['USD', 'SYP', 'TRY', 'EGP'];
export interface StockFilters { warehouseId?: string | null; search?: string | null; unit?: 'LENGTH' | 'WEIGHT' | null; itemIds?: string[] | null; stage?: 'RAW' | 'FINISHED' | null }
interface StockRate { id: string; scope: 'ROLL' | 'ITEM_COLOR' | 'ITEM'; cost: number; basis: 'METER' | 'KG'; currency: string }
interface StockRoll {
  id: string; barcode: string; itemId: string; itemName: string; itemCode: string | null; colorId: string | null; colorName: string | null; colorCode: string | null;
  warehouseId: string; warehouseName: string; stage: 'RAW' | 'FINISHED' | null; status: string; entryBasis: 'LENGTH' | 'WEIGHT'; m: number; kg: number;
  price: number | null; rate: StockRate | null; idleDays: number;
}
const MAX_STOCK_ROWS = 100000;
const MAX_APPLY_ROLLS = 20000;
const STOCK_STATUSES = ['AVAILABLE', 'RESERVED'];

/** سعر الصرف التحليلي: «EGP:50,TRY:35» = 1 دولار يساوي 50 جنيهاً و35 ليرة. للتحليل الإداري فقط ولا يمسّ المحاسبة. */
export function parseAnalysisFx(s?: string | null): Record<string, number> {
  const out: Record<string, number> = {};
  for (const part of String(s ?? '').split(',')) {
    const [c, v] = part.split(':');
    const cur = (c ?? '').trim().toUpperCase(); const n = Number(v);
    if (/^[A-Z]{2,8}$/.test(cur) && cur !== 'USD' && Number.isFinite(n) && n > 0) out[cur] = n;
  }
  return out;
}
const toUsd = (amount: number, currency: string, fx: Record<string, number>): number | null => (currency === 'USD' ? amount : fx[currency] > 0 ? amount / fx[currency] : null);
const rateQty = (r: StockRoll, basis: 'METER' | 'KG') => (basis === 'KG' ? r.kg : r.m);
const sellQty = (r: StockRoll) => (r.entryBasis === 'WEIGHT' ? r.kg : r.m);
const round2 = (n: number) => Math.round(n * 100) / 100;
const round1 = (n: number) => Math.round(n * 10) / 10;

export interface AnalysisFx { rates: Record<string, number>; details: Array<{ currency: string; unitsPerUsd: number; setAt: string; by: string | null }> }
/** آخر سعر صرف تحليلي محفوظ لكل عملة (مع تاريخه والمستخدم). */
export async function getAnalysisFx(db: Db, companyId: string): Promise<AnalysisFx> {
  const rows = (await db.query<{ currency_code: string; units_per_usd: string; set_at: string; by: string | null }>(
    `SELECT DISTINCT ON (f.currency_code) f.currency_code, f.units_per_usd::text, f.set_at::text, COALESCE(u.full_name, u.username) AS by
       FROM admin_analysis_fx_rates f LEFT JOIN users u ON u.id=f.set_by_user_id WHERE f.company_id=$1 ORDER BY f.currency_code, f.set_at DESC`, [companyId])).rows;
  return { rates: Object.fromEntries(rows.map((r) => [r.currency_code, Number(r.units_per_usd)])), details: rows.map((r) => ({ currency: r.currency_code, unitsPerUsd: Number(r.units_per_usd), setAt: r.set_at, by: r.by })) };
}
/** يسجّل أسعار صرف تحليلية جديدة (سجل append-only). لا تأثير على المحاسبة. */
export async function setAnalysisFx(db: Db, companyId: string, userId: string, rates: Record<string, number>): Promise<number> {
  const cur = await getAnalysisFx(db, companyId); let n = 0;
  for (const [c, v] of Object.entries(rates)) {
    const code = c.trim().toUpperCase();
    if (!/^[A-Z]{2,8}$/.test(code) || code === 'USD') throw fail(`عملة غير صالحة: ${c}`);
    if (!(Number(v) > 0) || !Number.isFinite(Number(v))) throw fail(`سعر الصرف لـ ${code} يجب أن يكون أكبر من صفر`);
    if (cur.rates[code] === Number(v)) continue;
    await db.query('INSERT INTO admin_analysis_fx_rates (company_id, currency_code, units_per_usd, set_by_user_id) VALUES ($1,$2,$3,$4)', [companyId, code, Number(v), userId]); n++;
  }
  return n;
}
/** سعر الصرف المعتمد للتحليل: المُمرَّر بالطلب إن وُجد وإلا آخر محفوظ. */
export async function effectiveFx(db: Db, companyId: string, override?: string | null) {
  const stored = await getAnalysisFx(db, companyId);
  const o = parseAnalysisFx(override);
  if (Object.keys(o).length) return { rates: { ...stored.rates, ...o }, source: 'query' as const, details: stored.details };
  return { rates: stored.rates, source: Object.keys(stored.rates).length ? ('stored' as const) : ('none' as const), details: stored.details };
}

async function loadStockRolls(db: Db, companyId: string, f: StockFilters, statuses: string[] = STOCK_STATUSES): Promise<StockRoll[]> {
  const params: unknown[] = [companyId, statuses];
  const where = ['r.company_id=$1', 'r.status = ANY($2::text[])'];
  if (f.warehouseId) { params.push(f.warehouseId); where.push(`r.warehouse_id=$${params.length}`); }
  if (f.unit === 'LENGTH' || f.unit === 'WEIGHT') { params.push(f.unit); where.push(`r.entry_basis=$${params.length}`); }
  if (f.stage === 'RAW' || f.stage === 'FINISHED') { params.push(f.stage); where.push(`fi.fabric_stage=$${params.length}`); }
  if (f.itemIds?.length) { params.push(f.itemIds); where.push(`r.item_id = ANY($${params.length}::uuid[])`); }
  if (f.search?.trim()) { params.push(`%${f.search.trim()}%`); where.push(`(fi.name ILIKE $${params.length} OR fi.internal_code ILIKE $${params.length} OR fc.name_ar ILIKE $${params.length} OR fc.color_code ILIKE $${params.length})`); }
  const rows = (await db.query<Record<string, unknown>>(
    `SELECT r.id, r.barcode, r.item_id, fi.name AS item_name, fi.internal_code, r.color_id, COALESCE(fc.name_ar, fc.name_tr) AS color_name, fc.color_code, r.warehouse_id, w.name AS warehouse_name, w.fabric_stage AS stage, r.status, r.entry_basis,
            (CASE WHEN r.entry_basis='WEIGHT' THEN 0 ELSE r.length_m END)::float AS m, COALESCE(r.actual_weight_kg, r.calculated_weight_kg, r.length_m * r.width_cm / 100.0 * r.gsm / 1000.0, 0)::float AS kg,
            fi.default_selling_price::float AS price, rate.id AS rate_id, rate.cost::float AS rate_cost, rate.basis AS rate_basis, rate.currency AS rate_currency,
            GREATEST(0, EXTRACT(EPOCH FROM (now() - COALESCE(mv.last_at, r.created_at))) / 86400)::float AS idle_days
       FROM fabric_rolls r JOIN fabric_items fi ON fi.id=r.item_id JOIN warehouses w ON w.id=r.warehouse_id LEFT JOIN fabric_colors fc ON fc.id=r.color_id
       LEFT JOIN LATERAL (SELECT a.id, a.unit_cost_per_meter AS cost, a.unit_basis AS basis, a.currency_code AS currency FROM admin_cost_rates a
          WHERE a.company_id=r.company_id AND a.scope='ROLL' AND a.roll_id=r.id AND a.effective_from <= clock_timestamp() ORDER BY a.effective_from DESC LIMIT 1) rate ON true
       LEFT JOIN (SELECT roll_id, max(created_at) AS last_at FROM inventory_movements WHERE company_id=$1 GROUP BY roll_id) mv ON mv.roll_id=r.id
      WHERE ${where.join(' AND ')} LIMIT ${MAX_STOCK_ROWS + 1}`, params)).rows;
  if (rows.length > MAX_STOCK_ROWS) throw fail('عدد الأتواب كبير جداً؛ ضيّق التصفية');
  return rows.map((x) => ({
    id: String(x.id), barcode: String(x.barcode), itemId: String(x.item_id), itemName: String(x.item_name), itemCode: (x.internal_code as string | null) ?? null,
    colorId: (x.color_id as string | null) ?? null, colorName: (x.color_name as string | null) ?? null, colorCode: (x.color_code as string | null) ?? null,
    warehouseId: String(x.warehouse_id), warehouseName: String(x.warehouse_name), stage: x.stage === 'RAW' || x.stage === 'FINISHED' ? x.stage : null, status: String(x.status),
    entryBasis: x.entry_basis === 'WEIGHT' ? 'WEIGHT' : 'LENGTH', m: Number(x.m) || 0, kg: Number(x.kg) || 0,
    price: x.price != null && Number(x.price) > 0 ? Number(x.price) : null,
    rate: x.rate_id ? { id: String(x.rate_id), scope: 'ROLL', cost: Number(x.rate_cost), basis: x.rate_basis as 'METER' | 'KG', currency: String(x.rate_currency) } : null,
    idleDays: Number(x.idle_days) || 0,
  }));
}
/** مُقيَّم = له تكلفة وكمية بوحدة تكلفته. */
const valueOf = (r: StockRoll): number | null => { if (!r.rate) return null; const q = rateQty(r, r.rate.basis); return q > 0 ? q * r.rate.cost : null; };

interface DefaultRate { level: 'COLOR' | 'ITEM'; cost: number; basis: 'METER' | 'KG'; currency: string; since: string; upcoming: boolean }
async function loadDefaults(db: Db, companyId: string): Promise<Map<string, DefaultRate>> {
  const rows = (await db.query<{ scope: string; item_id: string; color_id: string | null; cost: string; basis: 'METER' | 'KG'; currency: string; since: string; upcoming: boolean }>(
    `SELECT DISTINCT ON (a.scope, a.item_id, a.color_id) a.scope, a.item_id, a.color_id, a.unit_cost_per_meter::text AS cost, a.unit_basis AS basis, a.currency_code AS currency, a.effective_from::text AS since, (a.effective_from > clock_timestamp()) AS upcoming
       FROM admin_cost_rates a WHERE a.company_id=$1 AND a.scope IN ('ITEM_COLOR','ITEM') ORDER BY a.scope, a.item_id, a.color_id, (a.effective_from > clock_timestamp()), a.effective_from DESC`, [companyId])).rows;
  return new Map(rows.map((r) => [`${r.scope === 'ITEM' ? 'I' : 'C'}|${r.item_id}|${r.color_id ?? ''}`, { level: r.scope === 'ITEM' ? 'ITEM' : 'COLOR', cost: Number(r.cost), basis: r.basis, currency: r.currency, since: r.since, upcoming: r.upcoming } as DefaultRate]));
}

export interface Agg {
  rolls: number; meters: number; kg: number; pricedRolls: number; unpricedRolls: number; costCoveragePct: number | null;
  costByCurrency: Array<{ currency: string; value: number; rolls: number }>;
  sellRolls: number; noSellPriceRolls: number; sellValueUsd: number;
  /** مقارنة على نفس الأتواب فقط: لها تكلفة مُقيَّمة وسعر بيع (وسعر صرف تحليلي إن اختلفت العملة). */
  comparable: { rolls: number; costUsd: number; sellUsd: number; profit: number; marginPct: number | null; markupPct: number | null; sharePct: number | null; byCostCurrency: Array<{ currency: string; rolls: number; cost: number; costUsd: number }> };
  /** المستبعد من الربح: أتواب بلا تكلفة / بلا سعر بيع / بعملة بلا سعر صرف. */
  excluded: { rolls: number; meters: number; kg: number; noCost: number; noSellPrice: number; noFx: number };
  notConvertibleRolls: number;
}
const pctOf = (a: number, b: number) => (b > 0 ? round1((a / b) * 100) : null);
function aggregate(rolls: StockRoll[], fx: Record<string, number>): Agg {
  const byCur = new Map<string, { value: number; rolls: number }>();
  let priced = 0, sellRolls = 0, sellUsd = 0, noFx = 0;
  const cmp: Array<{ r: StockRoll; cur: string; cost: number; costUsd: number; sell: number }> = [];
  let noCost = 0, noSell = 0;
  for (const r of rolls) {
    const v = valueOf(r);
    const hasSell = r.price != null && sellQty(r) > 0;
    if (hasSell) { sellRolls++; sellUsd += r.price! * sellQty(r); } else noSell++;
    if (v == null) { noCost++; continue; }
    priced++;
    const e = byCur.get(r.rate!.currency) ?? { value: 0, rolls: 0 }; e.value += v; e.rolls++; byCur.set(r.rate!.currency, e);
    if (!hasSell) continue;
    const cu = toUsd(v, r.rate!.currency, fx);
    if (cu == null) { noFx++; continue; }
    cmp.push({ r, cur: r.rate!.currency, cost: v, costUsd: cu, sell: r.price! * sellQty(r) });
  }
  const cmpIds = new Set(cmp.map((c) => c.r.id));
  const out = rolls.filter((r) => !cmpIds.has(r.id));
  const cc = cmp.reduce((s, e) => s + e.costUsd, 0), cs = cmp.reduce((s, e) => s + e.sell, 0);
  const bc = new Map<string, { rolls: number; cost: number; costUsd: number }>();
  for (const e of cmp) { const x = bc.get(e.cur) ?? { rolls: 0, cost: 0, costUsd: 0 }; x.rolls++; x.cost += e.cost; x.costUsd += e.costUsd; bc.set(e.cur, x); }
  const total = rolls.length;
  return {
    rolls: total, meters: round2(rolls.reduce((s, r) => s + r.m, 0)), kg: round2(rolls.reduce((s, r) => s + r.kg, 0)),
    pricedRolls: priced, unpricedRolls: total - priced, costCoveragePct: total ? round1((priced / total) * 100) : null,
    costByCurrency: [...byCur].map(([currency, x]) => ({ currency, value: round2(x.value), rolls: x.rolls })).sort((a, b) => a.currency.localeCompare(b.currency)),
    sellRolls, noSellPriceRolls: noSell, sellValueUsd: round2(sellUsd),
    comparable: { rolls: cmp.length, costUsd: round2(cc), sellUsd: round2(cs), profit: round2(cs - cc), marginPct: pctOf(cs - cc, cs), markupPct: pctOf(cs - cc, cc), sharePct: total ? round1((cmp.length / total) * 100) : null, byCostCurrency: [...bc].map(([currency, x]) => ({ currency, rolls: x.rolls, cost: round2(x.cost), costUsd: round2(x.costUsd) })) },
    excluded: { rolls: out.length, meters: round2(out.reduce((s, r) => s + r.m, 0)), kg: round2(out.reduce((s, r) => s + r.kg, 0)), noCost, noSellPrice: noSell, noFx },
    notConvertibleRolls: noFx,
  };
}

export interface StockCostRow {
  key: string; itemId: string; itemName: string; itemCode: string | null; colorId: string | null; colorName: string | null; colorCode: string | null; cartela: string | null;
  unit: 'LENGTH' | 'WEIGHT' | 'MIXED'; rolls: number; meters: number; kg: number; pricedRolls: number; unpricedRolls: number;
  /** تكلفة موحّدة لأتواب المجموعة؛ null مع mixedRate=true عند تعدد التكاليف، أو بلا تكلفة. */
  rate: { scope: string; cost: number; basis: 'METER' | 'KG'; currency: string } | null; mixedRate: boolean;
  /** التكلفة الافتراضية للأتواب الجديدة (لون ثم خامة). */
  defaultRate: DefaultRate | null;
  costValue: Array<{ currency: string; value: number }>;
  sellPriceUsd: number | null; sellValueUsd: number | null;
  comparable: { rolls: number; costUsd: number; sellUsd: number; profit: number; marginPct: number | null; markupPct: number | null } | null;
}
export interface StockCostTable { rows: StockCostRow[]; warehouses: Array<{ id: string; name: string }>; truncated: boolean }
export type PricingStatus = 'all' | 'unpriced' | 'priced' | 'partial';

export async function stockCostTable(db: Db, companyId: string, f: StockFilters & { status?: PricingStatus }, fx: Record<string, number>): Promise<StockCostTable> {
  const rolls = await loadStockRolls(db, companyId, f);
  const groups = new Map<string, StockRoll[]>();
  for (const r of rolls) { const k = `${r.itemId}|${r.colorId ?? ''}`; (groups.get(k) ?? groups.set(k, []).get(k)!).push(r); }
  const cart = (await db.query<{ item_id: string; color_id: string; art: string; code: string }>(
    `SELECT cl.fabric_item_id AS item_id, clc.fabric_color_id AS color_id, min(cl.art_code) AS art, min(clc.color_code) AS code
       FROM cartela_labels cl JOIN cartela_label_colors clc ON clc.cartela_label_id=cl.id
      WHERE cl.company_id=$1 AND cl.fabric_item_id IS NOT NULL AND clc.fabric_color_id IS NOT NULL GROUP BY 1, 2`, [companyId])).rows;
  const cartMap = new Map(cart.map((c) => [`${c.item_id}|${c.color_id}`, `${c.art ?? ''}${c.code ? ` / ${c.code}` : ''}`]));
  const defaults = await loadDefaults(db, companyId);
  const rows: StockCostRow[] = [];
  for (const [key, r] of groups) {
    const first = r[0];
    const rateKeys = new Set(r.map((x) => (x.rate ? `${x.rate.cost}|${x.rate.basis}|${x.rate.currency}` : '-')));
    const a = aggregate(r, fx);
    const uniform = rateKeys.size === 1 && !rateKeys.has('-') ? first.rate! : null;
    const bases = new Set(r.map((x) => x.entryBasis));
    const def = (first.colorId ? defaults.get(`C|${first.itemId}|${first.colorId}`) : undefined) ?? defaults.get(`I|${first.itemId}|`) ?? null;
    rows.push({
      key, itemId: first.itemId, itemName: first.itemName, itemCode: first.itemCode, colorId: first.colorId, colorName: first.colorName, colorCode: first.colorCode,
      cartela: first.colorId ? cartMap.get(key) ?? null : null,
      unit: bases.size > 1 ? 'MIXED' : first.entryBasis, rolls: a.rolls, meters: a.meters, kg: a.kg, pricedRolls: a.pricedRolls, unpricedRolls: a.unpricedRolls,
      rate: uniform ? { scope: 'ROLL', cost: uniform.cost, basis: uniform.basis, currency: uniform.currency } : null, mixedRate: rateKeys.size > 1,
      defaultRate: def, costValue: a.costByCurrency.map((c) => ({ currency: c.currency, value: c.value })),
      sellPriceUsd: first.price, sellValueUsd: a.sellRolls ? a.sellValueUsd : null,
      comparable: a.comparable.rolls ? { rolls: a.comparable.rolls, costUsd: a.comparable.costUsd, sellUsd: a.comparable.sellUsd, profit: a.comparable.profit, marginPct: a.comparable.marginPct, markupPct: a.comparable.markupPct } : null,
    });
  }
  const st = f.status ?? 'all';
  const filtered = rows.filter((x) => st === 'all' || (st === 'unpriced' && x.unpricedRolls > 0) || (st === 'priced' && x.unpricedRolls === 0) || (st === 'partial' && x.unpricedRolls > 0 && x.pricedRolls > 0));
  filtered.sort((a, b) => a.itemName.localeCompare(b.itemName, 'ar') || (a.colorName ?? '').localeCompare(b.colorName ?? '', 'ar'));
  const wh = (await db.query<{ id: string; name: string }>(
    `SELECT DISTINCT w.id, w.name FROM fabric_rolls r JOIN warehouses w ON w.id=r.warehouse_id WHERE r.company_id=$1 AND r.status = ANY($2::text[]) ORDER BY w.name`, [companyId, STOCK_STATUSES])).rows;
  return { rows: filtered.slice(0, 1500), warehouses: wh, truncated: filtered.length > 1500 };
}

export interface BreakdownRow extends Agg { label: string; key: string }
export interface StockValuation extends Agg {
  totalRolls: number;
  breakdown: { warehouse: BreakdownRow[]; item: BreakdownRow[]; color: BreakdownRow[]; status: BreakdownRow[]; stage: BreakdownRow[]; stagnant: BreakdownRow[] };
  /** بضاعة لدى المصابغ (AT_EXTERNAL_JOB): مجموعة منفصلة لا تدخل في إجمالي المخزون المتاح/المحجوز، فلا تُحتسب مرتين. */
  atDyers: Agg;
  stagnantDays: number;
  fx: { used: Record<string, number>; source: 'query' | 'stored' | 'none'; details: AnalysisFx['details'] };
  notes: string[];
}
const STAGE_LABEL: Record<string, string> = { RAW: 'قماش خام', FINISHED: 'قماش جاهز' };
const STATUS_LABEL: Record<string, string> = { AVAILABLE: 'متاح', RESERVED: 'محجوز' };
function groupBy(rolls: StockRoll[], fx: Record<string, number>, keyOf: (r: StockRoll) => [string, string], limit = 200): BreakdownRow[] {
  const m = new Map<string, { label: string; r: StockRoll[] }>();
  for (const r of rolls) { const [k, label] = keyOf(r); (m.get(k) ?? m.set(k, { label, r: [] }).get(k)!).r.push(r); }
  return [...m].map(([key, { label, r }]) => ({ key, label, ...aggregate(r, fx) })).sort((a, b) => b.rolls - a.rolls).slice(0, limit);
}

export async function stockValuation(db: Db, companyId: string, fxOverride: string | null | undefined, f: StockFilters = {}, stagnantDays = 90): Promise<StockValuation> {
  const fxe = await effectiveFx(db, companyId, fxOverride);
  const fx = fxe.rates;
  const rolls = await loadStockRolls(db, companyId, f);
  const dyers = await loadStockRolls(db, companyId, f, ['AT_EXTERNAL_JOB']);
  const main = aggregate(rolls, fx);
  const stagnant = Math.max(1, Math.min(3650, Math.round(stagnantDays) || 90));
  return {
    ...main, totalRolls: main.rolls,
    breakdown: {
      warehouse: groupBy(rolls, fx, (r) => [r.warehouseId, r.warehouseName]),
      item: groupBy(rolls, fx, (r) => [r.itemId, `${r.itemName}${r.itemCode ? ` (${r.itemCode})` : ''}`]),
      color: groupBy(rolls, fx, (r) => [`${r.itemId}|${r.colorId ?? ''}`, `${r.itemName} — ${r.colorName ?? 'بلا لون'}`]),
      status: groupBy(rolls, fx, (r) => [r.status, STATUS_LABEL[r.status] ?? r.status]),
      stage: groupBy(rolls, fx, (r) => [r.stage ?? 'NONE', r.stage ? STAGE_LABEL[r.stage] : 'غير محدد المرحلة']),
      stagnant: groupBy(rolls, fx, (r) => (r.idleDays >= stagnant ? ['STAGNANT', `راكدة (بلا حركة ${stagnant} يوماً فأكثر)`] : ['ACTIVE', 'متحركة'])),
    },
    atDyers: aggregate(dyers, fx), stagnantDays: stagnant,
    fx: { used: fx, source: fxe.source, details: fxe.details },
    notes: [
      'الربح المتوقع تقدير إداري قبل المصاريف التشغيلية وليس ربحاً محققاً. الربح الفعلي المحقق من المبيعات يظهر في تبويب «الربحية».',
      'هامش الربح = الربح ÷ قيمة البيع. نسبة الربح على التكلفة = الربح ÷ التكلفة (نسبة منفصلة وبتسمية مستقلة).',
      'المقارنة بين التكلفة وسعر البيع تتم على نفس مجموعة الأتواب فقط (أتواب لها تكلفة وسعر بيع معاً)، والمستبعد معروض بكمياته.',
      'سعر البيع الافتراضي بالدولار؛ تكلفة بعملة أخرى لا تدخل المقارنة إلا بسعر صرف تحليلي تحدّده أنت (يُسجَّل بتاريخه)، وهو لا يؤثر على المحاسبة أو الفواتير أو الأرصدة.',
      'الأتواب بلا تكلفة لا تُقيَّم ولا تُعدّ صفراً. البضاعة لدى المصابغ مجموعة منفصلة ولا تُجمع مع المخزون المتاح/المحجوز.',
    ],
  };
}

/** ملخص قيمة المخزون لكل فرع (للمالك فقط): كل فرع بعملاته المنفصلة. */
export async function branchesValuation(db: Db) {
  const cos = (await db.query<{ id: string; name: string; code: string }>('SELECT id, name, code FROM companies WHERE is_active ORDER BY name LIMIT 50')).rows;
  const out = [];
  for (const c of cos) {
    const v = await stockValuation(db, c.id, null, {});
    out.push({ branchId: c.id, branch: c.name, code: c.code, rolls: v.rolls, pricedRolls: v.pricedRolls, costCoveragePct: v.costCoveragePct, costByCurrency: v.costByCurrency, sellValueUsd: v.sellValueUsd, comparable: v.comparable, excluded: v.excluded });
  }
  return out;
}

export interface BulkSelection { groups?: Array<{ itemId: string; colorId: string | null }>; rollIds?: string[]; warehouseId?: string | null; unit?: 'LENGTH' | 'WEIGHT' | null; stage?: 'RAW' | 'FINISHED' | null; allUnpriced?: boolean }
export interface DefaultOption { level: 'COLOR' | 'ITEM'; effectiveFrom?: string | null }
export interface BulkCostInput { selection: BulkSelection; cost: number; basis: 'METER' | 'KG'; currency: string; mode: 'MISSING_ONLY' | 'ALL'; setAsDefault?: DefaultOption | null; note?: string | null }
export interface BulkCostPreview { selectedRolls: number; affectedRolls: number; alreadyPricedAffected: number; leftUntouched: number; skippedNoQuantity: number; items: number; meters: number; kg: number; newValue: number; currency: string; basis: 'METER' | 'KG'; mode: string; groups: Array<{ item: string; color: string | null; rolls: number }> }

function validateCost(cost: number, basis: string, currency: string) {
  if (!(cost > 0) || !Number.isFinite(cost)) throw fail('التكلفة يجب أن تكون أكبر من صفر (لا تُقبل تكلفة صفرية)');
  if (!/^[A-Za-z]{2,8}$/.test(currency ?? '')) throw fail('عملة التكلفة مطلوبة');
  if (basis !== 'METER' && basis !== 'KG') throw fail('وحدة التكلفة: متر أو كيلو');
}
async function resolveBulkTargets(db: Db, companyId: string, input: BulkCostInput) {
  validateCost(input.cost, input.basis, input.currency);
  const s = input.selection ?? {};
  if (!s.groups?.length && !s.rollIds?.length && !s.allUnpriced) throw fail('حدّد ما تريد تسعيره (خامات/ألوان/أتواب أو غير المسعّر)');
  const rolls = await loadStockRolls(db, companyId, { warehouseId: s.warehouseId ?? null, unit: s.unit ?? null, stage: s.stage ?? null });
  const gk = new Set((s.groups ?? []).map((g) => `${g.itemId}|${g.colorId ?? ''}`)); const ids = new Set(s.rollIds ?? []);
  const selected = rolls.filter((r) => gk.has(`${r.itemId}|${r.colorId ?? ''}`) || ids.has(r.id) || (s.allUnpriced && !r.rate));
  const eligible = input.mode === 'ALL' ? selected : selected.filter((r) => !r.rate);
  const affected = eligible.filter((r) => rateQty(r, input.basis) > 0);
  return { selected, eligible, affected };
}
function summarize(selected: StockRoll[], eligible: StockRoll[], affected: StockRoll[], input: { cost: number; basis: 'METER' | 'KG'; currency: string; mode: string }): BulkCostPreview {
  const gm = new Map<string, { item: string; color: string | null; rolls: number }>();
  for (const r of affected) { const k = `${r.itemId}|${r.colorId ?? ''}`; const g = gm.get(k) ?? { item: r.itemName, color: r.colorName, rolls: 0 }; g.rolls++; gm.set(k, g); }
  return {
    selectedRolls: selected.length, affectedRolls: affected.length, alreadyPricedAffected: affected.filter((r) => r.rate).length, leftUntouched: selected.length - eligible.length,
    skippedNoQuantity: eligible.length - affected.length, items: new Set(affected.map((r) => r.itemId)).size,
    meters: round2(affected.reduce((s, r) => s + r.m, 0)), kg: round2(affected.reduce((s, r) => s + r.kg, 0)),
    newValue: round2(affected.reduce((s, r) => s + rateQty(r, input.basis) * input.cost, 0)), currency: input.currency.toUpperCase(), basis: input.basis, mode: input.mode,
    groups: [...gm.values()].slice(0, 100),
  };
}
export async function previewBulkCost(db: Db, companyId: string, input: BulkCostInput): Promise<BulkCostPreview> {
  const { selected, eligible, affected } = await resolveBulkTargets(db, companyId, input);
  return summarize(selected, eligible, affected, input);
}

/** تاريخ بداية السريان: اليوم أو قبله = الآن؛ تاريخ مستقبلي = بداية ذلك اليوم (UTC). */
function effectiveFromSql(d?: string | null): string | null {
  if (!d) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || Number.isNaN(Date.parse(d))) throw fail('تاريخ بداية السريان غير صالح');
  return Date.parse(`${d}T00:00:00Z`) > Date.now() ? `${d}T00:00:00Z` : null;
}
async function insertRollRates(db: Db, companyId: string, userId: string, batchId: string, rolls: StockRoll[], cost: number, basis: 'METER' | 'KG', currency: string, note?: string | null) {
  for (let i = 0; i < rolls.length; i += 4000) {
    const chunk = rolls.slice(i, i + 4000);
    await db.query(
      `INSERT INTO admin_cost_rates (company_id, scope, roll_id, unit_cost_per_meter, unit_basis, currency_code, set_by_user_id, note, previous_cost, previous_currency, previous_basis, batch_id)
       SELECT $1,'ROLL', x.roll_id, $2, $3, $4, $5, $6, x.pc, x.pcur, x.pb, $7
         FROM unnest($8::uuid[], $9::numeric[], $10::text[], $11::text[]) AS x(roll_id, pc, pcur, pb)`,
      [companyId, cost, basis, currency, userId, note ?? null, batchId, chunk.map((r) => r.id), chunk.map((r) => r.rate?.cost ?? null), chunk.map((r) => r.rate?.currency ?? null), chunk.map((r) => r.rate?.basis ?? null)]);
  }
}
async function insertDefaults(db: Db, companyId: string, userId: string, batchId: string, groups: Array<{ itemId: string; colorId: string | null }>, opt: DefaultOption, cost: number, basis: 'METER' | 'KG', currency: string, note?: string | null): Promise<number> {
  const from = effectiveFromSql(opt.effectiveFrom);
  const seen = new Set<string>(); let n = 0;
  for (const g of groups) {
    const level = opt.level === 'COLOR' && g.colorId ? 'ITEM_COLOR' : 'ITEM';
    const k = level === 'ITEM' ? `I|${g.itemId}` : `C|${g.itemId}|${g.colorId}`; if (seen.has(k)) continue; seen.add(k);
    await db.query(
      `INSERT INTO admin_cost_rates (company_id, scope, item_id, color_id, unit_cost_per_meter, unit_basis, currency_code, set_by_user_id, note, batch_id, effective_from)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,COALESCE($11::timestamptz, clock_timestamp()))`,
      [companyId, level, g.itemId, level === 'ITEM_COLOR' ? g.colorId : null, cost, basis, currency, userId, note ?? null, batchId, from]);
    n++;
  }
  return n;
}
async function createBatch(db: Db, companyId: string, userId: string, b: { kind: 'COST' | 'DEFAULT' | 'IMPORT'; mode?: string | null; basis?: string | null; currency?: string | null; unit?: number | null; rolls: number; items: number; m?: number; kg?: number; total?: number; summary: unknown }): Promise<string> {
  return (await db.query<{ id: string }>(
    `INSERT INTO admin_cost_rates_batches (company_id, kind, mode, basis, currency_code, unit_value, rolls_count, items_count, quantity_m, quantity_kg, total_value, summary, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING id`,
    [companyId, b.kind, b.mode ?? null, b.basis ?? null, b.currency ?? null, b.unit ?? null, b.rolls, b.items, b.m ?? null, b.kg ?? null, b.total ?? null, JSON.stringify(b.summary), userId])).rows[0].id;
}

/** تطبيق تكلفة إدارية جماعية: سطر ROLL لكل توب متأثر (append-only) مع التكلفة السابقة، واختيارياً تكلفة افتراضية للأتواب الجديدة. يُستدعى داخل معاملة. */
export async function applyBulkCost(db: Db, companyId: string, userId: string, input: BulkCostInput): Promise<{ batchId: string; applied: number; defaultsSet: number; preview: BulkCostPreview }> {
  const { selected, eligible, affected } = await resolveBulkTargets(db, companyId, input);
  if (!affected.length && !input.setAsDefault) throw fail('لا أتواب متأثرة بهذا التحديد (اختر «جميع الأتواب المحددة» أو حدّد أتواباً بكمية قابلة للتقييم)');
  if (affected.length > MAX_APPLY_ROLLS) throw fail(`عدد الأتواب المتأثرة ${affected.length} يتجاوز ${MAX_APPLY_ROLLS}؛ قسّم العملية`);
  const preview = summarize(selected, eligible, affected, input);
  const currency = input.currency.toUpperCase();
  const batchId = await createBatch(db, companyId, userId, { kind: 'COST', mode: input.mode, basis: input.basis, currency, unit: input.cost, rolls: affected.length, items: preview.items, m: preview.meters, kg: preview.kg, total: preview.newValue, summary: { groups: preview.groups, defaultOption: input.setAsDefault ?? null, note: input.note ?? null } });
  await insertRollRates(db, companyId, userId, batchId, affected, input.cost, input.basis, currency, input.note);
  let defaultsSet = 0;
  if (input.setAsDefault) {
    const groups = (input.selection.groups?.length ? input.selection.groups : [...new Map(selected.map((r) => [`${r.itemId}|${r.colorId ?? ''}`, { itemId: r.itemId, colorId: r.colorId }])).values()]);
    defaultsSet = await insertDefaults(db, companyId, userId, batchId, groups, input.setAsDefault, input.cost, input.basis, currency, input.note);
  }
  return { batchId, applied: affected.length, defaultsSet, preview };
}

export interface DefaultCostInput { groups: Array<{ itemId: string; colorId: string | null }>; cost: number; basis: 'METER' | 'KG'; currency: string; level: 'COLOR' | 'ITEM'; effectiveFrom?: string | null; note?: string | null }
/** «اعتماد هذه التكلفة للأتواب الجديدة مستقبلاً» وحدها: لا يغيّر أي توب موجود. يُستدعى داخل معاملة. */
export async function setDefaultCosts(db: Db, companyId: string, userId: string, input: DefaultCostInput): Promise<{ batchId: string; saved: number }> {
  validateCost(input.cost, input.basis, input.currency);
  if (!input.groups?.length || input.groups.length > 3000) throw fail('حدّد الخامات/الألوان (حتى 3000)');
  const ids = [...new Set(input.groups.map((g) => g.itemId))];
  const ok = await db.query('SELECT id FROM fabric_items WHERE company_id=$1 AND id = ANY($2::uuid[])', [companyId, ids]);
  if (ok.rows.length !== ids.length) throw fail('خامة غير موجودة بالفرع', 'NOT_FOUND');
  const currency = input.currency.toUpperCase();
  const batchId = await createBatch(db, companyId, userId, { kind: 'DEFAULT', basis: input.basis, currency, unit: input.cost, rolls: 0, items: ids.length, summary: { level: input.level, effectiveFrom: input.effectiveFrom ?? null, groups: input.groups.length, note: input.note ?? null } });
  const saved = await insertDefaults(db, companyId, userId, batchId, input.groups, { level: input.level, effectiveFrom: input.effectiveFrom }, input.cost, input.basis, currency, input.note);
  return { batchId, saved };
}

/** تعديل سعر البيع الافتراضي (بالدولار) للأصناف، بمعزل تام عن التكلفة: لا يغيّر فواتير سابقة ولا لقطات تكلفة. يُستدعى داخل معاملة. */
export async function setDefaultSellingPrices(db: Db, companyId: string, userId: string, items: Array<{ itemId: string; price: number }>, note?: string | null): Promise<{ batchId: string; updated: number }> {
  if (!items.length || items.length > 5000) throw fail('أدخل بين 1 و5000 صنف');
  const log: Array<{ itemId: string; name: string; previous: number | null; price: number }> = [];
  for (const it of items) {
    if (!(it.price > 0) || !Number.isFinite(it.price)) throw fail('سعر البيع يجب أن يكون أكبر من صفر');
    const cur = (await db.query<{ name: string; p: string | null }>('SELECT name, default_selling_price::text AS p FROM fabric_items WHERE id=$1 AND company_id=$2', [it.itemId, companyId])).rows[0];
    if (!cur) throw fail('خامة غير موجودة بالفرع', 'NOT_FOUND');
    log.push({ itemId: it.itemId, name: cur.name, previous: cur.p == null ? null : Number(cur.p), price: it.price });
  }
  const batch = (await db.query<{ id: string }>(
    `INSERT INTO admin_cost_rates_batches (company_id, kind, currency_code, items_count, summary, created_by) VALUES ($1,'SELLING_PRICE','USD',$2,$3,$4) RETURNING id`,
    [companyId, log.length, JSON.stringify({ items: log, note: note ?? null }), userId])).rows[0];
  for (const it of log) await db.query('UPDATE fabric_items SET default_selling_price=$1, updated_at=now() WHERE id=$2 AND company_id=$3', [it.price, it.itemId, companyId]);
  return { batchId: batch.id, updated: log.length };
}

// ───────── استيراد Excel (معاينة كاملة ثم اعتماد) ─────────
export interface ImportRow { line: number; itemCode?: string | null; colorCode?: string | null; barcode?: string | null; cost?: number | null; currency?: string | null; unit?: string | null; sellPrice?: number | null }
export interface ImportOptions { target: 'EXISTING' | 'DEFAULT' | 'BOTH'; mode: 'MISSING_ONLY' | 'ALL'; defaultFrom?: string | null }
export interface ImportRowResult { line: number; status: 'OK' | 'REJECTED' | 'DUPLICATE'; reason: string | null; kind: 'ROLL' | 'GROUP' | 'PRICE_ONLY' | null; label: string; affectedRolls: number; newValue: number; currency: string | null; basis: 'METER' | 'KG' | null; sellPrice: number | null }
export interface ImportPreview { rows: ImportRowResult[]; summary: { total: number; ok: number; rejected: number; duplicate: number; affectedRolls: number; meters: number; kg: number; valueByCurrency: Array<{ currency: string; value: number }>; priceUpdates: number; defaultsToSet: number } }
const MAX_IMPORT_ROWS = 5000;
const parseUnit = (u?: string | null): 'METER' | 'KG' | null => {
  const x = String(u ?? '').trim().toLowerCase();
  if (['متر', 'م', 'm', 'meter', 'metre', 'meters'].includes(x)) return 'METER';
  if (['كيلو', 'كغ', 'كجم', 'kg', 'kilo', 'kilogram'].includes(x)) return 'KG';
  return null;
};
type Plan = { res: ImportRowResult; rolls: StockRoll[]; groups: Array<{ itemId: string; colorId: string | null }>; cost: number | null; basis: 'METER' | 'KG' | null; currency: string | null; level: 'COLOR' | 'ITEM'; itemId: string | null; sellPrice: number | null };

async function planImport(db: Db, companyId: string, rows: ImportRow[], opt: ImportOptions): Promise<{ plans: Plan[]; preview: ImportPreview }> {
  if (!rows.length) throw fail('لا صفوف للاستيراد');
  if (rows.length > MAX_IMPORT_ROWS) throw fail(`الحد الأقصى ${MAX_IMPORT_ROWS} صف`);
  const items = (await db.query<{ id: string; code: string | null; name: string }>('SELECT id, internal_code AS code, name FROM fabric_items WHERE company_id=$1', [companyId])).rows;
  const itemByCode = new Map<string, { id: string; name: string }>(); for (const i of items) if (i.code) itemByCode.set(i.code.trim().toLowerCase(), { id: i.id, name: i.name });
  const colors = (await db.query<{ id: string; code: string | null }>('SELECT id, color_code AS code FROM fabric_colors WHERE company_id=$1 OR company_id IS NULL', [companyId])).rows;
  const colorsByCode = new Map<string, string[]>(); for (const c of colors) if (c.code) { const k = c.code.trim().toLowerCase(); (colorsByCode.get(k) ?? colorsByCode.set(k, []).get(k)!).push(c.id); }
  const rolls = await loadStockRolls(db, companyId, {});
  const rollByBarcode = new Map(rolls.map((r) => [r.barcode, r]));
  const seen = new Set<string>(); const priceByItem = new Map<string, number>();
  const plans: Plan[] = [];
  for (const row of rows) {
    const code = String(row.itemCode ?? '').trim(), ccode = String(row.colorCode ?? '').trim(), bc = String(row.barcode ?? '').trim();
    const res: ImportRowResult = { line: row.line, status: 'OK', reason: null, kind: null, label: [code, ccode, bc].filter(Boolean).join(' / ') || `سطر ${row.line}`, affectedRolls: 0, newValue: 0, currency: null, basis: null, sellPrice: null };
    const plan: Plan = { res, rolls: [], groups: [], cost: null, basis: null, currency: null, level: 'ITEM', itemId: null, sellPrice: null };
    const reject = (why: string) => { res.status = 'REJECTED'; res.reason = why; plans.push(plan); };
    const hasCost = row.cost != null && String(row.cost) !== '';
    const hasPrice = row.sellPrice != null && String(row.sellPrice) !== '';
    if (!hasCost && !hasPrice) { reject('لا تكلفة ولا سعر بيع في السطر'); continue; }
    const key = `${code.toLowerCase()}|${ccode.toLowerCase()}|${bc}`;
    if (seen.has(key)) { res.status = 'DUPLICATE'; res.reason = 'سطر مكرر (نفس الخامة واللون والباركود)'; plans.push(plan); continue; }
    let roll: StockRoll | undefined; let item = code ? itemByCode.get(code.toLowerCase()) : undefined;
    if (bc) {
      roll = rollByBarcode.get(bc);
      if (!roll) { reject('الباركود غير موجود في المخزون المتاح/المحجوز'); continue; }
      if (code && item && item.id !== roll.itemId) { reject('الباركود لا يتبع هذه الخامة'); continue; }
      item = { id: roll.itemId, name: roll.itemName };
    } else {
      if (!code) { reject('كود الخامة مطلوب'); continue; }
      if (!item) { reject('كود الخامة غير موجود'); continue; }
    }
    plan.itemId = item!.id;
    let colorIds: string[] | null = null;
    if (ccode && !bc) { colorIds = colorsByCode.get(ccode.toLowerCase()) ?? null; if (!colorIds) { reject('كود اللون غير موجود'); continue; } }
    if (hasPrice) {
      const p = Number(row.sellPrice);
      if (!(p > 0) || !Number.isFinite(p)) { reject('سعر البيع يجب أن يكون أكبر من صفر'); continue; }
      const prev = priceByItem.get(item!.id);
      if (prev != null && prev !== p) { reject('سعر بيع متعارض لنفس الخامة في سطر آخر'); continue; }
      priceByItem.set(item!.id, p); plan.sellPrice = p; res.sellPrice = p;
    }
    if (hasCost) {
      const cost = Number(row.cost); const basis = parseUnit(row.unit); const cur = String(row.currency ?? '').trim().toUpperCase();
      if (!(cost > 0) || !Number.isFinite(cost)) { reject('التكلفة يجب أن تكون أكبر من صفر'); continue; }
      if (!basis) { reject('وحدة القياس يجب أن تكون متر أو كيلو'); continue; }
      if (!ANALYSIS_CURRENCIES.includes(cur)) { reject(`العملة غير معتمدة (${ANALYSIS_CURRENCIES.join('/')})`); continue; }
      plan.cost = cost; plan.basis = basis; plan.currency = cur; res.currency = cur; res.basis = basis;
      if (roll) { plan.rolls = (opt.mode === 'ALL' || !roll.rate) && rateQty(roll, basis) > 0 ? [roll] : []; res.kind = 'ROLL'; }
      else {
        const ids = colorIds ? new Set(colorIds) : null;
        const grp = rolls.filter((r) => r.itemId === item!.id && (!ids || (r.colorId != null && ids.has(r.colorId))));
        plan.groups = [...new Map(grp.map((r) => [`${r.itemId}|${r.colorId ?? ''}`, { itemId: r.itemId, colorId: r.colorId }])).values()];
        if (!plan.groups.length && opt.target === 'EXISTING') { reject('لا أتواب في المخزون لهذه الخامة/اللون'); continue; }
        if (!plan.groups.length) plan.groups = ids ? [...ids].map((c) => ({ itemId: item!.id, colorId: c })) : [{ itemId: item!.id, colorId: null }];
        plan.level = ccode ? 'COLOR' : 'ITEM';
        plan.rolls = opt.target === 'DEFAULT' ? [] : grp.filter((r) => (opt.mode === 'ALL' || !r.rate) && rateQty(r, basis) > 0);
        res.kind = 'GROUP';
      }
      if (roll && opt.target === 'DEFAULT') { reject('تسعير توب بعينه لا يصلح كتكلفة افتراضية؛ اختر «الأتواب الحالية»'); continue; }
      res.affectedRolls = plan.rolls.length; res.newValue = round2(plan.rolls.reduce((s, r) => s + rateQty(r, basis) * cost, 0));
    } else res.kind = 'PRICE_ONLY';
    seen.add(key); // المكرر يُحدَّد مقابل الأسطر الصالحة فقط
    plans.push(plan);
  }
  const ok = plans.filter((p) => p.res.status === 'OK');
  const vm = new Map<string, number>(); for (const p of ok) if (p.currency) vm.set(p.currency, (vm.get(p.currency) ?? 0) + p.res.newValue);
  const dedupRolls = new Map<string, StockRoll & { b: 'METER' | 'KG' }>(); for (const p of ok) for (const r of p.rolls) dedupRolls.set(r.id, { ...r, b: p.basis! });
  return { plans, preview: { rows: plans.map((p) => p.res), summary: {
    total: rows.length, ok: ok.length, rejected: plans.filter((p) => p.res.status === 'REJECTED').length, duplicate: plans.filter((p) => p.res.status === 'DUPLICATE').length,
    affectedRolls: dedupRolls.size, meters: round2([...dedupRolls.values()].reduce((s, r) => s + r.m, 0)), kg: round2([...dedupRolls.values()].reduce((s, r) => s + r.kg, 0)),
    valueByCurrency: [...vm].map(([currency, value]) => ({ currency, value: round2(value) })), priceUpdates: new Set(ok.filter((p) => p.sellPrice != null).map((p) => p.itemId)).size,
    defaultsToSet: ok.filter((p) => p.res.kind === 'GROUP' && (opt.target === 'DEFAULT' || opt.target === 'BOTH')).length } } };
}
export async function previewCostImport(db: Db, companyId: string, rows: ImportRow[], opt: ImportOptions): Promise<ImportPreview> { return (await planImport(db, companyId, rows, opt)).preview; }

/** اعتماد الاستيراد: لا يعدّل الكميات ولا بيانات الأتواب ولا المحاسبة؛ تكلفة إدارية وأسعار بيع افتراضية فقط. يُستدعى داخل معاملة. */
export async function applyCostImport(db: Db, companyId: string, userId: string, rows: ImportRow[], opt: ImportOptions): Promise<{ batchId: string; summary: ImportPreview['summary']; appliedRolls: number; defaultsSet: number; pricesUpdated: number }> {
  const { plans, preview } = await planImport(db, companyId, rows, opt);
  const ok = plans.filter((p) => p.res.status === 'OK');
  if (!ok.length) throw fail('لا سجلات صالحة للاعتماد');
  const batchId = await createBatch(db, companyId, userId, { kind: 'IMPORT', mode: opt.mode, rolls: preview.summary.affectedRolls, items: new Set(ok.map((p) => p.itemId)).size, m: preview.summary.meters, kg: preview.summary.kg, summary: { target: opt.target, mode: opt.mode, rows: preview.summary } });
  const done = new Set<string>(); let applied = 0, defaultsSet = 0;
  for (const p of ok) {
    if (p.cost == null || !p.basis || !p.currency) continue;
    const fresh = p.rolls.filter((r) => !done.has(r.id));
    if (fresh.length) { await insertRollRates(db, companyId, userId, batchId, fresh, p.cost, p.basis, p.currency, 'excel-import'); fresh.forEach((r) => done.add(r.id)); applied += fresh.length; }
    if (p.res.kind === 'GROUP' && (opt.target === 'DEFAULT' || opt.target === 'BOTH')) defaultsSet += await insertDefaults(db, companyId, userId, batchId, p.groups, { level: p.level, effectiveFrom: opt.defaultFrom }, p.cost, p.basis, p.currency, 'excel-import');
  }
  const prices = [...new Map(ok.filter((p) => p.sellPrice != null && p.itemId).map((p) => [p.itemId!, { itemId: p.itemId!, price: p.sellPrice! }])).values()];
  if (prices.length) await setDefaultSellingPrices(db, companyId, userId, prices, 'excel-import');
  return { batchId, summary: preview.summary, appliedRolls: applied, defaultsSet, pricesUpdated: prices.length };
}

/** سجل دفعات التكلفة وأسعار البيع والافتراضيات والاستيراد (المستخدم والتاريخ والقيم السابقة والجديدة). */
export async function listCostBatches(db: Db, companyId: string) {
  const rows = (await db.query<Record<string, unknown>>(
    `SELECT b.id, b.kind, b.mode, b.basis, b.currency_code, b.unit_value::float AS unit_value, b.rolls_count, b.items_count, b.quantity_m::float AS m, b.quantity_kg::float AS kg, b.total_value::float AS total,
            b.summary, b.created_at::text AS at, COALESCE(u.full_name, u.username) AS by,
            (SELECT count(*)::int FROM admin_cost_rates a WHERE a.batch_id=b.id AND a.previous_cost IS NOT NULL) AS replaced
       FROM admin_cost_rates_batches b LEFT JOIN users u ON u.id=b.created_by WHERE b.company_id=$1 ORDER BY b.created_at DESC LIMIT 100`, [companyId])).rows;
  return rows.map((r) => ({ id: String(r.id), kind: String(r.kind), mode: (r.mode as string | null) ?? null, basis: (r.basis as string | null) ?? null, currency: (r.currency_code as string | null) ?? null, unitValue: r.unit_value == null ? null : Number(r.unit_value), rolls: Number(r.rolls_count), items: Number(r.items_count), meters: r.m == null ? null : Number(r.m), kg: r.kg == null ? null : Number(r.kg), total: r.total == null ? null : Number(r.total), summary: r.summary, at: String(r.at), by: (r.by as string | null) ?? null, replaced: Number(r.replaced) }));
}
