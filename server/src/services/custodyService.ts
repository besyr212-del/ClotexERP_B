import type { Pool, PoolClient } from 'pg';
import { insertAuditLog } from './auditLogService.js';
import { getAuditTrail } from './auditTrailService.js';
import { assertVoucherUsableAccount, ensureCustodyGroup, GL_CUSTODY_DUE_GROUP_KEY, GL_CUSTODY_GROUP_KEY, GL_PURCHASING_CUSTODY_GROUP_KEY } from './glAccountManagementService.js';
import { GL_KEYS, ensureCompanyGlCoa, getGlAccountIdByKey } from './glCoaService.js';
import { assertPostableAccounts, insertBalancedJournal, reverseJournalBySource } from './glPostingService.js';
import { applyVoucherConfirmation, cancelConfirmedVoucher, insertDraftVoucher } from './voucherCashboxService.js';
import { generateSequentialDocumentNo } from '../utils/documentNumbers.js';
import { todayYmd } from '../utils/businessDate.js';

/**
 * العهد والتسويات: العهدة ليست مصروفاً عند التسليم. تسليمها = سند صرف (مدين حساب عهدة الشخص / دائن الصندوق)،
 * وتسويتها = مدين المصروف أو المورد / دائن حساب عهدة الشخص، وإعادة المتبقي = سند قبض (مدين الصندوق / دائن حساب العهدة).
 * حساب تحليلي واحد لكل شخص داخل الفرع. كل حركة مالية قيد في دفتر الأستاذ نفسه (لا أرصدة موازية).
 */

type Db = Pool | PoolClient;
const err = (message: string, code = 'VALIDATION') => Object.assign(new Error(message), { code });
const r2 = (n: number) => Math.round(n * 100) / 100;
const EPS = 0.005;

export { GL_CUSTODY_GROUP_KEY, GL_PURCHASING_CUSTODY_GROUP_KEY };

/* ───── الأشخاص ───── */
export interface PersonInput { name: string; phone?: string | null; relationType?: string | null; notes?: string | null }

export async function createPerson(client: PoolClient, companyId: string, userId: string | null, input: PersonInput): Promise<string> {
  const name = input.name.trim();
  if (!name) throw err('اسم الشخص مطلوب');
  const phone = input.phone?.trim() || null;
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext('CUSTODY_PERSON_NEW'))`, [companyId]);
  const dup = await client.query(
    `SELECT id FROM custody_persons WHERE company_id=$1 AND lower(btrim(name))=lower($2) AND COALESCE(btrim(phone),'')=COALESCE($3,'')`, [companyId, name, phone ?? '']);
  if (dup.rows.length) throw Object.assign(err('يوجد شخص بالاسم ورقم الهاتف نفسهما', 'DUPLICATE'), { existingId: dup.rows[0].id });
  const code = await generateSequentialDocumentNo(client, companyId, 'CUSTODY_PERSON');
  const ins = await client.query(
    `INSERT INTO custody_persons (company_id, code, name, phone, relation_type, notes, created_by_user_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [companyId, code, name, phone, input.relationType?.trim() || null, input.notes?.trim() || null, userId]);
  await insertAuditLog(client, { companyId, userId, action: 'CUSTODY_PERSON_CREATED', entityType: 'custody_person', entityId: ins.rows[0].id, details: { code, name } });
  return ins.rows[0].id as string;
}

export async function updatePerson(client: PoolClient, companyId: string, userId: string | null, id: string, input: Partial<PersonInput> & { isActive?: boolean; reason: string }): Promise<void> {
  if ((input.reason ?? '').trim().length < 3) throw err('سبب التعديل مطلوب');
  const cur = await client.query(`SELECT * FROM custody_persons WHERE id=$1 AND company_id=$2 FOR UPDATE`, [id, companyId]);
  if (!cur.rows.length) throw err('الشخص غير موجود', 'NOT_FOUND');
  const p = cur.rows[0];
  const name = input.name !== undefined ? input.name.trim() : p.name;
  const phone = input.phone !== undefined ? (input.phone?.trim() || null) : p.phone;
  if (!name) throw err('اسم الشخص مطلوب');
  const dup = await client.query(
    `SELECT 1 FROM custody_persons WHERE company_id=$1 AND id<>$2 AND lower(btrim(name))=lower($3) AND COALESCE(btrim(phone),'')=COALESCE($4,'')`, [companyId, id, name, phone ?? '']);
  if (dup.rows.length) throw err('يوجد شخص بالاسم ورقم الهاتف نفسهما', 'DUPLICATE');
  if (input.isActive === false) {
    const open = await client.query(
      `SELECT 1 FROM custodies c JOIN custody_accounts a ON a.id=c.custody_account_id WHERE a.person_id=$1 AND c.status IN ('DRAFT','OPEN') LIMIT 1`, [id]);
    if (open.rows.length) throw err('للشخص عهد مفتوحة: أقفلها قبل إيقافه');
  }
  await client.query(
    `UPDATE custody_persons SET name=$3, phone=$4, relation_type=$5, notes=$6, is_active=$7, updated_at=now() WHERE id=$1 AND company_id=$2`,
    [id, companyId, name, phone, input.relationType !== undefined ? (input.relationType?.trim() || null) : p.relation_type, input.notes !== undefined ? (input.notes?.trim() || null) : p.notes, input.isActive ?? p.is_active]);
  await insertAuditLog(client, { companyId, userId, action: 'CUSTODY_PERSON_UPDATED', entityType: 'custody_person', entityId: id, details: { reason: input.reason, before: { name: p.name, phone: p.phone, isActive: p.is_active }, after: { name, phone, isActive: input.isActive ?? p.is_active } } });
}

export async function searchHolders(db: Db, companyId: string, q: string) {
  const like = `%${q.trim()}%`;
  const emps = await db.query(
    `SELECT id, employee_code AS code, full_name AS name, phone, job_title FROM payroll_employees WHERE company_id=$1 AND is_active AND ($2 = '%%' OR full_name ILIKE $2 OR employee_code ILIKE $2) ORDER BY full_name LIMIT 50`, [companyId, like]);
  const ext = await db.query(
    `SELECT id, code, name, phone, relation_type FROM custody_persons WHERE company_id=$1 AND is_active AND ($2 = '%%' OR name ILIKE $2 OR code ILIKE $2 OR phone ILIKE $2) ORDER BY name LIMIT 50`, [companyId, like]);
  return {
    employees: emps.rows.map((x) => ({ holderType: 'EMPLOYEE' as const, id: x.id as string, code: x.code as string, name: x.name as string, phone: x.phone as string | null, note: x.job_title as string | null })),
    externals: ext.rows.map((x) => ({ holderType: 'EXTERNAL' as const, id: x.id as string, code: x.code as string, name: x.name as string, phone: x.phone as string | null, note: x.relation_type as string | null })),
  };
}

/* ───── الحساب التحليلي للشخص (واحد لكل شخص بالفرع، idempotent) ───── */
export async function ensureHolderAccount(
  client: PoolClient, companyId: string, userId: string | null,
  holder: { type: 'EMPLOYEE' | 'EXTERNAL'; id: string }, groupKey: string = GL_CUSTODY_GROUP_KEY,
): Promise<{ custodyAccountId: string; glAccountId: string; holderName: string }> {
  await ensureCompanyGlCoa(client, companyId);
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`, [companyId, `CUSTODY_ACCT:${holder.type}:${holder.id}`]);
  let name: string; let code: string;
  if (holder.type === 'EMPLOYEE') {
    const e = await client.query(`SELECT employee_code, full_name, is_active FROM payroll_employees WHERE id=$1 AND company_id=$2`, [holder.id, companyId]);
    if (!e.rows.length) throw err('الموظف غير موجود في هذا الفرع', 'NOT_FOUND');
    if (!e.rows[0].is_active) throw err('الموظف غير فعّال');
    name = e.rows[0].full_name; code = e.rows[0].employee_code;
  } else {
    const p = await client.query(`SELECT code, name, is_active FROM custody_persons WHERE id=$1 AND company_id=$2`, [holder.id, companyId]);
    if (!p.rows.length) throw err('الشخص غير موجود في هذا الفرع', 'NOT_FOUND');
    if (!p.rows[0].is_active) throw err('الشخص موقوف');
    name = p.rows[0].name; code = p.rows[0].code;
  }
  const ex = await client.query(
    `SELECT id, gl_account_id FROM custody_accounts WHERE company_id=$1 AND ${holder.type === 'EMPLOYEE' ? 'employee_id' : 'person_id'}=$2`, [companyId, holder.id]);
  if (ex.rows.length) return { custodyAccountId: ex.rows[0].id, glAccountId: ex.rows[0].gl_account_id, holderName: name };
  const groupId = await ensureCustodyGroup(client, companyId, userId, groupKey);
  const grp = await client.query(`SELECT code FROM gl_accounts WHERE id=$1`, [groupId]);
  const nums = (await client.query(`SELECT code FROM gl_accounts WHERE company_id=$1 AND parent_id=$2`, [companyId, groupId])).rows.map((k) => String(k.code)).filter((c) => /^\d+$/.test(c)).map((c) => BigInt(c));
  let cand = nums.length ? String(nums.reduce((a, b) => (a > b ? a : b)) + 1n) : `${grp.rows[0].code}01`;
  for (let i = 0; i < 500; i++) {
    if (!(await client.query(`SELECT 1 FROM gl_accounts WHERE company_id=$1 AND code=$2`, [companyId, cand])).rows.length) break;
    cand = String(BigInt(cand) + 1n);
  }
  let accName = `عهدة ${name}`;
  if ((await client.query(`SELECT 1 FROM gl_accounts WHERE company_id=$1 AND parent_id=$2 AND lower(btrim(name))=lower($3)`, [companyId, groupId, accName])).rows.length) accName = `عهدة ${name} (${code})`;
  const gl = await client.query(
    `INSERT INTO gl_accounts (company_id, code, name, parent_id, account_type, is_posting, voucher_usable, account_role, sort_order, created_by_user_id)
     VALUES ($1,$2,$3,$4,'ASSET',true,false,'CUSTODY_PERSON',(SELECT COALESCE(MAX(sort_order),0)+1 FROM gl_accounts WHERE company_id=$1),$5) RETURNING id`,
    [companyId, cand, accName, groupId, userId]);
  const ca = await client.query(
    `INSERT INTO custody_accounts (company_id, holder_type, employee_id, person_id, gl_account_id) VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [companyId, holder.type, holder.type === 'EMPLOYEE' ? holder.id : null, holder.type === 'EXTERNAL' ? holder.id : null, gl.rows[0].id]);
  await insertAuditLog(client, { companyId, userId, action: 'CUSTODY_ACCOUNT_CREATED', entityType: 'custody_account', entityId: ca.rows[0].id, details: { holderType: holder.type, holderId: holder.id, glAccountId: gl.rows[0].id, code: cand, name: accName } });
  return { custodyAccountId: ca.rows[0].id, glAccountId: gl.rows[0].id, holderName: name };
}

/**
 * حساب «مستحق لصاحب العهدة» (التزام) — واحد لكل شخص داخل الفرع، يُنشأ عند أول تسوية تتجاوز العهدة.
 * يُسدَّد لاحقاً بسند صرف حقيقي إلى هذا الحساب (حساب محاسبي مسموح بالسندات)، بلا أي دفعة وهمية.
 */
export async function ensureDueAccount(client: PoolClient, companyId: string, userId: string | null, custodyAccountId: string): Promise<string> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`, [companyId, `CUSTODY_DUE:${custodyAccountId}`]);
  const ca = (await client.query(
    `SELECT a.id, a.due_gl_account_id, COALESCE(e.full_name, p.name) AS holder_name, COALESCE(e.employee_code, p.code) AS holder_code
       FROM custody_accounts a LEFT JOIN payroll_employees e ON e.id=a.employee_id LEFT JOIN custody_persons p ON p.id=a.person_id
      WHERE a.id=$1 AND a.company_id=$2`, [custodyAccountId, companyId])).rows[0];
  if (!ca) throw err('حساب العهدة غير موجود', 'NOT_FOUND');
  if (ca.due_gl_account_id) return ca.due_gl_account_id as string;
  const groupId = await ensureCustodyGroup(client, companyId, userId, GL_CUSTODY_DUE_GROUP_KEY);
  const grp = await client.query(`SELECT code FROM gl_accounts WHERE id=$1`, [groupId]);
  const nums = (await client.query(`SELECT code FROM gl_accounts WHERE company_id=$1 AND parent_id=$2`, [companyId, groupId])).rows.map((k) => String(k.code)).filter((c) => /^\d+$/.test(c)).map((c) => BigInt(c));
  let cand = nums.length ? String(nums.reduce((a, b) => (a > b ? a : b)) + 1n) : `${grp.rows[0].code}01`;
  for (let i = 0; i < 500; i++) {
    if (!(await client.query(`SELECT 1 FROM gl_accounts WHERE company_id=$1 AND code=$2`, [companyId, cand])).rows.length) break;
    cand = String(BigInt(cand) + 1n);
  }
  let accName = `مستحق لـ ${ca.holder_name}`;
  if ((await client.query(`SELECT 1 FROM gl_accounts WHERE company_id=$1 AND parent_id=$2 AND lower(btrim(name))=lower($3)`, [companyId, groupId, accName])).rows.length) accName = `مستحق لـ ${ca.holder_name} (${ca.holder_code})`;
  const gl = await client.query(
    `INSERT INTO gl_accounts (company_id, code, name, parent_id, account_type, is_posting, voucher_usable, account_role, sort_order, created_by_user_id)
     VALUES ($1,$2,$3,$4,'LIABILITY',true,true,'CUSTODY_DUE_PERSON',(SELECT COALESCE(MAX(sort_order),0)+1 FROM gl_accounts WHERE company_id=$1),$5) RETURNING id`,
    [companyId, cand, accName, groupId, userId]);
  await client.query(`UPDATE custody_accounts SET due_gl_account_id=$2 WHERE id=$1`, [custodyAccountId, gl.rows[0].id]);
  await insertAuditLog(client, { companyId, userId, action: 'CUSTODY_DUE_ACCOUNT_CREATED', entityType: 'custody_account', entityId: custodyAccountId, details: { glAccountId: gl.rows[0].id, code: cand, name: accName } });
  return gl.rows[0].id as string;
}

/** رصيد الالتزام (دائن − مدين) لحساب المستحق بعملة محددة. */
async function dueAccountBalance(db: Db, companyId: string, dueAccountId: string, ccy: string): Promise<number> {
  const r = await db.query(
    `SELECT COALESCE(SUM(jl.credit - jl.debit),0) AS b FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id AND je.company_id=jl.company_id AND je.status='POSTED'
      WHERE jl.company_id=$1 AND jl.gl_account_id=$2 AND COALESCE(NULLIF(jl.currency_code,''),'USD')=$3`, [companyId, dueAccountId, ccy]);
  return r2(Number(r.rows[0].b));
}

/* ───── الرصيد ───── */
export async function custodyBalance(db: Db, companyId: string, custodyId: string): Promise<{ disbursed: number; returned: number; settled: number; balance: number; draftSettlements: number }> {
  const r = await db.query(
    `SELECT
       COALESCE((SELECT SUM(amount) FROM custody_movements WHERE company_id=$1 AND custody_id=$2 AND kind='DISBURSEMENT' AND status='POSTED'),0) AS disbursed,
       COALESCE((SELECT SUM(amount) FROM custody_movements WHERE company_id=$1 AND custody_id=$2 AND kind='RETURN' AND status='POSTED'),0) AS returned,
       COALESCE((SELECT SUM(l.amount) FROM custody_settlement_lines l JOIN custody_settlements s ON s.id=l.settlement_id
                  WHERE s.company_id=$1 AND s.custody_id=$2 AND s.status='APPROVED' AND l.kind <> 'LINK_ONLY'),0)
       - COALESCE((SELECT SUM(excess_amount) FROM custody_settlements WHERE company_id=$1 AND custody_id=$2 AND status='APPROVED'),0) AS settled,
       (SELECT COUNT(*) FROM custody_settlements WHERE company_id=$1 AND custody_id=$2 AND status='DRAFT') AS drafts`, [companyId, custodyId]);
  const x = r.rows[0];
  const disbursed = r2(Number(x.disbursed)), returned = r2(Number(x.returned)), settled = r2(Number(x.settled));
  return { disbursed, returned, settled, balance: r2(disbursed - returned - settled), draftSettlements: Number(x.drafts) };
}

async function loadCustody(db: Db, companyId: string, id: string, lock = false) {
  const r = await db.query(
    `SELECT c.*, a.gl_account_id, a.holder_type, a.employee_id, a.person_id,
            COALESCE(e.full_name, p.name) AS holder_name
       FROM custodies c JOIN custody_accounts a ON a.id = c.custody_account_id
       LEFT JOIN payroll_employees e ON e.id = a.employee_id LEFT JOIN custody_persons p ON p.id = a.person_id
      WHERE c.id=$1 AND c.company_id=$2${lock ? ' FOR UPDATE OF c' : ''}`, [id, companyId]);
  if (!r.rows.length) throw err('العهدة غير موجودة في هذا الفرع', 'NOT_FOUND');
  return r.rows[0] as Record<string, any>;
}

/* ───── العهدة ───── */
export interface CreateCustodyInput {
  holder: { type: 'EMPLOYEE' | 'EXTERNAL'; id: string }; purpose: string; department?: string | null; responsibleUserId?: string | null;
  currencyCode: string; expectedSettlementDate?: string | null; notes?: string | null; purchasing?: boolean;
}

export async function createCustody(client: PoolClient, companyId: string, userId: string | null, input: CreateCustodyInput): Promise<{ id: string; custodyNo: string }> {
  const purpose = input.purpose.trim();
  if (purpose.length < 2) throw err('غرض العهدة مطلوب');
  const ccy = input.currencyCode.trim().toUpperCase();
  if (!ccy) throw err('عملة العهدة مطلوبة');
  const acc = await ensureHolderAccount(client, companyId, userId, input.holder, input.purchasing ? GL_PURCHASING_CUSTODY_GROUP_KEY : GL_CUSTODY_GROUP_KEY);
  const no = await generateSequentialDocumentNo(client, companyId, 'CUSTODY');
  const ins = await client.query(
    `INSERT INTO custodies (company_id, custody_no, custody_account_id, purpose, department, responsible_user_id, currency_code, expected_settlement_date, notes, created_by_user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [companyId, no, acc.custodyAccountId, purpose, input.department?.trim() || null, input.responsibleUserId ?? null, ccy, input.expectedSettlementDate || null, input.notes?.trim() || null, userId]);
  await insertAuditLog(client, { companyId, userId, action: 'CUSTODY_CREATED', entityType: 'custody', entityId: ins.rows[0].id, details: { custodyNo: no, holder: acc.holderName, purpose, currency: ccy } });
  return { id: ins.rows[0].id as string, custodyNo: no };
}

export async function updateCustody(client: PoolClient, companyId: string, userId: string | null, id: string, input: { purpose?: string; department?: string | null; responsibleUserId?: string | null; expectedSettlementDate?: string | null; notes?: string | null; reason: string }): Promise<void> {
  if ((input.reason ?? '').trim().length < 3) throw err('سبب التعديل مطلوب');
  const c = await loadCustody(client, companyId, id, true);
  if (c.status === 'CLOSED' || c.status === 'CANCELLED') throw err('لا يجوز تعديل عهدة مقفلة', 'INVALID_STATE');
  const n = {
    purpose: input.purpose !== undefined ? input.purpose.trim() : c.purpose,
    department: input.department !== undefined ? (input.department?.trim() || null) : c.department,
    responsible: input.responsibleUserId !== undefined ? input.responsibleUserId : c.responsible_user_id,
    expected: input.expectedSettlementDate !== undefined ? (input.expectedSettlementDate || null) : c.expected_settlement_date,
    notes: input.notes !== undefined ? (input.notes?.trim() || null) : c.notes,
  };
  if (n.purpose.length < 2) throw err('غرض العهدة مطلوب');
  await client.query(`UPDATE custodies SET purpose=$3, department=$4, responsible_user_id=$5, expected_settlement_date=$6, notes=$7, updated_at=now() WHERE id=$1 AND company_id=$2`,
    [id, companyId, n.purpose, n.department, n.responsible, n.expected, n.notes]);
  await insertAuditLog(client, { companyId, userId, action: 'CUSTODY_UPDATED', entityType: 'custody', entityId: id, details: { reason: input.reason, before: { purpose: c.purpose, department: c.department, expected: c.expected_settlement_date, notes: c.notes }, after: n } });
}

/** سند حقيقي (صرف/قبض) مرتبط بالعهدة: يمرّ بمحرك السندات نفسه (حركة صندوق + قيد GL) ويُؤكَّد فوراً. */
async function postCustodyVoucher(client: PoolClient, companyId: string, userId: string | null, c: Record<string, any>, kind: 'DISBURSEMENT' | 'RETURN', input: { cashboxId: string; amount: number; date: string; notes?: string | null }) {
  const box = await client.query(`SELECT currency_code, is_active FROM cashboxes WHERE id=$1 AND company_id=$2`, [input.cashboxId, companyId]);
  if (!box.rows.length) throw err('الصندوق غير موجود في هذا الفرع', 'NOT_FOUND');
  if (String(box.rows[0].currency_code).toUpperCase() !== String(c.currency_code).toUpperCase()) throw err('عملة الصندوق يجب أن تطابق عملة العهدة');
  const amount = r2(input.amount);
  if (!(amount > 0)) throw err('المبلغ يجب أن يكون أكبر من صفر');
  const type = kind === 'DISBURSEMENT' ? 'PAYMENT' : 'RECEIPT';
  const ccy = String(c.currency_code).toUpperCase();
  const desc = kind === 'DISBURSEMENT' ? `تسليم عهدة ${c.custody_no} — ${c.holder_name}` : `إعادة متبقي عهدة ${c.custody_no} — ${c.holder_name}`;
  const v = await insertDraftVoucher(client, {
    companyId, userId, voucherType: type, voucherDate: input.date, cashboxId: input.cashboxId,
    partyType: 'GL_ACCOUNT' as never, partyId: c.gl_account_id, partyName: String(c.holder_name), amount, currencyCode: ccy,
    exchangeRateToUsd: 1, amountUsd: ccy === 'USD' ? amount : 0, usdConverted: ccy === 'USD', description: desc, notes: input.notes ?? null,
    referenceDocumentType: 'CUSTODY', referenceDocumentNo: c.custody_no,
  });
  await applyVoucherConfirmation(client, {
    companyId, voucherId: v.id, voucherNo: v.voucherNo, voucherDate: input.date.slice(0, 10), voucherType: type, amount, currencyCode: ccy,
    exchangeRateToUsd: 1, amountUsd: ccy === 'USD' ? amount : 0, usdConverted: ccy === 'USD', cashboxId: input.cashboxId, partyType: 'GL_ACCOUNT', partyId: c.gl_account_id,
    partyName: String(c.holder_name), description: desc, userId,
  });
  await client.query(`UPDATE vouchers SET status='CONFIRMED', confirmed_at=now(), updated_at=now() WHERE id=$1 AND company_id=$2`, [v.id, companyId]);
  const mv = await client.query(
    `INSERT INTO custody_movements (company_id, custody_id, kind, amount, currency_code, movement_date, cashbox_id, voucher_id, notes, created_by_user_id)
     VALUES ($1,$2,$3,$4,$5,$6::date,$7,$8,$9,$10) RETURNING id`,
    [companyId, c.id, kind, amount, ccy, input.date.slice(0, 10), input.cashboxId, v.id, input.notes ?? null, userId]);
  return { movementId: mv.rows[0].id as string, voucherId: v.id, voucherNo: v.voucherNo };
}

export async function disburseCustody(client: PoolClient, companyId: string, userId: string | null, id: string, input: { cashboxId: string; amount: number; date?: string; notes?: string | null }) {
  const c = await loadCustody(client, companyId, id, true);
  if (c.status !== 'DRAFT' && c.status !== 'OPEN') throw err('لا يمكن صرف عهدة مقفلة أو ملغاة', 'INVALID_STATE');
  const out = await postCustodyVoucher(client, companyId, userId, c, 'DISBURSEMENT', { ...input, date: input.date ?? todayYmd() });
  if (c.status === 'DRAFT') await client.query(`UPDATE custodies SET status='OPEN', approved_by_user_id=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [id, companyId, userId]);
  await insertAuditLog(client, { companyId, userId, action: 'CUSTODY_DISBURSED', entityType: 'custody', entityId: id, details: { custodyNo: c.custody_no, amount: input.amount, voucherNo: out.voucherNo, cashboxId: input.cashboxId } });
  return out;
}

export async function returnRemaining(client: PoolClient, companyId: string, userId: string | null, id: string, input: { cashboxId: string; amount: number; date?: string; notes?: string | null }) {
  const c = await loadCustody(client, companyId, id, true);
  if (c.status !== 'OPEN') throw err('إعادة المتبقي لعهدة مفتوحة فقط', 'INVALID_STATE');
  const bal = await custodyBalance(client, companyId, id);
  const amount = r2(input.amount);
  if (amount - bal.balance > EPS) throw err(`المبلغ يتجاوز رصيد العهدة (${bal.balance}) — لا تُعاد أكثر من المتبقي`);
  const out = await postCustodyVoucher(client, companyId, userId, c, 'RETURN', { ...input, amount, date: input.date ?? todayYmd() });
  await insertAuditLog(client, { companyId, userId, action: 'CUSTODY_RETURNED', entityType: 'custody', entityId: id, details: { custodyNo: c.custody_no, amount, voucherNo: out.voucherNo } });
  return out;
}

export async function closeCustody(client: PoolClient, companyId: string, userId: string | null, id: string): Promise<void> {
  const c = await loadCustody(client, companyId, id, true);
  if (c.status !== 'OPEN') throw err('إقفال عهدة مفتوحة فقط', 'INVALID_STATE');
  const bal = await custodyBalance(client, companyId, id);
  if (Math.abs(bal.balance) > EPS) throw err(`لا تُقفل العهدة قبل وصول رصيدها إلى صفر (المتبقي ${bal.balance})`);
  if (bal.draftSettlements > 0) throw err('توجد تسويات غير معتمدة: اعتمدها أو ألغها أولاً');
  if (bal.disbursed <= 0) throw err('لا يمكن إقفال عهدة لم يُصرف منها شيء');
  await client.query(`UPDATE custodies SET status='CLOSED', closed_at=now(), closed_by_user_id=$3, updated_at=now() WHERE id=$1 AND company_id=$2`, [id, companyId, userId]);
  await insertAuditLog(client, { companyId, userId, action: 'CUSTODY_CLOSED', entityType: 'custody', entityId: id, details: { custodyNo: c.custody_no, ...bal } });
}

export async function reopenCustody(client: PoolClient, companyId: string, userId: string | null, id: string, reason: string): Promise<void> {
  if ((reason ?? '').trim().length < 3) throw err('سبب إعادة الفتح مطلوب');
  const c = await loadCustody(client, companyId, id, true);
  if (c.status !== 'CLOSED') throw err('إعادة فتح عهدة مقفلة فقط', 'INVALID_STATE');
  await client.query(`UPDATE custodies SET status='OPEN', closed_at=NULL, closed_by_user_id=NULL, updated_at=now() WHERE id=$1 AND company_id=$2`, [id, companyId]);
  await insertAuditLog(client, { companyId, userId, action: 'CUSTODY_REOPENED', entityType: 'custody', entityId: id, details: { reason } });
}

export async function cancelDraftCustody(client: PoolClient, companyId: string, userId: string | null, id: string, reason: string): Promise<void> {
  if ((reason ?? '').trim().length < 3) throw err('سبب الإلغاء مطلوب');
  const c = await loadCustody(client, companyId, id, true);
  if (c.status !== 'DRAFT') throw err('إلغاء عهدة لم تُصرف فقط (وإلا فاعكس الحركات)', 'INVALID_STATE');
  await client.query(`UPDATE custodies SET status='CANCELLED', updated_at=now() WHERE id=$1 AND company_id=$2`, [id, companyId]);
  await insertAuditLog(client, { companyId, userId, action: 'CUSTODY_CANCELLED', entityType: 'custody', entityId: id, details: { reason } });
}

/** عكس حركة صندوق (صرف/إعادة): عبر آلية إلغاء السند المعتمدة (حركة صندوق عكسية + قيد عكسي) — لا حذف. */
export async function reverseMovement(client: PoolClient, companyId: string, userId: string | null, custodyId: string, movementId: string, reason: string): Promise<void> {
  if ((reason ?? '').trim().length < 3) throw err('سبب العكس مطلوب');
  const c = await loadCustody(client, companyId, custodyId, true);
  if (c.status === 'CLOSED' || c.status === 'CANCELLED') throw err('أعد فتح العهدة قبل عكس حركاتها', 'INVALID_STATE');
  const m = await client.query(`SELECT * FROM custody_movements WHERE id=$1 AND custody_id=$2 AND company_id=$3 FOR UPDATE`, [movementId, custodyId, companyId]);
  if (!m.rows.length) throw err('الحركة غير موجودة', 'NOT_FOUND');
  const mv = m.rows[0];
  if (mv.status !== 'POSTED') throw err('الحركة معكوسة سابقاً', 'INVALID_STATE');
  const bal = await custodyBalance(client, companyId, custodyId);
  if (mv.kind === 'DISBURSEMENT' && bal.balance - Number(mv.amount) < -EPS) throw err('عكس هذا الصرف يجعل رصيد العهدة سالباً (سُوِّيت أو أُعيدت مبالغ منه): اعكس التسويات/الإعادة أولاً');
  // يعكس حركة الصندوق والقيد معاً (آلية إلغاء السند المعتمدة)
  await cancelConfirmedVoucher(client, { companyId, voucherId: mv.voucher_id, userId, reason: `عكس حركة العهدة ${c.custody_no}: ${reason.trim()}` });
  await client.query(`UPDATE custody_movements SET status='REVERSED', reversed_at=now(), reversed_by_user_id=$2, reversal_reason=$3 WHERE id=$1`, [movementId, userId, reason]);
  await insertAuditLog(client, { companyId, userId, action: 'CUSTODY_MOVEMENT_REVERSED', entityType: 'custody', entityId: custodyId, details: { movementId, kind: mv.kind, amount: mv.amount, reason } });
}

/* ───── التسويات ───── */
export interface SettlementLineInput {
  kind: 'EXPENSE' | 'SUPPLIER_INVOICE' | 'LINK_ONLY'; amount: number; glAccountId?: string | null; purchaseInvoiceId?: string | null; documentRef?: string | null; description?: string | null;
}

/** تحليل حالة الفاتورة المسجلة مسبقاً (أربع حالات المتطلب 11). */
export async function analyzeInvoiceForCustody(db: Db, companyId: string, custodyId: string, invoiceId: string, excludeSettlementId?: string | null) {
  const inv = await db.query(
    `SELECT id, invoice_no, supplier_id, currency_code, total_amount, paid_amount, remaining_amount, document_status FROM purchase_invoices WHERE id=$1 AND company_id=$2`, [invoiceId, companyId]);
  if (!inv.rows.length) throw err('فاتورة الشراء غير موجودة في هذا الفرع', 'NOT_FOUND');
  const i = inv.rows[0];
  const lines = await db.query(
    `SELECT s.custody_id, s.status, l.kind, l.amount FROM custody_settlement_lines l JOIN custody_settlements s ON s.id=l.settlement_id
      WHERE l.company_id=$1 AND l.purchase_invoice_id=$2 AND s.status IN ('APPROVED','DRAFT') AND ($3::uuid IS NULL OR s.id <> $3)`, [companyId, invoiceId, excludeSettlementId ?? null]);
  let custodyApproved = 0, otherCustodyApproved = 0, drafts = 0, linked = 0;
  for (const l of lines.rows) {
    const a = Number(l.amount);
    if (l.status === 'DRAFT') { if (l.kind === 'SUPPLIER_INVOICE') drafts += a; continue; }
    if (l.kind === 'LINK_ONLY') { if (l.custody_id === custodyId) linked += a; continue; }
    if (l.custody_id === custodyId) custodyApproved += a; else otherCustodyApproved += a;
  }
  const vp = await db.query(
    `SELECT v.voucher_no, v.amount, v.currency_code FROM vouchers v WHERE v.company_id=$1 AND v.voucher_type='PAYMENT' AND v.status='CONFIRMED'
        AND v.reference_document_type='PURCHASE_INVOICE' AND v.reference_document_no=$2`, [companyId, i.invoice_no]);
  const voucherPaid = vp.rows.reduce((s, x) => s + Number(x.amount), 0);
  const remaining = Number(i.remaining_amount);
  return {
    invoiceId: i.id as string, invoiceNo: i.invoice_no as string, supplierId: i.supplier_id as string | null, currency: String(i.currency_code).toUpperCase(), status: i.document_status as string,
    total: Number(i.total_amount), paid: Number(i.paid_amount), remaining, availableToSettle: r2(Math.max(0, remaining - drafts)),
    paidByThisCustody: r2(custodyApproved), paidByOtherCustody: r2(otherCustodyApproved), paidByVouchers: r2(voucherPaid), pendingDrafts: r2(drafts), linkedDocumentation: r2(linked),
    vouchers: vp.rows.map((x) => x.voucher_no as string),
  };
}

async function validateLine(db: Db, companyId: string, custody: Record<string, any>, l: SettlementLineInput, settlementId: string | null) {
  const amount = r2(l.amount);
  if (!(amount > 0)) throw err('مبلغ البند يجب أن يكون أكبر من صفر');
  if (l.kind === 'EXPENSE') {
    if (!l.glAccountId) throw err('اختر الحساب المحاسبي للمصروف/الأصل');
    await assertVoucherUsableAccount(db, companyId, l.glAccountId);
    return;
  }
  if (!l.purchaseInvoiceId) throw err('اختر فاتورة المورد');
  const a = await analyzeInvoiceForCustody(db, companyId, custody.id, l.purchaseInvoiceId, settlementId);
  if (a.status !== 'CONFIRMED') throw err('الفاتورة غير معتمدة: اعتمدها من وحدة المشتريات أولاً');
  if (!a.supplierId) throw err('الفاتورة بلا مورد');
  if (a.currency !== String(custody.currency_code).toUpperCase()) throw err(`عملة الفاتورة (${a.currency}) تختلف عن عملة العهدة (${custody.currency_code}): التحويل بين العملتين يتم بآلية الصرف المحاسبية المعتمدة فقط`);
  if (l.kind === 'LINK_ONLY') {
    if (a.paidByThisCustody + 1e-9 < a.linkedDocumentation + amount) throw err('لا يوجد دفع سابق من هذه العهدة يغطي هذا التوثيق');
    return;
  }
  if (amount - a.availableToSettle > EPS) {
    if (a.paidByVouchers > EPS && a.paidByThisCustody <= EPS && a.remaining <= EPS) {
      throw err(`الفاتورة ${a.invoiceNo} مدفوعة فعلياً من الصندوق/البنك (سند ${a.vouchers.join('، ')}): لا تُسوّى مرة ثانية من العهدة. صحّح الخطأ بآلية عكس السند ثم أعد التسوية`);
    }
    if (a.remaining <= EPS && a.paidByThisCustody > EPS) throw err(`الفاتورة ${a.invoiceNo} مسوّاة سابقاً من هذه العهدة: استخدم «توثيق فقط» للربط بلا قيد مكرر`);
    throw err(`المبلغ يتجاوز المستحق على الفاتورة ${a.invoiceNo} (المتاح للتسوية ${a.availableToSettle})`);
  }
}

export async function createSettlement(client: PoolClient, companyId: string, userId: string | null, custodyId: string, input: { date?: string; notes?: string | null; lines: SettlementLineInput[] }) {
  const c = await loadCustody(client, companyId, custodyId, true);
  if (c.status !== 'OPEN') throw err('التسوية لعهدة مفتوحة فقط', 'INVALID_STATE');
  if (!input.lines.length) throw err('أضف بنداً واحداً على الأقل');
  for (const l of input.lines) await validateLine(client, companyId, c, l, null);
  const total = r2(input.lines.filter((l) => l.kind !== 'LINK_ONLY').reduce((s, l) => s + l.amount, 0));
  const bal = await custodyBalance(client, companyId, custodyId);
  const expectedExcess = r2(Math.max(0, total - Math.max(bal.balance, 0)));
  const no = await generateSequentialDocumentNo(client, companyId, 'CUSTODY_SETTLEMENT');
  const s = await client.query(
    `INSERT INTO custody_settlements (company_id, custody_id, settlement_no, settlement_date, total_amount, notes, created_by_user_id) VALUES ($1,$2,$3,$4::date,$5,$6,$7) RETURNING id`,
    [companyId, custodyId, no, (input.date ?? todayYmd()).slice(0, 10), total, input.notes?.trim() || null, userId]);
  let n = 0;
  for (const l of input.lines) {
    n++;
    let supplierId: string | null = null;
    if (l.purchaseInvoiceId) supplierId = (await client.query(`SELECT supplier_id FROM purchase_invoices WHERE id=$1 AND company_id=$2`, [l.purchaseInvoiceId, companyId])).rows[0]?.supplier_id ?? null;
    await client.query(
      `INSERT INTO custody_settlement_lines (company_id, settlement_id, line_no, kind, amount, gl_account_id, purchase_invoice_id, supplier_id, document_ref, description)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
      [companyId, s.rows[0].id, n, l.kind, r2(l.amount), l.kind === 'EXPENSE' ? l.glAccountId : null, l.purchaseInvoiceId ?? null, supplierId, l.documentRef?.trim() || null, l.description?.trim() || null]);
  }
  await insertAuditLog(client, { companyId, userId, action: 'CUSTODY_SETTLEMENT_REGISTERED', entityType: 'custody_settlement', entityId: s.rows[0].id, details: { settlementNo: no, custodyNo: c.custody_no, total, lines: input.lines.length, expectedExcess } });
  return { id: s.rows[0].id as string, settlementNo: no, total, expectedExcess };
}

export async function approveSettlement(client: PoolClient, companyId: string, userId: string | null, settlementId: string) {
  const sRow = await client.query(`SELECT * FROM custody_settlements WHERE id=$1 AND company_id=$2 FOR UPDATE`, [settlementId, companyId]);
  if (!sRow.rows.length) throw err('التسوية غير موجودة', 'NOT_FOUND');
  const s = sRow.rows[0];
  if (s.status !== 'DRAFT') throw err('التسوية ليست مسودة', 'INVALID_STATE');
  const c = await loadCustody(client, companyId, s.custody_id, true);
  if (c.status !== 'OPEN') throw err('العهدة غير مفتوحة', 'INVALID_STATE');
  const lines = (await client.query(`SELECT * FROM custody_settlement_lines WHERE settlement_id=$1 ORDER BY line_no`, [settlementId])).rows;
  // إعادة التحقق تحت القفل: الفاتورة/الرصيد قد تغيّرا منذ التسجيل (منع الدفع المكرر والتسوية الزائدة).
  for (const l of lines) {
    await validateLine(client, companyId, c, { kind: l.kind, amount: Number(l.amount), glAccountId: l.gl_account_id, purchaseInvoiceId: l.purchase_invoice_id }, settlementId);
  }
  const total = r2(lines.filter((l) => l.kind !== 'LINK_ONLY').reduce((a, l) => a + Number(l.amount), 0));
  const bal = await custodyBalance(client, companyId, c.id);
  // ما زاد على رصيد العهدة يصبح مستحقاً لصاحب العهدة (التزام) ويُسدَّد لاحقاً بسند صرف حقيقي.
  const excess = r2(Math.max(0, total - Math.max(bal.balance, 0)));
  const fromCustody = r2(total - excess);
  const ccy = String(c.currency_code).toUpperCase();
  const jl: Array<{ glAccountId: string; debit: number; credit: number; currencyCode: string; description: string; partyType?: string | null; partyId?: string | null }> = [];
  const apId = lines.some((l) => l.kind === 'SUPPLIER_INVOICE') ? await getGlAccountIdByKey(client, companyId, GL_KEYS.AP) : null;
  for (const l of lines) {
    if (l.kind === 'LINK_ONLY') continue;
    const amt = Number(l.amount);
    if (l.kind === 'EXPENSE') {
      jl.push({ glAccountId: l.gl_account_id, debit: amt, credit: 0, currencyCode: ccy, description: l.description || `تسوية عهدة ${c.custody_no}` });
    } else {
      jl.push({ glAccountId: apId!, debit: amt, credit: 0, currencyCode: ccy, description: l.description || `سداد من عهدة ${c.custody_no} — ${l.document_ref ?? ''}`.trim(), partyType: 'SUPPLIER', partyId: l.supplier_id });
    }
  }
  if (jl.length) {
    if (fromCustody > EPS) jl.push({ glAccountId: c.gl_account_id, debit: 0, credit: fromCustody, currencyCode: ccy, description: `تسوية عهدة ${c.custody_no} — ${s.settlement_no}`, partyType: 'CUSTODY', partyId: c.id });
    if (excess > EPS) {
      const dueId = await ensureDueAccount(client, companyId, userId, c.custody_account_id);
      jl.push({ glAccountId: dueId, debit: 0, credit: excess, currencyCode: ccy, description: `مستحق لصاحب العهدة — مصاريف تجاوزت العهدة ${c.custody_no} (${s.settlement_no})`, partyType: 'CUSTODY', partyId: c.id });
    }
    await assertPostableAccounts(client, companyId, jl.map((x) => x.glAccountId), { requireActive: true });
    await insertBalancedJournal(client, { companyId, entryDate: String(s.settlement_date).slice(0, 10), description: `تسوية عهدة ${c.custody_no} (${s.settlement_no})`, sourceType: 'CUSTODY_SETTLEMENT', sourceId: settlementId, userId, lines: jl });
  }
  // تخصيص الدفعة على فاتورة المورد (بلا أي حركة صندوق ولا مصروف/مخزون مكرر)
  for (const l of lines.filter((x) => x.kind === 'SUPPLIER_INVOICE')) await applyInvoicePaymentDelta(client, companyId, l.purchase_invoice_id, Number(l.amount), userId);
  await client.query(`UPDATE custody_settlements SET status='APPROVED', total_amount=$3, excess_amount=$5, approved_by_user_id=$4, approved_at=now(), updated_at=now() WHERE id=$1 AND company_id=$2`, [settlementId, companyId, total, userId, excess]);
  await insertAuditLog(client, { companyId, userId, action: 'CUSTODY_SETTLEMENT_APPROVED', entityType: 'custody_settlement', entityId: settlementId, details: { settlementNo: s.settlement_no, custodyNo: c.custody_no, total, excess, remaining: r2(Math.max(0, bal.balance - total)) } });
  return { total, excess, remaining: r2(Math.max(0, bal.balance - total)) };
}

async function applyInvoicePaymentDelta(client: PoolClient, companyId: string, invoiceId: string, delta: number, userId: string | null) {
  const inv = await client.query(`SELECT total_amount, paid_amount, exchange_rate_to_usd, usd_converted FROM purchase_invoices WHERE id=$1 AND company_id=$2 FOR UPDATE`, [invoiceId, companyId]);
  const row = inv.rows[0];
  const total = Number(row.total_amount);
  const newPaid = r2(Math.min(total, Math.max(0, Number(row.paid_amount) + delta)));
  const remaining = r2(Math.max(0, total - newPaid));
  const status = newPaid <= 0 ? 'unpaid' : remaining <= EPS ? 'paid' : 'partial';
  const rate = row.usd_converted === false ? 0 : Number(row.exchange_rate_to_usd) > 0 ? Number(row.exchange_rate_to_usd) : 1;
  const usd = (n: number) => (rate > 0 ? r2(n / rate) : 0);
  await client.query(
    `UPDATE purchase_invoices SET paid_amount=$3, remaining_amount=$4, payment_status=$5, paid_amount_usd=$6, remaining_amount_usd=$7, updated_by_user_id=$8, updated_at=now() WHERE id=$1 AND company_id=$2`,
    [invoiceId, companyId, newPaid, remaining, status, usd(newPaid), usd(remaining), userId]);
}

export async function cancelSettlement(client: PoolClient, companyId: string, userId: string | null, settlementId: string, reason: string) {
  if ((reason ?? '').trim().length < 3) throw err('السبب مطلوب');
  const sRow = await client.query(`SELECT * FROM custody_settlements WHERE id=$1 AND company_id=$2 FOR UPDATE`, [settlementId, companyId]);
  if (!sRow.rows.length) throw err('التسوية غير موجودة', 'NOT_FOUND');
  const s = sRow.rows[0];
  const c = await loadCustody(client, companyId, s.custody_id, true);
  if (s.status === 'DRAFT') {
    await client.query(`UPDATE custody_settlements SET status='CANCELLED', updated_at=now() WHERE id=$1`, [settlementId]);
    await insertAuditLog(client, { companyId, userId, action: 'CUSTODY_SETTLEMENT_CANCELLED', entityType: 'custody_settlement', entityId: settlementId, details: { reason } });
    return;
  }
  if (s.status !== 'APPROVED') throw err('التسوية معكوسة/ملغاة سابقاً', 'INVALID_STATE');
  if (c.status === 'CLOSED') throw err('أعد فتح العهدة قبل عكس تسوياتها', 'INVALID_STATE');
  if (Number(s.excess_amount) > EPS) {
    const ca = (await client.query(`SELECT due_gl_account_id FROM custody_accounts WHERE id=$1`, [c.custody_account_id])).rows[0];
    const dueBal = ca?.due_gl_account_id ? await dueAccountBalance(client, companyId, ca.due_gl_account_id, String(c.currency_code).toUpperCase()) : 0;
    if (dueBal + EPS < Number(s.excess_amount)) throw err('سُدّد جزء من المستحق لصاحب العهدة: اعكس سند الصرف المرتبط أولاً ثم اعكس التسوية');
  }
  await reverseJournalBySource(client, { companyId, originalSourceType: 'CUSTODY_SETTLEMENT', originalSourceId: settlementId, reversalSourceType: 'CUSTODY_SETTLEMENT_REVERSAL', reversalSourceId: settlementId, description: `عكس تسوية عهدة ${c.custody_no} (${s.settlement_no})`, userId });
  const lines = (await client.query(`SELECT * FROM custody_settlement_lines WHERE settlement_id=$1 AND kind='SUPPLIER_INVOICE'`, [settlementId])).rows;
  for (const l of lines) await applyInvoicePaymentDelta(client, companyId, l.purchase_invoice_id, -Number(l.amount), userId);
  await client.query(`UPDATE custody_settlements SET status='REVERSED', reversed_at=now(), reversed_by_user_id=$2, reversal_reason=$3, updated_at=now() WHERE id=$1`, [settlementId, userId, reason]);
  await insertAuditLog(client, { companyId, userId, action: 'CUSTODY_SETTLEMENT_REVERSED', entityType: 'custody_settlement', entityId: settlementId, details: { settlementNo: s.settlement_no, reason } });
}

/* ───── القراءة والتقارير ───── */
export async function listCustodies(db: Db, companyId: string, f: { status?: string; holderType?: string; holderId?: string; overdue?: boolean; search?: string; purpose?: string; department?: string; currency?: string } = {}) {
  const params: unknown[] = [companyId]; let w = 'c.company_id = $1';
  if (f.status) { params.push(f.status); w += ` AND c.status = $${params.length}`; }
  if (f.currency) { params.push(f.currency.toUpperCase()); w += ` AND c.currency_code = $${params.length}`; }
  if (f.holderId) { params.push(f.holderId); w += ` AND (a.employee_id = $${params.length} OR a.person_id = $${params.length})`; }
  if (f.department) { params.push(f.department); w += ` AND c.department = $${params.length}`; }
  if (f.purpose) { params.push(`%${f.purpose}%`); w += ` AND c.purpose ILIKE $${params.length}`; }
  if (f.search) { params.push(`%${f.search}%`); w += ` AND (c.custody_no ILIKE $${params.length} OR c.purpose ILIKE $${params.length} OR COALESCE(e.full_name, p.name) ILIKE $${params.length})`; }
  const r = await db.query(
    `SELECT c.id, c.custody_no, c.purpose, c.department, c.currency_code, c.status, c.expected_settlement_date, c.created_at, c.custody_account_id,
            a.holder_type, a.gl_account_id, COALESCE(e.full_name, p.name) AS holder_name,
            COALESCE((SELECT SUM(amount) FROM custody_movements m WHERE m.custody_id=c.id AND m.kind='DISBURSEMENT' AND m.status='POSTED'),0) AS disbursed,
            COALESCE((SELECT SUM(amount) FROM custody_movements m WHERE m.custody_id=c.id AND m.kind='RETURN' AND m.status='POSTED'),0) AS returned,
            COALESCE((SELECT SUM(l.amount) FROM custody_settlement_lines l JOIN custody_settlements s ON s.id=l.settlement_id WHERE s.custody_id=c.id AND s.status='APPROVED' AND l.kind<>'LINK_ONLY'),0)
              - COALESCE((SELECT SUM(excess_amount) FROM custody_settlements s2 WHERE s2.custody_id=c.id AND s2.status='APPROVED'),0) AS settled
       FROM custodies c JOIN custody_accounts a ON a.id=c.custody_account_id
       LEFT JOIN payroll_employees e ON e.id=a.employee_id LEFT JOIN custody_persons p ON p.id=a.person_id
      WHERE ${w} ORDER BY c.created_at DESC LIMIT 1000`, params);
  const today = todayYmd();
  let rows = r.rows.map((x) => {
    const disbursed = r2(Number(x.disbursed)), returned = r2(Number(x.returned)), settled = r2(Number(x.settled));
    const balance = r2(disbursed - returned - settled);
    const exp = x.expected_settlement_date ? String(x.expected_settlement_date).slice(0, 10) : null;
    return {
      id: x.id as string, custodyNo: x.custody_no as string, holderName: x.holder_name as string, holderType: x.holder_type as string, purpose: x.purpose as string, department: x.department as string | null,
      currency: x.currency_code as string, status: x.status as string, expectedSettlementDate: exp, createdAt: x.created_at as string, glAccountId: x.gl_account_id as string,
      disbursed, returned, settled, balance, overdue: x.status === 'OPEN' && balance > EPS && !!exp && exp < today,
    };
  });
  if (f.overdue) rows = rows.filter((x) => x.overdue);
  return rows;
}

export async function custodySummary(db: Db, companyId: string) {
  const rows = await listCustodies(db, companyId, {});
  const byCcy: Record<string, { openCount: number; overdueCount: number; openBalance: number; overdueBalance: number }> = {};
  for (const r of rows) {
    if (r.status !== 'OPEN') continue;
    const b = byCcy[r.currency] ?? { openCount: 0, overdueCount: 0, openBalance: 0, overdueBalance: 0 };
    b.openCount++; b.openBalance = r2(b.openBalance + r.balance);
    if (r.overdue) { b.overdueCount++; b.overdueBalance = r2(b.overdueBalance + r.balance); }
    byCcy[r.currency] = b;
  }
  return { byCurrency: byCcy, closedCount: rows.filter((r) => r.status === 'CLOSED').length };
}

export async function getCustodyDetail(db: Db, companyId: string, id: string) {
  const c = await loadCustody(db, companyId, id);
  const bal = await custodyBalance(db, companyId, id);
  const movements = (await db.query(
    `SELECT m.*, v.voucher_no, cb.name AS cashbox_name FROM custody_movements m LEFT JOIN vouchers v ON v.id=m.voucher_id LEFT JOIN cashboxes cb ON cb.id=m.cashbox_id WHERE m.custody_id=$1 AND m.company_id=$2 ORDER BY m.created_at`, [id, companyId])).rows;
  const settlements = (await db.query(`SELECT * FROM custody_settlements WHERE custody_id=$1 AND company_id=$2 ORDER BY created_at`, [id, companyId])).rows;
  const lines = (await db.query(
    `SELECT l.*, a.name AS account_name, a.code AS account_code, pi.invoice_no, sp.name AS supplier_name, pi.id AS invoice_id FROM custody_settlement_lines l JOIN custody_settlements s ON s.id=l.settlement_id
       LEFT JOIN gl_accounts a ON a.id=l.gl_account_id LEFT JOIN purchase_invoices pi ON pi.id=l.purchase_invoice_id LEFT JOIN suppliers sp ON sp.id=l.supplier_id
      WHERE s.custody_id=$1 AND l.company_id=$2 ORDER BY s.created_at, l.line_no`, [id, companyId])).rows;
  const caRow0 = (await db.query(`SELECT id FROM custody_accounts WHERE id=$1`, [c.custody_account_id])).rows[0];
  const att = (await db.query(`SELECT id, settlement_id, file_name, content_type, created_at FROM custody_attachments WHERE custody_id=$1 AND company_id=$2 ORDER BY created_at`, [id, companyId])).rows;
  const audit = await getAuditTrail(db, companyId, [{ type: 'custody', id }, ...settlements.map((x) => ({ type: 'custody_settlement', id: x.id as string })), ...movements.filter((m) => m.voucher_id).map((m) => ({ type: 'voucher', id: m.voucher_id as string })), ...(caRow0?.id ? [{ type: 'custody_account', id: caRow0.id as string }] : [])]);
  const caRow = (await db.query(`SELECT a.due_gl_account_id, g.code AS due_code, g.name AS due_name FROM custody_accounts a LEFT JOIN gl_accounts g ON g.id=a.due_gl_account_id WHERE a.id=$1`, [c.custody_account_id])).rows[0];
  const ccyU = String(c.currency_code).toUpperCase();
  const due = {
    accountId: (caRow?.due_gl_account_id as string | null) ?? null, code: caRow?.due_code ?? null, name: caRow?.due_name ?? null,
    excessThisCustody: r2(settlements.filter((x) => x.status === 'APPROVED').reduce((a, x) => a + Number(x.excess_amount), 0)),
    holderBalance: caRow?.due_gl_account_id ? await dueAccountBalance(db, companyId, caRow.due_gl_account_id, ccyU) : 0,
  };
  return { custody: { ...c, balance: bal }, due, movements, settlements: settlements.map((s) => ({ ...s, lines: lines.filter((l) => l.settlement_id === s.id) })), attachments: att, audit };
}

export async function addAttachment(client: PoolClient, companyId: string, userId: string | null, custodyId: string, input: { settlementId?: string | null; fileName: string; contentType: string; data: string }) {
  await loadCustody(client, companyId, custodyId);
  if (input.data.length > 2_000_000) throw err('المرفق كبير جداً (الحد ~1.5 ميجابايت)');
  if (!/^(image\/(png|jpe?g|webp)|application\/pdf)$/i.test(input.contentType)) throw err('نوع المرفق غير مدعوم (صور أو PDF)');
  const r = await client.query(
    `INSERT INTO custody_attachments (company_id, custody_id, settlement_id, file_name, content_type, data, created_by_user_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [companyId, custodyId, input.settlementId ?? null, input.fileName.slice(0, 200), input.contentType, input.data, userId]);
  await insertAuditLog(client, { companyId, userId, action: 'CUSTODY_ATTACHMENT_ADDED', entityType: 'custody', entityId: custodyId, details: { fileName: input.fileName } });
  return r.rows[0].id as string;
}

/** رصيد الشخص لكل عملة (جميع عهده) + مطابقة مع دفتر الأستاذ لحسابه التحليلي. */
export async function personBalances(db: Db, companyId: string) {
  const rows = await listCustodies(db, companyId, {});
  const out = new Map<string, { holderName: string; holderType: string; glAccountId: string; byCurrency: Record<string, { openCount: number; balance: number; overdueBalance: number }> }>();
  for (const r of rows) {
    if (r.status === 'CANCELLED') continue;
    const k = r.glAccountId;
    const e = out.get(k) ?? { holderName: r.holderName, holderType: r.holderType, glAccountId: k, byCurrency: {} };
    const b = e.byCurrency[r.currency] ?? { openCount: 0, balance: 0, overdueBalance: 0 };
    if (r.status === 'OPEN') b.openCount++;
    b.balance = r2(b.balance + r.balance); if (r.overdue) b.overdueBalance = r2(b.overdueBalance + r.balance);
    e.byCurrency[r.currency] = b; out.set(k, e);
  }
  const gl = await db.query(
    `SELECT jl.gl_account_id, jl.currency_code, SUM(jl.debit - jl.credit) AS bal FROM journal_lines jl JOIN journal_entries je ON je.id=jl.entry_id AND je.company_id=jl.company_id
      WHERE jl.company_id=$1 AND je.status='POSTED' AND jl.gl_account_id = ANY($2::uuid[]) GROUP BY 1,2`, [companyId, [...out.keys()]]);
  const glMap = new Map(gl.rows.map((x) => [`${x.gl_account_id}|${x.currency_code}`, r2(Number(x.bal))]));
  return [...out.values()].map((e) => ({
    ...e,
    ledger: Object.fromEntries(Object.keys(e.byCurrency).map((c) => [c, glMap.get(`${e.glAccountId}|${c}`) ?? 0])),
    reconciled: Object.entries(e.byCurrency).every(([c, v]) => Math.abs((glMap.get(`${e.glAccountId}|${c}`) ?? 0) - v.balance) < 0.01),
  }));
}

export async function ensureCompanyCoaForCustody(client: PoolClient, companyId: string) { await ensureCompanyGlCoa(client, companyId); }
