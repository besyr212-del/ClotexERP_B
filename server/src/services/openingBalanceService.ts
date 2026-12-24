import type { PoolClient } from 'pg';
import { randomUUID } from 'node:crypto';
import {
  ensureCompanyOpeningBalanceGlAccount,
  getGlAccountIdByKey,
  GL_KEYS,
  resolveCashboxGlAccountId,
} from './glCoaService.js';
import { assertImportCurrencyMatchesBranch } from './nativeLedgerPolicy.js';
import { recordPartyAuditEvent } from './partyAuditLogService.js';
import { syncCustomerAdvances } from './glPostingService.js';

/**
 * الأرصدة الافتتاحية الموحّدة. كل رصيد = سجل في opening_balances + قيد يومية حقيقي
 * (source_type='OPENING') مقابل حساب «فروقات أرصدة افتتاحية»، بالعملة الأصلية بلا تحويل.
 * - عميل/مورد: سطر الذمة يحمل party_type/party_id فيظهر بكشف الحساب والأرصدة والميزان.
 * - صندوق/بنك: قيد GL فقط (حركة الصندوق التشغيلية تُنشأ بمسار إنشاء الصندوق ولا تتكرر هنا).
 * - حساب GL: مدين/دائن مباشر على الحساب المحدد.
 * - مخزون: قيمة رولات المستودع (طول × تكلفة المتر) مرة واحدة؛ كل رول يُعلَّم فلا يُقيَّم ثانية.
 * لا تكرار: فهرس فريد على (جهة، عملة) للفعّال؛ التصحيح = إلغاء بقيد عكسي ثم إدخال جديد.
 */

export type OpeningKind = 'CUSTOMER' | 'SUPPLIER' | 'CASHBOX' | 'GL_ACCOUNT' | 'INVENTORY';
export type OpeningSide = 'DEBIT' | 'CREDIT';

type Code = 'VALIDATION' | 'NOT_FOUND' | 'DUPLICATE';
function fail(message: string, code: Code): never {
  throw Object.assign(new Error(message), { code });
}
const round2 = (n: number) => Math.round(n * 100) / 100;

export type PostOpeningInput = {
  companyId: string;
  userId: string | null;
  kind: Exclude<OpeningKind, 'INVENTORY'>;
  subjectId: string;
  currencyCode?: string;
  amount: number;
  /** عميل: DEBIT = عليه لنا. مورد: CREDIT = له علينا. صندوق: DEBIT = رصيد موجود. حساب GL: الجانب الطبيعي. */
  side: OpeningSide;
  asOfDate: string;
  notes?: string | null;
};

type Line = { gl: string; debit: number; credit: number; cashboxId?: string | null; partyType?: string | null; partyId?: string | null; description: string };

async function insertEntry(
  client: PoolClient,
  p: { companyId: string; userId: string | null; date: string; description: string; sourceId: string; currency: string; lines: Line[] },
): Promise<string> {
  const d = round2(p.lines.reduce((s, l) => s + l.debit, 0));
  const c = round2(p.lines.reduce((s, l) => s + l.credit, 0));
  if (d !== c) throw Object.assign(new Error(`قيد غير متوازن: مدين ${d} دائن ${c}`), { code: 'GL_UNBALANCED' });
  const entryNo = `OB-${Date.now().toString(36).toUpperCase()}-${randomUUID().slice(0, 4).toUpperCase()}`;
  const ins = await client.query<{ id: string }>(
    `INSERT INTO journal_entries (company_id, entry_no, entry_date, description, source_type, source_id, status, created_by_user_id)
     VALUES ($1,$2,$3::date,$4,'OPENING',$5::uuid,'POSTED',$6) RETURNING id`,
    [p.companyId, entryNo, p.date, p.description, p.sourceId, p.userId],
  );
  const entryId = ins.rows[0].id;
  let n = 0;
  for (const l of p.lines) {
    n++;
    await client.query(
      `INSERT INTO journal_lines (company_id, entry_id, line_no, gl_account_id, cashbox_id, party_type, party_id, description, debit, credit, currency_code)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
      [p.companyId, entryId, n, l.gl, l.cashboxId ?? null, l.partyType ?? null, l.partyId ?? null, l.description, l.debit, l.credit, p.currency],
    );
  }
  const custLines = p.lines.filter((l) => l.partyType === 'CUSTOMER' && l.partyId);
  if (custLines.length) {
    const arId = await getGlAccountIdByKey(client, p.companyId, GL_KEYS.AR);
    const pairs = custLines.filter((l) => l.gl === arId).map((l) => ({ partyId: l.partyId as string, currency: p.currency }));
    if (pairs.length) await syncCustomerAdvances(client, p.companyId, pairs, { entryDate: p.date, userId: p.userId });
  }
  return entryId;
}

async function audit(client: PoolClient, companyId: string, userId: string | null, action: string, id: string, details: Record<string, unknown>) {
  await client.query(
    `INSERT INTO audit_logs(company_id,user_id,action,entity_type,entity_id,details) VALUES($1,$2,$3,'opening_balance',$4,$5::jsonb)`,
    [companyId, userId, action, id, JSON.stringify(details)],
  );
}

/** يسجّل السجل والقيد؛ فشل الفهرس الفريد = رصيد افتتاحي فعّال موجود مسبقاً. */
async function register(
  client: PoolClient,
  i: { companyId: string; userId: string | null; kind: OpeningKind; subjectId: string; currency: string; amount: number; side: OpeningSide; asOfDate: string; notes?: string | null },
): Promise<string> {
  try {
    const r = await client.query<{ id: string }>(
      `INSERT INTO opening_balances (company_id, kind, subject_id, currency_code, amount, side, as_of_date, notes, created_by_user_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8,$9) RETURNING id`,
      [i.companyId, i.kind, i.subjectId, i.currency, i.amount, i.side, i.asOfDate, i.notes ?? null, i.userId],
    );
    return r.rows[0].id;
  } catch (e) {
    if ((e as { code?: string }).code === '23505') {
      fail('يوجد رصيد افتتاحي فعّال لهذه الجهة بهذه العملة — ألغِه أولاً (تصحيح) ثم أدخل القيمة الجديدة', 'DUPLICATE');
    }
    throw e;
  }
}

export async function postOpeningBalance(client: PoolClient, input: PostOpeningInput): Promise<{ id: string; journalEntryId: string }> {
  const amount = round2(input.amount);
  if (!(amount > 0)) fail('المبلغ يجب أن يكون أكبر من صفر', 'VALIDATION');
  if (input.side !== 'DEBIT' && input.side !== 'CREDIT') fail('اتجاه غير صالح', 'VALIDATION');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.asOfDate)) fail('تاريخ غير صالح', 'VALIDATION');
  const cur = (input.currencyCode?.trim() || 'USD').toUpperCase();
  const { companyId, subjectId } = input;

  await ensureCompanyOpeningBalanceGlAccount(client, companyId);
  const equity = await getGlAccountIdByKey(client, companyId, GL_KEYS.OPENING_BALANCE_EQUITY);
  let mainGl: string;
  let name: string;
  let partyType: string | null = null;
  let cashboxId: string | null = null;

  if (input.kind === 'CUSTOMER' || input.kind === 'SUPPLIER') {
    const t = input.kind === 'CUSTOMER' ? 'customers' : 'suppliers';
    const r = await client.query<{ name: string }>(`SELECT name FROM ${t} WHERE id=$1 AND company_id=$2`, [subjectId, companyId]);
    if (!r.rows.length) fail(input.kind === 'CUSTOMER' ? 'العميل غير موجود' : 'المورد غير موجود', 'NOT_FOUND');
    name = r.rows[0].name;
    partyType = input.kind;
    mainGl = await getGlAccountIdByKey(client, companyId, input.kind === 'CUSTOMER' ? GL_KEYS.AR : GL_KEYS.AP);
  } else if (input.kind === 'CASHBOX') {
    const r = await client.query<{ name: string; account_kind: string; currency_code: string }>(
      `SELECT name, account_kind, currency_code FROM cashboxes WHERE id=$1 AND company_id=$2`, [subjectId, companyId]);
    if (!r.rows.length) fail('الصندوق غير موجود', 'NOT_FOUND');
    name = r.rows[0].name;
    if (cur !== r.rows[0].currency_code) fail(`عملة الرصيد يجب أن تطابق عملة الصندوق (${r.rows[0].currency_code})`, 'VALIDATION');
    mainGl = await resolveCashboxGlAccountId(client, companyId, r.rows[0].account_kind);
    cashboxId = subjectId;
  } else {
    const r = await client.query<{ name: string; is_posting: boolean; system_key: string | null }>(
      `SELECT name, is_posting, system_key FROM gl_accounts WHERE id=$1 AND company_id=$2`, [subjectId, companyId]);
    if (!r.rows.length) fail('الحساب المحاسبي غير موجود', 'NOT_FOUND');
    if (!r.rows[0].is_posting) fail('الحساب تجميعي ولا يقبل قيوداً', 'VALIDATION');
    if (r.rows[0].system_key === GL_KEYS.OPENING_BALANCE_EQUITY) fail('لا يصح رصيد افتتاحي على حساب فروقات الافتتاح نفسه', 'VALIDATION');
    name = r.rows[0].name;
    mainGl = subjectId;
  }

  const id = await register(client, { ...input, currency: cur, amount });
  const desc = `رصيد افتتاحي — ${name}${input.notes ? ` (${input.notes})` : ''}`;
  const main: Line = {
    gl: mainGl, debit: input.side === 'DEBIT' ? amount : 0, credit: input.side === 'CREDIT' ? amount : 0,
    cashboxId, partyType, partyId: partyType ? subjectId : null, description: desc,
  };
  const counter: Line = { gl: equity, debit: main.credit, credit: main.debit, description: desc };
  const entryId = await insertEntry(client, { companyId, userId: input.userId, date: input.asOfDate, description: desc, sourceId: id, currency: cur, lines: [main, counter] });
  await client.query(`UPDATE opening_balances SET journal_entry_id=$2 WHERE id=$1`, [id, entryId]);
  const obDelta = input.side === 'DEBIT' ? amount : -amount;
  await audit(client, companyId, input.userId, 'OPENING_BALANCE_POSTED', id, {
    kind: input.kind, subjectId, currency: cur, amount, side: input.side, asOfDate: input.asOfDate,
    ...(partyType === 'CUSTOMER' || partyType === 'SUPPLIER'
      ? {
          _partyAudit: true,
          partyType,
          partyId: subjectId,
          partyName: name,
          activityType: 'OPENING_BALANCE_POSTED',
          categoryGroup: 'FINANCIAL',
          referenceType: 'OPENING_BALANCE',
          referenceId: id,
          referenceNo: input.asOfDate,
          status: 'CONFIRMED',
          currencyCode: cur,
          financialDelta: obDelta,
          reason: input.notes?.trim() || null,
          description: desc,
          after: { side: input.side, amount, currencyCode: cur, asOfDate: input.asOfDate },
          eventKey: `OB_POST:${id}`,
        }
      : {}),
  });
  return { id, journalEntryId: entryId };
}

/** قيمة المخزون الافتتاحي لمستودع: رولات متاحة/محجوزة بتكلفة وطول، غير مُقيَّمة سابقاً، مجمّعة بعملة التكلفة. */
export async function postInventoryOpening(
  client: PoolClient,
  input: { companyId: string; userId: string | null; warehouseId: string; asOfDate: string; notes?: string | null },
): Promise<{ entries: Array<{ id: string; currency: string; amount: number; rolls: number }>; skippedWithoutCost: number }> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.asOfDate)) fail('تاريخ غير صالح', 'VALIDATION');
  const w = await client.query<{ name: string }>(`SELECT name FROM warehouses WHERE id=$1 AND company_id=$2`, [input.warehouseId, input.companyId]);
  if (!w.rows.length) fail('المستودع غير موجود', 'NOT_FOUND');
  await ensureCompanyOpeningBalanceGlAccount(client, input.companyId);
  const equity = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.OPENING_BALANCE_EQUITY);
  const inv = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.INVENTORY);

  const groups = (await client.query<{ cur: string; amount: string; n: string }>(
    `SELECT COALESCE(currency_code,'USD') AS cur, ROUND(SUM(length_m * unit_cost),2)::text AS amount, COUNT(*)::text AS n
       FROM fabric_rolls
      WHERE company_id=$1 AND warehouse_id=$2 AND status IN ('AVAILABLE','RESERVED')
        AND opening_balance_id IS NULL AND unit_cost IS NOT NULL AND unit_cost > 0 AND length_m > 0
      GROUP BY 1`, [input.companyId, input.warehouseId])).rows;
  const skipped = Number((await client.query<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM fabric_rolls
      WHERE company_id=$1 AND warehouse_id=$2 AND status IN ('AVAILABLE','RESERVED') AND opening_balance_id IS NULL
        AND (unit_cost IS NULL OR unit_cost <= 0 OR length_m <= 0)`, [input.companyId, input.warehouseId])).rows[0].n);

  const entries: Array<{ id: string; currency: string; amount: number; rolls: number }> = [];
  for (const g of groups) {
    const amount = round2(Number(g.amount));
    if (!(amount > 0)) continue;
    const id = await register(client, { companyId: input.companyId, userId: input.userId, kind: 'INVENTORY', subjectId: input.warehouseId, currency: g.cur, amount, side: 'DEBIT', asOfDate: input.asOfDate, notes: input.notes });
    const desc = `رصيد افتتاحي مخزون — ${w.rows[0].name}`;
    const entryId = await insertEntry(client, {
      companyId: input.companyId, userId: input.userId, date: input.asOfDate, description: desc, sourceId: id, currency: g.cur,
      lines: [{ gl: inv, debit: amount, credit: 0, description: desc }, { gl: equity, debit: 0, credit: amount, description: desc }],
    });
    await client.query(`UPDATE opening_balances SET journal_entry_id=$2 WHERE id=$1`, [id, entryId]);
    await client.query(
      `UPDATE fabric_rolls SET opening_balance_id=$3
        WHERE company_id=$1 AND warehouse_id=$2 AND status IN ('AVAILABLE','RESERVED') AND opening_balance_id IS NULL
          AND COALESCE(currency_code,'USD')=$4 AND unit_cost IS NOT NULL AND unit_cost > 0 AND length_m > 0`,
      [input.companyId, input.warehouseId, id, g.cur]);
    await audit(client, input.companyId, input.userId, 'OPENING_BALANCE_POSTED', id, { kind: 'INVENTORY', warehouseId: input.warehouseId, currency: g.cur, amount, rolls: Number(g.n) });
    entries.push({ id, currency: g.cur, amount, rolls: Number(g.n) });
  }
  return { entries, skippedWithoutCost: skipped };
}

/** إلغاء/تصحيح: قيد عكسي بنفس المصدر OPENING (فيُصفّر الأثر بكشف الحساب)، ويبقى السجل للتدقيق. */
export async function voidOpeningBalance(
  client: PoolClient,
  input: { companyId: string; userId: string | null; id: string; reason: string },
): Promise<{ voidEntryId: string }> {
  const reason = input.reason?.trim();
  if (!reason) fail('سبب الإلغاء/التصحيح مطلوب', 'VALIDATION');
  const r = await client.query<{ id: string; status: string; journal_entry_id: string | null; as_of_date: string; currency_code: string; kind: string; subject_id: string; amount: string; side: string }>(
    `SELECT id, status, journal_entry_id, as_of_date::text, currency_code, kind, subject_id, amount::text, side FROM opening_balances WHERE id=$1 AND company_id=$2 FOR UPDATE`,
    [input.id, input.companyId]);
  if (!r.rows.length) fail('الرصيد الافتتاحي غير موجود', 'NOT_FOUND');
  const ob = r.rows[0];
  if (ob.status !== 'ACTIVE') fail('الرصيد ملغى مسبقاً', 'VALIDATION');
  if (!ob.journal_entry_id) fail('لا قيد مرتبط بهذا الرصيد', 'VALIDATION');

  const lines = (await client.query<{ gl_account_id: string; cashbox_id: string | null; party_type: string | null; party_id: string | null; debit: string; credit: string }>(
    `SELECT gl_account_id, cashbox_id, party_type, party_id, debit, credit FROM journal_lines WHERE entry_id=$1 AND company_id=$2 ORDER BY line_no`,
    [ob.journal_entry_id, input.companyId])).rows;
  const desc = `إلغاء/تصحيح رصيد افتتاحي — ${reason}`;
  const entryId = await insertEntry(client, {
    companyId: input.companyId, userId: input.userId, date: ob.as_of_date, description: desc, sourceId: randomUUID(), currency: ob.currency_code,
    lines: lines.map((l) => ({ gl: l.gl_account_id, debit: Number(l.credit), credit: Number(l.debit), cashboxId: l.cashbox_id, partyType: l.party_type, partyId: l.party_id, description: desc })),
  });
  await client.query(
    `UPDATE opening_balances SET status='VOIDED', voided_at=now(), voided_by_user_id=$3, void_reason=$4, void_entry_id=$5 WHERE id=$1 AND company_id=$2`,
    [input.id, input.companyId, input.userId, reason, entryId]);
  if (ob.kind === 'INVENTORY') {
    await client.query(`UPDATE fabric_rolls SET opening_balance_id=NULL WHERE company_id=$1 AND opening_balance_id=$2`, [input.companyId, input.id]);
  }
  const obVoidAmt = round2(Number(ob.amount));
  await audit(client, input.companyId, input.userId, 'OPENING_BALANCE_VOIDED', input.id, {
    reason, voidEntryId: entryId,
    ...(ob.kind === 'CUSTOMER' || ob.kind === 'SUPPLIER'
      ? {
          _partyAudit: true,
          partyType: ob.kind,
          partyId: ob.subject_id,
          activityType: 'OPENING_BALANCE_VOIDED',
          categoryGroup: 'FINANCIAL',
          referenceType: 'OPENING_BALANCE',
          referenceId: input.id,
          referenceNo: ob.as_of_date,
          status: 'VOIDED',
          amount: obVoidAmt,
          currencyCode: ob.currency_code,
          financialDelta: ob.side === 'DEBIT' ? -obVoidAmt : obVoidAmt,
          description: desc,
          before: { status: 'ACTIVE', amount: obVoidAmt, currencyCode: ob.currency_code, side: ob.side },
          after: { status: 'VOIDED' },
          eventKey: `OB_VOID:${input.id}`,
        }
      : {}),
  });
  return { voidEntryId: entryId };
}

export async function listOpeningBalances(
  client: PoolClient | { query: PoolClient['query'] },
  companyId: string,
  q: { kind?: string; status?: string },
) {
  const params: unknown[] = [companyId];
  let where = 'ob.company_id=$1';
  if (q.kind) { params.push(q.kind); where += ` AND ob.kind=$${params.length}`; }
  if (q.status) { params.push(q.status); where += ` AND ob.status=$${params.length}`; }
  const r = await client.query(
    `SELECT ob.id, ob.kind, ob.subject_id, ob.currency_code, ob.amount, ob.side, ob.as_of_date, ob.status, ob.notes, ob.created_at, ob.voided_at, ob.void_reason,
            COALESCE(c.name, s.name, cb.name, g.name, w.name) AS subject_name
       FROM opening_balances ob
       LEFT JOIN customers c ON ob.kind='CUSTOMER' AND c.id=ob.subject_id
       LEFT JOIN suppliers s ON ob.kind='SUPPLIER' AND s.id=ob.subject_id
       LEFT JOIN cashboxes cb ON ob.kind='CASHBOX' AND cb.id=ob.subject_id
       LEFT JOIN gl_accounts g ON ob.kind='GL_ACCOUNT' AND g.id=ob.subject_id
       LEFT JOIN warehouses w ON ob.kind='INVENTORY' AND w.id=ob.subject_id
      WHERE ${where} ORDER BY ob.created_at DESC LIMIT 500`, params);
  return r.rows;
}


// ───────────────────────────── استيراد أرصدة افتتاحية لزبائن من Excel ─────────────────────────────

export type CustomerOpeningImportRow = { name: string; amount: number; side: OpeningSide };
export type CustomerOpeningImportStatus =
  | 'READY' | 'CREATE'
  | 'SKIP_DUPLICATE_IN_FILE' | 'SKIP_ZERO' | 'SKIP_INVALID' | 'SKIP_NOT_FOUND' | 'SKIP_TOTAL_ROW'
  | 'SKIP_HAS_OPENING' | 'SKIP_HAS_LEGACY_OPENING' | 'SKIP_NO_CREATE_PERMISSION';
export type CustomerOpeningImportLine = {
  index: number; name: string; amount: number; side: OpeningSide; status: CustomerOpeningImportStatus; customerId?: string;
};
export type CustomerOpeningImportResult = {
  applied: boolean;
  lines: CustomerOpeningImportLine[];
  totals: { rows: number; ready: number; toCreate: number; skipped: number; debit: number; credit: number; currency: string };
};

/** صفوف الإجماليات/المجاميع الفرعية/الصافي (مثل «الاجمالى» بملف الموردين) ليست أطرافاً ولا تُستورد أبداً. */
export function isTotalsRowName(raw: string): boolean {
  const n = String(raw ?? '').replace(/[\u064B-\u0652\u0640]/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/\s+/g, ' ').trim().toLowerCase();
  if (!n) return false;
  if (/^(grand |sub ?)?(total|totals|sum|net|balance)( .*)?$/.test(n)) return true;
  return /^(ال)?(اجمالي|مجموع|مجاميع|صافي)( (ال)?(كلي|كل|عام|فرعي|دائنين|مدينين|موردين|عملاء|رصيد|ارصده|مستحق|مستحقات|دائن|مدين|حساب|حسابات))*$/.test(n);
}

const normName = (v: string) => String(v ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * يستورد أرصدة افتتاحية لزبائن (اسم + رصيد) دون سندات أو حركات سابقة: لكل زبون رصيد افتتاحي واحد بقيد OPENING فقط.
 * معاينة (dryRun) بلا أي كتابة، والتنفيذ ذرّي داخل معاملة المُستدعي. لا يمسّ زبوناً له رصيد افتتاحي فعّال
 * أو قيد افتتاحي قديم بنفس العملة (للتصحيح استخدم إلغاء/تصحيح الرصيد الافتتاحي).
 */
export async function importCustomerOpeningBalances(
  client: PoolClient,
  input: {
    companyId: string; userId: string | null; currencyCode: string; asOfDate: string;
    createMissing: boolean; canCreateCustomers: boolean; dryRun: boolean; fileName?: string | null;
    rows: CustomerOpeningImportRow[];
    /** الطرف: عملاء (افتراضي) أو موردون — نفس المنطق والمعاينة والتخطّي. */
    partyKind?: 'CUSTOMER' | 'SUPPLIER';
  },
): Promise<CustomerOpeningImportResult> {
  const partyKind = input.partyKind ?? 'CUSTOMER';
  const table = partyKind === 'CUSTOMER' ? 'customers' : 'suppliers';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.asOfDate)) fail('تاريخ غير صالح', 'VALIDATION');
  const cur = (input.currencyCode || 'USD').trim().toUpperCase();
  if (partyKind === 'CUSTOMER') await assertImportCurrencyMatchesBranch(client, input.companyId, cur);
  const okCur = await client.query('SELECT 1 FROM currencies WHERE code=$1', [cur]);
  if (!okCur.rows.length) fail(`العملة ${cur} غير معرّفة`, 'VALIDATION');

  const customers = (await client.query<{ id: string; name: string }>(`SELECT id, name FROM ${table} WHERE company_id=$1`, [input.companyId])).rows;
  const byName = new Map<string, string>();
  for (const c of customers) { const k = normName(c.name); if (!byName.has(k)) byName.set(k, c.id); }
  const active = new Set((await client.query<{ subject_id: string }>(
    `SELECT subject_id FROM opening_balances WHERE company_id=$1 AND kind='${partyKind}' AND currency_code=$2 AND status='ACTIVE'`, [input.companyId, cur])).rows.map((r) => r.subject_id));
  // قيود افتتاحية قديمة (قبل السجل الموحّد) بنفس العملة: لا تُكرَّر فوقها
  const legacy = new Set((await client.query<{ party_id: string }>(
    `SELECT DISTINCT jl.party_id FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id AND je.company_id = jl.company_id
      WHERE jl.company_id=$1 AND jl.party_type='${partyKind}' AND jl.currency_code=$2 AND je.source_type='OPENING' AND je.status='POSTED'
        AND je.id NOT IN (SELECT journal_entry_id FROM opening_balances WHERE journal_entry_id IS NOT NULL AND company_id=$1)
        AND je.id NOT IN (SELECT void_entry_id FROM opening_balances WHERE void_entry_id IS NOT NULL AND company_id=$1)`, [input.companyId, cur])).rows.map((r) => r.party_id));

  const lines: CustomerOpeningImportLine[] = [];
  const seenInFile = new Set<string>();
  input.rows.forEach((r, i) => {
    const name = String(r.name ?? '').replace(/\s+/g, ' ').trim();
    const amount = Math.round((Number(r.amount) || 0) * 100) / 100;
    const base = { index: i + 1, name, amount, side: r.side };
    const key = normName(name);
    if (isTotalsRowName(name)) return void lines.push({ ...base, status: 'SKIP_TOTAL_ROW' });
    if (!name || !Number.isFinite(Number(r.amount))) return void lines.push({ ...base, status: 'SKIP_INVALID' });
    if (amount === 0) return void lines.push({ ...base, status: 'SKIP_ZERO' });
    if (amount < 0) return void lines.push({ ...base, status: 'SKIP_INVALID' });
    if (seenInFile.has(key)) return void lines.push({ ...base, status: 'SKIP_DUPLICATE_IN_FILE' });
    seenInFile.add(key);
    const id = byName.get(key);
    if (!id) {
      if (!input.createMissing) return void lines.push({ ...base, status: 'SKIP_NOT_FOUND' });
      if (!input.canCreateCustomers) return void lines.push({ ...base, status: 'SKIP_NO_CREATE_PERMISSION' });
      return void lines.push({ ...base, status: 'CREATE' });
    }
    if (active.has(id)) return void lines.push({ ...base, status: 'SKIP_HAS_OPENING', customerId: id });
    if (legacy.has(id)) return void lines.push({ ...base, status: 'SKIP_HAS_LEGACY_OPENING', customerId: id });
    lines.push({ ...base, status: 'READY', customerId: id });
  });

  if (!input.dryRun) {
    let seq = 0;
    for (const l of lines) {
      if (l.status !== 'READY' && l.status !== 'CREATE') continue;
      let customerId = l.customerId;
      if (l.status === 'CREATE') {
        seq += 1;
        const code = `${partyKind === 'CUSTOMER' ? 'CUS' : 'SUP'}-${Date.now().toString(36).toUpperCase().slice(-5)}${String(seq).padStart(3, '0')}`;
        const ins = await client.query<{ id: string }>(
          `INSERT INTO ${table}(company_id, code, name, notes) VALUES ($1,$2,$3,$4) RETURNING id`,
          [input.companyId, code, l.name, 'أُنشئ من استيراد الأرصدة الافتتاحية (Excel)']);
        customerId = ins.rows[0].id;
        l.customerId = customerId;
        await recordPartyAuditEvent(client, {
          companyId: input.companyId,
          userId: input.userId,
          partyType: partyKind,
          partyId: customerId,
          partyName: l.name,
          partyCode: code,
          action: 'PARTY_CREATED',
          categoryGroup: 'ADMIN',
          entityType: partyKind === 'CUSTOMER' ? 'customer' : 'supplier',
          entityId: customerId,
          referenceType: partyKind,
          referenceId: customerId,
          referenceNo: code,
          status: 'ACTIVE',
          description: `إنشاء حساب من استيراد الأرصدة الافتتاحية: ${l.name}`,
          after: { name: l.name, code },
          eventKey: `PTY_CR:${customerId}`,
        });
      }
      await postOpeningBalance(client, {
        companyId: input.companyId, userId: input.userId, kind: partyKind, subjectId: customerId!, currencyCode: cur,
        amount: l.amount, side: l.side, asOfDate: input.asOfDate, notes: input.fileName ? `استيراد ${input.fileName}` : 'استيراد Excel',
      });
    }
    const n = lines.filter((l) => l.status === 'READY' || l.status === 'CREATE').length;
    await audit(client, input.companyId, input.userId, 'OPENING_BALANCE_IMPORT', randomUUID(), {
      kind: partyKind, currency: cur, asOfDate: input.asOfDate, file: input.fileName ?? null, imported: n,
      createdCustomers: lines.filter((l) => l.status === 'CREATE').length, skipped: lines.length - n,
    });
  }

  const ok = lines.filter((l) => l.status === 'READY' || l.status === 'CREATE');
  const sum = (side: OpeningSide) => Math.round(ok.filter((l) => l.side === side).reduce((s, l) => s + l.amount, 0) * 100) / 100;
  return {
    applied: !input.dryRun,
    lines,
    totals: { rows: lines.length, ready: lines.filter((l) => l.status === 'READY').length, toCreate: lines.filter((l) => l.status === 'CREATE').length,
      skipped: lines.length - ok.length, debit: sum('DEBIT'), credit: sum('CREDIT'), currency: cur },
  };
}
