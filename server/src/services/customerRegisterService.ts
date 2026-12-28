import type { Pool, PoolClient } from 'pg';
import { CUSTOMER_LEDGER } from './partyBalancesService.js';
import { insertPartyActivityLog } from './partyActivityLogService.js';
import { recordPartyAuditEvent } from './partyAuditLogService.js';

type Db = Pick<Pool, 'query'> | Pick<PoolClient, 'query'>;

const EPS = 0.005;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const UNCLASSIFIED_ID = 'none';
export const UNCLASSIFIED_NAME = 'غير مصنف';
export const MAX_REGISTER_ROWS = 20000;

export interface CustomerCategoryDto { id: string; name: string; sortOrder: number; isActive: boolean }
export interface CustomerCategoryCount extends CustomerCategoryDto { count: number }

export interface RegisterFilters {
  search?: string;
  status?: string;
  salesRepId?: string;
  /** معرّفات التصنيفات (أي منها) و/أو 'none' لغير المصنفين — بدون تكرار العميل بالنتائج. */
  categoryIds?: string[];
  /** عملاء عليهم رصيد (مدين) بأي عملة — يتطلب صلاحية المعلومات المالية. */
  debtorOnly?: boolean;
  /** تحديد يدوي. */
  ids?: string[];
}

export interface CurrencyFinance {
  currency: string;
  /** الرصيد السابق (الافتتاحي) — مدين − دائن للقيود الافتتاحية. */
  previousBalance: number;
  /** قيمة الطلبات/الفواتير (كل المدين خارج الافتتاحي). */
  ordersValue: number;
  /** المدفوعات (كل الدائن خارج الافتتاحي: قبض، تحصيل شيك، مرتجع، حسم). */
  payments: number;
  /** الرصيد المتبقي = السابق + الطلبات − المدفوعات (نفس رصيد كشف الحساب). */
  remaining: number;
}

const round2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100;

/** يضمن وجود التصنيفات الافتراضية للشركة (شركة جديدة بلا ترحيل أولي). */
export async function ensureDefaultCategories(db: Db, companyId: string): Promise<void> {
  const any = await db.query(`SELECT 1 FROM customer_categories WHERE company_id=$1 LIMIT 1`, [companyId]);
  if (any.rows.length) return;
  await db.query(
    `INSERT INTO customer_categories (company_id, name, sort_order)
     VALUES ($1,'حريمي',1),($1,'رجالي',2),($1,'أطفال',3) ON CONFLICT DO NOTHING`,
    [companyId],
  );
}

export async function listCategoriesWithCounts(db: Db, companyId: string): Promise<{ categories: CustomerCategoryCount[]; unclassified: number; total: number }> {
  await ensureDefaultCategories(db, companyId);
  const rows = (await db.query<{ id: string; name: string; sort_order: number; is_active: boolean; n: string }>(
    `SELECT cc.id, cc.name, cc.sort_order, cc.is_active,
            (SELECT count(DISTINCT l.customer_id) FROM customer_category_links l WHERE l.category_id = cc.id AND l.company_id = cc.company_id)::text AS n
       FROM customer_categories cc WHERE cc.company_id=$1 ORDER BY cc.sort_order, cc.name`, [companyId])).rows;
  const tot = (await db.query<{ total: string; unclassified: string }>(
    `SELECT count(*)::text AS total,
            count(*) FILTER (WHERE NOT EXISTS (SELECT 1 FROM customer_category_links l WHERE l.customer_id = c.id))::text AS unclassified
       FROM customers c WHERE c.company_id=$1`, [companyId])).rows[0];
  return {
    categories: rows.map((r) => ({ id: r.id, name: r.name, sortOrder: r.sort_order, isActive: r.is_active, count: Number(r.n) })),
    unclassified: Number(tot.unclassified),
    total: Number(tot.total),
  };
}

export async function createCategory(db: Db, companyId: string, name: string): Promise<CustomerCategoryDto> {
  const n = name.trim();
  if (!n) throw Object.assign(new Error('اسم التصنيف مطلوب'), { code: 'VALIDATION' });
  if (n === UNCLASSIFIED_NAME) throw Object.assign(new Error('«غير مصنف» تصنيف نظامي ثابت'), { code: 'VALIDATION' });
  await ensureDefaultCategories(db, companyId);
  const dup = await db.query(`SELECT 1 FROM customer_categories WHERE company_id=$1 AND lower(name)=lower($2)`, [companyId, n]);
  if (dup.rows.length) throw Object.assign(new Error('يوجد تصنيف بنفس الاسم'), { code: 'DUPLICATE' });
  const r = await db.query<{ id: string; sort_order: number }>(
    `INSERT INTO customer_categories (company_id, name, sort_order)
     VALUES ($1,$2,(SELECT COALESCE(max(sort_order),0)+1 FROM customer_categories WHERE company_id=$1)) RETURNING id, sort_order`, [companyId, n]);
  return { id: r.rows[0].id, name: n, sortOrder: r.rows[0].sort_order, isActive: true };
}

export async function updateCategory(db: Db, companyId: string, id: string, patch: { name?: string; isActive?: boolean }): Promise<CustomerCategoryDto> {
  const cur = await db.query<{ name: string; sort_order: number; is_active: boolean }>(`SELECT name, sort_order, is_active FROM customer_categories WHERE id=$1 AND company_id=$2`, [id, companyId]);
  if (!cur.rows.length) throw Object.assign(new Error('التصنيف غير موجود'), { code: 'NOT_FOUND' });
  const name = patch.name !== undefined ? patch.name.trim() : cur.rows[0].name;
  if (!name) throw Object.assign(new Error('اسم التصنيف مطلوب'), { code: 'VALIDATION' });
  if (name === UNCLASSIFIED_NAME) throw Object.assign(new Error('«غير مصنف» تصنيف نظامي ثابت'), { code: 'VALIDATION' });
  const dup = await db.query(`SELECT 1 FROM customer_categories WHERE company_id=$1 AND lower(name)=lower($2) AND id<>$3`, [companyId, name, id]);
  if (dup.rows.length) throw Object.assign(new Error('يوجد تصنيف بنفس الاسم'), { code: 'DUPLICATE' });
  const isActive = patch.isActive ?? cur.rows[0].is_active;
  await db.query(`UPDATE customer_categories SET name=$3, is_active=$4, updated_at=now() WHERE id=$1 AND company_id=$2`, [id, companyId, name, isActive]);
  return { id, name, sortOrder: cur.rows[0].sort_order, isActive };
}

/** تصنيفات مجموعة عملاء (للقائمة): customerId → [{id,name}] */
export async function categoriesForCustomers(db: Db, companyId: string, customerIds: string[]): Promise<Map<string, Array<{ id: string; name: string }>>> {
  const out = new Map<string, Array<{ id: string; name: string }>>();
  if (!customerIds.length) return out;
  const rows = (await db.query<{ customer_id: string; id: string; name: string }>(
    `SELECT l.customer_id, cc.id, cc.name FROM customer_category_links l
       JOIN customer_categories cc ON cc.id = l.category_id AND cc.company_id = l.company_id
      WHERE l.company_id=$1 AND l.customer_id = ANY($2::uuid[]) ORDER BY cc.sort_order, cc.name`, [companyId, customerIds])).rows;
  for (const r of rows) out.set(r.customer_id, [...(out.get(r.customer_id) ?? []), { id: r.id, name: r.name }]);
  return out;
}

/**
 * يستبدل تصنيفات عميل بالمجموعة المعطاة (فارغة = غير مصنف) ويسجّل التغيير بسجل نشاط العميل (من/إلى) فقط عند وجود تغيير فعلي.
 * لا يمسّ أي حساب أو رصيد أو حركة.
 */
export async function setCustomerCategories(
  db: Db, companyId: string, userId: string | null, customerId: string, categoryIds: string[], opts: { bulk?: boolean } = {},
): Promise<{ changed: boolean; before: string[]; after: string[] }> {
  const cust = await db.query<{ id: string; name: string }>(`SELECT id, name FROM customers WHERE id=$1 AND company_id=$2`, [customerId, companyId]);
  if (!cust.rows.length) throw Object.assign(new Error('العميل غير موجود'), { code: 'NOT_FOUND' });
  const wanted = [...new Set(categoryIds.filter((x) => UUID_RE.test(x)))];
  const valid = wanted.length
    ? (await db.query<{ id: string; name: string }>(`SELECT id, name FROM customer_categories WHERE company_id=$1 AND id = ANY($2::uuid[])`, [companyId, wanted])).rows
    : [];
  if (valid.length !== wanted.length) throw Object.assign(new Error('تصنيف غير معروف'), { code: 'VALIDATION' });
  const before = (await db.query<{ id: string; name: string }>(
    `SELECT cc.id, cc.name FROM customer_category_links l JOIN customer_categories cc ON cc.id = l.category_id
      WHERE l.company_id=$1 AND l.customer_id=$2 ORDER BY cc.name`, [companyId, customerId])).rows;
  const beforeIds = before.map((b) => b.id).sort();
  const afterIds = valid.map((v) => v.id).sort();
  if (beforeIds.join('|') === afterIds.join('|')) return { changed: false, before: before.map((b) => b.name), after: valid.map((v) => v.name) };
  await db.query(`DELETE FROM customer_category_links WHERE company_id=$1 AND customer_id=$2`, [companyId, customerId]);
  for (const v of valid) {
    await db.query(`INSERT INTO customer_category_links (company_id, customer_id, category_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`, [companyId, customerId, v.id]);
  }
  const fmt = (names: string[]) => (names.length ? names.sort().join('، ') : UNCLASSIFIED_NAME);
  const beforeNames = before.map((b) => b.name);
  const afterNames = valid.map((v) => v.name);
  const desc = `${opts.bulk ? 'تصنيف جماعي' : 'تعديل تصنيف العميل'}: من «${fmt([...beforeNames])}» إلى «${fmt([...afterNames])}»`;
  const partyLogId = await insertPartyActivityLog(db, {
    companyId, partyType: 'CUSTOMER', partyId: customerId, partyName: cust.rows[0].name,
    activityType: 'CATEGORY_CHANGED',
    description: desc,
    userId,
  });
  await recordPartyAuditEvent(db, {
    companyId, userId, partyType: 'CUSTOMER', partyId: customerId, partyName: cust.rows[0].name,
    action: 'CATEGORY_CHANGED', categoryGroup: 'ADMIN', entityType: 'customer', entityId: customerId,
    referenceType: 'CUSTOMER', referenceId: customerId, status: 'ACTIVE', description: desc,
    before: { categories: beforeNames },
    after: { categories: afterNames },
    partyLogId,
  });
  return { changed: true, before: beforeNames, after: afterNames };
}

/** شروط التصفية المشتركة بين القائمة والطباعة والتصدير (كلها على الخادم). التطبيق على الجدول c = customers. */
export async function buildRegisterWhere(
  db: Db, companyId: string, f: RegisterFilters,
): Promise<{ where: string; params: unknown[] }> {
  const conds: string[] = ['c.company_id = $1'];
  const params: unknown[] = [companyId];
  const add = (v: unknown) => { params.push(v); return `$${params.length}`; };
  const search = f.search?.trim();
  if (search) { const p = add(`%${search}%`); conds.push(`(c.name ILIKE ${p} OR c.code ILIKE ${p} OR c.phone ILIKE ${p})`); }
  if (f.status === 'active') conds.push('c.is_active = true');
  else if (f.status === 'inactive') conds.push('c.is_active = false');
  if (f.salesRepId === 'none') conds.push('c.sales_rep_id IS NULL');
  else if (f.salesRepId && UUID_RE.test(f.salesRepId)) conds.push(`c.sales_rep_id = ${add(f.salesRepId)}::uuid`);
  if (f.categoryIds?.length) {
    const parts: string[] = [];
    const real = f.categoryIds.filter((x) => UUID_RE.test(x));
    if (real.length) parts.push(`EXISTS (SELECT 1 FROM customer_category_links l WHERE l.customer_id = c.id AND l.category_id = ANY(${add(real)}::uuid[]))`);
    if (f.categoryIds.includes(UNCLASSIFIED_ID)) parts.push(`NOT EXISTS (SELECT 1 FROM customer_category_links l WHERE l.customer_id = c.id)`);
    if (parts.length) conds.push(`(${parts.join(' OR ')})`);
  }
  if (f.ids?.length) conds.push(`c.id = ANY(${add(f.ids.filter((x) => UUID_RE.test(x)))}::uuid[])`);
  if (f.debtorOnly) {
    const ids = (await db.query<{ party_id: string }>(
      `SELECT party_id FROM (SELECT party_id, currency_code, SUM(debit) - SUM(credit) AS bal FROM (${CUSTOMER_LEDGER}) l WHERE party_id IS NOT NULL GROUP BY party_id, currency_code) g
        WHERE bal > ${EPS} GROUP BY party_id`, [companyId])).rows.map((r) => r.party_id);
    conds.push(`c.id = ANY(${add(ids)}::uuid[])`);
  }
  return { where: conds.join(' AND '), params };
}

/** المعلومات المالية لكل عميل ولكل عملة، بنفس مصادر كشف الحساب حرفياً (دون تحويل بين العملات ودون تغيير آلية الحساب). */
export async function getCustomersFinance(db: Db, companyId: string, customerIds: string[]): Promise<Map<string, CurrencyFinance[]>> {
  const out = new Map<string, CurrencyFinance[]>();
  if (!customerIds.length) return out;
  const rows = (await db.query<{ party_id: string; currency_code: string; opening: string; orders: string; payments: string }>(
    `SELECT party_id, currency_code,
            COALESCE(SUM(debit - credit) FILTER (WHERE kind = 'OPENING'), 0) AS opening,
            COALESCE(SUM(debit) FILTER (WHERE kind <> 'OPENING'), 0) AS orders,
            COALESCE(SUM(credit) FILTER (WHERE kind <> 'OPENING'), 0) AS payments
       FROM (${CUSTOMER_LEDGER}) l WHERE party_id = ANY($2::uuid[]) GROUP BY party_id, currency_code ORDER BY party_id, currency_code`,
    [companyId, customerIds])).rows;
  for (const r of rows) {
    const previousBalance = round2(Number(r.opening));
    const ordersValue = round2(Number(r.orders));
    const payments = round2(Number(r.payments));
    const remaining = round2(previousBalance + ordersValue - payments);
    if (Math.abs(previousBalance) < EPS && Math.abs(ordersValue) < EPS && Math.abs(payments) < EPS) continue;
    out.set(r.party_id, [...(out.get(r.party_id) ?? []), { currency: r.currency_code, previousBalance, ordersValue, payments, remaining }]);
  }
  return out;
}

export interface RegisterRow {
  id: string; code: string; name: string; phone: string | null; address: string | null; notes: string | null; email: string | null;
  isActive: boolean; salesRepId: string | null; salesRepName: string | null;
  telegramEnabled: boolean; telegramChatId: string | null; telegramLabel: string | null;
  createdAt: string; updatedAt: string;
  categories: Array<{ id: string; name: string }>;
  finance?: CurrencyFinance[];
}

/** صفوف السجل (مع التصنيفات، والمالية فقط إن سُمح بها). التحديد/التصفية على الخادم؛ pageSize=0 يعني بلا ترقيم (للطباعة/التصدير). */
export async function queryRegister(
  db: Db, companyId: string, f: RegisterFilters, opts: { page?: number; pageSize?: number; withFinance: boolean },
): Promise<{ rows: RegisterRow[]; total: number }> {
  const { where, params } = await buildRegisterWhere(db, companyId, f);
  const total = Number((await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM customers c WHERE ${where}`, params)).rows[0].n);
  const paged = (opts.pageSize ?? 0) > 0;
  const limitSql = paged ? `LIMIT $${params.length + 1} OFFSET $${params.length + 2}` : `LIMIT ${MAX_REGISTER_ROWS}`;
  const qParams = paged ? [...params, opts.pageSize, ((opts.page ?? 1) - 1) * (opts.pageSize ?? 0)] : params;
  const rs = (await db.query<Record<string, any>>(
    `SELECT c.id, c.code, c.name, c.phone, c.email, c.address, c.notes, c.telegram_chat_id, c.telegram_enabled, c.telegram_label,
            c.is_active, c.created_at, c.updated_at, c.sales_rep_id, e.full_name AS sales_rep_name
       FROM customers c LEFT JOIN sales_reps e ON e.id = c.sales_rep_id AND e.company_id = c.company_id
      WHERE ${where} ORDER BY c.name ASC, c.id ASC ${limitSql}`, qParams)).rows;
  const ids = rs.map((r) => r.id as string);
  const cats = await categoriesForCustomers(db, companyId, ids);
  const fin = opts.withFinance ? await getCustomersFinance(db, companyId, ids) : null;
  const rows: RegisterRow[] = rs.map((r) => ({
    id: r.id, code: r.code, name: r.name, phone: r.phone, email: r.email, address: r.address, notes: r.notes,
    isActive: r.is_active, salesRepId: r.sales_rep_id, salesRepName: r.sales_rep_name,
    telegramEnabled: Boolean(r.telegram_enabled), telegramChatId: r.telegram_chat_id, telegramLabel: r.telegram_label,
    createdAt: r.created_at, updatedAt: r.updated_at,
    categories: cats.get(r.id) ?? [],
    ...(fin ? { finance: fin.get(r.id) ?? [] } : {}),
  }));
  return { rows, total };
}

/** إجماليات الصفوف المطابقة لكل عملة (تُحسب على الخادم لكامل النتيجة لا لصفحة واحدة). */
export async function financeTotals(db: Db, companyId: string, f: RegisterFilters): Promise<Array<CurrencyFinance & { customers: number; owedToUs: number; weOwe: number }>> {
  const { where, params } = await buildRegisterWhere(db, companyId, f);
  const ids = (await db.query<{ id: string }>(`SELECT c.id FROM customers c WHERE ${where} LIMIT ${MAX_REGISTER_ROWS}`, params)).rows.map((r) => r.id);
  const fin = await getCustomersFinance(db, companyId, ids);
  const tot = new Map<string, CurrencyFinance & { customers: number; owedToUs: number; weOwe: number }>();
  for (const list of fin.values()) for (const x of list) {
    const t = tot.get(x.currency) ?? { currency: x.currency, previousBalance: 0, ordersValue: 0, payments: 0, remaining: 0, customers: 0, owedToUs: 0, weOwe: 0 };
    if (x.remaining > 0) t.owedToUs = round2(t.owedToUs + x.remaining);
    else t.weOwe = round2(t.weOwe - x.remaining);
    t.previousBalance = round2(t.previousBalance + x.previousBalance);
    t.ordersValue = round2(t.ordersValue + x.ordersValue);
    t.payments = round2(t.payments + x.payments);
    t.remaining = round2(t.remaining + x.remaining);
    t.customers += 1;
    tot.set(x.currency, t);
  }
  return [...tot.values()].sort((a, b) => a.currency.localeCompare(b.currency));
}
