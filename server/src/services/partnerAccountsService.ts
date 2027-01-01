import type { PoolClient } from 'pg';
import { z } from 'zod';
import { ensureCompanyPartnerCoa, ensureCompanyOpeningBalanceGlAccount, getGlAccountIdByKey, GL_KEYS } from './glCoaService.js';
import { postPartnerTxnToGl, reversePartnerTxnGl } from './glPostingService.js';
import { insertAuditLog } from './auditLogService.js';
import { generateSequentialDocumentNo } from '../utils/documentNumbers.js';
import { todayYmd } from '../utils/businessDate.js';
import {
  acquireClientRequestLock,
  assertMatchingClientRequestHash,
  computeClientRequestHash,
} from '../utils/clientRequestIdempotency.js';

/**
 * الشركاء والتمويل: حسابات جارية (شريك / إدارة / جهة تمويل) على دفتر اليومية الحالي.
 * - الرصيد = مجموع (دائن − مدين) لسطور القيود المرحّلة بنوع طرف PARTNER ومعرّف الحساب. موجب = للشريك عند الشركة، سالب = على الشريك.
 * - لا جدول أرصدة موازٍ: كل شيء من journal_lines. حركات الخزينة (إيداع/سحب/تسديد/تحصيل) تمر بسندات القبض والصرف القائمة.
 */

type Db = Pick<PoolClient, 'query'>;
const fail = (message: string, code = 'VALIDATION'): never => { throw Object.assign(new Error(message), { code }); };
const r2 = (n: number) => Math.round(n * 100) / 100;

export const PARTNER_KINDS = ['PARTNER', 'MANAGEMENT', 'FINANCER'] as const;
export const PARTNER_CLASSIFICATIONS = ['EQUITY_CURRENT', 'MANAGEMENT_CURRENT', 'LOAN'] as const;
export type PartnerKind = (typeof PARTNER_KINDS)[number];
export type PartnerClassification = (typeof PARTNER_CLASSIFICATIONS)[number];
export const PARTNER_TXN_TYPES = ['OPENING', 'COMPANY_EXPENSE_BY_PARTNER', 'TRANSFER', 'PROFIT_ALLOCATION', 'ADJUSTMENT'] as const;
export type PartnerTxnType = (typeof PARTNER_TXN_TYPES)[number];

export const partnerCreateSchema = z.object({
  name: z.string().trim().min(2, 'اسم الحساب مطلوب').max(150),
  kind: z.enum(PARTNER_KINDS),
  /** لنوع «شريك» فقط: جاري حقوق ملكية (افتراضي) أو تمويل بصفة قرض. */
  classification: z.enum(['EQUITY_CURRENT', 'LOAN']).optional(),
  phone: z.string().trim().max(60).optional().nullable(),
  ownershipPercent: z.coerce.number().min(0).max(100).optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});
export const partnerUpdateSchema = z.object({
  name: z.string().trim().min(2).max(150).optional(),
  phone: z.string().trim().max(60).optional().nullable(),
  ownershipPercent: z.coerce.number().min(0).max(100).optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
  isActive: z.boolean().optional(),
});
export const partnerTxnSchema = z.object({
  clientRequestId: z.string().uuid('معرّف الطلب غير صالح').toLowerCase().optional().nullable(),
  txnType: z.enum(PARTNER_TXN_TYPES),
  partnerId: z.string().uuid(),
  counterPartnerId: z.string().uuid().optional().nullable(),
  counterGlAccountId: z.string().uuid().optional().nullable(),
  /** CREDIT = دائن للشريك (له)، DEBIT = مدين عليه. تُحدَّد تلقائياً لبعض الأنواع. */
  direction: z.enum(['CREDIT', 'DEBIT']).optional(),
  amount: z.coerce.number().positive('المبلغ يجب أن يكون أكبر من صفر'),
  currencyCode: z.string().trim().min(2).max(10),
  txnDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'التاريخ غير صالح').optional(),
  description: z.string().trim().max(500).optional().nullable(),
  referenceNo: z.string().trim().max(80).optional().nullable(),
  decisionRef: z.string().trim().max(120).optional().nullable(),
});
export type PartnerTxnInput = z.infer<typeof partnerTxnSchema>;

export interface PartnerAccountRow {
  id: string; code: string; name: string; kind: PartnerKind; classification: PartnerClassification;
  glAccountId: string; glAccountCode: string | null; glAccountName: string | null;
  phone: string | null; ownershipPercent: number | null; notes: string | null; isActive: boolean; createdAt: string;
  /** صافي الرصيد لكل عملة: موجب = للشريك (دائن)، سالب = على الشريك (مدين) */
  balances: Record<string, number>;
}

const SELECT_PARTNER = `
  SELECT pa.id, pa.code, pa.name, pa.kind, pa.classification, pa.gl_account_id, ga.code AS gl_code, ga.name AS gl_name,
         pa.phone, pa.ownership_percent::float AS ownership_percent, pa.notes, pa.is_active, pa.created_at::text AS created_at
    FROM partner_accounts pa JOIN gl_accounts ga ON ga.id = pa.gl_account_id`;

function mapPartner(r: Record<string, unknown>, balances: Record<string, number>): PartnerAccountRow {
  return {
    id: String(r.id), code: String(r.code), name: String(r.name), kind: r.kind as PartnerKind, classification: r.classification as PartnerClassification,
    glAccountId: String(r.gl_account_id), glAccountCode: (r.gl_code as string | null) ?? null, glAccountName: (r.gl_name as string | null) ?? null,
    phone: (r.phone as string | null) ?? null, ownershipPercent: r.ownership_percent == null ? null : Number(r.ownership_percent), notes: (r.notes as string | null) ?? null,
    isActive: Boolean(r.is_active), createdAt: String(r.created_at), balances,
  };
}

async function balancesByPartner(db: Db, companyId: string, partnerId?: string): Promise<Map<string, Record<string, number>>> {
  const res = await db.query<{ party_id: string; currency_code: string; bal: string }>(
    `SELECT jl.party_id, jl.currency_code, SUM(jl.credit - jl.debit)::text AS bal
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id AND je.company_id = jl.company_id
      WHERE jl.company_id = $1 AND jl.party_type = 'PARTNER' AND je.status = 'POSTED' AND ($2::uuid IS NULL OR jl.party_id = $2::uuid)
      GROUP BY jl.party_id, jl.currency_code`,
    [companyId, partnerId ?? null],
  );
  const out = new Map<string, Record<string, number>>();
  for (const r of res.rows) {
    const m = out.get(r.party_id) ?? {};
    m[r.currency_code] = r2(Number(r.bal));
    out.set(r.party_id, m);
  }
  return out;
}

async function accountIdForClassification(db: PoolClient, companyId: string, c: PartnerClassification): Promise<string> {
  await ensureCompanyPartnerCoa(db, companyId);
  const key = c === 'EQUITY_CURRENT' ? GL_KEYS.PARTNER_CURRENT : c === 'MANAGEMENT_CURRENT' ? GL_KEYS.MANAGEMENT_CURRENT : GL_KEYS.FINANCING_LOANS;
  return getGlAccountIdByKey(db, companyId, key);
}

export async function createPartnerAccount(db: PoolClient, companyId: string, userId: string | null, input: z.infer<typeof partnerCreateSchema>): Promise<PartnerAccountRow> {
  const classification: PartnerClassification = input.kind === 'MANAGEMENT' ? 'MANAGEMENT_CURRENT'
    : input.kind === 'FINANCER' ? 'LOAN'
    : (input.classification ?? 'EQUITY_CURRENT');
  const dup = await db.query(`SELECT 1 FROM partner_accounts WHERE company_id=$1 AND kind=$2 AND lower(btrim(name))=lower(btrim($3))`, [companyId, input.kind, input.name]);
  if (dup.rows.length) fail('يوجد حساب بنفس الاسم والنوع مسبقاً', 'DUPLICATE');
  const glId = await accountIdForClassification(db, companyId, classification);
  const code = await generateSequentialDocumentNo(db, companyId, 'PARTNER_ACCOUNT');
  const ins = await db.query<{ id: string }>(
    `INSERT INTO partner_accounts (company_id, code, name, kind, classification, gl_account_id, phone, ownership_percent, notes, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [companyId, code, input.name, input.kind, classification, glId, input.phone || null, input.kind === 'PARTNER' ? (input.ownershipPercent ?? null) : null, input.notes || null, userId],
  );
  await insertAuditLog(db as never, { companyId, userId, action: 'PARTNER_ACCOUNT_CREATED', entityType: 'partner_account', entityId: ins.rows[0].id, details: { code, name: input.name, kind: input.kind, classification } });
  return (await getPartnerAccount(db, companyId, ins.rows[0].id))!;
}

export async function getPartnerAccount(db: Db, companyId: string, id: string): Promise<PartnerAccountRow | null> {
  const r = await db.query(`${SELECT_PARTNER} WHERE pa.id=$1 AND pa.company_id=$2`, [id, companyId]);
  if (!r.rows.length) return null;
  const b = await balancesByPartner(db, companyId, id);
  return mapPartner(r.rows[0], b.get(id) ?? {});
}

export async function updatePartnerAccount(db: PoolClient, companyId: string, userId: string | null, id: string, input: z.infer<typeof partnerUpdateSchema>): Promise<PartnerAccountRow> {
  const cur = await db.query<{ kind: string; name: string }>(`SELECT kind, name FROM partner_accounts WHERE id=$1 AND company_id=$2 FOR UPDATE`, [id, companyId]);
  if (!cur.rows.length) fail('الحساب غير موجود', 'NOT_FOUND');
  if (input.name && input.name.toLowerCase() !== cur.rows[0].name.toLowerCase()) {
    const dup = await db.query(`SELECT 1 FROM partner_accounts WHERE company_id=$1 AND kind=$2 AND lower(btrim(name))=lower(btrim($3)) AND id<>$4`, [companyId, cur.rows[0].kind, input.name, id]);
    if (dup.rows.length) fail('يوجد حساب بنفس الاسم والنوع مسبقاً', 'DUPLICATE');
  }
  await db.query(
    `UPDATE partner_accounts SET name=COALESCE($3,name), phone=CASE WHEN $4::boolean THEN $5 ELSE phone END,
            ownership_percent=CASE WHEN $6::boolean THEN $7 ELSE ownership_percent END, notes=CASE WHEN $8::boolean THEN $9 ELSE notes END,
            is_active=COALESCE($10,is_active), updated_at=now()
      WHERE id=$1 AND company_id=$2`,
    [id, companyId, input.name ?? null, input.phone !== undefined, input.phone ?? null, input.ownershipPercent !== undefined, input.ownershipPercent ?? null, input.notes !== undefined, input.notes ?? null, input.isActive ?? null],
  );
  await insertAuditLog(db as never, { companyId, userId, action: 'PARTNER_ACCOUNT_UPDATED', entityType: 'partner_account', entityId: id, details: { ...input } });
  return (await getPartnerAccount(db, companyId, id))!;
}

export async function listPartnerAccounts(db: Db, companyId: string, f: { kind?: string; search?: string; active?: 'true' | 'false' | 'all' } = {}): Promise<PartnerAccountRow[]> {
  const where: string[] = ['pa.company_id = $1'];
  const params: unknown[] = [companyId];
  if (f.kind && (PARTNER_KINDS as readonly string[]).includes(f.kind)) { params.push(f.kind); where.push(`pa.kind = $${params.length}`); }
  if (f.search?.trim()) { params.push(`%${f.search.trim()}%`); where.push(`(pa.name ILIKE $${params.length} OR pa.code ILIKE $${params.length} OR COALESCE(pa.phone,'') ILIKE $${params.length})`); }
  if (f.active === 'true' || f.active === undefined) where.push('pa.is_active = true');
  else if (f.active === 'false') where.push('pa.is_active = false');
  const rows = (await db.query(`${SELECT_PARTNER} WHERE ${where.join(' AND ')} ORDER BY pa.kind, pa.name`, params)).rows;
  const bal = await balancesByPartner(db, companyId);
  return rows.map((r) => mapPartner(r, bal.get(String(r.id)) ?? {}));
}

export interface PartnerSummary {
  byCurrency: Record<string, {
    toPartners: number; byPartners: number; net: number;
    byKind: Record<string, { toPartners: number; byPartners: number }>;
    byClassification: Record<string, { toPartners: number; byPartners: number }>;
  }>;
}

/** إجماليات المستحقات للشركاء وعليهم — مستقلة لكل عملة، ومصنّفة بالنوع وبطبيعة الرصيد محاسبياً. */
export async function getPartnersSummary(db: Db, companyId: string, f: { kind?: string } = {}): Promise<PartnerSummary> {
  const rows = await listPartnerAccounts(db, companyId, { kind: f.kind, active: 'all' });
  const out: PartnerSummary = { byCurrency: {} };
  for (const p of rows) {
    for (const [ccy, bal] of Object.entries(p.balances)) {
      if (Math.abs(bal) < 0.005) continue;
      const c = (out.byCurrency[ccy] ??= { toPartners: 0, byPartners: 0, net: 0, byKind: {}, byClassification: {} });
      const to = bal > 0 ? bal : 0, by = bal < 0 ? -bal : 0;
      c.toPartners = r2(c.toPartners + to); c.byPartners = r2(c.byPartners + by); c.net = r2(c.net + bal);
      const k = (c.byKind[p.kind] ??= { toPartners: 0, byPartners: 0 }); k.toPartners = r2(k.toPartners + to); k.byPartners = r2(k.byPartners + by);
      const cl = (c.byClassification[p.classification] ??= { toPartners: 0, byPartners: 0 }); cl.toPartners = r2(cl.toPartners + to); cl.byPartners = r2(cl.byPartners + by);
    }
  }
  return out;
}

export interface StatementRow {
  date: string; entryNo: string; reference: string; sourceType: string; description: string; currency: string;
  debit: number; credit: number; balance: number;
}
export interface PartnerStatement {
  partner: PartnerAccountRow;
  from: string | null; to: string | null;
  currencies: string[];
  opening: Record<string, number>;
  rows: StatementRow[];
  totals: Record<string, { debit: number; credit: number; closing: number }>;
}

export async function getPartnerStatement(db: Db, companyId: string, id: string, f: { from?: string; to?: string; currency?: string } = {}): Promise<PartnerStatement> {
  const partner = await getPartnerAccount(db, companyId, id);
  if (!partner) fail('الحساب غير موجود', 'NOT_FOUND');
  const from = f.from && /^\d{4}-\d{2}-\d{2}$/.test(f.from) ? f.from : null;
  const to = f.to && /^\d{4}-\d{2}-\d{2}$/.test(f.to) ? f.to : null;
  const ccy = f.currency?.trim().toUpperCase() || null;
  const lines = (await db.query<{
    entry_date: string; entry_no: string; source_type: string; entry_desc: string | null; line_desc: string | null; debit: string; credit: string; currency_code: string; voucher_no: string | null; txn_no: string | null;
  }>(
    `SELECT je.entry_date::text AS entry_date, je.entry_no, je.source_type, je.description AS entry_desc, jl.description AS line_desc,
            jl.debit::text, jl.credit::text, jl.currency_code, v.voucher_no, pt.txn_no
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id AND je.company_id = jl.company_id
       LEFT JOIN vouchers v ON v.id = je.source_id AND je.source_type IN ('VOUCHER','VOUCHER_REVERSAL')
       LEFT JOIN partner_transactions pt ON pt.id = je.source_id AND je.source_type IN ('PARTNER_TXN','PARTNER_TXN_REVERSAL')
      WHERE jl.company_id = $1 AND jl.party_type = 'PARTNER' AND jl.party_id = $2 AND je.status = 'POSTED'
        AND ($3::text IS NULL OR jl.currency_code = $3)
      ORDER BY je.entry_date, je.posted_at, jl.line_no`,
    [companyId, id, ccy],
  )).rows;

  const opening: Record<string, number> = {};
  const running: Record<string, number> = {};
  const totals: Record<string, { debit: number; credit: number; closing: number }> = {};
  const rows: StatementRow[] = [];
  const currencies = new Set<string>();
  for (const l of lines) {
    const c = l.currency_code;
    currencies.add(c);
    const d = Number(l.debit), cr = Number(l.credit);
    if (from && l.entry_date < from) { opening[c] = r2((opening[c] ?? 0) + cr - d); running[c] = opening[c]; continue; }
    if (to && l.entry_date > to) continue;
    running[c] = r2((running[c] ?? opening[c] ?? 0) + cr - d);
    const t = (totals[c] ??= { debit: 0, credit: 0, closing: 0 });
    t.debit = r2(t.debit + d); t.credit = r2(t.credit + cr); t.closing = running[c];
    const sourceLabel = l.source_type.endsWith('REVERSAL') ? 'عكس' : l.source_type === 'VOUCHER' ? 'سند' : 'حركة';
    rows.push({
      date: l.entry_date, entryNo: l.entry_no, reference: l.voucher_no || l.txn_no || l.entry_no, sourceType: l.source_type,
      description: `${sourceLabel}: ${l.line_desc || l.entry_desc || ''}`.trim(), currency: c, debit: d, credit: cr, balance: running[c],
    });
  }
  for (const c of currencies) { totals[c] ??= { debit: 0, credit: 0, closing: running[c] ?? opening[c] ?? 0 }; opening[c] ??= 0; }
  return { partner: partner!, from, to, currencies: [...currencies].sort(), opening, rows, totals };
}

/* ───────────────────────── حركات بلا خزينة ───────────────────────── */

export interface PartnerTxnRow {
  id: string; txnNo: string; txnType: PartnerTxnType; partnerId: string; partnerName: string; counterPartnerId: string | null; counterPartnerName: string | null;
  counterGlAccountId: string | null; counterGlAccountName: string | null; direction: 'CREDIT' | 'DEBIT'; amount: number; currencyCode: string; txnDate: string;
  description: string | null; referenceNo: string | null; decisionRef: string | null; status: 'DRAFT' | 'POSTED' | 'CANCELLED'; createdAt: string; cancelReason: string | null;
}

const SELECT_TXN = `
  SELECT t.id, t.txn_no, t.txn_type, t.partner_id, p.name AS partner_name, t.counter_partner_id, cp.name AS counter_partner_name,
         t.counter_gl_account_id, cg.name AS counter_gl_name, t.direction, t.amount::float AS amount, t.currency_code, t.txn_date::text AS txn_date,
         t.description, t.reference_no, t.decision_ref, t.status, t.created_at::text AS created_at, t.cancel_reason
    FROM partner_transactions t
    JOIN partner_accounts p ON p.id = t.partner_id
    LEFT JOIN partner_accounts cp ON cp.id = t.counter_partner_id
    LEFT JOIN gl_accounts cg ON cg.id = t.counter_gl_account_id`;

function mapTxn(r: Record<string, unknown>): PartnerTxnRow {
  return {
    id: String(r.id), txnNo: String(r.txn_no), txnType: r.txn_type as PartnerTxnType, partnerId: String(r.partner_id), partnerName: String(r.partner_name),
    counterPartnerId: (r.counter_partner_id as string | null) ?? null, counterPartnerName: (r.counter_partner_name as string | null) ?? null,
    counterGlAccountId: (r.counter_gl_account_id as string | null) ?? null, counterGlAccountName: (r.counter_gl_name as string | null) ?? null,
    direction: r.direction as 'CREDIT' | 'DEBIT', amount: Number(r.amount), currencyCode: String(r.currency_code), txnDate: String(r.txn_date),
    description: (r.description as string | null) ?? null, referenceNo: (r.reference_no as string | null) ?? null, decisionRef: (r.decision_ref as string | null) ?? null,
    status: r.status as PartnerTxnRow['status'], createdAt: String(r.created_at), cancelReason: (r.cancel_reason as string | null) ?? null,
  };
}

export async function listPartnerTxns(db: Db, companyId: string, f: { partnerId?: string; status?: string; type?: string; from?: string; to?: string } = {}): Promise<PartnerTxnRow[]> {
  const where: string[] = ['t.company_id = $1'];
  const params: unknown[] = [companyId];
  if (f.partnerId) { params.push(f.partnerId); where.push(`(t.partner_id = $${params.length} OR t.counter_partner_id = $${params.length})`); }
  if (f.status) { params.push(f.status); where.push(`t.status = $${params.length}`); }
  if (f.type) { params.push(f.type); where.push(`t.txn_type = $${params.length}`); }
  if (f.from) { params.push(f.from); where.push(`t.txn_date >= $${params.length}::date`); }
  if (f.to) { params.push(f.to); where.push(`t.txn_date <= $${params.length}::date`); }
  return (await db.query(`${SELECT_TXN} WHERE ${where.join(' AND ')} ORDER BY t.txn_date DESC, t.created_at DESC LIMIT 500`, params)).rows.map(mapTxn);
}

async function loadTxn(db: Db, companyId: string, id: string): Promise<PartnerTxnRow | null> {
  const r = await db.query(`${SELECT_TXN} WHERE t.id=$1 AND t.company_id=$2`, [id, companyId]);
  return r.rows.length ? mapTxn(r.rows[0]) : null;
}

/** يتحقق من الحركة ويحدّد الاتجاه/الطرف المقابل حسب النوع. */
async function validateTxn(db: Db, companyId: string, d: PartnerTxnInput): Promise<{ direction: 'CREDIT' | 'DEBIT'; counterPartnerId: string | null; counterGlAccountId: string | null }> {
  const p = await db.query<{ kind: string; is_active: boolean }>(`SELECT kind, is_active FROM partner_accounts WHERE id=$1 AND company_id=$2`, [d.partnerId, companyId]);
  if (!p.rows.length) fail('الحساب غير موجود', 'NOT_FOUND');
  if (!p.rows[0].is_active) fail('الحساب غير فعّال');
  const cur = await db.query(`SELECT 1 FROM currencies WHERE code=$1`, [d.currencyCode.toUpperCase()]);
  if (!cur.rows.length) fail('العملة غير مدعومة');
  let counterPartnerId = d.counterPartnerId ?? null;
  let counterGlAccountId = d.counterGlAccountId ?? null;
  let direction: 'CREDIT' | 'DEBIT' = d.direction ?? 'CREDIT';
  const checkGl = async () => {
    if (!counterGlAccountId) fail('حدّد الحساب المقابل في شجرة الحسابات');
    const g = await db.query(`SELECT 1 FROM gl_accounts WHERE id=$1 AND company_id=$2 AND is_posting`, [counterGlAccountId, companyId]);
    if (!g.rows.length) fail('الحساب المقابل غير موجود أو غير قابل للترحيل');
  };
  switch (d.txnType) {
    case 'OPENING':
      counterPartnerId = null; counterGlAccountId = null;
      break;
    case 'COMPANY_EXPENSE_BY_PARTNER':
      direction = 'CREDIT'; counterPartnerId = null; await checkGl();
      break;
    case 'TRANSFER': {
      direction = 'DEBIT'; counterGlAccountId = null;
      if (!counterPartnerId) fail('حدّد الحساب المستلم للتحويل');
      if (counterPartnerId === d.partnerId) fail('لا يمكن التحويل لنفس الحساب');
      const c = await db.query<{ is_active: boolean }>(`SELECT is_active FROM partner_accounts WHERE id=$1 AND company_id=$2`, [counterPartnerId, companyId]);
      if (!c.rows.length) fail('الحساب المستلم غير موجود', 'NOT_FOUND');
      if (!c.rows[0].is_active) fail('الحساب المستلم غير فعّال');
      break;
    }
    case 'PROFIT_ALLOCATION':
      direction = 'CREDIT'; counterPartnerId = null; counterGlAccountId = null;
      if (p.rows[0].kind !== 'PARTNER') fail('الأرباح تُسجَّل لحساب شريك فقط');
      if (!d.decisionRef?.trim()) fail('رقم/مرجع قرار توزيع الأرباح المعتمد مطلوب');
      break;
    case 'ADJUSTMENT':
      if (counterPartnerId) {
        if (counterPartnerId === d.partnerId) fail('لا يمكن التسوية مع نفس الحساب');
        const c = await db.query(`SELECT 1 FROM partner_accounts WHERE id=$1 AND company_id=$2`, [counterPartnerId, companyId]);
        if (!c.rows.length) fail('الحساب المقابل غير موجود', 'NOT_FOUND');
        counterGlAccountId = null;
      } else await checkGl();
      if (!d.description?.trim()) fail('سبب التسوية مطلوب في البيان');
      break;
  }
  return { direction, counterPartnerId, counterGlAccountId };
}

export async function createPartnerTxn(db: PoolClient, companyId: string, userId: string | null, d: PartnerTxnInput): Promise<PartnerTxnRow> {
  const txnDate = d.txnDate ?? todayYmd();
  const clientRequestId = d.clientRequestId?.trim().toLowerCase() || null;
  const reqHash = clientRequestId
    ? computeClientRequestHash('partner-txn', {
        txnType: d.txnType,
        partnerId: d.partnerId,
        counterPartnerId: d.counterPartnerId ?? null,
        counterGlAccountId: d.counterGlAccountId ?? null,
        direction: d.direction ?? null,
        amount: r2(d.amount),
        currencyCode: d.currencyCode.toUpperCase(),
        txnDate,
        description: d.description?.trim() || null,
        referenceNo: d.referenceNo?.trim() || null,
        decisionRef: d.decisionRef?.trim() || null,
      })
    : null;
  if (clientRequestId && reqHash) {
    await acquireClientRequestLock(db, 'partner_transactions', companyId, clientRequestId);
    const existing = await db.query<{ id: string; request_hash: string | null }>(
      `SELECT id, request_hash FROM partner_transactions WHERE company_id=$1 AND client_request_id=$2 LIMIT 1`,
      [companyId, clientRequestId],
    );
    if (existing.rows.length) {
      assertMatchingClientRequestHash(
        existing.rows[0].request_hash,
        reqHash,
        'استُخدم معرّف الطلب مع بيانات مختلفة عن حركة الشريك المحفوظة',
      );
      return (await loadTxn(db, companyId, existing.rows[0].id))!;
    }
  }
  const v = await validateTxn(db, companyId, d);
  const txnNo = await generateSequentialDocumentNo(db, companyId, 'PARTNER_TXN');
  const ins = await db.query<{ id: string }>(
    `INSERT INTO partner_transactions (company_id, txn_no, txn_type, partner_id, counter_partner_id, counter_gl_account_id, direction, amount, currency_code, txn_date, description, reference_no, decision_ref, created_by, client_request_id, request_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::date,$11,$12,$13,$14,$15,$16) RETURNING id`,
    [companyId, txnNo, d.txnType, d.partnerId, v.counterPartnerId, v.counterGlAccountId, v.direction, r2(d.amount), d.currencyCode.toUpperCase(), txnDate, d.description || null, d.referenceNo || null, d.decisionRef || null, userId, clientRequestId, reqHash],
  );
  await insertAuditLog(db as never, { companyId, userId, action: 'PARTNER_TXN_CREATED', entityType: 'partner_transaction', entityId: ins.rows[0].id, details: { txnNo, ...d } });
  return (await loadTxn(db, companyId, ins.rows[0].id))!;
}

export async function updatePartnerTxn(db: PoolClient, companyId: string, userId: string | null, id: string, d: PartnerTxnInput): Promise<PartnerTxnRow> {
  const cur = await db.query<{ status: string }>(`SELECT status FROM partner_transactions WHERE id=$1 AND company_id=$2 FOR UPDATE`, [id, companyId]);
  if (!cur.rows.length) fail('الحركة غير موجودة', 'NOT_FOUND');
  if (cur.rows[0].status !== 'DRAFT') fail('لا يمكن تعديل حركة معتمدة أو ملغاة — ألغِها وأنشئ بديلاً', 'INVALID_STATE');
  const v = await validateTxn(db, companyId, d);
  await db.query(
    `UPDATE partner_transactions SET txn_type=$3, partner_id=$4, counter_partner_id=$5, counter_gl_account_id=$6, direction=$7, amount=$8, currency_code=$9,
            txn_date=$10::date, description=$11, reference_no=$12, decision_ref=$13, updated_at=now() WHERE id=$1 AND company_id=$2`,
    [id, companyId, d.txnType, d.partnerId, v.counterPartnerId, v.counterGlAccountId, v.direction, r2(d.amount), d.currencyCode.toUpperCase(), d.txnDate ?? todayYmd(), d.description || null, d.referenceNo || null, d.decisionRef || null],
  );
  await insertAuditLog(db as never, { companyId, userId, action: 'PARTNER_TXN_UPDATED', entityType: 'partner_transaction', entityId: id, details: { ...d } });
  return (await loadTxn(db, companyId, id))!;
}

export async function approvePartnerTxn(db: PoolClient, companyId: string, userId: string | null, id: string): Promise<PartnerTxnRow> {
  const t = (await db.query(`SELECT * FROM partner_transactions WHERE id=$1 AND company_id=$2 FOR UPDATE`, [id, companyId])).rows[0] as Record<string, any> | undefined;
  if (!t) fail('الحركة غير موجودة', 'NOT_FOUND');
  if (t!.status !== 'DRAFT') fail('الحركة ليست مسودة', 'INVALID_STATE');
  const row = t!;
  const ccy = String(row.currency_code);
  const amount = r2(Number(row.amount));
  const partner = (await db.query<{ gl_account_id: string; name: string }>(`SELECT gl_account_id, name FROM partner_accounts WHERE id=$1 AND company_id=$2`, [row.partner_id, companyId])).rows[0];
  if (!partner) fail('الحساب غير موجود', 'NOT_FOUND');
  const partnerLine = (debit: number, credit: number, description: string) => ({ glAccountId: partner.gl_account_id, debit, credit, currencyCode: ccy, description: partner.name ? `${description} (${partner.name})` : description, partyType: 'PARTNER', partyId: String(row.partner_id) });
  const desc = String(row.description || '').trim();
  const label = (s: string) => (desc ? `${s} — ${desc}` : s);
  const lines: Array<{ glAccountId: string; debit: number; credit: number; currencyCode: string; description: string; partyType?: string | null; partyId?: string | null }> = [];
  const type = row.txn_type as PartnerTxnType;

  if (type === 'OPENING') {
    await ensureCompanyOpeningBalanceGlAccount(db, companyId);
    const eq = await getGlAccountIdByKey(db, companyId, GL_KEYS.OPENING_BALANCE_EQUITY);
    if (row.direction === 'CREDIT') { lines.push({ glAccountId: eq, debit: amount, credit: 0, currencyCode: ccy, description: label('رصيد افتتاحي') }, partnerLine(0, amount, label('رصيد افتتاحي — له'))); }
    else { lines.push(partnerLine(amount, 0, label('رصيد افتتاحي — عليه')), { glAccountId: eq, debit: 0, credit: amount, currencyCode: ccy, description: label('رصيد افتتاحي') }); }
  } else if (type === 'COMPANY_EXPENSE_BY_PARTNER') {
    lines.push({ glAccountId: String(row.counter_gl_account_id), debit: amount, credit: 0, currencyCode: ccy, description: label('مصروف شركة دفعه من ماله الشخصي') }, partnerLine(0, amount, label('مصروف شركة دفعه الشريك')));
  } else if (type === 'TRANSFER') {
    const cp = (await db.query<{ gl_account_id: string }>(`SELECT gl_account_id FROM partner_accounts WHERE id=$1 AND company_id=$2`, [row.counter_partner_id, companyId])).rows[0];
    if (!cp) fail('الحساب المستلم غير موجود', 'NOT_FOUND');
    lines.push(partnerLine(amount, 0, label('تحويل إلى حساب آخر')), { glAccountId: cp.gl_account_id, debit: 0, credit: amount, currencyCode: ccy, description: label('تحويل من حساب آخر'), partyType: 'PARTNER', partyId: String(row.counter_partner_id) });
  } else if (type === 'PROFIT_ALLOCATION') {
    await ensureCompanyPartnerCoa(db, companyId);
    const dist = await getGlAccountIdByKey(db, companyId, GL_KEYS.PARTNER_DISTRIBUTIONS);
    lines.push({ glAccountId: dist, debit: amount, credit: 0, currencyCode: ccy, description: label(`أرباح موزعة — قرار ${row.decision_ref}`) }, partnerLine(0, amount, label(`أرباح مستحقة — قرار ${row.decision_ref}`)));
  } else {
    // تسوية: الطرف المقابل حساب شجرة أو حساب شريك آخر
    let counter: { glAccountId: string; partyId: string | null };
    if (row.counter_partner_id) {
      const cp = (await db.query<{ gl_account_id: string }>(`SELECT gl_account_id FROM partner_accounts WHERE id=$1 AND company_id=$2`, [row.counter_partner_id, companyId])).rows[0];
      counter = { glAccountId: cp.gl_account_id, partyId: String(row.counter_partner_id) };
    } else counter = { glAccountId: String(row.counter_gl_account_id), partyId: null };
    const cLine = (debit: number, credit: number) => ({ glAccountId: counter.glAccountId, debit, credit, currencyCode: ccy, description: label('تسوية'), partyType: counter.partyId ? 'PARTNER' : null, partyId: counter.partyId });
    if (row.direction === 'CREDIT') lines.push(cLine(amount, 0), partnerLine(0, amount, label('تسوية — دائن')));
    else lines.push(partnerLine(amount, 0, label('تسوية — مدين')), cLine(0, amount));
  }

  await postPartnerTxnToGl(db, { companyId, txnId: id, txnNo: String(row.txn_no), entryDate: String(row.txn_date instanceof Date ? row.txn_date.toISOString() : row.txn_date).slice(0, 10), description: label(`${TYPE_LABEL[type]} ${row.txn_no}`), userId, lines });
  await db.query(`UPDATE partner_transactions SET status='POSTED', approved_by=$3, approved_at=now(), updated_at=now() WHERE id=$1 AND company_id=$2`, [id, companyId, userId]);
  await insertAuditLog(db as never, { companyId, userId, action: 'PARTNER_TXN_APPROVED', entityType: 'partner_transaction', entityId: id, details: { txnNo: row.txn_no, type, amount, currency: ccy } });
  return (await loadTxn(db, companyId, id))!;
}

export const TYPE_LABEL: Record<PartnerTxnType, string> = {
  OPENING: 'رصيد افتتاحي', COMPANY_EXPENSE_BY_PARTNER: 'مصروف شركة دفعه الشريك', TRANSFER: 'تحويل بين حسابات',
  PROFIT_ALLOCATION: 'أرباح مستحقة', ADJUSTMENT: 'تسوية مالية',
};

export async function cancelPartnerTxn(db: PoolClient, companyId: string, userId: string | null, id: string, reason: string): Promise<PartnerTxnRow> {
  const t = (await db.query<{ status: string; txn_no: string }>(`SELECT status, txn_no FROM partner_transactions WHERE id=$1 AND company_id=$2 FOR UPDATE`, [id, companyId])).rows[0];
  if (!t) fail('الحركة غير موجودة', 'NOT_FOUND');
  if (t.status === 'CANCELLED') fail('الحركة ملغاة مسبقاً', 'INVALID_STATE');
  if (!reason.trim()) fail('سبب الإلغاء مطلوب');
  if (t.status === 'POSTED') await reversePartnerTxnGl(db, { companyId, txnId: id, txnNo: t.txn_no, userId });
  await db.query(`UPDATE partner_transactions SET status='CANCELLED', cancelled_by=$3, cancelled_at=now(), cancel_reason=$4, updated_at=now() WHERE id=$1 AND company_id=$2`, [id, companyId, userId, reason.trim()]);
  await insertAuditLog(db as never, { companyId, userId, action: 'PARTNER_TXN_CANCELLED', entityType: 'partner_transaction', entityId: id, details: { txnNo: t.txn_no, wasPosted: t.status === 'POSTED', reason } });
  return (await loadTxn(db, companyId, id))!;
}

/** يتأكد من وجود حساب شريك فعّال (لسندات القبض/الصرف) ويعيد اسمه. */
export async function assertActivePartnerForVoucher(db: Db, companyId: string, partnerId: string | null | undefined): Promise<{ id: string; name: string }> {
  if (!partnerId) return fail('اختر حساب الشريك');
  const r = await db.query<{ id: string; name: string; is_active: boolean }>(`SELECT id, name, is_active FROM partner_accounts WHERE id=$1 AND company_id=$2`, [partnerId, companyId]);
  if (!r.rows.length) return fail('حساب الشريك غير موجود', 'NOT_FOUND');
  if (!r.rows[0].is_active) return fail('حساب الشريك غير فعّال');
  return { id: r.rows[0].id, name: r.rows[0].name };
}
