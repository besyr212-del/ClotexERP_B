import type { FastifyPluginAsync } from 'fastify';
import { assertFreshVersion, expectedVersionFor } from '../services/realtimeSync.js';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { getPool } from '../db/pool.js';
import { authenticateRequest, canSeeCustomerFinance, canSeeFinance, requireEditOrGrant, userCan } from '../middleware/auth.js';
import { ArabicErrors } from '../utils/arabicErrors.js';
import { generateSequentialDocumentNo } from '../utils/documentNumbers.js';
import { sendError } from '../middleware/errorHandler.js';
import { describePartyChanges, insertPartyActivityLog } from '../services/partyActivityLogService.js';
import { recordPartyAuditEvent } from '../services/partyAuditLogService.js';
import { getCustomerStatement, getCustomerStatementByCurrency, getPartyStatementRange, getPartyStatementRanges } from '../services/partyStatementService.js';
import { previewCustomerPurge, purgeCustomerAccount } from '../services/purgeCustomerService.js';
import { assertSalesRep, createSalesRep, listSalesRepCandidates, updateSalesRep } from '../services/salesRepService.js';
import { createSalesInvoice } from '../services/salesInvoiceService.js';
import { applyVoucherConfirmation, insertDraftVoucher } from '../services/voucherCashboxService.js';
import { ensureCompanyInvoiceGlAccounts, getGlAccountIdByKey, GL_KEYS } from '../services/glCoaService.js';
import { syncCustomerAdvances } from '../services/glPostingService.js';
import { normalizeStatementImportSaleLines } from '../services/statementImportSaleLines.js';
import { customerBodySchema, formatZodValidationMessage } from '../utils/partyBodySchema.js';
import {
  createCategory, financeTotals, listCategoriesWithCounts, queryRegister, setCustomerCategories, updateCategory,
  type RegisterFilters, type RegisterRow,
} from '../services/customerRegisterService.js';
import { nativeLedgerCurrency } from '../services/nativeLedgerPolicy.js';

const customerBody = customerBodySchema;

const importedSaleLineBody = z.object({
  date: z.string().optional(),
  originalDateValue: z.string().optional().default(''),
  dateParseSource: z.string().optional().default(''),
  materialName: z.string().optional().default(''),
  quantity: z.coerce.number().nonnegative().default(0),
  rolls: z.coerce.number().nonnegative().default(0),
  city: z.string().optional().default(''),
  unitPrice: z.coerce.number().nonnegative().default(0),
  total: z.coerce.number().positive(),
  note: z.string().optional().default(''),
});

const importedPaymentBody = z.object({
  date: z.string().min(1),
  originalDateValue: z.string().optional().default(''),
  dateParseSource: z.string().optional().default(''),
  amount: z.coerce.number().positive(),
  kind: z.enum(['payment', 'return']).default('payment'),
  rawLabel: z.string().optional().default(''),
});

const importStatementBody = z.object({
  fileName: z.string().min(1),
  customerName: z.string().min(1),
  orderDate: z.string().min(1),
  currencyCode: z.string().min(1).default('USD'),
  cashboxId: z.string().uuid().optional().nullable(),
  saleLines: z.array(importedSaleLineBody).default([]),
  payments: z.array(importedPaymentBody).default([]),
  returnPayments: z.array(importedPaymentBody).default([]),
  sheetBalance: z.coerce.number().optional().nullable(),
  computedSalesTotal: z.coerce.number().nonnegative(),
  paymentsTotal: z.coerce.number().nonnegative().default(0),
  returnsTotal: z.coerce.number().nonnegative().default(0),
  computedBalance: z.coerce.number().default(0),
  balanceDifference: z.coerce.number().default(0),
});

function genCode() {
  return `CUS-${Date.now().toString(36).toUpperCase().slice(-6)}`;
}

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function safeDocumentPart(value: string): string {
  return value
    .trim()
    .replace(/\.[^.]+$/, '')
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 36) || 'CUSTOMER';
}

function stableUuid(seed: string): string {
  const hex = createHash('sha1').update(seed).digest('hex').slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function isValidIsoDateOnly(value: string | null | undefined): value is string {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [yearText, monthText, dayText] = value.split('-');
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function validateImportedStatementDates(input: z.infer<typeof importStatementBody>): string[] {
  const errors: string[] = [];
  if (!isValidIsoDateOnly(input.orderDate)) errors.push('تاريخ الكشف غير صالح أو غير مفهوم.');
  input.saleLines.forEach((line, index) => {
    if (!isValidIsoDateOnly(line.date)) errors.push(`تاريخ بند المبيعات رقم ${index + 1} غير صالح أو غير مفهوم.`);
  });
  [...input.payments, ...input.returnPayments].forEach((payment, index) => {
    if (!isValidIsoDateOnly(payment.date)) errors.push(`تاريخ الدفعة/المرتجع رقم ${index + 1} غير صالح أو غير مفهوم.`);
  });
  return errors;
}

async function resolveImportedCustomer(client: any, companyId: string, customerName: string) {
  const exact = await client.query(
    `SELECT id, code, name FROM customers WHERE company_id=$1 AND lower(trim(name))=lower(trim($2)) LIMIT 1`,
    [companyId, customerName],
  );
  if (exact.rows.length) return exact.rows[0] as { id: string; code: string; name: string };

  const created = await client.query(
    `INSERT INTO customers(company_id, code, name, notes)
     VALUES($1,$2,$3,$4)
     RETURNING id, code, name`,
    [companyId, genCode(), customerName.trim(), 'أضيف تلقائياً من استيراد كشف حساب عميل Excel'],
  );
  return created.rows[0] as { id: string; code: string; name: string };
}

async function existingSalesInvoiceId(client: any, companyId: string, invoiceNos: string[], fileName: string) {
  const row = await client.query(
    `SELECT id, invoice_no
     FROM sales_invoices
     WHERE company_id=$1
       AND (invoice_no = ANY($2::text[]) OR COALESCE(notes,'') ILIKE $3)
     ORDER BY created_at ASC
     LIMIT 1`,
    [companyId, invoiceNos, `%${fileName}%`],
  );
  return row.rows[0] ?? null;
}

async function syncImportedInvoiceLineMetadata(
  client: any,
  input: {
    companyId: string;
    invoiceId: string;
    fileName: string;
    saleLines: z.infer<typeof importedSaleLineBody>[];
  },
) {
  if (!input.saleLines.length) return 0;
  let updated = 0;
  for (let i = 0; i < input.saleLines.length; i++) {
    const line = input.saleLines[i];
    const result = await client.query(
      `UPDATE sales_invoice_lines
       SET metadata = COALESCE(metadata, '{}'::jsonb) || $4::jsonb
       WHERE company_id=$1 AND invoice_id=$2 AND line_no=$3`,
      [
        input.companyId,
        input.invoiceId,
        i + 1,
        JSON.stringify({
          statementImport: true,
          fileName: input.fileName,
          rowDate: line.date,
          originalDateValue: line.originalDateValue || null,
          dateParseSource: line.dateParseSource || null,
          materialName: line.materialName,
          city: line.city,
          unitPrice: line.unitPrice,
          rolls: line.rolls,
          sourceLine: i + 1,
          note: line.note,
        }),
      ],
    );
    updated += result.rowCount ?? 0;
  }
  return updated;
}

async function voucherAlreadyImported(
  client: any,
  input: {
    companyId: string;
    customerId: string;
    voucherDate: string;
    amount: number;
    referenceNo: string;
    legacyReferenceNo: string;
  },
) {
  const row = await client.query(
    `SELECT id FROM vouchers
     WHERE company_id=$1 AND party_type='CUSTOMER' AND party_id=$2
       AND voucher_type='RECEIPT' AND voucher_date=$3::date
       AND amount=$4 AND status <> 'CANCELLED'
       AND (
         (reference_document_type='CUSTOMER_STATEMENT_IMPORT' AND reference_document_no=$5)
         OR (reference_document_type='OLD_CUSTOMER_STATEMENT_IMPORT' AND reference_document_no=$6)
       )
     LIMIT 1`,
    [input.companyId, input.customerId, input.voucherDate.slice(0, 10), input.amount, input.referenceNo, input.legacyReferenceNo],
  );
  return row.rows.length > 0;
}

async function insertCustomerCreditJournal(
  client: any,
  input: {
    companyId: string;
    userId: string | null;
    customerId: string;
    entryDate: string;
    amount: number;
    sourceSeed: string;
    description: string;
  },
) {
  const amount = round2(input.amount);
  if (amount <= 0) return false;
  const sourceId = stableUuid(input.sourceSeed);
  const exists = await client.query(
    `SELECT id FROM journal_entries WHERE company_id=$1 AND source_type='OPENING' AND source_id=$2::uuid LIMIT 1`,
    [input.companyId, sourceId],
  );
  if (exists.rows.length) return false;

  await ensureCompanyInvoiceGlAccounts(client, input.companyId);
  const arId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.AR);
  const salesReturnId = await getGlAccountIdByKey(client, input.companyId, GL_KEYS.SALES_RETURNS);
  const entryNo = await generateSequentialDocumentNo(client, input.companyId, 'ACCOUNT_STATEMENT');

  const ins = await client.query(
    `INSERT INTO journal_entries (company_id, entry_no, entry_date, description, source_type, source_id, status, created_by_user_id)
     VALUES ($1,$2,$3::date,$4,'OPENING',$5::uuid,'POSTED',$6)
     RETURNING id`,
    [input.companyId, entryNo, input.entryDate.slice(0, 10), input.description, sourceId, input.userId],
  );
  const entryId = ins.rows[0].id;
  await client.query(
    `INSERT INTO journal_lines (company_id, entry_id, line_no, gl_account_id, description, debit, credit, currency_code)
     VALUES ($1,$2,1,$3,$4,$5,0,'USD')`,
    [input.companyId, entryId, salesReturnId, input.description, amount],
  );
  await client.query(
    `INSERT INTO journal_lines (company_id, entry_id, line_no, gl_account_id, party_type, party_id, description, debit, credit, currency_code)
     VALUES ($1,$2,2,$3,'CUSTOMER',$4,$5,0,$6,'USD')`,
    [input.companyId, entryId, arId, input.customerId, input.description, amount],
  );
  await syncCustomerAdvances(client, input.companyId, [{ partyId: input.customerId, currency: 'USD' }], {
    entryDate: input.entryDate.slice(0, 10),
    userId: input.userId,
  });
  return true;
}

async function assertTelegramChatAvailable(
  companyId: string,
  chatId: string,
  targetId?: string,
  db: { query: <T = any>(sql: string, params?: unknown[]) => Promise<{ rows: T[] }> } = getPool(),
) {
  const value = chatId.trim();
  if (!value) return;
  const duplicate = await db.query<{ target_name: string }>(
    `SELECT target_name FROM telegram_chat_links
     WHERE company_id=$1 AND chat_id=$2 AND is_active=true
       AND ($3::uuid IS NULL OR target_id IS DISTINCT FROM $3::uuid)
     LIMIT 1`,
    [companyId, value, targetId ?? null],
  );
  if (duplicate.rows.length) {
    throw Object.assign(new Error(`هذا Chat ID مرتبط مسبقاً بـ ${duplicate.rows[0].target_name}.`), { code: 'TELEGRAM_DUPLICATE' });
  }
}

const CUSTOMER_FIELD_LABELS: Record<string, string> = { name: 'الاسم', phone: 'الهاتف', email: 'البريد', address: 'العنوان', notes: 'الملاحظات', telegram_label: 'اسم تيليغرام' };

export const customerRoutes: FastifyPluginAsync = async (app) => {
  // موظفون يصلحون مندوبين (للاختيار ببطاقة الزبون وفلاتر التقارير) — بلا أي بيانات أجور
  app.get('/sales-reps', { preHandler: authenticateRequest }, async (req, reply) => {
    const all = (req.query as { all?: string }).all === '1';
    return reply.send({ ok: true, data: await listSalesRepCandidates(getPool(), req.user!.companyId, all) });
  });

  const repBody = z.object({
    fullName: z.string().min(1).max(120).optional(),
    phone: z.string().max(40).nullable().optional(),
    notes: z.string().max(300).nullable().optional(),
    isActive: z.boolean().optional(),
  });
  app.post('/sales-reps', { preHandler: authenticateRequest }, async (req, reply) => {
    const p = repBody.safeParse(req.body);
    if (!p.success || !p.data.fullName) return sendError(reply, 400, 'اسم المندوب مطلوب', 'VALIDATION');
    try {
      return reply.status(201).send({ ok: true, data: await createSalesRep(getPool(), req.user!.companyId, { fullName: p.data.fullName, phone: p.data.phone, notes: p.data.notes }) });
    } catch (e) {
      if ((e as { code?: string }).code === 'VALIDATION') return sendError(reply, 400, (e as Error).message, 'VALIDATION');
      throw e;
    }
  });
  app.put('/sales-reps/:repId', { preHandler: authenticateRequest }, async (req, reply) => {
    const p = repBody.safeParse(req.body);
    if (!p.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    try {
      return reply.send({ ok: true, data: await updateSalesRep(getPool(), req.user!.companyId, (req.params as { repId: string }).repId, p.data) });
    } catch (e) {
      const c = (e as { code?: string }).code;
      if (c === 'VALIDATION') return sendError(reply, 400, (e as Error).message, 'VALIDATION');
      if (c === 'NOT_FOUND') return sendError(reply, 404, (e as Error).message, 'NOT_FOUND');
      throw e;
    }
  });

  const asList = (v: unknown): string[] =>
    (Array.isArray(v) ? v : String(v ?? '').split(',')).map((x) => String(x).trim()).filter(Boolean);
  const filtersFromQuery = (q: Record<string, string>): RegisterFilters => ({
    search: q.search?.trim() || undefined,
    status: q.status,
    salesRepId: q.salesRepId,
    categoryIds: asList(q.categoryIds),
    debtorOnly: q.debtor === '1',
    ids: q.ids ? asList(q.ids) : undefined,
  });
  /** شكل الصف القديم (snake_case) + التصنيفات + المالية (فقط لمن يملك «عرض المعلومات المالية للعملاء»). */
  const legacyRow = (r: RegisterRow) => ({
    id: r.id, code: r.code, name: r.name, phone: r.phone, email: r.email, address: r.address, notes: r.notes,
    telegram_chat_id: r.telegramChatId, telegram_enabled: r.telegramEnabled, telegram_label: r.telegramLabel,
    is_active: r.isActive, created_at: r.createdAt, updated_at: r.updatedAt,
    sales_rep_id: r.salesRepId, sales_rep_name: r.salesRepName,
    categories: r.categories,
    ...(r.finance ? { finance: r.finance } : {}),
  });

  app.get('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const q = req.query as Record<string, string>;
    const page = Math.max(1, parseInt(q.page) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(q.pageSize) || 20));
    const canFin = canSeeCustomerFinance(req.user);
    const f = filtersFromQuery(q);
    // فلتر «عليهم رصيد» يكشف معلومة مالية ضمناً: ممنوع بلا الصلاحية (وليس مجرد إخفاء بالواجهة).
    if (f.debtorOnly && !canFin) return sendError(reply, 403, 'المعلومات المالية للعملاء ليست ضمن صلاحياتك', 'FORBIDDEN');
    const withFinance = q.finance === '1' && canFin;
    const pool = getPool();
    const { rows, total } = await queryRegister(pool, companyId, f, { page, pageSize, withFinance });
    const totals = withFinance ? await financeTotals(pool, companyId, f) : undefined;
    return reply.send({ ok: true, data: rows.map(legacyRow), total, page, pageSize, canSeeFinance: canFin, ...(totals ? { financeTotals: totals } : {}) });
  });

  // ───── تصنيفات العملاء ─────
  app.get('/categories', { preHandler: authenticateRequest }, async (req, reply) =>
    reply.send({ ok: true, data: await listCategoriesWithCounts(getPool(), req.user!.companyId) }));

  const catBody = z.object({ name: z.string().min(1).max(60).optional(), isActive: z.boolean().optional() });
  const catErr = (reply: any, e: unknown) => {
    const c = (e as { code?: string }).code;
    if (c === 'VALIDATION') return sendError(reply, 400, (e as Error).message, 'VALIDATION');
    if (c === 'DUPLICATE') return sendError(reply, 409, (e as Error).message, 'DUPLICATE');
    if (c === 'NOT_FOUND') return sendError(reply, 404, (e as Error).message, 'NOT_FOUND');
    throw e;
  };
  app.post('/categories', { preHandler: authenticateRequest }, async (req, reply) => {
    const p = catBody.safeParse(req.body);
    if (!p.success || !p.data.name) return sendError(reply, 400, 'اسم التصنيف مطلوب', 'VALIDATION');
    try { return reply.status(201).send({ ok: true, data: await createCategory(getPool(), req.user!.companyId, p.data.name) }); }
    catch (e) { return catErr(reply, e); }
  });
  app.put('/categories/:catId', { preHandler: authenticateRequest }, async (req, reply) => {
    const p = catBody.safeParse(req.body);
    if (!p.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    try { return reply.send({ ok: true, data: await updateCategory(getPool(), req.user!.companyId, (req.params as { catId: string }).catId, p.data) }); }
    catch (e) { return catErr(reply, e); }
  });

  /** تصنيف جماعي: لعملاء محددين أو لكل نتيجة تصفية. mode=set يستبدل، add يضيف التصنيفات للموجود. يُسجَّل كل تغيير فعلي بسجل العميل. */
  const bulkBody = z.object({
    customerIds: z.array(z.string().uuid()).max(5000).optional(),
    filters: z.object({ search: z.string().optional(), status: z.string().optional(), salesRepId: z.string().optional(), categoryIds: z.array(z.string()).optional() }).optional(),
    categoryIds: z.array(z.string().uuid()).max(50),
    mode: z.enum(['set', 'add']).default('set'),
  });
  app.post('/categories/bulk-assign', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!userCan(req.user, 'customers', 'edit')) return sendError(reply, 403, 'ليست لديك صلاحية تعديل العملاء', 'FORBIDDEN');
    const p = bulkBody.safeParse(req.body);
    if (!p.success || (!p.data.customerIds?.length && !p.data.filters)) return sendError(reply, 400, 'حدّد العملاء أو التصفية', 'VALIDATION');
    const { companyId, sub: userId } = req.user!;
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const ids = p.data.customerIds?.length
        ? p.data.customerIds
        : (await queryRegister(client, companyId, { ...p.data.filters }, { withFinance: false })).rows.map((r) => r.id);
      let changed = 0;
      for (const id of ids) {
        let target = p.data.categoryIds;
        if (p.data.mode === 'add') {
          const cur = await client.query<{ category_id: string }>(`SELECT category_id FROM customer_category_links WHERE company_id=$1 AND customer_id=$2`, [companyId, id]);
          target = [...new Set([...cur.rows.map((r) => r.category_id), ...p.data.categoryIds])];
        }
        const r = await setCustomerCategories(client, companyId, userId, id, target, { bulk: true });
        if (r.changed) changed += 1;
      }
      await client.query('COMMIT');
      return reply.send({ ok: true, data: { matched: ids.length, changed } });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      return catErr(reply, e);
    } finally { client.release(); }
  });

  app.put('/:id/categories', { preHandler: authenticateRequest }, async (req, reply) => {
    const p = z.object({ categoryIds: z.array(z.string().uuid()).max(50) }).safeParse(req.body);
    if (!p.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const r = await setCustomerCategories(client, req.user!.companyId, req.user!.sub, (req.params as { id: string }).id, p.data.categoryIds);
      await client.query('COMMIT');
      return reply.send({ ok: true, data: r });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      return catErr(reply, e);
    } finally {
      client.release();
    }
  });

  /**
   * بيانات طباعة/تصدير السجل: كل العملاء / نتيجة التصفية الحالية / المحدّدون يدوياً — لا الصفحة الظاهرة فقط.
   * المساران print / export يُحكمان بصلاحيتي «طباعة» و«تصدير» للعملاء. الأرصدة تُرسل فقط لمن يملك
   * «عرض المعلومات المالية للعملاء» (وإلا 403 عند طلبها صراحةً، ولا تُضمَّن أبداً).
   */
  const printBody = z.object({
    scope: z.enum(['all', 'filtered', 'selected']).default('filtered'),
    filters: z.object({ search: z.string().optional(), status: z.string().optional(), salesRepId: z.string().optional(), categoryIds: z.array(z.string()).optional(), debtor: z.boolean().optional() }).optional(),
    ids: z.array(z.string().uuid()).max(20000).optional(),
    includeFinance: z.boolean().default(false),
  });
  const registerData = async (req: any, reply: any) => {
    const p = printBody.safeParse(req.body);
    if (!p.success) return sendError(reply, 400, 'بيانات غير صالحة', 'VALIDATION');
    const { companyId } = req.user!;
    const canFin = canSeeCustomerFinance(req.user);
    const b = p.data;
    if ((b.includeFinance || b.filters?.debtor) && !canFin) return sendError(reply, 403, 'المعلومات المالية للعملاء ليست ضمن صلاحياتك', 'FORBIDDEN');
    if (b.scope === 'selected' && !b.ids?.length) return sendError(reply, 400, 'لم يُحدَّد أي عميل', 'VALIDATION');
    const f: RegisterFilters = b.scope === 'all' ? {}
      : b.scope === 'selected' ? { ids: b.ids }
        : { ...b.filters, debtorOnly: Boolean(b.filters?.debtor) };
    const pool = getPool();
    const { rows, total } = await queryRegister(pool, companyId, f, { withFinance: b.includeFinance && canFin });
    const totals = b.includeFinance && canFin ? await financeTotals(pool, companyId, f) : undefined;
    const co = await pool.query<{ name: string }>(`SELECT name FROM companies WHERE id=$1`, [companyId]);
    return reply.send({ ok: true, data: { rows, total, branchName: co.rows[0]?.name ?? '', financeTotals: totals, generatedAt: new Date().toISOString() } });
  };
  app.post('/register/print', { preHandler: authenticateRequest }, registerData);
  app.post('/register/export', { preHandler: authenticateRequest }, registerData);

  /** N-0244: نطاق «كامل الفترة» للطرف (أقدم حركة بتاريخها الأصلي حتى اليوم) والعملات الفعلية. */
  app.get('/:id/statement-range', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canSeeFinance(req.user, 'customers')) return sendError(reply, 403, 'كشف الحساب والأمور المالية ليست ضمن صلاحياتك', 'FORBIDDEN');
    const { id } = req.params as { id: string };
    const q = req.query as Record<string, string>;
    try {
      return reply.send({ ok: true, data: await getPartyStatementRange('CUSTOMER', req.user!.companyId, id, { currency: q.currency?.trim() || undefined }) });
    } catch (e) {
      if ((e as { code?: string }).code === 'NOT_FOUND') return sendError(reply, 404, 'العميل غير موجود', 'NOT_FOUND');
      throw e;
    }
  });

  /** N-0244: نطاقات «كامل الفترة» لعدة أطراف دفعة واحدة (التصدير الجماعي) — بوابة الطلبات الثقيلة تحدّ التزامن. */
  app.post('/statement-ranges', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canSeeFinance(req.user, 'customers')) return sendError(reply, 403, 'كشف الحساب والأمور المالية ليست ضمن صلاحياتك', 'FORBIDDEN');
    const body = (req.body ?? {}) as { ids?: unknown };
    const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is string => typeof x === 'string') : [];
    if (ids.length > 1000) return sendError(reply, 400, 'الحد الأقصى 1000 طرف في الطلب الواحد', 'VALIDATION');
    return reply.send({ ok: true, data: await getPartyStatementRanges('CUSTOMER', req.user!.companyId, ids) });
  });

  app.get('/:id/statement', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canSeeFinance(req.user, 'customers')) return sendError(reply, 403, 'كشف الحساب والأمور المالية ليست ضمن صلاحياتك', 'FORBIDDEN');
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const q = req.query as Record<string, string>;
    try {
      const data = await getCustomerStatement(companyId, id, {
        fromDate: q.fromDate?.trim() || undefined,
        toDate: q.toDate?.trim() || undefined,
        currency: q.currency?.trim() || undefined,
        periodMode: q.period === 'full' ? 'full' : undefined,
      });
      return reply.send({ ok: true, data });
    } catch (e) {
      if ((e as { code?: string }).code === 'NOT_FOUND') {
        return sendError(reply, 404, e instanceof Error ? e.message : 'العميل غير موجود', 'NOT_FOUND');
      }
      throw e;
    }
  });

  /** سياسة العملات (بشير) — البند 2: رصيد مستقل لكل عملة فعلية لهذا العميل،
   * دون جمعها ببعضها. تحويل أي رصيد للدولار يبقى اختياراً بالواجهة فقط عند
   * الطلب (بنفس آلية TASK 004) — هذا المسار يعيد القيم الأصلية الصحيحة أولاً. */
  app.get('/:id/statement-by-currency', { preHandler: authenticateRequest }, async (req, reply) => {
    if (!canSeeFinance(req.user, 'customers')) return sendError(reply, 403, 'كشف الحساب والأمور المالية ليست ضمن صلاحياتك', 'FORBIDDEN');
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const q = req.query as Record<string, string>;
    try {
      const data = await getCustomerStatementByCurrency(companyId, id, {
        fromDate: q.fromDate?.trim() || undefined,
        toDate: q.toDate?.trim() || undefined,
        periodMode: q.period === 'full' ? 'full' : undefined,
      });
      return reply.send({ ok: true, data });
    } catch (e) {
      if ((e as { code?: string }).code === 'NOT_FOUND') {
        return sendError(reply, 404, e instanceof Error ? e.message : 'العميل غير موجود', 'NOT_FOUND');
      }
      throw e;
    }
  });

  app.get('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    const pool = getPool();
    const row = await pool.query(
      `SELECT c.id,c.code,c.name,c.phone,c.email,c.address,c.notes,c.telegram_chat_id,c.telegram_enabled,c.telegram_label,c.is_active,c.created_at,c.updated_at,
              c.sales_rep_id, e.full_name AS sales_rep_name
       FROM customers c LEFT JOIN sales_reps e ON e.id = c.sales_rep_id AND e.company_id = c.company_id
       WHERE c.id=$1 AND c.company_id=$2`,
      [id, companyId],
    );
    if (!row.rows.length) return sendError(reply, 404, 'العميل غير موجود', 'NOT_FOUND');
    return reply.send({ ok: true, data: row.rows[0] });
  });

  app.post('/', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const parsed = customerBody.safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, formatZodValidationMessage(parsed.error), 'VALIDATION');
    }
    const d = parsed.data;
    const code = d.code?.trim() || genCode();
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      await assertTelegramChatAvailable(companyId, d.telegramChatId, undefined, client);
      if (d.salesRepId) {
        try { await assertSalesRep(client, companyId, d.salesRepId, { requireActive: true }); }
        catch (e) {
          await client.query('ROLLBACK').catch(() => undefined);
          return sendError(reply, 400, (e as Error).message, 'VALIDATION');
        }
      }
      const row = await client.query(
        `INSERT INTO customers(company_id,code,name,phone,email,address,notes,telegram_chat_id,telegram_enabled,telegram_label,sales_rep_id)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING id,code,name,phone,email,address,notes,telegram_chat_id,telegram_enabled,telegram_label,is_active,created_at,sales_rep_id`,
        [companyId, code, d.name, d.phone, d.email || null, d.address, d.notes, d.telegramChatId || null, d.telegramEnabled, d.telegramLabel || null, d.salesRepId ?? null],
      );
      if (d.categoryIds?.length) await setCustomerCategories(client, companyId, req.user!.sub, row.rows[0].id, d.categoryIds);
      const partyLogId = await insertPartyActivityLog(client, {
        companyId,
        partyType: 'CUSTOMER',
        partyId: row.rows[0].id,
        partyName: row.rows[0].name,
        activityType: 'CREATED',
        description: 'إنشاء عميل جديد',
        userId: req.user!.sub,
      });
      await recordPartyAuditEvent(client, {
        companyId,
        userId: req.user!.sub,
        partyType: 'CUSTOMER',
        partyId: row.rows[0].id,
        partyName: row.rows[0].name,
        partyCode: row.rows[0].code,
        partyPhone: row.rows[0].phone,
        salesRepId: row.rows[0].sales_rep_id ?? null,
        action: 'PARTY_CREATED',
        categoryGroup: 'ADMIN',
        entityType: 'customer',
        entityId: row.rows[0].id,
        referenceType: 'CUSTOMER',
        referenceId: row.rows[0].id,
        referenceNo: row.rows[0].code,
        status: 'ACTIVE',
        description: `إنشاء حساب عميل: ${row.rows[0].name}`,
        after: { name: row.rows[0].name, code: row.rows[0].code, phone: row.rows[0].phone },
        eventKey: `PTY_CR:${row.rows[0].id}`,
        partyLogId,
      });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: row.rows[0] });
    } catch (e: unknown) {
      await client.query('ROLLBACK').catch(() => undefined);
      if ((e as { code?: string }).code === '23505')
        return sendError(reply, 409, 'كود العميل مستخدم مسبقاً', 'DUPLICATE');
      if ((e as { code?: string }).code === 'TELEGRAM_DUPLICATE')
        return sendError(reply, 409, e instanceof Error ? e.message : 'Chat ID مستخدم مسبقاً', 'TELEGRAM_DUPLICATE_CHAT');
      throw e;
    } finally {
      client.release();
    }
  });

  /**
   * يُستدعى من خانة "الجهة" الموحّدة (عملاء+موردون) بفاتورة البيع عند اختيار
   * مورّد لا يملك سجل عميل بعد — فاتورة البيع مرتبطة تقنياً بجدول العملاء
   * فقط (customer_id)، فيُنشأ له سجل عميل تلقائياً بنفس بياناته ليُستخدَم
   * بالفاتورة. مطابقة أولاً بالاسم (غير حسّاسة لحالة الأحرف/الفراغات)
   * لتفادي تكرار نفس الجهة كعميل مرتين لو اختير نفس المورّد لاحقاً.
   */
  app.post('/from-supplier/:supplierId', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { supplierId } = req.params as { supplierId: string };
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const supplierRow = await client.query<{ name: string; phone: string | null; email: string | null; address: string | null }>(
        `SELECT name, phone, email, address FROM suppliers WHERE id=$1 AND company_id=$2`,
        [supplierId, companyId],
      );
      if (!supplierRow.rows.length) {
        await client.query('ROLLBACK').catch(() => undefined);
        return sendError(reply, 404, 'المورد غير موجود', 'NOT_FOUND');
      }
      const sup = supplierRow.rows[0];

      const existing = await client.query<{ id: string; code: string; name: string }>(
        `SELECT id, code, name FROM customers WHERE company_id=$1 AND lower(trim(name))=lower(trim($2)) LIMIT 1`,
        [companyId, sup.name],
      );
      if (existing.rows.length) {
        await client.query('ROLLBACK').catch(() => undefined);
        return reply.send({ ok: true, data: { ...existing.rows[0], created: false } });
      }

      const code = genCode();
      const row = await client.query<{ id: string; code: string; name: string }>(
        `INSERT INTO customers(company_id,code,name,phone,email,address,notes)
         VALUES($1,$2,$3,$4,$5,$6,$7)
         RETURNING id,code,name`,
        [companyId, code, sup.name, sup.phone, sup.email || null, sup.address, 'أُنشئ تلقائياً من سجل مورّد — نفس الجهة بقسم الموردين'],
      );
      const partyLogId = await insertPartyActivityLog(client, {
        companyId,
        partyType: 'CUSTOMER',
        partyId: row.rows[0].id,
        partyName: row.rows[0].name,
        activityType: 'CREATED',
        description: 'إنشاء عميل تلقائي من مورّد (خانة الجهة)',
        userId,
      });
      await recordPartyAuditEvent(client, {
        companyId,
        userId,
        partyType: 'CUSTOMER',
        partyId: row.rows[0].id,
        partyName: row.rows[0].name,
        partyCode: row.rows[0].code,
        action: 'PARTY_CREATED',
        categoryGroup: 'ADMIN',
        entityType: 'customer',
        entityId: row.rows[0].id,
        referenceType: 'CUSTOMER',
        referenceId: row.rows[0].id,
        referenceNo: row.rows[0].code,
        status: 'ACTIVE',
        description: `إنشاء عميل تلقائي من مورّد: ${row.rows[0].name}`,
        after: { name: row.rows[0].name, code: row.rows[0].code, sourceSupplierId: supplierId },
        eventKey: `PTY_CR:${row.rows[0].id}`,
        partyLogId,
      });
      await client.query('COMMIT');
      return reply.status(201).send({ ok: true, data: { ...row.rows[0], created: true } });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  });

  app.post('/import-statement', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const parsed = importStatementBody.safeParse(req.body);
    if (!parsed.success) return sendError(reply, 400, ArabicErrors.validation, 'VALIDATION');
    const d = parsed.data;
    const currencyCode = String(d.currencyCode || 'USD').trim().toUpperCase();
    if (currencyCode !== 'USD') {
      return sendError(reply, 400, 'استيراد كشوف العملاء القديمة مدعوم حالياً بالدولار فقط.', 'VALIDATION');
    }
    if (await nativeLedgerCurrency(getPool(), companyId)) {
      return sendError(reply, 400, 'هذا المسار الدولاري القديم غير متاح في هذا الفرع (عملته الجنيه). استخدم «استيراد كشف حساب قديم» من كشف حساب العميل.', 'VALIDATION');
    }
    const dateErrors = validateImportedStatementDates(d);
    if (dateErrors.length > 0) {
      return sendError(reply, 400, `لا يمكن استيراد الكشف قبل تصحيح التواريخ: ${dateErrors.slice(0, 5).join(' ')}`, 'VALIDATION');
    }
    if (d.payments.length > 0 && !d.cashboxId) {
      return sendError(reply, 400, 'يجب اختيار صندوق لتأكيد سندات القبض المستوردة.', 'VALIDATION');
    }

    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const customer = await resolveImportedCustomer(client, companyId, d.customerName);
      const fileKey = safeDocumentPart(d.fileName);
      const customerKey = safeDocumentPart(customer.name);
      const dateKey = d.orderDate.slice(0, 10).replace(/-/g, '');
      const smartInvoiceNo = `STMT-${dateKey}-${customerKey}`;
      const legacyInvoiceNo = `OLD-${customer.name.replace(/\s+/g, '-')}-${d.orderDate.slice(0, 10)}`;
      const referenceNo = `STMT:${fileKey}:${customer.id}:${dateKey}`;

      let createdInvoice = false;
      const existingInvoice = await existingSalesInvoiceId(client, companyId, [smartInvoiceNo, legacyInvoiceNo], d.fileName);
      if (existingInvoice && d.saleLines.length) {
        await syncImportedInvoiceLineMetadata(client, {
          companyId,
          invoiceId: existingInvoice.id,
          fileName: d.fileName,
          saleLines: d.saleLines,
        });
      }
      const rawImportSaleLines = d.saleLines.length
        ? d.saleLines
        : d.computedSalesTotal > 0
          ? [
              {
                date: d.orderDate,
                originalDateValue: d.orderDate,
                dateParseSource: 'backend_fallback_order_date',
                materialName: 'رصيد مبيعات مستورد من كشف حساب',
                quantity: 1,
                rolls: 0,
                city: '',
                unitPrice: d.computedSalesTotal,
                total: d.computedSalesTotal,
                note: d.fileName,
              },
            ]
          : [];
      const { lines: normalizedSaleLines, subtotal: normalizedSalesSubtotal } =
        normalizeStatementImportSaleLines(rawImportSaleLines);

      if (!existingInvoice && normalizedSalesSubtotal > 0) {
        await createSalesInvoice(client, companyId, userId, {
          invoiceNo: smartInvoiceNo,
          invoiceDate: d.orderDate,
          customerId: customer.id,
          warehouseId: null,
          warehouseLabel: 'استيراد مالي من كشف حساب عميل',
          currencyCode,
          exchangeRateToUsd: 1,
          notes: `استيراد كشف حساب عميل: ${d.fileName}. رقم مرجعي للكشف: ${referenceNo}`,
          subtotal: normalizedSalesSubtotal,
          discountTotal: 0,
          taxTotal: 0,
          totalAmount: normalizedSalesSubtotal,
          paidAmount: 0,
          remainingAmount: normalizedSalesSubtotal,
          subtotalUsd: normalizedSalesSubtotal,
          discountTotalUsd: 0,
          taxTotalUsd: 0,
          totalAmountUsd: normalizedSalesSubtotal,
          paidAmountUsd: 0,
          remainingAmountUsd: normalizedSalesSubtotal,
          paymentStatus: 'unpaid',
          confirm: true,
          cashboxId: null,
          partyNameForVoucher: customer.name,
          lines: normalizedSaleLines.map((line, index) => ({
            fabricRollId: null,
            fabricItemId: null,
            variantId: null,
            warehouseId: null,
            description: [line.materialName || 'بند مالي مستورد', line.city, line.note].filter(Boolean).join(' - '),
            quantity: line.quantity,
            unit: 'meter',
            unitPrice: line.unitPrice,
            lineDiscount: 0,
            lineTax: 0,
            lineTotal: line.total,
            metadata: {
              statementImport: true,
              fileName: d.fileName,
              rowDate: line.date,
              originalDateValue: line.originalDateValue || null,
              dateParseSource: line.dateParseSource || null,
              materialName: line.materialName,
              city: line.city,
              unitPrice: line.unitPrice,
              excelUnitPrice: rawImportSaleLines[index]?.unitPrice ?? line.unitPrice,
              excelLineTotal: rawImportSaleLines[index]?.total ?? line.total,
              rolls: line.rolls,
              sourceLine: index + 1,
              note: line.note,
            },
          })),
        });
        createdInvoice = true;
      }

      let createdReceipts = 0;
      for (let i = 0; i < d.payments.length; i++) {
        const payment = d.payments[i];
        const amount = round2(payment.amount);
        const paymentNotes = [
          payment.rawLabel,
          payment.originalDateValue ? `originalDate=${payment.originalDateValue}` : '',
          payment.dateParseSource ? `dateSource=${payment.dateParseSource}` : '',
          `normalizedDate=${payment.date}`,
        ].filter(Boolean).join(' | ');
        const exists = await voucherAlreadyImported(client, {
          companyId,
          customerId: customer.id,
          voucherDate: payment.date,
          amount,
          referenceNo,
          legacyReferenceNo: d.fileName,
        });
        if (exists) continue;
        const voucher = await insertDraftVoucher(client, {
          companyId,
          userId,
          voucherType: 'RECEIPT',
          voucherDate: payment.date,
          cashboxId: d.cashboxId!,
          partyType: 'CUSTOMER',
          partyId: customer.id,
          partyName: customer.name,
          amount,
          currencyCode,
          exchangeRateToUsd: 1,
          amountUsd: amount,
          description: `قبض مستورد من كشف حساب ${d.fileName}`,
          notes: paymentNotes || null,
          referenceDocumentType: 'CUSTOMER_STATEMENT_IMPORT',
          referenceDocumentNo: referenceNo,
        });
        await applyVoucherConfirmation(client, {
          companyId,
          voucherId: voucher.id,
          voucherNo: voucher.voucherNo,
          voucherDate: payment.date,
          voucherType: 'RECEIPT',
          amount,
          currencyCode,
          exchangeRateToUsd: 1,
          amountUsd: amount,
          cashboxId: d.cashboxId!,
          partyType: 'CUSTOMER',
          partyId: customer.id,
          partyName: customer.name,
          description: `قبض مستورد من كشف حساب ${d.fileName}`,
          userId,
        });
        await client.query(
          `UPDATE vouchers SET status='CONFIRMED', confirmed_at=now(), updated_at=now() WHERE id=$1 AND company_id=$2`,
          [voucher.id, companyId],
        );
        createdReceipts++;
      }

      let createdCredits = 0;
      for (let i = 0; i < d.returnPayments.length; i++) {
        const returned = d.returnPayments[i];
        const returnedDateNote = [
          returned.rawLabel || returned.date,
          returned.originalDateValue ? `originalDate=${returned.originalDateValue}` : '',
          returned.dateParseSource ? `dateSource=${returned.dateParseSource}` : '',
          `normalizedDate=${returned.date}`,
        ].filter(Boolean).join(' | ');
        const didCreate = await insertCustomerCreditJournal(client, {
          companyId,
          userId,
          customerId: customer.id,
          entryDate: returned.date,
          amount: returned.amount,
          sourceSeed: `${referenceNo}:RETURN:${i}:${returned.date}:${returned.amount}`,
          description: `مرتجع/حسم مستورد من كشف حساب ${d.fileName} - ${returnedDateNote}`,
        });
        if (didCreate) createdCredits++;
      }

      const adjustmentAmount = round2(Math.abs(d.balanceDifference));
      let createdAdjustment = false;
      if (d.sheetBalance != null && adjustmentAmount > 0.05) {
        const needsCredit = d.balanceDifference < 0;
        if (needsCredit) {
          createdAdjustment = await insertCustomerCreditJournal(client, {
            companyId,
            userId,
            customerId: customer.id,
            entryDate: d.orderDate,
            amount: adjustmentAmount,
            sourceSeed: `${referenceNo}:BALANCE-CREDIT:${adjustmentAmount}`,
            description: `تسوية فرق رصيد كشف ${d.fileName} للوصول إلى ${round2(d.sheetBalance)}`,
          });
        } else {
          const adjInvoiceNo = `${smartInvoiceNo}-ADJ`;
          const existingAdj = await existingSalesInvoiceId(client, companyId, [adjInvoiceNo], `${referenceNo}:BALANCE-DEBIT`);
          if (!existingAdj) {
            await createSalesInvoice(client, companyId, userId, {
              invoiceNo: adjInvoiceNo,
              invoiceDate: d.orderDate,
              customerId: customer.id,
              warehouseId: null,
              warehouseLabel: 'تسوية مالية من كشف حساب عميل',
              currencyCode,
              exchangeRateToUsd: 1,
              notes: `تسوية مدينة من استيراد كشف حساب ${d.fileName}. ${referenceNo}:BALANCE-DEBIT`,
              subtotal: adjustmentAmount,
              discountTotal: 0,
              taxTotal: 0,
              totalAmount: adjustmentAmount,
              paidAmount: 0,
              remainingAmount: adjustmentAmount,
              subtotalUsd: adjustmentAmount,
              discountTotalUsd: 0,
              taxTotalUsd: 0,
              totalAmountUsd: adjustmentAmount,
              paidAmountUsd: 0,
              remainingAmountUsd: adjustmentAmount,
              paymentStatus: 'unpaid',
              confirm: true,
              cashboxId: null,
              partyNameForVoucher: customer.name,
              lines: [
                {
                  fabricRollId: null,
                  description: 'تسوية فرق رصيد كشف حساب مستورد',
                  quantity: 1,
                  unit: 'meter',
                  unitPrice: adjustmentAmount,
                  lineDiscount: 0,
                  lineTax: 0,
                  lineTotal: adjustmentAmount,
                  metadata: {
                    statementImport: true,
                    fileName: d.fileName,
                    adjustmentType: 'BALANCE_DEBIT',
                  },
                },
              ],
            });
            createdAdjustment = true;
          }
        }
      }

      const partyLogId = await insertPartyActivityLog(client, {
        companyId,
        partyType: 'CUSTOMER',
        partyId: customer.id,
        partyName: customer.name,
        activityType: 'UPDATED',
        description: `استيراد كشف حساب عميل من Excel: ${d.fileName}`,
        userId,
        referenceType: 'CUSTOMER_STATEMENT_IMPORT',
        referenceNo,
        amount: d.sheetBalance ?? d.computedBalance,
        currencyCode,
      });
      await recordPartyAuditEvent(client, {
        companyId,
        userId,
        partyType: 'CUSTOMER',
        partyId: customer.id,
        partyName: customer.name,
        partyCode: customer.code,
        action: 'STATEMENT_IMPORT',
        categoryGroup: 'FINANCIAL',
        entityType: 'customer',
        entityId: customer.id,
        referenceType: 'CUSTOMER_STATEMENT_IMPORT',
        referenceId: customer.id,
        referenceNo,
        status: 'CONFIRMED',
        amount: d.sheetBalance ?? d.computedBalance,
        currencyCode,
        description: `استيراد كشف حساب عميل من Excel: ${d.fileName}`,
        after: { fileName: d.fileName, currencyCode, sheetBalance: d.sheetBalance ?? null, computedBalance: d.computedBalance },
        partyLogId,
      });

      await client.query('COMMIT');
      return reply.status(201).send({
        ok: true,
        data: {
          customer,
          invoiceNo: existingInvoice?.invoice_no ?? smartInvoiceNo,
          createdInvoice,
          createdReceipts,
          createdCredits,
          createdAdjustment,
          referenceNo,
        },
      });
    } catch (error) {
      await client.query('ROLLBACK');
      const err = error as { code?: string; message?: string };
      if (err?.code === 'VALIDATION') return sendError(reply, 400, err.message || ArabicErrors.validation, 'VALIDATION');
      if (err?.code === 'DUPLICATE' || err?.code === '23505') return sendError(reply, 409, err.message || 'بيانات مكررة', 'CONFLICT');
      if (err?.code === 'NOT_FOUND') return sendError(reply, 404, err.message || 'غير موجود', 'NOT_FOUND');
      if (err?.code === 'GL_UNBALANCED' || err?.code === 'GL_CONFIG') return sendError(reply, 400, err.message || 'خلل في القيد المحاسبي', 'VALIDATION');
      throw error;
    } finally {
      client.release();
    }
  });

  app.put('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    if (!(await requireEditOrGrant(req, reply, 'customers', id))) return reply;
    const parsed = customerBody.safeParse(req.body);
    if (!parsed.success) {
      return sendError(reply, 400, formatZodValidationMessage(parsed.error), 'VALIDATION');
    }
    const d = parsed.data;
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await assertTelegramChatAvailable(companyId, d.telegramChatId, id, client);
      const beforeRow = (await client.query('SELECT name,phone,email,address,notes,telegram_label FROM customers WHERE id=$1 AND company_id=$2', [id, companyId])).rows[0];
      const repProvided = d.salesRepId !== undefined;
      const prevRep = repProvided
        ? (await client.query<{ sales_rep_id: string | null }>(`SELECT sales_rep_id FROM customers WHERE id=$1 AND company_id=$2`, [id, companyId])).rows[0]?.sales_rep_id ?? null
        : null;
      // اختيار مندوب جديد يتطلب موظفاً نشطاً؛ إبقاء الحالي كما هو مسموح حتى لو أُوقف
      if (repProvided && d.salesRepId && d.salesRepId !== prevRep) {
        try { await assertSalesRep(client, companyId, d.salesRepId, { requireActive: true }); }
        catch (e) {
          await client.query('ROLLBACK').catch(() => undefined);
          return sendError(reply, 400, (e as Error).message, 'VALIDATION');
        }
      }
      const row = await client.query(
        `UPDATE customers SET name=$3,phone=$4,email=$5,address=$6,notes=$7,
           telegram_chat_id=$8,telegram_enabled=$9,telegram_label=$10,
           sales_rep_id = CASE WHEN $11 THEN $12::uuid ELSE sales_rep_id END,
           updated_at=now()
         WHERE id=$1 AND company_id=$2 AND ($13::int IS NULL OR row_version=$13)
         RETURNING id,code,name,phone,email,address,notes,telegram_chat_id,telegram_enabled,telegram_label,is_active,updated_at,sales_rep_id`,
        [id, companyId, d.name, d.phone, d.email || null, d.address, d.notes, d.telegramChatId || null, d.telegramEnabled, d.telegramLabel || null, repProvided, d.salesRepId ?? null, expectedVersionFor('customers', id)],
      );
      if (!row.rows.length) {
        await assertFreshVersion(client, 'customers', companyId, id);
        await client.query('ROLLBACK').catch(() => undefined);
        return sendError(reply, 404, 'العميل غير موجود', 'NOT_FOUND');
      }
      if (d.categoryIds !== undefined) await setCustomerCategories(client, companyId, req.user!.sub, id, d.categoryIds);
      const repChanged = repProvided && (d.salesRepId ?? null) !== prevRep;
      const diff = describePartyChanges(beforeRow, row.rows[0], CUSTOMER_FIELD_LABELS);
      const base = repChanged
        ? 'تحديث بيانات العميل وتغيير مندوب المبيعات (المبيعات السابقة تبقى للمندوب السابق)'
        : 'تحديث بيانات العميل';
      const desc = diff ? `${base} — ${diff}` : base;
      const repIds = [prevRep, row.rows[0].sales_rep_id].filter((x): x is string => Boolean(x));
      const repNames = new Map<string, string>();
      if (repIds.length) {
        const srRows = await client.query<{ id: string; name: string }>(
          `SELECT id, full_name AS name FROM sales_reps WHERE company_id=$1 AND id = ANY($2::uuid[])`,
          [companyId, repIds],
        );
        for (const sr of srRows.rows) repNames.set(sr.id, sr.name);
      }
      const partyLogId = await insertPartyActivityLog(client, {
        companyId,
        partyType: 'CUSTOMER',
        partyId: id,
        partyName: row.rows[0].name,
        activityType: 'UPDATED',
        description: desc,
        userId: req.user!.sub,
      });
      await recordPartyAuditEvent(client, {
        companyId,
        userId: req.user!.sub,
        partyType: 'CUSTOMER',
        partyId: id,
        partyName: row.rows[0].name,
        partyCode: row.rows[0].code,
        partyPhone: row.rows[0].phone,
        salesRepId: row.rows[0].sales_rep_id ?? null,
        salesRepName: row.rows[0].sales_rep_id ? (repNames.get(row.rows[0].sales_rep_id) ?? null) : null,
        action: repChanged && !diff ? 'SALES_REP_CHANGED' : 'PARTY_UPDATED',
        categoryGroup: 'ADMIN',
        entityType: 'customer',
        entityId: id,
        referenceType: 'CUSTOMER',
        referenceId: id,
        referenceNo: row.rows[0].code,
        status: row.rows[0].is_active ? 'ACTIVE' : 'INACTIVE',
        description: desc,
        before: beforeRow ? {
          name: beforeRow.name,
          phone: beforeRow.phone,
          email: beforeRow.email,
          address: beforeRow.address,
          notes: beforeRow.notes,
          salesRepName: prevRep ? (repNames.get(prevRep) ?? null) : null,
        } : null,
        after: {
          name: row.rows[0].name,
          phone: row.rows[0].phone,
          email: row.rows[0].email,
          address: row.rows[0].address,
          notes: row.rows[0].notes,
          salesRepName: row.rows[0].sales_rep_id ? (repNames.get(row.rows[0].sales_rep_id) ?? null) : null,
        },
        partyLogId,
      });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: row.rows[0] });
    } catch (e: unknown) {
      await client.query('ROLLBACK').catch(() => undefined);
      if ((e as { code?: string }).code === '23505')
        return sendError(reply, 409, 'كود العميل مستخدم مسبقاً', 'DUPLICATE');
      if ((e as { code?: string }).code === 'TELEGRAM_DUPLICATE')
        return sendError(reply, 409, e instanceof Error ? e.message : 'Chat ID مستخدم مسبقاً', 'TELEGRAM_DUPLICATE_CHAT');
      throw e;
    } finally {
      client.release();
    }
  });

  app.patch('/:id/toggle-status', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    if (!(await requireEditOrGrant(req, reply, 'customers', id))) return reply;
    const pool = getPool();
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const row = await client.query(
        `UPDATE customers SET is_active = NOT is_active, updated_at=now()
         WHERE id=$1 AND company_id=$2 RETURNING id,is_active`,
        [id, companyId],
      );
      if (!row.rows.length) {
        await client.query('ROLLBACK').catch(() => undefined);
        return sendError(reply, 404, 'العميل غير موجود', 'NOT_FOUND');
      }
      const cust = (await client.query<{ name: string; code: string | null; phone: string | null; sales_rep_id: string | null }>(
        'SELECT name, code, phone, sales_rep_id FROM customers WHERE id=$1 AND company_id=$2',
        [id, companyId],
      )).rows[0];
      const nm = cust?.name ?? '';
      const active = Boolean(row.rows[0].is_active);
      const partyLogId = await insertPartyActivityLog(client, { companyId, partyType: 'CUSTOMER', partyId: id, partyName: nm, activityType: active ? 'ACTIVATED' : 'DEACTIVATED', description: active ? 'تفعيل العميل' : 'إيقاف العميل', userId: req.user!.sub });
      await recordPartyAuditEvent(client, {
        companyId,
        userId: req.user!.sub,
        partyType: 'CUSTOMER',
        partyId: id,
        partyName: nm,
        partyCode: cust?.code ?? null,
        partyPhone: cust?.phone ?? null,
        salesRepId: cust?.sales_rep_id ?? null,
        action: active ? 'PARTY_ACTIVATED' : 'PARTY_DEACTIVATED',
        categoryGroup: 'ADMIN',
        entityType: 'customer',
        entityId: id,
        referenceType: 'CUSTOMER',
        referenceId: id,
        referenceNo: cust?.code ?? null,
        status: active ? 'ACTIVE' : 'INACTIVE',
        description: active ? 'تفعيل حساب العميل' : 'تعطيل حساب العميل',
        before: { isActive: !active },
        after: { isActive: active },
        partyLogId,
      });
      await client.query('COMMIT');
      return reply.send({ ok: true, data: row.rows[0] });
    } catch (e) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw e;
    } finally {
      client.release();
    }
  });

  app.get('/:id/purge-preview', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId } = req.user!;
    const { id } = req.params as { id: string };
    try {
      const data = await previewCustomerPurge(companyId, id);
      return reply.send({ ok: true, data });
    } catch (e: unknown) {
      const code = (e as { code?: string }).code;
      if (code === 'NOT_FOUND') {
        return sendError(reply, 404, e instanceof Error ? e.message : 'العميل غير موجود', 'NOT_FOUND');
      }
      throw e;
    }
  });

  app.delete('/:id', { preHandler: authenticateRequest }, async (req, reply) => {
    const { companyId, sub: userId } = req.user!;
    const { id } = req.params as { id: string };
    try {
      const summary = await purgeCustomerAccount(companyId, id, userId);
      return reply.send({
        ok: true,
        data: summary,
        message: 'تم حذف العميل وجميع مستنداته بعد العكس المحاسبي.',
      });
    } catch (e: unknown) {
      const code = (e as { code?: string }).code;
      if (code === 'NOT_FOUND') {
        return sendError(reply, 404, e instanceof Error ? e.message : 'العميل غير موجود', 'NOT_FOUND');
      }
      if (code === 'VALIDATION' || code === 'INVALID_STATE' || code === 'INVALID_STOCK') {
        return sendError(reply, 400, e instanceof Error ? e.message : ArabicErrors.validation, code);
      }
      throw e;
    }
  });
};
