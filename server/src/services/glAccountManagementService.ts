import type { Pool, PoolClient } from 'pg';
import { getPool } from '../db/pool.js';
import { insertAuditLog } from './auditLogService.js';
import { ensureCompanyGlCoa, GL_KEYS } from './glCoaService.js';

/**
 * إدارة شجرة الحسابات التشغيلية فوق gl_accounts القائمة (لا نظام موازٍ).
 * كل استعلام مقيَّد بـ company_id (الفرع). لا حذف لحساب عليه حركات، ولا ترحيل لتجميعي، وحسابات النظام محمية.
 */

export type GlAccountType = 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE';
const DEBIT_NATURE = new Set<GlAccountType>(['ASSET', 'EXPENSE']);

/** حسابات رقابية حساسة: لا تُستخدم مباشرة من السندات (تتجاوز وحداتها المرتبطة: عملاء/موردون/خزينة/شركاء/رواتب…). */
export const CONTROL_SYSTEM_KEYS: string[] = [
  GL_KEYS.CASH, GL_KEYS.BANK, GL_KEYS.MOBILE_WALLET, GL_KEYS.CHECKS_RECEIVABLE, GL_KEYS.CHECKS_PENDING_CUSTOMER,
  GL_KEYS.AR, GL_KEYS.AP, GL_KEYS.INVENTORY, GL_KEYS.SUSPENSE_RECEIPT, GL_KEYS.SUSPENSE_PAYMENT,
  GL_KEYS.PAYROLL_EXPENSE, GL_KEYS.PAYROLL_PAYABLE, GL_KEYS.OPENING_BALANCE_EQUITY,
  GL_KEYS.PARTNER_CURRENT, GL_KEYS.PARTNER_DISTRIBUTIONS, GL_KEYS.MANAGEMENT_CURRENT, GL_KEYS.FINANCING_LOANS,
  GL_KEYS.SALES_REVENUE, GL_KEYS.COGS, GL_KEYS.SALES_RETURNS, GL_KEYS.PURCHASE_RETURNS, GL_KEYS.SALES_DISCOUNT_ALLOWANCE,
  GL_KEYS.FX_GAIN_LOSS, GL_KEYS.EXTERNAL_JOB_FEE_EXPENSE, GL_KEYS.EXTERNAL_COMPENSATION,
];

export const GL_CUSTODY_GROUP_KEY = 'GL_CUSTODY_GROUP';
export const GL_PURCHASING_CUSTODY_GROUP_KEY = 'GL_PURCHASING_CUSTODY_GROUP';
export const GL_CUSTODY_DUE_GROUP_KEY = 'GL_CUSTODY_DUE_GROUP';

const err = (message: string, code = 'VALIDATION') => Object.assign(new Error(message), { code });
const r2 = (n: number) => Math.round(n * 100) / 100;

type Db = Pool | PoolClient;

export interface AccountNode {
  id: string; code: string; name: string; parentId: string | null; type: GlAccountType; isPosting: boolean; isActive: boolean;
  voucherUsable: boolean; systemKey: string | null; role: string | null; description: string | null; hasMovements: boolean; childCount: number;
  /** رصيد لكل عملة بطبيعة الحساب (موجب = الجانب الطبيعي). المجموعات تجمع تابعيها بلا تكرار. */
  byCurrency: Record<string, { debit: number; credit: number; balance: number }>;
}

export async function listAccountTree(db: Db, companyId: string, opts: { asOf?: string } = {}): Promise<AccountNode[]> {
  const accs = await db.query(
    `SELECT id, code, name, parent_id, account_type, is_posting, is_active, voucher_usable, system_key, account_role, description
       FROM gl_accounts WHERE company_id = $1 ORDER BY sort_order, code`, [companyId]);
  const params: unknown[] = [companyId];
  let dateCond = '';
  if (opts.asOf && /^\d{4}-\d{2}-\d{2}$/.test(opts.asOf)) { params.push(opts.asOf); dateCond = ` AND je.entry_date <= $2::date`; }
  const sums = await db.query(
    `SELECT jl.gl_account_id AS id, jl.currency_code AS ccy, SUM(jl.debit) AS d, SUM(jl.credit) AS c, COUNT(*) AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id AND je.company_id = jl.company_id
      WHERE jl.company_id = $1 AND je.status = 'POSTED'${dateCond}
      GROUP BY jl.gl_account_id, jl.currency_code`, params);
  const mv = await db.query(`SELECT DISTINCT gl_account_id AS id FROM journal_lines WHERE company_id = $1`, [companyId]);
  const moved = new Set(mv.rows.map((x) => x.id as string));
  const own = new Map<string, Record<string, { debit: number; credit: number }>>();
  for (const s of sums.rows) {
    const m = own.get(s.id as string) ?? {};
    m[String(s.ccy)] = { debit: Number(s.d), credit: Number(s.c) };
    own.set(s.id as string, m);
  }
  const nodes = new Map<string, AccountNode>();
  for (const a of accs.rows) {
    nodes.set(a.id as string, {
      id: a.id, code: a.code, name: a.name, parentId: a.parent_id ?? null, type: a.account_type as GlAccountType, isPosting: !!a.is_posting,
      isActive: a.is_active !== false, voucherUsable: !!a.voucher_usable, systemKey: a.system_key ?? null, role: a.account_role ?? null,
      description: a.description ?? null, hasMovements: moved.has(a.id as string), childCount: 0, byCurrency: {},
    });
  }
  const acc = new Map<string, Record<string, { debit: number; credit: number }>>();
  const add = (id: string, ccy: string, d: number, c: number) => {
    const m = acc.get(id) ?? {}; const x = m[ccy] ?? { debit: 0, credit: 0 };
    x.debit += d; x.credit += c; m[ccy] = x; acc.set(id, m);
  };
  for (const n of nodes.values()) if (n.parentId && nodes.has(n.parentId)) nodes.get(n.parentId)!.childCount++;
  for (const [id, m] of own) {
    for (const [ccy, v] of Object.entries(m)) {
      let cur: string | null = id; let guard = 0;
      while (cur && guard++ < 50) { add(cur, ccy, v.debit, v.credit); cur = nodes.get(cur)?.parentId ?? null; }
    }
  }
  for (const n of nodes.values()) {
    const m = acc.get(n.id) ?? {};
    for (const [ccy, v] of Object.entries(m)) {
      const debit = r2(v.debit), credit = r2(v.credit);
      n.byCurrency[ccy] = { debit, credit, balance: r2(DEBIT_NATURE.has(n.type) ? debit - credit : credit - debit) };
    }
  }
  return [...nodes.values()];
}

async function loadAccount(db: Db, companyId: string, id: string, lock = false) {
  const r = await db.query(`SELECT * FROM gl_accounts WHERE id = $1 AND company_id = $2${lock ? ' FOR UPDATE' : ''}`, [id, companyId]);
  if (!r.rows.length) throw err('الحساب غير موجود في هذا الفرع', 'NOT_FOUND');
  return r.rows[0] as Record<string, any>;
}
const hasMovements = async (db: Db, id: string) => (await db.query(`SELECT 1 FROM journal_lines WHERE gl_account_id = $1 LIMIT 1`, [id])).rows.length > 0;

async function nextCode(db: Db, companyId: string, parent: Record<string, any> | null): Promise<string> {
  const base = parent ? String(parent.code) : '';
  const kids = await db.query(`SELECT code FROM gl_accounts WHERE company_id = $1 AND ${parent ? 'parent_id = $2' : 'parent_id IS NULL'}`, parent ? [companyId, parent.id] : [companyId]);
  const nums = kids.rows.map((k) => String(k.code)).filter((c) => /^\d+$/.test(c)).map((c) => BigInt(c));
  let cand = nums.length ? String(nums.reduce((a, b) => (a > b ? a : b)) + 1n) : (parent ? `${base}01` : '1');
  for (let i = 0; i < 200; i++) {
    const taken = await db.query(`SELECT 1 FROM gl_accounts WHERE company_id = $1 AND code = $2`, [companyId, cand]);
    if (!taken.rows.length) return cand;
    cand = /^\d+$/.test(cand) ? String(BigInt(cand) + 1n) : `${cand}1`;
  }
  throw err('تعذّر توليد كود حساب فريد');
}

export interface CreateAccountInput {
  parentId?: string | null; code?: string | null; name: string; accountType?: GlAccountType; isPosting: boolean; voucherUsable?: boolean; description?: string | null;
}

export async function createAccount(client: PoolClient, companyId: string, userId: string | null, input: CreateAccountInput): Promise<string> {
  await ensureCompanyGlCoa(client, companyId);
  const name = input.name.trim();
  if (!name) throw err('اسم الحساب مطلوب');
  let parent: Record<string, any> | null = null;
  let type = input.accountType;
  if (input.parentId) {
    parent = await loadAccount(client, companyId, input.parentId, true);
    if (parent.is_posting) throw err('الحساب الأب يجب أن يكون تجميعياً (لا يُضاف تحت حساب قابل للترحيل)');
    if (parent.account_role === 'CUSTODY_PERSON') throw err('لا تُضاف حسابات تحت حساب شخص العهدة');
    type = parent.account_type as GlAccountType;
  } else if (!type) throw err('نوع الحساب مطلوب للحساب الرئيسي');
  const dup = await client.query(
    `SELECT 1 FROM gl_accounts WHERE company_id = $1 AND COALESCE(parent_id::text,'') = COALESCE($2::text,'') AND lower(btrim(name)) = lower($3)`,
    [companyId, parent?.id ?? null, name]);
  if (dup.rows.length) throw err('يوجد حساب بالاسم نفسه تحت الأب نفسه', 'DUPLICATE');
  let code = (input.code ?? '').trim();
  if (code) {
    const taken = await client.query(`SELECT 1 FROM gl_accounts WHERE company_id = $1 AND code = $2`, [companyId, code]);
    if (taken.rows.length) throw err('كود الحساب مستخدم', 'DUPLICATE');
  } else code = await nextCode(client, companyId, parent);
  const ins = await client.query(
    `INSERT INTO gl_accounts (company_id, code, name, parent_id, account_type, is_posting, voucher_usable, description, sort_order, created_by_user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,(SELECT COALESCE(MAX(sort_order),0)+1 FROM gl_accounts WHERE company_id=$1),$9) RETURNING id`,
    [companyId, code, name, parent?.id ?? null, type, input.isPosting, input.isPosting ? input.voucherUsable !== false : false, input.description?.trim() || null, userId]);
  const id = ins.rows[0].id as string;
  await insertAuditLog(client, { companyId, userId, action: 'GL_ACCOUNT_CREATED', entityType: 'gl_account', entityId: id, details: { code, name, parentId: parent?.id ?? null, type, isPosting: input.isPosting } });
  return id;
}

export interface UpdateAccountInput {
  name?: string; code?: string; description?: string | null; isPosting?: boolean; voucherUsable?: boolean; parentId?: string | null; accountType?: GlAccountType; reason: string;
}

export async function updateAccount(client: PoolClient, companyId: string, userId: string | null, id: string, input: UpdateAccountInput): Promise<void> {
  const reason = (input.reason ?? '').trim();
  if (reason.length < 3) throw err('سبب التعديل مطلوب');
  const a = await loadAccount(client, companyId, id, true);
  const sys = !!a.system_key || !!a.account_role;
  const moved = await hasMovements(client, id);
  const before: Record<string, unknown> = { code: a.code, name: a.name, parentId: a.parent_id, type: a.account_type, isPosting: a.is_posting, voucherUsable: a.voucher_usable, description: a.description };
  const set: string[] = []; const params: unknown[] = [id, companyId];
  const push = (col: string, v: unknown) => { params.push(v); set.push(`${col} = $${params.length}`); };

  if (input.name !== undefined && input.name.trim() !== a.name) {
    if (sys) throw err('حساب نظام محمي: لا يجوز تعديل اسمه');
    const nm = input.name.trim(); if (!nm) throw err('اسم الحساب مطلوب');
    const dup = await client.query(`SELECT 1 FROM gl_accounts WHERE company_id=$1 AND id<>$2 AND COALESCE(parent_id::text,'')=COALESCE($3::text,'') AND lower(btrim(name))=lower($4)`, [companyId, id, a.parent_id, nm]);
    if (dup.rows.length) throw err('يوجد حساب بالاسم نفسه تحت الأب نفسه', 'DUPLICATE');
    push('name', nm);
  }
  if (input.code !== undefined && input.code.trim() !== a.code) {
    if (sys) throw err('حساب نظام محمي: لا يجوز تعديل كوده');
    const cd = input.code.trim(); if (!cd) throw err('كود الحساب مطلوب');
    const taken = await client.query(`SELECT 1 FROM gl_accounts WHERE company_id=$1 AND code=$2 AND id<>$3`, [companyId, cd, id]);
    if (taken.rows.length) throw err('كود الحساب مستخدم', 'DUPLICATE');
    push('code', cd);
  }
  if (input.description !== undefined) push('description', input.description?.trim() || null);
  if (input.voucherUsable !== undefined) {
    if (sys && input.voucherUsable) throw err('حساب نظام محمي: لا يُفعَّل للسندات المباشرة');
    if (input.voucherUsable && !a.is_posting) throw err('الحساب التجميعي لا يُستخدم بالسندات');
    push('voucher_usable', input.voucherUsable);
  }
  if (input.isPosting !== undefined && input.isPosting !== a.is_posting) {
    if (sys) throw err('حساب نظام محمي: لا يجوز تغيير كونه تجميعياً/قابلاً للترحيل');
    if (a.is_posting && moved) throw err('لا يجوز تحويل حساب عليه حركات إلى تجميعي');
    if (!a.is_posting) {
      const kids = await client.query(`SELECT 1 FROM gl_accounts WHERE parent_id=$1 LIMIT 1`, [id]);
      if (kids.rows.length) throw err('لا يجوز تحويل حساب له تابعون إلى قابل للترحيل');
    } else { push('voucher_usable', false); }
    push('is_posting', input.isPosting);
  }
  if (input.accountType !== undefined && input.accountType !== a.account_type) {
    if (sys) throw err('حساب نظام محمي: لا يجوز تغيير طبيعته');
    if (moved) throw err('لا يجوز تغيير طبيعة حساب عليه حركات محاسبية');
    const kids = await client.query(`SELECT 1 FROM gl_accounts WHERE parent_id=$1 LIMIT 1`, [id]);
    if (kids.rows.length) throw err('لا يجوز تغيير طبيعة حساب له تابعون');
    push('account_type', input.accountType);
  }
  if (input.parentId !== undefined && (input.parentId ?? null) !== (a.parent_id ?? null)) {
    if (sys) throw err('حساب نظام محمي: لا يجوز نقله');
    if (input.parentId) {
      const p = await loadAccount(client, companyId, input.parentId, true);
      if (p.is_posting) throw err('الأب الجديد يجب أن يكون تجميعياً');
      let cur: string | null = p.id; let g = 0;
      while (cur && g++ < 60) { if (cur === id) throw err('لا يجوز نقل الحساب تحت نفسه أو تحت تابعيه'); cur = (await client.query(`SELECT parent_id FROM gl_accounts WHERE id=$1`, [cur])).rows[0]?.parent_id ?? null; }
      if (p.account_type !== (input.accountType ?? a.account_type)) throw err('طبيعة الأب الجديد مختلفة عن طبيعة الحساب');
    }
    push('parent_id', input.parentId ?? null);
  }
  if (!set.length) return;
  set.push('updated_at = now()');
  await client.query(`UPDATE gl_accounts SET ${set.join(', ')} WHERE id = $1 AND company_id = $2`, params);
  const after = await loadAccount(client, companyId, id);
  await insertAuditLog(client, { companyId, userId, action: 'GL_ACCOUNT_UPDATED', entityType: 'gl_account', entityId: id, details: {
    reason, before, after: { code: after.code, name: after.name, parentId: after.parent_id, type: after.account_type, isPosting: after.is_posting, voucherUsable: after.voucher_usable, description: after.description } } });
}

export async function setAccountActive(client: PoolClient, companyId: string, userId: string | null, id: string, active: boolean, reason: string): Promise<void> {
  if ((reason ?? '').trim().length < 3) throw err('سبب التغيير مطلوب');
  const a = await loadAccount(client, companyId, id, true);
  if (a.system_key) throw err('حساب نظام محمي: لا يجوز إيقافه');
  if (a.is_active === active) return;
  if (!active) {
    const kids = await client.query(`SELECT 1 FROM gl_accounts WHERE parent_id=$1 AND is_active LIMIT 1`, [id]);
    if (kids.rows.length) throw err('أوقف الحسابات التابعة أولاً');
    const tree = await listAccountTree(client, companyId);
    const n = tree.find((x) => x.id === id);
    const nonZero = Object.entries(n?.byCurrency ?? {}).filter(([, v]) => Math.abs(v.balance) > 0.004);
    if (nonZero.length) throw err('لا يجوز إيقاف حساب رصيده غير صفري');
  } else if (a.parent_id) {
    const p = await loadAccount(client, companyId, a.parent_id);
    if (p.is_active === false) throw err('فعّل الحساب الأب أولاً');
  }
  await client.query(`UPDATE gl_accounts SET is_active=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [id, companyId, active]);
  await insertAuditLog(client, { companyId, userId, action: active ? 'GL_ACCOUNT_ACTIVATED' : 'GL_ACCOUNT_DEACTIVATED', entityType: 'gl_account', entityId: id, details: { reason, code: a.code, name: a.name } });
}

export async function deleteUnusedAccount(client: PoolClient, companyId: string, userId: string | null, id: string, reason: string): Promise<void> {
  if ((reason ?? '').trim().length < 3) throw err('سبب الحذف مطلوب');
  const a = await loadAccount(client, companyId, id, true);
  if (a.system_key || a.account_role) throw err('حساب نظام محمي: لا يجوز حذفه');
  if (await hasMovements(client, id)) throw err('لا يجوز حذف حساب عليه حركات محاسبية (أوقفه بدلاً من ذلك)');
  if ((await client.query(`SELECT 1 FROM gl_accounts WHERE parent_id=$1 LIMIT 1`, [id])).rows.length) throw err('لا يجوز حذف حساب له تابعون');
  const used = await client.query(`SELECT 1 FROM custody_accounts WHERE gl_account_id=$1 UNION ALL SELECT 1 FROM expense_categories WHERE gl_account_id=$1 LIMIT 1`, [id]);
  if (used.rows.length) throw err('الحساب مربوط بوحدة أخرى فلا يُحذف');
  await client.query(`DELETE FROM gl_accounts WHERE id=$1 AND company_id=$2`, [id, companyId]);
  await insertAuditLog(client, { companyId, userId, action: 'GL_ACCOUNT_DELETED', entityType: 'gl_account', entityId: id, details: { reason, code: a.code, name: a.name } });
}

/** حسابات مسموح التعامل معها مباشرة من سندات القبض والصرف. */
export async function listVoucherUsableAccounts(db: Db, companyId: string) {
  const r = await db.query(
    `WITH RECURSIVE t AS (
       SELECT id, code, name, parent_id, account_type, is_posting, is_active, voucher_usable, system_key, account_role, name::text AS path
         FROM gl_accounts WHERE company_id = $1 AND parent_id IS NULL
       UNION ALL
       SELECT g.id, g.code, g.name, g.parent_id, g.account_type, g.is_posting, g.is_active, g.voucher_usable, g.system_key, g.account_role, t.path || ' ‹ ' || g.name
         FROM gl_accounts g JOIN t ON g.parent_id = t.id WHERE g.company_id = $1)
     SELECT id, code, name, account_type, path FROM t
      WHERE is_posting AND is_active AND voucher_usable AND (account_role IS NULL OR account_role = 'CUSTODY_DUE_PERSON') AND (system_key IS NULL OR NOT (system_key = ANY($2::text[])))
      ORDER BY code`, [companyId, CONTROL_SYSTEM_KEYS]);
  return r.rows.map((x) => ({ id: x.id as string, code: x.code as string, name: x.name as string, type: x.account_type as string, path: x.path as string }));
}

/** يتحقق أن الحساب صالح للاستخدام المباشر بسند (نفس الفرع/قابل للترحيل/فعّال/مفعَّل للسندات/ليس رقابياً ولا عهدة). */
export async function assertVoucherUsableAccount(db: Db, companyId: string, accountId: string | null): Promise<{ id: string; name: string; code: string }> {
  if (!accountId) throw err('اختر الحساب المحاسبي');
  const r = await db.query(`SELECT id, code, name, is_posting, is_active, voucher_usable, system_key, account_role FROM gl_accounts WHERE id=$1 AND company_id=$2`, [accountId, companyId]);
  if (!r.rows.length) throw err('الحساب المحاسبي غير موجود في هذا الفرع');
  const a = r.rows[0];
  if (!a.is_posting) throw err('لا يجوز الترحيل مباشرة إلى حساب تجميعي');
  if (!a.is_active) throw err('الحساب المحاسبي موقوف');
  if (a.account_role && a.account_role !== 'CUSTODY_DUE_PERSON') throw err('حسابات العهد تُدار من وحدة «العهد والتسويات» فقط');
  if (a.system_key && CONTROL_SYSTEM_KEYS.includes(a.system_key)) throw err('حساب رقابي: استخدم الوحدة المرتبطة به (العملاء/الموردون/الخزينة/الشركاء/الرواتب…) بدل السند المباشر');
  if (!a.voucher_usable) throw err('هذا الحساب غير مفعَّل للاستخدام المباشر بالسندات');
  return { id: a.id as string, name: a.name as string, code: a.code as string };
}

/** يُنشئ الحسابات التشغيلية القياسية إن نقصت (idempotent)، ويفعّل مصاريف التشغيل القائمة للسندات المباشرة. */
export async function seedOperatingAccounts(client: PoolClient, companyId: string, userId: string | null): Promise<{ created: string[] }> {
  await ensureCompanyGlCoa(client, companyId);
  const created: string[] = [];
  const parentId = async (code: string) => (await client.query(`SELECT id FROM gl_accounts WHERE company_id=$1 AND code=$2`, [companyId, code])).rows[0]?.id as string | undefined;
  const defs: Array<{ code: string; name: string; parent: string; type: GlAccountType; posting: boolean; key?: string; role?: string; usable?: boolean }> = [
    { code: '1150', name: 'العهد المالية', parent: '11', type: 'ASSET', posting: false, key: GL_CUSTODY_GROUP_KEY, role: 'CUSTODY_GROUP' },
    { code: '1155', name: 'عهد المشتريات', parent: '11', type: 'ASSET', posting: false, key: GL_PURCHASING_CUSTODY_GROUP_KEY, role: 'CUSTODY_GROUP' },
    { code: '1160', name: 'مدينون آخرون', parent: '11', type: 'ASSET', posting: false },
    { code: '1161', name: 'مدينون متنوعون', parent: '1160', type: 'ASSET', posting: true, usable: true },
    { code: '1170', name: 'تأمينات لدى الغير', parent: '11', type: 'ASSET', posting: true, usable: true },
    { code: '1180', name: 'حسابات تحت التسوية (أصول)', parent: '11', type: 'ASSET', posting: true, usable: true },
    { code: '2310', name: 'دائنون آخرون', parent: '21', type: 'LIABILITY', posting: false },
    { code: '2311', name: 'دائنون متنوعون', parent: '2310', type: 'LIABILITY', posting: true, usable: true },
    { code: '2330', name: 'مستحقات أصحاب العهد (مصاريف تجاوزت العهدة)', parent: '21', type: 'LIABILITY', posting: false, key: GL_CUSTODY_DUE_GROUP_KEY, role: 'CUSTODY_DUE_GROUP' },
    { code: '2320', name: 'حسابات تحت التسوية (خصوم)', parent: '21', type: 'LIABILITY', posting: true, usable: true },
    { code: '4290', name: 'إيرادات أخرى', parent: '4', type: 'REVENUE', posting: true, usable: true },
    { code: '6210', name: 'مصاريف شحن وتخليص', parent: '5', type: 'EXPENSE', posting: true, usable: true },
    { code: '6211', name: 'مصاريف حكومية ورسوم', parent: '5', type: 'EXPENSE', posting: true, usable: true },
    { code: '6290', name: 'مصاريف أخرى', parent: '5', type: 'EXPENSE', posting: true, usable: true },
  ];
  for (const d of defs) {
    const exists = await client.query(
      `SELECT 1 FROM gl_accounts WHERE company_id=$1 AND (code=$2 OR ($3::text IS NOT NULL AND system_key=$3))`, [companyId, d.code, d.key ?? null]);
    if (exists.rows.length) continue;
    const p = await parentId(d.parent);
    if (!p) continue;
    await client.query(
      `INSERT INTO gl_accounts (company_id, code, name, parent_id, account_type, is_posting, voucher_usable, system_key, account_role, sort_order, created_by_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,(SELECT COALESCE(MAX(sort_order),0)+1 FROM gl_accounts WHERE company_id=$1),$10)`,
      [companyId, d.code, d.name, p, d.type, d.posting, d.posting && d.usable === true, d.key ?? null, d.role ?? null, userId]);
    created.push(`${d.code} ${d.name}`);
  }
  // مصاريف التشغيل القائمة (نقل/ضيافة/صيانة/إيجار/إدارية) ليست رقابية: تُفعَّل للسندات المباشرة.
  await client.query(
    `UPDATE gl_accounts SET voucher_usable = true WHERE company_id=$1 AND is_posting AND system_key IN ($2,$3,$4,$5,$6)`,
    [companyId, GL_KEYS.OPERATING_EXPENSE_TRANSPORT, GL_KEYS.OPERATING_EXPENSE_HOSPITALITY, GL_KEYS.OPERATING_EXPENSE_MAINTENANCE, GL_KEYS.OPERATING_EXPENSE_RENT, GL_KEYS.OPERATING_EXPENSE_GENERAL]);
  await insertAuditLog(client, { companyId, userId, action: 'GL_OPERATING_ACCOUNTS_SEEDED', entityType: 'gl_account', entityId: null, details: { created } });
  return { created };
}

/** مجموعة العهد (تُنشأ تلقائياً إن لم توجد). */
export async function ensureCustodyGroup(client: PoolClient, companyId: string, userId: string | null, key: string = GL_CUSTODY_GROUP_KEY): Promise<string> {
  let r = await client.query(`SELECT id FROM gl_accounts WHERE company_id=$1 AND system_key=$2`, [companyId, key]);
  if (!r.rows.length) { await seedOperatingAccounts(client, companyId, userId); r = await client.query(`SELECT id FROM gl_accounts WHERE company_id=$1 AND system_key=$2`, [companyId, key]); }
  if (!r.rows.length) throw err('تعذّر إنشاء مجموعة العهد: كود 1150 محجوز لحساب آخر — أعد تسمية الحساب أولاً');
  return r.rows[0].id as string;
}

/* ───── كشف الحساب التفصيلي ───── */
export interface StatementFilters { dateFrom?: string; dateTo?: string; currency?: string; sourceType?: string; search?: string }
export const SOURCE_LABELS: Record<string, string> = {
  VOUCHER: 'سند', VOUCHER_REVERSAL: 'عكس سند', RETURN_INVOICE: 'مرتجع', RETURN_INVOICE_REVERSAL: 'عكس مرتجع', PAYROLL_ACCRUAL: 'استحقاق رواتب', PAYROLL_PAYMENT: 'صرف رواتب',
  PAYROLL_REVERSAL: 'عكس رواتب', MANUAL: 'قيد يدوي', OPENING: 'رصيد افتتاحي', SYSTEM: 'قيد نظام', SALES_INVOICE: 'فاتورة مبيعات', SALES_INVOICE_REVERSAL: 'عكس فاتورة مبيعات',
  PURCHASE_INVOICE: 'فاتورة مشتريات', PURCHASE_INVOICE_REVERSAL: 'عكس فاتورة مشتريات', CUSTOMER_DISCOUNT: 'حسم عميل', CUSTOMER_DISCOUNT_REVERSAL: 'عكس حسم',
  OPERATING_EXPENSE: 'مصروف تشغيلي', OPERATING_EXPENSE_REVERSAL: 'عكس مصروف', EXTERNAL_JOB_FEE: 'أجرة خارجية', EXTERNAL_JOB_FEE_REVERSAL: 'عكس أجرة خارجية', EXTERNAL_JOB_FEE_ADJUSTMENT: 'تسوية فاتورة مصنعية',
  CHECK_DEPOSIT: 'إيداع شيك', CHECK_RETURN: 'ارتجاع شيك', PARTNER_TXN: 'حركة شريك', PARTNER_TXN_REVERSAL: 'عكس حركة شريك',
  LATE_COGS: 'تكلفة متأخرة', LATE_COGS_REVERSAL: 'عكس تكلفة متأخرة',
  COST_ADJUSTMENT: 'فرق تكلفة', COST_ADJUSTMENT_REVERSAL: 'عكس فرق تكلفة',
  CUSTODY_SETTLEMENT: 'تسوية عهدة', CUSTODY_SETTLEMENT_REVERSAL: 'عكس تسوية عهدة',
  CASHBOX_TRANSFER: 'مناقلة بين الصناديق', CASHBOX_TRANSFER_REVERSAL: 'عكس مناقلة بين الصناديق',
};

export async function getAccountStatement(db: Db, companyId: string, accountId: string, f: StatementFilters) {
  const acc = await loadAccount(db, companyId, accountId);
  const tree = await listAccountTree(db, companyId);
  const ids = new Set<string>([accountId]);
  let grew = true;
  while (grew) { grew = false; for (const n of tree) if (n.parentId && ids.has(n.parentId) && !ids.has(n.id)) { ids.add(n.id); grew = true; } }
  const idList = [...ids];
  const nameById = new Map(tree.map((n) => [n.id, `${n.code} ${n.name}`]));
  const type = acc.account_type as GlAccountType;
  const sign = DEBIT_NATURE.has(type) ? 1 : -1;
  const base = `FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id AND je.company_id = jl.company_id
                LEFT JOIN vouchers v ON v.id = je.source_id AND v.company_id = je.company_id AND je.source_type IN ('VOUCHER','VOUCHER_REVERSAL')
               WHERE jl.company_id = $1 AND je.status = 'POSTED' AND jl.gl_account_id = ANY($2::uuid[])`;
  const params: unknown[] = [companyId, idList];
  const ccy = f.currency?.trim().toUpperCase();
  let cond = '';
  if (ccy) { params.push(ccy); cond += ` AND jl.currency_code = $${params.length}`; }
  const opening: Record<string, number> = {};
  if (f.dateFrom) {
    const p2 = [...params, f.dateFrom];
    const o = await db.query(`SELECT jl.currency_code AS ccy, SUM(jl.debit) AS d, SUM(jl.credit) AS c ${base}${cond} AND je.entry_date < $${p2.length}::date GROUP BY jl.currency_code`, p2);
    for (const x of o.rows) opening[String(x.ccy)] = r2(sign * (Number(x.d) - Number(x.c)));
  }
  let pcond = cond; const p3 = [...params];
  if (f.dateFrom) { p3.push(f.dateFrom); pcond += ` AND je.entry_date >= $${p3.length}::date`; }
  if (f.dateTo) { p3.push(f.dateTo); pcond += ` AND je.entry_date <= $${p3.length}::date`; }
  if (f.sourceType) { p3.push(f.sourceType); pcond += ` AND je.source_type = $${p3.length}`; }
  if (f.search?.trim()) { p3.push(`%${f.search.trim()}%`); pcond += ` AND (je.entry_no ILIKE $${p3.length} OR jl.description ILIKE $${p3.length} OR je.description ILIKE $${p3.length} OR v.voucher_no ILIKE $${p3.length})`; }
  const rows = await db.query(
    `SELECT je.id AS entry_id, je.entry_no, je.entry_date, je.created_at, je.source_type, je.source_id, jl.line_no, jl.gl_account_id, jl.description AS line_desc,
            je.description AS entry_desc, jl.debit, jl.credit, jl.currency_code, v.voucher_no, jl.party_type, jl.party_id
       ${base}${pcond} ORDER BY je.entry_date, je.created_at, jl.line_no LIMIT 20001`, p3);
  const truncated = rows.rows.length > 20000;
  const run: Record<string, number> = { ...opening };
  const totals: Record<string, { debit: number; credit: number }> = {};
  const out = rows.rows.slice(0, 20000).map((x) => {
    const c = String(x.currency_code); const d = Number(x.debit), cr = Number(x.credit);
    run[c] = r2((run[c] ?? 0) + sign * (d - cr));
    const t = totals[c] ?? { debit: 0, credit: 0 }; t.debit = r2(t.debit + d); t.credit = r2(t.credit + cr); totals[c] = t;
    const st = String(x.source_type);
    return {
      date: String(x.entry_date).slice(0, 10), entryNo: x.entry_no as string, entryId: x.entry_id as string, sourceType: st, typeLabel: SOURCE_LABELS[st] ?? st,
      description: (x.line_desc || x.entry_desc || '') as string, documentNo: (x.voucher_no ?? x.entry_no) as string, sourceId: (x.source_id ?? null) as string | null,
      voucherId: x.voucher_no ? (x.source_id as string) : null, debit: d, credit: cr, balance: run[c], currency: c,
      accountId: x.gl_account_id as string, accountLabel: nameById.get(x.gl_account_id as string) ?? '',
    };
  });
  return {
    account: { id: acc.id as string, code: acc.code as string, name: acc.name as string, type, isPosting: !!acc.is_posting, isGroup: !acc.is_posting, includedAccounts: idList.length },
    opening, rows: out, totals, closing: run, truncated,
    note: acc.is_posting ? null : 'حساب تجميعي: تُعرض حركات الحسابات التابعة له مرة واحدة دون تكرار.',
  };
}
